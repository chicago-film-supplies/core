/**
 * Staged claims, per row (api-cloudrun#1553, staging-per-row spec Phase 1):
 * the D3 fold (`stagedClaims`), the D2 three-state booking entry and its
 * refines, the D4 roster row, and the D8 inbound twin.
 *
 * Plan: api-cloudrun#1553 (shipped 2026-11-29; the plan doc is retired, in api-cloudrun's git history).
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  BookingSchema,
  emptyBookingBreakdown,
  type BookingStore,
  CreateStoreTransferInput,
  CUSTODY_LADDERS,
  MOVEMENT_CONTRACTS,
  MOVEMENT_KINDS,
  type MovementKindCode,
  movementKindLadder,
  UnitRosterEntry,
} from "../src/schemas/mod.ts";
import { movementId } from "../src/utils/movements.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import {
  rowMovePairs,
  type StagedClaim,
  type StagedClaimMovement,
  stagedClaims,
  StagedClaimsError,
  startStagedClaims,
  stepStagedClaims,
  finishStagedClaims,
} from "../src/utils/journal.ts";
import { mergeBookingStores, stagedPortion, storeQueryBy } from "../src/utils/allocation.ts";
import { foldRosterUnits, RosterFoldError, type RosterMovement, type RosterUnits } from "../src/utils/units.ts";
import { bookingId, fid, legUid } from "./helpers/ids.ts";
import { mockTimestamp, tsAt } from "./helpers/timestamp.ts";

// ── Fixtures ────────────────────────────────────────────────────────

const ORDER = fid("order1");
const PRODUCT = fid("cord");
const LEG = legUid("leg1");
const B = bookingId(ORDER, PRODUCT, LEG);
const ROW_A = [LEG, fid("groupA"), PRODUCT];
const ROW_B = [LEG, fid("groupB"), PRODUCT];
const ROW_C = [LEG, fid("groupC"), PRODUCT];

const BACK = fid("stagingback");
const FRONT = fid("stagingfront");
const VAN = fid("stagingvan");
const SHELF = fid("shelf1");
const SHELF2 = fid("shelf2");

const loc = (uid: string) => ({ collection: "locations" as const, uid });
const atBooking = { collection: "bookings" as const, uid: B };

let seq = 0;
const T0 = Date.parse("2026-11-20T12:00:00.000Z");

/** One movement, numbered and recorded in call order (post-rebuild, so replay order is record order). */
function mv(
  code: MovementKindCode,
  over: Partial<StagedClaimMovement> = {},
): StagedClaimMovement {
  seq += 1;
  const iso = new Date(T0 + seq * 1000).toISOString();
  return {
    uid: movementId(`session-${seq}`, code, `m${seq}`),
    type: MOVEMENT_KINDS[code].type,
    ladder: movementKindLadder(code),
    uid_booking: B,
    uuid_session: `session-${seq}`,
    custody: null,
    path_source_item: ROW_A,
    lines: [],
    date: iso,
    number: seq,
    created_at: tsAt(iso),
    ...over,
  };
}

const line = (quantity: number, from: string | null, to: string | null) => ({
  quantity,
  location: { from: from === null ? null : loc(from), to: to === null ? null : loc(to) },
});

/** A prep of `q` from SHELF into a staging location, for `row`. */
const prep = (q: number, to: string, row = ROW_A) =>
  mv("prep", { custody: { from: "committed", to: "staged" }, path_source_item: row, lines: [line(q, SHELF, to)] });

/** A check-out of `q` prepped units from `from`, for `row`. */
const checkOut = (q: number, from: string, row = ROW_A) =>
  mv("check_out", {
    custody: { from: "staged", to: "held" },
    path_source_item: row,
    lines: [{ quantity: q, location: { from: loc(from), to: atBooking } }],
  });

const claim = (path: string[], uid_location: string, quantity: number): StagedClaim => ({
  uid_booking: B,
  path_source_item: path,
  uid_location,
  quantity,
});

// ── The staging stage ───────────────────────────────────────────────

Deno.test("both ladders stage at `staged` (the one stage vocabulary; STAGING_KEY retired at W2 C10)", () => {
  assertEquals(CUSTODY_LADDERS.outbound.staging, "staged");
  assertEquals(CUSTODY_LADDERS.inbound.staging, "staged");
});

// ── The fold, per custody state end ────────────────────────────────

Deno.test("stagedClaims: each custody state end — a staging prep claims, a check-out, an unprep and their undo move the row's claim", () => {
  const journal = [
    prep(5, BACK),
    checkOut(2, BACK),
    mv("unprep", { custody: { from: "staged", to: "committed" }, lines: [line(1, BACK, SHELF)] }),
    mv("check_out_undo", {
      custody: { from: "held", to: "staged" },
      lines: [{ quantity: 1, location: { from: atBooking, to: loc(FRONT) } }],
    }),
  ];
  const r = stagedClaims("outbound", journal);
  assertEquals(r.claims, [claim(ROW_A, BACK, 2), claim(ROW_A, FRONT, 1)]);
  assertEquals(r.clamped, []);
  assertEquals(r.crossRow, []);
  assertEquals(r.unrowed, []);
});

// ── Claims at any location (shelf-free-count S5) ────────────────────

Deno.test("stagedClaims: an in-place `L → L` prep claims at the SHELF L; a lineless prep claims nothing", () => {
  const r = stagedClaims("outbound", [
    mv("prep", { custody: { from: "committed", to: "staged" }, lines: [line(3, SHELF, SHELF)] }),
    mv("prep", { custody: { from: "committed", to: "staged" }, lines: [] }),
  ]);
  assertEquals(r.claims, [claim(ROW_A, SHELF, 3)]);
});

Deno.test("stagedClaims: a prep onto a storage shelf, and its unprep in place, claim and release at that shelf", () => {
  const r = stagedClaims("outbound", [
    mv("prep", { custody: { from: "committed", to: "staged" }, lines: [line(3, SHELF2, SHELF)] }),
    mv("unprep", { custody: { from: "staged", to: "committed" }, lines: [line(2, SHELF, SHELF)] }),
  ]);
  assertEquals(r.claims, [claim(ROW_A, SHELF, 1)]);
  assertEquals(r.clamped, []);
});

Deno.test("stagedClaims: a check-out undo onto a storage shelf claims there (F7)", () => {
  const r = stagedClaims("outbound", [
    mv("check_out_undo", {
      custody: { from: "held", to: "staged" },
      lines: [{ quantity: 2, location: { from: atBooking, to: loc(SHELF) } }],
    }),
  ]);
  assertEquals(r.claims, [claim(ROW_A, SHELF, 2)]);
});

Deno.test("stagedClaims: an inbound receipt straight onto a storage shelf claims there (S5), and its put-away in place releases it", () => {
  const r = stagedClaims("inbound", [
    mv("purchase", { custody: { from: "committed", to: "staged" }, lines: [line(4, null, SHELF)] }),
    mv("put_away", { custody: { from: "staged", to: "held" }, lines: [line(1, SHELF, SHELF)] }),
  ]);
  assertEquals(r.claims, [claim(ROW_A, SHELF, 3)]);
  assertEquals(r.clamped, []);
});

Deno.test("stagedClaims: two rows of one booking claim separately at ONE location", () => {
  const r = stagedClaims("outbound", [prep(2, BACK, ROW_A), prep(3, BACK, ROW_B)]);
  assertEquals(r.claims, [claim(ROW_A, BACK, 2), claim(ROW_B, BACK, 3)]);
});

// ── The clamp ───────────────────────────────────────────────────────

Deno.test("stagedClaims: a lineless prep then a staging check-out derives 0, and the clamp is reported", () => {
  const lineless = mv("prep", { custody: { from: "committed", to: "staged" }, lines: [] });
  const out = checkOut(62, BACK);
  const r = stagedClaims("outbound", [lineless, out]);
  assertEquals(r.claims, []);
  assertEquals(r.clamped, [{ movement: out.uid, uid_booking: B, path_source_item: ROW_A, uid_location: BACK, quantity: 62 }]);
});

Deno.test("stagedClaims: a check-out of staged units no lined movement claimed derives 0", () => {
  // A historical lineless prep's units, checked out before the backfill places them.
  const r = stagedClaims("outbound", [checkOut(4, BACK)]);
  assertEquals(r.claims, []);
  assertEquals(r.clamped.map((c) => c.quantity), [4]);
});

Deno.test("stagedClaims: a sale drawing FREE staging stock derives 0 and leaves an unrelated claim alone", () => {
  const r = stagedClaims("outbound", [
    prep(2, BACK, ROW_B),
    // A sale of reserved units straight off the staging shelf: custody never
    // leaves `prepped`, so no claim moves.
    mv("sale", {
      custody: { from: "committed", to: "held" },
      lines: [{ quantity: 3, location: { from: loc(BACK), to: atBooking } }],
    }),
  ]);
  assertEquals(r.claims, [claim(ROW_B, BACK, 2)]);
  assertEquals(r.clamped, []);
});

// ── The cross-row draw (ruling 2) ───────────────────────────────────

Deno.test("stagedClaims: a check-out beyond its row's claim takes OTHER rows' claims at that location, in row order, and says so", () => {
  const preps = [prep(1, BACK, ROW_A), prep(2, BACK, ROW_C), prep(2, BACK, ROW_B)];
  const out = checkOut(4, BACK, ROW_A);
  const r = stagedClaims("outbound", [...preps, out]);
  // A takes its own 1, then B's 2 (B sorts before C), then 1 of C's.
  assertEquals(r.claims, [claim(ROW_C, BACK, 1)]);
  assertEquals(r.crossRow.map((d) => [d.from_path_source_item.join("/"), d.quantity]), [
    [ROW_B.join("/"), 2],
    [ROW_C.join("/"), 1],
  ]);
  assertEquals(r.clamped, []);
});

Deno.test("stagedClaims: a draw never takes a claim at ANOTHER location", () => {
  const r = stagedClaims("outbound", [prep(2, FRONT, ROW_B), checkOut(1, BACK, ROW_A)]);
  assertEquals(r.claims, [claim(ROW_B, FRONT, 2)]);
  assertEquals(r.clamped.map((c) => c.quantity), [1]);
});

// ── The restage ─────────────────────────────────────────────────────

Deno.test("stagedClaims: a restage moves its OWN row's claim between staging locations, never another row's", () => {
  const preps = [prep(2, BACK, ROW_A), prep(4, BACK, ROW_B)];
  const restage = mv("transfer", { custody: null, path_source_item: ROW_A, lines: [line(3, BACK, VAN)] });
  const r = stagedClaims("outbound", [...preps, restage]);
  // Row A held 2 at BACK: those 2 move; the third is clamped, and B keeps its 4.
  assertEquals(r.claims, [claim(ROW_A, VAN, 2), claim(ROW_B, BACK, 4)]);
  assertEquals(r.clamped.map((c) => [c.movement, c.quantity]), [[restage.uid, 1]]);
  assertEquals(r.crossRow, []);
});

Deno.test("stagedClaims: a transfer naming no booking moves no claim", () => {
  const r = stagedClaims("outbound", [prep(2, BACK), mv("transfer", { uid_booking: null, lines: [line(2, BACK, VAN)] })]);
  assertEquals(r.claims, [claim(ROW_A, BACK, 2)]);
});

// ── Row moves (D3a) ─────────────────────────────────────────────────

/** The pair halves `rowMovePairs` emits, as stored movements in one session. */
function rowMoveJournal(
  ladder: "outbound" | "inbound",
  moves: { from: string[]; to: string[] }[],
  heldByRow: Map<string, number>,
  session: string,
): StagedClaimMovement[] {
  const key = CUSTODY_LADDERS[ladder].staging;
  const nets = new Map([...heldByRow].map(([k, n]) => [k, { ...emptyBookingBreakdown(), [key]: n }]));
  return rowMovePairs(ladder, moves, nets).map((h) =>
    mv(h.code, { custody: h.custody, path_source_item: h.path_source_item, uuid_session: session })
  );
}

for (const ladder of ["outbound", "inbound"] as const) {
  const key = CUSTODY_LADDERS[ladder].staging;
  const into = ladder === "outbound"
    ? (q: number, to: string, row: string[]) => prep(q, to, row)
    : (q: number, to: string, row: string[]) =>
      mv("purchase", { custody: { from: "committed", to: "staged" }, path_source_item: row, lines: [line(q, null, to)] });

  Deno.test(`stagedClaims: an equal-quantity row-move swap carries each row's claims to its new path (${ladder})`, () => {
    // A holds 2 at BACK, B holds 2 at FRONT. The rows swap paths: A's units
    // must land on B's path and B's on A's, at their OWN sites.
    const journal = [
      into(2, BACK, ROW_A),
      into(2, FRONT, ROW_B),
      ...rowMoveJournal(ladder, [{ from: ROW_A, to: ROW_B }, { from: ROW_B, to: ROW_A }], new Map([
        [ROW_A.join("/"), 2],
        [ROW_B.join("/"), 2],
      ]), "swap-session"),
    ];
    assertEquals(journal.filter((m) => m.custody?.from === key || m.custody?.to === key).length, 6);
    const r = stagedClaims(ladder, journal);
    assertEquals(r.claims, [claim(ROW_A, FRONT, 2), claim(ROW_B, BACK, 2)]);
  });
}

Deno.test("stagedClaims: a path re-occupied after a move holds only what moves in later", () => {
  const journal = [
    prep(2, BACK, ROW_A),
    ...rowMoveJournal("outbound", [{ from: ROW_A, to: ROW_B }], new Map([[ROW_A.join("/"), 2]]), "move-1"),
    // A new row later takes path A and preps its own unit.
    prep(1, FRONT, ROW_A),
  ];
  const r = stagedClaims("outbound", journal);
  assertEquals(r.claims, [claim(ROW_A, FRONT, 1), claim(ROW_B, BACK, 2)]);
});

Deno.test("stagedClaims: a row-move in half with no out half in its session is refused", () => {
  const lone = mv("row_move_in", { custody: { from: null, to: "staged" }, path_source_item: ROW_B, uuid_session: "x" });
  assertThrows(() => stagedClaims("outbound", [lone]), StagedClaimsError, "has no");
});

Deno.test("stagedClaims: a row-move pair on another key moves no claim", () => {
  const journal = [
    prep(2, BACK, ROW_A),
    mv("row_move_out", { custody: { from: "held", to: null }, path_source_item: ROW_A, uuid_session: "k" }),
    mv("row_move_in", { custody: { from: null, to: "held" }, path_source_item: ROW_B, uuid_session: "k" }),
  ];
  assertEquals(stagedClaims("outbound", journal).claims, [claim(ROW_A, BACK, 2)]);
});

// ── Refusals and order ──────────────────────────────────────────────

Deno.test("stagedClaims: a rebook half carrying the staging key is refused on either ladder", () => {
  assertThrows(
    () => stagedClaims("outbound", [mv("rebook_out", { custody: { from: "staged", to: null } })]),
    StagedClaimsError,
    "cannot carry",
  );
  assertThrows(
    () => stagedClaims("inbound", [mv("subrent_rebook_in", { custody: { from: null, to: "staged" } })]),
    StagedClaimsError,
    "cannot carry",
  );
  // An `out` rebook is the extension's ordinary business.
  assertEquals(stagedClaims("outbound", [mv("rebook_out", { custody: { from: "held", to: null } })]).claims, []);
});

Deno.test("stagedClaims: a movement of the OTHER ladder moves no claim", () => {
  const receive = mv("purchase", { custody: { from: "committed", to: "staged" }, lines: [line(2, null, BACK)] });
  assertEquals(stagedClaims("outbound", [receive]).claims, []);
  assertEquals(stagedClaims("inbound", [prep(2, BACK)]).claims, []);
});

Deno.test("stagedClaims: a movement that would move claims but names no row is reported, not attributed", () => {
  const unrowed = mv("prep", { custody: { from: "committed", to: "staged" }, path_source_item: undefined, lines: [line(1, SHELF, BACK)] });
  const r = stagedClaims("outbound", [unrowed]);
  assertEquals(r.claims, []);
  assertEquals(r.unrowed, [unrowed.uid]);
});

Deno.test("stagedClaims: shuffled input gives identical output", () => {
  const journal = [
    prep(3, BACK, ROW_A),
    prep(2, FRONT, ROW_B),
    checkOut(4, BACK, ROW_A),
    ...rowMoveJournal("outbound", [{ from: ROW_B, to: ROW_C }], new Map([[ROW_B.join("/"), 2]]), "shuffle"),
    mv("transfer", { custody: null, path_source_item: ROW_C, lines: [line(1, FRONT, VAN)] }),
  ];
  const expected = stagedClaims("outbound", journal);
  assertEquals(expected.claims, [claim(ROW_C, FRONT, 1), claim(ROW_C, VAN, 1)]);
  for (let i = 0; i < 20; i++) {
    const shuffled = [...journal].sort(() => Math.random() - 0.5);
    assertEquals(stagedClaims("outbound", shuffled), expected);
  }
});

Deno.test("stepStagedClaims from stored claims equals the whole-journal fold (the lever's incremental path)", () => {
  const head = [prep(3, BACK, ROW_A), prep(2, BACK, ROW_B)];
  const tail = [checkOut(4, BACK, ROW_A)];
  const whole = stagedClaims("outbound", [...head, ...tail]);
  const state = startStagedClaims(stagedClaims("outbound", head).claims);
  for (const m of tail) stepStagedClaims("outbound", state, m);
  assertEquals(finishStagedClaims(state).claims, whole.claims);
});

// ── stagedPortion: claims only (D2, hard cutover) ───────────────────

const store = (...locations: BookingStore["locations"]): BookingStore => ({
  uid_store: fid("store1"),
  name: "Main",
  default: true,
  quantity: locations.reduce((n, l) => n + l.quantity, 0),
  locations,
});

Deno.test("stagedPortion: a claim is staged whole and a null plan entry never, even at a staging location", () => {
  const r = stagedPortion({
    stores: [store(
      { uid_location: BACK, name: "Back", quantity: 3, path_source_item: ROW_A },
      { uid_location: BACK, name: "Back", quantity: 2, path_source_item: ROW_B },
      { uid_location: FRONT, name: "Front", quantity: 5, path_source_item: null },
      { uid_location: SHELF, name: "Shelf", quantity: 9, path_source_item: null },
    )],
  });
  assertEquals(r.quantity, 5);
  assertEquals(r.stores[0].locations.map((l) => [l.uid_location, l.quantity, l.path_source_item]), [
    [BACK, 3, ROW_A],
    [BACK, 2, ROW_B],
  ]);
});

// ── mergeBookingStores and the query_by deriver ─────────────────────

Deno.test("mergeBookingStores keys an entry by (location, path): two rows' claims at one location stay two entries", () => {
  const merged = mergeBookingStores(
    [store({ uid_location: BACK, name: "Back", quantity: 2, path_source_item: ROW_A })],
    [store(
      { uid_location: BACK, name: "Back", quantity: 1, path_source_item: ROW_A },
      { uid_location: BACK, name: "Back", quantity: 3, path_source_item: ROW_B },
      { uid_location: BACK, name: "Back", quantity: 4, path_source_item: null },
    )],
  );
  assertEquals(merged.stores[0].locations.map((l) => [l.path_source_item ?? null, l.quantity]), [
    [ROW_A, 3],
    [ROW_B, 3],
    [null, 4],
  ]);
  assertEquals(merged.stores[0].quantity, 10);
  // …and the mirror names BACK once.
  assertEquals(merged.query_by_uid_location, [BACK]);
});

Deno.test("storeQueryBy dedupes each id, in first-seen order", () => {
  const s1 = store(
    { uid_location: BACK, name: "Back", quantity: 1, path_source_item: ROW_A },
    { uid_location: FRONT, name: "Front", quantity: 1, path_source_item: null },
    { uid_location: BACK, name: "Back", quantity: 1, path_source_item: ROW_B },
  );
  assertEquals(storeQueryBy([s1, { ...s1, uid_store: fid("store2"), locations: [] }, s1]), {
    query_by_uid_store: [fid("store1"), fid("store2")],
    query_by_uid_location: [BACK, FRONT],
  });
});

// ── The booking refines (D2) ────────────────────────────────────────

function preppedBooking(prepped: number, locations: BookingStore["locations"]) {
  // `stores` is set AFTER the fixture is built: getTestDoc must parse what it
  // builds, and a refused claim is exactly what these cases construct.
  return { ...bookingWith(prepped), stores: [store(...locations)] };
}

function bookingWith(prepped: number) {
  return getTestDoc(BookingSchema, {
    uid: B,
    ladder: "outbound",
    source: { collection: "orders", uid: ORDER },
    uid_product: PRODUCT,
    type: "sale",
    quantity: prepped,
    quantity_ordered: prepped,
    breakdown: {
      quoted: 0, committed: 0, staged: prepped, held: 0, ended: 0, lost: 0, damaged: 0, cleaning: 0, maintenance: 0,
    },
    destinations: { delivery: { uid: fid("dest1"), address: null }, collection: null },
    uid_destination_delivery: fid("dest1"),
    uid_destination_collection: null,
  }, { now: mockTimestamp });
}

function issuePaths(r: { success: boolean; error?: { issues: { path: PropertyKey[] }[] } }): string[] {
  return r.success ? [] : r.error!.issues.map((i) => i.path.join("."));
}

Deno.test("BookingSchema: all three entry states parse, and claims are checked", () => {
  const ok = preppedBooking(4, [
    { uid_location: BACK, name: "Back", quantity: 2, path_source_item: ROW_A },
    { uid_location: BACK, name: "Back", quantity: 2, path_source_item: ROW_B },
    { uid_location: FRONT, name: "Front", quantity: 9, path_source_item: null },
    { uid_location: VAN, name: "Van", quantity: 9, path_source_item: null },
  ]);
  assertEquals(issuePaths(BookingSchema.safeParse(ok)), []);

  // A hard cutover: an entry that states neither a row nor null is refused.
  const { path_source_item: _drop, ...absent } = ok.stores[0].locations[0];
  const legacy = { ...ok, stores: [{ ...ok.stores[0], locations: [absent, ...ok.stores[0].locations.slice(1)] }] };
  assertEquals(issuePaths(BookingSchema.safeParse(legacy)), ["stores.0.locations.0.path_source_item"]);

  const over = { ...ok, breakdown: { ...ok.breakdown, staged: 3 } };
  assertEquals(issuePaths(BookingSchema.safeParse(over)), ["stores"], "Σ claims ≤ prepped");

  const dup = preppedBooking(4, [
    { uid_location: BACK, name: "Back", quantity: 1, path_source_item: ROW_A },
    { uid_location: BACK, name: "Back", quantity: 1, path_source_item: ROW_A },
  ]);
  assertEquals(issuePaths(BookingSchema.safeParse(dup)), ["stores.0.locations.1.uid_location"]);

  const zero = preppedBooking(4, [{ uid_location: BACK, name: "Back", quantity: 0, path_source_item: ROW_A }]);
  assertEquals(issuePaths(BookingSchema.safeParse(zero)), ["stores.0.locations.0.quantity"]);

  const offRow = preppedBooking(4, [
    { uid_location: BACK, name: "Back", quantity: 1, path_source_item: [LEG, fid("groupA"), fid("other")] },
  ]);
  assertEquals(issuePaths(BookingSchema.safeParse(offRow)), ["stores.0.locations.0.path_source_item"]);
});

Deno.test("BookingSchema (inbound): Σ claims are bounded by RECEIVED", () => {
  const PURCHASE = fid("purchase1");
  const IB = bookingId(PURCHASE, PRODUCT, LEG);
  const doc = (received: number, claimed: number) => ({
    ...getTestDoc(BookingSchema, {
      uid: IB,
      ladder: "inbound",
      source: { collection: "purchases", uid: PURCHASE },
      shortage: null,
      subject: null,
      organization: null,
      uid_product: PRODUCT,
      type: "sale",
      status: "active",
      quantity: 3,
      quantity_ordered: 3,
      breakdown: {
        ...emptyBookingBreakdown(), committed: 3 - received, staged: received,
      },
      destinations: { delivery: { uid: fid("dest1"), address: null }, collection: null },
      uid_destination_delivery: fid("dest1"),
      uid_destination_collection: null,
    }, { now: mockTimestamp }),
    stores: [store({ uid_location: BACK, name: "Back", quantity: claimed, path_source_item: ROW_A })],
  });
  assertEquals(issuePaths(BookingSchema.safeParse(doc(2, 2))), []);
  assertEquals(issuePaths(BookingSchema.safeParse(doc(1, 2))), ["stores"]);
});

// ── The roster (D4) ─────────────────────────────────────────────────

function roster(
  units: RosterMovement["units"],
  { code, ...over }: Partial<RosterMovement> & { code: MovementKindCode },
): RosterMovement {
  return {
    uid: movementId("roster", code, B),
    type: MOVEMENT_KINDS[code].type,
    ladder: movementKindLadder(code),
    uid_booking: B,
    custody: null,
    service: null,
    lines: [],
    units,
    sources: [],
    ...over,
  };
}
const unitsOf = (...ns: number[]) => ns.map((n) => ({ uid_unit: `unit-${n}`, number: n, serial_number: null }));
const shelfOf = (...ns: number[]): RosterUnits =>
  Object.fromEntries(ns.map((n) => [String(n), { state: "shelf" as const, uid_location: SHELF, flag: null, uid_out_of_service: null }]));

Deno.test("foldRosterUnits: a prep names its row on the prepped entry; a row-move pair re-keys it", () => {
  const prepped = foldRosterUnits(shelfOf(1, 2, 3), roster(unitsOf(1, 2), {
    code: "prep",
    custody: { from: "committed", to: "staged" },
    path_source_item: ROW_A,
    lines: [{ quantity: 2, location: { from: loc(SHELF), to: loc(BACK) }, units: [1, 2] }],
  }));
  assertEquals(prepped["1"], { state: "prepped", uid_booking: B, path_source_item: ROW_A, uid_location: BACK });

  const out = roster(unitsOf(1, 2), { code: "row_move_out", custody: { from: "staged", to: null }, path_source_item: ROW_A });
  assertEquals(foldRosterUnits(prepped, out), prepped, "the out half only checks");
  const moved = foldRosterUnits(
    foldRosterUnits(prepped, out),
    roster(unitsOf(1, 2), { code: "row_move_in", custody: { from: null, to: "staged" }, path_source_item: ROW_B }),
  );
  assertEquals(moved["2"], { state: "prepped", uid_booking: B, path_source_item: ROW_B, uid_location: BACK });
  assertEquals(moved["3"], prepped["3"], "an unnamed unit is untouched");
});

Deno.test("foldRosterUnits: a prep naming no row, and a restage of another row's unit, are refused", () => {
  assertThrows(
    () =>
      foldRosterUnits(shelfOf(1), roster(unitsOf(1), {
        code: "prep",
        custody: { from: "committed", to: "staged" },
        lines: [{ quantity: 1, location: { from: loc(SHELF), to: loc(BACK) }, units: [1] }],
      })),
    RosterFoldError,
    "for no row",
  );
  const prepped: RosterUnits = { "1": { state: "prepped", uid_booking: B, path_source_item: ROW_A, uid_location: BACK } };
  const restage = (row: string[]) =>
    roster(unitsOf(1), {
      code: "transfer",
      path_source_item: row,
      lines: [{ quantity: 1, location: { from: loc(BACK), to: loc(FRONT) }, units: [1] }],
    });
  assertThrows(() => foldRosterUnits(prepped, restage(ROW_B)), RosterFoldError);
  assertEquals(foldRosterUnits(prepped, restage(ROW_A))["1"], {
    state: "prepped",
    uid_booking: B,
    path_source_item: ROW_A,
    uid_location: FRONT,
  });
});

Deno.test("foldRosterUnits: a row-move out half naming a unit of ANOTHER row, or a non-prepped key, is refused", () => {
  const prepped: RosterUnits = { "1": { state: "prepped", uid_booking: B, path_source_item: ROW_A, uid_location: BACK } };
  assertThrows(
    () => foldRosterUnits(prepped, roster(unitsOf(1), { code: "row_move_out", custody: { from: "staged", to: null }, path_source_item: ROW_B })),
    RosterFoldError,
    "prepped for row",
  );
  assertThrows(
    () => foldRosterUnits(prepped, roster(unitsOf(1), { code: "row_move_out", custody: { from: "held", to: null }, path_source_item: ROW_A })),
    RosterFoldError,
    "only a prepped row move names units",
  );
});

Deno.test("UnitRosterEntry: a prepped entry names a row, and the row must be on its booking", () => {
  assert(UnitRosterEntry.safeParse({ state: "prepped", uid_booking: B, path_source_item: ROW_A, uid_location: BACK }).success);
  assertEquals(issuePaths(UnitRosterEntry.safeParse({ state: "prepped", uid_booking: B, uid_location: BACK })), ["path_source_item"]);
  const off = UnitRosterEntry.safeParse({
    state: "prepped",
    uid_booking: B,
    path_source_item: [LEG, fid("other")],
    uid_location: BACK,
  });
  assertEquals(issuePaths(off), ["path_source_item"]);
});

// ── The inbound restage twin (D8) ───────────────────────────────────

Deno.test("receipt_transfer: on the INBOUND ladder, a `transfer`; its booking is required by its code (ruling 222)", () => {
  assertEquals(movementKindLadder("receipt_transfer"), "inbound");
  assertEquals(movementKindLadder("transfer"), "outbound");
  assertEquals(MOVEMENT_KINDS.receipt_transfer.type, "transfer");
  const c = MOVEMENT_CONTRACTS.transfer;
  // The type's booking is optional (an outbound transfer may name none); the
  // inbound code's is required, by the per-code rule in `checkMovementKind`.
  assertEquals([c.custody, c.booking, c.service, c.units], ["forbidden", "optional", "nullable", "allowed"]);
  assertEquals(c.places, { from: ["locations"], to: ["locations"] });
});

Deno.test("receipt_transfer: moves the named purchase row's received claims, never another row's", () => {
  const receive = (q: number, row: string[]) =>
    mv("purchase", { custody: { from: "committed", to: "staged" }, path_source_item: row, lines: [line(q, null, BACK)] });
  const r = stagedClaims("inbound", [
    receive(2, ROW_A),
    receive(3, ROW_B),
    mv("receipt_transfer", { custody: null, path_source_item: ROW_A, lines: [line(2, BACK, FRONT)] }),
    // A put-away of row B draws B's claim.
    mv("put_away", { custody: { from: "staged", to: "held" }, path_source_item: ROW_B, lines: [line(1, BACK, SHELF)] }),
  ]);
  assertEquals(r.claims, [claim(ROW_A, FRONT, 2), claim(ROW_B, BACK, 2)]);
});

Deno.test("receipt_transfer: the roster moves an unflagged SHELF unit at its from, and refuses one elsewhere", () => {
  const m = roster(unitsOf(7), {
    code: "receipt_transfer",
    path_source_item: ROW_A,
    lines: [{ quantity: 1, location: { from: loc(BACK), to: loc(FRONT) }, units: [7] }],
  });
  const atBack: RosterUnits = { "7": { state: "shelf", uid_location: BACK, flag: null, uid_out_of_service: null } };
  assertEquals(foldRosterUnits(atBack, m)["7"], { state: "shelf", uid_location: FRONT, flag: null, uid_out_of_service: null });
  const atShelf: RosterUnits = { "7": { state: "shelf", uid_location: SHELF, flag: null, uid_out_of_service: null } };
  assertThrows(() => foldRosterUnits(atShelf, m), RosterFoldError);
});

Deno.test("StoreTransferLineInput: one uid_booking names either ladder's booking, never with oos (W2 C13)", () => {
  const base = {
    uid_product: PRODUCT,
    date: "2026-11-20T06:00:00.000-06:00",
    reference: "",
    uuid_session: "0b6c5f3e-7a2d-4c1e-9f8a-3d2b1c0e9f8a",
  };
  const lineWith = (over: Record<string, unknown>) => ({ ...base, lines: [{ from: BACK, to: FRONT, quantity: 1, oos: null, ...over }] });
  const IB = bookingId(fid("purchase1"), PRODUCT, LEG);
  // A purchase's booking restages through the same field as an order's: the booking states its ladder.
  assertEquals(issuePaths(CreateStoreTransferInput.safeParse(lineWith({ uid_booking: IB, path_source_item: ROW_A }))), []);
  assertEquals(issuePaths(CreateStoreTransferInput.safeParse(lineWith({ uid_booking: B, path_source_item: ROW_A }))), []);
  assertEquals(
    issuePaths(CreateStoreTransferInput.safeParse(lineWith({ uid_booking: IB, path_source_item: ROW_A, oos: { uid: fid("record1") } }))),
    ["lines.0.uid_booking"],
  );
  // The retired field is stripped like any unknown key, so it restages nothing: a row with no booking.
  assertEquals(issuePaths(CreateStoreTransferInput.safeParse(lineWith({ uid_booking_inbound: IB, path_source_item: ROW_A }))), ["lines.0.path_source_item"]);
  // A restage names its row, on either ladder (D6, hard cutover) — and only a row of its booking.
  assertEquals(issuePaths(CreateStoreTransferInput.safeParse(lineWith({ uid_booking: B }))), ["lines.0.path_source_item"]);
  assertEquals(issuePaths(CreateStoreTransferInput.safeParse(lineWith({ uid_booking: IB }))), ["lines.0.path_source_item"]);
  assertEquals(issuePaths(CreateStoreTransferInput.safeParse(lineWith({ path_source_item: ROW_A }))), ["lines.0.path_source_item"]);
  assertEquals(
    issuePaths(CreateStoreTransferInput.safeParse(lineWith({ uid_booking: B, path_source_item: [LEG, fid("other")] }))),
    ["lines.0.path_source_item"],
  );
});

// ── ruling 2's warning on the wire: `staged_from_other_rows` ──

Deno.test("staged_from_other_rows: both booking responses carry it, optional, and refuse an empty draw", async () => {
  const { BulkBookingUpdateResponse, UpdateBookingResponse } = await import("../src/schemas/mod.ts");
  const draw = {
    uid: "ord0000000000000000a:prd0000000000000000a:11111111-1111-4111-8111-111111111111",
    path_source_item: ["11111111-1111-4111-8111-111111111111", "g0000000000000000001", "prd0000000000000000a"],
    from_path_source_item: ["11111111-1111-4111-8111-111111111111", "g0000000000000000002", "prd0000000000000000a"],
    uid_location: "loc0000000000000000a",
    quantity: 2,
  };
  const single = { success: true, version: 3, oos_records_written: 0 };
  const bulk = { success: true, oos_records_written: 0, results: [], failures: [], chunks: 1 };
  assert(UpdateBookingResponse.safeParse(single).success, "absent is legal");
  assertEquals(UpdateBookingResponse.parse({ ...single, staged_from_other_rows: [draw] }).staged_from_other_rows, [draw]);
  assertEquals(BulkBookingUpdateResponse.parse({ ...bulk, staged_from_other_rows: [draw] }).staged_from_other_rows, [draw]);
  assert(!UpdateBookingResponse.safeParse({ ...single, staged_from_other_rows: [{ ...draw, quantity: 0 }] }).success);
  assert(!UpdateBookingResponse.safeParse({ ...single, staged_from_other_rows: [{ ...draw, from_path_source_item: [] }] }).success);
});
