/**
 * What a file may hang from, and what each root allows.
 *
 * A stored file's root is `path[0]` ({@link ./file.ts}). This table is the one
 * place that says which kinds of file a root accepts, whether its images are
 * public, which permissions staff need, and which customers may read. Nothing it
 * says is stored on a file, so changing a root's rule needs no migration.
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

/** Every collection a file may hang from. `movement-sessions` has no documents: its uid is a `uuid_session`. */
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
  "movement-sessions",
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
  "movement-sessions",
];
/** One of {@link FILE_ROOT_COLLECTIONS}. */
export type FileRootCollection = typeof FILE_ROOT_COLLECTIONS[number];

/** The records a Check In / Check Out press can be made on — what a session file's `via` may name. */
export const FILE_VIA_COLLECTIONS: readonly [
  "fulfillments",
  "purchase-receipts",
  "bookings",
  "out-of-service",
  "transactions",
] = ["fulfillments", "purchase-receipts", "bookings", "out-of-service", "transactions"];
/** One of {@link FILE_VIA_COLLECTIONS}. */
export type FileViaCollection = typeof FILE_VIA_COLLECTIONS[number];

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
  /** `null` only on `movement-sessions`, whose files take {@link FILE_VIAS} instead. */
  access: FileAccessContract | null;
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
  "movement-sessions": { kinds: ["upload"], public: false, access: null },
};

/** What a session file borrows from the record its press was made on. */
export const FILE_VIAS: Readonly<Record<FileViaCollection, FileAccessContract>> = {
  fulfillments: { read: "fulfillment.read", attach: "fulfillment.update", customer: "fulfillments", share: "fulfillment_sessions" },
  "purchase-receipts": { read: "receipts.read", attach: "receipts.update", customer: null, share: null },
  bookings: { read: "bookings.read", attach: "bookings.update", customer: null, share: null },
  "out-of-service": { read: "outOfService.read", attach: "outOfService.create", customer: null, share: null },
  transactions: { read: "transactions.read", attach: "transactions.create", customer: null, share: null },
};

/**
 * The contract that decides who reaches a file: its `via` record's for a session
 * file, its root's otherwise. `null` for a session file naming no `via`, which
 * the schema refuses.
 */
export function fileAccessContract(
  root: FileRootCollection,
  via: FileViaCollection | null,
): FileAccessContract | null {
  return FILE_ROOTS[root].access ?? (via === null ? null : FILE_VIAS[via]);
}
