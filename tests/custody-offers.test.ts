/**
 * `custodyOffers` (`utils/custody-offers.ts`, custody unification W1 step C8,
 * ruling 219) equals TODAY's offers:
 *
 * - **forward, outbound** — the C1 fixture's menus (`tests/fixtures/custody-baseline.json`)
 *   on every cell, then `custodyActionsFor` over a sweep of breakdowns and
 *   contexts, order included (undos excluded: they moved to the journal);
 * - **undo, outbound** — today's per-STAGE undo capacity equals the per-MOVEMENT
 *   undo of one movement large enough to hold it, rule for rule, over the same
 *   sweep (owner, 2026-11-30: one undo grain, per movement);
 * - **inbound, forward** — every offered step applies in C1's inbound steps,
 *   and every step C1 applies that an operator may send alone is offered;
 * - **inbound, undo** — each journal movement's undo equals the manager's
 *   `undoActionFor` rule (`manager/src/utils/inboundActions.ts`), written here
 *   over `INBOUND_CUSTODY_RULES`: a forward row outside `settle`, with an
 *   inverse, is undone by its inverse; capped at the units still where it put them.
 */
import { assert, assertEquals } from "@std/assert";
import {
  BOOKING_BREAKDOWN_KEYS,
  type BookingBreakdownKeyType,
  CUSTODY_RULE_IDS,
  CUSTODY_RULES,
  CUSTODY_TRANSITION_IDS,
  CUSTODY_TRANSITIONS,
  type CustodyRuleId,
  emptyInboundBreakdown,
  INBOUND_BOOKING_TYPES,
  INBOUND_BREAKDOWN_KEYS,
  INBOUND_CUSTODY_RULES,
  type InboundBreakdownKeyType,
  isLadderTransition,
} from "../src/schemas/mod.ts";
import { COMPONENT_TYPES } from "../src/schemas/common.ts";
import { fullBookingBreakdown } from "../src/utils/bookings.ts";
import { custodyActionsFor, type CustodyBooking, custodyOfferSources } from "../src/utils/custody.ts";
import { custodyOffers, type OfferJournalMovement } from "../src/utils/custody-offers.ts";
import { CUSTODY_LADDERS } from "../src/schemas/custody-ladders.ts";

interface FixtureOffer {
  rule: string;
  max: number;
  natural: boolean;
}
interface Fixture {
  outbound: Record<string, Record<string, { offers: FixtureOffer[] }>>;
  inbound: Record<string, Record<string, { steps: Record<string, unknown | null> }>>;
}
const fixture: Fixture = JSON.parse(
  Deno.readTextFileSync(new URL("./fixtures/custody-baseline.json", import.meta.url)),
);

/** A C1 shape name back to its breakdown: one key at 2 units, or `a+b` at 1 each (`tests/helpers/custody-baseline.ts`). */
function shapeFill(shape: string): Record<string, number> {
  const keys = shape.split("+");
  return Object.fromEntries(keys.map((k) => [k, keys.length === 1 ? 2 : 1]));
}

const OUTBOUND_KEYS: ReadonlySet<string> = new Set(BOOKING_BREAKDOWN_KEYS);
const INBOUND_KEYS: ReadonlySet<string> = new Set(INBOUND_BREAKDOWN_KEYS);
const isOutboundKey = (k: string): k is BookingBreakdownKeyType => OUTBOUND_KEYS.has(k);
const isInboundKey = (k: string): k is InboundBreakdownKeyType => INBOUND_KEYS.has(k);

const pick = (o: { rule: string; max: number; natural: boolean }): FixtureOffer => ({ rule: o.rule, max: o.max, natural: o.natural });

/** A small deterministic PRNG, so a failing sweep reproduces. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Today's outbound undo rules: their offers moved from the stage to the journal. */
const UNDO_RULES: ReadonlySet<string> = new Set(CUSTODY_RULES.filter((r) => r.direction === "undo").map((r) => r.id));

/** The stored outbound key a stage reads as, through the one key map. */
const outboundKeyOf = (stage: string): BookingBreakdownKeyType | undefined =>
  BOOKING_BREAKDOWN_KEYS.find((k) => CUSTODY_LADDERS.outbound.key_map.rental[k] === stage);

/** One movement per outbound forward slot an operator sends, each `quantity` big: the journal that holds every stage undo. */
function bigJournal(quantity: number): OfferJournalMovement[] {
  const out: OfferJournalMovement[] = [];
  for (const id of CUSTODY_TRANSITION_IDS) {
    const t = CUSTODY_TRANSITIONS[id];
    const from = outboundKeyOf(t.from);
    const to = outboundKeyOf(t.to);
    if (t.direction !== "forward" || from === undefined || to === undefined) continue;
    out.push({ uid: `m-${id}`, custody: { from, to }, quantity, units: [], path_source_item: ["leg", "row"] });
  }
  return out;
}

Deno.test("custodyOffers (outbound, forward) equals the C1 menus on every cell", () => {
  let cells = 0;
  for (const type of ["rental", "sale"] as const) {
    for (const [shape, cell] of Object.entries(fixture.outbound[type])) {
      const fill = Object.fromEntries(Object.entries(shapeFill(shape)).filter(([k]) => isOutboundKey(k)));
      const breakdown = fullBookingBreakdown(fill);
      assertEquals(
        custodyOffers("outbound", { type, breakdown }, [], { canStage: true }).map(pick),
        cell.offers.filter((o) => !UNDO_RULES.has(o.rule)),
        `${type} ${shape}`,
      );
      cells++;
    }
  }
  assert(cells >= 20, `reached only ${cells} cells`);
});

Deno.test("custodyOffers (outbound) equals custodyActionsFor over a sweep: forward as offered, undos per movement at the stage's capacity", () => {
  const next = rng(219);
  const units = () => Math.floor(next() * 3);
  for (let i = 0; i < 4000; i++) {
    const type = COMPONENT_TYPES[i % COMPONENT_TYPES.length];
    const breakdown = fullBookingBreakdown(Object.fromEntries(BOOKING_BREAKDOWN_KEYS.map((k) => [k, units()])));
    const canStage = next() < 0.7;
    const unflaggedReturned = next() < 0.5 ? undefined : units();
    const undoable: Partial<Record<CustodyRuleId, number>> | undefined = next() < 0.5
      ? undefined
      : Object.fromEntries(CUSTODY_RULE_IDS.filter(() => next() < 0.5).map((id) => [id, units()]));
    const booking: CustodyBooking = { type, breakdown, quantity: 0, status: "reserved" };
    const old = custodyActionsFor(booking, { canPrepCheckout: canStage, unflaggedReturned, undoable }).map(pick);
    const ctx = { canStage, unflaggedReturned, undoable };
    const label = JSON.stringify({ type, breakdown, canStage, unflaggedReturned, undoable });
    const now = custodyOffers("outbound", { type, breakdown }, bigJournal(1000), ctx);
    assertEquals(now.filter((o) => o.direction === "forward").map(pick), old.filter((o) => !UNDO_RULES.has(o.rule)), label);
    // Each stage undo's capacity is the undo of a movement big enough to hold it.
    const undosNow = new Map(now.filter((o) => o.direction === "undo").map((o) => [o.rule, o.max]));
    const undosOld = new Map(old.filter((o) => UNDO_RULES.has(o.rule)).map((o) => [o.rule, o.max]));
    assertEquals(undosNow, undosOld, label);
  }
});

Deno.test("draws_through states custodyOfferSources: a check-out takes reserved units too, every other step only its from", () => {
  for (const id of CUSTODY_TRANSITION_IDS) {
    const slot = CUSTODY_TRANSITIONS[id].outbound;
    if (!isLadderTransition<CustodyRuleId>(slot)) continue;
    const keyOf = (stage: string) =>
      BOOKING_BREAKDOWN_KEYS.find((k) => CUSTODY_LADDERS.outbound.key_map.rental[k] === stage);
    const sources = [
      ...(slot.draws_through === null ? [] : [keyOf(CUSTODY_TRANSITIONS[slot.draws_through].from)]),
      keyOf(CUSTODY_TRANSITIONS[id].from),
    ];
    assertEquals(sources, custodyOfferSources(slot.rule), slot.rule);
  }
});

Deno.test("custodyOffers (inbound) offers exactly the forward steps C1 applies that an operator sends alone", () => {
  let offered = 0;
  for (const type of INBOUND_BOOKING_TYPES) {
    for (const [shape, cell] of Object.entries(fixture.inbound[type])) {
      const fill = Object.fromEntries(Object.entries(shapeFill(shape)).filter(([k]) => isInboundKey(k)));
      const breakdown = { ...emptyInboundBreakdown(), ...fill };
      const offers = custodyOffers("inbound", { type, breakdown }, [], { canStage: true });
      assertEquals(offers.filter((o) => o.direction === "undo"), [], "inbound undos are per movement");
      const applies = INBOUND_CUSTODY_RULES.filter((r) =>
        r.direction === "forward" && cell.steps[r.id] !== null &&
        CUSTODY_TRANSITION_IDS.some((id) => {
          const slot = CUSTODY_TRANSITIONS[id].inbound;
          return isLadderTransition<string>(slot) && slot.rule === r.id && slot.wire_allowed && slot.wire_pairing === null;
        })
      ).map((r) => r.id);
      assertEquals(offers.map((o) => o.rule).sort(), [...applies].sort(), `${type} ${shape}`);
      offered += offers.length;
    }
  }
  assert(offered > 5, `offered only ${offered}`);
});

Deno.test("custodyOffers (inbound) offers each journal movement's undo by today's rule", () => {
  const breakdown = Object.fromEntries(INBOUND_BREAKDOWN_KEYS.map((k) => [k, 5]));
  let undos = 0;
  for (const type of INBOUND_BOOKING_TYPES) {
    for (const r of INBOUND_CUSTODY_RULES) {
      const m: OfferJournalMovement = {
        uid: `m-${r.id}`,
        custody: { from: r.from, to: r.to },
        quantity: 2,
        units: [{ number: 7 }],
        path_source_item: ["leg", "row"],
      };
      // The manager's rule, plus one fact it never needed to check: the undo applies to this line type at all
      // (C1's applier, at a cell holding units where the step put them; a Buy is never sent back).
      const applies = r.inverse !== null && fixture.inbound[type][r.to]?.steps[r.inverse] != null;
      const expected = r.direction === "forward" && r.stage !== "settle" && applies ? r.inverse : null;
      const got = custodyOffers("inbound", { type, breakdown }, [m], { canStage: true }).filter((o) => o.movement);
      assertEquals(got.map((o) => o.rule), expected === null ? [] : [expected], `${type} ${r.id}`);
      if (expected !== null) {
        assertEquals(got[0].movement, { uid: m.uid, units: [7], path_source_item: ["leg", "row"] });
        assertEquals(got[0].max, 2);
        undos++;
      }
    }
  }
  assert(undos > 4, `offered only ${undos} movement undos`);
  // A movement whose units have moved on offers nothing until the later step is undone.
  const received: OfferJournalMovement = { uid: "m-r", custody: { from: "ordered", to: "received" }, quantity: 2, units: [], path_source_item: ["leg", "row"] };
  const movedOn = { ...emptyInboundBreakdown(), stocked: 2 };
  assertEquals(custodyOffers("inbound", { type: "rental", breakdown: movedOn }, [received], { canStage: true }).filter((o) => o.movement), []);
  const partly = { ...emptyInboundBreakdown(), received: 1, stocked: 1 };
  assertEquals(custodyOffers("inbound", { type: "rental", breakdown: partly }, [received], { canStage: true }).filter((o) => o.movement).map((o) => o.max), [1]);
  // A movement naming no row cannot be undone through the lever.
  const noRow: OfferJournalMovement = { uid: "m", custody: { from: "ordered", to: "received" }, quantity: 1, units: [], path_source_item: [] };
  assertEquals(custodyOffers("inbound", { type: "rental", breakdown }, [noRow], { canStage: true }).filter((o) => o.movement), []);
});
