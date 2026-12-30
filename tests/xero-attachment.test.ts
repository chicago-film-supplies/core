/** A file on a bill, as Xero has it: each rule planted broken alone. */
import { assertEquals } from "@std/assert";
import { schemaFor } from "../src/schemas/mod.ts";
import { XERO_ATTACHMENT_REFUSALS, XeroAttachmentSchema, xeroAttachmentUid } from "../src/schemas/xero-attachment.ts";
import { fid } from "./helpers/ids.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const FILE = fid("file");
const BILL = fid("bill");
const row = {
  uid: `${FILE}-${BILL}`,
  uid_file: FILE,
  uid_purchase_bill: BILL,
  xero_id: "11111111-2222-4333-8444-555555555555",
  filename: `cfs-${FILE}.pdf`,
  status: "attached",
  refusal: null,
  updated_at: mockTimestamp,
};
const refusedAt = (over: Record<string, unknown>) =>
  XeroAttachmentSchema.safeParse({ ...row, ...over }).error?.issues.map((i) => i.path.join(".")) ?? [];

Deno.test("xero attachment: every status has a legal form, under the collection's own schema", () => {
  assertEquals(schemaFor("xero-attachments"), XeroAttachmentSchema);
  assertEquals(refusedAt({}), []);
  assertEquals(refusedAt({ status: "sending" }), []);
  for (const refusal of XERO_ATTACHMENT_REFUSALS) assertEquals(refusedAt({ status: "refused", refusal }), [], refusal);
  // With no stored object there is no extension, and nothing was sent.
  assertEquals(refusedAt({ status: "refused", refusal: "no_stored_file", filename: FILE }), []);
});

Deno.test("xero attachment: the uid is the file and the bill, in that order", () => {
  assertEquals(xeroAttachmentUid(FILE, BILL), row.uid);
  assertEquals(refusedAt({ uid: `${BILL}-${FILE}` }), ["uid"]);
  assertEquals(refusedAt({ uid_purchase_bill: fid("other") }), ["uid"]);
  assertEquals(refusedAt({ uid: `${FILE}:${BILL}` })[0], "uid", "another separator");
});

Deno.test("xero attachment: a reason belongs to a refusal, both ways", () => {
  assertEquals(refusedAt({ status: "refused" }), ["refusal"]);
  assertEquals(refusedAt({ refusal: "file_type" }), ["refusal"]);
  assertEquals(refusedAt({ status: "sending", refusal: "xero_refused" }), ["refusal"]);
});

Deno.test("xero attachment: a file that was sent is named by its uid, so a repeat replaces it", () => {
  for (const filename of ["Invoice from a supplier.pdf", `cfs-${fid("other")}.pdf`, `cfs-${FILE}`, `x-cfs-${FILE}.pdf`, `.a cfs-${FILE}`]) {
    assertEquals(refusedAt({ filename }), ["filename"], filename);
    assertEquals(refusedAt({ filename, status: "sending" }), ["filename"], filename);
  }
});

Deno.test("xero attachment: it hangs from a bill Xero holds", () => {
  assertEquals(refusedAt({ xero_id: null }), ["xero_id"]);
  const { refusal: _gone, ...unstated } = row;
  assertEquals(XeroAttachmentSchema.safeParse(unstated).error?.issues.map((i) => i.path.join(".")), ["refusal"]);
});
