/**
 * The custody chain (`utils/custody-chain.ts`; api-cloudrun one-allocator Phase A).
 *
 * Expected values are written out by hand from the owner's rulings in the
 * plan, never computed by the code under test. Where an existing core function
 * already answers part of the question (`planDecreaseUnpreps`, `freeBreakdown`,
 * the claims fold), it is the oracle, because it has a different author.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  allocationsEnd,
  buildHoldings,
  CustodyChainError,
  type CustodyChainStep,
  type CustodyStepRequest,
  freeAt,
  type Holdings,
  inServiceUnits,
  type MovementStepRequest,
  planStep,
  releaseTransitionFor,
  releaseMovement,
  stepCapacity,
} from "../src/utils/custody-chain.ts";
import { freeBreakdown } from "../src/utils/allocation.ts";
import { planDecreaseUnpreps } from "../src/utils/journal.ts";
import { type BookingLadderType, CUSTODY_TRANSITION_IDS, CUSTODY_TRANSITIONS, type InventoryLedger, isLadderTransition, type MovementLineType } from "../src/schemas/mod.ts";
import { fid } from "./helpers/ids.ts";
import {
  claim,
  holdings,
  ledgerOf,
  ORDER_B,
  OTHER_B,
  PURCHASE_B,
  ROW,
  ROW2,
  SHELF,
  SHELF2,
  STAGE,
  STORE,
  uncountedHoldings,
  uncountedLedgerOf,
} from "./helpers/holdings.ts";

const at = (uid: string) => ({ collection: "locations" as const, uid });
const line = (quantity: number, from: MovementLineType["location"]["from"], to: MovementLineType["location"]["to"]): MovementLineType => ({
  quantity,
  location: { from, to },
});

const prep = (quantity: number, over: Partial<CustodyStepRequest> = {}): CustodyStepRequest => ({
  kind: "custody",
  ladder: "outbound",
  transition: "committed_to_staged",
  line_type: "rental",
  uid_booking: ORDER_B,
  path_source_item: ROW,
  quantity,
  uid_store: STORE,
  ...over,
});

/** Strip a step to what a reader checks by eye. */
const brief = (s: CustodyChainStep) => ({ code: s.code, uid_booking: s.uid_booking, quantity: s.quantity, lines: s.lines, release: s.release });

/** Free per location, read the old way (`freeBreakdown`), as an oracle for the holdings' `free`. */
function freeOracle(h: Holdings): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of freeBreakdown(h.ledger.store_breakdown)) for (const l of s.locations) out[l.uid_location] = l.quantity;
  return out;
}

// ── The derivation ──────────────────────────────────────────────────

Deno.test("custody chain - the release step is derived, and it is exactly unprep outbound and put away inbound", () => {
  // Pinned as a literal: a count of one per ladder would pass while a table
  // edit swapped which transition qualifies.
  assertEquals(
    { outbound: releaseTransitionFor("outbound"), inbound: releaseTransitionFor("inbound") },
    { outbound: "staged_to_committed", inbound: "staged_to_held" },
  );
  assertEquals(releaseMovement("outbound"), "unprep");
  assertEquals(releaseMovement("inbound"), "put_away");
});

// ── Holdings ────────────────────────────────────────────────────────

Deno.test("custody chain - buildHoldings: free is the same number freeBreakdown gives, from the parts", () => {
  const h = holdings(
    { shelf: { quantity: 6, oos: 1 }, shelf2: { quantity: 2 }, stage: { quantity: 4 } },
    { outbound: [claim(OTHER_B, ROW, SHELF, 2), claim(ORDER_B, ROW, STAGE, 3)], inbound: [claim(PURCHASE_B, ROW, STAGE, 1)] },
  );
  assertEquals(
    { shelf: freeAt(h, SHELF), shelf2: freeAt(h, SHELF2), stage: freeAt(h, STAGE) },
    { shelf: 3, shelf2: 2, stage: 0 },
  );
  const oracle = freeOracle(h);
  for (const uid of [SHELF, SHELF2, STAGE]) assertEquals(freeAt(h, uid), oracle[uid]);
});

Deno.test("custody chain - buildHoldings refuses claims the ledger does not stage, and answers null on an unseeded ledger", () => {
  const ledger = ledgerOf({ shelf: { quantity: 5 } }, [claim(ORDER_B, ROW, SHELF, 2)]);
  assertThrows(
    () => buildHoldings({ ledger, claims: [{ ...claim(ORDER_B, ROW, SHELF, 1), ladder: "outbound" }] }),
    CustodyChainError,
    "stages 2, the claims 1",
  );
  const unseeded: InventoryLedger = {
    ...ledger,
    store_breakdown: ledger.store_breakdown.map((s) => ({
      ...s,
      locations: s.locations.map(({ quantity_staged: _drop, ...l }) => l),
    })),
  };
  assertEquals(buildHoldings({ ledger: unseeded, claims: [] }), null);
});

// ── Forward: prep ───────────────────────────────────────────────────

Deno.test("custody chain - a prep takes free units, default shelf first, to the store's default staging location", () => {
  const h = holdings({ shelf: { quantity: 2 }, shelf2: { quantity: 5 } });
  const plan = planStep(h, prep(4));
  assertEquals(plan.shortage, 0);
  assertEquals(plan.steps.map(brief), [{
    code: "prep",
    uid_booking: ORDER_B,
    quantity: 4,
    lines: [line(2, at(SHELF), at(STAGE)), line(2, at(SHELF2), at(STAGE))],
    release: false,
  }]);
  // The new holdings: 4 claimed at staging, and the input untouched.
  assertEquals(plan.holdings.claims, [{ ...claim(ORDER_B, ROW, STAGE, 4), ladder: "outbound" }]);
  assertEquals(h.claims, []);
  assertEquals(freeAt(h, SHELF), 2);
  assertEquals({ shelf: freeAt(plan.holdings, SHELF), shelf2: freeAt(plan.holdings, SHELF2), stage: freeAt(plan.holdings, STAGE) }, {
    shelf: 0,
    shelf2: 3,
    stage: 0,
  });
  // The folded ledger and the folded claims agree, so the result is itself buildable.
  assert(buildHoldings({
    ledger: plan.holdings.ledger,
    claims: plan.holdings.claims,
  }) !== null);
});

Deno.test("custody chain - a prep draws its plan entries first (capped at each entry), preps in place when asked, and at a named shelf in place", () => {
  // Plan entry Shelf 2 × 2; Shelf 1 is the product default. The plan tier
  // gives 2, then free units in shelf order give the third from Shelf 1.
  // A deliberate change from the api's allocateOutbound, which past a short
  // plan re-allocates the WHOLE quantity (3 from Shelf 1). Owner, 2026-12-17:
  // top up — one tier list, no re-allocation pass.
  const h = holdings({ shelf: { quantity: 5 }, shelf2: { quantity: 5 } }, {}, { plans: [{ uid_booking: ORDER_B, uid_location: SHELF2, quantity: 2 }] });
  assertEquals(planStep(h, prep(3)).steps[0].lines, [line(2, at(SHELF2), at(STAGE)), line(1, at(SHELF), at(STAGE))]);
  assertEquals(planStep(h, prep(3, { in_place: true })).steps[0].lines, [line(2, at(SHELF2), at(SHELF2)), line(1, at(SHELF), at(SHELF))]);
  assertEquals(planStep(h, prep(2, { uid_location: SHELF })).steps[0].lines, [line(2, at(SHELF), at(SHELF))]);
});

Deno.test("custody chain - plan entries come off as units leave the plan, so two preps in sequence draw an entry once", () => {
  const h = holdings({ shelf: { quantity: 5 }, shelf2: { quantity: 5 } }, {}, {
    plans: [{ uid_booking: ORDER_B, uid_location: SHELF2, quantity: 2 }, { uid_booking: OTHER_B, uid_location: SHELF2, quantity: 1 }],
  });
  const first = planStep(h, prep(1));
  assertEquals(first.steps[0].lines, [line(1, at(SHELF2), at(STAGE))]);
  assertEquals(first.holdings.plans, [
    { uid_booking: ORDER_B, uid_location: SHELF2, quantity: 1 },
    { uid_booking: OTHER_B, uid_location: SHELF2, quantity: 1 },
  ]);
  const second = planStep(first.holdings, prep(2));
  // One unit left on the entry, then the default shelf: the spent unit is not drawn through the entry again.
  assertEquals(second.steps[0].lines, [line(1, at(SHELF2), at(STAGE)), line(1, at(SHELF), at(STAGE))]);
  assertEquals(second.holdings.plans, [{ uid_booking: OTHER_B, uid_location: SHELF2, quantity: 1 }]);
  // A prep drawn elsewhere still comes off the plan: the units left `committed` either way.
  const named = planStep(h, prep(1, { uid_location: SHELF }));
  assertEquals(named.holdings.plans.filter((p) => p.uid_booking === ORDER_B), [{ uid_booking: ORDER_B, uid_location: SHELF2, quantity: 1 }]);
  // The input is untouched.
  assertEquals(h.plans.length, 2);
  assertEquals(h.plans[0].quantity, 2);
});

Deno.test("custody chain - a prep short of free units puts away received units in place, then un-preps another order's, then reports the rest (rulings 2 and 6)", () => {
  const h = holdings(
    { shelf: { quantity: 4 }, stage: { quantity: 3 } },
    { outbound: [claim(OTHER_B, ROW2, SHELF, 2)], inbound: [claim(PURCHASE_B, ROW, STAGE, 3)] },
  );
  // free: shelf 2, stage 0 → 2 free, then 3 received, then 2 of another order's.
  assertEquals(stepCapacity(h, prep(99)), 7);
  const plan = planStep(h, prep(8));
  assertEquals(plan.shortage, 1);
  assertEquals(plan.steps.map(brief), [
    { code: "put_away", uid_booking: PURCHASE_B, quantity: 3, lines: [line(3, at(STAGE), at(STAGE))], release: true },
    { code: "unprep", uid_booking: OTHER_B, quantity: 2, lines: [line(2, at(SHELF), at(SHELF))], release: true },
    {
      code: "prep",
      uid_booking: ORDER_B,
      quantity: 7,
      lines: [line(4, at(SHELF), at(STAGE)), line(3, at(STAGE), at(STAGE))],
      release: false,
    },
  ]);
  // Every unit is now ORDER_B's claim at staging; nothing else is claimed.
  assertEquals(plan.holdings.claims, [{ ...claim(ORDER_B, ROW, STAGE, 7), ladder: "outbound" }]);
});

Deno.test("custody chain - inServiceUnits: free units plus every claim, never a flagged unit", () => {
  // Shelf 1: 4, 1 flagged, 1 another order's. Staging: 2 received. Shelf 2: 1 flagged.
  const h = holdings(
    { shelf: { quantity: 4, oos: 1 }, shelf2: { quantity: 1, oos: 1 }, stage: { quantity: 2 } },
    { outbound: [claim(OTHER_B, ROW, SHELF, 1)], inbound: [claim(PURCHASE_B, ROW, STAGE, 2)] },
  );
  // 2 free on Shelf 1 + 1 claimed there + 2 received at staging.
  assertEquals(inServiceUnits(h), 5);
});

Deno.test("custody chain - a prep never takes its own row's claims: releasing them would only put them back", () => {
  // 1 free on Shelf 1; at staging the row's own 2 claims and 1 of the booking's other row.
  const h = holdings(
    { shelf: { quantity: 1 }, stage: { quantity: 3 } },
    { outbound: [claim(ORDER_B, ROW, STAGE, 2), claim(ORDER_B, ROW2, STAGE, 1)] },
  );
  // The free unit, then the other row's claim by its own un-prep. Never the row's own 2.
  assertEquals(stepCapacity(h, prep(99)), 2);
  const plan = planStep(h, prep(5));
  assertEquals(plan.shortage, 3);
  assertEquals(plan.steps.map(brief), [
    { code: "unprep", uid_booking: ORDER_B, quantity: 1, lines: [line(1, at(STAGE), at(STAGE))], release: true },
    { code: "prep", uid_booking: ORDER_B, quantity: 2, lines: [line(1, at(SHELF), at(STAGE)), line(1, at(STAGE), at(STAGE))], release: false },
  ]);
  assertEquals(plan.steps[0].path_source_item, ROW2);
});

// ── Forward: check-out and put-away ─────────────────────────────────

Deno.test("custody chain - a check-out takes the row's own claims (shelf before staging), then its other rows', and never another order's", () => {
  const h = holdings(
    { shelf: { quantity: 5 }, stage: { quantity: 3 } },
    { outbound: [claim(ORDER_B, ROW, STAGE, 2), claim(ORDER_B, ROW, SHELF, 1), claim(ORDER_B, ROW2, STAGE, 1), claim(OTHER_B, ROW, SHELF, 1)] },
  );
  // The booking holds 4 staged units; another order's prepped unit is not its
  // to take (ruling 6 reaches a check-out through its prep).
  assertEquals(stepCapacity(h, prep(5, { transition: "staged_to_held" })), 4);
  const plan = planStep(h, prep(5, { transition: "staged_to_held" }));
  assertEquals(plan.shortage, 1);
  const atBooking = { collection: "bookings" as const, uid: ORDER_B };
  assertEquals(plan.steps.map(brief), [{
    code: "check_out",
    uid_booking: ORDER_B,
    quantity: 4,
    lines: [line(1, at(SHELF), atBooking), line(3, at(STAGE), atBooking)],
    release: false,
  }]);
  assertEquals(plan.holdings.claims, [{ ...claim(OTHER_B, ROW, SHELF, 1), ladder: "outbound" }]);
});

Deno.test("custody chain - an inbound put-away moves a staged claim to placeShelf and leaves a claim already on a shelf in place (S2)", () => {
  const h = holdings(
    { shelf: { quantity: 1 }, shelf2: { quantity: 2 }, stage: { quantity: 3 } },
    { inbound: [claim(PURCHASE_B, ROW, STAGE, 3), claim(PURCHASE_B, ROW, SHELF2, 2)] },
  );
  const plan = planStep(h, prep(5, { ladder: "inbound", transition: "staged_to_held", uid_booking: PURCHASE_B }));
  // Shelf 1 is the product default, so placeShelf picks it.
  assertEquals(plan.steps.map(brief), [{
    code: "put_away",
    uid_booking: PURCHASE_B,
    quantity: 5,
    lines: [line(2, at(SHELF2), at(SHELF2)), line(3, at(STAGE), at(SHELF))],
    release: false,
  }]);
  assertEquals(plan.holdings.claims, []);
});

// ── Arrivals and undos ──────────────────────────────────────────────

Deno.test("custody chain - a receipt lands on the store's default location, or a named one; an arrival takes nothing from holdings", () => {
  const h = holdings({ shelf: { quantity: 1 } });
  const receive = prep(3, { ladder: "inbound", line_type: "sale", uid_booking: PURCHASE_B });
  assertEquals(stepCapacity(h, receive), null);
  assertEquals(planStep(h, receive).steps.map(brief), [{
    code: "purchase",
    uid_booking: PURCHASE_B,
    quantity: 3,
    lines: [line(3, null, at(STAGE))],
    release: false,
  }]);
  assertEquals(planStep(h, { ...receive, uid_location: SHELF2 }).steps[0].lines, [line(3, null, at(SHELF2))]);
});

Deno.test("custody chain - a check-out undo returns units to where the row's own check-outs took them from, newest first, then placeShelf", () => {
  const h = holdings({ shelf: { quantity: 1 } });
  const atBooking = { collection: "bookings" as const, uid: ORDER_B };
  const plan = planStep(h, prep(4, {
    transition: "held_to_staged",
    journal: [{ lines: [line(2, at(STAGE), atBooking)] }, { lines: [line(1, at(SHELF2), atBooking)] }],
  }));
  assertEquals(plan.steps.map(brief), [{
    code: "check_out_undo",
    uid_booking: ORDER_B,
    quantity: 4,
    lines: [line(2, atBooking, at(STAGE)), line(1, atBooking, at(SHELF2)), line(1, atBooking, at(SHELF))],
    release: false,
  }]);
});

// ── A non-custody decrease (the one decrease rule) ─────────────────

Deno.test("custody chain - a decrease takes free units first and un-preps only the excess, as planDecreaseUnpreps rules at one location", () => {
  const claims = [claim(OTHER_B, ROW, SHELF, 2), claim(ORDER_B, ROW2, SHELF, 3)];
  const h = holdings({ shelf: { quantity: 7 } }, { outbound: claims });
  const plan = planStep(h, { kind: "movement", code: "adjustment_decrease", quantity: 5, uid_store: STORE, uid_location: SHELF });
  const oracle = planDecreaseUnpreps({ quantity: 5, free: freeAt(h, SHELF), claims, uid_location: SHELF });
  assertEquals(
    plan.steps.filter((s) => s.release).map((s) => ({ uid_booking: s.uid_booking!, path_source_item: s.path_source_item!, quantity: s.quantity })),
    oracle.unpreps.map((u) => ({ uid_booking: u.uid_booking, path_source_item: u.path_source_item, quantity: u.quantity })),
  );
  assertEquals(plan.steps.at(-1)!.lines, [line(5, at(SHELF), null)]);
  assertEquals(plan.holdings.ledger.store_breakdown[0].locations[0].quantity, 2);
});

Deno.test("custody chain - a step off a stage an arrival lands on (a check-in undo off Returned) takes the arrival location's units first", () => {
  // Shelf 1 is the product default and holds more, so compareShelves alone would pick it.
  const h = holdings({ shelf: { quantity: 5 }, stage: { quantity: 2 } });
  const atBooking = { collection: "bookings" as const, uid: ORDER_B };
  const plan = planStep(h, prep(3, { transition: "ended_to_held" }));
  assertEquals(plan.steps.map(brief), [{
    code: "check_in_undo",
    uid_booking: ORDER_B,
    quantity: 3,
    lines: [line(2, at(STAGE), atBooking), line(1, at(SHELF), atBooking)],
    release: false,
  }]);
  // An inbound send-back off Stocked was put there by a put-away, not an arrival: default shelf first.
  const sendBack = planStep(h, prep(3, { ladder: "inbound", transition: "held_to_ended", uid_booking: PURCHASE_B }));
  assertEquals(sendBack.steps.at(-1)!.lines, [line(3, at(SHELF), null)]);
});

// ── Off the chain: steps at an out-of-service record ───────────────

const REC = fid("oos1");
const atRec = { collection: "out-of-service" as const, uid: REC };

interface OffChainCase {
  ladder: "outbound" | "inbound";
  transition: CustodyStepRequest["transition"];
  line_type?: "rental" | "sale";
  journal?: CustodyStepRequest["journal"];
  /** Hand-written: the step's own lines. */
  lines: MovementLineType[];
  /** Hand-written: the record's flagged sites afterwards, as `uid_location → quantity`. */
  flagged: Record<string, number>;
}

/**
 * Shelf 1 holds 4, of which 2 are flagged by REC; Shelf 2 holds 2; Staging
 * (the arrival location) holds 3. Every step moves 2. `booking` is the
 * ladder's booking endpoint.
 */
function offChainHoldings(): Holdings {
  return holdings({ shelf: { quantity: 4, oos: 2 }, shelf2: { quantity: 2 }, stage: { quantity: 3 } }, {}, {
    flagged: [{ uid_record: REC, uid_location: SHELF, quantity: 2 }],
  });
}

function offChainCases(): OffChainCase[] {
  const ob = { collection: "bookings" as const, uid: ORDER_B };
  const outbound = (transition: OffChainCase["transition"], lines: MovementLineType[], flagged: Record<string, number>, journal?: OffChainCase["journal"]): OffChainCase => ({
    ladder: "outbound",
    transition,
    lines,
    flagged,
    journal,
  });
  const inbound = (transition: OffChainCase["transition"], lines: MovementLineType[], flagged: Record<string, number>, journal?: OffChainCase["journal"]): OffChainCase => ({
    ladder: "inbound",
    transition,
    lines,
    flagged,
    journal,
  });
  const onShelf = [line(2, at(SHELF), at(SHELF))];
  return [
    // A reclassify moves the record's units in place; the record keeps them.
    outbound("damaged_to_cleaning", onShelf, { [SHELF]: 2 }),
    outbound("damaged_to_maintenance", onShelf, { [SHELF]: 2 }),
    outbound("cleaning_to_damaged", onShelf, { [SHELF]: 2 }),
    outbound("cleaning_to_maintenance", onShelf, { [SHELF]: 2 }),
    outbound("maintenance_to_cleaning", onShelf, { [SHELF]: 2 }),
    outbound("maintenance_to_damaged", onShelf, { [SHELF]: 2 }),
    // A clear back to Returned, in place; the record lets them go.
    outbound("damaged_to_ended", onShelf, {}),
    outbound("cleaning_to_ended", onShelf, {}),
    outbound("maintenance_to_ended", onShelf, {}),
    // A mark undone: the record's units back to the customer.
    outbound("damaged_to_held", [line(2, at(SHELF), ob)], {}),
    outbound("cleaning_to_held", [line(2, at(SHELF), ob)], {}),
    outbound("maintenance_to_held", [line(2, at(SHELF), ob)], {}),
    // A flag off Returned: free units, the arrival location first, flagged in place.
    outbound("ended_to_damaged", [line(2, at(STAGE), at(STAGE))], { [SHELF]: 2, [STAGE]: 2 }),
    outbound("ended_to_cleaning", [line(2, at(STAGE), at(STAGE))], { [SHELF]: 2, [STAGE]: 2 }),
    outbound("ended_to_maintenance", [line(2, at(STAGE), at(STAGE))], { [SHELF]: 2, [STAGE]: 2 }),
    // A mark off the customer: lands on the arrival location, flagged there.
    outbound("held_to_damaged", [line(2, ob, at(STAGE))], { [SHELF]: 2, [STAGE]: 2 }),
    outbound("held_to_cleaning", [line(2, ob, at(STAGE))], { [SHELF]: 2, [STAGE]: 2 }),
    outbound("held_to_maintenance", [line(2, ob, at(STAGE))], { [SHELF]: 2, [STAGE]: 2 }),
    // A loss: the units stand AT the record, never flagged on a shelf.
    outbound("ended_to_lost", [line(2, at(STAGE), atRec)], { [SHELF]: 2 }),
    outbound("held_to_lost", [line(2, ob, atRec)], { [SHELF]: 2 }),
    outbound("lost_to_held", [line(2, atRec, ob)], { [SHELF]: 2 }),
    // A loss off Returned undone: back where the loss took them from, else placeShelf.
    outbound("lost_to_ended", [line(2, atRec, at(SHELF2))], { [SHELF]: 2 }, [{ lines: [line(2, at(SHELF2), atRec)] }]),
    outbound("lost_to_ended", [line(2, atRec, at(SHELF))], { [SHELF]: 2 }),
    // Inbound: a flagged hire or Buy unit settled back to the supplier.
    inbound("damaged_to_damaged_settled", [line(2, at(SHELF), null)], {}),
    inbound("cleaning_to_ended", [line(2, at(SHELF), null)], {}),
    inbound("maintenance_to_ended", [line(2, at(SHELF), null)], {}),
    // …and undone: the units come back flagged, where they left or on placeShelf.
    inbound("damaged_settled_to_damaged", [line(2, null, at(SHELF2))], { [SHELF]: 2, [SHELF2]: 2 }, [{ lines: [line(2, at(SHELF2), null)] }]),
    inbound("damaged_settled_to_damaged", [line(2, null, at(SHELF))], { [SHELF]: 4 }),
    inbound("ended_to_cleaning", [line(2, null, at(SHELF))], { [SHELF]: 4 }),
    inbound("ended_to_maintenance", [line(2, null, at(SHELF))], { [SHELF]: 4 }),
    // A received unit's flag cleared: in place, a received claim again.
    inbound("damaged_to_staged", onShelf, {}),
    // A lost hire settled, and undone: record ↔ supplier.
    inbound("lost_to_lost_unrecovered", [line(2, atRec, null)], { [SHELF]: 2 }),
    inbound("lost_unrecovered_to_lost", [line(2, null, atRec)], { [SHELF]: 2 }),
  ];
}

Deno.test("custody chain - every step at an out-of-service record, both ladders: lines, the record's sites, and a buildable result", async (t) => {
  for (const c of offChainCases()) {
    await t.step(`${c.ladder} ${c.transition}${c.journal ? " (journal)" : ""}`, () => {
      const h = offChainHoldings();
      const plan = planStep(h, prep(2, {
        ladder: c.ladder,
        transition: c.transition,
        line_type: c.line_type ?? "rental",
        uid_booking: c.ladder === "outbound" ? ORDER_B : PURCHASE_B,
        uid_record: REC,
        journal: c.journal,
      }));
      assertEquals(plan.shortage, 0);
      assertEquals(plan.steps.length, 1);
      assertEquals(plan.steps[0].lines, c.lines);
      assertEquals(plan.steps[0].quantity, 2);
      assertEquals(Object.fromEntries(plan.holdings.flagged.map((f) => [f.uid_location, f.quantity])), c.flagged);
      // The folded ledger, claims and sites agree with each other.
      assert(buildHoldings({ ledger: plan.holdings.ledger, claims: plan.holdings.claims, flagged: plan.holdings.flagged }) !== null);
    });
  }
});

Deno.test("custody chain - an inbound receive flag flags a received claim in place, and its undo makes it a claim again", () => {
  const h = holdings({ shelf: { quantity: 1 }, stage: { quantity: 3 } }, { inbound: [claim(PURCHASE_B, ROW, STAGE, 3)] });
  const flag = planStep(h, prep(2, { ladder: "inbound", transition: "staged_to_damaged", uid_booking: PURCHASE_B, uid_record: REC }));
  assertEquals(flag.steps.map(brief), [{
    code: "receive_flag",
    uid_booking: PURCHASE_B,
    quantity: 2,
    lines: [line(2, at(STAGE), at(STAGE))],
    release: false,
  }]);
  assertEquals(flag.holdings.claims, [{ ...claim(PURCHASE_B, ROW, STAGE, 1), ladder: "inbound" }]);
  assertEquals(flag.holdings.flagged, [{ uid_record: REC, uid_location: STAGE, quantity: 2 }]);
  const back = planStep(flag.holdings, prep(2, { ladder: "inbound", transition: "damaged_to_staged", uid_booking: PURCHASE_B, uid_record: REC }));
  assertEquals(back.holdings.claims, [{ ...claim(PURCHASE_B, ROW, STAGE, 3), ladder: "inbound" }]);
  assertEquals(back.holdings.flagged, []);
});

Deno.test("custody chain - a step at a record refuses without it, and takes only that record's flagged units", () => {
  const h = holdings({ shelf: { quantity: 4, oos: 3 } }, {}, {
    flagged: [{ uid_record: REC, uid_location: SHELF, quantity: 1 }, { uid_record: fid("oos2"), uid_location: SHELF, quantity: 2 }],
  });
  assertThrows(() => planStep(h, prep(1, { transition: "damaged_to_ended" })), CustodyChainError, "needs its out-of-service record");
  assertThrows(() => planStep(h, prep(1, { transition: "held_to_lost" })), CustodyChainError, "needs its out-of-service record");
  const req = prep(2, { transition: "damaged_to_ended", uid_record: REC });
  assertEquals(stepCapacity(h, req), 1);
  assertEquals(planStep(h, req).shortage, 1);
  // A record cannot flag more than the ledger holds out of service.
  assertThrows(
    () => holdings({ shelf: { quantity: 4, oos: 1 } }, {}, { flagged: [{ uid_record: REC, uid_location: SHELF, quantity: 2 }] }),
    CustodyChainError,
    "the records flag 2, the ledger 1",
  );
});

Deno.test("custody chain - a lineless step (a mark on a sold unit) moves no unit and takes nothing", () => {
  const h = holdings({ shelf: { quantity: 1 } });
  const plan = planStep(h, prep(2, { transition: "held_to_damaged", line_type: "sale" }));
  assertEquals(plan.steps.map(brief), [{ code: "sale_damaged", uid_booking: ORDER_B, quantity: 2, lines: [], release: false }]);
  assertEquals(stepCapacity(h, prep(2, { transition: "held_to_damaged", line_type: "sale" })), null);
});

// ── Roster mode: named units ────────────────────────────────────────

/**
 * Units 1, 2 free on Shelf 1; 3 prepped by OTHER_B (row 2) on Shelf 1; 4
 * received by PURCHASE_B onto Staging (the roster says `shelf`, the purchase's
 * `units.staged` says whose); 5 flagged damaged by REC on Shelf 1; 6 out on
 * ORDER_B.
 */
function rosterHoldings(): Holdings {
  return holdings(
    { shelf: { quantity: 4, oos: 1 }, stage: { quantity: 1 } },
    { outbound: [claim(OTHER_B, ROW2, SHELF, 1)], inbound: [claim(PURCHASE_B, ROW, STAGE, 1)] },
    {
      flagged: [{ uid_record: REC, uid_location: SHELF, quantity: 1 }],
      staged_units: [{ ladder: "inbound", uid_booking: PURCHASE_B, units: [4] }],
      roster: {
        "1": { state: "shelf", uid_location: SHELF, flag: null, uid_out_of_service: null },
        "2": { state: "shelf", uid_location: SHELF, flag: null, uid_out_of_service: null },
        "3": { state: "prepped", uid_booking: OTHER_B, path_source_item: ROW2, uid_location: SHELF },
        "4": { state: "shelf", uid_location: STAGE, flag: null, uid_out_of_service: null },
        "5": { state: "shelf", uid_location: SHELF, flag: "damaged", uid_out_of_service: REC },
        "6": { state: "out", uid_booking: ORDER_B },
      },
    },
  );
}

const unitLine = (quantity: number, from: MovementLineType["location"]["from"], to: MovementLineType["location"]["to"], units: number[]): MovementLineType => ({
  quantity,
  location: { from, to },
  units,
});

Deno.test("custody chain - roster: a prep naming units takes exactly them, releasing another order's prepped unit and a purchase's received one", () => {
  const plan = planStep(rosterHoldings(), prep(3, { units: [1, 3, 4] }));
  assertEquals(plan.shortage, 0);
  assertEquals(plan.steps.map((s) => ({ ...brief(s), units: s.units })), [
    { code: "unprep", uid_booking: OTHER_B, quantity: 1, lines: [unitLine(1, at(SHELF), at(SHELF), [3])], release: true, units: [3] },
    { code: "put_away", uid_booking: PURCHASE_B, quantity: 1, lines: [unitLine(1, at(STAGE), at(STAGE), [4])], release: true, units: [4] },
    {
      code: "prep",
      uid_booking: ORDER_B,
      quantity: 3,
      lines: [unitLine(2, at(SHELF), at(STAGE), [1, 3]), unitLine(1, at(STAGE), at(STAGE), [4])],
      release: false,
      units: [1, 3, 4],
    },
  ]);
  const prepped = { state: "prepped" as const, uid_booking: ORDER_B, path_source_item: ROW, uid_location: STAGE };
  assertEquals(plan.holdings.roster?.["1"], prepped);
  assertEquals(plan.holdings.roster?.["3"], prepped);
  assertEquals(plan.holdings.roster?.["4"], prepped);
  assertEquals(plan.holdings.roster?.["2"], { state: "shelf", uid_location: SHELF, flag: null, uid_out_of_service: null });
  assertEquals(plan.holdings.claims, [{ ...claim(ORDER_B, ROW, STAGE, 3), ladder: "outbound" }]);
  assertEquals(plan.holdings.staged_units, []);
});

Deno.test("custody chain - roster: a flag cleared and a check-in name their units, and the roster follows", () => {
  const clear = planStep(rosterHoldings(), prep(1, { transition: "damaged_to_ended", uid_record: REC, units: [5] }));
  assertEquals(clear.steps[0].lines, [unitLine(1, at(SHELF), at(SHELF), [5])]);
  assertEquals(clear.holdings.roster?.["5"], { state: "shelf", uid_location: SHELF, flag: null, uid_out_of_service: null });
  assertEquals(clear.holdings.flagged, []);
  const checkIn = planStep(rosterHoldings(), prep(1, { transition: "held_to_ended", units: [6] }));
  assertEquals(checkIn.steps[0].lines, [unitLine(1, { collection: "bookings", uid: ORDER_B }, at(STAGE), [6])]);
  assertEquals(checkIn.holdings.roster?.["6"], { state: "shelf", uid_location: STAGE, flag: null, uid_out_of_service: null });
});

Deno.test("custody chain - roster: units the holdings do not back are refused, never substituted", () => {
  const h = rosterHoldings();
  assertThrows(() => planStep(h, prep(1, { units: [6] })), CustodyChainError, "unit 6 is not on a shelf (out)");
  assertThrows(() => planStep(h, prep(1, { units: [9] })), CustodyChainError, "not on the roster");
  assertThrows(() => planStep(h, prep(1, { units: [5] })), CustodyChainError, "unit 5 is flagged damaged");
  assertThrows(() => planStep(h, prep(2, { units: [1] })), CustodyChainError, "1 unit(s) named for a step of 2");
  assertThrows(() => planStep(h, prep(1, { transition: "damaged_to_ended", uid_record: REC, units: [1] })), CustodyChainError, "unit 1 is not out of service");
  assertThrows(() => planStep(holdings({ shelf: { quantity: 1 } }), prep(1, { units: [1] })), CustodyChainError, "need the product's roster");
});

// ── Non-custody movements that land on a location, or leave a record ─

/** A non-custody step on the test store. */
const move = (code: MovementStepRequest["code"], quantity: number, over: Partial<MovementStepRequest> = {}): MovementStepRequest => ({
  kind: "movement",
  code,
  quantity,
  uid_store: STORE,
  ...over,
});
const DAMAGED_ON = { from: null, to: "damaged" } as const;
const DAMAGED_OFF = { from: "damaged", to: null } as const;
const DAMAGED_KEPT = { from: "damaged", to: "damaged" } as const;
const sites = (h: Holdings) => Object.fromEntries(h.flagged.map((f) => [`${f.uid_record === REC ? "REC" : f.uid_record}@${f.uid_location === SHELF ? "SHELF" : f.uid_location === SHELF2 ? "SHELF2" : "STAGE"}`, f.quantity]));
const oosAt = (h: Holdings, uid: string) =>
  h.ledger.store_breakdown.flatMap((s) => s.locations).find((l) => l.uid_location === uid)?.quantity_out_of_service ?? 0;

Deno.test("custody chain - a flag from the shelf flags free units where they stand, then un-preps another order's in place (the one decrease rule)", () => {
  // Shelf 1: 3 units, 2 of them OTHER_B's prepped claim, so 1 free.
  const h = holdings({ shelf: { quantity: 3 } }, { outbound: [claim(OTHER_B, ROW, SHELF, 2)] });
  const plan = planStep(h, move("flag", 2, { uid_record: REC, service: DAMAGED_ON }));
  assertEquals(plan.steps.map(brief), [
    { code: "unprep", uid_booking: OTHER_B, quantity: 1, lines: [line(1, at(SHELF), at(SHELF))], release: true },
    { code: "flag", uid_booking: null, quantity: 2, lines: [line(2, at(SHELF), at(SHELF))], release: false },
  ]);
  assertEquals(plan.steps.at(-1)!.service, DAMAGED_ON);
  assertEquals(plan.holdings.claims, [{ ...claim(OTHER_B, ROW, SHELF, 1), ladder: "outbound" }]);
  assertEquals(sites(plan.holdings), { "REC@SHELF": 2 });
  assertEquals(oosAt(plan.holdings, SHELF), 2);
  assertEquals(freeAt(plan.holdings, SHELF), 0);
});

Deno.test("custody chain - clearing a flag and a reason edit take only the record's flagged units, in place, named shelf first", () => {
  const h = holdings({ shelf: { quantity: 3, oos: 1 }, shelf2: { quantity: 2, oos: 2 } }, {}, {
    // Journal order: Shelf 2 first, so an unnamed step takes Shelf 2 first.
    flagged: [{ uid_record: REC, uid_location: SHELF2, quantity: 2 }, { uid_record: REC, uid_location: SHELF, quantity: 1 }],
  });
  const clear = planStep(h, move("flag", 2, { uid_record: REC, service: DAMAGED_OFF, uid_location: SHELF }));
  assertEquals(clear.steps.map(brief), [{
    code: "flag",
    uid_booking: null,
    quantity: 2,
    lines: [line(1, at(SHELF), at(SHELF)), line(1, at(SHELF2), at(SHELF2))],
    release: false,
  }]);
  assertEquals(sites(clear.holdings), { "REC@SHELF2": 1 });
  assertEquals(freeAt(clear.holdings, SHELF), 3);

  const edit = planStep(h, move("flag", 3, { uid_record: REC, service: { from: "damaged", to: "cleaning" } }));
  assertEquals(edit.steps[0].lines, [line(2, at(SHELF2), at(SHELF2)), line(1, at(SHELF), at(SHELF))]);
  assertEquals(edit.shortage, 0);
  // Still flagged, by the same record, where they stood: only the reason moved.
  assertEquals(sites(edit.holdings), sites(h));
  assertEquals(oosAt(edit.holdings, SHELF2), 2);
  assertEquals(edit.holdings.ledger.out_of_service_breakdown.cleaning - h.ledger.out_of_service_breakdown.cleaning, 3);
  // More than the record flags is a shortage, never a free unit.
  assertEquals(planStep(h, move("flag", 5, { uid_record: REC, service: DAMAGED_OFF })).shortage, 2);
  assertEquals(stepCapacity(h, move("flag", 5, { uid_record: REC, service: DAMAGED_OFF })), 3);
});

Deno.test("custody chain - send_away and write_off: off the shelf (free) or off the record's flags, to the record or out", () => {
  const atRecord = { collection: "out-of-service" as const, uid: REC };
  const h = holdings({ shelf: { quantity: 4, oos: 1 }, shelf2: { quantity: 1 } }, {}, {
    flagged: [{ uid_record: REC, uid_location: SHELF, quantity: 1 }],
  });
  // A vendor trip of a flagged unit: off its flag, to the record.
  const trip = planStep(h, move("send_away", 1, { uid_record: REC, service: DAMAGED_KEPT }));
  assertEquals(trip.steps[0].lines, [line(1, at(SHELF), atRecord)]);
  assertEquals(sites(trip.holdings), {});
  // Sent away before it was ever flagged: free units, default shelf first.
  const away = planStep(h, move("send_away", 2, { uid_record: REC, service: DAMAGED_ON }));
  assertEquals(away.steps[0].lines, [line(2, at(SHELF), atRecord)]);
  assertEquals(sites(away.holdings), { "REC@SHELF": 1 });
  // write_off leaves a shelf or a record: an out-of-service end of it must be named.
  assertThrows(() => planStep(h, move("write_off", 1, { uid_record: REC, service: DAMAGED_OFF })), CustodyChainError, "name it");
  // Off the record's flag: the flagged unit, not a free one (today's api took free units).
  const flagged = planStep(h, move("write_off", 1, { uid_record: REC, service: DAMAGED_OFF, from: "locations" }));
  assertEquals(flagged.steps[0].lines, [line(1, at(SHELF), null)]);
  assertEquals(freeAt(flagged.holdings, SHELF), 3);
  assertEquals(sites(flagged.holdings), {});
  // Off the record (a unit away): no location, nothing taken from holdings.
  const gone = planStep(h, move("write_off", 1, { uid_record: REC, service: DAMAGED_OFF, from: "out-of-service" }));
  assertEquals(gone.steps[0].lines, [line(1, atRecord, null)]);
  assertEquals(stepCapacity(h, move("write_off", 1, { uid_record: REC, service: DAMAGED_OFF, from: "out-of-service" })), null);
  // Never flagged, in service: free units off the shelf, with no record.
  assertEquals(planStep(h, move("write_off", 2)).steps[0].lines, [line(2, at(SHELF), null)]);
  assertThrows(() => planStep(h, move("send_away", 1, { service: DAMAGED_ON })), CustodyChainError, "needs its out-of-service record");
});

Deno.test("custody chain - a unit back from a record lands where named, else the store's default staging location; stock from outside only where named", () => {
  const atRecord = { collection: "out-of-service" as const, uid: REC };
  const h = holdings({ shelf: { quantity: 1 } });
  const back = planStep(h, move("return_to_service", 2, { uid_record: REC, service: DAMAGED_OFF }));
  assertEquals(back.steps[0].lines, [line(2, atRecord, at(STAGE))]);
  assertEquals(freeAt(back.holdings, STAGE), 2);
  assertEquals(planStep(h, move("return_to_service", 2, { uid_record: REC, service: DAMAGED_OFF, uid_location: SHELF2 })).steps[0].lines, [line(2, atRecord, at(SHELF2))]);
  // Back, still broken (`away>flagged`): returned onto staging, then flagged where it landed.
  const reflag = planStep(back.holdings, move("flag", 2, { uid_record: REC, service: DAMAGED_ON, uid_location: STAGE }));
  assertEquals(reflag.steps[0].lines, [line(2, at(STAGE), at(STAGE))]);
  assertEquals(sites(reflag.holdings), { "REC@STAGE": 2 });
  // An increase from outside CFS has no journal: the operator names the shelf.
  assertThrows(() => planStep(h, move("opening_balance", 3)), CustodyChainError, "names the location");
  assertEquals(planStep(h, move("opening_balance", 3, { uid_location: SHELF2 })).steps[0].lines, [line(3, null, at(SHELF2))]);
  assertThrows(
    () => planStep(holdings({ shelf: { quantity: 1 } }, {}, { arrival: { [STORE]: null } }), move("return_to_service", 1, { uid_record: REC, service: DAMAGED_OFF })),
    CustodyChainError,
    "no default location",
  );
});

Deno.test("custody chain - a transfer takes only its source's units: free, then another order's claim by its un-prep in place; a flagged transfer carries its record's sites", () => {
  const h = holdings({ shelf: { quantity: 3 }, stage: { quantity: 4, oos: 1 } }, { outbound: [claim(OTHER_B, ROW, STAGE, 2)] }, {
    flagged: [{ uid_record: REC, uid_location: STAGE, quantity: 1 }],
  });
  assertThrows(() => planStep(h, move("transfer", 1, { uid_location_to: SHELF2 })), CustodyChainError, "names its source");
  assertThrows(() => planStep(h, move("transfer", 1, { uid_location: STAGE })), CustodyChainError, "names its destination");
  // Staging: 4 units, 1 flagged, 2 OTHER_B's, so 1 free. Shelf 1's 3 free units are not the source's.
  const plan = planStep(h, move("transfer", 3, { uid_location: STAGE, uid_location_to: SHELF2 }));
  assertEquals(plan.steps.map(brief), [
    { code: "unprep", uid_booking: OTHER_B, quantity: 2, lines: [line(2, at(STAGE), at(STAGE))], release: true },
    { code: "transfer", uid_booking: null, quantity: 3, lines: [line(3, at(STAGE), at(SHELF2))], release: false },
  ]);
  assertEquals(plan.shortage, 0);
  assertEquals(plan.holdings.claims, []);
  assertEquals(stepCapacity(h, move("transfer", 9, { uid_location: STAGE, uid_location_to: SHELF2 })), 3);
  // The flag travels with its units: the record's site moves.
  const flagged = planStep(h, move("transfer", 1, { uid_location: STAGE, uid_location_to: SHELF2, uid_record: REC, service: DAMAGED_KEPT }));
  assertEquals(flagged.steps[0].lines, [line(1, at(STAGE), at(SHELF2))]);
  assertEquals(sites(flagged.holdings), { "REC@SHELF2": 1 });
  assertEquals(oosAt(flagged.holdings, SHELF2), 1);
});

Deno.test("custody chain - a restage moves its row's own claim and nothing else, and releases nothing", () => {
  const h = holdings({ stage: { quantity: 5 } }, { outbound: [claim(ORDER_B, ROW, STAGE, 2), claim(ORDER_B, ROW2, STAGE, 1), claim(OTHER_B, ROW, STAGE, 1)] });
  const restage = { ladder: "outbound" as const, uid_booking: ORDER_B, path_source_item: ROW };
  const plan = planStep(h, move("transfer", 3, { uid_location: STAGE, uid_location_to: SHELF2, restage }));
  assertEquals(plan.steps.map(brief), [{ code: "transfer", uid_booking: ORDER_B, quantity: 2, lines: [line(2, at(STAGE), at(SHELF2))], release: false }]);
  assertEquals(plan.shortage, 1);
  assertEquals(plan.holdings.claims, [
    { ...claim(ORDER_B, ROW, SHELF2, 2), ladder: "outbound" },
    { ...claim(ORDER_B, ROW2, STAGE, 1), ladder: "outbound" },
    { ...claim(OTHER_B, ROW, STAGE, 1), ladder: "outbound" },
  ]);
  assertThrows(() => planStep(h, move("adjustment_decrease", 1, { restage })), CustodyChainError, "a restage moves units between two locations");
});

Deno.test("custody chain - roster: a transfer and a flag cleared name their units; units off the source or off the restaged row are refused", () => {
  const h = rosterHoldings();
  const moved = planStep(h, move("transfer", 2, { uid_location: SHELF, uid_location_to: SHELF2, units: [1, 2] }));
  assertEquals(moved.steps.map((s) => s.lines), [[unitLine(2, at(SHELF), at(SHELF2), [1, 2])]]);
  assertEquals(moved.holdings.roster?.["1"], { state: "shelf", uid_location: SHELF2, flag: null, uid_out_of_service: null });
  // Unit 3 is OTHER_B's prepped unit: a plain transfer un-preps it first.
  const taken = planStep(h, move("transfer", 1, { uid_location: SHELF, uid_location_to: SHELF2, units: [3] }));
  assertEquals(taken.steps.map((s) => [s.code, s.release]), [["unprep", true], ["transfer", false]]);
  const clear = planStep(h, move("flag", 1, { uid_record: REC, service: DAMAGED_OFF, units: [5] }));
  assertEquals(clear.steps[0].lines, [unitLine(1, at(SHELF), at(SHELF), [5])]);
  assertEquals(clear.holdings.roster?.["5"], { state: "shelf", uid_location: SHELF, flag: null, uid_out_of_service: null });
  assertThrows(() => planStep(h, move("transfer", 1, { uid_location: STAGE, uid_location_to: SHELF2, units: [1] })), CustodyChainError, "not at the transfer's source");
  assertThrows(() => planStep(h, move("flag", 1, { uid_record: REC, service: DAMAGED_OFF, units: [1] })), CustodyChainError, "unit 1 is not out of service");
  const restage = { ladder: "outbound" as const, uid_booking: OTHER_B, path_source_item: ROW };
  assertThrows(() => planStep(h, move("transfer", 1, { uid_location: SHELF, uid_location_to: STAGE, units: [3], restage })), CustodyChainError, "not staged for the restaged row");
});

Deno.test("custody chain - a caller's placement wins over the ledger's stale copy of a location's role", () => {
  // The ledger still lists Shelf 2 as storage; the caller read it re-roled to staging.
  const h = holdings({ shelf: { quantity: 3 } }, {}, {
    arrival: { [STORE]: SHELF2 },
    placements: { [SHELF2]: { uid_store: STORE, store_name: "Main", store_default: true, name: "Shelf 2", default: false, max: null, role: "staging" } },
  });
  assertEquals(planStep(h, prep(2)).steps[0].lines, [line(2, at(SHELF), at(SHELF2))]);
  // Without the placement, the ledger's storage role stands, and the prep stays in place.
  const stale = holdings({ shelf: { quantity: 3 } }, {}, { arrival: { [STORE]: SHELF2 } });
  assertEquals(planStep(stale, prep(2)).steps[0].lines, [line(2, at(SHELF), at(SHELF))]);
});

// ── The operator's allocations (one-allocator Phase D, owner 2026-12-18) ──

Deno.test("custody chain - allocationsEnd: which end the operator names, per step that takes allocations (ruling 2)", () => {
  // Pinned as a literal: a count per end would pass while a table edit swapped one.
  const found: Record<string, "sources" | "landing" | null> = {};
  for (const ladder of ["outbound", "inbound"] satisfies BookingLadderType[]) {
    for (const transition of CUSTODY_TRANSITION_IDS) {
      const slot = CUSTODY_TRANSITIONS[transition][ladder];
      if (!isLadderTransition(slot) || !slot.wire_extras.some((w) => w === "allocations")) continue;
      const line_type = slot.arms.rental ? "rental" : "sale";
      found[`${ladder} ${transition}`] = allocationsEnd(prep(1, { ladder, transition, line_type }));
    }
  }
  assertEquals(found, {
    "outbound committed_to_staged": "sources", // a prep: which shelves; `uid_location` is the destination
    "outbound staged_to_held": "sources", // a check-out: which of its claims
    "outbound held_to_ended": "landing", // a return
    "outbound ended_to_lost": "sources",
    "outbound ended_to_damaged": "sources",
    "outbound ended_to_cleaning": "sources",
    "outbound ended_to_maintenance": "sources",
    "inbound committed_to_staged": "landing", // a receive
    "inbound staged_to_held": "landing", // a put-away: the release step
    "inbound held_to_ended": "sources", // a send-back
    // A mark on a hire writes no lines of its own: its allocations go on the
    // flag or send-away movement the api plans beside it.
    "inbound held_to_lost": null,
    "inbound held_to_damaged": null,
    "inbound held_to_cleaning": null,
    "inbound held_to_maintenance": null,
  });
  // A movement: an increase lands, a decrease and a transfer take.
  assertEquals(allocationsEnd(move("adjustment_increase", 1)), "landing");
  assertEquals(allocationsEnd(move("adjustment_decrease", 1)), "sources");
  assertEquals(allocationsEnd(move("transfer", 1)), "sources");
});

Deno.test("custody chain - a prep's named source shelves are taken exactly, in the operator's order, to its destination", () => {
  const h = holdings({ shelf: { quantity: 2 }, shelf2: { quantity: 5 } });
  // Unnamed, Shelf 1 (the default) goes first; named, the operator's order stands.
  const plan = planStep(h, prep(4, { allocations: [{ uid_location: SHELF2, quantity: 3 }, { uid_location: SHELF, quantity: 1 }] }));
  assertEquals(plan.shortage, 0);
  assertEquals(plan.steps.map(brief), [{
    code: "prep",
    uid_booking: ORDER_B,
    quantity: 4,
    lines: [line(3, at(SHELF2), at(STAGE)), line(1, at(SHELF), at(STAGE))],
    release: false,
  }]);
  // `uid_location` is the other end: the destination.
  assertEquals(
    planStep(h, prep(1, { uid_location: SHELF2, allocations: [{ uid_location: SHELF, quantity: 1 }] })).steps[0].lines,
    [line(1, at(SHELF), at(SHELF2))],
  );
});

Deno.test("custody chain - a named source short of its quantity is refused with the shortage, never topped up elsewhere", () => {
  const h = holdings({ shelf: { quantity: 2 }, shelf2: { quantity: 5 } });
  const err = assertThrows(
    () => planStep(h, prep(3, { allocations: [{ uid_location: SHELF, quantity: 3 }] })),
    CustodyChainError,
    "3 unit(s) allocated at " + SHELF + ", 2 there to take",
  );
  assertEquals(err.shortage, { uid_location: SHELF, requested: 3, available: 2 });
  // The capacity a form shows for one location: what that location alone could supply.
  assertEquals(stepCapacity(h, prep(1, { allocations: [{ uid_location: SHELF, quantity: 1 }] })), 2);
  assertEquals(stepCapacity(h, prep(1)), 7);
});

Deno.test("custody chain - a named source still releases another booking's units there, free units first (ruling 3: one rule everywhere)", () => {
  const h = holdings(
    { shelf: { quantity: 4 }, shelf2: { quantity: 9 } },
    { outbound: [claim(OTHER_B, ROW2, SHELF, 2)] },
  );
  // Shelf 1: 2 free, then OTHER_B's 2. Shelf 2 is not named, so its 9 free units are not taken.
  assertEquals(stepCapacity(h, prep(1, { allocations: [{ uid_location: SHELF, quantity: 1 }] })), 4);
  const plan = planStep(h, prep(3, { allocations: [{ uid_location: SHELF, quantity: 3 }] }));
  assertEquals(plan.steps.map(brief), [
    { code: "unprep", uid_booking: OTHER_B, quantity: 1, lines: [line(1, at(SHELF), at(SHELF))], release: true },
    { code: "prep", uid_booking: ORDER_B, quantity: 3, lines: [line(3, at(SHELF), at(STAGE))], release: false },
  ]);
});

Deno.test("custody chain - a named landing replaces the placement rule: a return, a put-away and an increase", () => {
  const h = holdings({ shelf: { quantity: 1 }, stage: { quantity: 3 } }, { inbound: [claim(PURCHASE_B, ROW, STAGE, 3)] });
  const atBooking = { collection: "bookings" as const, uid: ORDER_B };
  // A return lands on the arrival location unnamed; named, where the operator says.
  const back = planStep(h, prep(3, { transition: "held_to_ended", allocations: [{ uid_location: SHELF, quantity: 1 }, { uid_location: SHELF2, quantity: 2 }] }));
  assertEquals(back.steps[0].lines, [line(1, atBooking, at(SHELF)), line(2, atBooking, at(SHELF2))]);
  // A put-away goes to placeShelf (Shelf 1) unnamed; named, to Shelf 2.
  const putAway = planStep(h, prep(3, { ladder: "inbound", transition: "staged_to_held", uid_booking: PURCHASE_B, allocations: [{ uid_location: SHELF2, quantity: 3 }] }));
  assertEquals(putAway.steps.map(brief), [{
    code: "put_away",
    uid_booking: PURCHASE_B,
    quantity: 3,
    lines: [line(3, at(STAGE), at(SHELF2))],
    release: false,
  }]);
  const found = planStep(h, move("adjustment_increase", 2, { allocations: [{ uid_location: SHELF2, quantity: 2 }] }));
  assertEquals(found.steps[0].lines, [line(2, null, at(SHELF2))]);
});

Deno.test("custody chain - a decrease and a transfer take from their named sources", () => {
  const h = holdings({ shelf: { quantity: 4 }, shelf2: { quantity: 3 } });
  const down = planStep(h, move("adjustment_decrease", 3, { allocations: [{ uid_location: SHELF2, quantity: 2 }, { uid_location: SHELF, quantity: 1 }] }));
  assertEquals(down.steps.at(-1)!.lines, [line(2, at(SHELF2), null), line(1, at(SHELF), null)]);
  const moved = planStep(h, move("transfer", 3, { uid_location_to: STAGE, allocations: [{ uid_location: SHELF2, quantity: 3 }] }));
  assertEquals(moved.steps.at(-1)!.lines, [line(3, at(SHELF2), at(STAGE))]);
});

Deno.test("custody chain - roster: allocations naming units take and land exactly those units", () => {
  const h = rosterHoldings();
  const taken = planStep(h, prep(2, { units: [1, 2], allocations: [{ uid_location: SHELF, quantity: 2, units: [1, 2] }] }));
  assertEquals(taken.steps.map((s) => s.lines), [[unitLine(2, at(SHELF), at(STAGE), [1, 2])]]);
  // Unit 1 stands on Shelf 1, not at staging.
  assertThrows(
    () => planStep(h, prep(1, { units: [1], allocations: [{ uid_location: STAGE, quantity: 1, units: [1] }] })),
    CustodyChainError,
  );
  // Units named on the step alone are matched to the allocation by where the roster has them.
  assertEquals(
    planStep(h, prep(1, { units: [2], allocations: [{ uid_location: SHELF, quantity: 1 }] })).steps.at(-1)!.lines,
    [unitLine(1, at(SHELF), at(STAGE), [2])],
  );
  const back = planStep(h, prep(1, { transition: "held_to_ended", units: [6], allocations: [{ uid_location: SHELF2, quantity: 1, units: [6] }] }));
  assertEquals(back.steps[0].lines, [unitLine(1, { collection: "bookings", uid: ORDER_B }, at(SHELF2), [6])]);
});

Deno.test("custody chain - allocations are refused on a lineless step, twice at one location, off the quantity, or beside a uid_location at the same end", () => {
  const h = holdings({ shelf: { quantity: 4 }, shelf2: { quantity: 3 } });
  const one = [{ uid_location: SHELF, quantity: 1 }];
  assertThrows(
    () => planStep(h, prep(2, { allocations: [{ uid_location: SHELF, quantity: 1 }, { uid_location: SHELF, quantity: 1 }] })),
    CustodyChainError,
    "twice",
  );
  assertThrows(() => planStep(h, prep(2, { allocations: one })), CustodyChainError, "allocates 1 unit(s) for a step of 2");
  // A receive's landing named twice.
  const receive = prep(1, { ladder: "inbound", line_type: "sale", uid_booking: PURCHASE_B, uid_location: SHELF2, allocations: one });
  assertThrows(() => planStep(h, receive), CustodyChainError, "names its locations twice");
  assertThrows(() => planStep(h, move("adjustment_decrease", 1, { uid_location: SHELF2, allocations: one })), CustodyChainError, "names its locations twice");
  // A mark on a hire: no lines, so nothing to allocate.
  const mark = prep(1, { ladder: "inbound", transition: "held_to_damaged", uid_booking: PURCHASE_B, uid_record: REC, allocations: one });
  assertThrows(() => planStep(h, mark), CustodyChainError, "takes no allocations");
});

// ── Uncounted mode (api-cloudrun one-allocator Phase E6) ────────────

/**
 * The custody codes an uncounted product may not take, written out by hand
 * (from `MOVEMENT_CONTRACTS[…].uncounted` on 2026-12-18): every receipt and
 * send-back to a supplier. Every other custody code is lineless.
 */
const UNCOUNTED_REFUSED_CUSTODY = new Set([
  "purchase",
  "purchase_undo",
  "purchase_return",
  "purchase_return_undo",
  "return_to_supplier",
  "return_to_supplier_undo",
  "subrent_in",
  "subrent_in_undo",
  "subrent_out",
  "subrent_out_undo",
]);

Deno.test("custody chain - an uncounted ledger has holdings with no shelves, and refuses a claim on one", () => {
  const h = uncountedHoldings();
  assertEquals(h.ledger.quantity_held, null);
  assertEquals(h.ledger.store_breakdown, []);
  assertThrows(
    () => buildHoldings({ ledger: uncountedLedgerOf(), claims: [{ ...claim(ORDER_B, ROW, STAGE, 1), ladder: "outbound" }] }),
    CustodyChainError,
    "which the ledger does not list",
  );
});

Deno.test("custody chain - on an uncounted product every custody step is lineless, except a receipt or a send-back to the supplier", () => {
  const h = uncountedHoldings();
  let lineless = 0;
  let refused = 0;
  for (const id of CUSTODY_TRANSITION_IDS) {
    for (const ladder of ["outbound", "inbound"] as const) {
      const slot = CUSTODY_TRANSITIONS[id][ladder];
      if (!isLadderTransition(slot)) continue;
      for (const line_type of ["rental", "sale"] as const) {
        const arm = slot.arms[line_type];
        if (arm === null) continue;
        const req = prep(3, { ladder, transition: id, line_type, uid_booking: ladder === "inbound" ? PURCHASE_B : ORDER_B });
        if (UNCOUNTED_REFUSED_CUSTODY.has(arm.movement)) {
          assertThrows(() => planStep(h, req), CustodyChainError, "is not counted", `${ladder} ${id} ${line_type}`);
          refused++;
          continue;
        }
        const plan = planStep(h, req);
        assertEquals(plan.shortage, 0);
        assertEquals(plan.steps.length, 1, `${ladder} ${id} ${line_type}: no release`);
        const [own] = plan.steps;
        assertEquals(
          { code: own.code, quantity: own.quantity, lines: own.lines, custody: own.custody, release: own.release },
          { code: arm.movement, quantity: 3, lines: [], custody: { from: CUSTODY_TRANSITIONS[id].from, to: CUSTODY_TRANSITIONS[id].to }, release: false },
          `${ladder} ${id} ${line_type}`,
        );
        assertEquals(stepCapacity(h, req), null);
        lineless++;
      }
    }
  }
  // A sweep that found nothing would pass vacuously.
  assert(lineless >= 40, `lineless ${lineless}`);
  assert(refused >= 10, `refused ${refused}`);
});

Deno.test("custody chain - on an uncounted product a movement is lineless only off a record or a booking, never off the shelf", () => {
  const h = uncountedHoldings();
  const mv = (over: Partial<MovementStepRequest> & Pick<MovementStepRequest, "code">): MovementStepRequest => ({
    kind: "movement",
    quantity: 2,
    uid_store: STORE,
    uid_record: fid("rec1"),
    ...over,
  });
  // The record-side forms: a relabel, a return to service, a write-off of units away.
  for (const req of [
    mv({ code: "flag", service: { from: "damaged", to: "cleaning" } }),
    mv({ code: "return_to_service", service: { from: "damaged", to: null } }),
    mv({ code: "write_off", service: { from: "damaged", to: null }, from: "out-of-service" }),
  ]) {
    const plan = planStep(h, req);
    assertEquals(plan.steps.map(brief), [{ code: req.code, uid_booking: null, quantity: 2, lines: [], release: false }], req.code);
  }
  // In-service units off a shelf: the contract's lineless is the record's form, not this one.
  assertThrows(() => planStep(h, mv({ code: "flag", service: { from: null, to: "damaged" } })), CustodyChainError, "no shelf to take units from");
  assertThrows(() => planStep(h, mv({ code: "write_off", service: null })), CustodyChainError, "no shelf to take units from");
  // The contract refuses these outright.
  assertThrows(() => planStep(h, mv({ code: "adjustment_decrease" })), CustodyChainError, "has no shelf to use");
  assertThrows(() => planStep(h, mv({ code: "send_away", service: { from: null, to: "lost" } })), CustodyChainError, "has no shelf to use");
});

Deno.test("custody chain - on an uncounted product a step naming allocations or units is refused, and nothing bounds a step", () => {
  const h = uncountedHoldings();
  assertThrows(
    () => planStep(h, prep(1, { transition: "held_to_ended", allocations: [{ uid_location: SHELF, quantity: 1 }] })),
    CustodyChainError,
    "no location for its allocations",
  );
  assertThrows(
    () => planStep(h, prep(1, { transition: "held_to_ended", units: [7] })),
    CustodyChainError,
    "only a serialized product has them",
  );
  assertEquals(inServiceUnits(h), null);
  assertEquals(stepCapacity(h, prep(5)), null);
});
