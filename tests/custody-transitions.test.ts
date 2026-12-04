/**
 * `CUSTODY_TRANSITIONS` (`schemas/custody-transitions.ts`): the one custody
 * rule table, keyed by stage transition, with a slot per ladder.
 *
 * Since W2 C11 it is the ONLY rule table: the per-ladder wire tables it was
 * pinned against through W1 are deleted, and the wire takes transition ids. So
 * each behaviour field is pinned here to its DEFINITION — a predicate over the
 * transition's own stages and service axis, or the code that applies it run
 * against every slot — never to a copy of the table. Where core runs the
 * behaviour (the wire schemas, the two appliers) the pin RUNS it; the two
 * fields only the api runs (`partial_remainder`, `also_writes`) are pinned to
 * an exact list and cite the api code.
 *
 * The one hand-written copy left is {@link RETIRED_RULE_TRANSITION}: the map from every
 * retired wire rule id to its transition, which the api's and the manager's
 * wire rewrites (plan steps A7, M5) are built from.
 */
import { assert, assertEquals } from "@std/assert";
import {
  BookingAction,
  BulkInboundBookingUpdateInput,
  CUSTODY_LADDERS,
  CUSTODY_PLACE_KINDS,
  CUSTODY_STAGES,
  CUSTODY_TRANSITION_IDS,
  CUSTODY_TRANSITIONS,
  type CustodyTransition,
  type CustodyTransitionId,
  FLAG_SLOT_REASONS,
  INBOUND_CUSTODY_PLACE_KINDS,
  INBOUND_TRANSITION_IDS,
  InboundBookingAction,
  inverseTransition,
  isLadderTransition,
  isLadderTransitionId,
  isLossUndo,
  KEPT_SEPARATE,
  type LadderTransition,
  MOVEMENT_CONTRACTS,
  MOVEMENT_KIND_CODES,
  MOVEMENT_KIND_UNDOES,
  MOVEMENT_KINDS,
  MOVEMENT_TWINS,
  type MovementContract,
  type MovementKindCode,
  movementKindLadder,
  OUT_OF_SERVICE_KEYS,
  OUTBOUND_TRANSITION_IDS,
  ownsKey,
  stageOwned,
  transitionSlot,
} from "../src/schemas/mod.ts";
import { applyCustodyActions, type CustodyBooking, getCustodyRulesMarkdown } from "../src/utils/custody.ts";

/** The contract of a kind code's TYPE (ruling 222: an arm writes a code, the contract is the type's). */
const contractOf = (code: MovementKindCode): MovementContract => MOVEMENT_CONTRACTS[MOVEMENT_KINDS[code].type];
/** The ladder a code names its booking on, or `null` when its type names none — W1's `booking_ladder`. */
const bookingLadderOf = (code: MovementKindCode) =>
  contractOf(code).booking === "forbidden" ? null : movementKindLadder(code);
import { applyInboundCustodyActions, type InboundCustodyBooking } from "../src/utils/bookings-inbound.ts";
import { fullBookingBreakdown } from "../src/utils/bookings.ts";
import { emptyBookingBreakdown, emptyBookingUnitSets } from "../src/schemas/_breakdown.ts";
import { RETIRED_RULE_TRANSITION } from "./helpers/custody-baseline.ts";

type Table = Readonly<Record<CustodyTransitionId, CustodyTransition>>;
type Ladder = "outbound" | "inbound";
const LADDERS = ["outbound", "inbound"] as const;
const LINE_TYPES = ["rental", "sale"] as const;

/** Every slot of `table` on `ladder`, with its transition id, in table order. */
function slots(table: Table, ladder: Ladder): { id: CustodyTransitionId; t: CustodyTransition; s: LadderTransition }[] {
  const out = [];
  for (const id of Object.keys(table) as CustodyTransitionId[]) {
    const t = table[id];
    const s = t[ladder];
    if (isLadderTransition(s)) out.push({ id, t, s });
  }
  return out;
}

const ROW = ["00000000-0000-4000-8000-000000000000", "AAAAAAAAAAAAAAAAAAAA"];
const ID = "FFFFFFFFFFFFFFFFFFFF";

// ── The retired wire vocabulary (W2 C11) ──

/**
 * The slots W2 C10 step 5 OPENED, which no pre-W2 rule id names (rulings 212,
 * 226, 293, 309): outbound's "not recovered" pair, and the inbound marks and
 * reclassifies a Subrent now carries itself. Hand-written: the claim under test.
 */
const OPENED_AT_W2: Readonly<Record<Ladder, readonly string[]>> = {
  outbound: ["lost_to_lost_unrecovered", "lost_unrecovered_to_lost"],
  inbound: [
    "held_to_lost", "lost_to_held", "held_to_damaged", "damaged_to_held", "held_to_cleaning", "cleaning_to_held",
    "held_to_maintenance", "maintenance_to_held", "damaged_to_cleaning", "damaged_to_maintenance", "cleaning_to_damaged",
    "cleaning_to_maintenance", "maintenance_to_damaged", "maintenance_to_cleaning",
  ],
};

Deno.test("custody transitions - every pre-W2 rule id maps to exactly one transition id, and every other slot was opened at W2", () => {
  for (const ladder of LADDERS) {
    const targets = Object.values(RETIRED_RULE_TRANSITION[ladder]);
    assertEquals(new Set(targets).size, targets.length, `${ladder}: two rule ids share a transition`);
    assertEquals(
      [...targets, ...OPENED_AT_W2[ladder]].sort(),
      slots(CUSTODY_TRANSITIONS, ladder).map((x) => x.id).sort(),
      `${ladder}: the map and the ladder's slots differ`,
    );
  }
  // Rule ids never repeated across ladders, so an old id alone named its row.
  const outbound = new Set(Object.keys(RETIRED_RULE_TRANSITION.outbound));
  for (const id of Object.keys(RETIRED_RULE_TRANSITION.inbound)) assert(!outbound.has(id), id);
  assertEquals(outbound.size + Object.keys(RETIRED_RULE_TRANSITION.inbound).length, 40);
});

Deno.test("custody transitions - the wire refuses every retired rule id, as a transition and as the old field", () => {
  for (const [old, transition] of Object.entries(RETIRED_RULE_TRANSITION.outbound)) {
    assert(!BookingAction.safeParse({ transition: old, quantity: 1, path_source_item: ROW }).success, old);
    assert(!BookingAction.safeParse({ rule: old, quantity: 1, path_source_item: ROW }).success, `rule: ${old}`);
    assert(BookingAction.safeParse({ transition, quantity: 1, path_source_item: ROW }).success, transition);
  }
  for (const old of Object.keys(RETIRED_RULE_TRANSITION.inbound)) {
    assert(!InboundBookingAction.safeParse({ transition: old, quantity: 1, path_source_item: ROW }).success, old);
    assert(!InboundBookingAction.safeParse({ rule: old, quantity: 1, path_source_item: ROW }).success, `rule: ${old}`);
  }
  // A lever takes only its own ladder's ids (ruling 231): the inbound-only steps are not outbound wire.
  for (const id of ["staged_to_damaged", "damaged_to_damaged_settled"]) {
    assert(!BookingAction.safeParse({ transition: id, quantity: 1, path_source_item: ROW }).success, id);
  }
  assert(!InboundBookingAction.safeParse({ transition: "held_to_cleaning", quantity: 1, path_source_item: ROW }).success);
});

Deno.test("custody transitions - each ladder's id tuple is its slots, in menu order (CUSTODY_TRANSITION_IDS), both ways", () => {
  const inMenuOrder = (ladder: Ladder) => CUSTODY_TRANSITION_IDS.filter((id) => isLadderTransition(CUSTODY_TRANSITIONS[id][ladder]));
  assertEquals([...OUTBOUND_TRANSITION_IDS], inMenuOrder("outbound"));
  assertEquals([...INBOUND_TRANSITION_IDS], inMenuOrder("inbound"));
  for (const ladder of LADDERS) {
    for (const id of CUSTODY_TRANSITION_IDS) {
      assertEquals(isLadderTransitionId(ladder, id), isLadderTransition(CUSTODY_TRANSITIONS[id][ladder]), `${ladder} ${id}`);
    }
  }
});

// ── The table's shape ──

Deno.test("custody transitions - ids spell their stages, every reverse exists, and directions pair", () => {
  assertEquals([...CUSTODY_TRANSITION_IDS].sort(), Object.keys(CUSTODY_TRANSITIONS).sort());
  for (const id of CUSTODY_TRANSITION_IDS) {
    const t = CUSTODY_TRANSITIONS[id];
    assertEquals(id, `${t.from}_to_${t.to}`);
    assert(CUSTODY_STAGES.includes(t.from) && CUSTODY_STAGES.includes(t.to) && t.from !== t.to, id);
    const back = CUSTODY_TRANSITIONS[inverseTransition(id)];
    // An undo's reverse is the forward it walks back; two forwards reverse each other only as a reclassification.
    if (t.direction === "undo") assertEquals(back.direction, "forward", id);
    assert(isLadderTransition(t.outbound) || isLadderTransition(t.inbound), `${id} has no ladder at all`);
  }
});

Deno.test("custody transitions - a reverse on the same ladder swaps the service axis", () => {
  let checked = 0;
  for (const ladder of LADDERS) {
    for (const { id, s } of slots(CUSTODY_TRANSITIONS, ladder)) {
      const back = CUSTODY_TRANSITIONS[inverseTransition(id)][ladder];
      if (!isLadderTransition(back)) continue;
      checked++;
      assertEquals(
        back.service === null ? null : [back.service.from, back.service.to],
        s.service === null ? null : [s.service.to, s.service.from],
        `${ladder} ${id}`,
      );
    }
  }
  assertEquals(checked, 56, "every slot's reverse is on its own ladder");
});

Deno.test("custody transitions - every slot sits in its ladder's sections, and every arm writes its own ladder's movement", () => {
  for (const ladder of LADDERS) {
    for (const { id, s } of slots(CUSTODY_TRANSITIONS, ladder)) {
      assert(CUSTODY_LADDERS[ladder].sections.includes(s.section), `${ladder} ${id} section ${s.section}`);
      for (const type of LINE_TYPES) {
        const a = s.arms[type];
        if (a === null) continue;
        assertEquals(movementKindLadder(a.movement), ladder, `${ladder} ${id} ${type} ${a.movement}`);
        assert(contractOf(a.movement).ladders.includes(ladder), `${ladder} ${id} ${type}: ${a.movement}'s type runs on ${ladder}`);
      }
    }
  }
});

/**
 * The declared absences, exact. A new one is a decision not to give a ladder a
 * step, and should be visible as a change here.
 */
Deno.test("custody transitions - the not-applicable slots are exactly these", () => {
  const na = (ladder: Ladder) => CUSTODY_TRANSITION_IDS.filter((id) => !isLadderTransition(CUSTODY_TRANSITIONS[id][ladder]));
  assertEquals(na("outbound"), ["staged_to_damaged", "damaged_to_staged", "damaged_to_damaged_settled", "damaged_settled_to_damaged"]);
  // A unit sent back is the supplier's: nothing after `ended` happens on a purchase (W2 C10 step 5).
  assertEquals(na("inbound"), [
    "ended_to_lost", "lost_to_ended", "ended_to_damaged", "damaged_to_ended",
    "ended_to_cleaning", "cleaning_to_ended", "ended_to_maintenance", "maintenance_to_ended",
  ]);
  for (const id of CUSTODY_TRANSITION_IDS) {
    for (const ladder of LADDERS) {
      const s = CUSTODY_TRANSITIONS[id][ladder];
      if (!isLadderTransition(s)) assert(s.not_applicable.length > 0, `${ladder} ${id} states no reason`);
    }
  }
});

Deno.test("custody transitions - there is NO outbound step from a pre-departure stage into lost or damaged (gap G1)", () => {
  for (const { id, t } of slots(CUSTODY_TRANSITIONS, "outbound")) {
    if (t.to !== "lost" && t.to !== "damaged") continue;
    assert(!["quoted", "committed", "staged"].includes(t.from), `${id} reaches ${t.to} from ${t.from}`);
  }
});

// ── Each slot against MOVEMENT_CONTRACTS ──

Deno.test("custody transitions - every slot's movement carries its custody pair in places of the right kind", () => {
  const overlaps = (a: readonly string[], b: readonly string[]) => a.some((k) => b.includes(k));
  const PLACES = { outbound: CUSTODY_PLACE_KINDS, inbound: INBOUND_CUSTODY_PLACE_KINDS } as const;
  const checked = { outbound: 0, inbound: 0 };
  for (const ladder of LADDERS) {
    for (const { id, t, s } of slots(CUSTODY_TRANSITIONS, ladder)) {
      for (const type of LINE_TYPES) {
        const arm = s.arms[type];
        if (arm === null) continue;
        checked[ladder]++;
        const c = contractOf(arm.movement);
        const where = `${ladder} ${id} (${type}, ${arm.movement})`;
        assert(c.custody !== "forbidden", `${where}: the contract forbids a custody pair`);
        assert(c.booking !== "forbidden", `${where}: the contract forbids a booking`);
        // An inbound step always names its booking: the type's contract where
        // it says so, the per-code rule (`checkMovementKind`) where the merged
        // type's is optional (`receive_flag` is a `flag`).
        const kinds = PLACES[ladder];
        if (c.places === null && ladder === "outbound" && !ownsKey(type, t.from) && !ownsKey(type, t.to)) {
          // Both ends are the customer's (a sale's loss): nothing moves on a CFS shelf.
        } else if (c.places === null && ladder === "outbound") {
          // Nothing moves, so the unit is where it was: on a shelf (a flag) or at its record (not recovered).
          assert(overlaps(kinds[t.from], kinds[t.to]), `${where}: nothing moves, so both ends must be one kind of place`);
        } else if (c.places !== null) {
          assert(overlaps(kinds[t.from], c.places.from), `${where}: ${t.from} is not a place the movement leaves`);
          assert(overlaps(kinds[t.to], c.places.to), `${where}: ${t.to} is not a place the movement reaches`);
        }
        // A settle and its walk-back carry the axis by CODE: their type
        // (`rented_out` / `rented_in`) also holds the clean subrent moves.
        const settles = arm.movement === "return_to_supplier" || arm.movement === "return_to_supplier_undo";
        assertEquals(c.service === "required" || settles, s.service !== null, `${where}: the service axis disagrees`);
        if (s.service) assert(s.service.from !== s.service.to, `${where}: a flag must change the reason`);
      }
    }
  }
  assert(checked.outbound >= 20, `only ${checked.outbound} outbound arms checked — the walk stopped reaching the table`);
  // 10 receive / put-away / send-back arms, 4 damaged-on-receipt, and since W2 C10
  // step 5 the Subrent's 8 marks, 6 reclassifies and 4 settles.
  assertEquals(checked.inbound, 32, "every inbound arm reached");
});

Deno.test("custody transitions - a movement draws cost exactly when its custody pair crosses ownership", () => {
  let crossing = 0;
  let checked = 0;
  for (const { id, t, s } of slots(CUSTODY_TRANSITIONS, "outbound")) {
    for (const type of LINE_TYPES) {
      const arm = s.arms[type];
      if (arm === null) continue;
      checked++;
      const c = contractOf(arm.movement);
      const where = `outbound ${id} (${type}, ${arm.movement})`;
      const crosses = ownsKey(type, t.from) !== ownsKey(type, t.to);
      if (crosses) crossing++;
      assertEquals(c.cost === "required", crosses, `${where}: cost is required iff ownership changes hands`);
      if (!ownsKey(type, t.from) && !ownsKey(type, t.to)) {
        assertEquals(c.places, null, `${where}: units the customer owns are on no CFS shelf`);
      }
    }
  }
  for (const { id, t, s } of slots(CUSTODY_TRANSITIONS, "inbound")) {
    for (const type of LINE_TYPES) {
      const arm = s.arms[type];
      if (arm === null) continue;
      checked++;
      // A Buy's receipt costs, a Subrent's never does.
      const crosses = stageOwned("inbound", type, t.from) !== stageOwned("inbound", type, t.to);
      if (crosses) crossing++;
      assertEquals(contractOf(arm.movement).cost === "required", crosses, `inbound ${id} (${type}, ${arm.movement})`);
    }
  }
  // `sale`, `sale_return` and a Buy's `purchase` are crossings today; fewer means the walk stopped reaching them.
  assert(crossing >= 3, `only ${crossing} crossing arms — the cross-check is vacuous`);
  assert(checked >= 38, `only ${checked} arms checked`);
});

Deno.test("custody transitions - MOVEMENT_UNDOES agrees with the table's reverses, arm for arm", () => {
  // Every undo slot's arm writes the undo of what its reverse's arm writes — the
  // movement pair and the transition pair cannot disagree. A `flag` undoes a
  // `flag` (its service axis swaps), so a same-type pair is skipped.
  let checked = 0;
  for (const ladder of LADDERS) {
    for (const { id, t, s } of slots(CUSTODY_TRANSITIONS, ladder)) {
      if (t.direction !== "undo") continue;
      const fwd = CUSTODY_TRANSITIONS[inverseTransition(id)][ladder];
      if (!isLadderTransition(fwd)) continue;
      for (const type of LINE_TYPES) {
        const undo = s.arms[type]?.movement;
        const forward = fwd.arms[type]?.movement;
        if (!undo || !forward || undo === forward) continue;
        assertEquals(MOVEMENT_KIND_UNDOES[undo], forward, `${ladder} ${id} (${type})`);
        checked++;
      }
    }
  }
  // And every undo type is reached by some arm: none is declared for nothing.
  const reached = new Set<MovementKindCode>();
  for (const ladder of LADDERS) {
    for (const { s } of slots(CUSTODY_TRANSITIONS, ladder)) {
      for (const type of LINE_TYPES) {
        const a = s.arms[type];
        if (a !== null) reached.add(a.movement);
      }
    }
  }
  for (const undo of MOVEMENT_KIND_CODES.filter((c) => MOVEMENT_KIND_UNDOES[c] !== undefined)) {
    assert(reached.has(undo), `${undo} has no slot`);
  }
  // 15 outbound (mark_unrecovered_undo ×2 joined at W2) + 11 inbound (receive_undo ×2,
  // put_away_undo ×2, send_back_undo, the two settle undos, the four subrent mark
  // undos; receive_damaged_undo is a flag pair).
  assertEquals(checked, 26);
});

Deno.test("custody transitions - every outbound reverse's places mirror its forward twin's", () => {
  let checked = 0;
  for (const id of OUTBOUND_TRANSITION_IDS) {
    const reverse = inverseTransition(id);
    if (!isLadderTransitionId("outbound", reverse)) continue;
    const fwdMovement = transitionSlot("outbound", id).arms.rental?.movement;
    const back = transitionSlot("outbound", reverse).arms.rental?.movement;
    if (!fwdMovement || !back) continue;
    const fwd = contractOf(fwdMovement).places;
    const inv = contractOf(back).places;
    if (fwd === null) {
      assertEquals(inv, null, id);
    } else {
      assertEquals([...inv!.from].sort(), [...fwd.to].sort(), id);
      assertEquals([...inv!.to].sort(), [...fwd.from].sort(), id);
    }
    checked++;
  }
  assert(checked >= 14, `only ${checked} reverse pairs checked`);
});

// ── Behaviour fields, each against its definition or the code that applies it ──

Deno.test("custody transitions - slot_key is the movement, or a cleaning/maintenance flag's own reason slot", () => {
  for (const { id, t, s } of slots(CUSTODY_TRANSITIONS, "outbound")) {
    for (const type of LINE_TYPES) {
      const a = s.arms[type];
      if (a === null) continue;
      const own = a.movement === "flag"
        ? FLAG_SLOT_REASONS.find((r) => t.from === r || t.to === r)
        : undefined;
      assertEquals(a.slot_key, own === undefined ? a.movement : `${a.movement}:${own}`, `${id} ${type}`);
    }
  }
  // The inbound applier keys (movement, row): `staged_to_damaged` and its undo are one slot.
  for (const { id, s } of slots(CUSTODY_TRANSITIONS, "inbound")) {
    for (const type of LINE_TYPES) assertEquals(s.arms[type]?.slot_key ?? null, s.arms[type]?.movement ?? null, `${id} ${type}`);
  }
});

Deno.test("custody transitions - must_precede_forward is exactly an outbound undo out of an out-of-service stage", () => {
  const oos: readonly string[] = OUT_OF_SERVICE_KEYS;
  const found: string[] = [];
  for (const id of OUTBOUND_TRANSITION_IDS) {
    const t = CUSTODY_TRANSITIONS[id];
    const s = transitionSlot("outbound", id);
    assertEquals(s.must_precede_forward, t.direction === "undo" && oos.includes(t.from), id);
    assertEquals(isLossUndo(id), s.must_precede_forward, id);
    if (s.must_precede_forward) found.push(id);
  }
  assertEquals(found.length, 8);
  for (const { id, s } of slots(CUSTODY_TRANSITIONS, "inbound")) assertEquals(s.must_precede_forward, false, id);
});

Deno.test("custody transitions - flag_bound is the outbound applier's unflagged-returned allowance", () => {
  for (const { id, t, s } of slots(CUSTODY_TRANSITIONS, "outbound")) {
    // A new flag on a returned unit consumes it; units landing unflagged on `ended` restore it.
    const consumes = t.from === "ended" && s.service !== null && s.service.from === "none";
    const restores = t.to === "ended" && t.from !== "ended" && (s.service === null || s.service.to === "none");
    assertEquals(s.flag_bound, consumes ? "consumes" : restores ? "restores" : null, id);
  }
  for (const { id, s } of slots(CUSTODY_TRANSITIONS, "inbound")) assertEquals(s.flag_bound, null, id);
});

Deno.test("custody transitions - unnamed_units_allowed is what each applier accepts without units", () => {
  for (const transition of OUTBOUND_TRANSITION_IDS) {
    const s = transitionSlot("outbound", transition);
    const { from } = CUSTODY_TRANSITIONS[transition];
    // A tracked booking holding one UNTRACKED unit at the step's source.
    const booking: CustodyBooking = {
      type: s.arms.rental !== null ? "rental" : "sale",
      quantity: 1,
      status: "active",
      breakdown: fullBookingBreakdown({ [from]: 1 }),
      units: emptyBookingUnitSets(),
    };
    let accepted = true;
    try {
      applyCustodyActions(booking, [{ transition, quantity: 1, path_source_item: ROW }]);
    } catch {
      accepted = false;
    }
    assertEquals(s.unnamed_units_allowed, accepted, transition);
  }
  for (const transition of INBOUND_TRANSITION_IDS) {
    const s = transitionSlot("inbound", transition);
    const { from } = CUSTODY_TRANSITIONS[transition];
    const booking: InboundCustodyBooking = {
      type: s.arms.rental !== null ? "rental" : "sale",
      breakdown: { ...emptyBookingBreakdown(), [from]: 1 },
      units: emptyBookingUnitSets(),
    };
    let accepted = true;
    try {
      applyInboundCustodyActions(booking, [{ transition, quantity: 1, path_source_item: ROW }]);
    } catch {
      accepted = false;
    }
    assertEquals(s.unnamed_units_allowed, accepted, transition);
  }
});

Deno.test("custody transitions - wire_allowed and wire_pairing are what the wire accepts", () => {
  // Outbound: the wire schema takes every outbound id; the api's lever refuses a
  // `service`-section step (`reclassifyOnBooking`, api-cloudrun/src/services/bookings.ts).
  for (const transition of OUTBOUND_TRANSITION_IDS) {
    const s = transitionSlot("outbound", transition);
    assert(BookingAction.safeParse({ transition, quantity: 1, path_source_item: ROW }).success, transition);
    assertEquals(s.wire_allowed, s.section !== "service", transition);
    assertEquals(s.wire_pairing, null, transition);
  }
  // Inbound: the action schema refuses a settle; the request schema admits the damaged settle only beside a receive.
  const leg2 = "22222222-2222-4222-8222-222222222222";
  const receive = { uid: `PPPPPPPPPPPPPPPPPPPP:${ROW[1]}:${leg2}`, version: 0, actions: [{ transition: "committed_to_staged", quantity: 1, path_source_item: [leg2, ROW[1]] }] };
  const body = { version: 0, uuid_session: "11111111-1111-4111-8111-111111111111" };
  for (const transition of INBOUND_TRANSITION_IDS) {
    const s = transitionSlot("inbound", transition);
    const action = { transition, quantity: 1, path_source_item: ROW };
    assertEquals(s.wire_allowed, InboundBookingAction.safeParse(action).success, transition);
    if (!s.wire_allowed) continue;
    const update = { uid: `PPPPPPPPPPPPPPPPPPPP:${ROW[1]}:${ROW[0]}`, version: 0, actions: [action] };
    const alone = BulkInboundBookingUpdateInput.safeParse({ ...body, updates: [update] }).success;
    const paired = BulkInboundBookingUpdateInput.safeParse({ ...body, updates: [update, receive] }).success;
    assert(paired, transition);
    assertEquals(s.wire_pairing, alone ? null : "committed_to_staged", transition);
  }
});

Deno.test("custody transitions - wire_extras are the fields a refine allows on that step only", () => {
  const outbound = { uid_location: ID, uid_credit_note: ID } as const;
  for (const transition of OUTBOUND_TRANSITION_IDS) {
    const s = transitionSlot("outbound", transition);
    for (const [field, value] of Object.entries(outbound)) {
      const ok = BookingAction.safeParse({ transition, quantity: 1, path_source_item: ROW, [field]: value }).success;
      assertEquals((s.wire_extras as readonly string[]).includes(field), ok, `${transition} ${field}`);
    }
  }
  for (const transition of INBOUND_TRANSITION_IDS) {
    const s = transitionSlot("inbound", transition);
    const extras = {
      uid_out_of_service: { uid_out_of_service: ID },
      serial_number: { units: [{ number: 1, serial_number: "SN1" }] },
    };
    for (const [field, extra] of Object.entries(extras)) {
      const base = { transition, quantity: 1, path_source_item: ROW };
      // A step the wire refuses outright says nothing about a field; only a wire-allowed step is asked.
      if (!InboundBookingAction.safeParse(base).success) {
        assert(!(s.wire_extras as readonly string[]).includes(field), `${transition} ${field}`);
        continue;
      }
      const ok = InboundBookingAction.safeParse({ ...base, ...extra }).success;
      assertEquals((s.wire_extras as readonly string[]).includes(field), ok, `${transition} ${field}`);
    }
  }
});

Deno.test("custody transitions - draws_through is the check-out's prep and the exchange take-back's mark, and nothing else", () => {
  const found: string[] = [];
  for (const ladder of LADDERS) {
    for (const { id, s } of slots(CUSTODY_TRANSITIONS, ladder)) {
      if (s.draws_through !== null) found.push(`${ladder} ${id} ← ${s.draws_through}`);
    }
  }
  assertEquals(found, ["outbound staged_to_held ← committed_to_staged", "inbound damaged_to_damaged_settled ← held_to_damaged"]);
});

Deno.test("custody transitions - the api-only behaviour is exactly these slots", () => {
  // `partial_remainder`: api-cloudrun/src/services/inboundBookings.ts `applyInSegments`.
  // The exchange take-back is no longer a hand-written multi-movement arm: it is the settle
  // drawing through the mark (`draws_through`, pinned with the check-out above).
  const remainders: string[] = [];
  for (const ladder of LADDERS) {
    for (const { id, s } of slots(CUSTODY_TRANSITIONS, ladder)) {
      if (s.partial_remainder !== null) remainders.push(`${ladder} ${id} → ${s.partial_remainder}`);
    }
  }
  assertEquals(remainders, ["inbound damaged_to_staged → staged_to_damaged"]);
});

// ── The rendered rung tables ──

Deno.test("custody transitions - each ladder's rung table names its own steps and none of the other's", () => {
  const rowIds = (md: string) => md.trim().split("\n").slice(2).map((l) => l.split("|")[1].trim());
  for (const ladder of LADDERS) {
    const ids = ladder === "outbound" ? OUTBOUND_TRANSITION_IDS : INBOUND_TRANSITION_IDS;
    assertEquals(rowIds(getCustodyRulesMarkdown(ladder)), ids.map((id) => `\`${id}\``), ladder);
  }
  const inbound = getCustodyRulesMarkdown("inbound");
  // The arm columns carry the ladder's own line labels, and a refused arm renders as refused.
  assert(inbound.includes("rental (Subrent)") && inbound.includes("sale (Buy)"));
  assert(inbound.includes("| `held_to_ended` | Send back | held → ended | `subrent_out` | refused |"));
});

// ── Movement twins ──

Deno.test("movement twins - total over the kind codes, each class agreeing with the code's ladder", () => {
  assertEquals(Object.keys(MOVEMENT_TWINS).sort(), [...MOVEMENT_KIND_CODES].sort());
  assert(CUSTODY_LADDERS.twins === MOVEMENT_TWINS);
  for (const type of MOVEMENT_KIND_CODES) {
    const entry = MOVEMENT_TWINS[type];
    const ladder = bookingLadderOf(type);
    if ("twin" in entry) {
      const back = MOVEMENT_TWINS[entry.twin];
      assert("twin" in back && back.twin === type, `${type} ↔ ${entry.twin} is not symmetric`);
      const other = bookingLadderOf(entry.twin);
      assert(ladder !== null && other !== null && ladder !== other, `${type} ↔ ${entry.twin} must cross ladders`);
    } else if ("one_ladder" in entry) {
      assert(ladder !== null, `${type} is declared one-ladder but its contract names no ladder`);
      assert(entry.one_ladder in KEPT_SEPARATE, type);
    } else {
      assertEquals(ladder, null, `${type} is declared ladder-free but its contract names ${ladder}`);
    }
  }
});

Deno.test("movement twins - every arm writes a booking movement, never a ladder-free one", () => {
  for (const ladder of LADDERS) {
    for (const { id, s } of slots(CUSTODY_TRANSITIONS, ladder)) {
      for (const type of LINE_TYPES) {
        const a = s.arms[type];
        if (a === null) continue;
        assert(!("no_ladder" in MOVEMENT_TWINS[a.movement]), `${ladder} ${id} writes ladder-free ${a.movement}`);
      }
    }
  }
});
