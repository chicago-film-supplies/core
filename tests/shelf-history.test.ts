/**
 * The shelf history (backdated-custody Phase B): `shelfFreeDelta` / `shelfFree`
 * (`utils/movements.ts`) and `firstShelfShortfall` (`utils/journal.ts`).
 *
 * `shelfFreeDelta` is checked against the LEDGER APPLIER rather than against a
 * restatement of its rule: the walk is only as good as its agreement with what
 * `applyMovementToLedger` actually does to `store_breakdown`.
 */
import { assert, assertEquals } from "@std/assert";
import {
  applyMovementToLedger,
  movementId,
  negateLines,
  shelfFreeDelta,
  shelfFree,
} from "../src/utils/movements.ts";
import { firstShelfShortfall, type ShelfHistoryStep } from "../src/utils/journal.ts";
import { applyCustodyActions } from "../src/utils/custody.ts";
import {
  BookingAction,
  BulkBookingUpdateResponse,
  HistoryShortfall,
  InboundBookingAction,
  type InventoryLedger,
  MOVEMENT_CONTRACTS,
  MOVEMENT_KINDS,
  type MovementCustodyType,
  type MovementKindCode,
  type MovementLineType,
  type MovementServiceType,
} from "../src/schemas/mod.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const LOC_A = "testloc1000000000000";
const LOC_B = "testloc2000000000000";
const OOS = "testoos1000000000000";
const BOOKING = "testordr100000000000:testitem10000000000x:9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48";

const at = (uid: string) => ({ collection: "locations" as const, uid });
const atOos = { collection: "out-of-service" as const, uid: OOS };
const atBooking = { collection: "bookings" as const, uid: BOOKING };
const line = (
  quantity: number,
  from: MovementLineType["location"]["from"],
  to: MovementLineType["location"]["to"],
): MovementLineType => ({ quantity, location: { from, to } });

const placements = new Map([
  [LOC_A, { uid_store: "teststore10000000000", store_name: "Main", store_default: true, name: "Shelf A", default: true, max: null }],
  [LOC_B, { uid_store: "teststore10000000000", store_name: "Main", store_default: true, name: "Shelf B", default: false, max: null }],
]);

/** 10 units on Shelf A, 2 of them flagged damaged there and 3 staged for a booking; 1 more lost at a record; 3 rented in. */
function ledger(): InventoryLedger {
  return {
    uid: "testprod100000000000",
    uid_product: "testprod100000000000",
    type: "rental",
    stock_method: "bulk",
    quantity_held: 11,
    quantity_in_service: 8,
    quantity_rented_in: 3,
    quantity_out_of_service: 3,
    average_unit_cost: 100,
    total_cost_basis_cents: 80000,
    out_of_service_breakdown: { cleaning: 0, damaged: 2, maintenance: 0, lost: 1 },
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
        quantity_out_of_service: 2,
        quantity_staged: 3,
      }],
    }],
    query_by_uid_store: [],
    query_by_uid_location: [],
    created_at: mockTimestamp,
    updated_at: mockTimestamp,
  };
}

type Fixture = {
  code: MovementKindCode;
  lines: MovementLineType[];
  custody?: MovementCustodyType | null;
  service?: MovementServiceType | null;
};

/** One movement of each shape the applier treats differently. */
const FIXTURES: Fixture[] = [
  { code: "purchase", lines: [line(2, null, at(LOC_A))] },
  { code: "subrent_in", lines: [line(2, null, at(LOC_B))] },
  { code: "check_out", lines: [line(3, at(LOC_A), atBooking)], custody: { from: "staged", to: "held" } },
  { code: "check_in", lines: [line(3, atBooking, at(LOC_B))], custody: { from: "held", to: "ended" } },
  { code: "prep", lines: [line(2, at(LOC_A), at(LOC_B))], custody: { from: "committed", to: "staged" } },
  { code: "transfer", lines: [line(4, at(LOC_A), at(LOC_B))] },
  { code: "flag", lines: [line(1, at(LOC_A), at(LOC_A))], service: { from: null, to: "cleaning" } },
  { code: "flag", lines: [line(2, at(LOC_A), at(LOC_A))], service: { from: "damaged", to: null } },
  { code: "send_away", lines: [line(1, at(LOC_A), atOos)], service: { from: "damaged", to: "damaged" } },
  { code: "mark_lost", lines: [line(1, atBooking, atOos)], custody: { from: "held", to: "lost" }, service: { from: null, to: "lost" } },
  { code: "mark_damaged", lines: [line(1, atBooking, at(LOC_A))], custody: { from: "held", to: "damaged" } },
  { code: "write_off", lines: [line(1, atOos, null)], service: { from: "lost", to: null } },
  { code: "adjustment_decrease", lines: [line(2, at(LOC_A), null)] },
  { code: "enroll", lines: [line(5, at(LOC_A), at(LOC_A))] },
];

function movementOf(f: Fixture) {
  const type = MOVEMENT_KINDS[f.code].type;
  const quantity = f.lines.reduce((s, l) => s + l.quantity, 0);
  return {
    uid: movementId("testsess", f.code, "testprod100000000000"),
    type,
    ownership: MOVEMENT_KINDS[f.code].ownership,
    quantity,
    lines: f.lines,
    cost: MOVEMENT_CONTRACTS[type].cost === "required" ? { amount_cents: 0, unit_cost: 0, unit_costs_cents: [] } : null,
    custody: f.custody ?? null,
    reverses: null,
    service: f.service ?? null,
    // A custody step names its booking on the outbound ladder; a shelf-only movement names none.
    ladder: f.custody ? "outbound" as const : null,
    uid_booking: f.custody ? BOOKING : null,
  };
}

Deno.test("shelfFreeDelta is exactly what applyMovementToLedger does to shelfFree, for every fixture and its reversal", () => {
  const start = ledger();
  const before = shelfFree(start)!;
  assertEquals(before, 5, "10 on the shelf, 2 of them flagged and 3 staged");
  for (const f of FIXTURES) {
    const forward = movementOf(f);
    const reversal = {
      ...forward,
      lines: negateLines(forward.lines),
      service: forward.service === null ? null : { from: forward.service.to, to: forward.service.from },
      custody: forward.custody === null ? null : { from: forward.custody.to, to: forward.custody.from },
    };
    for (const m of [forward, reversal]) {
      const after = applyMovementToLedger(start, m, placements, mockTimestamp).ledger;
      assertEquals(shelfFree(after)! - before, shelfFreeDelta(m), `${f.code} ${m === forward ? "" : "reversed"}`);
    }
  }
});

Deno.test("shelfFreeDelta: a check-out of unprepped units takes units off the shelves while held and in-service do not move", () => {
  const out = movementOf({ code: "check_out", lines: [line(3, at(LOC_A), atBooking)], custody: { from: "committed", to: "held" } });
  const after = applyMovementToLedger(ledger(), out, placements, mockTimestamp).ledger;
  assertEquals(after.quantity_held, 11);
  assertEquals(after.quantity_in_service, 8);
  assertEquals(shelfFreeDelta(out), -3, "which is why the walk cannot read held or in-service");
});

Deno.test("shelfFreeDelta: a count close is null, since the shelves before it cannot be derived", () => {
  assertEquals(shelfFreeDelta({ type: "count_close", lines: [], custody: null, service: null, ladder: null, uid_booking: null }), null);
  assertEquals(shelfFree({ quantity_held: null, store_breakdown: [] }), null);
});

// ── firstShelfShortfall ─────────────────────────────────────────────

const day = (d: number, ms = 0) => new Date(Date.parse(`2026-11-${String(d).padStart(2, "0")}T00:00:00.000-06:00`) + ms)
  .toISOString();
/** A check-out of RESERVED (unprepped) units off Shelf A: free falls by `q`. */
const out = (date: string, q = 1): ShelfHistoryStep => ({
  date,
  type: "check_out",
  lines: [line(q, at(LOC_A), atBooking)],
  custody: { from: "committed", to: "held" },
  service: null,
  ladder: "outbound",
  uid_booking: BOOKING,
});
/** A check-in onto Shelf A: free rises by `q`. */
const back = (date: string, q = 1): ShelfHistoryStep => ({
  date,
  type: "check_in",
  lines: [line(q, atBooking, at(LOC_A))],
  custody: { from: "held", to: "ended" },
  service: null,
  ladder: "outbound",
  uid_booking: BOOKING,
});
/** A shelf-only step: no booking, so nothing is prepped. */
const shelfStep = (date: string, type: ShelfHistoryStep["type"], lines: MovementLineType[]): ShelfHistoryStep => ({
  date,
  type,
  lines,
  custody: null,
  service: null,
  ladder: null,
  uid_booking: null,
});

Deno.test("firstShelfShortfall: the turnaround — A's check-out alone is short from B's check-out on; with A's return, nothing", () => {
  // One unit. B took it out on day 5 and has it today.
  const recorded = [out(day(5))];
  assertEquals(firstShelfShortfall(0, recorded, [out(day(1))]), { as_of: day(5), shortfall: 1 });
  assertEquals(firstShelfShortfall(0, recorded, [out(day(1)), back(day(4))]), null);
});

Deno.test("firstShelfShortfall: steps at one instant are one step, whatever their order", () => {
  const recorded = [out(day(5))];
  // A's return at B's check-out instant: judged after both, never between.
  assertEquals(firstShelfShortfall(0, recorded, [out(day(1)), back(day(5))]), null);
  // One millisecond later, the instant between them is short.
  assertEquals(firstShelfShortfall(0, recorded, [out(day(1)), back(day(5, 1))]), { as_of: day(5), shortfall: 1 });
});

Deno.test("firstShelfShortfall: a history already short is not this request's, but making it shorter is", () => {
  // Today 0. Day 3 a check-out, day 6 a check-in: short by 1 over days 3–6, with nothing this request did.
  const recorded = [out(day(3)), back(day(6))];
  assertEquals(firstShelfShortfall(0, recorded, [back(day(1)), out(day(2))]), null, "a trip before the short spell");
  assertEquals(
    firstShelfShortfall(0, recorded, [out(day(4)), back(day(5))]),
    { as_of: day(4), shortfall: 1 },
    "only the one unit the request adds is reported",
  );
});

Deno.test("firstShelfShortfall: uncounted is null, and so is a request that adds nothing", () => {
  assertEquals(firstShelfShortfall(null, [], [out(day(1))]), null);
  assertEquals(firstShelfShortfall(0, [out(day(5))], []), null);
});

Deno.test("firstShelfShortfall: units rented in count from the day they arrive", () => {
  const subrentIn = shelfStep(day(2), MOVEMENT_KINDS.subrent_in.type, [line(2, null, at(LOC_A))]);
  const subrentOut = shelfStep(day(6), MOVEMENT_KINDS.subrent_out.type, [line(2, at(LOC_A), null)]);
  // Nothing owned; two hired units on the shelf from day 2 to day 6.
  assertEquals(firstShelfShortfall(0, [subrentIn, subrentOut], [out(day(3)), back(day(4))]), null);
  assertEquals(firstShelfShortfall(0, [subrentIn, subrentOut], [out(day(1)), back(day(4))]), { as_of: day(1), shortfall: 1 });
});

Deno.test("firstShelfShortfall: the shortfall is the deepest point from as_of on", () => {
  // Today 0; B took 3 on day 5. The request takes 1 on day 1 and 2 more on day 2, and returns nothing.
  assertEquals(firstShelfShortfall(0, [out(day(5), 3)], [out(day(1)), out(day(2), 2)]), { as_of: day(5), shortfall: 3 });
});

Deno.test("firstShelfShortfall: a count boundary ends the walk, since the product was uncounted before it", () => {
  const counted = shelfStep(day(3), "count_open", [line(5, null, at(LOC_A))]);
  const bought: ShelfHistoryStep = { ...counted, type: "purchase" };
  assertEquals(firstShelfShortfall(5, [bought], [out(day(1)), back(day(2))]), { as_of: day(1), shortfall: 1 });
  assertEquals(firstShelfShortfall(5, [counted], [out(day(1)), back(day(2))]), null);
});

Deno.test("firstShelfShortfall: recorded movements before the request's earliest step are ignored", () => {
  const old = [back(day(1), 50)];
  assert(firstShelfShortfall(0, [...old, out(day(5))], [out(day(3))]) !== null);
  assertEquals(
    firstShelfShortfall(0, [...old, out(day(5))], [out(day(3))]),
    firstShelfShortfall(0, [out(day(5))], [out(day(3))]),
  );
});

// ── the wire ────────────────────────────────────────────────────────

const ROW = ["9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48", "testprod100000000000"];

Deno.test("BookingAction and InboundBookingAction take an optional Chicago-offset date per action", () => {
  const outbound = { transition: "staged_to_held", quantity: 1, path_source_item: ROW };
  const inbound = { transition: "committed_to_staged", quantity: 1, path_source_item: ROW };
  for (const [schema, action] of [[BookingAction, outbound], [InboundBookingAction, inbound]] as const) {
    assert(schema.safeParse(action).success, "absent is the request's date");
    const dated = schema.safeParse({ ...action, date: "2026-11-28T00:00:00.000Z" });
    assert(dated.success);
    assertEquals(dated.data.date, "2026-11-27T18:00:00.000-06:00", "normalized to Chicago offset");
    assert(!schema.safeParse({ ...action, date: "2026-11-28" }).success, "a bare date is refused");
  }
});

Deno.test("HistoryShortfall: a product, an instant and at least one unit; optional on the lever response", () => {
  const ok = { uid_product: "testprod100000000000", as_of: "2026-11-28T00:00:00.000-06:00", shortfall: 1 };
  assert(HistoryShortfall.safeParse(ok).success);
  assert(!HistoryShortfall.safeParse({ ...ok, shortfall: 0 }).success);
  const response = { success: true, oos_records_written: 0, results: [], failures: [], chunks: 1 };
  assert(BulkBookingUpdateResponse.safeParse(response).success);
  assert(BulkBookingUpdateResponse.safeParse({ ...response, history_shortfalls: [ok] }).success);
});

Deno.test("applyCustodyActions carries each action's own date onto its transition, and only when stated", () => {
  const booking = {
    type: "rental" as const,
    quantity: 1,
    status: "committed" as const,
    breakdown: {
      quoted: 0, committed: 1, staged: 0, held: 0, ended: 0, lost: 0, damaged: 0, cleaning: 0, maintenance: 0,
      transit_to_holder: 0, transit_to_owner: 0, lost_unrecovered: 0, damaged_settled: 0,
    },
    units: null,
  };
  const { transitions } = applyCustodyActions(booking, [
    { transition: "committed_to_staged", quantity: 1, path_source_item: ROW, date: day(1) },
    { transition: "staged_to_held", quantity: 1, path_source_item: ROW, date: day(1) },
    { transition: "held_to_ended", quantity: 1, path_source_item: ROW, date: day(4) },
  ]);
  assertEquals(transitions.map((t) => t.date), [day(1), day(1), day(4)]);
  const undated = applyCustodyActions(booking, [{ transition: "committed_to_staged", quantity: 1, path_source_item: ROW }]);
  assert(!("date" in undated.transitions[0]), "an undated action leaves the key absent");
});
