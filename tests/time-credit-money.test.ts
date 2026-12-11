/**
 * `timeCreditMoney` (api-cloudrun#1607): the money a TIME credit takes back from
 * one billing row, as a DIFFERENCE of the row's cumulative money (cfs-money D6/D7).
 *
 * The oracle checks PROPERTIES with exact rationals computed from the CREDITED
 * counts alone — structurally distinct from the implementation, which prices the
 * row's cumulative tiers and subtracts. Properties: each credit sits within 1¢ of
 * the exact rational on every figure; successive credits along any path telescope,
 * so crediting every unit's whole time returns the STORED row money exactly on all
 * three figures. The companion sweeps the receivable form (`priceLine` at
 * `credited_counts`: each part priced at its own counts) and asserts it disagrees,
 * one counter per arm (the `cfs-money` sweep discipline).
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  formulaPartMoney,
  priceFromFormula,
  type RateSnapshot,
  timeCreditMoney,
  type TimeCreditRowLike,
} from "../src/utils/price-formulas.ts";
import type { TierCount } from "../src/utils/price-formulas.ts";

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

interface Q {
  num: bigint;
  den: bigint;
}
const q = (num: bigint, den: bigint): Q => (den < 0n ? { num: -num, den: -den } : { num, den });
const add = (a: Q, b: Q): Q => q(a.num * b.den + b.num * a.den, a.den * b.den);
const mul = (a: Q, b: Q): Q => q(a.num * b.num, a.den * b.den);

/** |cents − exact| ≤ limit cents, exactly. */
function within(cents: number, exact: Q, limit: number): boolean {
  const diff = BigInt(cents) * exact.den - exact.num;
  return (diff < 0n ? -diff : diff) <= BigInt(limit) * exact.den;
}

/** `tiers × j ÷ m`, tier by tier (unreduced: the function under test must not need it). */
const fractionOf = (tiers: readonly TierCount[], j: number, m: number): TierCount[] =>
  tiers.map((t) => ({ rate_key: t.rate_key, num: t.num * j, den: t.den * m }));

/** The exact per-unit gross of `tiers` at `rates`, priced FROM THE COUNTS ALONE. */
function exactGrossOf(rates: readonly RateSnapshot[], tiers: readonly TierCount[], offCents = 0n): Q {
  let sum: Q = { num: 0n, den: 1n };
  for (const t of tiers) {
    const rate = BigInt(rates.find((r) => r.rate_key === t.rate_key)!.amount_cents) - offCents;
    sum = add(sum, q(rate * BigInt(t.num), BigInt(t.den)));
  }
  return sum;
}

type Arm = "rate_plain" | "rate_percent" | "rate_flat" | "stated";

function randomRow(rand: () => number, arm: Arm): TimeCreditRowLike {
  const keys = int(rand, 1, 2) === 1 ? ["week"] : ["week", "day"];
  const rates = keys.map((rate_key) => ({ rate_key, amount_cents: int(rand, 1, 90_000) }));
  const counts = keys.map((rate_key) => ({ rate_key, num: int(rand, 1, 30), den: [1, 5, 7][int(rand, 0, 2)] }));
  const quantity = int(rand, 1, 20);
  const units_from = int(rand, 0, 2) === 0 ? int(rand, 1, 30) : null;
  if (arm === "stated") {
    const stated = int(rand, 0, 2_000_000);
    const hasDiscount = int(rand, 0, 1) === 1;
    return {
      quantity,
      units_from,
      price: {
        rates,
        counts,
        stated_cents: stated,
        discount: hasDiscount ? { type: "percent", rate: 10, amount_cents: int(rand, 0, Math.floor(stated / 2)) } : null,
      },
    };
  }
  const discount = arm === "rate_percent"
    ? { type: "percent" as const, rate: int(rand, 1, 1_000_000) / 10_000 }
    : arm === "rate_flat"
    ? { type: "flat" as const, rate: int(rand, 1, 500) / 100 }
    : null;
  return { quantity, units_from, price: { rates, counts, discount, stated_cents: null } };
}

/** The row's STORED money: gross, discount, net. */
function storedMoney(row: TimeCreditRowLike) {
  if (row.price.stated_cents !== null && row.price.stated_cents !== undefined) {
    const discount = row.price.discount?.amount_cents ?? 0;
    return { gross: row.price.stated_cents, discount, net: row.price.stated_cents - discount };
  }
  const m = formulaPartMoney(row.price.rates, row.price.counts, row.units_from ?? 0, row.quantity, row.price.discount);
  return { gross: m.subtotal_cents, discount: m.subtotal_cents - m.subtotal_discounted_cents, net: m.subtotal_discounted_cents };
}

/** The exact credit of `units` × `credited`, from the credited counts alone. */
function exactCredit(row: TimeCreditRowLike, units: number, credited: readonly TierCount[]): { gross: Q; net: Q } {
  const { rates, discount } = row.price;
  const u: Q = { num: BigInt(units), den: 1n };
  const gross = mul(u, exactGrossOf(rates, credited));
  if (row.price.stated_cents !== null && row.price.stated_cents !== undefined) {
    // A stated row: its stored cents × the share of its time value the credit takes.
    const share = mul(mul(u, exactGrossOf(rates, credited)), q(exactGrossOf(rates, row.price.counts).den, exactGrossOf(rates, row.price.counts).num * BigInt(row.quantity)));
    const off = BigInt(row.price.discount?.amount_cents ?? 0);
    return {
      gross: mul({ num: BigInt(row.price.stated_cents), den: 1n }, share),
      net: mul({ num: BigInt(row.price.stated_cents) - off, den: 1n }, share),
    };
  }
  if (discount === null) return { gross, net: gross };
  if (discount.type === "percent") {
    const r = BigInt(Math.round(discount.rate * 1_000_000));
    return { gross, net: mul(gross, q(100_000_000n - r, 100_000_000n)) };
  }
  return { gross, net: mul(u, exactGrossOf(rates, credited, BigInt(Math.round(discount.rate * 100)))) };
}

const N = 40_000;
const ARMS: Arm[] = ["rate_plain", "rate_percent", "rate_flat", "stated"];

Deno.test("timeCreditMoney: each credit is near exact (1¢; a stated net 2¢), and a path of credits telescopes to the stored row on all three figures", () => {
  const rand = mulberry32(1607_2026);
  const exercised: Record<Arm, number> = { rate_plain: 0, rate_percent: 0, rate_flat: 0, stated: 0 };
  let partial = 0;
  for (let i = 0; i < N; i++) {
    const arm = ARMS[i % ARMS.length];
    const row = randomRow(rand, arm);
    // A path of credits over every unit, taking the whole billed time in m steps.
    const m = int(rand, 1, 4);
    const cuts = [...new Set([0, m, ...Array.from({ length: int(rand, 0, 3) }, () => int(rand, 0, m))])].sort((a, b) => a - b);
    const sum = { gross: 0, discount: 0, net: 0 };
    for (let c = 1; c < cuts.length; c++) {
      const prior = fractionOf(row.price.counts, cuts[c - 1], m);
      const credited = fractionOf(row.price.counts, cuts[c] - cuts[c - 1], m);
      const got = timeCreditMoney(row, { units_credited: 0, units: row.quantity, credited, prior });
      assertEquals(got.net_cents, got.gross_cents - got.discount_cents, "net = gross − discount");
      const exact = exactCredit(row, row.quantity, credited);
      assert(within(got.gross_cents, exact.gross, 1), `gross ${got.gross_cents} beyond 1¢ (${arm})`);
      // A stated row's net is gross − discount, two slices each rounded once (D7,
      // as `sliceStoredMoney`): its DISCOUNT is within 1¢, so its net within 2¢. A
      // rate row's net is its own single rounding.
      if (arm === "stated") {
        const discount = q(exact.gross.num * exact.net.den - exact.net.num * exact.gross.den, exact.gross.den * exact.net.den);
        assert(within(got.discount_cents, discount, 1), `discount ${got.discount_cents} beyond 1¢ (stated)`);
        assert(within(got.net_cents, exact.net, 2), `net ${got.net_cents} beyond 2¢ (stated)`);
      } else {
        assert(within(got.net_cents, exact.net, 1), `net ${got.net_cents} beyond 1¢ (${arm})`);
      }
      sum.gross += got.gross_cents;
      sum.discount += got.discount_cents;
      sum.net += got.net_cents;
    }
    const stored = storedMoney(row);
    assertEquals(sum, stored, `the credits sum to the stored row (${arm})`);
    exercised[arm]++;

    // A PARTIAL credit: some units, part of the time — still within 1¢.
    const units = int(rand, 1, row.quantity);
    const credited = fractionOf(row.price.counts, int(rand, 1, m), m);
    const got = timeCreditMoney(row, { units_credited: 0, units, credited });
    const exact = exactCredit(row, units, credited);
    assert(within(got.gross_cents, exact.gross, 1) && within(got.net_cents, exact.net, arm === "stated" ? 2 : 1), `partial credit beyond its bound (${arm})`);
    if (units < row.quantity) partial++;
  }
  for (const arm of ARMS) assert(exercised[arm] > N / 5, `arm ${arm} was not exercised`);
  assert(partial > N / 4, "the partial-units domain was not exercised");
});

Deno.test("…and the receivable form (each part priced at its own credited counts) DOES disagree, per arm", () => {
  const rand = mulberry32(1607_2026);
  const wrong: Record<Arm, number> = { rate_plain: 0, rate_percent: 0, rate_flat: 0, stated: 0 };
  for (let i = 0; i < N; i++) {
    const arm = ARMS[i % ARMS.length];
    const row = randomRow(rand, arm);
    const m = int(rand, 1, 4);
    const cuts = [...new Set([0, m, ...Array.from({ length: int(rand, 0, 3) }, () => int(rand, 0, m))])].sort((a, b) => a - b);
    let net = 0;
    for (let c = 1; c < cuts.length; c++) {
      const credited = fractionOf(row.price.counts, cuts[c] - cuts[c - 1], m);
      // `priceLine` at `credited_counts`: the part re-priced at its own counts and gross.
      net += priceFromFormula(row.price.rates, credited, row.quantity, row.price.discount).subtotal_discounted_cents;
    }
    if (net !== storedMoney(row).net) wrong[arm]++;
  }
  console.log(`receivable form disagrees with the stored row: ${JSON.stringify(wrong)} of ${N / ARMS.length} each`);
  // Asserted > 0 only (never a remembered floor); undiscounted rate rows are REPORTED:
  // a part rounded on its own can agree there, and that is the near-miss.
  assert(wrong.rate_percent > 0, "the percent arm stopped discriminating");
  assert(wrong.rate_flat > 0, "the flat arm stopped discriminating");
  assert(wrong.stated > 0, "the stated arm stopped discriminating");
});

Deno.test("timeCreditMoney: a worked example — 2 units, 10 days billed, 3 days taken back", () => {
  const row: TimeCreditRowLike = {
    quantity: 2,
    price: { rates: [{ rate_key: "week", amount_cents: 10000 }], counts: [{ rate_key: "week", num: 2, den: 1 }], discount: null, stated_cents: null },
  };
  // 2 × 10000 × 3/5 = 12000¢.
  assertEquals(timeCreditMoney(row, { units_credited: 0, units: 2, credited: [{ rate_key: "week", num: 3, den: 5 }] }), {
    gross_cents: 12000,
    discount_cents: 0,
    net_cents: 12000,
  });
  // The same row, LINKED: Xero stated 19,999¢ for it, so the credit is 3/10 of that.
  const linked: TimeCreditRowLike = { ...row, price: { ...row.price, stated_cents: 19999 } };
  assertEquals(timeCreditMoney(linked, { units_credited: 0, units: 2, credited: [{ rate_key: "week", num: 3, den: 5 }] }).net_cents, 6000);
});

Deno.test("timeCreditMoney: refusals", () => {
  const row: TimeCreditRowLike = {
    quantity: 2,
    price: { rates: [{ rate_key: "week", amount_cents: 10000 }], counts: [{ rate_key: "week", num: 2, den: 1 }], discount: null, stated_cents: null },
  };
  const week = (num: number, den = 1) => [{ rate_key: "week", num, den }];
  assertThrows(() => timeCreditMoney(row, { units_credited: 0, units: 3, credited: week(1) }), RangeError, "exceeds");
  assertThrows(() => timeCreditMoney(row, { units_credited: 0, units: 1, credited: [{ rate_key: "day", num: 1, den: 1 }] }), RangeError, "does not bill");
  assertThrows(() => timeCreditMoney(row, { units_credited: 0, units: 1, credited: week(-1) }), RangeError, "negative");
  assertThrows(() => timeCreditMoney(row, { units_credited: 0, units: 1, credited: week(3) }), RangeError, "more time");
  // The bound is the row's TOTAL time (2 units × 2 weeks): 3.5 taken + 1 is over it…
  assertThrows(() => timeCreditMoney(row, { units_credited: 0, units: 1, credited: week(1), prior: week(7, 2) }), RangeError, "more time");
  // …while 1.5 taken + 1 is not, though it reads negative PER UNIT (2 − 1.5 − 1): `prior`
  // is a total spread over this credit's units, so units that gave back their whole time
  // in an earlier credit must not refuse the others' (the AR sweep's by-units path).
  assertEquals(timeCreditMoney(row, { units_credited: 0, units: 1, credited: week(1), prior: week(3, 2) }).net_cents, 10000);
  const free: TimeCreditRowLike = { ...row, price: { ...row.price, rates: [{ rate_key: "week", amount_cents: 0 }], stated_cents: 500 } };
  assertThrows(() => timeCreditMoney(free, { units_credited: 0, units: 1, credited: week(1) }), RangeError, "$0");
  assertEquals(timeCreditMoney(row, { units_credited: 0, units: 0, credited: week(1) }), { gross_cents: 0, discount_cents: 0, net_cents: 0 });
});

Deno.test("timeCreditMoney: a ZERO tier (an offer's unmoved `-0`, or one a stored credit carries) is no foreign key", () => {
  const row: TimeCreditRowLike = {
    quantity: 2,
    price: { rates: [{ rate_key: "week", amount_cents: 10000 }], counts: [{ rate_key: "week", num: 2, den: 1 }], discount: null, stated_cents: null },
  };
  const zero = { rate_key: "month", num: -0, den: 1 };
  assertEquals(
    timeCreditMoney(row, { units_credited: 0, units: 1, credited: [{ rate_key: "week", num: 1, den: 1 }, zero], prior: [zero] }).net_cents,
    10000,
  );
  assertThrows(() => timeCreditMoney(row, { units_credited: 0, units: 1, credited: [{ rate_key: "month", num: 1, den: 1 }] }), RangeError, "does not bill");
});

Deno.test("timeCreditMoney: units a whole-unit credit took are gone, time included (core#166)", () => {
  // 2 units × 2 weeks at 10000/week. A units credit took unit 2 back in full.
  const row: TimeCreditRowLike = {
    quantity: 2,
    price: { rates: [{ rate_key: "week", amount_cents: 10000 }], counts: [{ rate_key: "week", num: 2, den: 1 }], discount: null, stated_cents: null },
  };
  const week = (num: number) => [{ rate_key: "week", num, den: 1 }];
  // Only one unit is left to take time back from…
  assertThrows(() => timeCreditMoney(row, { units: 2, credited: week(1), units_credited: 1 }), RangeError, "whole-unit credits left");
  // …and it gives back at most its own two weeks: 20000, never the credited unit's too.
  assertEquals(timeCreditMoney(row, { units: 1, credited: week(2), units_credited: 1 }).net_cents, 20000);
  assertThrows(() => timeCreditMoney(row, { units: 1, credited: week(1), prior: week(2), units_credited: 1 }), RangeError, "more time");
  assertThrows(() => timeCreditMoney(row, { units: 1, credited: week(1), units_credited: 2 }), RangeError, "whole-unit credits left");
});
