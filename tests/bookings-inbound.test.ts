/**
 * The inbound ladder's derivations (`utils/bookings-inbound.ts`,
 * one-document-model 7a C6–C8): the projection, the booking status, the
 * custody-only purchase status, the cancel refusal, and the received / returned
 * counts that replaced the purchase line buckets.
 */
import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import {
  type BookingBreakdown,
  emptyBookingBreakdown,
  emptyBookingUnitSets,
  BOOKING_TYPES,
  CUSTODY_STAGES,
  type BookingTypeType,
  MOVEMENT_KINDS,
  type MovementKindCode,
  movementKindLadder,
} from "../src/schemas/mod.ts";
import { movementId } from "../src/utils/movements.ts";
import {
  applyInboundCustodyActions,
  calculateInboundBreakdown,
  inboundBookingIdFor,
  isReceiveDamagedMark,
  receiveDamagedReasonRefusal,
  inboundCustodyCounts,
  inboundLiveCustody,
  inboundReceived,
  inboundReturned,
  isInboundBookingClosed,
  sumInboundBreakdown,
} from "../src/utils/bookings-inbound.ts";
import { cancelRefusal } from "../src/utils/bookings.ts";
import { CustodyRefusal } from "../src/utils/custody.ts";
import { deriveInitiatorStatus, deriveLadderStatus } from "../src/utils/custody-status.ts";
import {
  apportionToRows,
  custodyBySourceItem,
  custodyByBooking,
  custodyNetBySourceItem,
  firstNegativePrefix,
  foldJournal,
  type JournalMovement,
  lineCustodyAt,
  lineCustodyOfNet,
  NO_LINE_CUSTODY,
  rowMovePairs,
  type SourceItemMovement,
} from "../src/utils/journal.ts";

const bd = (over: Partial<BookingBreakdown>): BookingBreakdown => ({ ...emptyBookingBreakdown(), ...over });
const bk = (type: BookingTypeType, over: Partial<BookingBreakdown>, uid = "b1") => ({
  uid,
  type,
  breakdown: bd(over),
});
/** The one status function, on the inbound ladder (ruling 223). */
const inboundStatus = (b: ReturnType<typeof bk>) => deriveLadderStatus("inbound", { type: b.type, breakdown: b.breakdown });

Deno.test("calculateInboundBreakdown: a draft books no plan, an RFQ books quoted, a committed purchase books committed (ruling 228)", () => {
  assertEquals(calculateInboundBreakdown("draft", "sale", 5), bd({}));
  assertEquals(calculateInboundBreakdown("quoted", "rental", 5), bd({ quoted: 5 }));
  assertEquals(calculateInboundBreakdown("committed", "rental", 5), bd({ committed: 5 }));
  // Confirming an RFQ moves the plan, never adds to it.
  assertEquals(calculateInboundBreakdown("committed", "rental", 5, bd({ quoted: 5 })), bd({ committed: 5 }));
  // A draft keeps custody that already moved, as canceled does.
  assertEquals(calculateInboundBreakdown("draft", "sale", 5, bd({ committed: 3, staged: 2 })), bd({ staged: 2 }));
});

Deno.test("calculateInboundBreakdown: the plan is quantity − carried, floored; custody is carried as it stands", () => {
  assertEquals(calculateInboundBreakdown("active", "sale", 5), bd({ committed: 5 }));
  assertEquals(calculateInboundBreakdown("active", "sale", 5, bd({ committed: 5, staged: 2 })), bd({ committed: 3, staged: 2 }));
  // A stale plan is replaced, never added to.
  assertEquals(calculateInboundBreakdown("active", "sale", 5, bd({ committed: 9, held: 1 })), bd({ committed: 4, held: 1 }));
  // An over-receipt keeps its units: the physical number follows the breakdown.
  const over = calculateInboundBreakdown("active", "sale", 2, bd({ held: 3 }));
  assertEquals(over, bd({ held: 3 }));
  assertEquals(sumInboundBreakdown(over), 3);
  // A complete purchase raised past what came books the raise as ordered.
  assertEquals(calculateInboundBreakdown("complete", "rental", 4, bd({ ended: 3 })), bd({ committed: 1, ended: 3 }));
});

Deno.test("calculateInboundBreakdown: canceled keeps every history key and drops the plan (the keepCustodyOnly arm)", () => {
  const prev = bd({ quoted: 1, committed: 4, staged: 1, held: 2, ended: 1 });
  assertEquals(calculateInboundBreakdown("canceled", "rental", 9, prev), bd({ staged: 1, held: 2, ended: 1 }));
});

Deno.test("isInboundBookingClosed: a Buy closes on a shelf or settled; a Subrent only once its units are back or settled", () => {
  assertEquals(isInboundBookingClosed(bk("sale", { held: 2, damaged_settled: 1 })), true);
  // Ruling 226: a unit received damaged is an OPEN claim against the vendor.
  assertEquals(isInboundBookingClosed(bk("sale", { held: 2, damaged: 1 })), false, "an open damage claim is still work");
  assertEquals(isInboundBookingClosed(bk("sale", { held: 2, staged: 1 })), false, "a unit in receiving is still work");
  assertEquals(isInboundBookingClosed(bk("rental", { held: 2 })), false, "a rented unit on a CFS shelf must go back");
  assertEquals(isInboundBookingClosed(bk("rental", { ended: 2, lost_unrecovered: 1, damaged_settled: 1 })), true);
  assertEquals(isInboundBookingClosed(bk("rental", { ended: 2, lost: 1 })), false, "an open loss is still owed (ruling 293)");
  assertEquals(isInboundBookingClosed(bk("sale", {})), true, "a booking holding nothing is closed");
  assertEquals(isInboundBookingClosed(bk("sale", { committed: 1 })), false);
});

Deno.test("deriveLadderStatus (inbound): committed → active → complete, read off the breakdown", () => {
  assertEquals(inboundStatus(bk("sale", { committed: 3 })), "committed");
  // One status vocabulary on both ladders (ruling 223): a unit received and
  // not yet put away is staging, as a prepped unit is outbound.
  assertEquals(inboundStatus(bk("sale", { committed: 2, staged: 1 })), "part_staged");
  assertEquals(inboundStatus(bk("sale", { staged: 3 })), "staged");
  assertEquals(inboundStatus(bk("sale", { held: 3 })), "complete");
  assertEquals(inboundStatus(bk("rental", { held: 3 })), "active");
  assertEquals(inboundStatus(bk("rental", { ended: 3 })), "complete");
});

Deno.test("a purchase's status (deriveInitiatorStatus, inbound): custody-only, authored statuses stand, booking nothing is complete (rulings 55, 61, 228)", () => {
  const status = deriveInitiatorStatus;
  const asked = (b: ReturnType<typeof bk>, quantity_ordered = 1) => ({ ...b, quantity_ordered });
  const open = asked(bk("sale", { committed: 1, held: 1 }));
  const done = asked(bk("sale", { held: 2 }));
  for (const stored of ["committed", "active", "complete"] as const) {
    assertEquals(status("inbound", stored, [done, open]), "active", `${stored}: one open booking holds it open`);
    assertEquals(status("inbound", stored, [done]), "complete", `${stored}: every booking closed`);
    assertEquals(status("inbound", stored, []), "complete", `${stored}: books nothing (ruling 61)`);
  }
  for (const stored of ["draft", "quoted", "canceled"] as const) {
    assertEquals(status("inbound", stored, [open]), stored, `${stored} is the operator's`);
    assertEquals(status("inbound", stored, []), stored, `${stored} stands on an empty set too`);
  }
  // PO-92 / PO-93's shape: received in full, never billed. Billing holds nothing open (ruling 55).
  assertEquals(status("inbound", "active", [asked(bk("sale", { held: 4 }))]), "complete");
  // Ruling 228: kept bookings alone never complete a purchase (they counted before W2).
  assertEquals(status("inbound", "active", [asked(bk("sale", { held: 2 }), 0)]), "active");
});

Deno.test("inboundLiveCustody reads the live stages per type, and a purchase's cancel is refused over them and anything kept (ruling 347)", () => {
  assertEquals(inboundLiveCustody(bk("sale", { transit_to_holder: 1, staged: 2, held: 5 })), 3);
  assertEquals(inboundLiveCustody(bk("rental", { staged: 1, held: 2, transit_to_owner: 1, ended: 9 })), 4);

  const purchaseCancel = (bookings: ReturnType<typeof bk>[]) => cancelRefusal(bookings.map((b) => ({ ...b, ladder: "inbound" })));
  assertEquals(purchaseCancel([bk("sale", { committed: 3 }), bk("rental", { ended: 1 }, "b2")]), null, "a hired unit sent back does not refuse");
  // Buy 10, put away 4: the goods are kept, so is the purchase.
  assertEquals(purchaseCancel([bk("sale", { committed: 6, held: 4 }, "buy")])?.bookings, [{ uid: "buy", units: { held: 4 } }]);
  for (const stage of ["lost", "damaged", "cleaning", "maintenance", "lost_unrecovered", "damaged_settled"] as const) {
    assertEquals(purchaseCancel([bk("rental", { [stage]: 1 }, "hire")])?.bookings, [{ uid: "hire", units: { [stage]: 1 } }], stage);
  }

  const refused = purchaseCancel([
    bk("sale", { staged: 2, held: 1 }, "buy"),
    bk("rental", { held: 3 }, "hire"),
    bk("rental", { ended: 2 }, "back"),
  ]);
  assertEquals(refused?.bookings, [
    { uid: "buy", units: { staged: 2, held: 1 } },
    { uid: "hire", units: { held: 3 } },
  ]);
  assertStringIncludes(refused!.message, "2 Received, 4 Stocked");
});

Deno.test("the derivations are total over every inbound type and key", () => {
  for (const type of BOOKING_TYPES) {
    for (const key of CUSTODY_STAGES) {
      const b = bk(type, { [key]: 1 });
      const status = inboundStatus(b);
      // Closed exactly when the one occupied key is terminal; live custody never on a closed booking.
      if (isInboundBookingClosed(b)) assertEquals(inboundLiveCustody(b), 0, `${type}.${key}`);
      assertEquals(status === "complete", isInboundBookingClosed(b), `${type}.${key}`);
    }
  }
});

// ── Received and returned, derived (C8) ─────────────────────────────

Deno.test("inboundReceived / inboundReturned: the C12 identity, pinned key by key", () => {
  // Each key alone, so a key moved between the sets — or a new key — is seen.
  // `lost` / `cleaning` / `maintenance` joined at W2 C10: a Subrent's open
  // out-of-service stages, still received and still owed back (rulings 226, 293).
  // At step 5 `damaged` opened too, and only the settled twins count returned (ruling 307).
  const received = [
    "staged", "held", "transit_to_owner", "ended", "lost", "damaged", "cleaning", "maintenance", "lost_unrecovered", "damaged_settled",
  ];
  const returned = ["ended", "lost_unrecovered", "damaged_settled"];
  for (const key of CUSTODY_STAGES) {
    const one = bd({ [key]: 1 });
    assertEquals(inboundReceived(one), received.includes(key) ? 1 : 0, `received counts ${key}?`);
    assertEquals(inboundReturned(one), returned.includes(key) ? 1 : 0, `returned counts ${key}?`);
  }
  // Nothing promised or still on its way counts as received.
  assertEquals(inboundReceived(bd({ quoted: 4, committed: 3, transit_to_holder: 2 })), 0);
  assertEquals(inboundCustodyCounts(bd({ committed: 1, held: 2, ended: 3, lost_unrecovered: 1 })), { received: 6, returned: 4 });
});

const LEG = "9a1b2c3d-0000-4000-8000-0000000000d1";
const ROW = [LEG, "testprod100000000000"];
const OTHER = [LEG, "testprod200000000000"];
type Stage = NonNullable<SourceItemMovement["custody"]>["from"];
const step = (
  from: NonNullable<SourceItemMovement["custody"]>["from"],
  to: NonNullable<SourceItemMovement["custody"]>["to"],
  quantity: number,
  path: string[] | undefined = ROW,
  code: MovementKindCode = "put_away",
): SourceItemMovement & { code: MovementKindCode } => ({
  code,
  // Stored on the movement since W2 (ruling 222), read off its code.
  ladder: movementKindLadder(code),
  path_source_item: path,
  custody: { from, to },
  quantity,
});

Deno.test("custodyBySourceItem: each row's net custody, read as received and returned", () => {
  const journal = [
    step("committed", "staged", 3), // receive
    step("staged", "held", 3), // put away
    step("held", "ended", 2), // send back
    step("ended", "held", 1), // a reversed send-back: its pair swapped
    step("held", "lost_unrecovered", 1), // settle
    step("committed", "staged", 4, OTHER),
    step("staged", "committed", 1, OTHER), // an undone receipt
  ];
  const custody = custodyBySourceItem("inbound", journal);
  assertEquals(lineCustodyAt(custody, ROW), { received: 3, returned: 2 });
  assertEquals(lineCustodyAt(custody, OTHER), { received: 3, returned: 0 });
  // A row nothing names has nothing.
  assertEquals(lineCustodyAt(custody, [LEG, "testprod300000000000"]), NO_LINE_CUSTODY);
});

Deno.test("custodyBySourceItem: a row-less or custody-less movement is skipped, and a damage flag on arrival is received, not returned", () => {
  const custody = custodyBySourceItem("inbound", [
    step("committed", "staged", 2),
    step("staged", "damaged", 1), // receive_flag {none → damaged}
    { ...step("committed", "staged", 9), path_source_item: undefined },
    { ...step("committed", "staged", 9), custody: null },
  ]);
  // Ruling 226: the flagged unit is an open claim, still CFS's to send back.
  assertEquals(lineCustodyAt(custody, ROW), { received: 2, returned: 0 });
});

Deno.test("custodyBySourceItem agrees with the booking it replays, for a row that holds its grain alone", () => {
  // The fold applies each movement to a net breakdown exactly as the booking's
  // own replay does, so on a one-row grain the two answers are one number.
  const journal = [step("committed", "staged", 5), step("staged", "held", 4), step("held", "ended", 2)];
  const booking = bd({ committed: 0, staged: 1, held: 2, ended: 2 });
  assertEquals(lineCustodyAt(custodyBySourceItem("inbound", journal), ROW), inboundCustodyCounts(booking));
  assert(inboundReturned(booking) <= inboundReceived(booking));
});

// ── the same builder on the OUTBOUND ladder (ruling 65a, D5) ──

/** An outbound step: a custody movement on an order row. */
const out = (from: Stage, to: Stage, quantity: number, path: string[] = ROW, code: MovementKindCode = "check_out") =>
  step(from, to, quantity, path, code);

Deno.test("custodyBySourceItem: an outbound row's received is every history key, returned excludes lost (Q2)", () => {
  const journal = [
    out("committed", "staged", 5, ROW, "prep"),
    out("staged", "held", 5),
    out("held", "ended", 2, ROW, "check_in"),
    out("held", "damaged", 1, ROW, "mark_damaged"),
    out("held", "lost", 1, ROW, "mark_lost"),
    out("committed", "staged", 2, OTHER, "prep"), // prepped only: custody moved, nothing back
  ];
  const custody = custodyBySourceItem("outbound", journal);
  assertEquals(lineCustodyAt(custody, ROW), { received: 5, returned: 3 }, "lost is not back");
  assertEquals(lineCustodyAt(custody, OTHER), { received: 2, returned: 0 }, "prepped counts as received");
});

Deno.test("custodyBySourceItem folds ONE ladder: an outbound lost never reads as inbound, nor the reverse", () => {
  // `lost` and `damaged` are spelled on both ladders; the stored `ladder` decides.
  const journal = [
    out("held", "lost", 2, ROW, "mark_lost"),
    step("held", "lost_unrecovered", 1, ROW, "return_to_supplier"),
  ];
  assertEquals(custodyNetBySourceItem("outbound", journal).get(ROW.join("/"))?.lost, 2);
  assertEquals(custodyNetBySourceItem("outbound", journal).get(ROW.join("/"))?.lost_unrecovered, 0);
  assertEquals(custodyNetBySourceItem("inbound", journal).get(ROW.join("/"))?.lost, 0);
  assertEquals(custodyNetBySourceItem("inbound", journal).get(ROW.join("/"))?.lost_unrecovered, 1);
});

Deno.test("custodyBySourceItem: a row-move pair re-attributes custody, and the booking replay nets it to zero (D7)", () => {
  const MOVED = [LEG, "0199a1f2-3b4c-7d8e-9f01-2345678900ab", "testprod100000000000"];
  const journal = [
    out("committed", "staged", 3, ROW, "prep"),
    out("staged", "held", 3),
    // The row regrouped: its 3 `out` units follow it.
    out("held", null, 3, ROW, "row_move_out"),
    out(null, "held", 3, MOVED, "row_move_in"),
  ];
  const nets = custodyNetBySourceItem("outbound", journal);
  assertEquals(nets.get(ROW.join("/"))?.held, 0);
  assertEquals(nets.get(MOVED.join("/"))?.held, 3);
  // Order-independent: the pair folded in either order leaves the same per-row sums.
  const reversed = custodyNetBySourceItem("outbound", [...journal].reverse());
  assertEquals(reversed.get(MOVED.join("/")), nets.get(MOVED.join("/")));
  // The booking (one subject) is unchanged by the pair.
  const booking = "testordr100000000000:testprod100000000000:" + LEG;
  const asJournal: JournalMovement[] = journal.map((m, i) => ({
    uid: movementId("s", m.code, String(i)),
    type: MOVEMENT_KINDS[m.code].type,
    ladder: m.ladder,
    uid_booking: booking,
    custody: m.custody,
    quantity: m.quantity,
    units: [],
    date: "2026-11-28T09:00:00.000-06:00",
    number: i,
  }));
  const [byBooking] = foldJournal(asJournal, [custodyByBooking("outbound")] as const);
  assertEquals(byBooking.get(booking)?.held, 3);
});

Deno.test("custodyBySourceItem agrees with the outbound booking it replays, for a row that holds its grain alone", () => {
  const journal = [
    out("committed", "staged", 4, ROW, "prep"),
    out("staged", "held", 4),
    out("held", "ended", 3, ROW, "check_in"),
    out("ended", "cleaning", 1, ROW, "flag"),
  ];
  const booking = { quoted: 0, committed: 0, staged: 0, held: 1, ended: 2, lost: 0, damaged: 0, cleaning: 1, maintenance: 0, transit_to_holder: 0, transit_to_owner: 0, lost_unrecovered: 0 };
  assertEquals(lineCustodyAt(custodyBySourceItem("outbound", journal), ROW), lineCustodyOfNet("outbound", booking));
  assertEquals(lineCustodyAt(custodyBySourceItem("outbound", journal), [LEG, "x"]), NO_LINE_CUSTODY);
});

Deno.test("apportionToRows: each row gives up to what it holds, the owner takes any remainder, shares sum to the quantity", () => {
  const A = [LEG, "g1", "testprod100000000000"];
  const B = [LEG, "g2", "testprod100000000000"];
  assertEquals(apportionToRows(5, [{ path: A, held: 2 }, { path: B, held: 3 }], A), [
    { path: A, quantity: 2 },
    { path: B, quantity: 3 },
  ]);
  // More than the rows' history accounts for: the owner row takes the rest.
  assertEquals(apportionToRows(6, [{ path: A, held: 2 }, { path: B, held: 3 }], B), [
    { path: A, quantity: 2 },
    { path: B, quantity: 4 },
  ]);
  // A negative or empty row gives nothing; with no rows it all lands on the owner.
  assertEquals(apportionToRows(2, [{ path: A, held: -1 }], B), [{ path: B, quantity: 2 }]);
  assertEquals(apportionToRows(0, [{ path: A, held: 2 }], A), []);
});

Deno.test("rowMovePairs: per moved row and held key, an out naming the old path and an in naming the new, outs first (D7)", () => {
  const OLD = [LEG, "g1", "testprod100000000000"];
  const NEW = [LEG, "g2", "testprod100000000000"];
  const nets = custodyNetBySourceItem("outbound", [
    out("committed", "staged", 4, OLD, "prep"),
    out("staged", "held", 4, OLD),
    out("held", "ended", 1, OLD, "check_in"),
  ]);
  const halves = rowMovePairs("outbound", [{ from: OLD, to: NEW }], nets);
  assertEquals(halves.map((h) => [h.code, h.custody.from, h.custody.to, h.quantity, h.path_source_item.join("/")]), [
    ["row_move_out", "held", null, 3, OLD.join("/")],
    ["row_move_out", "ended", null, 1, OLD.join("/")],
    ["row_move_in", null, "held", 3, NEW.join("/")],
    ["row_move_in", null, "ended", 1, NEW.join("/")],
  ]);
  // Applied, the pairs leave every unit on the new path and none on the old.
  const after = custodyNetBySourceItem("outbound", [
    out("committed", "staged", 4, OLD, "prep"),
    out("staged", "held", 4, OLD),
    out("held", "ended", 1, OLD, "check_in"),
    ...halves.map((h) => ({ ...h, ladder: movementKindLadder(h.code) })),
  ]);
  assertEquals(lineCustodyOfNet("outbound", after.get(OLD.join("/"))!), NO_LINE_CUSTODY);
  assertEquals(after.get(NEW.join("/"))?.held, 3);
  // A swap of two same-product rows is two pairs; a row holding nothing, or a no-op move, writes none.
  assertEquals(rowMovePairs("outbound", [{ from: OLD, to: OLD }, { from: [LEG, "x"], to: NEW }], nets), []);
  const swap = rowMovePairs("outbound", [{ from: OLD, to: NEW }, { from: NEW, to: OLD }], nets);
  assertEquals(swap.length, 4, "NEW held nothing before the write, so only OLD's two keys move");
  // The inbound twin types.
  const inNets = custodyNetBySourceItem("inbound", [step("committed", "staged", 2, OLD)]);
  assertEquals(rowMovePairs("inbound", [{ from: OLD, to: NEW }], inNets).map((h) => h.code), [
    "receipt_row_move_out",
    "receipt_row_move_in",
  ]);
});

// ── applyInboundCustodyActions (W3, the inbound lever's pure half) ──

const act = (transition: Parameters<typeof applyInboundCustodyActions>[1][number]["transition"], quantity: number, units?: number[]) => ({
  transition,
  quantity,
  path_source_item: [...ROW],
  ...(units ? { units: units.map((number) => ({ number })) } : {}),
});

Deno.test("applyInboundCustodyActions: receive, put away and send back walk a Subrent up its ladder, one movement each", () => {
  const app = applyInboundCustodyActions(
    { type: "rental", breakdown: bd({ committed: 5 }) },
    [act("committed_to_staged", 5), act("staged_to_held", 4), act("held_to_ended", 2)],
  );
  assertEquals(app.breakdown, bd({ staged: 1, held: 2, ended: 2 }));
  assertEquals(app.transitions.map((t) => [t.code, t.from, t.to, t.quantity]), [
    ["subrent_in", "committed", "staged", 5],
    ["put_away", "staged", "held", 4],
    ["subrent_out", "held", "ended", 2],
  ]);
  assertEquals(app.transitions[0].path_source_item, [...ROW]);
  assertEquals(app.status, "active");
  assertEquals(app.units, null);
});

Deno.test("applyInboundCustodyActions: a Buy receives as a purchase and closes once stocked", () => {
  const app = applyInboundCustodyActions({ type: "sale", breakdown: bd({ committed: 3 }) }, [act("committed_to_staged", 3), act("staged_to_held", 3)]);
  assertEquals(app.transitions.map((t) => t.code), ["purchase", "put_away"]);
  assertEquals(app.status, "complete");
});

Deno.test("applyInboundCustodyActions refuses a step its line type may not take, a short bucket, and one movement written twice", () => {
  assertThrows(() => applyInboundCustodyActions({ type: "sale", breakdown: bd({ held: 2 }) }, [act("held_to_lost", 1)]), CustodyRefusal, "cannot take");
  assertThrows(() => applyInboundCustodyActions({ type: "rental", breakdown: bd({ committed: 1 }) }, [act("committed_to_staged", 2)]), CustodyRefusal, "holds 1");
  // Both are a receive_flag on one row, so they would share a movement id.
  assertThrows(
    () => applyInboundCustodyActions({ type: "rental", breakdown: bd({ staged: 2 }) }, [act("staged_to_damaged", 1), act("damaged_to_staged", 1)]),
    CustodyRefusal,
    "same \"receive_flag\" movement",
  );
});

Deno.test("applyInboundCustodyActions: a settle is legal here (the record's internal row), with its service axis", () => {
  // Rulings 212, 226: the settle ends the OPEN loss the hire's mark made.
  const app = applyInboundCustodyActions({ type: "rental", breakdown: bd({ held: 1, lost: 1 }) }, [act("lost_to_lost_unrecovered", 1)]);
  assertEquals(app.breakdown, bd({ held: 1, lost_unrecovered: 1 }));
  assertEquals(app.transitions[0].code, "return_to_supplier");
  assertEquals(app.transitions[0].service, { from: "lost", to: null });
});

Deno.test("applyInboundCustodyActions on a tracked booking: units are named, follow their bucket, and a held unit is not drawn twice", () => {
  const tracked = emptyBookingUnitSets();
  const app = applyInboundCustodyActions(
    { type: "rental", breakdown: bd({ committed: 2 }), units: tracked },
    [act("committed_to_staged", 2, [1001, 1002]), act("staged_to_held", 1, [1002])],
  );
  assertEquals(app.units?.staged, [1001]);
  assertEquals(app.units?.held, [1002]);
  assertEquals(app.transitions[1].units, [1002]);
  assertThrows(
    () => applyInboundCustodyActions({ type: "rental", breakdown: bd({ committed: 1 }), units: tracked }, [act("committed_to_staged", 1)]),
    CustodyRefusal,
    "must name the units",
  );
  assertThrows(
    () => applyInboundCustodyActions({ type: "rental", breakdown: bd({ committed: 1 }) }, [act("committed_to_staged", 1, [7])]),
    CustodyRefusal,
    "not unit-tracked",
  );
  assertThrows(
    () => applyInboundCustodyActions(
      { type: "rental", breakdown: bd({ committed: 1, held: 1 }), units: { ...tracked, held: [1001] } },
      [act("committed_to_staged", 1, [1001])],
    ),
    CustodyRefusal,
    "holds it in held",
  );
});

Deno.test("firstNegativePrefix: a step dated before the step that filled its source bucket reads negative (ruling 76)", () => {
  const receive = { custody: { from: "committed" as const, to: "staged" as const }, quantity: 2, date: "2026-11-10T10:00:00.000-06:00" };
  const putAway = (date: string) => ({ custody: { from: "staged" as const, to: "held" as const }, quantity: 2, date });
  assertEquals(firstNegativePrefix([receive, putAway("2026-11-11T09:00:00.000-06:00")], "inbound"), false);
  assertEquals(firstNegativePrefix([receive, putAway("2026-11-09T09:00:00.000-06:00")], "inbound"), true);
  // One instant folds as one step, so the same timestamp is never negative.
  assertEquals(firstNegativePrefix([receive, putAway(receive.date)], "inbound"), false);
});

Deno.test("inboundBookingIdFor — a row books into {purchase}:{product}:{leg}[:{sig}]", async (t) => {
  // Dividers are bare UUIDs: a non-UUID segment reads as a product in the ancestry.
  const LEG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  await t.step("a top-level row's grain is three segments: the leg is path[0], the product the row's uid", () => {
    assertEquals(inboundBookingIdFor("po1", { uid: "prodA", path: [LEG, "prodA"] }), `po1:prodA:${LEG}`);
  });
  await t.step("a group does not enter the grain: two groups on one leg share a booking (ruling 65)", () => {
    assertEquals(
      inboundBookingIdFor("po1", { uid: "prodA", path: [LEG, "11111111-1111-4111-8111-111111111111", "prodA"] }),
      inboundBookingIdFor("po1", { uid: "prodA", path: [LEG, "prodA"] }),
    );
  });
  await t.step("a kit component carries its ancestry as a fourth segment, so it is not its standalone twin's grain", () => {
    const component = inboundBookingIdFor("po1", { uid: "prodA", path: [LEG, "kitK", "prodA"] });
    assertEquals(component.split(":").length, 4);
    assert(component !== inboundBookingIdFor("po1", { uid: "prodA", path: [LEG, "prodA"] }));
  });
});

Deno.test("isReceiveDamagedMark — the forward receive_flag naming its booking, and nothing else (ruling 80)", async (t) => {
  const mark = { uid: movementId("s1", "receive_flag", "po1:prodA:leg"), service: { from: null, to: "damaged" as const }, uid_booking: "po1:prodA:leg" };
  await t.step("the forward flag is the mark", () => assert(isReceiveDamagedMark(mark)));
  await t.step("no mark, a clearing flag, an outbound flag and a booking-less flag are not", () => {
    assertEquals(isReceiveDamagedMark(null), false);
    assertEquals(isReceiveDamagedMark({ ...mark, service: { from: "damaged", to: null } }), false);
    // Read by CODE: the outbound `flag` is the same type (ruling 222).
    assertEquals(isReceiveDamagedMark({ ...mark, uid: movementId("s1", "flag", "po1:prodA:leg") }), false);
    assertEquals(isReceiveDamagedMark({ ...mark, uid_booking: null }), false);
  });
  await t.step("the refusal names the record", () => assertStringIncludes(receiveDamagedReasonRefusal(42), "#42: it was received damaged"));
});
