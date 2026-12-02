/**
 * `utils/custody-legs.ts` (custody unification M1b-2): a custody document's legs
 * on either ladder.
 *
 * - **outbound** `legDirection` equals `pickSheetLegDirection` over a sweep of
 *   booking sets (the pre-refactor author; the fold now reads the new one);
 * - **inbound** direction, and the walk over a receipt-shaped document, are
 *   pinned by HAND-WRITTEN expectations, never computed by the module: booking
 *   ids are written out as strings, not assembled by `buildBookingId`.
 */
import { assertEquals } from "@std/assert";
import { CUSTODY_STAGES, type CustodyStage, emptyBookingBreakdown, pickSheetLegDirection } from "../src/schemas/mod.ts";
import { COMPONENT_TYPES } from "../src/schemas/common.ts";
import type { Booking, Fulfillment, InboundBooking, PurchaseReceipt } from "../src/schemas/mod.ts";
import { fullBookingBreakdown } from "../src/utils/bookings.ts";
import { bookingOccurrencesByBooking } from "../src/utils/pick-sheet-fold.ts";
import { custodyLegs, type CustodyLegItem, legDirection, legDueAt } from "../src/utils/custody-legs.ts";

// Real shapes: a leg divider's uid is a UUID, a product line's a 20-char Firestore id.
// A top-level line's booking id is then `{purchase}:{product}:{leg}` (no signature).
const LEG_A = "0b5f3c1e-7a2d-4c11-9b6e-1f2a3b4c5d6e";
const LEG_B = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const ORPHAN = "11111111-2222-4333-8444-555555555555";
const GRP = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const X = "XxXxXxXxXxXxXxXxXxX1";
const Y = "YyYyYyYyYyYyYyYyYyY2";
const Z = "ZzZzZzZzZzZzZzZzZzZ3";
const TRANSIT_PLACEHOLDERS: ReadonlySet<CustodyStage> = new Set(["transit_to_holder", "transit_to_owner"]);

Deno.test("custody legs - outbound legDirection equals pickSheetLegDirection over a sweep of booking sets", () => {
  // One key held per booking, for one or two bookings of any type. The transit
  // stages are left out: placeholders no outbound booking reaches (ruling 308),
  // which the pick sheet's model has never named.
  const singles = COMPONENT_TYPES.flatMap((type) =>
    CUSTODY_STAGES.filter((k) => !TRANSIT_PLACEHOLDERS.has(k))
      .map((k: CustodyStage) => ({ type, breakdown: fullBookingBreakdown({ [k]: 1 }) }))
  );
  const sets = [[], ...singles.map((b) => [b]), ...singles.flatMap((a) => singles.map((b) => [a, b]))];
  let collections = 0;
  for (const set of sets) {
    const expected = pickSheetLegDirection(set);
    if (expected === "collection") collections++;
    assertEquals(legDirection("outbound", set), expected, JSON.stringify(set.map((b) => [b.type, b.breakdown])));
  }
  // Fail-closed companion: the sweep reaches both answers, so it cannot pass vacuously.
  assertEquals(collections > 0 && collections < sets.length, true);
});

/** An inbound breakdown holding `units` at the named keys, zero elsewhere. */
function inbound(held: Partial<Record<CustodyStage, number>>): Record<CustodyStage, number> {
  return { ...emptyBookingBreakdown(), ...held };
}

Deno.test("custody legs - inbound direction (hand-written)", () => {
  // A Subrent with every unit stocked: its next step is the send-back.
  assertEquals(legDirection("inbound", [{ type: "rental", breakdown: inbound({ held: 3 }) }]), "collection");
  // Still owed by the supplier: the leg is inbound.
  assertEquals(legDirection("inbound", [{ type: "rental", breakdown: inbound({ committed: 1, held: 2 }) }]), "delivery");
  // Received but not put away is still before the holder.
  assertEquals(legDirection("inbound", [{ type: "rental", breakdown: inbound({ staged: 1, held: 2 }) }]), "delivery");
  // A Buy's stocked units are terminal: nothing goes back.
  assertEquals(legDirection("inbound", [{ type: "sale", breakdown: inbound({ held: 4 }) }]), "delivery");
  // Everything sent back: nothing in flight.
  assertEquals(legDirection("inbound", [{ type: "rental", breakdown: inbound({ ended: 2 }) }]), "delivery");
  assertEquals(legDirection("inbound", []), "delivery");
});

Deno.test("custody legs - legDueAt picks the direction's date, falling back to the other", () => {
  const both = { uid: "L", dates: { delivery_start: "2026-12-01T09:00:00.000-06:00", collection_start: "2026-12-05T09:00:00.000-06:00" } };
  assertEquals(legDueAt("delivery", both), "2026-12-01T09:00:00.000-06:00");
  assertEquals(legDueAt("collection", both), "2026-12-05T09:00:00.000-06:00");
  const noReturn = { uid: "L", dates: { delivery_start: "2026-12-01T09:00:00.000-06:00", collection_start: null } };
  assertEquals(legDueAt("collection", noReturn), "2026-12-01T09:00:00.000-06:00");
});

Deno.test("custody legs - a receipt's two legs: rows, resolved bookings, direction and due date (hand-written)", () => {
  // A purchase P1 with two legs; leg A holds a Subrent of X and a group divider,
  // leg B a Buy of Y. A line on leg B whose booking is not supplied resolves to null.
  const items: CustodyLegItem[] = [
    { uid: LEG_A, type: "destination", name: "Stage 3", path: [LEG_A] },
    { uid: X, type: "rental", name: "Light", path: [LEG_A, X], quantity: 2 },
    { uid: GRP, type: "group", name: "Spares", path: [LEG_A, GRP] },
    { uid: LEG_B, type: "destination", name: "Warehouse", path: [LEG_B] },
    { uid: Y, type: "sale", name: "Tape", path: [LEG_B, Y], quantity: 5 },
    { uid: Z, type: "sale", name: "Gel", path: [LEG_B, Z], quantity: 1 },
  ];
  const destinations = [
    { uid: LEG_A, dates: { delivery_start: "2026-12-01T09:00:00.000-06:00", collection_start: "2026-12-09T09:00:00.000-06:00" } },
    { uid: LEG_B, dates: { delivery_start: "2026-12-02T09:00:00.000-06:00", collection_start: null } },
  ];
  const bookings = [
    { uid: `P1:${X}:${LEG_A}`, type: "rental" as const, breakdown: inbound({ held: 2 }) },
    { uid: `P1:${Y}:${LEG_B}`, type: "sale" as const, breakdown: inbound({ committed: 5 }) },
  ];
  const legs = custodyLegs("inbound", { uid: "P1", items, destinations }, bookings);

  assertEquals(legs.map((l) => [l.uid, l.name, l.index]), [[LEG_A, "Stage 3", 0], [LEG_B, "Warehouse", 3]]);
  assertEquals(legs[0].lines.map((r) => [r.item.uid, r.uid_booking]), [[X, `P1:${X}:${LEG_A}`], [GRP, null]]);
  assertEquals(legs[1].lines.map((r) => [r.item.uid, r.uid_booking]), [[Y, `P1:${Y}:${LEG_B}`], [Z, null]]);
  assertEquals(legs.map((l) => l.bookings.map((b) => b.uid)), [[`P1:${X}:${LEG_A}`], [`P1:${Y}:${LEG_B}`]]);
  // Leg A's Subrent is all in, so it is due back; leg B is still owed.
  assertEquals(legs.map((l) => [l.direction, l.due_at]), [
    ["collection", "2026-12-09T09:00:00.000-06:00"],
    ["delivery", "2026-12-02T09:00:00.000-06:00"],
  ]);
});

Deno.test("custody legs - a divider with no pair is not a leg, and a leg with no bookings is still listed", () => {
  const items: CustodyLegItem[] = [
    { uid: ORPHAN, type: "destination", name: "No pair", path: [ORPHAN] },
    { uid: LEG_A, type: "destination", name: "A", path: [LEG_A] },
    { uid: X, type: "rental", name: "Light", path: [LEG_A, X], quantity: 1 },
  ];
  const destinations = [{ uid: LEG_A, dates: { delivery_start: null, collection_start: null } }];
  const legs = custodyLegs("inbound", { uid: "P1", items, destinations }, []);
  assertEquals(legs.map((l) => [l.uid, l.bookings.length, l.direction, l.due_at]), [[LEG_A, 0, "delivery", null]]);
});

Deno.test("custody legs - both stored custody documents and their bookings are accepted as they are (compile-time)", () => {
  // Never called: the assertion is that this type-checks. A fulfillment and a
  // receipt carry their source's uid, so each is its own `CustodyLegDoc`.
  const accepts = (f: Fulfillment, b: Booking, r: PurchaseReceipt, ib: InboundBooking) => [
    custodyLegs("outbound", f, [b]),
    custodyLegs("inbound", r, [ib]),
    bookingOccurrencesByBooking(r.uid, r.items, r.destinations),
  ];
  assertEquals(typeof accepts, "function");
});
