/**
 * The availability predicates (`utils/stock.ts`, custody unification W1 step
 * C7, ruling 232) equal TODAY's key sets on every reachable cell, through
 * `CUSTODY_LADDERS`' old→new key map.
 *
 * Each predicate is pinned against a hand-written LITERAL of today's keys
 * (the oracle that outlives the code it replaced: `HELD_KEYS` filtered by
 * `ownsKey`, `SHELF_CLAIM_KEYS`, a subrent's `quantity − returned`, a buy's
 * `remainingToReceive`). The demand literal is also cross-checked against
 * today's live `ownsKey`, so a wrong literal cannot pass on its own.
 *
 * Then three sweeps run the switched functions against the old arithmetic,
 * and one runs the W2 bridge: the one reducer's inbound arm over a booking
 * equals `supplyFromPurchase` over the line that booking stands for.
 */
import { assert, assertEquals } from "@std/assert";
import {
  BOOKING_BREAKDOWN_KEYS,
  type BookingBreakdown,
  type BookingBreakdownKeyType,
  type BookingLadderType,
  CUSTODY_LADDERS,
  CUSTODY_STAGES,
  type CustodyStage,
  INBOUND_BOOKING_TYPES,
  INBOUND_BREAKDOWN_KEYS,
  INBOUND_RECEIVED_KEYS,
  INBOUND_RETURNED_KEYS,
  type InboundBreakdownKeyType,
  type InboundLineType,
  INITIATOR_STATUSES,
  KEPT_SEPARATE,
  ownsKey,
} from "../src/schemas/mod.ts";
import { COMPONENT_TYPES } from "../src/schemas/common.ts";
import { fullBookingBreakdown } from "../src/utils/bookings.ts";
import { type InitiatorLineCustody, lineCustodyOfNet } from "../src/utils/journal.ts";
import {
  availabilityUnits,
  heldByBooking,
  ladderAvailabilityEffect,
  stageClaimsShelf,
  stageDemands,
  stageSupplies,
  type StockPurchaseSource,
  supplyFromPurchase,
  unitsClaimedOnShelves,
} from "../src/utils/stock.ts";
import type { StageCounts } from "../src/utils/custody-status.ts";

// ── Today's key sets, as literals ────────────────────────────────────

/** `HELD_KEYS` (`reserved`, `prepped`, `out`) filtered by `ownsKey`, per outbound type. */
const DEMAND_KEYS: Readonly<Record<typeof COMPONENT_TYPES[number], readonly BookingBreakdownKeyType[]>> = {
  rental: ["reserved", "prepped", "out"],
  sale: ["reserved", "prepped"],
  service: ["reserved", "prepped"],
  surcharge: ["reserved", "prepped"],
};

/** `SHELF_CLAIM_KEYS`, type-blind. */
const SHELF_KEYS: readonly BookingBreakdownKeyType[] = ["reserved", "prepped", "out"];

/** The inbound keys that still supply: a Subrent's are all but `INBOUND_RETURNED_KEYS`, a Buy's all but `INBOUND_RECEIVED_KEYS`. */
const SUPPLY_KEYS: Readonly<Record<InboundLineType, readonly InboundBreakdownKeyType[]>> = {
  rental: ["quoted", "ordered", "transit_inbound", "received", "stocked", "transit_outbound"],
  sale: ["quoted", "ordered", "transit_inbound"],
};

/**
 * Ruling 293's W2 arm: the inbound stages no stored key reaches today. A
 * Subrent unit in cleaning, maintenance or open `lost` still supplies; a Buy
 * unit there is CFS's own stock and does not. (Open `damaged` joins when
 * ruling 226 splits it at W2.)
 */
const W2_SUPPLY_ARM: Readonly<Record<InboundLineType, Readonly<Partial<Record<CustodyStage, boolean>>>>> = {
  rental: { lost: true, cleaning: true, maintenance: true },
  sale: { lost: false, cleaning: false, maintenance: false },
};

function inboundStagesReached(): Set<CustodyStage> {
  const reached = new Set<CustodyStage>();
  for (const type of INBOUND_BOOKING_TYPES) {
    for (const key of INBOUND_BREAKDOWN_KEYS) reached.add(CUSTODY_LADDERS.inbound.key_map[type][key]);
  }
  return reached;
}

// ── The predicates, per cell ─────────────────────────────────────────

Deno.test("stageDemands: equals today's held keys per outbound type, on every stored key", () => {
  for (const type of COMPONENT_TYPES) {
    for (const key of BOOKING_BREAKDOWN_KEYS) {
      const stage = CUSTODY_LADDERS.outbound.key_map[type][key];
      assertEquals(stageDemands(type, stage), DEMAND_KEYS[type].includes(key), `${type} ${key} (${stage})`);
    }
  }
});

Deno.test("stageDemands: the literal agrees with today's live ownsKey over the held keys", () => {
  for (const type of COMPONENT_TYPES) {
    const today = (["reserved", "prepped", "out"] as const).filter((k) => ownsKey(type, k));
    assertEquals([...today], [...DEMAND_KEYS[type]], type);
  }
});

Deno.test("stageClaimsShelf: equals today's shelf-claim keys, type-blind, on every stored key", () => {
  for (const type of COMPONENT_TYPES) {
    for (const key of BOOKING_BREAKDOWN_KEYS) {
      const stage = CUSTODY_LADDERS.outbound.key_map[type][key];
      assertEquals(stageClaimsShelf(stage), SHELF_KEYS.includes(key), `${type} ${key} (${stage})`);
    }
  }
});

Deno.test("unitsClaimedOnShelves reads any type through one map: every outbound type shares it", () => {
  for (const type of COMPONENT_TYPES) {
    assertEquals(CUSTODY_LADDERS.outbound.key_map[type], CUSTODY_LADDERS.outbound.key_map.rental, type);
  }
});

Deno.test("stageSupplies: equals today's supply keys per inbound type, on every stored key", () => {
  for (const type of INBOUND_BOOKING_TYPES) {
    for (const key of INBOUND_BREAKDOWN_KEYS) {
      const stage = CUSTODY_LADDERS.inbound.key_map[type][key];
      assertEquals(stageSupplies(type, stage), SUPPLY_KEYS[type].includes(key), `${type} ${key} (${stage})`);
    }
  }
});

Deno.test("stageSupplies: the literals are the complements of today's read-out key sets", () => {
  const not = (set: readonly string[]) => INBOUND_BREAKDOWN_KEYS.filter((k) => !set.includes(k));
  assertEquals([...SUPPLY_KEYS.rental], not(INBOUND_RETURNED_KEYS), "a Subrent supplies quantity − returned");
  assertEquals([...SUPPLY_KEYS.sale], not(INBOUND_RECEIVED_KEYS), "a Buy supplies quantity − received");
});

Deno.test("stageSupplies: the W2 arm (ruling 293) on the stages no stored key reaches yet", () => {
  const reached = inboundStagesReached();
  for (const type of INBOUND_BOOKING_TYPES) {
    for (const [stage, supplies] of Object.entries(W2_SUPPLY_ARM[type])) {
      const s = CUSTODY_STAGES.find((c) => c === stage);
      assert(s !== undefined, stage);
      assert(!reached.has(s), `${s} is reachable today: pin it as a W1 cell, not a W2 one`);
      assertEquals(stageSupplies(type, s), supplies, `${type} ${s}`);
    }
  }
});

Deno.test("each line custody bucket is uniform under the supply predicate (what supplyFromPurchase relies on)", () => {
  const received = new Set<string>(INBOUND_RECEIVED_KEYS);
  const returned = new Set<string>(INBOUND_RETURNED_KEYS);
  const buckets = {
    unreceived: INBOUND_BREAKDOWN_KEYS.filter((k) => !received.has(k)),
    kept: INBOUND_BREAKDOWN_KEYS.filter((k) => received.has(k) && !returned.has(k)),
    returned: INBOUND_BREAKDOWN_KEYS.filter((k) => returned.has(k)),
  };
  for (const type of INBOUND_BOOKING_TYPES) {
    for (const [name, keys] of Object.entries(buckets)) {
      const verdicts = new Set(keys.map((k) => stageSupplies(type, CUSTODY_LADDERS.inbound.key_map[type][k])));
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
  const fill: Partial<Record<BookingBreakdownKeyType, number>> = {};
  for (const key of BOOKING_BREAKDOWN_KEYS) if (rand() < 0.5) fill[key] = Math.floor(rand() * 6);
  return fullBookingBreakdown(fill);
}

const sumKeys = (b: BookingBreakdown, keys: readonly BookingBreakdownKeyType[]) =>
  keys.reduce((n, k) => n + (b[k] ?? 0), 0);

Deno.test("heldByBooking and unitsClaimedOnShelves equal the old key sums over 20k random breakdowns", () => {
  const rand = mulberry32(2026_11_30);
  for (let i = 0; i < 20_000; i++) {
    const type = COMPONENT_TYPES[Math.floor(rand() * COMPONENT_TYPES.length)];
    const breakdown = randomOutbound(rand);
    assertEquals(heldByBooking({ type, breakdown }), sumKeys(breakdown, DEMAND_KEYS[type]), `${type} ${JSON.stringify(breakdown)}`);
    assertEquals(unitsClaimedOnShelves({ breakdown }), sumKeys(breakdown, SHELF_KEYS), JSON.stringify(breakdown));
  }
});

/** A one-line active purchase for product `P`, its pair dated so both arms emit an entry. */
function purchaseOf(type: InboundLineType, quantity: number): StockPurchaseSource {
  return {
    status: "active",
    items: [{ type, uid: "P", quantity, path: ["leg", "P"] }],
    destinations: [{ uid: "leg", dates: { delivery_start: "2026-12-01T00:00:00.000-06:00", collection_end: "2026-12-09T00:00:00.000-06:00" } }],
  };
}

function suppliedBy(type: InboundLineType, quantity: number, custody: InitiatorLineCustody): number {
  const entries = supplyFromPurchase(purchaseOf(type, quantity), "P", new Map([["leg/P", custody]]));
  return entries.reduce((n, e) => n + e.quantity, 0);
}

Deno.test("supplyFromPurchase equals quantity − returned (Subrent) and quantity − received (Buy) over 20k random lines", () => {
  const rand = mulberry32(293_2026);
  for (let i = 0; i < 20_000; i++) {
    const quantity = 1 + Math.floor(rand() * 12);
    const received = Math.floor(rand() * (quantity + 1));
    const returned = Math.floor(rand() * (received + 1));
    const custody = { received, returned };
    assertEquals(suppliedBy("rental", quantity, custody), Math.max(0, quantity - returned), `rental ${quantity} ${received}/${returned}`);
    assertEquals(suppliedBy("sale", quantity, custody), Math.max(0, quantity - received), `sale ${quantity} ${received}/${returned}`);
  }
});

Deno.test("the W2 bridge: the reducer's inbound arm over a booking equals supplyFromPurchase over its line", () => {
  const rand = mulberry32(232_2026);
  for (let i = 0; i < 20_000; i++) {
    const type = INBOUND_BOOKING_TYPES[Math.floor(rand() * INBOUND_BOOKING_TYPES.length)];
    const net: Partial<Record<InboundBreakdownKeyType, number>> = {};
    for (const key of INBOUND_BREAKDOWN_KEYS) if (rand() < 0.5) net[key] = Math.floor(rand() * 5);
    const quantity = INBOUND_BREAKDOWN_KEYS.reduce((n, k) => n + (net[k] ?? 0), 0);
    if (quantity === 0) continue;
    const stages: Partial<Record<CustodyStage, number>> = {};
    for (const key of INBOUND_BREAKDOWN_KEYS) {
      const stage = CUSTODY_LADDERS.inbound.key_map[type][key];
      stages[stage] = (stages[stage] ?? 0) + (net[key] ?? 0);
    }
    const viaBooking = availabilityUnits("inbound", type, stages satisfies StageCounts);
    const viaLine = suppliedBy(type, quantity, lineCustodyOfNet("inbound", net));
    assertEquals(viaBooking, viaLine, `${type} ${JSON.stringify(net)}`);
  }
});

Deno.test("availabilityUnits' outbound arm IS heldByBooking", () => {
  const rand = mulberry32(219_2026);
  for (let i = 0; i < 2_000; i++) {
    const type = COMPONENT_TYPES[Math.floor(rand() * COMPONENT_TYPES.length)];
    const breakdown = randomOutbound(rand);
    const stages: Partial<Record<CustodyStage, number>> = {};
    for (const key of BOOKING_BREAKDOWN_KEYS) {
      const stage = CUSTODY_LADDERS.outbound.key_map[type][key];
      stages[stage] = (stages[stage] ?? 0) + (breakdown[key] ?? 0);
    }
    assertEquals(availabilityUnits("outbound", type, stages), heldByBooking({ type, breakdown }));
  }
});

Deno.test("supplyFromPurchase still drops a line that supplies nothing", () => {
  assertEquals(supplyFromPurchase(purchaseOf("rental", 3), "P", new Map([["leg/P", { received: 3, returned: 3 }]])), []);
  assertEquals(supplyFromPurchase(purchaseOf("sale", 3), "P", new Map([["leg/P", { received: 3, returned: 0 }]])), []);
});
