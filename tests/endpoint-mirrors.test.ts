/**
 * `query_by_destinations` and `query_by_contacts`: one author, and a refine that
 * refuses a stale list on each of the eight documents that carry pairs. A list
 * that misses a uid would let a merge delete a record still in use
 * (api-cloudrun#1734).
 */
import type { z } from "zod";
import { assertEquals } from "@std/assert";
import {
  CreditNoteSchema,
  deriveEndpointMirrors,
  FulfillmentSchema,
  InvoiceDocDestination,
  InvoiceSchema,
  OrderSchema,
  PurchaseBillSchema,
  PurchaseCreditSchema,
  PurchaseDestinationSchema,
  PurchaseDocDestinationSchema,
  PurchaseReceiptSchema,
  PurchaseSchema,
} from "../src/schemas/mod.ts";
import { DocDestination } from "../src/schemas/order.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { PURCHASE_BILL_OVERRIDES, PURCHASE_OVERRIDES } from "./helpers/payable.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const NOW = { now: mockTimestamp };
const OUT = "testdestout000000000";
const BACK = "testdestback00000000";
const GUEST = "testcontactguest0000";
const STAFF = "testcontactstaff0000";
const EXTRA = "testextra00000000000";

const contact = {
  uid: GUEST,
  first_name: "Eve",
  middle_name: null,
  last_name: null,
  pronunciation: null,
  name: "Eve",
  phones: [],
};
const endpoint = (uid: string | null, who: typeof contact | null) => ({ uid, address: null, instructions: null, contact: who });
const legs = { delivery: endpoint(OUT, contact), collection: endpoint(BACK, null) };

/**
 * Every document with pairs: its schema, a minimal document, one stored pair of
 * its own kind, and whether it names an initiator.
 */
const DOCUMENTS: Record<string, { schema: z.ZodType; base: object; pair: object; initiator: boolean }> = {
  orders: { schema: OrderSchema, base: getTestDoc(OrderSchema, {}, NOW), pair: getTestDoc(DocDestination, {}, NOW), initiator: true },
  fulfillments: { schema: FulfillmentSchema, base: getTestDoc(FulfillmentSchema, {}, NOW), pair: getTestDoc(DocDestination, {}, NOW), initiator: true },
  invoices: { schema: InvoiceSchema, base: getTestDoc(InvoiceSchema, {}, NOW), pair: getTestDoc(InvoiceDocDestination, {}, NOW), initiator: false },
  "credit-notes": { schema: CreditNoteSchema, base: getTestDoc(CreditNoteSchema, { status: "issued" }, NOW), pair: getTestDoc(InvoiceDocDestination, {}, NOW), initiator: false },
  purchases: { schema: PurchaseSchema, base: getTestDoc(PurchaseSchema, PURCHASE_OVERRIDES, NOW), pair: getTestDoc(PurchaseDestinationSchema, {}, NOW), initiator: true },
  "purchase-receipts": { schema: PurchaseReceiptSchema, base: getTestDoc(PurchaseReceiptSchema, {}, NOW), pair: getTestDoc(PurchaseDestinationSchema, {}, NOW), initiator: true },
  "purchase-bills": { schema: PurchaseBillSchema, base: getTestDoc(PurchaseBillSchema, PURCHASE_BILL_OVERRIDES, NOW), pair: getTestDoc(PurchaseDocDestinationSchema, {}, NOW), initiator: false },
  "purchase-credits": { schema: PurchaseCreditSchema, base: getTestDoc(PurchaseCreditSchema, { status: "issued", sources: [{ collection: "purchases", uid: EXTRA }], query_by_sources: [`purchases:${EXTRA}`] }, NOW), pair: getTestDoc(PurchaseDocDestinationSchema, {}, NOW), initiator: false },
};

for (const [collection, { schema, base, pair, initiator }] of Object.entries(DOCUMENTS)) {
  Deno.test(`${collection}: a missing, stale or extra uid in either list is refused`, () => {
    const contacts = initiator ? [GUEST, STAFF] : [GUEST];
    const doc = {
      ...base,
      destinations: [{ ...pair, ...legs }],
      ...(initiator ? { initiated_by: { uid: STAFF, name: "Sam" } } : {}),
      query_by_destinations: [OUT, BACK],
      query_by_contacts: contacts,
    };
    // The planted pair breaks rules that are not under test (no divider answers
    // it), so only the two lists' own issues are read. A structural failure would
    // stop the refine from running at all, and every refusal below would go missing.
    const refused = (over: Record<string, unknown>): string[] => {
      const r = schema.safeParse({ ...doc, ...over });
      return r.success ? [] : r.error.issues.map((i) => i.path.join(".")).filter((p) => p.startsWith("query_by_"));
    };

    assertEquals(refused({}), [], "exact lists are accepted");
    assertEquals(refused({ query_by_destinations: [BACK, OUT], query_by_contacts: [...contacts].reverse() }), [], "order is not checked");

    assertEquals(refused({ query_by_destinations: [OUT] }), ["query_by_destinations"], "missing");
    assertEquals(refused({ query_by_destinations: [OUT, EXTRA] }), ["query_by_destinations"], "stale");
    assertEquals(refused({ query_by_destinations: [OUT, BACK, EXTRA] }), ["query_by_destinations"], "extra");
    assertEquals(refused({ query_by_destinations: [OUT, BACK, OUT] }), ["query_by_destinations"], "a repeat");

    assertEquals(refused({ query_by_contacts: contacts.slice(1) }), ["query_by_contacts"], "missing");
    assertEquals(refused({ query_by_contacts: [...contacts.slice(1), EXTRA] }), ["query_by_contacts"], "stale");
    assertEquals(refused({ query_by_contacts: [...contacts, EXTRA] }), ["query_by_contacts"], "extra");
    assertEquals(refused({ query_by_contacts: [...contacts, GUEST] }), [], "a repeated contact is not a difference");

    assertEquals(refused({ query_by_destinations: undefined }), ["query_by_destinations"], "required");
    assertEquals(refused({ query_by_contacts: undefined }), ["query_by_contacts"], "required");
    if (initiator) assertEquals(refused({ query_by_contacts: [GUEST] }), ["query_by_contacts"], "the initiator is listed");
  });
}

Deno.test("deriveEndpointMirrors: destinations once in first-seen order, contacts per appearance with the initiator last", () => {
  const second = { delivery: endpoint(BACK, contact), collection: null };
  assertEquals(deriveEndpointMirrors([legs, second], { uid: STAFF }), {
    query_by_destinations: [OUT, BACK],
    query_by_contacts: [GUEST, GUEST, STAFF],
  });
});

Deno.test("deriveEndpointMirrors: an unplaced endpoint and a dropped leg name nothing", () => {
  const nothing = { query_by_destinations: [], query_by_contacts: [] };
  assertEquals(deriveEndpointMirrors([{ delivery: endpoint(null, null), collection: null }], null), nothing);
  assertEquals(deriveEndpointMirrors([]), nothing);
});
