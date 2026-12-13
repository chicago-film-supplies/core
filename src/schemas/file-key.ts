/**
 * File keys — where a private file sits in the R2 bucket behind `files.`.
 *
 * A key is the whole reference: a document stores it as `file_key`, the API
 * signs a link to it, and the bucket is listed by it. So a key names its kind
 * and, where one exists, its owning document.
 *
 * | Kind | Key |
 * |---|---|
 * | `quote` | `quotes/{order uid}/{uuid}.pdf` |
 * | `invoice` | `invoices/{invoice uid}/{uuid}.pdf` |
 * | `statement` | `statements/{uuid}.pdf` |
 * | `packing_list` | `packing-lists/{order uid}/{uuid or sha256}.pdf` |
 * | `card` | `cards/{uuid}.{pdf,png,jpg,webp}` |
 * | `golden_diff` | `golden-diffs/{uuid}.png` |
 *
 * - **Make a key with its builder, never by hand.** Each parses its own output.
 * - **A statement key carries no organization uid**, so a link to one does not
 *   reveal who it is for.
 * - **Uuids are lowercase only.** R2 keys are case-sensitive and `z.uuid()` is
 *   not, so one file could otherwise have two keys.
 * - The `files.` Worker holds a copy of these shapes
 *   (`api-cloudrun/infra/cloudflare-files/files-worker.js`), because Terraform
 *   uploads it without a build. An api-cloudrun test checks that they agree.
 *
 * @module
 */
import { z } from "zod";
import { FirestoreId } from "./_uid.ts";

/** What a stored file is. Decides its key prefix, its types and its size limit. */
export const FILE_KINDS: readonly ["quote", "invoice", "statement", "packing_list", "card", "golden_diff"] = [
  "quote",
  "invoice",
  "statement",
  "packing_list",
  "card",
  "golden_diff",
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
}

const MIB = 1024 * 1024;
const PDF: FileType = { ext: "pdf", content_type: "application/pdf" };
const PNG: FileType = { ext: "png", content_type: "image/png" };
const JPG: FileType = { ext: "jpg", content_type: "image/jpeg" };
const WEBP: FileType = { ext: "webp", content_type: "image/webp" };

/**
 * The contract for every {@link FileKind}.
 *
 * Limits sit well above the largest file stored on 2026-12-13: 184,147 bytes
 * for a document and 532,422 for a golden PNG.
 */
export const FILE_KIND_CONTRACTS: Readonly<Record<FileKind, FileKindContract>> = {
  quote: { prefix: "quotes", types: [PDF], max_bytes: 5 * MIB },
  invoice: { prefix: "invoices", types: [PDF], max_bytes: 5 * MIB },
  statement: { prefix: "statements", types: [PDF], max_bytes: 5 * MIB },
  packing_list: { prefix: "packing-lists", types: [PDF], max_bytes: 5 * MIB },
  card: { prefix: "cards", types: [PDF, PNG, JPG, WEBP], max_bytes: 10 * MIB },
  golden_diff: { prefix: "golden-diffs", types: [PNG], max_bytes: 5 * MIB },
};

const lowercaseUuid = z.string().regex(
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
);
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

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
  z.union([lowercaseUuid, sha256Hex]),
);
/** `cards/{uuid}.{ext}` — a file that belongs to a card and to no other document. */
export const CardFileKey: z.ZodType<string> = keyOf("card", lowercaseUuid);
/** `golden-diffs/{uuid}.png` */
export const GoldenDiffFileKey: z.ZodType<string> = keyOf("golden_diff", lowercaseUuid);

/** What an order document points at: its packing list, or a CRMS-era quote. */
export const OrderDocumentFileKey: z.ZodType<string> = z.union([PackingListFileKey, QuoteFileKey], {
  error: "Must be a packing list or quote file key",
});

/**
 * What a card may attach: its own file, or another document's. Golden PNGs are
 * review images, not documents, so they are left out.
 */
export const AttachmentFileKey: z.ZodType<string> = z.union([
  QuoteFileKey,
  InvoiceFileKey,
  StatementFileKey,
  PackingListFileKey,
  CardFileKey,
], { error: "Must be a document file key" });

/** Any file key. */
export const FileKey: z.ZodType<string> = z.union([AttachmentFileKey, GoldenDiffFileKey], {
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

/** The key of a file that belongs to a card. */
export function cardFileKey(uuid: string, ext: string): string {
  return CardFileKey.parse(`cards/${uuid}.${ext}`);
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
 * It cannot tell a saved quote from a CRMS-era one: both are `quote`.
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
