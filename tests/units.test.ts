/**
 * Serialized-unit UTILS (api-cloudrun serial-tracking P2): the range text an
 * operator types, the picker's suggestion, the unit-set fold inside
 * `applyCustodyActions`, and the roster fold — checked against each other on
 * the same actions, since the booking's sets and the roster are two
 * projections of one sequence of custody steps and must never disagree.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import type { SupplierSnapshotType } from "../src/schemas/mod.ts";
import {
  type BookingActionType,
  type BookingBreakdown,
  type CustodyStage,
  type BookingUnitSetsType,
  type DocSourceType,
  MOVEMENT_CONTRACTS,
  MOVEMENT_KINDS,
  type MovementKindCode,
  movementKindLadder,
  type MovementLineType,
} from "../src/schemas/mod.ts";
import { applyCustodyActions, CustodyRefusal, type CustodyTransition } from "../src/utils/custody.ts";
import { untrackedUnitCount } from "../src/utils/bookings.ts";
import {
  foldRosterSession,
  foldRosterUnits,
  type RosterSessionMovement,
  rosterUnitsForBucket,
  unflaggedShelfUnits,
  formatUnitRanges,
  normalizeUnitSet,
  parseUnitRanges,
  RosterFoldError,
  type RosterMovement,
  type RosterUnits,
  sameSerial,
  serialAt,
  serialHolder,
  suggestUnits,
  toUnitRanges,
  unitOwnership,
  unitSupplier,
} from "../src/utils/units.ts";
import { bookingId, fid, legUid } from "./helpers/ids.ts";
import { supplierSnapshot } from "./helpers/payable.ts";

// ── parse / format ───────────────────────────────────────────────────

Deno.test("parseUnitRanges → formatUnitRanges round-trips to the fewest runs", () => {
  const parsed = parseUnitRanges("1003-1005, 1001 1002;1010 – 1011\n1045");
  assert(parsed.ok);
  assertEquals(parsed.numbers, [1001, 1002, 1003, 1004, 1005, 1010, 1011, 1045]);
  assertEquals(formatUnitRanges(parsed.numbers), "1001–1005, 1010–1011, 1045");
  const again = parseUnitRanges(formatUnitRanges(parsed.numbers));
  assert(again.ok);
  assertEquals(again.numbers, parsed.numbers);
});

Deno.test("parseUnitRanges: empty text is the empty set", () => {
  assertEquals(parseUnitRanges("  "), { ok: true, numbers: [] });
  assertEquals(formatUnitRanges([]), "");
});

Deno.test("parseUnitRanges refuses garbage, reversed runs, overlaps and too many — every error, not the first", () => {
  const r = parseUnitRanges("10x1, 1040-1001, 1001-1003, 1002, 0, 007");
  assert(!r.ok);
  assertEquals(r.errors.map((e) => `${e.kind}:${e.token}`), [
    "syntax:10x1",
    "reversed:1040-1001",
    "overlap:1002",
    "syntax:0",
    "syntax:007",
  ]);
  const big = parseUnitRanges("1001-9999999");
  assert(!big.ok);
  assertEquals(big.errors.map((e) => e.kind), ["too_many"]);
  const capped = parseUnitRanges("1-3, 10", { max: 3 });
  assert(!capped.ok);
  assertEquals(capped.errors.map((e) => e.kind), ["too_many"]);
});

Deno.test("toUnitRanges / normalizeUnitSet canonicalize any order", () => {
  assertEquals(normalizeUnitSet([5, 3, 4, 3, 1]), [1, 3, 4, 5]);
  assertEquals(toUnitRanges([5, 3, 4, 1]), [{ start: 1, end: 1 }, { start: 3, end: 5 }]);
  assertEquals(formatUnitRanges([1, 3, 4, 5], { dash: "-", separator: " / " }), "1 / 3-5");
});

// ── suggestUnits ─────────────────────────────────────────────────────

Deno.test("suggestUnits: a single run long enough wins, the lowest such run", () => {
  const avail = [1001, 1002, 1010, 1011, 1012, 1013, 1020, 1021, 1022, 1023];
  assertEquals(suggestUnits(avail, 2), [1001, 1002]);
  assertEquals(suggestUnits(avail, 3), [1010, 1011, 1012]);
  assertEquals(suggestUnits(avail, 4), [1010, 1011, 1012, 1013]);
});

Deno.test("suggestUnits: otherwise the fewest runs, longest first, trimmed at the high end", () => {
  const avail = [1001, 1002, 1010, 1011, 1012, 1020, 1021, 1022, 1030];
  // 3 + 3 covers 5 with two runs; 1010 and 1020 runs (length 3) beat 1001 (length 2).
  assertEquals(suggestUnits(avail, 5), [1010, 1011, 1012, 1020, 1021]);
  assertEquals(suggestUnits(avail, 9), [1001, 1002, 1010, 1011, 1012, 1020, 1021, 1022, 1030]);
});

Deno.test("suggestUnits: not enough is null; zero is empty; order of input is irrelevant", () => {
  assertEquals(suggestUnits([1, 2], 3), null);
  assertEquals(suggestUnits([1, 2], 0), []);
  assertEquals(suggestUnits([1013, 1010, 1012, 1011], 2), [1010, 1011]);
});

// ── the unit fold in applyCustodyActions ─────────────────────────────

function bd(partial: Partial<BookingBreakdown>): BookingBreakdown {
  return {
    quoted: 0, committed: 0, staged: 0, held: 0, ended: 0, lost: 0, damaged: 0, cleaning: 0, maintenance: 0, transit_to_holder: 0, transit_to_owner: 0, lost_unrecovered: 0, damaged_settled: 0,
    ...partial,
  };
}

function sets(partial: Partial<BookingUnitSetsType> = {}): BookingUnitSetsType {
  return { cleaning: [], damaged: [], lost: [], maintenance: [], lost_unrecovered: [], damaged_settled: [], transit_to_holder: [], transit_to_owner: [], held: [], staged: [], ended: [], ...partial };
}

function tracked(breakdown: Partial<BookingBreakdown>, units: Partial<BookingUnitSetsType> = {}) {
  const b = bd(breakdown);
  const quantity = Object.values(b).reduce((s, n) => s + n, 0);
  return { type: "rental" as const, quantity, status: "committed" as const, breakdown: b, units: sets(units) };
}

/** The row each action acts for (ruling 65a). */
const ROW = ["9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48", "testprod100000000000"];
const act = (transition: BookingActionType["transition"], units?: number[], quantity = units?.length ?? 1): BookingActionType =>
  units === undefined ? { transition, quantity, path_source_item: ROW } : { transition, quantity, units, path_source_item: ROW };

Deno.test("units fold: each rung moves its named units between sets", () => {
  const r = applyCustodyActions(tracked({ committed: 3 }), [
    act("committed_to_staged", [1001, 1002, 1003]),
    act("staged_to_held", [1001, 1003]),
  ]);
  assertEquals(r.units, sets({ staged: [1002], held: [1001, 1003] }));
  assertEquals(r.transitions.map((t) => t.units), [[1001, 1002, 1003], [1001, 1003]]);
});

Deno.test("units fold: a mis-typed number is corrected by four actions in one save", () => {
  const before = tracked({ held: 1 }, { held: [1021] });
  before.breakdown.committed = 0;
  const r = applyCustodyActions({ ...before, quantity: 1 }, [
    act("held_to_staged", [1021]),
    act("staged_to_committed", [1021]),
    act("committed_to_staged", [1012]),
    act("staged_to_held", [1012]),
  ]);
  assertEquals(r.breakdown, bd({ held: 1 }));
  assertEquals(r.units, sets({ held: [1012] }));
});

Deno.test("units fold: a booking that is not unit-tracked names no units, and is unchanged by the fold", () => {
  const bulk = { type: "rental" as const, quantity: 2, status: "committed" as const, breakdown: bd({ committed: 2 }) };
  assertEquals(applyCustodyActions(bulk, [act("committed_to_staged", undefined, 2)]).units, null);
  assertThrows(() => applyCustodyActions(bulk, [act("committed_to_staged", [1, 2])]), CustodyRefusal, "not unit-tracked");
  assertThrows(
    () => applyCustodyActions({ ...bulk, units: null }, [act("committed_to_staged", [1, 2])]),
    CustodyRefusal,
    "not unit-tracked",
  );
});

Deno.test("units fold: a tracked booking's action must name its units", () => {
  assertThrows(
    () => applyCustodyActions(tracked({ committed: 2 }), [act("committed_to_staged", undefined, 2)]),
    CustodyRefusal,
    "must name the units",
  );
});

Deno.test("units fold: a unit not in the source set is refused, beyond the untracked count", () => {
  const b = tracked({ held: 2 }, { held: [1001, 1002] });
  assertThrows(() => applyCustodyActions(b, [act("held_to_ended", [1003])]), CustodyRefusal, "has 0 untracked");
  assertThrows(() => applyCustodyActions(b, [act("held_to_ended", [1001, 1001], 2)]), CustodyRefusal, "out of order or twice");
});

Deno.test("units fold: an untracked count (a conversion's) is drawn on by naming units the booking does not hold", () => {
  // 3 prepped, 1 named: 2 untracked prepped units physically on the shelf.
  const b = tracked({ staged: 3 }, { staged: [1001] });
  assertEquals(untrackedUnitCount(b, "staged", true), 2);
  const r = applyCustodyActions(b, [act("staged_to_held", [1001, 1007, 1008])]);
  assertEquals(r.units, sets({ held: [1001, 1007, 1008] }));
  assertThrows(
    () => applyCustodyActions(b, [act("staged_to_held", [1001, 1007, 1008, 1009], 4)]),
    CustodyRefusal,
    "holds 3",
  );
  assertThrows(() => applyCustodyActions(b, [act("staged_to_held", [1006, 1007, 1008])]), CustodyRefusal, "has 2 untracked");
});

Deno.test("units fold: only an unprep of untracked prepped units may omit units", () => {
  const b = tracked({ staged: 3 }, { staged: [1001] });
  const r = applyCustodyActions(b, [act("staged_to_committed", undefined, 2)]);
  assertEquals(r.breakdown.staged, 1);
  assertEquals(r.units, sets({ staged: [1001] }));
  assertThrows(() => applyCustodyActions(b, [act("staged_to_committed", undefined, 3)]), CustodyRefusal, "only for untracked");
  assertThrows(
    () => applyCustodyActions(tracked({ held: 2 }), [act("held_to_ended", undefined, 2)]),
    CustodyRefusal,
    "must name the units",
  );
});

Deno.test("units fold: a unit is in one of a booking's sets at a time, so a returned unit cannot be re-prepped onto it", () => {
  const b = tracked({ committed: 1, ended: 1 }, { ended: [1001] });
  assertThrows(() => applyCustodyActions(b, [act("committed_to_staged", [1001])]), CustodyRefusal, "holds it in ended");
  assertEquals(applyCustodyActions(b, [act("committed_to_staged", [1002])]).units, sets({ staged: [1002], ended: [1001] }));
});

// ── the roster fold, against the booking fold ────────────────────────

const PRODUCT = fid("walkie");
const SHELF = fid("shelf1");
const OTHER_SHELF = fid("shelf2");
const RECORD = fid("record1");
const BOOKING = bookingId(fid("order1"), PRODUCT, legUid("leg1"));
const SESSION = "0b6c5f3e-7a2d-4c1e-9f8a-3d2b1c0e9f8a";
/** The booking's one row: every booking-scoped movement names it, and a prepped roster entry records it. */
const ROSTER_ROW = [legUid("leg1"), PRODUCT];

const place = (collection: "locations" | "bookings" | "out-of-service", uid: string) => ({ collection, uid });

/**
 * The movement a transition records, as the api's booking writer shapes it:
 * places by the type's contract, one line, the record in `sources[]` for a flag.
 */
function movementFor(t: CustodyTransition, shelf = SHELF): RosterMovement {
  const contract = MOVEMENT_CONTRACTS[MOVEMENT_KINDS[t.code].type];
  const side = (kinds: readonly string[], key: string) => {
    if (kinds.includes("bookings") && (key === "held" || !kinds.includes("locations"))) return place("bookings", BOOKING);
    if (kinds.includes("out-of-service") && key === "lost") return place("out-of-service", RECORD);
    if (kinds.includes("locations")) return place("locations", shelf);
    return null;
  };
  const lines: MovementLineType[] = contract.places === null ? [] : [{
    quantity: t.quantity,
    location: { from: side(contract.places.from, t.from), to: side(contract.places.to, t.to) },
    units: t.units,
  }];
  const flags = ["damaged", "cleaning", "maintenance"].includes(t.to);
  return {
    uid: `${SESSION}|${t.code}|${BOOKING}`,
    type: MOVEMENT_KINDS[t.code].type,
    ladder: movementKindLadder(t.code),
    uid_booking: BOOKING,
    path_source_item: ROSTER_ROW,
    custody: { from: t.from, to: t.to },
    service: t.service,
    lines,
    units: t.units.map((n) => ({ uid_unit: `unit-${n}`, number: n, serial_number: null })),
    sources: flags ? [{ collection: "out-of-service", uid: RECORD }] : [],
  };
}

function shelfRoster(numbers: number[], shelf = SHELF): RosterUnits {
  return Object.fromEntries(numbers.map((n) => [
    String(n),
    { state: "shelf" as const, uid_location: shelf, flag: null, uid_out_of_service: null },
  ]));
}

/** The roster's view of ONE booking, as the booking's own sets spell it. */
function rosterSetsFor(roster: RosterUnits) {
  const prepped: number[] = [];
  const out: number[] = [];
  for (const [k, e] of Object.entries(roster)) {
    if (e.state === "prepped" && e.uid_booking === BOOKING) prepped.push(Number(k));
    if (e.state === "out" && e.uid_booking === BOOKING) out.push(Number(k));
  }
  return { staged: normalizeUnitSet(prepped), held: normalizeUnitSet(out) };
}

Deno.test("foldRosterUnits agrees with applyCustodyActions on the same actions", () => {
  let booking = tracked({ committed: 4 });
  let roster = shelfRoster([1001, 1002, 1003, 1004, 1005]);
  const saves: BookingActionType[][] = [
    [act("committed_to_staged", [1001, 1002, 1003])],
    [act("staged_to_held", [1001, 1002])],
    [act("held_to_ended", [1001]), act("held_to_damaged", [1002])],
    // A correction: 1003 was never the radio that left; 1005 was.
    [act("staged_to_committed", [1003]), act("committed_to_staged", [1005]), act("staged_to_held", [1005])],
    [act("committed_to_staged", [1004])],
  ];
  for (const actions of saves) {
    const applied = applyCustodyActions(booking, actions);
    for (const t of applied.transitions) roster = foldRosterUnits(roster, movementFor(t));
    booking = { ...booking, breakdown: applied.breakdown, units: applied.units! };
    const view = rosterSetsFor(roster);
    assertEquals(view.staged, booking.units.staged);
    assertEquals(view.held, booking.units.held);
  }
  assertEquals(booking.units, sets({ staged: [1004], held: [1005], ended: [1001], damaged: [1002] }));
  assertEquals(roster["1001"], { state: "shelf", uid_location: SHELF, flag: null, uid_out_of_service: null });
  assertEquals(roster["1002"], { state: "shelf", uid_location: SHELF, flag: "damaged", uid_out_of_service: RECORD });
  assertEquals(roster["1003"], { state: "shelf", uid_location: SHELF, flag: null, uid_out_of_service: null });
  assertEquals(Object.keys(roster).length, 5, "custody never adds or removes an active number");
});

Deno.test("foldRosterUnits: a lost unit stands away at its record, and its undo brings it back", () => {
  let roster: RosterUnits = { "1001": { state: "out", uid_booking: BOOKING } };
  const lost = applyCustodyActions(tracked({ held: 1 }, { held: [1001] }), [act("held_to_lost", [1001])]);
  roster = foldRosterUnits(roster, movementFor(lost.transitions[0]));
  assertEquals(roster["1001"], { state: "away", uid_out_of_service: RECORD });
  const undo = applyCustodyActions(tracked({ lost: 1 }, { lost: [1001] }), [act("lost_to_held", [1001])]);
  roster = foldRosterUnits(roster, movementFor(undo.transitions[0]));
  assertEquals(roster["1001"], { state: "out", uid_booking: BOOKING });
});

Deno.test("foldRosterUnits refuses a unit that is not where the movement says", () => {
  const prep = applyCustodyActions(tracked({ committed: 1 }), [act("committed_to_staged", [1001])]).transitions[0];
  // Not on the roster at all.
  assertThrows(() => foldRosterUnits({}, movementFor(prep)), RosterFoldError, "not on the roster");
  // Flagged on its shelf: never offered for prep.
  const flagged: RosterUnits = {
    "1001": { state: "shelf", uid_location: SHELF, flag: "cleaning", uid_out_of_service: RECORD },
  };
  assertThrows(() => foldRosterUnits(flagged, movementFor(prep)), RosterFoldError, "flagged cleaning");
  // Out on another booking.
  const elsewhere: RosterUnits = { "1001": { state: "out", uid_booking: "someone-else" } };
  const checkIn = applyCustodyActions(tracked({ held: 1 }, { held: [1001] }), [act("held_to_ended", [1001])]).transitions[0];
  assertThrows(() => foldRosterUnits(elsewhere, movementFor(checkIn)), RosterFoldError, "out on someone-else");
  // On a different shelf from the one the line leaves.
  const prepped = applyCustodyActions(tracked({ committed: 1 }), [act("committed_to_staged", [1001])]).transitions[0];
  const otherShelf = foldRosterUnits(shelfRoster([1001], OTHER_SHELF), movementFor(prepped, OTHER_SHELF));
  const checkOut = applyCustodyActions(tracked({ staged: 1 }, { staged: [1001] }), [act("staged_to_held", [1001])])
    .transitions[0];
  assertThrows(() => foldRosterUnits(otherShelf, movementFor(checkOut, SHELF)), RosterFoldError, "prepped on");
});

Deno.test("foldRosterUnits: an unattributed_out unit (a conversion's) checks in from any booking", () => {
  const roster: RosterUnits = { "1001": { state: "unattributed_out" } };
  const checkIn = applyCustodyActions(tracked({ held: 1 }), [act("held_to_ended", [1001])]).transitions[0];
  assertEquals(
    foldRosterUnits(roster, movementFor(checkIn))["1001"],
    { state: "shelf", uid_location: SHELF, flag: null, uid_out_of_service: null },
  );
});

// ── the rebook pair (rental extension) ──

const LEG_B = bookingId(fid("order1"), PRODUCT, legUid("leg2"));

/** A rebook half as the api's extension route shapes it: no lines, the counterpart in `sources[]`. */
function rebook(
  type: "rebook_out" | "rebook_in",
  numbers: number[],
  subject: string,
  counterpart: string,
  bucket: CustodyStage = "held",
): RosterMovement {
  return {
    uid: `${SESSION}|${type}|${subject}`,
    type,
    ladder: "outbound",
    uid_booking: subject,
    custody: type === "rebook_out" ? { from: bucket, to: null } : { from: null, to: bucket },
    service: null,
    lines: [],
    units: numbers.map((n) => ({ uid_unit: `unit-${n}`, number: n, serial_number: null })),
    sources: [{ collection: "bookings", uid: counterpart }],
  };
}

Deno.test("foldRosterUnits: a rebook pair re-points units that stay out from booking A to booking B", () => {
  const start: RosterUnits = {
    "1001": { state: "out", uid_booking: BOOKING },
    "1002": { state: "out", uid_booking: BOOKING },
    "1003": { state: "out", uid_booking: BOOKING },
  };
  const afterOut = foldRosterUnits(start, rebook("rebook_out", [1001, 1002], BOOKING, LEG_B));
  assertEquals(afterOut, start, "rebook_out only checks; the unit is still on A until B takes it");
  const afterIn = foldRosterUnits(afterOut, rebook("rebook_in", [1001, 1002], LEG_B, BOOKING));
  assertEquals(afterIn, {
    "1001": { state: "out", uid_booking: LEG_B },
    "1002": { state: "out", uid_booking: LEG_B },
    "1003": { state: "out", uid_booking: BOOKING },
  });
});

Deno.test("foldRosterUnits: the rebook pair folds A's half first, and refuses a unit not out on the booking it leaves", () => {
  const start: RosterUnits = { "1001": { state: "out", uid_booking: BOOKING } };
  // B's half first moves the unit, so A's half then finds it on B.
  const inFirst = foldRosterUnits(start, rebook("rebook_in", [1001], LEG_B, BOOKING));
  assertThrows(
    () => foldRosterUnits(inFirst, rebook("rebook_out", [1001], BOOKING, LEG_B)),
    RosterFoldError,
    `out on ${LEG_B}`,
  );
  // A returned unit is on a shelf, not out: neither half takes it.
  const shelf = shelfRoster([1001]);
  assertThrows(() => foldRosterUnits(shelf, rebook("rebook_out", [1001], BOOKING, LEG_B)), RosterFoldError, "on shelf");
  assertThrows(() => foldRosterUnits(shelf, rebook("rebook_in", [1001], LEG_B, BOOKING)), RosterFoldError, "on shelf");
});

Deno.test("foldRosterUnits: an unattributed_out unit (a conversion residue) rebooks onto B, as a check-in may take one off any booking", () => {
  const start: RosterUnits = { "1001": { state: "unattributed_out" }, "1002": { state: "out", uid_booking: BOOKING } };
  const afterOut = foldRosterUnits(start, rebook("rebook_out", [1001, 1002], BOOKING, LEG_B));
  assertEquals(afterOut, start, "rebook_out only checks");
  assertEquals(foldRosterUnits(afterOut, rebook("rebook_in", [1001, 1002], LEG_B, BOOKING)), {
    "1001": { state: "out", uid_booking: LEG_B },
    "1002": { state: "out", uid_booking: LEG_B },
  });
  // Still one order: B's half first writes the unit down on B, and A's half then refuses it.
  const inFirst = foldRosterUnits(start, rebook("rebook_in", [1001], LEG_B, BOOKING));
  assertThrows(() => foldRosterUnits(inFirst, rebook("rebook_out", [1001], BOOKING, LEG_B)), RosterFoldError, `out on ${LEG_B}`);
});

Deno.test("foldRosterUnits: the SUBRENT rebook pair (ruling 57) moves nothing the roster records, and refuses a unit no longer on it", () => {
  // A stocked rented-in unit may be on a shelf, at a record, or out with a
  // customer on an OUTBOUND booking; the roster never names the inbound booking.
  const start: RosterUnits = {
    ...shelfRoster([1001]),
    "1002": { state: "out", uid_booking: BOOKING },
    "1003": { state: "away", uid_out_of_service: "record-1" },
  };
  const half = (code: "subrent_rebook_out" | "subrent_rebook_in", numbers: number[]): RosterMovement => ({
    uid: `${SESSION}|${code}|po:${PRODUCT}:leg`,
    type: MOVEMENT_KINDS[code].type,
    ladder: "inbound",
    uid_booking: `po:${PRODUCT}:leg`,
    custody: code === "subrent_rebook_out" ? { from: "held", to: null } : { from: null, to: "held" },
    service: null,
    lines: [],
    units: numbers.map((n) => ({ uid_unit: `unit-${n}`, number: n, serial_number: null })),
    sources: [{ collection: "bookings", uid: "po:other:leg" }],
  });
  assertEquals(foldRosterUnits(start, half("subrent_rebook_out", [1001, 1002, 1003])), start);
  assertEquals(foldRosterUnits(start, half("subrent_rebook_in", [1001, 1002, 1003])), start);
  // A unit already sent back (off the roster) cannot be rebooked.
  assertThrows(() => foldRosterUnits(start, half("subrent_rebook_in", [1004])), RosterFoldError, "not on the roster");
  assertThrows(() => foldRosterUnits(start, half("subrent_rebook_out", [1001, 1001])), RosterFoldError, "twice");
});

Deno.test("foldRosterUnits: a terminal rebook pair moves no unit — the roster comes back as the same object", () => {
  const start: RosterUnits = {
    ...shelfRoster([1001]),
    "1002": { state: "away", uid_out_of_service: "record-1" },
    "1003": { state: "shelf", uid_location: SHELF, flag: "cleaning", uid_out_of_service: "record-2" },
  };
  const snapshot = structuredClone(start);
  for (const bucket of ["ended", "lost", "cleaning"] as const) {
    const numbers = bucket === "ended" ? [1001] : bucket === "lost" ? [1002] : [1003];
    assert(foldRosterUnits(start, rebook("rebook_out", numbers, BOOKING, LEG_B, bucket)) === start, bucket);
    assert(foldRosterUnits(start, rebook("rebook_in", numbers, LEG_B, BOOKING, bucket)) === start, bucket);
  }
  assertEquals(start, snapshot);
});

Deno.test("foldRosterUnits: a terminal rebook accepts a written-off unit, which is absent from the roster", () => {
  const start = shelfRoster([1001]);
  assert(foldRosterUnits(start, rebook("rebook_out", [1009], BOOKING, LEG_B, "lost")) === start);
  assert(foldRosterUnits(start, rebook("rebook_in", [1009], LEG_B, BOOKING, "lost")) === start);
});

Deno.test("foldRosterUnits: a terminal rebook refuses a unit the roster holds with a booking — it did not come back", () => {
  const start: RosterUnits = {
    "1001": { state: "out", uid_booking: BOOKING },
    "1002": { state: "prepped", uid_booking: BOOKING, path_source_item: ROSTER_ROW, uid_location: SHELF },
    "1003": { state: "unattributed_out" },
  };
  assertThrows(() => foldRosterUnits(start, rebook("rebook_out", [1001], BOOKING, LEG_B, "ended")), RosterFoldError, `out on ${BOOKING}`);
  assertThrows(() => foldRosterUnits(start, rebook("rebook_in", [1001], LEG_B, BOOKING, "ended")), RosterFoldError, `out on ${BOOKING}`);
  assertThrows(() => foldRosterUnits(start, rebook("rebook_out", [1002], BOOKING, LEG_B, "damaged")), RosterFoldError, "prepped on");
  assertThrows(() => foldRosterUnits(start, rebook("rebook_in", [1003], LEG_B, BOOKING, "maintenance")), RosterFoldError, "unrecorded booking");
});

Deno.test("foldRosterUnits: a rebook of prepped units is refused — only a complete order carries custody this way", () => {
  const start: RosterUnits = { "1001": { state: "prepped", uid_booking: BOOKING, path_source_item: ROSTER_ROW, uid_location: SHELF } };
  assertThrows(() => foldRosterUnits(start, rebook("rebook_out", [1001], BOOKING, LEG_B, "staged")), RosterFoldError, "staged custody");
  assertThrows(() => foldRosterUnits(start, rebook("rebook_in", [1001], LEG_B, BOOKING, "staged")), RosterFoldError, "staged custody");
});

Deno.test("foldRosterUnits: rebook_in must name exactly one counterpart booking", () => {
  const start: RosterUnits = { "1001": { state: "out", uid_booking: BOOKING } };
  const none = { ...rebook("rebook_in", [1001], LEG_B, BOOKING), sources: [] };
  assertThrows(() => foldRosterUnits(start, none), RosterFoldError, "found 0");
  const self = { ...rebook("rebook_in", [1001], LEG_B, BOOKING), sources: [{ collection: "bookings" as const, uid: LEG_B }] };
  assertThrows(() => foldRosterUnits(start, self), RosterFoldError, "found 0");
});

function ownership(code: MovementKindCode, numbers: number[], from: string | null, to: string | null): RosterMovement {
  return {
    uid: `${SESSION}|${code}|${PRODUCT}`,
    type: MOVEMENT_KINDS[code].type,
    ladder: null,
    uid_booking: null,
    custody: null,
    service: null,
    lines: [{
      quantity: numbers.length,
      location: { from: from === null ? null : place("locations", from), to: to === null ? null : place("locations", to) },
      units: numbers,
    }],
    units: numbers.map((n) => ({ uid_unit: `unit-${n}`, number: n, serial_number: null })),
    sources: [],
  };
}

Deno.test("foldRosterUnits: ownership in adds an active number, ownership out removes it", () => {
  let roster: RosterUnits = {};
  roster = foldRosterUnits(roster, ownership("purchase", [1001, 1002], null, SHELF));
  assertEquals(Object.keys(roster), ["1001", "1002"]);
  assertThrows(
    () => foldRosterUnits(roster, ownership("find", [1002], null, SHELF)),
    RosterFoldError,
    "from outside CFS",
  );
  roster = foldRosterUnits(roster, ownership("adjustment_decrease", [1001], SHELF, null));
  assertEquals(Object.keys(roster), ["1002"]);
  roster = foldRosterUnits(roster, ownership("transfer", [1002], SHELF, OTHER_SHELF));
  assertEquals(roster["1002"], { state: "shelf", uid_location: OTHER_SHELF, flag: null, uid_out_of_service: null });
});

Deno.test("foldRosterUnits: a movement naming no units leaves the roster untouched; a line naming the wrong count is refused", () => {
  const roster = shelfRoster([1001]);
  const none = { ...ownership("purchase", [], null, SHELF), lines: [] };
  assert(foldRosterUnits(roster, none) === roster);
  const bad = ownership("adjustment_decrease", [1001], SHELF, null);
  bad.lines[0] = { ...bad.lines[0], quantity: 2 };
  assertThrows(() => foldRosterUnits(roster, bad), RosterFoldError, "exactly its quantity");
});

Deno.test("foldRosterUnits does not mutate its input", () => {
  const roster = shelfRoster([1001]);
  const snapshot = structuredClone(roster);
  foldRosterUnits(roster, ownership("adjustment_decrease", [1001], SHELF, null));
  assertEquals(roster, snapshot);
});

// ── a missed trip (backdated-custody Phase B item 6) ─────────────────

const TRIP_SESSION = "5d1e2c3b-4a59-4f68-8e7d-6c5b4a392817";
const B_SESSION = "7e6d5c4b-3a29-4f18-9e07-d6c5b4a39281";
const TRIP_OUTCOME_IDS = ["held_to_ended", "held_to_lost", "held_to_damaged", "held_to_cleaning", "held_to_maintenance"] as const;

/** The movements of one save, as the api writes them: one session, the booking named. */
function sessionOf(
  actions: BookingActionType[],
  opts: { booking?: string; session?: string; from?: Partial<BookingBreakdown>; units?: Partial<BookingUnitSetsType> } = {},
): RosterSessionMovement[] {
  const booking = opts.booking ?? BOOKING;
  const applied = applyCustodyActions(tracked(opts.from ?? { committed: 2 }, opts.units ?? {}), actions);
  return applied.transitions.map((t) => {
    const m = movementFor(t);
    const at = (p: DocSourceType | null) => (p?.collection === "bookings" ? place("bookings", booking) : p);
    return {
      ...m,
      uid: m.uid.replace(BOOKING, booking),
      uid_booking: booking,
      uuid_session: opts.session ?? TRIP_SESSION,
      lines: m.lines.map((l) => ({ ...l, location: { from: at(l.location.from), to: at(l.location.to) } })),
    };
  });
}

/** A missed trip on unit 1001: prep, check-out, and the outcome, in one save. */
const tripOf = (outcome: typeof TRIP_OUTCOME_IDS[number]) =>
  sessionOf([act("committed_to_staged", [1001]), act("staged_to_held", [1001]), act(outcome, [1001])]);

/** Unit 1001 out on LEG_B today, through B's own prep and check-out. */
const bCheckOut = () =>
  sessionOf([act("committed_to_staged", [1001]), act("staged_to_held", [1001])], { booking: LEG_B, session: B_SESSION });

Deno.test("foldRosterSession: a trip whose unit is still on the shelf folds exactly as movement by movement", () => {
  for (const outcome of TRIP_OUTCOME_IDS) {
    const trip = tripOf(outcome);
    const stepwise = trip.reduce(foldRosterUnits, shelfRoster([1001]));
    assertEquals(foldRosterSession(shelfRoster([1001]), trip), stepwise, outcome);
  }
});

Deno.test("foldRosterSession: a trip whose unit is out on B today — a return passes, a loss and every flag refuse", () => {
  const outOnB = bCheckOut().reduce(foldRosterUnits, shelfRoster([1001]));
  assertEquals(outOnB["1001"], { state: "out", uid_booking: LEG_B });
  // Movement by movement, every outcome is refused at the check-out.
  for (const outcome of TRIP_OUTCOME_IDS) {
    assertThrows(() => tripOf(outcome).reduce(foldRosterUnits, outOnB), RosterFoldError, `out on ${LEG_B}`);
  }
  assertEquals(foldRosterSession(outOnB, tripOf("held_to_ended")), outOnB, "a clean return to the shelf it left nets to nothing");
  assertThrows(() => foldRosterSession(outOnB, tripOf("held_to_lost")), RosterFoldError, "cannot have gone lost");
  for (const outcome of ["held_to_damaged", "held_to_cleaning", "held_to_maintenance"] as const) {
    assertThrows(() => foldRosterSession(outOnB, tripOf(outcome)), RosterFoldError, "must have ended before that check-out");
  }
});

Deno.test("foldRosterSession: a return that lands on another shelf than the trip left is the movement-by-movement refusal", () => {
  const outOnB = bCheckOut().reduce(foldRosterUnits, shelfRoster([1001]));
  const trip = tripOf("held_to_ended");
  const last = trip[trip.length - 1];
  const moved = [...trip.slice(0, -1), {
    ...last,
    lines: last.lines.map((l) => ({ ...l, location: { ...l.location, to: place("locations", OTHER_SHELF) } })),
  }];
  assertThrows(() => foldRosterSession(outOnB, moved), RosterFoldError, `out on ${LEG_B}`);
});

Deno.test("foldRosterSession: units off the trip fold as they always have, in the same save", () => {
  const roster = { ...bCheckOut().reduce(foldRosterUnits, shelfRoster([1001])), ...shelfRoster([1002]) };
  const save = sessionOf([
    act("committed_to_staged", [1001, 1002]),
    act("staged_to_held", [1001, 1002]),
    act("held_to_ended", [1001]),
  ]);
  const next = foldRosterSession(roster, save);
  assertEquals(next["1001"], { state: "out", uid_booking: LEG_B }, "the trip unit is where B left it");
  assertEquals(next["1002"], { state: "out", uid_booking: BOOKING }, "the other unit went out and stayed out");
});

Deno.test("foldRosterSession: a replay of [B's check-out, A's trip] in recorded order reproduces the writer's roster", () => {
  // The writer: B's save, then A's save, each folded as its own group.
  const written = foldRosterSession(foldRosterSession(shelfRoster([1001]), bCheckOut()), tripOf("held_to_ended"));
  // The replay (`replayOrder`, recorded order) folds the same groups in the same order.
  const replayed = [bCheckOut(), tripOf("held_to_ended")].reduce(foldRosterSession, shelfRoster([1001]));
  assertEquals(replayed, written);
  assertEquals(replayed["1001"], { state: "out", uid_booking: LEG_B });
});

Deno.test("foldRosterSession: a check-out and its outcome in DIFFERENT sessions are not a trip", () => {
  const outOnB = bCheckOut().reduce(foldRosterUnits, shelfRoster([1001]));
  const out = sessionOf([act("committed_to_staged", [1001]), act("staged_to_held", [1001])]);
  const back = sessionOf([act("held_to_ended", [1001])], { session: B_SESSION, from: { held: 1 }, units: { held: [1001] } });
  assertThrows(() => foldRosterSession(outOnB, [...out, ...back]), RosterFoldError, `out on ${LEG_B}`);
});

// ── serialAt ─────────────────────────────────────────────────────────

type HistoryEntry = {
  serial_number: string | null;
  start: string;
  end: string | null;
  reason: "initial" | "replaced" | "corrected" | "subrented";
  supplier?: SupplierSnapshotType | null;
};
function history(...entries: HistoryEntry[]) {
  return {
    serial_history: entries.map((e) => ({ supplier: null, ...e, uid_movement: null, notes: "", changed_by: { uid: "u1" } })),
  };
}
const LOSS = "2025-04-17T12:00:00.000-05:00";

Deno.test("serialAt: a serial recorded AFTER the loss is still that radio's", () => {
  // The walkie's serials were pasted 2026-10-07, after most of its losses.
  const unit = history({ serial_number: "902ZAE5968", start: "2026-10-07T09:00:00.000-05:00", end: null, reason: "initial" });
  assertEquals(serialAt(unit, LOSS), "902ZAE5968");
});

Deno.test("serialAt: a replacement after the loss does not rename the lost radio", () => {
  const unit = history(
    { serial_number: "902ZAE3358", start: "2024-01-05T09:00:00.000-06:00", end: "2025-10-16T16:00:00.000-05:00", reason: "initial" },
    { serial_number: "902EBQP559", start: "2025-10-16T16:00:00.000-05:00", end: null, reason: "replaced" },
  );
  assertEquals(serialAt(unit, LOSS), "902ZAE3358");
  assertEquals(serialAt(unit, "2025-11-01T09:00:00.000-05:00"), "902EBQP559");
  assertEquals(serialAt(unit, null), "902EBQP559");
});

Deno.test("serialAt: a correction after the loss fixes the same radio's serial", () => {
  const unit = history(
    { serial_number: "902ZAE59G8", start: "2024-01-05T09:00:00.000-06:00", end: "2026-10-07T09:00:00.000-05:00", reason: "initial" },
    { serial_number: "902ZAE5968", start: "2026-10-07T09:00:00.000-05:00", end: null, reason: "corrected" },
  );
  assertEquals(serialAt(unit, LOSS), "902ZAE5968");
});

Deno.test("serialAt: a written-off radio's closed entry still answers; no history answers null", () => {
  const unit = history(
    { serial_number: "902ZAE5968", start: "2024-01-05T09:00:00.000-06:00", end: "2026-01-02T09:00:00.000-06:00", reason: "initial" },
  );
  assertEquals(serialAt(unit, LOSS), "902ZAE5968");
  assertEquals(serialAt(history(), LOSS), null);
});

Deno.test("serialAt: a `subrented` entry is a device boundary — a vendor's device never answers for the CFS-era unit", () => {
  // A CFS-owned hotspot A held the number, went vacant, and Vision's device B
  // was later subrented in on the same number.
  const unit = history(
    { serial_number: "IMEI-A", start: "2026-01-05T09:00:00.000-06:00", end: "2026-05-01T09:00:00.000-05:00", reason: "initial" },
    {
      serial_number: "IMEI-B",
      start: "2026-06-01T09:00:00.000-05:00",
      end: null,
      reason: "subrented",
      supplier: supplierSnapshot({ uid: "VisionComms000000000", name: "Vision" }),
    },
  );
  assertEquals(serialAt(unit, "2026-03-01T09:00:00.000-06:00"), "IMEI-A");
  assertEquals(serialAt(unit, "2026-07-01T09:00:00.000-05:00"), "IMEI-B");
  // Without the boundary, the vendor's later serial would have answered for A's spell.
  const asInitial = history(
    { serial_number: "IMEI-A", start: "2026-01-05T09:00:00.000-06:00", end: "2026-05-01T09:00:00.000-05:00", reason: "initial" },
    { serial_number: "IMEI-B", start: "2026-06-01T09:00:00.000-05:00", end: null, reason: "initial" },
  );
  assertEquals(serialAt(asInitial, "2026-03-01T09:00:00.000-06:00"), "IMEI-B", "the control: no boundary, wrong device");
});

// ── ownership ────────────────────────────────────────────────────────

Deno.test("unitOwnership / unitSupplier: the OPEN entry's supplier decides, never the reason", () => {
  const vision = supplierSnapshot({ uid: "VisionComms000000000", name: "Vision" });
  const rented = history({ serial_number: null, start: "2026-06-01T09:00:00.000-05:00", end: null, reason: "subrented", supplier: vision });
  assertEquals(unitSupplier(rented), vision);
  assertEquals(unitOwnership(rented), "supplier");
  // A correction on a vendor unit keeps its supplier while its reason is `corrected`.
  const corrected = history(
    { serial_number: "IMEI-X", start: "2026-06-01T09:00:00.000-05:00", end: "2026-06-02T09:00:00.000-05:00", reason: "subrented", supplier: vision },
    { serial_number: "IMEI-Y", start: "2026-06-02T09:00:00.000-05:00", end: null, reason: "corrected", supplier: vision },
  );
  assertEquals(unitOwnership(corrected), "supplier");
  // Owned: explicit null, and an entry stored before the field existed.
  assertEquals(unitOwnership(history({ serial_number: "SN", start: "2026-01-01T09:00:00.000-06:00", end: null, reason: "initial", supplier: null })), "cfs");
  assertEquals(unitOwnership(history({ serial_number: "SN", start: "2026-01-01T09:00:00.000-06:00", end: null, reason: "initial" })), "cfs");
  // A vacant ex-vendor number: its CLOSED entry's supplier does not make it the vendor's.
  const vacant = history({ serial_number: "IMEI-X", start: "2026-06-01T09:00:00.000-05:00", end: "2026-07-01T09:00:00.000-05:00", reason: "subrented", supplier: vision });
  assertEquals(unitSupplier(vacant), null);
  assertEquals(unitOwnership(vacant), "cfs");
});

Deno.test("serialAt: a number first minted for a replacement after the instant held no radio then", () => {
  const unit = history({ serial_number: "902EBQP671", start: "2025-10-16T16:00:00.000-05:00", end: null, reason: "replaced" });
  assertEquals(serialAt(unit, LOSS), null);
});

Deno.test("foldRosterUnits: a sale's unit lost in transit names a unit off the roster and changes nothing (decision 5)", () => {
  const sale = { ...tracked({ held: 1 }, { held: [1001] }), type: "sale" as const };
  const lost = applyCustodyActions(sale, [act("held_to_lost", [1001])]).transitions[0];
  assertEquals(lost.code, "sale_lost");
  // The sale removed 1001 from the roster; the loss leaves it removed.
  const roster: RosterUnits = { "1002": { state: "out", uid_booking: BOOKING } };
  assertEquals(foldRosterUnits(roster, movementFor(lost)), roster);
  // A unit still on the roster cannot be the customer's.
  assertThrows(
    () => foldRosterUnits({ "1001": { state: "out", uid_booking: BOOKING } }, movementFor(lost)),
    RosterFoldError,
    "roster still holds it",
  );
  // The rental's loss is NOT this arm: its unit is on the roster and moves.
  const rentalLost = applyCustodyActions(tracked({ held: 1 }, { held: [1001] }), [act("held_to_lost", [1001])]).transitions[0];
  assertEquals(
    foldRosterUnits({ "1001": { state: "out", uid_booking: BOOKING } }, movementFor(rentalLost))["1001"],
    { state: "away", uid_out_of_service: RECORD },
  );
});

Deno.test("rosterUnitsForBucket: a loss bucket offers only the named records' units, a shelf bucket only unflagged units (G11 (g))", () => {
  const roster: RosterUnits = {
    "1": { state: "shelf", uid_location: SHELF, flag: null, uid_out_of_service: null },
    "2": { state: "shelf", uid_location: OTHER_SHELF, flag: null, uid_out_of_service: null },
    "3": { state: "shelf", uid_location: SHELF, flag: "damaged", uid_out_of_service: RECORD },
    "4": { state: "shelf", uid_location: SHELF, flag: "damaged", uid_out_of_service: "another" },
    "5": { state: "away", uid_out_of_service: RECORD },
    "6": { state: "away", uid_out_of_service: "another" },
    "7": { state: "unattributed_out" },
  };
  assertEquals(unflaggedShelfUnits(roster), [1, 2]);
  assertEquals(unflaggedShelfUnits(roster, SHELF), [1]);
  assertEquals(rosterUnitsForBucket(roster, "committed"), [1, 2]);
  assertEquals(rosterUnitsForBucket(roster, "held"), [7]);
  const records = new Set([RECORD]);
  assertEquals(rosterUnitsForBucket(roster, "lost", { records }), [5], "another record's away unit is not offered");
  assertEquals(rosterUnitsForBucket(roster, "damaged", { records }), [3]);
  assertEquals(rosterUnitsForBucket(roster, "damaged", { records, location: OTHER_SHELF }), []);
  assertEquals(rosterUnitsForBucket(roster, "lost"), [], "no record named, nothing offered");
});

// ── The roster boundaries: enroll / unenroll (api-cloudrun#1254, #1253) ──

/** An in-place roster boundary: each group is (place, numbers). */
function boundary(
  type: "enroll" | "unenroll",
  groups: Array<[ReturnType<typeof place>, number[]]>,
  service: RosterMovement["service"] = null,
): RosterMovement {
  const numbers = groups.flatMap(([, ns]) => ns).sort((a, b) => a - b);
  return {
    uid: `${SESSION}|${type}|${PRODUCT}`,
    type,
    ladder: null,
    uid_booking: null,
    custody: null,
    service,
    lines: groups.map(([p, ns]) => ({ quantity: ns.length, location: { from: p, to: p }, units: ns })),
    units: numbers.map((n) => ({ uid_unit: `unit-${n}`, number: n, serial_number: null })),
    sources: service === null ? [] : [{ collection: "out-of-service", uid: RECORD }],
  };
}

Deno.test("enroll: numbers units where they stand — shelf, flagged shelf, away, and a booking as unattributed_out", () => {
  let roster: RosterUnits = {};
  roster = foldRosterUnits(roster, boundary("enroll", [[place("locations", SHELF), [1001, 1002]], [place("bookings", BOOKING), [1003]]]));
  roster = foldRosterUnits(
    roster,
    boundary("enroll", [[place("locations", OTHER_SHELF), [1004]], [place("out-of-service", RECORD), [1005]]], {
      from: "damaged",
      to: "damaged",
    }),
  );
  assertEquals(roster, {
    "1001": { state: "shelf", uid_location: SHELF, flag: null, uid_out_of_service: null },
    "1002": { state: "shelf", uid_location: SHELF, flag: null, uid_out_of_service: null },
    "1003": { state: "unattributed_out" },
    "1004": { state: "shelf", uid_location: OTHER_SHELF, flag: "damaged", uid_out_of_service: RECORD },
    "1005": { state: "away", uid_out_of_service: RECORD },
  });
});

Deno.test("enroll: a number already on the roster is refused", () => {
  const roster = shelfRoster([1001]);
  assertThrows(
    () => foldRosterUnits(roster, boundary("enroll", [[place("locations", SHELF), [1001]]])),
    RosterFoldError,
    "already on shelf",
  );
});

Deno.test("enroll of 0 and unenroll of 0 leave the roster as it is", () => {
  const zero = (type: "enroll" | "unenroll"): RosterMovement => ({ ...boundary(type, []), lines: [], units: [] });
  assertEquals(foldRosterUnits({}, zero("enroll")), {});
  assertEquals(foldRosterUnits({}, zero("unenroll")), {});
});

Deno.test("unenroll: retires units from where they stand, and refuses one that is elsewhere", () => {
  let roster: RosterUnits = foldRosterUnits({}, boundary("enroll", [[place("locations", SHELF), [1001, 1002]]]));
  roster = foldRosterUnits(roster, boundary("enroll", [[place("out-of-service", RECORD), [1003]]], { from: "lost", to: "lost" }));
  assertThrows(
    () => foldRosterUnits(roster, boundary("unenroll", [[place("locations", OTHER_SHELF), [1001]]])),
    RosterFoldError,
    "retires unit 1001",
  );
  roster = foldRosterUnits(roster, boundary("unenroll", [[place("locations", SHELF), [1001, 1002]]]));
  roster = foldRosterUnits(roster, boundary("unenroll", [[place("out-of-service", RECORD), [1003]]], { from: "lost", to: "lost" }));
  assertEquals(roster, {});
});

Deno.test("two intervals fold from empty: enroll → custody → unenroll → enroll fresh numbers", () => {
  let roster: RosterUnits = foldRosterUnits({}, boundary("enroll", [[place("locations", SHELF), [1001, 1002]]]));
  roster = foldRosterUnits(roster, ownership("transfer", [1002], SHELF, OTHER_SHELF));
  roster = foldRosterUnits(roster, boundary("unenroll", [[place("locations", SHELF), [1001]], [place("locations", OTHER_SHELF), [1002]]]));
  assertEquals(roster, {});
  roster = foldRosterUnits(roster, boundary("enroll", [[place("locations", SHELF), [1003, 1004]]]));
  assertEquals(Object.keys(roster), ["1003", "1004"]);
});

// ── Staging (api-cloudrun#1302) ──────────────────────────────────

const STAGING_BACK = fid("stageback");
const STAGING_VAN = fid("stagevan");

/** A movement with explicit lines, for the place moves `movementFor` cannot spell. */
function placed(
  code: MovementKindCode,
  custody: RosterMovement["custody"],
  numbers: number[],
  from: string,
  to: string,
  uid_booking: string | null = BOOKING,
): RosterMovement {
  return {
    uid: `${SESSION}|${code}|${uid_booking ?? "none"}`,
    type: MOVEMENT_KINDS[code].type,
    ladder: uid_booking === null ? null : movementKindLadder(code),
    uid_booking,
    ...(uid_booking === null ? {} : { path_source_item: ROSTER_ROW }),
    custody,
    service: null,
    lines: [{ quantity: numbers.length, location: { from: place("locations", from), to: place("locations", to) }, units: numbers }],
    units: numbers.map((n) => ({ uid_unit: `unit-${n}`, number: n, serial_number: null })),
    sources: [],
  };
}

Deno.test("foldRosterUnits: a lined prep stages a unit (prepped@staging), a restage moves it, an unprep shelves it", () => {
  let roster = shelfRoster([1001, 1002]);
  roster = foldRosterUnits(roster, placed("prep", { from: "committed", to: "staged" }, [1001], SHELF, STAGING_BACK));
  assertEquals(roster["1001"], { state: "prepped", uid_booking: BOOKING, path_source_item: ROSTER_ROW, uid_location: STAGING_BACK });
  assertEquals(roster["1002"], shelfRoster([1002])["1002"], "the other unit stays on the shelf");

  // Restage: a transfer naming the booking. No custody — the unit stays prepped.
  roster = foldRosterUnits(roster, placed("transfer", null, [1001], STAGING_BACK, STAGING_VAN));
  assertEquals(roster["1001"], { state: "prepped", uid_booking: BOOKING, path_source_item: ROSTER_ROW, uid_location: STAGING_VAN });

  roster = foldRosterUnits(roster, placed("unprep", { from: "staged", to: "committed" }, [1001], STAGING_VAN, SHELF));
  assertEquals(roster["1001"], shelfRoster([1001])["1001"]);
});

Deno.test("foldRosterUnits: a restage moves only the booking's prepped units, from where they are", () => {
  const staged = foldRosterUnits(
    shelfRoster([1001, 1002]),
    placed("prep", { from: "committed", to: "staged" }, [1001], SHELF, STAGING_BACK),
  );
  // Shelf stock is not the booking's staged unit.
  assertThrows(
    () => foldRosterUnits(staged, placed("transfer", null, [1002], SHELF, STAGING_VAN)),
    RosterFoldError,
    "the unit is on shelf",
  );
  // Not where the line says it leaves from.
  assertThrows(
    () => foldRosterUnits(staged, placed("transfer", null, [1001], STAGING_VAN, SHELF)),
    RosterFoldError,
  );
  // Another booking's restage cannot take it.
  const other = bookingId(fid("order2"), PRODUCT, legUid("leg1"));
  assertThrows(
    () => foldRosterUnits(staged, placed("transfer", null, [1001], STAGING_BACK, STAGING_VAN, other)),
    RosterFoldError,
  );
  // A plain transfer (no booking) still cannot move a prepped unit.
  assertThrows(
    () => foldRosterUnits(staged, placed("transfer", null, [1001], STAGING_BACK, STAGING_VAN, null)),
    RosterFoldError,
  );
  // And it still moves shelf stock, as before.
  const moved = foldRosterUnits(staged, placed("transfer", null, [1002], SHELF, STAGING_VAN, null));
  assertEquals(moved["1002"], shelfRoster([1002], STAGING_VAN)["1002"]);
});

Deno.test("untrackedUnitCount: a stored null is 0 unseeded and the whole bucket seeded (core#135)", () => {
  const b = { breakdown: { ...tracked({ held: 3 }).breakdown }, units: null };
  assertEquals(untrackedUnitCount(b, "held", false), 0);
  assertEquals(untrackedUnitCount(b, "held", true), 3);
  // A stated set is read the same either way.
  const t = tracked({ held: 3 }, { held: [1001] });
  assertEquals(untrackedUnitCount(t, "held", false), 2);
  assertEquals(untrackedUnitCount(t, "held", true), 2);
});

Deno.test("foldRosterUnits: a lineless out-of-service step names units and changes nothing (rulings 212, 226, 325)", () => {
  const lineless = (code: MovementKindCode, from: CustodyStage, to: CustodyStage, numbers: number[]): RosterMovement => ({
    uid: `${SESSION}|${code}|${BOOKING}`,
    type: MOVEMENT_KINDS[code].type,
    ladder: movementKindLadder(code),
    uid_booking: BOOKING,
    path_source_item: ROSTER_ROW,
    custody: { from, to },
    service: null,
    lines: [],
    units: numbers.map((n) => ({ uid_unit: `unit-${n}`, number: n, serial_number: null })),
    sources: [{ collection: "out-of-service", uid: RECORD }],
  });
  const roster: RosterUnits = {
    "1001": { state: "away", uid_out_of_service: RECORD },
    "1002": { state: "out", uid_booking: BOOKING },
  };
  // Outbound: not getting it back, found, and their undos. The unit is at its record, or already gone with its supplier.
  for (const [code, from, to] of [
    ["mark_unrecovered", "lost", "lost_unrecovered"],
    ["mark_unrecovered_undo", "lost_unrecovered", "lost"],
    ["back_in_service", "lost", "ended"],
    ["back_in_service_undo", "ended", "lost"],
  ] as const) {
    assertEquals(foldRosterUnits(roster, lineless(code, from, to, [1001])), roster, code);
    assertEquals(foldRosterUnits(roster, lineless(code, from, to, [1009])), roster, `${code}, off the roster`);
    assertThrows(() => foldRosterUnits(roster, lineless(code, from, to, [1002])), RosterFoldError, "out on");
  }
  // The hire's half: wherever the unit stands, a customer's hands included, but on the roster.
  for (const [code, from, to] of [
    ["subrent_lost", "held", "lost"],
    ["subrent_damaged_undo", "damaged", "held"],
    ["subrent_reclassify", "damaged", "cleaning"],
    ["receipt_back_in_service", "cleaning", "held"],
  ] as const) {
    assertEquals(foldRosterUnits(roster, lineless(code, from, to, [1001, 1002])), roster, code);
    assertThrows(() => foldRosterUnits(roster, lineless(code, from, to, [1009])), RosterFoldError, "not on the roster");
  }
  assertThrows(() => foldRosterUnits(roster, lineless("subrent_lost", "held", "lost", [1001, 1001])), RosterFoldError, "twice");
});

Deno.test("ruling 235: a hired unit joins a roster opened at its first receipt, and leaves it when it goes back; a Buy's does too", () => {
  const step = (code: string, type: RosterMovement["type"], from: boolean, numbers: number[]): RosterMovement => ({
    uid: `${SESSION}|${code}|${BOOKING}`,
    type,
    ladder: "inbound",
    uid_booking: BOOKING,
    custody: from ? { from: "held", to: "ended" } : { from: "committed", to: "staged" },
    service: null,
    lines: [{ quantity: numbers.length, location: from ? { from: place("locations", SHELF), to: null } : { from: null, to: place("locations", SHELF) }, units: numbers }],
    units: numbers.map((n) => ({ uid_unit: `unit-${n}`, number: n, serial_number: null })),
    sources: [],
  });
  const opened = foldRosterUnits({}, { ...boundary("enroll", []), lines: [], units: [] });
  for (const [inCode, inType, outCode, outType] of [
    ["subrent_in", "rented_in", "subrent_out", "rented_out"],
    ["purchase", "purchase", "purchase_return", "purchase_return"],
  ] as const) {
    const received = foldRosterUnits(opened, step(inCode, inType, false, [1, 2]));
    assertEquals(Object.keys(received), ["1", "2"], inCode);
    const back = foldRosterUnits(received, step(outCode, outType, true, [1]));
    assertEquals(Object.keys(back), ["2"], outCode);
    assertThrows(() => foldRosterUnits(back, step(outCode, outType, true, [1])), RosterFoldError, undefined, "a unit already gone");
  }
});

// ── Serials ──

Deno.test("sameSerial: only letters and digits count, and case does not", () => {
  for (const spelling of ["SN123", "sn-123", " SN 12-3 ", "S/N.123", "ＳＮ１２３"]) {
    assert(sameSerial("SN-12-3", spelling), spelling);
  }
  for (const other of ["SN124", "SN1230", "123"]) assert(!sameSerial("SN-12-3", other), other);
});

Deno.test("serialHolder: the active unit carrying the serial, whatever its spelling", () => {
  const units = [
    { number: 1, status: "vacant" as const, serial_number: null },
    { number: 2, status: "active" as const, serial_number: null },
    { number: 3, status: "active" as const, serial_number: "AB-12" },
  ];
  assertEquals(serialHolder(units, "ab12")?.number, 3);
  assertEquals(serialHolder(units, "ab13"), null);
  assertEquals(serialHolder(units, "AB12", 3), null, "a unit may respell its own serial");
});
