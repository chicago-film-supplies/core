/**
 * The billing fold, the per-line account and the remainder (api-cloudrun#680),
 * read through `./helpers/account.ts`.
 * Every expected number is worked out by hand in the comment beside it; none is
 * produced by the code under test.
 */
import { assertEquals } from "@std/assert";
import {
  buildOrderScopedItems,
  type InvoiceItem,
  validateInvoiceItemPaths,
  validateInvoiceItemUniqueness,
} from "../src/utils/invoices.ts";
import type { LineItem } from "../src/utils/orders.ts";
import { chicagoDayAtTimeOf, getEndDateByChargePeriod } from "../src/utils/dates.ts";
import { FIVE_DAY_WEEK, fdwCounts, fixedPrice, FORMULAS, tier } from "./helpers/formulas.ts";
import { parseISO } from "date-fns";
import { tz } from "@date-fns/tz";
import type { DocDestinationType } from "../src/schemas/mod.ts";
import {
  type AccountedCreditNote,
  type AccountedInvoice,
  crmsAuthoredInvoices,
  rowCreditedBefore,
  unitsCreditedBefore,
} from "../src/utils/quantityAccounting.ts";
import { buildRemainder, type RemainingInvoice, type RemainingInvoiceSource } from "../src/utils/billing-remainder.ts";

import { billedAR, coverageOf, documentOnlyAR, orderAccount, overbillingOf, remainderView, remainingInvoiceOf } from "./helpers/account.ts";
const O = "order-1";
const D = "dest-1";
const G = "group-1";
const LIGHT = "prod-light";
const KIT = "prod-kit";
const STAKE = "prod-stake";

/** What metering an extension reads (ruling 8). */
const CTX = { formulas: FORMULAS, holidays: [] as string[] };

/**
 * A path the fold bills no UNITS at, and no row. Not "no entry": these fixtures
 * store unpriced money (`subtotal_discounted_cents: 0`), and F2 rule 7 keeps a
 * substitute's stored net less the shares it moved at its own path, so an
 * unpriced Y leaves a money-only residual there. Units are the claim.
 */
const billsNoUnits = (at: { quantity: number; rows: readonly unknown[] } | undefined) =>
  at === undefined || (at.quantity === 0 && at.rows.length === 0);

/** A line's RAW billable days, which its floored counts no longer say below 5 — read by {@link invoice}. */
const RAW_DAYS = new WeakMap<object, number>();

function line(uid: string, path: string[], quantity: number, baseCents: number, days = 5, extra: Record<string, unknown> = {}): LineItem {
  const it = {
    uid, type: "rental", name: uid, description: "", quantity, path,
    stock_method: "reserve", zero_priced: false, ledger_account: 4000, uid_tax_class: "TaxC1assDefau1tAAAAA",
    price: {
      price_formula: { uid: FIVE_DAY_WEEK.uid, name: FIVE_DAY_WEEK.name, basis: "time" },
      rates: [{ rate_key: "week", amount_cents: baseCents }],
      counts: fdwCounts(days),
      subtotal_cents: 0, subtotal_discounted_cents: 0, discount: null, taxes: [], total_cents: 0, replacement_cents: 1000,
    },
    ...extra,
  } as unknown as LineItem;
  RAW_DAYS.set(it, days);
  return it;
}

/** A Five-day week line's billable days, off its counts (`num × 5 ÷ den`); `null` on a line with none. */
const daysOf = (it: unknown): number | null => {
  const t = (it as { price?: { counts?: { num: number; den: number }[] } }).price?.counts?.[0];
  return t ? (t.num * 5) / t.den : null;
};

const DEST_ITEM = { uid: D, type: "destination", name: "Venue", description: "", path: [D] } as unknown as LineItem;
const GROUP_ITEM = { uid: G, type: "group", name: "Grip", description: "", path: [D, G] } as unknown as LineItem;

/**
 * Windows in these fixtures: every pair charges from START (a Monday), and a
 * pair charging N days ends on its Nth business day — so a later end always
 * means more days, which is what an extension compares. The census shapes below
 * break that on purpose. (Windows carry no day count, ruling 8: the line's
 * formula meters them, against no holidays here.)
 */
const START = "2026-09-07T00:00:00.000-05:00";
const CHICAGO = tz("America/Chicago");
const endFor = (days: number) =>
  days < 1 ? START : chicagoDayAtTimeOf(getEndDateByChargePeriod(parseISO(START, { in: CHICAGO }), days, []).toISOString(), 0, START);
const pairFor = (uid: string, _days: number, end = endFor(_days)) =>
  ({ uid, dates: { charge_windows: [{ start: START, end }] } }) as unknown as DocDestinationType;
/** The order's pairs: D charging `days`. */
const pairs = (days = 5, end?: string): DocDestinationType[] => [pairFor(D, days, end)];

/** An invoice of `items` under order O, its D pair charging the first rental's days (override with `window`). */
function invoice(
  uid: string,
  items: LineItem[],
  status: AccountedInvoice["status"] = "draft",
  window?: { days: number; end?: string },
): AccountedInvoice {
  const divider = { uid: O, type: "order", name: "Order", description: "", path: [O] } as unknown as InvoiceItem;
  const rental = items.find((it) => it.type === "rental");
  const days = window?.days ?? (rental ? RAW_DAYS.get(rental) : undefined) ?? 5;
  return {
    uid,
    status,
    items: [divider, ...(buildOrderScopedItems(items, O) as unknown as InvoiceItem[])],
    destinations: [{ ...pairFor(D, days, window?.end), uid_source: O }] as never,
  };
}

const lightOrder = (quantity: number, days = 5): LineItem[] => [DEST_ITEM, GROUP_ITEM, line(LIGHT, [D, G, LIGHT], quantity, 1000, days)];
const lightKey = `${D}/${G}/${LIGHT}`;

Deno.test("quantityAccounting: a split bill — 3 + 2 of 5 — sums to 5 and leaves nothing", () => {
  const order = lightOrder(5);
  const invoices = [invoice("a", lightOrder(3)), invoice("b", lightOrder(2))];
  const billed = billedAR(O, order, invoices);
  assertEquals(billed.byPath.get(lightKey)?.quantity, 5);
  assertEquals(billed.compared, ["a", "b"]);
  assertEquals(remainderView(O, order, invoices, pairs(5), CTX).lines, []);
});

Deno.test("quantityAccounting: a remainder — 4 billed of 6 — is 2 units at the order's price", () => {
  const order = lightOrder(6);
  const { lines } = remainderView(O, order, [invoice("a", lightOrder(4))], pairs(), CTX);
  // 2 × 1000¢ at 5 days (factor 1) = 2000¢.
  assertEquals(lines.map((l) => [l.path.join("/"), l.ordered, l.invoiced, l.quantity, l.quantity_cents, l.extension_cents, l.new]), [
    [lightKey, 6, 4, 2, 2000, 0, false],
  ]);
});

Deno.test("quantityAccounting: a line no invoice carries comes in whole and is marked new", () => {
  const order = [...lightOrder(2), line("prod-tripod", [D, "prod-tripod"], 1, 3000)];
  const { lines } = remainderView(O, order, [invoice("a", lightOrder(2))], pairs(), CTX);
  assertEquals(lines.map((l) => [l.path.join("/"), l.quantity, l.quantity_cents, l.new]), [[`${D}/prod-tripod`, 1, 3000, true]]);
});

Deno.test("quantityAccounting: a date extension is priced as D7 extension days, never as an ordinary line of the extra days", () => {
  // Billed 2 at 3 days: five_day_week floors at a week → 2 × 1000 = 2000¢.
  // The order now charges 7 days → D7 days = max(7,5) − max(3,5) = 2 → 2 × 1000 × 2 ÷ 5 = 800¢.
  // Pricing "the extra 4 days" as an ordinary line would floor to a week: 2000¢. Wrong.
  const { lines } = remainderView(O, lightOrder(2, 7), [invoice("a", lightOrder(2, 3))], pairs(7), CTX);
  assertEquals(lines.map((l) => [l.quantity, l.quantity_cents, l.extension_cents]), [[0, 0, 800]]);
});

Deno.test("quantityAccounting: an extension across a split bill prices each billed row on its own days", () => {
  // Order: 5 at 10 days. Row a: 3 at 5 days → 3000¢, at 10 days → 6000¢ (+3000).
  // Row b: 2 at 8 days → 2 × 1000 × 8 ÷ 5 = 3200¢, at 10 days → 4000¢ (+800). Total 3800¢.
  const { lines } = remainderView(O, lightOrder(5, 10), [invoice("a", lightOrder(3, 5)), invoice("b", lightOrder(2, 8))], pairs(10), CTX);
  assertEquals(lines.map((l) => [l.invoiced, l.quantity, l.extension_cents]), [[5, 0, 3800]]);
});

Deno.test("quantityAccounting: an extension rounds ONCE, as the extension invoice line will (#997 D11)", () => {
  // 1 unit at 333¢, billed at 6 days, the order now 7. D7 days = 7 − 6 = 1.
  // One rounding: 333 × 1 ÷ 5 = 66.6 → 67¢ — what an extension section bills.
  // The retired difference of two roundings gave round(466.2) − round(399.6) = 466 − 400 = 66¢.
  const order = [DEST_ITEM, line(LIGHT, [D, LIGHT], 1, 333, 7)];
  const billed = [DEST_ITEM, line(LIGHT, [D, LIGHT], 1, 333, 6)];
  const { lines } = remainderView(O, order, [invoice("a", billed)], pairs(7), CTX);
  assertEquals(lines.map((l) => [l.quantity, l.extension_cents]), [[0, 67]]);
});

Deno.test("quantityAccounting: a fixed-formula row extends by nothing, and does not throw", () => {
  // A `fixed` price never read its days, so an order whose days moved adds 0¢ to it.
  // A flat-formula row forms no extension group, so it is skipped, not priced.
  const fixed = (days: number) => [DEST_ITEM, line(LIGHT, [D, LIGHT], 2, 1000, days, {})].map((it) =>
    it.type === "rental" ? { ...it, price: { ...it.price, ...fixedPrice(1000) } } as LineItem : it
  );
  assertEquals(remainderView(O, fixed(10), [invoice("a", fixed(3))], pairs(10), CTX).lines, []);
});

Deno.test("quantityAccounting: a billed row's tax refs do not reach the pre-tax pricer", () => {
  // The remainder is pre-tax, so a stored tax ref the pricer has no catalog entry for must not throw.
  // 2 units at 1000¢, billed 5 days, the order now 10: D7 days 5 → 2 × 1000 × 5 ÷ 5 = 2000¢.
  const taxed = (days: number) => [DEST_ITEM, line(LIGHT, [D, LIGHT], 2, 1000, days)].map((it) =>
    it.type === "rental"
      ? { ...it, price: { ...it.price, taxes: [{ uid: "tax-x", name: "X", rate: 10, type: "percent", amount_cents: 0 }] } } as LineItem
      : it
  );
  assertEquals(remainderView(O, taxed(10), [invoice("a", taxed(5))], pairs(10), CTX).lines.map((l) => l.extension_cents), [2000]);
});

Deno.test("quantityAccounting: over-billing is reported signed, not clamped", () => {
  // Billed 3 at 10 days (3 × 1000 × 2 = 6000¢); order now 2 at 5 days.
  // Quantity: −1 unit at the order's terms = −1000¢.
  // Extension on the billed row: 3 units at 5 days (3000¢) − at 10 days (6000¢) = −3000¢.
  const { lines } = remainderView(O, lightOrder(2, 5), [invoice("a", lightOrder(3, 10))], pairs(5), CTX);
  assertEquals(lines.map((l) => [l.quantity, l.quantity_cents, l.extension_cents]), [[-1, -1000, -3000]]);
});

Deno.test("quantityAccounting: a void invoice bills nothing", () => {
  const order = lightOrder(5);
  const invoices = [invoice("live", lightOrder(2)), invoice("dead", lightOrder(3), "void")];
  const billed = billedAR(O, order, invoices);
  assertEquals([billed.byPath.get(lightKey)?.quantity, billed.compared], [2, ["live"]]);
  assertEquals(remainderView(O, order, invoices, pairs(), CTX).lines.map((l) => l.quantity), [3]);
});

/** Replace the invoice row at `relKey` with a substitute Y naming it. */
function substituted(inv: AccountedInvoice, relKey: string, uid: string, quantity: number): AccountedInvoice {
  const at = inv.items.findIndex((it) => it.path.join("/") === `${O}/${relKey}`);
  const replaced = inv.items[at];
  const y = {
    ...replaced, uid, name: uid, quantity,
    path: [...replaced.path.slice(0, -1), uid],
    substituted_for: [{ path: replaced.path.slice(1), quantity }],
  } as InvoiceItem;
  // Drop the replaced row and its whole subtree.
  const depth = replaced.path.length;
  let end = at + 1;
  while (end < inv.items.length && inv.items[end].path.length > depth && inv.items[end].path.slice(0, depth).join("/") === replaced.path.join("/")) end++;
  const items = [...inv.items];
  items.splice(at, end - at, y);
  return { ...inv, items };
}

Deno.test("quantityAccounting: an in-place substitute counts toward the line it replaced, and at its own path not at all", () => {
  const order = lightOrder(4);
  const inv = substituted(invoice("a", lightOrder(4)), lightKey, "prod-monopod", 4);
  const billed = billedAR(O, order, [inv]);
  assertEquals(billed.byPath.get(lightKey)?.quantity, 4);
  assertEquals(billed.byPath.get(lightKey)?.rows.map((r) => r.via), ["substitute"]);
  assertEquals(billsNoUnits(billed.byPath.get(`${D}/${G}/prod-monopod`)), true);
  assertEquals(remainderView(O, order, [inv], pairs(), CTX).lines, []);
});

/** An order with a kit of 4 carrying 8 stakes — a stored ratio of 2 per kit. */
const kitOrder = (): LineItem[] => [
  DEST_ITEM,
  line(KIT, [D, KIT], 4, 5000),
  line(STAKE, [D, KIT, STAKE], 8, 0),
];

Deno.test("quantityAccounting: substituting a whole kit credits its components their full order quantity", () => {
  const inv = substituted(invoice("a", kitOrder()), `${D}/${KIT}`, "prod-alt-kit", 4);
  const billed = billedAR(O, kitOrder(), [inv]);
  // 4 of 4 kits → 4 × 8 ÷ 4 = 8 stakes.
  assertEquals([billed.byPath.get(`${D}/${KIT}`)?.quantity, billed.byPath.get(`${D}/${KIT}/${STAKE}`)?.quantity], [4, 8]);
  assertEquals(remainderView(O, kitOrder(), [inv], pairs(), CTX).lines, []);
});

Deno.test("quantityAccounting: a partial kit swap credits components by the ORDER's stored ratio", () => {
  // 1 of 4 kits swapped on invoice a; invoice b bills the other 3 kits and 6 of the 8 stakes.
  const swapped = substituted(invoice("a", kitOrder()), `${D}/${KIT}`, "prod-alt-kit", 1);
  const rest = invoice("b", [DEST_ITEM, line(KIT, [D, KIT], 3, 5000), line(STAKE, [D, KIT, STAKE], 6, 0)]);
  const billed = billedAR(O, kitOrder(), [swapped, rest]);
  // Kit: 1 (substitute) + 3 (direct) = 4. Stakes: 6 direct + 1 × 8 ÷ 4 = 2 credited = 8.
  assertEquals([billed.byPath.get(`${D}/${KIT}`)?.quantity, billed.byPath.get(`${D}/${KIT}/${STAKE}`)?.quantity], [4, 8]);
});

Deno.test("quantityAccounting: an unaligned scope fails remainingForOrder closed", () => {
  const order = [DEST_ITEM, GROUP_ITEM, line(LIGHT, [D, G, LIGHT], 5, 1000), line("prod-tripod", [D, "prod-tripod"], 1, 3000)];
  const aligned = invoice("a", lightOrder(2));
  // Invoice b hangs the Light directly under the destination: no group divider.
  const unaligned = invoice("b", [DEST_ITEM, line(LIGHT, [D, LIGHT], 3, 1000)]);
  const billed = billedAR(O, order, [aligned, unaligned]);
  assertEquals([billed.compared, billed.unaligned], [["a"], ["b"]]);
  assertEquals(remainderView(O, order, [aligned, unaligned], pairs(), CTX), { lines: [], compared: ["a"], unaligned: ["b"], crms_authored: [], credits_unkeyed: [] });
});

Deno.test("quantityAccounting: an account line with nothing billed is the whole line", () => {
  // 3 × 1000¢ × 7 ÷ 5 = 4200¢.
  const [a] = orderAccount(O, [line(LIGHT, [D, LIGHT], 3, 1000, 7)], [], [], CTX).lines;
  assertEquals(
    [a.ordered, a.billed.quantity, a.quantity, a.quantity_cents, a.extension.amount_cents],
    [3, 0, 3, 4200, 0],
  );
});

Deno.test("quantityAccounting: the coverage census and the sum agree on which lines nothing bills", () => {
  const order = [...kitOrder(), line(LIGHT, [D, LIGHT], 2, 1000), line("prod-tripod", [D, "prod-tripod"], 1, 3000)];
  const invoices = [
    substituted(invoice("a", kitOrder()), `${D}/${KIT}`, "prod-alt-kit", 4),
    invoice("b", [DEST_ITEM, line(LIGHT, [D, LIGHT], 1, 1000)]),
    invoice("c", [DEST_ITEM, line("prod-tripod", [D, "prod-tripod"], 1, 3000)], "void"),
  ];
  const unbilledBySum = order
    .filter((it) => it.type === "rental" && !billedAR(O, order, invoices).byPath.has(it.path.join("/")))
    .map((it) => it.path.join("/"));
  const uninvoiced = coverageOf(O, order, invoices).uninvoiced.map((it) => it.path.join("/"));
  assertEquals(unbilledBySum, [`${D}/prod-tripod`]);
  assertEquals(uninvoiced, unbilledBySum);
});

// ── Date-extension sections (api-cloudrun#680 R1) ──

const E = "dest-ext";

/** An invoice holding only an extension section of D: its lines bill ADDED days. */
function extensionInvoice(uid: string, quantity: number, addedDays: number, target: string[] = [D], endDays = 7): AccountedInvoice {
  const items = [
    { uid: O, type: "order", name: "Order", description: "", path: [O] },
    { uid: E, type: "destination", name: "Venue", description: "", path: [O, E], path_extension_for: target },
    { uid: G, type: "group", name: "Grip", description: "", path: [O, E, G] },
    // A section line STATES the days it adds, minimum skipped.
    line(LIGHT, [O, E, G, LIGHT], quantity, 1000, addedDays, { price: { ...line(LIGHT, [], 0, 1000).price, counts: fdwCounts(addedDays, { stated: true }) } }),
  ] as unknown as InvoiceItem[];
  // The section's own pair: it charges the added days, ending where the extended window now ends.
  return { uid, status: "draft", items, destinations: [{ ...pairFor(E, addedDays, endFor(endDays)), uid_source: O }] as never };
}

Deno.test("quantityAccounting: an extension section bills days, not units, and nets the extension to nothing", () => {
  // Billed 2 at 3 days; the order now charges 7. D7 days = max(7,5) − max(3,5) = 2,
  // so the unit row is owed 2 × 1000 × 2 ÷ 5 = 800¢. The section stores 2 added
  // days on 2 units: 2 × 1000 × 2 ÷ 5 = 800¢, floor skipped. 800 − 800 = 0.
  const order = lightOrder(2, 7);
  const invoices = [invoice("a", lightOrder(2, 3)), extensionInvoice("b", 2, 2)];
  const billed = billedAR(O, order, invoices);
  assertEquals(billed.compared, ["a", "b"]);
  assertEquals(billed.unaligned, []);
  assertEquals(billed.byPath.get(lightKey)?.quantity, 2);
  assertEquals(billed.byPath.get(lightKey)?.rows.map((r) => [r.documentUid, r.via]), [["a", "direct"], ["b", "extension"]]);
  assertEquals(remainderView(O, order, invoices, pairs(7), CTX).lines, []);
});

Deno.test("quantityAccounting: an extension section short of the order's days leaves the rest", () => {
  // Billed 2 at 3 days, order now 10: owed 2 × 1000 × (10 − 5) ÷ 5 = 2000¢.
  // A section extending by 2 billed 800¢, so 1200¢ remains.
  const { lines } = remainderView(O, lightOrder(2, 10), [invoice("a", lightOrder(2, 3)), extensionInvoice("b", 2, 2)], pairs(10), CTX);
  assertEquals(lines.map((l) => [l.quantity, l.quantity_cents, l.extension_cents]), [[0, 0, 1200]]);
});

Deno.test("quantityAccounting: an extension naming no order divider is an unaligned scope, and fails closed", () => {
  const invoices = [invoice("a", lightOrder(2, 3)), extensionInvoice("b", 2, 2, ["dest-gone"])];
  const result = remainderView(O, lightOrder(2, 7), invoices, pairs(7), CTX);
  assertEquals([result.lines, result.unaligned], [[], ["b"]]);
});

Deno.test("computeOrderInvoiceCoverage: extension lines neither cover a line nor stand unmatched", () => {
  const order = lightOrder(2, 7);
  const onlyExtension = coverageOf(O, order, [extensionInvoice("b", 2, 2)]);
  assertEquals([onlyExtension.compared, onlyExtension.unaligned, onlyExtension.unmatched], [["b"], [], []]);
  assertEquals(onlyExtension.uninvoiced.map((l) => l.uid), [LIGHT]);
  const both = coverageOf(O, order, [invoice("a", lightOrder(2, 3)), extensionInvoice("b", 2, 2)]);
  assertEquals([both.uninvoiced, both.unmatched], [[], []]);
});

// ── The remainder invoice (api-cloudrun#680 R1) ──

function orderSource(items: LineItem[], days = 5) {
  return { uid: O, number: 1012, items, destinations: pairs(days) };
}

/** A billed invoice whose D pair charged its lines' days, ending `endFor(days)`. */
const billedWithPair = (uid: string, items: LineItem[]): RemainingInvoiceSource => invoice(uid, items, "issued");

let minted = 0;
const mint = () => `ext-${++minted}`;

/** The remainder, stored as an invoice — what the next remainder reads back. */
function asInvoice(uid: string, built: RemainingInvoice): RemainingInvoiceSource {
  return { uid, status: "draft", items: built.items as unknown as InvoiceItem[], destinations: built.destinations };
}

Deno.test("buildRemainingInvoice: a new line, a quantity increase and an extension, built once, leave nothing to bill", () => {
  // Billed: 2 lights at 3 days. Order now: 3 lights at 7 days, plus a tripod.
  // Remainder: 1 light at 7 days (full window), the tripod whole, and an
  // extension section billing 2 lights at max(7,5) − max(3,5) = 2 added days.
  // Canonical order: a destination's own lines before its groups.
  const order = [DEST_ITEM, line("prod-tripod", [D, "prod-tripod"], 1, 3000, 7), GROUP_ITEM, line(LIGHT, [D, G, LIGHT], 3, 1000, 7)];
  const billed = [billedWithPair("a", lightOrder(2, 3))];
  const built = remainingInvoiceOf(orderSource(order, 7), billed, [], CTX, mint);

  const rows = built.items.map((it) => [it.path.join("/"), it.type, (it as { quantity?: number }).quantity ?? null, daysOf(it)]);
  const E = built.items.find((it) => (it as { path_extension_for?: string[] }).path_extension_for)!.uid;
  assertEquals(rows, [
    [O, "order", null, null],
    [`${O}/${D}`, "destination", null, null],
    [`${O}/${D}/prod-tripod`, "rental", 1, 7],
    [`${O}/${D}/${G}`, "group", null, null],
    [`${O}/${D}/${G}/${LIGHT}`, "rental", 1, 7],
    [`${O}/${E}`, "destination", null, null],
    [`${O}/${E}/${G}`, "group", null, null],
    [`${O}/${E}/${G}/${LIGHT}`, "rental", 2, 2],
  ]);
  // The section's pair charges from the day after the billed window ended (Wed Sep 9) to the order's end (its 7th business day).
  const pair = built.destinations.find((p) => p.uid === E)!;
  // The order pair's legacy charge fields are not carried onto the section (charge-windows step 5).
  assertEquals(["charge_start", "charge_start_fs", "charge_end", "charge_end_fs", "days_charged"].filter((k) => k in pair.dates), []);
  // ONE window, instants only; its lines STATE the added days (ruling 8).
  assertEquals(pair.dates.charge_windows, [{ start: "2026-09-10T00:00:00.000-05:00", end: endFor(7) }]);
  assertEquals(remainderView(O, order, [...billed, asInvoice("r", built)], pairs(7), CTX).lines, []);
  // What the API's write guards assert: paths are what the one author computes, and rows are unique.
  assertEquals(validateInvoiceItemPaths(built.items as unknown as InvoiceItem[]), []);
  assertEquals(validateInvoiceItemUniqueness(built.items as unknown as InvoiceItem[]), []);
});

Deno.test("buildRemainingInvoice: a component increase carries its kit at quantity 0, so the component bills its own path", () => {
  // Order: 2 kits of 8 stakes, now 10 stakes. Billed: the kits and 8 stakes.
  const kitOrder = (stakes: number) => [DEST_ITEM, line(KIT, [D, KIT], 2, 5000), line(STAKE, [D, KIT, STAKE], stakes, 100)];
  const order = kitOrder(10);
  const billed = [billedWithPair("a", kitOrder(8))];
  const built = remainingInvoiceOf(orderSource(order), billed, [], CTX, mint);
  assertEquals(
    built.items.filter((it) => it.type === "rental").map((it) => [it.path.join("/"), (it as { quantity: number }).quantity]),
    [[`${O}/${D}/${KIT}`, 0], [`${O}/${D}/${KIT}/${STAKE}`, 2]],
  );
  assertEquals(remainderView(O, order, [...billed, asInvoice("r", built)], pairs(), CTX).lines, []);
});

Deno.test("buildRemainingInvoice: units billed at different days extend in one section per billed window", () => {
  // 3 at 5 days on a, 2 at 8 days on b; the order now 10 days.
  // Sections: 3 units at 10 − 5 = 5 added days, 2 units at 10 − 8 = 2.
  const order = lightOrder(5, 10);
  const billed = [
    billedWithPair("a", lightOrder(3, 5)),
    billedWithPair("b", lightOrder(2, 8)),
  ];
  const built = remainingInvoiceOf(orderSource(order, 10), billed, [], CTX, mint);
  const extensions = built.items.filter((it) => it.type === "rental").map((it) => [(it as { quantity: number }).quantity, daysOf(it)]);
  assertEquals(extensions, [[3, 5], [2, 2]]);
  // a's window ended Fri Sep 11 (5th business day), b's Wed Sep 16 (8th).
  assertEquals(built.destinations.slice(1).map((p) => p.dates.charge_windows![0].start), ["2026-09-12T00:00:00.000-05:00", "2026-09-17T00:00:00.000-05:00"]);
  assertEquals(remainderView(O, order, [...billed, asInvoice("r", built)], pairs(10), CTX).lines, []);
});

Deno.test("buildRemainingInvoice: a second extension extends from the days the first one billed", () => {
  // 2 at 3 days, extended to 7 by a first remainder (2 added), then the order
  // goes to 12: the second remainder adds 12 − 7 = 5 days, not 12 − 5 = 7.
  const billed = [billedWithPair("a", lightOrder(2, 3))];
  const first = asInvoice("r1", remainingInvoiceOf(orderSource(lightOrder(2, 7), 7), billed, [], CTX, mint));
  const order = lightOrder(2, 12);
  const second = remainingInvoiceOf(orderSource(order, 12), [...billed, first], [], CTX, mint);
  assertEquals(second.items.filter((it) => it.type === "rental").map((it) => daysOf(it)), [5]);
  assertEquals(remainderView(O, order, [...billed, first, asInvoice("r2", second)], pairs(12), CTX).lines, []);
});

Deno.test("buildRemainingInvoice: over-billing is returned for a credit note, never netted into the remainder", () => {
  // Billed 3 at 7 days; the order is now 2 at 3 days. Nothing remains to bill.
  const built = remainingInvoiceOf(orderSource(lightOrder(2, 3), 3), [billedWithPair("a", lightOrder(3, 7))], [], CTX, mint);
  assertEquals(built.items, []);
  assertEquals(built.overbilled, [
    { path: [D, G, LIGHT], quantity: -1, extension_counts: [] },
    { path: [D, G, LIGHT], quantity: 3, extension_counts: [tier("week", -2, 5)] },
  ]);
});

Deno.test("buildRemainingInvoice: an unaligned scope fails closed", () => {
  const stray = invoice("a", [{ ...DEST_ITEM, uid: "dest-other", path: ["dest-other"] } as LineItem, line(LIGHT, ["dest-other", LIGHT], 1, 1000)]);
  const built = remainingInvoiceOf(orderSource(lightOrder(3)), [stray], [], CTX, mint);
  assertEquals([built.items, built.unaligned], [[], ["a"]]);
});


// ── CRMS-authored invoices (owner, 2026-09-16) ──

const crms = (inv: AccountedInvoice, crmsId: number | string = 4711): AccountedInvoice => ({ ...inv, crms_id: crmsId });

Deno.test("quantityAccounting: a live CRMS-authored invoice fails the remainder closed, and names it", () => {
  const order = [...lightOrder(6), line("prod-tripod", [D, "prod-tripod"], 1, 3000)];
  const billedBy = [crms(invoice("a", lightOrder(4), "paid")), invoice("b", lightOrder(1), "issued")];
  assertEquals(remainderView(O, order, billedBy, pairs(), CTX), { lines: [], compared: ["a", "b"], unaligned: [], crms_authored: ["a"], credits_unkeyed: [] });
  const built = remainingInvoiceOf(orderSource(order), billedBy, [], CTX, mint);
  assertEquals([built.items, built.destinations, built.overbilled, built.crms_authored], [[], [], [], ["a"]]);
  // The sum is not a remainder: a diff still reads what CRMS billed.
  assertEquals(billedAR(O, order, billedBy).byPath.get(lightKey)?.quantity, 5);
});

Deno.test("quantityAccounting: the same order billed natively still has a remainder — the refusal is the crms_id, nothing else", () => {
  const order = [...lightOrder(6), line("prod-tripod", [D, "prod-tripod"], 1, 3000)];
  const native = [invoice("a", lightOrder(4), "paid"), invoice("b", lightOrder(1), "issued")];
  const { lines, crms_authored } = remainderView(O, order, native, pairs(), CTX);
  assertEquals([lines.map((l) => [l.path.at(-1), l.quantity, l.new]), crms_authored], [[[LIGHT, 1, false], ["prod-tripod", 1, true]], []]);
  assertEquals(remainingInvoiceOf(orderSource(order), native, [], CTX, mint).items.length > 0, true);
});

Deno.test("quantityAccounting: a VOID CRMS invoice, a null crms_id and an empty one do not refuse", () => {
  const order = lightOrder(6);
  const billedBy = [
    crms(invoice("v", lightOrder(6), "void")),
    { ...invoice("a", lightOrder(2), "paid"), crms_id: null },
    crms(invoice("b", lightOrder(2), "issued"), ""),
  ];
  const result = remainderView(O, order, billedBy, pairs(), CTX);
  assertEquals([result.crms_authored, result.lines.map((l) => l.quantity)], [[], [2]]);
  assertEquals(remainingInvoiceOf(orderSource(order), billedBy, [], CTX, mint).crms_authored, []);
});

Deno.test("quantityAccounting: a string crms_id refuses as a number does", () => {
  assertEquals(crmsAuthoredInvoices([crms(invoice("a", lightOrder(1), "draft"), "1911")]), ["a"]);
});

// ── Windows, not day counts: the 2026-09-16 census shapes (api-cloudrun#680 R1) ──

Deno.test("quantityAccounting: an unmoved window extends nothing, whatever the billed line's days say", () => {
  // Prod #990: the invoice pair and the order pair both end Sep 13 at 7 days, and the
  // billed row is stored at 3 days (a CRMS line with no or hand-held days). The
  // retired line-day rule billed max(7,5) − max(3,5) = 2 days, 800¢, and built a
  // section charging from Sep 14 to Sep 13.
  const invoices = [invoice("a", lightOrder(2, 3), "issued", { days: 7 })];
  assertEquals(remainderView(O, lightOrder(2, 7), invoices, pairs(7), CTX).lines, []);
  const built = remainingInvoiceOf(orderSource(lightOrder(2, 7), 7), invoices, [], CTX, mint);
  assertEquals([built.items, built.overbilled], [[], []]);
});

Deno.test("quantityAccounting: a long rental billed in two parts on the full window extends nothing", () => {
  // Prod #361: two invoices each carry the order's whole 45-day window, their rows
  // billing 35 and 10 days. The retired rule read each as short of 45: +10 and +35 days.
  const invoices = [
    invoice("a", lightOrder(1, 35), "issued", { days: 45 }),
    invoice("b", lightOrder(1, 10), "issued", { days: 45 }),
  ];
  assertEquals(remainderView(O, lightOrder(2, 45), invoices, pairs(45), CTX).lines, []);
});

Deno.test("quantityAccounting: a recounted day total on the same window extends nothing", () => {
  // Prod #310: the same window counted 10 days on the invoice, 11 on the order.
  const invoices = [invoice("a", lightOrder(2, 10), "issued", { days: 10, end: endFor(11) })];
  assertEquals(remainderView(O, lightOrder(2, 11), invoices, pairs(11), CTX).lines, []);
});

Deno.test("quantityAccounting: a later window extends by the PAIRS' days, not the billed line's", () => {
  // Prod #898: the invoice pair charged 5 days ending Fri Sep 11; the order now ends
  // Fri Sep 18 at 10 days. The billed row stores 11 days by hand — the pairs decide: +5 days,
  // 2 × 1000 × 5 ÷ 5 = 2000¢ (owner, 2026-09-16: a hand-held row extends on top).
  const invoices = [invoice("a", lightOrder(2, 11), "issued", { days: 5 })];
  assertEquals(remainderView(O, lightOrder(2, 10), invoices, pairs(10), CTX).lines.map((l) => [l.quantity, l.extension_cents]), [[0, 2000]]);
  const built = remainingInvoiceOf(orderSource(lightOrder(2, 10), 10), invoices, [], CTX, mint);
  const section = built.destinations.find((p) => p.uid !== D)!;
  assertEquals(section.dates.charge_windows, [{ start: "2026-09-12T00:00:00.000-05:00", end: endFor(10) }]);
  // Its line states the 5 days the pairs add.
  assertEquals(built.items.filter((it) => it.type === "rental").map((it) => daysOf(it)), [5]);
});

Deno.test("quantityAccounting: an earlier window is a shortening, returned for a credit note", () => {
  // Prod #910: billed 18 days ending Sep 24; the order now ends Sep 21 at 15.
  // 2 × 1000 × (15 − 18) ÷ 5 = −1200¢.
  const invoices = [invoice("a", lightOrder(2, 18))];
  assertEquals(remainderView(O, lightOrder(2, 15), invoices, pairs(15), CTX).lines.map((l) => l.extension_cents), [-1200]);
  assertEquals(remainingInvoiceOf(orderSource(lightOrder(2, 15), 15), invoices, [], CTX, mint).overbilled, [
    { path: [D, G, LIGHT], quantity: 2, extension_counts: [tier("week", -3, 5)] },
  ]);
});

Deno.test("quantityAccounting: a window that ends later but meters no more days extends nothing", () => {
  // The order's window now runs over a weekend past its 5th business day: the
  // dates moved, the metered count did not, and a zero delta is dropped.
  const invoices = [invoice("a", lightOrder(2, 5), "issued", { days: 5 })];
  assertEquals(remainderView(O, lightOrder(2, 5), invoices, pairs(5, chicagoDayAtTimeOf(endFor(5), 2, START)), CTX).lines, []);
});

// ── The window SET, not just its last end (api-cloudrun#1028 phase 1a) ───────
//
// The retired gate asked one question — does the day delta agree with the
// direction the LAST window's end moved? — so it could not see a middle window
// change at all. These fixtures carry three windows so the last end can be held
// fixed while the set underneath it moves.

/** Three 5-business-day windows with gaps: business days [1–5], [8–12], [15–19]. */
const W1 = { start: START, end: endFor(5) };
const W2 = { start: endFor(8), end: endFor(12) };
const W3 = { start: endFor(15), end: endFor(19) };

const multiPair = (uid: string, windows: readonly { start: string; end: string }[]) =>
  ({ uid, dates: { charge_windows: windows } }) as unknown as DocDestinationType;

/** An invoice under order O whose D pair states `windows` verbatim. */
function multiInvoice(uid: string, items: LineItem[], windows: readonly { start: string; end: string }[]): AccountedInvoice {
  const divider = { uid: O, type: "order", name: "Order", description: "", path: [O] } as unknown as InvoiceItem;
  return {
    uid,
    status: "issued",
    items: [divider, ...(buildOrderScopedItems(items, O) as unknown as InvoiceItem[])],
    destinations: [{ ...multiPair(D, windows), uid_source: O }] as never,
  };
}

Deno.test("quantityAccounting: a DROPPED MIDDLE window is a shortening, though the last end never moved", () => {
  // 🔴 The defect api-cloudrun#1028 phase 1a fixes. The invoice billed all three
  // windows (15 billable days); the order now states W1 and W3 only (10). Both
  // sets END at W3's end, so the retired end-direction gate read direction 0 and
  // reported NOTHING — a $2,000 over-bill with no remedy offered.
  // 2 × 1000 × (10 − 15) ÷ 5 = −2000¢.
  const invoices = [multiInvoice("a", lightOrder(2, 15), [W1, W2, W3])];
  const order = { uid: O, number: 1012, items: lightOrder(2, 10), destinations: [multiPair(D, [W1, W3])] };
  assertEquals(remainderView(O, order.items, invoices, order.destinations, CTX).lines.map((l) => l.extension_cents), [-2000]);
  assertEquals(remainingInvoiceOf(order, invoices, [], CTX, mint).overbilled, [
    { path: [D, G, LIGHT], quantity: 2, extension_counts: [tier("week", -1, 1)] },
  ]);
});

Deno.test("quantityAccounting: a SHRUNK middle window is a shortening, though the last end never moved", () => {
  // W2 shortened from 5 days to 2 (floored to 5 billable), so the DATES move while
  // billableDays does not: 15 → 15. The set gate fires on the dates, the day delta
  // is 0, and a 0 extension is dropped — no phantom credit, no phantom extension.
  const invoices = [multiInvoice("a", lightOrder(2, 15), [W1, W2, W3])];
  const shrunk = { ...W2, end: endFor(9) };
  const order = { uid: O, number: 1012, items: lightOrder(2, 15), destinations: [multiPair(D, [W1, shrunk, W3])] };
  assertEquals(remainderView(O, order.items, invoices, order.destinations, CTX).lines, []);
});

Deno.test("quantityAccounting: an identical multi-window set extends nothing, whatever the stored days say", () => {
  // The recount guard, across a SET rather than one window: the order LINE says
  // 18 days while both pairs state the same dates. Identical dates ⇒ 0; a line's
  // own count never decides an extension.
  const invoices = [multiInvoice("a", lightOrder(2, 15), [W1, W2, W3])];
  const recounted = [{ ...W1 }, { ...W2 }, { ...W3 }];
  const order = { uid: O, number: 1012, items: lightOrder(2, 18), destinations: [multiPair(D, recounted)] };
  assertEquals(remainderView(O, order.items, invoices, order.destinations, CTX).lines, []);
  assertEquals(remainingInvoiceOf(order, invoices, [], CTX, mint).overbilled, []);
});

Deno.test("quantityAccounting: an invoice stating its OWN narrower windows credits nothing (owner ruling)", () => {
  // A partial bill (core#112): the invoice states W1 alone while the order states
  // W1+W2+W3. The sets differ, so the gate does not fire — but the delta is
  // POSITIVE (15 − 5 = +10), an extension still owed, never an over-bill.
  // There is deliberately no sub-cover test that would read this as a shortening.
  const invoices = [multiInvoice("a", lightOrder(2, 5), [W1])];
  const order = { uid: O, number: 1012, items: lightOrder(2, 15), destinations: [multiPair(D, [W1, W2, W3])] };
  const { lines } = remainderView(O, order.items, invoices, order.destinations, CTX);
  // 2 × 1000 × (15 − 5) ÷ 5 = +4000¢.
  assertEquals(lines.map((l) => l.extension_cents), [4000]);
  assertEquals(remainingInvoiceOf(order, invoices, [], CTX, mint).overbilled, []);
});

Deno.test("quantityAccounting: a window set re-authored at a different TIME OF DAY extends nothing", () => {
  // The gate compares Chicago calendar DATES, not instants: a pair re-saved at
  // 09:00 covers the same days and charges the same.
  const atNine = [W1, W2, W3].map((w) => ({ ...w, start: w.start.replace("T00:", "T09:"), end: w.end.replace("T00:", "T09:") }));
  const invoices = [multiInvoice("a", lightOrder(2, 15), [W1, W2, W3])];
  const order = { uid: O, number: 1012, items: lightOrder(2, 15), destinations: [multiPair(D, atNine)] };
  assertEquals(remainderView(O, order.items, invoices, order.destinations, CTX).lines, []);
});

// ── The offer's predicate IS the build's (core#120) ─────────────────────

/**
 * Every shape the remainder builders meet, each as the ORDER source, the
 * invoices billing it, and the credit notes against them — both builders net
 * the same notes (core#121).
 */
const parityCases = (): Array<{ name: string; order: ReturnType<typeof orderSource>; invoices: AccountedInvoice[]; notes?: AccountedCreditNote[] }> => [
  { name: "fully billed", order: orderSource(lightOrder(5)), invoices: [invoice("a", lightOrder(3)), invoice("b", lightOrder(2))] },
  { name: "units left", order: orderSource(lightOrder(6)), invoices: [invoice("a", lightOrder(4))] },
  { name: "only over-billed", order: orderSource(lightOrder(2)), invoices: [invoice("a", lightOrder(3), "issued")] },
  { name: "a new line", order: orderSource([...lightOrder(2), line("prod-tripod", [D, "prod-tripod"], 1, 3000)]), invoices: [invoice("a", lightOrder(2))] },
  { name: "extension owed", order: orderSource(lightOrder(2, 7), 7), invoices: [invoice("a", lightOrder(2, 3))] },
  { name: "extension netted by a section", order: orderSource(lightOrder(2, 7), 7), invoices: [invoice("a", lightOrder(2, 3)), extensionInvoice("b", 2, 2)] },
  {
    name: "over-billed units, extension owed",
    order: orderSource(lightOrder(2, 7), 7),
    invoices: [invoice("a", lightOrder(3, 3), "issued")],
  },
  {
    name: "a dropped middle window",
    order: { uid: O, number: 1012, items: lightOrder(2, 10), destinations: [multiPair(D, [W1, W3])] },
    invoices: [multiInvoice("a", lightOrder(2, 15), [W1, W2, W3])],
  },
  {
    // Row a (2 units, 15 days) is SHORTENED to 10: 2 × 1000 × −5 ÷ 5 = −2000¢.
    // Row b (1 unit, 5 days) is LENGTHENED to 10: 1 × 1000 × 5 ÷ 5 = +1000¢.
    // Net −1000¢, yet the build bills row b's 5 added days.
    name: "one window shortened, another lengthened, netting negative",
    order: { uid: O, number: 1012, items: lightOrder(3, 10), destinations: [multiPair(D, [W1, W2])] },
    invoices: [multiInvoice("a", lightOrder(2, 15), [W1, W2, W3]), multiInvoice("b", lightOrder(1, 5), [W1])],
  },
  {
    // The same at 1 + 1 units: −1000¢ + 1000¢ nets to exactly 0, and the line
    // used to be dropped before anything asked whether it billed.
    name: "one window shortened, another lengthened, netting zero",
    order: { uid: O, number: 1012, items: lightOrder(2, 10), destinations: [multiPair(D, [W1, W2])] },
    invoices: [multiInvoice("a", lightOrder(1, 15), [W1, W2, W3]), multiInvoice("b", lightOrder(1, 5), [W1])],
  },
  {
    // A $0 line whose window grew: the extension prices to 0¢, the build still emits it.
    name: "a $0 line extended",
    order: orderSource([DEST_ITEM, GROUP_ITEM, line(LIGHT, [D, G, LIGHT], 2, 0, 7)], 7),
    invoices: [invoice("a", [DEST_ITEM, GROUP_ITEM, line(LIGHT, [D, G, LIGHT], 2, 0, 3)])],
  },
  {
    // Ordered 2, billed 5, and the offer's note reversed the 3: nothing either way.
    name: "over-billing credited back",
    order: orderSource(lightOrder(2)),
    invoices: [invoice("a", lightOrder(5), "issued")],
    notes: [reversal("cn1", "a", 3)],
  },
  {
    // core#121: billed 7, 2 credited back when the order was cut to 5, and the
    // order is 7 again. Billed nets to 5, so 2 are owed — the build used to read
    // 7 billed and 409.
    name: "credited, then the order grew back",
    order: orderSource(lightOrder(7)),
    invoices: [invoice("a", lightOrder(7), "issued")],
    notes: [reversal("cn1", "a", 2)],
  },
];

Deno.test("remainingForOrder: a line `bills` exactly when buildRemainingInvoice would bill it (core#120)", () => {
  for (const { name, order, invoices, notes = [] } of parityCases()) {
    const offered = remainderView(O, order.items, invoices, order.destinations, CTX, notes).lines.some((l) => l.bills);
    const built = remainingInvoiceOf(order, invoices, notes, CTX, mint).items.length > 0;
    assertEquals(offered, built, name);
  }
});

Deno.test("remainingForOrder: the parity cases reach both answers and every arm (core#120)", () => {
  // Without this the parity sweep could pass over a table that never bills, or
  // never refuses — and the cents-based predicate it replaced must FAIL it.
  const results = parityCases().map(({ name, order, invoices, notes = [] }) => {
    const lines = remainderView(O, order.items, invoices, order.destinations, CTX, notes).lines;
    return {
      name,
      built: remainingInvoiceOf(order, invoices, notes, CTX, mint).items.length > 0,
      byCents: lines.some((l) => l.quantity > 0 || l.extension_cents > 0),
      overbilledOnly: lines.length > 0 && lines.every((l) => !l.bills),
    };
  });
  assertEquals(results.some((r) => r.built), true, "some case bills");
  assertEquals(results.some((r) => !r.built), true, "some case refuses");
  assertEquals(results.filter((r) => r.overbilledOnly).map((r) => r.name), ["only over-billed", "a dropped middle window"]);
  assertEquals(
    results.filter((r) => r.byCents !== r.built).map((r) => r.name),
    ["one window shortened, another lengthened, netting negative", "one window shortened, another lengthened, netting zero", "a $0 line extended"],
    "the cents predicate the issue proposed disagrees with the build exactly here",
  );
});

Deno.test("buildRemainingInvoice: units a credit gave back are billed again when the order needs them (core#121)", () => {
  // Billed 7, 2 reversed ⇒ 5 billed; the order states 7 ⇒ the remainder bills 2.
  // Without the note it reads 7 billed and has nothing to build.
  const order = orderSource(lightOrder(7));
  const invoices = [invoice("a", lightOrder(7), "issued")];
  const lightRows = (built: RemainingInvoice) =>
    built.items.filter((it) => it.uid === LIGHT).map((it) => (it as { quantity?: number }).quantity);
  assertEquals(lightRows(remainingInvoiceOf(order, invoices, [reversal("cn1", "a", 2)], CTX, mint)), [2]);
  assertEquals(lightRows(remainingInvoiceOf(order, invoices, [], CTX, mint)), []);
  // A void note gave nothing back, so it nets nothing.
  assertEquals(lightRows(remainingInvoiceOf(order, invoices, [reversal("cn1", "a", 2, { status: "void" })], CTX, mint)), []);
});

// ── Credit notes net the units they reverse (api-cloudrun#1028 phase 1b) ─────

/** A credit note reversing `quantity` units of invoice `inv` at the light line's path. */
const reversal = (
  uid: string,
  inv: string,
  quantity: number,
  over: Partial<AccountedCreditNote> & { reverses_billing?: boolean; path?: string[] } = {},
): AccountedCreditNote => ({
  uid,
  status: over.status ?? "issued",
  sources: over.sources ?? [{ collection: "invoices", uid: inv }],
  items: [{
    quantity,
    uid_billing: inv,
    path_billing_item: over.path ?? [O, D, G, LIGHT],
    reverses_billing: over.reverses_billing ?? true,
  }],
});

/** Ordered 2, billed 5 — over-billed by 3 until something credits them back. */
const overBilled = () => ({ order: lightOrder(2), invoices: [invoice("a", lightOrder(5), "issued")] });

Deno.test("quantityAccounting: a credit note that reverses billing NETS its units, and the over-billing clears", () => {
  const { order, invoices } = overBilled();
  // Before: 5 billed against 2 ordered = −3 units, 3 × 1000 = −3000¢.
  assertEquals(remainderView(O, order, invoices, pairs(), CTX).lines.map((l) => [l.invoiced, l.quantity, l.quantity_cents]), [[5, -3, -3000]]);
  // After a note reversing exactly those 3: billed 2, nothing left either way.
  assertEquals(remainderView(O, order, invoices, pairs(), CTX, [reversal("cn1", "a", 3)]).lines, []);
});

Deno.test("quantityAccounting: a credit note WITHOUT the marker does not net — a write-off is not a billing reversal", () => {
  // 🔴 The trap this guards. `bad_debt` writes money off and `adjustment`
  // covers loss-and-damage; neither returns units, so neither may reduce what the
  // invoices bill. Gating on `reason` instead of on an explicit marker is what
  // would make the remainder offer to RE-BILL written-off units — CN-1009 alone
  // credits ~35 lines at full quantity.
  const { order, invoices } = overBilled();
  const writeOff = reversal("cn1", "a", 3, { reverses_billing: false });
  assertEquals(remainderView(O, order, invoices, pairs(), CTX, [writeOff]).lines.map((l) => l.quantity), [-3]);
  // …and it is not silently swallowed either: an unmarked line is simply not a
  // reversal, so it is not "unkeyed" — there is nothing to key.
  assertEquals(remainderView(O, order, invoices, pairs(), CTX, [writeOff]).credits_unkeyed, []);
});

Deno.test("quantityAccounting: only an issued or applied note nets — a draft and a void one do not", () => {
  const { order, invoices } = overBilled();
  const at = (status: AccountedCreditNote["status"]) =>
    remainderView(O, order, invoices, pairs(), CTX, [reversal("cn1", "a", 3, { status })]).lines.map((l) => l.quantity);
  assertEquals(at("issued"), []);
  assertEquals(at("applied"), []);
  // A draft has credited nothing yet; a void one has been taken back.
  assertEquals(at("draft"), [-3]);
  assertEquals(at("void"), [-3]);
});

Deno.test("quantityAccounting: a reversal this cannot KEY is reported, never silently dropped", () => {
  // 🔴 "No credits found" and "no credits" must not print the same thing. A note
  // with no row identity, or one naming two invoices, is named in `credits_unkeyed`
  // so a caller can say so rather than reporting a clean zero.
  const { order, invoices } = overBilled();
  const noPath = { ...reversal("cn1", "a", 3), items: [{ quantity: 3, reverses_billing: true }] } as AccountedCreditNote;
  const noRow = reversal("cn2", "a", 3, { path: [O, D, G, "prod-not-billed"] });
  for (const note of [noPath, noRow]) {
    const out = remainderView(O, order, invoices, pairs(), CTX, [note]);
    // Nothing netted — the over-billing still stands…
    assertEquals(out.lines.map((l) => l.quantity), [-3]);
    // …and the note is NAMED, which is the whole point.
    assertEquals(out.credits_unkeyed, [note.uid]);
  }
});

Deno.test("quantityAccounting: a reversal is keyed to ONE invoice — the same path on a sibling does not net", () => {
  // A path key is unique only within one document, so the invoice uid is part of
  // the key. A note against invoice "b" must not reduce what "a" bills.
  const order = lightOrder(2);
  const invoices = [invoice("a", lightOrder(5), "issued")];
  assertEquals(remainderView(O, order, invoices, pairs(), CTX, [reversal("cn1", "b", 3)]).lines.map((l) => l.quantity), [-3]);
});

Deno.test("quantityAccounting: an over-credit reads NEGATIVE in the fold and is floored only where a caller acts on it (R2)", () => {
  const order = lightOrder(2);
  const invoices = [invoice("a", lightOrder(5), "issued")];
  const notes = [reversal("cn1", "a", 99)];
  // The fold surfaces it: reversing 99 of a 5-unit row bills −94, never a silent 0.
  assertEquals(billedAR(O, order, invoices, notes).byPath.get(lightKey)?.quantity, -94);
  // The remainder ACTS on the figure, so it floors there: it offers the 2 ordered, never 96.
  const { lines } = remainderView(O, order, invoices, pairs(), CTX, notes);
  assertEquals(lines.map((l) => [l.invoiced, l.quantity]), [[0, 2]]);
});

// ── The over-billing OFFER (api-cloudrun#1028 phase 1d) ──────────────────────

/** An issued invoice with a document number and an outstanding balance. */
const biller = (uid: string, items: LineItem[], number: number, due: number, window?: { days: number; end?: string }): AccountedInvoice => ({
  ...invoice(uid, items, "issued", window),
  number,
  amount_due_cents: due,
});

const src = (items: LineItem[], days = 5) => ({ uid: O, number: 1012, items, destinations: pairs(days) });

Deno.test("buildOverbillingCredits: over-billed units become one credit line against the row that billed them", () => {
  // Ordered 2, billed 5 on one invoice: credit 3 units at the INVOICE line's terms.
  const invoices = [biller("a", lightOrder(5), 2001, 5000)];
  const out = overbillingOf(src(lightOrder(2)), invoices, CTX);
  assertEquals(out.notes.length, 1);
  assertEquals(out.notes[0].uid_billing, "a");
  assertEquals(out.notes[0].lines.map((l) => [l.order_path.join("/"), l.quantity]), [[lightKey, 3]]);
  // The row identity it will credit is the INVOICE path, not the order path.
  assertEquals(out.notes[0].lines[0].path_billing_item, [O, D, G, LIGHT]);
  assertEquals([out.refused, out.crms_authored, out.unaligned], [[], [], []]);
});

Deno.test("buildOverbillingCredits: a credit note this feature already raised CLEARS the offer", () => {
  // The whole point of phase 1b's netting: taking the offer must end it.
  const invoices = [biller("a", lightOrder(5), 2001, 5000)];
  const order = src(lightOrder(2));
  assertEquals(overbillingOf(order, invoices, CTX).notes.length, 1);
  assertEquals(overbillingOf(order, invoices, CTX, [reversal("cn1", "a", 3)]).notes, []);
});

Deno.test("buildOverbillingCredits: ordering is a choice of MONEY — an invoice with a balance is offered first", () => {
  // Both over-bill. #2001 is fully paid, #2002 still owes. A note against a paid
  // invoice is issuable and NOT allocatable to it, so it would leave the money
  // sitting as unconsumed credit — the one with a balance goes first, even though
  // it is the higher number.
  const invoices = [biller("paid", lightOrder(3), 2001, 0), biller("owing", lightOrder(3), 2002, 9000)];
  const out = overbillingOf(src(lightOrder(2)), invoices, CTX);
  assertEquals(out.notes.map((n) => n.uid_billing), ["owing", "paid"]);
});

Deno.test("buildOverbillingCredits: a DRAFT biller is refused — edit the draft, do not credit it", () => {
  const invoices = [{ ...invoice("a", lightOrder(5), "draft"), number: 2001, amount_due_cents: 5000 }];
  const out = overbillingOf(src(lightOrder(2)), invoices, CTX);
  assertEquals(out.notes, []);
  assertEquals(out.refused.map((r) => [r.order_path.join("/"), r.reason.includes("DRAFT")]), [[lightKey, true]]);
});

Deno.test("buildOverbillingCredits: a shortened window credits TIME against the row that last billed them", () => {
  // Billed 18 days ending later; the order now charges 15 — a 3-day shortening.
  // The line carries `credited_counts`, not units; its money is the credit's to price.
  const invoices = [biller("a", lightOrder(2, 18), 2001, 5000)];
  const out = overbillingOf(src(lightOrder(2, 15), 15), invoices, CTX);
  assertEquals(out.notes.length, 1);
  assertEquals(
    out.notes[0].lines.map((l) => [l.quantity, l.credited_counts]),
    [[2, [tier("week", 3, 5)]]],
  );
});

Deno.test("buildOverbillingCredits: fails closed exactly as a remainder does", () => {
  // A live CRMS-authored invoice: the offer must not act, and must say why.
  const crms = { ...biller("a", lightOrder(5), 2001, 5000), crms_id: 1087 };
  const out = overbillingOf(src(lightOrder(2)), [crms], CTX);
  assertEquals([out.notes, out.crms_authored], [[], ["a"]]);
});

Deno.test("buildOverbillingCredits: over-billing across two invoices is two notes, never one", () => {
  // A credit note belongs to ONE invoice, so this cannot be a single note.
  // Ordered 2, billed 3 + 3 = 6 → 4 units over, taken from the larger rows first.
  const invoices = [biller("a", lightOrder(3), 2001, 9000), biller("b", lightOrder(3), 2002, 9000)];
  const out = overbillingOf(src(lightOrder(2)), invoices, CTX);
  assertEquals(out.notes.map((n) => n.uid_billing), ["a", "b"]);
  assertEquals(out.notes.reduce((t, n) => t + n.lines.reduce((s, l) => s + l.quantity, 0), 0), 4);
});

Deno.test("quantityAccounting: a row billed on no known window extends nothing", () => {
  const bare = { ...invoice("a", lightOrder(2, 3)), destinations: undefined };
  assertEquals(remainderView(O, lightOrder(2, 10), [bare], pairs(10), CTX).lines, []);
  // No order pair, so no window to extend to.
  const account = orderAccount(O, lightOrder(2, 10), [invoice("a", lightOrder(2, 3))], [], CTX);
  assertEquals(account.lines.find((l) => l.path.join("/") === lightKey)?.extension.amount_cents, 0);
});

// ── substituted_for: merges and partial swaps (manager#414, Track S1) ─────────

const TRIPOD = "prod-tripod";
const tripodKey = `${D}/${G}/${TRIPOD}`;

/** Light 2 and Tripod 2 under one group. */
/** An invoice of `items`, then `substituted_for` stamped on the rows it names — the fixture's projection drops unknown keys. */
function stamped(uid: string, items: LineItem[], entries: Record<string, Array<{ path: string[]; quantity: number }>>): AccountedInvoice {
  const inv = invoice(uid, items);
  for (const it of inv.items) {
    const found = entries[it.path.slice(1).join("/")];
    if (found) (it as InvoiceItem).substituted_for = found;
  }
  return inv;
}

const mergeOrder = (tripods = 2): LineItem[] => [
  DEST_ITEM,
  GROUP_ITEM,
  line(LIGHT, [D, G, LIGHT], 2, 1000),
  ...(tripods > 0 ? [line(TRIPOD, [D, G, TRIPOD], tripods, 3000)] : []),
];

Deno.test("quantityAccounting: a MERGE bills both lines — the substitute's own path by the rest, the replaced line by the entry", () => {
  // Both tripods merged into the Light row: 4 = 2 (the order's own Light) + 2 standing in.
  const inv = stamped("a", [DEST_ITEM, GROUP_ITEM, line(LIGHT, [D, G, LIGHT], 4, 1000)], { [lightKey]: [{ path: [D, G, TRIPOD], quantity: 2 }] });
  const billed = billedAR(O, mergeOrder(), [inv]);
  assertEquals(billed.byPath.get(lightKey)?.quantity, 2);
  assertEquals(billed.byPath.get(lightKey)?.rows.map((r) => [r.via, r.quantity]), [["direct", 2]]);
  assertEquals(billed.byPath.get(tripodKey)?.quantity, 2);
  assertEquals(billed.byPath.get(tripodKey)?.rows.map((r) => [r.via, r.quantity]), [["substitute", 2]]);
  assertEquals(remainderView(O, mergeOrder(), [inv], pairs(), CTX).lines, []);
});

Deno.test("quantityAccounting: a merge is SPENT once the order no longer carries X — its units count at the row's own path", () => {
  // The operator removed the tripods from the order (owner ruling, 2026-09-16).
  const inv = stamped("a", [DEST_ITEM, GROUP_ITEM, line(LIGHT, [D, G, LIGHT], 4, 1000)], { [lightKey]: [{ path: [D, G, TRIPOD], quantity: 2 }] });
  const billed = billedAR(O, mergeOrder(0), [inv]);
  assertEquals(billed.byPath.get(lightKey)?.quantity, 4);
  assertEquals(billed.byPath.has(tripodKey), false);
  // 4 billed of 2 ordered: over-billed by 2.
  assertEquals(remainderView(O, mergeOrder(0), [inv], pairs(), CTX).lines.map((l) => l.quantity), [-2]);
});

Deno.test("quantityAccounting: a partial kit swap through substituted_for credits X's components by the ORDER's ratio", () => {
  // Order: 4 kits, 8 stakes (2 per kit). Invoice: 2 kits + 4 stakes billed as themselves,
  // 2 kits swapped for an alternate kit whose 6 pegs all stand in for the kit.
  const ALT = "prod-alt-kit";
  const PEG = "prod-peg";
  const inv = stamped("a", [
    DEST_ITEM,
    line(KIT, [D, KIT], 2, 5000),
    line(STAKE, [D, KIT, STAKE], 4, 0),
    line(ALT, [D, ALT], 2, 5000),
    line(PEG, [D, ALT, PEG], 6, 0),
  ], { [`${D}/${ALT}`]: [{ path: [D, KIT], quantity: 2 }], [`${D}/${ALT}/${PEG}`]: [{ path: [D, KIT], quantity: 6 }] });
  const billed = billedAR(O, kitOrder(), [inv]);
  // Kit: 2 direct + 2 standing in = 4. Stakes: 4 direct + 2 × 8 ÷ 4 = 4 credited = 8.
  assertEquals([billed.byPath.get(`${D}/${KIT}`)?.quantity, billed.byPath.get(`${D}/${KIT}/${STAKE}`)?.quantity], [4, 8]);
  // The alternate kit and its pegs stand in entirely, so neither bills its own path.
  assertEquals([billsNoUnits(billed.byPath.get(`${D}/${ALT}`)), billsNoUnits(billed.byPath.get(`${D}/${ALT}/${PEG}`))], [true, true]);
  assertEquals(remainderView(O, kitOrder(), [inv], pairs(), CTX).lines, []);
});

Deno.test("quantityAccounting: merging a kit into a kit the order carries bills both kits and both component lines", () => {
  // Order: kit Y 2 (4 C), kit X 1 (2 C2). Invoice: X merged whole into Y.
  const YK = "prod-kit-y", XK = "prod-kit-x", C = "prod-c", C2 = "prod-c2";
  const order = [DEST_ITEM, line(YK, [D, YK], 2, 5000), line(C, [D, YK, C], 4, 0), line(XK, [D, XK], 1, 5000), line(C2, [D, XK, C2], 2, 0)];
  const inv = stamped("a", [DEST_ITEM, line(YK, [D, YK], 3, 5000), line(C, [D, YK, C], 6, 0)], {
    [`${D}/${YK}`]: [{ path: [D, XK], quantity: 1 }],
    [`${D}/${YK}/${C}`]: [{ path: [D, XK], quantity: 2 }],
  });
  const billed = billedAR(O, order, [inv]);
  // YK: 3 − 1 = 2. C: 6 − 2 = 4. XK: 1 standing in. C2: 1 × 2 ÷ 1 = 2 by ratio.
  assertEquals(
    [`${D}/${YK}`, `${D}/${YK}/${C}`, `${D}/${XK}`, `${D}/${XK}/${C2}`].map((k) => billed.byPath.get(k)?.quantity),
    [2, 4, 1, 2],
  );
  assertEquals(remainderView(O, order, [inv], pairs(), CTX).lines, []);
});


// ── The one credit fold (ruling 84, beta B) ──────────────────────────────────

/** A reversing note on invoice `inv`: one line per `[path, quantity, extra]`. */
const creditOn = (uid: string, inv: string, lines: Array<[string[], number, Record<string, unknown>?]>): AccountedCreditNote => ({
  uid,
  status: "issued",
  sources: [{ collection: "invoices", uid: inv }],
  items: lines.map(([path, quantity, extra]) => ({ quantity, uid_billing: inv, path_billing_item: [O, ...path], reverses_billing: true, ...extra })),
});

Deno.test("one credit fold: a TIME credit nets counts, never units, and clears the shortening it answers (R3)", () => {
  // Ordered 3 at 5 days, billed 3 at 10: one week over-billed on each unit.
  const order = lightOrder(3, 5);
  const invoices = [invoice("a", lightOrder(3, 10), "issued")];
  const before = remainderView(O, order, invoices, pairs(5), CTX).lines.map((l) => [l.invoiced, l.quantity, l.extension_cents]);
  assertEquals(before, [[3, 0, -3000]], "control: the shortening stands");
  // The offer's own credit: 3 units, one week each — what `buildOverbillingCredits` raises.
  const offered = overbillingOf(src(order), invoices.map((i) => ({ ...i, number: 1, amount_due_cents: 1 })), CTX).notes[0].lines[0];
  assertEquals([offered.quantity, offered.credited_counts], [3, fdwCounts(5)]);
  const note = creditOn("cn1", "a", [[[D, G, LIGHT], 3, { price: { counts: fdwCounts(5) } }]]);
  // Units stay billed (the defect read the 3 as whole units and offered to bill them again)…
  assertEquals(billedAR(O, order, invoices, [note]).byPath.get(lightKey)?.quantity, 3);
  // …and the week comes off the group: nothing is left either way.
  assertEquals(remainderView(O, order, invoices, pairs(5), CTX, [note]).lines, []);
  // A whole-unit credit states no time of its own (ruling 106: `[]`).
  const whole = creditOn("cn2", "a", [[[D, G, LIGHT], 1, { price: { counts: [] } }]]);
  assertEquals(billedAR(O, order, invoices, [whole]).byPath.get(lightKey)?.quantity, 2);
});

/** The partial kit swap of `kitOrder`: 2 kits as themselves, 2 swapped for ALT whose 6 pegs stand in too. */
const ALT = "prod-alt-kit";
const PEG = "prod-peg";
const swapInvoice = () =>
  stamped("a", [
    DEST_ITEM,
    line(KIT, [D, KIT], 2, 5000),
    line(STAKE, [D, KIT, STAKE], 4, 0),
    line(ALT, [D, ALT], 2, 5000),
    line(PEG, [D, ALT, PEG], 6, 0),
  ], { [`${D}/${ALT}`]: [{ path: [D, KIT], quantity: 2 }], [`${D}/${ALT}/${PEG}`]: [{ path: [D, KIT], quantity: 6 }] });
const kitAndStakes = (notes: AccountedCreditNote[]) => {
  const billed = billedAR(O, kitOrder(), [{ ...swapInvoice(), status: "issued" }], notes);
  return [`${D}/${KIT}`, `${D}/${KIT}/${STAKE}`].map((k) => billed.byPath.get(k)?.quantity);
};

Deno.test("one credit fold: a credit of a substitute ROOT takes its slice back from X, and X's components follow the order's ratio", () => {
  assertEquals(kitAndStakes([]), [4, 8], "control");
  // 1 of ALT, its slice [KIT:1]: KIT 4 → 3; stakes 4 + (2 − 1) × 8 ÷ 4 = 6.
  assertEquals(kitAndStakes([creditOn("cn1", "a", [[[D, ALT], 1, { substituted_for: [{ path: [D, KIT], quantity: 1 }] }]])]), [3, 6]);
});

Deno.test("one credit fold: a credit of a COMPONENT alone is judged by the INVOICE's anchors and does not un-bill X (api-cloudrun#1475)", () => {
  // 3 pegs, their stamped slice [KIT:3]. On the invoice PEG is a component: its
  // entries anchor nothing, so KIT and its stakes stay billed (R5: AR accepts any subset).
  const pegs = creditOn("cn1", "a", [[[D, ALT, PEG], 3, { substituted_for: [{ path: [D, KIT], quantity: 3 }] }]]);
  assertEquals(kitAndStakes([pegs]), [4, 8]);
  // …and its stand-in units net nowhere: PEG's own path bills nothing either way.
  const pegKey = `${D}/${ALT}/${PEG}`;
  assertEquals(billsNoUnits(billedAR(O, kitOrder(), [{ ...swapInvoice(), status: "issued" }], [pegs]).byPath.get(pegKey)), true);
  // Companion: judged by the CREDIT's own anchors — the row alone, so a root — the
  // same credit would take 3 units from KIT. The invoice's anchors are what refuse that.
  const ownAnchors = billedAR(O, kitOrder(), [{
    ...swapInvoice(),
    status: "issued",
    items: swapInvoice().items.filter((it) => it.path.join("/") !== `${O}/${D}/${ALT}`),
  }], [pegs]).byPath.get(`${D}/${KIT}`)?.quantity;
  assertEquals(ownAnchors, 2 + 6 - 3, "with PEG as the root, the credit DOES un-bill KIT");
});

Deno.test("one credit fold: Y [X1:2, X2:2] credited 3, then X1 leaves — X2 reads 1 and Y's own 1 (the ruling's answer)", () => {
  const X1 = "prod-x1", X2 = "prod-x2", Y = "prod-y";
  const inv = stamped("a", [DEST_ITEM, GROUP_ITEM, line(Y, [D, G, Y], 5, 1000)], {
    [`${D}/${G}/${Y}`]: [{ path: [D, G, X1], quantity: 2 }, { path: [D, G, X2], quantity: 2 }],
  });
  // Sliced while X1 was live: the first 3 units are [X1:2, X2:1].
  const note = creditOn("cn1", "a", [[[D, G, Y], 3, { substituted_for: [{ path: [D, G, X1], quantity: 2 }, { path: [D, G, X2], quantity: 1 }] }]]);
  const order = [DEST_ITEM, GROUP_ITEM, line(X2, [D, G, X2], 2, 1000)];
  const billed = billedAR(O, order, [{ ...inv, status: "issued" }], [note]);
  // X1's entry is spent: its 2 units, and the 2 the credit took of it, both count at Y's own path.
  assertEquals([billed.byPath.get(`${D}/${G}/${X2}`)?.quantity, billed.byPath.get(`${D}/${G}/${Y}`)?.quantity], [1, 1]);
});

Deno.test("one credit fold: an unplaceable reversing line is named in credits_unkeyed — a path the invoice no longer carries", () => {
  const { order, invoices } = overBilled();
  const stale = creditOn("cn1", "a", [[[D, G, "gone"], 3]]);
  const out = billedAR(O, order, invoices, [stale]);
  assertEquals([out.byPath.get(lightKey)?.quantity, out.credits_unkeyed], [5, ["cn1"]]);
});

Deno.test("unitsCreditedBefore: the CREDITED view — marker-free, live (ruling 171), unit credits only, keyed (uid_billing, path)", () => {
  const rows = invoice("a", lightOrder(5, 10)).items.filter((it) => it.type === "rental");
  const row = rows[0];
  const n = (quantity: number, extra: Record<string, unknown> = {}) => ({ quantity, uid_billing: "a", path_billing_item: row.path, ...extra });
  assertEquals(unitsCreditedBefore({ uid: "a", rows }, row, [
    { status: "issued", items: [n(1), n(1, { reverses_billing: true })] }, // marker-free: both count
    { status: "draft", items: [n(1)] }, // a draft is not live (ruling 171): the cap skips it
    { status: "void", items: [n(5)] }, // void: nothing
    { status: "issued", items: [n(2, { price: { counts: fdwCounts(5) } })] }, // a time credit (non-empty counts): no units (R3)
    { status: "issued", items: [n(3, { uid_billing: "b" })] }, // another invoice's row at the same path: not this one's
    { status: "issued", items: [{ quantity: 4 }] }, // no pointer: credits no row
  ]), 2);
});

Deno.test("rowCreditedBefore: units from unit credits, money from every keyed credit, dividers skipped", () => {
  const rows = invoice("a", lightOrder(5, 10)).items.filter((it) => it.type === "rental");
  const row = rows[0];
  const n = (quantity: number, cents: number, extra: Record<string, unknown> = {}) => ({
    quantity,
    uid_billing: "a",
    path_billing_item: row.path,
    price: { counts: [], subtotal_discounted_cents: cents },
    ...extra,
  });
  const out = rowCreditedBefore({ uid: "a", rows }, row, [
    {
      status: "issued",
      items: [
        // A note's billing divider (ruling 107): it credits nothing.
        { uid: "a", type: "billing" as const, path: ["a"] },
        n(1, 2000),
      ],
    },
    // A time credit takes money and no units (R3): 2 × 3 days on a 10-day row.
    { status: "applied", items: [n(2, 1200, { price: { counts: fdwCounts(3), subtotal_discounted_cents: 1200 } })] },
    { status: "void", items: [n(4, 8000)] }, // void: nothing
    { status: "issued", items: [n(3, 6000, { uid_billing: "b" })] }, // another invoice: not this row
  ]);
  // The time credit's TOTAL time: 2 units × fdwCounts(3) (a week each, the minimum) = 2 weeks.
  assertEquals(out, { quantity: 1, amount_cents: 3200, counts: [{ rate_key: "week", num: 2, den: 1 }] });
  // `unitsCreditedBefore` is its unit half.
  assertEquals(unitsCreditedBefore({ uid: "a", rows }, row, [{ status: "issued", items: [n(1, 2000)] }]), 1);
});

// ── invoiceOnlyLines (api-cloudrun#1188) ──
//
// Every expectation is worked out by hand: the order carries what `lightOrder`
// names, an invoice adds a line at a path the order lacks, and the answer is that
// line at its ORDER-relative path.

const tripodAt = (path: string[], quantity: number, extra: Record<string, unknown> = {}) => line(TRIPOD, path, quantity, 3000, 5, extra);
const summarize = (r: ReturnType<typeof documentOnlyAR>) => r.lines.map((l) => [l.path.join("/"), l.quantity]);

Deno.test("invoiceOnlyLines: a line at a path the order lacks comes back at its order-relative path", () => {
  const r = documentOnlyAR(O, lightOrder(2), [invoice("a", [...lightOrder(2), tripodAt([D, TRIPOD], 3)])]);
  assertEquals(summarize(r), [[`${D}/${TRIPOD}`, 3]]);
  assertEquals([r.dividers, r.compared, r.unaligned, r.skipped], [[], ["a"], [], []]);
  assertEquals(r.documentUids.get(`${D}/${TRIPOD}`), ["a"]);
});

Deno.test("invoiceOnlyLines: the same path on two invoices is summed, and both are named", () => {
  const r = documentOnlyAR(O, lightOrder(2), [
    invoice("a", [...lightOrder(2), tripodAt([D, TRIPOD], 1)]),
    invoice("b", [...lightOrder(2), tripodAt([D, TRIPOD], 2)]),
  ]);
  assertEquals(summarize(r), [[`${D}/${TRIPOD}`, 3]]);
  assertEquals(r.documentUids.get(`${D}/${TRIPOD}`), ["a", "b"]);
});

Deno.test("invoiceOnlyLines: a raised quantity on a line the order carries is NOT invoice-only", () => {
  // The order says 2, the invoice bills 5: a surfaced `quantity` diff, never a projected row.
  assertEquals(documentOnlyAR(O, lightOrder(2), [invoice("a", lightOrder(5))]).lines, []);
});

Deno.test("invoiceOnlyLines: a line under a group the invoice authored brings the group's divider with it", () => {
  const authored = { uid: "grp-x", type: "group", name: "Extras", description: "", path: [D, "grp-x"] } as unknown as LineItem;
  const r = documentOnlyAR(O, lightOrder(2), [invoice("a", [...lightOrder(2), authored, tripodAt([D, "grp-x", TRIPOD], 2)])]);
  assertEquals(summarize(r), [[`${D}/grp-x/${TRIPOD}`, 2]]);
  assertEquals(r.dividers.map((d) => [d.type, d.path.join("/")]), [["group", `${D}/grp-x`]]);
});

Deno.test("invoiceOnlyLines: a MOVED row bills an order line and is not invoice-only (core#125)", () => {
  // The invoice carries the Light at [D, LIGHT] pointing at the order's [D, G, LIGHT].
  const moved = line(LIGHT, [D, LIGHT], 2, 1000, 5, { path_order_item: [D, G, LIGHT] });
  assertEquals(documentOnlyAR(O, lightOrder(2), [invoice("a", [DEST_ITEM, moved])]).lines, []);
});

Deno.test("invoiceOnlyLines: a credit note reversing billing nets the row, and a full reversal removes it", () => {
  const inv = invoice("a", [...lightOrder(2), tripodAt([D, TRIPOD], 3)], "issued");
  const note = (quantity: number) => reversal("cn", "a", quantity, { path: [O, D, TRIPOD] });
  assertEquals(summarize(documentOnlyAR(O, lightOrder(2), [inv], [note(2)])), [[`${D}/${TRIPOD}`, 1]]);
  assertEquals(documentOnlyAR(O, lightOrder(2), [inv], [note(3)]).lines, []);
  // A write-off (no `reverses_billing`) is not a return of the units.
  assertEquals(summarize(documentOnlyAR(O, lightOrder(2), [inv], [reversal("cn", "a", 3, { path: [O, D, TRIPOD], reverses_billing: false })])), [[`${D}/${TRIPOD}`, 3]]);
});

Deno.test("invoiceOnlyLines: a void invoice contributes nothing and an unaligned one is named, not read", () => {
  const extra = [...lightOrder(2), tripodAt([D, TRIPOD], 3)];
  assertEquals(documentOnlyAR(O, lightOrder(2), [invoice("v", extra, "void")]).lines, []);
  // Hung directly under the destination: no group divider, so a different skeleton.
  const unaligned = invoice("u", [DEST_ITEM, line(LIGHT, [D, LIGHT], 2, 1000), tripodAt([D, TRIPOD], 3)]);
  const r = documentOnlyAR(O, lightOrder(2), [unaligned]);
  assertEquals([r.lines, r.compared, r.unaligned], [[], [], ["u"]]);
});

Deno.test("invoiceOnlyLines: replacement, transaction_fee, out-of-service and extension rows are not projected", () => {
  const rows = [
    line("rep", [D, "rep"], 1, 500, 5, { type: "replacement" }),
    line("fee", [D, "fee"], 1, 500, 5, { type: "transaction_fee" }),
    line("oos", [D, "oos"], 1, 500, 5, { type: "service" }),
  ];
  const inv = invoice("a", [...lightOrder(2), ...rows]);
  // `buildOrderScopedItems` normalises the fixture, so the charge's record is stamped after it.
  const stamped = { ...inv, items: inv.items.map((it) => it.uid === "oos" ? { ...it, out_of_service: [{ uid: "OosRecord000000000000", quantity: it.quantity ?? 0 }] } : it) };
  assertEquals(documentOnlyAR(O, lightOrder(2), [stamped]).lines, []);
  assertEquals(documentOnlyAR(O, lightOrder(2, 7), [invoice("a", lightOrder(2, 3)), extensionInvoice("b", 2, 2)]).lines, []);
});

Deno.test("invoiceOnlyLines: a component added under an order kit keeps its place under the kit", () => {
  const r = documentOnlyAR(O, kitOrder(), [invoice("a", [...kitOrder(), line("prod-extra", [D, KIT, "prod-extra"], 2, 0)])]);
  assertEquals(summarize(r), [[`${D}/${KIT}/prod-extra`, 2]]);
  assertEquals(r.dividers, []);
});

Deno.test("invoiceOnlyLines: a row directly under the order divider takes the order's sole destination, or is skipped when there are several", () => {
  const orphan = (inv: AccountedInvoice): AccountedInvoice => ({ ...inv, items: [...inv.items, tripodAt([O, TRIPOD], 1) as unknown as InvoiceItem] });
  const one = documentOnlyAR(O, lightOrder(2), [orphan(invoice("a", lightOrder(2)))]);
  assertEquals(summarize(one), [[`${D}/${TRIPOD}`, 1]]);

  const D2 = "dest-2";
  const twoDests = [...lightOrder(2), { uid: D2, type: "destination", name: "Other", description: "", path: [D2] } as unknown as LineItem];
  const two = documentOnlyAR(O, twoDests, [orphan(invoice("a", lightOrder(2)))]);
  assertEquals([two.lines, two.skipped.map((s) => [s.documentUid, s.reason])], [[], [["a", "no_leg"]]]);
});

Deno.test("invoiceOnlyLines: a row under a destination only the invoice has is skipped, never given a leg", () => {
  const authoredDest = { uid: "dest-new", type: "destination", name: "New", description: "", path: ["dest-new"] } as unknown as LineItem;
  const inv = invoice("a", [...lightOrder(2), authoredDest, tripodAt(["dest-new", TRIPOD], 1)]);
  const r = documentOnlyAR(O, lightOrder(2), [inv]);
  assertEquals([r.lines, r.skipped.map((s) => [s.path.join("/"), s.reason])], [[], [[`${O}/dest-new/${TRIPOD}`, "authored_destination"]]]);
});

// ── The one remainder builder over several sources (6e-0d2, rulings 168, 172, 174, 177) ──

Deno.test("buildRemainder: every order's block in source order, each line a PART at where its billing stands (rulings 168, 174)", () => {
  const O2 = "order-2";
  const first = { ...orderSource(lightOrder(6)) };
  const second = { uid: O2, number: 1013, items: lightOrder(3), destinations: pairs() };
  const built = buildRemainder("receivable", [
    { initiator: first, account: orderAccount(O, first.items, [invoice("a", lightOrder(4), "issued")], first.destinations, CTX) },
    { initiator: second, account: orderAccount(O2, second.items, [], second.destinations, CTX) },
  ], mint);
  assertEquals(built.refused, []);
  assertEquals(built.bills, true);
  assertEquals(built.items.filter((it) => it.type === "order").map((it) => it.uid), [O, O2]);
  const light = (scope: string) => built.items.find((it) => it.path.join("/") === `${scope}/${lightKey}`) as unknown as { quantity: number; units_from?: number };
  // Order 1: 4 of 6 billed, so 2 units continuing after the 4th; order 2: all 3, a whole line.
  assertEquals([light(O).quantity, light(O).units_from], [2, 4]);
  assertEquals([light(O2).quantity, light(O2).units_from], [3, null], "a whole line states `null` (ruling 204)");
  assertEquals(built.destinations.map((d) => d.uid_source), [O, O2]);
});

Deno.test("buildRemainder: a refused source refuses the whole create and is NAMED (ruling 177); nothing is built", () => {
  const O2 = "order-2";
  const first = { ...orderSource(lightOrder(6)) };
  const second = { uid: O2, number: 1013, items: lightOrder(3), destinations: pairs() };
  const blocked = [crms(invoice("c", lightOrder(4), "paid"))];
  const built = buildRemainder("receivable", [
    { initiator: first, account: orderAccount(O, first.items, blocked, first.destinations, CTX) },
    { initiator: second, account: orderAccount(O2, second.items, [], second.destinations, CTX) },
  ], mint);
  assertEquals(built.refused.map((r) => [r.uid_source, r.crms_authored]), [[O, ["c"]]]);
  assertEquals([built.items, built.destinations], [[], []]);
});

Deno.test("buildRemainder: nothing left anywhere is the divider skeleton, and bills nothing (ruling 172)", () => {
  const order = orderSource(lightOrder(3));
  const built = buildRemainder("receivable", [{ initiator: order, account: orderAccount(O, order.items, [invoice("a", lightOrder(3), "issued")], order.destinations, CTX) }], mint);
  assertEquals(built.bills, false);
  assertEquals(built.items.map((it) => it.type), ["order", "destination", "group"]);
});
