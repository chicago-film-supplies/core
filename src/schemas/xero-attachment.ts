/**
 * XeroAttachment document schema — Firestore collection: xero-attachments
 *
 * What Xero holds, or refused, of the files on supplier bills: one record per
 * file AND bill. Xero has no delete for an attachment, so a file moved from one
 * bill to another is attached to both until a person removes the first by hand,
 * and a record is never deleted. The pair is the identity.
 *
 * It is not on the file, which a customer reads whole, nor in an `xero-sync`
 * sidecar (`schemas/xero-sync-state.ts`), which holds one document's last push.
 *
 * 🔴 **Machine-written, and read only through the API's own answers.** The Xero
 * bot writes it under `xeroSync.update`. No Firestore rule opens it and no `/db`
 * route serves it: it names bills, and says so to nobody who may not read them.
 */
import { z } from "zod";
import { FirestoreId, XeroAttachmentId, XeroId } from "./_uid.ts";
import { FirestoreTimestamp, type FirestoreTimestampType } from "./common.ts";

/**
 * - `sending` — asked of Xero, with no answer recorded yet. It may be there.
 * - `attached` — Xero took it.
 * - `refused` — it will never be sent. `refusal` says why.
 */
export const XERO_ATTACHMENT_STATUSES = ["sending", "attached", "refused"] as const;
/** One of {@link XERO_ATTACHMENT_STATUSES}. */
export type XeroAttachmentStatus = typeof XERO_ATTACHMENT_STATUSES[number];
/** Zod schema for {@link XeroAttachmentStatus}. */
export const XeroAttachmentStatusEnum: z.ZodType<XeroAttachmentStatus> = z.enum(XERO_ATTACHMENT_STATUSES);

/** Why a file will never be sent. `xero_refused` is Xero's own answer; the others are known before it is asked. */
export const XERO_ATTACHMENT_REFUSALS = ["file_type", "file_size", "no_stored_file", "xero_refused"] as const;
/** One of {@link XERO_ATTACHMENT_REFUSALS}. */
export type XeroAttachmentRefusal = typeof XERO_ATTACHMENT_REFUSALS[number];
/** Zod schema for {@link XeroAttachmentRefusal}. */
export const XeroAttachmentRefusalEnum: z.ZodType<XeroAttachmentRefusal> = z.enum(XERO_ATTACHMENT_REFUSALS);

/** One file on one bill, as Xero has it. */
export interface XeroAttachment {
  /** `{uid_file}-{uid_purchase_bill}`. */
  uid: string;
  uid_file: string;
  uid_purchase_bill: string;
  /** The Xero invoice, or on a card bill the bank transaction, it hangs from there. */
  xero_id: string;
  /**
   * Its name in Xero: `cfs-{uid_file}.{ext}` on anything sent. Made from the uid,
   * so sending it again replaces the one attachment instead of adding another.
   */
  filename: string;
  status: XeroAttachmentStatus;
  /** Set exactly when `status` is `refused`. */
  refusal: XeroAttachmentRefusal | null;
  updated_at: FirestoreTimestampType;
}

/** The uid of the record for one file on one bill. */
export function xeroAttachmentUid(uidFile: string, uidPurchaseBill: string): string {
  return `${uidFile}-${uidPurchaseBill}`;
}

/** `cfs-{uid}.{ext}`, and nothing around it. */
function isSentName(filename: string, uidFile: string): boolean {
  const prefix = `cfs-${uidFile}.`;
  return filename.startsWith(prefix) && /^[a-z]+$/.test(filename.slice(prefix.length));
}

/** Zod schema for {@link XeroAttachment}. */
export const XeroAttachmentSchema: z.ZodType<XeroAttachment> = z.strictObject({
  uid: XeroAttachmentId,
  // Only an upload is ever sent, and an upload's uid is an auto-id.
  uid_file: FirestoreId,
  uid_purchase_bill: FirestoreId,
  xero_id: XeroId,
  // A name CFS makes from a uid, never the one a person gave the file.
  filename: z.string().min(1).max(260).meta({ pii: "none", column: true, label: "Filename" }),
  status: XeroAttachmentStatusEnum.meta({ column: true, label: "Status" }),
  refusal: XeroAttachmentRefusalEnum.nullable().meta({ column: true, label: "Refusal" }),
  updated_at: FirestoreTimestamp.meta({ column: true, label: "Updated" }),
}).superRefine((row, ctx) => {
  const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  if (row.uid !== xeroAttachmentUid(row.uid_file, row.uid_purchase_bill)) {
    issue("uid", "uid must be the file's uid and the bill's");
  }
  if ((row.status === "refused") !== (row.refusal !== null)) {
    issue("refusal", "a refused file has a reason, and nothing else does");
  }
  // A refused file may have had no object to take an extension from.
  if (row.status !== "refused" && !isSentName(row.filename, row.uid_file)) {
    issue("filename", "a file sent to Xero is named cfs-{uid_file}.{ext}");
  }
}).meta({
  title: "Xero Attachment",
  collection: "xero-attachments",
  displayDefaults: {
    columns: ["filename", "status", "refusal", "updated_at"],
    filters: { status: [] },
    sort: { column: "updated_at", direction: "desc" },
  },
});
