/**
 * Purchases (api-cloudrun#1210) — the cumulative share that prices receipts and
 * bill items, the status rule, and the three documents' refines. The item shape
 * (`type`-discriminated items with row identity and stored posting) is
 * api-cloudrun#1407.
 *
 * Every refine is asserted in pairs from one valid factory, mutating ONE field
 * per negative case, so a case cannot pass by failing for some other reason
 * (`core/CLAUDE.md` § *Making a field REQUIRED*).
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  buildSupplierSnapshot,
  emptyBookingBreakdown,
  type PurchaseSaleItem,
  COA_ASSET_CODES,
  CreatePurchaseBillInput,
  CreatePurchaseCreditInput,
  UpdatePurchaseBillInput,
  CreatePurchaseInput,
  type PurchaseServiceItem,
  PurchaseServiceItemSchema,
  derivePurchaseCreditSources,
  purchaseLineKeyOf,
  INVOICE_FIELD_CLASSES,
  PURCHASE_ITEM_TYPES,
  type PurchaseItem,
  PurchaseDestinationInput,
  PurchaseBillRowInput,
  PurchaseCreditItemInput,
  creditItemMemoCents,
  PurchaseItemInput,
  PurchaseRowInput,
  type PurchaseLandedCost,
  PurchaseBillSchema,
  PurchaseCreditSchema,
  PurchaseSchema,
  purchaseHireWindow,
  type PurchaseRentalItem,
  PurchaseRentalItemSchema,
  UpdatePurchaseInput,
  billingInCreditPool,
  CreateCreditNoteInput,
  INVOICE_STATUS_CONTRACTS,
  creditIsLive,
  deriveEndpointMirrors,
  type PurchaseRowInputType,
  type PurchaseSaleItemInputType,
} from "../src/schemas/mod.ts";
import { buildFirestoreColumns } from "../src/schemas/display-columns.ts";
import { classifySharedFields } from "../src/utils/shared-fields.ts";
import { deriveInvoiceStatus, invoiceFieldIsFrozen, invoiceIsFrozen, recomputeSettlementTotals } from "../src/utils/invoices.ts";
import { XERO_ASSET_ACCOUNTS } from "../src/utils/movements.ts";
import {
  allocateLandedCostCents,
  deriveQueryByItemTypes,
  expandPurchaseItems,
  isLandedCostFrozen,
  landedCostWeightCents,
  landedUnitsPriced,
  purchaseLineReceiptTargetCents,
  strandedLandedCents,
  type PurchaseExpansionComponent,
  type PurchaseExpansionProduct,
  deriveQueryByOrders,
  deriveQueryByProducts,
  remainingToBill,
  remainingToReceive,
  remainingToReturn,
  purchaseItemProduct,
} from "../src/utils/purchases.ts";
import { purchaseTotals } from "../src/utils/price-document.ts";
import { billProductLine, billProductLineInput, billServiceLine, purchaseDividerInput, purchaseLineInput } from "./helpers/lines.ts";
import { apportionCents } from "../src/utils/money.ts";
import { costedProductUid, lineProductUid } from "../src/utils/purchases.ts";
import { type FormulaDiscount, lineDiscountAtCents, lineMoneyAtCents, lineUnitsCents, statedLine } from "../src/utils/price-formulas.ts";

/**
 * The one line-money function's partition of a stated amount — what
 * `cumulativeShareCents` was until 6e-0b1 S3 folded it in (ruling 39). The sweeps
 * below now guard the one function on that domain.
 */
const share = (amount: number, quantity: number, before: number, after: number): number =>
  lineUnitsCents(statedLine(amount, quantity), before, after);

/** A stated flat line's net and discount record — what `flatPurchaseLineMoney` was until S3. */
function flatMoney(gross: number, quantity: number, discount: FormulaDiscount | null) {
  const line = { quantity, price: { rates: [], counts: [], discount, stated_cents: gross } };
  const amount_cents = lineMoneyAtCents(line, quantity);
  return { amount_cents, discount: discount === null ? null : { ...discount, amount_cents: lineDiscountAtCents(line, quantity) } };
}
import { mockTimestamp } from "./helpers/timestamp.ts";
import { asCreditRows, payableDocPrice, payablePrice, billDivider, purchaseDivider, purchasePair, payableLine, withPayableMoney } from "./helpers/payable.ts";

/** The tax class every payable test line is stamped with: exempt on this side, so it prices nothing. */
const TAX_CLASS = "TaxClassResale000000";

// ── the cumulative share ─────────────────────────────────────────────

/**
 * The exact half-up rounding of `num / den`, computed by quotient and REMAINDER
 * rather than by `roundDivHalfUp`'s `(2n + d) / 2d` — an oracle that shared the
 * implementation's decomposition could only ever agree with it.
 */
function halfUpByRemainder(num: bigint, den: bigint): bigint {
  const q = num / den;
  const r = num % den;
  return 2n * r >= den ? q + 1n : q;
}

/** Deterministic PRNG, so a failure names a reproducible draw. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random path 0 → quantity in positive steps: an item's receipts, or its bills. */
function randomPath(rand: () => number, quantity: number): number[] {
  const steps: number[] = [];
  let at = 0;
  while (at < quantity) {
    const step = 1 + Math.floor(rand() * Math.min(quantity - at, 1 + Math.floor(rand() * 40)));
    steps.push(step);
    at += step;
  }
  return steps;
}

const DRAWS = 200_000;

Deno.test("lineUnitsCents (a stated line): over 200k random lines and paths, partials sum EXACTLY, each within a cent of pro rata, and the cumulative equals exact half-up", () => {
  const rand = mulberry32(1210);
  let partials = 0;
  let failure: string | null = null;
  for (let draw = 0; draw < DRAWS; draw++) {
    // Up to $1M a line and 500 units — the width a real purchase line spans,
    // and a 1-unit line is drawn often enough to exercise the trivial path.
    const amount = Math.floor(rand() * 100_000_000);
    const quantity = 1 + Math.floor(rand() * (rand() < 0.5 ? 12 : 500));
    let before = 0;
    let sum = 0n;
    for (const step of randomPath(rand, quantity)) {
      const after = before + step;
      const part = BigInt(share(amount, quantity, before, after));
      // Exact pro rata of `step` units is amount·step/quantity; the partial is
      // the difference of two values each within ½ cent, so within 1 cent.
      const diff = part * BigInt(quantity) - BigInt(amount) * BigInt(step);
      const cum = BigInt(share(amount, quantity, 0, after));
      // Plain comparisons, not assertions, in the hot loop: an assertion call
      // per step was 3/4 of this test's runtime. The first failure is kept.
      if (failure === null) {
        if (diff >= BigInt(quantity) || -diff >= BigInt(quantity)) {
          failure = `draw ${draw}: ${part} too far from ${amount}×${step}/${quantity}`;
        } else if (part < 0n) {
          failure = `draw ${draw}: negative partial`;
        } else if (cum !== halfUpByRemainder(BigInt(amount) * BigInt(after), BigInt(quantity))) {
          // The cumulative value at `after` is the exact half-up of the rational.
          failure = `draw ${draw}: cumulative ${cum} at ${after}/${quantity} of ${amount}`;
        }
      }
      sum += part;
      before = after;
      partials++;
    }
    if (failure === null && sum !== BigInt(amount)) {
      failure = `draw ${draw}: partials of ${amount}/${quantity} sum to ${sum}`;
    }
  }
  assertEquals(failure, null);
  assert(partials > DRAWS, "the sweep exercised multi-step paths");
});

Deno.test("lineUnitsCents companion: rounding each PARTIAL instead does NOT sum to the line — the sweep above can fail", () => {
  // The form this replaces: price each receipt on its own. If it never
  // disagreed, the exact-sum assertion above would be guarding nothing.
  const rand = mulberry32(1210);
  let drifted = 0;
  for (let draw = 0; draw < 20_000; draw++) {
    const amount = Math.floor(rand() * 100_000_000);
    const quantity = 1 + Math.floor(rand() * 500);
    let sum = 0n;
    for (const step of randomPath(rand, quantity)) {
      sum += halfUpByRemainder(BigInt(amount) * BigInt(step), BigInt(quantity));
    }
    if (sum !== BigInt(amount)) drifted++;
  }
  assert(drifted > 1_000, `per-partial rounding drifted on only ${drifted} of 20,000 lines`);
  // The docblock's worked example, pinned.
  assertEquals([1, 1, 1].map(() => share(1000, 3, 0, 1)), [333, 333, 333]);
  assertEquals(
    [share(1000, 3, 0, 1), share(1000, 3, 1, 2), share(1000, 3, 2, 3)],
    [333, 334, 333],
  );
});

Deno.test("purchaseLineReceiptTargetCents: refuses a count a correct writer never sends (the guard cumulativeShareCents carried)", () => {
  const l = line({ quantity: 2, amount_cents: 100 });
  assertThrows(() => purchaseLineReceiptTargetCents(l, 3), RangeError);
  assertThrows(() => purchaseLineReceiptTargetCents(l, -1), RangeError);
  assertThrows(() => purchaseLineReceiptTargetCents(l, 0.5), RangeError);
  assertEquals(purchaseLineReceiptTargetCents(l, 0), 0);
  assertEquals(share(100, 2, 1, 1), 0);
});

// ── item fixtures ────────────────────────────────────────────────────

/** A deterministic item uid per index — row identity, never a product uid. */
const iuid = (n: number) => `9a1b2c3d-0000-4000-8000-${String(n).padStart(12, "0")}`;
/** A deterministic LINE uid per index, product-shaped: a payable catalog line's uid IS its product's (W4K). */
const lid = (n: number) => `testline${String(n).padStart(12, "0")}`;
const PRODUCT = "testprod100000000000";
/** The destination divider (and pair) every fixture line sits under (one-document-model Phase 3). */
const D = "9a1b2c3d-0000-4000-8000-0000000000d1";

const line = (over: Partial<PurchaseSaleItem> = {}): PurchaseSaleItem => {
  const uid = over.uid ?? lid(1);
  return payableLine("sale", {
    uid,
    name: "Walkie Talkie",
    quantity: 3,
    amount_cents: 140985,
    price: flatPrice,
    ledger_account: 1999,
    uid_tax_class: TAX_CLASS,
    landed_costs: [],
    ...over,
  }, D);
};

const HIRE = { start: "2026-10-18T09:00:00.000-05:00", end: "2026-10-25T17:00:00.000-05:00" };
const ORDER_1074 = "testorder1074000000a";

/** The formula snapshots a line carries (Phase 2 ruling 1). */
const FIXED = { uid: "FixedFormula00000000", name: "Fixed", basis: "flat" as const };
const WEEKLY = { uid: "VisionWeeklyFormula0", name: "Weekly while on", basis: "time" as const };
const MONTHLY = { uid: "VerizonMonthlyFormul", name: "Monthly unless suspended", basis: "time" as const };
// Money keys at 0: every builder restates them from its own amount (`withPayableMoney`).
const flatPrice = payablePrice(0, { formula: FIXED });
// A TIME-shaped price: refused by the schemas until one-document-model Phase 3,
// still read by the utils' time branches, which these fixtures keep covered.
const weeklyPrice = {
  ...payablePrice(0, { formula: WEEKLY }),
  rates: [{ rate_key: "month", amount_cents: 15750 }, { rate_key: "week", amount_cents: 4500 }],
};
// The same two prices as a BILL line carries them: no `replacement_cents`, which
// only a purchase line has (the strict document arm refuses it).
const flatDocPrice = payableDocPrice(0, { formula: FIXED });
const weeklyDocPrice = {
  ...payableDocPrice(0, { formula: WEEKLY }),
  rates: weeklyPrice.rates,
};

/** A FLAT subrent item of 10 steamers. Its custody is the movements', handed in beside it (C8). */
const hireLine = (over: Partial<PurchaseRentalItem> = {}): PurchaseRentalItem => {
  const uid = over.uid ?? lid(2);
  return payableLine("rental", {
    uid,
    name: "Steamer",
    quantity: 10,
    amount_cents: 50_000,
    price: flatPrice,
    ledger_account: 5100,
    uid_tax_class: TAX_CLASS,
    uid_orders: [ORDER_1074],
    ...over,
  }, D);
};

/** A TIME subrent — Vision's hotspots, "weekly while on". */
const timeHire = (over: Partial<PurchaseRentalItem> = {}): PurchaseRentalItem =>
  hireLine({ amount_cents: null, price: weeklyPrice, ...over });

/** A TIME charge — a Verizon device line, "monthly unless suspended". */
const carrierLine = (over: Partial<PurchaseServiceItem> = {}): PurchaseServiceItem => {
  const uid = over.uid ?? `custom-${lid(3)}`;
  return payableLine("service", {
    uid,
    name: "Hotspot (Unlimited)",
    quantity: 1,
    amount_cents: null,
    price: { ...payablePrice(0, { formula: MONTHLY }), rates: [{ rate_key: "month", amount_cents: 8000 }] },
    ledger_account: 5150,
    uid_tax_class: TAX_CLASS,
    ...over,
  }, D);
};

/** A FLAT charge — freight. */
const freight = (over: Partial<PurchaseServiceItem> = {}): PurchaseServiceItem => {
  const uid = over.uid ?? `custom-${lid(4)}`;
  return payableLine("service", {
    uid,
    name: "Freight",
    quantity: 1,
    amount_cents: 1_500,
    price: flatPrice,
    ledger_account: 5300,
    uid_tax_class: TAX_CLASS,
    ...over,
  }, D);
};

// ── status ───────────────────────────────────────────────────────────
//
// A purchase's status is custody-only since 7a (rulings 55, 56, 61): it reads
// the inbound bookings, not the lines. Its table is in
// tests/bookings-inbound.test.ts.

Deno.test("remainingToReceive / remainingToBill are each bounded by the quantity; remainingToReturn is received − returned", () => {
  const l = line({ quantity: 2 });
  assertEquals(remainingToReceive(l, { received: 1 }), 1);
  assertEquals(remainingToBill(l, 2), 0);
  assertEquals(remainingToBill(l, 1), 1);
  assertEquals(remainingToBill(l, 5), 0, "an over-billed line has nothing left, never a negative");
  assertEquals(remainingToReturn({ received: 7, returned: 3 }), 4);
});

// ── purchases ────────────────────────────────────────────────────────

const actor = { uid: "testuser100000000000" };
const SUPPLIER = { uid: "testsupp100000000000", name: "Baycom" };

/**
 * A purchase whose `items` are the given LINES under one destination divider
 * `D`, answered by one store pair — with the hire window when a subrent is
 * among them. `over.items` names the lines; `over.rows` replaces the whole
 * array (a test planting a bad row); `over.destinations` replaces the pairs.
 */
function purchase(over: Record<string, unknown> & { items?: PurchaseItem[]; rows?: unknown[] } = {}) {
  const { items = [line()], rows, ...rest } = over;
  const hasHire = items.some((i) => i.type === "rental");
  const destinations = [purchasePair(D, hasHire ? HIRE : null)];
  return {
    uid: "testpurch10000000000",
    number: 1,
    status: "active",
    counterparty: buildSupplierSnapshot(SUPPLIER),
    uid_store: "teststore10000000000",
    date: "2026-10-01T00:00:00.000-05:00",
    date_fs: mockTimestamp,
    subject: "",
    reference: "Q-1182",
    items: rows ?? [purchaseDivider(D), ...items],
    destinations,
    totals: flatTotals(140985),
    query_by_products: deriveQueryByProducts(items),
    query_by_orders: deriveQueryByOrders(items),
    query_by_item_types: deriveQueryByItemTypes(items),
    query_by_bills: [],
    bills: [],
    credits: [],
    query_by_credits: [],
    bookings_breakdown: emptyBookingBreakdown(),
    initiated_by: null,
    ...deriveEndpointMirrors(destinations),
    version: 0,
    created_by: actor,
    updated_by: actor,
    created_at: mockTimestamp,
    updated_at: mockTimestamp,
    ...rest,
  };
}

/** A purchase whose total and mirrors are DERIVED from `items` — for the arm tests. */
function withItems(items: PurchaseItem[], over: Record<string, unknown> = {}) {
  return purchase({
    items,
    totals: purchaseTotals([purchaseDivider(D), ...items]),
    query_by_products: deriveQueryByProducts(items),
    query_by_orders: deriveQueryByOrders(items),
    query_by_item_types: deriveQueryByItemTypes(items),
    status: "active",
    ...over,
  });
}

function issuePaths(schema: { safeParse: (v: unknown) => { success: boolean; error?: { issues: { path: PropertyKey[] }[] } } }, doc: unknown): string[] {
  const r = schema.safeParse(doc);
  return r.success ? [] : r.error!.issues.map((i) => i.path.join("."));
}

Deno.test("PurchaseSchema accepts a valid purchase", () => {
  assertEquals(issuePaths(PurchaseSchema, purchase()), []);
});

Deno.test("PurchaseSchema accepts every arm on ONE purchase — the kind is per item (D3)", () => {
  const items = [line(), hireLine(), freight()];
  assertEquals(issuePaths(PurchaseSchema, withItems(items)), []);
  assertEquals(deriveQueryByItemTypes(items), ["sale", "rental", "service"]);
});

Deno.test("PurchaseSchema: the retired custody buckets and line status are refused on a stored line (C8)", () => {
  for (const [key, value] of [["quantity_received", 0], ["status", "open"], ["expected_date", null]] as const) {
    assertEquals(issuePaths(PurchaseSchema, withItems([{ ...line(), [key]: value }])), ["items.1"], `buy with ${key}`);
  }
  // @ts-expect-error a retired key is the refused input under test
  assertEquals(issuePaths(PurchaseSchema, withItems([{ ...hireLine(), quantity_returned: 0 }])), ["items.1"]);
  const legacy: Record<string, unknown> = { ...purchase(), store: { uid: "teststore10000000000", name: "Main" } };
  delete legacy.uid_store;
  assertEquals(issuePaths(PurchaseSchema, legacy), ["uid_store", ""]);
});

Deno.test("PurchaseSchema: a line states no billed count — quantity_billed is deleted (ruling 42, beta G2)", () => {
  // What a line has billed is the fold over its bills and credits. The corpus was
  // purged in the G1 window, so the strict line arms refuse the key now.
  assertEquals(issuePaths(PurchaseSchema, withItems([line({ quantity: 2 })])), []);
  // @ts-expect-error a deleted key is the refused input under test
  assert(issuePaths(PurchaseSchema, withItems([{ ...line(), quantity_billed: 0 }])).length > 0, "a buy line refuses the deleted key");
  // @ts-expect-error a deleted key is the refused input under test
  assert(issuePaths(PurchaseSchema, withItems([{ ...freight(), quantity_billed: null }])).length > 0, "a charge line refuses it too");
});

Deno.test("PurchaseSchema: one product may sit on two items (D2), in two groups (W4K); row identity is the PATH", () => {
  const G = "9a1b2c3d-0000-4000-8000-0000000000a1";
  const two = [line(), line({ path: [D, G, lid(1)], quantity: 1, amount_cents: 100 })];
  assertEquals(deriveQueryByProducts(two), [lid(1)], "the mirror stays distinct");
  // A PATH named twice is refused, and so is a path that does not end in its
  // own uid. A uid may repeat under different parents (one-document-model Phase 3).
  assertEquals(issuePaths(PurchaseSchema, withItems([line(), line({ quantity: 1, amount_cents: 100 })])), ["items.2.path"]);
  assertEquals(issuePaths(PurchaseSchema, withItems([line({ path: [D, iuid(8)] })])), ["items.1.path"]);
  assertEquals(issuePaths(PurchaseSchema, withItems([line({ path: [] })])), ["items.1.path"]);
  const grouped = purchase({
    rows: [purchaseDivider(D), { uid: G, type: "group", name: "Spare", path: [D, G], description: "" }, ...two],
    totals: flatTotals(141085),
  });
  assertEquals(issuePaths(PurchaseSchema, grouped), [], "one uid under two parents is two rows");
});

// ── totals: the initiator's shape (one-document-model D5, ruling 62) ──
// Expected values are stated by hand: $1,409.85 + $15.00 freight + a $500 subrent
// of 10 at a $45 replacement each, and a weekly hire that commits nothing.

/** Totals for `subtotal` with no discount, as the payable side states them. */
const flatTotals = (subtotal: number, replacement = 0) => ({
  discount_amount_cents: 0,
  subtotal_cents: subtotal,
  subtotal_discounted_cents: subtotal,
  taxes: [],
  transaction_fees: [],
  total_cents: subtotal,
  replacement_total_cents: replacement,
});

Deno.test("PurchaseSchema: totals is the Σ of the lines' stored money, and required (D5 beta D)", () => {
  const items = [line(), freight(), hireLine({ price: { ...flatPrice, replacement_cents: 4500 } }), timeHire({ path: [D, lid(9)], uid: lid(9) })];
  const total = 140985 + 1_500 + 50_000;
  const base = withItems(items, { totals: flatTotals(total, 45_000) });
  assertEquals(issuePaths(PurchaseSchema, base), []);
  // A time line prices to 0: it commits nothing until its bills price its windows.
  assertEquals(base.totals.total_cents, total);
  const { totals: _t, ...absent } = base;
  assertEquals(issuePaths(PurchaseSchema, absent), ["totals"], "required since beta D: the backfill stated it everywhere");
  // Each figure is refused alone, at its own key.
  for (
    const [key, value] of [
      ["subtotal_cents", total + 1],
      ["subtotal_discounted_cents", total - 1],
      ["discount_amount_cents", 1],
      ["total_cents", total + 1],
      ["replacement_total_cents", 0],
    ] as const
  ) {
    assertEquals(issuePaths(PurchaseSchema, { ...base, totals: { ...flatTotals(total, 45_000), [key]: value } }), [`totals.${key}`], key);
  }
  const tax = { uid: "testtax1000000000000", name: "Sales Tax", rate: 10, type: "percent" as const, amount_cents: 1 };
  assertEquals(issuePaths(PurchaseSchema, { ...base, totals: { ...flatTotals(total, 45_000), taxes: [tax] } }), ["totals.taxes"]);
  assertEquals(issuePaths(PurchaseSchema, { ...base, totals: { ...flatTotals(total, 45_000), transaction_fees: [tax] } }), [
    "totals.transaction_fees",
  ]);
  // The node is strict: the bill's settlement keys are not the initiator's.
  assertEquals(issuePaths(PurchaseSchema, { ...base, totals: { ...flatTotals(total, 45_000), amount_due_cents: 0 } }), ["totals"]);
});

Deno.test("PurchaseSchema: the old top-level total_cents is gone, so a stored one is refused (D5 beta E)", () => {
  const base = withItems([line(), freight()]);
  assertEquals(issuePaths(PurchaseSchema, base), []);
  // Even agreeing with totals: the purge emptied it everywhere, and the object is strict.
  assertEquals(issuePaths(PurchaseSchema, { ...base, total_cents: 140985 + 1_500 }), [""]);
});

Deno.test("PurchaseSchema: the status is the inbound bookings', so the document refines none of it (7a, ruling 55)", () => {
  // It used to be refined against the line buckets. It reads another collection
  // now, so a stored `complete` beside unreceived lines parses, as an order's
  // does beside committed bookings; deriveInitiatorStatus is the authority.
  assertEquals(issuePaths(PurchaseSchema, purchase({ status: "complete" })), []);
  // Ruling 228: the initiator vocabulary, so a draft and an RFQ are purchases too.
  assertEquals(issuePaths(PurchaseSchema, purchase({ status: "draft" })), []);
  assertEquals(issuePaths(PurchaseSchema, purchase({ status: "quoted" })), []);
  assertEquals(issuePaths(PurchaseSchema, purchase({ status: "reserved" })), ["status"]);
});

Deno.test("PurchaseSchema: a purchase orders at least one item", () => {
  assertEquals(issuePaths(PurchaseSchema, purchase({ items: [], totals: flatTotals(0) })), ["items"]);
  assertEquals(issuePaths(PurchaseSchema, purchase({ rows: [], totals: flatTotals(0) })).includes("items"), true);
});

Deno.test("PurchaseSchema: every line sits under a destination divider its pair answers (one-document-model Phase 3)", () => {
  // Leads with the divider.
  assertEquals(issuePaths(PurchaseSchema, purchase({ rows: [line(), purchaseDivider(D)] })), ["items.0.type"]);
  // A divider no pair answers, and a pair no divider names.
  assertEquals(issuePaths(PurchaseSchema, purchase({ destinations: [] })).length > 0, true);
  const P2 = "9a1b2c3d-0000-4000-8000-0000000000d2";
  assertEquals(issuePaths(PurchaseSchema, purchase({ destinations: [purchasePair(D), purchasePair(P2)] })).length > 0, true);
});

Deno.test("PurchaseSchema: ledger_account is constrained per arm (D4)", () => {
  // buy → an inventory asset account. A subrent's Direct Costs rule reads the
  // account's type, so it is `accountRefusal`'s; charge → any.
  assertEquals(issuePaths(PurchaseSchema, withItems([line({ ledger_account: 1400 })])), []);
  assertEquals(issuePaths(PurchaseSchema, withItems([line({ ledger_account: 5100 })])), ["items.1.ledger_account"]);
  assertEquals(issuePaths(PurchaseSchema, withItems([hireLine({ ledger_account: 1999 })])), []);
  assertEquals(issuePaths(PurchaseSchema, withItems([freight({ ledger_account: 6100 })])), []);
});

Deno.test("COA_ASSET_CODES names exactly XERO_ASSET_ACCOUNTS' codes", () => {
  assertEquals([...COA_ASSET_CODES].sort(), Object.values(XERO_ASSET_ACCOUNTS).sort());
});

Deno.test("PurchaseSchema: each arm carries exactly its own members — a buy cannot hold a hire, a subrent cannot hold landed costs", () => {
  for (const [key, value] of [["dates", HIRE], ["uid_orders", []]] as const) {
    assertEquals(issuePaths(PurchaseSchema, withItems([{ ...line(), [key]: value }])), ["items.1"], `buy with ${key}`);
  }
  // @ts-expect-error a key the arm does not declare is the input under test
  assertEquals(issuePaths(PurchaseSchema, withItems([{ ...hireLine(), landed_costs: [] }])), ["items.1"]);
  // The hire window and `auto_link` are retired from the line (one-document-model Phase 3).
  for (const [key, value] of [["dates", HIRE], ["auto_link", false]] as const) {
    assertEquals(issuePaths(PurchaseSchema, withItems([{ ...hireLine(), [key]: value }])), ["items.1"], `subrent with ${key}`);
  }
  for (const key of ["uid_orders", "price"] as const) {
    const without: Record<string, unknown> = { ...hireLine() };
    delete without[key];
    assertEquals(issuePaths(PurchaseSchema, withItems([hireLine()], { items: [without] })).includes(`items.1.${key}`), true, `subrent without ${key}`);
  }
  const noLanded: Record<string, unknown> = { ...line() };
  delete noLanded.landed_costs;
  // @ts-expect-error a line missing a required key is the input under test
  assertEquals(issuePaths(PurchaseSchema, purchase({ items: [noLanded] })), ["items.1.landed_costs"]);
});

Deno.test("PurchaseSchema: a hire may not end before it starts", () => {
  // The hire window is the PAIR's (one-document-model Phase 3), and its supply end is `collection_end`.
  const pair = purchasePair(D, HIRE);
  const reversed = { ...pair, dates: { ...pair.dates, delivery_start: HIRE.end, collection_end: HIRE.start } };
  assertEquals(
    issuePaths(PurchaseSchema, withItems([hireLine()], { destinations: [reversed] })),
    ["destinations.0.dates.collection_end"],
  );
});

Deno.test("PurchaseSchema: a STANDING subrent's pair has collection_end null (D8)", () => {
  assertEquals(issuePaths(PurchaseSchema, withItems([hireLine()], { destinations: [purchasePair(D, { start: HIRE.start, end: null })] })), []);
  assertEquals(purchaseHireWindow({ destinations: [purchasePair(D, { start: HIRE.start, end: null })] }, hireLine()), { start: HIRE.start, end: null });
  assertEquals(purchaseHireWindow({ destinations: [purchasePair(D)] }, line()), null, "a store pair states no window");
});

Deno.test("PurchaseSchema: a flat line states an amount; a STATED one may keep its rates (ruling 1, core#154)", () => {
  // Each negative case breaks ONE half of the rule.
  assertEquals(issuePaths(PurchaseSchema, withItems([hireLine({ amount_cents: null })])), ["items.1.amount_cents"]);
  // Planted AFTER the builder, which restates the gross from the amount.
  assertEquals(issuePaths(PurchaseSchema, withItems([{ ...hireLine(), price: { ...hireLine().price, stated_cents: null } }])), [
    "items.1.price.rates",
  ], "a flat line stating neither its gross nor its rates is refused");
  // core#154 (owner 2026-12-09, aligned to the receivable rule): a stated line
  // keeps its formula's rates for the record, and its gross still prices it.
  assertEquals(issuePaths(PurchaseSchema, withItems([hireLine({ price: { ...flatPrice, rates: weeklyPrice.rates } })])), []);
});

Deno.test("PurchaseSchema: a TIME line commits nothing — no amount, zero money; it carries its rates (Phase 3)", () => {
  for (const item of [timeHire(), carrierLine()]) {
    assertEquals(issuePaths(PurchaseSchema, withItems([item])), [], `${item.type} on a time formula`);
  }
  // A BUY is never time-priced: its arm requires an amount, which a time line refuses.
  const timeBuy = issuePaths(PurchaseSchema, withItems([line({ price: weeklyPrice })]));
  assertEquals(timeBuy.includes("items.1.amount_cents"), true, timeBuy.join(", "));
  // Each half of the rule alone.
  assertEquals(issuePaths(PurchaseSchema, withItems([timeHire({ price: { ...weeklyPrice, rates: [] } })])), ["items.1.price.rates"]);
  assertEquals(
    // Planted AFTER the builder, which restates money from the amount.
    issuePaths(PurchaseSchema, withItems([{ ...timeHire(), price: { ...timeHire().price, subtotal_discounted_cents: 1 } }])),
    ["items.1.price.subtotal_discounted_cents"],
  );
});

Deno.test("PurchaseSchema: a line's price money is what its stated amount gives — each identity alone", () => {
  const discounted = hireLine({ amount_cents: 45_000, price: { ...flatPrice, discount: { rate: 10, type: "percent", amount_cents: 5_000 } } });
  assertEquals(discounted.price.subtotal_cents, 50_000, "the fixture is the rule: gross = net + discount");
  // totals derived from the planted lines, so each refusal is the line's alone.
  const total = {};
  assertEquals(issuePaths(PurchaseSchema, withItems([discounted], total)), []);
  const off = (price: Partial<typeof discounted.price>) => withItems([{ ...discounted, price: { ...discounted.price, ...price } }], total);
  assertEquals(issuePaths(PurchaseSchema, off({ subtotal_discounted_cents: 45_001 })), ["items.1.price.subtotal_discounted_cents"]);
  assertEquals(issuePaths(PurchaseSchema, off({ subtotal_cents: 45_000 })), ["items.1.price.subtotal_cents"]);
  assertEquals(issuePaths(PurchaseSchema, off({ total_cents: 45_001 })), ["items.1.price.total_cents"]);
  const { total_cents: _t, ...missing } = discounted.price;
  // @ts-expect-error a price missing its total is the refused input under test
  assertEquals(issuePaths(PurchaseSchema, withItems([{ ...discounted, price: missing }], total)), [
    "items.1.price.total_cents",
  ]);
});

Deno.test("PurchaseSchema: a buy states its `price` — required since beta B, after the Phase 5 backfill", () => {
  assertEquals(issuePaths(PurchaseSchema, withItems([line()])), []);
  const { price: _p, ...bare } = line();
  assertEquals(issuePaths(PurchaseSchema, withItems([line()], { items: [bare] })), ["items.1.price"]);
});

Deno.test("PurchaseSchema: a supplier discount sits beside the NET amount (ruling 7)", () => {
  const discounted = hireLine({ amount_cents: 45_000, price: { ...flatPrice, discount: { rate: 10, type: "percent", amount_cents: 5_000 } } });
  assertEquals(issuePaths(PurchaseSchema, withItems([discounted])), []);
  assertEquals(withItems([discounted]).totals.total_cents, 45_000, "the committed amount is the net");
});

Deno.test("PurchaseSchema: the retired arms and keys are refused — a hard cutover (ruling 5)", () => {
  const { amount_cents: _a, price: _p, ...bare } = hireLine();
  assertEquals(
    issuePaths(PurchaseSchema, withItems([hireLine()], { items: [{ ...bare, billing: { basis: "fixed", amount_cents: 50_000 } }] })).includes(
      "items.1",
    ),
    true,
  );
  // Built by hand: the mirror derivations THROW on an unknown arm, by design.
  const doc = { ...withItems([freight()]), items: [purchaseDivider(D), { ...freight(), type: "direct" }] };
  assertEquals(issuePaths(PurchaseSchema, doc).includes("items.1.type"), true);
});

Deno.test("the price snapshot is reached by the column walker", () => {
  const columns = new Map(buildFirestoreColumns(PurchaseSchema).map((c) => [c.key, c.label]));
  assertEquals(columns.get("items.price.price_formula.name"), "Item Formula");
  assertEquals(columns.has("items.dates.end"), false, "the hire window is the pair's, not the line's");
  assertEquals(columns.get("items.type"), "Item Type");
});

Deno.test("PurchaseSchema: all three mirrors and `query_by_bills` are required, and each mirror must be exact", () => {
  assertEquals(issuePaths(PurchaseSchema, purchase()), []);
  // `bills`, `credits` and `query_by_credits` since the 6e-0a backfill (ruling 32).
  for (const key of ["query_by_products", "query_by_orders", "query_by_item_types", "query_by_bills", "bills", "credits", "query_by_credits"]) {
    const doc: Record<string, unknown> = purchase();
    delete doc[key];
    assertEquals(issuePaths(PurchaseSchema, doc), [key]);
  }
  assertEquals(issuePaths(PurchaseSchema, purchase({ query_by_products: [] })), ["query_by_products"]);
  assertEquals(issuePaths(PurchaseSchema, purchase({ query_by_products: ["testprod200000000000"] })), ["query_by_products"]);
  assertEquals(issuePaths(PurchaseSchema, withItems([hireLine()], { query_by_orders: [] })), ["query_by_orders"]);
  assertEquals(issuePaths(PurchaseSchema, purchase({ query_by_orders: [ORDER_1074] })), ["query_by_orders"]);
  assertEquals(issuePaths(PurchaseSchema, purchase({ query_by_item_types: ["rental"] })), ["query_by_item_types"]);
  // The retired document kind is refused outright.
  assertEquals(issuePaths(PurchaseSchema, purchase({ kind: "buy" })), [""]);
});

Deno.test("uid_units and query_by_units are retired: a purchase line names no units (rulings 73, 79)", () => {
  // The stored arms are strict: a carried key, even an empty one, is refused outright.
  assertEquals(issuePaths(PurchaseRentalItemSchema, hireLine()), [], "control");
  assertEquals(issuePaths(PurchaseRentalItemSchema, { ...hireLine(), uid_units: [] }), [""], "a subrent carries no unit list");
  assertEquals(issuePaths(PurchaseServiceItemSchema, { ...freight(), uid_units: ["unit-7"] }), [""]);
  assertEquals(issuePaths(PurchaseServiceItemSchema, { ...carrierLine(), uid_units: [] }), [""], "even an empty list");
  const items: PurchaseItem[] = [line(), hireLine(), freight()];
  assertEquals(issuePaths(PurchaseSchema, withItems(items)), [], "control");
  assertEquals(issuePaths(PurchaseSchema, withItems(items, { query_by_units: [] })), [""], "the mirror is gone");
});

Deno.test("PurchaseItemInput: a line input naming units is REFUSED, never stripped (rulings 73, 79)", () => {
  const charge = purchaseLineInput("service", { ...lineHead(3), name: "Freight", ledger_account: 5300 });
  assertEquals(issuePaths(PurchaseItemInput, charge), [], "control");
  assertEquals(issuePaths(PurchaseItemInput, { ...charge, uid_units: ["unit-7"] }), ["uid_units"]);
  assertEquals(issuePaths(PurchaseItemInput, { ...charge, uid_units: [] }), ["uid_units"], "even an empty list");
  const sub = purchaseLineInput("rental", { ...keyedHead(2), quantity: 10 });
  assertEquals(issuePaths(PurchaseItemInput, sub), [], "control");
  assertEquals(issuePaths(PurchaseItemInput, { ...sub, uid_units: ["unit-7"] }), ["uid_units"], "a subrent names its units on the receipt");
  assertEquals(issuePaths(PurchaseItemInput, { ...sub, uid_units: [] }), ["uid_units"], "even an empty list");
});

Deno.test("deriveQueryByProducts leaves a charge out, catalog-keyed or not; deriveQueryByOrders reads subrent items only", () => {
  // A catalog SERVICE product names the charge; a charge orders nothing.
  assertEquals(deriveQueryByProducts([freight({ uid: "testprod900000000000", path: [D, "testprod900000000000"] })]), []);
  assertEquals(deriveQueryByProducts([carrierLine()]), [], "a carrier line orders nothing");
  assertEquals(
    deriveQueryByOrders([hireLine({ uid_orders: ["a", "b"] }), hireLine({ uid: lid(7), uid_orders: ["b", "c"] }), line()]),
    ["a", "b", "c"],
  );
});

Deno.test("the item-type switches are exhaustive over PURCHASE_ITEM_TYPES", () => {
  // The compile-time half is the `never` default in each switch; this is the
  // runtime half — every member reaches a branch rather than the throw.
  const one: Record<string, PurchaseItem> = {
    sale: line(),
    rental: hireLine(),
    service: freight(),
    replacement: { ...freight(), type: "replacement", out_of_service: [{ uid: "testoos1000000000000", quantity: freight().quantity }] },
  };
  assertEquals(Object.keys(one).sort(), [...PURCHASE_ITEM_TYPES].sort());
  for (const type of PURCHASE_ITEM_TYPES) {
    purchaseItemProduct(one[type]);
  }
  // @ts-expect-error an unknown item type is the input under test
  assertThrows(() => purchaseItemProduct({ ...line(), type: "lease" }));
});

// ── item inputs ──────────────────────────────────────────────────────

const SESSION = "0199a1f2-3b4c-7d8e-9f01-234567890abc";
const PAIR_A = iuid(901);
const PAIR_B = iuid(902);
const GROUP = iuid(903);
const destRow = (uid = PAIR_A) => purchaseDividerInput("destination", { uid, path: [uid] });
const groupRow = (uid: string, path: string[], name: string) => purchaseDividerInput("group", { uid, path, name });
const lineHead = (n: number, pair = PAIR_A) => ({ uid: iuid(n), path: [pair, iuid(n)] });
/** The n-th product's uid. */
const pid = (n: number) => `testprod${String(n).padStart(12, "0")}`;
/** A catalog line's head, keyed by its product (W4K): the uid and the path leaf ARE the product (7a). */
const keyedHead = (n: number, pair = PAIR_A) => ({ uid: pid(n), path: [pair, pid(n)] });
const buyInput = purchaseLineInput("sale", { ...keyedHead(1), quantity: 1, price: { stated_cents: 100 } });
const nullDates = { delivery_start: null, delivery_end: null, collection_start: null, collection_end: null, charge_windows: null };
/** A hire in the order's shape (api-cloudrun#1469): possession to `collection_start`, `collection_end` following it. */
const hireDates = {
  ...nullDates,
  delivery_start: HIRE.start,
  delivery_end: HIRE.start,
  collection_start: HIRE.end,
  collection_end: HIRE.end,
  charge_windows: [{ start: HIRE.start, end: HIRE.end }],
};
/** The retired hire shape: `delivery_start` → `collection_end`, the rest null. */
const oldHireDates = { ...nullDates, delivery_start: HIRE.start, collection_end: HIRE.end };
const endpoint = { uid: null };
const pairInput = (over: Record<string, unknown> = {}) => ({ uid: PAIR_A, dates: nullDates, delivery: endpoint, collection: null, ...over });
const createInput = (over: Record<string, unknown> = {}) => ({
  counterparty: { uid: SUPPLIER.uid },
  status: "committed",
  uid_store: "teststore10000000000",
  date: "2026-10-01T00:00:00.000-05:00",
  items: [destRow(), buyInput],
  destinations: [pairInput()],
  uuid_session: SESSION,
  ...over,
});

Deno.test("CreatePurchaseInput: rows of every arm, the same product in two groups, and no kind", () => {
  const items = [
    destRow(),
    buyInput,
    { ...buyInput, ...keyedHead(3), quantity: 2 },
    purchaseLineInput("rental", { ...keyedHead(4), quantity: 10, price: { stated_cents: 50_000 } }),
    purchaseLineInput("rental", {
      ...keyedHead(5),
      quantity: 2,
      price: { price_formula: WEEKLY, rates: weeklyPrice.rates, stated_cents: null },
    }),
    purchaseLineInput("service", {
      ...lineHead(5),
      name: "Hotspot line",
      ledger_account: 5150,
      price: { price_formula: MONTHLY, rates: [{ rate_key: "month", amount_cents: 8000 }], stated_cents: null },
    }),
    purchaseLineInput("service", {
      ...lineHead(6),
      name: "Freight",
      ledger_account: 5300,
      price: { stated_cents: 1_500, discount: { rate: 10, type: "percent" } },
    }),
    // The same product again, in its own group: one product per group (W4K).
    groupRow(GROUP, [PAIR_A, GROUP], "Second"),
    { ...buyInput, path: [PAIR_A, GROUP, pid(1)], quantity: 2 },
  ];
  assertEquals(issuePaths(CreatePurchaseInput, createInput({ items })), []);
});

Deno.test("purchase input: two pairs on one window and a group, parsed through the barrel", () => {
  const items = [
    destRow(PAIR_A),
    groupRow(GROUP, [PAIR_A, GROUP], "Camera"),
    { ...buyInput, path: [PAIR_A, GROUP, pid(1)] },
    destRow(PAIR_B),
    purchaseLineInput("rental", { ...keyedHead(2, PAIR_B), quantity: 1 }),
  ];
  const destinations = [pairInput({ dates: hireDates }), pairInput({ uid: PAIR_B, dates: hireDates, delivery: { uid: "testdest100000000000" } })];
  const parsed = CreatePurchaseInput.safeParse(createInput({ items, destinations }));
  assert(parsed.success, JSON.stringify(!parsed.success && parsed.error.issues));
  assertEquals(parsed.data.items.map((r) => r.type), ["destination", "group", "sale", "destination", "rental"]);
  assertEquals(parsed.data.destinations.map((d) => d.uid), [PAIR_A, PAIR_B]);
  assertEquals(issuePaths(UpdatePurchaseInput, { version: 0, items, destinations }), []);
});

Deno.test("purchase input: a create states a plan status, an update may move one (ruling 228, the order's rule)", () => {
  for (const status of ["draft", "quoted", "committed"]) {
    assertEquals(issuePaths(CreatePurchaseInput, createInput({ status })), [], status);
  }
  // Custody statuses are read off the bookings, and canceled has nothing to cancel.
  for (const status of ["active", "complete", "canceled"]) {
    assertEquals(issuePaths(CreatePurchaseInput, createInput({ status })), ["status"], status);
  }
  const { status: _omitted, ...noStatus } = createInput();
  assertEquals(issuePaths(CreatePurchaseInput, noStatus), ["status"]);
  // The update input takes any status; isValidInitiatorStatusTransition gates the move server-side.
  assertEquals(issuePaths(UpdatePurchaseInput, { version: 0, status: "quoted" }), []);
  assertEquals(issuePaths(UpdatePurchaseInput, { version: 0, status: "reserved" }), ["status"]);
});

Deno.test("purchase input: the whole-array rules, one defect at a time", () => {
  // A row is named by its PATH once per write (W4K: a uid is a product's and repeats across groups).
  const twice = [destRow(), buyInput, buyInput];
  assertEquals(issuePaths(CreatePurchaseInput, createInput({ items: twice })), ["items.2.path"]);
  assertEquals(issuePaths(UpdatePurchaseInput, { version: 0, items: twice }), ["items.2.path"]);
  // A divider's path counts as well as a line's.
  assertEquals(issuePaths(CreatePurchaseInput, createInput({ items: [destRow(), destRow(), buyInput] })), ["items.1.path"]);
  // One product under two pairs is two rows, not a repeat.
  const twoPairs = [destRow(), buyInput, destRow(PAIR_B), { ...buyInput, ...keyedHead(1, PAIR_B) }];
  assertEquals(issuePaths(UpdatePurchaseInput, { version: 0, items: twoPairs }), []);
  // A line ahead of any divider is refused, and that is what refuses an old flat body.
  assertEquals(issuePaths(CreatePurchaseInput, createInput({ items: [buyInput] })), ["items.0.type"]);
  assertEquals(issuePaths(UpdatePurchaseInput, { version: 0, items: [buyInput, destRow()] }), ["items.0.type"]);
  // A divider-only body would otherwise fail at write as a 500.
  assertEquals(issuePaths(CreatePurchaseInput, createInput({ items: [destRow()] })), ["items"]);
  assertEquals(issuePaths(UpdatePurchaseInput, { version: 0, items: [destRow()] }), ["items"]);
  // `destinations` is required on a create, may not be empty, and is optional on an amend.
  const { destinations: _omitted, ...noPairs } = createInput();
  assertEquals(issuePaths(CreatePurchaseInput, noPairs), ["destinations"]);
  assertEquals(issuePaths(CreatePurchaseInput, createInput({ destinations: [] })), ["destinations"]);
  assertEquals(issuePaths(UpdatePurchaseInput, { version: 0, items: [destRow(), buyInput] }), []);
  assertEquals(issuePaths(UpdatePurchaseInput, { version: 0, destinations: [pairInput()] }), []);
});

Deno.test("purchase row input: a line and a divider each require their identity", () => {
  const { uid: _u, ...noUid } = buyInput;
  const { path: _p, ...noPath } = buyInput;
  assertEquals(issuePaths(PurchaseRowInput, noUid), ["uid"]);
  assertEquals(issuePaths(PurchaseRowInput, noPath), ["path"]);
  assertEquals(issuePaths(PurchaseRowInput, { ...destRow(), uid: "testfirestoreid00000" }), ["uid"]);
  assertEquals(issuePaths(PurchaseRowInput, groupRow(GROUP, [], "Camera")), ["path"]);
  assertEquals(issuePaths(PurchaseRowInput, groupRow(GROUP, [GROUP], "")), ["name"]);
  assertEquals(issuePaths(PurchaseRowInput, groupRow(GROUP, [GROUP], "x".repeat(101))), ["name"]);
  assertEquals(issuePaths(PurchaseRowInput, { ...destRow(), name: "x".repeat(201) }), ["name"]);
  // Stripping, as the bill's dividers are: a stray key is dropped, never refused.
  const parsed = PurchaseRowInput.safeParse({ ...destRow(), quantity: 3 });
  assert(parsed.success);
  assertEquals("quantity" in parsed.data, false);
});

Deno.test("purchase row input: a stale line `dates` strips, so only the rest of the body refuses an old client", () => {
  const stale = { ...purchaseLineInput("rental", { ...keyedHead(2), quantity: 1 }), dates: HIRE };
  const parsed = PurchaseRowInput.safeParse(stale);
  assert(parsed.success);
  assertEquals("dates" in parsed.data, false);
  const { path: _p, uid: _u, ...oldBody } = stale;
  assertEquals(issuePaths(UpdatePurchaseInput, { version: 0, items: [oldBody] }).sort(), ["items.0.path", "items.0.uid"]);
});

Deno.test("PurchaseDestinationInput: a hire states both collection bounds or neither, its end after its start", () => {
  assertEquals(issuePaths(PurchaseDestinationInput, pairInput({ dates: hireDates })), []);
  // A standing hire states neither a collection start nor an end, and is legal.
  const standing = { ...hireDates, collection_start: null, collection_end: null, charge_windows: null };
  assertEquals(issuePaths(PurchaseDestinationInput, pairInput({ dates: standing })), []);
  assertEquals(
    issuePaths(PurchaseDestinationInput, pairInput({ dates: { ...hireDates, collection_end: null } })),
    ["dates.collection_end"],
  );
  // The retired hire shape is refused, not translated (api-cloudrun#1469).
  assertEquals(issuePaths(PurchaseDestinationInput, pairInput({ dates: oldHireDates })), ["dates.collection_start"]);
  assertEquals(
    issuePaths(PurchaseDestinationInput, pairInput({ dates: { ...nullDates, delivery_start: HIRE.end, collection_start: HIRE.start, collection_end: HIRE.start } })),
    ["dates.collection_end"],
  );
  assertEquals(
    issuePaths(PurchaseDestinationInput, pairInput({ dates: { ...nullDates, collection_start: HIRE.end, collection_end: HIRE.start } })),
    ["dates.collection_end"],
  );
  const { uid: _u, ...noUid } = pairInput();
  assertEquals(issuePaths(PurchaseDestinationInput, noUid), ["uid"]);
  const { delivery: _d, ...noDelivery } = pairInput();
  assertEquals(issuePaths(PurchaseDestinationInput, noDelivery), ["delivery"]);
  const { collection: _c, ...noCollection } = pairInput();
  assertEquals(issuePaths(PurchaseDestinationInput, noCollection), ["collection"]);
});

Deno.test("PurchaseItemInput: each arm's own requirements, one field at a time", () => {
  const sub = purchaseLineInput("rental", { ...keyedHead(2), quantity: 10 });
  const charge = purchaseLineInput("service", { ...lineHead(3), name: "Freight", ledger_account: 5300 });
  assertEquals(issuePaths(PurchaseItemInput, sub), []);
  assertEquals(issuePaths(PurchaseItemInput, { ...sub, ledger_account: 0 }), ["ledger_account"]);
  // A charge's name and account are the operator's, and both are REQUIRED (ruling
  // 204 S15: "default to the catalog" is the client pre-filling it, never a server
  // fill). A null is a kit header's and a charge is never one.
  assertEquals(issuePaths(PurchaseItemInput, charge), []);
  const { ledger_account: _account, ...noAccount } = charge;
  assertEquals(issuePaths(PurchaseItemInput, noAccount), ["ledger_account"]);
  assertEquals(issuePaths(PurchaseItemInput, { ...charge, ledger_account: null }), ["ledger_account"]);
  const { name: _name, ...noName } = charge;
  assertEquals(issuePaths(PurchaseItemInput, noName), ["name"]);
  assertEquals(issuePaths(PurchaseItemInput, { ...sub, price: { ...sub.price, discount: { rate: 101, type: "percent" } } }), ["price.discount.rate"]);
  assertEquals(issuePaths(PurchaseItemInput, { ...buyInput, ledger_account: 5100 }), ["ledger_account"]);
  // Non-strict: an extra key strips rather than 400s (core/CLAUDE.md § Document vs input).
  const parsed = PurchaseItemInput.safeParse({ ...buyInput, quantity_received: 3 });
  assert(parsed.success);
  assertEquals("quantity_received" in parsed.data, false);
});

// ── bills ────────────────────────────────────────────────────────────

const XERO_ID = "384eb64a-0000-4000-8000-000000000000";

/** The purchase every fixture bill and credit bills, and its `purchase` divider. */
const P = "testpurch10000000000";
const scope = { uid: P, type: "purchase", name: "PO-1", path: [P], description: "" };
/** The purchase's destination divider as it sits on a bill: `[P, D]`. */
const docDivider = billDivider(D, [P, D]);
/** A bill's or credit's pair for `D`, scoped to the purchase. */
const docPair = { uid_source: P, ...purchasePair(D) };

/**
 * A bill product item billing PO item `iuid(1)` — AT its path under the
 * purchase divider, with its uid (one-document-model Phase 3).
 */
const billItem = (over: { uid?: string; [key: string]: unknown } = {}) => {
  const uid = over.uid ?? lid(1);
  return withPayableMoney({
    ...billProductLine({
      type: "sale",
      uid,
      path: [P, D, uid],
      description: "",
      zero_priced: null,
      name: "Walkie Talkie",
      quantity: 3,
      amount_cents: 140985,
      price: payableDocPrice(0),
      ledger_account: 1999,
      uid_tracking_category: null,
      uid_tax_class: TAX_CLASS,
    }),
    ...over,
  });
};

/** A bill charge item — document-only: at a path the purchase does not carry. */
const billDirect = (over: { uid?: string; [key: string]: unknown } = {}) => {
  const uid = over.uid ?? `custom-${lid(201)}`;
  return withPayableMoney({
    ...billServiceLine({
      uid,
      path: [P, D, uid],
      description: "",
      zero_priced: null,
      name: "Freight",
      quantity: 1,
      amount_cents: 1500,
      ledger_account: 5100,
      uid_tracking_category: null,
      uid_tax_class: TAX_CLASS,
      price: payableDocPrice(0),
    }),
    ...over,
  });
};

/**
 * A bill whose `items` are the given LINES under the purchase and destination
 * dividers; `over.rows` replaces the whole array.
 */
/** The invoice's breakdown keys a bill's totals carry (ruling 105); their values are not refined. */
const BILL_BREAKDOWN = { subtotal_cents: 0, subtotal_discounted_cents: 0, discount_amount_cents: 0, taxes: [], transaction_fees: [] };
const BILL_SETTLED = { total_cents: 140985, amount_paid_cents: 0, amount_credited_cents: 0, amount_void_cents: 0, amount_due_cents: 140985 };

function bill(over: Record<string, unknown> & { items?: unknown[]; rows?: unknown[]; totals?: typeof BILL_SETTLED & { closure_count?: number } } = {}) {
  const { items: lines = [billItem()], rows, totals, ...rest } = over;
  return {
    uid: "testbill100000000000",
    number: 1,
    status: "issued",
    query_by_purchases: [P],
    number_purchases: [1],
    counterparty: buildSupplierSnapshot(SUPPLIER),
    origin: "pushed",
    xero_document: "invoice",
    xero_id: null,
    date: "2026-10-01T00:00:00.000-05:00",
    date_fs: mockTimestamp,
    due_date: "2026-10-31T00:00:00.000-05:00",
    due_date_fs: mockTimestamp,
    subject: "",
    reference: "INV-55",
    items: rows ?? [scope, docDivider, ...lines],
    destinations: [docPair],
    ...deriveEndpointMirrors([docPair]),
    totals: {
      ...BILL_BREAKDOWN,
      ...(totals ?? BILL_SETTLED),
    },
    uid_thread: "thread10000000000000",
    version: 0,
    created_by: actor,
    updated_by: actor,
    created_at: mockTimestamp,
    updated_at: mockTimestamp,
    ...rest,
  };
}

const T_WITH_FREIGHT = { total_cents: 142485, amount_paid_cents: 0, amount_credited_cents: 0, amount_void_cents: 0, amount_due_cents: 142485 };

Deno.test("PurchaseBillSchema accepts a pushed ACCPAY, a linked ACCPAY and a card payment born paid", () => {
  assertEquals(issuePaths(PurchaseBillSchema, bill()), []);
  assertEquals(issuePaths(PurchaseBillSchema, bill({ origin: "linked", xero_id: XERO_ID })), []);
  assertEquals(
    issuePaths(
      PurchaseBillSchema,
      bill({
        origin: "linked",
        xero_document: "bank_transaction",
        xero_id: XERO_ID,
        due_date: null,
        due_date_fs: null,
        status: "paid",
        totals: { total_cents: 140985, amount_paid_cents: 140985, amount_credited_cents: 0, amount_void_cents: 0, amount_due_cents: 0 },
      }),
    ),
    [],
  );
});

Deno.test("PurchaseBillSchema: a bill's total is its items', pushed or linked; a voided linked bill keeps what it held", () => {
  const off = { total_cents: 141000, amount_paid_cents: 0, amount_credited_cents: 0, amount_void_cents: 0, amount_due_cents: 141000 };
  const voided = { ...off, amount_void_cents: 141000, amount_due_cents: 0 };
  const linked = { origin: "linked", xero_id: XERO_ID };
  assertEquals(issuePaths(PurchaseBillSchema, bill({ totals: off })), ["totals.total_cents"]);
  assertEquals(issuePaths(PurchaseBillSchema, bill({ totals: off, ...linked })), ["totals.total_cents"]);
  // BILL-141 and BILL-183: voided with a total that nets off a negative Xero line.
  assertEquals(issuePaths(PurchaseBillSchema, bill({ totals: voided, status: "void", ...linked })), []);
  assertEquals(issuePaths(PurchaseBillSchema, bill({ totals: voided, status: "void" })), ["totals.total_cents"]);
});

Deno.test("PurchaseBillSchema: direct items count toward a pushed total, in the same array", () => {
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [billItem(), billDirect()], totals: T_WITH_FREIGHT })), []);
});

Deno.test("PurchaseBillSchema: a bill of only document-only charge items parses — a historic Vision bill (D5)", () => {
  const t = { total_cents: 1500, amount_paid_cents: 0, amount_credited_cents: 0, amount_void_cents: 0, amount_due_cents: 1500 };
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [billDirect()], totals: t })), []);
});

Deno.test("PurchaseBillSchema: a replacement item names its record (a mark_lost MovementId parses); a service item names none", () => {
  const movementId = "0199a1f2-3b4c-7d8e-9f01-234567890abc|mark_lost|testordr100000000000:testitem10000000000x:9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48";
  // Keyed by the lost rental's twin, which it names (W4K, ruling 15).
  const loss = billDirect({
    type: "replacement",
    uid: PRODUCT,
    name: "Loss charge — steamer",
    uid_tracking_category: "testtrack10000000000",
    out_of_service: [{ uid: movementId, quantity: 1 }],
  });
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [billItem(), loss], totals: T_WITH_FREIGHT })), []);
  // The record is what makes it a replacement: required there…
  const unnamed: Record<string, unknown> = { ...loss };
  delete unnamed.out_of_service;
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [billItem(), unnamed], totals: T_WITH_FREIGHT })), [
    "items.3.out_of_service",
  ]);
  // …and refused on a service line, which the strict arm does not declare it on.
  assertEquals(
    issuePaths(PurchaseBillSchema, bill({ items: [billItem(), billDirect({ out_of_service: [{ uid: movementId, quantity: 1 }] })], totals: T_WITH_FREIGHT })),
    ["items.3"],
  );
});

Deno.test("PurchaseBillSchema: a line sits AT the purchase line it bills; `path_source_item` is only a move pointer (one-document-model Phase 3)", () => {
  // At its own path: no pointer.
  assertEquals(issuePaths(PurchaseBillSchema, bill()), []);
  // A pointer, when stated, names a non-empty path.
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [billItem({ path_source_item: [] })] })), ["items.2.path_source_item"]);
  // A moved row — billing PO line 4 from another position — is legal.
  assertEquals(
    issuePaths(PurchaseBillSchema, bill({ items: [billItem(), billDirect({ path_source_item: [D, iuid(4)] })], totals: T_WITH_FREIGHT })),
    [],
  );
});

Deno.test("PurchaseBillSchema: several rows may bill one purchase line (a split); row identity is the path", () => {
  const linked = { origin: "linked", xero_id: XERO_ID };
  const two = { ...linked, totals: { ...BILL_SETTLED, total_cents: 281970, amount_due_cents: 281970 } };
  // Two rows at one path.
  assertEquals(issuePaths(PurchaseBillSchema, bill({ ...two, items: [billItem(), billItem()] })), ["items.3.path"]);
  // Two rows of ONE product billing two purchase lines is fine (D2).
  assertEquals(issuePaths(PurchaseBillSchema, bill({ ...two, items: [billItem(), billItem({ uid: lid(9) })] })), []);
  // A moved row billing the line another row bills at its own path: a split.
  assertEquals(
    issuePaths(PurchaseBillSchema, bill({ ...two, items: [billItem(), billItem({ uid: lid(9), path_source_item: [D, iuid(1)] })] })),
    [],
  );
  // Two moved rows billing one line.
  assertEquals(
    issuePaths(
      PurchaseBillSchema,
      bill({ ...two, items: [billItem({ uid: lid(8), path_source_item: [D, iuid(7)] }), billItem({ uid: lid(9), path_source_item: [D, iuid(7)] })] }),
    ),
    [],
  );
  assertEquals(issuePaths(PurchaseBillSchema, bill({ ...linked, items: [billItem({ path: [P, D, iuid(9)] })] })), ["items.2.path"]);
  // `.min(1)` and the value rule both name `items`; nothing sums to the total either.
  assertEquals(
    [...new Set(issuePaths(PurchaseBillSchema, bill({ ...linked, rows: [], destinations: [], query_by_purchases: [], number_purchases: [] })))],
    ["items", "totals.total_cents"],
  );
  assertEquals([...new Set(issuePaths(PurchaseBillSchema, bill({ ...linked, items: [] })))], ["items", "totals.total_cents"]);
});

Deno.test("PurchaseBillSchema: a purchase-linked bill leads with its purchase divider, and its mirrors name the dividers", () => {
  assertEquals(issuePaths(PurchaseBillSchema, bill({ rows: [docDivider, scope, billItem()] })).includes("items.0.type"), true);
  assertEquals(issuePaths(PurchaseBillSchema, bill({ query_by_purchases: [], number_purchases: [] })), ["query_by_purchases"]);
  assertEquals(issuePaths(PurchaseBillSchema, bill({ number_purchases: [] })), ["number_purchases"]);
  assertEquals(issuePaths(PurchaseBillSchema, bill({ uid_purchase: P })), [""], "the retired key is refused");
  // A charge-only bill with no purchase: no dividers, no mirrors.
  const t = { total_cents: 1500, amount_paid_cents: 0, amount_credited_cents: 0, amount_void_cents: 0, amount_due_cents: 1500 };
  const loose = billDirect({ path: [`custom-${lid(201)}`] });
  assertEquals(issuePaths(PurchaseBillSchema, bill({ rows: [loose], destinations: [], query_by_purchases: [], number_purchases: [], totals: t })), []);
});

Deno.test("PurchaseBillSchema: a bill item posts within its type's class, linked or pushed (owner, 2026-11-07)", () => {
  const linked = (items: unknown[]) => bill({ origin: "linked", xero_id: XERO_ID, items });
  // A sale (Buy): an asset account, or a TEMPORARY de minimis expense account.
  for (const code of [1400, 1999, 6204, 6300, 6500]) {
    assertEquals(issuePaths(PurchaseBillSchema, linked([billItem({ ledger_account: code })])), [], String(code));
  }
  // 6000 was a mis-coding the owner recodes; it is not in the set.
  for (const code of [6000, 6100, 5100]) {
    assertEquals(issuePaths(PurchaseBillSchema, linked([billItem({ ledger_account: code })])), ["items.2.ledger_account"], String(code));
  }
  // A rental (Subrent): any code here; its Direct Costs rule is `accountRefusal`'s.
  assertEquals(issuePaths(PurchaseBillSchema, linked([billItem({ type: "rental", ledger_account: 5100 })])), []);
  assertEquals(issuePaths(PurchaseBillSchema, linked([billItem({ type: "rental", ledger_account: 1999 })])), []);
  // A service (Charge): any account.
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [billItem(), billDirect({ ledger_account: 6100 })], totals: T_WITH_FREIGHT })), []);
});

Deno.test("PurchaseBillSchema: paid + credited + void + due must equal total", () => {
  const t = { total_cents: 140985, amount_paid_cents: 100, amount_credited_cents: 0, amount_void_cents: 0, amount_due_cents: 140985 };
  assertEquals(issuePaths(PurchaseBillSchema, bill({ status: "part_paid", totals: t })), ["totals"]);
});

Deno.test("PurchaseBillSchema: a linked bill names its Xero document", () => {
  assertEquals(issuePaths(PurchaseBillSchema, bill({ origin: "linked" })), ["xero_id"]);
});

Deno.test("PurchaseBillSchema: a bank transaction is linked, never pushed, and due on nothing", () => {
  const spend = { origin: "linked", xero_document: "bank_transaction", xero_id: XERO_ID, due_date: null, due_date_fs: null };
  assertEquals(issuePaths(PurchaseBillSchema, bill({ ...spend, origin: "pushed" })), ["origin"]);
  assertEquals(issuePaths(PurchaseBillSchema, bill({ ...spend, due_date: "2026-10-31T00:00:00.000-05:00", due_date_fs: mockTimestamp })), ["due_date"]);
});

Deno.test("PurchaseBillSchema: due_date_fs is a required mirror, null exactly when due_date is (billing ruling 274)", () => {
  assertEquals(issuePaths(PurchaseBillSchema, bill()), []);
  assertEquals(issuePaths(PurchaseBillSchema, bill({ due_date: null, due_date_fs: null })), []);
  assertEquals(issuePaths(PurchaseBillSchema, bill({ due_date: null })), ["due_date_fs"], "a mirror beside no due date");
  assertEquals(issuePaths(PurchaseBillSchema, bill({ due_date_fs: null })), ["due_date_fs"], "a due date with no mirror");
  const { due_date_fs: _fs, ...noMirror } = bill();
  assertEquals(issuePaths(PurchaseBillSchema, noMirror), ["due_date_fs"], "the key is required");
});

Deno.test("CreatePurchaseBillInput: the invoice's create shape — every purchase named, rows or the remainder; a link picks by purchase (ruling 168)", () => {
  const P = "testpurch10000000000";
  const Q = "testpurch20000000000";
  const push = { mode: "push", query_by_purchases: [P, Q], date: "2026-10-01T00:00:00.000-05:00", due_date: "2026-10-31T00:00:00.000-05:00", uuid_session: SESSION };
  // No items: the remainder of every purchase.
  assertEquals(issuePaths(CreatePurchaseBillInput, push), []);
  assertEquals(issuePaths(CreatePurchaseBillInput, { ...push, query_by_purchases: [] }), ["query_by_purchases"]);
  assertEquals(issuePaths(CreatePurchaseBillInput, { ...push, query_by_purchases: [P, P] }), ["query_by_purchases"]);
  const { due_date: _d, ...noDue } = push;
  assertEquals(issuePaths(CreatePurchaseBillInput, noDue), ["due_date"]);
  // Rows: a purchase divider names one of the bill's purchases, and a row appears once.
  const divider = (uid: string) => ({ type: "purchase", uid, path: [uid], name: "PO" });
  assertEquals(issuePaths(CreatePurchaseBillInput, { ...push, items: [divider(P), divider(Q)] }), []);
  assertEquals(issuePaths(CreatePurchaseBillInput, { ...push, items: [divider(P), divider("testpurch30000000000")] }), ["items.1.uid"]);
  assertEquals(issuePaths(CreatePurchaseBillInput, { ...push, items: [divider(P), divider(P)] }), ["items.1.path"]);
  // A link picks: each line names its purchase, one of the bill's, and each row once.
  const link = { mode: "link", query_by_purchases: [P, Q], xero_document: "invoice", xero_id: XERO_ID, uuid_session: SESSION };
  const pick = (uid_source: string) => ({ uid_source, path_source_item: [iuid(1)], quantity: 3 });
  assertEquals(issuePaths(CreatePurchaseBillInput, { ...link, items: [pick(P), pick(Q)] }), []);
  assertEquals(issuePaths(CreatePurchaseBillInput, { ...link, items: [pick(P), pick(P)] }), ["items.1.path_source_item"]);
  assertEquals(issuePaths(CreatePurchaseBillInput, { ...link, items: [pick("testpurch30000000000")] }), ["items.0.uid_source"]);
  assertEquals(issuePaths(CreatePurchaseBillInput, { ...link, items: [{ path_source_item: [iuid(1)], quantity: 3 }] }), ["items.0.uid_source"]);
  assertEquals(issuePaths(CreatePurchaseBillInput, { ...link, items: [] }), ["items"]);
});

Deno.test("a bill is never due before its date, stored or sent (manager#928)", () => {
  const date = "2026-12-28T00:00:00.000-06:00";
  const good = "2027-01-20T00:00:00.000-06:00";
  const bad = "2026-01-20T00:00:00.000-06:00";
  for (const origin of [{ origin: "pushed" }, { origin: "linked", xero_id: XERO_ID }]) {
    assertEquals(issuePaths(PurchaseBillSchema, bill({ ...origin, date, due_date: good })), []);
    assertEquals(issuePaths(PurchaseBillSchema, bill({ ...origin, date, due_date: date })), [], "the same day");
    assertEquals(issuePaths(PurchaseBillSchema, bill({ ...origin, date, due_date: bad })), ["due_date"]);
  }

  const push = { mode: "push", query_by_purchases: ["testpurch10000000000"], uuid_session: SESSION };
  assertEquals(issuePaths(CreatePurchaseBillInput, { ...push, date, due_date: good }), []);
  assertEquals(issuePaths(CreatePurchaseBillInput, { ...push, date, due_date: bad }), ["due_date"]);

  assertEquals(issuePaths(UpdatePurchaseBillInput, { version: 1, date, due_date: good }), []);
  assertEquals(issuePaths(UpdatePurchaseBillInput, { version: 1, date, due_date: bad }), ["due_date"]);
  // One date alone is compared with the stored other at the write, not here.
  assertEquals(issuePaths(UpdatePurchaseBillInput, { version: 1, date }), []);
  assertEquals(issuePaths(UpdatePurchaseBillInput, { version: 1, due_date: bad }), []);
});

Deno.test("a charge item input stays STRICT inside the push input — an unknown key is a 400, not dropped", () => {
  // The fail-closed half of keeping the node strict: an api predating a field
  // must refuse it rather than store an item with the attribution stripped.
  // A supplier credit's push input is its one host since a bill's charge became a row (6e-0d2).
  const push = (d: Record<string, unknown>) =>
    CreatePurchaseCreditInput.safeParse({
      mode: "push",
      uid_billing: "testbillA0000000000a",
      reason: "adjustment",
      date: "2026-10-25T00:00:00.000-05:00",
      items: [],
      charge_items: [d],
      uuid_session: SESSION,
    });
  const charge = { name: "Loss charge", ledger_account: 5100, amount_cents: 1500, uid: PRODUCT };
  assertEquals(push(charge).success, true, "the otherwise-valid payload parses, so the refusal below is the key alone");
  const r = push({ ...charge, uid_typo: "x" });
  assertEquals(
    r.success ? [] : r.error.issues.map((i) => `${i.code}:${i.path.join(".")}`),
    ["unrecognized_keys:charge_items.0"],
  );
});

// ── bill time lines (Phase 2 rulings 4, 8) ───────────────────────────

/** A pushed bill's TIME line: two Vision hotspots, one 5-night window each, one week apiece at $45. */
const billTimeLine = (over: Record<string, unknown> = {}) =>
  billItem({
    type: "rental",
    uid: lid(2),
    name: "Hotspot",
    ledger_account: 5100,
    quantity: 2,
    amount_cents: 9000,
    price: { ...weeklyDocPrice, counts: [{ rate_key: "month", num: 0, den: 1 }, { rate_key: "week", num: 2, den: 1 }] },
    ...over,
  });
const t9000 = { total_cents: 9000, amount_paid_cents: 0, amount_credited_cents: 0, amount_void_cents: 0, amount_due_cents: 9000 };

Deno.test("PurchaseBillSchema: a TIME line states its amount, and the counts it bills or a stated gross, on either origin (Phase 3, api-cloudrun#1608)", () => {
  for (const origin of ["pushed", "linked"] as const) {
    const doc = bill({ origin, xero_id: origin === "linked" ? XERO_ID : null, items: [billTimeLine()], totals: t9000 });
    assertEquals(issuePaths(PurchaseBillSchema, doc), [], origin);
  }
  const uncounted = billTimeLine({ price: { ...weeklyDocPrice, counts: [] } });
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [uncounted], totals: t9000 })), ["items.2.price.counts"]);
  // The line's money kind is its own (ruling 189): an unstated time line is a
  // RATE line on a linked bill too, so it states its counts there as well.
  assertEquals(issuePaths(PurchaseBillSchema, bill({ origin: "linked", xero_id: XERO_ID, items: [uncounted], totals: t9000 })), ["items.2.price.counts"]);
  // A STATED one (Xero's money the link paired to it) needs none, on either origin.
  const timeLine = billTimeLine({ price: { ...weeklyDocPrice, counts: [] } });
  const statedUncounted = { ...timeLine, price: { ...timeLine.price, stated_cents: 9000 } };
  for (const origin of ["pushed", "linked"] as const) {
    const doc = bill({ origin, xero_id: origin === "linked" ? XERO_ID : null, items: [statedUncounted], totals: t9000 });
    assertEquals(issuePaths(PurchaseBillSchema, doc), [], origin);
  }
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [billTimeLine({ price: { ...weeklyDocPrice, counts: [{ rate_key: "week", num: 2, den: 1 }], rates: [] } })], totals: t9000 })), [
    "items.2.price.rates",
  ]);
});

Deno.test("PurchaseBillSchema: a bill line's price money is what its stated amount gives, linked as well as pushed", () => {
  const discounted = billItem({ amount_cents: 140985, price: { ...flatDocPrice, discount: { rate: 5, type: "percent", amount_cents: 7420 } } });
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [discounted] })), []);
  const stale = { ...discounted, price: { ...discounted.price, subtotal_discounted_cents: 140984 } };
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [stale] })), ["items.2.price.subtotal_discounted_cents"]);
  // A linked line's amount is Xero's; its money still follows from it.
  assertEquals(
    issuePaths(PurchaseBillSchema, bill({ origin: "linked", xero_id: XERO_ID, items: [stale] })),
    ["items.2.price.subtotal_discounted_cents"],
  );
});

Deno.test("PurchaseBillSchema: a flat line's counts are the meter's one tier at 1/1, and `[]` is refused (ruling 108)", () => {
  const counted = (counts: unknown[]) => billItem({ price: { ...flatDocPrice, counts } });
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [counted([])] })), ["items.2.price.counts"]);
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [counted([{ rate_key: "flat", num: 1, den: 1 }])] })), []);
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [counted([{ rate_key: "week", num: 2, den: 1 }])] })), ["items.2.price.counts"]);
  assertEquals(
    issuePaths(PurchaseBillSchema, bill({ items: [counted([{ rate_key: "flat", num: 1, den: 1 }, { rate_key: "flat", num: 1, den: 1 }])] })),
    ["items.2.price.counts"],
  );
});

Deno.test("PurchaseBillSchema: every line states `price`; `units` and `dates` are retired (one-document-model Phase 3)", () => {
  assertEquals(issuePaths(PurchaseBillSchema, bill()), []);
  const { price: _bp, ...unpriced } = billItem();
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [unpriced] })), ["items.2.price"]);
  // A line meters its PAIR's windows; per-unit windows and a line span are refused.
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [{ ...billItem(), units: [] }] })), ["items.2"]);
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [{ ...billItem(), dates: null }] })), ["items.2"]);
});

// ── bill freeze (D10) ────────────────────────────────────────────────

Deno.test("invoiceIsFrozen on a bill: money settled ≠ 0, by VALUE — reversed to zero unfreezes; xero_id is no term", () => {
  const t = (over: Record<string, number>, status: "issued" | "void" = "issued") => ({ status, totals: { ...bill().totals, ...over } });
  assertEquals(invoiceIsFrozen(t({})), false);
  // @ts-expect-error `xero_id` is no term of the rule, which is what the case shows
  assertEquals(invoiceIsFrozen({ ...t({}), xero_id: XERO_ID }), false);
  assertEquals(invoiceIsFrozen(t({ amount_paid_cents: 1, amount_due_cents: 140984 })), true);
  assertEquals(invoiceIsFrozen(t({ amount_credited_cents: 1, amount_due_cents: 140984 })), true);
  assertEquals(invoiceIsFrozen(t({ amount_void_cents: 140985, amount_due_cents: 0 }, "void")), true);
  assertEquals(invoiceIsFrozen(t({}, "void")), true, "a $0 void settles no money");
});

Deno.test("INVOICE_FIELD_FREEZE on a bill: a settled one keeps its date and money; a card bill keeps everything but tracking", () => {
  const paid = { status: "paid" as const, totals: { ...bill().totals, amount_paid_cents: 140985, amount_due_cents: 0 } };
  const voided = { status: "void" as const, totals: { ...bill().totals, amount_void_cents: 140985, amount_due_cents: 0 } };
  const open = { status: "issued" as const, totals: bill().totals };
  const frozenOn = (b: typeof open | typeof paid | typeof voided, xero_document: "invoice" | "bank_transaction" = "invoice") =>
    INVOICE_FIELD_CLASSES.filter((c) => invoiceFieldIsFrozen("payable", { ...b, xero_document }, c));
  assertEquals(frozenOn(open), []);
  assertEquals(frozenOn(paid), ["date", "line_money"]);
  assertEquals(frozenOn(voided), ["counterparty", "date", "line_money", "ledger_account", "tracking"]);
  assertEquals(frozenOn(paid, "bank_transaction"), ["counterparty", "date", "line_money", "ledger_account", "text"]);
});

Deno.test("classifySharedFields(PurchaseSchema, bill/credit) is fail-closed — every shared key is declared (D5)", () => {
  for (const downstream of [PurchaseBillSchema, PurchaseCreditSchema]) {
    const c = classifySharedFields(PurchaseSchema, downstream);
    assertEquals(c.unhandled, []);
    assertEquals(c.undeclared, []);
    assertEquals(c.rows, ["items[]", "destinations[]"]);
  }
  const kinds = Object.fromEntries(classifySharedFields(PurchaseSchema, PurchaseBillSchema).fields.map((f) => [f.path, f.kind]));
  // The posting, the labels and the price TERMS follow (D5, `syncPurchaseToBills`):
  // the formula snapshot whole, the rates as one value, the discount's terms.
  assertEquals(kinds["items[].ledger_account"], "propagated");
  assertEquals(kinds["items[].uid_tracking_category"], "propagated");
  assertEquals(kinds["items[].name"], "propagated");
  assertEquals(kinds["items[].price.price_formula"], "atom");
  assertEquals(kinds["items[].price.rates"], "propagated");
  assertEquals(kinds["items[].price.discount.rate"], "propagated");
  assertEquals(kinds["items[].price.discount.type"], "propagated");
  // Re-derived on the bill, never compared: a bill's share of a discount is its own.
  assertEquals(kinds["items[].price.discount.amount_cents"], "derived");
  // `quantity` and `amount_cents` follow as ONE group (owner, 2026-11-07;
  // one-document-model Phase 3): an untouched line follows both, an edited one
  // keeps both. `counts` is bill-only; the line `dates` and `units` are retired.
  const fields = classifySharedFields(PurchaseSchema, PurchaseBillSchema).fields;
  const group = (path: string) => fields.find((f) => f.path === path)?.group;
  assertEquals(kinds["items[].quantity"], "propagated");
  assertEquals(kinds["items[].amount_cents"], "propagated");
  assertEquals(group("items[].quantity"), "stated_total");
  assertEquals(group("items[].amount_cents"), "stated_total");
  assertEquals(kinds["items[].dates"], undefined);
  assertEquals(kinds["items[].units"], undefined);
  // The meter's output on every grain since ruling 108 (Q6): shared, derived, never merged.
  assertEquals(kinds["items[].price.counts"], "derived");
  // The pair follows as the order's does.
  assertEquals(kinds["destinations[].delivery"], "atom");
  assertEquals(kinds["destinations[].dates.delivery_start"], "propagated");
  assertEquals(kinds["counterparty"], "atom");
});

// ── supplier credits ─────────────────────────────────────────────────

/** A supplier credit's totals for a total of `cents` (the AR note's shape, ruling 105). */
const creditTotals = (cents: number) => ({ subtotal_cents: cents, subtotal_discounted_cents: cents, discount_amount_cents: 0, taxes: [], total_cents: cents });

function credit(over: Record<string, unknown> & { items?: { type: string }[]; total_cents?: number } = {}) {
  const { items: lines = [billItem({ quantity: 1, amount_cents: 46995 })], total_cents, ...rest } = over;
  return {
    uid: "testcred100000000000",
    number: 1,
    sources: [{ collection: "purchases", uid: P }],
    query_by_sources: [`purchases:${P}`],
    counterparty: buildSupplierSnapshot(SUPPLIER),
    origin: "pushed",
    reason: "adjustment",
    status: "issued",
    xero_id: null,
    date: "2026-10-01T00:00:00.000-05:00",
    date_fs: mockTimestamp,
    reference: null,
    items: lines.length === 0 ? [] : asCreditRows([scope, docDivider, ...lines]),
    destinations: lines.length === 0 ? [] : [docPair],
    ...deriveEndpointMirrors(lines.length === 0 ? [] : [docPair]),
    totals: creditTotals(total_cents ?? 46995),
    remaining_credit_cents: 46995,
    uid_thread: "thread10000000000000",
    version: 0,
    created_by: actor,
    updated_by: actor,
    created_at: mockTimestamp,
    updated_at: mockTimestamp,
    ...rest,
  };
}

Deno.test("a $0 bill closes and reopens as a count", () => {
  const billing = { collection: "purchase-bills" };
  const close = { type: "closure" as const, reason: "zero_total" as const, amount_cents: 0, billing, credit: null };
  const reopen = { type: "closure_reversal" as const, reason: "source_retracted" as const, amount_cents: 0, billing, credit: null };
  const count = (rows: (typeof close | typeof reopen)[]) => recomputeSettlementTotals("payable", 0, rows).closure_count;
  assertEquals([count([close]), count([close, reopen]), count([close, reopen, close])], [1, 0, 1]);
  const zero = (closure_count: number, status: "issued" | "paid") =>
    ({
      status,
      totals: { total_cents: 0, amount_paid_cents: 0, amount_credited_cents: 0, amount_void_cents: 0, amount_due_cents: 0, closure_count },
    });
  assertEquals(deriveInvoiceStatus(zero(1, "issued")), "paid");
  assertEquals(deriveInvoiceStatus(zero(0, "paid")), "issued");
  assertEquals(invoiceIsFrozen(zero(1, "paid")), true, "a closed bill freezes as a paid one does");
  assertEquals(invoiceIsFrozen(zero(0, "issued")), false, "reopening unfreezes, with no flag");
});

Deno.test("PurchaseBillSchema: the stored status is the derivation's, and void is what the stamp and the money say", () => {
  const paths = (over: Record<string, unknown>) => issuePaths(PurchaseBillSchema, bill(over)).filter((p) => p === "status");
  assertEquals(paths({}), []);
  assertEquals(paths({ status: "paid" }), ["status"], "nothing is settled");
  assertEquals(paths({ status: "draft" }), [], "a pushed bill is born draft (rulings 41, 160)");
  assertEquals(paths({ status: "void" }), ["status"], "void with no stamp and no void money");
  assertEquals(paths({ voided_at: mockTimestamp }), ["status"], "a stamp with a live status");
  assertEquals(paths({ status: "void", voided_at: mockTimestamp }), []);
  const closedOwing = bill({ totals: { ...bill().totals, closure_count: 1 } });
  assertEquals(issuePaths(PurchaseBillSchema, closedOwing), ["totals.closure_count"]);
});

Deno.test("PurchaseBillSchema: a draft has not reached Xero, so it is pushed and names no Xero id", () => {
  const draft = (over: Record<string, unknown> = {}) => issuePaths(PurchaseBillSchema, bill({ status: "draft", ...over }));
  assertEquals(draft(), []);
  assertEquals(draft({ xero_id: "b95e3e5e-d5d9-4c38-ac93-bbc880b363e6" }).includes("xero_id"), true, "a draft names no Xero document");
  assertEquals(draft({ origin: "linked", xero_id: "b95e3e5e-d5d9-4c38-ac93-bbc880b363e6" }).includes("origin"), true, "a linked bill is never a draft");
  assertEquals(issuePaths(PurchaseBillSchema, bill({ xero_id: null })).includes("xero_id"), false, "an issued bill awaiting its push keeps a null id");
});

Deno.test("PurchaseCreditSchema: a line naming a bill row sits under that bill's billing divider (ruling 34, 107)", () => {
  const BILL = "testbill100000000000";
  const billing = { uid: BILL, type: "billing", name: "Bill #1", path: [BILL], description: "" };
  const pointed = (over: Record<string, unknown> = {}) =>
    billItem({
      quantity: 1,
      amount_cents: 46995,
      path: [BILL, P, D, lid(1)],
      uid_billing: BILL,
      path_billing_item: [P, D, lid(1)],
      // A whole-unit credit of a flat row states no time of its own (ruling 106).
      price: { ...flatDocPrice, counts: [] },
      ...over,
    });
  const rows = (line: { type: string }) => asCreditRows([billing, { ...scope, path: [BILL, P] }, { ...docDivider, path: [BILL, P, D] }, line]);
  const sources = derivePurchaseCreditSources(P, [pointed()]);
  assertEquals(sources.query_by_sources, [`purchases:${P}`, `purchase-bills:${BILL}`]);
  const doc = (line: { type: string }) => ({ ...credit(), items: rows(line), ...sources });
  assertEquals(issuePaths(PurchaseCreditSchema, doc(pointed())), []);
  // The pointer's document is the row's billing divider.
  assertEquals(issuePaths(PurchaseCreditSchema, doc(pointed({ uid_billing: "testbill200000000000" }))).includes("items.3.path"), true);
  // Both or neither.
  const { path_billing_item: _p, ...half } = pointed();
  assertEquals(issuePaths(PurchaseCreditSchema, doc(half)).includes("items.3.path_billing_item"), true);
  // A whole-unit credit of a flat row states no time of its own; `[flat 1/1]` would read as time.
  const flatTime = pointed({ price: { ...flatPrice, counts: [{ rate_key: "flat", num: 1, den: 1 }] } });
  assertEquals(issuePaths(PurchaseCreditSchema, doc(flatTime)).includes("items.3.price.counts"), true);
  // The key and the pointer read through the billing level.
  assertEquals(purchaseLineKeyOf(pointed()), [P, D, lid(1)].join("/"));
  // The H1 pair is gone: a stored line still carrying it is refused, not read.
  assertEquals(issuePaths(PurchaseCreditSchema, doc(pointed({ uid_purchase_bill: BILL }))).includes("items.3"), true);
  // A bill holds neither a billing divider nor the new pointer.
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [billItem({ uid_billing: BILL, path_billing_item: [P, D, lid(1)] })] })).includes("items"), true);
  const withBilling = { ...bill(), items: [billing, ...bill().items] };
  assertEquals(issuePaths(PurchaseBillSchema, withBilling).includes("items.0.type"), true);
});

Deno.test("PurchaseCreditSchema: `totals` is the note's shape, and the top-level total_cents is gone (ruling 105)", () => {
  const totals = creditTotals(46995);
  assertEquals(issuePaths(PurchaseCreditSchema, credit({ totals })), []);
  assertEquals(issuePaths(PurchaseCreditSchema, credit({ totals: { ...totals, total_cents: 1 } })).includes("totals.total_cents"), true);
  assertEquals(issuePaths(PurchaseCreditSchema, { ...credit(), total_cents: 46995 }), [""], "the H1 key is refused");
  const { totals: _t, ...untotalled } = credit();
  assertEquals(issuePaths(PurchaseCreditSchema, untotalled).includes("totals"), true, "totals is required");
  assertEquals(
    issuePaths(PurchaseCreditSchema, credit({ totals: { ...totals, taxes: [{ uid: "tax", name: "T", rate: 1, type: "percent", amount_cents: 1 }] } })).includes("totals.taxes"),
    true,
    "payable is exempt",
  );
});

Deno.test("PurchaseBillSchema: the invoice's breakdown keys are required beside the settlement keys (ruling 105)", () => {
  assertEquals(issuePaths(PurchaseBillSchema, bill()), []);
  for (const k of Object.keys(BILL_BREAKDOWN)) {
    const totals: Record<string, unknown> = { ...bill().totals };
    delete totals[k];
    assertEquals(issuePaths(PurchaseBillSchema, { ...bill(), totals }), [`totals.${k}`], k);
  }
});

Deno.test("PurchaseCreditSchema: sources are derived from the lines; a bill line credits nothing", () => {
  const BILL = "testbill100000000000";
  const named = billItem({ quantity: 1, amount_cents: 46995, uid_billing: BILL, path_billing_item: billItem().path, price: { ...flatPrice, counts: [] } });
  const sources = derivePurchaseCreditSources(P, [named]);
  assertEquals(sources.query_by_sources, [`purchases:${P}`, `purchase-bills:${BILL}`]);
  assertEquals(issuePaths(PurchaseCreditSchema, credit({ sources: [], query_by_sources: [] })).includes("sources"), true);
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [named] })).includes("items"), true, "a bill line credits nothing");
});

Deno.test("reverses_billing: every supplier credit LINE row states it; a bill line refuses it (ruling 84, beta B)", () => {
  const creditLine = (v: boolean) => billItem({ quantity: 1, amount_cents: 46995, reverses_billing: v });
  assertEquals(issuePaths(PurchaseCreditSchema, credit({ items: [creditLine(true)] })), [], "control: true");
  assertEquals(issuePaths(PurchaseCreditSchema, credit({ items: [creditLine(false)] })), [], "control: false");
  // Absent is refused at the row's own key — on the line only, never on a divider.
  const absent = credit({ items: [creditLine(true)] });
  const bare: Record<string, unknown> = { ...absent.items[2] };
  delete bare.reverses_billing;
  const withBare = { ...absent, items: absent.items.map((row, i) => i === 2 ? bare : row) };
  assertEquals(issuePaths(PurchaseCreditSchema, withBare), ["items.2.reverses_billing"]);
  // A kit header is a line row too: the writer stamps it, so the refine requires it.
  const header = credit({ items: [creditLine(true)] });
  const headerRow: Record<string, unknown> = { ...header.items[2], ledger_account: null };
  delete headerRow.reverses_billing;
  const withHeader = { ...header, items: header.items.map((row, i) => i === 2 ? headerRow : row) };
  assertEquals(issuePaths(PurchaseCreditSchema, withHeader).includes("items.2.reverses_billing"), true, "a bare kit header is refused");
  // Each line arm carries it, not just the product arm.
  const freight = billDirect({ name: "Freight credit", ledger_account: 5000, amount_cents: 2000, reverses_billing: false });
  assertEquals(issuePaths(PurchaseCreditSchema, credit({ items: [freight], total_cents: 2000, remaining_credit_cents: 2000 })), []);
  // A bill line refuses it either way, at the row's own key; `false` is refused too.
  assertEquals(issuePaths(PurchaseBillSchema, bill()), [], "control");
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [billItem({ reverses_billing: true })] })), ["items.2.reverses_billing"]);
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [billItem({ reverses_billing: false })] })), ["items.2.reverses_billing"]);
  // A non-boolean is a type error on either document.
  assertEquals(issuePaths(PurchaseCreditSchema, credit({ items: [billItem({ quantity: 1, amount_cents: 46995, reverses_billing: "yes" })] })).length > 0, true);
});

Deno.test("W4K contract: every stored payable line is keyed by its product, or custom- — on a purchase, a bill and a credit", () => {
  const minted = iuid(77);
  // A purchase: each arm's refine, at the line's own `uid`.
  assertEquals(issuePaths(PurchaseSchema, withItems([line()])), [], "control");
  // A sale or rental names its product BY its uid (7a), so a custom- one is refused.
  const custom = `custom-${minted}`;
  // The product IS the uid, so the product mirror disagrees too: both refusals, exactly.
  assertEquals(issuePaths(PurchaseSchema, withItems([line({ uid: custom, path: [D, custom] })])), ["items.1.uid", "query_by_products.0"]);
  assertEquals(issuePaths(PurchaseSchema, withItems([hireLine({ uid: custom, path: [D, custom] })])), ["items.1.uid", "query_by_products.0"]);
  assertEquals(issuePaths(PurchaseSchema, withItems([freight({ uid: minted, path: [D, minted] })])), ["items.1.uid"], "a service is custom-");
  // A bill and a credit: the document-level line rules, at `items.N.uid`.
  assertEquals(issuePaths(PurchaseBillSchema, bill()), [], "control");
  const customRow = { uid: `custom-${minted}`, path: [P, D, `custom-${minted}`] };
  assertEquals(issuePaths(PurchaseBillSchema, bill({ items: [billItem(customRow)] })), ["items.2.uid"]);
  assertEquals(issuePaths(PurchaseCreditSchema, credit({ items: [billItem({ quantity: 1, amount_cents: 46995, ...customRow })] })), ["items.2.uid"]);
});

Deno.test("payable billing: the bill requires uid_thread, due_date and its mirror; the credit requires uid_thread (billing ruling 274)", () => {
  // The receivable twins: `tests/billing-document-fields.test.ts`.
  const without = (doc: Record<string, unknown>, key: string) => Object.fromEntries(Object.entries(doc).filter(([k]) => k !== key));
  for (const key of ["uid_thread", "due_date", "due_date_fs"]) {
    assertEquals(issuePaths(PurchaseBillSchema, without(bill(), key)), [key], `bill without ${key}`);
  }
  assertEquals(issuePaths(PurchaseCreditSchema, without(credit(), "uid_thread")), ["uid_thread"]);
});

Deno.test("credit role (supplier credit): no draft, the sources mirror, the balance bounds — the credit note's one check (billing ruling 273)", () => {
  assertEquals(issuePaths(PurchaseCreditSchema, credit({ status: "draft" })), ["status"]);
  assertEquals(issuePaths(PurchaseCreditSchema, credit({ query_by_sources: [`purchases:${P}`, "orders:x"] })), ["query_by_sources"]);
  assertEquals(issuePaths(PurchaseCreditSchema, credit({ remaining_credit_cents: -1 })), ["remaining_credit_cents"]);
});

Deno.test("PurchaseCreditSchema accepts an issued credit and an applied one", () => {
  assertEquals(issuePaths(PurchaseCreditSchema, credit()), []);
  assertEquals(issuePaths(PurchaseCreditSchema, credit({ status: "applied", remaining_credit_cents: 0 })), []);
});

Deno.test("PurchaseCreditSchema: applied IS remaining === 0, both directions; a void strands the balance", () => {
  // The stored status IS `deriveCreditStatus` (ruling 34 Q1), so either mismatch is a status issue.
  assertEquals(issuePaths(PurchaseCreditSchema, credit({ status: "applied" })), ["status"]);
  assertEquals(issuePaths(PurchaseCreditSchema, credit({ remaining_credit_cents: 0 })), ["status"]);
  assertEquals(issuePaths(PurchaseCreditSchema, credit({ status: "void" })), []);
});

Deno.test("PurchaseCreditSchema: remaining credit lies within [0, total]", () => {
  assertEquals(issuePaths(PurchaseCreditSchema, credit({ remaining_credit_cents: 46996 })), ["remaining_credit_cents"]);
  assertEquals(issuePaths(PurchaseCreditSchema, credit({ remaining_credit_cents: -1 })), ["remaining_credit_cents"]);
});

Deno.test("PurchaseCreditSchema: a rebate may carry only charge items, but a credit with value names one", () => {
  const rebate = billDirect({ name: "Volume rebate", ledger_account: 5000, amount_cents: 2000 });
  assertEquals(issuePaths(PurchaseCreditSchema, credit({ items: [rebate], total_cents: 2000, remaining_credit_cents: 2000 })), []);
  assertEquals(
    issuePaths(PurchaseCreditSchema, credit({ items: [], origin: "linked", xero_id: XERO_ID, total_cents: 2000, remaining_credit_cents: 2000 })),
    ["items", "totals.total_cents"],
  );
});

Deno.test("PurchaseCreditSchema: a credit's total is its items', pushed or linked, at the credit's own totals.total_cents", () => {
  const off = { total_cents: 47000, remaining_credit_cents: 47000 };
  assertEquals(issuePaths(PurchaseCreditSchema, credit(off)), ["totals.total_cents"]);
  assertEquals(issuePaths(PurchaseCreditSchema, credit({ ...off, origin: "linked", xero_id: XERO_ID })), ["totals.total_cents"]);
});

Deno.test("CreatePurchaseCreditInput: a pushed credit names its bill and an item or a direct item (ruling 169)", () => {
  const P = "testpurch10000000000";
  const base = { mode: "push", uid_billing: "testbillA0000000000a", reason: "adjustment", date: "2026-10-01T00:00:00.000-05:00", uuid_session: SESSION };
  assertEquals(issuePaths(CreatePurchaseCreditInput, { ...base, items: [] }), ["items"]);
  assertEquals(issuePaths(CreatePurchaseCreditInput, { ...base, items: [{ uid_source: P, path_source_item: [iuid(1)], quantity: 1 }] }), []);
  const { uid_billing: _b, ...noBill } = base;
  assertEquals(issuePaths(CreatePurchaseCreditInput, { ...noBill, items: [{ uid_source: P, path_source_item: [iuid(1)], quantity: 1 }] }), ["uid_billing"]);
});

Deno.test("CreatePurchaseCreditInput: a line names a row of its bill OR a purchase item with its purchase, and each row once (6d, rulings 23, 169)", () => {
  const P = "testpurch10000000000";
  const Q = "testpurch20000000000";
  const base = { mode: "push", uid_billing: "testbillA0000000000a", reason: "adjustment", date: "2026-10-01T00:00:00.000-05:00", uuid_session: SESSION };
  const issues = (items: unknown[]) => issuePaths(CreatePurchaseCreditInput, { ...base, items });
  // A bill row alone is enough: the writer derives the purchase line from the row.
  assertEquals(issues([{ path_billing_item: [P, iuid(1)], quantity: 1 }]), []);
  // A client sending both still parses.
  assertEquals(issues([{ uid_source: P, path_source_item: [iuid(1)], path_billing_item: [P, iuid(1)], quantity: 1 }]), []);
  // Neither: refused at the purchase item, by name.
  assertEquals(issues([{ quantity: 1 }]), ["items.0.path_source_item"]);
  // A purchase item with no purchase: a bill may bill several, so the path alone is ambiguous.
  assertEquals(issues([{ path_source_item: [iuid(1)], quantity: 1 }]), ["items.0.uid_source"]);
  // One bill row named twice would store one credit row twice.
  assertEquals(
    issues([{ path_billing_item: [P, iuid(1)], quantity: 1 }, { path_billing_item: [P, iuid(1)], quantity: 2 }]),
    ["items.1.path_billing_item"],
  );
  // A purchase-line item and a bill row resolving to the same row collide too.
  assertEquals(
    issues([{ uid_source: P, path_source_item: [iuid(1)], quantity: 1 }, { path_billing_item: [P, iuid(1)], quantity: 1 }]),
    ["items.1.path_billing_item"],
  );
  // The same path on two purchases of one bill is two rows: one write.
  assertEquals(
    issues([{ uid_source: P, path_source_item: [iuid(1)], quantity: 1 }, { uid_source: Q, path_source_item: [iuid(1)], quantity: 1 }]),
    [],
  );
  // Two rows of one split purchase line sit at different paths: one write.
  assertEquals(
    issues([{ path_billing_item: [P, iuid(1)], quantity: 1 }, { path_billing_item: [P, iuid(7), iuid(1)], quantity: 1 }]),
    [],
  );
  // A link names no bill row (its money is Xero's), so it names its purchase item.
  const link = { mode: "link", uid_billing: "testbillA0000000000a", reason: "adjustment", xero_id: "2c3d4e5f-0000-4000-8000-000000000001", uuid_session: SESSION };
  assertEquals(issuePaths(CreatePurchaseCreditInput, { ...link, items: [{ quantity: 1 }] }), ["items.0.path_source_item"]);
  assertEquals(issuePaths(CreatePurchaseCreditInput, { ...link, items: [{ path_billing_item: [P, iuid(1)], quantity: 1 }] }), ["items.0.path_billing_item"]);
});

Deno.test("CreatePurchaseCreditInput: an over-billing credit names bill rows of its purchase, no memo and no charge (ruling 119)", () => {
  const P = "testpurch10000000000";
  const base = {
    mode: "push", uid_billing: "testbillA0000000000a", reason: "adjustment", date: "2026-10-01T00:00:00.000-05:00",
    uuid_session: SESSION, overbilling_of_purchase: P,
  };
  const issues = (o: Record<string, unknown>) => issuePaths(CreatePurchaseCreditInput, { ...base, ...o });
  assertEquals(issues({ items: [{ path_billing_item: [P, iuid(1)], quantity: 1 }] }), []);
  // An unpointed line: the offer names bill rows, so an over-billing line does too.
  assertEquals(issues({ items: [{ uid_source: P, path_source_item: [iuid(1)], quantity: 1 }] }), ["items.0.path_billing_item"]);
  // A row of another purchase on the same bill.
  assertEquals(issues({ items: [{ path_billing_item: ["testpurch20000000000", iuid(1)], quantity: 1 }] }), ["items.0.path_billing_item"]);
  // The money is the bill row's.
  assertEquals(issues({ items: [{ path_billing_item: [P, iuid(1)], quantity: 1, price: { stated_cents: 100 } }] }), ["items.0.price"]);
  assertEquals(
    issues({ items: [{ path_billing_item: [P, iuid(1)], quantity: 1 }], charge_items: [{ name: "Freight", ledger_account: 5000, amount_cents: 100 }] }),
    ["charge_items"],
  );
  // Without the flag, an ordinary credit keeps every one of those freedoms.
  const { overbilling_of_purchase: _o, ...plain } = base;
  assertEquals(issuePaths(CreatePurchaseCreditInput, { ...plain, items: [{ uid_source: P, path_source_item: [iuid(1)], quantity: 1, price: { stated_cents: 100 } }] }), []);
});

// ── pack expansion (api-cloudrun#1081) ───────────────────────────────

/** A catalog component row, shaped as prod stores them (`path` names the parent chain). */
function comp(
  uid: string,
  path: string[],
  quantity: number,
  stock_method: PurchaseExpansionComponent["stock_method"],
  extra: Partial<PurchaseExpansionComponent> = {},
): PurchaseExpansionComponent {
  return { uid, name: uid, path, quantity, stock_method, type: "sale", inclusion_type: "mandatory", ...extra };
}

function product(
  uid: string,
  stock_method: PurchaseExpansionProduct["stock_method"],
  components: PurchaseExpansionComponent[] = [],
): PurchaseExpansionProduct {
  return { uid, name: uid, type: "sale", stock_method, components };
}

// The prod warmer family: 118 (40 Pairs) → 410 × 40; 353 (240 Pairs) → 118 × 6 → 410 × 40.
const CATALOG = new Map<string, PurchaseExpansionProduct>([
  ["410", product("410", "bulk")],
  ["118", product("118", "none", [comp("410", ["118"], 40, "bulk")])],
  ["353", product("353", "none", [comp("118", ["353"], 6, "none"), comp("410", ["353", "118"], 40, "bulk")])],
  // A pallet of counted cases of uncounted bottles: the walk stops at the case.
  ["611", product("611", "none", [comp("case", ["611"], 40, "bulk"), comp("bottle", ["611", "case"], 24, "none")])],
  ["case", product("case", "bulk")],
  // A counted case of counted units: the frontier is the case alone, never both.
  ["crate", product("crate", "none", [comp("case", ["crate"], 2, "bulk"), comp("410", ["crate", "case"], 12, "bulk")])],
  ["bare", product("bare", "none")],
  ["hollow", product("hollow", "none", [comp("ring", ["hollow"], 4, "none", { type: "rental" })])],
  ["set", product("set", "none", [comp("hanger", ["set"], 50, "bulk"), comp("stacker", ["set"], 1, "bulk")])],
  ["opt", product("opt", "none", [comp("410", ["opt"], 10, "bulk"), comp("case", ["opt"], 1, "bulk", { inclusion_type: "optional" })])],
  ["frac", product("frac", "none", [comp("410", ["frac"], 0.07, "bulk")])],
  ["svc", product("svc", "none", [comp("labor", ["svc"], 1, "bulk", { type: "service" })])],
]);

/** The keys every line input row states (ruling 204), keyed by its product (W4K). */
const rowHead = (product: string) => ({
  uid: product,
  path: [PAIR_A, product],
  description: "",
  zero_priced: null,
  quantity_per_parent: null,
  uid_tracking_category: null,
  uid_tax_class_override: null,
});
/** A flat STATED line input's price: every key stated, the formula by its snapshot (R3). */
const statedInputPrice = (stated_cents: number) => ({
  price_formula: FIXED,
  rates: [],
  discount: null,
  replacement_cents: null,
  stated_cents,
});

/** A buy line keyed by its product (W4K), as a client sends it: a full row (ruling 204). */
const buy = (
  product: string,
  quantity: number,
  stated_cents: number,
  over: Partial<PurchaseSaleItemInputType> = {},
): PurchaseSaleItemInputType => ({
  type: "sale",
  ...rowHead(product),
  quantity,
  ledger_account: 1999,
  landed_costs: [],
  price: statedInputPrice(stated_cents),
  ...over,
});

Deno.test("expandPurchaseItems: a stocked product passes through unchanged", () => {
  const items = [buy("410", 7, 700, { description: "" })];
  assertEquals(expandPurchaseItems(items, CATALOG), { ok: true, items });
});

Deno.test("expandPurchaseItems: a pack becomes its stocked component at ×N, carrying the pack's amount, keyed by the component (W4K)", () => {
  const result = expandPurchaseItems([buy("118", 12, 36_000)], CATALOG);
  assertEquals(result, { ok: true, items: [buy("410", 480, 36_000)] });
  assert(result.ok);
  const [row] = result.items;
  assertEquals([row.uid, row.path], ["410", [PAIR_A, "410"]]);
});

Deno.test("expandPurchaseItems: a nested pack reaches the stocked leaf through the uncounted middle", () => {
  assertEquals(expandPurchaseItems([buy("353", 1, 9_000)], CATALOG), { ok: true, items: [buy("410", 240, 9_000)] });
});

Deno.test("expandPurchaseItems: the walk stops at the first counted node, not the uncounted leaf below it", () => {
  assertEquals(expandPurchaseItems([buy("611", 2, 50_000)], CATALOG), { ok: true, items: [buy("case", 80, 50_000)] });
});

Deno.test("expandPurchaseItems: a counted node under a counted node is not a second frontier node", () => {
  assertEquals(expandPurchaseItems([buy("crate", 3, 600)], CATALOG), { ok: true, items: [buy("case", 6, 600)] });
});

Deno.test("expandPurchaseItems: an optional component is not part of the pack", () => {
  assertEquals(expandPurchaseItems([buy("opt", 3, 300)], CATALOG), { ok: true, items: [buy("410", 30, 300)] });
});

Deno.test("expandPurchaseItems: the ratio ceils once in integers — 0.07 × 100 is 7, not 8", () => {
  const result = expandPurchaseItems([buy("frac", 100, 100)], CATALOG);
  assert(result.ok);
  const [row] = result.items;
  assert("quantity" in row);
  assertEquals(row.quantity, 7);
});

// The expansion does not merge (D2). Keyed by product (W4K), the two rows share a path, which the
// writer's `itemArrayIssues` uniqueness then refuses, as an order's would.
Deno.test("expandPurchaseItems: a pack onto a product the group already holds is a second row at one path, never merged here", () => {
  const result = expandPurchaseItems([buy("410", 20, 1_000), buy("118", 2, 6_000)], CATALOG);
  assertEquals(result, { ok: true, items: [buy("410", 20, 1_000), buy("410", 80, 6_000)] });
});

Deno.test("expandPurchaseItems: refuses a pack with no stocked component — it would receive nothing", () => {
  for (const uid of ["bare", "hollow", "svc"]) {
    const result = expandPurchaseItems([buy(uid, 1, 100)], CATALOG);
    assert(!result.ok, uid);
    assertEquals(result.refusal.reason, "no_stocked_component", uid);
    assertEquals(result.refusal.uid_product, uid);
  }
});

Deno.test("expandPurchaseItems: refuses a kit of several stocked products — one amount has no split rule", () => {
  const result = expandPurchaseItems([buy("set", 1, 100)], CATALOG);
  assert(!result.ok);
  assertEquals(result.refusal.reason, "several_stocked_components");
  assert(result.refusal.message.includes("hanger") && result.refusal.message.includes("stacker"));
});

Deno.test("expandPurchaseItems: a product the caller did not read is the caller's bug, thrown", () => {
  assertThrows(() => expandPurchaseItems([buy("nope", 1, 1)], CATALOG));
});

Deno.test("expandPurchaseItems: a subrent pack expands carrying its price and orders; a divider and a charge pass through", () => {
  const sub: PurchaseRowInputType = {
    type: "rental",
    ...rowHead("118"),
    quantity: 1,
    ledger_account: 5100,
    price: statedInputPrice(900),
    uid_orders: [ORDER_1074],
    exchanged_for: [],
  };
  const other: PurchaseRowInputType[] = [
    { type: "destination", uid: PAIR_A, path: [PAIR_A], name: "", description: "" },
    { type: "service", ...rowHead(iuid(3)), name: "Freight", quantity: 1, ledger_account: 5300, price: statedInputPrice(1) },
  ];
  assertEquals(expandPurchaseItems([sub, ...other], CATALOG), {
    ok: true,
    items: [{ ...sub, uid: "410", path: [PAIR_A, "410"], quantity: 40 }, ...other],
  });
});

Deno.test("expandPurchaseItems: landed costs ride a pack onto its component", () => {
  const freight = { description: "Freight", amount_cents: 500, uid_purchase_bill: null };
  assertEquals(expandPurchaseItems([buy("118", 1, 900, { landed_costs: [freight] })], CATALOG), {
    ok: true,
    items: [buy("410", 40, 900, { landed_costs: [freight] })],
  });
});

// ── landed cost (api-cloudrun#1227) ──────────────────────────────────

/**
 * The largest-remainder oracle, by PROPERTY rather than by construction: Σ is
 * the total, each share is within one cent of its exact quota `T·w/W`, and no
 * share rounded down has a larger fractional remainder than a share rounded
 * up. All checked by cross-multiplication, so it never computes a share itself.
 */
function largestRemainderViolation(total: bigint, weights: bigint[], shares: bigint[]): string | null {
  const W = weights.reduce((a, w) => a + w, 0n);
  if (shares.reduce((a, s) => a + s, 0n) !== total) return `Σ ${shares.join("+")} ≠ ${total}`;
  let maxDownFrac = -1n;
  let minUpFrac = W + 1n;
  for (let i = 0; i < weights.length; i++) {
    const exact = total * weights[i]; // the quota, scaled by W
    const scaled = shares[i] * W;
    if (scaled - exact >= W || exact - scaled >= W) return `share ${i} = ${shares[i]} is a cent or more from ${exact}/${W}`;
    if (weights[i] === 0n && shares[i] !== 0n) return `zero weight ${i} got ${shares[i]}`;
    if (scaled < exact) maxDownFrac = exact - scaled > maxDownFrac ? exact - scaled : maxDownFrac;
    if (scaled > exact) {
      const frac = exact - (scaled - W); // its remainder before the +1
      minUpFrac = frac < minUpFrac ? frac : minUpFrac;
    }
  }
  if (maxDownFrac > minUpFrac) return `a share rounded down holds remainder ${maxDownFrac} > an up-rounded ${minUpFrac}`;
  return null;
}

function randomWeights(rand: () => number): bigint[] {
  const n = 1 + Math.floor(rand() * 12);
  const ws: bigint[] = Array.from({ length: n }, () => (rand() < 0.15 ? 0n : BigInt(Math.floor(rand() * 5_000_000))));
  if (!ws.some((w) => w > 0n)) ws[0] = 1n;
  return ws;
}

Deno.test("apportionCents: over 200k random splits, Σ is exact and the split is largest-remainder", () => {
  const rand = mulberry32(1227);
  let failure: string | null = null;
  let withRemainder = 0;
  let withZeroWeight = 0;
  for (let draw = 0; draw < DRAWS && failure === null; draw++) {
    const total = BigInt(Math.floor(rand() * 2_000_000));
    const weights = randomWeights(rand);
    const shares = apportionCents(total, weights);
    const v = largestRemainderViolation(total, weights, shares);
    if (v !== null) failure = `draw ${draw}: ${v}`;
    const W = weights.reduce((a, w) => a + w, 0n);
    if (weights.some((w, i) => shares[i] * W > total * w)) withRemainder++;
    if (weights.some((w) => w === 0n)) withZeroWeight++;
  }
  assertEquals(failure, null);
  // The domain, asserted apart from correctness: an evenly-dividing corpus
  // exercises none of the remainder handout.
  assert(withRemainder > DRAWS / 2, `only ${withRemainder} draws handed out a remainder cent`);
  assert(withZeroWeight > DRAWS / 10, `only ${withZeroWeight} draws carried a zero weight`);
});

Deno.test("apportionCents companion: rounding each share on its own does NOT conserve — the sweep above can fail", () => {
  const rand = mulberry32(1227);
  let drifted = 0;
  for (let draw = 0; draw < 20_000; draw++) {
    const total = BigInt(Math.floor(rand() * 2_000_000));
    const weights = randomWeights(rand);
    const W = weights.reduce((a, w) => a + w, 0n);
    const perShare = weights.map((w) => halfUpByRemainder(total * w, W));
    if (largestRemainderViolation(total, weights, perShare) !== null) drifted++;
  }
  assert(drifted > 1_000, `per-share rounding failed the oracle on only ${drifted} of 20,000 splits`);
  assertEquals(apportionCents(100n, [1n, 1n, 1n]), [34n, 33n, 33n]);
  assertEquals([1n, 1n, 1n].map((w) => halfUpByRemainder(100n * w, 3n)), [33n, 33n, 33n]);
});

Deno.test("apportionCents: refuses a split over nothing, or a negative", () => {
  assertThrows(() => apportionCents(100n, [0n, 0n]), RangeError);
  assertThrows(() => apportionCents(100n, []), RangeError);
  assertThrows(() => apportionCents(-1n, [1n]), RangeError);
  assertThrows(() => apportionCents(100n, [1n, -1n]), RangeError);
  assertEquals(apportionCents(0n, [3n, 1n]), [0n, 0n]);
  assertEquals(apportionCents(10_000n, [3n, 0n, 1n]), [7_500n, 0n, 2_500n]);
});

const entry = (over: Partial<PurchaseLandedCost> = {}): PurchaseLandedCost => ({
  uid: "8c1e2a4f-0000-4000-8000-000000000001",
  description: "Freight",
  amount_cents: 10_000,
  quantity: 3,
  received_at_entry: 0,
  uid_purchase_bill: null,
  ...over,
});

/**
 * Receive along `path` (signed steps: a negative is a reversal) the way the api
 * prices it — the cumulative target minus the journal — and return the journal.
 */
function journalAlong(l: PurchaseSaleItem, path: number[]): number[] {
  const journal: number[] = [];
  let received = 0;
  for (const step of path) {
    received += step;
    const sum = journal.reduce((a, c) => a + c, 0);
    journal.push(purchaseLineReceiptTargetCents(l, received) - sum);
  }
  return journal;
}

Deno.test("landed cost: $100 over two lines, two partial receipts each — Σ receipts is goods + $100 exactly", () => {
  const a = line({ uid: "testprod1000000000aa", path: [D, "testprod1000000000aa"], quantity: 4, amount_cents: 40_000 });
  const b = line({ uid: "testprod1000000000bb", path: [D, "testprod1000000000bb"], quantity: 3, amount_cents: 20_000 });
  const split = allocateLandedCostCents(10_000, [{ line: a, received: 0 }, { line: b, received: 0 }]);
  assertEquals(split, [6_667, 3_333]);
  const withA = { ...a, landed_costs: [entry({ amount_cents: split[0], quantity: 4 })] };
  const withB = { ...b, landed_costs: [entry({ amount_cents: split[1], quantity: 3 })] };
  const ja = journalAlong(withA, [1, 3]);
  const jb = journalAlong(withB, [2, 1]);
  assertEquals(ja.reduce((s, c) => s + c, 0) + jb.reduce((s, c) => s + c, 0), 40_000 + 20_000 + 10_000);
  // Every receipt carries its share, not just the last — the `(before, after]`
  // partial on top of the journal subtraction would have priced receipt 1 at
  // its goods alone.
  assertEquals(ja, [10_000 + 1_667, 30_000 + 5_000]);
});

Deno.test("landed cost: an entry made mid-receipt prices only the units received after it", () => {
  // 2 of 5 already in when $30 freight is entered over the other 3.
  const l = line({ quantity: 5, amount_cents: 5_000, landed_costs: [entry({ amount_cents: 3_000, quantity: 3, received_at_entry: 2 })] });
  assertEquals(purchaseLineReceiptTargetCents(l, 2), 2_000);
  assertEquals(purchaseLineReceiptTargetCents(l, 3), 3_000 + 1_000);
  assertEquals(purchaseLineReceiptTargetCents(l, 5), 5_000 + 3_000);
  // Reversing back past the entry clamps at 0 — those units never carried it.
  assertEquals(landedUnitsPriced(l.landed_costs![0], 1), 0);
  assertEquals(purchaseLineReceiptTargetCents(l, 1), 1_000);
});

Deno.test("landed cost: over 50k random lines, entries and receipt paths WITH reversals, the journal always equals the target and a full receipt lands every cent", () => {
  const rand = mulberry32(12270);
  let failure: string | null = null;
  let reversals = 0;
  let crossingReversals = 0;
  for (let draw = 0; draw < 50_000 && failure === null; draw++) {
    const quantity = 1 + Math.floor(rand() * 60);
    const received0 = Math.floor(rand() * quantity);
    const entries = Array.from({ length: Math.floor(rand() * 3) }, (_, k) =>
      entry({
        uid: `8c1e2a4f-0000-4000-8000-00000000000${k}`,
        amount_cents: 1 + Math.floor(rand() * 500_000),
        quantity: quantity - received0,
        received_at_entry: received0,
      }));
    const l = line({ quantity, amount_cents: Math.floor(rand() * 5_000_000), landed_costs: entries });
    // Walk 0 → quantity with occasional reversals, never below 0.
    const path: number[] = [];
    let at = 0;
    while (at < quantity) {
      if (at > 0 && rand() < 0.2) {
        const back = -(1 + Math.floor(rand() * at));
        if (at > received0 && at + back < received0) crossingReversals++;
        path.push(back);
        at += back;
        reversals++;
      } else {
        const step = 1 + Math.floor(rand() * (quantity - at));
        path.push(step);
        at += step;
      }
    }
    const journal = journalAlong(l, path);
    const sum = journal.reduce((a, c) => a + c, 0);
    const want = l.amount_cents + entries.reduce((a, e) => a + e.amount_cents, 0);
    if (sum !== want) failure = `draw ${draw}: Σ journal ${sum} ≠ ${want}`;
  }
  assertEquals(failure, null);
  assert(reversals > 10_000, `only ${reversals} reversals drawn`);
  assert(crossingReversals > 1_000, `only ${crossingReversals} reversals crossed an entry`);
});

Deno.test("landed cost companion: a (before, after] landed partial on top of the journal subtraction loses all but the last share", () => {
  // The spec's first form. If the sweep above could not tell it apart, it
  // would be guarding nothing.
  const l = line({ quantity: 2, amount_cents: 0, landed_costs: [entry({ amount_cents: 10_000, quantity: 2 })] });
  const wrongTarget = (before: number, after: number) =>
    share(l.amount_cents, l.quantity, 0, after) +
    share(10_000, 2, before, after);
  const journal: number[] = [];
  let before = 0;
  for (const after of [1, 2]) {
    journal.push(wrongTarget(before, after) - journal.reduce((a, c) => a + c, 0));
    before = after;
  }
  assertEquals(journal.reduce((a, c) => a + c, 0), 5_000, "the wrong form journals $50 of $100");
  assertEquals(journalAlong(l, [1, 1]).reduce((a, c) => a + c, 0), 10_000);
});

Deno.test("strandedLandedCents: 0 while units are to come; the unpriced share once a short close cuts them", () => {
  const e = entry({ amount_cents: 10_000, quantity: 4 });
  assertEquals(strandedLandedCents(line({ quantity: 4, landed_costs: [e] }), 1), 0);
  // Closed after 1 of 4: three quarters never arrives.
  assertEquals(strandedLandedCents(line({ quantity: 1, landed_costs: [e] }), 1), 7_500);
  // Received in full: nothing stranded.
  assertEquals(strandedLandedCents(line({ quantity: 4, landed_costs: [e] }), 4), 0);
  // No entries: nothing.
  assertEquals(strandedLandedCents(line({ quantity: 1 }), 1), 0);
});

Deno.test("isLandedCostFrozen: frozen once a receipt after the entry has priced it", () => {
  const e = entry({ received_at_entry: 2 });
  assertEquals(isLandedCostFrozen(e, 2), false);
  assertEquals(isLandedCostFrozen(e, 3), true);
  // A reversal back to the entry point thaws it: nothing priced it any more.
  assertEquals(isLandedCostFrozen(e, 1), false);
});

Deno.test("allocateLandedCostCents: weights are the value still to arrive, and a split over nothing is refused", () => {
  const half = { line: line({ quantity: 4, amount_cents: 40_000 }), received: 2 };
  assertEquals(landedCostWeightCents(half.line, half.received), 20_000);
  const done = { line: line({ quantity: 2, amount_cents: 10_000 }), received: 2 };
  assertEquals(allocateLandedCostCents(5_000, [half, done]), [5_000, 0]);
  assertThrows(() => allocateLandedCostCents(5_000, [done]), RangeError);
});

Deno.test("PurchaseSchema: a landed cost's own refines, one field at a time", () => {
  const at = (e: PurchaseLandedCost) => issuePaths(PurchaseSchema, purchase({ items: [line({ landed_costs: [e] })] }));
  assertEquals(issuePaths(PurchaseSchema, purchase({ items: [line({ landed_costs: [entry()] })] })), []);
  assertEquals(at(entry({ amount_cents: 0 })), ["items.1.landed_costs.0.amount_cents"]);
  assertEquals(at(entry({ quantity: 0 })), ["items.1.landed_costs.0.quantity"]);
  assertEquals(at(entry({ quantity: 2, received_at_entry: 2 })), ["items.1.landed_costs.0.quantity"]);
  assertEquals(at(entry({ uid: "not-a-uuid" })), ["items.1.landed_costs.0.uid"]);
  assertEquals(
    issuePaths(PurchaseSchema, purchase({ items: [line({ landed_costs: [entry(), entry({ quantity: 1 })] })] })),
    ["items.1.landed_costs.1.uid"],
  );
});

Deno.test("landed cost inputs: a subrent item cannot carry them; a buy item input refuses a uid named twice", () => {
  const sub = PurchaseItemInput.safeParse({
    ...purchaseLineInput("rental", { ...keyedHead(2), quantity: 1 }),
    landed_costs: [{ description: "Freight", amount_cents: 1, uid_purchase_bill: null }],
  });
  // Non-strict input: the key strips, and the subrent arm has no place to keep it.
  assert(sub.success);
  assertEquals("landed_costs" in sub.data, false);
  const twice = PurchaseItemInput.safeParse({
    ...buyInput,
    landed_costs: [
      { uid: entry().uid, description: "Freight", amount_cents: 1, uid_purchase_bill: null },
      { uid: entry().uid, description: "Duty", amount_cents: 1, uid_purchase_bill: null },
    ],
  });
  assert(!twice.success);
  assertEquals(twice.error.issues.map((i) => i.path.join(".")), ["landed_costs.1.uid"]);
});

// ── a stated flat line's net (Phase 2 ruling 7; the one function since 6e-0b1 S3) ─────────────────────────


/** Seeded LCG — corpora are reproducible, never `Math.random()`. */
function flatMoneyLcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
}

/** Exact oracle: round(gross × (100 − rate) ÷ 100) half away from zero, by floor-and-compare, on 4dp rates. */
function exactPercentNet(gross: number, rate4dp: number): number {
  const num = BigInt(gross) * (1_000_000n - BigInt(rate4dp));
  const den = 1_000_000n;
  const q = num / den;
  const r = num - q * den;
  return Number(2n * r >= den ? q + 1n : q);
}

Deno.test("stated flat line money: percent net matches an exact oracle over 100k lines; the quantized ratio disagrees", () => {
  const rand = flatMoneyLcg(77);
  let wrong = 0;
  let companionWrong = 0;
  let discounted = 0;
  for (let i = 0; i < 100_000; i++) {
    const gross = 1 + Math.floor(rand() * 5_000_000);
    const rate4dp = Math.floor(rand() * 1_000_000); // 0.0000 … 99.9999 %
    const rate = rate4dp / 10_000;
    const got = flatMoney(gross, 1 + Math.floor(rand() * 50), { rate, type: "percent" });
    const want = exactPercentNet(gross, rate4dp);
    if (got.amount_cents !== want) wrong++;
    if (got.discount!.amount_cents !== gross - got.amount_cents) wrong++;
    if (want !== gross) discounted++;
    // Companion: the ratio quantized to 2dp, then applied (cfs-money form B).
    const factor = Math.round((100 - rate) / 100 * 100) / 100;
    if (Math.round(gross * factor) !== want) companionWrong++;
  }
  assertEquals(wrong, 0);
  assert(discounted > 90_000, `the discount arm barely ran: ${discounted}`);
  assert(companionWrong > 50_000, `quantized-ratio companion stopped discriminating: ${companionWrong}`);
});

Deno.test("stated flat line money: a flat discount is cents per unit × quantity; none is the gross", () => {
  assertEquals(flatMoney(61_718, 288, null), { amount_cents: 61_718, discount: null });
  // $0.10 off each of 288 units = $28.80.
  assertEquals(flatMoney(61_718, 288, { rate: 0.1, type: "flat" }), {
    amount_cents: 61_718 - 2_880,
    discount: { rate: 0.1, type: "flat", amount_cents: 2_880 },
  });
  // 10% of $617.18 = $61.718 → $61.72 off, half away from zero.
  assertEquals(flatMoney(61_718, 288, { rate: 10, type: "percent" }).amount_cents, 55_546);
  assertThrows(() => flatMoney(100.5, 1, null));
});

Deno.test("PurchaseSchema: a stored line holds at least 1 — a line cut to 0 is removed (ruling 47)", () => {
  assertEquals(issuePaths(PurchaseSchema, withItems([line({ quantity: 0, amount_cents: 0 })])).includes("items.1.quantity"), true);
  assertEquals(issuePaths(PurchaseSchema, withItems([freight({ quantity: 0, amount_cents: 0 })])).includes("items.1.quantity"), true);
});

Deno.test("landedCostWeightCents: a line with nothing left to arrive weighs nothing, an over-receipt included", () => {
  assertEquals(landedCostWeightCents(line({ quantity: 2, amount_cents: 1_000 }), 2), 0);
  assertEquals(landedCostWeightCents(line({ quantity: 2, amount_cents: 1_000 }), 3), 0);
});

Deno.test("costedProductUid: a placed charge costs the line above it; a top-level charge has none (C15, rulings 70-71)", () => {
  const PO = "testpurch00000000001";
  const LEG = "11111111-1111-4111-8111-111111111111";
  const GROUP = "22222222-2222-4222-8222-222222222222";
  const HOTSPOT = "testprod00000000hot1";
  const SIM = "testprod00000000sim1";
  const KIT = "testprod00000000kit1";
  const FREIGHT = "custom-33333333-3333-4333-8333-333333333333";
  const CARRIER = "custom-44444444-4444-4444-8444-444444444444";
  const rows = [
    { type: "destination", uid: LEG, path: [LEG] },
    { type: "group", uid: GROUP, path: [LEG, GROUP] },
    { type: "rental", uid: HOTSPOT, path: [LEG, GROUP, HOTSPOT] },
    { type: "rental", uid: SIM, path: [LEG, GROUP, HOTSPOT, SIM] },
    { type: "service", uid: FREIGHT, path: [LEG, GROUP, HOTSPOT, FREIGHT] },
    { type: "service", uid: CARRIER, path: [LEG, CARRIER] },
    { type: "sale", uid: KIT, path: [LEG, KIT] },
    { type: "service", uid: FREIGHT, path: [LEG, KIT, FREIGHT] },
  ];
  // Placed under the subrent row: through the group divider, which is skipped.
  assertEquals(costedProductUid(rows[4], rows), HOTSPOT);
  // A component's costed product is the row it is a component of.
  assertEquals(costedProductUid(rows[3], rows), HOTSPOT);
  // A kit header counts: it names its product.
  assertEquals(costedProductUid(rows[7], rows), KIT);
  // Top-level (only dividers above): null, and the caller takes the line's own product.
  assertEquals(costedProductUid(rows[5], rows), null);
  assertEquals(costedProductUid(rows[2], rows), null, "a top-level product row costs nothing above it");

  // A bill row sits under the purchase divider; joined to the PURCHASE's rows it
  // passes its path relative to its purchase block.
  const billRow = { type: "service", uid: FREIGHT, path: [PO, LEG, GROUP, HOTSPOT, FREIGHT] };
  assertEquals(costedProductUid({ path: billRow.path.slice(1) }, rows), HOTSPOT);
  // Walked within the bill's own rows, the purchase divider is skipped too.
  const billRows = [{ type: "purchase", uid: PO, path: [PO] }, ...rows.map((r) => ({ ...r, path: [PO, ...r.path] }))];
  assertEquals(costedProductUid(billRow, billRows), HOTSPOT);
  // Unrelated path spaces never match: an unrelativized bill row against purchase rows finds nothing.
  assertEquals(costedProductUid(billRow, rows), null);
});

Deno.test("PurchaseCreditSchema: a credit row carries substituted_for and exchanged_for as its bill row states them (C16)", () => {
  const X = billItem().path;
  const row = billItem({
    quantity: 1,
    amount_cents: 46995,
    substituted_for: [{ path: X.slice(1), quantity: 1 }],
    exchanged_for: [{ path: X.slice(1), quantity: 1, reason: "damaged" }],
  });
  assertEquals(
    issuePaths(PurchaseCreditSchema, credit({ items: [row] })).filter((p) => p.endsWith("substituted_for") || p.endsWith("exchanged_for")),
    [],
  );
});

Deno.test("lineProductUid — the product a payable line names is its uid, and a custom- line names none (ruling 67)", () => {
  assertEquals(lineProductUid({ uid: "prodA" }), "prodA");
  assertEquals(lineProductUid({ uid: "custom-0b2a6f1e-6a7d-4e8b-9c1d-2f3a4b5c6d7e" }), undefined);
});

// ── price.stated_cents on the inputs (one-document-model 6e-0b1, core beta B) ──

Deno.test("PurchaseItemInput: a Buy states its gross as price.stated_cents, and an echoed amount_cents is stripped", () => {
  const { price: _p, ...bare } = buyInput;
  const noGross = { ...buyInput, price: { ...buyInput.price, stated_cents: null } };
  assertEquals(issuePaths(PurchaseItemInput, buyInput), [], "control: the stated gross");
  // An omitted price is the input parse's 400 (ruling 204), never a keep.
  assertEquals(issuePaths(PurchaseItemInput, bare), ["price"], "a row states its price");
  assertEquals(issuePaths(PurchaseItemInput, noGross), ["price.stated_cents"], "a Buy states its gross or its rates");
  // The retired input: a stored line's derived `amount_cents` echoed back is
  // stripped, never read as the gross, so it cannot stand in for one.
  assertEquals(issuePaths(PurchaseItemInput, { ...noGross, amount_cents: 100 }), ["price.stated_cents"]);
  const parsed = PurchaseItemInput.parse({ ...buyInput, amount_cents: 999 });
  assertEquals("amount_cents" in parsed, false, "stripped");
  assertEquals(parsed.price.stated_cents, 100);
  // A charge states its gross or `null` (a rate charge); it never omits the key.
  const charge = purchaseLineInput("service", { ...lineHead(5), name: "Freight", ledger_account: 5100, price: { stated_cents: null } });
  assertEquals(issuePaths(PurchaseItemInput, charge), []);
  assertEquals(issuePaths(PurchaseItemInput, { ...charge, price: { ...charge.price, stated_cents: 6 } }), []);
});

Deno.test("PurchaseBillRowInput: a row's gross is price.stated_cents, and an echoed amount_cents is stripped", () => {
  const row = billProductLineInput("sale", { ...keyedHead(1), price: { stated_cents: 100 } });
  assertEquals(issuePaths(PurchaseBillRowInput, row), []);
  // A bare row is a 400 now (ruling 204): it no longer keeps the stored gross.
  assert(issuePaths(PurchaseBillRowInput, { type: "sale", ...keyedHead(1) }).includes("price"));
  const parsed = PurchaseBillRowInput.parse({ ...row, amount_cents: 100, price: { ...row.price, stated_cents: 99 } });
  assertEquals("amount_cents" in parsed, false, "stripped");
});

Deno.test("PurchaseCreditItemInput: the memo is price.stated_cents, and amount_cents is stripped (6e-0b1 D4)", () => {
  const credit = { path_source_item: ["abcdefghij0123456789"], quantity: 1 };
  assertEquals(issuePaths(PurchaseCreditItemInput, credit), [], "no memo: the default partition");
  assertEquals(issuePaths(PurchaseCreditItemInput, { ...credit, price: { stated_cents: 700 } }), []);
  const parsed = PurchaseCreditItemInput.parse({ ...credit, amount_cents: 700 });
  assertEquals("amount_cents" in parsed, false, "stripped");
  assertEquals(creditItemMemoCents(parsed), undefined, "a stripped amount states no memo");
  assertEquals(creditItemMemoCents({ price: { stated_cents: 700 } }), 700);
  assertEquals(creditItemMemoCents({ price: { stated_cents: null } }), undefined);
  assertEquals(creditItemMemoCents({}), undefined);
});

Deno.test("one liveness rule per role, read off the status contracts (rulings 162, 171)", () => {
  // A billing document is in the credit pool exactly when it is live in Xero.
  for (const status of ["draft", "issued", "part_paid", "paid", "credited", "void"] as const) {
    assertEquals(billingInCreditPool({ status }), INVOICE_STATUS_CONTRACTS[status].live_in_xero, status);
  }
  assertEquals([billingInCreditPool({ status: "draft" }), billingInCreditPool({ status: "void" })], [false, false]);
  // A credit is live when issued or applied; a draft and a void one are not.
  assertEquals(
    (["draft", "issued", "applied", "void"] as const).map((status) => creditIsLive({ status })),
    [false, true, true, false],
  );
  assertEquals([billingInCreditPool({ status: "nonsense" }), creditIsLive({ status: "nonsense" })], [false, false]);
});

Deno.test("CreateCreditNoteInput: AR credit notes are raised from billing by uid_billing, on core's fragments (ruling 169)", () => {
  const INV = "testinvoice000000001";
  const ok = {
    uid_billing: INV,
    reason: "correction",
    date: "2026-10-01T00:00:00.000-05:00",
    items: [{ path_billing_item: [iuid(1)], quantity: 1, ledger_account: 4000 }],
    uuid_session: SESSION,
  };
  assertEquals(issuePaths(CreateCreditNoteInput, ok), []);
  // The retired name is STRIPPED, so a manager may send both across the rename,
  // and a body carrying only the retired name is a 400 naming uid_billing.
  const { uid_billing: _u, ...retired } = ok;
  assertEquals(issuePaths(CreateCreditNoteInput, { ...ok, uid_invoice: INV }), []);
  assertEquals(issuePaths(CreateCreditNoteInput, { ...retired, uid_invoice: INV }), ["uid_billing"]);
  // A calendar date needs an offset: a bare day is refused, as every business datetime is.
  assertEquals(issuePaths(CreateCreditNoteInput, { ...ok, date: "2026-10-01" }), ["date"]);
  assertEquals(issuePaths(CreateCreditNoteInput, { ...ok, items: [] }), ["items"]);
  assertEquals(issuePaths(CreateCreditNoteInput, { ...ok, items: [{ path_billing_item: [iuid(1)], quantity: 1.5 }] }), ["items.0.quantity"]);
});

Deno.test("PurchaseSchema: initiated_by is required-nullable, and query_by_contacts mirrors it", () => {
  const C = "testcontact100000000";
  assertEquals(PurchaseSchema.safeParse(purchase({ initiated_by: { uid: C, name: "Sam" }, query_by_contacts: [C] })).success, true);
  const stale = PurchaseSchema.safeParse(purchase({ initiated_by: { uid: C, name: "Sam" } }));
  assertEquals(stale.success ? [] : stale.error.issues.map((i) => i.path.join(".")), ["query_by_contacts"]);
  const { initiated_by: _i, ...without } = purchase();
  assertEquals(PurchaseSchema.safeParse(without).success, false);
});

Deno.test("PurchaseSchema: query_by_contacts also lists every endpoint contact (api-cloudrun#1659)", () => {
  const C = "testcontact100000000";
  const E = "testcontact200000000";
  const base = purchase();
  const pair = base.destinations[0];
  const contact = { uid: E, first_name: "Eve", middle_name: null, last_name: null, pronunciation: null, name: "Eve", phones: [] };
  const named = { ...pair, delivery: { ...pair.delivery, contact } };
  const paths = (over: Record<string, unknown>) => {
    const r = PurchaseSchema.safeParse(purchase({ destinations: [named], ...over }));
    return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
  };
  assertEquals(paths({ query_by_contacts: [E] }), [], "an endpoint contact is mirrored");
  assertEquals(paths({ query_by_contacts: [] }), ["query_by_contacts"], "an endpoint contact the index misses is refused");
  assertEquals(paths({ initiated_by: { uid: C, name: "Sam" }, query_by_contacts: [E, C] }), []);
  assertEquals(paths({ initiated_by: { uid: C, name: "Sam" }, query_by_contacts: [C] }), ["query_by_contacts"]);
  // The shared builder keeps one entry per place a contact appears.
  assertEquals(paths({ initiated_by: { uid: E, name: "Eve" }, query_by_contacts: [E, E] }), [], "a repeat is not a difference");
});
