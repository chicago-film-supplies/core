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

/** A fixed instant: tests that need an order give each movement its own `number`. */
const T0 = "2026-11-30T09:00:00.000-06:00";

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

/** One journal per outbound forward slot an operator sends, each a single `quantity`-big movement alone on its row. */
function slotJournals(quantity: number): OfferJournalMovement[][] {
  const out: OfferJournalMovement[][] = [];
  for (const id of CUSTODY_TRANSITION_IDS) {
    const t = CUSTODY_TRANSITIONS[id];
    const from = outboundKeyOf(t.from);
    const to = outboundKeyOf(t.to);
    if (t.direction !== "forward" || from === undefined || to === undefined) continue;
    out.push([{ uid: `m-${id}`, custody: { from, to }, quantity, units: [], path_source_item: ["leg", "row"], date: T0, number: 1 }]);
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
    const now = custodyOffers("outbound", { type, breakdown }, [], ctx);
    assertEquals(now.filter((o) => o.direction === "forward").map(pick), old.filter((o) => !UNDO_RULES.has(o.rule)), label);
    // Each stage undo's capacity is the undo of a movement big enough to hold it, alone on its row.
    const undosNow = new Map(
      slotJournals(1000).flatMap((j) => custodyOffers("outbound", { type, breakdown }, j, ctx)).filter((o) => o.direction === "undo").map((o) => [o.rule, o.max]),
    );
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
        units: [{ number: 7 }, { number: 8 }],
        path_source_item: ["leg", "row"],
        date: T0,
        number: 1,
      };
      // The manager's rule, plus one fact it never needed to check: the undo applies to this line type at all
      // (C1's applier, at a cell holding units where the step put them; a Buy is never sent back).
      const applies = r.inverse !== null && fixture.inbound[type][r.to]?.steps[r.inverse] != null;
      const expected = r.direction === "forward" && r.stage !== "settle" && applies ? r.inverse : null;
      const got = custodyOffers("inbound", { type, breakdown }, [m], { canStage: true }).filter((o) => o.movement);
      assertEquals(got.map((o) => o.rule), expected === null ? [] : [expected], `${type} ${r.id}`);
      if (expected !== null) {
        assertEquals(got[0].movement, { uid: m.uid, units: [7, 8], path_source_item: ["leg", "row"] });
        assertEquals(got[0].max, 2);
        undos++;
      }
    }
  }
  assert(undos > 4, `offered only ${undos} movement undos`);
  // A movement whose units have moved on offers nothing until the later step is undone.
  const received: OfferJournalMovement = { uid: "m-r", custody: { from: "ordered", to: "received" }, quantity: 2, units: [], path_source_item: ["leg", "row"], date: T0, number: 1 };
  const movedOn = { ...emptyInboundBreakdown(), stocked: 2 };
  assertEquals(custodyOffers("inbound", { type: "rental", breakdown: movedOn }, [received], { canStage: true }).filter((o) => o.movement), []);
  const partly = { ...emptyInboundBreakdown(), received: 1, stocked: 1 };
  assertEquals(custodyOffers("inbound", { type: "rental", breakdown: partly }, [received], { canStage: true }).filter((o) => o.movement).map((o) => o.max), [1]);
  // A movement naming no row cannot be undone through the lever.
  const noRow: OfferJournalMovement = { uid: "m", custody: { from: "ordered", to: "received" }, quantity: 1, units: [], path_source_item: [], date: T0, number: 1 };
  assertEquals(custodyOffers("inbound", { type: "rental", breakdown }, [noRow], { canStage: true }).filter((o) => o.movement), []);
});

// ── Netting over a real journal (owner, 2026-11-30: newest first) ──────────
//
// The pins above hold ONE movement per journal, where "the units still at the
// stage" and "this movement's units" are the same number, so they cannot see
// an already-undone movement or a shared booking. Every expected value below
// is worked by hand from the journal, never computed by `custodyOffers`.

/** An outbound movement on `row`, the `n`-th in the journal. */
function mv(n: number, from: string, to: string, quantity: number, row = "a", units: number[] = []): OfferJournalMovement {
  return { uid: `m${n}`, custody: { from, to } as OfferJournalMovement["custody"], quantity, units: units.map((number) => ({ number })), path_source_item: ["leg", row], date: T0, number: n };
}

/** The undo offers as `[key, max]`. */
const undos = (offers: ReturnType<typeof custodyOffers>) => offers.filter((o) => o.direction === "undo").map((o) => [o.key, o.max] as const);

Deno.test("custodyOffers nets a movement that was already undone: it offers nothing", () => {
  // prep 5, check out 3, undo that check-out, check out 2 → prepped 3, out 2.
  const journal = [mv(1, "reserved", "prepped", 5), mv(2, "prepped", "out", 3), mv(3, "out", "prepped", 3), mv(4, "prepped", "out", 2)];
  const breakdown = fullBookingBreakdown({ prepped: 3, out: 2 });
  const offers = custodyOffers("outbound", { type: "rental", breakdown }, journal, { canStage: true });
  // m2 is spent: the 2 units out are m4's. Before the netting m2 also offered 2 (4 for 2 out).
  assertEquals(undos(offers), [["unprep:m1", 3], ["check_out_undo:m4", 2]]);
  // The journal's order is read off date and number, never off the array.
  assertEquals(undos(custodyOffers("outbound", { type: "rental", breakdown }, [...journal].reverse(), { canStage: true })), undos(offers));
});

Deno.test("custodyOffers hands a stage's units to its movements newest first, each capped at its own quantity", () => {
  // check out 2, then 3 more, then check in 4 → out 1, returned 4.
  const journal = [mv(1, "reserved", "prepped", 5), mv(2, "prepped", "out", 2), mv(3, "prepped", "out", 3), mv(4, "out", "returned", 4)];
  const breakdown = fullBookingBreakdown({ out: 1, returned: 4 });
  // 1 out: the newest check-out (m3) holds it, m2 none. Nothing prepped: m1 offers nothing.
  assertEquals(undos(custodyOffers("outbound", { type: "rental", breakdown }, journal, { canStage: true })), [["check_out_undo:m3", 1], ["check_in_undo:m4", 4]]);
});

Deno.test("custodyOffers caps a movement at what its ROW holds, not the booking", () => {
  // Rows a and b share the booking. a checks out 2 and returns them; b checks out 3.
  const journal = [mv(1, "prepped", "out", 2, "a"), mv(2, "prepped", "out", 3, "b"), mv(3, "out", "returned", 2, "a")];
  const breakdown = fullBookingBreakdown({ out: 3, returned: 2 });
  // Booking-wide 3 are out, but row a holds none of them.
  assertEquals(undos(custodyOffers("outbound", { type: "rental", breakdown }, journal, { canStage: true })), [["check_out_undo:m2", 3], ["check_in_undo:m3", 2]]);
});

Deno.test("custodyOffers caps a row at the booking's stored units where the journal is short", () => {
  const journal = [mv(1, "prepped", "out", 3, "a"), mv(2, "prepped", "out", 2, "b")];
  // The stored breakdown wins: 2 out, across both rows, newest first.
  const breakdown = fullBookingBreakdown({ out: 2 });
  assertEquals(undos(custodyOffers("outbound", { type: "rental", breakdown }, journal, { canStage: true })), [["check_out_undo:m2", 2]]);
});

Deno.test("custodyOffers names only a movement's units still at the stage, each claimed by the newest movement that put it there", () => {
  // Units 1,2,3 checked out, the check-out undone, then unit 2 checked out again.
  const journal = [mv(1, "prepped", "out", 3, "a", [1, 2, 3]), mv(2, "out", "prepped", 3, "a", [1, 2, 3]), mv(3, "prepped", "out", 1, "a", [2])];
  const breakdown = fullBookingBreakdown({ prepped: 2, out: 1 });
  const offers = custodyOffers("outbound", { type: "rental", breakdown }, journal, { canStage: true }).filter((o) => o.direction === "undo");
  assertEquals(offers.map((o) => [o.key, o.max, o.movement?.units]), [["check_out_undo:m3", 1, [2]]]);
});

Deno.test("custodyOffers spends a loss-mark undo's records allowance newest first", () => {
  const journal = [mv(1, "prepped", "out", 3), mv(2, "out", "lost", 1), mv(3, "out", "lost", 1)];
  const breakdown = fullBookingBreakdown({ out: 1, lost: 2 });
  // The records allow one undo: the newest mark takes it.
  assertEquals(
    undos(custodyOffers("outbound", { type: "rental", breakdown }, journal, { canStage: true, undoable: { mark_lost_undo: 1 } })),
    [["check_out_undo:m1", 1], ["mark_lost_undo:m3", 1]],
  );
});

Deno.test("custodyOffers (inbound) nets the same way: a receipt already undone offers nothing", () => {
  const journal = [mv(1, "ordered", "received", 4), mv(2, "received", "ordered", 4), mv(3, "ordered", "received", 1)];
  const breakdown = { ...emptyInboundBreakdown(), ordered: 3, received: 1 };
  assertEquals(undos(custodyOffers("inbound", { type: "rental", breakdown }, journal, { canStage: true })), [["receive_undo:m3", 1]]);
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
  stage: string,
  quantity: number,
  path: string[],
  booking?: string,
  units: number[] = [],
): OfferJournalMovement {
  const out = type.endsWith("_out");
  return {
    uid: `${session}|${type}|${booking ?? "bk"}`,
    custody: (out ? { from: stage, to: null } : { from: null, to: stage }) as OfferJournalMovement["custody"],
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
  const journal = [mv(1, "prepped", "out", 3, "a"), half(2, "s1", "row_move_out", "out", 3, ["leg", "a"]), half(3, "s1", "row_move_in", "out", 3, ["leg", "b"])];
  const offers = custodyOffers("outbound", { type: "rental", breakdown: fullBookingBreakdown({ out: 3 }) }, journal, { canStage: true });
  // Before: row a's net was 0 and row b's 3 had no forward movement, so nothing was offered.
  assertEquals(undos(offers), [["check_out_undo:m1@leg/b", 3]]);
  assertEquals(offers.find((o) => o.direction === "undo")?.movement, { uid: "m1", units: [], path_source_item: ["leg", "b"] });
});

Deno.test("custodyOffers splits one movement's undo across a partial row move", () => {
  const journal = [mv(1, "prepped", "out", 3, "a"), half(2, "s1", "row_move_out", "out", 1, ["leg", "a"]), half(3, "s1", "row_move_in", "out", 1, ["leg", "b"])];
  const offers = custodyOffers("outbound", { type: "rental", breakdown: fullBookingBreakdown({ out: 3 }) }, journal, { canStage: true });
  assertEquals(undos(offers), [["check_out_undo:m1", 2], ["check_out_undo:m1@leg/b", 1]]);
});

Deno.test("custodyOffers follows a rebook across bookings (a rental extension), each booking reading the document's journal", () => {
  // A checks out 3 on its leg; the extension moves 2 to B's leg.
  const journal = [
    on("A", mv(1, "prepped", "out", 3)),
    half(2, "s1", "rebook_out", "out", 2, ["leg", "a"], "A"),
    half(3, "s1", "rebook_in", "out", 2, ["legB", "a"], "B"),
  ];
  const ctx = { canStage: true };
  assertEquals(undos(custodyOffers("outbound", { uid: "B", type: "rental", breakdown: fullBookingBreakdown({ out: 2 }) }, journal, ctx)), [["check_out_undo:m1@legB/a", 2]]);
  assertEquals(undos(custodyOffers("outbound", { uid: "A", type: "rental", breakdown: fullBookingBreakdown({ out: 1 }) }, journal, ctx)), [["check_out_undo:m1", 1]]);
});

Deno.test("custodyOffers restores a movement's whole undo when an extension is undone", () => {
  const journal = [
    on("A", mv(1, "prepped", "out", 3)),
    half(2, "s1", "rebook_out", "out", 2, ["leg", "a"], "A"),
    half(3, "s1", "rebook_in", "out", 2, ["legB", "a"], "B"),
    half(4, "s2", "rebook_out", "out", 2, ["legB", "a"], "B"),
    half(5, "s2", "rebook_in", "out", 2, ["leg", "a"], "A"),
  ];
  const ctx = { canStage: true };
  assertEquals(undos(custodyOffers("outbound", { uid: "A", type: "rental", breakdown: fullBookingBreakdown({ out: 3 }) }, journal, ctx)), [["check_out_undo:m1", 3]]);
  assertEquals(undos(custodyOffers("outbound", { uid: "B", type: "rental", breakdown: fullBookingBreakdown({}) }, journal, ctx)), []);
});

Deno.test("custodyOffers holds an unexplained arrival against no movement: an older, spent step does not claim it", () => {
  // Checked out 3, all 3 back; 2 then arrive out by an in half with no out half behind it.
  const journal = [mv(1, "prepped", "out", 3), mv(2, "out", "returned", 3), half(3, "x", "rebook_in", "out", 2, ["leg", "a"])];
  const offers = custodyOffers("outbound", { type: "rental", breakdown: fullBookingBreakdown({ out: 2, returned: 3 }) }, journal, { canStage: true });
  // Before: the 2 out were handed to m1, whose units had all come back.
  assertEquals(undos(offers), [["check_in_undo:m2", 3]]);
});

Deno.test("custodyOffers names the units a row move carried, on the row that holds them", () => {
  const journal = [
    mv(1, "prepped", "out", 3, "a", [1, 2, 3]),
    half(2, "s1", "row_move_out", "out", 2, ["leg", "a"], undefined, [2, 3]),
    half(3, "s1", "row_move_in", "out", 2, ["leg", "b"], undefined, [2, 3]),
  ];
  const offers = custodyOffers("outbound", { type: "rental", breakdown: fullBookingBreakdown({ out: 3 }) }, journal, { canStage: true }).filter((o) => o.direction === "undo");
  assertEquals(offers.map((o) => [o.key, o.max, o.movement?.units]), [["check_out_undo:m1", 1, [1]], ["check_out_undo:m1@leg/b", 2, [2, 3]]]);
});

Deno.test("custodyOffers pairs a transfer's halves per product: one session can move several grains", () => {
  // One extension session moves 2 of product P (checked out by m1) and 1 of product Q (checked out by m2).
  const p = (m: OfferJournalMovement, product: string): OfferJournalMovement => ({ ...m, uid_product: product });
  const journal = [
    p(on("AP", mv(1, "prepped", "out", 2)), "P"),
    p(on("AQ", mv(2, "prepped", "out", 1)), "Q"),
    p(half(3, "s1", "rebook_out", "out", 2, ["leg", "a"], "AP"), "P"),
    p(half(4, "s1", "rebook_out", "out", 1, ["leg", "a"], "AQ"), "Q"),
    p(half(5, "s1", "rebook_in", "out", 1, ["legB", "a"], "BQ"), "Q"),
    p(half(6, "s1", "rebook_in", "out", 2, ["legB", "a"], "BP"), "P"),
  ];
  const ctx = { canStage: true };
  // Paired by session alone, BQ's in half would draw P's carried check-out first.
  assertEquals(undos(custodyOffers("outbound", { uid: "BQ", type: "rental", breakdown: fullBookingBreakdown({ out: 1 }) }, journal, ctx)), [["check_out_undo:m2@legB/a", 1]]);
  assertEquals(undos(custodyOffers("outbound", { uid: "BP", type: "rental", breakdown: fullBookingBreakdown({ out: 2 }) }, journal, ctx)), [["check_out_undo:m1@legB/a", 2]]);
});

Deno.test("custodyOffers carries a serialized row's units across a row move that names none (any key but prepped)", () => {
  // Units 1,2,3 checked out on row a; the row moves to b while out. The pair names no units:
  // a booking's unit sets are not per row, so only a `prepped` pair names them.
  const journal = [
    mv(1, "prepped", "out", 3, "a", [1, 2, 3]),
    half(2, "s1", "row_move_out", "out", 3, ["leg", "a"]),
    half(3, "s1", "row_move_in", "out", 3, ["leg", "b"]),
  ];
  const offers = custodyOffers("outbound", { type: "rental", breakdown: fullBookingBreakdown({ out: 3 }) }, journal, { canStage: true }).filter((o) => o.direction === "undo");
  assertEquals(offers.map((o) => [o.key, o.max, o.movement?.units]), [["check_out_undo:m1@leg/b", 3, [1, 2, 3]]]);
});
