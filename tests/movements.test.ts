/**
 * The movement fold — conservation, reversal, and the cost arithmetic.
 *
 * The cost tests check against an exact BigInt rational reference rather than
 * against the previous implementation, because the previous implementation is
 * what they exist to correct: it derived `average_unit_cost` first and
 * multiplied by it, quantizing the per-unit average before scaling it. See the
 * "divide last" test.
 */
import { isReturnPostingType } from "../src/schemas/mod.ts";
import { assert, assertEquals } from "@std/assert";
import {
  allocationSide,
  applyMovementToLedger,
  applyOutOfServiceReason,
  consumeNewestFirst,
  costOfUnits,
  deriveServiceQuantities,
  heldDelta,
  isReversing,
  movementHeldDelta,
  movementId,
  negateLines,
  parseMovementId,
  replayStartsUncounted,
} from "../src/utils/movements.ts";
import {
  getTransactionMultiplier,
  InventoryLedgerSchema,
  MOVEMENT_CONTRACTS,
  MOVEMENT_KIND_CODES,
  MOVEMENT_KINDS,
  MOVEMENT_TYPES,
} from "../src/schemas/mod.ts";
import type {
  BookingLadderType,
  InventoryLedger,
  MovementContract,
  MovementCustodyType,
  MovementKindCode,
  MovementLineType,
  MovementOwnership,
  MovementTypeType,
} from "../src/schemas/mod.ts";
import { mockTimestamp, tsAt } from "./helpers/timestamp.ts";
import { postByCode } from "./helpers/w1-oracle.ts";

const LOC_A = "testloc1000000000000";
const LOC_B = "testloc2000000000000";
const OOS = "testoos1000000000000";
const BOOKING = "testordr100000000000:testitem10000000000x:9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48";

const at = (uid: string) => ({ collection: "locations" as const, uid });
const atOos = { collection: "out-of-service" as const, uid: OOS };
const atBooking = { collection: "bookings" as const, uid: BOOKING };

/**
 * What a movement of kind `code` carries that its code decides (ruling 222):
 * the id (built from the CODE, never the type), the merged type, and the
 * ownership the fold reads. Spread into a fixture in place of `type`.
 */
/**
 * A movement's identity, plus a ladder-less, booking-less subject: no endpoint
 * is prepped unless a test overrides `ladder` and `uid_booking` after the spread.
 */
const kind = (code: MovementKindCode, subject = "testprod100000000000"): {
  uid: string;
  type: MovementTypeType;
  ownership: MovementOwnership;
  ladder: BookingLadderType | null;
  uid_booking: string | null;
} => ({
  uid: movementId("testsess", code, subject),
  type: MOVEMENT_KINDS[code].type,
  ownership: MOVEMENT_KINDS[code].ownership,
  ladder: null,
  uid_booking: null,
});

const line = (
  quantity: number,
  from: MovementLineType["location"]["from"],
  to: MovementLineType["location"]["to"],
): MovementLineType => ({ quantity, location: { from, to } });

const placements = new Map([
  [LOC_A, { uid_store: "teststore10000000000", store_name: "Main", store_default: true, name: "Shelf A", default: true, max: null }],
  [LOC_B, { uid_store: "teststore10000000000", store_name: "Main", store_default: true, name: "Shelf B", default: false, max: null }],
]);

function ledger(over: Partial<InventoryLedger> = {}): InventoryLedger {
  return {
    uid: "testprod100000000000",
    uid_product: "testprod100000000000",
    type: "rental",
    stock_method: "bulk",
    quantity_held: 0,
    quantity_in_service: 0,
    quantity_rented_in: 0,
    quantity_out_of_service: 0,
    average_unit_cost: 0,
    total_cost_basis_cents: 0,
    out_of_service_breakdown: { cleaning: 0, damaged: 0, maintenance: 0, lost: 0 },
    store_breakdown: [],
    query_by_uid_store: [],
    query_by_uid_location: [],
    created_at: mockTimestamp,
    updated_at: mockTimestamp,
    ...over,
  };
}

// ── Conservation ────────────────────────────────────────────────────

Deno.test("a line entering ownership adds, leaving subtracts, moving does neither", () => {
  assertEquals(heldDelta(line(3, null, at(LOC_A))), 3, "entered ownership");
  assertEquals(heldDelta(line(3, at(LOC_A), null)), -3, "left ownership");
  assertEquals(heldDelta(line(3, at(LOC_A), at(LOC_B))), 0, "moved within ownership");
  assertEquals(heldDelta(line(3, at(LOC_A), atBooking)), 0, "out on a job is still owned");
  assertEquals(heldDelta(line(3, atBooking, atOos)), 0, "damaged is still owned");
});

Deno.test("a movement's held delta is the sum over its lines, with no cross-line term", () => {
  assertEquals(movementHeldDelta([line(2, at(LOC_A), atBooking), line(1, at(LOC_B), atBooking)]), 0);
  assertEquals(movementHeldDelta([line(2, null, at(LOC_A)), line(1, null, at(LOC_B))]), 3);
});

// ── Reversal ────────────────────────────────────────────────────────

Deno.test("negateLines swaps both sides and is its own inverse", () => {
  const lines = [line(2, at(LOC_A), atBooking), line(1, null, at(LOC_B))];
  const back = negateLines(lines);
  assertEquals(back[0].location.from, atBooking);
  assertEquals(back[0].location.to, at(LOC_A));
  assertEquals(back[1].location.from, at(LOC_B));
  assertEquals(back[1].location.to, null);
  assertEquals(negateLines(back), lines, "reversing a reversal is the original");
});

Deno.test("negateLines carries each line's units, and only when the original states them", () => {
  const named: MovementLineType = { quantity: 2, location: { from: null, to: at(LOC_A) }, units: [1001, 1002] };
  const plain = line(1, at(LOC_B), null);
  const back = negateLines([named, plain]);
  assertEquals(back[0].units, [1001, 1002], "the reversal takes back the units the line placed");
  assertEquals("units" in back[1], false, "a unit-less line reverses to a unit-less line");
  assertEquals(negateLines(back), [named, plain], "reversing a reversal is still the original");
});

Deno.test("a reversal exactly cancels the original's held delta", () => {
  const lines = [line(2, null, at(LOC_A)), line(5, at(LOC_B), null)];
  assertEquals(movementHeldDelta(lines) + movementHeldDelta(negateLines(lines)), 0);
});

// ── Allocation direction ────────────────────────────────────────────

Deno.test("allocationSide follows the contract, so the client stays direction-agnostic", () => {
  assertEquals(allocationSide("check_out"), "from", "picked off a shelf");
  assertEquals(allocationSide("check_in"), "to", "put back on a shelf");
  assertEquals(allocationSide("purchase"), "to");
  assertEquals(allocationSide("transfer"), "both");
  assertEquals(allocationSide("stage"), "both", "off a shelf AND onto a staging location (api-cloudrun#1302)");
  assertEquals(allocationSide("rebook_in"), null, "nothing moves: the units stay at the customer");
  // 🔴 These three ARE the place-model change, read through the one function the
  // client uses to decide which side it is picking. A damaged return names a
  // destination shelf exactly as a clean return does; a shelf-discovered loss
  // names the source shelf it is going missing from; and a found unit names the
  // shelf it comes back to. All three were `null` — "no shelf involved" — when
  // `damaged` and `lost` both meant "somewhere out of service".
  assertEquals(allocationSide("mark_damaged"), "to", "booking → shelf, same as check_in");
  assertEquals(allocationSide("mark_lost"), "from", "off a shelf, pending a resolution");
  assertEquals(allocationSide("return_to_service"), "to", "found, and back on a shelf");
  // A flag is in place, but its contract still spells two location ends —
  // "both" here is the contract's shape, not a claim that a flag moves.
  assertEquals(allocationSide("flag"), "both", "one location, named on both ends");
  assertEquals(allocationSide("send_away"), "from", "off a shelf, to the record");
});

// ── Cost: checked against exact rational arithmetic ─────────────────
//
// **This sweep was not a guard until 2026-08-01 (core#48), in two ways**, and
// recording both matters more than the green tick:
//
//   1. Its oracle was `costOfUnits` inlined — same guards, same
//      `(2n·num + den) / (2n·den)`, same clamp — so it could not disagree by
//      construction. The repair applied to `orders.test.ts` was never
//      back-ported to the file it had been copied FROM.
//   2. Its "fail-closed companion" was three hand-picked values, not a sweep
//      asserting a disagreement count.
//
// And the domain had a third hole nothing named: `quantity = rand(held) + 1`
// never exceeds `held`, and at `quantity === held` the draw lands on exactly
// `basisCents`, so **the clamp never executed in 200k draws**. It does now.
//
// The oracle below rounds by the DEFINITION — floor, then compare twice the
// remainder against the denominator — rather than by the implementation's
// `(2n + d) / 2d` identity. Same idiom as `calculateTransactionFeeAmount`'s
// reference in `orders.test.ts`: provably equal, structurally distinct, so a
// change to either arithmetic shows up as a disagreement.

/**
 * Exact reference: the true value of `basis × quantity / held`, half-up, in
 * cents, clamped to the basis.
 *
 * The guards and the clamp ARE the contract, so the oracle keeps them; what it
 * must not share is the arithmetic, and it does not.
 */
function exactCostOfUnits(basisCents: bigint, held: number, quantity: number): bigint {
  if (held <= 0 || quantity <= 0 || basisCents <= 0n) return 0n;
  const num = basisCents * BigInt(quantity);
  const den = BigInt(held);
  const floor = num / den; // non-negative, so truncation IS floor
  const remainder = num % den;
  const exact = 2n * remainder >= den ? floor + 1n : floor;
  return exact > basisCents ? basisCents : exact;
}

/**
 * The predecessor's shape, and the reason `costOfUnits` exists: derive the
 * per-unit average FIRST — quantizing it — then scale by the quantity.
 *
 * `applyMovementToLedger` used to read the stored (already-rounded)
 * `average_unit_cost` and multiply. The error is one of operation order, not
 * precision: a half-cent dropped from the average is multiplied up by every
 * unit drawn.
 */
function averageThenMultiply(basisCents: bigint, held: number, quantity: number): bigint {
  if (held <= 0 || quantity <= 0 || basisCents <= 0n) return 0n;
  const heldBig = BigInt(held);
  const average = (2n * basisCents + heldBig) / (2n * heldBig); // quantized here — the defect
  const drawn = average * BigInt(quantity);
  return drawn > basisCents ? basisCents : drawn;
}

interface CostDraw {
  basisCents: bigint;
  held: number;
  quantity: number;
}

/** Seeded LCG — same generator as `orders.test.ts`, so runs are reproducible. */
function sweepDraws(count: number): CostDraw[] {
  let seed = 12345;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const draws: CostDraw[] = [];
  for (let i = 0; i < count; i++) {
    const held = rand(500) + 1;
    // One draw in eight OVER-draws, so the clamp is exercised. A draw of exactly
    // `held` lands on `basisCents` and slips past it.
    const quantity = rand(8) === 0 ? held + rand(10) + 1 : rand(held) + 1;
    draws.push({ basisCents: BigInt(rand(50_000_00)), held, quantity });
  }
  return draws;
}

const COST_SWEEP = sweepDraws(200_000);

Deno.test("costOfUnits matches exact rational arithmetic over 200k random draws", () => {
  let disagreements = 0;
  let first: string | null = null;
  for (const d of COST_SWEEP) {
    const got = costOfUnits(d.basisCents, d.held, d.quantity);
    const want = exactCostOfUnits(d.basisCents, d.held, d.quantity);
    if (got !== want) {
      disagreements++;
      first ??= `basis=${d.basisCents}c held=${d.held} qty=${d.quantity} → got ${got}, want ${want}`;
    }
  }
  assertEquals(disagreements, 0, first ?? "");
});

Deno.test("…and an average-then-multiply implementation DOES disagree — the sweep can fail", () => {
  // Fail-closed companion, and the reason to trust the test above. Without it an
  // oracle that had drifted into a restatement of the implementation would pass
  // forever and prove nothing — which is precisely what this file shipped until
  // core#48. A guard never seen to fail is not known to be a guard.
  let disagreements = 0;
  for (const d of COST_SWEEP) {
    if (
      averageThenMultiply(d.basisCents, d.held, d.quantity) !==
        exactCostOfUnits(d.basisCents, d.held, d.quantity)
    ) disagreements++;
  }
  assertEquals(
    disagreements > 0,
    true,
    "the average-then-multiply form agreed on all 200k draws — the oracle has stopped discriminating",
  );
  console.log(
    `  average-then-multiply mis-costs ${disagreements} of ${COST_SWEEP.length} draws ` +
      `(1 in ${Math.round(COST_SWEEP.length / disagreements)})`,
  );
});

Deno.test("the cost sweep exercises the over-draw clamp", () => {
  // The hole core#48 did not name: without over-draws the clamp is dead code in
  // the sweep, so a regression that removed it would still pass 200k draws.
  const clamped = COST_SWEEP.filter((d) =>
    d.basisCents > 0n && d.quantity > d.held &&
    exactCostOfUnits(d.basisCents, d.held, d.quantity) === d.basisCents
  );
  assertEquals(clamped.length > 1000, true, `only ${clamped.length} draws reach the clamp`);
});

Deno.test("cost divides LAST — the old average-then-multiply form loses cents", () => {
  // The predecessor computed average_unit_cost = basis / held (quantized) and
  // then multiplied by quantity. This is the shape where that diverges.
  const basisCents = 100_00n; // $100.00
  const held = 3;
  const quantity = 2;

  // Divide last, on exact cents: 10000 × 2 / 3 = 6666.67 → 6667 cents.
  assertEquals(costOfUnits(basisCents, held, quantity), 6667n);

  // Divide first at 2dp: 100.00/3 = 33.33; × 2 = 66.66 — a cent short.
  const averageFirst = Math.round((100 / 3) * 100) / 100 * quantity;
  assertEquals(Math.round(averageFirst * 100), 6666);
});

Deno.test("a decrease never removes more basis than exists", () => {
  // Rounding up on the last units out would otherwise leave a negative residue.
  assertEquals(costOfUnits(10n, 3, 3), 10n);
  assertEquals(costOfUnits(1n, 1, 1), 1n);
});

Deno.test("costOfUnits is zero for degenerate inputs rather than NaN or Infinity", () => {
  assertEquals(costOfUnits(100n, 0, 5), 0n, "nothing held");
  assertEquals(costOfUnits(100n, 5, 0), 0n, "nothing moved");
  assertEquals(costOfUnits(0n, 5, 2), 0n, "no basis");
});

// ── The fold ────────────────────────────────────────────────────────

Deno.test("a purchase adds basis and units, and lands them on the shelf", () => {
  const { ledger: next, costAppliedCents } = applyMovementToLedger(
    ledger(),
    {
      reverses: null,
      service: null,
      ...kind("purchase"),
      custody: null,
      quantity: 10,
      lines: [line(10, null, at(LOC_A))],
      cost: { amount_cents: 400000, unit_cost: 400, unit_costs_cents: [] },
    },
    placements,
    mockTimestamp,
  );
  assertEquals(next.quantity_held, 10);
  assertEquals(next.total_cost_basis_cents, 400000);
  assertEquals(next.average_unit_cost, 400);
  assertEquals(costAppliedCents, 400000);
  assertEquals(next.store_breakdown[0].locations[0].quantity, 10);
  assertEquals(next.store_breakdown[0].quantity, 10);
  assertEquals(next.query_by_uid_location, [LOC_A]);
});

Deno.test("a purchase reports its unit cost as a 4dp RATE, not cent-quantized money", () => {
  // The case the whole suite was blind to until 2026-08-03: every fixture
  // divided evenly, so the applier could switch between the cent form and the
  // 4dp form with nothing going red. 100 units for $6.39 is $0.0639/unit, and
  // reporting $0.06 is a 6% error on a figure that is only ever displayed.
  const { ledger: next, unitCost, costAppliedCents } = applyMovementToLedger(
    ledger(),
    {
      reverses: null,
      service: null,
      ...kind("purchase"),
      custody: null,
      quantity: 100,
      lines: [line(100, null, at(LOC_A))],
      cost: { amount_cents: 639, unit_cost: 0, unit_costs_cents: [] },
    },
    placements,
    mockTimestamp,
  );
  assertEquals(unitCost, 0.0639);
  assertEquals(next.average_unit_cost, 0.0639);
  // The BASIS is money and stays at the cent — the rate got finer, the money
  // did not move.
  assertEquals(costAppliedCents, 639);
  assertEquals(next.total_cost_basis_cents, 639);
  assertEquals(next.quantity_held, 100);
});

Deno.test("a cost-bearing decrease reports its unit cost at 4dp too", () => {
  // The out-leg reads the weighted-average share, so it has the same rounding
  // decision and must make it the same way.
  const start = ledger({ quantity_held: 100, total_cost_basis_cents: 639, average_unit_cost: 0.0639 });
  const { ledger: next, unitCost } = applyMovementToLedger(
    start,
    {
      reverses: null,
      service: null,
      ...kind("sale"),
      custody: null,
      quantity: 30,
      lines: [line(30, at(LOC_A), null)],
      cost: { amount_cents: 0, unit_cost: 0, unit_costs_cents: [] },
    },
    placements,
    mockTimestamp,
  );
  // 639 cents × 30 / 100 = 191.7 → 192 cents out; 192 / 30 = $0.064 per unit.
  assertEquals(unitCost, 0.064);
  assertEquals(next.quantity_held, 70);
  // Basis still money: $6.39 − $1.92.
  assertEquals(next.total_cost_basis_cents, 447);
  // And the ledger's average follows the same rule: 447 / 70 = $0.0639.
  assertEquals(next.average_unit_cost, 0.0639);
});

Deno.test("a placement stamps the store's and the location's identity, on create AND on refresh", () => {
  // `allocateBookingToStores` sorts on store.default, store.name and
  // location.default, so a fold that left them at ""/false would silently cost
  // the allocator its default-store-first and default-location-first ordering —
  // and the ledger is the only place those flags are denormalized.
  const { ledger: created } = applyMovementToLedger(
    ledger(),
    { reverses: null, service: null, ...kind("purchase"), custody: null, quantity: 4, lines: [line(4, null, at(LOC_A))], cost: { amount_cents: 0, unit_cost: 0, unit_costs_cents: [] } },
    placements,
    mockTimestamp,
  );
  const store = created.store_breakdown[0];
  assertEquals(store.name, "Main", "a store new to the ledger carries its real name");
  assertEquals(store.default, true, "…and its real default flag");
  assertEquals(store.locations[0].name, "Shelf A");
  assertEquals(store.locations[0].default, true);

  // A ledger carrying a stale store name and a cleared default self-heals on the
  // next movement rather than needing a rename cascade of its own.
  const stale = ledger({
    quantity_held: 4,
    store_breakdown: [{
      uid_store: "teststore10000000000",
      name: "",
      default: false,
      crms_stock_level_id: null,
      quantity: 4,
      locations: [{ uid_location: LOC_A, name: "", default: false, max: null, quantity: 4, quantity_staged: 0 }],
    }],
  });
  const { ledger: healed } = applyMovementToLedger(
    stale,
    { reverses: null, service: null, ...kind("transfer"), custody: null, quantity: 1, lines: [line(1, at(LOC_A), at(LOC_B))], cost: null },
    placements,
    mockTimestamp,
  );
  assertEquals(healed.store_breakdown[0].name, "Main");
  assertEquals(healed.store_breakdown[0].default, true);
  assertEquals(healed.store_breakdown[0].locations[0].name, "Shelf A");
  assertEquals(healed.store_breakdown[0].locations[0].default, true);
});

Deno.test("a sale removes the weighted-average share, not the caller's number", () => {
  // The caller's `amount` here is revenue-shaped ($900 for 2 units bought at
  // $400). Trusting it is what let the basis drift from the quantity.
  const start = ledger({ quantity_held: 10, total_cost_basis_cents: 400000, average_unit_cost: 400 });
  const { ledger: next, costAppliedCents } = applyMovementToLedger(
    start,
    {
      reverses: null,
      service: null,
      ...kind("sale"),
      custody: null,
      quantity: 2,
      lines: [line(2, at(LOC_A), null)],
      cost: { amount_cents: 90000, unit_cost: 450, unit_costs_cents: [] },
    },
    placements,
    mockTimestamp,
  );
  assertEquals(next.quantity_held, 8);
  assertEquals(next.total_cost_basis_cents, 320000, "2 × $400 of basis left, not $900");
  assertEquals(costAppliedCents, -80000);
  assertEquals(next.average_unit_cost, 400);
});

// ── The cost-only shape: inert in the fold, and unwritable (core#75) ─
//
// The depreciation roadmap note in `schemas/transaction.ts` used to claim the
// movement shape for a cost-only event already existed — `lines: []` beside a
// `cost`. It does not, for two INDEPENDENT reasons, and each of these two tests
// pins one. Whoever teaches the system depreciation has to repeal both in one
// change, and repealing either alone leaves the other silently in force:
// relaxing the contract without extending the fold writes a document that moves
// no money, and extending the fold without the contract writes nothing at all.

Deno.test("a cost-only fold is inert: `lines: []` beside a cost moves no basis", () => {
  // ⚠️ This object is deliberately NOT a legal document — `MovementSchema`
  // rejects `lines: []` on every cost-bearing type (the companion test below is
  // why). It is called directly because inertness is a property of the fold,
  // which is pure, and holds regardless of what can currently reach it.
  const start = ledger({ quantity_held: 100, quantity_in_service: 100 });
  const cost = { amount_cents: 50000, unit_cost: 0, unit_costs_cents: [] };

  const { ledger: inert, costAppliedCents: none } = applyMovementToLedger(
    start,
    { reverses: null, service: null, ...kind("purchase"), custody: null, quantity: 0, lines: [], cost },
    placements,
    mockTimestamp,
  );
  assertEquals(movementHeldDelta([]), 0, "no lines, no delta");
  assertEquals(inert.total_cost_basis_cents, 0, "delta === 0 falls through both cost branches");
  assertEquals(none, 0, "nothing was applied, so nothing is there for a reversal to restore");
  assertEquals(inert.quantity_held, 100);

  // Fail-closed companion: the SAME ledger and the SAME cost DO move the basis
  // the moment one line carries units, so the zeros above are the `delta === 0`
  // fall-through and not a fixture that could never have moved anything.
  const { ledger: moved, costAppliedCents: applied } = applyMovementToLedger(
    start,
    { reverses: null, service: null, ...kind("purchase"), custody: null, quantity: 10, lines: [line(10, null, at(LOC_A))], cost },
    placements,
    mockTimestamp,
  );
  assertEquals(moved.total_cost_basis_cents, 50000);
  assertEquals(applied, 50000);
  assertEquals(moved.quantity_held, 110);
});

Deno.test("no contract pairs `places: null` with a required cost — the fold could not fold it", () => {
  // `places: null` ⇒ lines must be empty, so this pairing IS the cost-only
  // shape, expressed in the one table that decides what a document may carry.
  const costOnly = (c: MovementContract) => c.places === null && c.cost === "required";

  // A returned Buy's Xero postings are the one exception (ruling 282), and by an
  // arm of their own: the fold returns the ledger untouched (`tests/buy-returns.test.ts`).
  for (const type of MOVEMENT_TYPES) {
    assertEquals(
      costOnly(MOVEMENT_CONTRACTS[type]),
      isReturnPostingType(type),
      `${type} would be a cost-only movement, and the fold above ignores those`,
    );
  }

  // Self-verifying: the loop only ever reports the ABSENCE of a member, which a
  // predicate that can never return true reports just as cleanly. Plant the
  // depreciation-shaped contract this exists to catch and assert it is caught.
  assertEquals(
    costOnly({
      undoes: null,
      ladders: [],
      source_item: "forbidden",
      custody: "forbidden",
      cost: "required",
      places: null,
      booking: "forbidden",
      service: "forbidden",
      units: "allowed",
      uncounted: "refused",
    }),
    true,
    "a planted cost-only contract must be caught",
  );
});

Deno.test("a transfer leaves the basis exactly where it was (#286 defect 1)", () => {
  const start = ledger({ quantity_held: 4, total_cost_basis_cents: 160000, average_unit_cost: 400 });
  const { ledger: next, costAppliedCents } = applyMovementToLedger(
    start,
    { reverses: null, service: null, ...kind("transfer"), custody: null, quantity: 4, lines: [line(4, at(LOC_A), at(LOC_B))], cost: null },
    placements,
    mockTimestamp,
  );
  assertEquals(next.total_cost_basis_cents, 160000);
  assertEquals(next.average_unit_cost, 400);
  assertEquals(costAppliedCents, 0);
  assertEquals(next.quantity_held, 4);
});

/** A ledger holding `n` units on Shelf A — the physically coherent starting state. */
function ledgerAtShelfA(n: number, over: Partial<InventoryLedger> = {}): InventoryLedger {
  return ledger({
    quantity_held: n,
    quantity_in_service: n,
    store_breakdown: [{
      uid_store: "teststore10000000000",
      name: "Main",
      default: true,
      crms_stock_level_id: null,
      quantity: n,
      locations: [{ uid_location: LOC_A, name: "Shelf A", default: true, max: null, quantity: n, quantity_staged: 0 }],
    }],
    ...over,
  });
}

Deno.test("a full-quantity transfer through held=0 preserves the basis (#286 defect 2)", () => {
  // Zeroing on held===0 permanently destroyed the basis. A placement-only
  // movement cannot reach the zeroing branch at all now.
  const start = ledgerAtShelfA(4, { total_cost_basis_cents: 160000, average_unit_cost: 400 });
  const { ledger: mid } = applyMovementToLedger(
    start,
    { reverses: null, service: null, ...kind("transfer"), custody: null, quantity: 4, lines: [line(4, at(LOC_A), at(LOC_B))], cost: null },
    placements,
    mockTimestamp,
  );
  assertEquals(mid.total_cost_basis_cents, 160000);
  assertEquals(mid.store_breakdown[0].locations.find((l) => l.uid_location === LOC_A)?.quantity, 0);
  assertEquals(mid.store_breakdown[0].locations.find((l) => l.uid_location === LOC_B)?.quantity, 4);
});

Deno.test("selling the last unit zeroes both basis and average", () => {
  const start = ledger({ quantity_held: 1, total_cost_basis_cents: 40000, average_unit_cost: 400 });
  const { ledger: next } = applyMovementToLedger(
    start,
    {
      reverses: null,
      service: null,
      ...kind("sale"),
      custody: null,
      quantity: 1,
      lines: [line(1, at(LOC_A), null)],
      cost: { amount_cents: 0, unit_cost: 0, unit_costs_cents: [] },
    },
    placements,
    mockTimestamp,
  );
  assertEquals(next.quantity_held, 0);
  assertEquals(next.total_cost_basis_cents, 0, "a residue would corrupt the next purchase's average");
  assertEquals(next.average_unit_cost, 0);
});

Deno.test("the fold never mutates its input ledger", () => {
  const start = ledger({ quantity_held: 10, total_cost_basis_cents: 400000, average_unit_cost: 400 });
  const snapshot = JSON.stringify(start);
  applyMovementToLedger(
    start,
    {
      reverses: null,
      service: null,
      ...kind("sale"),
      custody: null,
      quantity: 2,
      lines: [line(2, at(LOC_A), null)],
      cost: { amount_cents: 90000, unit_cost: 450, unit_costs_cents: [] },
    },
    placements,
    mockTimestamp,
  );
  assertEquals(JSON.stringify(start), snapshot);
});

Deno.test("a movement into a never-held store creates the entry (#294)", () => {
  // The predecessor used `.find(...)!` and threw a raw TypeError mid-transaction.
  const { ledger: next } = applyMovementToLedger(
    ledger(),
    {
      reverses: null,
      service: null,
      ...kind("purchase"),
      custody: null,
      quantity: 5,
      lines: [line(5, null, at(LOC_B))],
      cost: { amount_cents: 50000, unit_cost: 100, unit_costs_cents: [] },
    },
    placements,
    mockTimestamp,
  );
  assertEquals(next.store_breakdown.length, 1);
  assertEquals(next.store_breakdown[0].locations[0].uid_location, LOC_B);
});

Deno.test("two lines naming the same location sum rather than collide (#287)", () => {
  const { ledger: next } = applyMovementToLedger(
    ledger(),
    {
      reverses: null,
      service: null,
      ...kind("purchase"),
      custody: null,
      quantity: 5,
      lines: [line(3, null, at(LOC_A)), line(2, null, at(LOC_A))],
      cost: { amount_cents: 50000, unit_cost: 100, unit_costs_cents: [] },
    },
    placements,
    mockTimestamp,
  );
  assertEquals(next.store_breakdown[0].locations.length, 1);
  assertEquals(next.store_breakdown[0].locations[0].quantity, 5);
});

/**
 * The pre-axis call shape — `(ledger, lines, custody, reason)` — for the tests
 * written against it, which all describe movements with NO `service` axis.
 * Every one of them must still hold: the corpus is full of such movements.
 */
function legacyDerive(
  l: InventoryLedger,
  lines: MovementLineType[],
  custody: MovementCustodyType | null,
  reason: keyof InventoryLedger["out_of_service_breakdown"] | null,
) {
  return deriveServiceQuantities(l, { lines, custody, service: null }, reason);
}

// ── The three formerly-vestigial fields ─────────────────────────────

Deno.test("units at an OOS record leave service without leaving ownership", () => {
  const start = ledger({ quantity_held: 10, quantity_in_service: 10 });
  const derived = legacyDerive(start, [line(3, atBooking, atOos)], null, "lost");
  assertEquals(derived.quantity_out_of_service, 3);
  assertEquals(derived.out_of_service_breakdown.lost, 3, "the breakdown IS the source");
  assertEquals(derived.quantity_in_service, 7);
});

Deno.test("returning to service restores the in-service count", () => {
  // ⚠️ The fixture now has to be CONSISTENT: a ledger holding 3 out of
  // service with an empty breakdown is an impossible state under one source of
  // truth, and used to be the exact drift this fix removes.
  const start = ledger({
    quantity_held: 10,
    quantity_in_service: 7,
    quantity_out_of_service: 3,
    out_of_service_breakdown: { cleaning: 0, damaged: 0, maintenance: 0, lost: 3 },
  });
  const derived = legacyDerive(start, [line(3, atOos, at(LOC_A))], null, "lost");
  assertEquals(derived.quantity_out_of_service, 0);
  assertEquals(derived.out_of_service_breakdown.lost, 0);
  assertEquals(derived.quantity_in_service, 10);
});

// ── The in-place term: `damaged` is a STATE, not a place ────────────

Deno.test("a damaged unit leaves service WITHOUT leaving its shelf", () => {
  // The whole point of the state/place split. The line is `bookings → locations`
  // — identical to a clean `check_in` — so the placement term sees nothing, and
  // reading placement alone would report a broken unit as fully in service.
  const start = ledger({ quantity_held: 10, quantity_in_service: 10 });
  const derived = legacyDerive(
    start,
    [line(3, atBooking, at(LOC_A))],
    { from: "held", to: "damaged" },
    "damaged",
  );
  assertEquals(derived.quantity_out_of_service, 3);
  assertEquals(derived.out_of_service_breakdown.damaged, 3);
  assertEquals(derived.quantity_in_service, 7);
});

Deno.test("a clean return moves nothing out of service", () => {
  // The discriminator is the custody key alone: same type of line, same places,
  // same quantity as the damaged case above. Without this the previous test
  // passes against an implementation that counts every `bookings → locations`
  // line.
  const start = ledger({ quantity_held: 10, quantity_in_service: 10 });
  const derived = legacyDerive(
    start,
    [line(3, atBooking, at(LOC_A))],
    { from: "held", to: "ended" },
    null,
  );
  assertEquals(derived.quantity_out_of_service, 0);
  assertEquals(derived.quantity_in_service, 10);
});

Deno.test("the placement and in-place terms cannot double-count", () => {
  // Disjoint by construction rather than by a guard: `placeKindsForCustodyKey(l, "damaged")`
  // is `["locations"]`, so a movement carrying `custody.to === "damaged"` cannot
  // also name an out-of-service place on that side — rule 3 of the balance
  // checker refuses it. This asserts the arithmetic consequence: a lost unit is
  // counted once by placement and a damaged unit once by state, never both.
  const start = ledger({ quantity_held: 10, quantity_in_service: 10 });
  const lost = legacyDerive(start, [line(2, atBooking, atOos)], {
    from: "held",
    to: "lost",
  }, "lost");
  assertEquals(lost.quantity_out_of_service, 2, "placement term only");

  const damaged = legacyDerive(start, [line(2, atBooking, at(LOC_A))], {
    from: "held",
    to: "damaged",
  }, "damaged");
  assertEquals(damaged.quantity_out_of_service, 2, "state term only");
});

Deno.test("a LEGACY mark_damaged row is counted once, not twice", () => {
  // 🔴 The regression this guard exists for, and it is about STORED data rather
  // than about anything a writer can emit now. Measured 2026-09-19: all 4
  // `mark_damaged` movements in prod and all 4 in dev carry `bookings →
  // out-of-service` AND `custody.to === "damaged"` — legal under the old model,
  // and satisfying BOTH terms under this one. Rule 3 refuses this shape going
  // forward, but rule 3 only ever ran at write time, so it cannot speak for a
  // row already in the corpus.
  //
  // Without the guard this returns 8 on a 4-unit movement, and the two audit
  // scripts that replay the whole journal would report every one of those
  // products as twice as broken as it is.
  const start = ledger({ quantity_held: 10, quantity_in_service: 10 });
  const legacy = legacyDerive(start, [line(4, atBooking, atOos)], {
    from: "held",
    to: "damaged",
  }, "damaged");
  assertEquals(legacy.quantity_out_of_service, 4, "counted by placement, once");
  assertEquals(legacy.quantity_in_service, 6);
});

// ── The `service` axis: a STATE on a shelf, a PLACE at the record ──

/** A ledger holding 10 units on Shelf A, optionally some flagged there. */
function shelved(flagged: Partial<InventoryLedger["out_of_service_breakdown"]> = {}): InventoryLedger {
  const breakdown = { cleaning: 0, damaged: 0, maintenance: 0, lost: 0, ...flagged };
  const oos = Object.values(breakdown).reduce((a, b) => a + b, 0);
  return ledger({
    quantity_held: 10,
    quantity_in_service: 10 - oos,
    quantity_out_of_service: oos,
    out_of_service_breakdown: breakdown,
    store_breakdown: [{
      uid_store: "teststore10000000000",
      name: "Main",
      default: true,
      crms_stock_level_id: null,
      quantity: 10,
      locations: [{
        uid_location: LOC_A,
        name: "Shelf A",
        default: true,
        max: null,
        quantity: 10,
        quantity_staged: 0,
        ...(oos > 0 ? { quantity_out_of_service: oos } : {}),
      }],
    }],
  });
}

function fold(
  start: InventoryLedger,
  type: "flag" | "send_away" | "return_to_service" | "write_off",
  lines: MovementLineType[],
  service: { from: "cleaning" | "damaged" | "maintenance" | "lost" | null; to: "cleaning" | "damaged" | "maintenance" | "lost" | null },
) {
  return applyMovementToLedger(
    start,
    {
      ...kind(type),
      quantity: lines.reduce((sum, l) => sum + l.quantity, 0),
      lines,
      cost: type === "write_off" ? { amount_cents: 0, unit_cost: 0, unit_costs_cents: [] } : null,
      custody: null,
      reverses: null,
      service,
    },
    placements,
    mockTimestamp,
  );
}

function shelf(l: InventoryLedger, uid: string) {
  return l.store_breakdown.flatMap((s) => s.locations).find((x) => x.uid_location === uid);
}

Deno.test("a flag puts units out of service on the shelf they are on", () => {
  const { ledger: next, oosUnattributedDelta } = fold(
    shelved(),
    "flag",
    [line(3, at(LOC_A), at(LOC_A))],
    { from: null, to: "cleaning" },
  );
  assertEquals(next.out_of_service_breakdown.cleaning, 3);
  assertEquals(next.quantity_out_of_service, 3);
  assertEquals(next.quantity_in_service, 7);
  assertEquals(next.quantity_held, 10, "nothing left ownership");
  assertEquals(shelf(next, LOC_A)?.quantity, 10, "nothing left the shelf");
  assertEquals(shelf(next, LOC_A)?.quantity_out_of_service, 3);
  assertEquals(oosUnattributedDelta, 0);
});

Deno.test("a flag that moves lands its flag at the DESTINATION", () => {
  // R1: the operator may move flagged units in the same movement.
  const { ledger: next } = fold(
    shelved(),
    "flag",
    [line(2, at(LOC_A), at(LOC_B))],
    { from: null, to: "damaged" },
  );
  assertEquals(shelf(next, LOC_A)?.quantity, 8);
  assertEquals(shelf(next, LOC_A)?.quantity_out_of_service, undefined, "an unflagged source is untouched");
  assertEquals(shelf(next, LOC_B)?.quantity, 2);
  assertEquals(shelf(next, LOC_B)?.quantity_out_of_service, 2);
  assertEquals(next.out_of_service_breakdown.damaged, 2);
});

Deno.test("a reclassification moves the bucket and leaves the shelf count alone", () => {
  const { ledger: next } = fold(
    shelved({ damaged: 3 }),
    "flag",
    [line(3, at(LOC_A), at(LOC_A))],
    { from: "damaged", to: "cleaning" },
  );
  assertEquals(next.out_of_service_breakdown.damaged, 0);
  assertEquals(next.out_of_service_breakdown.cleaning, 3);
  assertEquals(next.quantity_out_of_service, 3);
  assertEquals(shelf(next, LOC_A)?.quantity_out_of_service, 3);
});

Deno.test("clearing a flag puts units back in service where they stand", () => {
  const { ledger: next } = fold(
    shelved({ maintenance: 3 }),
    "flag",
    [line(3, at(LOC_A), at(LOC_A))],
    { from: "maintenance", to: null },
  );
  assertEquals(next.quantity_out_of_service, 0);
  assertEquals(next.quantity_in_service, 10);
  assertEquals(shelf(next, LOC_A)?.quantity_out_of_service, 0);
});

Deno.test("sending a flagged unit away moves it from the shelf count to the record, bucket unchanged", () => {
  // `{damaged → damaged}`: the flag comes off the shelf, placement goes on at
  // the record. The ledger still counts it damaged — it is, at a vendor.
  const { ledger: next } = fold(
    shelved({ damaged: 3 }),
    "send_away",
    [line(2, at(LOC_A), atOos)],
    { from: "damaged", to: "damaged" },
  );
  assertEquals(next.out_of_service_breakdown.damaged, 3, "net zero on the bucket");
  assertEquals(shelf(next, LOC_A)?.quantity, 8, "two units left the shelf");
  assertEquals(shelf(next, LOC_A)?.quantity_out_of_service, 1, "one flagged unit is still here");
  assertEquals(next.quantity_held, 10, "a vendor trip is still owned");
});

Deno.test("a shelf loss is a send_away to lost", () => {
  const { ledger: next } = fold(shelved(), "send_away", [line(1, at(LOC_A), atOos)], { from: null, to: "lost" });
  assertEquals(next.out_of_service_breakdown.lost, 1);
  assertEquals(shelf(next, LOC_A)?.quantity, 9);
  assertEquals(shelf(next, LOC_A)?.quantity_out_of_service, undefined);
});

Deno.test("writing off a FLAGGED unit from its shelf relieves the bucket and the shelf count", () => {
  // 🔴 The latent defect this axis closes: before it, a shelf write-off had no
  // custody and no out-of-service endpoint, so the `damaged` bucket never came
  // back down while `quantity_held` fell.
  const { ledger: next } = fold(
    shelved({ damaged: 2 }),
    "write_off",
    [line(2, at(LOC_A), null)],
    { from: "damaged", to: null },
  );
  assertEquals(next.quantity_held, 8);
  assertEquals(next.out_of_service_breakdown.damaged, 0);
  assertEquals(next.quantity_out_of_service, 0);
  assertEquals(next.quantity_in_service, 8);
  assertEquals(shelf(next, LOC_A)?.quantity_out_of_service, 0);
});

Deno.test("with an axis, the record endpoint reads the AXIS, not the caller's reason", () => {
  const start = ledger({
    quantity_held: 10,
    quantity_in_service: 8,
    quantity_out_of_service: 2,
    out_of_service_breakdown: { cleaning: 2, damaged: 0, maintenance: 0, lost: 0 },
  });
  const derived = deriveServiceQuantities(
    start,
    { lines: [line(2, atOos, at(LOC_A))], custody: null, service: { from: "cleaning", to: null } },
    "lost",
  );
  assertEquals(derived.out_of_service_breakdown.cleaning, 0);
  assertEquals(derived.out_of_service_breakdown.lost, 0);
});

Deno.test("in_service and out_of_service always partition held", () => {
  // Before the journal, in_service moved in lockstep with held so it always
  // EQUALLED it, and out_of_service was written once as zero and never moved —
  // the ledger reported every product as 100% in service.
  //
  // ⚠️ The fixture moved with the model: this was `bookings → out-of-service`
  // with no custody, which is now an illegal `mark_damaged` line AND would
  // report zero out of service. A damaged return goes to the SHELF and carries
  // its state on the custody axis — that is the whole change.
  const { ledger: next } = applyMovementToLedger(
    ledger({ quantity_held: 10, quantity_in_service: 10 }),
    {
      reverses: null,
      service: null,
      ...kind("mark_damaged"),
      custody: { from: "held", to: "damaged" },
      quantity: 4,
      lines: [line(4, atBooking, at(LOC_A))],
      cost: null,
    },
    placements,
    mockTimestamp,
    // ⚠️ The reason is REQUIRED for the units to land anywhere. Without it the
    // breakdown has no bucket, the derived scalar does not move, and the fold
    // reports `oosUnattributedDelta` — which is what the writer refuses on.
    "damaged",
  );
  assertEquals(next.quantity_held, 10, "damaged units are still owned");
  assertEquals(next.quantity_out_of_service, 4);
  assertEquals(next.quantity_in_service, 6);
  assertEquals(
    next.quantity_in_service,
    next.quantity_held === null ? null : next.quantity_held - next.quantity_out_of_service,
  );
});

Deno.test("a write-off removes ownership and clears the out-of-service count", () => {
  const { ledger: next } = applyMovementToLedger(
    ledger({ quantity_held: 10, quantity_in_service: 6, quantity_out_of_service: 4, total_cost_basis_cents: 400000 }),
    {
      reverses: null,
      service: null,
      ...kind("write_off"),
      custody: null,
      quantity: 4,
      lines: [line(4, atOos, null)],
      cost: { amount_cents: 0, unit_cost: 0, unit_costs_cents: [] },
    },
    placements,
    mockTimestamp,
  );
  assertEquals(next.quantity_held, 6);
  assertEquals(next.quantity_out_of_service, 0);
  assertEquals(next.quantity_in_service, 6);
  assertEquals(next.total_cost_basis_cents, 240000, "4 units of basis written off at $400");
});

Deno.test("applyOutOfServiceReason clamps at zero and leaves other reasons alone", () => {
  const start = { cleaning: 0, damaged: 2, maintenance: 0, lost: 0 };
  assertEquals(applyOutOfServiceReason(start, "damaged", 3).damaged, 5);
  assertEquals(applyOutOfServiceReason(start, "damaged", -5).damaged, 0);
  assertEquals(applyOutOfServiceReason(start, "lost", 1), {
    cleaning: 0,
    damaged: 2,
    maintenance: 0,
    lost: 1,
  });
});

// ── A reversal reverses EXACTLY (api-cloudrun#1069) ──────────────────

/**
 * The prod history of Metro Rack - 3 Tier `mQNwG1fQQsfITtpaefE4`, verbatim.
 *
 * ⭐ It is a fixture rather than a scenario because the owner stated the answer
 * for it: *"a reversal should reverse exactly, yes i misentered the transaction
 * info twice"* — #2292 and #2294 are one purchase keyed twice, #2293 and #2296
 * are their corrections, and **the correct basis is $149.96**: the `find` of 2
 * at $0.00 plus the one real purchase.
 *
 * ⚠️ Before this fix the journal replayed to $224.94 and the stored ledger held
 * $299.92 — two different wrong numbers, differing only in how many reversals
 * each had folded.
 */
Deno.test("a reversal of a purchase relieves EXACTLY what it added (api-cloudrun#1069)", () => {
  const cost = (cents: number) => ({ amount_cents: cents, unit_cost: 0, unit_costs_cents: [] });
  const journal = [
    // #2291 find +2 @ $0.00
    { reverses: null, service: null, ...kind("find"), custody: null, quantity: 2, lines: [line(2, null, at(LOC_A))], cost: cost(0) },
    // #2297 purchase +1 @ $149.96
    { reverses: null, service: null, ...kind("purchase"), custody: null, quantity: 1, lines: [line(1, null, at(LOC_A))], cost: cost(14996) },
    // #2292 purchase +2 @ $149.96  — the mis-key
    { reverses: null, service: null, ...kind("purchase"), custody: null, quantity: 2, lines: [line(2, null, at(LOC_A))], cost: cost(14996) },
    // #2294 purchase +1 @ $149.96  — the mis-key again
    { reverses: null, service: null, ...kind("purchase"), custody: null, quantity: 1, lines: [line(1, null, at(LOC_A))], cost: cost(14996) },
    // #2293 reverses #2292
    { reverses: "m2292", service: null, ...kind("purchase"), custody: null, quantity: 2, lines: [line(2, at(LOC_A), null)], cost: cost(-14996) },
    // #2296 reverses #2294
    { reverses: "m2294", service: null, ...kind("purchase"), custody: null, quantity: 1, lines: [line(1, at(LOC_A), null)], cost: cost(-14996) },
  ];

  let folded = ledger();
  for (const m of journal) folded = applyMovementToLedger(folded, m, placements, mockTimestamp).ledger;

  assertEquals(folded.quantity_held, 3, "quantities were never the defect");
  assertEquals(
    folded.total_cost_basis_cents,
    14996,
    "the find at $0.00 plus the one real purchase — NOT the $224.94 a weighted-average relief left",
  );
});

Deno.test("reversing an increase is exact even when an unrelated purchase intervenes", () => {
  // 🔴 This is what a weighted-average relief cannot do, and it is the whole
  // point: the relief must not depend on a purchase that has nothing to do with
  // the movement being undone.
  const cost = (cents: number) => ({ amount_cents: cents, unit_cost: 0, unit_costs_cents: [] });
  let folded = ledger();
  for (
    const m of [
      { reverses: null, service: null, ...kind("purchase"), custody: null, quantity: 1, lines: [line(1, null, at(LOC_A))], cost: cost(10000) },
      { reverses: null, service: null, ...kind("purchase"), custody: null, quantity: 9, lines: [line(9, null, at(LOC_A))], cost: cost(900) },
      { reverses: "m1", service: null, ...kind("purchase"), custody: null, quantity: 1, lines: [line(1, at(LOC_A), null)], cost: cost(-10000) },
    ]
  ) folded = applyMovementToLedger(folded, m, placements, mockTimestamp).ledger;

  assertEquals(folded.quantity_held, 9);
  // A weighted-average share of $109.00 over 10 units is $10.90 — which would
  // leave $98.10 standing for nine units that cost $9.00.
  assertEquals(folded.total_cost_basis_cents, 900);
});

Deno.test("⚠️ reversing a DECREASE was already exact, and is unchanged (#1159)", () => {
  // The `delta > 0` branch has always added `cost.amount_cents` directly, and
  // `reverseTransaction` negates the amount the applier STORED. So #1159's
  // positive $1.23 on an `adjustment_decrease` restores exactly what #1158
  // relieved — it is not an operator compensating for the defect above.
  const start = ledger({ quantity_held: 1, total_cost_basis_cents: 0, average_unit_cost: 0 });
  const { ledger: next, basisUnderflowCents } = applyMovementToLedger(
    start,
    {
      reverses: "m1158",
      service: null,
      ...kind("adjustment_decrease"),
      custody: null,
      quantity: 1,
      lines: [line(1, null, at(LOC_A))],
      cost: { amount_cents: 123, unit_cost: 0, unit_costs_cents: [] },
    },
    placements,
    mockTimestamp,
  );
  assertEquals(next.total_cost_basis_cents, 123);
  assertEquals(basisUnderflowCents, 0);
});

Deno.test("🔴 a reversal relieving more basis than exists REPORTS the shortfall", () => {
  // It is neither thrown nor clamped: a clamp makes the reversal inexact again,
  // and a throw would abort the corpus-wide replay scans mid-run.
  const start = ledger({ quantity_held: 2, total_cost_basis_cents: 5000, average_unit_cost: 2500 });
  const { ledger: next, costAppliedCents, basisUnderflowCents } = applyMovementToLedger(
    start,
    {
      reverses: "mX",
      service: null,
      ...kind("purchase"),
      custody: null,
      quantity: 1,
      lines: [line(1, at(LOC_A), null)],
      cost: { amount_cents: -8000, unit_cost: 0, unit_costs_cents: [] },
    },
    placements,
    mockTimestamp,
  );
  assertEquals(basisUnderflowCents, 3000);
  assertEquals(costAppliedCents, -8000, "the relief stays EXACT — the shortfall is reported, not absorbed");
  assertEquals(next.total_cost_basis_cents, -3000);
});

Deno.test("a non-reversal decrease still relieves the weighted-average share", () => {
  // The rule this fix must NOT widen: on a `sale` the caller's number is
  // REVENUE, so relieving it would book revenue as cost.
  const start = ledger({ quantity_held: 4, total_cost_basis_cents: 40000, average_unit_cost: 100 });
  const { ledger: next, basisUnderflowCents } = applyMovementToLedger(
    start,
    {
      reverses: null,
      service: null,
      ...kind("sale"),
      custody: null,
      quantity: 1,
      lines: [line(1, at(LOC_A), null)],
      cost: { amount_cents: 99900, unit_cost: 0, unit_costs_cents: [] },
    },
    placements,
    mockTimestamp,
  );
  assertEquals(next.total_cost_basis_cents, 30000, "a quarter of the basis, never the $999 of revenue");
  assertEquals(basisUnderflowCents, 0, "costOfUnits caps at the basis, so it can never underflow");
});

// ── ONE SOURCE OF TRUTH: the breakdown, and the scalar derived from it ──

Deno.test("🔴 the out-of-service scalar cannot drift from its breakdown", () => {
  // The defect this replaced: `quantity_out_of_service` was an incremental
  // counter (`ledger.quantity_out_of_service + oosDelta`) maintained BESIDE a
  // breakdown the CALLER incremented separately. Nothing reconciled them, and
  // only the breakdown clamped at 0 — so a stored scalar that drifted stayed
  // drifted, and every later fold carried it forward.
  //
  // ⚠️ Measured on dev 2026-09-19: one ledger read `out_of_service: 25` against
  // a breakdown summing to 1 and a single out-of-service record of one unit. It
  // failed two booking tests, was repaired, and the very next suite run put it
  // back — ratcheting a few units at a time. Two pushes died on it.
  const drifted = ledger({
    quantity_held: 26,
    quantity_in_service: 1,
    quantity_out_of_service: 25, // ← the lie
    out_of_service_breakdown: { cleaning: 0, damaged: 1, maintenance: 0, lost: 0 },
  });

  // A movement that touches service state AT ALL now re-derives the scalar from
  // the breakdown, so the drift cannot survive one fold.
  const healed = legacyDerive(
    drifted,
    [line(1, atBooking, at(LOC_A))],
    { from: "held", to: "damaged" },
    "damaged",
  );
  assertEquals(healed.out_of_service_breakdown.damaged, 2);
  assertEquals(healed.quantity_out_of_service, 2, "the SUM, never the stored scalar + a delta");
  assertEquals(healed.quantity_in_service, 24);
});

Deno.test("a delta with no reason to file it under is REPORTED, not silently dropped", () => {
  // 🔴 The breakdown cannot represent a move it has no bucket for, so the
  // derived scalar would silently under-count. Reported rather than thrown:
  // two of the three callers are corpus-wide replay scans, where a throw
  // mid-run reports nothing and looks exactly like a clean corpus.
  const start = ledger({ quantity_held: 10, quantity_in_service: 10 });
  const orphan = legacyDerive(start, [line(3, atBooking, atOos)], null, null);
  assertEquals(orphan.quantity_out_of_service, 0, "the breakdown could not take it");
  assertEquals(orphan.oosUnattributedDelta, 3, "and it says so");
});

Deno.test("a movement that moves no service units leaves the breakdown alone", () => {
  const start = ledger({
    quantity_held: 10,
    quantity_in_service: 8,
    quantity_out_of_service: 2,
    out_of_service_breakdown: { cleaning: 0, damaged: 2, maintenance: 0, lost: 0 },
  });
  const quiet = legacyDerive(start, [line(1, null, at(LOC_A))], null, null);
  assertEquals(quiet.quantity_out_of_service, 2);
  assertEquals(quiet.out_of_service_breakdown.damaged, 2);
  assertEquals(quiet.oosUnattributedDelta, 0);
});

// ── An uncounted ledger (`quantity_held: null`) ─────────────────────

/** A `stock_method: "none"` ledger: no count, no shelves, no basis. */
function uncounted(over: Partial<InventoryLedger> = {}): InventoryLedger {
  return ledger({ stock_method: "none", quantity_held: null, quantity_in_service: null, ...over });
}

Deno.test("uncounted: the fixture itself is a valid stored ledger", () => {
  assertEquals(InventoryLedgerSchema.safeParse(uncounted()).success, true);
});

Deno.test("uncounted: a sale off a booking leaves the count null and moves no basis", () => {
  const { ledger: next, costAppliedCents, unitCost, uncountedCostCents } = applyMovementToLedger(
    uncounted(),
    {
      reverses: null,
      service: null,
      ...kind("sale"),
      custody: { from: "held", to: null },
      quantity: 6,
      lines: [line(6, atBooking, null)],
      cost: { amount_cents: 1200, unit_cost: 2, unit_costs_cents: [] },
    },
    placements,
    mockTimestamp,
  );
  // The plant: a fold that ran `null + delta` would store -6 (JS coerces null to 0).
  assertEquals(next.quantity_held, null);
  assertEquals(next.quantity_in_service, null);
  assertEquals(next.total_cost_basis_cents, 0);
  assertEquals(next.average_unit_cost, 0);
  assertEquals(costAppliedCents, 0);
  assertEquals(unitCost, 0);
  assertEquals(uncountedCostCents, 0, "a decrease's stated number is revenue, never basis — counted or not");
  assertEquals(InventoryLedgerSchema.safeParse(next).success, true);
});

Deno.test("uncounted: a lost unit is a real out-of-service count, with no in-service count beside it", () => {
  const { ledger: next, oosUnattributedDelta } = applyMovementToLedger(
    uncounted(),
    {
      reverses: null,
      service: null,
      ...kind("mark_lost"),
      custody: { from: "held", to: "lost" },
      quantity: 2,
      lines: [line(2, atBooking, atOos)],
      cost: null,
    },
    placements,
    mockTimestamp,
    "lost",
  );
  assertEquals(next.out_of_service_breakdown.lost, 2);
  assertEquals(next.quantity_out_of_service, 2);
  assertEquals(next.quantity_in_service, null);
  assertEquals(next.quantity_held, null);
  assertEquals(oosUnattributedDelta, 0);
  assertEquals(InventoryLedgerSchema.safeParse(next).success, true);
});

Deno.test("uncounted: a cost-bearing increase REPORTS its cost instead of inventing a basis", () => {
  const { ledger: next, costAppliedCents, uncountedCostCents } = applyMovementToLedger(
    uncounted(),
    {
      reverses: null,
      service: null,
      ...kind("purchase"),
      custody: null,
      quantity: 10,
      lines: [line(10, null, at(LOC_A))],
      cost: { amount_cents: 400000, unit_cost: 400, unit_costs_cents: [] },
    },
    placements,
    mockTimestamp,
  );
  assertEquals(uncountedCostCents, 400000, "the writer refuses on this; a scan counts it");
  assertEquals(costAppliedCents, 0);
  assertEquals(next.total_cost_basis_cents, 0);
  assertEquals(next.quantity_held, null, "buying into an uncounted product is not a count");
  // ⚠️ Placement is folded as on any ledger, so the shelf leg lands — and the
  // schema refuses the result. That is the loud failure the fold chose over
  // silently dropping a shelf leg the writer should never have emitted.
  assertEquals(next.store_breakdown[0]?.locations[0]?.quantity, 10);
  assertEquals(InventoryLedgerSchema.safeParse(next).success, false);
});

Deno.test("uncounted: deriveServiceQuantities keeps a null held null, and a counted one numeric", () => {
  const mv = { lines: [line(1, atBooking, atOos)], custody: null, service: null };
  assertEquals(deriveServiceQuantities(uncounted(), mv, "lost").quantity_in_service, null);
  assertEquals(deriveServiceQuantities(ledger({ quantity_held: 5, quantity_in_service: 5 }), mv, "lost").quantity_in_service, 4);
});

// ── Lineless movements: an uncounted product's custody step ─────────

Deno.test("lineless: on an uncounted ledger every ladder step folds to nothing but updated_at", () => {
  const start = uncounted();
  const steps: Array<[MovementKindCode, MovementCustodyType]> = [
    ["check_out", { from: "staged", to: "held" }],
    ["check_in", { from: "held", to: "ended" }],
    ["mark_damaged", { from: "held", to: "damaged" }],
    ["mark_lost", { from: "held", to: "lost" }],
    ["sale", { from: "staged", to: "held" }],
  ];
  for (const [type, custody] of steps) {
    const result = applyMovementToLedger(
      start,
      {
        reverses: null,
        service: null,
        ...kind(type),
        custody,
        quantity: 3,
        lines: [],
        cost: MOVEMENT_CONTRACTS[MOVEMENT_KINDS[type].type].cost === "required" ? { amount_cents: 0, unit_cost: 0, unit_costs_cents: [] } : null,
      },
      placements,
      mockTimestamp,
      type === "mark_lost" ? "lost" : null,
    );
    assertEquals(result.linelessCountedQuantity, 0, type);
    assertEquals(result.ledger.quantity_held, null, type);
    assertEquals(result.ledger.store_breakdown, [], type);
    assertEquals(result.ledger.quantity_out_of_service, 0, `${type}: the record states the loss, not the ledger`);
    assertEquals(result.oosUnattributedDelta, 0, type);
    assertEquals(InventoryLedgerSchema.safeParse(result.ledger).success, true, type);
  }
});

Deno.test("lineless: the same document on a COUNTED ledger is reported, so the writer can refuse it", () => {
  const counted = ledgerAtShelfA(5);
  const lineless = {
    reverses: null,
    service: null,
    ...kind("check_out"),
    custody: { from: "staged", to: "held" } satisfies MovementCustodyType,
    quantity: 3,
    lines: [],
    cost: null,
  };
  const reported = applyMovementToLedger(counted, lineless, placements, mockTimestamp);
  assertEquals(reported.linelessCountedQuantity, 3);
  // Nothing left the shelf, which is exactly the defect being reported.
  assertEquals(reported.ledger.quantity_held, 5);

  // Fail-closed companion: the same step WITH its shelf line is not reported.
  const lined = applyMovementToLedger(
    counted,
    { ...lineless, lines: [line(3, at(LOC_A), atBooking)] },
    placements,
    mockTimestamp,
  );
  assertEquals(lined.linelessCountedQuantity, 0);

  // A prep is a physical move since api-cloudrun#1302, so a lineless one on a
  // counted ledger IS reported — the writer refuses it unless it is one of its
  // four named exemptions, which only the writer can recognise.
  const prep = applyMovementToLedger(
    counted,
    { ...lineless, ...kind("prep"), custody: { from: "committed", to: "staged" } satisfies MovementCustodyType },
    placements,
    mockTimestamp,
  );
  assertEquals(prep.linelessCountedQuantity, 3);

  // A rebook has no places at all, so its empty lines are the norm, not a report.
  const rebook = applyMovementToLedger(
    counted,
    { ...lineless, ...kind("rebook_out"), custody: { from: "held", to: null } satisfies MovementCustodyType },
    placements,
    mockTimestamp,
  );
  assertEquals(rebook.linelessCountedQuantity, 0);
});

// ── Typed reversals (stock campaign decision 5) ──────────────────────

Deno.test("a typed reversal relieves exactly: a no-refund return's undo relieves $0, not a weighted share", () => {
  const cost = (cents: number) => ({ amount_cents: cents, unit_cost: 0, unit_costs_cents: [] });
  // 4 units carrying $400 of basis; a no-refund sale_return added 1 unit at $0.
  const start = ledger({ quantity_held: 5, total_cost_basis_cents: 40000, average_unit_cost: 80 });
  const { ledger: next, costAppliedCents } = applyMovementToLedger(
    start,
    {
      reverses: null,
      service: null,
      ...kind("sale_return_undo"),
      custody: { from: "ended", to: "held" },
      quantity: 1,
      lines: [line(1, at(LOC_A), null)],
      cost: cost(0),
    },
    placements,
    mockTimestamp,
  );
  assertEquals(next.quantity_held, 4);
  assertEquals(costAppliedCents, 0, "the undo relieves exactly the $0 the return restored");
  assertEquals(next.total_cost_basis_cents, 40000);
  // A refunded return's undo carries the negated basis it restored, exactly.
  const refunded = applyMovementToLedger(
    start,
    {
      reverses: null,
      service: null,
      ...kind("sale_return_undo"),
      custody: { from: "ended", to: "held" },
      quantity: 1,
      lines: [line(1, at(LOC_A), null)],
      cost: cost(-2500),
    },
    placements,
    mockTimestamp,
  );
  assertEquals(refunded.costAppliedCents, -2500);
});

Deno.test("a `reverses` reversal of a $0 increase relieves $0 (the widening to <= 0)", () => {
  const start = ledger({ quantity_held: 3, total_cost_basis_cents: 9000, average_unit_cost: 30 });
  const { costAppliedCents } = applyMovementToLedger(
    start,
    {
      reverses: "mFind",
      service: null,
      ...kind("find"),
      custody: null,
      quantity: 1,
      lines: [line(1, at(LOC_A), null)],
      cost: { amount_cents: 0, unit_cost: 0, unit_costs_cents: [] },
    },
    placements,
    mockTimestamp,
  );
  assertEquals(costAppliedCents, 0, "it used to relieve the $30 weighted share of a unit the find added for nothing");
});

Deno.test("isReversing: a `reverses` reversal or an undo CODE; never a forward movement", () => {
  assertEquals(isReversing({ ...kind("purchase"), reverses: "m1" }), true);
  assertEquals(isReversing({ ...kind("sale_undo"), reverses: null }), true);
  assertEquals(isReversing({ ...kind("check_out_undo"), reverses: null }), true);
  assertEquals(isReversing({ ...kind("sale"), reverses: null }), false);
  assertEquals(isReversing({ ...kind("sale_lost"), reverses: null }), false);
  // Read off the CODE, because the merged type cannot say it (ruling 222).
  assertEquals(isReversing({ ...kind("unprep"), reverses: null }), true);
  assertEquals(isReversing({ ...kind("put_away"), reverses: null }), false);
});

Deno.test("xeroPostingFor: a typed reversal posts as its forward would, negated — no new posting row", () => {
  // A sale posts on accounts receivable, so its undo does too.
  assertEquals(postByCode("sale_undo", "sale", 1500, 1), { kind: "skip", reason: "sale_posts_on_accrec" });
  // A refunded return posts on accounts receivable; so does its undo — the undo names the credit note too.
  assertEquals(postByCode("sale_return_undo", "sale", -2500, -1), { kind: "skip", reason: "refunded_return_posts_on_accrec" });
  // A no-refund return of a retail unit bills DR retail / CR clearing; its undo is that bill, negated.
  const forward = postByCode("sale_return", "sale", 0, 1);
  const undo = postByCode("sale_return_undo", "sale", 0, -1);
  assert(forward.kind === "bill");
  assertEquals(undo, { ...forward, direction: -1 });
  // Asked with no document, the undo's own direction is the forward's negated.
  assertEquals(postByCode("sale_return_undo", "sale", 0, null), undo);
  // The custody-only losses are not Xero's business.
  assertEquals(postByCode("sale_lost", "sale", null, null), { kind: "skip", reason: "no_cost_contract" });
});

// ── consumeNewestFirst (stock campaign P1, decision 6) ──────────────

/** Round `num / den` half up BY DEFINITION — floor, then compare the doubled remainder. Not the implementation's identity. */
function roundHalfUpByDefinition(num: bigint, den: bigint): bigint {
  const floor = num / den;
  const rem = num - floor * den;
  return rem * 2n >= den ? floor + 1n : floor;
}

Deno.test("consumeNewestFirst: newest first, partial, prior undos respected, and a shortfall refused", () => {
  const forwards = [
    { id: "old", quantity: 2, amount_cents: 1000, origin: "held" },
    { id: "new", quantity: 3, amount_cents: 900, origin: "ended" },
  ];
  assertEquals(consumeNewestFirst(forwards, [], 2), [{ original: "new", quantity: 2, amount_cents: 600, origin: "ended" }]);
  assertEquals(consumeNewestFirst(forwards, [{ original: "new", quantity: 2 }], 2), [
    { original: "new", quantity: 1, amount_cents: 300, origin: "ended" },
    { original: "old", quantity: 1, amount_cents: 500, origin: "held" },
  ]);
  let threw = false;
  try {
    consumeNewestFirst(forwards, [], 6);
  } catch (e) {
    threw = e instanceof RangeError;
  }
  assertEquals(threw, true);
});

Deno.test("consumeNewestFirst: however a forward is consumed, its shares sum to EXACTLY its amount — 200k draws", () => {
  // Seeded LCG, never Math.random (cfs-money).
  let seed = 0x5eed1218;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) >>> 0;
    return seed % n;
  };
  let partial = 0;
  let naiveWrong = 0;
  for (let draw = 0; draw < 200_000; draw++) {
    const q = rand(20) + 1;
    const A = rand(1_000_000);
    const forwards = [{ id: "f", quantity: q, amount_cents: A, origin: null }];
    const prior: { original: string; quantity: number }[] = [];
    let sum = 0n;
    let naive = 0n;
    let consumed = 0;
    while (consumed < q) {
      const k = rand(q - consumed) + 1;
      if (k < q) partial++;
      const [share] = consumeNewestFirst(forwards, prior, k);
      // The oracle, by definition, at this share's cumulative bounds.
      const expected = roundHalfUpByDefinition(BigInt(A) * BigInt(consumed + k), BigInt(q)) -
        roundHalfUpByDefinition(BigInt(A) * BigInt(consumed), BigInt(q));
      assertEquals(BigInt(share.amount_cents), expected, `A=${A} q=${q} c=${consumed} k=${k}`);
      sum += BigInt(share.amount_cents);
      naive += roundHalfUpByDefinition(BigInt(A) * BigInt(k), BigInt(q));
      prior.push({ original: "f", quantity: k });
      consumed += k;
    }
    assertEquals(sum, BigInt(A), `A=${A} q=${q}`);
    if (naive !== BigInt(A)) naiveWrong++;
  }
  // The domain was exercised: most draws split a forward across several undos.
  assertEquals(partial > 150_000, true, `only ${partial} partial shares`);
  // Fail-closed companion: rounding each share on its own does NOT conserve the amount.
  assertEquals(naiveWrong > 10_000, true, `per-share rounding disagreed on only ${naiveWrong} draws`);
});

// ── The count boundaries (api-cloudrun#1254) ────────────────────────

const OOS_2 = "testoos2000000000000";
const atOos2 = { collection: "out-of-service" as const, uid: OOS_2 };

/** A `count_open` / `count_close` as the writer stages them, minus identity. */
function boundary(
  type: "count_open" | "count_close",
  lines: MovementLineType[] = [],
  service: { from: null; to: "lost" | "damaged" | "cleaning" | "maintenance" } | null = null,
) {
  return {
    reverses: null,
    service,
    ...kind(type),
    custody: null,
    quantity: lines.reduce((n, l) => n + l.quantity, 0),
    lines,
    cost: null,
  };
}

Deno.test("count_open on an uncounted ledger starts at zero and folds its off-shelf lines", () => {
  // Axis 1: units out on two live rentals, in service.
  const out = applyMovementToLedger(
    uncounted(),
    boundary("count_open", [line(2, null, atBooking), line(1, null, { ...atBooking, uid: BOOKING + "x" })]),
    placements,
    mockTimestamp,
  );
  assertEquals(out.ledger.quantity_held, 3);
  assertEquals(out.ledger.quantity_in_service, 3);
  assertEquals(out.ledger.store_breakdown, [], "the shelves are counted in afterwards");
  assertEquals(out.ledger.total_cost_basis_cents, 0);
  assertEquals(out.linelessCountedQuantity, 0);

  // Axis 2, folded onto axis 1: units away at two lost records.
  const lost = applyMovementToLedger(
    out.ledger,
    boundary("count_open", [line(1, null, atOos), line(2, null, atOos2)], { from: null, to: "lost" }),
    placements,
    mockTimestamp,
  );
  assertEquals(lost.ledger.quantity_held, 6);
  assertEquals(lost.ledger.out_of_service_breakdown, { cleaning: 0, damaged: 0, maintenance: 0, lost: 3 });
  assertEquals(lost.ledger.quantity_out_of_service, 3);
  assertEquals(lost.ledger.quantity_in_service, 3);
  assertEquals(lost.oosUnattributedDelta, 0, "the axis names the reason");
  assertEquals(InventoryLedgerSchema.safeParse({ ...lost.ledger, stock_method: "bulk" }).success, true);
});

Deno.test("count_open with nothing off-shelf is a lineless zero that still counts the ledger", () => {
  const opened = applyMovementToLedger(uncounted(), boundary("count_open"), placements, mockTimestamp);
  assertEquals(opened.ledger.quantity_held, 0);
  assertEquals(opened.ledger.quantity_in_service, 0);
  assertEquals(opened.linelessCountedQuantity, 0, "a zero open is not the lineless-on-counted defect");
  // Fail-closed companion: the same lineless document of any OTHER lineless
  // type on an uncounted ledger leaves the count null — the open is what counts.
  const custody = applyMovementToLedger(
    uncounted(),
    { ...boundary("count_open"), ...kind("return_to_service") },
    placements,
    mockTimestamp,
  );
  assertEquals(custody.ledger.quantity_held, null);
});

Deno.test("count_close is absolute: everything goes, and the held it discarded is reported", () => {
  const counted = ledger({
    quantity_held: 7,
    quantity_in_service: 5,
    quantity_out_of_service: 2,
    out_of_service_breakdown: { cleaning: 0, damaged: 0, maintenance: 0, lost: 2 },
    total_cost_basis_cents: 1234,
    average_unit_cost: 1.7629,
  });
  const closed = applyMovementToLedger(counted, boundary("count_close"), placements, mockTimestamp);
  assertEquals(closed.ledger.quantity_held, null);
  assertEquals(closed.ledger.quantity_in_service, null);
  assertEquals(closed.ledger.quantity_out_of_service, 0);
  assertEquals(closed.ledger.out_of_service_breakdown, { cleaning: 0, damaged: 0, maintenance: 0, lost: 0 });
  assertEquals(closed.ledger.total_cost_basis_cents, 0);
  assertEquals(closed.ledger.average_unit_cost, 0);
  assertEquals(closed.countClosedHeld, 7);
  assertEquals(InventoryLedgerSchema.safeParse({ ...closed.ledger, stock_method: "none" }).success, true);
  // Every other movement reports nothing here.
  assertEquals(
    applyMovementToLedger(counted, boundary("count_open"), placements, mockTimestamp).countClosedHeld,
    0,
  );
});

Deno.test("open → close → open replays to the same ledger the writer would hold", () => {
  const journal = [
    boundary("count_open", [line(2, null, atBooking)]),
    boundary("count_close"),
    boundary("count_open", [line(1, null, atOos)], { from: null, to: "damaged" }),
  ];
  let l = uncounted();
  for (const m of journal) l = applyMovementToLedger(l, m, placements, mockTimestamp).ledger;
  assertEquals(l.quantity_held, 1);
  assertEquals(l.out_of_service_breakdown.damaged, 1);
  assertEquals(l.quantity_in_service, 0);
});

Deno.test("replayStartsUncounted: the first boundary decides, else the stored state", () => {
  const t = (type: MovementTypeType) => ({ type });
  assertEquals(replayStartsUncounted([t("check_out"), t("count_open"), t("count_close")], false), true);
  assertEquals(replayStartsUncounted([t("purchase"), t("count_close"), t("count_open")], true), false);
  // No boundary: the ledger never changed its counted-ness, so it starts as it stands.
  assertEquals(replayStartsUncounted([t("purchase")], false), false);
  assertEquals(replayStartsUncounted([t("check_out")], true), true);
  assertEquals(replayStartsUncounted([], true), true);
});

Deno.test("the count boundaries carry no cost, no booking and no custody", () => {
  for (const type of ["count_open", "count_close"] as const) {
    assertEquals(MOVEMENT_CONTRACTS[type].cost, "forbidden", type);
    assertEquals(MOVEMENT_CONTRACTS[type].booking, "forbidden", type);
    assertEquals(MOVEMENT_CONTRACTS[type].custody, "forbidden", type);
  }
});

// ── The roster boundaries are held-neutral BY ARM, not by cancellation ──

Deno.test("enroll / unenroll move nothing on the ledger — even where the in-place arithmetic would clamp", () => {
  // One damaged unit recorded; an in-place {damaged → damaged} line over TWO
  // would come out non-neutral through `applyOutOfServiceReason`'s clamp
  // (−2 → 0, then +2 → 2). The arm returns the ledger untouched.
  const counted = ledger({
    quantity_held: 3,
    quantity_in_service: 2,
    quantity_out_of_service: 1,
    out_of_service_breakdown: { cleaning: 0, damaged: 1, maintenance: 0, lost: 0 },
    total_cost_basis_cents: 900,
    average_unit_cost: 3,
  });
  for (const type of ["enroll", "unenroll"] as const) {
    const r = applyMovementToLedger(
      counted,
      {
        reverses: null,
        service: { from: "damaged", to: "damaged" },
        ...kind(type),
        custody: null,
        quantity: 2,
        lines: [line(2, { collection: "locations", uid: LOC_A }, { collection: "locations", uid: LOC_A })],
        cost: null,
      },
      placements,
      mockTimestamp,
    );
    assertEquals({ ...r.ledger, updated_at: counted.updated_at }, counted, type);
    assertEquals(
      [r.costAppliedCents, r.basisUnderflowCents, r.oosUnattributedDelta, r.linelessCountedQuantity, r.countClosedHeld],
      [0, 0, 0, 0, 0],
      type,
    );
    assertEquals(getTransactionMultiplier(type), 0, `${type} is held-neutral by contract`);
  }
});

Deno.test("the fold stamps a placement's role onto the ledger location; an absent role leaves it alone (api-cloudrun#1302)", () => {
  const prep = {
    reverses: null,
    service: null,
    ...kind("prep"),
    custody: { from: "committed", to: "staged" } satisfies MovementCustodyType,
    quantity: 2,
    lines: [line(2, at(LOC_A), at(LOC_B))],
    cost: null,
  };
  const staging = new Map([
    [LOC_A, { ...placements.get(LOC_A)!, role: "storage" as const }],
    [LOC_B, { ...placements.get(LOC_B)!, role: "staging" as const }],
  ]);
  const folded = applyMovementToLedger(ledgerAtShelfA(5), prep, staging, mockTimestamp).ledger;
  const locs = folded.store_breakdown[0].locations;
  assertEquals(locs.find((l) => l.uid_location === LOC_A)?.role, "storage");
  assertEquals(locs.find((l) => l.uid_location === LOC_B)?.role, "staging");
  assertEquals(locs.find((l) => l.uid_location === LOC_B)?.quantity, 2);
  assertEquals(folded.quantity_held, 5, "a prep moves no ownership");
  assertEquals(InventoryLedgerSchema.safeParse(folded).success, true);

  // A caller predating `role` passes none, and cannot erase the stored one.
  const back = { ...prep, ...kind("unprep"), custody: { from: "staged", to: "committed" } satisfies MovementCustodyType, lines: [line(1, at(LOC_B), at(LOC_A))] };
  const again = applyMovementToLedger(folded, back, placements, mockTimestamp).ledger;
  assertEquals(again.store_breakdown[0].locations.find((l) => l.uid_location === LOC_B)?.role, "staging");
});

// ── Subrents: custody without ownership ─────────────────────────────
//
// `quantity_held` counts custody; the basis belongs to the units CFS OWNS
// (`held − quantity_rented_in`). The steamer is order 1074's real product:
// 10 owned at a 262,627¢ basis, 10 more rented in for the hire.

type FoldMovement = Parameters<typeof applyMovementToLedger>[1];

const hireIn = (q: number): FoldMovement => ({
  reverses: null, service: null, ...kind("subrent_in"), custody: null, quantity: q, lines: [line(q, null, at(LOC_A))], cost: null,
});
const hireOut = (q: number): FoldMovement => ({
  reverses: null, service: null, ...kind("subrent_out"), custody: null, quantity: q, lines: [line(q, at(LOC_A), null)], cost: null,
});
/** Settle `q` lost rented units from their out-of-service record (api-cloudrun#1360). */
const settleLost = (q: number): FoldMovement => ({
  reverses: null,
  service: { from: "lost", to: null },
  ...kind("return_to_supplier"),
  custody: null,
  quantity: q,
  lines: [line(q, atOos, null)],
  cost: null,
});
/** Settle `q` damaged rented units off the shelf they are flagged on. */
const settleFlagged = (q: number): FoldMovement => ({
  reverses: null,
  service: { from: "damaged", to: null },
  ...kind("return_to_supplier"),
  custody: null,
  quantity: q,
  lines: [line(q, at(LOC_A), null)],
  cost: null,
});
/** The fold's reversal of `m`: lines negated and the service axis swapped, as `reverseTransaction` writes it. */
const reversalOf = (m: FoldMovement): FoldMovement => ({
  ...m,
  reverses: "m-original",
  lines: negateLines(m.lines),
  service: m.service === null ? null : { from: m.service.to, to: m.service.from },
});
const writeOff = (q: number): FoldMovement => ({
  reverses: null,
  service: null,
  ...kind("write_off"),
  custody: null,
  quantity: q,
  lines: [line(q, at(LOC_A), null)],
  cost: { amount_cents: 0, unit_cost: 0, unit_costs_cents: [] },
});

const steamer = () => ledgerAtShelfA(10, { total_cost_basis_cents: 262627, average_unit_cost: 262.627, quantity_rented_in: 0 });

Deno.test("subrent: every typed undo (7a C3) moves quantity_rented_in with held, so owned and basis stay put", () => {
  // An undo is its own type (the forward's lines, reversed in direction), never a
  // `reverses` reversal. Before the undos joined SUBRENT_MOVEMENT_TYPES a
  // send-back's undo restored held to 20 and left rented_in at 0.
  const undoOf = (m: FoldMovement, code: MovementKindCode): FoldMovement => ({
    ...m,
    ...kind(code),
    lines: m.lines.map((l) => ({ ...l, location: { from: l.location.to, to: l.location.from } })),
    service: m.service === null ? null : { from: m.service.to, to: m.service.from },
  });
  const inn = applyMovementToLedger(steamer(), hireIn(10), placements, mockTimestamp).ledger;
  const out = applyMovementToLedger(inn, hireOut(10), placements, mockTimestamp).ledger;
  const outUndone = applyMovementToLedger(out, undoOf(hireOut(10), "subrent_out_undo"), placements, mockTimestamp).ledger;
  assertEquals([outUndone.quantity_held, outUndone.quantity_rented_in], [20, 10], "the send-back's undo brings RENTED units back");
  assertEquals([outUndone.total_cost_basis_cents, outUndone.average_unit_cost], [262627, 262.627]);
  const inUndone = applyMovementToLedger(inn, undoOf(hireIn(10), "subrent_in_undo"), placements, mockTimestamp).ledger;
  assertEquals([inUndone.quantity_held, inUndone.quantity_rented_in], [10, 0]);
  assertEquals([inUndone.total_cost_basis_cents, inUndone.average_unit_cost], [262627, 262.627]);
  const settled = applyMovementToLedger(inn, settleFlagged(1), placements, mockTimestamp).ledger;
  const settleUndone = applyMovementToLedger(settled, undoOf(settleFlagged(1), "return_to_supplier_undo"), placements, mockTimestamp).ledger;
  assertEquals([settleUndone.quantity_held, settleUndone.quantity_rented_in], [20, 10]);
});

Deno.test("subrent: the steamer — hire 10 in, hire 10 out, and basis and average never move", () => {
  const a = applyMovementToLedger(steamer(), hireIn(10), placements, mockTimestamp);
  assertEquals([a.ledger.quantity_held, a.ledger.quantity_rented_in], [20, 10]);
  assertEquals([a.ledger.total_cost_basis_cents, a.ledger.average_unit_cost], [262627, 262.627], "a $0 receipt of 10 must not dilute to 131.31");
  assertEquals(a.costAppliedCents, 0);
  assertEquals(InventoryLedgerSchema.safeParse(a.ledger).success, true);

  const b = applyMovementToLedger(a.ledger, hireOut(10), placements, mockTimestamp);
  assertEquals([b.ledger.quantity_held, b.ledger.quantity_rented_in], [10, 0]);
  assertEquals(
    [b.ledger.total_cost_basis_cents, b.ledger.average_unit_cost],
    [262627, 262.627],
    "returning 10 must not relieve the 131,314¢ a weighted share over 20 would take",
  );
  assertEquals(b.costAppliedCents, 0);
});

Deno.test("subrent: a reversal of a hire moves held and rented-in back together", () => {
  const a = applyMovementToLedger(steamer(), hireIn(10), placements, mockTimestamp).ledger;
  const reversed = { ...hireIn(10), reverses: "m-hire", lines: negateLines(hireIn(10).lines) };
  const b = applyMovementToLedger(a, reversed, placements, mockTimestamp).ledger;
  assertEquals([b.quantity_held, b.quantity_rented_in, b.total_cost_basis_cents], [10, 0, 262627]);
});

Deno.test("subrent: a write-off of 1 mid-hire relieves an OWNED unit's share — 26,263¢, not half that", () => {
  const hired = applyMovementToLedger(steamer(), hireIn(10), placements, mockTimestamp).ledger;
  const r = applyMovementToLedger(hired, writeOff(1), placements, mockTimestamp);
  assertEquals(r.costAppliedCents, -26263);
  assertEquals(r.ownedUnderflowUnits, 0);
  assertEquals([r.ledger.quantity_held, r.ledger.quantity_rented_in], [19, 10]);
  assertEquals(r.ledger.total_cost_basis_cents, 262627 - 26263);
  assertEquals(r.ledger.average_unit_cost, 262.6267, "236,364¢ over the 9 still owned — over 19 held it would be 124.4");
});

Deno.test("subrent: a write-off beyond what is OWNED is reported, and relieves no more than the basis", () => {
  const hired = applyMovementToLedger(steamer(), hireIn(10), placements, mockTimestamp).ledger;
  const r = applyMovementToLedger(hired, writeOff(11), placements, mockTimestamp);
  assertEquals(r.ownedUnderflowUnits, 1);
  assertEquals(r.costAppliedCents, -262627, "capped at the basis by costOfUnits");
  assertEquals(r.ledger.total_cost_basis_cents, 0);
  // Held 9 under 10 rented in: the stored ledger refuses it, so the writer must 400 first.
  assertEquals(InventoryLedgerSchema.safeParse(r.ledger).success, false);
});

Deno.test("subrent: only a subrent type moves quantity_rented_in", () => {
  const base = ledgerAtShelfA(10, { total_cost_basis_cents: 262627, average_unit_cost: 262.627 });
  const r = applyMovementToLedger(base, writeOff(1), placements, mockTimestamp).ledger;
  assertEquals(r.quantity_rented_in, 0);
  const h = applyMovementToLedger(base, hireIn(2), placements, mockTimestamp).ledger;
  assertEquals(h.quantity_rented_in, 2);
});

Deno.test("settle: a 10-unit hire, 1 flagged and settled off its shelf, 9 returned — back to pre-hire, basis untouched", () => {
  const hired = applyMovementToLedger(steamer(), hireIn(10), placements, mockTimestamp).ledger;
  const flag: FoldMovement = {
    reverses: null, service: { from: null, to: "damaged" }, ...kind("flag"), custody: null, quantity: 1,
    lines: [line(1, at(LOC_A), at(LOC_A))], cost: null,
  };
  const flagged = applyMovementToLedger(hired, flag, placements, mockTimestamp).ledger;
  assertEquals(flagged.out_of_service_breakdown.damaged, 1);

  const settled = applyMovementToLedger(flagged, settleFlagged(1), placements, mockTimestamp);
  assertEquals([settled.ledger.quantity_held, settled.ledger.quantity_rented_in], [19, 9]);
  assertEquals(settled.costAppliedCents, 0, "a settle relieves no owned basis");
  assertEquals(settled.ownedUnderflowUnits, 0);
  assertEquals(settled.ledger.out_of_service_breakdown.damaged, 0, "the flag leaves with the unit");
  assertEquals(shelf(settled.ledger, LOC_A)?.quantity_out_of_service, 0);
  assertEquals(InventoryLedgerSchema.safeParse(settled.ledger).success, true);

  const done = applyMovementToLedger(settled.ledger, hireOut(9), placements, mockTimestamp).ledger;
  assertEquals([done.quantity_held, done.quantity_rented_in], [10, 0]);
  assertEquals([done.total_cost_basis_cents, done.average_unit_cost], [262627, 262.627]);
  assertEquals(shelf(done, LOC_A)?.quantity, 10);
});

Deno.test("settle: the same hire with 1 unit lost at the record — settled from the record place", () => {
  const hired = applyMovementToLedger(steamer(), hireIn(10), placements, mockTimestamp).ledger;
  const lose: FoldMovement = {
    reverses: null, service: { from: null, to: "lost" }, ...kind("send_away"), custody: null, quantity: 1,
    lines: [line(1, at(LOC_A), atOos)], cost: null,
  };
  const lost = applyMovementToLedger(hired, lose, placements, mockTimestamp).ledger;
  assertEquals([lost.quantity_held, lost.out_of_service_breakdown.lost], [20, 1], "a lost unit is still in custody");

  const settled = applyMovementToLedger(lost, settleLost(1), placements, mockTimestamp);
  assertEquals([settled.ledger.quantity_held, settled.ledger.quantity_rented_in], [19, 9]);
  assertEquals(settled.ledger.out_of_service_breakdown.lost, 0);
  assertEquals(settled.ledger.quantity_out_of_service, 0);
  assertEquals(settled.costAppliedCents, 0);

  const done = applyMovementToLedger(settled.ledger, hireOut(9), placements, mockTimestamp).ledger;
  assertEquals([done.quantity_held, done.quantity_rented_in], [10, 0]);
  assertEquals([done.total_cost_basis_cents, done.average_unit_cost], [262627, 262.627]);
});

Deno.test("settle: each reversal restores the ledger exactly", () => {
  const hired = applyMovementToLedger(steamer(), hireIn(10), placements, mockTimestamp).ledger;
  const lost = applyMovementToLedger(hired, {
    reverses: null, service: { from: null, to: "lost" }, ...kind("send_away"), custody: null, quantity: 1,
    lines: [line(1, at(LOC_A), atOos)], cost: null,
  }, placements, mockTimestamp).ledger;
  const fromRecord = applyMovementToLedger(lost, settleLost(1), placements, mockTimestamp).ledger;
  assertEquals(applyMovementToLedger(fromRecord, reversalOf(settleLost(1)), placements, mockTimestamp).ledger, lost);

  const flagged = applyMovementToLedger(hired, {
    reverses: null, service: { from: null, to: "damaged" }, ...kind("flag"), custody: null, quantity: 1,
    lines: [line(1, at(LOC_A), at(LOC_A))], cost: null,
  }, placements, mockTimestamp).ledger;
  const fromShelf = applyMovementToLedger(flagged, settleFlagged(1), placements, mockTimestamp).ledger;
  assertEquals(applyMovementToLedger(fromShelf, reversalOf(settleFlagged(1)), placements, mockTimestamp).ledger, flagged);
});

Deno.test("settle: more than is rented in is refused by the ledger schema, not as an owned underflow", () => {
  // `ownedUnderflowUnits` is a cost-bearing report; a settle carries no cost, so
  // the guard is `quantity_rented_in: z.int().min(0)` — the writer must 400 first.
  const r = applyMovementToLedger(steamer(), settleLost(1), placements, mockTimestamp);
  assertEquals(r.ownedUnderflowUnits, 0);
  assertEquals(r.ledger.quantity_rented_in, -1);
  const parsed = InventoryLedgerSchema.safeParse(r.ledger);
  assertEquals(parsed.success ? [] : parsed.error.issues.map((i) => i.path.join(".")), ["quantity_rented_in"]);
});

Deno.test("subrent: count_close zeroes rented-in", () => {
  const close = { reverses: null, service: null, ...kind("count_close"), custody: null, quantity: 0, lines: [], cost: null };
  const closed = applyMovementToLedger(ledger({ quantity_held: 3, quantity_in_service: 3, quantity_rented_in: 3 }), close, placements, mockTimestamp).ledger;
  assertEquals(closed.quantity_rented_in, 0);
});

Deno.test("InventoryLedgerSchema: rented-in is a subset of held, and 0 on an uncounted ledger", () => {
  assertEquals(InventoryLedgerSchema.safeParse(ledgerAtShelfA(10, { quantity_rented_in: 10 })).success, true);
  const over = InventoryLedgerSchema.safeParse(ledgerAtShelfA(10, { quantity_rented_in: 11 }));
  assertEquals(over.success ? [] : over.error.issues.map((i) => i.path.join(".")), ["quantity_rented_in"]);
  const none = InventoryLedgerSchema.safeParse(
    ledger({ stock_method: "none", quantity_held: null, quantity_in_service: null, quantity_rented_in: 1 }),
  );
  assertEquals(none.success ? [] : none.error.issues.map((i) => i.path.join(".")), ["quantity_rented_in"]);
});

Deno.test("subrent property: interleaving subrent_in / subrent_out / return_to_supplier never changes a cost-bearing result (200k steps)", () => {
  let seed = 424242;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const cost = (cents: number) => ({ amount_cents: cents, unit_cost: 0, unit_costs_cents: [] });
  let steps = 0;
  let settles = 0;
  let disagreements = 0;
  let first: string | null = null;
  while (steps < 200_000) {
    let plain = ledger({ quantity_rented_in: 0 });
    let hired = ledger({ quantity_rented_in: 0 });
    for (let k = 0; k < 10; k++, steps++) {
      // Interleave a random hire on the second ledger only, bounded by what is
      // rented in: a receipt, a return, or a settle of lost units.
      const rented = hired.quantity_rented_in;
      if (rand(2) === 0) {
        const pick = rented > 0 ? rand(3) : 0;
        const m = pick === 0 ? hireIn(rand(40) + 1) : pick === 1 ? hireOut(rand(rented) + 1) : settleLost(rand(rented) + 1);
        if (m.uid === kind("return_to_supplier").uid) settles++;
        hired = applyMovementToLedger(hired, m, placements, mockTimestamp).ledger;
      }
      const owned = (plain.quantity_held ?? 0);
      const q = owned > 0 && rand(2) === 0 ? -(rand(owned) + 1) : rand(30) + 1;
      const m: FoldMovement = q > 0
        ? { reverses: null, service: null, ...kind("purchase"), custody: null, quantity: q, lines: [line(q, null, at(LOC_A))], cost: cost(rand(5_000_00)) }
        : { ...writeOff(-q) };
      const a = applyMovementToLedger(plain, m, placements, mockTimestamp);
      const b = applyMovementToLedger(hired, m, placements, mockTimestamp);
      plain = a.ledger;
      hired = b.ledger;
      const got = [b.costAppliedCents, b.unitCost, hired.total_cost_basis_cents, hired.average_unit_cost, b.ownedUnderflowUnits];
      const want = [a.costAppliedCents, a.unitCost, plain.total_cost_basis_cents, plain.average_unit_cost, 0];
      if (JSON.stringify(got) !== JSON.stringify(want)) {
        disagreements++;
        first ??= `step ${steps}: ${m.type} ${q} → got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`;
      }
    }
  }
  assertEquals(disagreements, 0, first ?? "");
  // The settle arm must actually be exercised, or the sweep says nothing about it.
  assert(settles > 1_000, `only ${settles} settles drawn`);
});

Deno.test("subrent property companion: a fold averaging over HELD would disagree — the sweep can fail", () => {
  // The same comparison against a hand-held "average over custody" reading of
  // one step, so the property above is not vacuous: a subrent_in of 10 onto the
  // steamer under a held-denominator fold would report 131.3135, not 262.627.
  const hired = applyMovementToLedger(steamer(), hireIn(10), placements, mockTimestamp).ledger;
  const heldAverage = Number(BigInt(hired.total_cost_basis_cents) * 10000n / BigInt(hired.quantity_held ?? 1)) / 10000;
  assertEquals(heldAverage === hired.average_unit_cost, false);
});

Deno.test("parseMovementId: round-trips every kind code, and refuses an id not of the three-segment shape", () => {
  for (const code of MOVEMENT_KIND_CODES) {
    const id = movementId("sess", code, "a:b:c");
    assertEquals(parseMovementId(id), { uuidSession: "sess", code, subject: "a:b:c" });
  }
  for (const bad of ["", "testoosLegacy0000000", "sess|mark_lost", "sess|not_a_type|x", "sess||x", "|mark_lost|x", "sess|mark_lost|", "a|mark_lost|b|c"]) {
    assertEquals(parseMovementId(bad), null, bad);
  }
});

// ── A custom line's movements touch no ledger (ruling 228, W2 C14) ──

Deno.test("a custom sale's and a custom rental's lineless steps leave a ledger fold untouched, and never post", () => {
  // A custom line names no product, so there is no ledger to fold into; the
  // schema keeps its movements lineless (`MovementSchema` rule 7). Folded onto
  // ANY ledger by mistake, such a movement moves nothing but `updated_at`.
  const later = tsAt("2026-12-04T09:00:00.000-06:00");
  const stocked = ledger({ quantity_held: 7, quantity_in_service: 7, total_cost_basis_cents: 70_000, average_unit_cost: 100 });
  const custom = "custom-0b7c3f8e-2a51-4c55-9d0e-6f1b2a3c4d5e";
  for (const code of ["prep", "check_out", "check_in", "sale"] as const) {
    const { ledger: next, costAppliedCents } = applyMovementToLedger(
      stocked,
      {
        reverses: null,
        service: null,
        ...kind(code, custom),
        custody: null,
        quantity: 2,
        lines: [],
        cost: code === "sale" ? { amount_cents: 0, unit_cost: 0, unit_costs_cents: [] } : null,
      },
      placements,
      later,
    );
    assertEquals(next, { ...stocked, updated_at: later }, code);
    assertEquals(costAppliedCents, 0, code);
  }
});
