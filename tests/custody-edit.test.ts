/**
 * The custody keep's shared core (`utils/custody-edit.ts`, custody unification
 * W1 step C8, ruling 229) and the live-custody count it reads
 * (`ladderLiveCustody`, `utils/custody-status.ts`) equal TODAY's answers.
 *
 * - Live custody is pinned against a hand-written LITERAL of today's live keys
 *   per ladder and line type, cross-checked against `liveCustody` and
 *   `inboundLiveCustody`, so neither a wrong literal nor a wrong table passes
 *   alone. Then a sweep over mixed breakdowns.
 * - `custodyGrainKeeps` is swept against the composition it replaces in the
 *   api's `receiptKeep` (inbound) and in `computeOrderEditDelta` (outbound):
 *   group by grain in first-seen order, today's live count, `grainKeep`.
 *   `tests/order-edit-delta.test.ts` passing unchanged is the outbound
 *   caller's pin.
 */
import { assertEquals } from "@std/assert";
import {
  BOOKING_BREAKDOWN_KEYS,
  type BookingBreakdownKeyType,
  emptyInboundBreakdown,
  INBOUND_BOOKING_TYPES,
  INBOUND_BREAKDOWN_KEYS,
  type InboundBookingTypeType,
  type InboundBreakdown,
  type InboundBreakdownKeyType,
} from "../src/schemas/mod.ts";
import { COMPONENT_TYPES, type ComponentTypeType } from "../src/schemas/common.ts";
import { fullBookingBreakdown, grainKeep, type GrainRow, liveCustody } from "../src/utils/bookings.ts";
import { inboundLiveCustody } from "../src/utils/bookings-inbound.ts";
import { ladderLiveCustody } from "../src/utils/custody-status.ts";
import { type CustodyGrainRow, custodyGrainKeeps, type LadderCustodyFacts } from "../src/utils/custody-edit.ts";

// ── Today's live keys, as literals ───────────────────────────────────

/** `liveCustody`'s keys: `prepped`, plus `out` where CFS still owns it (a rental). */
const OUTBOUND_LIVE: Readonly<Record<ComponentTypeType, readonly BookingBreakdownKeyType[]>> = {
  rental: ["prepped", "out"],
  sale: ["prepped"],
  service: ["prepped"],
  surcharge: ["prepped"],
};

/** `inboundLiveCustody`'s keys (`isInboundLive`): a Buy arriving or in receiving; a Subrent anywhere in CFS's hands. */
const INBOUND_LIVE: Readonly<Record<InboundBookingTypeType, readonly InboundBreakdownKeyType[]>> = {
  sale: ["transit_inbound", "received"],
  rental: ["transit_inbound", "received", "stocked", "transit_outbound"],
};

/** A small deterministic PRNG, so a failing sweep reproduces. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

Deno.test("ladderLiveCustody — every single key on every line type equals today's literal and today's function", async (t) => {
  await t.step("outbound", () => {
    for (const type of COMPONENT_TYPES) {
      for (const key of BOOKING_BREAKDOWN_KEYS) {
        const breakdown = fullBookingBreakdown({ [key]: 2 });
        const expected = OUTBOUND_LIVE[type].includes(key) ? 2 : 0;
        assertEquals(liveCustody({ type, breakdown }), expected, `literal vs today: outbound ${type} ${key}`);
        assertEquals(ladderLiveCustody("outbound", { type, breakdown }), expected, `outbound ${type} ${key}`);
      }
    }
  });
  await t.step("inbound", () => {
    for (const type of INBOUND_BOOKING_TYPES) {
      for (const key of INBOUND_BREAKDOWN_KEYS) {
        const breakdown: InboundBreakdown = { ...emptyInboundBreakdown(), [key]: 2 };
        const expected = INBOUND_LIVE[type].includes(key) ? 2 : 0;
        assertEquals(inboundLiveCustody({ type, breakdown }), expected, `literal vs today: inbound ${type} ${key}`);
        assertEquals(ladderLiveCustody("inbound", { type, breakdown }), expected, `inbound ${type} ${key}`);
      }
    }
  });
});

Deno.test("ladderLiveCustody — a sweep of mixed breakdowns equals today's function on both ladders", () => {
  const next = rng(229);
  const units = () => Math.floor(next() * 4);
  for (let i = 0; i < 2000; i++) {
    const type = COMPONENT_TYPES[i % COMPONENT_TYPES.length];
    const breakdown = fullBookingBreakdown(Object.fromEntries(BOOKING_BREAKDOWN_KEYS.map((k) => [k, units()])));
    assertEquals(ladderLiveCustody("outbound", { type, breakdown }), liveCustody({ type, breakdown }));
  }
  for (let i = 0; i < 2000; i++) {
    const type = INBOUND_BOOKING_TYPES[i % INBOUND_BOOKING_TYPES.length];
    const breakdown: InboundBreakdown = {
      ...emptyInboundBreakdown(),
      ...Object.fromEntries(INBOUND_BREAKDOWN_KEYS.map((k) => [k, units()])),
    };
    assertEquals(ladderLiveCustody("inbound", { type, breakdown }), inboundLiveCustody({ type, breakdown }));
  }
});

// ── The grain keep's core, against the composition it replaces ───────

/**
 * Today's composition, as the api's `receiptKeep` and the old
 * `computeOrderEditDelta` spelled it: rows grouped by grain in first-seen
 * order, a grain with no stored booking skipped, `grainKeep` over today's live
 * count.
 */
function todaysKeeps<B>(
  live: (b: B) => number,
  bookings: ReadonlyMap<string, B>,
  rows: readonly CustodyGrainRow[],
): Map<string, number> {
  const byGrain = new Map<string, GrainRow[]>();
  for (const row of rows) byGrain.set(row.bookingId, [...(byGrain.get(row.bookingId) ?? []), row]);
  const out = new Map<string, number>();
  for (const [grain, grainRows] of byGrain) {
    const booking = bookings.get(grain);
    if (booking === undefined) continue;
    for (const [key, share] of grainKeep(live(booking), grainRows).byRow) out.set(key, share);
  }
  return out;
}

const shares = (m: ReadonlyMap<string, { share: number }>) => new Map([...m].map(([k, v]) => [k, v.share]));

/** Random rows over three grains, one of them with no stored booking. */
function randomRows(next: () => number): CustodyGrainRow[] {
  const rows: CustodyGrainRow[] = [];
  const n = 1 + Math.floor(next() * 6);
  for (let i = 0; i < n; i++) {
    const before = Math.floor(next() * 5);
    // A third of the rows are removed, a third shrink, a third cover unchanged.
    const roll = next();
    const after = roll < 1 / 3 ? 0 : roll < 2 / 3 ? Math.floor(next() * (before + 1)) : before;
    rows.push({ key: `r${i}`, bookingId: `g${Math.floor(next() * 3)}`, before, after });
  }
  return rows;
}

Deno.test("custodyGrainKeeps — equals today's inbound composition (receiptKeep's core) over a sweep", () => {
  const next = rng(215);
  for (let i = 0; i < 3000; i++) {
    const bookings = new Map<string, LadderCustodyFacts<"inbound">>();
    for (const grain of ["g0", "g1"]) {
      const type = INBOUND_BOOKING_TYPES[Math.floor(next() * INBOUND_BOOKING_TYPES.length)];
      bookings.set(grain, {
        type,
        breakdown: Object.fromEntries(INBOUND_BREAKDOWN_KEYS.map((k) => [k, Math.floor(next() * 4)])),
      });
    }
    const rows = randomRows(next);
    const fullBookings = new Map(
      [...bookings].map(([id, b]) => [id, { type: b.type, breakdown: { ...emptyInboundBreakdown(), ...b.breakdown } }]),
    );
    assertEquals(shares(custodyGrainKeeps("inbound", bookings, rows)), todaysKeeps(inboundLiveCustody, fullBookings, rows));
  }
});

Deno.test("custodyGrainKeeps — equals today's outbound composition over a sweep", () => {
  const next = rng(1147);
  for (let i = 0; i < 3000; i++) {
    const bookings = new Map<string, LadderCustodyFacts<"outbound">>();
    for (const grain of ["g0", "g1"]) {
      const type = COMPONENT_TYPES[Math.floor(next() * COMPONENT_TYPES.length)];
      bookings.set(grain, {
        type,
        breakdown: fullBookingBreakdown(Object.fromEntries(BOOKING_BREAKDOWN_KEYS.map((k) => [k, Math.floor(next() * 4)]))),
      });
    }
    const rows = randomRows(next);
    const full = new Map([...bookings].map(([id, b]) => [id, { type: b.type, breakdown: fullBookingBreakdown(b.breakdown) }]));
    assertEquals(shares(custodyGrainKeeps("outbound", bookings, rows)), todaysKeeps(liveCustody, full, rows));
  }
});

Deno.test("custodyGrainKeeps — each share names its grain's booking and live count", () => {
  const bookings = new Map<string, LadderCustodyFacts<"inbound">>([
    ["p:x:leg", { type: "rental", breakdown: { received: 1, stocked: 2 } }],
  ]);
  const out = custodyGrainKeeps("inbound", bookings, [
    { key: "removed", bookingId: "p:x:leg", before: 4, after: 0 },
    { key: "covers", bookingId: "p:x:leg", before: 1, after: 1 },
  ]);
  assertEquals([...out], [["removed", { share: 2, bookingId: "p:x:leg", live: 3 }]]);
});
