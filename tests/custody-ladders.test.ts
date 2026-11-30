/**
 * `CUSTODY_LADDERS` (`schemas/custody-ladders.ts`, custody unification W1 step
 * C3): every predicate it derives equals today's answer, read from C1's frozen
 * fixture through the table's own old→new key map, on every REACHABLE cell.
 * Reachability is measured from the fixture's recorded steps, not asserted.
 */
import { assert, assertEquals } from "@std/assert";
import {
  BOOKING_BREAKDOWN_KEYS,
  BOOKING_BREAKDOWN_LABELS,
  BOOKING_LADDERS,
  type BookingBreakdownKeyType,

  CUSTODY_HISTORY_KEYS,
  CUSTODY_PLACE_KINDS,
  INBOUND_BREAKDOWN_KEYS,
  INBOUND_BREAKDOWN_LABELS,
  INBOUND_CUSTODY_PLACE_KINDS,
  INBOUND_HISTORY_KEYS,
  ownsKey,
  PLACE_KINDS,
  SIDES,
} from "../src/schemas/mod.ts";
import {
  CUSTODY_LADDERS,
  CUSTODY_STAGES,
  type CustodyStage,
  KEPT_SEPARATE,
  LADDER_CHAIN,
  stageCloses,
  stageIsHistory,
  stageLive,
  stageOwned,
} from "../src/schemas/mod.ts";
import { fullBookingBreakdown, hasCustodyHistory, isBookingClosed, liveCustody } from "../src/utils/bookings.ts";
import { COMPONENT_TYPES } from "../src/schemas/common.ts";
import type { CustodyBaseline } from "./helpers/custody-baseline.ts";

const FIXTURE: CustodyBaseline = JSON.parse(
  await Deno.readTextFile(new URL("./fixtures/custody-baseline.json", import.meta.url)),
);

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

/**
 * The cells NOT pinned, a subset of {@link UNREACHABLE}: where the table states
 * the W2 meaning rather than today's. Every other cell, reachable or not, is
 * pinned. A Buy past `held` (ruling 227's return to vendor) and a settled-lost
 * Buy have no answer today worth freezing: today's predicates refuse to place
 * a Buy there at all.
 */
const NOT_PINNED: Readonly<Record<string, readonly string[]>> = {
  "inbound:sale": ["transit_outbound", "sent_back", "lost"],
};

const OUTBOUND_PLAN = ["quoted", "reserved"];
const INBOUND_PLAN = ["quoted", "ordered"];

Deno.test("CUSTODY_LADDERS: the reachable cells are measured, and the unpinned ones are unreachable", () => {
  for (const [cell, keys] of Object.entries(NOT_PINNED)) {
    for (const k of keys) assert(UNREACHABLE[cell].includes(k), `${cell} ${k} is reachable, so it must be pinned`);
  }
  for (const type of ["rental", "sale"] as const) {
    const out = reachable(FIXTURE.outbound[type], OUTBOUND_PLAN);
    assertEquals(BOOKING_BREAKDOWN_KEYS.filter((k) => !out.has(k)), [...UNREACHABLE[`outbound:${type}`]], `outbound ${type}`);
    const inb = reachable(FIXTURE.inbound[type], INBOUND_PLAN);
    assertEquals(INBOUND_BREAKDOWN_KEYS.filter((k) => !inb.has(k)), [...UNREACHABLE[`inbound:${type}`]], `inbound ${type}`);
  }
});

Deno.test("CUSTODY_LADDERS: outbound ownership, closure, live custody and history equal C1's fixture on every reachable cell", () => {
  const ladder = CUSTODY_LADDERS.outbound;
  for (const type of ["rental", "sale"] as const) {
    const map = ladder.key_map[type];
    for (const [shape, cell] of Object.entries(FIXTURE.outbound[type])) {
      const units = Object.entries(shapeUnits(shape)).map(([k, n]) => ({ stage: map[k as BookingBreakdownKeyType], n }));
      const where = `outbound ${type} ${shape}`;
      if (cell.owns !== null) assertEquals(stageOwned("outbound", type, units[0].stage), cell.owns, `${where} owns`);
      assertEquals(units.every((u) => stageCloses("outbound", type, u.stage)), cell.closed, `${where} closed`);
      assertEquals(units.reduce((s, u) => s + (stageLive("outbound", type, u.stage) ? u.n : 0), 0), cell.live, `${where} live`);
      assertEquals(units.some((u) => stageIsHistory(u.stage)), cell.history, `${where} history`);
    }
  }
});

Deno.test("CUSTODY_LADDERS: inbound ownership, terminality, live keys, closure and live custody equal C1's fixture on every reachable cell", () => {
  const ladder = CUSTODY_LADDERS.inbound;
  for (const type of ["rental", "sale"] as const) {
    const map = ladder.key_map[type];
    for (const [shape, cell] of Object.entries(FIXTURE.inbound[type])) {
      const keys = Object.keys(shapeUnits(shape));
      if (keys.some((k) => (NOT_PINNED[`inbound:${type}`] ?? []).includes(k))) continue;
      const units = Object.entries(shapeUnits(shape)).map(([k, n]) => ({ stage: map[k as keyof typeof map], n }));
      const where = `inbound ${type} ${shape}`;
      if (cell.owns !== null) assertEquals(stageOwned("inbound", type, units[0].stage), cell.owns, `${where} owns`);
      if (cell.terminal !== null) assertEquals(stageCloses("inbound", type, units[0].stage), cell.terminal, `${where} terminal`);
      if (cell.live_key !== null) assertEquals(stageLive("inbound", type, units[0].stage), cell.live_key, `${where} live key`);
      assertEquals(units.every((u) => stageCloses("inbound", type, u.stage)), cell.closed, `${where} closed`);
      assertEquals(units.reduce((s, u) => s + (stageLive("inbound", type, u.stage) ? u.n : 0), 0), cell.live, `${where} live`);
    }
  }
});

Deno.test("CUSTODY_LADDERS: a Buy in transit_inbound is live and not owned (ruling 224, pinned explicitly)", () => {
  const stage = CUSTODY_LADDERS.inbound.key_map.sale.transit_inbound;
  assertEquals(stage, "transit_to_holder");
  assertEquals(stageLive("inbound", "sale", stage), true);
  assertEquals(stageOwned("inbound", "sale", stage), false);
});

Deno.test("CUSTODY_LADDERS: outbound service and surcharge equal today's predicates on every key (the fixture covers rental and sale only)", () => {
  for (const type of COMPONENT_TYPES) {
    for (const key of BOOKING_BREAKDOWN_KEYS) {
      const stage = CUSTODY_LADDERS.outbound.key_map[type][key];
      const booking = { type, breakdown: fullBookingBreakdown({ [key]: 2 }) };
      const where = `${type} ${key}`;
      assertEquals(stageOwned("outbound", type, stage), ownsKey(type, key), `${where} owns`);
      assertEquals(stageCloses("outbound", type, stage), isBookingClosed(booking), `${where} closed`);
      assertEquals(stageLive("outbound", type, stage) ? 2 : 0, liveCustody(booking), `${where} live`);
      assertEquals(stageIsHistory(stage), hasCustodyHistory(booking), `${where} history`);
    }
  }
});

Deno.test("CUSTODY_LADDERS: the history stages are today's history keys through the map, on both ladders", () => {
  for (const type of COMPONENT_TYPES) {
    const map = CUSTODY_LADDERS.outbound.key_map[type];
    assertEquals(BOOKING_BREAKDOWN_KEYS.filter((k) => stageIsHistory(map[k])), [...CUSTODY_HISTORY_KEYS], type);
  }
  for (const type of ["rental", "sale"] as const) {
    const map = CUSTODY_LADDERS.inbound.key_map[type];
    assertEquals(INBOUND_BREAKDOWN_KEYS.filter((k) => stageIsHistory(map[k])), [...INBOUND_HISTORY_KEYS], type);
  }
});

Deno.test("CUSTODY_LADDERS: each key map is total over today's keys and never maps two keys to one stage", () => {
  for (const [type, map] of Object.entries(CUSTODY_LADDERS.outbound.key_map)) {
    assertEquals(Object.keys(map).sort(), [...BOOKING_BREAKDOWN_KEYS].sort(), type);
    assertEquals(new Set(Object.values(map)).size, BOOKING_BREAKDOWN_KEYS.length, type);
  }
  for (const [type, map] of Object.entries(CUSTODY_LADDERS.inbound.key_map)) {
    assertEquals(Object.keys(map).sort(), [...INBOUND_BREAKDOWN_KEYS].sort(), type);
    assertEquals(new Set(Object.values(map)).size, INBOUND_BREAKDOWN_KEYS.length, type);
  }
});

Deno.test("CUSTODY_LADDERS: every stage's label is today's key label through the map", () => {
  for (const key of BOOKING_BREAKDOWN_KEYS) {
    assertEquals(CUSTODY_LADDERS.outbound.stages[CUSTODY_LADDERS.outbound.key_map.rental[key]].label, BOOKING_BREAKDOWN_LABELS[key], key);
  }
  for (const key of INBOUND_BREAKDOWN_KEYS) {
    assertEquals(CUSTODY_LADDERS.inbound.stages[CUSTODY_LADDERS.inbound.key_map.rental[key]].label, INBOUND_BREAKDOWN_LABELS[key], key);
  }
});

Deno.test("CUSTODY_LADDERS: building_place is in PLACE_KINDS and contains today's place kinds for every key mapped to it", () => {
  const check = (ladder: "outbound" | "inbound", key: string, stage: CustodyStage, old: readonly string[]) => {
    const place = CUSTODY_LADDERS[ladder].stages[stage].building_place;
    for (const k of old) assert(place.includes(k as typeof place[number]), `${ladder} ${key} → ${stage}: ${k} not in [${place}]`);
  };
  for (const key of BOOKING_BREAKDOWN_KEYS) check("outbound", key, CUSTODY_LADDERS.outbound.key_map.rental[key], CUSTODY_PLACE_KINDS[key]);
  for (const key of INBOUND_BREAKDOWN_KEYS) check("inbound", key, CUSTODY_LADDERS.inbound.key_map.rental[key], INBOUND_CUSTODY_PLACE_KINDS[key]);
  for (const ladder of BOOKING_LADDERS) {
    for (const stage of CUSTODY_STAGES) {
      const place = CUSTODY_LADDERS[ladder].stages[stage].building_place;
      assert(place.length > 0, `${ladder} ${stage}: no place`);
      for (const k of place) assert((PLACE_KINDS as readonly string[]).includes(k), `${ladder} ${stage}: ${k}`);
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
      const onChain = (LADDER_CHAIN as readonly string[]).includes(stage);
      assertEquals(e.closes === null, onChain, `${ladder} ${stage} closes`);
      assertEquals(e.origin === null, onChain, `${ladder} ${stage} origin`);
      assertEquals(e.reason === null, onChain, `${ladder} ${stage} reason`);
    }
  }
});

Deno.test("CUSTODY_LADDERS: kept_separate is the Sided registry", () => {
  assertEquals(CUSTODY_LADDERS.kept_separate, KEPT_SEPARATE);
});
