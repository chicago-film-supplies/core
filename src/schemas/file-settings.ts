/**
 * FileSettings document schema — Firestore singleton: settings/files
 *
 * Which uploads are shared with the customer as they are created, by where they
 * were uploaded.
 *
 * 🔴 **Read once, when a file is created, and stamped onto it.** Changing the
 * setting never shares or unshares a file that exists: a live default would show
 * a customer every old photo of that kind on one toggle.
 *
 * The doc id is fixed at `files`, like its siblings in the `settings` collection
 * (`schemas/settings.ts`).
 */
import { z } from "zod";
import { ActorRef, type ActorRefType, type FirestoreTimestampType, TimestampFields } from "./common.ts";

/**
 * Where an upload a customer may be shown can happen. Uploads anywhere else
 * never reach a customer, so they have no default to set.
 *
 * `fulfillment_sessions` is a photo taken at a Check In or Check Out press on a
 * fulfillment; the others hang from the document itself.
 */
export const FILE_SHARE_CONTEXTS: readonly ["orders", "fulfillments", "invoices", "fulfillment_sessions"] = [
  "orders",
  "fulfillments",
  "invoices",
  "fulfillment_sessions",
];
/** One of {@link FILE_SHARE_CONTEXTS}. */
export type FileShareContext = typeof FILE_SHARE_CONTEXTS[number];

/** Per {@link FileShareContext}, whether an upload there starts out shared. */
export type FileShareDefaults = Record<FileShareContext, boolean>;

/** What applies until an operator saves the setting: delivery and collection photos are shared, nothing else is. */
export const INITIAL_FILE_SHARE_DEFAULTS: Readonly<FileShareDefaults> = {
  orders: false,
  fulfillments: false,
  invoices: false,
  fulfillment_sessions: true,
};

/** Zod schema for {@link FileShareDefaults}. The key set is closed: a missing context is refused. */
export const FileShareDefaultsSchema: z.ZodType<FileShareDefaults> = z.strictObject({
  orders: z.boolean(),
  fulfillments: z.boolean(),
  invoices: z.boolean(),
  fulfillment_sessions: z.boolean(),
});

/** The file settings singleton (`settings/files`). */
export interface FileSettings {
  uid: "files";
  share_with_customer_by_default: FileShareDefaults;
  /** Optimistic-lock version, bumped on every edit. */
  version: number;
  created_by: ActorRefType;
  updated_by: ActorRefType;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/** Zod schema for {@link FileSettings}. */
export const FileSettingsSchema: z.ZodType<FileSettings> = z.strictObject({
  uid: z.literal("files"),
  share_with_customer_by_default: FileShareDefaultsSchema,
  version: z.int().min(0),
  created_by: ActorRef,
  updated_by: ActorRef,
  ...TimestampFields,
}).meta({
  title: "File Settings",
  collection: "settings",
  displayDefaults: {
    columns: ["updated_at"],
    filters: {},
    sort: { column: "updated_at", direction: "desc" },
  },
});

/** Body of `PUT /settings/files`. `version` is the optimistic-lock check (`0` creates the singleton). */
export interface UpdateFileSettingsInput {
  share_with_customer_by_default: FileShareDefaults;
  version: number;
}

/** Zod schema for {@link UpdateFileSettingsInput}. */
export const UpdateFileSettingsInputSchema: z.ZodType<UpdateFileSettingsInput> = z.strictObject({
  share_with_customer_by_default: FileShareDefaultsSchema,
  version: z.int().min(0),
});
