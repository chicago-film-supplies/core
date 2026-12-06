/**
 * The handled-row rule (`utils/custody-edit.ts`, custody unification rulings
 * 323 and 334), by hand-worked cases on BOTH ladders, and the live-custody
 * count (`ladderLiveCustody`) the cancel refusal reads.
 *
 * Live custody is pinned against a hand-written LITERAL per ladder and line
 * type, cross-checked against `liveCustody` and `inboundLiveCustody`, so
 * neither a wrong literal nor a wrong table passes alone. Then a sweep.
 */
import { assertEquals } from "@std/assert";
import {
  BOOKING_TYPES,
  type BookingBreakdown,
  type BookingLadderType,
  type BookingTypeType,
  CUSTODY_HISTORY_KEYS,
  CUSTODY_STAGES,
  type CustodyStage,
  emptyBookingBreakdown,
} from "../src/schemas/mod.ts";
import { fullBookingBreakdown, liveCustody } from "../src/utils/bookings.ts";
import { inboundLiveCustody } from "../src/utils/bookings-inbound.ts";
import { ladderLiveCustody } from "../src/utils/custody-status.ts";
import { computeCustodyEdit, type CustodyEditLine, type CustodyEditRow, handledUnitsByRow } from "../src/utils/custody-edit.ts";
import type { SourceItemMovement } from "../src/utils/journal.ts";

// ── Today's live keys, as literals ───────────────────────────────────

/**
 * `liveCustody`'s stages: today's `prepped`, plus `out` where CFS still owns it
 * (a rental), and since W2 C10 the transit stages on either side of them: a
 * rental is live from delivery to collection, any other type until delivered.
 */
const OUTBOUND_LIVE: Readonly<Record<BookingTypeType, readonly CustodyStage[]>> = {
  rental: ["transit_to_holder", "staged", "held", "transit_to_owner"],
  sale: ["transit_to_holder", "staged"],
};

/**
 * `inboundLiveCustody`'s keys (`isInboundLive`): a Buy arriving or in receiving; a Subrent anywhere in CFS's hands.
 * Since W2 C10 step 5 the open out-of-service stages are live on both (rulings 226, 293): still owed, or still a claim.
 */
const INBOUND_LIVE: Readonly<Record<BookingTypeType, readonly CustodyStage[]>> = {
  sale: ["transit_to_holder", "staged", "lost", "damaged", "cleaning", "maintenance"],
  rental: ["transit_to_holder", "staged", "held", "transit_to_owner", "lost", "damaged", "cleaning", "maintenance"],
};

/** A small deterministic PRNG, so a failing sweep reproduces. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

Deno.test("ladderLiveCustody — every single key on every line type equals today's literal and today's function", async (t) => {
  await t.step("outbound", () => {
    for (const type of BOOKING_TYPES) {
      for (const key of CUSTODY_STAGES) {
        const breakdown = fullBookingBreakdown({ [key]: 2 });
        const expected = OUTBOUND_LIVE[type].includes(key) ? 2 : 0;
        assertEquals(liveCustody({ type, breakdown }), expected, `literal vs today: outbound ${type} ${key}`);
        assertEquals(ladderLiveCustody("outbound", { type, breakdown }), expected, `outbound ${type} ${key}`);
      }
    }
  });
  await t.step("inbound", () => {
    for (const type of BOOKING_TYPES) {
      for (const key of CUSTODY_STAGES) {
        const breakdown: BookingBreakdown = { ...emptyBookingBreakdown(), [key]: 2 };
        const expected = INBOUND_LIVE[type].includes(key) ? 2 : 0;
        assertEquals(inboundLiveCustody({ type, breakdown }), expected, `literal vs today: inbound ${type} ${key}`);
        assertEquals(ladderLiveCustody("inbound", { type, breakdown }), expected, `inbound ${type} ${key}`);
      }
    }
  });
});

Deno.test("ladderLiveCustody — a sweep of mixed breakdowns equals today's function on both ladders", () => {
  const next = rng(229);
  const units = () => Math.floor(next() * 4);
  for (let i = 0; i < 2000; i++) {
    const type = BOOKING_TYPES[i % BOOKING_TYPES.length];
    const breakdown = fullBookingBreakdown(Object.fromEntries(CUSTODY_STAGES.map((k) => [k, units()])));
    assertEquals(ladderLiveCustody("outbound", { type, breakdown }), liveCustody({ type, breakdown }));
  }
  for (let i = 0; i < 2000; i++) {
    const type = BOOKING_TYPES[i % BOOKING_TYPES.length];
    const breakdown: BookingBreakdown = {
      ...emptyBookingBreakdown(),
      ...Object.fromEntries(CUSTODY_STAGES.map((k) => [k, units()])),
    };
    assertEquals(ladderLiveCustody("inbound", { type, breakdown }), inboundLiveCustody({ type, breakdown }));
  }
});

// ── The handled-row rule ─────────────────────────────────────────────

const LADDERS = ["outbound", "inbound"] as const satisfies readonly BookingLadderType[];
const LEG = "leg-1";
const LEG_2 = "leg-2";
/** One product on two lines of one leg (two groups): one booking, two rows. */
const A = [LEG, "g1", "x"];
const B = [LEG, "g2", "x"];

const ln = (path: string[], quantity: number): CustodyEditLine => ({
  uid: path[path.length - 1],
  path,
  quantity,
  bookingId: `doc:${path[path.length - 1]}:${path[0]}`,
});
const rw = (path: string[], quantity: number): CustodyEditRow => ({ path, quantity });
const step = (
  ladder: BookingLadderType,
  path: string[],
  from: CustodyStage | null,
  to: CustodyStage | null,
  quantity: number,
): SourceItemMovement => ({ ladder, path_source_item: path, custody: { from, to }, quantity });
const held = (ladder: BookingLadderType, path: string[], n: number) => step(ladder, path, "committed", "held", n);

function edit(ladder: BookingLadderType, args: {
  prev: CustodyEditLine[];
  next: CustodyEditLine[];
  rows: CustodyEditRow[];
  movements: SourceItemMovement[];
  pending?: SourceItemMovement[];
  nextLegs?: string[];
  closedPaths?: string[][];
}) {
  return computeCustodyEdit(ladder, {
    pending: [],
    prevLegs: [LEG, LEG_2],
    nextLegs: [LEG, LEG_2],
    ...args,
  });
}

for (const ladder of LADDERS) {
  Deno.test(`🔴 ruling 323's three cases, ${ladder}: one product on two lines of a leg, line B removed`, async (t) => {
    const prev = [ln(A, 5), ln(B, 3)];
    const next = [ln(A, 5)];

    await t.step("A 5 raised to 8, 8 out on A: B keeps nothing (the old keep put 2 on it)", () => {
      const e = edit(ladder, { prev, next, rows: [rw(A, 8), rw(B, 3)], movements: [held(ladder, A, 8)] });
      assertEquals(e.keepFor(B), undefined);
      assertEquals(e.keepFor(A), undefined);
    });

    await t.step("A 5 cut to 2, 5 out (2 on A, 3 on B): B stays 3 (the old keep dropped it)", () => {
      const e = edit(ladder, { prev, next, rows: [rw(A, 2), rw(B, 3)], movements: [held(ladder, A, 2), held(ladder, B, 3)] });
      assertEquals(e.keepFor(B), { quantity: 3, quantity_ordered: 0, sameGrain: false, handled: 3, bookingId: "doc:x:leg-1" });
      assertEquals(e.keepFor(A), undefined);
    });

    await t.step("A 3 taken off, 3 out on B: B stays 3 (the old keep dropped it)", () => {
      const e = edit(ladder, { prev: [ln(A, 3), ln(B, 3)], next: [ln(A, 3)], rows: [rw(B, 3)], movements: [held(ladder, B, 3)] });
      assertEquals(e.keepFor(B)?.quantity, 3);
    });
  });

  Deno.test(`a handled row is left exactly as it is, ${ladder}: ordered 5, 3 out`, async (t) => {
    const prev = [ln(A, 5)];
    const base = { prev, rows: [rw(A, 5)], movements: [held(ladder, A, 3)] };
    const keep = (quantity_ordered: number, sameGrain: boolean) => ({
      quantity: 5,
      quantity_ordered,
      sameGrain,
      handled: 3,
      bookingId: "doc:x:leg-1",
    });
    await t.step("removed", () => assertEquals(edit(ladder, { ...base, next: [] }).keepFor(A), keep(0, false)));
    await t.step("cut to 1", () => assertEquals(edit(ladder, { ...base, next: [ln(A, 1)] }).keepFor(A), keep(1, true)));
    await t.step("cut to 4, above what is out: still a reduction", () =>
      assertEquals(edit(ladder, { ...base, next: [ln(A, 4)] }).keepFor(A), keep(4, true)));
    await t.step("raised or unchanged: follows", () => {
      assertEquals(edit(ladder, { ...base, next: [ln(A, 6)] }).keepFor(A), undefined);
      assertEquals(edit(ladder, { ...base, next: [ln(A, 5)] }).keepFor(A), undefined);
    });
    await t.step("a stored override stays at its own number", () =>
      assertEquals(edit(ladder, { ...base, rows: [rw(A, 8)], next: [] }).keepFor(A)?.quantity, 8));
  });

  Deno.test(`handled is any stage past the plan, and an undone step nets out, ${ladder}`, () => {
    for (const stage of CUSTODY_HISTORY_KEYS) {
      const movements = [step(ladder, A, "committed", stage, 1)];
      assertEquals([...handledUnitsByRow(ladder, movements)], [[A.join("/"), 1]], stage);
      const e = edit(ladder, { prev: [ln(A, 2)], next: [], rows: [rw(A, 2)], movements });
      assertEquals(e.keepFor(A)?.quantity, 2, stage);
      assertEquals(e.isHandled(A), true, stage);
    }
    const undone = [step(ladder, A, "committed", "staged", 2), step(ladder, A, "staged", "committed", 2)];
    assertEquals(handledUnitsByRow(ladder, undone).size, 0);
    assertEquals(edit(ladder, { prev: [ln(A, 2)], next: [], rows: [rw(A, 2)], movements: undone }).keepFor(A), undefined);
    // Another ladder's movement at the same path is not this row's.
    const other = ladder === LADDERS[0] ? LADDERS[1] : LADDERS[0];
    assertEquals(handledUnitsByRow(ladder, [held(other, A, 1)]).size, 0);
  });

  Deno.test(`🔴 ruling 334, ${ladder}: a handled line moved to another leg stays at the old one, with no row at the new`, () => {
    const to = [LEG_2, "g1", "x"];
    const base = { prev: [ln(A, 5)], next: [ln(to, 5)], rows: [rw(A, 5)] };
    const e = edit(ladder, { ...base, movements: [held(ladder, A, 3)] });
    assertEquals(e.keepFor(A), { quantity: 5, quantity_ordered: 0, sameGrain: false, handled: 3, bookingId: "doc:x:leg-1" });
    assertEquals(e.isWithheld(to), true);
    // Control: nothing handled, so the row moves with its line.
    const plain = edit(ladder, { ...base, movements: [] });
    assertEquals([plain.keepFor(A), plain.isWithheld(to)], [undefined, false]);
  });

  Deno.test(`a regroup in the same commit reads its units at the NEW path, ${ladder}`, () => {
    const to = [LEG, "g3", "x"];
    const pending = [step(ladder, A, "held", null, 3), step(ladder, to, null, "held", 3)];
    const base = { prev: [ln(A, 5)], rows: [rw(A, 5)], movements: [held(ladder, A, 3)], pending };
    assertEquals(edit(ladder, { ...base, next: [ln(to, 5)] }).keepFor(A), undefined, "a pure regroup follows");
    assertEquals(edit(ladder, { ...base, next: [ln(to, 2)] }).keepFor(A), {
      quantity: 5,
      quantity_ordered: 2,
      sameGrain: true,
      handled: 3,
      bookingId: "doc:x:leg-1",
    });
  });

  Deno.test(`an extension's rebook carries units off the row, so the row follows them, ${ladder}`, async (t) => {
    const to = [LEG_2, "g1", "x"];
    const rebook = (n: number) => [step(ladder, A, "held", null, n), step(ladder, to, null, "held", n)];
    const base = { prev: [ln(A, 5)], rows: [rw(A, 5)], movements: [held(ladder, A, 5)] };
    await t.step("part: A 5 → 2 as 3 rebook to leg 2", () => {
      const e = edit(ladder, { ...base, next: [ln(A, 2), ln(to, 3)], pending: rebook(3) });
      assertEquals([e.keepFor(A), e.isWithheld(to)], [undefined, false]);
    });
    await t.step("all of it", () => {
      const e = edit(ladder, { ...base, next: [ln(to, 5)], pending: rebook(5) });
      assertEquals([e.keepFor(A), e.isWithheld(to)], [undefined, false]);
    });
    await t.step("control: cut further than the rebook carries, the rest stays", () => {
      const e = edit(ladder, { ...base, next: [ln(A, 1), ln(to, 3)], pending: rebook(3) });
      assertEquals([e.keepFor(A)?.quantity, e.keepFor(A)?.quantity_ordered], [2, 1]);
    });
    await t.step("an over-sent row whose line is removed still keeps what was not rebooked", () => {
      const e = edit(ladder, { ...base, prev: [ln(A, 2)], rows: [rw(A, 3)], movements: [held(ladder, A, 3)], next: [], pending: rebook(2) });
      assertEquals(e.keepFor(A)?.quantity, 1);
    });
  });

  Deno.test(`a closed row drops to what was handled, where a reduction leaves it (ruling 336), ${ladder}`, () => {
    const base = { prev: [ln(A, 5)], next: [ln(A, 3)], rows: [rw(A, 5)], movements: [held(ladder, A, 3)] };
    assertEquals(edit(ladder, base).keepFor(A)?.quantity, 5);
    assertEquals(edit(ladder, { ...base, closedPaths: [A] }).keepFor(A)?.quantity, 3);
  });

  Deno.test(`a dropped leg stays while a row on it was handled, its units all back included, ${ladder}`, () => {
    const onTwo = [LEG_2, "g1", "x"];
    const base = { prev: [ln(A, 1), ln(onTwo, 1)], next: [], nextLegs: [], rows: [rw(A, 1), rw(onTwo, 1)] };
    const back = [step(ladder, A, "committed", "ended", 1)];
    assertEquals([...edit(ladder, { ...base, movements: back }).keptLegUids], [LEG]);
    assertEquals(edit(ladder, { ...base, movements: [] }).keptLegUids.size, 0);
    assertEquals(edit(ladder, { ...base, nextLegs: [LEG], movements: back }).keptLegUids.size, 0);
  });
}
