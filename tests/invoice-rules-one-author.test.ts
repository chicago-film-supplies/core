/**
 * Each invoice rule has ONE author: the behaviour changes of core#139, each with
 * the old answer it replaces.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import { INVOICE_STATUS_CONTRACTS, InvoiceDocOrderItem, type InvoiceStatusType, SETTLEMENT_CONTRACTS, SIDES } from "../src/schemas/mod.ts";
import { assertBillingEdit, frozenBillingChanges } from "../src/utils/billing-freeze.ts";
import {
  assertBillingAction,
  type BillingOfferDocuments,
  billingActionsFor,
  issueRefusal,
  type OfferRow,
  overbillingCreditRefusal,
  voidRefusal,
} from "../src/utils/document-actions.ts";
import { billingIsLive, billingIsOwed, billingOnAccount, resyncInvoiceLines, settledCents, settlementTypesOf } from "../src/utils/invoices.ts";
import type { OverbillingCredits } from "../src/utils/quantityAccounting.ts";
import { fixedPrice } from "./helpers/formulas.ts";
import { fid, legUid } from "./helpers/ids.ts";
import { billingDestinationDivider, invoiceLine, orderDestination, orderLine } from "./helpers/lines.ts";
import { getTestDoc } from "../src/schemas/testing.ts";

const O = fid("order");
const D = legUid("leg");
const X = fid("light");
const Y = fid("stand");
const PLACED = { uid: fid("place"), address: { full: "1 Main St" } };
const totals = { total_cents: 1_000, amount_paid_cents: 0, amount_credited_cents: 0, amount_void_cents: 0, amount_due_cents: 1_000 };
const LEG = { uid: D, uid_source: O, delivery: PLACED, collection: PLACED };
type Bill = BillingOfferDocuments["payable"];
const bill = (over: Partial<Bill>): Bill => ({
  uid: "bill", number: 1, status: "issued" as const, totals, xero_id: "x", origin: "pushed" as const, xero_document: "invoice" as const,
  items: [], destinations: [LEG], ...over,
});
/** Every status, in the contract table's order; the first test below pins that it IS the table's key set. */
const STATUSES = ["draft", "issued", "part_paid", "paid", "credited", "void"] as const satisfies readonly InvoiceStatusType[];
const NO_CTX = { settlements: [], credits: [], initiators: [], xero_sync_status: "in_sync" as const };
const row = (uid: string, type: string, over: Partial<OfferRow> = {}): OfferRow => ({ uid, type, path: [O, D, uid], quantity: 1, price: { counts: [{ num: 1, den: 1 }] }, substituted_for: [], ...over });

for (const side of SIDES) {
  Deno.test(`${side}: a fee line is never offered for credit; its neighbour still is`, () => {
    const offers = (items: OfferRow[]) =>
      billingActionsFor(side, bill({ items }), NO_CTX).find((o) => o.action === "add_credit")?.lines?.map((l) => l.uid);
    assertEquals(offers([row("fee", "transaction_fee")]), undefined);
    assertEquals(offers([row("fee", "transaction_fee"), row(X, "sale")]), [X]);
  });
}

Deno.test("issue: an invoice whose goods have no address is refused; a bill records what the supplier stated", () => {
  const missing = [{ uid: D, uid_source: O, delivery: { uid: null, address: null }, collection: PLACED }];
  const draft = (destinations: Bill["destinations"]) => bill({ status: "draft", xero_id: null, items: [row(X, "rental")], destinations });
  assert(issueRefusal("receivable", draft(missing))?.includes("address"));
  assertEquals(issueRefusal("payable", draft(missing)), null);
  for (const side of SIDES) assertEquals(issueRefusal(side, draft([LEG])), null);
  // A null collection is legal exactly when nothing comes back.
  const oneWay = [{ uid: D, uid_source: O, delivery: PLACED, collection: null }];
  assert(issueRefusal("receivable", draft(oneWay)) !== null);
  assertEquals(issueRefusal("receivable", { ...draft(oneWay), items: [row(X, "sale")] }), null);
});

Deno.test("freeze: a paid invoice line cannot switch between a rate and a stated amount at the same money", () => {
  const { stated_cents: _, ...price } = invoiceLine({
    type: "sale", quantity: 1, price: { ...fixedPrice(1_000), subtotal_cents: 1_000, subtotal_discounted_cents: 1_000, total_cents: 1_000 },
  }).price;
  const doc = (stated?: number | null) => {
    const linePrice = stated === undefined ? price : { ...price, stated_cents: stated };
    return bill({
      status: "paid", totals: { ...totals, amount_paid_cents: 1_000, amount_due_cents: 0 },
      items: [row(X, "sale", { price: linePrice })],
    });
  };
  const changes = (side: "receivable" | "payable", a: Bill, b: Bill) => frozenBillingChanges(side, a, b);
  assertEquals(changes("receivable", doc(null), doc(1_000)), ["line_money"]);
  assertThrows(() => assertBillingEdit("receivable", doc(1_000), doc(null)));
  assertEquals(changes("receivable", doc(undefined), doc(null)), [], "absent is null");
  // A bill sends Xero an exact split either way, so the switch changes nothing there.
  assertEquals(changes("payable", doc(null), doc(1_000)), []);
});

Deno.test("resync whole: a claim on a line the resync restores is released, so its units are not billed twice", () => {
  const order = [
    orderDestination(D, { name: "Venue" }),
    orderLine({ uid: X, type: "sale", path: [D, X], quantity: 5 }),
    orderLine({ uid: Y, type: "sale", path: [D, Y], quantity: 2 }),
  ];
  // X was swapped for Y on the invoice: Y bills its own 2 and stands in for X's 5.
  const invoice = [
    getTestDoc(InvoiceDocOrderItem, { uid: O, name: "Order", description: "", path: [O] }),
    billingDestinationDivider({ uid: D, name: "Venue", description: "", path: [O, D], path_extension_for: null }),
    invoiceLine({ uid: Y, type: "sale", path: [O, D, Y], quantity: 7, substituted_for: [{ path: [D, X], quantity: 5 }] }),
  ];
  const out = resyncInvoiceLines(invoice, order, O);
  const at = (uid: string) => {
    const found = out.find((r) => r.uid === uid);
    if (found?.type !== "sale") throw new Error(`no resynced sale row ${uid}`);
    return found;
  };
  assertEquals([at(X).quantity, at(Y).quantity], [5, 2]);
  assertEquals(at(Y).substituted_for, []);
});

// ── the shared authors, by value ─────────────────────────────────────

Deno.test("the status list used here is the contract table's key set", () => {
  assertEquals([...STATUSES].sort(), Object.keys(INVOICE_STATUS_CONTRACTS).sort());
});

Deno.test("populations: a draft bills but is not owed or on the account; a void is on the account and bills nothing", () => {
  const read = (f: (doc: { status: string; totals: { amount_due_cents: number } }) => boolean, due = 100) =>
    STATUSES.filter((status) => f({ status, totals: { amount_due_cents: due } }));
  const every = ["draft", "issued", "part_paid", "paid", "credited", "void"];
  assertEquals(read(billingIsLive), every.filter((s) => s !== "void"));
  assertEquals(read(billingOnAccount), every.filter((s) => s !== "draft"));
  // The old aging rule, `amount_due_cents > 0` alone, counted the draft (owner ruling 1).
  assertEquals(read(billingIsOwed), read(billingOnAccount));
  assertEquals(read(billingIsOwed, 0), []);
  for (const f of [billingIsLive, billingOnAccount]) assertEquals(f({ status: "voided" }), false, "a status outside the vocabulary");
});

Deno.test("settledCents: each bucket once, so it is the total less what is due", () => {
  const t = { total_cents: 1_000, amount_paid_cents: 300, amount_credited_cents: 200, amount_void_cents: 100, amount_due_cents: 400 };
  assertEquals(settledCents(t), t.total_cents - t.amount_due_cents);
  // The wrong form: a sum per settlement TYPE counts each bucket for the do and the undo.
  const perType = Object.values(SETTLEMENT_CONTRACTS).reduce((n, c) => n + (c.sums_into === null ? 0 : t[c.sums_into]), 0);
  assertEquals(perType, 2 * settledCents(t));
  assertEquals(settlementTypesOf("amount_paid_cents"), ["payment", "payment_reversal"]);
  assertEquals(settlementTypesOf("amount_credited_cents"), ["credit", "credit_reversal"]);
  assertEquals(settlementTypesOf("amount_void_cents"), ["void", "void_reversal"]);
});

Deno.test("void: a bucket driven negative has moved money, so it holds the document as the freeze does", () => {
  const over = { ...totals, amount_paid_cents: -100, amount_due_cents: 1_100 };
  for (const side of SIDES) {
    assert(voidRefusal(side, bill({ totals: over }), [], [])?.includes("remove them first"), side);
    assertEquals(voidRefusal(side, bill({}), [], []), null, side);
  }
  assertEquals(over.amount_paid_cents > 0, false, "the old `> 0` test let it through");
});

Deno.test("room: the payment offer, the credit offer and the asserts read one answer", () => {
  for (const side of SIDES) {
    for (const status of STATUSES) {
      for (const due of [-1, 0, 250]) {
        const doc = bill({ status, totals: { ...totals, amount_due_cents: due } });
        const offers = billingActionsFor(side, doc, NO_CTX);
        const max = (id: string) => offers.find((o) => o.action === id)?.max_cents;
        const want = INVOICE_STATUS_CONTRACTS[status].accepts_payment && due > 0 ? due : undefined;
        assertEquals([max("add_payment"), max("allocate_credit")], [want, want], `${side} ${status} ${due}`);
        for (const action of ["add_payment", "allocate_credit"] as const) {
          if (want === undefined) assertThrows(() => assertBillingAction(side, doc, { action, amount_cents: 1 }));
          else {
            assertBillingAction(side, doc, { action, amount_cents: want });
            assertThrows(() => assertBillingAction(side, doc, { action, amount_cents: want + 1 }));
          }
        }
      }
    }
  }
});

Deno.test("over-billing: each row is capped per kind, requests on one row are summed, and nothing over-billed refuses", () => {
  const at = [O, D, X];
  const offer = (notes: OverbillingCredits["notes"]): OverbillingCredits => ({ notes, refused: [], unaligned: [], crms_authored: [], credits_unkeyed: [] });
  const line = { uid_billing: "bill", path_billing_item: at, order_path: [D, X], quantity: 3 };
  const some = offer([
    { uid_billing: "bill", lines: [line, { ...line, quantity: 2, credited_counts: [{ rate_key: "week", num: 1, den: 1 }] }] },
    { uid_billing: "other", lines: [{ ...line, uid_billing: "other", quantity: 9 }] },
  ]);
  const ask = (quantity: number, time = false, path = at) => ({ path, name: "Light", quantity, time });
  for (const side of SIDES) {
    const refusal = (o: OverbillingCredits, ...asked: ReturnType<typeof ask>[]) => overbillingCreditRefusal(side, { number: 7 }, { uid: "bill", number: 1 }, o, asked);
    assertEquals(refusal(some, ask(3), ask(2, true)), null);
    assert(refusal(some, ask(4))?.includes("(3)"));
    assert(refusal(some, ask(3, true))?.includes("(2)"));
    assert(refusal(some, ask(2), ask(2))?.includes("crediting 4"), "two requests on one row");
    assert(refusal(some, ask(1, false, [O, D, Y]))?.includes("(0)"));
    assert(refusal(offer([]), ask(1))?.includes("no over-billing"));
  }
});
