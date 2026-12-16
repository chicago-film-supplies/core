/**
 * `CUSTODY_LADDERS` (`schemas/custody-ladders.ts`, custody unification W1 step
 * C3): every predicate it derives equals today's answer, read from C1's frozen
 * fixture through the retired-key map (`tests/helpers/custody-baseline.ts`;
 * the table's own `key_map` left core at W2 C10), on every REACHABLE cell.
 * Reachability is measured from the fixture's recorded steps, not asserted.
 */
import { assert, assertEquals } from "@std/assert";
import {
  CUSTODY_STAGES,
  OUTBOUND_STAGE_LABELS,
  BOOKING_LADDERS,
  type CustodyStage,

  CUSTODY_HISTORY_KEYS,
  CUSTODY_PLACE_KINDS,
  INBOUND_STAGE_LABELS,
  INBOUND_CUSTODY_PLACE_KINDS,
  ownsKey,
  PLACE_KINDS,
  SIDES,
} from "../src/schemas/mod.ts";
import {
  CUSTODY_LADDERS,
  KEPT_SEPARATE,
  LADDER_CHAIN,
  OFF_CHAIN_STAGES,
  RECORD_STAGES,
  stageBlocksCancel,
  stageCloses,
  stageIsHistory,
  stageLive,
  stageOwned,
} from "../src/schemas/mod.ts";
import { fullBookingBreakdown, hasCustodyHistory, isBookingClosed, liveCustody } from "../src/utils/bookings.ts";
import { BOOKING_TYPES } from "../src/schemas/booking.ts";
import { loadCustodyBaseline, RETIRED_KEY_STAGE, stageOfRetired } from "./helpers/custody-baseline.ts";
import { NOT_PINNED } from "./helpers/custody-unpinned.ts";
import { RULED, ruledCell } from "./helpers/custody-ruled.ts";

const FIXTURE = loadCustodyBaseline();

/** A fixture shape's breakdown: one key at 2 units, or `a+b` at 1 each. */
function shapeUnits(shape: string): Record<string, number> {
  const keys = shape.split("+");
  return Object.fromEntries(keys.map((k) => [k, keys.length === 1 ? 2 : 1]));
}

/** The old keys reachable from the plan keys through the fixture's recorded steps. */
function reachable(cells: Record<string, { steps: Record<string, { moved: Record<string, number> } | null> }>, plan: string[]): Set<string> {
  const seen = new Set(plan);
  const queue = [...plan];
  while (queue.length > 0) {
    const key = queue.pop()!;
    const cell = cells[key];
    if (cell === undefined) continue;
    for (const step of Object.values(cell.steps)) {
      if (step === null) continue;
      for (const [k, d] of Object.entries(step.moved)) {
        if (d > 0 && !seen.has(k)) {
          seen.add(k);
          queue.push(k);
        }
      }
    }
  }
  return seen;
}

/**
 * The keys no rule reaches today from the plan, per (ladder, line type), and
 * why. The test MEASURES this set from the fixture's recorded steps and
 * requires it to equal the list, so the list cannot drift.
 */
const UNREACHABLE: Readonly<Record<string, readonly string[]>> = {
  "outbound:rental": [],
  // A sale is never marked cleaning or maintenance (`CUSTODY_RULES` refuses both on a sale).
  "outbound:sale": ["cleaning", "maintenance"],
  // No rule moves units into a transit key yet: they are stored keys with no writer until W2.
  "inbound:rental": ["transit_inbound", "transit_outbound"],
  // A Buy is also never sent back or settled; ruling 227 adds a Buy's return to its vendor at W2.
  "inbound:sale": ["transit_inbound", "transit_outbound", "sent_back", "lost"],
};

// The cells NOT pinned (`NOT_PINNED`, `tests/helpers/custody-unpinned.ts`) are a subset
// of UNREACHABLE: where the table states the W2 meaning rather than today's. Every
// other cell, reachable or not, is pinned.

const OUTBOUND_PLAN = ["quoted", "reserved"];
const INBOUND_PLAN = ["quoted", "ordered"];

Deno.test("CUSTODY_LADDERS: the reachable cells are measured, and the unpinned ones are unreachable", () => {
  for (const [cell, keys] of Object.entries(NOT_PINNED)) {
    for (const k of keys) assert(UNREACHABLE[cell].includes(k), `${cell} ${k} is reachable, so it must be pinned`);
  }
  for (const type of ["rental", "sale"] as const) {
    const out = reachable(FIXTURE.outbound[type], OUTBOUND_PLAN);
    assertEquals(Object.keys(RETIRED_KEY_STAGE.outbound).filter((k) => !out.has(k)), [...UNREACHABLE[`outbound:${type}`]], `outbound ${type}`);
    const inb = reachable(FIXTURE.inbound[type], INBOUND_PLAN);
    assertEquals(Object.keys(RETIRED_KEY_STAGE.inbound).filter((k) => !inb.has(k)), [...UNREACHABLE[`inbound:${type}`]], `inbound ${type}`);
  }
});

Deno.test("CUSTODY_LADDERS: outbound ownership, closure, live custody and history equal C1's fixture on every reachable cell", () => {
  for (const type of ["rental", "sale"] as const) {
    for (const [shape, frozen] of Object.entries(FIXTURE.outbound[type])) {
      const cell = ruledCell("outbound", type, shape, frozen);
      const units = Object.entries(shapeUnits(shape)).map(([k, n]) => ({ stage: stageOfRetired("outbound", k), n }));
      const where = `outbound ${type} ${shape}`;
      if (cell.owns !== null) assertEquals(stageOwned("outbound", type, units[0].stage), cell.owns, `${where} owns`);
      assertEquals(units.every((u) => stageCloses("outbound", type, u.stage)), cell.closed, `${where} closed`);
      assertEquals(units.reduce((s, u) => s + (stageLive("outbound", type, u.stage) ? u.n : 0), 0), cell.live, `${where} live`);
      assertEquals(units.some((u) => stageIsHistory(u.stage)), cell.history, `${where} history`);
    }
  }
});

Deno.test("CUSTODY_LADDERS: inbound ownership, terminality, live keys, closure and live custody equal C1's fixture on every reachable cell", () => {
  for (const type of ["rental", "sale"] as const) {
    for (const [shape, frozen] of Object.entries(FIXTURE.inbound[type])) {
      const cell = ruledCell("inbound", type, shape, frozen);
      const keys = Object.keys(shapeUnits(shape));
      if (keys.some((k) => (NOT_PINNED[`inbound:${type}`] ?? []).includes(k))) continue;
      const units = Object.entries(shapeUnits(shape)).map(([k, n]) => ({ stage: stageOfRetired("inbound", k), n }));
      const where = `inbound ${type} ${shape}`;
      if (cell.owns !== null) assertEquals(stageOwned("inbound", type, units[0].stage), cell.owns, `${where} owns`);
      if (cell.terminal !== null) assertEquals(stageCloses("inbound", type, units[0].stage), cell.terminal, `${where} terminal`);
      if (cell.live_key !== null) assertEquals(stageLive("inbound", type, units[0].stage), cell.live_key, `${where} live key`);
      assertEquals(units.every((u) => stageCloses("inbound", type, u.stage)), cell.closed, `${where} closed`);
      assertEquals(units.reduce((s, u) => s + (stageLive("inbound", type, u.stage) ? u.n : 0), 0), cell.live, `${where} live`);
    }
  }
});

Deno.test("CUSTODY_LADDERS: every ruled answer names a real fixture cell and DIFFERS from what C1 froze", () => {
  // An entry that agrees with the fixture has outlived its ruling; one naming no cell reads nothing.
  for (const [key, { answers }] of Object.entries(RULED)) {
    const [ladderKey, type, shape] = key.split(":");
    const ladder = BOOKING_LADDERS.find((l) => l === ladderKey);
    assert(ladder !== undefined, `${key} names no ladder`);
    const found = FIXTURE[ladder][type]?.[shape];
    const cell: Record<string, unknown> | undefined = found === undefined ? undefined : { ...found };
    assert(cell !== undefined, `${key} names no fixture cell`);
    for (const [field, value] of Object.entries(answers)) {
      if (field === "offers_added") continue;
      assert(field in cell, `${key}: the fixture has no ${field}`);
      assert(cell[field] !== value, `${key}: ${field} already reads ${value} in the fixture`);
    }
  }
  assertEquals(Object.keys(RULED).length, 4);
});

Deno.test("CUSTODY_LADDERS: a Buy in transit_inbound is live and not owned (ruling 224, pinned explicitly)", () => {
  const stage = stageOfRetired("inbound", "transit_inbound");
  assertEquals(stage, "transit_to_holder");
  assertEquals(stageLive("inbound", "sale", stage), true);
  assertEquals(stageOwned("inbound", "sale", stage), false);
});

Deno.test("CUSTODY_LADDERS: the outbound table equals today's predicates on every stage, for every booking type", () => {
  for (const type of BOOKING_TYPES) {
    for (const key of CUSTODY_STAGES) {
      const stage = key;
      const booking = { type, breakdown: fullBookingBreakdown({ [key]: 2 }) };
      const where = `${type} ${key}`;
      assertEquals(stageOwned("outbound", type, stage), ownsKey(type, key), `${where} owns`);
      assertEquals(stageCloses("outbound", type, stage), isBookingClosed(booking), `${where} closed`);
      assertEquals(stageLive("outbound", type, stage) ? 2 : 0, liveCustody(booking), `${where} live`);
      assertEquals(stageIsHistory(stage), hasCustodyHistory(booking), `${where} history`);
    }
  }
});

Deno.test("CUSTODY_LADDERS: the history stages are the history keys, one vocabulary on both ladders", () => {
  assertEquals(CUSTODY_STAGES.filter((s) => stageIsHistory(s)), [...CUSTODY_HISTORY_KEYS]);
});

Deno.test("CUSTODY_LADDERS: every stage's label is the ladder's stage label", () => {
  for (const stage of CUSTODY_STAGES) {
    assertEquals(CUSTODY_LADDERS.outbound.stages[stage].label, OUTBOUND_STAGE_LABELS[stage], stage);
    assertEquals(CUSTODY_LADDERS.inbound.stages[stage].label, INBOUND_STAGE_LABELS[stage], stage);
  }
});

Deno.test("CUSTODY_LADDERS: building_place is in PLACE_KINDS and contains today's place kinds for every key mapped to it", () => {
  const check = (ladder: "outbound" | "inbound", key: string, stage: CustodyStage, old: readonly string[]) => {
    const place = CUSTODY_LADDERS[ladder].stages[stage].building_place;
    for (const k of old) assert(place.some((p) => p === k), `${ladder} ${key} → ${stage}: ${k} not in [${place}]`);
  };
  for (const key of CUSTODY_STAGES) check("outbound", key, key, CUSTODY_PLACE_KINDS[key]);
  for (const key of CUSTODY_STAGES) check("inbound", key, key, INBOUND_CUSTODY_PLACE_KINDS[key]);
  for (const ladder of BOOKING_LADDERS) {
    for (const stage of CUSTODY_STAGES) {
      const place = CUSTODY_LADDERS[ladder].stages[stage].building_place;
      assert(place.length > 0, `${ladder} ${stage}: no place`);
      for (const k of place) assert(PLACE_KINDS.some((p) => p === k), `${ladder} ${stage}: ${k}`);
    }
  }
});

Deno.test("CUSTODY_LADDERS: side ↔ ladder is a bijection", () => {
  const sides = BOOKING_LADDERS.map((l) => CUSTODY_LADDERS[l].side);
  assertEquals([...sides].sort(), [...SIDES].sort());
});

Deno.test("CUSTODY_LADDERS: off-chain stages state closure and origin; chain stages state neither", () => {
  for (const ladder of BOOKING_LADDERS) {
    for (const stage of CUSTODY_STAGES) {
      const e = CUSTODY_LADDERS[ladder].stages[stage];
      const onChain = LADDER_CHAIN.some((c) => c === stage);
      assertEquals(e.closes === null, onChain, `${ladder} ${stage} closes`);
      assertEquals(e.origin === null, onChain, `${ladder} ${stage} origin`);
      assertEquals(e.reason === null, onChain, `${ladder} ${stage} reason`);
    }
  }
});

Deno.test("CUSTODY_LADDERS: kept_separate is the Sided registry", () => {
  assertEquals(CUSTODY_LADDERS.kept_separate, KEPT_SEPARATE);
});

Deno.test("RECORD_STAGES: a record's reason names every stage its units may be at, the ended one included (C18)", () => {
  for (const ladder of ["outbound", "inbound"] as const) {
    for (const [reason, stages] of Object.entries(RECORD_STAGES)) {
      assertEquals([...stages], CUSTODY_STAGES.filter((s) => CUSTODY_LADDERS[ladder].stages[s].reason === reason), `${ladder} ${reason}`);
    }
  }
  assertEquals(Object.values(RECORD_STAGES).flat().sort(), [...OFF_CHAIN_STAGES].sort());
});

Deno.test("stageBlocksCancel: the cells, by hand (rulings 212, 347)", () => {
  const blocks = (ladder: "outbound" | "inbound", type: "rental" | "sale") => CUSTODY_STAGES.filter((s) => stageBlocksCancel(ladder, type, s));
  assertEquals(blocks("outbound", "rental"), ["transit_to_holder", "staged", "held", "transit_to_owner", "lost", "damaged", "lost_unrecovered", "damaged_settled"]);
  assertEquals(blocks("outbound", "sale"), ["transit_to_holder", "staged", "held", "transit_to_owner", "lost", "damaged", "lost_unrecovered", "damaged_settled"]);
  const inbound = ["transit_to_holder", "staged", "held", "transit_to_owner", "lost", "damaged", "cleaning", "maintenance", "lost_unrecovered", "damaged_settled"];
  assertEquals(blocks("inbound", "rental"), inbound);
  assertEquals(blocks("inbound", "sale"), inbound);
});
