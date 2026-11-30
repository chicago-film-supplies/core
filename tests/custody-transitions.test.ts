/**
 * `CUSTODY_TRANSITIONS` (`schemas/custody-transitions.ts`, custody unification
 * W1 step C4): every row of today's two wire tables maps onto exactly one
 * ladder slot and back, and each slot's behaviour fields equal what today's
 * code does per rule. Where core runs the behaviour (the wire schemas, the two
 * appliers) the pin RUNS it; the two fields only the api runs
 * (`partial_remainder`, `also_writes`) are pinned to an exact list and cite the
 * api code.
 */
import { assert, assertEquals } from "@std/assert";
import {
  BookingAction,
  BulkInboundBookingUpdateInput,
  CUSTODY_LADDERS,
  CUSTODY_RULE_IDS,
  CUSTODY_RULES,
  CUSTODY_STAGES,
  CUSTODY_TRANSITION_IDS,
  CUSTODY_TRANSITIONS,
  type CustodyRule,
  type CustodyStage,
  type CustodyTransition,
  type CustodyTransitionId,
  custodyMovementSlot,
  INBOUND_CUSTODY_RULE_IDS,
  INBOUND_CUSTODY_RULES,
  InboundBookingAction,
  type InboundCustodyRule,
  inverseTransition,
  isLadderTransition,
  isLossUndo,
  KEPT_SEPARATE,
  type LadderTransition,
  MOVEMENT_CONTRACTS,
  MOVEMENT_TWINS,
  MOVEMENT_TYPES,
} from "../src/schemas/mod.ts";
import { applyCustodyActions, type CustodyBooking } from "../src/utils/custody.ts";
import { applyInboundCustodyActions, type InboundCustodyBooking } from "../src/utils/bookings-inbound.ts";
import { fullBookingBreakdown } from "../src/utils/bookings.ts";
import { emptyBookingUnitSets } from "../src/schemas/_breakdown.ts";
import { emptyInboundBreakdown, emptyInboundUnitSets } from "../src/schemas/_inbound-breakdown.ts";

type Table = Readonly<Record<CustodyTransitionId, CustodyTransition>>;
type Ladder = "outbound" | "inbound";
const LINE_TYPES = ["rental", "sale"] as const;

/** Both ladders' old rows, mapped to stages through each ladder's own key map. */
const OLD: Record<Ladder, readonly (CustodyRule | InboundCustodyRule)[]> = {
  outbound: CUSTODY_RULES,
  inbound: INBOUND_CUSTODY_RULES,
};
const stageOf = (ladder: Ladder, key: string): CustodyStage =>
  (CUSTODY_LADDERS[ladder].key_map.rental as Readonly<Record<string, CustodyStage>>)[key];

/** Every slot of `table` on `ladder`, with its transition id. */
function slots(table: Table, ladder: Ladder): { id: CustodyTransitionId; t: CustodyTransition; s: LadderTransition<string> }[] {
  const out = [];
  for (const id of Object.keys(table) as CustodyTransitionId[]) {
    const t = table[id];
    const s = t[ladder];
    if (isLadderTransition<string>(s)) out.push({ id, t, s });
  }
  return out;
}

/**
 * Every disagreement between `table` and today's wire tables, row for row:
 * movement per line type, direction, inverse, billable, service shape, section
 * and description; and every slot names a row (no orphan either way).
 */
function mappingProblems(table: Table): string[] {
  const problems: string[] = [];
  for (const ladder of ["outbound", "inbound"] as const) {
    const ladderSlots = slots(table, ladder);
    for (const r of OLD[ladder]) {
      const hits = ladderSlots.filter((x) => x.s.rule === r.id);
      if (hits.length !== 1) {
        problems.push(`${ladder} ${r.id}: ${hits.length} slots`);
        continue;
      }
      const { id, t, s } = hits[0];
      const want = (k: string, a: unknown, b: unknown) => {
        if (JSON.stringify(a) !== JSON.stringify(b)) problems.push(`${ladder} ${r.id} (${id}) ${k}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`);
      };
      want("from", t.from, stageOf(ladder, r.from));
      want("to", t.to, stageOf(ladder, r.to));
      want("direction", t.direction, r.direction);
      const inverseRule = r.inverse === null ? null : ladderSlots.find((x) => x.s.rule === r.inverse)?.id ?? "(no slot)";
      want("inverse", inverseRule, inverseTransition(id));
      want("billable", s.billable, "billable" in r ? r.billable : false);
      want("service", s.service, r.service);
      want("section", s.section, r.stage);
      want("description", s.description, r.description);
      for (const type of LINE_TYPES) want(`${type} movement`, s.arms[type]?.movement ?? null, r[type]?.movement ?? null);
    }
    const ids: readonly string[] = ladder === "outbound" ? CUSTODY_RULE_IDS : INBOUND_CUSTODY_RULE_IDS;
    for (const { id, s } of ladderSlots) if (!ids.includes(s.rule)) problems.push(`${ladder} ${id}: names no rule (${s.rule})`);
  }
  return problems;
}

Deno.test("custody transitions - every old row maps onto exactly one slot and back", () => {
  assertEquals(mappingProblems(CUSTODY_TRANSITIONS), []);
  assertEquals(slots(CUSTODY_TRANSITIONS, "outbound").length, CUSTODY_RULES.length);
  assertEquals(slots(CUSTODY_TRANSITIONS, "inbound").length, INBOUND_CUSTODY_RULES.length);
});

Deno.test("custody transitions - removing an arm or a slot turns the mapping red (planted)", () => {
  const noSlot: Table = {
    ...CUSTODY_TRANSITIONS,
    committed_to_staged: { ...CUSTODY_TRANSITIONS.committed_to_staged, outbound: { not_applicable: "planted" } },
  };
  assert(mappingProblems(noSlot).some((p) => p.startsWith("outbound prep:")), "a removed slot orphans its old row");
  const receive = CUSTODY_TRANSITIONS.committed_to_staged.inbound;
  assert(isLadderTransition(receive));
  const noArm: Table = {
    ...CUSTODY_TRANSITIONS,
    committed_to_staged: { ...CUSTODY_TRANSITIONS.committed_to_staged, inbound: { ...receive, arms: { ...receive.arms, sale: null } } },
  };
  assert(mappingProblems(noArm).some((p) => p.includes("sale movement")), "a removed arm disagrees with the row");
});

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

Deno.test("custody transitions - every slot sits in its ladder's sections, and every arm writes its own ladder's movement", () => {
  for (const ladder of ["outbound", "inbound"] as const) {
    for (const { id, s } of slots(CUSTODY_TRANSITIONS, ladder)) {
      assert(CUSTODY_LADDERS[ladder].sections.includes(s.section), `${ladder} ${id} section ${s.section}`);
      for (const type of LINE_TYPES) {
        const a = s.arms[type];
        if (a === null) continue;
        assertEquals(MOVEMENT_CONTRACTS[a.movement].booking_ladder, ladder, `${ladder} ${id} ${type} ${a.movement}`);
      }
    }
  }
});

/**
 * The declared absences, exact. A new one is a decision not to give a ladder a
 * step, and should be visible as a change here.
 */
Deno.test("custody transitions - the not-applicable slots are exactly these", () => {
  const na = (ladder: Ladder) =>
    CUSTODY_TRANSITION_IDS.filter((id) => !isLadderTransition<string>(CUSTODY_TRANSITIONS[id][ladder]));
  assertEquals(na("outbound"), ["staged_to_damaged", "damaged_to_staged", "held_to_lost_unrecovered", "lost_unrecovered_to_held"]);
  assertEquals(na("inbound").length, 20);
  for (const id of CUSTODY_TRANSITION_IDS) {
    for (const ladder of ["outbound", "inbound"] as const) {
      const s = CUSTODY_TRANSITIONS[id][ladder];
      if (!isLadderTransition<string>(s)) assert(s.not_applicable.length > 0, `${ladder} ${id} states no reason`);
    }
  }
});

// ── Behaviour fields, each against the code that applies it today ──

const ROW = ["00000000-0000-4000-8000-000000000000", "AAAAAAAAAAAAAAAAAAAA"];
const ID = "FFFFFFFFFFFFFFFFFFFF";

Deno.test("custody transitions - slot_key is the movement-id slot today's appliers key on", () => {
  for (const r of CUSTODY_RULES) {
    const { s } = slots(CUSTODY_TRANSITIONS, "outbound").find((x) => x.s.rule === r.id)!;
    for (const type of LINE_TYPES) assertEquals(s.arms[type]?.slot_key ?? null, custodyMovementSlot(r, type), `${r.id} ${type}`);
  }
  // The inbound applier keys (movement, row): `receive_damaged` and its undo are one slot.
  for (const { id, s } of slots(CUSTODY_TRANSITIONS, "inbound")) {
    for (const type of LINE_TYPES) assertEquals(s.arms[type]?.slot_key ?? null, s.arms[type]?.movement ?? null, `${id} ${type}`);
  }
});

Deno.test("custody transitions - must_precede_forward is the outbound loss-mark undo, and only that", () => {
  for (const r of CUSTODY_RULES) {
    const { s } = slots(CUSTODY_TRANSITIONS, "outbound").find((x) => x.s.rule === r.id)!;
    assertEquals(s.must_precede_forward, isLossUndo(r.id), r.id);
  }
  for (const { id, s } of slots(CUSTODY_TRANSITIONS, "inbound")) assertEquals(s.must_precede_forward, false, id);
});

Deno.test("custody transitions - flag_bound is the outbound applier's unflagged-returned allowance", () => {
  for (const r of CUSTODY_RULES) {
    const { s } = slots(CUSTODY_TRANSITIONS, "outbound").find((x) => x.s.rule === r.id)!;
    // The two expressions `applyCustodyActions` evaluates (`addsFlag`, and units landing unflagged on `returned`).
    const consumes = r.from === "returned" && r.service !== null && r.service.from === "none";
    const restores = r.to === "returned" && r.from !== "returned" && (r.service === null || r.service.to === "none");
    assertEquals(s.flag_bound, consumes ? "consumes" : restores ? "restores" : null, r.id);
  }
  for (const { id, s } of slots(CUSTODY_TRANSITIONS, "inbound")) assertEquals(s.flag_bound, null, id);
});

Deno.test("custody transitions - unnamed_units_allowed is what each applier accepts without units", () => {
  for (const r of CUSTODY_RULES) {
    const { s } = slots(CUSTODY_TRANSITIONS, "outbound").find((x) => x.s.rule === r.id)!;
    // A tracked booking holding one UNTRACKED unit at the rule's source.
    const booking: CustodyBooking = {
      type: r.rental !== null ? "rental" : "sale",
      quantity: 1,
      status: "active",
      breakdown: fullBookingBreakdown({ [r.from]: 1 }),
      units: emptyBookingUnitSets(),
    };
    let accepted = true;
    try {
      applyCustodyActions(booking, [{ rule: r.id, quantity: 1, path_source_item: ROW }]);
    } catch {
      accepted = false;
    }
    assertEquals(s.unnamed_units_allowed, accepted, r.id);
  }
  for (const r of INBOUND_CUSTODY_RULES) {
    const { s } = slots(CUSTODY_TRANSITIONS, "inbound").find((x) => x.s.rule === r.id)!;
    const booking: InboundCustodyBooking = {
      type: r.rental !== null ? "rental" : "sale",
      breakdown: { ...emptyInboundBreakdown(), [r.from]: 1 },
      units: emptyInboundUnitSets(),
    };
    let accepted = true;
    try {
      applyInboundCustodyActions(booking, [{ rule: r.id, quantity: 1, path_source_item: ROW }]);
    } catch {
      accepted = false;
    }
    assertEquals(s.unnamed_units_allowed, accepted, r.id);
  }
});

Deno.test("custody transitions - wire_allowed and wire_pairing are what the wire accepts", () => {
  // Outbound: the wire schema takes every rule id; the api's lever refuses a
  // `service`-section rule (`reclassifyOnBooking`, api-cloudrun/src/services/bookings.ts).
  for (const r of CUSTODY_RULES) {
    const { s } = slots(CUSTODY_TRANSITIONS, "outbound").find((x) => x.s.rule === r.id)!;
    assert(BookingAction.safeParse({ rule: r.id, quantity: 1, path_source_item: ROW }).success, r.id);
    assertEquals(s.wire_allowed, r.stage !== "service", r.id);
    assertEquals(s.wire_pairing, null, r.id);
  }
  // Inbound: the action schema refuses a settle; the request schema admits `settle_damaged` only beside a receive.
  const leg2 = "22222222-2222-4222-8222-222222222222";
  const receive = { uid: `PPPPPPPPPPPPPPPPPPPP:${ROW[1]}:${leg2}`, version: 0, actions: [{ rule: "receive", quantity: 1, path_source_item: [leg2, ROW[1]] }] };
  const body = { version: 0, uuid_session: "11111111-1111-4111-8111-111111111111" };
  for (const r of INBOUND_CUSTODY_RULES) {
    const { s } = slots(CUSTODY_TRANSITIONS, "inbound").find((x) => x.s.rule === r.id)!;
    const action = { rule: r.id, quantity: 1, path_source_item: ROW };
    assertEquals(s.wire_allowed, InboundBookingAction.safeParse(action).success, r.id);
    if (!s.wire_allowed) continue;
    const update = { uid: `PPPPPPPPPPPPPPPPPPPP:${ROW[1]}:${ROW[0]}`, version: 0, actions: [action] };
    const alone = BulkInboundBookingUpdateInput.safeParse({ ...body, updates: [update] }).success;
    const paired = BulkInboundBookingUpdateInput.safeParse({ ...body, updates: [update, receive] }).success;
    assert(paired, r.id);
    assertEquals(s.wire_pairing, alone ? null : "committed_to_staged", r.id);
  }
});

Deno.test("custody transitions - wire_extras are the fields a refine allows on that rule only", () => {
  const outbound = { uid_location: ID, uid_credit_note: ID } as const;
  for (const r of CUSTODY_RULES) {
    const { s } = slots(CUSTODY_TRANSITIONS, "outbound").find((x) => x.s.rule === r.id)!;
    for (const [field, value] of Object.entries(outbound)) {
      const ok = BookingAction.safeParse({ rule: r.id, quantity: 1, path_source_item: ROW, [field]: value }).success;
      assertEquals((s.wire_extras as readonly string[]).includes(field), ok, `${r.id} ${field}`);
    }
  }
  for (const r of INBOUND_CUSTODY_RULES) {
    const { s } = slots(CUSTODY_TRANSITIONS, "inbound").find((x) => x.s.rule === r.id)!;
    const extras = {
      uid_out_of_service: { uid_out_of_service: ID },
      serial_number: { units: [{ number: 1, serial_number: "SN1" }] },
    };
    for (const [field, extra] of Object.entries(extras)) {
      const base = { rule: r.id, quantity: 1, path_source_item: ROW };
      // A rule the wire refuses outright says nothing about a field; only a wire-allowed rule is asked.
      if (!InboundBookingAction.safeParse(base).success) {
        assert(!(s.wire_extras as readonly string[]).includes(field), `${r.id} ${field}`);
        continue;
      }
      const ok = InboundBookingAction.safeParse({ ...base, ...extra }).success;
      assertEquals((s.wire_extras as readonly string[]).includes(field), ok, `${r.id} ${field}`);
    }
  }
});

Deno.test("custody transitions - the api-only behaviour is exactly these slots", () => {
  // `partial_remainder`: api-cloudrun/src/services/inboundBookings.ts `applyInSegments`.
  // `also_writes`: api-cloudrun/src/lib/inboundExchangeRider.ts (a paired settle_damaged opens its record with a `flag`).
  const remainders: string[] = [];
  const alsoWrites: string[] = [];
  for (const ladder of ["outbound", "inbound"] as const) {
    for (const { id, s } of slots(CUSTODY_TRANSITIONS, ladder)) {
      if (s.partial_remainder !== null) remainders.push(`${ladder} ${id} → ${s.partial_remainder}`);
      for (const type of LINE_TYPES) {
        const a = s.arms[type];
        if (a !== null && a.also_writes.length > 0) alsoWrites.push(`${ladder} ${id} ${type}: ${a.also_writes.join(",")}`);
      }
    }
  }
  assertEquals(remainders, ["inbound damaged_to_staged → staged_to_damaged"]);
  assertEquals(alsoWrites, ["inbound held_to_damaged rental: flag"]);
});

// ── Movement twins ──

Deno.test("movement twins - total over the movement types, each class agreeing with the contract's ladder", () => {
  assertEquals(Object.keys(MOVEMENT_TWINS).sort(), [...MOVEMENT_TYPES].sort());
  assert(CUSTODY_LADDERS.twins === MOVEMENT_TWINS);
  for (const type of MOVEMENT_TYPES) {
    const entry = MOVEMENT_TWINS[type];
    const ladder = MOVEMENT_CONTRACTS[type].booking_ladder;
    if ("twin" in entry) {
      const back = MOVEMENT_TWINS[entry.twin];
      assert("twin" in back && back.twin === type, `${type} ↔ ${entry.twin} is not symmetric`);
      const other = MOVEMENT_CONTRACTS[entry.twin].booking_ladder;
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
  for (const ladder of ["outbound", "inbound"] as const) {
    for (const { id, s } of slots(CUSTODY_TRANSITIONS, ladder)) {
      for (const type of LINE_TYPES) {
        const a = s.arms[type];
        if (a === null) continue;
        assert(!("no_ladder" in MOVEMENT_TWINS[a.movement]), `${ladder} ${id} writes ladder-free ${a.movement}`);
      }
    }
  }
});
