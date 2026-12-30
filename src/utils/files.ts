/**
 * Stored files: where one hangs, who reaches it, what state it is in, and what
 * happens to it after a delete. The schema and its one-document rules are
 * `schemas/file.ts`; what needs the file's parent, root or outputs is here.
 *
 * @module
 */
import {
  FILE_ROOT_COLLECTIONS,
  fileAccessContract,
  type FileAccessContract,
  type FileCustomerScope,
  type FileDoc,
  fileKindOf,
  type FileKindInput,
  fileNodeKey,
  type FileOutputKind,
  type FilePathNodeType,
  type FileRecordKind,
  FILE_ROOTS,
  type FileRootCollection,
  type FileRootNode,
  FileSchema,
  type FileShareContext,
  type FileViaCollection,
  isFileOutputKind,
  isUploadedKind,
  ROW_ACCESS,
} from "../schemas/mod.ts";
import { accessibleToOf } from "./access.ts";
import { isSourceHashStale } from "./contentHash.ts";
import { schemaPairFields, type SharedField } from "./shared-fields.ts";

export {
  FILE_ROOT_COLLECTIONS,
  FILE_ROOTS,
  FILE_VIAS,
  fileKindOf,
  fileNodeKey,
  isFileOutputKind,
  isUploadedKind,
  numberedFileUid,
  parseNumberedFileUid,
} from "../schemas/mod.ts";

// ── The tree ────────────────────────────────────────────────────────

/**
 * **The one author of a file's `path` and `query_by_path`.**
 *
 * `parent` is a business record for an original, and the stored original for an
 * output. Built from the parent AS STORED, never from a chain a client sent, so
 * a file cannot claim a root its parent does not have.
 *
 * @throws Error when the parent is itself an output, or the file would be its own ancestor.
 */
export function computeFilePath(
  file: { uid: string },
  parent: FileRootNode | Pick<FileDoc, "path">,
): { path: FilePathNodeType[]; query_by_path: string[] } {
  const above: readonly FilePathNodeType[] = "path" in parent ? parent.path : [parent];
  if (above.length === 0) throw new Error(`file ${file.uid} cannot hang from a file with no path`);
  if (above.length > 2) {
    throw new Error(`file ${file.uid} cannot hang from an output: every output hangs from the original it was made from`);
  }
  const path: FilePathNodeType[] = [...above, { collection: "files", uid: file.uid }];
  const query_by_path = path.map(fileNodeKey);
  if (new Set(query_by_path).size !== query_by_path.length) {
    throw new Error(`file ${file.uid} would appear twice in its own path`);
  }
  return { path, query_by_path };
}

const isRoot = (value: string): value is FileRootCollection => FILE_ROOT_COLLECTIONS.some((c) => c === value);

/** The business record a file belongs to: `path[0]`. */
export function fileRoot(file: Pick<FileDoc, "path">): FileRootNode {
  const root = file.path[0];
  if (root === undefined || root.collection === "files") throw new Error("a file's path starts at a business record");
  return root;
}

/** What a file hangs from: its record, or on an output the original. */
export function fileParent(file: Pick<FileDoc, "path">): FilePathNodeType {
  const parent = file.path[file.path.length - 2];
  if (parent === undefined) throw new Error("a file hangs from something");
  return parent;
}

// ── Who reaches it ──────────────────────────────────────────────────

/** Where a file belongs, before it exists: what an upload is asked for. */
export interface FileContext {
  root: { collection: FileRootCollection };
  via: { collection: FileViaCollection } | null;
}

function accessOf({ root, via }: FileContext): FileAccessContract {
  const access = fileAccessContract(root.collection, via?.collection ?? null);
  if (access === null) throw new Error("a session file must name the record its press was made on");
  return access;
}

/** Where a stored file belongs. */
export function fileContext(file: Pick<FileDoc, "path" | "via">): FileContext {
  return { root: fileRoot(file), via: file.via };
}

/**
 * The permissions a file borrows from its record: `read` to open it, `attach`
 * to add, edit, move or delete one. Always asked for BESIDE the matching
 * `files.*` permission, never in its place.
 *
 * @throws Error on a session with no `via`.
 */
export function filePermissions(context: FileContext): Pick<FileAccessContract, "read" | "attach"> {
  const { read, attach } = accessOf(context);
  return { read, attach };
}

/** May this kind hang from this collection? `false` for a collection that is no root. */
export function rootAcceptsFile(collection: string, kind: FileRecordKind): boolean {
  if (!isRoot(collection) || isFileOutputKind(kind)) return false;
  return FILE_ROOTS[collection].kinds.includes(kind);
}

/** Are this file's images published? */
export function isPublicFile(file: Pick<FileDoc, "path">): boolean {
  return FILE_ROOTS[fileRoot(file).collection].public;
}

/**
 * Which `settings/files` default an upload takes as it is created, or `null`
 * where no customer ever reads one, which is never shared.
 */
export function fileShareContext(context: FileContext): FileShareContext | null {
  return accessOf(context).share;
}

/** What {@link fileCustomerScope} and {@link fileScopeSource} read off a file. */
export type FileScopeInput =
  & Pick<FileDoc, "path" | "via" | "shared_with_customer" | "deleted_at" | "failure">
  & FileKindInput;

/**
 * The document {@link fileCustomerScope} must be handed: the `via` record for a
 * session file, the root otherwise. `null` when this file reaches no customer
 * whatever that document says, so there is nothing to read.
 */
export function fileScopeSource(file: FileScopeInput): { collection: string; uid: string } | null {
  if (file.deleted_at !== null || file.failure !== null) return null;
  const kind = fileKindOf(file);
  if ((isUploadedKind(kind) || isFileOutputKind(kind)) && !file.shared_with_customer) return null;
  const root = fileRoot(file);
  if (accessOf({ root, via: file.via }).customer === null) return null;
  return root.collection === "movement-sessions" ? file.via : root;
}

/**
 * **The one author of a file's `customer_scope`**: who among customers reads it,
 * worked out whole from the document {@link fileScopeSource} names. Never patched.
 *
 * The rule is {@link accessibleToOf}'s, the one the search index stores, so a
 * customer reads a file exactly where search shows them its record.
 *
 * - A rendered document follows its root. An upload, and an image made from one,
 *   needs `shared_with_customer` too.
 * - 🔴 **Fails closed**: `null` when `source` is missing, is another document, or
 *   names nobody; and for a deleted or failed file.
 */
export function fileCustomerScope(file: FileScopeInput, source: object | null): FileCustomerScope | null {
  const wanted = fileScopeSource(file);
  if (wanted === null || source === null || Reflect.get(source, "uid") !== wanted.uid) return null;
  const { customer } = accessOf({ root: fileRoot(file), via: file.via });
  if (customer === null) return null;

  // A statement's node is the organization it hangs from, which is the document read.
  const access = accessibleToOf(customer, customer === "statements" ? { uid_organization: wanted.uid } : source);
  const { permission } = ROW_ACCESS[customer];
  const node = access.nodes[permission]?.[0] ?? null;
  // Sorted, so recomputing an unchanged scope gives an equal value.
  const contacts = [...access.contacts].sort();
  return node === null && contacts.length === 0 ? null : { permission, node, contacts };
}

// ── After a delete ──────────────────────────────────────────────────

/**
 * What becomes of a deleted file.
 *
 * - `purge` — kept `days` so it can be restored, then its record goes, and its
 *   object once no other record names it.
 * - `keep` — never purged. It is the evidence of what a customer was sent, and
 *   a numbered one's uid must never be free to take again.
 * - `cache` — rendered again when stale, and never deleted while its record exists.
 * - `with_original` — goes when the file it was made from goes.
 */
export type FileRetention =
  | { after_delete: "purge"; days: number }
  | { after_delete: "keep" }
  | { after_delete: "cache" }
  | { after_delete: "with_original" };

const RESTORABLE: FileRetention = { after_delete: "purge", days: 30 };

/** The retention rule of every kind. */
export const FILE_RETENTION: Readonly<Record<FileRecordKind, FileRetention>> = {
  upload: RESTORABLE,
  image_original: RESTORABLE,
  quote: { after_delete: "keep" },
  statement: { after_delete: "keep" },
  invoice: { after_delete: "keep" },
  crms_quote: { after_delete: "keep" },
  packing_list: { after_delete: "cache" },
  remove_background: { after_delete: "with_original" },
  crop: { after_delete: "with_original" },
};

// ── Status ──────────────────────────────────────────────────────────

/**
 * The state of a file, in the order it is judged:
 *
 * - `failed` — it, or an output asked of it, carries a `failure`;
 * - `processing` — a requested output does not exist yet;
 * - `needs_alt` — it is a public image with no alt text;
 * - `stale` — it, or an output, was made from something that has changed since;
 * - `ready` — none of these.
 */
export type FileStatus = "failed" | "processing" | "needs_alt" | "stale" | "ready";

/** What {@link fileStatus} reads off a file. */
export type FileStatusInput = Pick<FileDoc, "uid" | "path" | "file" | "recipe" | "image" | "failure" | "deleted_at">;

/** What {@link fileStatus} needs beside the file. */
export interface FileStatusFacts {
  /** The files made from this one. */
  outputs: readonly FileStatusInput[];
  /** `documentSourceHash` of the live record a rendered document came from. Leave out when unknown: never stale. */
  live_source_hash?: string;
}

/** The output of one kind that counts: the newest is the caller's to order, a deleted one never does. */
const outputOf = (outputs: readonly FileStatusInput[], kind: FileOutputKind): FileStatusInput | undefined =>
  outputs.find((output) => output.deleted_at === null && output.recipe?.kind === kind);

/** Was this output made from bytes that have been replaced since? */
function outputIsStale(file: FileStatusInput, output: FileStatusInput, cutout: FileStatusInput | undefined): boolean {
  const { recipe } = output;
  if (recipe === null) return false;
  const madeFromCutout = recipe.kind === "crop" && recipe.params.uid_cutout !== null;
  // A crop naming a cutout that is no longer the one there was made from the old one.
  if (madeFromCutout && recipe.params.uid_cutout !== cutout?.uid) return true;
  const source = madeFromCutout ? cutout : file;
  return source?.file != null && source.file.sha256 !== recipe.source_hash;
}

/** A file's state, computed from what the records hold. Nothing stores it. */
export function fileStatus(file: FileStatusInput, { outputs, live_source_hash }: FileStatusFacts): FileStatus {
  const requested = file.image?.requested ?? null;
  const cutout = outputOf(outputs, "remove_background");
  const wanted = [
    ...(requested?.remove_background ? [cutout] : []),
    ...(requested?.trim ? [outputOf(outputs, "crop")] : []),
  ];
  const made = wanted.filter((output) => output !== undefined);

  if (file.failure !== null || made.some((output) => output.failure !== null)) return "failed";
  if (made.length < wanted.length) return "processing";
  if (requested !== null && isPublicFile(file) && file.image?.alt.trim() === "") return "needs_alt";
  if (live_source_hash !== undefined && isSourceHashStale(file.recipe?.source_hash, live_source_hash)) return "stale";
  return made.some((output) => outputIsStale(file, output, cutout)) ? "stale" : "ready";
}

// ── A kit's linked copy ─────────────────────────────────────────────

/**
 * The fields a kit's copy of a photo follows its component's in, for
 * `mergeSharedFields`: read off the `propagate` tags on `FileSchema`, so there is
 * no list to drift. The bytes, dimensions and placeholder move as one group.
 *
 * The copy's OUTPUTS are not part of this: they are records of their own.
 *
 * @throws Error when a field of `FileSchema` carries no tag.
 */
export function fileCopySharedFields(): readonly SharedField[] {
  return schemaPairFields("file → linked copy", FileSchema, FileSchema).doc;
}
