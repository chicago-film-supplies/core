import { assert, assertEquals, assertThrows } from "@std/assert";
import { emptyBookingUnitSets } from "../src/schemas/mod.ts";
import {
  apportionBreakdown,
  applyBookingBreakdownDelta,
  calculateBookingBreakdown,
  cancelRefusal,
  isKeptBooking,
  emptyBookingsBreakdown,
  grainKeep,
  hasCustodyHistory,
  isBookingClosed,
  isOrderBookingsClosed,
  liveCustody,
  mergeBookingBreakdown,
  sumBookingBreakdown,
  sumBookingsBreakdown,
  sumBreakdownKeys,
  terminalQuantity,
  trackedUnitSets,
  CUSTODY_STAGES,
} from "../src/utils/bookings.ts";
import type { Booking, OrderStatusType } from "../src/schemas/mod.ts";
import { deriveInitiatorStatus } from "../src/utils/custody-status.ts";

/** A stored breakdown: every key stated, `cleaning`/`maintenance` included. */
const sample = (overrides: Partial<Booking["breakdown"]> = {}): Booking["breakdown"] => ({
  ...emptyBookingsBreakdown(),
  ...overrides,
});
const full = sample;

const booking = (
  type: Booking["type"],
  breakdownOverrides: Partial<Booking["breakdown"]> = {},
): Pick<Booking, "type" | "breakdown"> => ({
  type,
  breakdown: sample(breakdownOverrides),
});

Deno.test("emptyBookingsBreakdown returns all-zero shape", () => {
  assertEquals(emptyBookingsBreakdown(), {
    quoted: 0, committed: 0, staged: 0, held: 0, ended: 0, lost: 0, damaged: 0, cleaning: 0, maintenance: 0, transit_to_holder: 0, transit_to_owner: 0, lost_unrecovered: 0, damaged_settled: 0,
  });
});

Deno.test("sumBookingBreakdown sums every key, a PARTIAL map's absent one as 0", () => {
  assertEquals(sumBookingBreakdown(sample({ held: 3, ended: 2 })), 5);
  assertEquals(sumBookingBreakdown(sample()), 0);
  assertEquals(
    sumBookingBreakdown({ quoted: 1, committed: 1, staged: 1, held: 1, ended: 1, lost: 1, damaged: 1 }),
    7,
  );
  assertEquals(
    sumBookingBreakdown({
      quoted: 1, committed: 1, staged: 1, held: 1, ended: 1, lost: 1, damaged: 1, cleaning: 1, maintenance: 1,
    }),
    9,
  );
});

Deno.test("mergeBookingBreakdown applies patch over current", () => {
  const current = sample({ held: 5 });
  const merged = mergeBookingBreakdown(current, { held: 3, ended: 2 });
  assertEquals(merged.held, 3);
  assertEquals(merged.ended, 2);
  // Untouched keys preserved
  assertEquals(merged.quoted, 0);
});

Deno.test("mergeBookingBreakdown clones when patch is undefined", () => {
  const current = sample({ held: 5 });
  const merged = mergeBookingBreakdown(current, undefined);
  assertEquals(merged, current);
  assertEquals(merged === current, false); // fresh object
});

Deno.test("sumBookingsBreakdown rolls up across bookings", () => {
  const bookings = [
    { breakdown: sample({ held: 3 }) },
    { breakdown: sample({ held: 2, ended: 1 }) },
    { breakdown: sample({ damaged: 1 }) },
  ];
  assertEquals(sumBookingsBreakdown(bookings), {
    quoted: 0, committed: 0, staged: 0, held: 5, ended: 1, lost: 0, damaged: 1, cleaning: 0, maintenance: 0, transit_to_holder: 0, transit_to_owner: 0, lost_unrecovered: 0, damaged_settled: 0,
  });
});

Deno.test("applyBookingBreakdownDelta mutates roll-up by next - prev", () => {
  const orderRollup = sample({ held: 5 });
  const prev = sample({ held: 5 });
  const next = sample({ held: 2, ended: 2, lost: 1 });
  applyBookingBreakdownDelta(orderRollup, prev, next);
  assertEquals(orderRollup, sample({ held: 2, ended: 2, lost: 1 }));
});

Deno.test("isBookingClosed: rental requires out === 0", () => {
  assertEquals(isBookingClosed(booking("rental", { ended: 5 })), true);
  assertEquals(isBookingClosed(booking("rental", { held: 1, ended: 4 })), false);
  assertEquals(isBookingClosed(booking("rental", { ended: 3, lost_unrecovered: 1, damaged: 1 })), true);
  // Ruling 212: a reported loss is open until found or marked not recovered.
  assertEquals(isBookingClosed(booking("rental", { ended: 3, lost: 1, damaged: 1 })), false);
});

Deno.test("isBookingClosed: sale treats out as terminal", () => {
  assertEquals(isBookingClosed(booking("sale", { held: 5 })), true);
  assertEquals(isBookingClosed(booking("sale", { held: 3, ended: 2 })), true);
  assertEquals(isBookingClosed(booking("sale", { committed: 1, held: 4 })), false);
});

Deno.test("isBookingClosed: service/surcharge treat out as terminal (defensive)", () => {
  assertEquals(isBookingClosed(booking("service", { held: 5 })), true);
  assertEquals(isBookingClosed(booking("surcharge", { held: 5 })), true);
});

Deno.test("isBookingClosed: any quoted/reserved/prepped blocks closure", () => {
  assertEquals(isBookingClosed(booking("rental", { quoted: 1, ended: 4 })), false);
  assertEquals(isBookingClosed(booking("rental", { committed: 1, ended: 4 })), false);
  assertEquals(isBookingClosed(booking("rental", { staged: 1, ended: 4 })), false);
  assertEquals(isBookingClosed(booking("sale", { quoted: 1, held: 4 })), false);
});

Deno.test("isOrderBookingsClosed: all-sale, all out → closed", () => {
  assertEquals(
    isOrderBookingsClosed([
      booking("sale", { held: 3 }),
      booking("sale", { held: 1 }),
    ]),
    true,
  );
});

Deno.test("isOrderBookingsClosed: all-rental, all out → not closed", () => {
  assertEquals(
    isOrderBookingsClosed([
      booking("rental", { held: 3 }),
      booking("rental", { held: 1 }),
    ]),
    false,
  );
});

Deno.test("isOrderBookingsClosed: mixed, sales out + rentals out → not closed", () => {
  assertEquals(
    isOrderBookingsClosed([
      booking("sale", { held: 2 }),
      booking("rental", { held: 3 }),
    ]),
    false,
  );
});

Deno.test("isOrderBookingsClosed: mixed, sales out + rentals all returned → closed", () => {
  assertEquals(
    isOrderBookingsClosed([
      booking("sale", { held: 2 }),
      booking("rental", { ended: 3 }),
      booking("rental", { ended: 2, lost_unrecovered: 1 }),
    ]),
    true,
  );
});

Deno.test("isOrderBookingsClosed: all-sale, mix of out + returned + damaged → closed", () => {
  assertEquals(
    isOrderBookingsClosed([
      booking("sale", { held: 2, ended: 1, damaged: 1 }),
      booking("sale", { held: 3 }),
    ]),
    true,
  );
});

Deno.test("isOrderBookingsClosed: empty bookings → false", () => {
  assertEquals(isOrderBookingsClosed([]), false);
});

Deno.test("calculateBookingBreakdown: draft/canceled book no plan and KEEP custody (decision 10, gap G7)", () => {
  const prev = sample({ committed: 5, staged: 3, held: 2 });
  assertEquals(calculateBookingBreakdown("draft", "rental", 10, prev), full({ staged: 3, held: 2 }));
  assertEquals(calculateBookingBreakdown("canceled", "rental", 10, prev), full({ staged: 3, held: 2 }));
  assertEquals(calculateBookingBreakdown("canceled", "rental", 10, sample({ committed: 5 })), emptyBookingsBreakdown());
});

Deno.test("calculateBookingBreakdown: quoted from fresh", () => {
  assertEquals(
    calculateBookingBreakdown("quoted", "rental", 10),
    full({ quoted: 10 }),
  );
});

Deno.test("calculateBookingBreakdown: reserved from fresh", () => {
  assertEquals(
    calculateBookingBreakdown("committed", "rental", 10),
    full({ committed: 10 }),
  );
});

Deno.test("calculateBookingBreakdown: active behaves like reserved", () => {
  assertEquals(
    calculateBookingBreakdown("active", "rental", 10),
    full({ committed: 10 }),
  );
});

Deno.test("calculateBookingBreakdown: quoted → reserved drops the previous quoted bucket", () => {
  // The bug fix — previously quoted=10 would persist into the reserved-state breakdown.
  const prev = sample({ quoted: 10 });
  const next = calculateBookingBreakdown("committed", "rental", 10, prev);
  assertEquals(next, full({ committed: 10 }));
  assertEquals(sumBookingBreakdown(next), 10);
});

Deno.test("calculateBookingBreakdown: reserved → quoted drops the previous reserved bucket", () => {
  const prev = sample({ committed: 10 });
  const next = calculateBookingBreakdown("quoted", "rental", 10, prev);
  assertEquals(next, full({ quoted: 10 }));
});

Deno.test("calculateBookingBreakdown: reserved preserves in-flight progress", () => {
  const prev = sample({ committed: 0, staged: 3, held: 2, ended: 1, lost: 1, damaged: 1 });
  const next = calculateBookingBreakdown("committed", "rental", 10, prev);
  assertEquals(next, {
    quoted: 0, committed: 2, staged: 3, held: 2, ended: 1, lost: 1, damaged: 1, cleaning: 0, maintenance: 0, transit_to_holder: 0, transit_to_owner: 0, lost_unrecovered: 0, damaged_settled: 0,
  });
  assertEquals(sumBookingBreakdown(next), 10);
});

Deno.test("calculateBookingBreakdown: the open bucket floors at zero — it never goes negative", () => {
  // The order shrinks to 3 while the warehouse already holds 5 prepped.
  const prev = sample({ staged: 5 });
  const next = calculateBookingBreakdown("committed", "rental", 3, prev);

  // Before the floor this was `{staged: 5, committed: -2}` — whose sum is 3, so
  // every `sum(breakdown) === quantity` check passed on it while two physically
  // prepped units came off the shelf's unavailable total.
  assertEquals(next, full({ staged: 5, committed: 0 }));
  assertEquals(sumBookingBreakdown(next), 5);
});

Deno.test("calculateBookingBreakdown: the floor covers every carry bucket, not just prepped", () => {
  for (const key of ["staged", "held", "ended", "lost", "damaged", "cleaning", "maintenance"] as const) {
    const next = calculateBookingBreakdown("committed", "rental", 1, sample({ [key]: 4 }));
    assertEquals(next.committed, 0, `${key} must not mint a negative open bucket`);
    assertEquals(sumBookingBreakdown(next), 4, `${key} carry must survive the shrink`);
  }
});

Deno.test("calculateBookingBreakdown: a shrink to exactly the carry still empties the open bucket", () => {
  const next = calculateBookingBreakdown("quoted", "rental", 4, sample({ held: 4 }));
  assertEquals(next, full({ held: 4 }));
  assertEquals(sumBookingBreakdown(next), 4);
});

Deno.test("calculateBookingBreakdown: complete keeps stored custody and books a raise as reserved (gap G3, decision 2)", () => {
  // A re-save of a complete rental changes nothing — it used to rewrite out into returned.
  assertEquals(calculateBookingBreakdown("complete", "rental", 10, sample({ held: 8, lost: 1, damaged: 1 })), full({
    held: 8,
    lost: 1,
    damaged: 1,
  }));
  // A sale's return and loss survive — the old arm rewrote them all to `out`.
  assertEquals(calculateBookingBreakdown("complete", "sale", 5, sample({ held: 3, ended: 1, lost: 1 })), full({
    held: 3,
    ended: 1,
    lost: 1,
  }));
  // A raise on a complete order lands in `reserved`; the order reads active again.
  assertEquals(calculateBookingBreakdown("complete", "rental", 12, sample({ ended: 10 })), full({
    ended: 10,
    committed: 2,
  }));
});

Deno.test("calculateBookingBreakdown: no order status changes a custody key, over every breakdown at 4", () => {
  const KEYS = CUSTODY_STAGES;
  const states: Booking["breakdown"][] = [];
  const walk = (i: number, left: number, acc: Partial<Booking["breakdown"]>) => {
    if (i === KEYS.length) {
      if (left === 0) states.push(full(acc));
      return;
    }
    for (let n = 0; n <= left; n++) walk(i + 1, left - n, { ...acc, [KEYS[i]]: n });
  };
  walk(0, 4, {});
  const history = [
    "transit_to_holder", "staged", "held", "transit_to_owner", "ended",
    "lost", "damaged", "cleaning", "maintenance", "lost_unrecovered", "damaged_settled",
  ] as const;
  let checked = 0;
  for (const status of ["draft", "quoted", "committed", "active", "complete", "canceled"] as const) {
    for (const type of ["rental", "sale"] as const) {
      for (const prev of states) {
        for (const q of [0, 2, 4, 6]) {
          const next = calculateBookingBreakdown(status, type, q, prev);
          for (const k of history) assertEquals(next[k], prev[k], `${status} ${type} q=${q} ${k} ${JSON.stringify(prev)}`);
          checked++;
        }
      }
    }
  }
  // 1,820 breakdowns: every way to spread 4 units over the 13 stages.
  assertEquals(checked, 6 * 2 * 1820 * 4);
});

Deno.test("calculateBookingBreakdown: complete service/surcharge → all zeros, NOT quantity", () => {
  // Load-bearing, and until this test existed nothing pinned it despite ~439
  // prod bookings riding the branch. api-cloudrun's repair-booking-breakdowns
  // script (deleted 2026-10-09) derived `expectedSumAfter` from this rule and
  // aborted its run when the projection disagreed — so a `complete` arm that gave
  // service the rental or sale treatment bricked it on every service booking. (It named
  // `complete-stale-bookings.ts` until that script was deleted on 2026-08-30;
  // this test is what pins the rule independently of either.)
  const prev = sample({ committed: 4 });
  assertEquals(calculateBookingBreakdown("complete", "service", 4, prev), emptyBookingsBreakdown());
  assertEquals(calculateBookingBreakdown("complete", "surcharge", 4, prev), emptyBookingsBreakdown());
  assertEquals(sumBookingBreakdown(calculateBookingBreakdown("complete", "service", 4, prev)), 0);
});

Deno.test("calculateBookingBreakdown: an out-of-vocabulary status returns zeros, never undefined", () => {
  // `template-helpers.generated.ts` exposes this to Eta templates, which pass
  // runtime-unchecked arguments — so the lookup is indexed defensively. The cast
  // is the point of the test: it reproduces what an Eta caller can actually do.
  const bogus = "part_staged" as OrderStatusType; // a BOOKING status, not an order one
  assertEquals(calculateBookingBreakdown(bogus, "rental", 10, sample({ committed: 10 })), emptyBookingsBreakdown());
});

Deno.test("calculateBookingBreakdown: each call returns a fresh object", () => {
  // `applyBookingBreakdownDelta` mutates its target in place, so a shared frozen
  // `base` behind the zero-returning arms would be a cross-booking aliasing bug.
  const a = calculateBookingBreakdown("draft", "rental", 10);
  const b = calculateBookingBreakdown("draft", "rental", 10);
  assertEquals(a, b);
  a.committed = 99;
  assertEquals(b.committed, 0);
});

Deno.test("calculateBookingBreakdown: repairs corrupt double-bucket from buggy webhook", () => {
  // Real-world corrupt state: quantity=30 but breakdown sums to 60 because
  // a quoted→reserved transition left both buckets populated.
  const corrupt = sample({ quoted: 30, committed: 30 });
  assertEquals(sumBookingBreakdown(corrupt), 60);

  const repaired = calculateBookingBreakdown("committed", "rental", 30, corrupt);
  assertEquals(repaired, full({ committed: 30 }));
  assertEquals(sumBookingBreakdown(repaired), 30);
});

Deno.test("liveCustody — prepped always, out only on a rental", () => {
  const b = sample({ committed: 4, staged: 2, held: 3, ended: 5, lost: 1, damaged: 1 });
  assertEquals(liveCustody({ type: "rental", breakdown: b }), 5);
  assertEquals(liveCustody({ type: "sale", breakdown: b }), 2);
  assertEquals(liveCustody({ type: "rental", breakdown: sample({ ended: 3 }) }), 0);
});

Deno.test("grainKeep — decision 3 cases", async (t) => {
  await t.step("two groups on one leg, A prepped: removing B keeps nothing", () => {
    const k = grainKeep(2, [{ key: "A", before: 2, after: 2 }, { key: "B", before: 3, after: 0 }]);
    assertEquals(k.kept, 0);
    assertEquals(k.byRow.size, 0);
  });
  await t.step("removing A keeps nothing: B's order still covers the prepped units", () => {
    const k = grainKeep(2, [{ key: "A", before: 2, after: 0 }, { key: "B", before: 3, after: 3 }]);
    assertEquals(k.kept, 0);
  });
  await t.step("removing both: the shortfall lands on the removed rows in order", () => {
    const k = grainKeep(4, [{ key: "A", before: 2, after: 0 }, { key: "B", before: 3, after: 0 }]);
    assertEquals(k.kept, 4);
    assertEquals([...k.byRow], [["A", 2], ["B", 2]]);
  });
  await t.step("shrink 5 → 1 with live 3: that row keeps 2", () => {
    const k = grainKeep(3, [{ key: "A", before: 5, after: 1 }]);
    assertEquals(k.kept, 2);
    assertEquals(k.byRow.get("A"), 2);
  });
  await t.step("a remainder beyond every decrease goes to the last decreasing row", () => {
    const k = grainKeep(6, [{ key: "A", before: 2, after: 0 }, { key: "B", before: 1, after: 0 }]);
    assertEquals([...k.byRow], [["A", 2], ["B", 4]]);
  });
  await t.step("no decreasing row: kept is reported, nothing is allocated", () => {
    const k = grainKeep(3, [{ key: "A", before: 1, after: 1 }]);
    assertEquals(k.kept, 2);
    assertEquals(k.byRow.size, 0);
  });
});

// ── cleaning / maintenance (custody-actions P2b) ────────────────────

Deno.test("P2b: a stored breakdown with no cleaning/maintenance key reads them as 0", () => {
  // Every booking stored before the keys existed; `sample` states only seven.
  assertEquals(sumBookingBreakdown(sample({ ended: 3 })), 3);
  assertEquals(isBookingClosed(booking("rental", { ended: 3 })), true);
});

Deno.test("P2b: calculateBookingBreakdown carries cleaning and maintenance forward, never into returned", () => {
  const prev = full({ ended: 2, cleaning: 3, maintenance: 1 });
  // An order edit re-projecting a live booking must keep the condition history.
  assertEquals(
    calculateBookingBreakdown("committed", "rental", 6, prev),
    full({ ended: 2, cleaning: 3, maintenance: 1 }),
  );
  // Completion no longer settles anything: the stored custody stands.
  assertEquals(
    calculateBookingBreakdown("complete", "rental", 10, full({ held: 4, cleaning: 3, maintenance: 1, lost: 2 })),
    full({ held: 4, cleaning: 3, maintenance: 1, lost: 2 }),
  );
});

Deno.test("P2b: a cleaning-only booking has custody history, so an order edit keeps it", () => {
  assertEquals(hasCustodyHistory({ breakdown: full({ cleaning: 1 }) }), true);
  assertEquals(hasCustodyHistory({ breakdown: full({ maintenance: 1 }) }), true);
  assertEquals(hasCustodyHistory({ breakdown: full({ quoted: 2, committed: 1 }) }), false);
});

Deno.test("P2b: a rental whose units came back dirty is closed", () => {
  assertEquals(isBookingClosed(booking("rental", { cleaning: 2, maintenance: 1, ended: 2 })), true);
});

Deno.test("P2b: sums and deltas reach the new keys", () => {
  assertEquals(sumBookingsBreakdown([{ breakdown: sample() }, { breakdown: full({ cleaning: 2 }) }]).cleaning, 2);
  const rollup = sample({ held: 3 });
  applyBookingBreakdownDelta(rollup, sample({ held: 3 }), sample({ held: 1, ended: 2 }));
  assertEquals(rollup, sample({ held: 1, ended: 2 }));
  applyBookingBreakdownDelta(rollup, sample({ held: 1 }), full({ cleaning: 1 }));
  assertEquals(rollup, sample({ ended: 2, cleaning: 1 }));
  assertEquals(mergeBookingBreakdown(sample({ held: 2 }), { maintenance: 2, held: 0 }).maintenance, 2);
});

Deno.test("P2b: terminalQuantity and sumBreakdownKeys reach every terminal key", () => {
  assertEquals(terminalQuantity(full({ ended: 1, lost_unrecovered: 1, damaged: 1 })), 3);
  // Ruling 212: an open loss is not terminal.
  assertEquals(terminalQuantity(sample({ ended: 1, lost: 1, damaged: 1 })), 2);
  assertEquals(terminalQuantity(full({ ended: 1, cleaning: 2, maintenance: 3 })), 6);
  assertEquals(sumBreakdownKeys(sample(), ["cleaning", "maintenance"]), 0);
});

// ── apportionBreakdown (api-cloudrun#1204) ──

/** Seeded LCG — deterministic, never `Math.random()`. */
function lcg(seed: number): () => number {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
}

/** A random breakdown over a random subset of buckets, and quantities summing to it. */
function draw(rand: () => number): { breakdown: Booking["breakdown"]; quantities: number[] } {
  const recipients = 1 + Math.floor(rand() * 5);
  const quantities = Array.from({ length: recipients }, () => 1 + Math.floor(rand() * (rand() < 0.5 ? 5 : 120)));
  const total = quantities.reduce((n, q) => n + q, 0);
  const buckets = CUSTODY_STAGES.filter(() => rand() < 0.4);
  if (buckets.length === 0) buckets.push("ended");
  const breakdown = sample();
  let left = total;
  buckets.forEach((key, i) => {
    const n = i === buckets.length - 1 ? left : Math.floor(rand() * (left + 1));
    breakdown[key] = n;
    left -= n;
  });
  return { breakdown, quantities };
}

/**
 * Per-bucket largest remainder with NO regard for the recipients — the obvious
 * implementation, and the one this function exists to not be.
 */
function naivePerBucket(breakdown: Booking["breakdown"], quantities: number[]): Booking["breakdown"][] {
  const total = quantities.reduce((n, q) => n + q, 0);
  const out = quantities.map(() => sample());
  for (const key of CUSTODY_STAGES) {
    const shares = quantities.map((q, j) => ({ j, floor: Math.floor(breakdown[key] * q / total), rem: (breakdown[key] * q) % total }));
    let left = breakdown[key] - shares.reduce((n, s) => n + s.floor, 0);
    for (const s of shares) out[s.j][key] = s.floor;
    for (const s of [...shares].sort((a, b) => b.rem - a.rem || a.j - b.j)) {
      if (left-- <= 0) break;
      out[s.j][key] += 1;
    }
  }
  return out;
}

Deno.test("apportionBreakdown: the #1204 shape — 96 returned + 4 lost over 64/36", () => {
  const [a, b] = apportionBreakdown(sample({ ended: 96, lost: 4 }), [64, 36]);
  assertEquals(a, sample({ ended: 61, lost: 3 }));
  assertEquals(b, sample({ ended: 35, lost: 1 }));
});

Deno.test("apportionBreakdown: the tie that breaks per-bucket rounding", () => {
  const input = sample({ ended: 1, lost: 1 });
  // The naive pass gives both units to recipient 0: a booking of 1 holding 2.
  assertEquals(naivePerBucket(input, [1, 1]).map(sumBookingBreakdown), [2, 0]);
  const out = apportionBreakdown(input, [1, 1]);
  assertEquals(out.map(sumBookingBreakdown), [1, 1]);
  assertEquals(sumBookingsBreakdown(out.map((breakdown) => ({ breakdown }))), input);
});

Deno.test("apportionBreakdown: the greedy pass strands a unit and the repair re-routes it", () => {
  // Every cell is ⅔ and every remainder ties. Largest-remainder-with-capacity
  // fills recipients 0 and 1 with returned + lost and leaves damaged two units
  // and one recipient — the smallest such case (searched exhaustively to 8
  // units). Only the augmenting path finishes it.
  const out = apportionBreakdown(sample({ ended: 2, lost: 2, damaged: 2 }), [2, 2, 2]);
  assertEquals(out, [sample({ lost: 1, damaged: 1 }), sample({ ended: 1, lost: 1 }), sample({ ended: 1, damaged: 1 })]);
});

Deno.test("apportionBreakdown: one recipient takes the whole breakdown", () => {
  const input = sample({ ended: 7, lost: 2, damaged: 1 });
  assertEquals(apportionBreakdown(input, [10]), [input]);
});

Deno.test("apportionBreakdown: refuses what cannot be conserved", () => {
  assertThrows(() => apportionBreakdown(sample({ ended: 5 }), []), RangeError, "at least one");
  assertThrows(() => apportionBreakdown(sample({ ended: 5 }), [5, 0]), RangeError, "positive integer");
  assertThrows(() => apportionBreakdown(sample({ ended: 5 }), [2.5, 2.5]), RangeError, "positive integer");
  assertThrows(() => apportionBreakdown(sample({ ended: 5 }), [3, 3]), RangeError, "no split conserves both");
  assertThrows(() => apportionBreakdown(sample({ ended: 6, lost: -1 }), [5]), RangeError, "non-negative");
  assertThrows(() => apportionBreakdown(sample({ ended: 4.5, lost: 0.5 }), [5]), RangeError, "non-negative integer");
});

Deno.test("apportionBreakdown: 100k draws — every bucket conserved, every recipient sums, every cell within floor/ceil", () => {
  const rand = lcg(20261007);
  let checked = 0, multiBucketMultiRecipient = 0, naiveBroken = 0;
  for (let i = 0; i < 100_000; i++) {
    const { breakdown, quantities } = draw(rand);
    const total = quantities.reduce((n, q) => n + q, 0);
    const out = apportionBreakdown(breakdown, quantities);
    assertEquals(out.length, quantities.length);
    // Conservation per bucket, summed independently of the implementation.
    for (const key of CUSTODY_STAGES) {
      assertEquals(out.reduce((n, b) => n + b[key], 0), breakdown[key], `draw ${i} bucket ${key}`);
    }
    out.forEach((b, j) => {
      assertEquals(sumBookingBreakdown(b), quantities[j], `draw ${i} recipient ${j}`);
      for (const key of CUSTODY_STAGES) {
        // By the definition: |cell − bucket·q/total| < 1, cross-multiplied.
        const ideal = breakdown[key] * quantities[j];
        assertEquals(Number.isInteger(b[key]) && b[key] >= 0, true);
        assertEquals(Math.abs(b[key] * total - ideal) < total, true, `draw ${i} cell ${key}/${j}`);
      }
    });
    assertEquals(apportionBreakdown(breakdown, quantities), out, `draw ${i} deterministic`);
    checked++;
    const nonEmpty = CUSTODY_STAGES.filter((k) => breakdown[k] > 0).length;
    if (nonEmpty >= 2 && quantities.length >= 2) multiBucketMultiRecipient++;
    const naive = naivePerBucket(breakdown, quantities);
    if (naive.some((b, j) => sumBookingBreakdown(b) !== quantities[j])) naiveBroken++;
  }
  assertEquals(checked, 100_000);
  // The domain was exercised: most draws split several buckets several ways…
  assertEquals(multiBucketMultiRecipient > 30_000, true, `only ${multiBucketMultiRecipient} hard draws`);
  // …and the companion bites: the per-bucket pass breaks a recipient on some of
  // them, every one of which the sweep above passed. Reported, not floored.
  console.log(`apportionBreakdown sweep: ${multiBucketMultiRecipient} multi/multi draws, naive per-bucket broke ${naiveBroken}`);
  assertEquals(naiveBroken > 0, true, "the companion never fired — the corpus does not discriminate");
});

// ── an order's status (deriveInitiatorStatus) / cancelRefusal (stock campaign P1, decisions 2 and 13; ruling 228) ──

const orderBk = (
  b: Partial<Booking["breakdown"]>,
  quantity_ordered: number,
  type: Booking["type"] = "rental",
  uid = "o:i:d",
): Pick<Booking, "uid" | "type" | "breakdown" | "quantity_ordered"> => ({
  uid,
  type,
  quantity_ordered,
  breakdown: { ...emptyBookingsBreakdown(), ...b },
});
const orderStatus = (stored: OrderStatusType, bookings: ReturnType<typeof orderBk>[]) =>
  deriveInitiatorStatus("outbound", stored, bookings);

Deno.test("an order's status: the authored statuses are never overridden by the bookings", () => {
  for (const s of ["draft", "quoted", "canceled"] as const) {
    assertEquals(orderStatus(s, [orderBk({ ended: 1 }, 1)]), s);
    assertEquals(orderStatus(s, [orderBk({ held: 1 }, 1)]), s);
    assertEquals(orderStatus(s, []), s);
  }
});

Deno.test("an order's status: committed, active and complete are read off the bookings", () => {
  for (const s of ["committed", "active", "complete"] as const) {
    assertEquals(orderStatus(s, [orderBk({ committed: 2 }, 2)]), "committed", s);
    assertEquals(orderStatus(s, [orderBk({ staged: 2 }, 2)]), "committed", s);
    assertEquals(orderStatus(s, [orderBk({ held: 1, committed: 1 }, 2)]), "active", s);
    assertEquals(orderStatus(s, [orderBk({ ended: 1, committed: 1 }, 2)]), "active", s);
    assertEquals(orderStatus(s, [orderBk({ ended: 2 }, 2)]), "complete", s);
  }
  // A complete order reopens when an edit raises a line, and re-completes when lowered.
  assertEquals(orderStatus("complete", [orderBk({ ended: 2, committed: 1 }, 3)]), "active");
  // A fully-out sale is closed (decision 9).
  assertEquals(orderStatus("committed", [orderBk({ held: 2 }, 2, "sale")]), "complete");
});

Deno.test("an order's status: kept bookings — the api's bookingsCompleteOrder cases, carried over", () => {
  // History alone is not work: kept bookings alone never move the status (ruling 228, both sides).
  assertEquals(orderStatus("active", [orderBk({ ended: 1 }, 0)]), "active");
  assertEquals(orderStatus("complete", [orderBk({ ended: 1 }, 0)]), "complete");
  // An OPEN kept booking still holds the order open; a closed one does not.
  assertEquals(orderStatus("active", [orderBk({ ended: 2 }, 2), orderBk({ held: 1 }, 0)]), "active");
  assertEquals(orderStatus("active", [orderBk({ ended: 2 }, 2), orderBk({ ended: 1 }, 0)]), "complete");
  // A canceled order whose kept bookings closed stays canceled.
  assertEquals(orderStatus("canceled", [orderBk({ ended: 1 }, 0)]), "canceled");
});

Deno.test("an order's status: an order that books nothing is complete (ruling 228: ruling 61 is the shared rule)", () => {
  // Before W2 the order kept its stored status here; the purchase completed.
  assertEquals(orderStatus("committed", []), "complete");
  assertEquals(orderStatus("active", []), "complete");
  assertEquals(orderStatus("complete", []), "complete");
});

Deno.test("isKeptBooking is quantity_ordered === 0", () => {
  assertEquals(isKeptBooking({ quantity_ordered: 0 }), true);
  assertEquals(isKeptBooking({ quantity_ordered: 1 }), false);
});

Deno.test("cancelRefusal: refused while any booking holds prepped or owned out, naming each (decision 13)", () => {
  assertEquals(cancelRefusal([orderBk({ committed: 2 }, 2), orderBk({ ended: 2 }, 2)]), null);
  // A sale's out is the customer's, so it does not block.
  assertEquals(cancelRefusal([orderBk({ held: 2 }, 2, "sale")]), null);
  const r = cancelRefusal([
    orderBk({ held: 1, ended: 1 }, 2, "rental", "a"),
    orderBk({ staged: 2 }, 2, "sale", "b"),
    orderBk({ committed: 3 }, 3, "rental", "c"),
  ]);
  assertEquals(r?.bookings, [{ uid: "a", staged: 0, held: 1 }, { uid: "b", staged: 2, held: 0 }]);
  assertEquals(r?.message.includes("3 unit(s) on 2 booking(s)"), true);
});

Deno.test("trackedUnitSets: a stored null reads as empty sets on a SEEDED product only", () => {
  const named = { units: { ...emptyBookingUnitSets(), committed: [1], held: [2] } };
  const unnamed = { units: null };
  assertEquals(trackedUnitSets(unnamed, true), emptyBookingUnitSets(), "seeded: null is empty sets");
  assertEquals(trackedUnitSets(unnamed, false), null, "unseeded: null stays null");
  assertEquals(trackedUnitSets(named, true), named.units, "stated sets are returned as stored");
  assertEquals(trackedUnitSets(named, false), named.units);
  // A fresh object each call — a caller that mutates one must not alias the next.
  assert(trackedUnitSets(unnamed, true) !== trackedUnitSets(unnamed, true));
});
