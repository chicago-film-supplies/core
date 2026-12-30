/**
 * Files to test with: one legal document per kind, built by the same authors the
 * writers use. A test plants its defect in one of these, so the refusal it sees
 * can only be for that defect.
 */
import {
  type FileDoc,
  type FileImage,
  type FileRecipe,
  type FileRootNode,
  type NumberedFileKind,
  numberedFileUid,
  type StatementRecipe,
} from "../../src/schemas/mod.ts";
import {
  imageCutoutFileKey,
  imageMasterFileKey,
  imageOriginalFileKey,
  invoiceFileKey,
  packingListFileKey,
  parseFileKey,
  quoteFileKey,
  statementFileKey,
  uploadFileKey,
} from "../../src/schemas/file-key.ts";
import { computeFilePath } from "../../src/utils/files.ts";
import { fid } from "./ids.ts";
import { mockTimestamp } from "./timestamp.ts";

export const ACTOR = { uid: fid("actor") };
export const SESSION = "8f14e45f-ceea-467f-a8c1-0123456789ab";
const FILE_UUID = "11111111-2222-4333-8444-555555555555";

/** A distinct, legal sha256 per hex digit. */
export const sha = (digit: string): string => digit.repeat(64);

/** The stored object a key names, with a hash that agrees where the key carries one. */
export function stored(file_key: string, bytes = 1000): NonNullable<FileDoc["file"]> {
  const parsed = parseFileKey(file_key);
  if (parsed === null) throw new Error(`not a file key: ${file_key}`);
  const sha256 = /^[0-9a-f]{64}$/.test(parsed.name) ? parsed.name : sha("f");
  return { file_key, content_type: parsed.content_type, bytes, sha256 };
}

const PHOTO: FileImage = {
  width: 800,
  height: 600,
  thumbhash: null,
  alt: "A radio in its charger",
  credit: null,
  source: "cfs",
  view: "main",
  background: "auto",
  focal_point: null,
  digital_source_type: "digitalCapture",
  display_source: "original",
  requested: { remove_background: false, trim: false },
};

/** What an output states: its own size, and nothing about the photo. */
const OUTPUT_IMAGE: FileImage = {
  width: 700,
  height: 500,
  thumbhash: null,
  alt: "",
  credit: null,
  source: null,
  view: null,
  background: null,
  focal_point: null,
  digital_source_type: null,
  display_source: null,
  requested: null,
};

/** A photo's image part, with `over` on top. */
export const photo = (over: Partial<FileImage> = {}): FileImage => ({ ...PHOTO, ...over });
/** An output's image part, with `over` on top. */
export const outputImage = (over: Partial<FileImage> = {}): FileImage => ({ ...OUTPUT_IMAGE, ...over });

type Parts = Partial<Omit<FileDoc, "uid" | "path" | "query_by_path" | "root_collection">>;

function build(uid: string, parent: FileRootNode | FileDoc, parts: Parts & Pick<FileDoc, "file">): FileDoc {
  return {
    uid,
    ...computeFilePath({ uid }, parent),
    filename: "file.pdf",
    recipe: null,
    image: null,
    failure: null,
    shared_with_customer: false,
    customer_scope: null,
    uid_copied_from: null,
    version: 0,
    created_by: ACTOR,
    updated_by: ACTOR,
    deleted_at: null,
    deleted_by: null,
    purge_at: null,
    created_at: mockTimestamp,
    updated_at: mockTimestamp,
    ...parts,
  };
}

/** A PDF somebody uploaded. */
export const upload = (root: FileRootNode, parts: Parts = {}): FileDoc =>
  build(fid("upload"), root, { file: stored(uploadFileKey(sha("a"), "pdf")), ...parts });

/** A photo somebody uploaded, as evidence. */
export const uploadedPhoto = (root: FileRootNode, parts: Parts = {}): FileDoc =>
  build(fid("photo"), root, { file: stored(uploadFileKey(sha("a"), "jpg")), image: photo(), ...parts });

/** A product's photo. */
export const productPhoto = (parts: Parts = {}): FileDoc =>
  build(fid("photo"), { collection: "products", uid: fid("product") }, {
    file: stored(imageOriginalFileKey(sha("a"), "heic")),
    image: photo(),
    ...parts,
  });

/** The cutout made from `original`. */
export const cutoutOf = (original: FileDoc, parts: Parts = {}): FileDoc =>
  build(fid("cutout"), original, {
    file: stored(imageCutoutFileKey(sha("b"), "webp")),
    image: outputImage(),
    recipe: {
      kind: "remove_background",
      sequence: null,
      template_version: null,
      params: { pipeline: "bgremove-1" },
      params_context: null,
      source_hash: original.file?.sha256 ?? sha("0"),
    },
    ...parts,
  });

/** The normalised image made from `original`, or from its `cutout`. */
export const cropOf = (original: FileDoc, cutout: FileDoc | null, parts: Parts = {}): FileDoc =>
  build(fid("crop"), original, {
    file: stored(imageMasterFileKey(sha("c"))),
    image: outputImage(),
    recipe: {
      kind: "crop",
      sequence: null,
      template_version: null,
      params: { pipeline: "bgremove-1", uid_cutout: cutout?.uid ?? null },
      params_context: null,
      source_hash: (cutout ?? original).file?.sha256 ?? sha("0"),
    },
    ...parts,
  });

const RENDER = {
  template_version: fid("template"),
  params: { hide_zero_priced_components: true },
  params_context: { uid_template_version: fid("template"), params: [] },
};

/** A recipe of each numbered kind, at `sequence`. */
export const numberedRecipe = {
  quote: (sequence: number): FileRecipe => ({ kind: "quote", sequence, ...RENDER, source_hash: "1:abc" }),
  invoice: (sequence: number): FileRecipe => ({ kind: "invoice", sequence, ...RENDER, source_hash: "1:abc" }),
  statement: (sequence: number): StatementRecipe => ({
    kind: "statement",
    sequence,
    ...RENDER,
    source_hash: null,
    number: 12,
    request: {
      subtree: true,
      format: "open_item",
      from_date: null,
      to_date: null,
      as_of_payment_date: "2026-12-30T00:00:00.000-06:00",
      anchor: "due_date",
    },
    uid_organizations: [],
    organization_path: [{ uid: fid("organization"), name: "Fixture Org", derived: false }],
    closing_balance_cents: 12_500,
  }),
};

const NUMBERED: Record<NumberedFileKind, { root: FileRootNode; key: string }> = {
  quote: { root: { collection: "orders", uid: fid("order") }, key: quoteFileKey(fid("order"), FILE_UUID) },
  invoice: { root: { collection: "invoices", uid: fid("invoice") }, key: invoiceFileKey(fid("invoice"), FILE_UUID) },
  statement: { root: { collection: "organizations", uid: fid("organization") }, key: statementFileKey(FILE_UUID) },
};

/** A saved quote, statement or invoice PDF. */
export function numbered(kind: NumberedFileKind, sequence = 3, parts: Parts = {}): FileDoc {
  const { root, key } = NUMBERED[kind];
  return build(numberedFileUid({ kind, uid_root: root.uid, sequence }), root, {
    file: stored(key),
    recipe: numberedRecipe[kind](sequence),
    ...parts,
  });
}

/** An order's packing list. */
export const packingList = (parts: Parts = {}): FileDoc =>
  build(fid("packing"), NUMBERED.quote.root, {
    file: stored(packingListFileKey(fid("order"), sha("d"))),
    recipe: { kind: "packing_list", sequence: null, ...RENDER, source_hash: "1:abc" },
    ...parts,
  });

/** A quote PDF from the CRMS era: a quote's key and no recipe. */
export const crmsQuote = (parts: Parts = {}): FileDoc =>
  build(fid("crms"), NUMBERED.quote.root, { file: stored(quoteFileKey(fid("order"), FILE_UUID)), ...parts });

const smallest = upload({ collection: "cards", uid: "A".repeat(20) });

/** The cross-field half of a minimal `files` fixture, for `getTestDoc`. */
export const UPLOAD_OVERRIDES: Record<string, unknown> = {
  uid: smallest.uid,
  path: smallest.path,
  query_by_path: smallest.query_by_path,
  root_collection: smallest.root_collection,
  file: smallest.file,
};
