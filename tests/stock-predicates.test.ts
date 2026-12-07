/**
 * The availability predicates (`utils/stock.ts`, custody unification W1 step
 * C7, ruling 232) equal TODAY's key sets on every stage. Since W2 C10 a stored
 * key IS its stage, so the W1 key map is gone and each literal is keyed by stage.
 *
 * Each predicate is pinned against a hand-written LITERAL of today's keys
 * (the oracle that outlives the code it replaced: `HELD_KEYS` filtered by
 * `ownsKey`, `SHELF_CLAIM_KEYS`, a subrent's `quantity − returned`, a buy's
 * `remainingToReceive`). The demand literal is also cross-checked against
 * today's live `ownsKey`, so a wrong literal cannot pass on its own.
 *
 * Then three sweeps run the switched functions against the old arithmetic,
 * and one runs the W2 bridge: since C14 supply is reduced from the inbound
 * booking ({@link supplyUnits}), and it equals the W1 line arithmetic (a
 * hand-written literal, below) on every cell the split does not touch.
 */
import { assertEquals } from "@std/assert";
import {
  CUSTODY_STAGES,
  type BookingBreakdown,
  type CustodyStage,
  type BookingLadderType,
  CUSTODY_LADDERS,
  BOOKING_TYPES,
  INBOUND_RECEIVED_KEYS,
  INBOUND_RETURNED_KEYS,
  type BookingTypeType,
  INITIATOR_STATUSES,
  KEPT_SEPARATE,
  ownsKey,
} from "../src/schemas/mod.ts";
import { fullBookingBreakdown } from "../src/utils/bookings.ts";
import { type InitiatorLineCustody, lineCustodyOfNet } from "../src/utils/journal.ts";
import {
  availabilityUnits,
  heldByBooking,
  ladderAvailabilityEffect,
  stageClaimsShelf,
  stageDemands,
  stageSupplies,
  supplyUnits,
  unitsClaimedOnShelves,
} from "../src/utils/stock.ts";
import type { StageCounts } from "../src/utils/custody-status.ts";

// ── Today's key sets, as literals ────────────────────────────────────

/**
 * `HELD_KEYS` (`reserved`, `prepped`, `out`) filtered by `ownsKey`, per outbound
 * type, plus the transit stages around them (W2 C10): on the chain and not
 * closed. A rental in collection is still out; a sale on its way back is the
 * customer's.
 */
const DEMAND_KEYS: Readonly<Record<typeof BOOKING_TYPES[number], readonly CustodyStage[]>> = {
  rental: ["committed", "transit_to_holder", "staged", "held", "transit_to_owner"],
  sale: ["committed", "transit_to_holder", "staged"],
};

/** `SHELF_CLAIM_KEYS`, type-blind, plus the transit stages between them (W2 C10). */
const SHELF_KEYS: readonly CustodyStage[] = ["committed", "transit_to_holder", "staged", "held", "transit_to_owner"];

/** The inbound keys that still supply: a Subrent's are all but `INBOUND_RETURNED_KEYS`, a Buy's all but `INBOUND_RECEIVED_KEYS`. */
/**
 * Ruling 293's W2 arm is folded in: a Subrent unit in `lost`, `cleaning` or
 * `maintenance` is still owed back and still supplies; a Buy unit there is
 * CFS's own stock and does not.
 */
const SUPPLY_KEYS: Readonly<Record<BookingTypeType, readonly CustodyStage[]>> = {
  // Ruling 293: every open out-of-service stage still supplies; `damaged` opened at W2 C10 step 5 (ruling 226).
  rental: ["quoted", "committed", "transit_to_holder", "staged", "held", "transit_to_owner", "lost", "damaged", "cleaning", "maintenance"],
  sale: ["quoted", "committed", "transit_to_holder"],
};

// ── The predicates, per cell ─────────────────────────────────────────

Deno.test("stageDemands: equals today's held keys per outbound type, on every stored key", () => {
  for (const type of BOOKING_TYPES) {
    for (const key of CUSTODY_STAGES) {
      const stage = key;
      assertEquals(stageDemands(type, stage), DEMAND_KEYS[type].includes(key), `${type} ${key} (${stage})`);
    }
  }
});

Deno.test("stageDemands: the literal agrees with today's live ownsKey over the held keys", () => {
  for (const type of BOOKING_TYPES) {
    const today = (["committed", "transit_to_holder", "staged", "held", "transit_to_owner"] as const).filter((k) => ownsKey(type, k));
    assertEquals([...today], [...DEMAND_KEYS[type]], type);
  }
});

Deno.test("stageClaimsShelf: equals today's shelf-claim keys, type-blind, on every stored key", () => {
  for (const type of BOOKING_TYPES) {
    for (const key of CUSTODY_STAGES) {
      const stage = key;
      assertEquals(stageClaimsShelf(stage), SHELF_KEYS.includes(key), `${type} ${key} (${stage})`);
    }
  }
});

Deno.test("stageSupplies: equals today's supply keys per inbound type, on every stored key", () => {
  for (const type of BOOKING_TYPES) {
    for (const key of CUSTODY_STAGES) {
      const stage = key;
      assertEquals(stageSupplies(type, stage), SUPPLY_KEYS[type].includes(key), `${type} ${key} (${stage})`);
    }
  }
});

Deno.test("stageSupplies: the literals are the complements of today's read-out key sets", () => {
  const not = (set: readonly string[]) => CUSTODY_STAGES.filter((k) => !set.includes(k));
  assertEquals([...SUPPLY_KEYS.rental], not(INBOUND_RETURNED_KEYS), "a Subrent supplies quantity − returned");
  assertEquals([...SUPPLY_KEYS.sale], not(INBOUND_RECEIVED_KEYS), "a Buy supplies quantity − received");
});

Deno.test("each line custody bucket is uniform under the supply predicate (what the W1 line arithmetic relied on)", () => {
  const received = new Set<string>(INBOUND_RECEIVED_KEYS);
  const returned = new Set<string>(INBOUND_RETURNED_KEYS);
  const buckets = {
    unreceived: CUSTODY_STAGES.filter((k) => !received.has(k)),
    kept: CUSTODY_STAGES.filter((k) => received.has(k) && !returned.has(k)),
    ended: CUSTODY_STAGES.filter((k) => returned.has(k)),
  };
  for (const type of BOOKING_TYPES) {
    for (const [name, keys] of Object.entries(buckets)) {
      const verdicts = new Set(keys.map((k) => stageSupplies(type, k)));
      assertEquals(verdicts.size, 1, `${type} ${name} mixes supplying and non-supplying stages`);
    }
  }
});

// ── The effect, from the table ───────────────────────────────────────

Deno.test("ladderAvailabilityEffect: demand outbound, supply inbound, and every creating status agrees", () => {
  const expected: Record<BookingLadderType, string> = { outbound: "demand", inbound: "supply" };
  for (const ladder of ["outbound", "inbound"] as const) {
    assertEquals(ladderAvailabilityEffect(ladder), expected[ladder]);
    for (const status of INITIATOR_STATUSES) {
      const creates = CUSTODY_LADDERS[ladder].initiator_statuses[status].creates;
      if (creates !== null) assertEquals(creates, expected[ladder], `${ladder} ${status}`);
    }
  }
});

Deno.test("demand SUM vs supply MIN is a declared difference, not a branch", () => {
  assertEquals(KEPT_SEPARATE.availability_sum_vs_min.kind, "business");
});

// ── The switched functions against the old arithmetic ────────────────

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomOutbound(rand: () => number): BookingBreakdown {
  const fill: Partial<Record<CustodyStage, number>> = {};
  for (const key of CUSTODY_STAGES) if (rand() < 0.5) fill[key] = Math.floor(rand() * 6);
  return fullBookingBreakdown(fill);
}

const sumKeys = (b: BookingBreakdown, keys: readonly CustodyStage[]) =>
  keys.reduce((n, k) => n + (b[k] ?? 0), 0);

Deno.test("heldByBooking and unitsClaimedOnShelves equal the old key sums over 20k random breakdowns", () => {
  const rand = mulberry32(2026_11_30);
  for (let i = 0; i < 20_000; i++) {
    const type = BOOKING_TYPES[Math.floor(rand() * BOOKING_TYPES.length)];
    const breakdown = randomOutbound(rand);
    assertEquals(heldByBooking({ type, breakdown }), sumKeys(breakdown, DEMAND_KEYS[type]), `${type} ${JSON.stringify(breakdown)}`);
    assertEquals(unitsClaimedOnShelves({ breakdown }), sumKeys(breakdown, SHELF_KEYS), JSON.stringify(breakdown));
  }
});

/**
 * The W1 line arithmetic, as a hand-written LITERAL of what the deleted
 * `supplyFromPurchase` computed (W2 C14, ruling 306): a Subrent supplied
 * `quantity − returned`, a Buy `quantity − received` (`remainingToReceive`),
 * never below 0. The oracle that outlives the function it pinned.
 */
function w1LineSupply(type: BookingTypeType, quantity: number, custody: InitiatorLineCustody): number {
  return Math.max(0, type === "rental" ? quantity - custody.returned : quantity - custody.received);
}

Deno.test("the W1 literal: quantity − returned (Subrent) and quantity − received (Buy), by hand", () => {
  assertEquals(w1LineSupply("rental", 10, { received: 6, returned: 2 }), 8);
  assertEquals(w1LineSupply("sale", 10, { received: 6, returned: 2 }), 4);
  assertEquals(w1LineSupply("rental", 3, { received: 3, returned: 3 }), 0);
  assertEquals(w1LineSupply("sale", 3, { received: 3, returned: 0 }), 0);
});

Deno.test("the W2 bridge: supplyUnits over a booking equals the W1 line arithmetic on every cell the split does not touch", () => {
  // The split (W2 C14) moves exactly two kinds of cell, both swept AWAY from here
  // and pinned by hand below: a line quantity that is not the booking's physical
  // count (a kept or lowered booking, ruling 232), and plan units at `quoted`,
  // which a `quoted` purchase never supplied (W1 read `active` purchases only).
  const rand = mulberry32(232_2026);
  let checked = 0;
  for (let i = 0; i < 20_000; i++) {
    const type = BOOKING_TYPES[Math.floor(rand() * BOOKING_TYPES.length)];
    const net: Partial<Record<CustodyStage, number>> = {};
    for (const key of CUSTODY_STAGES) if (key !== "quoted" && rand() < 0.5) net[key] = Math.floor(rand() * 5);
    const quantity = CUSTODY_STAGES.reduce((n, k) => n + (net[k] ?? 0), 0);
    if (quantity === 0) continue;
    const viaBooking = supplyUnits({ type, breakdown: fullBookingBreakdown(net), quantity_ordered: quantity });
    assertEquals(viaBooking, w1LineSupply(type, quantity, lineCustodyOfNet("inbound", net)), `${type} ${JSON.stringify(net)}`);
    // And the one reducer's inbound arm agrees wherever no unit sits at `quoted`.
    assertEquals(availabilityUnits("inbound", type, net satisfies StageCounts), viaBooking, `${type} ${JSON.stringify(net)}`);
    checked++;
  }
  assertEquals(checked > 19_000, true, `the sweep reached ${checked} cells`);
});

/** A booking whose purchase orders exactly the units it holds: the ruling 346 ceiling binds nothing. */
const supplied = (type: BookingTypeType, stages: Partial<Record<CustodyStage, number>>): number =>
  supplyUnits({
    type,
    breakdown: fullBookingBreakdown(stages),
    quantity_ordered: Object.values(stages).reduce((n, q) => n + q, 0),
  });

Deno.test("the split, by hand: a quoted purchase's plan supplies nothing; an Ordered one's does", () => {
  // `CUSTODY_LADDERS.inbound.initiator_statuses.quoted.creates` is null.
  assertEquals(CUSTODY_LADDERS.inbound.initiator_statuses.quoted.creates, null);
  assertEquals(supplied("rental", { quoted: 4 }), 0);
  assertEquals(supplied("sale", { quoted: 4 }), 0);
  assertEquals(supplied("rental", { committed: 4 }), 4);
  assertEquals(supplied("sale", { committed: 4 }), 4);
});

Deno.test("ruling 232, by hand: a kept subrent lowered below received, some sent back, still supplies its held units", () => {
  // Ordered 5, received 5, the line then lowered to 2 (the booking keeps the
  // custody), and 1 sent back: 4 held. W1 read the LINE: max(0, 2 − 1) = 1.
  // The booking reads custody: the 4 held units are still in CFS's hands, still owed back.
  const kept = fullBookingBreakdown({ held: 4, ended: 1 });
  assertEquals(w1LineSupply("rental", 2, { received: 5, returned: 1 }), 1, "the W1 line under-counted");
  assertEquals(supplyUnits({ type: "rental", breakdown: kept, quantity_ordered: 2 }), 4);
  // A unit open in `lost` or `cleaning` still supplies (ruling 293); a settled one does not.
  assertEquals(supplied("rental", { held: 2, lost: 1, cleaning: 1, lost_unrecovered: 3 }), 4);
  // A Buy's received units are owned and supply nothing, however the line was edited.
  assertEquals(supplied("sale", { held: 4, committed: 2 }), 2);
});

Deno.test("availabilityUnits' outbound arm IS heldByBooking", () => {
  const rand = mulberry32(219_2026);
  for (let i = 0; i < 2_000; i++) {
    const type = BOOKING_TYPES[Math.floor(rand() * BOOKING_TYPES.length)];
    const breakdown = randomOutbound(rand);
    assertEquals(availabilityUnits("outbound", type, breakdown), heldByBooking({ type, breakdown }));
  }
});

Deno.test("ruling 346: unreceived units supply only up to what the purchase still orders", () => {
  const units = (type: BookingTypeType, stages: Partial<Record<CustodyStage, number>>, quantity_ordered: number) =>
    supplyUnits({ type, breakdown: fullBookingBreakdown(stages), quantity_ordered });
  // Buy 10, receive 8, cut to 6: the receipt row stays 10, so 2 stay `committed` and neither is coming.
  assertEquals(units("sale", { committed: 2, staged: 3, held: 5 }, 10), 2, "before the cut, both were coming");
  assertEquals(units("sale", { committed: 2, staged: 3, held: 5 }, 6), 0);
  // The same on a Subrent: its 8 received units still supply, the 2 not coming do not.
  assertEquals(units("rental", { committed: 2, staged: 3, held: 5 }, 6), 8);
  // Cut to what is partly still coming: 10 ordered, 3 received, cut to 6 leaves 3 of the 7 coming.
  assertEquals(units("sale", { committed: 7, held: 3 }, 6), 3);
  assertEquals(units("rental", { committed: 7, held: 3 }, 6), 6);
  // A unit in transit is as unreceived as a planned one.
  assertEquals(units("sale", { committed: 4, transit_to_holder: 3, held: 3 }, 6), 3);
  // A unit received and then sent back was still received: it does not make room for one not coming.
  assertEquals(units("rental", { committed: 2, ended: 8 }, 6), 0);
  // The line removed outright (a kept booking): nothing more is coming.
  assertEquals(units("sale", { committed: 2, held: 8 }, 0), 0);
  assertEquals(units("rental", { committed: 2, held: 8 }, 0), 8);
});
