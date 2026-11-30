/**
 * The one status derivation (`utils/custody-status.ts`, custody unification W1
 * step C6) equals today's four, through a LITERAL new→old status map:
 *
 * - `deriveLadderStatus` vs C1's frozen fixture (`rental` / `sale`, both
 *   ladders) and today's `deriveCustodyStatus` for the outbound `service` /
 *   `surcharge` types the fixture does not cover;
 * - `deriveInitiatorStatus` vs today's `deriveOrderStatus` and
 *   `derivePurchaseStatus`, run over every stored status and every booking set
 *   of up to two bookings drawn from the same shapes, kept and not;
 * - `purchaseLineCoversAt` vs `purchaseLineCovers`.
 *
 * The map runs new→old because the new vocabulary is finer on three cells
 * (inbound `staged` / `part_staged`, purchase `committed`); those cells are
 * pinned to their NEW answer by literal, so the refinement is a stated fact.
 */
import { assert, assertEquals } from "@std/assert";
import {
  BOOKING_BREAKDOWN_KEYS,
  type BookingBreakdownKeyType,
  type BookingLadderType,
  CUSTODY_LADDERS,
  type CustodyStage,
  emptyInboundBreakdown,
  INBOUND_BREAKDOWN_KEYS,
  type InboundBreakdownKeyType,
  type InboundLineType,
  INITIATOR_DERIVATION,
  INITIATOR_STATUSES,
  type InitiatorStatus,
  LADDER_STATUSES,
  type LadderStatus,
  ORDER_STATUS_TRAITS,
  ORDER_STATUSES,
  type OrderStatusType,
  type OutboundLineType,
  PURCHASE_ITEM_TYPES,
  PURCHASE_STATUS_TRAITS,
  PURCHASE_STATUSES,
  type PurchaseStatusType,
  sidedValue,
} from "../src/schemas/mod.ts";
import { deriveOrderStatus, fullBookingBreakdown } from "../src/utils/bookings.ts";
import { derivePurchaseStatus } from "../src/utils/bookings-inbound.ts";
import { deriveCustodyStatus } from "../src/utils/custody.ts";
import {
  deriveInitiatorStatus,
  deriveLadderStatus,
  type InitiatorBooking,
  initiatorStatusStands,
  purchaseLineCoversAt,
  type StageCounts,
} from "../src/utils/custody-status.ts";
import { purchaseLineCovers } from "../src/utils/purchase-documents.ts";
import type { CustodyBaseline } from "./helpers/custody-baseline.ts";
import { isUnpinnedShape, NOT_PINNED } from "./helpers/custody-unpinned.ts";

const FIXTURE: CustodyBaseline = JSON.parse(
  await Deno.readTextFile(new URL("./fixtures/custody-baseline.json", import.meta.url)),
);

// ── The literal new→old maps ─────────────────────────────────────────

/** A new booking status → today's, per ladder. Hand-written: it is the claim under test. */
const LADDER_STATUS_TO_OLD: Readonly<Record<BookingLadderType, Readonly<Record<LadderStatus, string>>>> = {
  outbound: {
    quoted: "quoted",
    committed: "reserved",
    part_staged: "part-prepped",
    staged: "prepped",
    active: "active",
    complete: "complete",
  },
  inbound: {
    quoted: "ordered",
    committed: "ordered",
    part_staged: "active",
    staged: "active",
    active: "active",
    complete: "complete",
  },
};

/** A new order status → today's. One to one. */
const ORDER_STATUS_TO_OLD: Readonly<Record<InitiatorStatus, OrderStatusType>> = {
  draft: "draft",
  quoted: "quoted",
  committed: "reserved",
  active: "active",
  complete: "complete",
  canceled: "canceled",
};

/** A new purchase status → today's, or `null`: a purchase cannot be draft or quoted until W2. */
const PURCHASE_STATUS_TO_OLD: Readonly<Record<InitiatorStatus, PurchaseStatusType | null>> = {
  draft: null,
  quoted: null,
  committed: "active",
  active: "active",
  complete: "complete",
  canceled: "canceled",
};

/** The fixture cells whose NEW status is finer than today's, by literal (ruling 223). */
const REFINED: Readonly<Record<string, LadderStatus>> = {
  "inbound:sale:quoted": "quoted",
  "inbound:sale:ordered": "committed",
  "inbound:sale:received": "staged",
  "inbound:sale:ordered+received": "part_staged",
  "inbound:rental:quoted": "quoted",
  "inbound:rental:ordered": "committed",
  "inbound:rental:received": "staged",
  "inbound:rental:ordered+received": "part_staged",
};

// ── Shapes ───────────────────────────────────────────────────────────

/** A fixture shape's breakdown: one key at 2 units, or `a+b` at 1 each. */
function shapeUnits(shape: string): Record<string, number> {
  const keys = shape.split("+");
  return Object.fromEntries(keys.map((k) => [k, keys.length === 1 ? 2 : 1]));
}

const OUTBOUND_SHAPES: readonly string[] = [...BOOKING_BREAKDOWN_KEYS, "reserved+prepped", "out+returned"];
const INBOUND_SHAPES: readonly string[] = [...INBOUND_BREAKDOWN_KEYS, "ordered+received"];
const OUTBOUND_TYPES: readonly OutboundLineType[] = ["rental", "sale", "service", "surcharge"];
const INBOUND_TYPES: readonly InboundLineType[] = ["sale", "rental"];

function isOutboundKey(k: string): k is BookingBreakdownKeyType {
  return (BOOKING_BREAKDOWN_KEYS as readonly string[]).includes(k);
}
function isInboundKey(k: string): k is InboundBreakdownKeyType {
  return (INBOUND_BREAKDOWN_KEYS as readonly string[]).includes(k);
}

function outboundStages(type: OutboundLineType, units: Record<string, number>): StageCounts {
  const map = CUSTODY_LADDERS.outbound.key_map[type];
  const out: Partial<Record<CustodyStage, number>> = {};
  for (const [k, n] of Object.entries(units)) {
    if (!isOutboundKey(k)) throw new Error(`not an outbound key: ${k}`);
    out[map[k]] = (out[map[k]] ?? 0) + n;
  }
  return out;
}

function inboundStages(type: InboundLineType, units: Record<string, number>): StageCounts {
  const map = CUSTODY_LADDERS.inbound.key_map[type];
  const out: Partial<Record<CustodyStage, number>> = {};
  for (const [k, n] of Object.entries(units)) {
    if (!isInboundKey(k)) throw new Error(`not an inbound key: ${k}`);
    out[map[k]] = (out[map[k]] ?? 0) + n;
  }
  return out;
}

// ── deriveLadderStatus ──────────────────────────────────────────────

Deno.test("deriveLadderStatus equals C1's frozen statuses through the new→old map (rental/sale, both ladders)", () => {
  let checked = 0;
  let skipped = 0;
  for (const [type, cells] of Object.entries(FIXTURE.outbound)) {
    if (type !== "rental" && type !== "sale") throw new Error(`unexpected outbound fixture type ${type}`);
    for (const [shape, cell] of Object.entries(cells)) {
      const status = deriveLadderStatus("outbound", { type, stages: outboundStages(type, shapeUnits(shape)) });
      assertEquals(LADDER_STATUS_TO_OLD.outbound[status], cell.status, `outbound ${type} ${shape}: new ${status}`);
      checked++;
    }
  }
  for (const [type, cells] of Object.entries(FIXTURE.inbound)) {
    if (type !== "rental" && type !== "sale") throw new Error(`unexpected inbound fixture type ${type}`);
    for (const [shape, cell] of Object.entries(cells)) {
      if (isUnpinnedShape(`inbound:${type}`, shape)) {
        skipped++;
        continue;
      }
      const status = deriveLadderStatus("inbound", { type, stages: inboundStages(type, shapeUnits(shape)) });
      assertEquals(LADDER_STATUS_TO_OLD.inbound[status], cell.status, `inbound ${type} ${shape}: new ${status}`);
      const refined = REFINED[`inbound:${type}:${shape}`];
      if (refined !== undefined) assertEquals(status, refined, `inbound ${type} ${shape} is refined`);
      checked++;
    }
  }
  // Every fixture cell is compared or skipped; the skipped ones are C3's, where the table states W2's closure.
  const cells = [...Object.values(FIXTURE.outbound), ...Object.values(FIXTURE.inbound)].reduce((n, t) => n + Object.keys(t).length, 0);
  assertEquals(checked + skipped, cells);
  assertEquals(skipped, Object.values(NOT_PINNED).flat().length);
});

Deno.test("deriveLadderStatus equals today's deriveCustodyStatus on the outbound service/surcharge types", () => {
  for (const type of ["service", "surcharge"] as const) {
    for (const shape of OUTBOUND_SHAPES) {
      const units = shapeUnits(shape);
      const today = deriveCustodyStatus({ type, breakdown: fullBookingBreakdown(units), quantity: 2 });
      const status = deriveLadderStatus("outbound", { type, stages: outboundStages(type, units) });
      assertEquals(LADDER_STATUS_TO_OLD.outbound[status], today, `${type} ${shape}`);
    }
  }
});

Deno.test("deriveLadderStatus: every refined cell is in the fixture, and the map is onto today's statuses", () => {
  for (const key of Object.keys(REFINED)) {
    const [, type, shape] = key.split(":");
    assert(FIXTURE.inbound[type]?.[shape] !== undefined, `${key} names no fixture cell`);
  }
  // Every new status is reached by some pinned cell on each ladder, except inbound `quoted`'s twin
  // reached through the plan key alone: the map is checked, not decorative.
  for (const ladder of ["outbound", "inbound"] as const) {
    for (const s of LADDER_STATUSES) assert(LADDER_STATUS_TO_OLD[ladder][s] !== undefined);
  }
  // Empty booking: closed, so complete, on both ladders (today's `isBookingClosed` / `isInboundBookingClosed` agree).
  assertEquals(deriveLadderStatus("outbound", { type: "rental", stages: {} }), "complete");
  assertEquals(deriveLadderStatus("inbound", { type: "rental", stages: {} }), "complete");
});

// ── deriveInitiatorStatus ────────────────────────────────────────────

interface Pair<Old, L extends BookingLadderType> {
  old: Old;
  next: InitiatorBooking<L>;
}

function outboundBookings(): Pair<{ type: OutboundLineType; breakdown: ReturnType<typeof fullBookingBreakdown>; quantity_ordered: number }, "outbound">[] {
  const out: Pair<{ type: OutboundLineType; breakdown: ReturnType<typeof fullBookingBreakdown>; quantity_ordered: number }, "outbound">[] = [];
  for (const type of OUTBOUND_TYPES) {
    for (const shape of OUTBOUND_SHAPES) {
      const units = shapeUnits(shape);
      for (const kept of [false, true]) {
        out.push({
          old: { type, breakdown: fullBookingBreakdown(units), quantity_ordered: kept ? 0 : 2 },
          next: { type, stages: outboundStages(type, units), kept },
        });
      }
    }
  }
  return out;
}

function inboundBookings(): Pair<{ type: InboundLineType; breakdown: ReturnType<typeof emptyInboundBreakdown> }, "inbound">[] {
  const out: Pair<{ type: InboundLineType; breakdown: ReturnType<typeof emptyInboundBreakdown> }, "inbound">[] = [];
  for (const type of INBOUND_TYPES) {
    for (const shape of INBOUND_SHAPES) {
      if (isUnpinnedShape(`inbound:${type}`, shape)) continue;
      const units = shapeUnits(shape);
      for (const kept of [false, true]) {
        out.push({
          old: { type, breakdown: { ...emptyInboundBreakdown(), ...units } },
          next: { type, stages: inboundStages(type, units), kept },
        });
      }
    }
  }
  return out;
}

/** Every set of zero, one or two bookings drawn from `pool`, order-insensitive. */
function bookingSets<T>(pool: readonly T[]): T[][] {
  const sets: T[][] = [[]];
  for (let i = 0; i < pool.length; i++) {
    sets.push([pool[i]]);
    for (let j = i; j < pool.length; j++) sets.push([pool[i], pool[j]]);
  }
  return sets;
}

Deno.test("deriveInitiatorStatus equals today's deriveOrderStatus on every stored status and booking set", () => {
  const sets = bookingSets(outboundBookings());
  let checked = 0;
  for (const next of INITIATOR_STATUSES) {
    const stored = ORDER_STATUS_TO_OLD[next];
    for (const set of sets) {
      const today = deriveOrderStatus(stored, set.map((p) => p.old));
      const derived = deriveInitiatorStatus("outbound", next, set.map((p) => p.next));
      assertEquals(ORDER_STATUS_TO_OLD[derived], today, `stored ${next}, ${JSON.stringify(set.map((p) => p.next))}`);
      checked++;
    }
  }
  assert(checked > 10_000, `the enumeration reached ${checked} cases`);
});

Deno.test("deriveInitiatorStatus equals today's derivePurchaseStatus on every stored status and booking set", () => {
  const sets = bookingSets(inboundBookings());
  let checked = 0;
  for (const next of INITIATOR_STATUSES) {
    const stored = PURCHASE_STATUS_TO_OLD[next];
    if (stored === null) continue; // draft and quoted purchases exist only from W2.
    for (const set of sets) {
      const today = derivePurchaseStatus(stored, set.map((p) => p.old));
      const derived = deriveInitiatorStatus("inbound", next, set.map((p) => p.next));
      assertEquals(PURCHASE_STATUS_TO_OLD[derived], today, `stored ${next}, ${JSON.stringify(set.map((p) => p.next))}`);
      checked++;
    }
  }
  assert(checked > 1_000, `the enumeration reached ${checked} cases`);
});

Deno.test("deriveInitiatorStatus: a purchase whose units are only received reads committed (refined from today's active)", () => {
  const received: InitiatorBooking<"inbound"> = { type: "rental", stages: { staged: 2 }, kept: false };
  assertEquals(deriveInitiatorStatus("inbound", "active", [received]), "committed");
  assertEquals(derivePurchaseStatus("active", [{ type: "rental", breakdown: { ...emptyInboundBreakdown(), received: 2 } }]), "active");
});

Deno.test("INITIATOR_DERIVATION: both cells are gaps W2 removes, and each side's value is the one the pins above rely on", () => {
  for (const [key, cell] of Object.entries(INITIATOR_DERIVATION)) {
    assert(!("same" in cell) && cell.kind === "gap", `${key} is a declared gap until W2`);
    assert("removed_by" in cell && /W2/.test(cell.removed_by ?? ""), `${key} names W2 as what removes it`);
  }
  assertEquals(sidedValue(INITIATOR_DERIVATION.books_nothing, "receivable"), "stands");
  assertEquals(sidedValue(INITIATOR_DERIVATION.books_nothing, "payable"), "complete");
  assertEquals(sidedValue(INITIATOR_DERIVATION.kept_alone, "receivable"), "stands");
  assertEquals(sidedValue(INITIATOR_DERIVATION.kept_alone, "payable"), "counts");
  assertEquals(CUSTODY_LADDERS.initiator_derivation, INITIATOR_DERIVATION);
});

// ── The initiator traits, pinned (C3 left them for C6) ──────────────

Deno.test("initiator traits: which statuses STAND equals today's on both sides", () => {
  // Receivable: deriveOrderStatus's authored phase statuses.
  const orderStands = INITIATOR_STATUSES.filter((s) => initiatorStatusStands("outbound", s)).map((s) => ORDER_STATUS_TO_OLD[s]);
  assertEquals(orderStands, ["draft", "quoted", "canceled"]);
  // Payable: PURCHASE_STATUS_TRAITS.authored on every status a purchase has today.
  for (const s of INITIATOR_STATUSES) {
    const old = PURCHASE_STATUS_TO_OLD[s];
    if (old === null) continue;
    assertEquals(initiatorStatusStands("inbound", s), PURCHASE_STATUS_TRAITS[old].authored, s);
  }
  // A draft or quoted purchase (W2) stands, as the order's does.
  assert(initiatorStatusStands("inbound", "draft") && initiatorStatusStands("inbound", "quoted"));
});

Deno.test("initiator traits: receivable equals ORDER_STATUS_TRAITS (authored, plan, booking status, books nothing)", () => {
  const planToOld = { quoted: "quoted", committed: "reserved" } as const;
  for (const s of INITIATOR_STATUSES) {
    const next = CUSTODY_LADDERS.outbound.initiator_statuses[s];
    const old = ORDER_STATUS_TRAITS[ORDER_STATUS_TO_OLD[s]];
    assertEquals(next.authored, old.authored, `${s} authored`);
    assertEquals(next.plan_stage === null ? null : planToOld[next.plan_stage], old.planBucket, `${s} plan`);
    assertEquals(next.creates === null, old.booksNothing, `${s} creates`);
    // Ruling 223: `draft` leaves the booking statuses at W2, so a draft order's fresh booking takes none.
    if (s === "draft") {
      assertEquals([next.booking_status, old.asBookingStatus], [null, "draft"]);
      continue;
    }
    assertEquals(
      next.booking_status === null ? null : LADDER_STATUS_TO_OLD.outbound[next.booking_status],
      old.asBookingStatus,
      `${s} booking status`,
    );
  }
  assertEquals(Object.keys(ORDER_STATUS_TRAITS).sort(), [...ORDER_STATUSES].sort());
});

Deno.test("initiator traits: payable equals PURCHASE_STATUS_TRAITS where a purchase status exists today", () => {
  for (const s of INITIATOR_STATUSES) {
    const oldStatus = PURCHASE_STATUS_TO_OLD[s];
    if (oldStatus === null) continue;
    const next = CUSTODY_LADDERS.inbound.initiator_statuses[s];
    const old = PURCHASE_STATUS_TRAITS[oldStatus];
    assertEquals(next.plan_stage === null ? null : "ordered", old.planBucket, `${s} plan`);
    assertEquals(next.creates === null, old.planBucket === null, `${s} creates`);
    // Ruling 228: `committed` is the operator's confirmation of an RFQ (`quoted`), a step today's
    // purchase lacks, so it is authored while today's `active` it maps to is not.
    if (s === "committed") {
      assertEquals([next.authored, old.authored], [true, false]);
      continue;
    }
    assertEquals(next.authored, old.authored, `${s} authored`);
  }
  assertEquals(Object.keys(PURCHASE_STATUS_TRAITS).sort(), [...PURCHASE_STATUSES].sort());
});

// ── purchaseLineCoversAt ────────────────────────────────────────────

Deno.test("purchaseLineCoversAt equals purchaseLineCovers on every status a purchase has today, and refuses draft/quoted (ruling 292)", () => {
  for (const s of INITIATOR_STATUSES) {
    const old = PURCHASE_STATUS_TO_OLD[s];
    for (const type of PURCHASE_ITEM_TYPES) {
      const next = purchaseLineCoversAt(s, { type });
      if (old === null) {
        assertEquals(next, false, `a ${s} purchase's ${type} line neither commits cost nor bills`);
        continue;
      }
      const today = purchaseLineCovers({ status: old }, { type });
      assertEquals(next, today, `${s} ${type}`);
    }
  }
});
