/**
 * File document schema — Firestore collection: files
 *
 * One record per stored file, uploaded or generated: a supplier's PDF, a damage
 * photo, a product photo and its cutout, a saved quote, a statement, an invoice
 * PDF, a packing list.
 *
 * ## Where a file hangs
 *
 * `path` is a self-inclusive chain, on the organization tree's pattern: the
 * business record, then the original file, then (for an output) the file made
 * from it. Root, parent and depth are read off it. Two mirrors are stored for
 * Firestore, which cannot look inside it: `query_by_path` and `root_collection`.
 * `computeFilePath` (`utils/files.ts`) is its one author.
 *
 * | | path |
 * |---|---|
 * | a damage photo | `out-of-service/abc`, `files/f1` |
 * | its cutout | `out-of-service/abc`, `files/f1`, `files/f2` |
 * | a crop of that cutout | `out-of-service/abc`, `files/f1`, `files/f3` |
 *
 * An output always hangs off the ORIGINAL, never off another output; a crop
 * names its cutout in `recipe.params`.
 *
 * ## What is computed, not stored
 *
 * - **Kind** — {@link fileKindOf}: the recipe's, or the file key's.
 * - **Status** — `fileStatus` (`utils/files.ts`), from the file and its outputs.
 * - **Who may read it** — `filePermissions` (`utils/files.ts`), from the root.
 *
 * `customer_scope` is the exception: a Firestore rule has no lookups left to read
 * the root with, so the facts that decide customer access are copied here, and
 * recomputed whole whenever the root's change.
 *
 * ## Customers read this document whole
 *
 * A rules read grant covers every field, so nothing internal belongs here
 * (`tests/customer-document-fields.test.ts`).
 */
import { z } from "zod";
import {
  CardId,
  FileId,
  FirestoreId,
  NUMBERED_FILE_KINDS,
  type NumberedFileKind,
  OutOfServiceId,
} from "./_uid.ts";
import {
  ActorRef,
  type ActorRefType,
  FirestoreTimestamp,
  type FirestoreTimestampType,
  OrgPathNode,
  type OrgPathNodeType,
  TimestampFields,
} from "./common.ts";
import {
  FILE_RETENTION,
  FILE_ROOT_COLLECTIONS,
  FILE_ROOTS,
  type FileOriginalKind,
  type FileOutputKind,
  type FileRecordKind,
  type FileRootCollection,
} from "./_file-roots.ts";
import { FILE_KIND_CONTRACTS, type FileKind, FileRecordKey, parseFileKey, Sha256Hex } from "./file-key.ts";
import type { OrganizationPermission } from "./permissions.ts";
import { type StatementRequestSnapshot, StatementRequestSnapshotSchema } from "./reporting.ts";
import { ROW_ACCESS } from "./_row-access.ts";
import { type RenderParamsContext, RenderParamsContextSchema } from "./template-version.ts";

// ── The tree ────────────────────────────────────────────────────────

/** The business record a file hangs from. */
export interface FileRootNode {
  collection: FileRootCollection;
  uid: string;
}
/** A file, as a node of a path. */
export interface FileSelfNode {
  collection: "files";
  uid: string;
}
/** One node of a file's `path`. */
export type FilePathNodeType = FileRootNode | FileSelfNode;

/** A node whose uid takes its own collection's id form. */
const node = <C extends string>(collection: C, uid: z.ZodType<string>) =>
  z.strictObject({ collection: z.literal(collection), uid });

/** Zod schema for {@link FilePathNodeType}. */
export const FilePathNode: z.ZodType<FilePathNodeType> = z.discriminatedUnion("collection", [
  node("orders", FirestoreId),
  node("fulfillments", FirestoreId),
  node("invoices", FirestoreId),
  node("organizations", FirestoreId),
  node("out-of-service", OutOfServiceId),
  node("purchases", FirestoreId),
  node("purchase-bills", FirestoreId),
  node("purchase-receipts", FirestoreId),
  node("cards", CardId),
  node("recurrences", FirestoreId),
  node("products", FirestoreId),
  node("files", FileId),
]);

/** Original and output: the most file nodes a path may hold, after its root. */
const MAX_FILE_DEPTH = 3;

/**
 * One node as `query_by_path` stores it: `collection:uid`. Firestore ids are
 * unique only within a collection, so the mirror carries both.
 */
export function fileNodeKey(ref: { collection: string; uid: string }): string {
  return `${ref.collection}:${ref.uid}`;
}

// ── Numbered files ──────────────────────────────────────────────────

/** What a numbered file's uid says. */
export interface NumberedFile {
  kind: NumberedFileKind;
  /** The order, organization or invoice it is numbered under. */
  uid_root: string;
  sequence: number;
}

/** The uid of a numbered file: `{kind}-{root uid}-v{N}`. Throws on parts that make no uid. */
export function numberedFileUid({ kind, uid_root, sequence }: NumberedFile): string {
  const uid = `${kind}-${uid_root}-v${sequence}`;
  if (parseNumberedFileUid(uid) === null) throw new Error(`not a numbered file uid: ${uid}`);
  return uid;
}

/** Read a numbered file's uid back, or `null` when it is any other uid. */
export function parseNumberedFileUid(uid: string): NumberedFile | null {
  const [name, uid_root, number, ...rest] = uid.split("-");
  const kind = NUMBERED_FILE_KINDS.find((candidate) => candidate === name);
  if (kind === undefined || uid_root === undefined || number === undefined || rest.length > 0) return null;
  if (!FirestoreId.safeParse(uid_root).success || !/^v[1-9][0-9]*$/.test(number)) return null;
  const sequence = Number(number.slice(1));
  return Number.isSafeInteger(sequence) ? { kind, uid_root, sequence } : null;
}

// ── The stored object ───────────────────────────────────────────────

/** The object in R2 this record names. Other records may name it too. */
export interface StoredFile {
  file_key: string;
  content_type: string;
  bytes: number;
  sha256: string;
}

/** Zod schema for {@link StoredFile}. */
export const StoredFileSchema: z.ZodType<StoredFile> = z.strictObject({
  file_key: FileRecordKey,
  content_type: z.string().min(1).max(120),
  bytes: z.int().min(1),
  sha256: Sha256Hex,
}).superRefine((file, ctx) => {
  const parsed = parseFileKey(file.file_key);
  if (parsed === null) return;
  const contract = FILE_KIND_CONTRACTS[parsed.kind];
  if (file.content_type !== parsed.content_type) {
    ctx.addIssue({ code: "custom", path: ["content_type"], message: "content_type must be the type file_key names" });
  }
  if (file.bytes > contract.max_bytes) {
    ctx.addIssue({ code: "custom", path: ["bytes"], message: `a ${parsed.kind} is at most ${contract.max_bytes} bytes` });
  }
  if (contract.content_addressed && parsed.name !== file.sha256) {
    ctx.addIssue({ code: "custom", path: ["sha256"], message: "sha256 must be the hash file_key names" });
  }
});

// ── Recipes ─────────────────────────────────────────────────────────

/** What every rendered document records about its render. */
export interface DocumentRecipeCore {
  /**
   * The `templates-versions` uid that rendered it — `params_context`'s, so
   * `null` exactly when that was not recorded.
   */
  template_version: string | null;
  /**
   * The params it was ACTUALLY rendered at: the map `resolveRenderParams`
   * returned, handed back rather than re-derived. `{}` means none were recorded.
   */
  params: Record<string, boolean>;
  /**
   * The param DECLARATION `params` was resolved against. `null` = not recorded.
   * On a saved document that reads as current; on a packing list, which is
   * rendered on read, it reads as stale.
   */
  params_context: RenderParamsContext | null;
}

/** A saved version of an order's quote. */
export interface QuoteRecipe extends DocumentRecipeCore {
  kind: "quote";
  sequence: number;
  /** `documentSourceHash("order", …)` of the order it was rendered from. */
  source_hash: string;
}

/** A saved version of an invoice's PDF. */
export interface InvoiceRecipe extends DocumentRecipeCore {
  kind: "invoice";
  sequence: number;
  /** `documentSourceHash("invoice", …)` of the invoice it was rendered from. */
  source_hash: string;
}

/**
 * A saved organization statement.
 *
 * 🔴 **It cannot be rendered again**: it folds a journal that has moved since, so
 * this is the only record of what the customer was sent. That is why it carries
 * what it said ({@link request}, {@link closing_balance_cents}) and why it has no
 * `source_hash` to go stale against.
 */
export interface StatementRecipe extends DocumentRecipeCore {
  kind: "statement";
  sequence: number;
  source_hash: null;
  /**
   * The statement's GLOBAL number, printed on the page: "which statement", where
   * `sequence` is "which save of this organization's". Gaps are expected.
   */
  number: number;
  /** What was asked for. */
  request: StatementRequestSnapshot;
  /**
   * Every organization node whose invoices or settlements count toward ANY number
   * on the statement, a balance brought forward included. Sorted and unique, and
   * frozen: it says what this page added up. `[]` means none, or not known.
   */
  uid_organizations: string[];
  /** The organization's chain as the page printed it. Frozen: a re-parent does not rewrite it. */
  organization_path: OrgPathNodeType[];
  /** The closing balance the page printed. */
  closing_balance_cents: number;
}

/** An order's packing list: a cache, rendered again on read when it is stale. */
export interface PackingListRecipe extends DocumentRecipeCore {
  kind: "packing_list";
  sequence: null;
  /** `documentSourceHash("packing-list", …)` of the order it was rendered from. */
  source_hash: string;
}

/** What both image outputs share. */
export interface ImageRecipeCore {
  sequence: null;
  template_version: null;
  params_context: null;
  /** The sha256 of the file it was made from. */
  source_hash: string;
}

/** A photo with its background removed, made from the original. */
export interface RemoveBackgroundRecipe extends ImageRecipeCore {
  kind: "remove_background";
  params: {
    /** The processing pipeline's version, which includes the model. */
    pipeline: string;
  };
}

/** The normalised image, made from a cutout or straight from the original. */
export interface CropRecipe extends ImageRecipeCore {
  kind: "crop";
  params: {
    pipeline: string;
    /** The cutout it was made from, or `null` when it was made from the original. */
    uid_cutout: string | null;
  };
}

/** How a generated file was made. Discriminated on `kind`. */
export type FileRecipe =
  | QuoteRecipe
  | InvoiceRecipe
  | StatementRecipe
  | PackingListRecipe
  | RemoveBackgroundRecipe
  | CropRecipe;
/** One recipe kind. */
export type FileRecipeKind = FileRecipe["kind"];

const documentRecipe = {
  template_version: FirestoreId.nullable(),
  params: z.record(z.string(), z.boolean()),
  // Required and NULLABLE: `null` is a real answer ("not recorded"), absent is not.
  params_context: RenderParamsContextSchema.nullable(),
};
const imageRecipe = {
  sequence: z.null(),
  template_version: z.null(),
  params_context: z.null(),
  source_hash: Sha256Hex,
};
const Sequence = z.int().min(1);
const Pipeline = z.string().min(1).max(100);

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, i) => value === b[i]);

/**
 * A statement's `customer_scope.all_nodes`: the organizations it counts, or `[]`
 * when the one it hangs from is among them. Whoever holds them all then holds that
 * one, which opens the statement by itself.
 */
export function statementScopeNodes(recipe: Pick<StatementRecipe, "uid_organizations">, uidRoot: string): string[] {
  return recipe.uid_organizations.includes(uidRoot) ? [] : [...recipe.uid_organizations];
}

/** Zod schema for {@link FileRecipe}. */
export const FileRecipeSchema: z.ZodType<FileRecipe> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("quote"), sequence: Sequence, ...documentRecipe, source_hash: z.string().min(1) }),
  z.strictObject({ kind: z.literal("invoice"), sequence: Sequence, ...documentRecipe, source_hash: z.string().min(1) }),
  z.strictObject({
    kind: z.literal("statement"),
    sequence: Sequence,
    ...documentRecipe,
    source_hash: z.null(),
    number: z.int().min(1),
    request: StatementRequestSnapshotSchema,
    uid_organizations: z.array(FirestoreId),
    organization_path: z.array(OrgPathNode).min(1).max(3),
    closing_balance_cents: z.int(),
  }),
  z.strictObject({ kind: z.literal("packing_list"), sequence: z.null(), ...documentRecipe, source_hash: z.string().min(1) }),
  z.strictObject({
    kind: z.literal("remove_background"),
    ...imageRecipe,
    params: z.strictObject({ pipeline: Pipeline }),
  }),
  z.strictObject({
    kind: z.literal("crop"),
    ...imageRecipe,
    params: z.strictObject({ pipeline: Pipeline, uid_cutout: FirestoreId.nullable() }),
  }),
]).superRefine((recipe, ctx) => {
  if (recipe.kind === "statement" && !sameList(recipe.uid_organizations, [...new Set(recipe.uid_organizations)].sort())) {
    ctx.addIssue({ code: "custom", path: ["uid_organizations"], message: "uid_organizations must be sorted, each once" });
  }
  const rendered = recipe.params_context?.uid_template_version ?? null;
  if (recipe.template_version !== rendered) {
    ctx.addIssue({
      code: "custom",
      path: ["template_version"],
      message: "template_version must be the version params_context names, and null when it names none",
    });
  }
});

/** The key kind each recipe's file is stored under. */
const KEY_KIND_OF_RECIPE: Readonly<Record<FileRecipeKind, FileKind>> = {
  quote: "quote",
  invoice: "invoice",
  statement: "statement",
  packing_list: "packing_list",
  remove_background: "image_cutout",
  crop: "image_master",
};

const OUTPUT_KINDS: readonly FileRecordKind[] = ["remove_background", "crop"] satisfies FileOutputKind[];

/** Is this kind made from another file? */
export function isFileOutputKind(kind: FileRecordKind): kind is FileOutputKind {
  return OUTPUT_KINDS.includes(kind);
}

const UPLOADED_KINDS: readonly FileRecordKind[] = ["upload", "image_original"];

/** Is this kind the bytes a person uploaded? Every other original is a document CFS rendered. */
export function isUploadedKind(kind: FileRecordKind): kind is "upload" | "image_original" {
  return UPLOADED_KINDS.includes(kind);
}

/** What {@link fileKindOf} reads. */
export interface FileKindInput {
  recipe: { kind: FileRecipeKind } | null;
  file: { file_key: string } | null;
}

/** {@link fileKindOf}, answering `null` for a record that is no legal kind. */
function readFileKind({ recipe, file }: FileKindInput): FileRecordKind | null {
  if (recipe !== null) return recipe.kind;
  const kind = file === null ? undefined : parseFileKey(file.file_key)?.kind;
  if (kind === "upload" || kind === "image_original") return kind;
  // A saved quote has a recipe, so a quote's key without one is a CRMS-era PDF.
  return kind === "quote" ? "crms_quote" : null;
}

/**
 * What a file is: its recipe's kind, or with no recipe the kind its key names. A
 * quote's key with no recipe is a `crms_quote`.
 *
 * @throws Error on a record that is no kind, which `FileSchema` refuses.
 */
export function fileKindOf(input: FileKindInput): FileRecordKind {
  const kind = readFileKind(input);
  if (kind === null) throw new Error(`file has no recipe, and no kind by its key: ${input.file?.file_key ?? "no file"}`);
  return kind;
}

// ── The image part ──────────────────────────────────────────────────

/** Who took or supplied an image. */
export const IMAGE_SOURCES = ["cfs", "manufacturer", "supplier"] as const;
/** One of {@link IMAGE_SOURCES}. */
export type ImageSource = typeof IMAGE_SOURCES[number];
/** Zod schema for {@link ImageSource}. */
export const ImageSourceEnum: z.ZodType<ImageSource> = z.enum(IMAGE_SOURCES);

/**
 * How an image came to be, in the IPTC `DigitalSourceType` vocabulary's own
 * spelling, which product feeds and image metadata read.
 */
export const IMAGE_DIGITAL_SOURCE_TYPES = [
  "digitalCapture",
  "digitalCreation",
  "compositeWithTrainedAlgorithmicMedia",
  "trainedAlgorithmicMedia",
] as const;
/** One of {@link IMAGE_DIGITAL_SOURCE_TYPES}. */
export type ImageDigitalSourceType = typeof IMAGE_DIGITAL_SOURCE_TYPES[number];
/** Zod schema for {@link ImageDigitalSourceType}. */
export const ImageDigitalSourceTypeEnum: z.ZodType<ImageDigitalSourceType> = z.enum(IMAGE_DIGITAL_SOURCE_TYPES);

/** What a product image shows. */
export const IMAGE_VIEWS = ["main", "detail", "in_use", "kit_contents"] as const;
/** One of {@link IMAGE_VIEWS}. */
export type ImageView = typeof IMAGE_VIEWS[number];
/** Zod schema for {@link ImageView}. */
export const ImageViewEnum: z.ZodType<ImageView> = z.enum(IMAGE_VIEWS);

/** Which version of an image is shown. */
export const IMAGE_DISPLAY_SOURCES = ["cutout", "original"] as const;
/** One of {@link IMAGE_DISPLAY_SOURCES}. */
export type ImageDisplaySource = typeof IMAGE_DISPLAY_SOURCES[number];
/** Zod schema for {@link ImageDisplaySource}. */
export const ImageDisplaySourceEnum: z.ZodType<ImageDisplaySource> = z.enum(IMAGE_DISPLAY_SOURCES);

/** Where the subject is, as fractions of width and height. */
export interface ImageFocalPoint {
  x: number;
  y: number;
}

/** The processing an operator asked for. Each `true` is one output that should exist. */
export interface ImageRequest {
  /** A `remove_background` output. */
  remove_background: boolean;
  /** A `crop` output. */
  trim: boolean;
}

/**
 * The image part of a file, on every image, outputs included.
 *
 * Only the ORIGINAL describes the photo. An output states its own size and
 * placeholder, and every descriptive field is empty on it: a second copy could
 * only disagree.
 */
export interface FileImage {
  width: number;
  height: number;
  /** A tiny blurred placeholder, base64. `null` until one is made. */
  thumbhash: string | null;
  /** Alt text. `""` when there is none, which a public image may not have. */
  alt: string;
  /** Who to credit. Required when `source` is not `cfs`. */
  credit: string | null;
  source: ImageSource | null;
  view: ImageView | null;
  focal_point: ImageFocalPoint | null;
  digital_source_type: ImageDigitalSourceType | null;
  display_source: ImageDisplaySource | null;
  requested: ImageRequest | null;
}

// Every field carries a `propagate` tag: a kit's linked copy follows its
// component through the shared-field merge, which refuses an untagged one. What
// must move together shares a group, or a merge could take half from each side.
const FOLLOWS = { propagate: true };
const SHOT = { propagate: true, shared_group: "image_bytes" };

/** Zod schema for {@link FileImage}. */
export const FileImageSchema: z.ZodType<FileImage> = z.strictObject({
  width: z.int().min(1).meta(SHOT),
  height: z.int().min(1).meta(SHOT),
  thumbhash: z.string().min(1).max(100).nullable().meta(SHOT),
  alt: z.string().trim().max(300).meta({ ...FOLLOWS, pii: "none", column: true, label: "Alt Text" }),
  // A photographer's name.
  credit: z.string().trim().min(1).max(200).nullable().meta({ ...FOLLOWS, pii: "mask", column: true, label: "Credit" }),
  source: ImageSourceEnum.nullable().meta({ ...FOLLOWS, column: true, label: "Image Source" }),
  view: ImageViewEnum.nullable().meta({ ...FOLLOWS, column: true, label: "View" }),
  focal_point: z.strictObject({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).nullable()
    .meta({ ...FOLLOWS, shared: "value" }),
  digital_source_type: ImageDigitalSourceTypeEnum.nullable().meta(FOLLOWS),
  display_source: ImageDisplaySourceEnum.nullable().meta(FOLLOWS),
  requested: z.strictObject({ remove_background: z.boolean(), trim: z.boolean() }).nullable()
    .meta({ ...FOLLOWS, shared: "value" }),
});

// ── Customer access ─────────────────────────────────────────────────

/**
 * Who among customers may read this file, flat so a Firestore rule can test it
 * with no lookup: whoever holds `permission` at `node`, or at EVERY one of
 * `all_nodes`, and each of `contacts` as themselves. Produced only by
 * `fileCustomerScope`, and read by `customerMayReadFile` (`utils/files.ts`).
 */
export interface FileCustomerScope {
  permission: OrganizationPermission;
  /** The root's own organization node, or `null` when it names none. */
  node: string | null;
  /**
   * On a statement, the organizations it counts: holding them all shows every
   * invoice on it, so it opens the statement too. `[]` on every other file.
   *
   * 🔴 **`[]` grants nothing.** "Every one of none" is true, so a reader must test
   * for the empty list first.
   */
  all_nodes: string[];
  contacts: string[];
}

/** Zod schema for {@link FileCustomerScope}. */
export const FileCustomerScopeSchema: z.ZodType<FileCustomerScope> = z.strictObject({
  permission: z.enum(["orders.read", "fulfillment.read", "invoices.read"]),
  node: FirestoreId.nullable(),
  all_nodes: z.array(FirestoreId),
  contacts: z.array(FirestoreId),
}).refine((scope) => scope.node !== null || scope.contacts.length > 0, {
  message: "a scope that reaches nobody is null",
  path: ["node"],
});

// ── The document ────────────────────────────────────────────────────

/**
 * Why the image service will never process a photo. Its own refusal codes
 * (`api-cloudrun/bgremove/app.py`), so a screen can word each one. A code that is
 * not here is refused, never stored as "unknown".
 *
 * - `too_many_pixels` — larger than the service will open;
 * - `animated` — a moving image, not a photo;
 * - `undecodable` — damaged, or not a JPEG, PNG, WebP or HEIC;
 * - `no_subject` — no item was found to cut out;
 * - `output_too_large` — the result is too big to store.
 */
export const IMAGE_FAILURE_CODES = [
  "too_many_pixels",
  "animated",
  "undecodable",
  "no_subject",
  "output_too_large",
] as const;
/** One of {@link IMAGE_FAILURE_CODES}. */
export type ImageFailureCode = typeof IMAGE_FAILURE_CODES[number];
/** Zod schema for {@link ImageFailureCode}. */
export const ImageFailureCodeEnum: z.ZodType<ImageFailureCode> = z.enum(IMAGE_FAILURE_CODES);

/** Why a recipe produced nothing the last time it ran. Only an image output can fail. */
export interface FileFailure {
  at: FirestoreTimestampType;
  code: ImageFailureCode;
  /** The service's own words, for whoever investigates. */
  error: string;
}

/** One stored file. */
export interface FileDoc {
  /** An auto-id, or `{kind}-{root uid}-v{N}` for a numbered file. */
  uid: string;
  /** Root record, then original, then output. Self-inclusive. */
  path: FilePathNodeType[];
  /** `path` as `collection:uid` strings, for `array-contains`. */
  query_by_path: string[];
  /**
   * `path[0].collection`, mirrored for the Firestore rules. A rule can allow a
   * LIST only when the query itself constrains the field the rule reads, and no
   * query can constrain a field inside an array element.
   *
   * ⚠️ It says where the file hangs, never who may read it: that is
   * `FILE_ROOTS`'s, so a root's permission can change without touching a file.
   */
  root_collection: FileRootCollection;
  /** The bytes. `null` only on an output that failed, which has none. */
  file: StoredFile | null;
  filename: string;
  /** How it was made, or `null` when nobody here made it. */
  recipe: FileRecipe | null;
  image: FileImage | null;
  failure: FileFailure | null;
  /**
   * An operator shared this upload with the customer. Always `false` on a
   * rendered document, which a customer sees wherever they see its root. An
   * output takes its original's.
   */
  shared_with_customer: boolean;
  customer_scope: FileCustomerScope | null;
  /** On a kit's linked copy: the component's file it follows. */
  uid_copied_from: string | null;
  /** Optimistic-lock version. It numbers nothing a person sees: `recipe.sequence` does. */
  version: number;
  created_by: ActorRefType;
  updated_by: ActorRefType;
  deleted_at: FirestoreTimestampType | null;
  /** `null` beside a `deleted_at` when nobody recorded who. */
  deleted_by: ActorRefType | null;
  /**
   * When a deleted file goes for good. A delete sets it to the end of its days to
   * be restored ({@link FILE_RETENTION}), "Delete permanently" sets it to now, and
   * a restore clears it. From then on no page lists the file, and it cannot be
   * restored.
   *
   * Set exactly on a deleted file whose kind is purged. `null` otherwise, on an
   * image output too: it goes with its original, whose date is the one to read.
   *
   * ⚠️ Not `expires_at`, the field Firestore's own TTL deletes by: that would drop
   * the record and leave its stored object behind.
   */
  purge_at: FirestoreTimestampType | null;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

type Issue = (path: (string | number)[], message: string) => void;

/** `path` agrees with itself, with `uid` and with its mirror. Returns the root, or `null` when there is none to judge by. */
function checkFilePath(doc: FileDoc, issue: Issue): FileRootNode | null {
  const [root, ...files] = doc.path;
  const mirror = doc.path.map(fileNodeKey);
  if (doc.query_by_path.length !== mirror.length || doc.query_by_path.some((key, i) => key !== mirror[i])) {
    issue(["query_by_path"], "query_by_path must be path, each node as collection:uid");
  }
  files.forEach((entry, i) => {
    if (entry.collection !== "files") issue(["path", i + 1], "only the first node may be a business record");
  });
  const last = doc.path[doc.path.length - 1];
  if (last === undefined || last.collection !== "files" || last.uid !== doc.uid) {
    issue(["path"], "the last node must be this file");
  }
  if (new Set(mirror).size !== mirror.length) issue(["path"], "a file cannot be its own ancestor");
  if (root === undefined || root.collection === "files") {
    issue(["path", 0], "the first node must be a business record");
    return null;
  }
  if (doc.root_collection !== root.collection) {
    issue(["root_collection"], "root_collection must be the collection path starts at");
  }
  return root;
}

/** The kind fits the root, the depth, the key and the uid. */
function checkFileKind(doc: FileDoc, root: FileRootNode, kind: FileRecordKind, issue: Issue): void {
  if (isFileOutputKind(kind)) {
    if (doc.path.length !== MAX_FILE_DEPTH) issue(["path"], `a ${kind} output hangs from the file it was made from`);
  } else {
    if (doc.path.length !== MAX_FILE_DEPTH - 1) issue(["path"], `a ${kind} hangs straight from its record`);
    const accepted: readonly FileOriginalKind[] = FILE_ROOTS[root.collection].kinds;
    if (!accepted.includes(kind)) issue(["path", 0], `${root.collection} takes no ${kind}`);
  }

  const key = doc.file === null ? null : parseFileKey(doc.file.file_key);
  if (key !== null) {
    if (doc.recipe !== null && key.kind !== KEY_KIND_OF_RECIPE[doc.recipe.kind]) {
      issue(["file", "file_key"], `a ${doc.recipe.kind} is stored under a ${KEY_KIND_OF_RECIPE[doc.recipe.kind]} key`);
    }
    if (key.owner !== null && key.owner !== root.uid) issue(["file", "file_key"], "file_key must sit under this file's root");
  }

  if (doc.recipe?.kind === "crop" && doc.recipe.params.uid_cutout === doc.uid) {
    issue(["recipe", "params", "uid_cutout"], "a crop cannot be made from itself");
  }

  const named = parseNumberedFileUid(doc.uid);
  const sequence = doc.recipe?.sequence ?? null;
  if (sequence === null) {
    if (named !== null) issue(["uid"], `a ${kind} has no number, so its uid is an auto-id`);
  } else if (named === null || named.kind !== kind || named.uid_root !== root.uid || named.sequence !== sequence) {
    issue(["uid"], "a numbered file's uid must be its kind, root and sequence");
  }
}

/** The image part is there for an image, and says what its place in the tree lets it. */
function checkFileImage(doc: FileDoc, root: FileRootNode, kind: FileRecordKind, issue: Issue): void {
  const { image, file } = doc;
  if ((image !== null) !== (file !== null && file.content_type.startsWith("image/"))) {
    issue(["image"], "an image file has an image part, and nothing else does");
  }
  if (doc.uid_copied_from !== null) {
    if (root.collection !== "products" || isFileOutputKind(kind)) {
      issue(["uid_copied_from"], "only a product's original photo is a linked copy");
    }
    if (doc.uid_copied_from === doc.uid) issue(["uid_copied_from"], "a file cannot be a copy of itself");
  }
  if (image === null) return;

  const { alt, credit, source, view, focal_point, digital_source_type, display_source, requested } = image;
  if (isFileOutputKind(kind)) {
    const stated = { credit, source, view, focal_point, digital_source_type, display_source, requested };
    for (const [field, value] of Object.entries(stated)) {
      if (value !== null) issue(["image", field], "the original describes the photo; an output states nothing");
    }
    if (alt !== "") issue(["image", "alt"], "the original describes the photo; an output states nothing");
    return;
  }

  for (const [field, value] of Object.entries({ source, display_source, requested })) {
    if (value === null) issue(["image", field], "an original image must state this");
  }
  if (source !== null && source !== "cfs" && credit === null) {
    issue(["image", "credit"], "an image CFS did not make must credit its source");
  }
  if (FILE_ROOTS[root.collection].public) {
    if (alt.trim() === "") issue(["image", "alt"], "a public image must have alt text");
    if (view === null) issue(["image", "view"], "a public image must say what it shows");
    if (digital_source_type === null) issue(["image", "digital_source_type"], "a public image must say how it was made");
  }
}

/** Nothing reaches a customer that the root's rule, the share and the file's state do not all allow. */
function checkFileSharing(doc: FileDoc, root: FileRootNode, kind: FileRecordKind, issue: Issue): void {
  const { customer } = FILE_ROOTS[root.collection].access;
  const followsRoot = !isUploadedKind(kind) && !isFileOutputKind(kind);
  if (doc.shared_with_customer && followsRoot) {
    issue(["shared_with_customer"], "a rendered document follows its root and is never shared by hand");
  }
  if (doc.shared_with_customer && customer === null) {
    issue(["shared_with_customer"], `no customer reads a file under ${root.collection}`);
  }

  const scope = doc.customer_scope;
  if (scope === null) return;
  if (customer === null) issue(["customer_scope"], `no customer reads a file under ${root.collection}`);
  else if (scope.permission !== ROW_ACCESS[customer].permission) {
    issue(["customer_scope", "permission"], `this file is read under ${ROW_ACCESS[customer].permission}`);
  } else if (ROW_ACCESS[customer].own === "none" && scope.contacts.length > 0) {
    issue(["customer_scope", "contacts"], "nobody reads this file as themselves");
  }
  const statement = doc.recipe?.kind === "statement" ? doc.recipe : null;
  if (statement !== null && scope.node !== root.uid) {
    issue(["customer_scope", "node"], "a statement is read at the organization it hangs from");
  }
  const allNodes = statement === null ? [] : statementScopeNodes(statement, root.uid);
  if (!sameList(scope.all_nodes, allNodes)) {
    issue(
      ["customer_scope", "all_nodes"],
      statement === null
        ? "only a statement is read by holding several organizations"
        : "all_nodes must be the organizations the statement counts, and empty when its own is one of them",
    );
  }
  if (!followsRoot && !doc.shared_with_customer) issue(["customer_scope"], "an unshared upload is staff-only");
  if (doc.deleted_at !== null) issue(["customer_scope"], "a deleted file is staff-only");
  if (doc.failure !== null) issue(["customer_scope"], "a failed file is staff-only");
}

/** A deleted file of a kind that is purged says when it goes, and no other file does. */
function checkFilePurge(doc: FileDoc, kind: FileRecordKind, issue: Issue): void {
  const purged = doc.deleted_at !== null && FILE_RETENTION[kind].after_delete === "purge";
  if (purged && doc.purge_at === null) issue(["purge_at"], `a deleted ${kind} must say when it goes for good`);
  if (!purged && doc.purge_at !== null) {
    issue(["purge_at"], doc.deleted_at === null ? "a file nobody deleted is never purged" : `a ${kind} is never purged by itself`);
  }
}

/**
 * Every rule that reads ONE file. What needs its parent, its root or its outputs
 * is the writer's (`computeFilePath`, `fileCustomerScope`, `utils/files.ts`).
 */
function checkFile(doc: FileDoc, ctx: z.RefinementCtx): void {
  const issue: Issue = (path, message) => ctx.addIssue({ code: "custom", path, message });
  if (doc.deleted_by !== null && doc.deleted_at === null) issue(["deleted_by"], "a file nobody deleted has no deleted_by");

  const kind = readFileKind(doc);
  if (doc.file === null && doc.failure === null) issue(["file"], "only a failed file has no stored object");
  else if (kind === null) issue(["recipe"], "a file under this key was made by a recipe, and must state it");
  if (doc.failure !== null && (kind === null || !isFileOutputKind(kind))) {
    issue(["failure"], "only an image output can fail: nothing else is recorded before it exists");
  }

  const root = checkFilePath(doc, issue);
  if (root === null || kind === null) return;
  checkFileKind(doc, root, kind, issue);
  checkFileImage(doc, root, kind, issue);
  checkFileSharing(doc, root, kind, issue);
  checkFilePurge(doc, kind, issue);
}

const OWN = { propagate: false };

/** Zod schema for {@link FileDoc}. */
export const FileSchema: z.ZodType<FileDoc> = z.strictObject({
  uid: FileId.meta(OWN),
  path: z.array(FilePathNode).min(2).max(MAX_FILE_DEPTH).meta(OWN),
  query_by_path: z.array(z.string()).meta(OWN),
  root_collection: z.enum(FILE_ROOT_COLLECTIONS).meta(OWN),
  file: StoredFileSchema.nullable().meta({ ...SHOT, shared: "value" }),
  filename: z.string().min(1).max(260).meta({ ...OWN, pii: "mask", column: true, label: "Filename" }),
  recipe: FileRecipeSchema.nullable().meta(OWN),
  image: FileImageSchema.nullable(),
  failure: z.strictObject({ at: FirestoreTimestamp, code: ImageFailureCodeEnum, error: z.string().min(1).max(500) }).nullable().meta(OWN),
  shared_with_customer: z.boolean().meta({ ...OWN, column: true, label: "Shared With Customer" }),
  customer_scope: FileCustomerScopeSchema.nullable().meta(OWN),
  uid_copied_from: FirestoreId.nullable().meta(OWN),
  version: z.int().min(0).meta(OWN),
  created_by: ActorRef.meta({ ...OWN, column: true, label: "Created By" }),
  updated_by: ActorRef.meta({ ...OWN, column: true, label: "Updated By" }),
  deleted_at: FirestoreTimestamp.nullable().meta({ ...OWN, column: true, label: "Deleted" }),
  deleted_by: ActorRef.nullable().meta({ ...OWN, column: true, label: "Deleted By" }),
  purge_at: FirestoreTimestamp.nullable().meta(OWN),
  created_at: TimestampFields.created_at.meta(OWN),
  updated_at: TimestampFields.updated_at.meta(OWN),
}).superRefine(checkFile).meta({
  title: "File",
  collection: "files",
  displayDefaults: {
    columns: ["filename", "created_by", "created_at"],
    filters: {},
    sort: { column: "created_at", direction: "desc" },
  },
});
