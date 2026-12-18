/**
 * A PURCHASE's booking — `BookingSchema` on the inbound ladder (custody
 * unification W2 C13: both ladders' bookings are one collection and one
 * schema) — and the inbound lever's wire (`schemas/booking-inbound.ts`). Each
 * document refine is planted both ways, so a refine that stopped firing fails
 * here rather than reading as a clean corpus.
 */
import { assert, assertEquals } from "@std/assert";
import {
  type Booking,
  BookingSchema,
  BulkInboundBookingUpdateInput,
  emptyBookingBreakdown,
  InboundBookingAction,
  InboundBookingActions,
  emptyBookingUnitSets,
  schemas,
} from "../src/schemas/mod.ts";
import { getTestDoc, type TestDocOptionsWithNow } from "../src/schemas/testing.ts";
import { INBOUND_TRANSITION_IDS, transitionSlot } from "../src/schemas/custody-transitions.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const NOW: TestDocOptionsWithNow = { now: mockTimestamp };
const PURCHASE = "PPPPPPPPPPPPPPPPPPPP";
const PRODUCT = "AAAAAAAAAAAAAAAAAAAA";
const LEG = "00000000-0000-4000-8000-000000000000";
const DEST = "DDDDDDDDDDDDDDDDDDDD";
const BACK = "CCCCCCCCCCCCCCCCCCCC";

/** A minimal valid Buy: 2 units ordered, nothing moved. */
function buy(): Booking {
  return getTestDoc(BookingSchema, {
    uid: `${PURCHASE}:${PRODUCT}:${LEG}`,
    ladder: "inbound",
    source: { collection: "purchases", uid: PURCHASE },
    uid_product: PRODUCT,
    type: "sale",
    status: "committed",
    quantity: 2,
    quantity_ordered: 2,
    shortage: null,
    subject: null,
    organization: null,
    breakdown: { ...emptyBookingBreakdown(), committed: 2 },
    destinations: { delivery: { uid: DEST, address: null }, collection: null },
    uid_destination_delivery: DEST,
    uid_destination_collection: null,
  }, NOW);
}

/** The issue paths a parse reports, joined, or `""` when it parses. */
function issues(doc: unknown): string {
  const r = BookingSchema.safeParse(doc);
  return r.success ? "" : r.error.issues.map((i) => i.path.join(".")).join(" | ");
}

Deno.test("inbound booking: a minimal Buy parses, and the registry has ONE bookings collection", () => {
  assertEquals(issues(buy()), "");
  assertEquals(schemas.bookings, BookingSchema);
  assert(!("bookings-inbound" in schemas), "`bookings-inbound` retired at W2 C13");
});

Deno.test("inbound booking: source.uid must be the purchase the id names", () => {
  const doc = { ...buy(), source: { collection: "purchases" as const, uid: "XXXXXXXXXXXXXXXXXXXX" } };
  assertEquals(issues(doc), "source.uid");
});

Deno.test("booking: the ladder decides which collection source names", () => {
  assertEquals(issues({ ...buy(), source: { collection: "orders", uid: PURCHASE } }), "source.collection");
  assertEquals(issues({ ...buy(), source: { collection: "invoices", uid: PURCHASE } }), "source.collection");
  // An outbound booking of the same purchase id is the mirror: it must name an order.
  const outbound = { ...buy(), ladder: "outbound", shortage: 0, subject: "", organization: { uid: null, name: "", crms_id: null, path: [] } };
  assertEquals(issues(outbound).split(" | ").includes("source.collection"), true);
});

Deno.test("booking: shortage, subject and organization are stated exactly when outbound", () => {
  assertEquals(issues({ ...buy(), shortage: 0 }), "shortage");
  assertEquals(issues({ ...buy(), subject: "Ep 101" }), "subject");
  assertEquals(issues({ ...buy(), crms_id: 12 }), "crms_id");
  assertEquals(issues({ ...buy(), crms_product_id: 12 }), "crms_product_id");
  const outbound = {
    ...buy(),
    uid: `${PURCHASE}:${PRODUCT}:${LEG}`,
    ladder: "outbound",
    source: { collection: "orders", uid: PURCHASE },
  };
  assertEquals(issues(outbound), "shortage | subject | organization");
});

Deno.test("inbound booking: a Buy names no collection, a Subrent must name one", () => {
  const buyBack = {
    ...buy(),
    destinations: { delivery: { uid: DEST, address: null }, collection: { uid: BACK, address: null } },
    uid_destination_collection: BACK,
  };
  assertEquals(issues(buyBack), "destinations.collection");

  const subrentNoBack = { ...buy(), type: "rental" as const };
  assertEquals(issues(subrentNoBack), "destinations.collection");

  const subrent = { ...buyBack, type: "rental" as const };
  assertEquals(issues(subrent), "");
});

Deno.test("inbound booking: the flat delivery id mirrors the nested ref", () => {
  assertEquals(issues({ ...buy(), uid_destination_delivery: BACK }), "uid_destination_delivery");
});

Deno.test("inbound booking: a bucket names at most the units it holds, over the stage buckets", () => {
  const base = buy();
  const breakdown = { ...base.breakdown, committed: 0, held: 2 };
  const ok = { ...base, breakdown, units: { ...emptyBookingUnitSets(), held: [1001, 1002] } };
  assertEquals(issues(ok), "");

  const over = { ...ok, units: { ...emptyBookingUnitSets(), held: [1001, 1002, 1003] } };
  assertEquals(issues(over), "units.held");

  // One unit-set shape on both ladders (ruling 308): a retired stored key is
  // not a stage, and the strict unit-sets object refuses it.
  const retired = { ...ok, units: { ...emptyBookingUnitSets(), stocked: [1001] } };
  assertEquals(issues(retired), "units");
});

Deno.test("inbound booking: a unit sits in one bucket at a time", () => {
  const base = buy();
  const doc = {
    ...base,
    breakdown: { ...base.breakdown, committed: 0, staged: 1, held: 1 },
    units: { ...emptyBookingUnitSets(), staged: [1001], held: [1001] },
  };
  // The refine reports the later bucket in the (alphabetical) bucket order.
  assertEquals(issues(doc), "units.staged");
});

Deno.test("booking: quantity_ordered is REQUIRED, one status vocabulary, and a service books nothing", () => {
  const { quantity_ordered: _drop, ...rest } = buy();
  assertEquals(issues(rest), "quantity_ordered");
  // Ruling 223 (W2 C10): one status vocabulary on both ladders. The shared
  // statuses parse; the retired inbound status and `draft` are refused.
  for (const status of ["quoted", "committed", "part_staged", "staged", "active", "complete"]) {
    assertEquals(issues({ ...buy(), status }), "", `${status} is a booking status on the inbound ladder`);
  }
  assertEquals(issues({ ...buy(), status: "ordered" }), "status");
  assertEquals(issues({ ...buy(), status: "draft" }), "status");
  // A service or surcharge is not held, so it books on neither ladder (owner, 2026-12-04).
  for (const ladder of ["inbound", "outbound"]) {
    for (const type of ["service", "surcharge"]) {
      assert(issues({ ...buy(), ladder, type }).split(" | ").includes("type"), `${ladder} ${type}`);
    }
  }
});

// ── The inbound lever's wire (ruling 75) ──

const ROW = [LEG, PRODUCT];

/** The issue paths an action parse reports, or `""`. */
function actionIssues(a: unknown): string {
  const r = InboundBookingAction.safeParse(a);
  return r.success ? "" : r.error.issues.map((i) => i.path.join(".")).join(" | ");
}

Deno.test("inbound lever: an action names its row; marks, settles and undos are the operator's, a reason change the record's", () => {
  assertEquals(actionIssues({ transition: "committed_to_staged", quantity: 2, path_source_item: ROW }), "");
  assertEquals(actionIssues({ transition: "committed_to_staged", quantity: 2 }), "path_source_item");
  assertEquals(actionIssues({ transition: "held_to_lost_unrecovered", quantity: 1, path_source_item: ROW }), "transition");
  // Rulings 319 and 320: a subrented unit takes the actions an owned one does, from the receipt too.
  for (const transition of ["held_to_damaged", "damaged_to_held", "lost_to_lost_unrecovered", "lost_unrecovered_to_lost", "damaged_to_damaged_settled"]) {
    assertEquals(actionIssues({ transition, quantity: 1, path_source_item: ROW }), "", transition);
  }
  // Ruling 321.
  assertEquals(actionIssues({ transition: "damaged_to_cleaning", quantity: 1, path_source_item: ROW }), "transition");
});

Deno.test("inbound lever: an exchange's take-back is two ordinary actions, with or without a receive (ruling 83 as amended)", () => {
  const takeBack = [
    { transition: "held_to_damaged", quantity: 1, path_source_item: ROW },
    { transition: "damaged_to_damaged_settled", quantity: 1, path_source_item: ROW },
  ];
  const updates = [{ uid: `${PURCHASE}:${PRODUCT}:${LEG}`, version: 0, actions: takeBack }];
  assert(BulkInboundBookingUpdateInput.safeParse({ version: 0, uuid_session: "11111111-1111-4111-8111-111111111111", updates }).success);
});

Deno.test("inbound lever: allocations sum to the quantity, units are exactly `quantity` and ascending", () => {
  const shelf = "LLLLLLLLLLLLLLLLLLLL";
  assertEquals(actionIssues({ transition: "staged_to_held", quantity: 2, path_source_item: ROW, allocations: [{ uid_location: shelf, quantity: 2 }] }), "");
  assertEquals(actionIssues({ transition: "staged_to_held", quantity: 3, path_source_item: ROW, allocations: [{ uid_location: shelf, quantity: 2 }] }), "quantity");
  assertEquals(actionIssues({ transition: "committed_to_staged", quantity: 2, path_source_item: ROW, units: [{ number: 3001 }, { number: 3002 }] }), "");
  assertEquals(actionIssues({ transition: "committed_to_staged", quantity: 2, path_source_item: ROW, units: [{ number: 3001 }] }), "units");
  assertEquals(actionIssues({ transition: "committed_to_staged", quantity: 2, path_source_item: ROW, units: [{ number: 3002 }, { number: 3001 }] }), "units.1");
});

Deno.test("inbound lever: allocations only on a step whose slot takes them, each location once", () => {
  const shelf = "LLLLLLLLLLLLLLLLLLLL";
  const shelf2 = "MMMMMMMMMMMMMMMMMMMM";
  const one = [{ uid_location: shelf, quantity: 1 }];
  assertEquals(actionIssues({ transition: "committed_to_staged", quantity: 1, path_source_item: ROW, allocations: one }), "");
  assertEquals(actionIssues({ transition: "held_to_ended", quantity: 1, path_source_item: ROW, allocations: one }), "");
  // An undo puts units back where its journal says.
  assertEquals(actionIssues({ transition: "staged_to_committed", quantity: 1, path_source_item: ROW, allocations: one }), "allocations");
  assertEquals(actionIssues({ transition: "held_to_staged", quantity: 1, path_source_item: ROW, allocations: one }), "allocations");
  const twice = [{ uid_location: shelf, quantity: 1 }, { uid_location: shelf, quantity: 1 }];
  assertEquals(actionIssues({ transition: "staged_to_held", quantity: 2, path_source_item: ROW, allocations: twice }), "allocations");
  const two = [{ uid_location: shelf, quantity: 1 }, { uid_location: shelf2, quantity: 1 }];
  assertEquals(actionIssues({ transition: "staged_to_held", quantity: 2, path_source_item: ROW, allocations: two }), "");
});

Deno.test("inbound lever: only an undo of an out-of-service step names the record it acts on", () => {
  const record = "RRRRRRRRRRRRRRRRRRRR";
  assertEquals(actionIssues({ transition: "damaged_to_staged", quantity: 1, path_source_item: ROW, uid_out_of_service: record }), "");
  assertEquals(actionIssues({ transition: "staged_to_damaged", quantity: 1, path_source_item: ROW, uid_out_of_service: record }), "uid_out_of_service");
  assertEquals(actionIssues({ transition: "damaged_to_staged", quantity: 1, path_source_item: ROW, uid_out_of_service: "not an id" }), "uid_out_of_service");
});

Deno.test("inbound lever: only a receive captures a serial", () => {
  assertEquals(actionIssues({ transition: "committed_to_staged", quantity: 1, path_source_item: ROW, units: [{ number: 3001, serial_number: "SN1" }] }), "");
  assertEquals(
    actionIssues({ transition: "held_to_ended", quantity: 1, path_source_item: ROW, units: [{ number: 3001, serial_number: "SN1" }] }),
    "units.0.serial_number",
  );
});

Deno.test("inbound lever: one (movement, row) per booking, and one booking per request", () => {
  const twice = [{ transition: "committed_to_staged", quantity: 1, path_source_item: ROW }, { transition: "committed_to_staged", quantity: 1, path_source_item: ROW }];
  assert(!InboundBookingActions.safeParse(twice).success, "one row received twice in one save would write one movement id twice");
  const twoRows = [{ transition: "committed_to_staged", quantity: 1, path_source_item: ROW }, { transition: "committed_to_staged", quantity: 1, path_source_item: [LEG, "11111111-2222-4333-8444-555555555555", PRODUCT] }];
  assert(InboundBookingActions.safeParse(twoRows).success, "two rows sharing one booking take their own sub-sessions");
  const update = { uid: `${PURCHASE}:${PRODUCT}:${LEG}`, version: 0, actions: [{ transition: "committed_to_staged", quantity: 1, path_source_item: ROW }] };
  const body = { version: 0, uuid_session: "11111111-1111-4111-8111-111111111111", updates: [update] };
  assert(BulkInboundBookingUpdateInput.safeParse(body).success);
  assert(!BulkInboundBookingUpdateInput.safeParse({ ...body, updates: [update, update] }).success);
  assert(!BulkInboundBookingUpdateInput.safeParse({ ...body, date: "2026-11-12" }).success, "a bare date is refused, as everywhere");
});

Deno.test("inbound lever: the wire keys a repeat on the MOVEMENT slot, not the transition (core#159)", () => {
  const OTHER_ROW = [LEG, "11111111-2222-4333-8444-555555555555", PRODUCT];
  const flagPair = (second: string[]) => [
    { transition: "staged_to_damaged", quantity: 1, path_source_item: ROW },
    { transition: "damaged_to_staged", quantity: 1, path_source_item: second },
  ];
  const oneRow = InboundBookingActions.safeParse(flagPair(ROW));
  assert(!oneRow.success, "staged_to_damaged and its undo on one row both write {row}|receive_flag|{booking}");
  assertEquals(oneRow.error.issues.map((i) => i.message), [
    'two actions would write the same "receive_flag" movement for one row; sum the quantity or make two saves',
  ]);
  assert(InboundBookingActions.safeParse(flagPair(OTHER_ROW)).success, "on two rows they take their own sub-sessions");

  // The wire refuses exactly what the applier refuses: two steps on one row
  // collide iff a booking type's arms share one movement slot. Every pair of
  // steps, so a new step sharing a movement is caught here, not at the commit.
  for (const a of INBOUND_TRANSITION_IDS) {
    for (const b of INBOUND_TRANSITION_IDS) {
      const [ra, rb] = [transitionSlot("inbound", a).arms, transitionSlot("inbound", b).arms];
      const collides = (["rental", "sale"] as const).some((t) => {
        const [x, y] = [ra[t], rb[t]];
        return x !== null && y !== null && x.slot_key === y.slot_key;
      });
      const parsed = InboundBookingActions.safeParse([
        { transition: a, quantity: 1, path_source_item: ROW },
        { transition: b, quantity: 1, path_source_item: ROW },
      ]);
      const refusedForSlot = !parsed.success && parsed.error.issues.some((i) => i.message.startsWith("two actions would write"));
      assertEquals(refusedForSlot, collides, `${a} + ${b} on one row`);
    }
  }
});
