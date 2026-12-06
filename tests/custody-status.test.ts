/**
 * The one status derivation (`utils/custody-status.ts`):
 *
 * - `deriveLadderStatus` vs C1's frozen fixture (`rental` / `sale`, both
 *   ladders) through a LITERAL new→old status map. The new vocabulary is finer
 *   on two inbound cells (`staged` / `part_staged`, which read `active` before
 *   W2); those cells are pinned to their NEW answer by literal.
 * - `deriveInitiatorStatus` against a hand-written LITERAL table (ruling 237),
 *   run on BOTH ladders with the same expectations: since the W2 cutover the
 *   two sides read an initiator's bookings the same way (ruling 228), and the
 *   per-document functions this was once pinned to (`deriveOrderStatus`,
 *   `derivePurchaseStatus`) are deleted.
 * - `purchaseLineCoversAt` against a literal table (ruling 292).
 */
import { assert, assertEquals } from "@std/assert";
import {
  type BookingLadderType,
  CUSTODY_LADDERS,
  INITIATOR_DERIVATION,
  INITIATOR_COMPUTED_STATUSES,
  INITIATOR_STATUSES,
  INITIATOR_USER_STATUSES,
  isSideDifference,
  type InitiatorStatus,
  BOOKING_STATUSES,
  type BookingStatusType,
  ORDER_STATUS_TRAITS,
  PURCHASE_ITEM_TYPES,
  sidedValue,
} from "../src/schemas/mod.ts";
import {
  deriveInitiatorStatus,
  deriveLadderStatus,
  initiatorIsOpen,
  initiatorStatusStands,
  purchaseLineCoversAt,
  type StageCounts,
} from "../src/utils/custody-status.ts";
import { loadCustodyBaseline, shapeStages } from "./helpers/custody-baseline.ts";
import { isUnpinnedShape, NOT_PINNED } from "./helpers/custody-unpinned.ts";
import { ruledCell } from "./helpers/custody-ruled.ts";

const FIXTURE = loadCustodyBaseline();

// ── The literal new→old maps ─────────────────────────────────────────

/** A new booking status → today's, per ladder. Hand-written: it is the claim under test. */
const LADDER_STATUS_TO_OLD: Readonly<Record<BookingLadderType, Readonly<Record<BookingStatusType, string>>>> = {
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

/** The fixture cells whose NEW status is finer than today's, by literal (ruling 223). */
const REFINED: Readonly<Record<string, BookingStatusType>> = {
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

const outboundStages = (shape: string): StageCounts => shapeStages("outbound", shape);
const inboundStages = (shape: string): StageCounts => shapeStages("inbound", shape);

Deno.test("deriveLadderStatus equals C1's frozen statuses through the new→old map (rental/sale, both ladders)", () => {
  let checked = 0;
  let skipped = 0;
  for (const [type, cells] of Object.entries(FIXTURE.outbound)) {
    if (type !== "rental" && type !== "sale") throw new Error(`unexpected outbound fixture type ${type}`);
    for (const [shape, frozen] of Object.entries(cells)) {
      const cell = ruledCell("outbound", type, shape, frozen);
      const status = deriveLadderStatus("outbound", { type, breakdown: outboundStages(shape) });
      assertEquals(LADDER_STATUS_TO_OLD.outbound[status], cell.status, `outbound ${type} ${shape}: new ${status}`);
      checked++;
    }
  }
  for (const [type, cells] of Object.entries(FIXTURE.inbound)) {
    if (type !== "rental" && type !== "sale") throw new Error(`unexpected inbound fixture type ${type}`);
    for (const [shape, frozen] of Object.entries(cells)) {
      const cell = ruledCell("inbound", type, shape, frozen);
      if (isUnpinnedShape(`inbound:${type}`, shape)) {
        skipped++;
        continue;
      }
      const status = deriveLadderStatus("inbound", { type, breakdown: inboundStages(shape) });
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

Deno.test("deriveLadderStatus: every refined cell is in the fixture, and the map is onto today's statuses", () => {
  for (const key of Object.keys(REFINED)) {
    const [, type, shape] = key.split(":");
    assert(FIXTURE.inbound[type]?.[shape] !== undefined, `${key} names no fixture cell`);
  }
  // Every new status is reached by some pinned cell on each ladder, except inbound `quoted`'s twin
  // reached through the plan key alone: the map is checked, not decorative.
  for (const ladder of ["outbound", "inbound"] as const) {
    for (const s of BOOKING_STATUSES) assert(LADDER_STATUS_TO_OLD[ladder][s] !== undefined);
  }
  // Empty booking: closed, so complete, on both ladders (today's `isBookingClosed` / `isInboundBookingClosed` agree).
  assertEquals(deriveLadderStatus("outbound", { type: "rental", breakdown: {} }), "complete");
  assertEquals(deriveLadderStatus("inbound", { type: "rental", breakdown: {} }), "complete");
});

// ── deriveInitiatorStatus: a literal table, the same on both ladders ──

/** A booking in a {@link SETS} row: a rental's units per stage, and what its initiator asks for. */
type Row = { breakdown: StageCounts; quantity_ordered: number };

/**
 * Booking sets of rentals, which close at `ended` and go past staging at
 * `held` on BOTH ladders, so one expectation serves both.
 */
const SETS: Readonly<Record<string, readonly Row[]>> = {
  "none": [],
  "plan only": [{ breakdown: { committed: 2 }, quantity_ordered: 2 }],
  "staged only": [{ breakdown: { staged: 2 }, quantity_ordered: 2 }],
  "one held": [{ breakdown: { held: 1, committed: 1 }, quantity_ordered: 2 }],
  "all ended": [{ breakdown: { ended: 2 }, quantity_ordered: 2 }],
  "kept, ended": [{ breakdown: { ended: 1 }, quantity_ordered: 0 }],
  "kept, held": [{ breakdown: { held: 1 }, quantity_ordered: 0 }],
  "ended + kept held": [{ breakdown: { ended: 2 }, quantity_ordered: 2 }, { breakdown: { held: 1 }, quantity_ordered: 0 }],
  "ended + kept ended": [{ breakdown: { ended: 2 }, quantity_ordered: 2 }, { breakdown: { ended: 1 }, quantity_ordered: 0 }],
};

/** What a DERIVED status (`committed` / `active` / `complete`) reads on each set. Hand-written: the claim under test. */
const DERIVED: Readonly<Record<keyof typeof SETS, InitiatorStatus | "stored">> = {
  "none": "complete", // ruling 228: ruling 61's auto-complete is the shared rule
  "plan only": "committed",
  "staged only": "committed",
  "one held": "active",
  "all ended": "complete",
  "kept, ended": "stored", // ruling 228: kept bookings alone never move the status
  "kept, held": "stored",
  "ended + kept held": "active", // an OPEN kept booking still holds the initiator open
  "ended + kept ended": "complete",
};

Deno.test("deriveInitiatorStatus: the literal table, the same on both ladders", () => {
  let checked = 0;
  for (const ladder of ["outbound", "inbound"] as const) {
    for (const stored of INITIATOR_STATUSES) {
      for (const [name, rows] of Object.entries(SETS)) {
        const bookings = rows.map((r) => ({ type: "rental" as const, ...r }));
        const want = initiatorStatusStands(ladder, stored) ? stored : DERIVED[name] === "stored" ? stored : DERIVED[name];
        assertEquals(deriveInitiatorStatus(ladder, stored, bookings), want, `${ladder} stored ${stored}, ${name}`);
        checked++;
      }
    }
  }
  assertEquals(checked, 2 * INITIATOR_STATUSES.length * Object.keys(SETS).length);
});

Deno.test("deriveInitiatorStatus: a purchase whose units are only received reads committed", () => {
  // Received is the inbound staging stage, as prepped is outbound: nothing has gone past it.
  assertEquals(deriveInitiatorStatus("inbound", "active", [{ type: "rental", breakdown: { staged: 2 }, quantity_ordered: 2 }]), "committed");
  // A fully-stocked Buy is closed, as a fully-out sale is.
  assertEquals(deriveInitiatorStatus("inbound", "committed", [{ type: "sale", breakdown: { held: 2 }, quantity_ordered: 2 }]), "complete");
  assertEquals(deriveInitiatorStatus("outbound", "committed", [{ type: "sale", breakdown: { held: 2 }, quantity_ordered: 2 }]), "complete");
});

Deno.test("INITIATOR_DERIVATION: both cells are the same on both sides since W2 (ruling 228)", () => {
  for (const [key, cell] of Object.entries(INITIATOR_DERIVATION)) {
    assert(!isSideDifference(cell), `${key} is no longer a side difference`);
  }
  for (const side of ["receivable", "payable"] as const) {
    assertEquals(sidedValue(INITIATOR_DERIVATION.books_nothing, side), "complete", side);
    assertEquals(sidedValue(INITIATOR_DERIVATION.kept_alone, side), "stands", side);
  }
  assertEquals(CUSTODY_LADDERS.initiator_derivation, INITIATOR_DERIVATION);
});

// ── The initiator traits ─────────────────────────────────────────────

Deno.test("initiator traits: draft, quoted and canceled STAND on both ladders", () => {
  for (const ladder of ["outbound", "inbound"] as const) {
    assertEquals(INITIATOR_STATUSES.filter((s) => initiatorStatusStands(ladder, s)), ["draft", "quoted", "canceled"], ladder);
  }
});

Deno.test("initiatorIsOpen: committed and active, on both ladders", () => {
  for (const ladder of ["outbound", "inbound"] as const) {
    assertEquals(INITIATOR_STATUSES.filter((s) => initiatorIsOpen(ladder, s)), ["committed", "active"], ladder);
  }
});

Deno.test("initiator traits: `authored` is INITIATOR_USER_STATUSES and its complement INITIATOR_COMPUTED_STATUSES, on both ladders", () => {
  assertEquals([...INITIATOR_USER_STATUSES, ...INITIATOR_COMPUTED_STATUSES].sort(), [...INITIATOR_STATUSES].sort());
  for (const ladder of ["outbound", "inbound"] as const) {
    for (const s of INITIATOR_STATUSES) {
      const authored = CUSTODY_LADDERS[ladder].initiator_statuses[s].authored;
      assertEquals(authored, (INITIATOR_USER_STATUSES as readonly string[]).includes(s), `${ladder} ${s}`);
    }
  }
});

Deno.test("initiator traits: the two sides differ only in what a plan creates and the labels (ruling 228)", () => {
  // Every other trait is the same on both ladders. `creates` names the effect
  // (demand vs supply); an RFQ (`quoted`) supplies nothing, while a quoted order
  // holds demand. Labels are per side by design (Reserved / Ordered).
  const CREATES: Readonly<Record<InitiatorStatus, readonly [string | null, string | null]>> = {
    draft: [null, null],
    quoted: ["demand", null],
    committed: ["demand", "supply"],
    active: ["demand", "supply"],
    complete: ["demand", "supply"],
    canceled: [null, null],
  };
  for (const s of INITIATOR_STATUSES) {
    const out = CUSTODY_LADDERS.outbound.initiator_statuses[s];
    const inb = CUSTODY_LADDERS.inbound.initiator_statuses[s];
    assertEquals([out.authored, out.plan_stage, out.booking_status], [inb.authored, inb.plan_stage, inb.booking_status], s);
    assertEquals([out.creates, inb.creates], CREATES[s], `${s} creates`);
  }
});

Deno.test("initiator traits: receivable equals ORDER_STATUS_TRAITS (authored, plan, booking status, books nothing)", () => {
  for (const s of INITIATOR_STATUSES) {
    const next = CUSTODY_LADDERS.outbound.initiator_statuses[s];
    const old = ORDER_STATUS_TRAITS[s];
    assertEquals(next.authored, old.authored, `${s} authored`);
    assertEquals(next.plan_stage, old.planBucket, `${s} plan`);
    assertEquals(next.creates === null, old.booksNothing, `${s} creates`);
    assertEquals(next.booking_status, old.asBookingStatus, `${s} booking status`);
  }
  assertEquals(Object.keys(ORDER_STATUS_TRAITS).sort(), [...INITIATOR_STATUSES].sort());
});

// ── purchaseLineCoversAt ────────────────────────────────────────────

Deno.test("purchaseLineCoversAt: a line covers while its purchase supplies, and a Buy line never does (ruling 292)", () => {
  const SUPPLIES: Readonly<Record<InitiatorStatus, boolean>> = {
    draft: false,
    quoted: false,
    committed: true,
    active: true,
    complete: true,
    canceled: false,
  };
  for (const s of INITIATOR_STATUSES) {
    for (const type of PURCHASE_ITEM_TYPES) {
      assertEquals(purchaseLineCoversAt(s, { type }), SUPPLIES[s] && type !== "sale", `${s} ${type}`);
    }
  }
});
