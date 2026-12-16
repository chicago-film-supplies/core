import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  calculateItemPrice,
  calculateReplacementTotals,
  calculateTransactionFeeAmountCents,
  isPreTaxItem,
  type LineItem,
  rederiveDocumentTotalsForAudit,
} from "../src/utils/orders.ts";
import {
  invoiceExtensionSections,
  type PriceDocumentContext,
  priceCreditNote,
  type PayableLine,
  priceDocument,
  priceInvoiceDocument,
  priceOrderDocument,
  pricePayableDocument,
  sumPricedLines,
  invoiceRepriceRefusal,
} from "../src/utils/price-document.ts";
import { linePairs } from "./helpers/charge-windows.ts";
import { businessDayWindows, fdwCounts, FORMULAS, legacyPrice as legacyLinePrice, tier } from "./helpers/formulas.ts";
import { assignLineTaxes, type DocumentTaxContext, type TaxDestination } from "../src/utils/taxes.ts";
import { pricingTaxesOf, type TaxCatalog } from "../src/utils/tax-classes.ts";
import { type LegacyTax, type LegacyTaxRow, migrateLegacyTaxCatalog } from "./helpers/legacyTaxCatalog.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";
import { orderLine } from "./helpers/lines.ts";

// Unstamped on purpose: the pricer derives the class for an unstamped line, a state
// the STORED schema forbids and a priceDocument INPUT legitimately holds.
const lineItemBase = orderLine({ uid_tax_class: "" });
const priceBase = lineItemBase.price;

const CATALOG: LegacyTax[] = [
  { uid: "frankfort-tax", name: "Frankfort Sales Tax", rate: 8, type: "percent", jurisdiction: "frankfort", item_types: ["rental", "sale", "replacement"], applied_from: "2026-01-01T00:00:00.000-06:00", applied_to: null },
  { uid: "chi-rental-tax", name: "Chicago Rental Tax", rate: 15, type: "percent", jurisdiction: "chicago", item_types: ["rental"], applied_from: "2026-01-01T00:00:00.000-06:00", applied_to: null },
  { uid: "chi-sales-tax", name: "Chicago Sales Tax", rate: 10.5, type: "percent", jurisdiction: "chicago", item_types: ["sale", "replacement"], applied_from: "2020-01-01T00:00:00.000-06:00", applied_to: null },
];

function catalogOf(taxes: LegacyTax[]): TaxCatalog {
  let n = 0;
  const docs = taxes.map((t) => ({
    crms_id: null,
    effective_from: null,
    applied_from_fs: mockTimestamp,
    applied_to_fs: null,
    xero_components: [],
    xero_tax_type: null,
    xero_account_code: null,
    xero_item_code: null,
    version: 0,
    ...t,
  }) as unknown as LegacyTaxRow);
  return migrateLegacyTaxCatalog(docs, { codes: [], rates: [], classes: [] }, {
    actor: { uid: "testuser100000000000", name: "Test User" },
    now: mockTimestamp,
    mintUid: () => `fixture${String(++n).padStart(13, "0")}`,
  });
}
const CAT = catalogOf(CATALOG);

const at = (city: string): TaxDestination => ({ uid: null, jurisdiction: undefined, delivery: { uid: null, address: { city, region: "IL" } } });

const taxCtx = (city = "Chicago", exempt = false): DocumentTaxContext => ({
  destinations: [at(city)],
  origin: "chicago",
  side: "receivable",
  exempt,
  catalog: CAT,
  asOf: "2026-07-02T00:00:00.000-05:00",
});

const ORDER: PriceDocumentContext["document"] = { kind: "order", status: "draft", stored_items: [] };
/**
 * `ctx()` leaves `charge_windows` to {@link priceDoc}, which gives every rental
 * line its own single-window pair holding the line's days, so a test keeps the
 * days it gives a line. The charge-window tests build their own pairs.
 */
const ctx = (over: Partial<PriceDocumentContext> = {}): PriceDocumentContext => ({
  document: ORDER,
  tax: taxCtx(),
  charge_windows: LINE_PAIRS,
  formulas: FORMULAS,
  holidays: [],
  ...over,
});
const LINE_PAIRS: PriceDocumentContext["charge_windows"] = [];
const priceDoc = (items: LineItem[], c: PriceDocumentContext) =>
  priceDocument(items, c.charge_windows === LINE_PAIRS ? { ...c, charge_windows: linePairs(items, invoiceExtensionSections(items as unknown as Parameters<typeof invoiceExtensionSections>[0])) } : c);

let uidSeq = 0;
function line(over: Partial<LineItem> = {}, price: Record<string, unknown> = {}): LineItem {
  return {
    ...lineItemBase,
    uid: `line-${++uidSeq}`,
    name: "Test Item",
    type: "rental",
    quantity: 1,
    path: [`line-${uidSeq}`],
    ...over,
    price: { ...priceBase, ...legacyLinePrice({ base_cents: 10000, chargeable_days: 5, formula: "five_day_week", taxes: [], ...price }) },
  } as unknown as LineItem;
}
function fee(over: Partial<LineItem> = {}, price: Record<string, unknown> = {}): LineItem {
  return line({ type: "transaction_fee", name: "Card Fee", ...over }, {
    formula: "percent_of_total", base_cents: 0, base_percent: 3, chargeable_days: null, replacement_cents: null, ...price,
  });
}
const p = (it: LineItem) => it.price as unknown as {
  subtotal_cents: number; subtotal_discounted_cents: number; total_cents: number;
  discount: { amount_cents: number } | null; taxes: { name: string; amount_cents: number }[];
};

// ── Hand-written expectations ─────────────────────────────────────

Deno.test("priceDocument: a percent fee is costed on subtotal + tax and STORED on its line (D6)", () => {
  // Rental 10000, Chicago Rental Tax 15% = 1500. Basis 11500; 3% = 345.
  const r = priceDoc([line(), fee()], ctx());
  assertEquals(p(r.items[0]).total_cents, 11500);
  assertEquals(p(r.items[1]), { ...p(r.items[1]), subtotal_cents: 345, subtotal_discounted_cents: 345, total_cents: 345, discount: null, taxes: [] });
  assertEquals(r.totals.transaction_fees.map((f) => [f.name, f.type, f.rate, f.amount_cents]), [["Card Fee", "percent", 3, 345]]);
  assertEquals(r.totals.subtotal_cents, 10000);
  assertEquals(r.totals.total_cents, 11845);
});

Deno.test("priceDocument: a flat fee keeps its pre-discount subtotal and its discount", () => {
  // Fixed 500 with 10% off: subtotal 500, discounted 450, discount 50, no tax.
  const r = priceDoc(
    [line(), fee({}, { formula: "fixed", base_cents: 500, base_percent: null, discount: { type: "percent", rate: 10, amount_cents: 0 } })],
    ctx(),
  );
  const f = p(r.items[1]);
  assertEquals([f.subtotal_cents, f.subtotal_discounted_cents, f.discount?.amount_cents, f.total_cents], [500, 450, 50, 450]);
  assertEquals(r.totals.transaction_fees.map((x) => x.amount_cents), [450]);
  assertEquals(r.totals.total_cents, 11500 + 450);
});

Deno.test("priceDocument: a split bill — two invoices at 2 and 3 units total the order at 5", () => {
  const order = priceDoc([line({ quantity: 5 }, { base_cents: 1999 })], ctx());
  const inv = (q: number) => priceDoc([line({ quantity: q }, { base_cents: 1999 })], ctx({ document: { kind: "invoice", status: "draft", has_settlement: false } }));
  // 1999×2 = 3998 + 599.70→600 tax; 1999×3 = 5997 + 899.55→900 tax; order 9995 + 1499.25→1499.
  assertEquals(inv(2).totals.total_cents, 4598);
  assertEquals(inv(3).totals.total_cents, 6897);
  assertEquals(order.totals.total_cents, 11494);
  assertEquals(order.replacement_total_cents !== null, true);
  assertEquals(inv(2).replacement_total_cents, null);
});

Deno.test("priceDocument: an extension line bills its OWN added days with the week minimum skipped (D7)", () => {
  const section = (addedDays: number | null) => {
    const divider = {
      ...lineItemBase,
      uid: "dest-ext",
      type: "destination",
      name: "Extension",
      path: ["dest-ext"],
      path_extension_for: ["dest-order"],
    } as unknown as LineItem;
    // The section's writer STATES the added days, minimum skipped.
    const rental = line({ path: ["dest-ext", "r1"] }, { base_cents: 10000, counts: addedDays === null ? [] : fdwCounts(addedDays, { stated: true }) });
    const items = [divider, rental];
    // The section is read off the divider by `priceDocument` itself (6e-0b2 F5).
    return priceDoc(items, ctx({ document: { kind: "invoice", status: "draft", has_settlement: false } }));
  };
  // 10000 × days ÷ 5, then 15% tax. Billed 3 days, order now 7: the writer stored 2.
  assertEquals([p(section(2).items[1]).subtotal_cents, p(section(2).items[1]).total_cents], [4000, 4600]);
  assertEquals(section(2).totals.total_cents, 4600);
  // Idempotent: a re-price of the stored line reproduces the same money.
  assertEquals(p(priceDoc(section(2).items, ctx({ document: { kind: "invoice", status: "draft", has_settlement: false } })).items[1]).subtotal_cents, 4000);
  // The same line outside a section is charged its week minimum: 2 days → 10000.
  assertEquals(p(priceDoc([line({}, { chargeable_days: 2 })], ctx()).items[0]).subtotal_cents, 10000);
  // A section line with no counts has nothing to extend by.
  assertThrows(() => section(null), Error, "states no counts");
});

Deno.test("invoiceExtensionSections: only destination dividers carrying path_extension_for open a section", () => {
  assertEquals(
    invoiceExtensionSections([
      { type: "order", path: ["o"] },
      { type: "destination", path: ["o", "d"] },
      { type: "destination", path: ["o", "e"], path_extension_for: ["d"] },
      { type: "destination", path: ["o", "f"], path_extension_for: [] },
      { type: "rental", path: ["o", "e", "r"] },
    ]),
    [{ divider_path: ["o", "e"] }],
  );
});

Deno.test("priceDocument: an extension line prices at its stated counts, whatever its formula", () => {
  // A flat line in a section states `[{ flat, 1, 1 }]` like anywhere else; the
  // section writer never builds one, but pricing it is not a refusal (ruling 8:
  // the counts are the line's, not the section's).
  const divider = { ...lineItemBase, uid: "dx", type: "destination", name: "", path: ["dx"], path_extension_for: ["d"] } as unknown as LineItem;
  const r = priceDoc([divider, line({ type: "sale", path: ["dx", "s"] }, { formula: "fixed", base_cents: 700 })], ctx());
  assertEquals(p(r.items[1]).subtotal_cents, 700);
});

Deno.test("priceDocument: a settled invoice is refused (D3)", () => {
  for (const document of [
    { kind: "invoice", status: "part_paid", has_settlement: true },
    { kind: "invoice", status: "issued", has_settlement: true },
    { kind: "invoice", status: "paid", has_settlement: false },
  ] as const) {
    assertThrows(() => priceDoc([line()], ctx({ document })), Error, "settled");
  }
});

Deno.test("priceDocument: a void invoice is refused, even with no settlement (D3)", () => {
  assertThrows(() => priceDoc([line()], ctx({ document: { kind: "invoice", status: "void", has_settlement: false } })), Error, "void");
});

Deno.test("priceDocument: a percent fee line at quantity 2 is refused (D6)", () => {
  assertThrows(() => priceDoc([line(), fee({ quantity: 2 })], ctx()), Error, "quantity 1");
});

Deno.test("priceDocument: the input items are not mutated", () => {
  const items = [line(), fee()];
  const before = structuredClone(items);
  priceDoc(items, ctx());
  assertEquals(items, before);
});

// ── No freeze: every document takes the rate live at its own asOf (owner, 2026-09-15) ──

Deno.test("priceDocument: an ISSUED invoice and a DRAFT both take the rate whose window holds asOf", () => {
  // Chicago Sales Tax changed version on 2026-06-01: 10.25% then 10.5%.
  const versions = catalogOf([
    { uid: "chi-sales-old", name: "Chicago Sales Tax", rate: 10.25, type: "percent", jurisdiction: "chicago", item_types: ["sale", "replacement"], applied_from: "2020-01-01T00:00:00.000-06:00", applied_to: "2026-06-01T00:00:00.000-05:00" },
    { uid: "chi-sales-new", name: "Chicago Sales Tax", rate: 10.5, type: "percent", jurisdiction: "chicago", item_types: ["sale", "replacement"], applied_from: "2026-06-01T00:00:00.000-05:00", applied_to: null },
  ]);
  // A sale line stored at the OLD version; the document's asOf (2026-07-02) is inside the NEW window.
  const stored = () => [line({ type: "sale" }, {
    formula: "fixed", base_cents: 40000, chargeable_days: null,
    taxes: [{ uid: "chi-sales-old", name: "Chicago Sales Tax", rate: 10.25, type: "percent", amount_cents: 4100 }],
    taxes_base: [{ uid: "chi-sales-old", name: "Chicago Sales Tax", rate: 10.25, type: "percent" }],
  })];
  const price = (status: "draft" | "issued") =>
    priceDoc(stored(), ctx({ document: { kind: "invoice", status, has_settlement: false }, tax: { ...taxCtx(), catalog: versions } }));

  // The stored uid is not an input: the window decides, whatever the status. 40000 × 10.5% = 4200.
  for (const status of ["issued", "draft"] as const) {
    assertEquals(p(price(status).items[0]).taxes.map((t) => t.amount_cents), [4200]);
    assertEquals(price(status).totals.total_cents, 44200);
  }

  // The SAME document dated inside the old window takes the old rate: 40000 × 10.25% = 4100.
  const early = priceDoc(stored(), ctx({
    document: { kind: "invoice", status: "issued", has_settlement: false },
    tax: { ...taxCtx(), catalog: versions, asOf: "2026-05-15T00:00:00.000-05:00" },
  }));
  assertEquals(p(early.items[0]).taxes.map((t) => t.amount_cents), [4100]);
});

// ── Property sweep: the SUM equals today's re-pricing, on live documents ──

function lcg(seed: number) {
  let s = seed >>> 0;
  return (n: number) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s % n;
  };
}

/**
 * The pricing path `priceDocument` replaced, frozen here as a test oracle
 * (api-cloudrun#997 step 2 deleted `materializeDocumentTax` and the totals
 * functions): tax refs, then each pre-tax line re-priced by spread, then totals
 * RE-DERIVED from line inputs by the audit oracle. It shares the line pricer
 * with `priceDocument`, deliberately — what the sweep tests is the document
 * layer (stage order, fee costing, totals as a sum), not the line arithmetic,
 * which has its own exact-rational sweep in `orders.test.ts`.
 */
function legacyPrice(items: LineItem[], taxCtx: DocumentTaxContext) {
  const out = structuredClone(items);
  assignLineTaxes(out, taxCtx);
  const pricing = pricingTaxesOf(taxCtx.catalog);
  for (const item of out) {
    if (!isPreTaxItem(item)) continue;
    const computed = calculateItemPrice(item, pricing);
    item.price = { ...item.price, ...computed };
  }
  const totals = rederiveDocumentTotalsForAudit(out, pricing);
  return { items: out, totals, replacement_total_cents: calculateReplacementTotals(out, pricing).total_cents };
}

function generateDocument(rand: (n: number) => number): { items: LineItem[]; city: string; exempt: boolean } {
  const items: LineItem[] = [];
  const count = 1 + rand(8);
  for (let i = 0; i < count; i++) {
    const type = (["rental", "sale", "service"] as const)[rand(3)];
    const discount = rand(3) === 0
      ? (rand(2) === 0 ? { type: "percent", rate: rand(10000) / 100, amount_cents: 0 } : { type: "flat", rate: rand(5000) / 100, amount_cents: 0 })
      : null;
    items.push(line({ type, quantity: 1 + rand(40) }, {
      base_cents: rand(250000),
      chargeable_days: type === "rental" ? 1 + rand(30) : null,
      formula: type === "rental" ? "five_day_week" : "fixed",
      discount,
    }));
  }
  if (rand(2) === 0) items.push(fee({}, { base_percent: rand(50000) / 10000 }));
  if (rand(4) === 0) items.push(fee({ name: "Holiday Surcharge" }, { formula: "fixed", base_cents: rand(10000), base_percent: null }));
  return { items, city: ["Chicago", "Frankfort", "Rantoul"][rand(3)], exempt: rand(6) === 0 };
}

Deno.test("priceDocument: totals equal the legacy reprice + the audit oracle on 20k documents", () => {
  const rand = lcg(997);
  let docs = 0, withPercentFee = 0, withDiscount = 0, taxedDocs = 0;
  for (let n = 0; n < 20000; n++) {
    const { items, city, exempt } = generateDocument(rand);
    const legacy = legacyPrice(items, taxCtx(city, exempt));
    const expected = legacy.totals;

    const r = priceDoc(items, ctx({ tax: taxCtx(city, exempt) }));
    assertEquals(r.totals, expected, `document ${n}`);
    assertEquals(r.replacement_total_cents, legacy.replacement_total_cents, `document ${n} replacement`);
    // Stage 5 alone over the priced lines is the same sum.
    assertEquals(sumPricedLines(r.items), r.totals, `document ${n} sumPricedLines`);

    // Pre-tax line money is byte-identical to the legacy reprice.
    r.items.forEach((it, i) => {
      if (it.type === "transaction_fee") return;
      assertEquals(it.price, legacy.items[i].price, `document ${n} line ${i}`);
    });

    docs++;
    if (items.some((it) => it.price?.base_percent != null)) withPercentFee++;
    if (items.some((it) => it.price?.discount)) withDiscount++;
    if (expected.taxes.length > 0) taxedDocs++;
  }
  // The domain was exercised, separately from being correct.
  assert(withPercentFee > 5000, `only ${withPercentFee} documents carried a percent fee`);
  assert(withDiscount > 5000, `only ${withDiscount} documents carried a discount`);
  assert(taxedDocs > 10000, `only ${taxedDocs} documents were taxed`);
  assertEquals(docs, 20000);
});

Deno.test("…and a fee costed on the PRE-TAX basis DOES disagree with it", () => {
  // The companion: a sum that forgets the tax half of the fee basis must go red,
  // or the sweep above could not tell the two basis rules apart.
  const rand = lcg(997);
  let disagreements = 0;
  for (let n = 0; n < 2000; n++) {
    const { items, city, exempt } = generateDocument(rand);
    const r = priceDoc(items, ctx({ tax: taxCtx(city, exempt) }));
    const feeLine = r.items.find((it) => it.price?.base_percent != null);
    if (!feeLine) continue;
    const wrong = calculateTransactionFeeAmountCents(feeLine, r.totals.subtotal_discounted_cents);
    if (wrong !== p(feeLine).total_cents) disagreements++;
  }
  assert(disagreements > 100, `pre-tax basis disagreed on only ${disagreements} fee documents`);
});

// ── Credit notes: priced from the invoice line (#997 D4) ──

/** No prior credit of the row: a credit takes its units from the first. */
const NONE_CREDITED = { quantity: 0, amount_cents: 0, counts: [] };

const creditSource = (over: Partial<LineItem> = {}, price: Record<string, unknown> = {}) =>
  line(over, price) as unknown as Parameters<typeof priceCreditNote>[0][number]["line"];

Deno.test("priceCreditNote: credits a discounted, taxed line at the credited quantity, with its stored tax", () => {
  // Rental 10000 × 5 days, 10% off, Chicago Rental Tax 15%, billed 5 units; credit 2.
  // 2 × 10000 = 20000; 10% off → 18000; 15% tax → 2700; total 20700.
  const src = creditSource({ quantity: 5 }, {
    discount: { type: "percent", rate: 10, amount_cents: 0 },
    taxes: [{ uid: "chi-rental-tax", name: "Chicago Rental Tax", rate: 15, type: "percent", amount_cents: 0 }],
  });
  const r = priceCreditNote([{ credited: NONE_CREDITED, line: src, quantity: 2 }], pricingTaxesOf(CAT), []);
  const price = r.prices[0];
  assertEquals(
    [price.subtotal_cents, price.subtotal_discounted_cents, price.discount?.amount_cents, price.total_cents],
    [20000, 18000, 2000, 20700],
  );
  assertEquals(price.taxes.map((t) => [t.uid, t.amount_cents]), [["chi-rental-tax", 2700]]);
  // Ruling 204: the stored credit price states `base_percent` and `stated_cents`, both `null`.
  assertEquals(Object.keys(price).sort(), [
    "base_percent", "counts", "discount", "price_formula", "rates", "stated_cents", "subtotal_cents",
    "subtotal_discounted_cents", "taxes", "total_cents",
  ]);
  assertEquals([price.base_percent, price.stated_cents], [null, null]);
  assertEquals(r.totals, {
    discount_amount_cents: 2000, subtotal_cents: 20000, subtotal_discounted_cents: 18000,
    taxes: [{ uid: "chi-rental-tax", name: "Chicago Rental Tax", rate: 15, type: "percent", amount_cents: 2700 }],
    total_cents: 20700,
  });
});

Deno.test("priceCreditNote: keeps the charged rate VERSION, never today's, and an exempt line stays untaxed", () => {
  const versions = pricingTaxesOf(catalogOf([
    { uid: "chi-sales-old", name: "Chicago Sales Tax", rate: 10.25, type: "percent", jurisdiction: "chicago", item_types: ["sale"], applied_from: "2020-01-01T00:00:00.000-06:00", applied_to: "2026-06-01T00:00:00.000-05:00" },
    { uid: "chi-sales-new", name: "Chicago Sales Tax", rate: 10.5, type: "percent", jurisdiction: "chicago", item_types: ["sale"], applied_from: "2026-06-01T00:00:00.000-05:00", applied_to: null },
  ]));
  const old = creditSource({ type: "sale" }, {
    formula: "fixed", base_cents: 40000, chargeable_days: null,
    taxes: [{ uid: "chi-sales-old", name: "Chicago Sales Tax", rate: 10.25, type: "percent", amount_cents: 4100 }],
  });
  const exempt = creditSource({ type: "sale", quantity: 3 }, { formula: "fixed", base_cents: 1000, chargeable_days: null, taxes: [] });
  const r = priceCreditNote([{ credited: NONE_CREDITED, line: old, quantity: 1 }, { credited: NONE_CREDITED, line: exempt, quantity: 3 }], versions, []);
  assertEquals(r.prices.map((x) => x.total_cents), [44100, 3000]);
  assertEquals(r.totals.taxes.map((t) => [t.name, t.amount_cents]), [["Chicago Sales Tax", 4100]]);
  assertEquals(r.totals.total_cents, 47100);
});

// ── Crediting DAYS: a shortened charge window (api-cloudrun#1028 phase 1c) ──

Deno.test("priceCreditNote: credited_counts credits TIME at the line's terms, with the week floor skipped", () => {
  // Billed 3 units × 10000 at 10 billable days. The order shortened the window by
  // 4 billable days, so the credit is 3 × 10000 × 4 ÷ 5 = 24000, 15% tax → 27600.
  // 🔴 Priced as an ordinary line of 4 days it would FLOOR to a week —
  // 3 × 10000 = 30000 — and credit more than those days were ever billed at.
  const src = creditSource({ quantity: 3 }, {
    base_cents: 10000,
    chargeable_days: 10,
    taxes: [{ uid: "chi-rental-tax", name: "Chicago Rental Tax", rate: 15, type: "percent", amount_cents: 0 }],
  });
  const r = priceCreditNote([{ credited: NONE_CREDITED, line: src, quantity: 3, credited_counts: [tier("week", 4, 5)] }], pricingTaxesOf(CAT), []);
  assertEquals([r.prices[0].subtotal_cents, r.prices[0].total_cents], [24000, 27600]);
  // The stored line says how much time it CREDITED, not how much the invoice charged.
  assertEquals(r.prices[0].counts, [tier("week", 4, 5)]);
  // A time credit credits time, not a part of the row's units (ruling 174).
  assertEquals(r.units_from, [null]);
});

Deno.test("priceCreditNote: a time credit refuses a line whose formula never read its time", () => {
  // A `fixed` price has no day factor, so there are no days of it to give back.
  // Crediting one would silently credit the whole line at its full amount.
  const fixed = creditSource({ type: "sale" }, { formula: "fixed", base_cents: 40000, chargeable_days: null, taxes: [] });
  assertThrows(
    () => priceCreditNote([{ credited: NONE_CREDITED, line: fixed, quantity: 1, credited_counts: [tier("flat", 1, 1)] }], pricingTaxesOf(CAT), []),
    Error,
    "never read its time",
  );
});

Deno.test("priceCreditNote: credited_counts must name the line's own keys and credit a positive amount", () => {
  const src = creditSource({ quantity: 1 }, { base_cents: 10000, chargeable_days: 10, taxes: [] });
  for (const bad of [[], [tier("week", 0, 1)], [tier("week", -2, 5)], [tier("month", 1, 1)]]) {
    assertThrows(
      () => priceCreditNote([{ credited: NONE_CREDITED, line: src, quantity: 1, credited_counts: bad }], pricingTaxesOf(CAT), []),
      Error,
      "positive amount of time",
    );
  }
});

Deno.test("priceCreditNote: a days credit is EXACTLY the difference of two charges (D7); pricing it at its own days is not", () => {
  // Overbilling plan Phase 2b (owner, 2026-12-10): a time credit is a DIFFERENCE
  // of the row's cumulative money (`timeCreditMoney`), so
  // `charged(billed) − credit(credited) === charged(billed − credited)` to the cent.
  // It used to be priced at the credited days directly, like an extension, which
  // sat a rounding (≤ 2¢) apart. The companion keeps that form and asserts it misses.
  let checked = 0, ownDaysMissed = 0;
  for (let base = 101; base <= 999; base += 7) {
    for (let billedDays = 6; billedDays <= 20; billedDays += 3) {
      for (let credited = 1; credited < billedDays - 4; credited += 2) {
        const at = (days: number) =>
          priceCreditNote([{ credited: NONE_CREDITED, line: creditSource({ quantity: 1 }, { base_cents: base, chargeable_days: days, taxes: [] }), quantity: 1 }], [], [])
            .prices[0].subtotal_cents;
        const credit = priceCreditNote(
          [{
            credited: NONE_CREDITED, line: creditSource({ quantity: 1 }, { base_cents: base, chargeable_days: billedDays, taxes: [] }),
            quantity: 1,
            credited_counts: [tier("week", credited, 5)],
          }],
          [],
          [],
        ).prices[0].subtotal_cents;
        assertEquals(at(billedDays) - credit, at(billedDays - credited), `base ${base}, ${billedDays} days, ${credited} back`);
        // The old form: the credited days priced as their own line.
        const ownDays = priceCreditNote(
          [{ credited: NONE_CREDITED, line: creditSource({ quantity: 1 }, { base_cents: base, counts: [tier("week", credited, 5)], taxes: [] }), quantity: 1 }],
          [],
          [],
        ).prices[0].subtotal_cents;
        if (at(billedDays) - ownDays !== at(billedDays - credited)) ownDaysMissed++;
        checked++;
      }
    }
  }
  assert(ownDaysMissed > 0, `pricing the credited days as their own line matched all ${checked} — the corpus does not discriminate`);
  console.log(`  own-days pricing missed ${ownDaysMissed} of ${checked}; the difference form missed 0`);
});

Deno.test("priceCreditNote: whole-unit credits are first-come PARTS of the row — credited in parts, they sum to the row exactly (ruling 34 F14 item 6)", () => {
  // A 33.3333%-off rental at a fractional count: the shape where pricing each
  // credit as its own line at n units drifts a cent from the row.
  let rows = 0, perLineMissed = 0;
  for (let base = 101; base <= 2999; base += 97) {
    for (let q = 2; q <= 7; q++) {
      const src = creditSource({ quantity: q }, {
        base_cents: base,
        counts: [tier("week", 7, 5)],
        discount: { type: "percent", rate: 33.3333, amount_cents: 0 },
        taxes: [],
      });
      const whole = priceCreditNote([{ credited: NONE_CREDITED, line: src, quantity: q }], [], []).prices[0];
      // Credit 1 unit at a time, first-come.
      let c = 0, net = 0, gross = 0, perLine = 0;
      while (c < q) {
        const parted = priceCreditNote([{ credited: { quantity: c, amount_cents: net, counts: [] }, line: src, quantity: 1 }], [], []);
        // Each part states where it starts on the row, as the payable credit stores it (ruling 174).
        assertEquals(parted.units_from, [c]);
        const part = parted.prices[0];
        net += part.subtotal_discounted_cents;
        gross += part.subtotal_cents;
        perLine += priceCreditNote([{ credited: NONE_CREDITED, line: { ...src, quantity: 1 }, quantity: 1 }], [], []).prices[0].subtotal_discounted_cents;
        c += 1;
      }
      assertEquals([net, gross], [whole.subtotal_discounted_cents, whole.subtotal_cents], `base ${base} × ${q}`);
      if (perLine !== whole.subtotal_discounted_cents) perLineMissed++;
      rows++;
    }
  }
  // Companion: pricing each credit as its own one-unit line (the form ruling 39 overruled) misses the row.
  assert(perLineMissed > 0, `per-line pricing matched every one of ${rows} rows — the corpus does not discriminate`);
  console.log(`  per-line pricing missed ${perLineMissed} of ${rows} rows; first-come parts missed 0`);
});

Deno.test("priceCreditNote: a whole-unit credit states NO counts of its own (ruling 106), and a time credit states the time it takes back", () => {
  const src = creditSource({ quantity: 3 }, { base_cents: 10000, chargeable_days: 10, taxes: [] });
  assertEquals(priceCreditNote([{ credited: NONE_CREDITED, line: src, quantity: 1 }], [], []).prices[0].counts, []);
  assertEquals(priceCreditNote([{ credited: NONE_CREDITED, line: src, quantity: 1, credited_counts: [tier("week", 1, 5)] }], [], []).prices[0].counts, [tier("week", 1, 5)]);
});

Deno.test("priceCreditNote: a credit takes units AFTER those already credited, and refuses more than are left", () => {
  const src = creditSource({ quantity: 2 }, { base_cents: 10000, chargeable_days: 10, taxes: [] });
  assertThrows(
    () => priceCreditNote([{ credited: { quantity: 2, amount_cents: 40000, counts: [] }, line: src, quantity: 1 }], [], []),
    RangeError,
    "left on the billing row",
  );
});

Deno.test("priceCreditNote: an extension line is credited at its own added days, never floored to a week", () => {
  // Billed in an extension section: 10000 × 2 added days ÷ 5 = 4000, 15% tax → 4600.
  // Priced as an ordinary line, 2 days floors to a week: 10000 → 11500 credited.
  const ext = creditSource({ path: ["o", "dest-ext", "r1"] }, {
    base_cents: 10000,
    counts: fdwCounts(2, { stated: true }),
    taxes: [{ uid: "chi-rental-tax", name: "Chicago Rental Tax", rate: 15, type: "percent", amount_cents: 0 }],
  });
  const inSection = priceCreditNote([{ credited: NONE_CREDITED, line: ext, quantity: 1 }], pricingTaxesOf(CAT), [{ divider_path: ["o", "dest-ext"] }]);
  assertEquals([inSection.prices[0].subtotal_cents, inSection.totals.total_cents], [4000, 4600]);
  // Outside a section a credit is at the line's OWN stored counts too — the
  // floor lived in the meter that wrote them, so nothing re-floors them here.
  const outside = priceCreditNote([{ credited: NONE_CREDITED, line: ext, quantity: 1 }], pricingTaxesOf(CAT), []);
  assertEquals(outside.prices[0].subtotal_cents, 4000);
});

Deno.test("priceCreditNote: refuses a divider, a fee, and a non-positive or fractional quantity", () => {
  const taxes = pricingTaxesOf(CAT);
  const divider = { ...line(), type: "destination" } as unknown as Parameters<typeof priceCreditNote>[0][number]["line"];
  assertThrows(() => priceCreditNote([{ credited: NONE_CREDITED, line: divider, quantity: 1 }], taxes, []), Error, "cannot be credited");
  assertThrows(() => priceCreditNote([{ credited: NONE_CREDITED, line: creditSource({ type: "transaction_fee" }), quantity: 1 }], taxes, []), Error, "cannot be credited");
  for (const quantity of [0, -1, 1.5]) {
    assertThrows(() => priceCreditNote([{ credited: NONE_CREDITED, line: creditSource(), quantity }], taxes, []), Error, "positive integer");
  }
});

Deno.test("invoiceRepriceRefusal: void and settled invoices refuse, an order never does", () => {
  assertEquals(invoiceRepriceRefusal({ kind: "order", status: "complete" } as never), null);
  assertEquals(invoiceRepriceRefusal({ kind: "invoice", status: "draft", has_settlement: false } as never), null);
  assert(invoiceRepriceRefusal({ kind: "invoice", status: "void", has_settlement: false } as never)?.includes("void"));
  assert(invoiceRepriceRefusal({ kind: "invoice", status: "authorised", has_settlement: true } as never)?.includes("settled"));
});

// ── The per-kind entry points (core#164) ─────────────────────────────
//
// Each entry point is checked against `priceDocument` under a context written
// out BY HAND — never built by the entry point, or the check agrees with itself.
// The fixture is chosen so that every field the entry point reads moves the
// money: two pairs in two jurisdictions (the uid join), windows that disagree
// with the lines' stated counts (charge_windows), a stored row whose counts
// disagree with both (stored_items), and a Chicago rate that changes between
// the two delivery starts (the as-of).

const RATE_CHANGE = "2026-11-01T00:00:00.000-05:00";
const CAT_DATED = catalogOf([
  CATALOG[0],
  { ...CATALOG[1], applied_to: RATE_CHANGE },
  { ...CATALOG[1], uid: "chi-rental-tax-2", rate: 20, applied_from: RATE_CHANGE, applied_to: null },
]);

const WINDOW_A = businessDayWindows([7]);
const WINDOW_B = businessDayWindows([9], "2026-11-02");
const START_A = "2026-10-05T08:00:00.000-05:00";
const START_B = "2026-11-02T08:00:00.000-06:00";
const pairA = (src?: string) => ({
  uid: "pair-a",
  ...(src ? { uid_source: src } : {}),
  jurisdiction: null,
  delivery: { uid: "dest-a", address: { city: "Chicago", region: "IL" } },
  dates: { delivery_start: START_A, charge_windows: WINDOW_A },
});
const pairB = (src?: string) => ({
  uid: "pair-b",
  ...(src ? { uid_source: src } : {}),
  jurisdiction: null,
  delivery: { uid: "dest-b", address: { city: "Frankfort", region: "IL" } },
  dates: { delivery_start: START_B, charge_windows: WINDOW_B },
});
const divider = (uid: string, path: string[], type = "destination") =>
  ({ ...lineItemBase, uid, type, name: uid, path }) as unknown as LineItem;

/** An order's items: a Chicago rental under pair A, a Frankfort rental under pair B, both stating 5 days. */
const orderItems = (): LineItem[] => [
  divider("pair-a", ["pair-a"]),
  line({ uid: "r1", path: ["pair-a", "r1"] }, { chargeable_days: 5 }),
  divider("pair-b", ["pair-b"]),
  line({ uid: "r2", path: ["pair-b", "r2"] }, { chargeable_days: 5 }),
];
/** The order's stored rows: r1 carried at 3 days, so a `complete` order keeps that. */
const STORED_ROWS = [{ uid: "r1", path: ["pair-a", "r1"], price: { counts: fdwCounts(3) } }];

const moneyOf = (priced: { items: LineItem[]; totals: { total_cents: number } }) => ({
  lines: priced.items.filter((it) => it.type === "rental").map((it) => ({ uid: it.uid, ...p(it) })),
  total: priced.totals.total_cents,
});

Deno.test("priceOrderDocument: prices exactly as priceDocument under the context written out by hand", () => {
  const order = { status: "complete" as const, counterparty: { jurisdiction_claim: null, tax_exempt: false }, tax_exempt: false, destinations: [pairA(), null, pairB()] };
  const now = "2027-03-01T12:00:00.000Z";
  const viaEntry = priceOrderDocument(orderItems(), order, { catalog: CAT_DATED, origin: "chicago", formulas: FORMULAS, holidays: [], stored_items: STORED_ROWS, now });
  const byHand = priceDocument(orderItems(), {
    document: { kind: "order", status: "complete", stored_items: STORED_ROWS },
    tax: {
      destinations: [pairA(), null, pairB()],
      organizationClaim: null,
      origin: "chicago",
      exempt: false,
      catalog: CAT_DATED,
      // The EARLIEST delivery start — pair A's, before the Chicago rate change.
      asOf: START_A,
      side: "receivable",
    },
    charge_windows: [{ divider_path: ["pair-a"], windows: WINDOW_A }, { divider_path: ["pair-b"], windows: WINDOW_B }],
    formulas: FORMULAS,
    holidays: [],
  });
  assertEquals(moneyOf(viaEntry), moneyOf(byHand));
  assertEquals(viaEntry.replacement_total_cents, byHand.replacement_total_cents);
  // The fixture is sensitive: r1 is carried at its STORED 3 days (week floor →
  // 10000) at Chicago's pre-change 15%; r2 meters pair B's 9 days at Frankfort's 8%.
  assertEquals(moneyOf(viaEntry).lines.map((l) => [l.uid, l.subtotal_cents, l.total_cents]), [["r1", 10000, 11500], ["r2", 18000, 19440]]);
});

Deno.test("priceOrderDocument: with no delivery start the as-of is the caller's `now`", () => {
  const undated = { ...pairA(), dates: { delivery_start: null, charge_windows: WINDOW_A } };
  const at = (now: string) =>
    priceOrderDocument(orderItems().slice(0, 2), { status: "draft", destinations: [undated] }, {
      catalog: CAT_DATED, origin: "chicago", formulas: FORMULAS, holidays: [], stored_items: [], now,
    });
  assertEquals(p(at("2026-10-15T12:00:00.000Z").items[1]).taxes.map((t) => t.amount_cents), [2100]);
  assertEquals(p(at("2026-11-15T12:00:00.000Z").items[1]).taxes.map((t) => t.amount_cents), [2800]);
});

Deno.test("priceOrderDocument: the exemption is sticky from the customer, and a claim answers level 2", () => {
  const price = (order: Parameters<typeof priceOrderDocument>[1]) =>
    priceOrderDocument(orderItems(), order, { catalog: CAT_DATED, origin: "chicago", formulas: FORMULAS, holidays: [], stored_items: [], now: START_A });
  const exempt = price({ status: "draft", counterparty: { tax_exempt: true }, tax_exempt: false, destinations: [pairA(), pairB()] });
  assertEquals(exempt.items.flatMap((it) => it.type === "rental" ? p(it).taxes : []), []);
  // …and from the document's own axis, the customer being taxable.
  const docExempt = price({ status: "draft", counterparty: { tax_exempt: false }, tax_exempt: true, destinations: [pairA(), pairB()] });
  assertEquals(docExempt.items.flatMap((it) => it.type === "rental" ? p(it).taxes : []), []);
  // A Frankfort claim re-sources pair A, whose address says Chicago: 8%, not 15%.
  const claimed = price({ status: "draft", counterparty: { jurisdiction_claim: "frankfort" }, destinations: [pairA(), pairB()] });
  assertEquals(p(claimed.items[1]).taxes.map((t) => t.name), ["Frankfort Sales Tax"]);
});

/** An invoice's items: the order divider, then the order's pairs under it. */
const invoiceItems = (): LineItem[] => [
  divider("order-1", ["order-1"], "order"),
  divider("pair-a", ["order-1", "pair-a"]),
  line({ uid: "r1", path: ["order-1", "pair-a", "r1"] }, { chargeable_days: 5 }),
  divider("pair-b", ["order-1", "pair-b"]),
  line({ uid: "r2", path: ["order-1", "pair-b", "r2"] }, { chargeable_days: 5 }),
];
const UNSETTLED = { total_cents: 0, amount_paid_cents: 0, amount_credited_cents: 0, amount_void_cents: 0 };
const invoiceDoc = (over: Partial<Parameters<typeof priceInvoiceDocument>[1]> = {}): Parameters<typeof priceInvoiceDocument>[1] => ({
  status: "issued",
  date: "2027-01-15T00:00:00.000-06:00",
  counterparty: { jurisdiction_claim: null, tax_exempt: false },
  tax_exempt: false,
  destinations: [pairA("order-1"), pairB("order-1")],
  totals: UNSETTLED,
  ...over,
});
const INVOICE_INPUTS = { catalog: CAT_DATED, origin: "chicago" as const, formulas: FORMULAS, holidays: [] };

Deno.test("priceInvoiceDocument: prices exactly as priceDocument under the context written out by hand", () => {
  const byHand = priceDocument(invoiceItems(), {
    document: { kind: "invoice", status: "issued", has_settlement: false },
    tax: {
      destinations: [pairA("order-1"), pairB("order-1")],
      organizationClaim: null,
      origin: "chicago",
      exempt: false,
      catalog: CAT_DATED,
      asOf: START_A,
      side: "receivable",
    },
    // An invoice pair's divider path is `[uid_source, pair.uid]` (ruling 109).
    charge_windows: [{ divider_path: ["order-1", "pair-a"], windows: WINDOW_A }, { divider_path: ["order-1", "pair-b"], windows: WINDOW_B }],
    formulas: FORMULAS,
    holidays: [],
  });
  const viaEntry = priceInvoiceDocument(invoiceItems(), invoiceDoc(), INVOICE_INPUTS);
  assertEquals(moneyOf(viaEntry), moneyOf(byHand));
  // Sensitive: each line meters its OWN pair's windows (7 and 9 days), not its stated 5.
  assertEquals(moneyOf(viaEntry).lines.map((l) => l.subtotal_cents), [14000, 18000]);
});

Deno.test("priceInvoiceDocument: an invoice with no dated pair resolves at its own date", () => {
  const undated = (src: string) => ({ ...pairA(src), dates: { delivery_start: null, charge_windows: WINDOW_A } });
  const priced = priceInvoiceDocument(invoiceItems().slice(0, 3), invoiceDoc({ destinations: [undated("order-1")] }), INVOICE_INPUTS);
  // The invoice's date (2027-01-15) is past the change: Chicago at 20%.
  assertEquals(p(priced.items[2]).taxes.map((t) => t.name), ["Chicago Rental Tax"]);
  assertEquals(p(priced.items[2]).taxes.map((t) => t.amount_cents), [2800]);
});

Deno.test("priceInvoiceDocument: settlement is read off the totals, absent totals are unsettled, and a probe prices a settled one", () => {
  const paid = invoiceDoc({ totals: { ...UNSETTLED, amount_paid_cents: 500 } });
  assertThrows(() => priceInvoiceDocument(invoiceItems(), paid, INVOICE_INPUTS), Error, "settled invoice");
  // A closure freezes exactly as a payment does (R1).
  assertThrows(() => priceInvoiceDocument(invoiceItems(), invoiceDoc({ totals: { ...UNSETTLED, closure_count: 1 } }), INVOICE_INPUTS), Error, "settled invoice");
  assertThrows(() => priceInvoiceDocument(invoiceItems(), invoiceDoc({ status: "void" }), INVOICE_INPUTS), Error, "void invoice");
  // A create has no totals yet.
  const created = priceInvoiceDocument(invoiceItems(), invoiceDoc({ status: "draft", totals: undefined }), INVOICE_INPUTS);
  assertEquals(created.totals.total_cents > 0, true);
  // The probe prices the settled (and the void) invoice as though issued.
  const issued = priceInvoiceDocument(invoiceItems(), invoiceDoc(), INVOICE_INPUTS);
  assertEquals(moneyOf(priceInvoiceDocument(invoiceItems(), paid, INVOICE_INPUTS, { probe: "settled" })), moneyOf(issued));
  assertEquals(moneyOf(priceInvoiceDocument(invoiceItems(), invoiceDoc({ status: "void" }), INVOICE_INPUTS, { probe: "settled" })), moneyOf(issued));
});

const payableLine = (over: Record<string, unknown> = {}) => ({
  ...line({ uid: "p1", path: ["p1"], type: "sale" }, { formula: "fixed", base_cents: 2500 }),
  ...over,
}) as unknown as PayableLine;

Deno.test("pricePayableDocument: a purchase prices exempt at the store's origin as of its date, with no time context", () => {
  const rows = [payableLine()];
  const viaEntry = pricePayableDocument(rows, { document: { kind: "purchase" }, date: START_A }, {
    catalog: CAT_DATED, origin: "chicago", formulas: FORMULAS, holidays: [],
  });
  const byHand = priceDocument(rows, { document: { kind: "purchase" }, tax: { origin: "chicago", catalog: CAT_DATED, asOf: START_A } });
  assertEquals(viaEntry, byHand);
});

Deno.test("pricePayableDocument: a bill meters a time line from its pairs' windows", () => {
  const rows = [divider("pair-a", ["pu-1", "pair-a"]), payableLine({ uid: "t1", path: ["pu-1", "pair-a", "t1"], type: "rental", price: { ...line({}, { chargeable_days: 5 }).price, counts: [] } })];
  const doc = { document: { kind: "purchase_bill" as const }, date: START_A, destinations: [pairA("pu-1")] };
  const viaEntry = pricePayableDocument(rows as PayableLine[], doc, { catalog: CAT_DATED, origin: "chicago", formulas: FORMULAS, holidays: [] });
  const byHand = priceDocument(rows as PayableLine[], {
    document: { kind: "purchase_bill" },
    tax: { origin: "chicago", catalog: CAT_DATED, asOf: START_A },
    time: { formulas: FORMULAS, holidays: [], charge_windows: [{ divider_path: ["pu-1", "pair-a"], windows: WINDOW_A }] },
  });
  assertEquals(viaEntry, byHand);
});
