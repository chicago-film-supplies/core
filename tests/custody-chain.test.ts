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

Deno.test("custody chain - a prep draws its plan entries first, preps in place when asked, and at a named shelf in place", () => {
  const h = holdings({ shelf: { quantity: 5 }, shelf2: { quantity: 5 } }, {}, { plans: [{ uid_booking: ORDER_B, uid_location: SHELF2, quantity: 2 }] });
  assertEquals(planStep(h, prep(3)).steps.map(brief)[0].lines, [line(3, at(SHELF2), at(STAGE))]);
  assertEquals(planStep(h, prep(3, { in_place: true })).steps.map(brief)[0].lines, [line(3, at(SHELF2), at(SHELF2))]);
  assertEquals(planStep(h, prep(2, { uid_location: SHELF })).steps.map(brief)[0].lines, [line(2, at(SHELF), at(SHELF))]);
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

Deno.test("custody chain - a check-out takes the row's own claims (shelf before staging), then its other rows', then another order's", () => {
  const h = holdings(
    { shelf: { quantity: 5 }, stage: { quantity: 3 } },
    { outbound: [claim(ORDER_B, ROW, STAGE, 2), claim(ORDER_B, ROW, SHELF, 1), claim(ORDER_B, ROW2, STAGE, 1), claim(OTHER_B, ROW, SHELF, 1)] },
  );
  const plan = planStep(h, prep(5, { transition: "staged_to_held" }));
  assertEquals(plan.shortage, 0);
  const atBooking = { collection: "bookings" as const, uid: ORDER_B };
  assertEquals(plan.steps.map(brief), [
    { code: "unprep", uid_booking: OTHER_B, quantity: 1, lines: [line(1, at(SHELF), at(SHELF))], release: true },
    {
      code: "check_out",
      uid_booking: ORDER_B,
      quantity: 5,
      lines: [line(2, at(SHELF), atBooking), line(3, at(STAGE), atBooking)],
      release: false,
    },
  ]);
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
