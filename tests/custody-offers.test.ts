/**
 * `custodyOffers` (`utils/custody-offers.ts`, custody unification W1 step C8,
 * ruling 219) equals TODAY's offers:
 *
 * - **forward, outbound** — the C1 fixture's menus (`tests/fixtures/custody-baseline.json`)
 *   on every cell, then `custodyActionsFor` over a sweep of breakdowns and
 *   contexts, order included (undos excluded: they moved to the journal);
 * - **undo, outbound** — today's per-STAGE undo capacity equals the per-MOVEMENT
 *   undo of one movement large enough to hold it, step for step, over the same
 *   sweep (owner, 2026-11-30: one undo grain, per movement);
 * - **inbound, forward** — every offered step applies in C1's inbound steps,
 *   and every step C1 applies that an operator may send alone is offered;
 * - **inbound, undo** — each journal movement's undo equals the manager's
 *   `undoActionFor` rule (`manager/src/utils/inboundActions.ts`), written here
 *   over the inbound slots: a forward step outside `settle`, with a reverse on
 *   its ladder, is undone by that reverse; capped at the units still where it
 *   put them.
 *
 * The C1 fixture speaks the retired rule ids; it is read through
 * `transitionOfRetired` / `retiredRuleOf` (`tests/helpers/custody-baseline.ts`).
 */
import { assert, assertEquals } from "@std/assert";
import {
  CUSTODY_STAGES,
  type CustodyStage,
  CUSTODY_TRANSITION_IDS,
  CUSTODY_TRANSITIONS,
  type CustodyTransitionId,
  emptyBookingBreakdown,
  BOOKING_TYPES,
  INBOUND_TRANSITION_IDS,
  inverseTransition,
  isLadderTransition,
  isLadderTransitionId,
  OUTBOUND_TRANSITION_IDS,
  type OutboundTransitionId,
  transitionSlot,
} from "../src/schemas/mod.ts";
import { fullBookingBreakdown } from "../src/utils/bookings.ts";
import { custodyActionsFor, type CustodyBooking, custodyOfferSources } from "../src/utils/custody.ts";
import { custodyOffers, type LadderOffer, type OfferJournalMovement } from "../src/utils/custody-offers.ts";
import type { Holdings } from "../src/utils/custody-chain.ts";
import { claim, holdings, ORDER_B, OTHER_B, PURCHASE_B, ROW, SHELF2, STAGE, STORE, uncountedHoldings } from "./helpers/holdings.ts";
import {
  loadCustodyBaseline,
  type OutboundCell,
  retiredKeyOf,
  retiredRuleOf,
  shapeStages,
  transitionOfRetired,
} from "./helpers/custody-baseline.ts";
import { ruledOffersAdded } from "./helpers/custody-ruled.ts";

/** A fixture offer, its retired rule id read as the transition it became. */
interface FixtureOffer {
  transition: CustodyTransitionId;
  max: number;
  natural: boolean;
}
const fromFixture = (o: OutboundCell["offers"][number]): FixtureOffer => ({
  transition: transitionOfRetired("outbound", o.rule),
  max: o.max,
  natural: o.natural,
});
/** A ruled offer, its transition checked against the closed vocabulary instead of cast to it. */
const fromRuled = (o: { transition: string; max: number; natural: boolean }): FixtureOffer => {
  const transition = CUSTODY_TRANSITION_IDS.find((id) => id === o.transition);
  if (transition === undefined) throw new Error(`a ruled offer names no transition: ${o.transition}`);
  return { transition, max: o.max, natural: o.natural };
};
const fixture = loadCustodyBaseline();

/** A fixed instant: tests that need an order give each movement its own `number`. */
const T0 = "2026-11-30T09:00:00.000-06:00";

const pick = (o: { transition: CustodyTransitionId; max: number; natural: boolean }): FixtureOffer => ({
  transition: o.transition,
  max: o.max,
  natural: o.natural,
});

/** A small deterministic PRNG, so a failing sweep reproduces. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** The outbound undo steps: their offers moved from the stage to the journal. */
const UNDO_STEPS: ReadonlySet<CustodyTransitionId> = new Set(
  OUTBOUND_TRANSITION_IDS.filter((id) => transitionSlot("outbound", id).direction === "undo"),
);

/**
 * The stages the outbound steps name. Since W2 C10 a stored key IS its stage;
 * the transit placeholders (ruling 308) and `damaged_settled` (ruling 307) are
 * stages no outbound booking reaches, so the pins leave them out.
 * `lost_unrecovered` is reached since step 5 (ruling 212's "not recovered").
 */
const OUTBOUND_TODAY: ReadonlySet<CustodyStage> = new Set(
  CUSTODY_STAGES.filter((s) => !["transit_to_holder", "transit_to_owner", "damaged_settled"].includes(s)),
);
const outboundKeyOf = (stage: CustodyStage): CustodyStage | undefined => OUTBOUND_TODAY.has(stage) ? stage : undefined;

/** One journal per outbound forward slot an operator sends, each a single `quantity`-big movement alone on its row. */
function slotJournals(quantity: number): OfferJournalMovement[][] {
  const out: OfferJournalMovement[][] = [];
  for (const id of CUSTODY_TRANSITION_IDS) {
    const t = CUSTODY_TRANSITIONS[id];
    const from = outboundKeyOf(t.from);
    const to = outboundKeyOf(t.to);
    if (!isLadderTransition(t.outbound) || t.outbound.direction !== "forward" || from === undefined || to === undefined) continue;
    out.push([{ uid: `m-${id}`, custody: { from, to }, quantity, units: [], path_source_item: ["leg", "row"], date: T0, number: 1 }]);
  }
  return out;
}

Deno.test("custodyOffers (outbound, forward) equals the C1 menus on every cell", () => {
  let cells = 0;
  for (const type of ["rental", "sale"] as const) {
    for (const [shape, cell] of Object.entries(fixture.outbound[type])) {
      const breakdown = fullBookingBreakdown(shapeStages("outbound", shape));
      assertEquals(
        custodyOffers("outbound", { type, breakdown }, [], { canStage: true }).map(pick),
        [
          ...cell.offers.map(fromFixture).filter((o) => !UNDO_STEPS.has(o.transition)),
          ...ruledOffersAdded("outbound", type, shape).map(fromRuled),
        ],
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
    const type = BOOKING_TYPES[i % BOOKING_TYPES.length];
    // Over the stages today's menus know (the placeholders are not offered yet).
    const breakdown = fullBookingBreakdown(Object.fromEntries([...OUTBOUND_TODAY].map((k) => [k, units()])));
    const canStage = next() < 0.7;
    const unflaggedReturned = next() < 0.5 ? undefined : units();
    const undoable: Partial<Record<OutboundTransitionId, number>> | undefined = next() < 0.5
      ? undefined
      : Object.fromEntries(OUTBOUND_TRANSITION_IDS.filter(() => next() < 0.5).map((id) => [id, units()]));
    const booking: CustodyBooking = { type, breakdown, quantity: 0, status: "committed" };
    const old = custodyActionsFor(booking, { canPrepCheckout: canStage, unflaggedReturned, undoable }).map(pick);
    const ctx = { canStage, unflaggedReturned, undoable };
    const label = JSON.stringify({ type, breakdown, canStage, unflaggedReturned, undoable });
    const now = custodyOffers("outbound", { type, breakdown }, [], ctx);
    assertEquals(now.filter((o) => o.direction === "forward").map(pick), old.filter((o) => !UNDO_STEPS.has(o.transition)), label);
    // Each stage undo's capacity is the undo of a movement big enough to hold it, alone on its row.
    const undosNow = new Map(
      slotJournals(1000).flatMap((j) => custodyOffers("outbound", { type, breakdown }, j, ctx)).filter((o) => o.direction === "undo").map((o) => [o.transition, o.max]),
    );
    const undosOld = new Map(old.filter((o) => UNDO_STEPS.has(o.transition)).map((o) => [o.transition, o.max]));
    assertEquals(undosNow, undosOld, label);
  }
});

Deno.test("draws_through states custodyOfferSources: a check-out takes reserved units too, every other step only its from", () => {
  for (const id of OUTBOUND_TRANSITION_IDS) {
    const slot = transitionSlot("outbound", id);
    const keyOf = outboundKeyOf;
    const sources = [
      ...(slot.draws_through === null ? [] : [keyOf(CUSTODY_TRANSITIONS[slot.draws_through].from)]),
      keyOf(CUSTODY_TRANSITIONS[id].from),
    ];
    assertEquals(sources, custodyOfferSources("outbound", id), id);
  }
  // Inbound nothing draws through: a settle takes damaged units only, never every stocked one (C18).
  for (const id of INBOUND_TRANSITION_IDS) assertEquals(custodyOfferSources("inbound", id), [CUSTODY_TRANSITIONS[id].from], id);
  assertEquals(custodyOfferSources("inbound", "staged_to_held"), ["staged"]);
});

/**
 * The inbound forward steps C18 opened to the operator (rulings 319, 320, 326):
 * a Subrent's alone, offered wherever units stand at the step's `from`. C1
 * never offered them, so its fixture is not asked.
 */
const OPENED_AT_C18: ReadonlySet<CustodyTransitionId> = new Set<CustodyTransitionId>([
  "held_to_lost", "held_to_damaged", "held_to_cleaning", "held_to_maintenance",
  "cleaning_to_ended", "maintenance_to_ended", "damaged_to_damaged_settled", "lost_to_lost_unrecovered",
]);

/** The steps C19 opened to a BUY: its return to the vendor (rulings 227, 248). C1 never offered them. */
const BUY_RETURN: ReadonlySet<CustodyTransitionId> = new Set<CustodyTransitionId>(["held_to_ended", "damaged_to_damaged_settled"]);

Deno.test("custodyOffers (inbound) offers exactly the forward steps C1 applies, and what C18 opened", () => {
  let offered = 0;
  for (const type of BOOKING_TYPES) {
    for (const [shape, cell] of Object.entries(fixture.inbound[type])) {
      const breakdown = { ...emptyBookingBreakdown(), ...shapeStages("inbound", shape) };
      const offers = custodyOffers("inbound", { type, breakdown }, [], { canStage: true });
      assertEquals(offers.filter((o) => o.direction === "undo"), [], "inbound undos are per movement");
      const applies = INBOUND_TRANSITION_IDS.filter((id) => {
        const slot = transitionSlot("inbound", id);
        if (type === "sale" && BUY_RETURN.has(id)) return breakdown[CUSTODY_TRANSITIONS[id].from] > 0;
        if (OPENED_AT_C18.has(id)) return type === "rental" && breakdown[CUSTODY_TRANSITIONS[id].from] > 0;
        return slot.direction === "forward" && slot.wire_allowed && cell.steps[retiredRuleOf("inbound", id)] !== null;
      });
      assertEquals(offers.map((o) => o.transition).sort(), [...applies].sort(), `${type} ${shape}`);
      offered += offers.length;
    }
  }
  assert(offered > 5, `offered only ${offered}`);
});

Deno.test("custodyOffers (inbound) offers each journal movement's undo by the manager's rule", () => {
  const breakdown = Object.fromEntries(CUSTODY_STAGES.map((k) => [k, 5]));
  let undos = 0;
  for (const type of BOOKING_TYPES) {
    for (const id of INBOUND_TRANSITION_IDS) {
      const t = CUSTODY_TRANSITIONS[id];
      const slot = transitionSlot("inbound", id);
      const m: OfferJournalMovement = {
        uid: `m-${id}`,
        custody: { from: t.from, to: t.to },
        quantity: 2,
        units: [{ number: 7 }, { number: 8 }],
        path_source_item: ["leg", "row"],
        date: T0,
        number: 1,
      };
      // The manager's rule, plus one fact it never needed to check: the undo applies to this line type at all
      // (C1's applier, at a cell holding units where the step put them; a Buy's return is C19's).
      const reverse = inverseTransition(id);
      const undoneHere = slot.direction === "forward" && slot.wire_allowed;
      const applies = type === "sale" && BUY_RETURN.has(id) ? true : undoneHere && isLadderTransitionId("inbound", reverse) && OPENED_AT_C18.has(id) ? type === "rental" : undoneHere &&
        isLadderTransitionId("inbound", reverse) &&
        fixture.inbound[type][retiredKeyOf("inbound", t.to) ?? ""]?.steps[retiredRuleOf("inbound", reverse)] != null;
      const expected = applies ? reverse : null;
      const got = custodyOffers("inbound", { type, breakdown }, [m], { canStage: true }).filter((o) => o.movement);
      assertEquals(got.map((o) => o.transition), expected === null ? [] : [expected], `${type} ${id}`);
      if (expected !== null) {
        assertEquals(got[0].movement, { uid: m.uid, units: [7, 8], path_source_item: ["leg", "row"] });
        assertEquals(got[0].max, 2);
        undos++;
      }
    }
  }
  assert(undos > 4, `offered only ${undos} movement undos`);
  // A movement whose units have moved on offers nothing until the later step is undone.
  const received: OfferJournalMovement = { uid: "m-r", custody: { from: "committed", to: "staged" }, quantity: 2, units: [], path_source_item: ["leg", "row"], date: T0, number: 1 };
  const movedOn = { ...emptyBookingBreakdown(), held: 2 };
  assertEquals(custodyOffers("inbound", { type: "rental", breakdown: movedOn }, [received], { canStage: true }).filter((o) => o.movement), []);
  const partly = { ...emptyBookingBreakdown(), staged: 1, held: 1 };
  assertEquals(custodyOffers("inbound", { type: "rental", breakdown: partly }, [received], { canStage: true }).filter((o) => o.movement).map((o) => o.max), [1]);
  // A movement naming no row cannot be undone through the lever.
  const noRow: OfferJournalMovement = { uid: "m", custody: { from: "committed", to: "staged" }, quantity: 1, units: [], path_source_item: [], date: T0, number: 1 };
  assertEquals(custodyOffers("inbound", { type: "rental", breakdown }, [noRow], { canStage: true }).filter((o) => o.movement), []);
});

// ── Netting over a real journal (owner, 2026-11-30: newest first) ──────────
//
// The pins above hold ONE movement per journal, where "the units still at the
// stage" and "this movement's units" are the same number, so they cannot see
// an already-undone movement or a shared booking. Every expected value below
// is worked by hand from the journal, never computed by `custodyOffers`.

/** An outbound movement on `row`, the `n`-th in the journal. */
function mv(n: number, from: CustodyStage | null, to: CustodyStage | null, quantity: number, row = "a", units: number[] = []): OfferJournalMovement {
  return { uid: `m${n}`, custody: { from, to }, quantity, units: units.map((number) => ({ number })), path_source_item: ["leg", row], date: T0, number: n };
}

/** The undo offers as `[key, max]`. */
const undos = (offers: ReturnType<typeof custodyOffers>) => offers.filter((o) => o.direction === "undo").map((o) => [o.key, o.max] as const);

Deno.test("custodyOffers nets a movement that was already undone: it offers nothing", () => {
  // prep 5, check out 3, undo that check-out, check out 2 → prepped 3, out 2.
  const journal = [mv(1, "committed", "staged", 5), mv(2, "staged", "held", 3), mv(3, "held", "staged", 3), mv(4, "staged", "held", 2)];
  const breakdown = fullBookingBreakdown({ staged: 3, held: 2 });
  const offers = custodyOffers("outbound", { type: "rental", breakdown }, journal, { canStage: true });
  // m2 is spent: the 2 units out are m4's. Before the netting m2 also offered 2 (4 for 2 out).
  assertEquals(undos(offers), [["staged_to_committed:m1", 3], ["held_to_staged:m4", 2]]);
  // The journal's order is read off date and number, never off the array.
  assertEquals(undos(custodyOffers("outbound", { type: "rental", breakdown }, [...journal].reverse(), { canStage: true })), undos(offers));
});

Deno.test("custodyOffers hands a stage's units to its movements newest first, each capped at its own quantity", () => {
  // check out 2, then 3 more, then check in 4 → out 1, returned 4.
  const journal = [mv(1, "committed", "staged", 5), mv(2, "staged", "held", 2), mv(3, "staged", "held", 3), mv(4, "held", "ended", 4)];
  const breakdown = fullBookingBreakdown({ held: 1, ended: 4 });
  // 1 out: the newest check-out (m3) holds it, m2 none. Nothing prepped: m1 offers nothing.
  assertEquals(undos(custodyOffers("outbound", { type: "rental", breakdown }, journal, { canStage: true })), [["held_to_staged:m3", 1], ["ended_to_held:m4", 4]]);
});

Deno.test("custodyOffers caps a movement at what its ROW holds, not the booking", () => {
  // Rows a and b share the booking. a checks out 2 and returns them; b checks out 3.
  const journal = [mv(1, "staged", "held", 2, "a"), mv(2, "staged", "held", 3, "b"), mv(3, "held", "ended", 2, "a")];
  const breakdown = fullBookingBreakdown({ held: 3, ended: 2 });
  // Booking-wide 3 are out, but row a holds none of them.
  assertEquals(undos(custodyOffers("outbound", { type: "rental", breakdown }, journal, { canStage: true })), [["held_to_staged:m2", 3], ["ended_to_held:m3", 2]]);
});

Deno.test("custodyOffers caps a row at the booking's stored units where the journal is short", () => {
  const journal = [mv(1, "staged", "held", 3, "a"), mv(2, "staged", "held", 2, "b")];
  // The stored breakdown wins: 2 out, across both rows, newest first.
  const breakdown = fullBookingBreakdown({ held: 2 });
  assertEquals(undos(custodyOffers("outbound", { type: "rental", breakdown }, journal, { canStage: true })), [["held_to_staged:m2", 2]]);
});

Deno.test("custodyOffers names only a movement's units still at the stage, each claimed by the newest movement that put it there", () => {
  // Units 1,2,3 checked out, the check-out undone, then unit 2 checked out again.
  const journal = [mv(1, "staged", "held", 3, "a", [1, 2, 3]), mv(2, "held", "staged", 3, "a", [1, 2, 3]), mv(3, "staged", "held", 1, "a", [2])];
  const breakdown = fullBookingBreakdown({ staged: 2, held: 1 });
  const offers = custodyOffers("outbound", { type: "rental", breakdown }, journal, { canStage: true }).filter((o) => o.direction === "undo");
  assertEquals(offers.map((o) => [o.key, o.max, o.movement?.units]), [["held_to_staged:m3", 1, [2]]]);
});

Deno.test("custodyOffers spends a loss-mark undo's records allowance newest first", () => {
  const journal = [mv(1, "staged", "held", 3), mv(2, "held", "lost", 1), mv(3, "held", "lost", 1)];
  const breakdown = fullBookingBreakdown({ held: 1, lost: 2 });
  // The records allow one undo: the newest mark takes it.
  assertEquals(
    undos(custodyOffers("outbound", { type: "rental", breakdown }, journal, { canStage: true, undoable: { lost_to_held: 1 } })),
    [["held_to_staged:m1", 1], ["lost_to_held:m3", 1]],
  );
});

Deno.test("custodyOffers (inbound) nets the same way: a receipt already undone offers nothing", () => {
  const journal = [mv(1, "committed", "staged", 4), mv(2, "staged", "committed", 4), mv(3, "committed", "staged", 1)];
  const breakdown = { ...emptyBookingBreakdown(), committed: 3, staged: 1 };
  assertEquals(undos(custodyOffers("inbound", { type: "rental", breakdown }, journal, { canStage: true })), [["staged_to_committed:m3", 1]]);
});

// ── A transfer carries its units' history (owner, 2026-12-01) ──────────────
//
// An undo reverses a mistake, so a step's undo follows its units across a row
// move or a rebook: the out half `{k → null}` and the in half `{null → k}` of one
// session. Expected values are worked by hand from each journal.

/** One half of a transfer pair, the `n`-th in the journal; its id carries the session. */
function half(
  n: number,
  session: string,
  type: "row_move_out" | "row_move_in" | "rebook_out" | "rebook_in",
  stage: CustodyStage,
  quantity: number,
  path: string[],
  booking?: string,
  units: number[] = [],
): OfferJournalMovement {
  const out = type.endsWith("_out");
  return {
    uid: `${session}|${type}|${booking ?? "bk"}`,
    custody: out ? { from: stage, to: null } : { from: null, to: stage },
    quantity,
    units: units.map((number) => ({ number })),
    path_source_item: path,
    date: T0,
    number: n,
    uid_booking: booking,
  };
}

/** An outbound forward movement on a named booking. */
const on = (booking: string, m: OfferJournalMovement, path?: string[]): OfferJournalMovement => ({ ...m, uid_booking: booking, path_source_item: path ?? m.path_source_item });

Deno.test("custodyOffers follows a whole row move: the check-out's undo is offered on the row that holds the units", () => {
  const journal = [mv(1, "staged", "held", 3, "a"), half(2, "s1", "row_move_out", "held", 3, ["leg", "a"]), half(3, "s1", "row_move_in", "held", 3, ["leg", "b"])];
  const offers = custodyOffers("outbound", { type: "rental", breakdown: fullBookingBreakdown({ held: 3 }) }, journal, { canStage: true });
  // Before: row a's net was 0 and row b's 3 had no forward movement, so nothing was offered.
  assertEquals(undos(offers), [["held_to_staged:m1@leg/b", 3]]);
  assertEquals(offers.find((o) => o.direction === "undo")?.movement, { uid: "m1", units: [], path_source_item: ["leg", "b"] });
});

Deno.test("custodyOffers splits one movement's undo across a partial row move", () => {
  const journal = [mv(1, "staged", "held", 3, "a"), half(2, "s1", "row_move_out", "held", 1, ["leg", "a"]), half(3, "s1", "row_move_in", "held", 1, ["leg", "b"])];
  const offers = custodyOffers("outbound", { type: "rental", breakdown: fullBookingBreakdown({ held: 3 }) }, journal, { canStage: true });
  assertEquals(undos(offers), [["held_to_staged:m1", 2], ["held_to_staged:m1@leg/b", 1]]);
});

Deno.test("custodyOffers follows a rebook across bookings (a rental extension), each booking reading the document's journal", () => {
  // A checks out 3 on its leg; the extension moves 2 to B's leg.
  const journal = [
    on("A", mv(1, "staged", "held", 3)),
    half(2, "s1", "rebook_out", "held", 2, ["leg", "a"], "A"),
    half(3, "s1", "rebook_in", "held", 2, ["legB", "a"], "B"),
  ];
  const ctx = { canStage: true };
  assertEquals(undos(custodyOffers("outbound", { uid: "B", type: "rental", breakdown: fullBookingBreakdown({ held: 2 }) }, journal, ctx)), [["held_to_staged:m1@legB/a", 2]]);
  assertEquals(undos(custodyOffers("outbound", { uid: "A", type: "rental", breakdown: fullBookingBreakdown({ held: 1 }) }, journal, ctx)), [["held_to_staged:m1", 1]]);
});

Deno.test("custodyOffers restores a movement's whole undo when an extension is undone", () => {
  const journal = [
    on("A", mv(1, "staged", "held", 3)),
    half(2, "s1", "rebook_out", "held", 2, ["leg", "a"], "A"),
    half(3, "s1", "rebook_in", "held", 2, ["legB", "a"], "B"),
    half(4, "s2", "rebook_out", "held", 2, ["legB", "a"], "B"),
    half(5, "s2", "rebook_in", "held", 2, ["leg", "a"], "A"),
  ];
  const ctx = { canStage: true };
  assertEquals(undos(custodyOffers("outbound", { uid: "A", type: "rental", breakdown: fullBookingBreakdown({ held: 3 }) }, journal, ctx)), [["held_to_staged:m1", 3]]);
  assertEquals(undos(custodyOffers("outbound", { uid: "B", type: "rental", breakdown: fullBookingBreakdown({}) }, journal, ctx)), []);
});

Deno.test("custodyOffers holds an unexplained arrival against no movement: an older, spent step does not claim it", () => {
  // Checked out 3, all 3 back; 2 then arrive out by an in half with no out half behind it.
  const journal = [mv(1, "staged", "held", 3), mv(2, "held", "ended", 3), half(3, "x", "rebook_in", "held", 2, ["leg", "a"])];
  const offers = custodyOffers("outbound", { type: "rental", breakdown: fullBookingBreakdown({ held: 2, ended: 3 }) }, journal, { canStage: true });
  // Before: the 2 out were handed to m1, whose units had all come back.
  assertEquals(undos(offers), [["ended_to_held:m2", 3]]);
});

Deno.test("custodyOffers names the units a row move carried, on the row that holds them", () => {
  const journal = [
    mv(1, "staged", "held", 3, "a", [1, 2, 3]),
    half(2, "s1", "row_move_out", "held", 2, ["leg", "a"], undefined, [2, 3]),
    half(3, "s1", "row_move_in", "held", 2, ["leg", "b"], undefined, [2, 3]),
  ];
  const offers = custodyOffers("outbound", { type: "rental", breakdown: fullBookingBreakdown({ held: 3 }) }, journal, { canStage: true }).filter((o) => o.direction === "undo");
  assertEquals(offers.map((o) => [o.key, o.max, o.movement?.units]), [["held_to_staged:m1", 1, [1]], ["held_to_staged:m1@leg/b", 2, [2, 3]]]);
});

Deno.test("custodyOffers pairs a transfer's halves per product: one session can move several grains", () => {
  // One extension session moves 2 of product P (checked out by m1) and 1 of product Q (checked out by m2).
  const p = (m: OfferJournalMovement, product: string): OfferJournalMovement => ({ ...m, uid_product: product });
  const journal = [
    p(on("AP", mv(1, "staged", "held", 2)), "P"),
    p(on("AQ", mv(2, "staged", "held", 1)), "Q"),
    p(half(3, "s1", "rebook_out", "held", 2, ["leg", "a"], "AP"), "P"),
    p(half(4, "s1", "rebook_out", "held", 1, ["leg", "a"], "AQ"), "Q"),
    p(half(5, "s1", "rebook_in", "held", 1, ["legB", "a"], "BQ"), "Q"),
    p(half(6, "s1", "rebook_in", "held", 2, ["legB", "a"], "BP"), "P"),
  ];
  const ctx = { canStage: true };
  // Paired by session alone, BQ's in half would draw P's carried check-out first.
  assertEquals(undos(custodyOffers("outbound", { uid: "BQ", type: "rental", breakdown: fullBookingBreakdown({ held: 1 }) }, journal, ctx)), [["held_to_staged:m2@legB/a", 1]]);
  assertEquals(undos(custodyOffers("outbound", { uid: "BP", type: "rental", breakdown: fullBookingBreakdown({ held: 2 }) }, journal, ctx)), [["held_to_staged:m1@legB/a", 2]]);
});

Deno.test("custodyOffers carries a serialized row's units across a row move that names none (any key but prepped)", () => {
  // Units 1,2,3 checked out on row a; the row moves to b while out. The pair names no units:
  // a booking's unit sets are not per row, so only a `prepped` pair names them.
  const journal = [
    mv(1, "staged", "held", 3, "a", [1, 2, 3]),
    half(2, "s1", "row_move_out", "held", 3, ["leg", "a"]),
    half(3, "s1", "row_move_in", "held", 3, ["leg", "b"]),
  ];
  const offers = custodyOffers("outbound", { type: "rental", breakdown: fullBookingBreakdown({ held: 3 }) }, journal, { canStage: true }).filter((o) => o.direction === "undo");
  assertEquals(offers.map((o) => [o.key, o.max, o.movement?.units]), [["held_to_staged:m1@leg/b", 3, [1, 2, 3]]]);
});

// ── C18: marks and returns on a hire (rulings 319, 322, 326) ──

// ── The holdings bound an offer (one-allocator decision A7) ──

/** The offer list's holdings for `uid_booking`'s row `ROW` in `STORE`. */
const capBy = (h: Holdings, uid_booking: string) => ({ uid: uid_booking, ctx: { holdings: h, path_source_item: ROW, uid_store: STORE } });
const maxes = (offers: readonly LadderOffer[]) => new Map(offers.map((o) => [o.key, o.max]));

Deno.test("custodyOffers (inbound) caps a mark and a send-back at the holdings' in-service units, and not a step off a record", () => {
  // 5 on the hire: 3 out with a customer, 2 in service on the shelf, 1 damaged and 1 in cleaning flagged there.
  const breakdown = { ...emptyBookingBreakdown(), held: 5, damaged: 1, cleaning: 1 };
  const { uid, ctx } = capBy(holdings({ shelf: { quantity: 4, oos: 2 } }), PURCHASE_B);
  assertEquals(maxes(custodyOffers("inbound", { uid, type: "rental", breakdown }, [], { canStage: true, holdings: ctx })), new Map([
    ["held_to_ended", 2],
    ["held_to_lost", 2],
    ["held_to_damaged", 2],
    ["held_to_cleaning", 2],
    ["cleaning_to_ended", 1],
    ["held_to_maintenance", 2],
    ["damaged_to_damaged_settled", 1],
  ]));
  // Nothing in service: only the flagged units can go back.
  const none = capBy(holdings({ shelf: { quantity: 2, oos: 2 } }), PURCHASE_B);
  assertEquals(
    custodyOffers("inbound", { uid, type: "rental", breakdown }, [], { canStage: true, holdings: none.ctx }).map((o) => o.transition).sort(),
    ["cleaning_to_ended", "damaged_to_damaged_settled"],
  );
  // No holdings, no cap: the server re-checks.
  assertEquals(custodyOffers("inbound", { uid, type: "rental", breakdown }, [], { canStage: true }).find((o) => o.transition === "held_to_ended")?.max, 5);
});

Deno.test("custodyOffers caps nothing on an uncounted product's holdings: it has no count to bound a step (one-allocator E6)", () => {
  const breakdown = { ...emptyBookingBreakdown(), held: 5 };
  const { uid, ctx } = capBy(uncountedHoldings(), PURCHASE_B);
  const offers = maxes(custodyOffers("inbound", { uid, type: "rental", breakdown }, [], { canStage: true, holdings: ctx }));
  // A mark is `shelf_bound`: on a counted ledger it is capped at the in-service units (above).
  assertEquals([offers.get("held_to_ended"), offers.get("held_to_damaged"), offers.get("held_to_lost")], [5, 5, 5]);
});

Deno.test("custodyOffers (inbound) counts another order's prepped units in a send-back's cap: the send-back un-preps them (ruling 6, R5)", () => {
  // 1 free on the shelf, 1 prepped by another order at staging. The old cap (in-service units off staging) read 1.
  const h = holdings({ shelf: { quantity: 1 }, stage: { quantity: 1 } }, { outbound: [claim(OTHER_B, ROW, STAGE, 1)] });
  const { uid, ctx } = capBy(h, PURCHASE_B);
  const offers = custodyOffers("inbound", { uid, type: "rental", breakdown: { ...emptyBookingBreakdown(), held: 5 } }, [], { canStage: true, holdings: ctx });
  assertEquals(offers.find((o) => o.transition === "held_to_ended")?.max, 2);
});

Deno.test("custodyOffers (outbound) caps a prep at what it could stage, and a check-out at its claims plus what its prep would stage", () => {
  // The row: 3 committed, 2 prepped at staging. On the shelves: 1 free, 1 prepped by another order.
  const h = holdings(
    { shelf: { quantity: 1 }, shelf2: { quantity: 1 }, stage: { quantity: 2 } },
    { outbound: [claim(ORDER_B, ROW, STAGE, 2), claim(OTHER_B, ROW, SHELF2, 1)] },
  );
  const { uid, ctx } = capBy(h, ORDER_B);
  const booking = { uid, type: "rental" as const, breakdown: fullBookingBreakdown({ committed: 3, staged: 2 }) };
  const capped = maxes(custodyOffers("outbound", booking, [], { canStage: true, holdings: ctx }));
  // A prep: the free unit, then the other order's by its un-prep. Never the row's own 2 (they are staged already).
  assertEquals(capped.get("committed_to_staged"), 2);
  // A check-out: its 2 claims, plus the 2 its prep would stage. Not 2 + the prep's own capacity counted again.
  assertEquals(capped.get("staged_to_held"), 4);
  const open = maxes(custodyOffers("outbound", booking, [], { canStage: true }));
  assertEquals([open.get("committed_to_staged"), open.get("staged_to_held")], [3, 5]);
});

Deno.test("custodyOffers (outbound) caps a movement undo at the holdings: a check-in undo cannot take back flagged units", () => {
  // 3 checked in; 2 of them since flagged out of service on the shelf.
  const journal = [mv(1, "committed", "staged", 3), mv(2, "staged", "held", 3), mv(3, "held", "ended", 3)];
  const booking = { type: "rental" as const, breakdown: fullBookingBreakdown({ ended: 3 }) };
  const { uid, ctx } = capBy(holdings({ shelf: { quantity: 3, oos: 2 } }), ORDER_B);
  assertEquals(undos(custodyOffers("outbound", { ...booking, uid }, journal, { canStage: true, holdings: ctx, unflaggedReturned: 1 })), [["ended_to_held:m3", 1]]);
  assertEquals(undos(custodyOffers("outbound", booking, journal, { canStage: true, unflaggedReturned: 1 })), [["ended_to_held:m3", 3]]);
});

Deno.test("custodyOffers (inbound) offers a mark's undo up to its open records, and a return's undo by movement", () => {
  const marked: OfferJournalMovement = { uid: "m-d", custody: { from: "held", to: "damaged" }, quantity: 3, units: [], path_source_item: ["leg", "row"], date: T0, number: 1 };
  const breakdown = { ...emptyBookingBreakdown(), damaged: 3 };
  const undo = (ctx: { undoable?: Partial<Record<CustodyTransitionId, number>> }) =>
    custodyOffers("inbound", { type: "rental", breakdown }, [marked], { canStage: true, ...ctx })
      .filter((o) => o.direction === "undo").map((o) => [o.transition, o.max]);
  assertEquals(undo({ undoable: { damaged_to_held: 1 } }), [["damaged_to_held", 1]]);
  assertEquals(undo({ undoable: {} }), [], "a record already resolved is not undone here");
  const returned: OfferJournalMovement = { uid: "m-c", custody: { from: "cleaning", to: "ended" }, quantity: 2, units: [], path_source_item: ["leg", "row"], date: T0, number: 2 };
  const sent: OfferJournalMovement = { uid: "m-s", custody: { from: "held", to: "ended" }, quantity: 1, units: [], path_source_item: ["leg", "row"], date: T0, number: 1 };
  const both = custodyOffers("inbound", { type: "rental", breakdown: { ...emptyBookingBreakdown(), ended: 3 } }, [sent, returned], { canStage: true });
  assertEquals(both.map((o) => [o.transition, o.max]), [["ended_to_held", 1], ["ended_to_cleaning", 2]]);
});

Deno.test("custodyOffers: a return to service taken back (ruling 330) re-offers the mark's own undo, never a new one", () => {
  const S = "11111111-1111-4111-8111-111111111111";
  const B = "AAAAAAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBB:22222222-2222-4222-8222-222222222222";
  const step = (n: number, code: string, from: CustodyStage, to: CustodyStage): OfferJournalMovement => ({
    uid: `${S}|${code}|${B}`, custody: { from, to }, quantity: 1, units: [], path_source_item: ["leg", "row"], date: T0, number: n,
  });
  // Lost, found, and the find taken back: the unit is Lost again, by its first mark.
  const journal = [step(1, "mark_lost", "held", "lost"), step(2, "back_in_service", "lost", "ended"), step(3, "back_in_service_undo", "ended", "lost")];
  const offers = custodyOffers("outbound", { type: "rental", breakdown: fullBookingBreakdown({ lost: 1 }) }, journal, {
    canStage: true,
    undoable: { lost_to_held: 1, lost_to_ended: 1 },
  });
  assertEquals(offers.map((o) => o.transition), ["lost_to_lost_unrecovered", "lost_to_held"]);
  // While it is found, nothing re-offers the mark.
  const found = custodyOffers("outbound", { type: "rental", breakdown: fullBookingBreakdown({ ended: 1 }) }, journal.slice(0, 2), { canStage: true });
  assertEquals(found.filter((o) => o.direction === "undo"), []);
});
