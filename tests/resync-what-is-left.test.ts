/**
 * A resynced line bills what other documents have LEFT of it (owner, 2026-12-12;
 * core#139). It used to take the source's whole quantity, so a line split over two
 * invoices was billed past what was ordered.
 */
import { assertEquals, assertMatch } from "@std/assert";
import { type InvoiceDocItemType, type InvoiceDocLineItemType, InvoiceDocOrderItem, type OrderDocLineItemType, type PurchaseDocumentRow } from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import type { LineItem } from "../src/utils/orders.ts";
import type { AccountedCreditNote, AccountedInvoice, PayableFoldBill } from "../src/utils/quantityAccounting.ts";
import { resyncLinesRefusal, unitsBilledElsewhere } from "../src/utils/billing-sync.ts";
import { resyncInvoiceLines } from "../src/utils/invoices.ts";
import { resyncPurchaseBillLines } from "../src/utils/purchase-documents.ts";
import { fixedPrice } from "./helpers/formulas.ts";
import { fid, legUid } from "./helpers/ids.ts";
import { billingDestinationDivider, billProductLine, type LineOverrides, creditNoteLine, invoiceLine, orderDestination, orderGroup, orderLine } from "./helpers/lines.ts";
import type { PurchaseDocumentProductItem } from "../src/schemas/purchase-bill.ts";
import { payableDocPrice, payableLine, purchaseDivider } from "./helpers/payable.ts";

const O = fid("order"), D = legUid("leg"), X = fid("light"), Y = fid("stand");
// A leg divider is the same row on an order and a purchase.
const leg: LineItem = purchaseDivider(D, "Leg");
const scope: InvoiceDocItemType[] = [
  { ...getTestDoc(InvoiceDocOrderItem), uid: O, name: "Order", path: [O], description: "" },
  billingDestinationDivider({ uid: D, name: "Leg", path: [O, D] }),
];
const asked = (uid: string, quantity: number, over: LineOverrides<OrderDocLineItemType> = {}): LineItem =>
  orderLine({ uid, type: "sale", path: [D, uid], quantity, price: fixedPrice(100), ...over });
const billed = (uid: string, quantity: number, over: Partial<InvoiceDocLineItemType> = {}): InvoiceDocLineItemType =>
  invoiceLine({ uid, type: "sale", path: [O, D, uid], quantity, price: fixedPrice(100), ...over });
const invoice = (uid: string, ...rows: InvoiceDocItemType[]): AccountedInvoice => ({ uid, number: 1, status: "issued", items: [...scope, ...rows] });

const resync = (order: LineItem[], mine: InvoiceDocItemType[], others: AccountedInvoice[], credits: AccountedCreditNote[] = [], uid = X) => {
  const initiator = { uid: O, items: [leg, ...order] };
  const elsewhere = unitsBilledElsewhere("receivable", initiator, "mine", [invoice("mine", ...mine), ...others], credits);
  const refusal = resyncLinesRefusal("receivable", initiator, [[D, uid]], elsewhere);
  const rows = resyncInvoiceLines([...scope, ...mine], initiator.items, O, [[O, D, uid]], elsewhere.lines);
  return { refusal, rows: rows.flatMap((r) => (r.type === "sale" ? [[r.uid, r.quantity, r.units_from ?? 0]] : [])) };
};

Deno.test("a line split over two invoices takes the units the other leaves", () => {
  assertEquals(resync([asked(X, 5)], [billed(X, 1, { units_from: 2 })], [invoice("other", billed(X, 2))]), { refusal: null, rows: [[X, 3, 2]] });
});

Deno.test("the FIRST invoice of a split restarts at its own units, never over the other's", () => {
  assertEquals(resync([asked(X, 5)], [billed(X, 1)], [invoice("other", billed(X, 3, { units_from: 2 }))]), { refusal: null, rows: [[X, 2, 0]] });
});

Deno.test("controls: nothing billed elsewhere, or a void invoice, gives the whole line", () => {
  assertEquals(resync([asked(X, 5)], [billed(X, 1)], []).rows, [[X, 5, 0]]);
  assertEquals(resync([asked(X, 5)], [billed(X, 1)], [{ ...invoice("other", billed(X, 2)), status: "void" }]).rows, [[X, 5, 0]]);
});

Deno.test("a substitute on another invoice counts against the line it stands in for", () => {
  const other = invoice("other", billed(Y, 2, { substituted_for: [{ path: [D, X], quantity: 2 }] }));
  assertEquals(resync([asked(X, 5)], [billed(X, 1)], [other]).rows.map((r) => r[1]), [3]);
});

Deno.test("units credited on the other invoice are left to bill again", () => {
  // No counts of its own: a credit stating counts takes time back, and no units.
  const line = creditNoteLine({ uid: X, type: "sale", path: ["other", O, D, X], quantity: 1, reverses_billing: true, uid_billing: "other", path_billing_item: [O, D, X], price: { counts: [] } });
  const credit: AccountedCreditNote = { uid: "c", number: 1, status: "issued", items: [line] };
  assertEquals(resync([asked(X, 5)], [billed(X, 1)], [invoice("other", billed(X, 2))], [credit]).rows.map((r) => r[1]), [4]);
});

Deno.test("undoing a substitution gives back no more than is left", () => {
  const mine = [billed(Y, 5, { substituted_for: [{ path: [D, X], quantity: 5 }] })];
  assertEquals(resync([asked(X, 5)], mine, [invoice("other", billed(X, 2))], [], Y).rows, [[X, 3, 2]]);
});

Deno.test("refused, and untouched, when nothing is left or the other invoice cannot be read", () => {
  const full = resync([asked(X, 5)], [billed(X, 1)], [invoice("other", billed(X, 5))]);
  assertMatch(full.refusal!, /other invoices already bill all of/);
  assertEquals(full.rows, [[X, 1, 0]]);
  const group = legUid("group");
  const order = [orderGroup(group, D, { name: "G" }), asked(X, 5)];
  const misplaced: AccountedInvoice = {
    ...invoice("other"),
    items: [scope[0], orderGroup(group, O, { name: "G" }), { ...billed(X, 2), path: [O, group, X] }],
  };
  assertMatch(resync(order, [billed(X, 1)], [misplaced]).refusal!, /laid out differently/);
});

Deno.test("payable, a stated line: the two bills' amounts sum to the purchase line's exact cents", () => {
  // $100.00 over 3 units: the parts are 3333 + 6667, never two roundings of their own.
  const row = (quantity: number, cents: number, over: Partial<PurchaseDocumentProductItem> = {}) =>
    billProductLine({ uid: X, type: "sale", path: [O, D, X], quantity, ledger_account: 5000, amount_cents: cents, price: payableDocPrice(cents), ...over });
  const dividers: PurchaseDocumentRow[] = [{ uid: O, type: "purchase", name: "PO", path: [O], description: "" }, billingDestinationDivider({ uid: D, name: "Leg", path: [O, D] })];
  const purchase = { uid: O, items: [orderDestination(D, { name: "Leg" }), payableLine("sale", { uid: X, path: [D, X], quantity: 3, ledger_account: 5000, amount_cents: 10_000 })] };
  const bill = (uid: string, line: PurchaseDocumentRow): PayableFoldBill & { origin: "pushed" } => ({ uid, number: 1, status: "issued", origin: "pushed", destinations: [], items: [...dividers, line] });
  const other = bill("other", row(1, 3333)), mine = bill("mine", row(1, 50, { units_from: 1 }));
  const elsewhere = unitsBilledElsewhere("payable", purchase, "mine", [other, mine], []);
  const line = resyncPurchaseBillLines(mine.items, purchase, [[O, D, X]], elsewhere.lines).at(-1);
  if (line?.type !== "sale") throw new Error("expected the resynced sale row");
  assertEquals([line.quantity, line.units_from, line.amount_cents], [2, 1, 6667]);
});
