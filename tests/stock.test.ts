/**
 * The stock primitives, and above all the property that the two consumption
 * definitions **must not agree**.
 *
 * The headline test here is deliberately shaped as a DISAGREEMENT assertion
 * rather than as two independent value checks. The defect this module exists to
 * prevent is someone noticing that `heldByBooking` and `unitsClaimedOnShelves`
 * both sum a booking's breakdown and "single-sourcing" them — which compiles,
 * passes every value test written about either one alone, and silently makes the
 * allocator under-net for rentals (two pickers, one unit) or availability
 * double-subtract a sale. Asserting that they diverge on a specific booking is
 * the only shape that fails on that refactor.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";

import {
  availableFrom,
  availableSetsOf,
  type AvailabilityWindow,
  boundMs,
  bookingHoldsStock,
  checkoutUnits,
  computeStockAvailability,
  heldByBooking,
  intervalsOverlap,
  oosConsumes,
  peakStockConsumption,
  type StockBookingSource,
  oosHires,
  type StockOOSSource,
  supplyFromBooking,
  type StockSupplyBookingSource,
  TERMINAL_OOS_STATUSES,
  unavailableFromBooking,
  unavailableFromOOS,
  unitsClaimedOnShelves,
} from "../src/utils/stock.ts";
import { tsAt } from "./helpers/timestamp.ts";
import { emptyBookingBreakdown } from "../src/schemas/mod.ts";
import type {
  BookingBreakdown,
  BookingTypeType,
  StockSupplyEntry,
  StockUnavailableEntry,
} from "../src/schemas/mod.ts";

function bd(p: Partial<BookingBreakdown> = {}): BookingBreakdown {
  return { ...emptyBookingBreakdown(), ...p };
}

const booking = (type: BookingTypeType, b: Partial<BookingBreakdown>) => ({
  type,
  breakdown: bd(b),
});

Deno.test("heldByBooking: reserved + prepped, plus out for a rental", () => {
  assertEquals(heldByBooking(booking("rental", { committed: 2, staged: 1, held: 3 })), 6);
  // quoted and the terminal buckets never count
  assertEquals(
    heldByBooking(booking("rental", { quoted: 9, ended: 4, lost: 2, damaged: 1 })),
    0,
  );
});

Deno.test("heldByBooking: a SALE's out units are excluded — the movement already dropped quantity_held", () => {
  assertEquals(heldByBooking(booking("sale", { committed: 2, staged: 1, held: 3 })), 3);
  // …and only `out` is excluded, never the whole entry: 5 sold, 2 checked out,
  // the other 3 must keep consuming or they are handed back as available.
  assertEquals(heldByBooking(booking("sale", { committed: 3, held: 2 })), 3);
});

Deno.test("unitsClaimedOnShelves: type-blind, and always includes out", () => {
  assertEquals(unitsClaimedOnShelves(booking("rental", { committed: 2, staged: 1, held: 3 })), 6);
  assertEquals(unitsClaimedOnShelves(booking("sale", { committed: 2, staged: 1, held: 3 })), 6);
});

Deno.test("⚠️ the two definitions DISAGREE on a fully-out sale — do not unify them", () => {
  // The exact booking that separates them. If this ever passes with the two
  // equal, someone has merged them and one of the two consumers is now wrong.
  const fullyOutSale = booking("sale", { held: 4 });

  assertEquals(heldByBooking(fullyOutSale), 0, "availability: the sale already dropped quantity_held");
  assertEquals(unitsClaimedOnShelves(fullyOutSale), 4, "allocator: the gate is type-blind");
  assert(
    heldByBooking(fullyOutSale) !== unitsClaimedOnShelves(fullyOutSale),
    "heldByBooking and unitsClaimedOnShelves must NOT agree — they are subtracted " +
      "from different denominators (quantity_held vs store_breakdown). See utils/stock.ts.",
  );

  // They agree wherever `out` is 0 or the booking is a rental, which is why the
  // divergence is easy to miss: it needs BOTH a sale AND checked-out units.
  for (
    const b of [
      booking("rental", { committed: 2, staged: 1, held: 3 }),
      booking("sale", { committed: 2, staged: 1 }),
    ]
  ) {
    assertEquals(heldByBooking(b), unitsClaimedOnShelves(b));
  }
});

Deno.test("bookingHoldsStock: the shelf-side liveness gate", () => {
  assert(bookingHoldsStock(booking("rental", { committed: 1 })));
  assert(bookingHoldsStock(booking("sale", { held: 1 })), "a fully-out sale is still physically live");
  assert(!bookingHoldsStock(booking("rental", { quoted: 5, ended: 3, lost: 1 })));
});

Deno.test("oosConsumes: the units still OUT of service, zero once terminal", () => {
  const none = { written_off: 0, returned_to_service: 0, returned_to_supplier: 0 };
  // `active` is the one non-terminal status; it covers flagged, away and a
  // record not yet in effect (units in no bucket) alike.
  assertEquals(oosConsumes({ status: "active", quantity: 5, breakdown: none }), 5);
  assertEquals(oosConsumes({ status: "complete", quantity: 5, breakdown: none }), 0);
  assertEquals(oosConsumes({ status: "canceled", quantity: 5, breakdown: none }), 0);

  // Both resolution buckets are posted to the ledger the moment units enter them
  // (api-cloudrun#1094 step 6): a written-off unit has left `quantity_held`, a
  // returned one is back in service. Counting either would take it out of
  // availability twice. This INVERTS the rule that stood until then.
  assertEquals(
    oosConsumes({ status: "active", quantity: 5, breakdown: { written_off: 1, returned_to_service: 3, returned_to_supplier: 0 } }),
    1,
  );

  // A unit settled to its supplier (api-cloudrun#1360) posted its
  // `return_to_supplier` in the same save: it has left held, so it consumes
  // nothing either. An absent key (every pre-#1360 record) reads as 0.
  assertEquals(
    oosConsumes({ status: "active", quantity: 5, breakdown: { written_off: 1, returned_to_service: 1, returned_to_supplier: 2 } }),
    1,
  );
  assertEquals(oosConsumes({ status: "active", quantity: 5, breakdown: { written_off: 1, returned_to_service: 1, returned_to_supplier: 0 } }), 3);

  // A read that masked the breakdown away must fail, not consume the whole record.
  // @ts-expect-error a masked read carries no breakdown
  assertThrows(() => oosConsumes({ status: "active", quantity: 5 }));

  assertEquals([...TERMINAL_OOS_STATUSES].sort(), ["canceled", "complete"]);
});

Deno.test("intervalsOverlap: a null bound is open-ended, not a point", () => {
  const W0 = 1_000, W1 = 2_000;

  assert(intervalsOverlap(1_500, 1_600, W0, W1), "wholly inside");
  assert(intervalsOverlap(500, 1_500, W0, W1), "straddles the start");
  assert(intervalsOverlap(1_500, 2_500, W0, W1), "straddles the end");
  assert(intervalsOverlap(500, 2_500, W0, W1), "encloses");
  assert(!intervalsOverlap(2_500, 3_000, W0, W1), "wholly after");
  assert(!intervalsOverlap(100, 900, W0, W1), "wholly before");

  // Touching counts — an interval ending exactly at the window start overlaps.
  assert(intervalsOverlap(500, W0, W0, W1));
  assert(intervalsOverlap(W1, 3_000, W0, W1));

  // The load-bearing case: a pending SALE has no end date. It must consume in
  // every window after its sale date, forever, or the units are handed back the
  // day after the sale.
  assert(intervalsOverlap(500, null, W0, W1), "open-ended end = +infinity");
  assert(intervalsOverlap(500, null, 9_000_000, 9_000_001), "…including far-future windows");
  assert(!intervalsOverlap(5_000, null, W0, W1), "but not before it starts");

  assert(intervalsOverlap(null, 1_500, W0, W1), "open-ended start = -infinity");
  assert(intervalsOverlap(null, null, W0, W1), "open on both sides always overlaps");
});

Deno.test("boundMs: prefers the _fs twin, falls back to the ISO string, else null", () => {
  const fs = tsAt({ seconds: 12.345 });
  assertEquals(boundMs(fs, "2026-08-13T00:00:00.000-05:00"), 12_345, "_fs wins");
  assertEquals(boundMs(null, "2026-08-13T00:00:00.000-05:00"), Date.parse("2026-08-13T00:00:00.000-05:00"));
  assertEquals(boundMs(null, null), null);
  assertEquals(boundMs(null, "not a date"), null, "an unparseable ISO is open-ended, not NaN");
  // A write-time sentinel is not a Timestamp — it has no toMillis, so it must
  // fall through to the ISO twin rather than throwing.
  assertEquals(boundMs({ isEqual: () => false }, "2026-08-13T00:00:00.000-05:00"), Date.parse("2026-08-13T00:00:00.000-05:00"));
});

// ── The reducers: source document → pre-reduced interval ────────────────────

const D1 = "2026-06-01T00:00:00.000-05:00";
const D3 = "2026-06-03T00:00:00.000-05:00";
const D5 = "2026-06-05T00:00:00.000-05:00";

const src = (
  type: BookingTypeType,
  b: Partial<BookingBreakdown>,
  status: StockBookingSource["status"] = "committed",
  dates: StockBookingSource["dates"] = { start: D1, end: D5 },
): StockBookingSource => ({ type, breakdown: bd(b), status, dates });

Deno.test("unavailableFromBooking: one null covers BOTH exits — not live, and holds nothing", () => {
  assertEquals(
    unavailableFromBooking(src("rental", { committed: 2 }, "complete")),
    null,
    "a completed booking has left the live set",
  );
  assertEquals(
    unavailableFromBooking(src("rental", { quoted: 9 })),
    null,
    "a quoted booking is live but holds no units",
  );
  assertEquals(
    unavailableFromBooking(src("sale", { held: 4 })),
    null,
    "a fully-out SALE consumes nothing — the sale movement already dropped quantity_held",
  );

  assertEquals(unavailableFromBooking(src("rental", { committed: 2, held: 3 })), {
    start: D1,
    end: D5,
    quantity: 5,
    kind: "booking",
  });
});

Deno.test("⚠️ unavailableFromBooking carries the sale rule — the same booking reduces differently by type", () => {
  // The one shape that separates them, mirrored from the disagreement test
  // above: identical breakdowns, different `type`, different stored quantity.
  // Availability's answer must follow `heldByBooking`, never the shelf gate.
  const b = { committed: 1, held: 3 };
  assertEquals(unavailableFromBooking(src("rental", b))?.quantity, 4);
  assertEquals(unavailableFromBooking(src("sale", b))?.quantity, 1);
});

Deno.test("unavailableFromBooking: a null bound is preserved, never coerced to a point", () => {
  // A pending sale has no end date. Coercing `end: null` to `end = start` hands
  // the units back as available the day after the sale — a live oversell.
  const pendingSale = unavailableFromBooking(
    src("sale", { committed: 2 }, "committed", { start: D1, end: null }),
  );
  assertEquals(pendingSale, { start: D1, end: null, quantity: 2, kind: "booking" });
});

Deno.test("unavailableFromOOS: a record on a Subrent hire consumes only while that hire supplies (W2 C14)", () => {
  const none = { written_off: 0, returned_to_service: 0, returned_to_supplier: 0 };
  const hire = (b: Partial<BookingBreakdown>, end: string | null) => ({
    type: "rental" as const,
    breakdown: bd(b),
    quantity_ordered: Object.values(b).reduce((n, q) => n + q, 0),
    dates: { start: D1, end },
  });
  const record = (end: string | null, hires: StockOOSSource["hires"]): StockOOSSource => ({
    status: "active",
    quantity: 2,
    breakdown: none,
    dates: { start: D1, end },
    hires,
  });
  // An open-ended record on a hire due back D3 ends at D3: past it the unit no longer supplies either.
  assertEquals(unavailableFromOOS(record(null, [hire({ held: 3, lost: 2 }, D3)])), { start: D1, end: D3, quantity: 2, kind: "oos" });
  // A record already ending before the hire keeps its own end.
  assertEquals(unavailableFromOOS(record(D3, [hire({ lost: 2 }, D5)]))?.end, D3);
  // A standing hire never clamps.
  assertEquals(unavailableFromOOS(record(null, [hire({ lost: 2 }, null)]))?.end, null);
  // Two hires: the latest end among those still supplying.
  assertEquals(unavailableFromOOS(record(null, [hire({ lost: 1 }, D3), hire({ lost: 1 }, D5)]))?.end, D5);
  assertEquals(unavailableFromOOS(record(null, [hire({ ended: 1 }, D5), hire({ lost: 1 }, D3)]))?.end, D3, "the sent-back hire does not extend it");
  // Every hire sent back or settled: the record claims nothing.
  assertEquals(unavailableFromOOS(record(null, [hire({ ended: 3, lost_unrecovered: 2 }, D5)])), null);
  // Ruling 327: a customer's loss of a hired unit names both, and is the hire's all the same.
  const leg = "33333333-3333-4333-8333-333333333333";
  const order = `ORDERAAAAAAAAAAAAAAA:PRODAAAAAAAAAAAAAAAA:${leg}`;
  const inbound = `PURCHAAAAAAAAAAAAAAA:PRODAAAAAAAAAAAAAAAA:${leg}`;
  const bought = `PURCHBBBBBBBBBBBBBBB:PRODAAAAAAAAAAAAAAAA:${leg}`;
  const query_by_sources = [`bookings:${order}`, "orders:ORDERAAAAAAAAAAAAAAA", `bookings:${inbound}`, "purchases:PURCHAAAAAAAAAAAAAAA"];
  const onHire = hire({ lost: 2 }, D3);
  assertEquals(unavailableFromOOS(record(null, oosHires({ query_by_sources }, new Map([[inbound, onHire]]))))?.end, D3);
  assertEquals(oosHires({ query_by_sources: query_by_sources.slice(0, 2) }, new Map()), []);
  assertEquals(oosHires({ query_by_sources: [`bookings:${bought}`, "purchases:PURCHBBBBBBBBBBBBBBB"] }, new Map([[bought, { ...onHire, type: "sale" as const }]])), []);
  assertThrows(() => oosHires({ query_by_sources }, new Map()), Error, "was not read");
  // No hire (an outbound record, or a received-damaged Buy unit): the record's own window, as before.
  assertEquals(unavailableFromOOS(record(null, [])), { start: D1, end: null, quantity: 2, kind: "oos" });
});

Deno.test("unavailableFromOOS: the unresolved units until terminal", () => {
  const none = { written_off: 0, returned_to_service: 0, returned_to_supplier: 0 };
  assertEquals(
    unavailableFromOOS({ status: "active", quantity: 5, breakdown: none, dates: { start: D1, end: D5 }, hires: [] }),
    { start: D1, end: D5, quantity: 5, kind: "oos" },
  );
  for (const status of ["complete", "canceled"] as const) {
    assertEquals(
      unavailableFromOOS({ status, quantity: 5, breakdown: none, dates: { start: D1, end: D5 }, hires: [] }),
      null,
      `${status} holds no units`,
    );
  }
  assertEquals(
    unavailableFromOOS({
      status: "active",
      quantity: 5,
      breakdown: { written_off: 2, returned_to_service: 1, returned_to_supplier: 0 },
      dates: { start: D1, end: D5 },
      hires: [],
    })?.quantity,
    2,
  );
  // A record wholly settled to its supplier contributes nothing; a mixed one only
  // its unresolved part (api-cloudrun#1360).
  assertEquals(
    unavailableFromOOS({
      status: "active",
      quantity: 3,
      breakdown: { written_off: 0, returned_to_service: 0, returned_to_supplier: 3 },
      dates: { start: D1, end: D5 },
      hires: [],
    }),
    null,
  );
  assertEquals(
    unavailableFromOOS({
      status: "active",
      quantity: 5,
      breakdown: { written_off: 1, returned_to_service: 1, returned_to_supplier: 2 },
      dates: { start: D1, end: D5 },
      hires: [],
    })?.quantity,
    1,
  );
  // Fully resolved but not yet closed contributes nothing, not a zero-quantity entry.
  assertEquals(
    unavailableFromOOS({
      status: "active",
      quantity: 2,
      breakdown: { written_off: 1, returned_to_service: 1, returned_to_supplier: 0 },
      dates: { start: D1, end: D5 },
      hires: [],
    }),
    null,
  );
});

// ── The fold ───────────────────────────────────────────────────────────────

const stock = (
  quantity_held: number | null,
  unavailable: StockUnavailableEntry[],
  supply: StockSupplyEntry[] = [],
  quantity_rented_in = 0,
) => ({
  quantity_held,
  unavailable,
  supply,
  quantity_rented_in,
});

const iv = (
  start: string | null,
  end: string | null,
  quantity: number,
  kind: StockUnavailableEntry["kind"] = "booking",
): StockUnavailableEntry => ({ start, end, quantity, kind });

/** A whole Chicago day, the form a caller actually passes. */
const win = (start: string, end: string): AvailabilityWindow => ({
  start: start + "T12:00:00.000-05:00",
  end: end + "T12:00:00.000-05:00",
});

Deno.test("computeStockAvailability: a span is NOT the min over its days", () => {
  // held = 2, one unit occupied on days 1–2 and another on days 4–5. Per day one
  // unit is free, so a min-over-days curve answers 1 — but no SINGLE unit is free
  // for the whole span, and the true answer is 0. Answering 1 oversells. This is
  // the reason the document stores intervals and the fold filters by overlap.
  const s = stock(2, [
    iv("2026-06-01T00:00:00.000-05:00", "2026-06-02T23:59:59.999-05:00", 1),
    iv("2026-06-04T00:00:00.000-05:00", "2026-06-05T23:59:59.999-05:00", 1),
  ]);
  assertEquals(computeStockAvailability(s, win("2026-06-01", "2026-06-05")).quantity_available, 0);
  // …and each sub-window still answers 1, which is what makes the daily curve tempting.
  assertEquals(computeStockAvailability(s, win("2026-06-01", "2026-06-02")).quantity_available, 1);
  assertEquals(computeStockAvailability(s, win("2026-06-04", "2026-06-05")).quantity_available, 1);
});

Deno.test("computeStockAvailability: `kind` splits the two counts, and only overlaps count", () => {
  const s = stock(10, [
    iv(D1, D5, 3, "booking"),
    iv(D1, D5, 2, "oos"),
    iv("2026-09-01T00:00:00.000-05:00", "2026-09-05T00:00:00.000-05:00", 6, "booking"),
  ]);
  assertEquals(computeStockAvailability(s, win("2026-06-01", "2026-06-05")), {
    quantity_held: 10,
    quantity_owned: 10,
    quantity_booked: 3,
    quantity_out_of_service: 2,
    quantity_supplied: 0,
    quantity_available: 5,
  });
});

Deno.test("computeStockAvailability: an oversell stays visibly negative, never clamped", () => {
  const s = stock(2, [iv(D1, D5, 5)]);
  assertEquals(computeStockAvailability(s, win("2026-06-01", "2026-06-05")).quantity_available, -3);
});

Deno.test("computeStockAvailability: the window is Chicago wall clock whoever asks", () => {
  const s = stock(2, [iv(D1, D5, 1)]);
  const answers = [
    computeStockAvailability(s, { start: "2026-06-01T00:00:00.000-08:00", end: "2026-06-05T23:00:00.000-08:00" }),
    computeStockAvailability(s, { start: "2026-06-01T12:00:00.000Z", end: "2026-06-05T12:00:00.000Z" }),
    computeStockAvailability(s, win("2026-06-01", "2026-06-05")),
  ];
  for (const a of answers) assertEquals(a, answers[0]);
});

// ── The peak instant ────────────────────────────────────────────────────────

Deno.test("⚠️ peakStockConsumption is NOT the worst window — the inequality runs the other way", () => {
  // The same fixture that forbids a per-day rollup, read the other direction.
  // Window [1,5] sums BOTH bookings because both overlap it, and answers 0 —
  // correct, because no single unit is free for the whole span. The peak sums
  // only what is live at one instant, and answers 1 — also correct, because the
  // shop never has more than one unit out at a time.
  //
  // Asserting the two DIFFER is the point: this is what fails if someone
  // "simplifies" the peak into `computeStockAvailability` over the widest window,
  // which would report every busy product as physically oversold.
  const s = stock(2, [
    iv("2026-06-01T00:00:00.000-05:00", "2026-06-02T23:59:59.999-05:00", 1),
    iv("2026-06-04T00:00:00.000-05:00", "2026-06-05T23:59:59.999-05:00", 1),
  ]);
  assertEquals(computeStockAvailability(s, win("2026-06-01", "2026-06-05")).quantity_available, 0);
  assertEquals(peakStockConsumption(s).quantity_available, 1);
});

Deno.test("peakStockConsumption: the peak is the overlap, and `since` names where it opens", () => {
  const s = stock(10, [
    iv(D1, D5, 3, "booking"),
    // Opens on D3, inside the first — 3 + 4 = 7 out at once from D3.
    iv(D3, D5, 4, "booking"),
    iv(D3, D5, 2, "oos"),
  ]);
  assertEquals(peakStockConsumption(s), {
    quantity_held: 10,
    quantity_owned: 10,
    quantity_booked: 7,
    quantity_out_of_service: 2,
    quantity_supplied: 0,
    quantity_available: 1,
    since: D3,
  });
});

Deno.test("peakStockConsumption: a physical oversell is negative, and that is the alert", () => {
  const s = stock(2, [iv(D1, D5, 5)]);
  const peak = peakStockConsumption(s);
  assertEquals(peak.quantity_available, -3);
  assertEquals(peak.since, D1);
});

Deno.test("peakStockConsumption: an open-ended entry carries the peak, and `since` is null for it", () => {
  // A pending SALE — `end: null`, no start either once it is open on both sides.
  // The peak is reached before any dated entry opens, so there is no ISO to name.
  const s = stock(4, [iv(null, null, 5, "booking")]);
  assertEquals(peakStockConsumption(s), {
    quantity_held: 4,
    quantity_owned: 4,
    quantity_booked: 5,
    quantity_out_of_service: 0,
    quantity_supplied: 0,
    quantity_available: -1,
    since: null,
  });
});

Deno.test("peakStockConsumption: an open-ended sale keeps consuming AFTER its start", () => {
  // `end: null` is +∞, so the sale is live at every later entry's start too — the
  // peak must be 3 + 2, not 3. Collapsing a null end to a point would answer 3.
  const s = stock(10, [
    iv(D1, null, 3, "booking"),
    iv(D3, D5, 2, "booking"),
  ]);
  assertEquals(peakStockConsumption(s).quantity_booked, 5);
  assertEquals(peakStockConsumption(s).since, D3);
});

Deno.test("peakStockConsumption: nothing unavailable means held, everywhere", () => {
  assertEquals(peakStockConsumption(stock(7, [])), {
    quantity_held: 7,
    quantity_owned: 7,
    quantity_booked: 0,
    quantity_out_of_service: 0,
    quantity_supplied: 0,
    quantity_available: 7,
    since: null,
  });
});

Deno.test("peakStockConsumption: the ALL-TIME window is never more available than the peak", () => {
  // The direction that does hold, swept — and stated over the all-time window
  // specifically, because the general claim is FALSE and it is the tempting one
  // to write. A window that misses the peak entirely reports MORE availability
  // than the peak does (held = 10, two 5-unit bookings on days 1–2, window
  // [10, 11] → 10 available against the peak's 0). What holds is the special
  // case that matters: every entry overlaps the all-time window, so its sum is
  // an upper bound on any instant's.
  //
  // That special case is exactly the substitution this function exists to
  // prevent — "just call computeStockAvailability over the widest window" — so
  // pinning the inequality pins the direction of the error it would introduce:
  // over-reporting oversells, never missing one.
  const rand = prng(0x5eed);
  for (let i = 0; i < 2_000; i++) {
    const entries: StockUnavailableEntry[] = [];
    let lo = 28;
    let hi = 1;
    const n = 1 + rand(6);
    for (let k = 0; k < n; k++) {
      const s0 = 1 + rand(20);
      const e0 = s0 + rand(8);
      lo = Math.min(lo, s0);
      hi = Math.max(hi, e0);
      entries.push(iv(dayIso(s0), rand(7) === 0 ? null : dayIso(e0), 1 + rand(3)));
    }
    const s = stock(10, entries);
    const peak = peakStockConsumption(s);
    // `end: null` reaches past any finite window, so extend to cover it.
    const all = computeStockAvailability(s, win(dayNum(lo), dayNum(Math.min(28, hi + 1))));
    // Compared as CONSUMPTION, which is what both folds actually sum and is
    // independent of `quantity_held` — so the same inequality also holds for an
    // uncounted product, whose `quantity_available` is null on both sides.
    assert(
      all.quantity_booked + all.quantity_out_of_service >=
        peak.quantity_booked + peak.quantity_out_of_service,
      `all-time window [${lo},${hi}] reported ${all.quantity_available} available, ABOVE ` +
        `the peak's ${peak.quantity_available}. The peak is the LEAST pessimistic of the ` +
        `two, so this means one of the folds is wrong. entries=${JSON.stringify(entries)}`,
    );
  }
});

/** mulberry32, for the sweep above. Same `Math.imul` requirement as `randomCase`. */
function prng(seed: number): (n: number) => number {
  let s = seed >>> 0;
  return (n: number) => {
    s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296 * n) | 0;
  };
}

/** `2026-06-DD`, clamped into June, for the sweep above. */
function dayNum(d: number): string {
  return `2026-06-${String(Math.min(28, Math.max(1, d))).padStart(2, "0")}`;
}
function dayIso(d: number): string {
  return dayNum(d) + "T00:00:00.000-05:00";
}

// ── The random corpus, and the canary that keeps it honest ─────────────────

/**
 * A deterministic random case: a product's live booking and OOS sources plus a
 * query window.
 *
 * It was built for the migration's equivalence sweep, which compared reduce-then-
 * fold against the legacy `computeAvailability`. That engine is deleted, so the
 * sweep is too — but the generator survives, because the canary below still needs
 * a corpus that genuinely exercises the sale rule.
 */
function randomCase(seed: number) {
  // Deterministic mulberry32 — no Math.random, so a failure is reproducible from
  // the seed printed in the assertion message.
  //
  // ⚠️ **It has to be `Math.imul`, and the fail-closed companion is what proved
  // it.** The first version was a textbook 32-bit LCG written as
  // `s = (s * 1103515245 + 12345) >>> 0`, which is exact in C and NOT in JS: the
  // product exceeds 2^53, the low bits are lost to rounding, and `% 2` / `% 4`
  // then return 0 forever. Every one of 8,123 generated bookings came out
  // `rental` with `out: 0` — so the corpus contained not one sale, the sweep
  // above passed, and it was proving nothing about the rule it exists to protect.
  // A green property sweep over a degenerate corpus is indistinguishable from a
  // green one over a real corpus; only the companion can tell them apart.
  let s = seed >>> 0;
  const next = (n: number) => {
    s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296 * n) | 0;
  };

  const dayIso = (d: number) =>
    `2026-06-${String(1 + (d % 28)).padStart(2, "0")}T00:00:00.000-05:00`;

  const bookings: StockBookingSource[] = [];
  const bookingCount = next(6);
  for (let i = 0; i < bookingCount; i++) {
    const type: BookingTypeType = next(2) === 0 ? "rental" : "sale";
    const status = (["quoted", "committed", "staged", "active", "complete"] as const)[next(5)];
    const breakdown = bd({ quoted: next(3), committed: next(4), staged: next(3), held: next(4) });
    const start = next(5) === 0 ? null : dayIso(next(28));
    const end = next(5) === 0 ? null : dayIso(next(28));
    bookings.push({ type, status, breakdown, dates: { start, end } });
  }

  const oosSources: StockOOSSource[] = [];
  const oosCount = next(4);
  for (let i = 0; i < oosCount; i++) {
    // `active` twice keeps the draw — and so every later draw — where it was
    // when `planned` was a fourth status.
    const status = (["active", "active", "complete", "canceled"] as const)[next(4)];
    const quantity = next(5);
    const start = next(5) === 0 ? null : dayIso(next(28));
    const end = next(5) === 0 ? null : dayIso(next(28));
    const written_off = quantity > 0 ? next(quantity + 1) : 0;
    const returned_to_service = next(quantity - written_off + 1);
    oosSources.push({ status, quantity, breakdown: { written_off, returned_to_service }, dates: { start, end }, hires: [] });
  }

  const quantity_held = next(20);
  const window = win(`2026-06-${String(1 + next(20)).padStart(2, "0")}`, `2026-06-28`);

  return { bookings, oosSources, quantity_held, window };
}

/** Reduce a case's sources the way the rebuild will. */
function reduce(
  c: ReturnType<typeof randomCase>,
  reducer: (b: StockBookingSource) => StockUnavailableEntry | null = unavailableFromBooking,
) {
  const unavailable: StockUnavailableEntry[] = [];
  for (const b of c.bookings) {
    const e = reducer(b);
    if (e) unavailable.push(e);
  }
  for (const o of c.oosSources) {
    const e = unavailableFromOOS(o);
    if (e) unavailable.push(e);
  }
  return stock(c.quantity_held, unavailable);
}

Deno.test("corpus canary: the shelf-definition reducer DISAGREES with the real one", () => {
  // ⚠️ **What is left of the migration's equivalence sweep, and why only this
  // half survives.** Until the legacy pair was deleted this file ran two sweeps:
  // `reduce-then-fold agrees with computeAvailability over 5,000 cases`, and this
  // companion. The first one's oracle WAS `computeAvailability` — the engine over
  // `stock-summaries` — so deleting that engine deletes the sweep: there is
  // nothing left for the fold to be equivalent to, and re-pointing it at the fold
  // itself would make it a restatement of its own implementation, which passes
  // forever and proves nothing.
  //
  // The companion needs no legacy engine, because its claim was never "the old
  // engine agrees". Its claim is **the corpus is not degenerate** — that these
  // 5,000 generated cases actually exercise the sale rule, so the direct
  // assertions above are testing something. Stated against the wrong reducer
  // instead of against the deleted one, it keeps exactly that guarantee.
  //
  // The wrong reducer is the single most plausible mistake: the SHELF definition,
  // which counts a sale's `out` units. Those units left ownership at the sale
  // movement, which already dropped `quantity_held`, so counting them again
  // double-subtracts — the defect `unavailableFromBooking` exists to prevent.
  const wrong = (b: StockBookingSource): StockUnavailableEntry | null => {
    if (b.status === "complete") return null;
    const quantity = unitsClaimedOnShelves(b);
    if (quantity <= 0) return null;
    return { start: b.dates.start, end: b.dates.end, quantity, kind: "booking" };
  };

  let disagreements = 0;
  for (let seed = 1; seed <= 5_000; seed++) {
    const c = randomCase(seed);
    const right = computeStockAvailability(reduce(c), c.window).quantity_available;
    if (computeStockAvailability(reduce(c, wrong), c.window).quantity_available !== right) {
      disagreements++;
    }
  }
  assert(
    disagreements > 0,
    "the shelf-definition reducer agreed on every case — the corpus no longer exercises the " +
      "sale rule, so every sale assertion in this file is vacuous",
  );
  // REPORTED, never asserted as a floor: pinning a remembered count means tuning
  // the corpus until it reproduces that number, which is fitting rather than
  // testing.
  console.log(`  corpus canary: the shelf-definition reducer is wrong on ${disagreements} of 5,000 cases`);
});

// ── An uncounted product: `quantity_held: null` ─────────────────────────────

Deno.test("availableFrom: null held is UNBOUNDED, and is not 0", () => {
  assertEquals(availableFrom(null, 0), null);
  assertEquals(availableFrom(null, 50), null);
  // The plant that matters: the tempting coercion `held ?? 0` turns an
  // uncounted product into one that refuses everything.
  assertEquals(availableFrom(0, 3), -3);
  assertEquals(availableFrom(10, 3), 7);
});

Deno.test("computeStockAvailability: an uncounted product still sums booked and out-of-service", () => {
  const s = stock(null, [iv(D1, D5, 3, "booking"), iv(D1, D5, 2, "oos")]);
  assertEquals(computeStockAvailability(s, win("2026-06-01", "2026-06-05")), {
    quantity_held: null,
    quantity_owned: null,
    quantity_booked: 3,
    quantity_out_of_service: 2,
    quantity_supplied: 0,
    quantity_available: null,
  });
});

Deno.test("peakStockConsumption: an uncounted product reports its demand peak and never oversells", () => {
  const s = stock(null, [
    iv("2026-06-01T00:00:00.000-05:00", "2026-06-03T23:59:59.999-05:00", 4),
    iv("2026-06-02T00:00:00.000-05:00", "2026-06-05T23:59:59.999-05:00", 5),
    iv("2026-06-10T00:00:00.000-05:00", "2026-06-11T23:59:59.999-05:00", 2, "oos"),
  ]);
  const peak = peakStockConsumption(s);
  assertEquals(peak, {
    quantity_held: null,
    quantity_owned: null,
    quantity_booked: 9,
    quantity_out_of_service: 0,
    quantity_supplied: 0,
    quantity_available: null,
    since: "2026-06-02T00:00:00.000-05:00",
  });
  // The advisory keys on `quantity_available < 0`; a null must never satisfy it.
  assertEquals(peak.quantity_available !== null && peak.quantity_available < 0, false);
});

Deno.test("peakStockConsumption: an empty uncounted projection is a zero peak, not a missing one", () => {
  assertEquals(peakStockConsumption(stock(null, [])), {
    quantity_held: null,
    quantity_owned: null,
    quantity_booked: 0,
    quantity_out_of_service: 0,
    quantity_supplied: 0,
    quantity_available: null,
    since: null,
  });
});

Deno.test("property: nulling quantity_held changes ONLY quantity_available, in both folds, over 5,000 cases", () => {
  // The claim the uncounted ledger rests on: `held` enters the arithmetic as a
  // constant offset and nowhere else, so an uncounted product's booked, OOS and
  // peak instant are exactly a counted twin's. Asserted against the counted
  // fold on the same sources, so a change that let `held` steer WHICH entries
  // count (or which instant is the peak) fails here.
  let peaksWithDemand = 0;
  for (let seed = 1; seed <= 5_000; seed++) {
    const c = randomCase(seed);
    const counted = reduce(c);
    const uncounted = stock(null, counted.unavailable);

    const a = computeStockAvailability(counted, c.window);
    const u = computeStockAvailability(uncounted, c.window);
    assertEquals(u, { ...a, quantity_held: null, quantity_owned: null, quantity_available: null }, `seed ${seed}: window fold`);

    const pa = peakStockConsumption(counted);
    const pu = peakStockConsumption(uncounted);
    assertEquals(pu, { ...pa, quantity_held: null, quantity_owned: null, quantity_available: null }, `seed ${seed}: peak`);
    if (pa.quantity_booked + pa.quantity_out_of_service > 0) peaksWithDemand++;
  }
  // Non-degeneracy: a corpus with no demand would pass the peak half vacuously.
  assert(peaksWithDemand > 0, "no generated case had any demand — the peak half proved nothing");
});

Deno.test("checkoutUnits: what a booking still takes off a shelf — reserved + prepped", () => {
  assertEquals(checkoutUnits({ breakdown: bd({ committed: 2, staged: 1, held: 4, ended: 3 }) }), 3);
  assertEquals(unitsClaimedOnShelves({ breakdown: bd({ committed: 2, staged: 1, held: 4, ended: 3 }) }), 7);
});

Deno.test("availableSetsOf: min of the parent and floor(component ÷ per-set), null when a term has not loaded", () => {
  const term = (n: number | null) => ({ quantity_available: n });
  assertEquals(availableSetsOf(term(10), [{ quantity: 3, availability: term(7) }]), 2);
  assertEquals(availableSetsOf("unbounded", [{ quantity: 2, availability: term(9) }]), 4);
  assertEquals(availableSetsOf(term(null), [{ quantity: 2, availability: term(null) }]), null, "nothing bounded");
  assertEquals(availableSetsOf(term(5), [{ quantity: 1, availability: null }]), null, "a term still loading");
  assertEquals(availableSetsOf(null, []), null);
});

Deno.test("availableSetsOf: reads an order line's TOTAL component quantity through the parent's sets (core#136)", () => {
  const term = (n: number | null) => ({ quantity_available: n });
  // 8 legs under a kit of 2 is 4 per kit: 9 legs free make 2 kits, not floor(9 ÷ 8) = 1.
  assertEquals(availableSetsOf("unbounded", [{ quantity: 8, sets: 2, availability: term(9) }]), 2);
  // × sets first, ÷ quantity once: 9 × 3 ÷ 6 = 4.5 → 4. Dividing first floors early: floor(9 ÷ 6) × 3 = 3.
  assertEquals(availableSetsOf("unbounded", [{ quantity: 6, sets: 3, availability: term(9) }]), 4);
  // A component asking for nothing places no ceiling (it used to divide by 0).
  assertEquals(availableSetsOf(term(6), [{ quantity: 0, sets: 2, availability: term(0) }]), 6);
  assertEquals(availableSetsOf("unbounded", [{ quantity: 0, availability: term(4) }]), null, "nothing bounded");
});

// ── Supply: subrents ─────────────────────────────────────────────────────────
//
// Order 1074: 20 Jiffy Steamers booked 10-19 → 10-24, 10 owned, 10 subrented.

const H_START = "2026-10-18T09:00:00.000-05:00";
const H_END = "2026-10-25T17:00:00.000-05:00";
const B_START = "2026-10-19T08:00:00.000-05:00";
const B_END = "2026-10-24T18:00:00.000-05:00";
const sup = (start: string, end: string, quantity: number): StockSupplyEntry => ({ start, end, quantity, kind: "subrent" });

Deno.test("supply: order 1074 — 10 owned, 20 booked, 10 subrented over the job reads 0, and the peak 0", () => {
  const before = stock(10, [iv(B_START, B_END, 20)]);
  assertEquals(computeStockAvailability(before, win("2026-10-19", "2026-10-24")).quantity_available, -10, "the shortage the PO answers");
  const s = stock(10, [iv(B_START, B_END, 20)], [sup(H_START, H_END, 10)]);
  const a = computeStockAvailability(s, win("2026-10-19", "2026-10-24"));
  assertEquals([a.quantity_owned, a.quantity_supplied, a.quantity_available], [10, 10, 0]);
  assertEquals(peakStockConsumption(s).quantity_available, 0);
});

Deno.test("supply: once RECEIVED the rented units are in held, and owned — not held — is the base", () => {
  // Same answer after receipt: held 20 with 10 rented in, supply still 10.
  const s = stock(20, [iv(B_START, B_END, 20)], [sup(H_START, H_END, 10)], 10);
  const a = computeStockAvailability(s, win("2026-10-19", "2026-10-24"));
  assertEquals([a.quantity_held, a.quantity_owned, a.quantity_available], [20, 10, 0]);
});

Deno.test("supply: a hire ending 10-22 leaves the window −10, and the peak −10 at 10-22 + 1ms", () => {
  const end = "2026-10-22T17:00:00.000-05:00";
  const s = stock(10, [iv(B_START, B_END, 20)], [sup(H_START, end, 10)]);
  assertEquals(computeStockAvailability(s, win("2026-10-19", "2026-10-24")).quantity_supplied, 0);
  assertEquals(computeStockAvailability(s, win("2026-10-19", "2026-10-24")).quantity_available, -10);
  // A window inside the hire still promises the 10.
  assertEquals(computeStockAvailability(s, win("2026-10-19", "2026-10-21")).quantity_available, 0);
  const p = peakStockConsumption(s);
  assertEquals(p.quantity_available, -10);
  assertEquals(p.since, "2026-10-22T17:00:00.001-05:00");
});

Deno.test("supply: two staggered hires — the window takes the MINIMUM, not the sum", () => {
  // 5 over 10-18..10-21 and 5 over 10-20..10-25: never more than 10 at once,
  // and only 5 for the whole of 10-19..10-24.
  const s = stock(10, [iv(B_START, B_END, 20)], [
    sup(H_START, "2026-10-21T17:00:00.000-05:00", 5),
    sup("2026-10-20T09:00:00.000-05:00", H_END, 5),
  ]);
  const a = computeStockAvailability(s, win("2026-10-19", "2026-10-24"));
  assertEquals([a.quantity_supplied, a.quantity_available], [5, -5]);
  assertEquals(peakStockConsumption(s).quantity_available, -5);
});

Deno.test("supply: with no demand, availability is owned + supply over the hire, owned outside it", () => {
  const s = stock(10, [], [sup(H_START, H_END, 10)]);
  assertEquals(computeStockAvailability(s, win("2026-10-19", "2026-10-24")).quantity_available, 20);
  assertEquals(computeStockAvailability(s, win("2026-10-01", "2026-10-30")).quantity_available, 10);
  // Supply alone never makes a peak: consumption − supply ≤ 0 everywhere.
  assertEquals(peakStockConsumption(s), {
    quantity_held: 10,
    quantity_owned: 10,
    quantity_booked: 0,
    quantity_out_of_service: 0,
    quantity_supplied: 0,
    quantity_available: 10,
    since: null,
  });
});

/**
 * An inbound booking carrying its own window (W2 C14: supply is reduced from
 * the purchase's inbound bookings, `supplyFromBooking`). The purchase writes a
 * Subrent's `dates` from its pair's hire, a Buy's from its expected arrival.
 */
const inbound = (
  type: BookingTypeType,
  breakdown: Partial<BookingBreakdown>,
  start: string | null,
  end: string | null,
): StockSupplyBookingSource => ({
  type,
  breakdown: bd(breakdown),
  quantity_ordered: Object.values(breakdown).reduce((n, q) => n + q, 0),
  dates: { start, end },
});

Deno.test("supplyFromBooking: a Subrent supplies over its own window; a booking with no start supplies nothing", () => {
  assertEquals(supplyFromBooking(inbound("rental", { committed: 2 }, H_START, H_END)), sup(H_START, H_END, 2));
  assertEquals(supplyFromBooking(inbound("rental", { committed: 2 }, null, null)), null);
});

Deno.test("supplyFromBooking: a Subrent supplies every unit not yet sent back or settled; [] once none is owed", () => {
  // Ordered 10, nothing received: the plan supplies.
  assertEquals(supplyFromBooking(inbound("rental", { committed: 10 }, H_START, H_END)), sup(H_START, H_END, 10));
  // 6 asked, 3 received and 3 sent back: 3 still to come.
  assertEquals(supplyFromBooking(inbound("rental", { committed: 3, ended: 3 }, H_START, H_END)), sup(H_START, H_END, 3));
  // Received units in hand, open lost / damaged / cleaning / maintenance all still supply (ruling 293).
  assertEquals(
    supplyFromBooking(inbound("rental", { held: 2, lost: 1, damaged: 1, cleaning: 1, maintenance: 1 }, H_START, H_END)),
    sup(H_START, H_END, 6),
  );
  // Liveness and zero are ONE filter: all sent back, or settled, supplies nothing.
  assertEquals(supplyFromBooking(inbound("rental", { ended: 8, lost_unrecovered: 1, damaged_settled: 1 }, H_START, H_END)), null);
  // A `quoted` purchase's plan supplies nothing (its status `creates` nothing); an Ordered one's does.
  assertEquals(supplyFromBooking(inbound("rental", { quoted: 4 }, H_START, H_END)), null);
  assertEquals(supplyFromBooking(inbound("rental", { committed: 4 }, H_START, H_END))?.quantity, 4);
});

Deno.test("supplyFromBooking: a STANDING subrent (end null) is +∞", () => {
  const standing = supplyFromBooking(inbound("rental", { committed: 4 }, H_START, null));
  assertEquals(standing, { start: H_START, end: null, quantity: 4, kind: "subrent" });
  const far = computeStockAvailability(stock(0, [], standing ? [standing] : []), win("2029-01-01", "2029-12-31"));
  assertEquals(far.quantity_supplied, 4);
});

Deno.test("ruling 232: a KEPT subrent supplies what it holds, after its line is lowered or gone", () => {
  // Ordered 5 and received; the line lowered to 2 (or removed), 1 sent back. The
  // booking keeps its custody and its own dates: 4 held units, still owed back.
  assertEquals(supplyFromBooking(inbound("rental", { held: 4, ended: 1 }, H_START, H_END)), sup(H_START, H_END, 4));
});

// ── Supply: inbound from a buy (api-cloudrun#1228) ───────────────────────────
//
// A buy line's unreceived remainder is supply from its pair's delivery_start
// (its expected arrival since C8), open-ended: an overdue delivery keeps
// counting until it is received or short-closed.

const EXPECTED = "2026-10-21T00:00:00.000-05:00";
const inb = (start: string, quantity: number): StockSupplyEntry => ({ start, end: null, quantity, kind: "inbound" });

Deno.test("supplyFromBooking: a Buy is open-ended inbound for its unreceived remainder", () => {
  // Ordered 10, expected EXPECTED: inbound from then on, whatever end the booking states.
  assertEquals(supplyFromBooking(inbound("sale", { committed: 10 }, EXPECTED, null)), inb(EXPECTED, 10));
  // A partial receipt moves units out of inbound (and into held, as owned stock).
  assertEquals(supplyFromBooking(inbound("sale", { committed: 6, held: 4 }, EXPECTED, null)), inb(EXPECTED, 6));
  // A short close of the remainder drops the entry; so does a full receipt.
  assertEquals(supplyFromBooking(inbound("sale", { held: 4 }, EXPECTED, null)), null);
  assertEquals(supplyFromBooking(inbound("sale", { held: 8, ended: 2 }, EXPECTED, null)), null);
  // No expected arrival, nothing to promise from.
  assertEquals(supplyFromBooking(inbound("sale", { committed: 10 }, null, null)), null);
  // A quoted Buy promises nothing.
  assertEquals(supplyFromBooking(inbound("sale", { quoted: 10 }, EXPECTED, null)), null);
});

Deno.test("inbound: an open-ended entry counts in every window from its start on, and never as NaN", () => {
  const s = stock(10, [], [inb(EXPECTED, 5)]);
  const before = computeStockAvailability(s, win("2026-10-18", "2026-10-20"));
  assertEquals([before.quantity_supplied, before.quantity_available], [0, 10]);
  // A window straddling the start cannot promise it for the whole span.
  assertEquals(computeStockAvailability(s, win("2026-10-20", "2026-10-22")).quantity_supplied, 0);
  const after = computeStockAvailability(s, win("2026-10-21", "2026-10-24"));
  assertEquals([after.quantity_supplied, after.quantity_available], [5, 15]);
  // Overdue stays counted: years later the entry is still live.
  const far = computeStockAvailability(s, win("2029-01-01", "2029-12-31"));
  assertEquals([far.quantity_supplied, far.quantity_available], [5, 15]);
  // `Date.parse(null)` is NaN, and NaN would drop the entry silently, not throw.
  for (const a of [before, after, far]) {
    assertEquals(Number.isNaN(a.quantity_supplied), false);
    assertEquals(Number.isNaN(a.quantity_available), false);
  }
});

Deno.test("inbound: a partial receipt leaves held + inbound unchanged", () => {
  const w = win("2026-10-22", "2026-10-24");
  const entries = (b: StockSupplyBookingSource) => {
    const e = supplyFromBooking(b);
    return e ? [e] : [];
  };
  const ordered = stock(10, [iv(B_START, B_END, 15)], entries(inbound("sale", { committed: 10 }, EXPECTED, null)));
  const received = stock(14, [iv(B_START, B_END, 15)], entries(inbound("sale", { committed: 6, held: 4 }, EXPECTED, null)));
  assertEquals(computeStockAvailability(ordered, w).quantity_available, 5);
  assertEquals(computeStockAvailability(received, w).quantity_available, 5);
});

Deno.test("supplyKinds: the engine counts only the kinds asked for; every kind by default", () => {
  const s = stock(10, [iv(B_START, B_END, 20)], [sup(H_START, H_END, 10), inb("2026-10-17T00:00:00.000-05:00", 3)]);
  const w = win("2026-10-19", "2026-10-24");
  assertEquals(computeStockAvailability(s, w).quantity_supplied, 13);
  assertEquals(computeStockAvailability(s, w, {}).quantity_supplied, 13);
  assertEquals(computeStockAvailability(s, w, { supplyKinds: ["subrent"] }).quantity_supplied, 10);
  assertEquals(computeStockAvailability(s, w, { supplyKinds: ["inbound"] }).quantity_supplied, 3);
  assertEquals(computeStockAvailability(s, w, { supplyKinds: [] }).quantity_supplied, 0);
  assertEquals(computeStockAvailability(s, w, { supplyKinds: ["subrent"] }).quantity_available, 0);
  assertEquals(computeStockAvailability(s, w).quantity_available, 3);
});

Deno.test("supplyKinds: per-kind minimums do not add up to the total, which is why there is no per-kind field", () => {
  // Subrent covers 10-19..10-21, inbound arrives 10-22: each kind alone has a
  // gap in 10-19..10-24, so each row reads 0, while together they never drop below 5.
  const s = stock(0, [], [sup("2026-10-18T00:00:00.000-05:00", "2026-10-21T23:59:59.999-05:00", 5), inb("2026-10-22T00:00:00.000-05:00", 5)]);
  const w = win("2026-10-19", "2026-10-24");
  assertEquals(computeStockAvailability(s, w, { supplyKinds: ["subrent"] }).quantity_supplied, 0);
  assertEquals(computeStockAvailability(s, w, { supplyKinds: ["inbound"] }).quantity_supplied, 0);
  assertEquals(computeStockAvailability(s, w).quantity_supplied, 5);
});

Deno.test("inbound: the peak counts it, and an open-ended entry adds no end + 1ms candidate", () => {
  // Inbound arriving mid-booking does not cover the booking's start.
  const late = stock(10, [iv(B_START, B_END, 20)], [inb(EXPECTED, 10)]);
  const p1 = peakStockConsumption(late);
  assertEquals([p1.quantity_supplied, p1.quantity_available, p1.since], [0, -10, B_START]);
  // Inbound before the booking covers it.
  const early = stock(10, [iv(B_START, B_END, 20)], [inb("2026-10-15T00:00:00.000-05:00", 10)]);
  const p2 = peakStockConsumption(early);
  assertEquals([p2.quantity_supplied, p2.quantity_available], [10, 0]);
  // Inbound alone never makes a peak, and no candidate is built from +∞.
  assertEquals(peakStockConsumption(stock(10, [], [inb(EXPECTED, 10)])).quantity_available, 10);
});
