/**
 * A billing row keeps billing its initiator line when the line moves and the row
 * cannot (api-cloudrun#1638, owner ruling 2026-12-12: one rule, both sides).
 *
 * A settled invoice or bill keeps its rows where they were issued, so a moved line
 * used to read as never billed and was offered for billing again. The row now states
 * the line's new path (`path_source_item`); nothing else on the document moves.
 */
import { assert, assertEquals } from "@std/assert";
import type { InvoiceItem } from "../src/utils/invoices.ts";
import type { LineItem } from "../src/utils/orders.ts";
import { pointRowsAtMovedLines } from "../src/utils/billing-sync.ts";
import { purchaseBillingFold } from "../src/utils/purchase-documents.ts";
import { PurchaseBillTotalsSchema, type PurchaseDocumentRow } from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { orderAccount } from "./helpers/account.ts";
import { fixedPrice } from "./helpers/formulas.ts";
import { fid, legUid } from "./helpers/ids.ts";
import { billingDestinationDivider, billProductLine, invoiceLine, orderGroup, orderLine } from "./helpers/lines.ts";
import { asCreditRows, payableDocPrice } from "./helpers/payable.ts";

const O = fid("order"), D = legUid("leg"), D2 = legUid("second leg"), G1 = legUid("one"), G2 = legUid("two");
const X = fid("light"), Y = fid("stand"), KIT = fid("kit"), PART = fid("part");

const divider = (type: "destination" | "group", path: string[]): LineItem => ({ uid: path.at(-1)!, type, name: type, path, description: "" });
const line = (path: string[], quantity = 5): LineItem =>
  orderLine({ uid: path.at(-1)!, type: "sale", path, quantity, price: fixedPrice(100) });
const scope: InvoiceItem = { uid: O, type: "order", name: "Order", path: [O], description: "" };
const billed = (path: string[], quantity = 5, over: Partial<ReturnType<typeof invoiceLine>> = {}): InvoiceItem =>
  invoiceLine({ uid: path.at(-1)!, type: "sale", path: [O, ...path], quantity, price: fixedPrice(100), ...over });
const under = (d: LineItem): InvoiceItem =>
  (d.type === "destination" ? billingDestinationDivider({ uid: d.uid, name: d.name, path: [O, ...d.path!] }) : { ...d, path: [O, ...d.path!] });

const PREV = [divider("destination", [D]), divider("group", [D, G1]), line([D, G1, X]), divider("group", [D, G2]), line([D, G2, Y], 2)];
const ROWS = [scope, ...PREV.slice(0, 2).map(under), billed([D, G1, X]), under(PREV[3]), billed([D, G2, Y], 2)];

/** Units each order line has left to bill, by uid. */
const left = (order: LineItem[], rows: readonly InvoiceItem[]) => {
  const account = orderAccount(O, order, [{ uid: "inv", number: 1, status: "paid", crms_id: null, items: [...rows] }]);
  assertEquals(account.refused, false);
  return Object.fromEntries(account.lines.map((l) => [l.item.uid, l.ordered - l.billed.quantity]));
};

const NEXT: Record<string, LineItem[]> = {
  "to another group": [divider("destination", [D]), divider("group", [D, G1]), divider("group", [D, G2]), line([D, G2, Y], 2), line([D, G2, X])],
  "to a group the invoice never had": [
    divider("destination", [D]), divider("group", [D, G1]), divider("group", [D, G2]), line([D, G2, Y], 2), divider("group", [D, legUid("new")]), line([D, legUid("new"), X]),
  ],
  "out of a group that then goes": [divider("destination", [D]), line([D, X]), divider("group", [D, G2]), line([D, G2, Y], 2)],
  "to another destination": [
    divider("destination", [D]), divider("group", [D, G1]), divider("group", [D, G2]), line([D, G2, Y], 2), divider("destination", [D2]), line([D2, X]),
  ],
};

for (const [how, next] of Object.entries(NEXT)) {
  Deno.test(`a paid row still bills its line when the line moves ${how}`, () => {
    const rows = pointRowsAtMovedLines(O, PREV, next, ROWS);
    assert(rows !== null);
    assertEquals(left(next, rows), { [X]: 0, [Y]: 0 });
    // Only the pointer: every row is where it was, at the money it had.
    const bare = (items: readonly InvoiceItem[]) => items.map((r) => ({ ...r, path_source_item: null }));
    assertEquals(bare(rows), bare(ROWS));
  });
}

Deno.test("the defect: without the pointer the moved line reads unbilled", () => {
  assertEquals(left(NEXT["to another group"], ROWS), { [X]: 5, [Y]: 0 });
});

Deno.test("a line that moves back clears its pointer, and one that moves twice names where it is now", () => {
  const away = pointRowsAtMovedLines(O, PREV, NEXT["to another group"], ROWS)!;
  assertEquals(pointRowsAtMovedLines(O, NEXT["to another group"], PREV, away), ROWS);
  const twice = pointRowsAtMovedLines(O, NEXT["to another group"], NEXT["to another destination"], away)!;
  assertEquals(left(NEXT["to another destination"], twice), { [X]: 0, [Y]: 0 });
});

Deno.test("nothing to restate answers null: no move, a removed line, a move this document does not bill", () => {
  assertEquals(pointRowsAtMovedLines(O, PREV, PREV, ROWS), null);
  assertEquals(pointRowsAtMovedLines(O, PREV, PREV.filter((r) => r.uid !== X), ROWS), null);
  const without = ROWS.filter((r) => r.uid !== X);
  assertEquals(pointRowsAtMovedLines(O, PREV, NEXT["to another group"], without), null);
});

Deno.test("a kit moves whole: its root states the pointer and the components follow it", () => {
  const prev = [divider("destination", [D]), divider("group", [D, G1]), line([D, G1, KIT], 1), line([D, G1, KIT, PART], 4), divider("group", [D, G2])];
  const next = [divider("destination", [D]), divider("group", [D, G1]), divider("group", [D, G2]), line([D, G2, KIT], 1), line([D, G2, KIT, PART], 4)];
  const rows = pointRowsAtMovedLines(O, prev, next, [scope, under(prev[0]), under(prev[1]), billed([D, G1, KIT], 1), billed([D, G1, KIT, PART], 4)])!;
  assertEquals(rows.slice(-2).map((r) => "path_source_item" in r ? r.path_source_item : undefined), [[D, G2, KIT], null]);
  assertEquals(left(next, rows), { [KIT]: 0, [PART]: 0 });
});

Deno.test("a substitute follows the line it stands in for", () => {
  const prev = [divider("destination", [D]), divider("group", [D, G1]), line([D, G1, X]), divider("group", [D, G2])];
  const next = [divider("destination", [D]), divider("group", [D, G1]), divider("group", [D, G2]), line([D, G2, X])];
  const standIn = billed([D, G1, Y], 5, { substituted_for: [{ path: [D, G1, X], quantity: 5 }] });
  const rows = pointRowsAtMovedLines(O, prev, next, [scope, under(prev[0]), under(prev[1]), standIn])!;
  assertEquals(left(next, rows), { [X]: 0 });
});

Deno.test("payable: a paid bill and a credit naming no bill row both follow the purchase line", () => {
  const row = (path: string[], quantity: number, over = {}) =>
    billProductLine({ uid: X, type: "sale", path: [O, ...path], quantity, ledger_account: 5000, price: payableDocPrice(quantity * 100), ...over });
  const purchaseDivider: PurchaseDocumentRow = { uid: O, type: "purchase", name: "PO", path: [O], description: "" };
  const dividers: PurchaseDocumentRow[] = [
    billingDestinationDivider({ uid: D, name: "destination", path: [O, D], description: "" }),
    orderGroup(G1, D, { name: "group", path: [O, D, G1], description: "" }),
  ];
  const bill: PurchaseDocumentRow[] = [purchaseDivider, ...dividers, row([D, G1, X], 5)];
  const credit: PurchaseDocumentRow[] = [purchaseDivider, ...dividers, ...asCreditRows([row([D, G1, X], 2)])];
  const next = NEXT["to another group"];
  const at = (b: PurchaseDocumentRow[], c: PurchaseDocumentRow[]) =>
    purchaseBillingFold({
      uid_purchase: O,
      purchase_items: next,
      bills: [{ uid: "bill", number: 1, status: "paid", items: b, destinations: [], totals: getTestDoc(PurchaseBillTotalsSchema) }],
      credits: [{ uid: "credit", number: 1, status: "issued", items: c, destinations: [] }],
    })
      .byPath.get([D, G2, X].join("/"))?.quantity ?? 0;
  assertEquals(at(bill, credit), 0, "the defect");
  assertEquals(at(pointRowsAtMovedLines(O, PREV, next, bill)!, pointRowsAtMovedLines(O, PREV, next, credit)!), 3);
});
