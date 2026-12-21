/**
 * The free count (shelf-free-count, `api-cloudrun/.claude/plans/shelf-free-count.md`):
 * free at a location = `quantity − quantity_out_of_service − quantity_staged`.
 *
 * The fold is checked against the CLAIMS fold, never against a restatement of
 * its own rule: per location, the `quantity_staged` that `applyMovementToLedger`
 * leaves must equal Σ `stagedClaims("outbound", …)` there. The two are written
 * independently (one reads line endpoints and custody, the other draws per row),
 * so agreement is evidence; and the oracle is shown to bite when the demand
 * selector is dropped.
 *
 * Every movement here is built by `getTestDoc(MovementSchema, …)`, so a fixture
 * the movement contract would refuse fails at construction rather than testing
 * a movement no writer could store.
 */
import { assert, assertEquals, assertNotEquals } from "@std/assert";
import {
  applyMovementToLedger,
  movementId,
  negateLines,
  shelfFree,
  shelfFreeAsOf,
  shelfFreeDelta,
} from "../src/utils/movements.ts";
import {
  firstShelfShortfall,
  planDecreaseUnpreps,
  shelfFreeLowSince,
  type StagedClaim,
  stagedClaims,
} from "../src/utils/journal.ts";
import { freeBreakdown } from "../src/utils/allocation.ts";
import { bookingEndFor } from "../src/utils/bookings.ts";
import {
  type BookingLadderType,
  type InventoryLedger,
  InventoryLedgerSchema,
  MOVEMENT_KINDS,
  type Movement,
  type MovementCustodyType,
  type MovementKindCode,
  type MovementLineType,
  movementMoneyFacts,
  MovementSchema,
  StoreBreakdownLocationSchema,
} from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { bookingId, fid, legUid } from "./helpers/ids.ts";
import { mockTimestamp, tsAt } from "./helpers/timestamp.ts";

// ── Fixtures ────────────────────────────────────────────────────────

const PRODUCT = fid("cord");
const LEG = legUid("leg1");
const B = bookingId(fid("order1"), PRODUCT, LEG);
const B2 = bookingId(fid("order2"), PRODUCT, LEG);
const PURCHASE_B = bookingId(fid("purchase1"), PRODUCT, LEG);
const ROW = [LEG, PRODUCT];
const ROW2 = [LEG, fid("group2"), PRODUCT];

const STORE = fid("store1");
const SHELF = fid("shelf1");
const SHELF2 = fid("shelf2");
const STAGE = fid("stagingback");

const placements = new Map([
  [SHELF, { uid_store: STORE, store_name: "Main", store_default: true, name: "Shelf 1", default: true, max: null, role: "storage" as const }],
  [SHELF2, { uid_store: STORE, store_name: "Main", store_default: true, name: "Shelf 2", default: false, max: null, role: "storage" as const }],
  [STAGE, { uid_store: STORE, store_name: "Main", store_default: true, name: "Staging - Back", default: false, max: null, role: "staging" as const }],
]);

const loc = (uid: string) => ({ collection: "locations" as const, uid });
const atBooking = (uid: string) => ({ collection: "bookings" as const, uid });
const line = (quantity: number, from: MovementLineType["location"]["from"], to: MovementLineType["location"]["to"]): MovementLineType => ({
  quantity,
  location: { from, to },
});

let seq = 0;
const T0 = Date.parse("2026-12-01T12:00:00.000Z");

/**
 * One stored movement of `code`, numbered and recorded in call order (after
 * `REBUILD_AT_MS`, so replay order is record order). Built by `getTestDoc`, so
 * it parses or throws.
 */
function mv(
  code: MovementKindCode,
  over: {
    custody: MovementCustodyType | null;
    lines: MovementLineType[];
    booking?: string | null;
    ladder?: BookingLadderType;
    path?: string[];
    reverses?: string;
    date?: string;
    /** Whatever else the movement's contract demands (a receipt's cost and purchase). */
    extra?: Partial<Movement>;
  },
): Movement {
  seq += 1;
  const booking = over.booking === undefined ? B : over.booking;
  const iso = over.date ?? new Date(T0 + seq * 1000).toISOString();
  const quantity = over.lines.reduce((n, l) => n + l.quantity, 0);
  const type = MOVEMENT_KINDS[code].type;
  return getTestDoc(MovementSchema, {
    uid: movementId(`00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`, code, booking ?? PRODUCT),
    type,
    number: seq,
    uid_product: PRODUCT,
    quantity,
    lines: over.lines,
    custody: over.custody,
    uid_booking: booking,
    ladder: booking === null ? null : over.ladder ?? "outbound",
    ...(booking === null ? {} : { path_source_item: over.path ?? ROW }),
    reverses: over.reverses ?? null,
    date: iso,
    ...movementMoneyFacts(code, "rental", []),
    created_at: tsAt(iso),
    // An inbound movement names the one purchase its booking belongs to.
    ...(over.ladder === "inbound" ? { sources: [{ collection: "purchases" as const, uid: fid("purchase1"), label: "PO-1" }] } : {}),
    ...over.extra,
  }, { now: tsAt(iso) });
}

/** The movement that reverses `m`: lines and custody end for end. */
function reversalOf(m: Movement, code: MovementKindCode): Movement {
  return mv(code, {
    custody: m.custody === null ? null : { from: m.custody.to, to: m.custody.from },
    lines: negateLines(m.lines),
    booking: m.uid_booking,
    path: m.path_source_item ?? undefined,
    reverses: m.uid,
  });
}

/** 10 units on Shelf 1, nothing prepped, and every location tracking prepped units. */
function trackedLedger(): InventoryLedger {
  return getTestDoc(InventoryLedgerSchema, {
    uid: PRODUCT,
    uid_product: PRODUCT,
    quantity_held: 10,
    quantity_in_service: 10,
    store_breakdown: [{
      uid_store: STORE,
      name: "Main",
      default: true,
      crms_stock_level_id: null,
      quantity: 10,
      locations: [
        { uid_location: SHELF, name: "Shelf 1", default: true, max: null, quantity: 10, quantity_staged: 0, role: "storage" },
        { uid_location: STAGE, name: "Staging - Back", default: false, max: null, quantity: 0, quantity_staged: 0, role: "staging" },
      ],
    }],
  }, { now: mockTimestamp });
}

function preppedAt(ledger: InventoryLedger): Map<string, number> {
  const out = new Map<string, number>();
  for (const s of ledger.store_breakdown) for (const l of s.locations) if (l.quantity_staged) out.set(l.uid_location, l.quantity_staged);
  return out;
}

function claimsAt(claims: readonly StagedClaim[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const c of claims) out.set(c.uid_location, (out.get(c.uid_location) ?? 0) + c.quantity);
  return out;
}

// ── The fold vs the claims (D4's oracle) ────────────────────────────

Deno.test("the folded quantity_staged equals Σ staged claims on BOTH ladders per location, step by step, and shelfFreeDelta is the fold's change to shelfFree", () => {
  const inPlace = mv("prep", { custody: { from: "committed", to: "staged" }, lines: [line(2, loc(SHELF), loc(SHELF))] });
  const journal: Movement[] = [
    // a prep into staging
    mv("prep", { custody: { from: "committed", to: "staged" }, lines: [line(3, loc(SHELF), loc(STAGE))] }),
    // an in-place L → L prep at a storage shelf
    inPlace,
    // another booking preps in place on the same shelf
    mv("prep", { custody: { from: "committed", to: "staged" }, lines: [line(1, loc(SHELF), loc(SHELF))], booking: B2, path: ROW2 }),
    // a reversal of the in-place prep
    reversalOf(inPlace, "prep"),
    // a check-out of RESERVED units off a shelf: prepped does not move
    mv("check_out", { custody: { from: "committed", to: "held" }, lines: [line(1, loc(SHELF), atBooking(B))] }),
    // a check-out of PREPPED units off staging
    mv("check_out", { custody: { from: "staged", to: "held" }, lines: [line(1, loc(STAGE), atBooking(B))] }),
    // its undo onto a storage shelf (F7)
    mv("check_out_undo", { custody: { from: "held", to: "staged" }, lines: [line(1, atBooking(B), loc(SHELF2))] }),
    // an unprep back to a shelf
    mv("unprep", { custody: { from: "staged", to: "committed" }, lines: [line(1, loc(STAGE), loc(SHELF))] }),
    // a restage from a storage shelf to staging (S1)
    mv("transfer", { custody: null, lines: [line(1, loc(SHELF2), loc(STAGE))] }),
    // the inbound ladder: a receipt into staging, its put-away and the undo — staged on
    // the inbound ladder, so not free until put away (R1b)
    mv("purchase", {
      custody: { from: "committed", to: "staged" },
      lines: [line(2, null, loc(STAGE))],
      booking: PURCHASE_B,
      ladder: "inbound",
      extra: {
        cost: { amount_cents: 200, unit_cost: 1, unit_costs_cents: [100, 100] },
      },
    }),
    mv("put_away", { custody: { from: "staged", to: "held" }, lines: [line(2, loc(STAGE), loc(SHELF))], booking: PURCHASE_B, ladder: "inbound" }),
    mv("put_away_undo", { custody: { from: "held", to: "staged" }, lines: [line(2, loc(SHELF), loc(STAGE))], booking: PURCHASE_B, ladder: "inbound" }),
  ];

  let ledger = trackedLedger();
  for (let i = 0; i < journal.length; i++) {
    const m = journal[i];
    const before = shelfFree(ledger)!;
    ledger = applyMovementToLedger(ledger, m, placements, mockTimestamp).ledger;
    assertEquals(InventoryLedgerSchema.safeParse(ledger).success, true, `step ${i} (${m.type}) leaves a valid ledger`);
    assertEquals(shelfFree(ledger)! - before, shelfFreeDelta(m), `step ${i} (${m.type}): shelfFreeDelta`);
    const out = stagedClaims("outbound", journal.slice(0, i + 1));
    const inb = stagedClaims("inbound", journal.slice(0, i + 1));
    assertEquals([...out.clamped, ...inb.clamped], [], `step ${i}: no claim was drawn past`);
    assertEquals(preppedAt(ledger), claimsAt([...out.claims, ...inb.claims]), `step ${i} (${m.type}): staged vs claims`);
  }
  // The journal reached every shape it names, and ended with staged units on two roles.
  const final = preppedAt(ledger);
  assertEquals(final.get(STAGE), 4, "3 into staging, 1 checked out, 1 unprepped, 1 restaged in; 2 received, put away and back");
  assertEquals(final.get(SHELF), 1, "B2's in-place prep; B's was reversed");
  assertEquals(final.get(SHELF2), undefined, "the check-out undo landed there, then was restaged to staging");

  // 🔴 The oracle bites: counting only the DEMAND ladder's claims (the
  // retired `prepped_is_demand_only` reading) disagrees with the fold, because
  // the receipt's 2 units sit at staging as an inbound claim (R1b).
  const inbound = stagedClaims("inbound", journal).claims;
  assertEquals(claimsAt(inbound).get(STAGE), 2);
  const demandOnly = claimsAt(stagedClaims("outbound", journal).claims);
  assertNotEquals(final, demandOnly);
});

Deno.test("R1b: a received unit is not free until it is put away, even when it lands on a storage shelf", () => {
  const receipt = mv("purchase", {
    custody: { from: "committed", to: "staged" },
    lines: [line(2, null, loc(SHELF))],
    booking: PURCHASE_B,
    ladder: "inbound",
    extra: { cost: { amount_cents: 200, unit_cost: 1, unit_costs_cents: [100, 100] } },
  });
  // A put-away of a claim already on a shelf writes an in-place line (S2 makes it a no-op at the writer).
  const putAway = mv("put_away", {
    custody: { from: "staged", to: "held" },
    lines: [line(2, loc(SHELF), loc(SHELF))],
    booking: PURCHASE_B,
    ladder: "inbound",
  });
  let ledger = trackedLedger();
  const free0 = shelfFree(ledger)!;
  assertEquals(shelfFreeDelta(receipt), 0, "a receipt adds units that are not free");
  ledger = applyMovementToLedger(ledger, receipt, placements, mockTimestamp).ledger;
  assertEquals(shelfFree(ledger), free0, "received units on a shelf are staged, not free");
  assertEquals(preppedAt(ledger).get(SHELF), 2);
  assertEquals(shelfFreeDelta(putAway), 2, "the put-away frees them");
  ledger = applyMovementToLedger(ledger, putAway, placements, mockTimestamp).ledger;
  assertEquals(shelfFree(ledger), free0 + 2);
  assertEquals(preppedAt(ledger).get(SHELF), undefined);
});

Deno.test("the fold: a new location is stamped quantity_staged 0, then folded", () => {
  const prep = mv("prep", { custody: { from: "committed", to: "staged" }, lines: [line(2, loc(SHELF), loc(SHELF2))] });
  const prepped = applyMovementToLedger(trackedLedger(), prep, placements, mockTimestamp).ledger;
  assertEquals(preppedAt(prepped).get(SHELF2), 2);

  const move = mv("transfer", { custody: null, lines: [line(2, loc(SHELF), loc(SHELF2))], booking: null });
  const moved = applyMovementToLedger(trackedLedger(), move, placements, mockTimestamp).ledger;
  const created = moved.store_breakdown.flatMap((s) => s.locations).find((l) => l.uid_location === SHELF2);
  assertEquals(created?.quantity_staged, 0, "units nobody staged leave the count stated, at 0");
});

Deno.test("StoreBreakdownLocationSchema: quantity_staged is required, a non-negative integer", () => {
  const base = trackedLedger().store_breakdown[0].locations[0];
  assertEquals(StoreBreakdownLocationSchema.safeParse(base).success, true);
  const { quantity_staged: _dropped, ...without } = base;
  for (const bad of [without, { ...base, quantity_staged: -1 }, { ...base, quantity_staged: 1.5 }, { ...base, quantity_staged: null }]) {
    const r = StoreBreakdownLocationSchema.safeParse(bad);
    assertEquals(r.error?.issues.map((i) => i.path), [["quantity_staged"]]);
  }
});

Deno.test("shelfFree: quantity less out of service less prepped, at every role; null when uncounted", () => {
  const ledger = trackedLedger();
  ledger.store_breakdown[0].locations[0] = { ...ledger.store_breakdown[0].locations[0], quantity_out_of_service: 2, quantity_staged: 3 };
  ledger.store_breakdown[0].locations[1] = { ...ledger.store_breakdown[0].locations[1], quantity: 4, quantity_staged: 4 };
  assertEquals(shelfFree(ledger), 10 - 2 - 3 + 0);
  assertEquals(shelfFree({ quantity_held: null, store_breakdown: [] }), null);
  assertEquals(shelfFree({ quantity_held: 0, store_breakdown: [] }), 0, "counted with no shelves: none free, not unknown");
});

// ── The history walk ────────────────────────────────────────────────

const day = (d: number) => new Date(Date.parse(`2026-11-${String(d).padStart(2, "0")}T12:00:00.000-06:00`)).toISOString();
const takeAt = (date: string, q: number) =>
  mv("check_out", { custody: { from: "committed", to: "held" }, lines: [line(q, loc(SHELF), atBooking(B2))], booking: B2, path: ROW2, date });

Deno.test("shelfFreeAsOf: backdating before a prep raises free by the prepped quantity; a later count close is null", () => {
  const prep = mv("prep", { custody: { from: "committed", to: "staged" }, lines: [line(3, loc(SHELF), loc(SHELF))], date: day(10) });
  const ledger = applyMovementToLedger(trackedLedger(), prep, placements, mockTimestamp).ledger;
  assertEquals(shelfFree(ledger), 7);
  assertEquals(shelfFreeAsOf(ledger, [prep], day(9)), 10);
  assertEquals(shelfFreeAsOf(ledger, [prep], day(10)), 7, "the prep's own instant counts it");
  const close = mv("count_close", { custody: null, lines: [], booking: null, date: day(11) });
  assertEquals(shelfFreeAsOf(ledger, [prep, close], day(9)), null);
});

Deno.test("shelfFreeLowSince agrees with firstShelfShortfall: taking `low` at D is never short, and `low + 1` is", () => {
  // Today 5 free. Recorded after day 1: a check-in on day 3, a prep of 4 on day 5, a check-out on day 7, an unprep on day 8.
  const later = [
    mv("check_in", { custody: { from: "held", to: "ended" }, lines: [line(2, atBooking(B), loc(SHELF))], date: day(3) }),
    mv("prep", { custody: { from: "committed", to: "staged" }, lines: [line(4, loc(SHELF), loc(SHELF))], booking: B2, path: ROW2, date: day(5) }),
    mv("check_out", { custody: { from: "committed", to: "held" }, lines: [line(3, loc(SHELF), atBooking(B))], date: day(7) }),
    mv("unprep", { custody: { from: "staged", to: "committed" }, lines: [line(1, loc(SHELF), loc(SHELF))], booking: B2, path: ROW2, date: day(8) }),
  ];
  const free = 5;
  let reached = 0;
  for (const d of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
    const low = shelfFreeLowSince({ free, later, since: day(d) });
    assert(low !== null, `day ${d}`);
    if (low.low < 0) continue;
    reached += 1;
    assertEquals(firstShelfShortfall(free, later, [takeAt(day(d), low.low)]), null, `day ${d}: taking ${low.low}`);
    assert(firstShelfShortfall(free, later, [takeAt(day(d), low.low + 1)]) !== null, `day ${d}: taking ${low.low + 1}`);
  }
  assert(reached >= 5, `the walk judged only ${reached} days`);
  // After each instant: day 8 → 5, day 7 → 4, day 5 → 7, day 3 → 11, and 9 before it. The low from day 1 is 4, on day 7.
  const fromDay1 = shelfFreeLowSince({ free, later, since: day(1) })!;
  assertEquals(fromDay1.low, 4);
  assertEquals(Date.parse(fromDay1.as_of), Date.parse(day(7)));
  assertEquals(shelfFreeLowSince({ free: null, later, since: day(1) }), null);
});

// ── The decrease planner (R5 + R8 + E2) ─────────────────────────────

const claim = (uid_booking: string, path: string[], uid_location: string, quantity: number): StagedClaim => ({
  uid_booking,
  path_source_item: path,
  uid_location,
  quantity,
});

Deno.test("planDecreaseUnpreps: within free un-preps nothing; past free un-preps exactly the excess, and free ends at 0", () => {
  const claims = [claim(B2, ROW2, SHELF, 3), claim(B, ROW, SHELF, 2), claim(B, ROW, STAGE, 5)];
  assertEquals(planDecreaseUnpreps({ quantity: 4, free: 4, claims, uid_location: SHELF }), { unpreps: [], elsewhere: 0, beyond: 0 });

  const plan = planDecreaseUnpreps({ quantity: 6, free: 4, claims, uid_location: SHELF });
  const unprepped = plan.unpreps.reduce((n, u) => n + u.quantity, 0);
  assertEquals(unprepped, 2, "only the excess over free");
  assertEquals(4 + unprepped - 6, 0, "free after the decrease and its un-preps is 0");
  assert(plan.unpreps.every((u) => u.uid_location === SHELF), "never a claim at another location");
  assertEquals(plan.beyond, 0);
});

Deno.test("planDecreaseUnpreps: the acting row first, then ascending key; the acting booking's own claims are never `elsewhere`", () => {
  const claims = [claim(B2, ROW2, SHELF, 3), claim(B, ROW2, SHELF, 1), claim(B, ROW, SHELF, 2)];
  const acting = { uid_booking: B, path_source_item: ROW };
  const plan = planDecreaseUnpreps({ quantity: 5, free: 0, claims, uid_location: SHELF, acting });
  assertEquals(plan.unpreps.map((u) => [u.uid_booking, u.path_source_item.join("/"), u.quantity, u.own]), [
    [B, ROW.join("/"), 2, true],
    ...[[B, ROW2.join("/"), 1, true], [B2, ROW2.join("/"), 2, false]].sort((a, b) =>
      `${a[0]}|${a[1]}` < `${b[0]}|${b[1]}` ? -1 : 1
    ),
  ]);
  assertEquals(plan.elsewhere, 2);
  // More than free and every claim: reported, never invented.
  assertEquals(planDecreaseUnpreps({ quantity: 9, free: 1, claims, uid_location: SHELF }).beyond, 2);
});

// ── The allocator base ──────────────────────────────────────────────

Deno.test("freeBreakdown takes out flagged and prepped units, re-sums each store, and treats an absent count as nothing known", () => {
  const ledger = trackedLedger();
  ledger.store_breakdown[0].locations[0] = { ...ledger.store_breakdown[0].locations[0], quantity_out_of_service: 1, quantity_staged: 6 };
  const free = freeBreakdown(ledger.store_breakdown);
  assertEquals(free[0].locations.map((l) => l.quantity), [3, 0]);
  assertEquals(free[0].quantity, 3);
  assertEquals(ledger.store_breakdown[0].locations[0].quantity, 10, "the input is not mutated");
});

// ── bookingEndFor (F5) ──────────────────────────────────────────────

Deno.test("bookingEndFor: rental and service end at collection_end, else collection_start; a sale never ends", () => {
  const both = { collection_start: "2026-12-01T09:00:00.000-06:00", collection_end: "2026-12-02T17:00:00.000-06:00" };
  const startOnly = { collection_start: "2026-12-01T09:00:00.000-06:00", collection_end: null };
  for (const type of ["rental", "service"]) {
    assertEquals(bookingEndFor(type, both), both.collection_end, type);
    assertEquals(bookingEndFor(type, startOnly), startOnly.collection_start, type);
  }
  assertEquals(bookingEndFor("sale", both), null);
});
