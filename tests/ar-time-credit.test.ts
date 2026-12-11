/**
 * The RECEIVABLE time credit (overbilling plan Phase 2b): `priceCreditNote`'s
 * time arm prices through `timeCreditMoney`, a DIFFERENCE of the invoice row's
 * cumulative money net of the time live credits already took back
 * (`rowCreditedBefore`'s `counts`), never a re-price of the part at its own counts
 * (cfs-money D7).
 *
 * The sweep credits every unit's WHOLE billed time along a seeded path of credits
 * and asserts the parts sum to the row's stored money EXACTLY on all three
 * figures — an oracle that is the row itself, which the time arm never computes.
 * The companion sweeps the old form (`priceLine` at `credited_counts`: each part
 * priced as its own line) and asserts it disagrees, one counter per arm.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  type CreditSourceLine,
  priceCreditNote,
  timeCreditRowOf,
  type TimeCreditSourceRow,
} from "../src/utils/price-document.ts";
import { combineTierCounts, priceFromFormula, type TierCount, timeCreditMoney } from "../src/utils/price-formulas.ts";
import { businessDayWindow, FDW_REF, FIXED_REF, FORMULAS, tier } from "./helpers/formulas.ts";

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
const int = (rand: () => number, lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));

type Arm = "percent" | "flat" | "stated";

interface Row {
  line: CreditSourceLine;
  /** The row's stored money, as the invoice states it. */
  gross: number;
  discount: number;
  net: number;
}

let seq = 0;
/** A billed Five-day-week invoice row of `quantity` units over `days` business days. */
function rowOf(rand: () => number, arm: Arm, quantity: number, days: number): Row {
  const rates = [{ rate_key: "week", amount_cents: int(rand, 101, 99_999) }];
  const counts = [tier("week", days, 5)];
  const terms = arm === "percent"
    ? { type: "percent" as const, rate: int(rand, 1, 500_000) / 10_000 }
    : arm === "flat"
    ? { type: "flat" as const, rate: int(rand, 1, 1_000) / 100 }
    : { type: "percent" as const, rate: int(rand, 1, 400) / 10 };
  let gross: number, net: number, stated: number | null = null;
  if (arm === "stated") {
    // A STATED row (Xero's gross governs): its gross and declared discount cents.
    gross = int(rand, 100, 5_000_000);
    net = gross - int(rand, 0, Math.floor(gross / 3));
    stated = gross;
  } else {
    const m = priceFromFormula(rates, counts, quantity, terms);
    gross = m.subtotal_cents;
    net = m.subtotal_discounted_cents;
  }
  const uid = `row-${++seq}`;
  return {
    gross,
    discount: gross - net,
    net,
    line: {
      uid,
      name: "Camera",
      path: ["D", uid],
      type: "rental",
      quantity,
      price: {
        price_formula: FDW_REF,
        rates,
        counts,
        discount: { ...terms, amount_cents: gross - net },
        taxes: [],
        stated_cents: stated,
        subtotal_cents: gross,
        subtotal_discounted_cents: net,
      },
    },
  };
}

/** `days` split into `k` positive parts. */
function partsOf(rand: () => number, days: number, k: number): number[] {
  const cuts = new Set<number>();
  while (cuts.size < Math.min(k, days) - 1) cuts.add(int(rand, 1, days - 1));
  const sorted = [0, ...[...cuts].sort((a, b) => a - b), days];
  return sorted.slice(1).map((c, i) => c - sorted[i]);
}

Deno.test("priceCreditNote (AR time): crediting every unit's whole time along any path sums to the row EXACTLY on all three figures; the re-price form does not", () => {
  const rand = mulberry32(20261210);
  const misses: Record<Arm, number> = { percent: 0, flat: 0, stated: 0 };
  const rows: Record<Arm, number> = { percent: 0, flat: 0, stated: 0 };
  for (let n = 0; n < 6_000; n++) {
    const arm = (["percent", "flat", "stated"] as const)[n % 3];
    const quantity = int(rand, 1, 6);
    const days = int(rand, 5, 40);
    const row = rowOf(rand, arm, quantity, days);
    // Two path shapes: every unit at once in time slices, or the units in groups
    // each giving back its whole time (the per-unit `prior` conversion's arm).
    const byUnits = rand() < 0.4 && quantity > 1;
    const steps: { units: number; days: number }[] = byUnits
      ? partsOf(rand, quantity, int(rand, 2, quantity)).map((u) => ({ units: u, days }))
      : partsOf(rand, days, int(rand, 1, 5)).map((d) => ({ units: quantity, days: d }));
    let prior: TierCount[] = [];
    let gross = 0, discount = 0, net = 0, oldNet = 0;
    for (const step of steps) {
      const credited_counts = [tier("week", step.days, 5)];
      const { prices } = priceCreditNote(
        [{ line: row.line, quantity: step.units, credited: { quantity: 0, amount_cents: net, counts: prior }, credited_counts }],
        [],
        [],
      );
      const p = prices[0];
      gross += p.subtotal_cents;
      discount += p.discount?.amount_cents ?? 0;
      net += p.subtotal_discounted_cents;
      assertEquals(p.subtotal_cents - (p.discount?.amount_cents ?? 0), p.subtotal_discounted_cents);
      assertEquals(p.counts, credited_counts, "the stored line states the time it took back");
      prior = combineTierCounts(prior, credited_counts.map((t) => ({ ...t, num: t.num * step.units })), 1);
      // The old form: the part priced as its own line at its own counts.
      const terms = row.line.price.discount;
      oldNet += priceFromFormula(row.line.price.rates, credited_counts, step.units, terms).subtotal_discounted_cents;
    }
    assertEquals([gross, discount, net], [row.gross, row.discount, row.net], `${arm} row ${row.line.uid}: ${JSON.stringify(steps)}`);
    rows[arm]++;
    if (oldNet !== row.net) misses[arm]++;
  }
  for (const arm of ["percent", "flat", "stated"] as const) {
    assert(rows[arm] > 1_000, `${arm}: only ${rows[arm]} rows — the domain was not exercised`);
    assert(misses[arm] > 0, `${arm}: the re-price form matched all ${rows[arm]} rows — the corpus does not discriminate`);
  }
  console.log(`  re-price form missed the row: ${JSON.stringify(misses)} of ${JSON.stringify(rows)}; the difference form missed 0`);
});

Deno.test("priceCreditNote (AR time): taxed on the credit's net, and a flat (per-unit) tax refused", () => {
  // 3 units × 10000/week over 10 business days, 10% off. 4 days back on every unit:
  // M(10 days) − M(6 days) = 54000 − 32400 = 21600 net, gross 24000. 15% tax → 3240.
  const line: CreditSourceLine = {
    uid: "r",
    path: ["D", "r"],
    type: "rental",
    quantity: 3,
    price: {
      price_formula: FDW_REF,
      rates: [{ rate_key: "week", amount_cents: 10000 }],
      counts: [tier("week", 10, 5)],
      discount: { type: "percent", rate: 10 },
      taxes: [{ uid: "t" }],
    },
  };
  const pct = { uid: "t", name: "Rental Tax", rate: 15, type: "percent" as const } as Parameters<typeof priceCreditNote>[1][number];
  const r = priceCreditNote(
    [{ line, quantity: 3, credited: { quantity: 0, amount_cents: 0, counts: [] }, credited_counts: [tier("week", 4, 5)] }],
    [pct],
    [],
  );
  const p = r.prices[0];
  assertEquals([p.subtotal_cents, p.discount?.amount_cents, p.subtotal_discounted_cents, p.total_cents], [24000, 2400, 21600, 24840]);
  assertEquals([p.stated_cents, p.base_percent], [null, null]);
  assertEquals(r.units_from, [null]);
  const flat = { ...pct, type: "flat" as const };
  assertThrows(
    () => priceCreditNote([{ line, quantity: 3, credited: { quantity: 0, amount_cents: 0, counts: [] }, credited_counts: [tier("week", 4, 5)] }], [flat], []),
    Error,
    "A time credit cannot carry the flat tax",
  );
});

Deno.test("priceCreditNote (AR time): a STATED row is credited a share of its stated money (it used to throw)", () => {
  // Stated 30000 gross, 3000 off, over 10 business days on 1 unit; 5 days back = half.
  const line: CreditSourceLine = {
    uid: "s",
    path: ["D", "s"],
    type: "rental",
    quantity: 1,
    price: {
      price_formula: FDW_REF,
      rates: [{ rate_key: "week", amount_cents: 10000 }],
      counts: [tier("week", 10, 5)],
      discount: { type: "percent", rate: 10 },
      taxes: [],
      stated_cents: 30000,
      subtotal_cents: 30000,
      subtotal_discounted_cents: 27000,
    },
  };
  const p = priceCreditNote([{ line, quantity: 1, credited: { quantity: 0, amount_cents: 0, counts: [] }, credited_counts: [tier("week", 5, 5)] }], [], [])
    .prices[0];
  assertEquals([p.subtotal_cents, p.discount?.amount_cents, p.subtotal_discounted_cents], [15000, 1500, 13500]);
});

Deno.test("priceCreditNote (AR time): refusals — a flat formula, a foreign tier, more time than billed", () => {
  const base: CreditSourceLine = {
    uid: "r",
    path: ["D", "r"],
    type: "rental",
    quantity: 2,
    price: { price_formula: FDW_REF, rates: [{ rate_key: "week", amount_cents: 10000 }], counts: [tier("week", 10, 5)], discount: null, taxes: [] },
  };
  const credit = (line: CreditSourceLine, credited_counts: TierCount[], prior: TierCount[] = []) => () =>
    priceCreditNote([{ line, quantity: 2, credited: { quantity: 0, amount_cents: 0, counts: prior }, credited_counts }], [], []);
  const fixed = { ...base, price: { ...base.price, price_formula: FIXED_REF, rates: [{ rate_key: "flat", amount_cents: 100 }], counts: [tier("flat", 1, 1)] } };
  assertThrows(credit(fixed, [tier("flat", 1, 1)]), Error, "never read its time");
  assertThrows(credit(base, [tier("month", 1, 1)]), Error, "billed tiers");
  assertThrows(credit(base, [tier("week", 0, 1)]), Error, "positive amount of time");
  assertThrows(credit(base, [tier("week", 11, 5)]), Error, "more time than the row billed");
  // Net of what live credits already took: 2 units × 8 days taken, 3 more is too many.
  assertThrows(credit(base, [tier("week", 3, 5)], [tier("week", 16, 5)]), Error, "more time than the row billed");
  // An offer's unmoved tier (`-0`) is dropped, not read as a foreign key.
  const ok = priceCreditNote([{ line: base, quantity: 2, credited: { quantity: 0, amount_cents: 0, counts: [] }, credited_counts: [tier("week", 5, 5), { rate_key: "month", num: -0, den: 1 }] }], [], []);
  assertEquals(ok.prices[0].counts, [tier("week", 5, 5)]);
});

Deno.test("timeCreditRowOf: a counts-less row (a LINKED bill row) meters its pair's windows and becomes a STATED row over its stored money", () => {
  const row: TimeCreditSourceRow = {
    uid: "x",
    path: ["D", "x"],
    type: "rental",
    quantity: 2,
    price: {
      price_formula: FDW_REF,
      rates: [{ rate_key: "week", amount_cents: 10000 }],
      counts: [],
      discount: { type: "percent", rate: 10 },
      stated_cents: null,
      subtotal_cents: 39999,
      subtotal_discounted_cents: 36000,
    },
  };
  assertThrows(() => timeCreditRowOf(row), Error, "no windows were given");
  const meter = { destinations: [{ uid: "D", dates: { charge_windows: [businessDayWindow(10)] } }], formulas: FORMULAS, holidays: [] };
  const out = timeCreditRowOf(row, meter);
  assertEquals(out.price.counts, [tier("week", 10, 5)]);
  assertEquals([out.price.stated_cents, out.price.discount?.amount_cents], [39999, 3999]);
  // No pair over it: refused by name.
  assertThrows(() => timeCreditRowOf({ ...row, path: ["E", "x"] }, meter), Error, "no window to meter");
  // A row that states counts is itself: a rate row.
  const rate = timeCreditRowOf({ ...row, price: { ...row.price, counts: [tier("week", 10, 5)] } });
  assertEquals(rate.price.stated_cents, null);
});

Deno.test("priceCreditNote (AR): whole units first, then the rest's time — sums to the row within 2¢; ignoring the unit credits over-credits (core#166)", () => {
  const rand = mulberry32(166);
  let rows = 0, overCredited = 0, worst = 0;
  for (let n = 0; n < 3_000; n++) {
    const arm = (["percent", "flat", "stated"] as const)[n % 3];
    const quantity = int(rand, 2, 6);
    const days = int(rand, 5, 40);
    const row = rowOf(rand, arm, quantity, days);
    const unitsFirst = int(rand, 1, quantity - 1);
    const none = { quantity: 0, amount_cents: 0, counts: [] };
    // Units (0, unitsFirst] credited whole, first-come.
    const unitPart = priceCreditNote([{ line: row.line, quantity: unitsFirst, credited: none }], [], []).prices[0];
    const credited = { quantity: unitsFirst, amount_cents: unitPart.subtotal_discounted_cents, counts: [] };
    // Then every remaining unit gives back its whole time.
    const rest = quantity - unitsFirst;
    const timePart = priceCreditNote(
      [{ line: row.line, quantity: rest, credited, credited_counts: [tier("week", days, 5)] }],
      [],
      [],
    ).prices[0];
    const net = unitPart.subtotal_discounted_cents + timePart.subtotal_discounted_cents;
    const gross = unitPart.subtotal_cents + timePart.subtotal_cents;
    worst = Math.max(worst, Math.abs(net - row.net), Math.abs(gross - row.gross));
    assert(Math.abs(net - row.net) <= 2 && Math.abs(gross - row.gross) <= 2, `${arm} ${row.line.uid}: ${net}/${gross} vs ${row.net}/${row.gross}`);
    // There is no time left on the row: one more day is refused.
    assertThrows(
      () => priceCreditNote([{ line: row.line, quantity: 1, credited: { ...credited, counts: [tier("week", rest * days, 5)] }, credited_counts: [tier("week", 1, 5)] }], [], []),
      Error,
      "more time than the row billed",
    );
    // Naming the units the unit credit took is refused…
    assertThrows(
      () => priceCreditNote([{ line: row.line, quantity, credited, credited_counts: [tier("week", 1, 5)] }], [], []),
      Error,
      "whole-unit credits left",
    );
    // …and the companion, the pre-#166 form, is exactly that: every unit's time taken
    // back as if no unit had been credited, which credits the credited units twice.
    const ignoring = timeCreditMoney(timeCreditRowOf(row.line), { units: quantity, credited: [tier("week", days, 5)], units_credited: 0 });
    if (unitPart.subtotal_discounted_cents + ignoring.net_cents > row.net + 2) overCredited++;
    rows++;
  }
  assert(overCredited > rows / 2, `ignoring the unit credits over-credited only ${overCredited} of ${rows}`);
  console.log(`  units-then-time: worst ${worst}¢ off the row; ignoring the unit credits over-credited ${overCredited} of ${rows}`);
});
