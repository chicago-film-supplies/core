/**
 * Purchase → bill: the projector, the "already billed" readers, the payable arm
 * of `priceDocument` and the purchase → bill sync (`src/utils/purchase-documents.ts`;
 * purchases-as-documents D5, D7; one-document-model Phases 2–3).
 *
 * Since Phase 3 a bill line sits at `[purchase uid, ...its purchase line's
 * path]` under the purchase's `purchase` divider, and the sync IS the order →
 * invoice sync's engine. The unit charge-window readers retired with the
 * windows; a time line is still refused until it meters its pair's windows.
 */
import { buildRemainder } from "../src/utils/billing-remainder.ts";
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  PAYABLE_LINE_CLAIMS,
  creditTimeCounts,
  purchaseBillingFold,
  purchaseInitiator,
  type PurchaseBilledDocuments,
  projectPurchaseLineToBillLine,
  purchaseBillIsLive,
  purchaseBillSharedFields,
  purchaseCreditIsLive,
  purchaseDocumentScope,
  billedPoolCreditMoney,
  billLineCreditMoney,
  billLineCredited,
  resyncPurchaseBillLines,
  syncPurchaseToBills as syncBills,
  type SyncPurchaseToBillsArgs,
} from "../src/utils/purchase-documents.ts";
import { billingRowPart, chargeWindowContext, flatPayablePrice, lineRefusalLabel, partOf, priceDocument, PriceRefusalError, purchaseTotals } from "../src/utils/price-document.ts";
import type { PricingFormulas } from "../src/utils/price-formulas.ts";
import type { TaxCatalog } from "../src/utils/tax-classes.ts";
import { billProductLineInput, purchaseLineInput } from "./helpers/lines.ts";
import { asCreditRows, hireDates, payableDocPrice, payablePrice, billDivider, purchaseDivider, purchasePair, payableLine, withPayableMoney, supplierSnapshot } from "./helpers/payable.ts";
import {
  computeDocumentDiffs,
  type DocumentDiffContext,
  type DocumentDiffEntry,
  type DocumentDiffSources,
  type DocumentQuantityEntry,
  type DocumentSourceDiffEntry,
} from "../src/utils/documentDiff.ts";
import { type DocumentDiffOutOfService, purchaseOutOfServiceInputs } from "../src/utils/quantityAccounting.ts";
import { inboundBookingIdFor, isReceivedDamagedRecord, PAYABLE_OOS_REASONS } from "../src/utils/bookings-inbound.ts";
import { projectReceiptItems, receiptLineOf } from "../src/utils/purchase-receipts.ts";
import { movementId } from "../src/utils/movements.ts";
import { priceFormulaRefOf } from "../src/utils/price-formulas.ts";
import { frozenCumulativeShareCents, frozenFlatShareCents } from "./helpers/frozen-line-money.ts";
import { applyDiscountTerms, lineUnitsCents, payableStoredMoney, statedLine as pseudoLine } from "../src/utils/price-formulas.ts";
import { timeCreditMoney } from "../src/schemas/_line-money.ts";
import {
  emptyBookingBreakdown,
  type Purchase,
  type PurchaseBill,
  PurchaseBillSchema,
  PurchaseSchema,
  PurchaseCreditSchema,
  PurchaseReceiptSchema,
  type PurchaseReceiptItemType,
  type PurchaseReceiptLineItemType,
  UpdatePurchaseBillInput,
  type PurchaseCredit,
  type PurchaseDocumentItem,
  type PurchaseDocumentRow,
  type PurchaseItem,
  type PurchaseRow,
  type PurchaseReceipt,
  type PurchaseRentalItem,
  purchaseDocumentLines,
  PurchaseItemInput,
  purchaseLineKeyOf,
  purchaseLines,
  PurchaseSaleItemSchema,
  PurchaseReplacementItemSchema,
  isPurchaseLine,
  PurchaseBillDestinationInput,
  deriveEndpointMirrors,
} from "../src/schemas/mod.ts";
import { computeItemPaths } from "../src/utils/orders.ts";
import { accountBilling, actedBilledUnits } from "../src/utils/quantityAccounting.ts";
import { purchaseLineMoneyIssues, purchaseTotalsIssues, zeroPricedMoneyIssues } from "../src/schemas/purchase.ts";
import { applyDateEdit } from "../src/utils/dates.ts";
import { orderLineClaimIssues } from "../src/utils/invoices.ts";
import { initiatorActionsFor } from "../src/utils/document-actions.ts";
import { FIXED, VISION } from "./helpers/formulas.ts";
import { mockTimestamp, tsAt } from "./helpers/timestamp.ts";
import { getTestDoc } from "../src/schemas/testing.ts";

/** The tax class every payable test line is stamped with: exempt on this side, so it prices nothing. */
import { billedNetAP } from "./helpers/account.ts";

import { cancelOnBilling, resyncRefusal } from "../src/utils/billing-sync.ts";

/** The sync with nothing handled by the warehouse, unless the case says so (ruling 341). */
const syncPurchaseToBills = (
  args: Omit<SyncPurchaseToBillsArgs, "isHandled" | "void_contexts"> & Partial<Pick<SyncPurchaseToBillsArgs, "isHandled" | "void_contexts">>,
) => syncBills({ isHandled: () => false, void_contexts: noCreditContexts(args), ...args });
/**
 * Each bill's void context as these fixtures have it, COMPLETE: no supplier
 * credit exists, and the purchase is billed by exactly these bills, with its
 * post-write rows (what `voidStrandsCreditRefusal` reads on an edit).
 */
function noCreditContexts(args: Pick<SyncPurchaseToBillsArgs, "next" | "bills">): SyncPurchaseToBillsArgs["void_contexts"] {
  const ctx = { credits: [], initiators: [{ initiator: args.next, billing: args.bills, credits: [] }] };
  return new Map(args.bills.map((b) => [b.uid, ctx]));
}
const TAX_CLASS = "TaxClassResale000000";

/** An empty catalog: no class resolves a rate, so an exempt line's `taxes_base` is `[]`. */
const NO_TAXES: TaxCatalog = { codes: [], rates: [], classes: [] };
const TAX = { origin: "chicago", catalog: NO_TAXES } as const;
const payableCtx = (kind: "purchase" | "purchase_bill" | "purchase_credit") => ({
  document: { kind },
  tax: { ...TAX, asOf: jan(1) },
});

const PURCHASE = "testpurch10000000000";
/** The purchase's one destination divider and pair. */
const DIV = "9a1b2c3d-0000-4000-8000-0000000000d1";
const PRODUCT = "testprod100000000000";
const actor = { uid: "testuser100000000000" };
const iuid = (n: number) => `9a1b2c3d-0000-4000-8000-${String(n).padStart(12, "0")}`;
/** A deterministic LINE uid per index, product-shaped: a payable catalog line's uid IS its product's (W4K). */
const lid = (n: number) => `testline${String(n).padStart(12, "0")}`;
/** A Chicago midnight in January (CST). */
const jan = (d: number) => `2026-01-${String(d).padStart(2, "0")}T00:00:00.000-06:00`;

const VISION_RATES = [{ rate_key: "month", amount_cents: 15750 }, { rate_key: "week", amount_cents: 4500 }];
const FIXED_REF = priceFormulaRefOf(FIXED);

/** Vision hotspots on a time subrent of `quantity` units. */
function visionLine(over: Partial<PurchaseRentalItem> = {}): PurchaseRentalItem {
  const uid = over.uid ?? lid(1);
  return payableLine("rental", {
    uid,
    name: "Hotspot",
    quantity: 2,
    amount_cents: null,
    price: { ...payablePrice(0, { formula: priceFormulaRefOf(VISION) }), rates: VISION_RATES },
    ledger_account: 5100,
    uid_tax_class: TAX_CLASS,
    uid_orders: [],
    ...over,
  }, DIV);
}

/** A FLAT buy of 3 radios for $1,409.85. */
function buyLine(over: Record<string, unknown> = {}): PurchaseItem {
  const uid = typeof over.uid === "string" ? over.uid : lid(2);
  return payableLine("sale", {
    uid,
    name: "Walkie Talkie",
    quantity: 3,
    amount_cents: 140985,
    price: payablePrice(0, { formula: FIXED_REF }),
    ledger_account: 1999,
    uid_tax_class: TAX_CLASS,
    landed_costs: [],
    ...over,
  }, DIV);
}

/** The purchase's `purchase` divider and its destination divider, as they sit on a bill. */
const SCOPE: PurchaseDocumentRow[] = [
  { uid: PURCHASE, type: "purchase", name: "PO-1", path: [PURCHASE], description: "" },
  billDivider(DIV, [PURCHASE, DIV]),
];

/**
 * The purchase's own divider rows, at purchase-relative paths: what a reader of
 * the billing fold must be handed, or the bill's destination divider reads as
 * one the bill authored and nothing under it bills a purchase line (F2 rule 3).
 */
const PURCHASE_DIVIDERS: PurchaseBilledDocuments["purchase_items"] = [purchaseDivider(DIV)];

/** A bill of `items` (lines at their purchase paths) under the purchase's dividers. */
function billDoc(number: number, items: PurchaseDocumentItem[], over: Partial<PurchaseBill> = {}): PurchaseBill {
  const total = items.reduce((s, i) => s + i.amount_cents, 0);
  return {
    uid: `testbill${String(number).padStart(12, "0")}`,
    number,
    status: "issued",
    subject: "",
    query_by_purchases: [PURCHASE],
    number_purchases: [1],
    counterparty: supplierSnapshot({ uid: "testsupp100000000000", name: "Vision" }),
    origin: "pushed",
    xero_document: "invoice",
    xero_id: null,
    date: "2026-02-10T00:00:00.000-06:00",
    date_fs: mockTimestamp,
    due_date: "2026-03-10T00:00:00.000-06:00",
    due_date_fs: mockTimestamp,
    reference: null,
    items: [...SCOPE, ...items],
    destinations: [{ uid_source: PURCHASE, ...purchasePair(DIV) }],
    ...deriveEndpointMirrors([purchasePair(DIV)]),
    totals: { ...BILL_BREAKDOWN, total_cents: total, amount_paid_cents: 0, amount_credited_cents: 0, amount_void_cents: 0, amount_due_cents: total },
    uid_thread: "thread10000000000000",
    version: 0,
    created_by: actor,
    updated_by: actor,
    created_at: mockTimestamp,
    updated_at: mockTimestamp,
    ...over,
  };
}

/** The invoice's breakdown keys a bill's totals carry (ruling 105); their values are not refined. */
const BILL_BREAKDOWN = { subtotal_cents: 0, subtotal_discounted_cents: 0, discount_amount_cents: 0, taxes: [], transaction_fees: [] };

const NONE: PurchaseBilledDocuments = { uid_purchase: PURCHASE, purchase_items: PURCHASE_DIVIDERS, bills: [], credits: [] };
/**
 * The bill line projected from `item` for `quantity` units after `from` units
 * already billed — at its path, with its uid. (`_n` is legacy.)
 */
const project = (item: PurchaseItem, _n = 10, quantity = 1, from = 0) =>
  projectPurchaseLineToBillLine(item, { uid_purchase: PURCHASE, quantity, from });
/**
 * A line's money as a writer stamps it (D7): the net, and the stated gross it
 * implies, `net + discount cents`, so the line stays closed.
 */
const restated = <L extends { amount_cents: number | null; price: { discount: { amount_cents: number } | null } }>(line: L, net: number): L =>
  ({ ...line, amount_cents: net, price: { ...line.price, stated_cents: net + (line.price.discount?.amount_cents ?? 0) } });
/** {@link project} of a replacement line: the bill arm that carries `out_of_service`. */
const projectReplacement = (item: PurchaseItem, quantity: number) => {
  const row = project(item, 10, quantity);
  assert(row.type === "replacement");
  return row;
};
/** The bill lines of a bill, dividers dropped. */
const linesOf = (bill: PurchaseBill) => purchaseDocumentLines(bill.items);

// ── Flat lines ──────────────────────────────────────────────────────

Deno.test("projector: a FLAT line bills its cumulative share — three bills of one telescope to the line's amount", () => {
  const item = buyLine();
  const amounts: number[] = [];
  for (let k = 0; k < 3; k++) {
    const line = project(item, 10 + k, 1, k);
    amounts.push(line.amount_cents);
    assertEquals(line.price?.counts, [{ rate_key: "flat", num: 1, den: 1 }], "the flat meter's one tier (ruling 108)");
  }
  assertEquals(amounts.reduce((a, b) => a + b, 0), 140985);
  assertEquals(amounts, [46995, 46995, 46995]);
});

Deno.test("projector: OVER-billing a flat line still defaults, at the same per-unit rate (D5: flagged, never refused)", () => {
  const line = project(buyLine(), 10, 1, 3);
  assertEquals(line.amount_cents, 46995);
  // Within the ordered count it is exactly the old cumulative share.
  assertEquals(project(buyLine(), 10, 2).amount_cents, frozenCumulativeShareCents(140985, 3, 0, 2));
});

Deno.test("projector: a flat line's discount is recorded as its share; amount_cents stays the NET (ruling 7)", () => {
  const item = buyLine({ price: payablePrice(140985, { formula: FIXED_REF, discount: { rate: 10, type: "percent", amount_cents: 15665 } }) });
  const line = project(item, 10, 1);
  assertEquals(line.amount_cents, 46995);
  assertEquals(line.price?.discount?.amount_cents, 5222);
  assertEquals([line.price.subtotal_cents, line.price.subtotal_discounted_cents, line.price.total_cents], [46995 + 5222, 46995, 46995]);
});

Deno.test("projector: a TIME line projects UNPRICED, carrying its seed counts — the bill pricer prices it", () => {
  const seed = [{ rate_key: "month", num: 0, den: 1 }, { rate_key: "week", num: 1, den: 1 }];
  const line = projectPurchaseLineToBillLine(visionLine(), { uid_purchase: PURCHASE, quantity: 2, from: 0, counts: seed });
  assertEquals(line.path, [PURCHASE, DIV, visionLine().uid]);
  assertEquals(line.price.counts, seed);
  assertEquals(line.price.rates, VISION_RATES);
  assertEquals([line.amount_cents, line.price.subtotal_cents, line.price.total_cents], [0, 0, 0]);
  assertEquals(projectPurchaseLineToBillLine(visionLine(), { uid_purchase: PURCHASE, quantity: 2, from: 0 }).price.counts, []);
});

Deno.test("projector: a bill line sits AT its purchase line's path under the purchase divider, with its uid", () => {
  const line = project(buyLine(), 10, 1);
  assertEquals(line.uid, buyLine().uid);
  assertEquals(line.path, [PURCHASE, DIV, buyLine().uid]);
  assertEquals(line.path_source_item, null, "a line at its own path states no move pointer (ruling 204: `null`)");
});

// ── The projected line is a valid stored line ───────────────────────

Deno.test("projected flat lines parse inside a PUSHED bill, and in a LINKED one", () => {
  const other = buyLine({ uid: lid(5), path: [DIV, lid(5)] });
  const items = [project(buyLine(), 10, 1), project(other, 11, 2, 1)];
  for (const over of [{}, { origin: "linked" as const, xero_id: "8a1b2c3d-0000-4000-8000-000000000001" }]) {
    const r = PurchaseBillSchema.safeParse(billDoc(1, items, over));
    assert(r.success, JSON.stringify(r.error?.issues));
  }
});

// ── priceDocument, payable arm ──────────────────────────────────────

Deno.test("priceDocument (payable): the stated amount IS the money, the discount the gross on top; totals are the Σ", () => {
  const discount = { rate: 10, type: "percent" as const, amount_cents: 5222 };
  const base = project(buyLine(), 10, 1);
  // A line whose stored money is stale: the pricer derives it from the stated gross less the declared cents.
  const stale = { ...base, price: { ...base.price, discount, stated_cents: 46995 + 5222, subtotal_cents: 1, subtotal_discounted_cents: 1, total_cents: 1 } };
  // A FLAT line stating neither its gross nor its rates is refused (ruling 189: either is its money input).
  assertThrows(
    () => priceDocument([{ ...stale, price: { ...stale.price, stated_cents: null } }], payableCtx("purchase_bill")),
    PriceRefusalError,
    "states neither its gross",
  );
  const freight = restated(project(buyLine({ uid: lid(5), path: [DIV, lid(5)] }), 11, 1), 1500);
  const priced = priceDocument([stale, freight], payableCtx("purchase_bill"));
  assertEquals(priced.items[0].price.subtotal_cents, 46995 + 5222);
  assertEquals(priced.items[0].price.subtotal_discounted_cents, 46995);
  assertEquals(priced.items[0].price.total_cents, 46995);
  assertEquals(priced.items[0].price.discount, discount, "the declared discount is kept, not re-derived");
  assertEquals(priced.items[1].price.total_cents, 1500);
  assertEquals(priced.totals.total_cents, 46995 + 1500);
  assertEquals(priced.totals.discount_amount_cents, 5222);
  assertEquals(priced.replacement_total_cents, null);
  assertEquals(stale.price.total_cents, 1, "pure: the caller's line is untouched");
  const r = PurchaseBillSchema.safeParse(billDoc(1, priced.items));
  assert(r.success, JSON.stringify(r.error?.issues));
});

Deno.test("priceDocument (payable): a LINKED line's stamped Xero amount prices to exactly itself", () => {
  // The link writer stamps Xero's net and restates the gross it implies (D7).
  const line = restated(project(buyLine(), 10, 3), 140000);
  const priced = priceDocument([line], payableCtx("purchase_bill"));
  assertEquals(priced.items[0].price.total_cents, 140000);
  assertEquals(priced.items[0].amount_cents, 140000);
});

Deno.test("priceDocument (payable): prices a PURCHASE line, which states the flat meter's counts (ruling 108)", () => {
  const priced = priceDocument([buyLine()], payableCtx("purchase"));
  assertEquals(priced.items[0].price.total_cents, 140985);
  assertEquals(priced.items[0].price.counts, [{ rate_key: "flat", num: 1, den: 1 }]);
});

Deno.test("priceDocument (payable): a PURCHASE's totals are the initiator's — the Σ of its lines, a time line 0, and its subrent replacement (D5)", () => {
  // $1,409.85 of radios, a time subrent of 2 hotspots (commits nothing) stating
  // a $45 replacement each, and a $15 freight charge. Stated by hand.
  const hotspots = visionLine({ price: { ...visionLine().price, replacement_cents: 4500 } });
  const freight = buyLine({ uid: lid(5), path: [DIV, lid(5)], name: "Freight", quantity: 1, amount_cents: 1_500 });
  const priced = priceDocument([buyLine(), hotspots, freight], payableCtx("purchase"));
  const want = {
    discount_amount_cents: 0,
    subtotal_cents: 142_485,
    subtotal_discounted_cents: 142_485,
    taxes: [],
    transaction_fees: [],
    total_cents: 142_485,
  };
  assertEquals(priced.totals, want);
  assertEquals(priced.replacement_total_cents, 9_000);
  // What the writer stores satisfies the document refine, which re-sums the stored lines.
  const totals = { ...priced.totals, replacement_total_cents: priced.replacement_total_cents! };
  assertEquals(purchaseTotalsIssues([purchaseDivider(DIV), ...priced.items], totals), []);
  // The writers' stage-5 fold over the stored rows is the same figure.
  assertEquals(purchaseTotals([purchaseDivider(DIV), ...priced.items]), totals);
  // A bill is not an initiator: no replacement total.
  assertEquals(priceDocument([restated(project(buyLine(), 10, 3), 140985)], payableCtx("purchase_bill")).replacement_total_cents, null);
});

// ── Time lines (one-document-model Phase 3, item 10) ────────────────
//
// Vision's "weekly while on" meters a week per 7 days and caps at a month for
// 28 (`tests/helpers/formulas.ts`). Two hotspots over 14 days are 2 weeks × $45
// × 2 = $180.00; over 7 days, 1 week × $45 × 2 = $90.00. Stated by hand.

const WEEK_2 = [{ rate_key: "month", num: 0, den: 1 }, { rate_key: "week", num: 2, den: 1 }];
const WEEK_1 = [{ rate_key: "month", num: 0, den: 1 }, { rate_key: "week", num: 1, den: 1 }];
const FORMULAS: PricingFormulas = new Map([[VISION.uid, VISION]]);
/** The purchase's pair with charge windows — a fortnight from Jan 1. */
const chargedPair = () => {
  const pair = purchasePair(DIV, { start: jan(1), end: null });
  return { ...pair, dates: { ...pair.dates, charge_windows: [{ start: jan(1), end: jan(15) }] } };
};
const billCtx = (time = true) => ({
  document: { kind: "purchase_bill" as const },
  tax: { ...TAX, asOf: jan(20) },
  ...(time
    ? { time: { formulas: FORMULAS, holidays: [], charge_windows: chargeWindowContext([{ uid_source: PURCHASE, ...chargedPair() }]) } }
    : {}),
});
const timeBillLine = (counts: { rate_key: string; num: number; den: number }[] = []) =>
  projectPurchaseLineToBillLine(visionLine(), { uid_purchase: PURCHASE, quantity: 2, from: 0, counts });

Deno.test("priceDocument (payable): a TIME purchase line commits nothing — zero money, no amount", () => {
  const [priced] = priceDocument([visionLine()], payableCtx("purchase")).items;
  assertEquals(priced.amount_cents, null);
  assertEquals([priced.price.subtotal_cents, priced.price.subtotal_discounted_cents, priced.price.total_cents], [0, 0, 0]);
});

Deno.test("priceDocument (payable): a PUSHED time bill line is metered from its pair and priced rates × counts", () => {
  const [metered] = priceDocument([timeBillLine()], billCtx()).items;
  assertEquals(metered.price.counts, WEEK_2);
  assertEquals([metered.amount_cents, metered.price.subtotal_discounted_cents, metered.price.total_cents], [18000, 18000, 18000]);
  // Stated counts (the remaining-to-bill seed) are the line's own and win over the meter.
  const [stated] = priceDocument([timeBillLine(WEEK_1)], billCtx()).items;
  assertEquals(stated.price.counts, WEEK_1);
  assertEquals(stated.amount_cents, 9000);
  const r = PurchaseBillSchema.safeParse({
    ...billDoc(1, [metered]),
    destinations: [{ uid_source: PURCHASE, ...chargedPair() }],
  });
  assert(r.success, JSON.stringify(r.error?.issues));
});

/** A time bill line that STATES its gross (ruling 189): a linked one the link paired to Xero's money, or an operator's total. */
const statedTimeBillLine = (stated: number, counts = WEEK_2) => {
  const line = timeBillLine(counts);
  return { ...line, price: { ...line.price, stated_cents: stated } };
};
const LINKED = { origin: "linked" as const, xero_id: "8a1b2c3d-0000-4000-8000-000000000004" };

Deno.test("priceDocument (payable): a time bill line prices by its OWN kind, never the bill's origin (api-cloudrun#1608)", () => {
  // Stated: its gross is the money, its counts are kept for the record.
  const [stated] = priceDocument([statedTimeBillLine(17500)], billCtx()).items;
  assertEquals([stated.amount_cents, stated.price.subtotal_cents, stated.price.total_cents], [17500, 17500, 17500]);
  assertEquals(stated.price.counts, WEEK_2, "its counts are whatever it stated");
  // Unstated: a RATE line, metered from its pair whatever amount it carried in.
  const [rate] = priceDocument([{ ...timeBillLine(), amount_cents: 17500 }], billCtx()).items;
  assertEquals(rate.price.counts, WEEK_2);
  assertEquals([rate.amount_cents, rate.price.total_cents], [18000, 18000], "an unstated linked time line meters to its pushed twin's cents");
  // A stated time line with a discount: net = gross − discount cents (D7).
  const discounted = statedTimeBillLine(20000);
  discounted.price = { ...discounted.price, discount: { type: "flat", rate: 10, amount_cents: 2000 } };
  const [net] = priceDocument([discounted], billCtx()).items;
  assertEquals([net.amount_cents, net.price.subtotal_cents, net.price.discount?.amount_cents], [18000, 20000, 2000]);
  // Every one parses on a PUSHED and a LINKED bill — the pushed stated line was unwritable before #1608.
  for (const line of [stated, rate, net]) {
    for (const over of [{}, LINKED]) {
      const r = PurchaseBillSchema.safeParse({
        ...billDoc(1, [line], over),
        destinations: [{ uid_source: PURCHASE, ...chargedPair() }],
      });
      assert(r.success, JSON.stringify(r.error?.issues));
    }
  }
  // The part door and the time credit read the line's money as the pricer stored it.
  for (const line of [stated, rate, net]) {
    const whole = billingRowPart(line, 0, line.quantity);
    assertEquals([whole.net_cents, whole.gross_cents], [line.amount_cents, line.price.subtotal_cents], `billingRowPart, ${line.amount_cents}`);
    const one = billingRowPart(line, 0, 1).net_cents + billingRowPart(line, 1, 2).net_cents;
    assertEquals(one, line.amount_cents, "its parts sum to it");
    const timeBack = timeCreditMoney(line, { units_credited: 0, units: line.quantity, credited: line.price.counts });
    assertEquals(timeBack.net_cents, line.amount_cents, `timeCreditMoney of all its time, ${line.amount_cents}`);
  }
});

Deno.test("priceDocument (payable): an unpointed time bill line stating neither counts nor a gross is refused on either origin (api-cloudrun#1608)", () => {
  const bare = { ...timeBillLine(), amount_cents: 17500 };
  for (const over of [{}, LINKED]) {
    const r = PurchaseBillSchema.safeParse({ ...billDoc(1, [bare], over), destinations: [{ uid_source: PURCHASE, ...chargedPair() }] });
    assert(!r.success);
    assert(r.error.issues.some((i) => i.path.join(".").endsWith("price.counts")), JSON.stringify(r.error.issues));
  }
  // A stated gross is the other way to say what it moves.
  const stated = { ...statedTimeBillLine(17500), price: { ...statedTimeBillLine(17500).price, counts: [] } };
  const [priced] = priceDocument([stated], billCtx(false)).items;
  assertEquals(priced.amount_cents, 17500, "a stated time line needs no windows to meter");
});

Deno.test("priceDocument (payable): a pushed time line with no counts and no windows is refused by name", () => {
  assertThrows(() => priceDocument([timeBillLine()], billCtx(false)), PriceRefusalError, "no windows to meter");
  const bare = { ...billCtx(), time: { formulas: FORMULAS, holidays: [], charge_windows: [] } };
  assertThrows(() => priceDocument([timeBillLine()], bare), PriceRefusalError, "no destination pair with charge windows");
});

/** The refusal `fn` throws: its message and its structured line. */
function refusal(fn: () => unknown): PriceRefusalError {
  try {
    fn();
  } catch (e) {
    if (e instanceof PriceRefusalError) return e;
    throw e;
  }
  throw new Error("expected a PriceRefusalError");
}

Deno.test("owner-rulings 2026-12-09 (payable): a line-naming refusal names the line by label AND path", () => {
  const time = timeBillLine();
  const e1 = refusal(() => priceDocument([time], billCtx(false)));
  assert(e1.message.startsWith(`Line ${lineRefusalLabel(time)} is priced by time`), e1.message);
  assertEquals(e1.line, { path: time.path, field: "price.counts" });
  const flat = project(buyLine(), 10, 1);
  const neither = { ...flat, price: { ...flat.price, stated_cents: null } };
  const e2 = refusal(() => priceDocument([neither], payableCtx("purchase_bill")));
  assert(e2.message.startsWith(`Line "Walkie Talkie" (${flat.uid}) is flat`), e2.message);
  assertEquals(e2.line, { path: flat.path, field: "price.stated_cents" });
});

/** A payable line flagged `zero_priced` with its discount cleared and `price` laid over its own. */
const flagZeroPriced = <L extends PurchaseItem | PurchaseDocumentItem>(base: L, price: Partial<L["price"]>): L => ({
  ...base,
  zero_priced: true,
  price: { ...base.price, discount: null, ...price },
});

Deno.test("api-cloudrun#1598 (payable): priceDocument refuses a charged zero_priced line by name — a stated total, and a kept rate beside a stated 0 (core#154)", () => {
  for (const kind of ["purchase", "bill"] as const) {
    const ctx = payableCtx(kind === "purchase" ? "purchase" : "purchase_bill");
    const base = kind === "purchase" ? buyLine() : project(buyLine(), 10, 3);
    const flagged = (price: Partial<typeof base.price>) => flagZeroPriced(base, price);
    const e1 = refusal(() => priceDocument([flagged({ stated_cents: 3900 })], ctx));
    assert(e1.message.startsWith(`Line "Walkie Talkie" (${base.uid}) is zero_priced and carries a charge`), `${kind}: ${e1.message}`);
    assertEquals(e1.line, { path: base.path, field: "price.stated_cents" }, kind);
    // A stated $0 that keeps a non-zero rate is refused too: the rate prices it once the total is cleared.
    const e2 = refusal(() => priceDocument([flagged({ stated_cents: 0, rates: [{ rate_key: "flat", amount_cents: 500 }] })], ctx));
    assertEquals(e2.line?.field, "price.rates", kind);
    // Control: flagged and free.
    const [free] = priceDocument([flagged({ stated_cents: 0 })], ctx).items;
    assertEquals(free.amount_cents, 0, kind);
  }
});

Deno.test("api-cloudrun#1598: the payable refine reports the measure that carries the money, as the receivable one does", () => {
  const price = payablePrice(0, { formula: FIXED_REF });
  const issue = (over: Record<string, unknown>, amount: number | null = 0) =>
    zeroPricedMoneyIssues({ zero_priced: true, amount_cents: amount, price: { ...price, ...over } }).map((i) => i.path.join("."));
  assertEquals(issue({ stated_cents: 3900 }), ["price.stated_cents"]);
  assertEquals(issue({ stated_cents: 0, rates: [{ rate_key: "flat", amount_cents: 500 }] }), ["price.rates.0.amount_cents"]);
  assertEquals(issue({ stated_cents: null }, 700), ["amount_cents"]);
  assertEquals(issue({ stated_cents: 0 }), [], "control: flagged and free");
  assertEquals(zeroPricedMoneyIssues({ zero_priced: false, amount_cents: 700, price: { ...price, stated_cents: 700 } }), [], "control: not flagged");
});

/** The Vision line's account over `bills` and `credits`, the purchase's pair the fortnight (6e-0b2 F5). */
function timeLineAccount(bills: PurchaseBill[], credits: PurchaseCredit[] = [], item = visionLine()) {
  const purchase = { uid: PURCHASE, items: [purchaseDivider(DIV), item], destinations: [chargedPair()] };
  const account = accountBilling("payable", purchaseInitiator(purchase), bills, credits, { formulas: FORMULAS, holidays: [] }, new Map());
  return account.lines.find((l) => l.path.join("/") === item.path.join("/"))!;
}
/** A bill of the Vision line over the purchase's fortnight. */
const fortnightBill = (rows: PurchaseDocumentItem[], over: Partial<PurchaseBill> = {}) =>
  billDoc(1, rows, { destinations: [{ uid_source: PURCHASE, ...chargedPair() }], ...over });

Deno.test("the account's remaining over a time line (F5): unbilled units first, a fortnight billed owes nothing, a void bill bills nothing", () => {
  // The decision the one remainder builder reads (6e-0d2, ruling 168; it replaced `splitBillTime`).
  const billed = (over: Partial<PurchaseBill> = {}) => fortnightBill([{ ...timeBillLine(WEEK_2), amount_cents: 18000 }], over);
  const left = (line: ReturnType<typeof timeLineAccount>) => [line.remaining.units, line.remaining.owed.length];
  assertEquals(left(timeLineAccount([])), [2, 0], "nothing billed: both units left at the line's own path");
  assertEquals(left(timeLineAccount([billed()])), [0, 0], "billed in full: nothing unbilled, nothing owed");
  const voided = billed({ status: "void", voided_at: mockTimestamp });
  assertEquals(left(timeLineAccount([voided])), [2, 0], "a void bill bills nothing");
  const one = fortnightBill([{ ...project(visionLine(), 10, 1), price: { ...timeBillLine(WEEK_2).price }, quantity: 1, amount_cents: 9000 }]);
  assertEquals(left(timeLineAccount([one])), [1, 0], "one unit billed, one left");
});


Deno.test("syncPurchaseToBills: a TIME line's quantity follows on its own and the bill re-meters; an overridden one stays", () => {
  const prevItem = visionLine();
  const nextItem = { ...prevItem, quantity: 3 };
  const prev = { ...purchaseDoc([prevItem]), destinations: [chargedPair()] };
  const next = { ...purchaseDoc([nextItem]), destinations: [chargedPair()] };
  const [line] = priceDocument([timeBillLine()], billCtx()).items;
  const bill = { ...billDoc(1, [line]), destinations: [{ uid_source: PURCHASE, ...chargedPair() }] };
  parses(bill);
  const [out] = syncPurchaseToBills({ prev, next, bills: [bill], tax: TAX, time: { formulas: FORMULAS, holidays: [] } });
  assert(out.changed);
  const [synced] = linesOf(out.bill);
  assertEquals([synced.quantity, synced.amount_cents], [3, 27000], "3 hotspots × 2 weeks × $45, re-priced");
  parses(out.bill);
  // An operator who billed only 1 unit keeps 1.
  const edited = { ...bill, items: bill.items.map((r) => (r.uid === line.uid ? { ...r, name: "Hotspots (supplier)", quantity: 1 } : r)) };
  const [kept] = syncPurchaseToBills({ prev, next, bills: [edited], tax: TAX, time: { formulas: FORMULAS, holidays: [] } });
  assertEquals(linesOf(kept.bill)[0].quantity, 1);
});

// ── The purchase → bill sync ────────────────────────────────────────

function syncPurchaseToBillsOver(prev: PurchaseRow[], next: PurchaseRow[], bills: PurchaseBill[]) {
  return syncPurchaseToBills({ prev: purchaseDoc(prev), next: purchaseDoc(next), bills, tax: TAX, time: { formulas: FORMULAS, holidays: [] } });
}

function purchaseDoc(items: PurchaseRow[]): Purchase {
  const hire = items.some((i) => i.type === "rental");
  return {
    uid: PURCHASE,
    number: 1,
    status: "active",
    counterparty: supplierSnapshot({ uid: "testsupp100000000000", name: "Vision" }),
    uid_store: "teststore10000000000",
    date: jan(1),
    date_fs: mockTimestamp,
    subject: "",
    reference: null,
    initiated_by: null,
    items: [purchaseDivider(DIV), ...items],
    destinations: [purchasePair(DIV, hire ? { start: jan(1), end: null } : null)],
    ...deriveEndpointMirrors([purchasePair(DIV)]),
    totals: purchaseTotals([purchaseDivider(DIV), ...items]),
    query_by_products: [PRODUCT],
    query_by_orders: [],
    query_by_item_types: ["rental"],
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

Deno.test("purchaseBillSharedFields().line: price follows as formula ATOM + rates VALUE + discount terms; quantity, amount, the stated gross and the out-of-service link as ONE group", () => {
  const fields = purchaseBillSharedFields().line;
  const kinds = Object.fromEntries(fields.map((f) => [f.path, f.kind]));
  assertEquals(kinds["price.price_formula"], "atom");
  assertEquals(kinds["price.rates"], "propagated");
  assertEquals(kinds["price.discount.rate"], "propagated");
  assertEquals(kinds["price.discount.amount_cents"], "derived");
  assertEquals(kinds["quantity"], "propagated");
  assertEquals(kinds["amount_cents"], "propagated");
  // A replacement line's shares sum to its quantity, so the list moves with it
  // (W4R): a whole VALUE inside the group, which the classifier now reads.
  // `price.stated_cents` is the gross they derive from (ruling 39), so it moves with them.
  assertEquals(
    fields.filter((f) => f.group === "stated_total").map((f) => f.path).sort(),
    ["amount_cents", "out_of_service", "price.stated_cents", "quantity"],
  );
  assertEquals(kinds["out_of_service"], "propagated");
  assertEquals(kinds["dates"], undefined);
  assertEquals(kinds["units"], undefined);
});

const sync = (prev: PurchaseItem[] | PurchaseItem, next: PurchaseItem[] | PurchaseItem, bills: PurchaseBill[]) =>
  syncPurchaseToBills({
    prev: purchaseDoc(Array.isArray(prev) ? prev : [prev]),
    next: purchaseDoc(Array.isArray(next) ? next : [next]),
    bills,
    tax: TAX,
    time: { formulas: FORMULAS, holidays: [] },
  });

const parses = (bill: PurchaseBill) => {
  const r = PurchaseBillSchema.safeParse(bill);
  assert(r.success, JSON.stringify(r.error?.issues));
};

Deno.test("syncPurchaseToBills: a pair endpoint that moves takes the bill's destination and contact lists with it", () => {
  const place = "testdestmoved0000000";
  const contact = { uid: "testcontactmoved0000", first_name: "Eve", middle_name: null, last_name: null, pronunciation: null, name: "Eve", phones: [] };
  const line = buyLine();
  const prev = purchaseDoc([line]);
  const next = { ...prev, destinations: prev.destinations.map((d) => ({ ...d, delivery: { ...d.delivery, uid: place, contact } })) };
  const bill = billDoc(1, [project(line, 10, 1)]);
  parses(bill);
  assert(!bill.query_by_destinations.includes(place), "premise: the bill does not name it yet");
  const [out] = syncPurchaseToBills({ prev, next, bills: [bill], tax: TAX, time: { formulas: FORMULAS, holidays: [] } });
  assertEquals(out.bill.destinations[0].delivery.uid, place);
  assertEquals([out.bill.query_by_destinations.includes(place), out.bill.query_by_contacts], [true, [contact.uid]]);
  parses(out.bill);
});

Deno.test("syncPurchaseToBills: a line closed to 0 (removed, ruling 47) removes an untouched bill line, keeps an edited one, and never empties a bill", () => {
  const prevItem = buyLine();
  const other = buyLine({ uid: lid(5), path: [DIV, lid(5)] });
  const whole = project(prevItem, 10, 3);
  const second = project(other, 10, 3);

  // The bill keeps its other line, and the closed one goes.
  const [out] = syncPurchaseToBillsOver([prevItem, other], [other], [billDoc(1, [whole, second])]);
  assert(out.changed);
  assertEquals(linesOf(out.bill).map((l) => l.uid), [second.uid]);
  assertEquals(out.emptied, null);

  // An edited bill line is an override: it stays, and the diff reports it.
  const edited = { ...whole, name: "Walkie (supplier's wording)" };
  const [kept] = syncPurchaseToBillsOver([prevItem, other], [other], [billDoc(1, [edited, second])]);
  assertEquals(linesOf(kept.bill).map((l) => l.uid).sort(), [whole.uid, second.uid].sort());

  // Its only line: the bill is reported emptied, as it stood, for the writer to void (263).
  const only = billDoc(1, [whole]);
  const [lone] = syncPurchaseToBillsOver([prevItem], [], [only]);
  assertEquals(lone.changed, false);
  assertEquals(lone.emptied, { outcome: "void" });
  assertEquals(lone.bill, only);
  // A bill linked to the supplier's own document in Xero is kept (298).
  const linked = billDoc(1, [whole], { origin: "linked", xero_id: "8a1b2c3d-0000-4000-8000-000000000003" });
  const [held] = syncPurchaseToBills({
    prev: purchaseDoc([prevItem]), next: purchaseDoc([]), bills: [linked], tax: TAX,
    time: { formulas: FORMULAS, holidays: [] }, linked_cleared: new Set([linked.uid]),
  });
  assertEquals([held.emptied, held.changed], [{ outcome: "keep" }, false]);
});

Deno.test("api-cloudrun#1594 item 2: syncPurchaseToBills fails closed on a bill it would void with no void context; a kept linked bill needs none", () => {
  const prevItem = buyLine();
  const whole = project(prevItem, 10, 3);
  const base = { prev: purchaseDoc([prevItem]), next: purchaseDoc([]), tax: TAX, time: { formulas: FORMULAS, holidays: [] } };
  assertThrows(() => syncPurchaseToBills({ ...base, bills: [billDoc(1, [whole])], void_contexts: new Map() }), Error, "void context was not read");
  const linked = billDoc(1, [whole], { origin: "linked", xero_id: "8a1b2c3d-0000-4000-8000-000000000003" });
  const [kept] = syncPurchaseToBills({ ...base, bills: [linked], linked_cleared: new Set([linked.uid]), void_contexts: new Map() });
  assertEquals(kept.emptied, { outcome: "keep" });
  // A bill the edit does not empty needs none either.
  const other = buyLine({ uid: lid(5), path: [DIV, lid(5)] });
  const [still] = syncPurchaseToBills({ ...base, next: purchaseDoc([other]), prev: purchaseDoc([prevItem, other]), bills: [billDoc(1, [whole, project(other, 10, 3)])], void_contexts: new Map() });
  assertEquals(still.emptied, null);
});

Deno.test("ruling 341: received 8 of 10, line removed: the bill still bills it, and is not voided", () => {
  const bought = buyLine({ quantity: 10 });
  const bill = billDoc(1, [project(bought, 10, 10)]);
  const over = (isHandled: (path: readonly string[]) => boolean) =>
    syncPurchaseToBills({ prev: purchaseDoc([bought]), next: purchaseDoc([]), bills: [bill], tax: TAX, time: { formulas: FORMULAS, holidays: [] }, isHandled })[0];
  const kept = over((path) => path.join("/") === bought.path.join("/"));
  assertEquals([kept.emptied, linesOf(kept.bill).map((l) => l.quantity)], [null, [10]]);
  assertEquals(over(() => false).emptied, { outcome: "void" }, "nothing handled: it goes");
  // The next edit finds it on neither revision, so it is the bill's own and stays.
  const [later] = syncPurchaseToBills({ prev: purchaseDoc([]), next: purchaseDoc([]), bills: [kept.bill], tax: TAX, time: { formulas: FORMULAS, holidays: [] } });
  assertEquals([later.emptied, linesOf(later.bill).length], [null, 1]);
});

Deno.test("ruling 261: a bill follows its purchase's subject and supplier, and an issued one keeps the contact Xero has", () => {
  const item = buyLine();
  const head = (bill: Partial<PurchaseBill>, next: Partial<Purchase>) => {
    const [out] = syncPurchaseToBills({
      prev: purchaseDoc([item]), next: { ...purchaseDoc([item]), ...next }, bills: [billDoc(1, [project(item, 10, 3)], bill)],
      tax: TAX, time: { formulas: FORMULAS, holidays: [] },
    });
    return [out.changed, out.bill.subject, out.bill.counterparty.path[0].name, out.counterparty_kept];
  };
  const pushed = { xero_id: "8a1b2c3d-0000-4000-8000-000000000004" };
  const other = { counterparty: supplierSnapshot({ uid: "testsupp200000000000", name: "Other" }) };
  assertEquals(head({}, { subject: "Stage 4" }), [true, "Stage 4", "Vision", false]);
  assertEquals(head({ subject: "Mine" }, { subject: "Stage 4" }), [false, "Mine", "Vision", false], "an overridden subject stays");
  assertEquals(head({ status: "draft" }, other), [true, "", "Other", false]);
  assertEquals(head(pushed, other), [false, "", "Vision", true]);
  assertEquals(head(pushed, { ...other, subject: "Stage 4" }), [true, "Stage 4", "Vision", true], "the rest still follows");
  // The same supplier renamed is the same contact.
  assertEquals(head(pushed, { counterparty: supplierSnapshot({ uid: "testsupp100000000000", name: "Vision Inc" }) }), [true, "", "Vision Inc", false]);
});

Deno.test("a rename written to a purchase and not to its bill reads as an override, so both are written together", () => {
  const item = buyLine();
  const named = (name: string) => ({ counterparty: supplierSnapshot({ uid: "testsupp100000000000", name }) });
  const other = { counterparty: supplierSnapshot({ uid: "testsupp200000000000", name: "Other" }) };
  // The purchase was renamed, and is now re-addressed. A draft bill follows unless it reads as overridden.
  const reAddressed = (bill: Partial<PurchaseBill>) => {
    const [out] = syncPurchaseToBills({
      prev: { ...purchaseDoc([item]), ...named("Vision Inc") }, next: { ...purchaseDoc([item]), ...other },
      bills: [billDoc(1, [project(item, 10, 3)], { status: "draft", ...bill })], tax: TAX, time: { formulas: FORMULAS, holidays: [] },
    });
    return out.bill.counterparty.path[0].name;
  };
  assertEquals(reAddressed(named("Vision Inc")), "Other", "renamed together");
  assertEquals(reAddressed(named("Vision")), "Vision", "left behind, it stops following");
});

Deno.test("ruling 264: a canceled purchase comes off a bill that bills others, and voids one that bills only it", () => {
  const bill = billDoc(1, [project(buyLine(), 10, 3)]);
  const noCredits = { credits: [], initiators: [] };
  const cancel = (b: PurchaseBill, billed = [PURCHASE]) => cancelOnBilling("payable", b, PURCHASE, billed, noCredits);
  assertEquals(cancel(bill), { outcome: "void" });
  assertEquals(cancel({ ...bill, origin: "linked" }), { outcome: "keep" });
  assertEquals(cancel({ ...bill, status: "void" }), { outcome: "skip" });
  assertEquals(cancel({ ...bill, totals: { ...bill.totals, amount_paid_cents: 1 } }), { outcome: "skip" }, "settled");
  const OTHER = "testpurch90000000000";
  const theirs = bill.items.map((row) => ({ ...row, uid: row.type === "purchase" ? OTHER : row.uid, path: [OTHER, ...row.path.slice(1)] }));
  const both = { ...bill, items: [...bill.items, ...theirs], destinations: [...bill.destinations, { ...bill.destinations[0], uid_source: OTHER }] };
  assertEquals(cancel(both, [PURCHASE, OTHER]), { outcome: "strip", items: theirs, destinations: [both.destinations[1]] });
});

Deno.test("ruling 266: a bill's pair keeps its collection leg while the bill still rents under it", () => {
  const hire = visionLine();
  const pair = chargedPair();
  const prev = { ...purchaseDoc([hire]), destinations: [pair] };
  // The purchase dropped the hire; its pair no longer collects.
  const gone = { ...purchasePair(DIV), dates: { ...purchasePair(DIV).dates, delivery_start: pair.dates.delivery_start } };
  const next = { ...purchaseDoc([buyLine()]), destinations: [gone] };
  const bill = fortnightBill([{ ...timeBillLine(WEEK_2), amount_cents: 18000 }]);
  const leg = (isHandled: () => boolean, b = bill) => {
    const [out] = syncPurchaseToBills({ prev, next, bills: [b], tax: TAX, time: { formulas: FORMULAS, holidays: [] }, isHandled });
    const d = out.bill.destinations[0];
    return [linesOf(out.bill).map((l) => l.type).sort(), d.collection !== null, d.dates.charge_windows !== null];
  };
  // The warehouse handled the hire, so the bill keeps the line (341) and its leg.
  assertEquals(leg(() => true), [["rental", "sale"], true, true]);
  assertEquals(leg(() => false), [["sale"], false, false], "the hire left the bill, and its leg with it");
});

Deno.test("ruling 268: a bill resync snaps to the purchase, whole or by line, keeping only what the bill owns", () => {
  const a = buyLine();
  const b = buyLine({ uid: lid(5), path: [DIV, lid(5)] });
  const mine = { ...project(a, 10, 1), name: "Mine", xero_line_id: "8a1b2c3d-0000-4000-8000-000000000005" };
  const bill = billDoc(1, [mine], { status: "draft" });
  const read = (rows: PurchaseDocumentRow[]) => rows.filter(isPurchaseLine).map((r) => [r.uid, r.name, r.quantity, r.xero_line_id]);
  const whole = resyncPurchaseBillLines(bill.items, purchaseDoc([a, b]));
  assertEquals(read(whole), [[a.uid, a.name, 3, mine.xero_line_id], [b.uid, b.name, 3, null]], "the left-out line comes back");
  assertEquals(whole.filter((r) => r.type === "purchase").length, 1);
  assertEquals(read(resyncPurchaseBillLines(bill.items, purchaseDoc([a, b]), [mine.path])), [[a.uid, a.name, 3, mine.xero_line_id]]);
  assertEquals(read(resyncPurchaseBillLines(bill.items, purchaseDoc([b]), [mine.path])), [[a.uid, "Mine", 1, mine.xero_line_id]], "a line the purchase dropped is left");
  // The gate (300): whole on a draft, lines until it settles.
  const gate = (over: Partial<PurchaseBill>) => (["whole", "lines"] as const).map((x) => resyncRefusal("payable", { ...bill, ...over }, x) === null);
  assertEquals([gate({}), gate({ status: "issued" }), gate({ status: "void" })], [[true, true], [false, true], [false, false]]);
  assertEquals(gate({ status: "part_paid", totals: { ...bill.totals, amount_paid_cents: 1 } }), [false, false]);
});

Deno.test("syncPurchaseToBills: a name and a discount reach a PARTIAL bill line; its net stays, and the discount lands as its SHARE", () => {
  const prevItem = buyLine();
  const line = project(prevItem, 10, 1);
  const discount = { rate: 10, type: "percent" as const, amount_cents: 15665 };
  // The operator added the discount on top of the net: the stated gross grows by it (D7).
  const nextItem = {
    ...prevItem,
    name: "Walkie (UHF)",
    price: { ...prevItem.price, discount, stated_cents: prevItem.amount_cents! + 15665 },
  };
  const [out] = sync(prevItem, nextItem, [billDoc(1, [line])]);
  assert(out.changed);
  const [synced] = linesOf(out.bill);
  assertEquals(synced.name, "Walkie (UHF)");
  assertEquals(synced.price.discount?.amount_cents, 5222, "one unit's share of 15665 over 3");
  assertEquals([synced.quantity, synced.amount_cents], [1, line.amount_cents], "a partial line keeps its {quantity, amount}");
  assertEquals(synced.price.subtotal_cents, 46995 + 5222, "and the gross is re-priced on it");
  assertEquals(out.bill.totals.total_cents, 46995);
  parses(out.bill);
});

Deno.test("syncPurchaseToBills: {quantity, amount_cents} follow TOGETHER onto an untouched line, and neither follows onto a partial one", () => {
  const prevItem = buyLine();
  const nextItem = { ...prevItem, quantity: 4, amount_cents: 187980, price: { ...prevItem.price, stated_cents: 187980 } };
  const whole = project(prevItem, 10, 3);
  const partial = project(prevItem, 10, 1);
  const [a, b] = sync(prevItem, nextItem, [billDoc(1, [whole]), billDoc(2, [partial])]);
  assert(a.changed);
  assertEquals([linesOf(a.bill)[0].quantity, linesOf(a.bill)[0].amount_cents], [4, 187980]);
  assertEquals(a.bill.totals.total_cents, 187980);
  parses(a.bill);
  assertEquals(b.changed, false, "the partial bill billed 1 of 3 and keeps it");
  // An operator who edited ONLY the amount keeps BOTH: the quantity does not follow alone.
  const edited = { ...whole, amount_cents: 140000 };
  const [c] = sync(prevItem, nextItem, [billDoc(3, [withPayableMoney(edited)])]);
  assertEquals([linesOf(c.bill)[0].quantity, linesOf(c.bill)[0].amount_cents], [3, 140000]);
});

Deno.test("syncPurchaseToBills: an untouched line compares equal to its projection — no edit means no change", () => {
  const prevItem = buyLine({ price: payablePrice(140985, { formula: FIXED_REF, discount: { rate: 10, type: "percent", amount_cents: 15665 } }) });
  const [partial] = sync(prevItem, prevItem, [billDoc(1, [project(prevItem, 10, 2)])]);
  assertEquals(partial.changed, false);
  const [whole] = sync(prevItem, prevItem, [billDoc(1, [project(prevItem, 10, 3)])]);
  assertEquals(whole.changed, false);
});

Deno.test("syncPurchaseToBills: an operator's account override is KEPT", () => {
  const prevItem = buyLine();
  const bill = billDoc(1, [{ ...project(prevItem, 10, 1), ledger_account: 1400 }]);
  const [kept] = sync(prevItem, { ...prevItem, ledger_account: 6500 }, [bill]);
  assertEquals(kept.changed, false);
  assertEquals(kept.bill, bill);
});

Deno.test("syncPurchaseToBills: a NEW purchase line reaches every unfrozen pushed bill, whole (the New arm)", () => {
  const prevItem = buyLine();
  const added = buyLine({ uid: lid(9), path: [DIV, lid(9)], name: "Antenna", quantity: 2, amount_cents: 2000 });
  const [out] = sync([prevItem], [prevItem, added], [billDoc(1, [project(prevItem, 10, 3)])]);
  assert(out.changed);
  const lines = linesOf(out.bill);
  assertEquals(lines.map((l) => [l.uid, l.quantity, l.amount_cents]), [[prevItem.uid, 3, 140985], [lid(9), 2, 2000]]);
  assertEquals(lines[1].path, [PURCHASE, DIV, lid(9)]);
  assertEquals(out.bill.totals.total_cents, 140985 + 2000);
  parses(out.bill);
});

Deno.test("syncPurchaseToBills: a component added to a kit the bill moved lands under it, and the header does not reopen", () => {
  const KIT = lid(20);
  const GROUP = iuid(21);
  const header = buyLine({ uid: KIT, path: [DIV, KIT], name: "Kit", quantity: 2, amount_cents: 0, ledger_account: null });
  const comp = buyLine({ uid: lid(22), path: [DIV, KIT, lid(22)], name: "Part", quantity: 2, amount_cents: 400, zero_priced: false });
  const added = buyLine({ uid: lid(23), path: [DIV, KIT, lid(23)], name: "Added", quantity: 2, amount_cents: 600, zero_priced: false });
  const doc = billDoc(1, [project(header, 10, 2), project(comp, 11, 2)]);
  const moved: PurchaseBill = {
    ...doc,
    items: [
      ...doc.items.filter((r) => r.type === "purchase" || r.type === "destination"),
      { type: "group" as const, uid: GROUP, path: [PURCHASE, DIV, GROUP], name: "Packs", description: "" },
      ...doc.items.filter(isPurchaseLine).map((l) => ({ ...l, path: [PURCHASE, DIV, GROUP, ...l.path.slice(2)], path_source_item: l.path.slice(1) })),
    ],
  };
  const [out] = sync([header, comp], [header, comp, added], [moved]);
  assertEquals(out.bill.items.filter(isPurchaseLine).map((l) => l.path), [
    [PURCHASE, DIV, GROUP, KIT],
    [PURCHASE, DIV, GROUP, KIT, lid(22)],
    [PURCHASE, DIV, GROUP, KIT, lid(23)],
  ]);
  const line = linesOf(out.bill).find((l) => l.uid === lid(23))!;
  assertEquals(line.path_source_item, [DIV, KIT, lid(23)]);
  assertEquals(out.bill.totals.total_cents, 400 + 600);
  parses(out.bill);
});

Deno.test("C15: a payable component states zero_priced and only a component may be flagged, on the purchase and the bill", () => {
  // Only the zero_priced findings: the fixture's other mirrors are not under test here.
  const flags = (issues: readonly { path: PropertyKey[] }[] | undefined) =>
    (issues ?? []).filter((i) => i.path.at(-1) === "zero_priced").map((i) => i.path.join("."));
  const onPurchase = (items: PurchaseItem[]) => flags(PurchaseSchema.safeParse(purchaseDoc(items)).error?.issues);
  const onBill = (items: PurchaseItem[]) => flags(PurchaseBillSchema.safeParse(billDoc(1, items.map((i) => project(i)))).error?.issues);

  const HIRE = lid(30);
  const product = buyLine({ uid: HIRE, path: [DIV, HIRE], name: "Hotspot" });
  // Freight placed under the product row it costs (ruling 70): a COMPONENT of that row.
  const placed = (zero_priced: boolean | null) =>
    payableLine("service", { uid: `custom-${lid(31)}`, path: [DIV, HIRE, `custom-${lid(31)}`], name: "Freight", zero_priced }, DIV);
  const topLevel = (zero_priced: boolean | null) =>
    payableLine("service", { uid: `custom-${lid(32)}`, path: [DIV, `custom-${lid(32)}`], name: "Carrier", zero_priced }, DIV);

  for (const [name, check] of [["purchase", onPurchase], ["bill", onBill]] as const) {
    assertEquals(check([product, placed(false), topLevel(null)]), [], `${name}: control — a stated component, an unflagged top-level line`);
    assertEquals(check([product, placed(null)]).length, 1, `${name}: a placed charge that states nothing is refused`);
    assertEquals(check([product, topLevel(true)]).length, 1, `${name}: a top-level line may not be flagged`);
  }
});

Deno.test("syncPurchaseToBills: a purchase line added for a product the bill already authored ADOPTS that row, not a second one (W4)", () => {
  const OTHER = "testprod200000000000";
  const a = buyLine();
  // The bill's own line: keyed by its product, no pointer, its own money.
  const own = project(buyLine({ uid: OTHER, path: [DIV, OTHER], name: "Antenna", quantity: 2, amount_cents: 1800 }), 10, 2);
  const bill = billDoc(1, [project(a, 10, 3), own]);
  const added = buyLine({ uid: OTHER, path: [DIV, OTHER], name: "Antenna", quantity: 2, amount_cents: 2000 });
  const [out] = sync([a], [a, added], [bill]);
  const lines = linesOf(out.bill);
  assertEquals(lines.map((l) => [l.uid, l.quantity, l.amount_cents]), [[a.uid, 3, 140985], [OTHER, 2, 1800]]);
  assertEquals(lines[1].path, [PURCHASE, DIV, OTHER]);
  // Keyed by its product (W4K), the bill's row already sits AT the new line's path, so it needs no pointer.
  assertEquals(lines[1].path_source_item, null);
  parses(out.bill);

  // The adopted row now bills the purchase line, so a later edit reaches it as a moved row's does.
  const [next] = sync([a, added], [a, { ...added, name: "Antenna (UHF)" }], [out.bill]);
  const followed = linesOf(next.bill).find((l) => l.uid === OTHER)!;
  assertEquals(followed.name, "Antenna (UHF)");
  assertEquals(followed.amount_cents, 1800);
  assertEquals(linesOf(next.bill).length, 2);

  // Control: a different product is projected beside it, as before.
  const third = buyLine({ uid: "testprod300000000000", path: [DIV, "testprod300000000000"], name: "Cable", quantity: 2, amount_cents: 2000 });
  const [beside] = sync([a], [a, third], [bill]);
  assertEquals(linesOf(beside.bill).map((l) => l.uid), [a.uid, OTHER, "testprod300000000000"]);
  assertEquals(linesOf(beside.bill)[1].path_source_item, null);
});

Deno.test("syncPurchaseToBills: a line the bill LEFT OUT stays out, and a removed line goes unless overridden", () => {
  const a = buyLine();
  const b = buyLine({ uid: lid(9), path: [DIV, lid(9)], name: "Antenna", quantity: 2, amount_cents: 2000 });
  // The bill billed `a` only; renaming `b` must not add it.
  const [leftOut] = sync([a, b], [a, { ...b, name: "Antenna (UHF)" }], [billDoc(1, [project(a, 10, 3)])]);
  assertEquals(leftOut.changed, false);
  // `b` removed from the purchase: an untouched bill row goes…
  const both = billDoc(2, [project(a, 10, 3), project(b, 11, 2)]);
  const [gone] = sync([a, b], [a], [both]);
  assertEquals(linesOf(gone.bill).map((l) => l.uid), [a.uid]);
  parses(gone.bill);
  // …an overridden one stays.
  const overridden = billDoc(3, [project(a, 10, 3), { ...project(b, 11, 2), name: "Antenna, supplier's name" }]);
  const [kept] = sync([a, b], [a], [overridden]);
  assertEquals(linesOf(kept.bill).map((l) => l.uid), [a.uid, lid(9)]);
});

Deno.test("syncPurchaseToBills: a linked, a frozen and a voided bill are skipped whole", () => {
  const prevItem = buyLine();
  const line = project(prevItem, 10, 1);
  const nextItem = { ...prevItem, name: "Renamed" };
  const t = line.amount_cents;
  const bills = [
    billDoc(1, [line], { origin: "linked", xero_id: "8a1b2c3d-0000-4000-8000-000000000001" }),
    billDoc(2, [line], { totals: { ...BILL_BREAKDOWN, total_cents: t, amount_paid_cents: t, amount_credited_cents: 0, amount_void_cents: 0, amount_due_cents: 0 } }),
    billDoc(3, [line], { totals: { ...BILL_BREAKDOWN, total_cents: t, amount_paid_cents: 0, amount_credited_cents: 0, amount_void_cents: t, amount_due_cents: 0 } }),
  ];
  assertEquals(sync(prevItem, nextItem, bills).map((o) => o.changed), [false, false, false]);
  // Companion: the same bill pushed and open DOES follow.
  const [open] = sync(prevItem, nextItem, [billDoc(4, [line])]);
  assertEquals(linesOf(open.bill)[0].name, "Renamed");
});

Deno.test("syncPurchaseToBills: another purchase's block on the same bill is untouched", () => {
  const prevItem = buyLine();
  const other = "otherpurch0000000000";
  const otherDiv = "9a1b2c3d-0000-4000-8000-0000000000d9";
  const foreign = { ...project(prevItem, 10, 1), path: [other, otherDiv, prevItem.uid] };
  const base = billDoc(1, [project(prevItem, 10, 1)]);
  const bill: PurchaseBill = {
    ...base,
    items: [
      ...base.items,
      { uid: other, type: "purchase", name: "PO-2", path: [other], description: "" },
      billDivider(otherDiv, [other, otherDiv]),
      foreign,
    ],
    destinations: [...base.destinations, { uid_source: other, ...purchasePair(otherDiv) }],
    query_by_purchases: [PURCHASE, other],
    number_purchases: [1, 2],
    totals: { ...base.totals, total_cents: base.totals.total_cents * 2, amount_due_cents: base.totals.total_cents * 2 },
  };
  parses(bill);
  const [out] = sync(prevItem, { ...prevItem, name: "Renamed" }, [bill]);
  const lines = linesOf(out.bill);
  assertEquals(lines.map((l) => l.name), ["Renamed", prevItem.name]);
  // The other block keeps its row; the whole-bill re-price may only restate its
  // derived money (it adds the `taxes_base` every stored line already carries).
  const { price: _p, ...rest } = lines[1];
  const { price: _f, ...foreignRest } = foreign;
  assertEquals(rest, foreignRest);
  assertEquals(lines[1].price.total_cents, foreign.price.total_cents);
});

Deno.test("purchaseDocumentScope: the purchase divider, the dividers above each billed line, the lines, and their pairs", () => {
  const a = buyLine();
  const g = "9a1b2c3d-0000-4000-8000-0000000000a1";
  const b = buyLine({ uid: lid(9), path: [DIV, g, lid(9)], quantity: 1, amount_cents: 100 });
  const purchase = { ...purchaseDoc([a]), items: [purchaseDivider(DIV), a, { uid: g, type: "group" as const, name: "Spare", path: [DIV, g], description: "" }, b] };
  const scope = purchaseDocumentScope(purchase, [project(b, 0, 1)]);
  assertEquals(scope.items.map((r) => [r.type, r.path.join("/")]), [
    ["purchase", PURCHASE],
    ["destination", `${PURCHASE}/${DIV}`],
    ["group", `${PURCHASE}/${DIV}/${g}`],
    ["sale", `${PURCHASE}/${DIV}/${g}/${lid(9)}`],
  ]);
  assertEquals(scope.destinations.map((d) => [d.uid_source, d.uid]), [[PURCHASE, DIV]]);
  assertThrows(() => purchaseDocumentScope(purchase, [{ ...project(a, 0, 1), path: ["elsewhere", a.uid] }]), Error, "not under purchase");
});

Deno.test("purchaseDocumentScope: a credit line copied from a bill row keeps the bill's path, its dividers from the purchase or the bill", () => {
  const a = buyLine();
  const g = "9a1b2c3d-0000-4000-8000-0000000000a1";
  const h = "9a1b2c3d-0000-4000-8000-0000000000a2";
  const e = "9a1b2c3d-0000-4000-8000-0000000000e1";
  const b = buyLine({ uid: lid(9), path: [DIV, g, lid(9)], quantity: 1, amount_cents: 100 });
  const purchase = { ...purchaseDoc([a]), items: [purchaseDivider(DIV), a, { uid: g, type: "group" as const, name: "Spare", path: [DIV, g], description: "" }, b] };
  // On the bill: a substitute Y beside a, a group h and a destination e the BILL authored, each holding a charge.
  const at = (uid: string, path: string[]) => ({ ...project(a, 0, 1), uid, path });
  const y = at(lid(7), [PURCHASE, DIV, lid(7)]);
  const c = at(lid(8), [PURCHASE, DIV, h, lid(8)]);
  const d = at(lid(6), [PURCHASE, e, lid(6)]);
  const bill = billDoc(5, [], {
    items: [
      ...SCOPE,
      project(a, 0, 1),
      y,
      { uid: g, type: "group", name: "Spare", path: [PURCHASE, DIV, g], description: "" },
      { uid: h, type: "group", name: "Extras", path: [PURCHASE, DIV, h], description: "" },
      c,
      billDivider(e, [PURCHASE, e]),
      d,
    ],
    destinations: [{ uid_source: PURCHASE, ...purchasePair(DIV) }, { uid_source: PURCHASE, ...purchasePair(e) }],
  });
  const credited = (row: PurchaseDocumentItem) => ({ ...row, uid_billing: bill.uid, path_billing_item: [...row.path] });
  const scope = purchaseDocumentScope(purchase, [credited(c), project(b, 0, 1), credited(d), credited(y)], { bills: [bill] });
  const B = bill.uid;
  assertEquals(scope.items.map((r) => [r.type, r.path.join("/")]), [
    // The unpointed line's block comes first: nothing but a billing divider closes a billing level.
    ["purchase", PURCHASE],
    ["destination", `${PURCHASE}/${DIV}`],
    ["group", `${PURCHASE}/${DIV}/${g}`],
    ["sale", `${PURCHASE}/${DIV}/${g}/${lid(9)}`],
    // The bill's block, under its billing divider (ruling 107).
    ["billing", B],
    ["purchase", `${B}/${PURCHASE}`],
    ["destination", `${B}/${PURCHASE}/${DIV}`],
    // A line directly under a destination goes ahead of its first group, or it would read as the group's.
    ["sale", `${B}/${PURCHASE}/${DIV}/${lid(7)}`],
    ["group", `${B}/${PURCHASE}/${DIV}/${h}`],
    ["sale", `${B}/${PURCHASE}/${DIV}/${h}/${lid(8)}`],
    ["destination", `${B}/${PURCHASE}/${e}`],
    ["sale", `${B}/${PURCHASE}/${e}/${lid(6)}`],
  ]);
  assertEquals(scope.destinations.map((p) => [p.uid_source, p.uid]), [[PURCHASE, DIV], [PURCHASE, e]], "the bill's own pair comes with its destination");
  assertEquals(scope.items.find((r) => r.uid === g)!.name, "Spare", "a divider the purchase holds is the purchase's");
  assertEquals(scope.items.find((r) => r.type === "billing")!.name, `Bill #${bill.number}`);
  // Each pointed line names the bill row's own path.
  const yRow = purchaseDocumentLines(scope.items).find((r) => r.uid === lid(7))!;
  assertEquals([yRow.uid_billing, yRow.path_billing_item], [B, y.path]);

  // Companion: with no bill to read, a bill-row line cannot be placed and says so, rather than flattening.
  assertThrows(() => purchaseDocumentScope(purchase, [credited(y)]), Error, "was not passed");
  assertThrows(() => purchaseDocumentScope(purchase, [{ ...credited(y), path: [PURCHASE, DIV, lid(5)] }], { bills: [bill] }), Error, "holds no row");
});

Deno.test("purchaseDocumentScope: a supplier's charge sits under its leg, in a reason group the caller authors (ruling 65a D8)", () => {
  const a = buyLine();
  const G = "9a1b2c3d-0000-4000-8000-0000000000c1";
  const lost = { uid: G, type: "group" as const, name: "Lost", path: [PURCHASE, DIV, G], description: "" };
  // A document-only replacement charge: no purchase row, its path under the leg's group.
  const charge = { ...project(lossLine(), 0, 4), path: [PURCHASE, DIV, G, TWIN] };
  const purchase = purchaseDoc([a]);
  const scope = purchaseDocumentScope(purchase, [project(a, 0, 1), charge], { dividers: [lost] });
  assertEquals(scope.items.map((r) => [r.type, r.path.join("/")]), [
    ["purchase", PURCHASE],
    ["destination", `${PURCHASE}/${DIV}`],
    // A line directly under the destination stays ahead of the group, or it would read as the group's.
    ["sale", `${PURCHASE}/${DIV}/${a.uid}`],
    ["group", `${PURCHASE}/${DIV}/${G}`],
    ["replacement", `${PURCHASE}/${DIV}/${G}/${TWIN}`],
  ]);
  assertEquals(scope.items.find((r) => r.uid === G)!.name, "Lost", "the caller names the reason group");
  assertEquals(scope.destinations.map((d) => [d.uid_source, d.uid]), [[PURCHASE, DIV]], "the leg's pair is the purchase's");
  // The placed document is a legal bill: levels, parentage, uniqueness, zero-priced-first.
  const lines = scope.items.filter(isPurchaseLine);
  const parsed = PurchaseBillSchema.safeParse(billDoc(1, lines, { items: scope.items }));
  assertEquals(parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`), []);

  // A charge naming no leg stays under the purchase divider, as before.
  const flat = { ...charge, path: [PURCHASE, TWIN] };
  assertEquals(purchaseDocumentScope(purchase, [flat]).items.map((r) => r.path.join("/")), [PURCHASE, `${PURCHASE}/${TWIN}`]);

  // Refusals: a charge under a group nobody passed, and a divider that is not a group under a held leg.
  assertThrows(() => purchaseDocumentScope(purchase, [charge]), Error, "neither purchase");
  const offLeg = "9a1b2c3d-0000-4000-8000-0000000000d9";
  assertThrows(() => purchaseDocumentScope(purchase, [charge], { dividers: [{ ...lost, path: [PURCHASE, offLeg, G] }] }), Error, "not a group directly under");
  assertThrows(() => purchaseDocumentScope(purchase, [charge], { dividers: [{ ...lost, type: "purchase" }] }), Error, "not a group directly under");
});

Deno.test("purchaseDocumentScope: a credit naming TWO bills of one purchase line keeps both rows, one per billing divider (Q5)", () => {
  const a = buyLine();
  const purchase = purchaseDoc([a]);
  const first = billDoc(1, [project(a, 0, 1)]);
  const second = { ...billDoc(2, [project(a, 1, 1)]), uid: "secondbill0000000000" };
  const credited = (bill: PurchaseBill) => {
    const row = linesOf(bill).find((r) => r.uid === a.uid)!;
    return { ...row, uid_billing: bill.uid, path_billing_item: [...row.path] };
  };
  const scope = purchaseDocumentScope(purchase, [credited(first), credited(second)], { bills: [first, second] });
  const lines = purchaseDocumentLines(scope.items).filter((r) => r.uid === a.uid);
  assertEquals(lines.map((l) => [l.path[0], l.uid_billing]), [[first.uid, first.uid], [second.uid, second.uid]]);
  // Companion: by purchase-local path alone the two lines share one key, the drop this fixes.
  assertEquals(new Set(lines.map((l) => l.path.slice(1).join("/"))).size, 1);
});

Deno.test("lineUnitsCents (a stated line): past `quantity` it keeps the per-unit rate, as flatShareCents did (6e-0b1 S3)", () => {
  // $14.09 over 3 units: 470, 939, 1409 cumulative, then 1879 and 2348 past the order.
  const l = pseudoLine(1409, 3);
  assertEquals(lineUnitsCents(l, 3, 4), 470);
  assertEquals(lineUnitsCents(l, 3, 5), 939);
  assertEquals(lineUnitsCents(l, 2, 5), 1409);
  assertEquals(lineUnitsCents(l, 0, 2), frozenFlatShareCents(1409, 3, 0, 2));
  // Telescoping past the order: the ranges sum to the whole.
  assertEquals(lineUnitsCents(l, 0, 2) + lineUnitsCents(l, 2, 5), lineUnitsCents(l, 0, 5));
});

// ── What a supplier credit is worth (api-cloudrun#1439; 6e-0b1 D4) ──────────

/** A bill row as the credit pricer reads it. */
const billRow = (quantity: number, amount_cents: number, discount: PurchaseDocumentItem["price"]["discount"] = null) =>
  ({ quantity, amount_cents, price: { discount, stated_cents: amount_cents + (discount?.amount_cents ?? 0) } });

Deno.test("billedPoolCreditMoney: hand-stated cases, from the pool, never the PO line", () => {
  const pool = { quantity: 14, amount_cents: 55958 };
  const cents = (args: Parameters<typeof billedPoolCreditMoney>[0]) => billedPoolCreditMoney(args).amount_cents;
  assertEquals(cents({ pool, n: 14 }), 55958, "CFS-SCR-1's case: nothing strands");
  assertEquals(cents({ pool: { quantity: 3, amount_cents: 1000 }, n: 1 }), 333);
  assertEquals(cents({ pool: { quantity: 2, amount_cents: 1000 }, n: 1 }), 500);
  const blended = { quantity: 2, amount_cents: 300 };
  // A memo governs, up to the pool, and is the credit line's stated total (D4).
  assertEquals(billedPoolCreditMoney({ pool: blended, n: 1, memo_cents: 7 }), { amount_cents: 7, discount: null, stated_cents: 7, units_from: null });
  assertEquals(billedPoolCreditMoney({ pool: blended, n: 1 }), { amount_cents: 150, discount: null, stated_cents: 150, units_from: null }, "a pool credit states its net as its gross");
  assertThrows(() => cents({ pool: blended, n: 1, memo_cents: 301 }), RangeError, "exceeds");
  assertThrows(() => cents({ pool: blended, n: 3 }), RangeError, "exceeds");
  assertThrows(() => cents({ pool: blended, n: 0 }), RangeError, "exceeds");
  assertThrows(() => cents({ pool: { quantity: 2, amount_cents: 0 }, n: 1 }), RangeError, "no money");
});

Deno.test("billLineCreditMoney: a named bill line prices first-come from ITS money, not the pool (6d, owner 2026-11-11)", () => {
  const line = billRow(3, 10000);
  const none = { quantity: 0, amount_cents: 0 };
  const cents = (args: Parameters<typeof billLineCreditMoney>[0]) => billLineCreditMoney(args).amount_cents;
  // $100.00 over 3 units, one at a time: 3333 + 3334 + 3333 = 10000, never 9999.
  assertEquals(cents({ line, credited: none, n: 1 }), 3333);
  assertEquals(cents({ line, credited: { quantity: 1, amount_cents: 3333 }, n: 1 }), 3334);
  assertEquals(cents({ line, credited: { quantity: 2, amount_cents: 6667 }, n: 1 }), 3333);
  assertEquals(cents({ line, credited: none, n: 3 }), 10000);
  // A blended pool never enters: the line's own rate.
  assertEquals(cents({ line: billRow(1, 200), credited: none, n: 1 }), 200);
  // A memo governs, up to what is left of the line's money, as the line's stated total.
  assertEquals(billLineCreditMoney({ line, credited: none, n: 1, memo_cents: 7 }), { amount_cents: 7, discount: null, stated_cents: 7, units_from: null });
  assertThrows(() => cents({ line, credited: { quantity: 1, amount_cents: 9000 }, n: 1, memo_cents: 1001 }), RangeError, "1000 cents left");
  // Part-credited by a memo: the first-come share is capped at the money left.
  assertEquals(cents({ line, credited: { quantity: 1, amount_cents: 9000 }, n: 2 }), 1000);
  // Units: never past what the line has left.
  assertThrows(() => cents({ line, credited: { quantity: 2, amount_cents: 6667 }, n: 2 }), RangeError, "1 left");
  assertThrows(() => cents({ line, credited: none, n: 0 }), RangeError, "exceeds");
});

Deno.test("billLineCreditMoney: a credit INHERITS the row's discount terms, its record over the units credited (D4)", () => {
  // Gross $100.00 over 3 at 10% off: net 9000, record 1000. Credited one at a time.
  const line = billRow(3, 9000, { rate: 10, type: "percent", amount_cents: 1000 });
  let credited = { quantity: 0, amount_cents: 0 };
  let records = 0;
  for (let i = 0; i < 3; i++) {
    const m = billLineCreditMoney({ line, credited, n: 1 });
    assertEquals([m.discount?.rate, m.discount?.type], [10, "percent"], "the row's terms");
    records += m.discount!.amount_cents;
    credited = { quantity: credited.quantity + 1, amount_cents: credited.amount_cents + m.amount_cents };
  }
  assertEquals(credited.amount_cents, 9000, "the parts' money sums to the row's net");
  assertEquals(records, 1000, "the parts' records sum to the row's");
});

Deno.test("D7: every part of a percent-discounted line is closed (net = gross − cents) and the parts sum to the line on all three figures", () => {
  // The case that motivated D7: a percent re-applied to a part's own rounded gross
  // can sit 1¢ off the part's slice of the line. Slicing stored cents never does.
  let seed = 9;
  const next = (bound: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % bound;
  let reDerivedOff = 0;
  for (let round = 0; round < 5_000; round++) {
    const q = 2 + next(30);
    const gross = 1 + next(5_000_000);
    const rate = (1 + next(999_999)) / 10_000;
    const m = applyDiscountTerms(gross, q, { rate, type: "percent" });
    const line = billRow(q, m.amount_cents, m.discount);
    let at = 0;
    const sum = { gross: 0, cents: 0, net: 0 };
    while (at < q) {
      const n = 1 + next(q - at);
      const part = partOf(line, at, at + n);
      assertEquals(part.amount_cents, part.stated_cents - part.discount!.amount_cents, "a part is closed");
      if (applyDiscountTerms(part.stated_cents, n, { rate, type: "percent" }).amount_cents !== part.amount_cents) reDerivedOff++;
      sum.gross += part.stated_cents;
      sum.cents += part.discount!.amount_cents;
      sum.net += part.amount_cents;
      at += n;
    }
    assertEquals([sum.gross, sum.cents, sum.net], [gross, m.discount!.amount_cents, m.amount_cents]);
  }
  // Companion: re-applying the rate to a part DOES move it, or the sweep proves nothing.
  console.log(`re-applying the rate to a part disagreed on ${reDerivedOff} parts`);
  assert(reDerivedOff > 0, "re-deriving a part from its own gross never disagreed: the corpus does not discriminate");
});

Deno.test("billLineCreditMoney: any run of credits of one bill line sums to exactly its money", () => {
  // Companion: the independent per-credit rounding this replaced does NOT.
  let seed = 7;
  const next = (bound: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % bound;
  let independentWrong = 0;
  for (let round = 0; round < 5_000; round++) {
    const line = billRow(1 + next(40), 1 + next(5_000_000));
    const credited = { quantity: 0, amount_cents: 0 };
    let independent = 0;
    while (credited.quantity < line.quantity) {
      const n = 1 + next(line.quantity - credited.quantity);
      const cents = billLineCreditMoney({ line, credited, n }).amount_cents;
      credited.quantity += n;
      credited.amount_cents += cents;
      independent += Math.round((line.amount_cents * n) / line.quantity);
    }
    assertEquals(credited.amount_cents, line.amount_cents);
    if (independent !== line.amount_cents) independentWrong++;
  }
  assert(independentWrong > 0, "the corpus must discriminate: independent rounding should miss somewhere");
});

Deno.test("billLineCredited: live credits naming that bill line, by bill AND path", () => {
  const P = "testpurch10000000000";
  const sale = project(buyLine(), 10, 1);
  const named = (uidBill: string, path: string[], quantity: number, amount_cents: number): PurchaseDocumentItem => ({
    ...sale, path: [P, "x"], quantity, amount_cents, uid_billing: uidBill, path_billing_item: path,
    price: { ...sale.price, counts: [], subtotal_discounted_cents: amount_cents },
  });
  const onBill = (uid: string) => ({ uid, items: [{ ...sale, uid: "x", path: [P, "x"] }, { ...sale, uid: "x", path: [P, "g", "x"] }] });
  const credits = [
    credit([named("A", [P, "x"], 2, 200), named("B", [P, "x"], 5, 500)]),
    credit([named("A", [P, "x"], 1, 100)]),
    credit([named("A", [P, "x"], 4, 400)], "void"),
    credit([named("A", [P, "g", "x"], 3, 300)]),
  ];
  assertEquals(billLineCredited(onBill("A"), [P, "x"], credits), { quantity: 3, amount_cents: 300, counts: [] });
  assertEquals(billLineCredited(onBill("B"), [P, "x"], credits), { quantity: 5, amount_cents: 500, counts: [] });
  assertEquals(billLineCredited(onBill("A"), [P, "g", "x"], credits), { quantity: 3, amount_cents: 300, counts: [] });
  assertEquals(billLineCredited(onBill("C"), [P, "x"], credits), { quantity: 0, amount_cents: 0, counts: [] });
});

Deno.test("billLineCredited: a TIME credit takes its money and NO units (R3), as the cap reads it (twin-module-collapse 4a)", () => {
  // Measured 2026-12-10: 0 prod/dev supplier-credit lines name a bill row, so the
  // drift this closes was latent. The old loop added every pointed line's quantity.
  const P = "testpurch10000000000";
  const service = project(payableLine("service", { uid: "t", path: [DIV, "t"] }, DIV), 10, 3);
  const bill = { uid: "A", items: [{ ...service, path: [P, "t"] }] };
  const line = (quantity: number, amount_cents: number, counts: { rate_key: string; num: number; den: number }[]): PurchaseDocumentItem => ({
    ...service, path: [P, "t"], quantity, amount_cents, uid_billing: "A", path_billing_item: [P, "t"],
    price: { ...service.price, counts, subtotal_discounted_cents: amount_cents },
  });
  const time = credit([line(3, 900, [{ rate_key: "week", num: 1, den: 1 }])]);
  const units = credit([line(1, 400, [])]);
  assertEquals(billLineCredited(bill, [P, "t"], [time]), { quantity: 0, amount_cents: 900, counts: [{ rate_key: "week", num: 3, den: 1 }] });
  assertEquals(billLineCredited(bill, [P, "t"], [time, units]), { quantity: 1, amount_cents: 1300, counts: [{ rate_key: "week", num: 3, den: 1 }] });
});

Deno.test("billedPoolCreditMoney: any split of a pool sums to exactly its money", () => {
  // The oracle is the pool's own total, which the pricer never produces.
  let seed = 41;
  const next = (bound: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % bound;
  for (let round = 0; round < 5_000; round++) {
    let quantity = 1 + next(40);
    let amount_cents = 1 + next(5_000_000);
    const total = amount_cents;
    let sum = 0;
    while (quantity > 0) {
      const n = 1 + next(quantity);
      const cents = billedPoolCreditMoney({ pool: { quantity, amount_cents }, n }).amount_cents;
      sum += cents;
      quantity -= n;
      amount_cents -= cents;
      if (quantity > 0 && amount_cents === 0) break;
    }
    assertEquals(sum, total);
  }
});

// ── The purchase ↔ bill diff (D6) ───────────────────────────────────

const credit = (items: PurchaseDocumentItem[], status: PurchaseCredit["status"] = "issued"): PurchaseCredit =>
  ({
    // The rows are the case's own, and several are stand-ins no stored schema would parse, so only the envelope is built.
    ...getTestDoc(PurchaseCreditSchema, {
      uid: "testcred100000000000",
      number: 1,
      version: 0,
      sources: [{ collection: "purchases", uid: PURCHASE }],
      query_by_sources: [`purchases:${PURCHASE}`],
    }, { now: mockTimestamp }),
    status,
    items: asCreditRows(items),
  });

/** A diff entry's narrowing: the quantity arm, and the `differs` arm that carries compared fields. */
const isQuantityEntry = (e: DocumentDiffEntry): e is DocumentQuantityEntry => e.kind === "quantity";
const isDiffers = (e: DocumentDiffEntry): e is DocumentSourceDiffEntry => e.kind === "differs";
/** The `differs` entry at `i` of a row's entries. */
const differsOf = (entries: readonly DocumentDiffEntry[] | undefined, i = 0): DocumentSourceDiffEntry => {
  const e = entries?.[i];
  assert(e !== undefined && isDiffers(e), "a `differs` entry");
  return e;
};
/** The one quantity entry of a row's entries. */
const quantityOf = (entries: readonly DocumentDiffEntry[] | undefined): DocumentQuantityEntry => {
  const q = entries?.find(isQuantityEntry);
  assert(q !== undefined, "a `quantity` entry");
  return q;
};
/** The kind of document an entry compares against. */
const sourceKindOf = (e: DocumentDiffEntry): string => {
  assert("source" in e, "an entry that names its source");
  return e.source.kind;
};
// The payable diff reads no receivable context; the shared engine still takes one.
const DIFF_CTX: DocumentDiffContext = { formulas: new Map(), holidays: [] };
type DiffSources = { purchase: Purchase; bills: PurchaseBill[]; credits: PurchaseCredit[] };
/**
 * The purchase's receipt with every row received in full: its dividers and its
 * Buy/Subrent rows at the purchase's quantity, as the receipt writer projects
 * them (C9). The diff's `fulfilled` reads the receipt row (F11).
 */
const receiptOf = (p: Purchase): PurchaseReceipt => ({
  ...getTestDoc(PurchaseReceiptSchema, {}, { now: mockTimestamp }),
  uid: p.uid,
  number: p.number,
  status: p.status,
  counterparty: p.counterparty,
  destinations: p.destinations,
  items: projectReceiptItems(p, new Map()),
});
/** A receipt row as the receipt writer projects a purchase row: custody facts only, no price. */
const receiptRowOf = (item: PurchaseItem, over: Partial<PurchaseReceiptLineItemType> = {}): PurchaseReceiptLineItemType => {
  const row = receiptLineOf({ ...item, exchanged_for: [] }, "none");
  assert(row !== null, "a Buy or Subrent row");
  return { ...row, ...over };
};
const docsOf = (s: DiffSources): DocumentDiffSources =>
  ({ purchases: [s.purchase], bills: s.bills, purchaseCredits: s.credits, purchaseReceipts: [receiptOf(s.purchase)] });
const poDiffs = (s: DiffSources) => computeDocumentDiffs(docsOf(s), { kind: "purchase", uid: s.purchase.uid }, DIFF_CTX);
const billDiffs = (uid: string, s: DiffSources) => computeDocumentDiffs(docsOf(s), { kind: "bill", uid }, DIFF_CTX);

Deno.test("diff: a bill line that matches its purchase line is silent, on both views", () => {
  const item = buyLine();
  const line = project(buyLine(), 10, 3);
  const bill = billDoc(1, [line]);
  const sources = { purchase: purchaseDoc([item]), bills: [bill], credits: [] };
  assertEquals(poDiffs(sources).lines.size, 0);
  assertEquals(billDiffs(bill.uid, sources).lines.size, 0);
});

Deno.test("diff: an overridden account is a `differs` on both views, here/there in each view's own sense", () => {
  const item = buyLine();
  const line = { ...project(buyLine(), 10, 3), ledger_account: 6500 };
  const bill = billDoc(1, [line]);
  const sources = { purchase: purchaseDoc([item]), bills: [bill], credits: [] };
  const onBill = billDiffs(bill.uid, sources).lines.get(line.path.join("/"));
  assertEquals(onBill?.map((e) => e.kind), ["differs"]);
  assertEquals(differsOf(onBill).fields, [{ field: "ledger_account", here: 6500, there: 1999 }]);
  const onPurchase = poDiffs(sources).lines.get(item.path.join("/"));
  assertEquals(differsOf(onPurchase).fields, [{ field: "ledger_account", here: 1999, there: 6500 }]);
});

Deno.test("diff: OVER-billing a flat line is a `quantity` entry summed across bills net of credits — flagged, never refused", () => {
  const item = buyLine();
  const a = project(buyLine(), 10, 2);
  const b = project(buyLine(), 11, 2, 2);
  const sources = { purchase: purchaseDoc([item]), bills: [billDoc(1, [a]), billDoc(2, [b])], credits: [] };
  const [entry] = poDiffs(sources).lines.get(item.path.join("/"))!;
  assertEquals(entry.kind, "quantity");
  assert(isQuantityEntry(entry));
  const billed = entry;
  assertEquals([billed.ordered, billed.fulfilled, billed.invoiced], [3, 3, 4]);
  assertEquals(billed.billed_cents, billed.expected_cents);
  // A credit of the extra unit makes it agree again.
  const back = project(buyLine(), 12, 1, 3);
  const credited = { ...sources, credits: [credit([back])] };
  assertEquals(poDiffs(credited).lines.size, 0);
  // …and a VOID credit does not.
  assertEquals(poDiffs({ ...sources, credits: [credit([back], "void")] }).lines.size, 1);
});

Deno.test("diff (295): a supplier credit is annotated on the row it credits, as a credit note is", () => {
  const item = buyLine();
  const row = project(buyLine(), 10, 2);
  const bill = billDoc(1, [row]);
  const rel = item.path.join("/");
  const onto = (over: Pick<Partial<PurchaseDocumentItem>, "uid_billing" | "path_billing_item">) => {
    const line = { ...project(buyLine(), 12, 1, 1), ...over };
    const sources = { purchase: purchaseDoc([item]), bills: [bill], credits: [credit([line])] };
    return { purchase: poDiffs(sources), bill: billDiffs(bill.uid, sources) };
  };
  const shown = (uid_billing: string | null) => [{
    kind: "purchase_credit" as const, uid_credit: "testcred100000000000", number: 1, uid_billing, quantity: 1,
    reverses_billing: true, bills_initiator_line: true,
  }];
  // Naming the bill's row: on the purchase's line, and on that bill's.
  const pointed = onto({ uid_billing: bill.uid, path_billing_item: row.path });
  assertEquals([...pointed.purchase.credits], [[rel, shown(bill.uid)]]);
  assertEquals([...pointed.bill.credits], [[row.path.join("/"), shown(bill.uid)]]);
  assertEquals([pointed.purchase.unkeyed_credits, pointed.bill.unkeyed_credits], [[], []]);
  // Naming no bill, it credits the purchase's line: placed there, and on no bill.
  const pool = onto({});
  assertEquals([...pool.purchase.credits], [[rel, shown(null)]]);
  assertEquals([pool.bill.credits.size, pool.purchase.unkeyed_credits.length], [0, 0]);
  // Another purchase's credit is not this one's.
  const other = { ...credit([project(buyLine(), 12, 1, 1)]), sources: [{ collection: "purchases" as const, uid: "testpurch90000000000" }] };
  assertEquals(poDiffs({ purchase: purchaseDoc([item]), bills: [bill], credits: [other] }).credits.size, 0);
});

Deno.test("diff (F10): a LINKED time bill line checks its own money at its OWN quantity; a pushed one leaves money to the account", () => {
  const purchase = { ...purchaseDoc([visionLine()]), destinations: [chargedPair()] };
  const xero = "8a1b2c3d-0000-4000-8000-000000000002";
  const row = (amount: number) => ({ ...timeBillLine(WEEK_2), amount_cents: amount });
  const fieldsOn = (bill: PurchaseBill) =>
    (computeDocumentDiffs(
      { purchases: [purchase], bills: [bill], purchaseCredits: [] },
      { kind: "bill", uid: bill.uid },
      { formulas: FORMULAS, holidays: [] },
    ).lines.get(row(0).path.join("/")) ?? [])
      .filter(isDiffers)
      .flatMap((e) => e.fields);
  // 2 hotspots × 2 weeks prices at 18,000¢ (the pushed meter above). A copy
  // priced at quantity 1 expected 9,000¢ and flagged this correct line.
  assertEquals(fieldsOn(fortnightBill([row(18000)], { origin: "linked", xero_id: xero })), []);
  assertEquals(
    fieldsOn(fortnightBill([row(17500)], { origin: "linked", xero_id: xero })),
    [{ field: "amount_cents", here: 17500, there: 18000 }],
  );
  // A pushed line's money is CFS's own derivation: never a field difference.
  assertEquals(fieldsOn(fortnightBill([row(17500)])), []);
});

Deno.test("diff: a flat line billed at the wrong money is flagged even at the right count", () => {
  const item = buyLine();
  const line = { ...project(buyLine(), 10, 3), amount_cents: 140000 };
  const sources = { purchase: purchaseDoc([item]), bills: [billDoc(1, [line], { origin: "linked", xero_id: "8a1b2c3d-0000-4000-8000-000000000001" })], credits: [] };
  const [entry] = poDiffs(sources).lines.get(item.path.join("/"))!;
  assert(isQuantityEntry(entry));
  assertEquals(entry.billed_cents, 140000);
  assertEquals(entry.expected_cents, 140985);
});

Deno.test("diff: a document-only charge line is `not_on_source` on the bill view", () => {
  const item = buyLine();
  const freight: PurchaseDocumentItem = {
    type: "service", uid: `custom-${iuid(20)}`, path: [PURCHASE, DIV, `custom-${iuid(20)}`], name: "Freight", description: "", zero_priced: null, quantity: 1, amount_cents: 1500, ledger_account: 5300,
    quantity_per_parent: null, uid_tax_class_override: null, path_source_item: null, xero_line_id: null, units_from: null,
    uid_tracking_category: null, uid_tax_class: TAX_CLASS, price: { ...payableDocPrice(1500, { formula: FIXED_REF }), counts: [] },
  };
  const bill = billDoc(1, [project(buyLine(), 10, 3), freight]);
  const got = billDiffs(bill.uid, { purchase: purchaseDoc([item]), bills: [bill], credits: [] });
  assertEquals(got.lines.get([PURCHASE, DIV, `custom-${iuid(20)}`].join("/"))?.map((e) => e.kind), ["not_on_source"]);
});

// ── What a line has billed, as a caller that ACTS reads it (ruling 42) ──
//
// The fold over the purchase's documents, floored at 0 (`actedBilledUnits`);
// it replaced the stored, recounted `quantity_billed` (api-cloudrun#1441).
//
// Every expected count below is stated by hand from the row's story. None is
// computed by the code under test.

/** A bill or credit line of `quantity` units of `item`, for `amount_cents`. */
const docLine = (item: PurchaseItem, quantity: number, amount_cents = 1000): PurchaseDocumentItem => {
  const row = project(item, 10, quantity);
  return { ...row, quantity, amount_cents, price: { ...row.price, counts: [], subtotal_discounted_cents: amount_cents } };
};

/** A bill voided the way every void path leaves it: stamped, and folded when it holds money. */
const voidedBill = (bill: PurchaseBill): PurchaseBill => ({
  ...bill,
  status: "void",
  voided_at: mockTimestamp,
  totals: { ...bill.totals, amount_void_cents: bill.totals.total_cents, amount_due_cents: 0 },
});

const recounted = (item: PurchaseItem, documents: PurchaseBilledDocuments) =>
  actedBilledUnits(purchaseBillingFold(documents), item.path);

Deno.test("actedBilledUnits over the fold: live bills net of live credits, floored at 0", async (t) => {
  const item = buyLine({ quantity: 10, amount_cents: 10000 });
  const bill = (n: number, quantity: number) => billDoc(n, [docLine(item, quantity)]);
  const cases: [string, PurchaseBilledDocuments, number][] = [
    ["nothing billed", NONE, 0],
    ["a bill edited 5→3 counts 3", { uid_purchase: PURCHASE, purchase_items: PURCHASE_DIVIDERS, bills: [bill(1, 3)], credits: [] }, 3],
    ["…and voiding it releases 3, not the 5 it was created with", { uid_purchase: PURCHASE, purchase_items: PURCHASE_DIVIDERS, bills: [voidedBill(bill(1, 3))], credits: [] }, 0],
    ["a bill edited 5→8 beside a bill of 2 counts 10", { uid_purchase: PURCHASE, purchase_items: PURCHASE_DIVIDERS, bills: [bill(1, 8), bill(2, 2)], credits: [] }, 10],
    ["…bill B voided leaves the edited A", { uid_purchase: PURCHASE, purchase_items: PURCHASE_DIVIDERS, bills: [bill(1, 8), voidedBill(bill(2, 2))], credits: [] }, 8],
    ["…then A voided leaves nothing", { uid_purchase: PURCHASE, purchase_items: PURCHASE_DIVIDERS, bills: [voidedBill(bill(1, 8)), voidedBill(bill(2, 2))], credits: [] }, 0],
    ["bill 5, credit 2", { uid_purchase: PURCHASE, purchase_items: PURCHASE_DIVIDERS, bills: [bill(1, 5)], credits: [credit([docLine(item, 2)])] }, 3],
    ["…void the bill: the credit strands, and the count floors", { uid_purchase: PURCHASE, purchase_items: PURCHASE_DIVIDERS, bills: [voidedBill(bill(1, 5))], credits: [credit([docLine(item, 2)])] }, 0],
    ["…then void the credit too", { uid_purchase: PURCHASE, purchase_items: PURCHASE_DIVIDERS, bills: [voidedBill(bill(1, 5))], credits: [credit([docLine(item, 2)], "void")] }, 0],
    ["a void credit counts nothing, so its units read billed again", { uid_purchase: PURCHASE, purchase_items: PURCHASE_DIVIDERS, bills: [bill(1, 5)], credits: [credit([docLine(item, 2)], "void")] }, 5],
    ["an applied credit still counts", { uid_purchase: PURCHASE, purchase_items: PURCHASE_DIVIDERS, bills: [bill(1, 5)], credits: [credit([docLine(item, 2)], "applied")] }, 3],
    [
      "a $0 voided bill: its void folds to 0, and the stamp is what stops it counting",
      { uid_purchase: PURCHASE, purchase_items: PURCHASE_DIVIDERS, bills: [voidedBill(billDoc(1, [docLine(item, 4, 0)]))], credits: [] },
      0,
    ],
    ["a $0 bill not voided still counts", { uid_purchase: PURCHASE, purchase_items: PURCHASE_DIVIDERS, bills: [billDoc(1, [docLine(item, 4, 0)])], credits: [] }, 4],
    ["an unstamped bill folded void, as every bill before the stamp is", {
      uid_purchase: PURCHASE, purchase_items: PURCHASE_DIVIDERS,
      bills: [billDoc(1, [docLine(item, 4)], { status: "void", totals: { ...BILL_BREAKDOWN, total_cents: 1000, amount_paid_cents: 0, amount_credited_cents: 0, amount_void_cents: 1000, amount_due_cents: 0 } })],
      credits: [],
    }, 0],
  ];
  for (const [name, documents, expected] of cases) {
    await t.step(name, () => assertEquals(recounted(item, documents), expected));
  }

  await t.step("a time line counts the units a live bill names (the fold keys it; ruling 42)", () => {
    const time = visionLine();
    assertEquals(recounted(time, { uid_purchase: PURCHASE, purchase_items: PURCHASE_DIVIDERS, bills: [billDoc(1, [docLine(time, 2)])], credits: [] }), 2);
  });

  await t.step("the join is the full path: one product on two lines (two groups, W4K) keeps two counts", () => {
    const other = buyLine({ path: [DIV, iuid(77), item.uid], quantity: 10, amount_cents: 10000 });
    const items = [item, other];
    const documents = { uid_purchase: PURCHASE, purchase_items: PURCHASE_DIVIDERS, bills: [billDoc(1, [docLine(item, 2), docLine(other, 7)])], credits: [credit([docLine(other, 1)])] };
    assertEquals(item.uid, other.uid);
    assertEquals(items.map((i) => recounted(i, documents)), [2, 6]);
  });

  await t.step("a document-only line names no purchase line and moves nothing", () => {
    const documentOnly: PurchaseDocumentItem = {
      ...project(payableLine("service", {}, DIV), 10, 9),
      path: [iuid(55)],
      amount_cents: 1000,
    };
    assertEquals(recounted(item, { uid_purchase: PURCHASE, purchase_items: PURCHASE_DIVIDERS, bills: [billDoc(1, [documentOnly])], credits: [] }), 0);
  });
});

Deno.test("payable fold (billedNetAP): the count actedBilledUnits floors, and the money beside it, unfloored", () => {
  const item = buyLine({ quantity: 10, amount_cents: 10000 });
  const documents = {
    uid_purchase: PURCHASE,
    purchase_items: PURCHASE_DIVIDERS,
    bills: [voidedBill(billDoc(1, [docLine(item, 5, 5000)]))],
    credits: [credit([docLine(item, 2, 2000)])],
  };
  assertEquals(billedNetAP(item.path, documents), { quantity: -2, amount_cents: -2000 });
});

Deno.test("one credit fold (AP): only a reverses_billing line un-bills — a goodwill line is money given back, not billing reversed (ruling 38)", () => {
  const item = buyLine({ quantity: 10, amount_cents: 10000 });
  const bills = [billDoc(1, [docLine(item, 5, 5000)])];
  const net = (reverses: boolean) =>
    billedNetAP(item.path, {
      uid_purchase: PURCHASE,
      purchase_items: PURCHASE_DIVIDERS,
      bills,
      credits: [credit([{ ...docLine(item, 2, 2000), reverses_billing: reverses }])],
    });
  assertEquals(net(true), { quantity: 3, amount_cents: 3000 }, "control: a reversing line nets units and money");
  assertEquals(net(false), { quantity: 5, amount_cents: 5000 }, "an unmarked line nets nothing");
  // The diff's naming follows the same rule: an unmarked credit names no line.
  const unmarked = { uid_purchase: PURCHASE, purchase_items: PURCHASE_DIVIDERS, bills: [], credits: [credit([{ ...docLine(item, 2, 2000), reverses_billing: false }])] };
  assertEquals(purchaseBillingFold(unmarked).byPath.size, 0);
});

Deno.test("one credit fold (AP): a TIME credit un-bills counts and money, never units (R3)", () => {
  const documents = {
    uid_purchase: PURCHASE,
    purchase_items: PURCHASE_DIVIDERS,
    bills: [billDoc(1, [{ ...timeBillLine(WEEK_2), amount_cents: 18000 }])],
    credits: [credit([{ ...timeBillLine(WEEK_1), amount_cents: 9000 }])],
  };
  const path = visionLine().path;
  // Units: the bill's, untouched. Money: net of the credit.
  assertEquals(billedNetAP(path, documents), { quantity: timeBillLine(WEEK_2).quantity, amount_cents: 9000 });
  // Time: the credited week is no longer billed time, so the newest-first default has
  // only the bill's fortnight less the credited week to take back.
  const line = timeLineAccount([fortnightBill([{ ...timeBillLine(WEEK_2), amount_cents: 18000 }])], [credit([{ ...timeBillLine(WEEK_1), amount_cents: 9000 }])]);
  assertEquals(creditTimeCounts(line, 2), WEEK_1);
});

Deno.test("purchaseBillIsLive reads the status; purchaseCreditIsLive reads the status", () => {
  assert(purchaseBillIsLive({ status: "issued" }));
  assert(purchaseBillIsLive({ status: "credited" }));
  assert(!purchaseBillIsLive({ status: "void" }));
  assert(purchaseCreditIsLive({ status: "issued" }));
  assert(purchaseCreditIsLive({ status: "applied" }));
  assert(!purchaseCreditIsLive({ status: "void" }));
});

Deno.test("a stamped bill parses, and an unstamped one does too", () => {
  const item = project(buyLine(), 10, 3);
  assert(PurchaseBillSchema.safeParse(billDoc(1, [item])).success);
  assert(PurchaseBillSchema.safeParse(billDoc(1, [item], { status: "void", voided_at: mockTimestamp })).success);
});

Deno.test("diff: a live credit with no live bill left under it reads as a negative `invoiced`", () => {
  const item = buyLine();
  const billLine = project(buyLine(), 10, 3);
  const creditLine = { ...billLine, quantity: 2, amount_cents: 93990 };
  const bill = voidedBill(billDoc(1, [billLine]));
  const stranded = credit([creditLine]);
  const sources = { purchase: purchaseDoc([item]), bills: [bill], credits: [stranded] };
  const entries = poDiffs(sources).lines.get(item.path.join("/"))!;
  assertEquals(entries.map((e) => e.kind), ["quantity"]);
  const billed = quantityOf(entries);
  assertEquals([billed.invoiced, billed.billed_cents, billed.expected_cents], [-2, -93990, 0]);
  assertEquals([billed.invoices.length, billed.credit_sources?.length], [0, 1]);
  // A voided credit beside it leaves nothing to say.
  const quiet = { ...sources, credits: [credit([creditLine], "void")] };
  assertEquals(poDiffs(quiet).lines.size, 0);
});

// ── One renderer for both sides (one-document-model 6e-0b2 F9, rulings 33, 90, 91) ──

const BATTERY = lid(3);
/** A purchase of 3 radios and 2 batteries, the radios billed in full on bill 1. */
function partlyBilled() {
  const radio = buyLine();
  const battery = buyLine({ uid: BATTERY, name: "Battery", quantity: 2 });
  const bill = billDoc(1, [project(buyLine(), 10, 3)]);
  return { radio, battery, bill, sources: { purchase: purchaseDoc([radio, battery]), bills: [bill], credits: [] } };
}

Deno.test("diff (ruling 90): once a live bill exists, a line no bill names reports on the purchase — as an unbilled order line does", () => {
  const { battery, bill, sources } = partlyBilled();
  const lines = poDiffs(sources).lines;
  assertEquals([...lines.keys()], [battery.path.join("/")]);
  const entry = quantityOf(lines.get(battery.path.join("/")));
  assertEquals([entry.ordered, entry.invoiced, entry.fulfilled], [2, 0, 2]);
  // `invoices` is every compared bill, as on the receivable side — not only those naming the line.
  assertEquals(entry.invoices.map((r) => r.uid), [bill.uid]);
  // Ruling 39's money fields are stated on both sides now.
  assertEquals(typeof entry.quantity_cents, "number");
  assertEquals(entry.credit_sources, []);
  // With no live bill at all, nothing is billed to disagree with.
  assertEquals(poDiffs({ ...sources, bills: [] }).lines.size, 0);
});

Deno.test("diff (ruling 91): a bill's own view lists the purchase lines it leaves out that no sibling bills", () => {
  const { radio, battery, bill, sources } = partlyBilled();
  const onBill = billDiffs(bill.uid, sources).lines;
  // At the battery's key in the BILL's path space, not on the radio row the bill carries.
  assertEquals([...onBill.keys()], [`${PURCHASE}/${battery.path.join("/")}`]);
  assertEquals(onBill.get(`${PURCHASE}/${battery.path.join("/")}`)!.map((e) => e.kind), ["quantity"]);
  assertEquals(onBill.has(`${PURCHASE}/${radio.path.join("/")}`), false);
  // A sibling bill that bills the batteries leaves bill 1 nothing to say.
  const sibling = billDoc(2, [project(buyLine({ uid: BATTERY, name: "Battery", quantity: 2 }), 11, 2)]);
  const both = { ...sources, bills: [bill, sibling] };
  assertEquals(billDiffs(bill.uid, both).lines.size, 0);
  assertEquals(poDiffs(both).lines.size, 0);
});

Deno.test("diff: a VOID bill's view is empty on the payable side, as a void invoice's is", () => {
  const item = buyLine();
  const line = { ...project(buyLine(), 10, 3), ledger_account: 6500 };
  const live = billDoc(1, [line]);
  const sources = { purchase: purchaseDoc([item]), bills: [live], credits: [] };
  assertEquals(billDiffs(live.uid, sources).lines.size, 1);
  const dead = voidedBill(live);
  const map = billDiffs(dead.uid, { ...sources, bills: [dead] });
  assertEquals([map.lines.size, map.pairs.size, map.unaligned.length, map.status.length], [0, 0, 0, 0]);
});

Deno.test("diff: a CANCELED purchase with a live bill is one status entry per view, never a line comparison — as a canceled order's is", () => {
  const item = buyLine();
  const line = { ...project(buyLine(), 10, 2), ledger_account: 6500 };
  const bill = billDoc(1, [line]);
  const purchase: Purchase = { ...purchaseDoc([item]), status: "canceled" };
  const sources = { purchase, bills: [bill], credits: [] };
  const onPurchase = poDiffs(sources);
  assertEquals([onPurchase.lines.size, onPurchase.status.map((s) => [s.issue, s.source.kind, s.source.uid])], [0, [["live_invoice_on_canceled_order", "bill", bill.uid]]]);
  const onBill = billDiffs(bill.uid, sources);
  assertEquals([onBill.lines.size, onBill.status.map((s) => [s.source.kind, s.source.uid])], [0, [["purchase", PURCHASE]]]);
  // A void bill on it is consistent: nothing.
  assertEquals(poDiffs({ ...sources, bills: [voidedBill(bill)] }).status.length, 0);
});

// ── Kits: a `none` parent is a row, not a line (one-document-model Phase 6a-K) ──

const KIT = lid(20);
const VEST = lid(21);
const BAG = lid(22);
const header = (over: Partial<PurchaseItem> = {}) =>
  buyLine({ uid: KIT, path: [DIV, KIT], quantity: 2, amount_cents: 0, ledger_account: null, ...over });
const part = (uid: string, over: Partial<PurchaseItem> = {}) =>
  buyLine({ uid, path: [DIV, KIT, uid], quantity: 100, amount_cents: 30000, zero_priced: false, ...over });

Deno.test("kit header: it is a row, so purchaseLines drops it", () => {
  // The header books nothing either, so it holds no purchase open: since 7a the
  // status reads inbound bookings (tests/bookings-inbound.test.ts).
  const done = part(VEST);
  const items = [purchaseDivider(DIV), header(), done];
  assertEquals(purchaseLines(items).map((l) => l.uid), [VEST]);
});

Deno.test("kit header: the schema takes a null account only on a flat row holding no money", () => {
  assert(PurchaseSaleItemSchema.safeParse(header()).success);
  assert(!PurchaseSaleItemSchema.safeParse(header({ amount_cents: 5 })).success);
  assert(PurchaseSaleItemSchema.safeParse(buyLine()).success, "control: an ordinary buy still parses");
});

Deno.test("zero_priced on a payable line carries no charge", () => {
  assert(!PurchaseSaleItemSchema.safeParse(part(VEST, { zero_priced: true })).success);
  assert(PurchaseSaleItemSchema.safeParse(part(VEST, { zero_priced: true, amount_cents: 0 })).success);
});

Deno.test("replacement_cents: only a subrent line states one", () => {
  const withReplacement = (line: PurchaseItem) => ({ ...line, price: { ...line.price, replacement_cents: 4500 } });
  assert(!PurchaseSaleItemSchema.safeParse(withReplacement(buyLine())).success);
  assert(PurchaseSaleItemSchema.safeParse(buyLine()).success, "control");
  const keyed = { uid: PRODUCT, path: [DIV, PRODUCT], quantity: 1 };
  const sale = PurchaseItemInput.safeParse(purchaseLineInput("sale", { ...keyed, price: { stated_cents: 0, replacement_cents: 1 } }));
  assertEquals(sale.error?.issues.map((i) => i.path.join(".")), ["price.replacement_cents"]);
  assert(PurchaseItemInput.safeParse(purchaseLineInput("rental", { ...keyed, price: { stated_cents: 0, replacement_cents: 1 } })).success);
});

Deno.test("line input: a stored header echoes its null account, and a component states its kit keys", () => {
  const out = PurchaseItemInput.parse(
    purchaseLineInput("sale", { uid: PRODUCT, path: [DIV, KIT, PRODUCT], quantity: 1, ledger_account: null, zero_priced: true, quantity_per_parent: 50 }),
  );
  assertEquals([out.ledger_account, out.zero_priced, out.quantity_per_parent], [null, true, 50]);
});

Deno.test("computeItemPaths on a purchase: a nested component resolves by the row uid of its parent", () => {
  const inner = iuid(23);
  const rows = [
    purchaseDivider(DIV),
    buyLine({ uid: KIT, path: [DIV, KIT] }),
    buyLine({ uid: inner, path: [DIV, KIT, inner] }),
    buyLine({ uid: VEST, path: [DIV, KIT, inner, VEST] }),
  ];
  assertEquals(computeItemPaths(rows).map((r) => r.path), [
    [DIV],
    [DIV, KIT],
    [DIV, KIT, inner],
    [DIV, KIT, inner, VEST],
  ]);
});

Deno.test("purchaseDocumentScope: a billed component brings its header, at $0 and with no account", () => {
  const vest = part(VEST);
  const purchase = purchaseDoc([header(), vest]);
  const scope = purchaseDocumentScope(purchase, [project(vest, 0, 10)]);
  assertEquals(scope.items.map((r) => r.path.join("/")), [PURCHASE, `${PURCHASE}/${DIV}`, `${PURCHASE}/${DIV}/${KIT}`, `${PURCHASE}/${DIV}/${KIT}/${VEST}`]);
  const carried = scope.items[2];
  assert(isPurchaseLine(carried));
  assertEquals([carried.ledger_account, carried.amount_cents, carried.quantity], [null, 0, 2]);
  assertEquals(purchaseDocumentLines(scope.items).map((l) => l.uid), [VEST]);
});

Deno.test("purchaseDocumentScope: a component whose COUNTED parent is not billed keeps its join by the move pointer", () => {
  const mirror = buyLine({ uid: KIT, path: [DIV, KIT], quantity: 2, amount_cents: 4000 });
  const adapter = part(VEST, { zero_priced: true, amount_cents: 0, quantity: 2 });
  const scope = purchaseDocumentScope(purchaseDoc([mirror, adapter]), [project(adapter, 0, 2)]);
  const billed = purchaseDocumentLines(scope.items)[0];
  assertEquals(billed.path_source_item, [DIV, KIT, VEST]);
  assertEquals(purchaseLineKeyOf(billed), `${PURCHASE}/${DIV}/${KIT}/${VEST}`);
});

Deno.test("purchase → bill sync: a left-out header stays out until a new component lands beneath it", () => {
  const other = buyLine({ uid: lid(30), path: [DIV, lid(30)], quantity: 1, amount_cents: 100 });
  const bill = billDoc(7, [project(other, 0, 1)], { items: purchaseDocumentScope(purchaseDoc([other]), [project(other, 0, 1)]).items });
  const prev = [other, header(), part(VEST)];
  const uidsOf = (b: PurchaseBill) => b.items.map((r) => r.uid);

  const [untouched] = syncPurchaseToBillsOver(prev, prev, [bill]);
  assert(!uidsOf(untouched.bill).includes(KIT), "no new row: the header stays out");

  const [reopened] = syncPurchaseToBillsOver(prev, [...prev, part(BAG, { quantity: 2, amount_cents: 400 })], [bill]);
  assert(uidsOf(reopened.bill).includes(KIT), "a new component re-opens its header");
  assert(uidsOf(reopened.bill).includes(BAG));
});

Deno.test("initiatorActionsFor (payable): a header offers removal only, whatever has happened beneath it (ruling 323)", () => {
  const offersOn = (lines: PurchaseItem[], received = 0) =>
    initiatorActionsFor(
      "payable",
      { uid: PURCHASE, number: 1, status: "active", destinations: purchaseDoc(lines).destinations, items: [header(), ...lines] },
      {
        custody: new Map(lines.map((l) => [l.path.join("/"), { received, returned: 0 }])), now: jan(1), billing: [], credits: [],
        accounting: { formulas: FORMULAS, holidays: [] }, replacement_units: 0, on_request_units: 0,
      },
    ).filter((o) => o.path?.at(-1) === KIT).map((o) => o.action);
  assertEquals(offersOn([part(VEST)]), ["remove_item"]);
  assertEquals(offersOn([part(VEST)], 1), ["remove_item"]);
});

// ── A bill's rows move, split and swap as an invoice's do (6c-W, W3) ─────

const BILL_SYNC_TIME = { formulas: FORMULAS, holidays: [] };
const GROUP = iuid(30);
const groupRow = { type: "group" as const, uid: GROUP, name: "New Group", description: "", path: [PURCHASE, DIV, GROUP] };
const moved = (line: PurchaseDocumentItem, quantity: number, amount_cents: number) => ({
  ...restated(line, amount_cents),
  quantity,
  path: [PURCHASE, DIV, GROUP, line.uid],
  path_source_item: [DIV, line.uid],
  price: { ...restated(line, amount_cents).price, subtotal_cents: amount_cents, subtotal_discounted_cents: amount_cents, total_cents: amount_cents },
});

Deno.test("a stored bill may hold a plain split: two rows billing one purchase line parse", () => {
  const item = buyLine();
  const line = project(item, 10, 3);
  const stays = {
    ...restated(line, 93990), quantity: 2,
    price: { ...restated(line, 93990).price, subtotal_cents: 93990, subtotal_discounted_cents: 93990, total_cents: 93990 },
  };
  const bill = billDoc(1, [stays, moved(line, 1, 46995)]);
  bill.items = [...bill.items.slice(0, 3), groupRow, ...bill.items.slice(3)].filter((r) => r.type !== "group" || r === groupRow);
  // Rows sit stays → group → clone, so the clone's path holds.
  bill.items = [SCOPE[0], SCOPE[1], stays, groupRow, moved(line, 1, 46995)];
  parses(bill);
});

Deno.test("a split's rows bill the line's units ONCE over its pair: nothing owed, and the credit default reads the pair's counts", () => {
  const item = visionLine({ quantity: 4 });
  const row = (quantity: number) => ({ ...project(item, 10, quantity), quantity });
  const split = (a: number, b: number) => {
    const second = { ...row(b), path: [PURCHASE, DIV, GROUP, item.uid], path_source_item: [DIV, item.uid] };
    return { ...fortnightBill([]), items: [...SCOPE, row(a), groupRow, second] };
  };
  for (const [a, b] of [[2, 2], [3, 1]]) {
    const line = timeLineAccount([split(a, b)], [], item);
    assertEquals(line.billed.quantity, 4, `${a} + ${b}: four units billed`);
    assertEquals([line.remaining.units, line.remaining.owed.length], [0, 0], `${a} + ${b}: nothing unbilled`);
    // Every unit was billed over the fortnight, so the time a credit takes back is the fortnight's.
    assertEquals(creditTimeCounts(line, 4), WEEK_2, `${a} + ${b}`);
  }
  // Companion: an unbilled line has no billed time to take back.
  assertEquals(creditTimeCounts(timeLineAccount([], [], item), 4), null);
});



Deno.test("orderLineClaimIssues, payable: a closed (removed) line cannot be claimed; a live one can; the receivable side reads the same key", () => {
  const open = buyLine();
  const removed = lid(6);
  const rows = (x: string) => [
    SCOPE[0],
    { ...project(buyLine(), 10, 1), uid: "r", path: [PURCHASE, "r"], path_source_item: [DIV, x] },
  ];
  const lines = () => [open];
  assertEquals(orderLineClaimIssues(rows(open.uid), lines, [], PAYABLE_LINE_CLAIMS), []);
  // A line closed to 0 is removed (ruling 47), so a claim on it names no line.
  assertEquals(orderLineClaimIssues(rows(removed), lines, [], PAYABLE_LINE_CLAIMS).map((i) => i.reason), ["not_a_line"]);
  // One move-pointer key on both sides (ruling 109): the receivable side reads
  // it too, and finds the row under no `order` divider.
  assertEquals(orderLineClaimIssues(rows(removed), lines).map((i) => i.reason), ["outside_order_block"]);
});

Deno.test("PurchaseBillDestinationInput: a pair scopes by `uid_source`; the retired `uid_purchase` alone is refused (ruling 109)", () => {
  const pair = purchasePair(DIV);
  const dates = { ...pair.dates, delivery_start: jan(1), collection_start: jan(3), collection_end: jan(4) };
  const base = { uid: DIV, dates, delivery: pair.delivery, collection: pair.collection };
  assert(PurchaseBillDestinationInput.safeParse({ ...base, uid_source: PURCHASE }).success);
  assertEquals(PurchaseBillDestinationInput.safeParse({ ...base, uid_purchase: PURCHASE }).error?.issues.map((i) => i.path.join(".")), ["uid_source"]);
  assertEquals(PurchaseBillDestinationInput.safeParse(base).error?.issues.map((i) => i.path.join(".")), ["uid_source"]);
});

Deno.test("UpdatePurchaseBillInput: takes the W3 keys and a bill's pair, and refuses a pair the hire rule refuses", () => {
  const line = billProductLineInput("sale", {
    uid: PRODUCT, path: [PURCHASE, DIV, PRODUCT], ledger_account: null,
    path_source_item: [DIV, PRODUCT], zero_priced: false, quantity_per_parent: 2,
    substituted_for: [{ path: [DIV, iuid(2)], quantity: 1 }], price: { price_formula: FIXED_REF },
  });
  const pair = purchasePair(DIV);
  const dates = { ...pair.dates, delivery_start: jan(1), collection_start: jan(3), collection_end: null };
  const base = { version: 1, items: [line] };
  assert(UpdatePurchaseBillInput.safeParse(base).success);
  const parsed = UpdatePurchaseBillInput.safeParse(base);
  const row = parsed.data!.items![0];
  assertEquals("path_source_item" in row ? row.path_source_item : undefined, [DIV, PRODUCT], "the key is kept, not stripped");
  const bad = UpdatePurchaseBillInput.safeParse({ version: 1, destinations: [{ uid_source: PURCHASE, uid: DIV, dates, delivery: pair.delivery, collection: pair.collection }] });
  assert(!bad.success);
  assertEquals(bad.error.issues[0].path, ["destinations", 0, "dates", "collection_end"]);
  // The retired hire shape — an end with no collection start — is refused, not translated (api-cloudrun#1469).
  const oldShape = { ...pair.dates, delivery_start: jan(1), collection_start: null, collection_end: jan(3) };
  const old = UpdatePurchaseBillInput.safeParse({ version: 1, destinations: [{ uid_source: PURCHASE, uid: DIV, dates: oldShape, delivery: pair.delivery, collection: pair.collection }] });
  assert(!old.success);
  assertEquals(old.error.issues.map((i) => i.path), [["destinations", 0, "dates", "collection_start"]]);
});

Deno.test("UpdatePurchaseBillInput: status takes \"issued\" alone (ruling 160); a void is its own route", () => {
  assert(UpdatePurchaseBillInput.safeParse({ version: 1, status: "issued" }).success);
  for (const status of ["draft", "void", "paid", "part_paid"]) {
    assert(!UpdatePurchaseBillInput.safeParse({ version: 1, status }).success, status);
  }
});

Deno.test("stored bill line: substituted_for is on the product arm only", () => {
  const entry = [{ path: [DIV, iuid(2)], quantity: 1 }];
  const ok = { ...project(buyLine(), 10, 1), substituted_for: entry };
  parses(billDoc(1, [ok]));
  const charge = { ...project(buyLine(), 10, 1), type: "service", substituted_for: entry };
  // @ts-expect-error a charge row stating substituted_for is the invalid case
  assert(!PurchaseBillSchema.safeParse(billDoc(1, [charge])).success, "a charge substitutes nothing");
});

Deno.test("syncPurchaseToBills: pairs merge PER FIELD, as an invoice's do", () => {
  const item = buyLine();
  const line = project(item, 10, 1);
  const hire = { start: jan(1), end: jan(10) };
  const prev = { ...purchaseDoc([item]), destinations: [purchasePair(DIV, hire)] };
  const movedEnd = { ...prev.destinations[0], dates: hireDates({ start: jan(1), end: jan(20) }) };
  const next = { ...prev, destinations: [movedEnd] };
  const stored = { uid_source: PURCHASE, ...purchasePair(DIV, hire) };
  const overridden = { ...stored, delivery: { ...stored.delivery, instructions: "Back gate" } };
  const bill = billDoc(1, [line], { destinations: [overridden] });
  const [out] = syncPurchaseToBills({ prev, next, bills: [bill], tax: TAX, time: BILL_SYNC_TIME });
  assert(out.changed);
  assertEquals(out.bill.destinations[0].dates.collection_start, jan(20), "an untouched leaf follows");
  assertEquals(out.bill.destinations[0].dates.collection_end, jan(20));
  assertEquals(out.bill.destinations[0].delivery.instructions, "Back gate", "the operator's field stays");
  parses(out.bill);
  // Companion: the old whole-pair rule would have kept the end at its stored value.
  assert(overridden.dates.collection_start !== jan(20));
});

/**
 * A purchase hire move, as the API writes it: `applyDateEdit` set_possession
 * (the end and the window follow), then the `_fs` mirrors from the ISO.
 */
function extendHire(pair: ReturnType<typeof purchasePair>, collection: string) {
  const r = applyDateEdit(pair.dates, { type: "set_possession", collection_start: collection }, { holidays: [] });
  if ("error" in r) throw new Error(r.error);
  const d = r.dates;
  return {
    ...pair,
    dates: {
      ...d,
      collection_start_fs: d.collection_start ? tsAt(d.collection_start) : null,
      collection_end_fs: d.collection_end ? tsAt(d.collection_end) : null,
    },
  };
}

Deno.test("syncPurchaseToBills: a bill whose one window equals its hire FOLLOWS a hire move; an edited window stays (api-cloudrun#1469)", () => {
  const item = buyLine();
  const line = project(item, 10, 1);
  const hire = { start: jan(1), end: jan(10) };
  const prev = { ...purchaseDoc([item]), destinations: [purchasePair(DIV, hire)] };
  const next = { ...prev, destinations: [extendHire(prev.destinations[0], jan(20))] };
  assertEquals(next.destinations[0].dates.charge_windows, [{ start: jan(1), end: jan(20) }], "the purchase's own window followed");

  const following = billDoc(1, [line], { destinations: [{ uid_source: PURCHASE, ...purchasePair(DIV, hire) }] });
  const [moved] = syncPurchaseToBills({ prev, next, bills: [following], tax: TAX, time: BILL_SYNC_TIME });
  assert(moved.changed);
  const d = moved.bill.destinations[0].dates;
  assertEquals([d.collection_start, d.collection_end], [jan(20), jan(20)]);
  assertEquals(d.charge_windows?.map((w) => [w.start, w.end]), [[jan(1), jan(20)]], "the window follows the hire");
  assertEquals(d.days_active, next.destinations[0].dates.days_active, "and the counts are recomputed");
  parses(moved.bill);

  const own = purchasePair(DIV, hire);
  const edited = { uid_source: PURCHASE, ...own, dates: { ...own.dates, charge_windows: [{ start: jan(1), end: jan(5) }] } };
  const kept = billDoc(2, [line], { destinations: [edited] });
  const [stays] = syncPurchaseToBills({ prev, next, bills: [kept], tax: TAX, time: BILL_SYNC_TIME });
  const k = stays.bill.destinations[0].dates;
  assertEquals(k.charge_windows?.map((w) => [w.start, w.end]), [[jan(1), jan(5)]], "what the supplier billed is the bill's");
  assertEquals(k.collection_start, jan(20), "possession itself still follows: the bill never overrode it");

  // The follow RULE, not the plain merge: the purchase metered its own shorter
  // window, so the bill's window (its hire) differs from the purchase's previous
  // one and the three-way rule alone would keep it. `followPossession` moves it.
  const shortWindow = { ...prev.destinations[0], dates: { ...prev.destinations[0].dates, charge_windows: [{ start: jan(1), end: jan(8) }] } };
  const prevShort = { ...prev, destinations: [shortWindow] };
  const nextShort = { ...prev, destinations: [extendHire(shortWindow, jan(20))] };
  assertEquals(nextShort.destinations[0].dates.charge_windows, [{ start: jan(1), end: jan(8) }], "an edited window does not follow on the purchase");
  const [ruled] = syncPurchaseToBills({ prev: prevShort, next: nextShort, bills: [following], tax: TAX, time: BILL_SYNC_TIME });
  assertEquals(ruled.bill.destinations[0].dates.charge_windows?.map((w) => [w.start, w.end]), [[jan(1), jan(20)]]);
  parses(ruled.bill);
});

Deno.test("syncPurchaseToBills: a destination the purchase deleted goes with its pair, unless the pair was overridden", () => {
  const item = buyLine();
  const line = project(item, 10, 3);
  const secondDiv = iuid(40);
  const stay = buyLine({ uid: lid(41), path: [secondDiv, lid(41)] });
  const stayLine = project(stay, 10, 3);
  const prev = { ...purchaseDoc([item]), destinations: [purchasePair(DIV), purchasePair(secondDiv)] };
  prev.items = [purchaseDivider(DIV), item, purchaseDivider(secondDiv), stay];
  const next = { ...prev, destinations: [purchasePair(secondDiv)], items: [purchaseDivider(secondDiv), stay] };
  const scope = billDoc(1, [line]);
  const rows: PurchaseDocumentRow[] = [scope.items[0], scope.items[1], line, billDivider(secondDiv, [PURCHASE, secondDiv]), stayLine];
  const dests = [{ uid_source: PURCHASE, ...purchasePair(DIV) }, { uid_source: PURCHASE, ...purchasePair(secondDiv) }];
  const bill = { ...scope, items: rows, destinations: dests, totals: { ...scope.totals, total_cents: 281970, amount_due_cents: 281970 } };
  const [gone] = syncPurchaseToBills({ prev, next, bills: [bill], tax: TAX, time: BILL_SYNC_TIME });
  assertEquals(gone.bill.destinations.map((d) => d.uid), [secondDiv]);
  const pinned = { ...dests[0], delivery: { ...dests[0].delivery, instructions: "Back gate" } };
  const [kept] = syncPurchaseToBills({ prev, next, bills: [{ ...bill, destinations: [pinned, dests[1]] }], tax: TAX, time: BILL_SYNC_TIME });
  assertEquals(kept.bill.destinations.map((d) => d.uid).sort(), [DIV, secondDiv].sort(), "the override keeps the destination");
  assert(kept.bill.items.some((r) => r.type === "destination" && r.uid === DIV), "and its divider");
});

Deno.test("syncPurchaseToBills: a linked bill follows only when the writer cleared it, and never once settled", () => {
  const prevItem = buyLine();
  const line = project(prevItem, 10, 1);
  const nextItem = { ...prevItem, name: "Renamed" };
  const args = { prev: purchaseDoc([prevItem]), next: purchaseDoc([nextItem]), tax: TAX, time: BILL_SYNC_TIME };
  const linked = billDoc(1, [line], { origin: "linked", xero_id: "8a1b2c3d-0000-4000-8000-000000000001" });
  assertEquals(syncPurchaseToBills({ ...args, bills: [linked] })[0].changed, false, "not cleared");
  const [cleared] = syncPurchaseToBills({ ...args, bills: [linked], linked_cleared: new Set([linked.uid]) });
  assertEquals(linesOf(cleared.bill)[0].name, "Renamed");
  parses(cleared.bill);
  const t = line.amount_cents;
  const paid = { ...linked, totals: { ...BILL_BREAKDOWN, total_cents: t, amount_paid_cents: t, amount_credited_cents: 0, amount_void_cents: 0, amount_due_cents: 0 } };
  assertEquals(syncPurchaseToBills({ ...args, bills: [paid], linked_cleared: new Set([paid.uid]) })[0].changed, false, "settled");
});

Deno.test("syncPurchaseToBills: an overridden row whose line was closed out stays, naming no line — the invoice rule (ruling 47)", () => {
  const item = buyLine();
  const other = buyLine({ uid: lid(50), path: [DIV, lid(50)] });
  const line = { ...project(item, 10, 1), name: "Supplier's wording" };
  const row = moved(line, 1, line.amount_cents);
  const otherLine = project(other, 10, 1);
  const base = billDoc(1, [otherLine]);
  const bill = { ...base, items: [base.items[0], base.items[1], otherLine, groupRow, row], totals: { ...base.totals, total_cents: 93990, amount_due_cents: 93990 } };
  // Closed to 0, so removed (ruling 47).
  const [out] = syncPurchaseToBills({ prev: purchaseDoc([item, other]), next: purchaseDoc([other]), bills: [bill], tax: TAX, time: BILL_SYNC_TIME });
  const kept = linesOf(out.changed ? out.bill : bill).find((l) => l.path.includes(GROUP))!;
  assertEquals(kept.path_source_item, null, "the line is gone, so the row is the bill's own");
  assertEquals(kept.name, "Supplier's wording");
  const renamed = { ...other, name: "Renamed" };
  const [later] = syncPurchaseToBills({ prev: purchaseDoc([other]), next: purchaseDoc([renamed]), bills: [out.changed ? out.bill : bill], tax: TAX, time: BILL_SYNC_TIME });
  const still = linesOf(later.bill).find((l) => l.path.includes(GROUP))!;
  assertEquals(still.path_source_item, null, "a later edit leaves it the bill's own");
});



// ── Substitutes (one-document-model W5) ─────────────────────────────

/** X: 5 units at $100 each. */
const subX = () => buyLine({ quantity: 5, amount_cents: 50000 });
const ALT = "testprod200000000000";
/** Y, a bill-authored row for another product standing in for `standIn` units of X. */
const subY = (x: PurchaseItem, quantity: number, amount_cents: number, standIn: number): PurchaseDocumentItem => {
  const uid = ALT; // keyed by its product (W4K)
  const yItem = buyLine({ uid, path: [DIV, uid], name: "Alternate", quantity, amount_cents });
  const row = project(yItem, 10, quantity);
  assert(row.type === "sale" || row.type === "rental", "only a product row can stand in for another");
  return { ...row, substituted_for: [{ path: [...x.path], quantity: standIn }] };
};
const billedOf = (purchase: Purchase, bills: PurchaseBill[]): PurchaseBilledDocuments =>
  ({ uid_purchase: PURCHASE, purchase_items: purchase.items, bills, credits: [] });

Deno.test("W5 billing: a substitute bills X its stand-in units and their share of its money; X reads 5 of 5 billed", () => {
  const x = subX();
  const bill = billDoc(1, [project(x, 10, 3), subY(x, 2, 20000, 2)]);
  const docs = billedOf(purchaseDoc([x]), [bill]);
  assertEquals(billedNetAP(x.path, docs), { quantity: 5, amount_cents: 50000 });
  assertEquals(actedBilledUnits(purchaseBillingFold(docs), x.path), 5);
  assertEquals(billedNetAP([DIV, ALT], docs), { quantity: 0, amount_cents: 0 }, "a whole stand-in leaves nothing at Y's own path");
});

Deno.test("W5 billing: a merged Y splits — stand-in units take its FIRST units' share, the rest stays at Y; the parts sum to its amount", () => {
  const x = subX();
  const bill = billDoc(1, [subY(x, 3, 10000, 2)]);
  const docs = billedOf(purchaseDoc([x]), [bill]);
  assertEquals(billedNetAP(x.path, docs), { quantity: 2, amount_cents: frozenFlatShareCents(10000, 3, 0, 2) });
  assertEquals(billedNetAP([DIV, ALT], docs), { quantity: 1, amount_cents: 10000 - frozenFlatShareCents(10000, 3, 0, 2) });
});

Deno.test("W5 billing: an entry is spent once the purchase no longer carries X — X is not billed through it", () => {
  const x = subX();
  const bill = billDoc(1, [subY(x, 2, 20000, 2)]);
  const docs = billedOf(purchaseDoc([]), [bill]);
  assertEquals(billedNetAP(x.path, docs), { quantity: 0, amount_cents: 0 });
  assertEquals(billedNetAP([DIV, ALT], docs), { quantity: 2, amount_cents: 20000 });
});

Deno.test("W5 billing: substituting a kit credits its components by the PURCHASE's ratio, in units only", () => {
  const kit = [DIV, iuid(40)];
  const purchase_items = [
    { type: "destination", uid: DIV, path: [DIV] },
    { type: "sale", uid: iuid(40), path: kit, quantity: 2 },
    { type: "sale", uid: iuid(41), path: [...kit, iuid(41)], quantity: 4 },
  ];
  const y = { ...subY(subX(), 1, 9000, 1), substituted_for: [{ path: kit, quantity: 1 }] };
  const docs: PurchaseBilledDocuments = { uid_purchase: PURCHASE, purchase_items, bills: [billDoc(1, [y])], credits: [] };
  assertEquals(billedNetAP(kit, docs), { quantity: 1, amount_cents: 9000 });
  assertEquals(billedNetAP([...kit, iuid(41)], docs), { quantity: 2, amount_cents: 0 });
});

Deno.test("W5 sync: a PO quantity edit re-offsets a partly substituted X at its share; Y keeps its units and money", () => {
  const x = subX();
  const next = { ...x, quantity: 6, amount_cents: 60000, price: { ...x.price, stated_cents: 60000 } };
  const y = subY(x, 2, 30000, 2);
  const [out] = sync(x, next, [billDoc(1, [project(x, 10, 3), y])]);
  assert(out.changed);
  const lines = linesOf(out.bill);
  assertEquals(lines.map((l) => [l.uid, l.quantity, l.amount_cents]), [[x.uid, 4, 40000], [y.uid, 2, 30000]]);
  assertEquals(out.bill.totals.total_cents, 70000);
  parses(out.bill);
  const docs = billedOf(purchaseDoc([next]), [out.bill]);
  assertEquals(billedNetAP(x.path, docs).quantity, 6, "X still reads billed in full");
});

Deno.test("W5 sync: an X the operator re-priced keeps its row — the substitution does not make it follow", () => {
  const x = subX();
  const next = { ...x, quantity: 6, amount_cents: 60000 };
  const edited = withPayableMoney({ ...project(x, 10, 3), amount_cents: 25000 });
  const bill = billDoc(1, [edited, subY(x, 2, 30000, 2)]);
  const [out] = sync(x, next, [bill]);
  assertEquals(out.changed, false);
});

Deno.test("W5 sync: X leaving the purchase spends the entry, and its units go with their money", () => {
  const x = subX();
  const keep = buyLine({ uid: lid(50), path: [DIV, lid(50)], quantity: 1, amount_cents: 100 });
  const merged = subY(x, 3, 45000, 2);
  const [out] = sync([x, keep], [keep], [billDoc(1, [project(x, 10, 3), merged])]);
  assert(out.changed);
  const y = linesOf(out.bill).find((l) => l.uid === merged.uid)!;
  assertEquals([y.quantity, y.amount_cents], [1, frozenFlatShareCents(45000, 3, 0, 1)]);
  assertEquals("substituted_for" in y ? y.substituted_for : undefined, [], "spent: stated empty (ruling 204), never dropped");
  assertEquals(linesOf(out.bill).some((l) => l.uid === x.uid), false, "untouched X goes with its line");
  parses(out.bill);
  // A whole stand-in has nothing left once X goes.
  const [gone] = sync([x, keep], [keep], [billDoc(2, [project(x, 10, 3), subY(x, 2, 20000, 2), project(keep, 10, 1)])]);
  assertEquals(linesOf(gone.bill).map((l) => l.uid), [keep.uid]);
});

Deno.test("W5 diff: a substitute at X's rate reads X billed in full — no quantity entry; a whole one is shown at X", () => {
  const x = subX();
  const purchase = purchaseDoc([x]);
  const partial = poDiffs({ purchase, bills: [billDoc(1, [project(x, 10, 3), subY(x, 2, 20000, 2)])], credits: [] });
  assertEquals((partial.lines.get(x.path.join("/")) ?? []).filter((e) => e.kind === "quantity"), []);
  const whole = poDiffs({ purchase, bills: [billDoc(1, [subY(x, 5, 50000, 5)])], credits: [] });
  const entries = whole.lines.get(x.path.join("/")) ?? [];
  assertEquals(entries.filter((e) => e.kind === "quantity"), []);
  assertEquals(entries.map((e) => e.kind), ["substituted"]);
});

// ── W4K: one product on two rows of one purchase ─────────────────────

Deno.test("syncPurchaseToBills (W4K): one product in two groups — a PO edit reaches its own row, never its namesake", () => {
  // Keyed by product: both rows carry uid PRODUCT and differ only by path.
  const root = buyLine({ uid: PRODUCT, path: [DIV, PRODUCT], quantity: 2, amount_cents: 2000 });
  const inGroup = buyLine({ uid: PRODUCT, path: [DIV, GROUP, PRODUCT], quantity: 3, amount_cents: 3000 });
  const poGroup = { type: "group" as const, uid: GROUP, name: "New Group", description: "", path: [DIV, GROUP] };
  const [rootLine, groupLine] = [project(root, 10, 2), project(inGroup, 10, 3)];
  const bill = billDoc(1, [rootLine, groupLine]);
  bill.items = [...SCOPE, rootLine, groupRow, groupLine];
  parses(bill);

  const grown = { ...inGroup, quantity: 4, amount_cents: 4000 };
  const [out] = syncPurchaseToBillsOver([root, poGroup, inGroup], [root, poGroup, grown], [bill]);
  assert(out.changed);
  const byPath = new Map(linesOf(out.bill).map((l) => [l.path.join("/"), l]));
  assertEquals(byPath.get([PURCHASE, DIV, GROUP, PRODUCT].join("/"))?.quantity, 4, "the group's row follows its line");
  assertEquals(byPath.get([PURCHASE, DIV, PRODUCT].join("/"))?.quantity, 2, "the root row sharing its uid is untouched");
  parses(out.bill);
});

// ── W4R: a payable replacement line's out-of-service link is a list (ruling 16) ──

const TWIN = "testtwin100000000000";
const OOS_A = "testoosA000000000000";
const OOS_B = "testoosB000000000000";
/** A flat replacement line for two lost units of one twin, one per record. */
function lossLine(over: Record<string, unknown> = {}): PurchaseItem {
  return payableLine("replacement", {
    uid: TWIN,
    name: "Lost hotspot",
    quantity: 4,
    amount_cents: 40000,
    price: payablePrice(0, { formula: FIXED_REF }),
    ledger_account: 5300,
    uid_tax_class: TAX_CLASS,
    out_of_service: [{ uid: OOS_A, quantity: 2 }, { uid: OOS_B, quantity: 2 }],
    ...over,
  }, DIV);
}

Deno.test("W4R PurchaseReplacementItemSchema: the list is required; the retired single link is refused; shares sum to quantity; a line is never stored at 0", () => {
  const paths = (over: Record<string, unknown>) => {
    const r = PurchaseReplacementItemSchema.safeParse(lossLine(over));
    return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
  };
  assertEquals(paths({}), []);
  assertEquals(paths({ out_of_service: undefined }), ["out_of_service"], "a replacement names its record(s)");
  // Retired at W4K's contract publish: the strict stored arm refuses the key.
  assertEquals(paths({ out_of_service: undefined, uid_out_of_service: OOS_A }), ["out_of_service", ""], "the pre-W4R spelling");
  assertEquals(paths({ uid_out_of_service: OOS_A }), [""], "beside the list");
  assertEquals(paths({ out_of_service: [{ uid: OOS_A, quantity: 3 }] }), ["out_of_service"], "3 is not the line's 4");
  // A line closed to 0 is removed (ruling 47), so a stored 0 is refused.
  assertEquals(
    paths({ quantity: 0, amount_cents: 0, out_of_service: [{ uid: OOS_A, quantity: 0 }, { uid: OOS_B, quantity: 0 }] }).includes("quantity"),
    true,
  );
  const input = (over: Record<string, unknown>) => {
    const r = PurchaseItemInput.safeParse({
      ...purchaseLineInput("replacement", { uid: TWIN, path: [DIV, TWIN], name: "Lost hotspot", ledger_account: 5300, quantity: 4 }),
      ...over,
    });
    return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
  };
  assertEquals(input({ out_of_service: [{ uid: OOS_A, quantity: 2 }, { uid: OOS_B, quantity: 2 }] }), []);
  // An input is `z.object`: the retired key is stripped, so it no longer stands in for the list.
  assertEquals(input({ uid_out_of_service: OOS_A }), ["out_of_service"]);
  assertEquals(input({}), ["out_of_service"]);
  assertEquals(input({ out_of_service: [{ uid: OOS_A, quantity: 1 }] }), ["out_of_service"]);
  assertEquals(input({ uid_out_of_service: OOS_A, out_of_service: [{ uid: OOS_A, quantity: 4 }] }), []);
});

Deno.test("W4R: a bill line projected from a replacement line carries its records, re-shared over the bill's quantity", () => {
  const whole = projectReplacement(lossLine(), 4);
  assertEquals(whole.out_of_service, [{ uid: OOS_A, quantity: 2 }, { uid: OOS_B, quantity: 2 }]);
  const partial = projectReplacement(lossLine(), 3);
  assertEquals(partial.out_of_service, [{ uid: OOS_A, quantity: 2 }, { uid: OOS_B, quantity: 1 }]);
  parses(billDoc(1, [whole]));
  parses(billDoc(1, [partial]));
  // The bill's stored arm: the list, summing to its quantity.
  const r = PurchaseBillSchema.safeParse(billDoc(1, [{ ...partial, out_of_service: [{ uid: OOS_A, quantity: 2 }] }]));
  assertEquals(r.success ? [] : r.error.issues.map((i) => i.path.join(".")), ["items.2.out_of_service"]);
});

Deno.test("W4R syncPurchaseToBills: an untouched bill line follows a PO edit's records with its quantity; a partial one keeps its own", () => {
  const OOS_C = "testoosC000000000000";
  const prev = lossLine();
  const next = lossLine({
    quantity: 5,
    amount_cents: 50000,
    out_of_service: [{ uid: OOS_A, quantity: 2 }, { uid: OOS_B, quantity: 2 }, { uid: OOS_C, quantity: 1 }],
  });
  // Untouched: quantity, amount and the records follow together.
  const [out] = sync(prev, next, [billDoc(1, [project(prev, 10, 4)])]);
  const [followed] = linesOf(out.bill);
  assert(followed.type === "replacement");
  assertEquals([followed.quantity, followed.amount_cents], [5, 50000]);
  assertEquals(followed.out_of_service, next.type === "replacement" ? next.out_of_service : undefined);
  parses(out.bill);
  // A partial bill (3 of 4) differs on the group, so it keeps all three of its own.
  const partial = project(prev, 10, 3);
  const [kept] = sync(prev, next, [billDoc(1, [partial])]);
  const [held] = linesOf(kept.bill);
  assert(held.type === "replacement");
  assertEquals([held.quantity, held.out_of_service], [3, [{ uid: OOS_A, quantity: 2 }, { uid: OOS_B, quantity: 1 }]]);
  parses(kept.bill);
});

Deno.test("W4R diff: a bill naming different records from its purchase line reports them; a partial bill does not", () => {
  const item = lossLine();
  const silent = project(lossLine(), 10, 3);
  assertEquals(billDiffs("testbill000000000001", { purchase: purchaseDoc([item]), bills: [billDoc(1, [silent])], credits: [] }).lines.get(silent.path.join("/"))
    ?.filter((e) => e.kind === "differs") ?? [], []);
  const other = { ...project(lossLine(), 10, 4), out_of_service: [{ uid: OOS_A, quantity: 4 }] };
  const onBill = billDiffs("testbill000000000001", { purchase: purchaseDoc([item]), bills: [billDoc(1, [other])], credits: [] })
    .lines.get(other.path.join("/"));
  const differs = onBill?.find(isDiffers);
  assertEquals(differs?.fields.map((f) => f.field), ["out_of_service"]);
});

Deno.test("W4R syncPurchaseToBills: a bill whose AMOUNT was edited keeps its records too — the group is what keeps the shares on its quantity", () => {
  const prev = lossLine();
  const next = lossLine({
    quantity: 5,
    amount_cents: 50000,
    out_of_service: [{ uid: OOS_A, quantity: 2 }, { uid: OOS_B, quantity: 2 }, { uid: "testoosC000000000000", quantity: 1 }],
  });
  // Billed in full, then the supplier's amount typed in: the records were never touched.
  const whole = project(prev, 10, 4);
  const edited = withPayableMoney(restated(whole, 39000));
  const [out] = sync(prev, next, [billDoc(1, [edited])]);
  const [held] = linesOf(out.bill);
  assert(held.type === "replacement");
  // Without the group the records would follow alone: 5 shares on a 4-unit line.
  assertEquals([held.quantity, held.amount_cents, held.out_of_service], [4, 39000, [{ uid: OOS_A, quantity: 2 }, { uid: OOS_B, quantity: 2 }]]);
  parses(out.bill);
});

// ── price.stated_cents: the stated GROSS, less its discount CENTS (6e-0b1 S2, D7) ──

const PERCENT_THIRD = { rate: 33.3333, type: "percent" as const, amount_cents: 0 };
const FLAT_7C = { rate: 0.07, type: "flat" as const, amount_cents: 0 };

// Expected values are hand-computed from the exact rational, not from the code.
// The RATE becomes cents at one event (`applyDiscountTerms`); the pricer and the
// refine read the cents and never re-apply it.
type StatedDiscount = typeof PERCENT_THIRD | typeof FLAT_7C | null;
/** A stale net and stale money keys: the pricer restates them from the gross and the cents. */
const stated = <L extends PurchaseItem | PurchaseDocumentItem>(base: L, discount: StatedDiscount, cents: number): L => {
  const off = discount === null ? null : { ...discount, amount_cents: cents };
  return { ...base, amount_cents: 1, price: { ...base.price, discount: off, stated_cents: 100_001 } };
};
function statedLine(discount: StatedDiscount, kind: "purchase", cents?: number): PurchaseItem;
function statedLine(discount: StatedDiscount, kind: "bill", cents?: number): PurchaseDocumentItem;
function statedLine(discount: StatedDiscount, kind: "purchase" | "bill", cents?: number): PurchaseItem | PurchaseDocumentItem;
function statedLine(discount: StatedDiscount, kind: "purchase" | "bill", cents = 0): PurchaseItem | PurchaseDocumentItem {
  return kind === "purchase" ? stated(buyLine(), discount, cents) : stated(project(buyLine(), 10, 3), discount, cents);
}

Deno.test("applyDiscountTerms: the rate becomes cents once, on the whole stated line (hand-computed)", () => {
  // 33.3333% off $1,000.01 over 3: 100001 × 0.666667 = 66667.33 → 66667, so 33334 off.
  assertEquals(applyDiscountTerms(100_001, 3, PERCENT_THIRD), { amount_cents: 66_667, discount: { rate: 33.3333, type: "percent", amount_cents: 33_334 } });
  // $0.07 a unit over 3: 21 off.
  assertEquals(applyDiscountTerms(100_001, 3, FLAT_7C), { amount_cents: 99_980, discount: { rate: 0.07, type: "flat", amount_cents: 21 } });
  assertEquals(applyDiscountTerms(100_001, 3, null), { amount_cents: 100_001, discount: null });
});

Deno.test("priceDocument (payable): a stated line's net is its gross less its discount CENTS — the rate is never re-applied (D7)", () => {
  for (const kind of ["purchase", "bill"] as const) {
    const ctx = payableCtx(kind === "purchase" ? "purchase" : "purchase_bill");
    for (const [discount, cents] of [[PERCENT_THIRD, 33_334], [PERCENT_THIRD, 33_333], [FLAT_7C, 21], [null, 0]] as const) {
      const [priced] = priceDocument([statedLine(discount, kind, cents)], ctx).items;
      const label = `${kind} ${discount?.type ?? "undiscounted"} ${cents}`;
      assertEquals(priced.price.subtotal_cents, 100_001, `${label}: the gross is the stated total`);
      assertEquals(priced.price.subtotal_discounted_cents, 100_001 - cents, label);
      assertEquals(priced.amount_cents, 100_001 - cents, `${label}: amount_cents is written back as the net`);
      assertEquals(priced.price.discount?.amount_cents ?? null, discount === null ? null : cents, `${label}: the cents are kept, not re-derived`);
      assertEquals(priced.price.stated_cents, 100_001, `${label}: the input is kept`);
    }
  }
});

Deno.test("priceDocument (payable): a stated line parses through the stored schemas; a stale net beside it does not", () => {
  const [purchaseLine] = priceDocument([statedLine(PERCENT_THIRD, "purchase", 33_334)], payableCtx("purchase")).items;
  assert(PurchaseSaleItemSchema.safeParse(purchaseLine).success, "the priced purchase line parses");
  const stale = { ...purchaseLine, amount_cents: 66_668, price: { ...purchaseLine.price, subtotal_discounted_cents: 66_668, total_cents: 66_668 } };
  const r = PurchaseSaleItemSchema.safeParse(stale);
  assert(!r.success);
  assertEquals(r.error.issues.map((i) => i.path.join(".")), ["amount_cents"], "one wrong net is one issue, on the derived key");
  // A part's cents are its slice, not the rate re-applied: a record the rate would not give still parses if closed.
  const part = { ...purchaseLine, amount_cents: 66_668, price: { ...purchaseLine.price, discount: { ...PERCENT_THIRD, amount_cents: 33_333 }, subtotal_discounted_cents: 66_668, total_cents: 66_668 } };
  assert(PurchaseSaleItemSchema.safeParse(part).success, "closed is the rule, whatever the rate would give");

  const [billLine] = priceDocument([statedLine(FLAT_7C, "bill", 21)], payableCtx("purchase_bill")).items;
  const bill = PurchaseBillSchema.safeParse(billDoc(1, [billLine]));
  assert(bill.success, JSON.stringify(bill.error?.issues));
});

Deno.test("core#154: a STATED flat payable line may keep its formula's rates, and its gross still prices it", () => {
  // $9.99 a unit would price 3 units at 2997; the stated gross is 100_001. Any
  // reader that priced off the rates would land far from the stated money.
  const rates = [{ rate_key: "flat", amount_cents: 999 }];
  const withRates = (line: PurchaseItem) => ({ ...line, price: { ...line.price, rates } });

  // The purchase line: priced at its gross, rates kept, and it parses.
  const [purchaseLine] = priceDocument([withRates(statedLine(PERCENT_THIRD, "purchase", 33_334))], payableCtx("purchase")).items;
  assertEquals(purchaseLine.price.subtotal_cents, 100_001, "the stated gross prices it, not rates × counts");
  assertEquals(purchaseLine.amount_cents, 66_667);
  assertEquals(purchaseLine.price.rates, rates, "the rates are kept for the record");
  const parsed = PurchaseSaleItemSchema.safeParse(purchaseLine);
  assert(parsed.success, JSON.stringify(parsed.error?.issues));
  assertEquals(purchaseLineMoneyIssues(purchaseLine), [], "the refine no longer refuses a stated line with rates");

  // Its bill line: the projector carries the rates, and the money is the stated slice.
  const billLine = project(purchaseLine, 10, 2);
  assertEquals(billLine.price.rates, rates, "projectPurchaseLineToBillLine passes the line's rates");
  assertEquals(billLine.price.stated_cents, 66_667, "2 of 3 units of the stated gross");
  const [pricedBill] = priceDocument([billLine], payableCtx("purchase_bill")).items;
  assertEquals(pricedBill.price.subtotal_cents, 66_667);
  assertEquals(pricedBill.price.rates, rates);
  const bill = PurchaseBillSchema.safeParse(billDoc(1, [pricedBill]));
  assert(bill.success, JSON.stringify(bill.error?.issues));

  // Every reader that branches on rates.length asks for the stated gross first.
  const half = billingRowPart(pricedBill, 0, 1);
  assertEquals(half.gross_cents, 33_334, "billingRowPart slices the stated gross, ignoring the rates");
  assertEquals(payableStoredMoney(pricedBill).gross_cents, 66_667, "payableStoredMoney reads the stated gross");

  // flatPayablePrice keeps given rates and defaults to none.
  const args = { uid: lid(2), quantity: 3, stated_cents: 9_000, price_formula: FIXED_REF, discount: null };
  assertEquals(flatPayablePrice({ ...args, rates }).rates, rates);
  assertEquals(flatPayablePrice(args).rates, []);
  assertEquals(flatPayablePrice({ ...args, rates }).subtotal_cents, 9_000, "the rates price nothing");
});

Deno.test("priceDocument (payable): a FLAT line stating no gross is a RATE line (ruling 189) — and one stating neither is refused", () => {
  const discount = { rate: 10, type: "percent" as const, amount_cents: 5222 };
  const base = project(buyLine(), 10, 1);
  // `null` only: an ABSENT gross is unrepresentable since ruling 204.
  assertThrows(
    () => priceDocument([{ ...base, price: { ...base.price, discount, stated_cents: null } }], payableCtx("purchase_bill")),
    PriceRefusalError,
    "states neither its gross",
  );
  // A RATE flat line: $10.00 a unit, 3 units, 10% off — priced by its formula,
  // the AR flat line's shape (ruling 108), its net written back as amount_cents.
  const rates = [{ rate_key: "flat", amount_cents: 1000 }];
  const terms = { rate: 10, type: "percent" as const };
  const rateLine = { ...base, quantity: 3, price: { ...base.price, rates, discount: { ...terms, amount_cents: 0 }, stated_cents: null } };
  const [whole] = priceDocument([rateLine], payableCtx("purchase_bill")).items;
  assertEquals(whole.price.subtotal_cents, 3000);
  assertEquals(whole.price.subtotal_discounted_cents, 2700);
  assertEquals(whole.amount_cents, 2700);
  assertEquals(whole.price.discount?.amount_cents, 300, "the pricer derives a rate line's discount cents");
  const ok = PurchaseBillSchema.safeParse(billDoc(1, [whole]));
  assert(ok.success, JSON.stringify(ok.error?.issues));
  // The stored refine checks a rate flat line's net against its formula.
  const lying = PurchaseBillSchema.safeParse(billDoc(1, [{ ...whole, amount_cents: 2701 }]));
  assert(!lying.success && lying.error.issues.some((i) => i.message.includes("must equal its rates × counts")));
  // A PART (units 3–4 of the line, ruling 174) prices the formula at its units.
  const [part] = priceDocument([{ ...rateLine, quantity: 1, units_from: 2 }], payableCtx("purchase_bill")).items;
  assertEquals(part.amount_cents, 900);
  // Control: the same line stating its gross prices from the gross.
  const [priced] = priceDocument([{ ...base, price: { ...base.price, discount, stated_cents: base.amount_cents + 5222 } }], payableCtx("purchase_bill"))
    .items;
  assertEquals(priced.amount_cents, base.amount_cents);
  assertEquals(priced.price.subtotal_cents, base.amount_cents + 5222);
});
Deno.test("purchaseLineMoneyIssues: a TIME line on a purchase states no total; on a bill a linked one may", () => {
  const price = { ...payablePrice(0, { formula: { ...FIXED_REF, basis: "time" as const } }), rates: [{ rate_key: "week", amount_cents: 500 }], stated_cents: 500 };
  const onPurchase = purchaseLineMoneyIssues({ price, amount_cents: null, quantity: 1 });
  assertEquals(onPurchase.map((i) => i.path.join(".")), ["price.stated_cents"]);
  const control = purchaseLineMoneyIssues({ price: { ...price, stated_cents: null }, amount_cents: null, quantity: 1 });
  assertEquals(control, [], "control: the same line stating no total");
  // A LINKED time bill line's money is Xero's, which it may state as a total.
  const linked = { ...price, subtotal_cents: 500, subtotal_discounted_cents: 500, total_cents: 500 };
  assertEquals(purchaseLineMoneyIssues({ price: linked, amount_cents: 500, quantity: 1 }, "document"), []);
});

Deno.test("flatPayablePrice: it stores the stated gross, and the net is the gross less the discount cents", () => {
  const args = { uid: lid(2), quantity: 3, price_formula: FIXED_REF, discount: { ...PERCENT_THIRD, amount_cents: 33_334 } } as const;
  const stated = flatPayablePrice({ ...args, stated_cents: 100_001 });
  assertEquals(stated.stated_cents, 100_001);
  assertEquals(stated.subtotal_cents, 100_001);
  assertEquals(stated.subtotal_discounted_cents, 66_667);
  assertEquals(stated.discount?.amount_cents, 33_334, "the caller's cents, kept");
});
Deno.test("flatPayablePrice: a flat line states the meter's one tier; a credit of a billing row's units states [] (ruling 108, 106)", () => {
  const args = { uid: lid(2), quantity: 3, stated_cents: 9_000, price_formula: FIXED_REF, discount: null };
  assertEquals(flatPayablePrice(args).counts, [{ rate_key: "flat", num: 1, den: 1 }]);
  assertEquals(flatPayablePrice({ ...args, counts: "flat" }).counts, [{ rate_key: "flat", num: 1, den: 1 }]);
  assertEquals(flatPayablePrice({ ...args, counts: "row_units" }).counts, []);
  // The constant is never handed out by reference.
  const a = flatPayablePrice(args);
  a.counts[0].num = 2;
  assertEquals(flatPayablePrice(args).counts[0].num, 1);
});

// ── D7: the merge rule applied to a PART ─────────────────────────────

Deno.test("syncPurchaseToBills (D7): an untouched PART follows a purchase discount edit as its slice; an overridden part stays", () => {
  // $1,000.00 over 4; bill 1 bills units (0, 2], bill 2 units (2, 4].
  const prev = buyLine({ quantity: 4, amount_cents: 100_000, price: payablePrice(0, { formula: FIXED_REF }) });
  const m = applyDiscountTerms(100_000, 4, { rate: 12.5, type: "percent" });
  const next = { ...prev, amount_cents: m.amount_cents, price: { ...prev.price, discount: m.discount, stated_cents: 100_000 } };
  const first = projectPurchaseLineToBillLine(prev, { uid_purchase: PURCHASE, quantity: 2, from: 0 });
  const second = projectPurchaseLineToBillLine(prev, { uid_purchase: PURCHASE, quantity: 2, from: 2 });
  assertEquals([first.units_from, second.units_from], [0, 2], "each part records where it starts");
  const [b1, b2] = sync(prev, next, [billDoc(1, [first]), billDoc(2, [second])]);
  const [l1] = linesOf(b1.bill);
  const [l2] = linesOf(b2.bill);
  // Each is its slice of the discounted line, and together they are the line exactly.
  assertEquals(l1.amount_cents + l2.amount_cents, m.amount_cents);
  assertEquals((l1.price.discount?.amount_cents ?? 0) + (l2.price.discount?.amount_cents ?? 0), m.discount!.amount_cents);
  assertEquals([l1.price.stated_cents, l2.price.stated_cents], [50_000, 50_000]);
  assertEquals(l2.price.discount?.rate, 12.5, "a discount newly reaches a SECOND partial bill, not only the first");
  parses(b1.bill);
  parses(b2.bill);

  // An overridden part (the supplier billed a different amount) keeps its GROSS; its terms
  // were untouched, so the new discount follows and is applied to that gross (the rate event).
  const typed = withPayableMoney(restated(second, 49_000));
  const [kept] = sync(prev, next, [billDoc(2, [typed])]);
  const [k] = linesOf(kept.bill);
  assertEquals([k.price.stated_cents, k.amount_cents, k.price.discount?.amount_cents], [49_000, 42_875, 6_125]);
  parses(kept.bill);

  // Terms the operator changed on the bill stay, and so does the money.
  const ownTerms = applyDiscountTerms(50_000, 2, { rate: 5, type: "percent" });
  const termed = withPayableMoney({ ...second, amount_cents: ownTerms.amount_cents, price: { ...second.price, discount: ownTerms.discount, stated_cents: 50_000 } });
  const [stays] = sync(prev, next, [billDoc(2, [termed])]);
  const [t] = linesOf(stays.bill);
  assertEquals([t.amount_cents, t.price.discount?.rate], [47_500, 5]);
});

Deno.test("syncPurchaseToBills: a bill's extension section rides a purchase edit through, its stated counts kept (F5, ruling 89)", () => {
  // The hire grew from a fortnight to three weeks; the first bill billed the fortnight.
  const threeWeeks = () => {
    const pair = chargedPair();
    return { ...pair, dates: { ...pair.dates, charge_windows: [{ start: jan(1), end: jan(22) }] } };
  };
  const item = visionLine();
  const purchase = { ...purchaseDoc([item]), destinations: [threeWeeks()] };
  const [own] = priceDocument([timeBillLine()], billCtx()).items;
  const first = { ...billDoc(1, [own]), destinations: [{ uid_source: PURCHASE, ...chargedPair() }] };
  const account = accountBilling("payable", purchaseInitiator(purchase), [first], [], { formulas: FORMULAS, holidays: [] }, new Map());
  const line = account.lines.find((l) => l.path.join("/") === item.path.join("/"))!;
  assertEquals(line.remaining.units, 0, "both units were billed: the remainder takes only owed time");
  const built = buildRemainder("payable", [{ initiator: { ...purchase, number: 1 }, account }], () => "eeeeeeee-0000-4000-8000-000000000001");
  const sections = { items: built.items.filter((r) => r.type !== "purchase" && r.path[1] !== DIV), destinations: built.destinations.filter((d) => d.uid !== chargedPair().uid) };
  const priced = priceDocument([...SCOPE, ...sections.items], {
    ...billCtx(),
    time: { formulas: FORMULAS, holidays: [], charge_windows: chargeWindowContext([{ uid_source: PURCHASE, ...threeWeeks() }, ...sections.destinations]) },
  }).items;
  const total = priced.filter(isPurchaseLine).reduce((t, l) => t + l.amount_cents, 0);
  const second = {
    ...billDoc(2, []),
    items: priced,
    destinations: [{ uid_source: PURCHASE, ...threeWeeks() }, ...sections.destinations],
    totals: { ...BILL_BREAKDOWN, total_cents: total, amount_paid_cents: 0, amount_credited_cents: 0, amount_void_cents: 0, amount_due_cents: total },
  };
  parses(second);
  const extensionRow = () => linesOf(second).find((l) => l.path[1] !== DIV)!;
  const stated = extensionRow().price.counts;
  assertEquals(stated, WEEK_1, "the third week, the extension's own");

  const next = { ...purchase, items: purchase.items.map((r) => (r.uid === item.uid ? { ...r, description: "renamed" } : r)) };
  const [out] = syncPurchaseToBills({ prev: purchase, next, bills: [second], tax: TAX, time: { formulas: FORMULAS, holidays: [] } });
  // A CLAIM is a non-null pointer: every destination divider states the key (ruling 204).
  const divider = out.bill.items.flatMap((r) => (r.type === "destination" && r.path_extension_for != null ? [r] : []))[0];
  assertEquals(divider?.path_extension_for, [DIV], "the extension divider survives the sync");
  const kept = linesOf(out.bill).find((l) => l.path[1] === divider!.uid);
  assertEquals(kept?.price.counts, stated, "its stated counts are kept, never re-metered over its own window");
  parses(out.bill);
});

// ── F11: the receipt is the payable custody document in the diff (ruling 94) ──

const receiptDiffs = (s: DiffSources, receipt: PurchaseReceipt) =>
  computeDocumentDiffs({ ...docsOf(s), purchaseReceipts: [receipt] }, { kind: "receipt", uid: receipt.uid }, DIFF_CTX);
const withReceipt = (s: DiffSources, receipt: PurchaseReceipt, view: { kind: "purchase" | "bill"; uid: string }) =>
  computeDocumentDiffs({ ...docsOf(s), purchaseReceipts: [receipt] }, view, DIFF_CTX);
/** The receipt with row `path` set to `quantity` (the receiver's edit). */
const receiptWith = (p: Purchase, edit: (rows: PurchaseReceiptItemType[]) => PurchaseReceiptItemType[]): PurchaseReceipt => {
  const r = receiptOf(p);
  return { ...r, items: edit(r.items) };
};
const pathKey = (it: { path: string[] }) => it.path.join("/");

Deno.test("F11 R1: a short receipt row is a `differs` on quantity, on the purchase AND the receipt view, against the receipt", () => {
  const item = buyLine();
  const purchase = purchaseDoc([item]);
  const receipt = receiptWith(purchase, (rows) => rows.map((r) => (r.uid === item.uid ? { ...r, quantity: 2 } : r)));
  const s = { purchase, bills: [], credits: [] };
  const onPurchase = withReceipt(s, receipt, { kind: "purchase", uid: PURCHASE }).lines.get(pathKey(item));
  assertEquals(onPurchase?.map((e) => [e.kind, sourceKindOf(e)]), [["differs", "receipt"]]);
  assertEquals(differsOf(onPurchase).fields, [{ field: "quantity", here: 3, there: 2 }]);
  const onReceipt = receiptDiffs(s, receipt).lines.get(pathKey(item));
  assertEquals(onReceipt?.map((e) => [e.kind, sourceKindOf(e)]), [["differs", "purchase"]]);
  assertEquals(differsOf(onReceipt).fields, [{ field: "quantity", here: 2, there: 3 }]);
});

Deno.test("F11 R3: a kept and an extra receipt row are `only_on_source` on the purchase view and `not_on_source` on the receipt view", () => {
  const item = buyLine();
  const purchase = purchaseDoc([item]);
  const kept = receiptRowOf(item, { uid: lid(8), path: [DIV, lid(8)], quantity: 1, quantity_ordered: 0 });
  const extra = receiptRowOf(item, { uid: lid(9), path: [DIV, lid(9)], quantity: 2, quantity_ordered: null });
  const receipt = receiptWith(purchase, (rows) => [...rows, kept, extra]);
  const s = { purchase, bills: [], credits: [] };
  const onPurchase = withReceipt(s, receipt, { kind: "purchase", uid: PURCHASE });
  const onReceipt = receiptDiffs(s, receipt);
  for (const row of [kept, extra]) {
    assertEquals(onPurchase.lines.get(pathKey(row))?.map((e) => e.kind), ["only_on_source"]);
    assertEquals(onReceipt.lines.get(pathKey(row))?.map((e) => e.kind), ["not_on_source"]);
  }
  assertEquals(onPurchase.lines.size, 2);
});

Deno.test("F11: a purchase Charge (service) line books nothing, so it reports nothing against the receipt", () => {
  const charge = payableLine("service", { uid: `custom-${lid(31)}`, path: [DIV, `custom-${lid(31)}`], name: "Freight" }, DIV);
  const purchase = purchaseDoc([buyLine(), charge]);
  const s = { purchase, bills: [], credits: [] };
  assertEquals(withReceipt(s, receiptOf(purchase), { kind: "purchase", uid: PURCHASE }).lines.size, 0);
  assertEquals(receiptDiffs(s, receiptOf(purchase)).lines.size, 0);
});

Deno.test("F11: the bill view reports a billed custody row the receipt lacks as `not_on_source` against the receipt", () => {
  const item = buyLine();
  const purchase = purchaseDoc([item]);
  const bill = billDoc(1, [project(item, 10, 3)]);
  const receipt = receiptWith(purchase, (rows) => rows.filter((r) => r.uid !== item.uid));
  const s = { purchase, bills: [bill], credits: [] };
  const onBill = withReceipt(s, receipt, { kind: "bill", uid: bill.uid }).lines.get([PURCHASE, ...item.path].join("/"));
  assertEquals(onBill?.map((e) => [e.kind, sourceKindOf(e)]), [["not_on_source", "receipt"]]);
});

Deno.test("F11 R6: a payable `quantity` entry's `fulfilled` is the receipt row's stated count", () => {
  const item = buyLine();
  const purchase = purchaseDoc([item]);
  const receipt = receiptWith(purchase, (rows) => rows.map((r) => (r.uid === item.uid ? { ...r, quantity: 2 } : r)));
  const s = { purchase, bills: [billDoc(1, [project(item, 10, 1)])], credits: [] };
  const entry = withReceipt(s, receipt, { kind: "purchase", uid: PURCHASE }).lines.get(pathKey(item))!
    .find(isQuantityEntry)!;
  assertEquals([entry.ordered, entry.fulfilled, entry.invoiced], [3, 2, 1]);
  // Without the receipt, custody is unknown, never a wrong 0.
  const bare = poDiffs(s).lines.get(pathKey(item))!.find(isQuantityEntry)!;
  assertEquals(bare.fulfilled, 3);
  const none = computeDocumentDiffs({ purchases: [purchase], bills: s.bills, purchaseCredits: [] }, { kind: "purchase", uid: PURCHASE }, DIFF_CTX)
    .lines.get(pathKey(item))!.find(isQuantityEntry)!;
  assertEquals(none.fulfilled, null);
});

Deno.test("F11 R7 + finding C: an extra receipt row is a custody-only entry once a bill is compared; an EXCHANGE unit never is", () => {
  const item = buyLine();
  const purchase = purchaseDoc([item]);
  const bill = billDoc(1, [project(item, 10, 3)]);
  const extra = receiptRowOf(item, { uid: lid(9), path: [DIV, lid(9)], quantity: 2, quantity_ordered: null });
  const s = { purchase, bills: [bill], credits: [] };
  // Filed on the custody view, as AR's fulfillment-only row is; the purchase view has it as `only_on_source`.
  const plain = receiptDiffs(s, receiptWith(purchase, (rows) => [...rows, extra]));
  assertEquals(plain.lines.get(pathKey(extra))?.map((e) => e.kind), ["not_on_source", "quantity"]);
  const entry = plain.lines.get(pathKey(extra))!.find(isQuantityEntry)!;
  assertEquals([entry.ordered, entry.fulfilled, entry.invoiced], [null, 2, 0]);
  // An exchange unit on a custody-authored leg is shown, never owed (decision 8).
  const exchange: PurchaseReceiptLineItemType = { ...extra, type: "rental", exchanged_for: [{ path: item.path, quantity: 2, reason: "damaged" }] };
  const swapped = receiptDiffs(s, receiptWith(purchase, (rows) => [...rows, exchange]));
  assertEquals(swapped.lines.get(pathKey(extra))?.map((e) => e.kind), ["not_on_source"]);
});

// ── F12: payable out-of-service records in the diff (rulings 96–99) ──

const SESSION = "9a1b2c3d-0000-4000-8000-00000000f120";
const BUY_BOOKING = inboundBookingIdFor(PURCHASE, buyLine());
/** A record naming the purchase and its Buy row's inbound booking, keyed on its mark movement (ruling 99). */
function payableRecord(mark: "mark_lost" | "receive_flag", quantity: number, extra: Partial<DocumentDiffOutOfService> = {}): DocumentDiffOutOfService {
  return {
    uid: movementId(SESSION, mark, mark === "receive_flag" ? BUY_BOOKING : `${PURCHASE}:${lid(2)}:outbound`),
    reason: mark === "receive_flag" ? "damaged" : "lost",
    status: "active",
    quantity,
    breakdown: { returned_to_service: 0 },
    query_by_sources: [`purchases:${PURCHASE}`, `bookings:${BUY_BOOKING}`],
    // Its CAUSE row (ruling 65a D8): the Buy row the inbound booking belongs to.
    path_source_item: [DIV, lid(2)],
    ...extra,
  };
}
/** The purchase's quantity entries naming a record, by row key, plus the unplaced ones. */
function oosEntriesOf(diff: ReturnType<typeof computeDocumentDiffs>) {
  const placed: Record<string, string[]> = {};
  for (const [key, entries] of diff.lines) {
    for (const e of entries) {
      if (isQuantityEntry(e) && e.uid_out_of_service !== null) (placed[key] ??= []).push(`f${e.fulfilled} i${e.invoiced}`);
    }
  }
  return { placed, unplaced: diff.unplaced_out_of_service.map((e) => `f${e.fulfilled} i${e.invoiced}`) };
}
/** The Buy line, billed in full on bill 1, plus whatever extra bill rows a case needs. */
function oosSources(records: DocumentDiffOutOfService[], purchaseExtra: PurchaseItem[] = [], billExtra: PurchaseDocumentItem[] = []) {
  const purchase = purchaseDoc([buyLine(), ...purchaseExtra]);
  const bill = billDoc(1, [project(buyLine(), 10, 3), ...billExtra]);
  return { ...docsOf({ purchase, bills: [bill], credits: [] }), outOfService: records };
}
const BUY_KEY = [DIV, lid(2)].join("/");

Deno.test("F12: a record lost on CFS's watch reports `out_of_service` (its units, billed 0) at its inbound booking's row, on the purchase and receipt views", () => {
  const sources = oosSources([payableRecord("mark_lost", 2)]);
  assertEquals(oosEntriesOf(computeDocumentDiffs(sources, { kind: "purchase", uid: PURCHASE }, DIFF_CTX)), {
    placed: { [BUY_KEY]: ["f2 i0"] },
    unplaced: [],
  });
  assertEquals(oosEntriesOf(computeDocumentDiffs(sources, { kind: "receipt", uid: PURCHASE }, DIFF_CTX)).placed, { [BUY_KEY]: ["f2 i0"] });
});

Deno.test("F12: a bill line charging the record's full count clears it", () => {
  const record = payableRecord("mark_lost", 2);
  const charge = lossLine({ quantity: 2, amount_cents: 20000, out_of_service: [{ uid: record.uid, quantity: 2 }] });
  const sources = oosSources([record], [charge], [project(charge, 11, 2)]);
  assertEquals(oosEntriesOf(computeDocumentDiffs(sources, { kind: "purchase", uid: PURCHASE }, DIFF_CTX)), { placed: {}, unplaced: [] });
});

Deno.test("F12: a unit RECEIVED damaged expects nothing billed (ruling 97); a bill line charging for it reports billed > expected 0", () => {
  const record = payableRecord("receive_flag", 1);
  assertEquals(oosEntriesOf(computeDocumentDiffs(oosSources([record]), { kind: "purchase", uid: PURCHASE }, DIFF_CTX)), { placed: {}, unplaced: [] });
  const charge = lossLine({ quantity: 1, amount_cents: 10000, out_of_service: [{ uid: record.uid, quantity: 1 }] });
  const sources = oosSources([record], [charge], [project(charge, 11, 1)]);
  assertEquals(oosEntriesOf(computeDocumentDiffs(sources, { kind: "purchase", uid: PURCHASE }, DIFF_CTX)).placed, { [BUY_KEY]: ["f0 i1"] });
});

Deno.test("F12: a record with no `bookings:` of THIS purchase is unplaced, never dropped; one naming no purchase or a cleaning reason is not compared", () => {
  const bare = payableRecord("mark_lost", 1, { query_by_sources: [`purchases:${PURCHASE}`] });
  const elsewhere = payableRecord("mark_lost", 1, {
    uid: movementId(SESSION, "mark_lost", "elsewhere"),
    query_by_sources: [`purchases:${PURCHASE}`, `bookings:testpurch20000000000:${lid(2)}:${DIV}`],
  });
  const otherPo = payableRecord("mark_lost", 1, { uid: movementId(SESSION, "mark_lost", "other"), query_by_sources: ["purchases:testpurch20000000000"] });
  const cleaning = payableRecord("mark_lost", 1, { uid: movementId(SESSION, "mark_cleaning", "c"), reason: "cleaning" });
  // A record naming ANOTHER purchase's inbound booking first is still placed by THIS one's.
  const both = payableRecord("mark_lost", 1, {
    uid: movementId(SESSION, "mark_lost", "both"),
    query_by_sources: [`purchases:${PURCHASE}`, `bookings:testpurch20000000000:${lid(2)}:${DIV}`, `bookings:${BUY_BOOKING}`],
  });
  const diff = computeDocumentDiffs(oosSources([bare, elsewhere, otherPo, cleaning, both]), { kind: "purchase", uid: PURCHASE }, DIFF_CTX);
  assertEquals(oosEntriesOf(diff), { placed: { [BUY_KEY]: ["f1 i0"] }, unplaced: ["f1 i0", "f1 i0"] });
});

Deno.test("F12 / D8: a record is placed at the row it NAMES; one caused on an order is placed by its settle's booking only when one row owns it", () => {
  // Caused here, but naming no row: unplaced, never the booking's first row.
  const rowless = payableRecord("mark_lost", 1, { path_source_item: null });
  assertEquals(oosEntriesOf(computeDocumentDiffs(oosSources([rowless]), { kind: "purchase", uid: PURCHASE }, DIFF_CTX)), { placed: {}, unplaced: ["f1 i0"] });
  // A customer's loss of a subrented unit, settled back here: its row is the ORDER's, so the
  // purchase side reads the settle's inbound booking, which one row owns.
  const settled = payableRecord("mark_lost", 1, {
    query_by_sources: [`orders:testorder10000000000`, `bookings:testorder10000000000:${lid(2)}:${DIV}`, `purchases:${PURCHASE}`, `bookings:${BUY_BOOKING}`],
    path_source_item: [DIV, lid(2)],
  });
  assertEquals(oosEntriesOf(computeDocumentDiffs(oosSources([settled]), { kind: "purchase", uid: PURCHASE }, DIFF_CTX)).placed, { [BUY_KEY]: ["f1 i0"] });
});

Deno.test("F12: the cause is read off the record's id — a legacy auto-id reads as CFS's watch, and a canceled record owes nothing", () => {
  const legacy = payableRecord("mark_lost", 1, { uid: "testoosLegacy0000000", reason: "damaged" });
  assertEquals(isReceivedDamagedRecord(legacy), false);
  assertEquals(isReceivedDamagedRecord(payableRecord("receive_flag", 1)), true);
  const purchase = purchaseDoc([buyLine()]);
  const bill = billDoc(1, [project(buyLine(), 10, 3)]);
  const [legacyInput, canceledInput] = purchaseOutOfServiceInputs(purchase, undefined, [legacy, payableRecord("mark_lost", 2, { status: "canceled" })], [bill]);
  assertEquals([legacyInput.fulfilled, legacyInput.rel], [1, BUY_KEY]);
  assertEquals(canceledInput.fulfilled, 0);
  // A void bill bills nothing.
  const record = payableRecord("mark_lost", 2);
  const charge = lossLine({ quantity: 2, amount_cents: 20000, out_of_service: [{ uid: record.uid, quantity: 2 }] });
  const voided = billDoc(2, [project(charge, 11, 2)], { status: "void" });
  assertEquals(purchaseOutOfServiceInputs(purchase, undefined, [record], [voided])[0].invoiced, 0);
  assertEquals(PAYABLE_OOS_REASONS, ["lost", "damaged"]);
});
