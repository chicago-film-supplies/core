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
  buildHoldings,
  CustodyChainError,
  type CustodyChainStep,
  type CustodyStepRequest,
  freeAt,
  type Holdings,
  type HoldingsInput,
  planStep,
  releaseTransitionFor,
  releaseMovement,
  stepCapacity,
} from "../src/utils/custody-chain.ts";
import { freeBreakdown } from "../src/utils/allocation.ts";
import { planDecreaseUnpreps, type StagedClaim } from "../src/utils/journal.ts";
import { type InventoryLedger, InventoryLedgerSchema, type MovementLineType } from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { bookingId, fid, legUid } from "./helpers/ids.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

// ── Fixtures ────────────────────────────────────────────────────────

const PRODUCT = fid("cord");
const LEG = legUid("leg1");
const ORDER_B = bookingId(fid("order1"), PRODUCT, LEG);
const OTHER_B = bookingId(fid("order2"), PRODUCT, LEG);
const PURCHASE_B = bookingId(fid("purchase1"), PRODUCT, LEG);
const ROW = [LEG, PRODUCT];
const ROW2 = [LEG, fid("group2"), PRODUCT];

const STORE = fid("store1");
const SHELF = fid("shelf1"); // the product's default storage location
const SHELF2 = fid("shelf2");
const STAGE = fid("stagingback"); // the store's default staging location

interface LocSpec {
  quantity: number;
  oos?: number;
}

/** A counted, seeded ledger: Shelf 1 (default), Shelf 2, Staging; `quantity_staged` from the claims. */
function ledgerOf(spec: { shelf?: LocSpec; shelf2?: LocSpec; stage?: LocSpec }, claims: readonly StagedClaim[]): InventoryLedger {
  const staged = (uid: string) => claims.filter((c) => c.uid_location === uid).reduce((n, c) => n + c.quantity, 0);
  const row = (uid: string, name: string, s: LocSpec | undefined, role: "storage" | "staging", isDefault: boolean) => ({
    uid_location: uid,
    name,
    default: isDefault,
    max: null,
    quantity: s?.quantity ?? 0,
    quantity_out_of_service: s?.oos ?? 0,
    quantity_staged: staged(uid),
    role,
  });
  const locations = [
    row(SHELF, "Shelf 1", spec.shelf, "storage", true),
    row(SHELF2, "Shelf 2", spec.shelf2, "storage", false),
    row(STAGE, "Staging - Back", spec.stage, "staging", false),
  ];
  const total = locations.reduce((n, l) => n + l.quantity, 0);
  const oos = locations.reduce((n, l) => n + l.quantity_out_of_service, 0);
  return getTestDoc(InventoryLedgerSchema, {
    uid: PRODUCT,
    uid_product: PRODUCT,
    quantity_held: total,
    quantity_in_service: total - oos,
    quantity_out_of_service: oos,
    store_breakdown: [{ uid_store: STORE, name: "Main", default: true, crms_stock_level_id: null, quantity: total, locations }],
  }, { now: mockTimestamp });
}

const claim = (uid_booking: string, path: string[], uid_location: string, quantity: number): StagedClaim => ({
  uid_booking,
  path_source_item: path,
  uid_location,
  quantity,
});

function holdings(
  spec: Parameters<typeof ledgerOf>[0],
  claims: { outbound?: StagedClaim[]; inbound?: StagedClaim[] } = {},
  over: Partial<HoldingsInput> = {},
): Holdings {
  const outbound = claims.outbound ?? [];
  const inbound = claims.inbound ?? [];
  const h = buildHoldings({
    ledger: ledgerOf(spec, [...outbound, ...inbound]),
    claims: [...outbound.map((c) => ({ ...c, ladder: "outbound" as const })), ...inbound.map((c) => ({ ...c, ladder: "inbound" as const }))],
    arrival: { [STORE]: STAGE },
    ...over,
  });
  assert(h !== null);
  return h;
}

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
