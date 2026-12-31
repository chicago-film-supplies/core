/**
 * File keys — where a stored file sits in R2.
 *
 * A key is the whole reference to the bytes: a record stores it as `file_key`,
 * the API signs a link to it, and the bucket is listed by it. A key names its
 * kind, and one of two things besides: the document that owns the file, or the
 * hash of the file's own content.
 *
 * | Kind | Key | Audience |
 * |---|---|---|
 * | `quote` | `quotes/{order uid}/{uuid}.pdf` | private |
 * | `invoice` | `invoices/{invoice uid}/{uuid}.pdf` | private |
 * | `statement` | `statements/{uuid}.pdf` | private |
 * | `packing_list` | `packing-lists/{order uid}/{uuid or sha256}.pdf` | private |
 * | `golden_diff` | `golden-diffs/{uuid}.png` | private |
 * | `upload` | `uploads/{sha256}.{pdf,jpg,png,webp,heic}` | private |
 * | `image_original` | `image-originals/{sha256}.{jpg,png,webp,heic}` | private |
 * | `image_cutout` | `image-cutouts/{sha256}.{png,webp}` | private |
 * | `image_master` | `image-masters/{sha256}.webp` | private |
 * | `image_public` | `images/{sha256}.webp` | public |
 *
 * - **Make a key with its builder, never by hand.** Each parses its own output.
 * - **A content-addressed key names no owner.** Two records may name one object
 *   (one PDF on two bills), so an object is deleted only when no record names
 *   it. ⚠️ A packing list's sha256 is of what it was rendered FROM, not of its
 *   bytes, so that kind is not content-addressed.
 * - **A statement key carries no organization uid**, so a link to one does not
 *   reveal who it is for.
 * - **A public object is in another bucket**, behind `images.`; every private
 *   one is behind `files.` and opens only through a signed link.
 * - **Uuids and hashes are lowercase only.** R2 keys are case-sensitive and
 *   `z.uuid()` is not, so one file could otherwise have two keys.
 * - The `files.` Worker holds a copy of the private shapes
 *   (`api-cloudrun/infra/cloudflare-files/files-worker.js`), because Terraform
 *   uploads it without a build. An api-cloudrun test checks that they agree.
 *
 * @module
 */
import { z } from "zod";
import { FirestoreId } from "./_uid.ts";

/** What a stored object is. Decides its key prefix, its types, its size limit and its bucket. */
export const FILE_KINDS: readonly [
  "quote",
  "invoice",
  "statement",
  "packing_list",
  "golden_diff",
  "upload",
  "image_original",
  "image_cutout",
  "image_master",
  "image_public",
] = [
  "quote",
  "invoice",
  "statement",
  "packing_list",
  "golden_diff",
  "upload",
  "image_original",
  "image_cutout",
  "image_master",
  "image_public",
];
/** One of {@link FILE_KINDS}. */
export type FileKind = typeof FILE_KINDS[number];

/** A file extension and the one content type it stands for. */
export interface FileType {
  ext: string;
  content_type: string;
}

/** What one kind of file may be. */
export interface FileKindContract {
  /** First segment of the key, without a slash. */
  prefix: string;
  /** The extensions allowed, each with its content type. */
  types: readonly FileType[];
  /** The largest file the API stores, in bytes. */
  max_bytes: number;
  /** `public`: anyone with the URL, no signature. `private`: a signed link only. */
  audience: "private" | "public";
  /** The key's name is the sha256 of the bytes. */
  content_addressed: boolean;
}

const MIB = 1024 * 1024;
const PDF: FileType = { ext: "pdf", content_type: "application/pdf" };
const PNG: FileType = { ext: "png", content_type: "image/png" };
const JPG: FileType = { ext: "jpg", content_type: "image/jpeg" };
const WEBP: FileType = { ext: "webp", content_type: "image/webp" };
const HEIC: FileType = { ext: "heic", content_type: "image/heic" };

/** A PDF CFS renders. */
const RENDERED = { types: [PDF], max_bytes: 5 * MIB, audience: "private", content_addressed: false } as const;
/** Bytes somebody uploaded, or an image made from them. */
const ADDRESSED = { max_bytes: 20 * MIB, audience: "private", content_addressed: true } as const;

/** The contract for every {@link FileKind}. A rendered PDF's limit sits well above the largest one stored. */
export const FILE_KIND_CONTRACTS: Readonly<Record<FileKind, FileKindContract>> = {
  quote: { prefix: "quotes", ...RENDERED },
  invoice: { prefix: "invoices", ...RENDERED },
  statement: { prefix: "statements", ...RENDERED },
  packing_list: { prefix: "packing-lists", ...RENDERED },
  golden_diff: {
    prefix: "golden-diffs",
    types: [PNG],
    max_bytes: 5 * MIB,
    audience: "private",
    content_addressed: false,
  },
  upload: { prefix: "uploads", types: [PDF, JPG, PNG, WEBP, HEIC], ...ADDRESSED },
  image_original: { prefix: "image-originals", types: [JPG, PNG, WEBP, HEIC], ...ADDRESSED },
  image_cutout: { prefix: "image-cutouts", types: [PNG, WEBP], ...ADDRESSED },
  image_master: { prefix: "image-masters", types: [WEBP], ...ADDRESSED },
  image_public: { prefix: "images", types: [WEBP], ...ADDRESSED, audience: "public" },
};

const lowercaseUuid = z.string().regex(
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
);

/** A sha256 digest in lowercase hex: 64 characters. */
export const Sha256Hex: z.ZodString = z.string().length(64).regex(/^[0-9a-f]{64}$/, "Must be a sha256 in lowercase hex");

/** Base64url without padding, as binary values are sent and stored. Never empty. */
export const Base64Url: z.ZodString = z.string().regex(/^[A-Za-z0-9_-]+$/, "Must be base64url");

/** The validator for one kind: `{prefix}/…{name}.{ext}`. */
function keyOf(kind: FileKind, ...name: z.core.$ZodTemplateLiteralPart[]): z.ZodType<string> {
  const { prefix, types } = FILE_KIND_CONTRACTS[kind];
  return z.templateLiteral([`${prefix}/`, ...name, ".", z.enum(types.map((type) => type.ext))]);
}

/** `quotes/{order uid}/{uuid}.pdf` */
export const QuoteFileKey: z.ZodType<string> = keyOf("quote", FirestoreId, "/", lowercaseUuid);
/** `invoices/{invoice uid}/{uuid}.pdf` */
export const InvoiceFileKey: z.ZodType<string> = keyOf("invoice", FirestoreId, "/", lowercaseUuid);
/** `statements/{uuid}.pdf` */
export const StatementFileKey: z.ZodType<string> = keyOf("statement", lowercaseUuid);
/**
 * `packing-lists/{order uid}/{name}.pdf`. The name is a hash of what the file
 * was rendered from, or the Uploadcare uuid of a file moved from there.
 */
export const PackingListFileKey: z.ZodType<string> = keyOf(
  "packing_list",
  FirestoreId,
  "/",
  z.union([lowercaseUuid, Sha256Hex]),
);
/** `golden-diffs/{uuid}.png` */
export const GoldenDiffFileKey: z.ZodType<string> = keyOf("golden_diff", lowercaseUuid);

/** `uploads/{sha256}.{ext}` — a document or photo somebody uploaded. */
export const UploadFileKey: z.ZodType<string> = keyOf("upload", Sha256Hex);
/** `image-originals/{sha256}.{ext}` — a photo uploaded to be processed and published. */
export const ImageOriginalFileKey: z.ZodType<string> = keyOf("image_original", Sha256Hex);
/** `image-cutouts/{sha256}.{ext}` — a photo with its background removed. */
export const ImageCutoutFileKey: z.ZodType<string> = keyOf("image_cutout", Sha256Hex);
/** `image-masters/{sha256}.webp` — the normalised image every display size is made from. */
export const ImageMasterFileKey: z.ZodType<string> = keyOf("image_master", Sha256Hex);
/** `images/{sha256}.webp` — the PUBLIC copy of a product image, in the public bucket. */
export const PublicImageFileKey: z.ZodType<string> = keyOf("image_public", Sha256Hex);

/**
 * What a `files` record may name. Not a golden PNG, which is a review image and
 * belongs to its template version, and not a public copy, which is derived from
 * a master and found by its hash.
 */
export const FileRecordKey: z.ZodType<string> = z.union([
  QuoteFileKey,
  InvoiceFileKey,
  StatementFileKey,
  PackingListFileKey,
  UploadFileKey,
  ImageOriginalFileKey,
  ImageCutoutFileKey,
  ImageMasterFileKey,
], { error: "Must be the key of a file a record may name" });

/** Any file key. */
export const FileKey: z.ZodType<string> = z.union([FileRecordKey, GoldenDiffFileKey, PublicImageFileKey], {
  error: "Must be a file key",
});

/** The key of a saved quote, or of a CRMS-era one. */
export function quoteFileKey(uidOrder: string, uuid: string): string {
  return QuoteFileKey.parse(`quotes/${uidOrder}/${uuid}.pdf`);
}

/** The key of one saved invoice version. */
export function invoiceFileKey(uidInvoice: string, uuid: string): string {
  return InvoiceFileKey.parse(`invoices/${uidInvoice}/${uuid}.pdf`);
}

/** The key of a saved organization statement. */
export function statementFileKey(uuid: string): string {
  return StatementFileKey.parse(`statements/${uuid}.pdf`);
}

/** The key of a packing list. `name` is a sha256 in hex, or a moved file's uuid. */
export function packingListFileKey(uidOrder: string, name: string): string {
  return PackingListFileKey.parse(`packing-lists/${uidOrder}/${name}.pdf`);
}

/** The key of an uploaded document or photo. */
export function uploadFileKey(sha256: string, ext: string): string {
  return UploadFileKey.parse(`uploads/${sha256}.${ext}`);
}

/** The key of an uploaded photo's original. */
export function imageOriginalFileKey(sha256: string, ext: string): string {
  return ImageOriginalFileKey.parse(`image-originals/${sha256}.${ext}`);
}

/** The key of a photo with its background removed. */
export function imageCutoutFileKey(sha256: string, ext: string): string {
  return ImageCutoutFileKey.parse(`image-cutouts/${sha256}.${ext}`);
}

/** The key of a normalised image master. */
export function imageMasterFileKey(sha256: string): string {
  return ImageMasterFileKey.parse(`image-masters/${sha256}.webp`);
}

/** The key, in the PUBLIC bucket, of a product image's public copy. */
export function publicImageFileKey(sha256: string): string {
  return PublicImageFileKey.parse(`images/${sha256}.webp`);
}

/** The key of a golden visual-diff image. */
export function goldenDiffFileKey(uuid: string): string {
  return GoldenDiffFileKey.parse(`golden-diffs/${uuid}.png`);
}

/** A file key read back into its parts. */
export interface ParsedFileKey {
  kind: FileKind;
  /** The owning document's uid: an order for a quote or packing list, the invoice for an invoice. */
  owner: string | null;
  /** The file's uuid or hash. */
  name: string;
  ext: string;
  content_type: string;
}

/**
 * Read a key back into its parts, or `null` when it is not a {@link FileKey}.
 * Safe on untrusted input.
 *
 * It cannot tell a saved quote from a CRMS-era one: both are `quote`. A file
 * record can (`fileKindOf`, `schemas/file.ts`).
 */
export function parseFileKey(key: string): ParsedFileKey | null {
  if (!FileKey.safeParse(key).success) return null;
  const segments = key.split("/");
  const kind = FILE_KINDS.find((candidate) => FILE_KIND_CONTRACTS[candidate].prefix === segments[0]);
  const [name, ext] = segments[segments.length - 1].split(".");
  const type = kind && FILE_KIND_CONTRACTS[kind].types.find((candidate) => candidate.ext === ext);
  if (!kind || !type) return null;
  return { kind, owner: segments.length === 3 ? segments[1] : null, name, ext, content_type: type.content_type };
}
