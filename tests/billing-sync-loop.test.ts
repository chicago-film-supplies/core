/**
 * **`syncInitiatorToBilling` against the two loops it replaced** (twin-module-collapse 4d,
 * api-cloudrun#1597). Each side's old per-document loop is frozen here as the
 * oracle: the receivable one as api-cloudrun `stageOrderInvoiceSync`'s non-cancel
 * arm had it (pure half only: pricing and the void context stay at the caller),
 * the payable one as core `syncPurchaseToBills` had it. Seeded random edits on
 * both sides, each compared field by field.
 *
 * ⚠️ The oracles call the same scope syncs the new loop calls
 * (`syncOrderDestinationScope`, `syncPurchaseDestinationScope`, the latter the old
 * inline body lifted unchanged), so what this proves is the LOOP: block split and
 * re-insert, path canonicalisation, the no-divider arm, the head, `leavesEmpty`
 * and `moved`. The scope syncs keep their own suites.
 */
import { assert, assertEquals, equal } from "@std/assert";
import {
  buildOrderScopedItems,
  computeInvoiceItemPaths,
  computePurchaseDocumentItemPaths,
  getOrderScopedItems,
  type InvoiceDestinationPair,
  orderInvoiceSharedFields,
  type OrderInvoiceFieldSync,
  removeOrderScopedItems,
  syncOrderDestinationScope,
  syncOrderDestinationsSelective,
} from "../src/utils/invoices.ts";
import {
  initiatorTakesBillingProjection,
  leavesBillingEmpty,
  mergeBillingHead,
  syncInitiatorToBilling,
} from "../src/utils/billing-sync.ts";
import {
  projectPurchaseLineToBillLine,
  purchaseBillSharedFields,
  syncPurchaseDestinationScope,
} from "../src/utils/purchase-documents.ts";
import { deriveProjectionCollection, sameSharedValue } from "../src/utils/shared-fields.ts";
import {
  INITIATOR_STATUSES,
  type DocDestinationType,
  type Invoice,
  InvoiceSchema,
  isPurchaseLine,
  type Order,
  OrderSchema,
  type Purchase,
  type PurchaseBill,
  type PurchaseDocumentRow,
  type PurchaseItem,
} from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";
import { fdwPrice } from "./helpers/formulas.ts";
import { billDivider, payableLine, payablePrice, purchaseDivider, purchasePair } from "./helpers/payable.ts";

/** A seeded PRNG (mulberry32), so a failure names a reproducible case. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    chance: (p: number) => next() < p,
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)],
  };
}

const RUNS = 3000;

// ── Receivable ───────────────────────────────────────────────────────

const ORDER = "Order000000000000001";
const OTHER = "Order000000000000002";
const D1 = "00000000-0000-4000-8000-0000000de501";
const D2 = "00000000-0000-4000-8000-0000000de502";
const G1 = "00000000-0000-4000-8000-0000000a0001";
const TAX_CLASS = "TaxC1assDefau1tAAAAA";
/** One stored order row. */
type LineItem = Order["items"][number];
const LINE_UIDS = ["Chair000000000000001", "Lamp0000000000000001", "Tripod00000000000001", "Light000000000000001", "Cable000000000000001"];

const iso = (day: number) => `2026-10-${String(day).padStart(2, "0")}T00:00:00.000-05:00`;
const fs = (s: string) => ({ seconds: Date.parse(s) / 1000, nanoseconds: 0 });

function orderPair(uid: string, day: number, instructions: string | null): DocDestinationType {
  const from = iso(day), to = iso(day + 4);
  return {
    uid,
    dates: {
      delivery_start: from, delivery_start_fs: fs(from), delivery_end: from, delivery_end_fs: fs(from),
      collection_start: to, collection_start_fs: fs(to), collection_end: to, collection_end_fs: fs(to),
      days_active: 5, charge_windows: [{ start: from, end: to }],
    },
    delivery: { uid: "Delivery000000000001", address: null, instructions, contact: null },
    collection: { uid: "Collect0000000000001", address: null, instructions: null, contact: null },
    customer_collecting: false,
    customer_returning: false,
    jurisdiction: null,
  } as unknown as DocDestinationType;
}

const destDivider = (uid: string): LineItem =>
  ({ uid, type: "destination", name: "Stage", description: "", path: [uid] }) as unknown as LineItem;
const groupDivider = (uid: string, parent: string): LineItem =>
  ({ uid, type: "group", name: "Grip", description: "", path: [parent, uid] }) as unknown as LineItem;

function orderLine(uid: string, path: string[], quantity: number, name: string): LineItem {
  return {
    uid, type: "rental", ledger_account: 4000, uid_tax_class: TAX_CLASS, name, description: "", quantity, path,
    stock_method: "reserve", order_number: 1001, uid_order: ORDER, zero_priced: false,
    price: { ...fdwPrice(1000, 5), replacement_cents: 5000, base_percent: null, subtotal_cents: 0, subtotal_discounted_cents: 0, discount: null, taxes: [], total_cents: 0 },
  } as unknown as LineItem;
}

const ORDER_BASE: Order = getTestDoc(OrderSchema, { uid: ORDER, created_at: mockTimestamp, updated_at: mockTimestamp }, { now: mockTimestamp });
const INVOICE_BASE: Invoice = getTestDoc(InvoiceSchema, { created_at: mockTimestamp, updated_at: mockTimestamp }, { now: mockTimestamp });

/** A random order: one or two legs, lines under each, maybe a group. */
function randomOrder(r: ReturnType<typeof rng>): Order {
  const legs = r.chance(0.5) ? [D1, D2] : [D1];
  const items: LineItem[] = [];
  for (const leg of legs) {
    items.push(destDivider(leg));
    for (const uid of LINE_UIDS) if (r.chance(0.4)) items.push(orderLine(uid, [leg, uid], r.int(1, 4), "Item"));
    if (leg === D1 && r.chance(0.4)) {
      items.push(groupDivider(G1, D1));
      items.push(orderLine(LINE_UIDS[0], [D1, G1, LINE_UIDS[0]], r.int(1, 3), "Grouped"));
    }
  }
  return {
    ...ORDER_BASE,
    items,
    destinations: legs.map((leg, i) => orderPair(leg, 5 + i, null)),
    subject: r.pick(["Shoot", "Pickup"]),
    reference: r.pick([null, "PO-1"]),
    tax_exempt: r.chance(0.2),
  };
}

/** An operator's edit of `prev`: lines re-quantified, renamed, removed, added or moved; a leg dropped; the head moved. */
function editOrder(r: ReturnType<typeof rng>, prev: Order): Order {
  let items: LineItem[] = [];
  for (const item of prev.items) {
    if (item.type !== "rental") { items.push(item); continue; }
    if (r.chance(0.15)) continue;
    let next: LineItem = item;
    if (r.chance(0.25)) next = { ...next, quantity: r.int(1, 6) };
    if (r.chance(0.2)) next = { ...next, name: "Renamed" };
    if (r.chance(0.1) && prev.destinations.length > 1 && next.path.length === 2) {
      const to = next.path[0] === D1 ? D2 : D1;
      next = { ...next, path: [to, next.uid] };
    }
    items.push(next);
  }
  if (r.chance(0.2)) items.push(orderLine("NewLine0000000000001", [D1, "NewLine0000000000001"], 1, "New"));
  let destinations = prev.destinations;
  if (prev.destinations.length > 1 && r.chance(0.15)) {
    items = items.filter((i) => i.path[0] !== D2);
    destinations = destinations.filter((d) => d.uid !== D2);
  }
  if (r.chance(0.1)) items = items.filter((i) => i.type === "destination");
  if (r.chance(0.2)) destinations = destinations.map((d) => ({ ...d, delivery: { ...d.delivery, instructions: "Back door" } }) as DocDestinationType);
  // Rows grouped by leg, as an order stores them.
  const byLeg = (leg: string) => items.filter((i) => i.path[0] === leg);
  return {
    ...prev,
    items: destinations.flatMap((d) => byLeg(d.uid)),
    destinations,
    subject: r.chance(0.2) ? "Edited" : prev.subject,
    reference: r.chance(0.1) ? "PO-2" : prev.reference,
    tax_exempt: r.chance(0.1) ? !prev.tax_exempt : prev.tax_exempt,
  };
}

/** The invoice a create wrote from `order`, then overridden by an operator; maybe beside another order, maybe divider-less. */
function randomInvoice(r: ReturnType<typeof rng>, order: Order): Invoice {
  const divider = [
    { uid: ORDER, type: "order", name: "This", description: "", path: [ORDER] },
  ] as unknown as Invoice["items"];
  const built = buildOrderScopedItems(order.items, ORDER).filter((row) => row.type !== "order");
  const scoped = built.flatMap((row) => {
    if (row.type !== "rental") return [row];
    if (r.chance(0.1)) return [];
    if (r.chance(0.15)) return [{ ...row, name: "Invoice name" }];
    if (r.chance(0.1)) return [{ ...row, quantity: row.quantity + 1 }];
    return [row];
  });
  const destinations: InvoiceDestinationPair[] = order.destinations.map((p) => ({ uid_source: ORDER, ...p }) as unknown as InvoiceDestinationPair);
  const other = [
    { uid: OTHER, type: "order", name: "Other", description: "", path: [OTHER] },
  ] as unknown as Invoice["items"];
  const shape = r.pick(["alone", "after-other", "before-other", "no-divider"] as const);
  const block = [...divider, ...scoped];
  // A pre-divider invoice states the order's rows with no divider above them.
  const items = shape === "alone"
    ? block
    : shape === "after-other"
    ? [...other, ...block]
    : shape === "before-other"
    ? [...block, ...other]
    : [...other, ...scoped];
  return {
    ...INVOICE_BASE,
    status: r.pick(["draft", "issued"] as const),
    xero_id: null,
    items: computeInvoiceItemPaths(items),
    destinations,
    query_by_orders: shape === "alone" ? [ORDER] : [ORDER, OTHER],
    subject: r.chance(0.2) ? "Invoice subject" : order.subject,
    reference: order.reference,
    tax_exempt: order.tax_exempt,
  };
}

/** The receivable loop as api-cloudrun `stageOrderInvoiceSync` had it, before the pricing step (frozen). */
function oldReceivable(prev: Order, next: Order, invoice: Invoice, mode: OrderInvoiceFieldSync) {
  const orderUid = next.uid;
  const orderDivider = invoice.items.find((item) => item.type === "order" && item.uid === orderUid);
  const invoiceDestinations = invoice.destinations ?? [];
  let nextItems = invoice.items;
  let nextDestinations = invoiceDestinations;
  if (orderDivider) {
    const scopedItems = getOrderScopedItems(invoice.items, orderDivider.uid).filter((i) => i.type !== "order");
    const scope = syncOrderDestinationScope(prev, next, scopedItems, invoiceDestinations, orderDivider.uid, mode);
    if (!equal(scope.scopedItems, scopedItems)) {
      const withoutScoped = removeOrderScopedItems(invoice.items, orderDivider.uid);
      const dividerIndex = invoice.items.findIndex((item) => item.type === "order" && item.uid === orderDivider.uid);
      const insertAt = dividerIndex >= 0 ? dividerIndex : withoutScoped.length;
      nextItems = [...withoutScoped.slice(0, insertAt), orderDivider, ...scope.scopedItems, ...withoutScoped.slice(insertAt)];
    }
    nextDestinations = scope.destinations;
  } else {
    const destSync = syncOrderDestinationsSelective(prev.destinations, next.destinations, invoiceDestinations, orderUid, new Set(), mode);
    const storedPairByUid = new Map(invoiceDestinations.map((pair) => [pair.uid, pair] as const));
    nextDestinations = destSync.destinations.map((pair) =>
      pair.uid_source === orderUid ? deriveProjectionCollection(pair, storedPairByUid.get(pair.uid), []) : pair
    );
  }
  const leavesEmpty = leavesBillingEmpty(invoice, nextItems);
  const patch: { items?: Invoice["items"]; destinations?: Invoice["destinations"] } = {};
  if (!equal(nextItems, invoice.items)) patch.items = nextItems;
  if (!equal(nextDestinations, invoiceDestinations)) patch.destinations = nextDestinations;
  const { head, counterparty_kept } = mergeBillingHead("receivable", orderInvoiceSharedFields().doc, prev, next, invoice);
  const pricingMoved = ["items", "destinations", "counterparty", "tax_exempt", "uid_store"].some((k) => k in patch || k in head);
  return {
    rows: patch.items ? computeInvoiceItemPaths(patch.items) : invoice.items,
    destinations: patch.destinations ?? invoiceDestinations,
    head,
    counterparty_kept,
    leavesEmpty,
    moved: "items" in patch || "destinations" in patch,
    reprices: pricingMoved,
    /** The patch stated rows that canonicalise back to the stored ones, and nothing else moved: a write of no change. */
    noOpWrite: patch.items !== undefined && equal(computeInvoiceItemPaths(patch.items), invoice.items) && !("destinations" in patch),
  };
}

Deno.test("syncInitiatorToBilling (receivable) agrees with the frozen api loop over random order edits", () => {
  const r = rng(4004);
  let movedRuns = 0, emptyRuns = 0, noDividerRuns = 0, headRuns = 0, noOpWrites = 0;
  for (let run = 0; run < RUNS; run++) {
    const prev = randomOrder(r);
    const next = editOrder(r, prev);
    const invoice = randomInvoice(r, prev);
    const handled = new Set(prev.items.filter(() => r.chance(0.1)).map((i) => i.path.join("/")));
    const mode: OrderInvoiceFieldSync = { holidays: [], isHandled: (path) => handled.has(path.join("/")) };
    const old = oldReceivable(prev, next, invoice, mode);
    const got = syncInitiatorToBilling("receivable", { prev, next, billing: invoice, mode });
    assert(got !== null, `run ${run}: the receivable side never declines a document`);
    const at = `run ${run}`;
    assertEquals(got.rows, old.rows, `${at}: rows`);
    assertEquals(got.destinations, old.destinations, `${at}: destinations`);
    assertEquals(got.head, old.head, `${at}: head`);
    assertEquals(got.counterparty_kept, old.counterparty_kept, `${at}: counterparty_kept`);
    assertEquals(got.leavesEmpty, old.leavesEmpty, `${at}: leavesEmpty`);
    if (old.noOpWrite) {
      // The one declared difference: the old loop compared BEFORE canonicalising
      // paths, so a block that only changed shape wrote rows equal to the stored
      // ones (a version bump and a re-price of no change). Canonical first, it moves nothing.
      assertEquals(got.moved, false, `${at}: a no-op write is not a move`);
      noOpWrites++;
    } else {
      assertEquals(got.moved, old.moved, `${at}: moved`);
      assertEquals(got.reprices, old.reprices, `${at}: reprices`);
    }
    if (got.moved) movedRuns++;
    if (got.leavesEmpty) emptyRuns++;
    if (!invoice.items.some((i) => i.uid === ORDER)) noDividerRuns++;
    if (Object.keys(got.head).length > 0) headRuns++;
  }
  // Every arm was reached, so the agreement is not over an empty class.
  for (const [arm, n] of Object.entries({ movedRuns, emptyRuns, noDividerRuns, headRuns })) assert(n > 20, `${arm}: ${n}`);
});

// ── Payable ──────────────────────────────────────────────────────────

const PURCHASE = "testpurch10000000000";
const OTHER_PURCHASE = "testpurch20000000000";
const DIV = "9a1b2c3d-0000-4000-8000-0000000000d1";
const BUY_UIDS = ["testline000000000001", "testline000000000002", "testline000000000003", "testline000000000004"];

function buy(uid: string, quantity: number, name: string): PurchaseItem {
  return payableLine("sale", { uid, name, quantity, amount_cents: quantity * 1500, price: payablePrice(0), uid_tax_class: TAX_CLASS, landed_costs: [] }, DIV);
}

function purchaseOf(items: PurchaseItem[], head: { subject: string; reference: string | null }): Purchase {
  return {
    uid: PURCHASE, number: 1, status: "active",
    counterparty: { uid: "testsupp100000000000", name: "Vision" },
    uid_store: "teststore10000000000",
    date: iso(1), date_fs: mockTimestamp,
    ...head,
    items: [purchaseDivider(DIV), ...items],
    destinations: [purchasePair(DIV)],
    totals: { subtotal_cents: 0, subtotal_discounted_cents: 0, discount_amount_cents: 0, taxes: [], transaction_fees: [], total_cents: 0 },
    query_by_products: [], query_by_orders: [], query_by_item_types: ["sale"], query_by_bills: [], bills: [], credits: [], query_by_credits: [],
    bookings_breakdown: {},
    version: 0, created_by: { uid: "u", name: "U" }, updated_by: { uid: "u", name: "U" }, created_at: mockTimestamp, updated_at: mockTimestamp,
  } as unknown as Purchase;
}

function randomPurchase(r: ReturnType<typeof rng>): Purchase {
  const lines = BUY_UIDS.filter(() => r.chance(0.7)).map((uid) => buy(uid, r.int(1, 5), "Radio"));
  return purchaseOf(lines.length > 0 ? lines : [buy(BUY_UIDS[0], 2, "Radio")], { subject: "Radios", reference: null });
}

function editPurchase(r: ReturnType<typeof rng>, prev: Purchase): Purchase {
  const lines: PurchaseItem[] = [];
  for (const item of prev.items) {
    if (!isPurchaseLine(item)) continue;
    if (r.chance(0.15)) continue;
    let next: PurchaseItem = item;
    if (r.chance(0.25)) { const q = r.int(1, 6); next = buy(item.uid, q, item.name); }
    if (r.chance(0.2)) next = { ...next, name: "Renamed" };
    lines.push(next);
  }
  if (r.chance(0.2)) lines.push(buy("testline000000000009", 1, "New"));
  return purchaseOf(r.chance(0.1) ? [] : lines, {
    subject: r.chance(0.2) ? "Edited" : prev.subject,
    reference: r.chance(0.1) ? "INV-9" : prev.reference,
  });
}

function randomBill(r: ReturnType<typeof rng>, purchase: Purchase): PurchaseBill {
  const lines = purchase.items.flatMap((item): PurchaseDocumentRow[] => {
    if (!isPurchaseLine(item)) return [];
    const row = projectPurchaseLineToBillLine(item, { uid_purchase: PURCHASE, quantity: item.quantity, from: 0 });
    if (r.chance(0.1)) return [];
    if (r.chance(0.15)) return [{ ...row, name: "Bill name" }];
    return [row];
  });
  const block: PurchaseDocumentRow[] = [
    { uid: PURCHASE, type: "purchase", name: "PO-1", path: [PURCHASE], description: "" },
    billDivider(DIV, [PURCHASE, DIV]),
    ...lines,
  ];
  const other: PurchaseDocumentRow[] = [{ uid: OTHER_PURCHASE, type: "purchase", name: "PO-2", path: [OTHER_PURCHASE], description: "" }];
  const shape = r.pick(["alone", "after-other", "before-other", "no-divider"] as const);
  const items = shape === "alone" ? block : shape === "after-other" ? [...other, ...block] : shape === "before-other" ? [...block, ...other] : other;
  return {
    uid: "testbill000000000001", number: 1, status: r.pick(["draft", "issued"] as const), subject: r.chance(0.2) ? "Bill subject" : purchase.subject,
    query_by_purchases: [PURCHASE], number_purchases: [1],
    counterparty: purchase.counterparty, origin: "pushed", xero_document: "invoice", xero_id: null,
    date: iso(10), date_fs: mockTimestamp, due_date: iso(20), due_date_fs: mockTimestamp, reference: purchase.reference,
    items: computePurchaseDocumentItemPaths(items),
    destinations: [{ uid_source: PURCHASE, ...purchasePair(DIV) }],
    totals: { subtotal_cents: 0, subtotal_discounted_cents: 0, discount_amount_cents: 0, taxes: [], transaction_fees: [], total_cents: 0, amount_paid_cents: 0, amount_credited_cents: 0, amount_void_cents: 0, amount_due_cents: 0 },
    uid_thread: "thread10000000000000", version: 0,
    created_by: { uid: "u", name: "U" }, updated_by: { uid: "u", name: "U" }, created_at: mockTimestamp, updated_at: mockTimestamp,
  } as unknown as PurchaseBill;
}

/** The payable loop as core `syncPurchaseToBills` had it, before pricing (frozen). `null` = untouched. */
function oldPayable(prev: Purchase, next: Purchase, bill: PurchaseBill, mode: OrderInvoiceFieldSync) {
  const uidPurchase = next.uid;
  const start = bill.items.findIndex((row) => row.type === "purchase" && row.uid === uidPurchase);
  if (start < 0) return null;
  let end = start + 1;
  while (end < bill.items.length && bill.items[end].path[0] === uidPurchase) end++;
  const scoped = bill.items.slice(start + 1, end);
  const { items: synced, destinations } = syncPurchaseDestinationScope(prev, next, scoped, bill.destinations, mode);
  const rows = computePurchaseDocumentItemPaths([...bill.items.slice(0, start + 1), ...synced, ...bill.items.slice(end)]);
  const { head, counterparty_kept } = mergeBillingHead("payable", purchaseBillSharedFields().doc, prev, next, bill);
  const moved = !sameSharedValue(rows, bill.items) || !sameSharedValue(destinations, bill.destinations);
  return { rows, destinations, head, counterparty_kept, leavesEmpty: leavesBillingEmpty(bill, rows), moved, reprices: moved };
}

Deno.test("syncInitiatorToBilling (payable) agrees with the frozen syncPurchaseToBills loop over random purchase edits", () => {
  const r = rng(8008);
  let movedRuns = 0, emptyRuns = 0, declinedRuns = 0, headRuns = 0;
  for (let run = 0; run < RUNS; run++) {
    const prev = randomPurchase(r);
    const next = editPurchase(r, prev);
    const bill = randomBill(r, prev);
    const mode: OrderInvoiceFieldSync = { holidays: [], isHandled: () => false };
    const old = oldPayable(prev, next, bill, mode);
    const got = syncInitiatorToBilling("payable", { prev, next, billing: bill, mode });
    assertEquals(got, old, `run ${run}`);
    if (got === null) { declinedRuns++; continue; }
    if (got.moved) movedRuns++;
    if (got.leavesEmpty) emptyRuns++;
    if (Object.keys(got.head).length > 0) headRuns++;
  }
  for (const [arm, n] of Object.entries({ movedRuns, emptyRuns, declinedRuns, headRuns })) assert(n > 20, `${arm}: ${n}`);
});

Deno.test("initiatorTakesBillingProjection: live, booked business only", () => {
  // The set both projection writers spelled by hand, frozen here as the oracle.
  const skipped = ["draft", "canceled", "complete"];
  assertEquals(INITIATOR_STATUSES.filter((status) => !initiatorTakesBillingProjection({ status })).sort(), [...skipped].sort());
});
