/**
 * What a file may hang from, and what each root allows.
 *
 * A stored file's root is `path[0]` ({@link ./file.ts}). This table is the one
 * place that says which kinds of file a root accepts, whether its images are
 * public, which permissions staff need, and which customers may read. No
 * permission is stored on a file, so changing a root's needs no migration.
 *
 * ⚠️ {@link FILE_RETENTION} is different: a deleted file stores its `purge_at`, and
 * `FileSchema` checks it against the kind's rule. A new number of days applies to
 * later deletes only, and moving a kind on or off `purge` needs the deleted files
 * of that kind converted.
 *
 * A photo taken at a Check In or Check Out hangs from the record it is about: the
 * fulfillment, the purchase receipt, or the out-of-service record. A press is
 * not a record, so it is no root.
 *
 * INTERNAL — not an entrypoint in `deno.json`'s `exports` map. It sits in
 * `schemas/` because `FileSchema`'s refine and the activity feed read it, and
 * `schemas/` cannot import from `utils/`. `utils/files.ts` exports it.
 *
 * @module
 */
import type { FileShareContext } from "./file-settings.ts";
import type { Permission } from "./permissions.ts";
import type { RowAccessKey } from "./_row-access.ts";

/** Every collection a file may hang from. */
export const FILE_ROOT_COLLECTIONS: readonly [
  "orders",
  "fulfillments",
  "invoices",
  "organizations",
  "out-of-service",
  "purchases",
  "purchase-bills",
  "purchase-receipts",
  "cards",
  "recurrences",
  "products",
] = [
  "orders",
  "fulfillments",
  "invoices",
  "organizations",
  "out-of-service",
  "purchases",
  "purchase-bills",
  "purchase-receipts",
  "cards",
  "recurrences",
  "products",
];
/** One of {@link FILE_ROOT_COLLECTIONS}. */
export type FileRootCollection = typeof FILE_ROOT_COLLECTIONS[number];

/** A kind of file that hangs straight from its root. */
export type FileOriginalKind =
  | "upload"
  | "image_original"
  | "quote"
  | "statement"
  | "invoice"
  | "packing_list"
  | "crms_quote";
/** A kind of file made from another file, and hanging from it. */
export type FileOutputKind = "remove_background" | "crop";
/** Every kind of file a `files` record can be. Computed by `fileKindOf`, never stored. */
export type FileRecordKind = FileOriginalKind | FileOutputKind;

/** The permissions a file borrows from the record it belongs to. Asked for BESIDE the `files.*` permission. */
export interface FileAccessContract {
  /** Reads the record, so reads its files. */
  read: Permission;
  /** Attaches, edits, moves and deletes. */
  attach: Permission;
  /** The customer rule its files take, or `null` when no customer ever reads one. */
  customer: RowAccessKey | null;
  /** The `settings/files` default an upload here takes, or `null` where none can be shared. */
  share: FileShareContext | null;
}

/** What one root allows. */
export interface FileRootContract {
  /** The original files it accepts. An output is accepted wherever its original is. */
  kinds: readonly FileOriginalKind[];
  /** Its images are published to the public bucket, and so must carry alt text. */
  public: boolean;
  /** Who reaches its files. */
  access: FileAccessContract;
}

/** The contract of every root. */
export const FILE_ROOTS: Readonly<Record<FileRootCollection, FileRootContract>> = {
  orders: {
    kinds: ["upload", "quote", "packing_list", "crms_quote"],
    public: false,
    access: { read: "orders.read", attach: "orders.update", customer: "orders", share: "orders" },
  },
  fulfillments: {
    kinds: ["upload"],
    public: false,
    access: { read: "fulfillment.read", attach: "fulfillment.update", customer: "fulfillments", share: "fulfillments" },
  },
  invoices: {
    kinds: ["upload", "invoice"],
    public: false,
    access: { read: "invoices.read", attach: "invoices.update", customer: "invoices", share: "invoices" },
  },
  // Only saved statements hang from an organization, and a statement is a fold
  // of invoices. `organizations.read` would show a balance to the warehouse.
  organizations: {
    kinds: ["statement"],
    public: false,
    access: { read: "invoices.read", attach: "statements.create", customer: "statements", share: null },
  },
  "out-of-service": {
    kinds: ["upload"],
    public: false,
    access: { read: "outOfService.read", attach: "outOfService.update", customer: null, share: null },
  },
  purchases: {
    kinds: ["upload"],
    public: false,
    access: { read: "purchases.read", attach: "purchases.update", customer: null, share: null },
  },
  "purchase-bills": {
    kinds: ["upload"],
    public: false,
    access: { read: "bills.read", attach: "bills.update", customer: null, share: null },
  },
  "purchase-receipts": {
    kinds: ["upload"],
    public: false,
    access: { read: "receipts.read", attach: "receipts.update", customer: null, share: null },
  },
  cards: {
    kinds: ["upload"],
    public: false,
    access: { read: "cards.read", attach: "cards.update", customer: null, share: null },
  },
  recurrences: {
    kinds: ["upload"],
    public: false,
    access: { read: "recurrences.read", attach: "recurrences.update", customer: null, share: null },
  },
  products: {
    kinds: ["image_original"],
    public: true,
    access: { read: "products.read", attach: "products.update", customer: null, share: null },
  },
};

// ── After a delete ──────────────────────────────────────────────────

/**
 * What becomes of a deleted file.
 *
 * - `purge` — kept `days` so it can be restored, then its record goes, and its
 *   object once no other record names it. `FileDoc.purge_at` says when.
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
