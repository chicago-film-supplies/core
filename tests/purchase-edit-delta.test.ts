import { assertEquals } from "@std/assert";
import { buildSupplierSnapshot, deriveEndpointMirrors, emptyBookingBreakdown, type Purchase, type PurchaseItem } from "../src/schemas/mod.ts";
import { inboundBookingIdFor } from "../src/utils/bookings-inbound.ts";
import type { SourceItemMovement } from "../src/utils/journal.ts";
import { purchaseTotals } from "../src/utils/price-document.ts";
import { computePurchaseEditDelta } from "../src/utils/purchase-edit-delta.ts";
import { projectReceiptItems } from "../src/utils/purchase-receipts.ts";
import { payableLine, purchaseDivider, purchasePair } from "./helpers/payable.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

/**
 * `computePurchaseEditDelta` is the decision both the api's receipt sync and
 * the manager's purchase edit prompt make (twin-module-collapse 4f): which
 * previous receipt rows a purchase edit must keep. The rule is
 * `computeCustodyEdit`'s, worked by hand in `tests/custody-edit.test.ts`; these
 * arms pin what the purchase adds: its rows, its inbound grains, its legs, and
 * the kit header that books nothing (`KEPT_SEPARATE.kit_header_books_nothing`).
 */

const PURCHASE = "testpurch10000000000";
const LEG_1 = "9a1b2c3d-0000-4000-8000-0000000000d1";
const LEG_2 = "9a1b2c3d-0000-4000-8000-0000000000d2";
const A = "testprod00000000000a";
const KIT = "testprod0000000000kt";
const actor = { uid: "testuser100000000000" };

function purchase(items: PurchaseItem[], legs: string[] = [LEG_1, LEG_2]): Purchase {
  const rows: Purchase["items"] = legs.flatMap((leg) => [purchaseDivider(leg), ...items.filter((i) => i.path[0] === leg)]);
  return {
    uid: PURCHASE,
    number: 1,
    status: "active",
    counterparty: buildSupplierSnapshot({ uid: "testsupp100000000000", name: "Vision" }),
    uid_store: "teststore10000000000",
    date: "2026-01-01T00:00:00.000-06:00",
    date_fs: mockTimestamp,
    subject: "",
    reference: null,
    initiated_by: null,
    items: rows,
    destinations: legs.map((leg) => purchasePair(leg)),
    ...deriveEndpointMirrors(legs.map((leg) => purchasePair(leg))),
    totals: purchaseTotals(rows),
    query_by_products: [A],
    query_by_orders: [],
    query_by_item_types: ["sale"],
    query_by_bills: [],
    bills: [],
    credits: [],
    query_by_credits: [],
    bookings_breakdown: emptyBookingBreakdown(),
    version: 0,
    created_by: actor,
    updated_by: actor,
    created_at: mockTimestamp,
    updated_at: mockTimestamp,
  };
}

const buy = (quantity: number, path: string[] = [LEG_1, A], over: { ledger_account?: number | null } = {}): PurchaseItem =>
  payableLine("sale", { uid: path[path.length - 1], quantity, path, amount_cents: 0, ...over });

/** `n` units of the row at `path` received into staging. */
const received = (path: string[], quantity: number): SourceItemMovement => ({
  ladder: "inbound",
  path_source_item: path,
  custody: { from: "committed", to: "staged" },
  quantity,
});

function delta(prev: Purchase, next: Purchase, movements: SourceItemMovement[]) {
  return computePurchaseEditDelta({
    prevPurchase: prev,
    nextPurchase: next,
    receiptRows: projectReceiptItems(prev, new Map()),
    movements,
    pending: [],
  });
}

Deno.test("computePurchaseEditDelta: a removed received line is kept at its stored quantity, ordered 0, on its inbound booking", () => {
  const line = buy(5);
  const d = delta(purchase([line]), purchase([]), [received(line.path, 3)]);
  assertEquals(d.keepFor(line.path), {
    quantity: 5,
    quantity_ordered: 0,
    sameGrain: false,
    handled: 3,
    bookingId: inboundBookingIdFor(PURCHASE, line),
  });
  assertEquals(d.isHandled(line.path), true);
});

Deno.test("computePurchaseEditDelta: a cut below what arrived keeps the row on its grain; a cut above it follows the purchase", () => {
  const line = buy(5);
  const below = delta(purchase([line]), purchase([buy(1)]), [received(line.path, 3)]);
  assertEquals([below.keepFor(line.path)?.sameGrain, below.keepFor(line.path)?.quantity_ordered], [true, 1]);
  assertEquals(delta(purchase([line]), purchase([buy(5)]), [received(line.path, 3)]).keepFor(line.path), undefined);
});

Deno.test("computePurchaseEditDelta: a received line moved to another leg is withheld there; the dropped leg's pair is kept", () => {
  const from = buy(2, [LEG_1, A]);
  const to = buy(2, [LEG_2, A]);
  const moved = delta(purchase([from]), purchase([to]), [received(from.path, 2)]);
  assertEquals([moved.keepFor(from.path)?.sameGrain, moved.isWithheld(to.path)], [false, true]);

  const dropped = delta(purchase([from]), purchase([], [LEG_2]), [received(from.path, 2)]);
  assertEquals([...dropped.keptLegUids], [LEG_1]);
});

Deno.test("computePurchaseEditDelta: a kit header books nothing, so even a movement naming it keeps nothing (kit_header_books_nothing)", () => {
  const header = buy(2, [LEG_1, KIT]);
  const headerRow = buy(2, [LEG_1, KIT], { ledger_account: null });
  const component = payableLine("sale", { uid: A, quantity: 2, path: [LEG_1, KIT, A], amount_cents: 0 });
  const movements = [received(headerRow.path, 2), received(component.path, 2)];
  const d = delta(purchase([headerRow, component]), purchase([]), movements);
  assertEquals(d.keepFor(headerRow.path), undefined);
  assertEquals(d.keepFor(component.path)?.quantity_ordered, 0);

  // Control: the same row as a counted line (a ledger account) is kept.
  assertEquals(delta(purchase([header]), purchase([]), [received(header.path, 2)]).keepFor(header.path)?.handled, 2);
});

Deno.test("computePurchaseEditDelta: with no receipt rows there is nothing to keep", () => {
  const line = buy(5);
  const d = computePurchaseEditDelta({
    prevPurchase: purchase([line]),
    nextPurchase: purchase([]),
    receiptRows: [],
    movements: [received(line.path, 3)],
    pending: [],
  });
  assertEquals(d.keepFor(line.path), undefined);
});
