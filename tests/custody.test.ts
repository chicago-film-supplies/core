/**
 * The custody ruleset (`schemas/custody.ts` + `utils/custody.ts`).
 *
 * Four questions, and each is asked of the WHOLE population rather than a
 * worked example, because the defect this module replaces was three copies of
 * one rule that each looked right on its own:
 *
 * 1. Does every row agree with `MOVEMENT_CONTRACTS`? (the table cannot name a
 *    movement whose places or axes contradict its custody pair)
 * 2. Does `decomposeCustodyDelta` reproduce the api's `deriveCustodyTransitions`
 *    over every reachable pair at quantity 4? (parity with the frozen oracle)
 * 3. Does `applyCustodyActions` land every matched decomposition exactly on its
 *    target? (the two functions agree with each other)
 * 4. Do the manager's 24 `bookingTransitions` cases still hold — with the one
 *    that the G1 ruling turns into a refusal?
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import { z } from "zod";
import {
  type Booking,
  type BookingBreakdown,
  type CustodyStage,
  emptyBookingBreakdown,
  emptyBookingUnitSets,
  BookingAction,
  BookingActions,
  BookingUpdate,
  BulkBookingUpdateInput,
  CUSTODY_PLACE_KINDS,
  CUSTODY_RULE_IDS,
  CUSTODY_RULES,
  type CustodyRuleId,
  custodyRule,
  INBOUND_CUSTODY_PLACE_KINDS,
  INBOUND_CUSTODY_RULE_IDS,
  INBOUND_CUSTODY_RULES,
  inboundCustodyRule,
  isLossUndo,
  MOVEMENT_CONTRACTS,
  MOVEMENT_UNDOES,
  type MovementTypeType,
  CUSTODY_STAGES,
  PLAN_STAGES,
  BOOKING_UNIT_BUCKETS,
  CUSTODY_HISTORY_KEYS,
  markReasonOf,
  MOVEMENT_TYPES,
  OUT_OF_SERVICE_KEYS,
  OWNED_KEYS_BY_TYPE,
  ownsKey,
  OOS_BREAKDOWN_KEYS,
  type OOSBreakdown,
  type OOSReasonType,
  type OOSUnitsType,
  stageOwned,
  UpdateBookingInput,
} from "../src/schemas/mod.ts";
import { deriveLadderStatus } from "../src/utils/custody-status.ts";
import {
  applyCustodyActions,
  canonicalLossUndos,
  canEditServiceBreakdown,
  CustodyRefusal,
  custodyActionsFor,
  custodyMovementTypes,
  custodyOfferSources,
  custodyPlaces,
  isReleasingRewind,
  type LossRecordView,
  planReclassification,
  reclassifyRefusal,
  recordOwner,
  lossUndoRefusal,
  splitLeadingReleases,
  undoableFromRecords,
  custodyRuleForMovement,
  decomposeCustodyDelta,
  expandCustodyOffer,
  extensionUndoRefusal,
  INBOUND_REBOOK,
  rebookProblems,
  planCustodyTransfer,
  substitutionCapacity,
  getCustodyRulesMarkdown,
  serviceBreakdownViolation,
  serviceBucketBounds,
  serviceMovesFor,
  serviceUnitMovesFor,
} from "../src/utils/custody.ts";
import { deriveOOSStatus } from "../src/utils/out-of-service.ts";
import { oosConsumes } from "../src/utils/stock.ts";
import * as oracle from "./helpers/custody-oracle.ts";

/** Every key stated, as `applyCustodyActions` returns it. */
function bd(partial: Partial<BookingBreakdown>): BookingBreakdown {
  return {
    quoted: 0, committed: 0, staged: 0, held: 0, ended: 0, lost: 0, damaged: 0, cleaning: 0, maintenance: 0, transit_to_holder: 0, transit_to_owner: 0, lost_unrecovered: 0,
    ...partial,
  };
}

function booking(
  quantity: number,
  breakdown: Partial<BookingBreakdown>,
  status: Booking["status"] = "committed",
  type: Booking["type"] = "rental",
) {
  return { type, quantity, status, breakdown: bd(breakdown) };
}

/** The row every action in this file acts for (ruling 65a: an action names its row). */
const ROW = ["9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48", "testprod100000000000"];

const shape = (ts: { type: string; from: string; to: string; quantity: number }[]) =>
  ts.map((t) => `${t.type}:${t.from}→${t.to}×${t.quantity}`);

/** Every breakdown over the six fulfillment keys summing to `q`. */
function statesAt(
  q: number,
  KEYS: readonly CustodyStage[] = ["committed", "staged", "held", "ended", "lost", "damaged"],
): BookingBreakdown[] {
  const states: BookingBreakdown[] = [];
  const walk = (i: number, left: number, acc: Partial<BookingBreakdown>) => {
    if (i === KEYS.length) {
      if (left === 0) states.push(bd(acc));
      return;
    }
    for (let n = 0; n <= left; n++) walk(i + 1, left - n, { ...acc, [KEYS[i]]: n });
  };
  walk(0, q, {});
  return states;
}

function replay(prev: BookingBreakdown, ts: { from: CustodyStage; to: CustodyStage; quantity: number }[]) {
  const out = { ...prev };
  for (const t of ts) {
    out[t.from] -= t.quantity;
    out[t.to] += t.quantity;
  }
  return out;
}

// ── 1. the table ─────────────────────────────────────────────────────

Deno.test("custody - CUSTODY_RULE_IDS and the table's ids are the same set, both ways", () => {
  const ids = CUSTODY_RULES.map((r) => r.id);
  assertEquals(new Set(ids).size, ids.length, "a rule id repeats");
  assertEquals([...ids].sort(), [...CUSTODY_RULE_IDS].sort());
  for (const id of CUSTODY_RULE_IDS) assertEquals(custodyRule(id).id, id);
});

Deno.test("custody - every inverse names a row that points back, with the custody pair swapped", () => {
  for (const r of CUSTODY_RULES) {
    if (r.inverse === null) continue;
    const inv = custodyRule(r.inverse);
    assertEquals(inv.inverse, r.id, `${r.id} ↔ ${inv.id}`);
    assertEquals([inv.from, inv.to], [r.to, r.from], `${r.id}'s inverse does not swap its custody pair`);
  }
});

Deno.test("custody - there is NO row from a pre-departure key into lost or damaged (gap G1)", () => {
  for (const r of CUSTODY_RULES) {
    if (r.to !== "lost" && r.to !== "damaged") continue;
    assert(!["quoted", "committed", "staged"].includes(r.from), `${r.id} reaches ${r.to} from ${r.from}`);
  }
});

Deno.test("custody - every row agrees with MOVEMENT_CONTRACTS", () => {
  const overlaps = (a: readonly string[], b: readonly string[]) => a.some((k) => b.includes(k));
  let checked = 0;
  for (const r of CUSTODY_RULES) {
    for (const [type, arm] of [["rental", r.rental], ["sale", r.sale]] as const) {
      if (!arm?.movement) continue;
      checked++;
      const c = MOVEMENT_CONTRACTS[arm.movement];
      const where = `${r.id} (${type}, ${arm.movement})`;
      const carriesCustody = r.from !== r.to;
      if (carriesCustody) {
        assert(c.custody !== "forbidden", `${where}: the contract forbids a custody pair`);
        assert(c.booking !== "forbidden", `${where}: the contract forbids a booking`);
      } else {
        assert(c.custody !== "required", `${where}: the contract requires a custody pair`);
        assert(c.booking !== "required", `${where}: the contract requires a booking`);
      }
      if (c.places === null && !ownsKey(type, r.from) && !ownsKey(type, r.to)) {
        // Both ends are the customer's (a sale's loss): nothing moves on a CFS shelf.
      } else if (c.places === null) {
        assertEquals([...CUSTODY_PLACE_KINDS[r.from]], ["locations"], `${where}: nothing moves, so from must be a shelf`);
        assertEquals([...CUSTODY_PLACE_KINDS[r.to]], ["locations"], `${where}: nothing moves, so to must be a shelf`);
      } else {
        assert(overlaps(CUSTODY_PLACE_KINDS[r.from], c.places.from), `${where}: ${r.from} is not a place the movement leaves`);
        assert(overlaps(CUSTODY_PLACE_KINDS[r.to], c.places.to), `${where}: ${r.to} is not a place the movement reaches`);
      }
      assertEquals(c.service === "required", r.service !== null, `${where}: the service axis disagrees`);
      if (r.service) assert(r.service.from !== r.service.to, `${where}: a flag must change the reason`);
    }
  }
  assert(checked >= 20, `only ${checked} arms checked — the walk stopped reaching the table`);
});

Deno.test("custody - INBOUND_CUSTODY_RULE_IDS and the inbound table's ids are the same set, both ways", () => {
  const ids = INBOUND_CUSTODY_RULES.map((r) => r.id);
  assertEquals(new Set(ids).size, ids.length, "an inbound rule id repeats");
  assertEquals([...ids].sort(), [...INBOUND_CUSTODY_RULE_IDS].sort());
  for (const id of INBOUND_CUSTODY_RULE_IDS) assertEquals(inboundCustodyRule(id).id, id);
});

Deno.test("custody - every inbound inverse points back, with the custody pair and service axis swapped", () => {
  for (const r of INBOUND_CUSTODY_RULES) {
    if (r.inverse === null) continue;
    const inv = inboundCustodyRule(r.inverse);
    assertEquals(inv.inverse, r.id, `${r.id} ↔ ${inv.id}`);
    assertEquals([inv.from, inv.to], [r.to, r.from], `${r.id}'s inverse does not swap its custody pair`);
    assertEquals(inv.service === null ? null : [inv.service.from, inv.service.to], r.service === null ? null : [r.service.to, r.service.from], `${r.id}'s inverse does not swap its service axis`);
  }
});

Deno.test("custody - every inbound row agrees with MOVEMENT_CONTRACTS", () => {
  const overlaps = (a: readonly string[], b: readonly string[]) => a.some((k) => b.includes(k));
  let checked = 0;
  for (const r of INBOUND_CUSTODY_RULES) {
    assert(r.from !== r.to, `${r.id} moves units between two keys`);
    for (const [type, arm] of [["rental", r.rental], ["sale", r.sale]] as const) {
      if (!arm?.movement) continue;
      checked++;
      const c = MOVEMENT_CONTRACTS[arm.movement];
      const where = `${r.id} (${type}, ${arm.movement})`;
      // One ladder per type (ruling 59): an inbound row writes only inbound types.
      assertEquals(c.booking_ladder, "inbound", `${where}: not an inbound-ladder type`);
      assert(c.custody !== "forbidden", `${where}: the contract forbids a custody pair`);
      assertEquals(c.booking, "required", `${where}: an inbound step always names its booking`);
      if (c.places !== null) {
        assert(overlaps(INBOUND_CUSTODY_PLACE_KINDS[r.from], c.places.from), `${where}: ${r.from} is not a place the movement leaves`);
        assert(overlaps(INBOUND_CUSTODY_PLACE_KINDS[r.to], c.places.to), `${where}: ${r.to} is not a place the movement reaches`);
      }
      assertEquals(c.service === "required", r.service !== null, `${where}: the service axis disagrees`);
      // Cost iff the step crosses ownership: a Buy's receipt costs, a Subrent's never does.
      const crosses = stageOwned("inbound", type, r.from) !== stageOwned("inbound", type, r.to);
      assertEquals(c.cost === "required", crosses, `${where}: cost must be required exactly when ownership changes`);
    }
  }
  assertEquals(checked, 18, "every inbound arm reached");
});

Deno.test("custody - no outbound row writes an inbound type, and no inbound row an outbound one", () => {
  for (const r of CUSTODY_RULES) {
    for (const arm of [r.rental, r.sale]) {
      if (arm?.movement) assert(MOVEMENT_CONTRACTS[arm.movement].booking_ladder !== "inbound", `${r.id} writes ${arm.movement}`);
    }
  }
});

Deno.test("custody - ownership: a line that comes back owns every key, anything else never owns what left with the customer", () => {
  assertEquals(OWNED_KEYS_BY_TYPE.rental, [...CUSTODY_STAGES]);
  for (const t of ["sale", "service", "surcharge"] as const) {
    assertEquals(OWNED_KEYS_BY_TYPE[t], ["quoted", "committed", "transit_to_holder", "staged", "ended"], t);
  }
  // The predicate and the table are one answer.
  for (const [t, keys] of Object.entries(OWNED_KEYS_BY_TYPE)) {
    for (const k of keys) assert(ownsKey(t, k), `${t}.${k}`);
  }
});

Deno.test("custody - a movement draws cost exactly when its custody pair crosses ownership, and moves nothing when both ends are unowned", () => {
  let crossing = 0;
  let checked = 0;
  for (const r of CUSTODY_RULES) {
    for (const [type, arm] of [["rental", r.rental], ["sale", r.sale]] as const) {
      if (!arm?.movement) continue;
      checked++;
      const c = MOVEMENT_CONTRACTS[arm.movement];
      const where = `${r.id} (${type}, ${arm.movement})`;
      const crosses = ownsKey(type, r.from) !== ownsKey(type, r.to);
      if (crosses) crossing++;
      assertEquals(c.cost === "required", crosses, `${where}: cost is required iff ownership changes hands`);
      if (!ownsKey(type, r.from) && !ownsKey(type, r.to)) {
        assertEquals(c.places, null, `${where}: units the customer owns are on no CFS shelf`);
      }
    }
  }
  // `sale` and `sale_return` are the two crossings today; zero means the walk stopped reaching them.
  assert(crossing >= 2, `only ${crossing} crossing arms — the cross-check is vacuous`);
  assert(checked >= 20, `only ${checked} arms checked`);
});

Deno.test("custody - the plan and history keys partition the breakdown, and the unit buckets are the history keys", () => {
  assertEquals([...PLAN_STAGES, ...CUSTODY_HISTORY_KEYS].sort(), [...CUSTODY_STAGES].sort());
  assertEquals([...CUSTODY_HISTORY_KEYS].sort(), [...BOOKING_UNIT_BUCKETS]);
});

Deno.test("custody - markReasonOf names every mark's reason and nothing else (G15)", () => {
  const named = Object.fromEntries(
    MOVEMENT_TYPES.filter((t) => markReasonOf(t) !== null).map((t) => [t, markReasonOf(t)]),
  );
  assertEquals(named, { mark_lost: "lost", mark_damaged: "damaged", mark_cleaning: "cleaning", mark_maintenance: "maintenance" });
  // Every out-of-service key has its mark.
  assertEquals(new Set(Object.values(named)), new Set(OUT_OF_SERVICE_KEYS));
});

Deno.test("custody - MOVEMENT_UNDOES agrees with the rule table's inverses, arm for arm", () => {
  // Every undo row's arm writes the undo of what its inverse's arm writes — the
  // movement pair and the rule pair cannot disagree. A `flag` undoes a `flag`
  // (its service axis swaps), so a same-type pair is skipped.
  let checked = 0;
  // Both ladders: the inbound table's undo rows (7a, C4) reach the inbound undos.
  const rows = [
    ...CUSTODY_RULES.map((r) => ({ r, fwd: r.inverse === null ? null : custodyRule(r.inverse) })),
    ...INBOUND_CUSTODY_RULES.map((r) => ({ r, fwd: r.inverse === null ? null : inboundCustodyRule(r.inverse) })),
  ];
  for (const { r, fwd } of rows) {
    if (r.direction !== "undo" || fwd === null) continue;
    for (const type of ["rental", "sale"] as const) {
      const undo = (type === "rental" ? r.rental : r.sale)?.movement;
      const forward = (type === "rental" ? fwd.rental : fwd.sale)?.movement;
      if (!undo || !forward || undo === forward) continue;
      assertEquals((MOVEMENT_UNDOES as Record<string, string>)[undo], forward, `${r.id} (${type})`);
      checked++;
    }
  }
  // And every undo type is reached by some row: none is declared for nothing.
  const reached = new Set(
    [...CUSTODY_RULES, ...INBOUND_CUSTODY_RULES].flatMap((r) => [r.rental?.movement, r.sale?.movement])
      .filter((m) => m != null),
  );
  for (const undo of Object.keys(MOVEMENT_UNDOES)) assert(reached.has(undo as MovementTypeType), `${undo} has no rule`);
  // 13 outbound + 7 inbound (receive_undo ×2, put_away_undo ×2, send_back_undo,
  // settle_lost_undo, settle_damaged_undo; receive_damaged_undo is a flag pair).
  assertEquals(checked, 20);
});

Deno.test("custody - every inverse's places mirror its forward twin's", () => {
  let checked = 0;
  for (const r of CUSTODY_RULES) {
    if (r.inverse === null) continue;
    const fwd = r.rental?.movement ? MOVEMENT_CONTRACTS[r.rental.movement].places : undefined;
    const inv = custodyRule(r.inverse).rental?.movement;
    if (fwd === undefined || !inv) continue;
    const back = MOVEMENT_CONTRACTS[inv].places;
    if (fwd === null) {
      assertEquals(back, null, `${r.id}`);
    } else {
      assertEquals([...back!.from].sort(), [...fwd.to].sort(), `${r.id} → ${r.inverse}`);
      assertEquals([...back!.to].sort(), [...fwd.from].sort(), `${r.id} → ${r.inverse}`);
    }
    checked++;
  }
  assert(checked >= 14, `only ${checked} inverse pairs checked`);
});

Deno.test("custody - the type ↔ custody-pair binding the contracts lack (tests/transaction.test.ts custodyFor)", () => {
  // Every custody-bearing fixture pair in `tests/transaction.test.ts` is a row,
  // and the rows are the only pairs a type may carry.
  const fixture: Array<[MovementTypeType, CustodyStage, CustodyStage, "rental" | "sale"]> = [
    ["prep", "committed", "staged", "rental"],
    ["check_out", "staged", "held", "rental"],
    ["check_in", "held", "ended", "rental"],
    ["mark_damaged", "held", "damaged", "rental"],
    ["mark_lost", "held", "lost", "rental"],
    ["unprep", "staged", "committed", "rental"],
    ["check_out_undo", "held", "staged", "rental"],
    ["check_in_undo", "ended", "held", "rental"],
    ["mark_lost_undo", "lost", "held", "rental"],
    ["mark_damaged_undo", "damaged", "held", "rental"],
    ["sale", "staged", "held", "sale"],
    ["sale_return", "held", "ended", "sale"],
  ];
  for (const [type, from, to, bt] of fixture) {
    assert(custodyRuleForMovement(type, { from, to }, null, bt), `${type} ${from}→${to} has no row`);
  }
  // A check_in carrying any other pair is not a row.
  assertEquals(custodyRuleForMovement("check_in", { from: "staged", to: "ended" }, null, "rental"), null);
  // The flag rows are told apart by their service axis.
  assertEquals(custodyRuleForMovement("flag", { from: "ended", to: "damaged" }, { from: null, to: "damaged" }, "rental")?.id, "flag_damaged_returned");
  assertEquals(custodyRuleForMovement("flag", { from: "cleaning", to: "damaged" }, { from: "cleaning", to: "damaged" }, "rental")?.id, "reclassify_cleaning_to_damaged");
  assertEquals(custodyRuleForMovement("flag", { from: "damaged", to: "ended" }, { from: "damaged", to: null }, "rental")?.id, "flag_damaged_returned_undo");
  // R2's no-custody check-in flag was retired in P4 (none stored in either
  // project, 2026-09-30), so the shape now maps to nothing.
  assertEquals(custodyRuleForMovement("flag", null, { from: null, to: "maintenance" }, "rental"), null);
  // Every arm finds its own row.
  for (const r of CUSTODY_RULES) {
    for (const bt of ["rental", "sale"] as const) {
      const arm = bt === "rental" ? r.rental : r.sale;
      if (!arm?.movement) continue;
      const side = (x: "none" | "damaged" | "cleaning" | "maintenance"): OOSReasonType | null => x === "none" ? null : x;
      const svc = r.service === null ? null : { from: side(r.service.from), to: side(r.service.to) };
      assertEquals(custodyRuleForMovement(arm.movement, { from: r.from, to: r.to }, svc, bt)?.id, r.id, `${r.id} (${bt})`);
    }
  }
});

Deno.test("custody - the rung table names every rule", () => {
  const md = getCustodyRulesMarkdown("outbound");
  for (const r of CUSTODY_RULES) assert(md.includes(`\`${r.id}\``), r.id);
  assertEquals(md.trim().split("\n").length, CUSTODY_RULES.length + 2);
});

Deno.test("custody - each ladder's rung table names its own rules and none of the other's", () => {
  const out = getCustodyRulesMarkdown("outbound");
  const inb = getCustodyRulesMarkdown("inbound");
  assertEquals(inb.trim().split("\n").length, INBOUND_CUSTODY_RULES.length + 2);
  for (const r of INBOUND_CUSTODY_RULES) assert(inb.includes(`| \`${r.id}\` |`), r.id);
  // A shared spelling would hide a crossed table: check row ids, not substrings.
  const rowIds = (md: string) => new Set(md.trim().split("\n").slice(2).map((l) => l.split("|")[1].trim()));
  const outIds = rowIds(out);
  for (const id of rowIds(inb)) assert(!outIds.has(id), `${id} is on both tables`);
  // The arms of a Buy-refused row render as refused, never as a movement.
  assert(inb.includes("| `send_back` | held → ended | `subrent_out` | refused | send_back |"));
});

// ── 2. parity with the api's decomposer ─────────────────────────────

Deno.test("custody - PARITY: decomposeCustodyDelta ≡ deriveCustodyTransitions over every rental pair at quantity 4", () => {
  const states = statesAt(4);
  let checked = 0;
  let unmatched = 0;
  let twoOrigin = 0;
  for (const prev of states) {
    for (const next of states) {
      if (next.lost < prev.lost || next.damaged < prev.damaged) continue;
      checked++;
      const old = oracle.deriveCustodyTransitions(prev, next, "rental");
      const got = decomposeCustodyDelta(prev, next, "rental");
      const pair = `${JSON.stringify(prev)} → ${JSON.stringify(next)}`;
      assertEquals(shape(got.transitions), shape(old), pair);
      const exact = JSON.stringify(replay(prev, old)) === JSON.stringify(next);
      assertEquals(got.matched, exact, `matched disagrees with the oracle's replay: ${pair}`);
      // The api's sweep files the refused two-origin loss family apart from the
      // unmatched count; so does this one, so the two numbers mean the same.
      if (old.filter((t) => t.type === "mark_lost").length === 2) twoOrigin++;
      else if (!got.matched) unmatched++;
    }
  }
  // The populations the api's own sweep pins — so a filter that quietly
  // excluded everything cannot pass.
  assertEquals(checked, 7381);
  assertEquals(unmatched, 3189);
  assertEquals(twoOrigin, 111);
});

Deno.test("custody - PARITY: with canonical loss undos, over every loss-falling rental pair at quantity 4", () => {
  const states = statesAt(4);
  let checked = 0;
  let undershoot = 0;
  for (const prev of states) {
    for (const next of states) {
      if (next.lost >= prev.lost && next.damaged >= prev.damaged) continue;
      checked++;
      const old = oracle.deriveWithLossUndos(prev, next, "rental", oracle.canonicalLossUndos(prev, next));
      const got = decomposeCustodyDelta(prev, next, "rental", canonicalLossUndos(prev, next));
      const pair = `${JSON.stringify(prev)} → ${JSON.stringify(next)}`;
      assertEquals(shape(got.transitions), shape(old), pair);
      const landed = replay(prev, old);
      if (landed.lost !== next.lost || landed.damaged !== next.damaged) undershoot++;
      assertEquals(got.matched, JSON.stringify(landed) === JSON.stringify(next), pair);
    }
  }
  assertEquals(checked, 8495);
  assertEquals(undershoot, 1162);
});

Deno.test("custody - a sale decomposes exactly as a rental does, through its own arms, wherever it has one (decision 5)", () => {
  // The frozen api oracle refused every sale rewind; decision 5 made them typed
  // reversals. So the oracle for a sale is now the RENTAL decomposition: same
  // pairing, same steps, each step's movement read off the sale arm — and a
  // delta that needs a rule the sale lacks (a shelf loss, a flag) is unmatched.
  const states = statesAt(3);
  let same = 0;
  let refused = 0;
  for (const prev of states) {
    for (const next of states) {
      const rental = decomposeCustodyDelta(prev, next, "rental");
      const sale = decomposeCustodyDelta(prev, next, "sale");
      const pair = `${JSON.stringify(prev)} → ${JSON.stringify(next)}`;
      if (rental.steps.some((st) => custodyRule(st.rule).sale === null)) {
        assertEquals(sale.matched, false, pair);
        refused++;
        continue;
      }
      assertEquals(sale.steps, rental.steps, pair);
      assertEquals(sale.matched, rental.matched, pair);
      assertEquals(
        sale.transitions.map((t) => t.type),
        sale.steps.map((st) => custodyRule(st.rule).sale!.movement).filter((m) => m !== null),
        pair,
      );
      same++;
    }
  }
  assert(same > 1000 && refused > 100, `same ${same}, refused ${refused}`);
  // The rewinds and losses that wrote nothing before now write their movements.
  assertEquals(shape(decomposeCustodyDelta(bd({ held: 2 }), bd({ staged: 2 }), "sale").transitions), ["sale_undo:held→staged×2"]);
  assertEquals(shape(decomposeCustodyDelta(bd({ held: 2 }), bd({ held: 1, lost: 1 }), "sale").transitions), ["sale_lost:held→lost×1"]);
});

Deno.test("custody - a service or surcharge booking decomposes to nothing", () => {
  const got = decomposeCustodyDelta(bd({ committed: 2 }), bd({ held: 2 }), "service");
  assertEquals(got, { matched: true, steps: [], transitions: [], residue: { falls: {}, rises: {} } });
});

Deno.test("custody - an unmatched delta reports its residue", () => {
  const got = decomposeCustodyDelta(bd({ staged: 2 }), bd({ ended: 2 }), "rental");
  assertEquals(got.matched, false);
  assertEquals(got.residue, { falls: { staged: 2 }, rises: { ended: 2 } });
  assertEquals(decomposeCustodyDelta(bd({ committed: 1 }), bd({ lost: 1 }), "rental").residue, {
    falls: { committed: 1 },
    rises: { lost: 1 },
  });
});

// ── 3. apply ≡ decompose ─────────────────────────────────────────────

Deno.test("custody - applying every matched decomposition lands exactly on next, with the same movements", () => {
  const states = statesAt(3);
  let applied = 0;
  let refusedTwoOrigin = 0;
  for (const type of ["rental", "sale"] as const) {
    for (const prev of states) {
      for (const next of states) {
        const undos = type === "rental" ? canonicalLossUndos(prev, next) : [];
        const d = decomposeCustodyDelta(prev, next, type, undos);
        if (!d.matched || d.steps.length === 0) continue;
        const b = booking(3, prev, "active", type);
        try {
          const r = applyCustodyActions(b, d.steps.map((st) => ({ ...st, path_source_item: ROW })));
          assertEquals(r.breakdown, next, `${type} ${JSON.stringify(prev)} → ${JSON.stringify(next)}`);
          assertEquals(shape(r.transitions), shape(d.transitions));
          applied++;
        } catch (e) {
          // Two loss marks (or undos) of one type from two places are one
          // movement id twice: the wire refuses them, and so does apply.
          assert(e instanceof CustodyRefusal, String(e));
          assert(/same "(mark_lost|mark_lost_undo|flag)" movement/.test(e.message), e.message);
          refusedTwoOrigin++;
        }
      }
    }
  }
  assert(applied > 1000, `only ${applied} applied`);
  assert(refusedTwoOrigin > 0);
});

Deno.test("custody - apply refuses a short source bucket rather than clamping (the lost-update bug)", () => {
  const b = booking(3, { held: 1, ended: 2 }, "active");
  assertThrows(() => applyCustodyActions(b, [{ rule: "check_in", path_source_item: ROW, quantity: 2 }]), CustodyRefusal, "holds 1");
});

Deno.test("custody - apply refuses a sale's shelf loss and a pre-departure loss", () => {
  assertThrows(
    () => applyCustodyActions(booking(2, { ended: 2 }, "active", "sale"), [{ rule: "mark_lost_returned", path_source_item: ROW, quantity: 1 }]),
    CustodyRefusal,
    "cannot take",
  );
  assertThrows(
    () => applyCustodyActions(booking(2, { committed: 2 }), [{ rule: "mark_lost", path_source_item: ROW, quantity: 1 }]),
    CustodyRefusal,
    "from held",
  );
});

Deno.test("custody - a sale's loss writes a custody-only movement, and its rewind a typed reversal (G6, decision 5)", () => {
  const r = applyCustodyActions(booking(2, { held: 2 }, "active", "sale"), [{ rule: "mark_lost", path_source_item: ROW, quantity: 1 }]);
  assertEquals(r.breakdown, bd({ held: 1, lost: 1 }));
  assertEquals(shape(r.transitions), ["sale_lost:held→lost×1"]);
  const back = applyCustodyActions(booking(2, { held: 2 }, "active", "sale"), [{ rule: "check_out_undo", path_source_item: ROW, quantity: 2 }]);
  assertEquals(shape(back.transitions), ["sale_undo:held→staged×2"]);
  assertEquals(back.status, "staged");
});

Deno.test("custody - every row moves units between two breakdown keys", () => {
  // R2's `flag_returned` was the one `from === to` row, and `custodyRuleForMovement`
  // no longer has a no-custody branch to match one.
  for (const r of CUSTODY_RULES) assert(r.from !== r.to, `${r.id}: from === to`);
});

Deno.test("custody - flag after return (G2): check in 3, flag 2 cleaning in the same save; the unflagged bound holds", () => {
  const b = booking(3, { held: 3 }, "active");
  const r = applyCustodyActions(b, [
    { rule: "check_in", path_source_item: ROW, quantity: 3 },
    { rule: "flag_cleaning_returned", path_source_item: ROW, quantity: 2 },
  ]);
  assertEquals(r.breakdown, bd({ ended: 1, cleaning: 2 }));
  assertEquals(r.status, "complete");
  assertEquals(r.transitions.map((t) => [t.type, t.service]), [
    ["check_in", null],
    ["flag", { from: null, to: "cleaning" }],
  ]);
  // Flagging already-returned units, net of those already flagged.
  const back = booking(3, { ended: 3 }, "complete");
  assertThrows(
    () => applyCustodyActions(back, [{ rule: "flag_maintenance_returned", path_source_item: ROW, quantity: 2 }], { unflaggedReturned: 1 }),
    CustodyRefusal,
    "only 1",
  );
  // Cleaning and maintenance in one save are two movement slots.
  const both = applyCustodyActions(back, [
    { rule: "flag_cleaning_returned", path_source_item: ROW, quantity: 1 },
    { rule: "flag_maintenance_returned", path_source_item: ROW, quantity: 1 },
  ]);
  assertEquals(both.transitions.length, 2);
});

Deno.test("custody - a loss undo after a forward step is refused", () => {
  const b = booking(3, { held: 1, lost: 2 }, "active");
  assertThrows(
    () => applyCustodyActions(b, [{ rule: "check_in", path_source_item: ROW, quantity: 1 }, { rule: "mark_lost_undo", path_source_item: ROW, quantity: 1 }]),
    CustodyRefusal,
    "before every forward",
  );
});

// ── 4. the manager's 24 cases (manager tests/utils/bookingTransitions.test.ts) ──

Deno.test("custody - manager cases: forward", async (t) => {
  await t.step("full prep → prepped", () => {
    const r = applyCustodyActions(booking(3, { committed: 3 }), [{ rule: "prep", path_source_item: ROW, quantity: 3 }]);
    assertEquals([r.breakdown.committed, r.breakdown.staged, r.status], [0, 3, "staged"]);
  });
  await t.step("partial prep → part-prepped", () => {
    const r = applyCustodyActions(booking(3, { committed: 3 }), [{ rule: "prep", path_source_item: ROW, quantity: 2 }]);
    assertEquals([r.breakdown.committed, r.breakdown.staged, r.status], [1, 2, "part_staged"]);
  });
  await t.step("full checkout → active", () => {
    const r = applyCustodyActions(booking(3, { staged: 3 }, "staged"), [{ rule: "check_out", path_source_item: ROW, quantity: 3 }]);
    assertEquals([r.breakdown.staged, r.breakdown.held, r.status], [0, 3, "active"]);
  });
  await t.step("partial checkout → active", () => {
    const r = applyCustodyActions(booking(3, { staged: 3 }, "staged"), [{ rule: "check_out", path_source_item: ROW, quantity: 1 }]);
    assertEquals([r.breakdown.staged, r.breakdown.held, r.status], [2, 1, "active"]);
  });
  await t.step("full return → complete", () => {
    const r = applyCustodyActions(booking(3, { held: 3 }, "active"), [{ rule: "check_in", path_source_item: ROW, quantity: 3 }]);
    assertEquals([r.breakdown.held, r.breakdown.ended, r.status], [0, 3, "complete"]);
  });
  await t.step("partial return keeps active", () => {
    const r = applyCustodyActions(booking(3, { held: 3 }, "active"), [{ rule: "check_in", path_source_item: ROW, quantity: 1 }]);
    assertEquals([r.breakdown.held, r.breakdown.ended, r.status], [2, 1, "active"]);
  });
  await t.step("Mark Lost splits into lost", () => {
    const r = applyCustodyActions(booking(3, { held: 3 }, "active"), [{ rule: "mark_lost", path_source_item: ROW, quantity: 1 }]);
    assertEquals([r.breakdown.held, r.breakdown.lost, r.breakdown.ended, r.status], [2, 1, 0, "active"]);
  });
  await t.step("Mark Damaged splits into damaged", () => {
    const r = applyCustodyActions(booking(3, { held: 3 }, "active"), [{ rule: "mark_damaged", path_source_item: ROW, quantity: 1 }]);
    assertEquals([r.breakdown.damaged, r.breakdown.held, r.status], [1, 2, "active"]);
  });
  await t.step("returned + lost + damaged counts toward complete", () => {
    const r = applyCustodyActions(booking(3, { held: 1, ended: 1, lost: 1 }, "active"), [{ rule: "mark_damaged", path_source_item: ROW, quantity: 1 }]);
    assertEquals([r.breakdown.damaged, r.status], [1, "complete"]);
  });
  await t.step("🔴 Mark Lost from reserved is now REFUSED (gap G1) — the manager moved reserved → lost", () => {
    assertThrows(() => applyCustodyActions(booking(3, { committed: 3 }), [{ rule: "mark_lost", path_source_item: ROW, quantity: 1 }]), CustodyRefusal);
    assertEquals(
      custodyActionsFor(booking(3, { committed: 3 }), { canPrepCheckout: true }).some((o) => o.rule === "mark_lost"),
      false,
    );
  });
  await t.step("Check Out from reserved is prep + check_out → active", () => {
    const b = booking(3, { committed: 3 });
    const actions = expandCustodyOffer(b, { rule: "check_out" }, 3, ROW);
    assertEquals(actions, [{ rule: "prep", path_source_item: ROW, quantity: 3 }, { rule: "check_out", path_source_item: ROW, quantity: 3 }]);
    const r = applyCustodyActions(b, actions);
    assertEquals([r.breakdown.committed, r.breakdown.held, r.status], [0, 3, "active"]);
  });
  await t.step("preserves the breakdown sum", () => {
    const r = applyCustodyActions(booking(5, { committed: 5 }), [{ rule: "prep", path_source_item: ROW, quantity: 3 }]);
    assertEquals(Object.values(r.breakdown).reduce((a, b) => a + b, 0), 5);
  });
  await t.step("rejects qty larger than the source bucket", () => {
    assertThrows(
      () => applyCustodyActions(booking(3, { committed: 1, staged: 2 }), [{ rule: "prep", path_source_item: ROW, quantity: 2 }]),
      CustodyRefusal,
      "committed, which holds 1",
    );
  });
  await t.step("rejects a zero quantity", () => {
    assertThrows(() => applyCustodyActions(booking(3, { committed: 3 }), [{ rule: "prep", path_source_item: ROW, quantity: 0 }]), CustodyRefusal, "positive");
  });
});

Deno.test("custody - manager cases: regression", async (t) => {
  const run = (b: ReturnType<typeof booking>, rule: CustodyRuleId, q: number) => applyCustodyActions(b, [{ rule, quantity: q, path_source_item: ROW }]);
  await t.step("undo a full check-out → prepped", () => {
    const r = run(booking(3, { held: 3 }, "active"), "check_out_undo", 3);
    assertEquals([r.breakdown.held, r.breakdown.staged, r.status], [0, 3, "staged"]);
  });
  await t.step("undo a partial check-out stays active", () => {
    const r = run(booking(3, { held: 3 }, "active"), "check_out_undo", 1);
    assertEquals([r.breakdown.held, r.breakdown.staged, r.status], [2, 1, "active"]);
  });
  await t.step("undo a full prep → reserved", () => {
    const r = run(booking(3, { staged: 3 }, "staged"), "unprep", 3);
    assertEquals([r.breakdown.staged, r.breakdown.committed, r.status], [0, 3, "committed"]);
  });
  await t.step("undo a partial prep → part-prepped", () => {
    const r = run(booking(3, { staged: 3 }, "staged"), "unprep", 1);
    assertEquals([r.breakdown.staged, r.breakdown.committed, r.status], [2, 1, "part_staged"]);
  });
  await t.step("undo a return → active", () => {
    const r = run(booking(3, { ended: 3 }, "complete"), "check_in_undo", 3);
    assertEquals([r.breakdown.ended, r.breakdown.held, r.status], [0, 3, "active"]);
  });
  await t.step("undo lost → active even with some still terminal", () => {
    const r = run(booking(3, { ended: 1, lost: 2 }, "complete"), "mark_lost_undo", 1);
    assertEquals([r.breakdown.lost, r.breakdown.held, r.status], [1, 1, "active"]);
  });
  await t.step("undo damaged → out", () => {
    const r = run(booking(3, { damaged: 3 }, "complete"), "mark_damaged_undo", 2);
    assertEquals([r.breakdown.damaged, r.breakdown.held, r.status], [1, 2, "active"]);
  });
  await t.step("preserves the breakdown sum", () => {
    const r = run(booking(5, { held: 5 }, "active"), "check_out_undo", 3);
    assertEquals(Object.values(r.breakdown).reduce((a, b) => a + b, 0), 5);
  });
  await t.step("rejects qty larger than the source bucket", () => {
    assertThrows(() => run(booking(3, { held: 1 }, "active"), "check_out_undo", 2), CustodyRefusal, "held, which holds 1");
  });
  await t.step("rejects a zero quantity", () => {
    assertThrows(() => run(booking(3, { held: 3 }, "active"), "check_out_undo", 0), CustodyRefusal, "positive");
  });
});

Deno.test("custody - ONE status rule: a mixed booking reads off its breakdown, not the action taken", () => {
  // `quantity` stays in the call sites as the booking's size; the one status
  // function reads the units off the stages (ruling 223), and each case's
  // stages sum to it.
  const status = (breakdown: Partial<BookingBreakdown>, _quantity: number, type: Booking["type"] = "rental") =>
    deriveLadderStatus("outbound", { type, breakdown: bd(breakdown) });
  // The manager's forward rule said part-prepped here; the breakdown says units are out.
  assertEquals(status({ committed: 1, staged: 1, held: 1 }, 3), "active");
  // Mixed plan keys read as the further one.
  assertEquals(status({ quoted: 1, committed: 1 }, 2), "committed");
  assertEquals(status({ quoted: 2 }, 2), "quoted");
  // Units back while others were never prepped: custody moved and is not settled.
  assertEquals(status({ ended: 2, committed: 2 }, 4), "active");
  // Decision 9: a sale fully out is the customer's, so nothing is left to do.
  assertEquals(status({ held: 3 }, 3, "sale"), "complete");
  assertEquals(status({ held: 3 }, 3, "rental"), "active");
  assertEquals(status({ held: 2, committed: 1 }, 3, "sale"), "active");
});

Deno.test("custody - deriveLadderStatus (outbound) is total over every breakdown at quantity 3, and agrees with a by-definition oracle", () => {
  const KEYS = ["quoted", "committed", "staged", "held", "ended", "lost", "damaged", "cleaning", "maintenance"] as const;
  let checked = 0;
  // All four outbound types: service and surcharge read like a sale (nothing comes back).
  for (const type of ["rental", "sale", "service", "surcharge"] as const) {
    for (const b of statesAt(3, KEYS)) {
      // The oracle states each row from its own definition, not through isBookingClosed.
      const work = b.quoted + b.committed + b.staged + (type === "rental" ? b.held : 0);
      const pastPrep = b.held + b.ended + b.lost + b.damaged + b.cleaning + b.maintenance;
      const expected = work === 0
        ? "complete"
        : pastPrep > 0
        ? "active"
        : b.staged === 3
        ? "staged"
        : b.staged > 0
        ? "part_staged"
        : b.committed > 0
        ? "committed"
        : "quoted";
      assertEquals(deriveLadderStatus("outbound", { type, breakdown: b }), expected, `${type} ${JSON.stringify(b)}`);
      checked++;
    }
  }
  assertEquals(checked, 4 * 165, "every 9-key breakdown summing to 3, per type");
});

// ── offers ───────────────────────────────────────────────────────────

Deno.test("custody - offers: returned units get Lost, Damaged, Cleaning and Maintenance (G5); natural first", () => {
  const offers = custodyActionsFor(booking(4, { held: 2, ended: 2 }, "active"), { canPrepCheckout: true, unflaggedReturned: 1 });
  assertEquals(offers[0].key, "check_in");
  assertEquals(offers[0].natural, true);
  const byKey = Object.fromEntries(offers.map((o) => [o.key, o.max]));
  assertEquals(byKey["mark_lost_returned"], 2);
  assertEquals(byKey["flag_damaged_returned"], 1);
  // P2b: the buckets' own rows.
  assertEquals(byKey["flag_cleaning_returned"], 1);
  assertEquals(byKey["flag_maintenance_returned"], 1);
  assertEquals(byKey["mark_cleaning"], 2);
  assertEquals(byKey["mark_maintenance"], 2);
  assertEquals(byKey["check_in_undo"], 2);
  assertEquals(offers.filter((o) => o.natural).length, 1);
  assertEquals(new Set(offers.map((o) => o.key)).size, offers.length, "an offer key repeats");
});

Deno.test("custody - offers: prep and check-out are gated on the fulfillment status; returns never are", () => {
  const b = booking(3, { committed: 1, held: 2 }, "active");
  const closed = custodyActionsFor(b, { canPrepCheckout: false }).map((o) => o.key);
  assert(!closed.includes("prep") && !closed.includes("check_out"));
  assert(closed.includes("check_in"));
  const open = custodyActionsFor(b, { canPrepCheckout: true }).map((o) => o.key);
  assert(open.includes("prep") && open.includes("check_out"));
});

Deno.test("custody - offers: a sale offers its rewinds (decision 5), and its return is not the natural action", () => {
  const offers = custodyActionsFor(booking(2, { staged: 1, held: 1 }, "active", "sale"), { canPrepCheckout: true });
  const keys = offers.map((o) => o.key);
  assert(keys.includes("check_out_undo"));
  assert(keys.includes("unprep"));
  assert(!keys.includes("flag_damaged_returned"));
  assertEquals(offers.find((o) => o.natural)?.key, "check_out");
  assertEquals(custodyActionsFor(booking(1, { held: 1 }, "active", "sale"), { canPrepCheckout: true }).some((o) => o.natural), false);
});

Deno.test("custody - offers: loss undos follow the context, and default to the out-origin reading", () => {
  const b = booking(3, { lost: 2, damaged: 1 }, "complete");
  const dflt = Object.fromEntries(custodyActionsFor(b, { canPrepCheckout: true }).map((o) => [o.key, o.max]));
  assertEquals([dflt["mark_lost_undo"], dflt["mark_damaged_undo"], dflt["mark_lost_returned_undo"]], [2, 1, undefined]);
  const split = Object.fromEntries(
    custodyActionsFor(b, { canPrepCheckout: true, undoable: { mark_lost_undo: 0, mark_lost_returned_undo: 1 } }).map((o) => [o.key, o.max]),
  );
  assertEquals([split["mark_lost_undo"], split["mark_lost_returned_undo"], split["mark_damaged_undo"]], [undefined, 1, undefined]);
});

Deno.test("custody - expandCustodyOffer draws already-prepped units first", () => {
  const b = booking(5, { committed: 3, staged: 2 });
  assertEquals(expandCustodyOffer(b, { rule: "check_out" }, 2, ROW), [{ rule: "check_out", path_source_item: ROW, quantity: 2 }]);
  assertEquals(expandCustodyOffer(b, { rule: "check_out" }, 4, ROW), [{ rule: "prep", path_source_item: ROW, quantity: 2 }, { rule: "check_out", path_source_item: ROW, quantity: 4 }]);
  assertEquals(expandCustodyOffer(b, { rule: "flag_cleaning_returned" }, 1, ROW), [{ rule: "flag_cleaning_returned", path_source_item: ROW, quantity: 1 }]);
});

Deno.test("custody - every offer, taken at its max, applies", () => {
  let applied = 0;
  for (const type of ["rental", "sale"] as const) {
    for (const s of statesAt(3)) {
      const b = booking(3, s, "active", type);
      for (const o of custodyActionsFor(b, { canPrepCheckout: true })) {
        applyCustodyActions(b, expandCustodyOffer(b, o, o.max, ROW));
        applied++;
      }
    }
  }
  assert(applied > 400, `only ${applied} offers applied`);
});

// ── the wire ─────────────────────────────────────────────────────────

Deno.test("custody - BookingAction: a known rule and a positive quantity; the R2 rules are gone", () => {
  assert(BookingAction.safeParse({ rule: "check_in", path_source_item: ROW, quantity: 1 }).success);
  for (const retired of ["flag_returned", "reclassify_damaged_to_flag", "reclassify_flag_to_damaged"]) {
    assert(!BookingAction.safeParse({ rule: retired, path_source_item: ROW, quantity: 1 }).success, retired);
  }
  assert(!BookingAction.safeParse({ rule: "check_in", path_source_item: ROW, quantity: 0 }).success);
  assert(!BookingAction.safeParse({ rule: "reserve", path_source_item: ROW, quantity: 1 }).success);
});

Deno.test("custody - a refunded return (api-cloudrun#513): a credit note rides a SALE's check_in, and nothing else", () => {
  const cn = "AbCdEfGhIjKlMnOpQrSt";
  assert(BookingAction.safeParse({ rule: "check_in", path_source_item: ROW, quantity: 1, uid_credit_note: cn }).success);
  const wrongRule = BookingAction.safeParse({ rule: "mark_lost", path_source_item: ROW, quantity: 1, uid_credit_note: cn });
  assert(!wrongRule.success);
  assertEquals(wrongRule.error.issues[0].path, ["uid_credit_note"]);
  assert(!BookingAction.safeParse({ rule: "check_in", path_source_item: ROW, quantity: 1, uid_credit_note: "not a firestore id!" }).success);

  // The api reads the note off the row's check_in action, not the transition:
  // a row that also undoes a loss takes the record-consuming path, which
  // re-derives its transitions from the breakdown.
  const sale = booking(3, { held: 3 }, "active", "sale");
  const refunded = applyCustodyActions(sale, [{ rule: "check_in", path_source_item: ROW, quantity: 2, uid_credit_note: cn }]);
  assertEquals(shape(refunded.transitions), ["sale_return:held→ended×2"]);

  // A rental's check_in is a return CFS charged nothing to take back.
  assertThrows(
    () => applyCustodyActions(booking(2, { held: 2 }, "active"), [{ rule: "check_in", path_source_item: ROW, quantity: 1, uid_credit_note: cn }]),
    CustodyRefusal,
    "only a sale's return",
  );
});

Deno.test("custody - BookingActions refuses one movement id twice and a loss undo after a forward step", () => {
  assert(!BookingActions.safeParse([{ rule: "mark_lost", path_source_item: ROW, quantity: 1 }, { rule: "mark_lost_returned", path_source_item: ROW, quantity: 1 }]).success);
  assert(!BookingActions.safeParse([
    { rule: "flag_cleaning_returned", path_source_item: ROW, quantity: 1 },
    { rule: "flag_cleaning_returned", path_source_item: ROW, quantity: 1 },
  ]).success);
  // A cleaning or maintenance flag is on its reason's own id, so it shares a
  // save with a damaged flag.
  assert(BookingActions.safeParse([
    { rule: "flag_cleaning_returned", path_source_item: ROW, quantity: 1 },
    { rule: "flag_damaged_returned", path_source_item: ROW, quantity: 1 },
  ]).success);
  assert(BookingActions.safeParse([
    { rule: "flag_cleaning_returned", path_source_item: ROW, quantity: 1 },
    { rule: "flag_maintenance_returned", path_source_item: ROW, quantity: 1 },
  ]).success);
  assert(!BookingActions.safeParse([
    { rule: "flag_damaged_returned_undo", path_source_item: ROW, quantity: 1 },
    { rule: "flag_damaged_returned", path_source_item: ROW, quantity: 1 },
  ]).success, "a damaged flag and its own clearing flag are one id");
  assert(!BookingActions.safeParse([{ rule: "check_in", path_source_item: ROW, quantity: 1 }, { rule: "mark_lost_undo", path_source_item: ROW, quantity: 1 }]).success);
  assert(BookingActions.safeParse([{ rule: "mark_lost_undo", path_source_item: ROW, quantity: 1 }, { rule: "check_in", path_source_item: ROW, quantity: 1 }]).success);
  assert(!BookingActions.safeParse([]).success);
});

Deno.test("custody P4 - the booking inputs are actions-only, and REFUSE the retired delta keys rather than strip them", () => {
  const uuid_session = crypto.randomUUID();
  const uid = `aaaaaaaaaaaaaaaaaaaa:bbbbbbbbbbbbbbbbbbbb:${crypto.randomUUID()}`;
  const actions = [{ rule: "check_out", path_source_item: ROW, quantity: 1 }];
  const retired: Record<string, unknown> = { status: "complete", breakdown: bd({ held: 1 }), return_flags: { cleaning: 1, maintenance: 0 } };
  const inputs: [string, z.ZodType, Record<string, unknown>][] = [
    ["UpdateBookingInput", UpdateBookingInput, { version: 1, uuid_session, actions }],
    ["BookingUpdate", BookingUpdate, { uid, version: 1, actions }],
  ];
  for (const [name, schema, valid] of inputs) {
    assert(schema.safeParse(valid).success, `${name}: the actions-only control parses`);
    const { actions: _a, ...noActions } = valid;
    const missing = schema.safeParse(noActions);
    assertEquals(missing.error?.issues.map((i) => i.path), [["actions"]], `${name}: actions are required`);
    // Each retired key alone, beside valid actions: a 400 naming exactly it. A
    // stripped key would parse, which is the silent no-op this exists to stop.
    for (const [key, value] of Object.entries(retired)) {
      const r = schema.safeParse({ ...valid, [key]: value });
      assertEquals(r.error?.issues.map((i) => i.path), [[key]], `${name}: "${key}" must be refused, by name`);
      assert(r.error!.issues[0].message.includes("retired"), `${name}: "${key}"'s message says why`);
    }
    // ...and the old delta body, with no actions at all, fails on both counts.
    assert(!schema.safeParse({ ...noActions, breakdown: retired.breakdown }).success, `${name}: a bare delta body`);
    // Any OTHER unknown key still strips, as an input schema's does.
    const extra = schema.safeParse({ ...valid, client_hint: "x" });
    assert(extra.success && !("client_hint" in (extra.data as object)), `${name}: an unrelated key strips`);
  }
  assert(BulkBookingUpdateInput.safeParse({ version: 1, uuid_session, updates: [{ uid, version: 1, actions }] }).success);
  assert(!BulkBookingUpdateInput.safeParse({ version: 1, uuid_session, updates: [{ uid, version: 1, actions, breakdown: retired.breakdown }] }).success);
});

Deno.test("custody - both outbound lever inputs take an optional offset-form date, as the inbound one does (ruling 76)", () => {
  const uuid_session = crypto.randomUUID();
  const uid = `aaaaaaaaaaaaaaaaaaaa:bbbbbbbbbbbbbbbbbbbb:${crypto.randomUUID()}`;
  const actions = [{ rule: "check_in", path_source_item: ROW, quantity: 1 }];
  const single = { version: 1, uuid_session, actions };
  const bulk = { version: 1, uuid_session, updates: [{ uid, version: 1, actions }] };
  for (const [name, schema, body] of [["UpdateBookingInput", UpdateBookingInput, single], ["BulkBookingUpdateInput", BulkBookingUpdateInput, bulk]] as const) {
    assert((schema as z.ZodType).safeParse(body).success, `${name}: absent is now`);
    const dated = (schema as z.ZodType).safeParse({ ...body, date: "2026-11-11T09:30:00.000-06:00" });
    assert(dated.success && (dated.data as { date?: string }).date !== undefined, `${name}: an offset instant is kept, not stripped`);
    assert(!(schema as z.ZodType).safeParse({ ...body, date: "2026-11-11" }).success, `${name}: a bare date is refused`);
  }
});

Deno.test("custody P4 - every retired key states an OpenAPI `type`, or a consumer's generator throws for the whole document", () => {
  // zod-to-openapi has no mapping for `never` and raises UnknownZodTypeError on
  // any schema without a stated `type` — which took down api-cloudrun's whole
  // /openapi.json the moment it pinned beta.573. This asserts the declaration
  // the generator reads, since core carries no generator of its own.
  for (const [name, schema] of [["UpdateBookingInput", UpdateBookingInput], ["BookingUpdate", BookingUpdate]] as const) {
    // deno-lint-ignore no-explicit-any
    const shape = (schema as any)._zod.def.shape as Record<string, z.ZodType>;
    for (const key of ["status", "breakdown", "return_flags"]) {
      // deno-lint-ignore no-explicit-any
      const inner = (shape[key] as any)._zod.def.innerType as z.ZodType;
      // deno-lint-ignore no-explicit-any
      assertEquals((inner as any)._zod.def.type, "never", `${name}.${key} is still a never`);
      const meta = z.globalRegistry.get(inner) as { type?: string; not?: unknown } | undefined;
      assertEquals(meta?.type, "null", `${name}.${key} states a type`);
      assertEquals(meta?.not, {}, `${name}.${key} says nothing validates`);
    }
  }
});

// ── the record side ──────────────────────────────────────────────────

Deno.test("custody - PARITY: serviceMovesFor ≡ the api's planBucketMoves over every breakdown pair at quantity 3", () => {
  const q = 3;
  const oos: OOSBreakdown[] = [];
  for (let f = 0; f <= q; f++) {
    for (let a = 0; a <= q - f; a++) {
      for (let w = 0; w <= q - f - a; w++) {
        for (let r = 0; r <= q - f - a - w; r++) {
          for (let s = 0; s <= q - f - a - w - r; s++) {
            oos.push({ flagged: f, away: a, written_off: w, returned_to_service: r, returned_to_supplier: s });
          }
        }
      }
    }
  }
  let ok = 0;
  let refused = 0;
  let settles = 0;
  for (const reason of ["damaged", "cleaning", "maintenance", "lost"] as OOSReasonType[]) {
    for (const prev of oos) {
      for (const next of oos) {
        let want: unknown;
        let wantErr: string | null = null;
        try {
          want = oracle.planBucketMoves(prev, next, q, reason);
        } catch (e) {
          wantErr = (e as Error).message;
        }
        const got = serviceMovesFor({ quantity: q, reason, breakdown: prev }, next);
        if (wantErr === null) {
          assert(got.ok, `${reason} ${JSON.stringify(prev)} → ${JSON.stringify(next)}`);
          assertEquals(got.moves, want);
          ok++;
          if (got.moves.some((m) => m.to === "returned_to_supplier")) settles++;
        } else {
          assert(!got.ok);
          assertEquals(got.internal, wantErr === "internal");
          refused++;
        }
      }
    }
  }
  assert(ok > 1000 && refused > 1000, `${ok} ok / ${refused} refused`);
  assert(settles > 100, `only ${settles} plans moved units into returned_to_supplier`);
});

Deno.test("custody - settle: into returned_to_supplier from away or flagged, never from unplaced", () => {
  const rec = (b: Partial<OOSBreakdown>) => ({ quantity: 3, reason: "lost" as const, breakdown: ob(b) });
  assertEquals(serviceMovesFor(rec({ away: 2 }), ob({ away: 1, returned_to_supplier: 1 })), {
    ok: true,
    moves: [{ from: "away", to: "returned_to_supplier", quantity: 1 }],
  });
  const damaged = { quantity: 2, reason: "damaged" as const, breakdown: ob({ flagged: 2 }) };
  assertEquals(serviceMovesFor(damaged, ob({ flagged: 1, returned_to_supplier: 1 })), {
    ok: true,
    moves: [{ from: "flagged", to: "returned_to_supplier", quantity: 1 }],
  });
  // A unit not yet in effect is still in service on its shelf: a plain subrent_out.
  const notYet = serviceMovesFor(rec({}), ob({ returned_to_supplier: 1 }));
  assert(!notYet.ok && !notYet.internal);
  // Leaving it is a reversal the writer resolves first, exactly like a found write-off.
  const back = serviceMovesFor(rec({ returned_to_supplier: 1 }), ob({ away: 1 }));
  assert(!back.ok && back.internal);
});

Deno.test("custody - settle: a record whose units are all settled is complete and consumes nothing", () => {
  const settled = { quantity: 2, breakdown: ob({ returned_to_supplier: 2 }), canceled_at: null };
  assertEquals(deriveOOSStatus(settled), "complete");
  const mixed = { quantity: 3, breakdown: ob({ away: 1, written_off: 1, returned_to_supplier: 1 }), canceled_at: null };
  assertEquals(deriveOOSStatus(mixed), "active");
  assertEquals(oosConsumes({ status: "active", ...mixed }), 1, "only the unresolved unit");
});

Deno.test("custody - record bounds: returned-to-service never falls, lost never flags, closed only un-writes-off", () => {
  const open = { status: "active" as const, reason: "damaged" as const, quantity: 3, breakdown: { flagged: 1, away: 0, written_off: 0, returned_to_service: 1, returned_to_supplier: 0 } };
  assertEquals(serviceBucketBounds(open, "returned_to_service"), { min: 1, max: null });
  assertEquals(serviceBucketBounds({ ...open, reason: "lost" }, "flagged"), { min: 0, max: 0 });
  const closed = { ...open, status: "complete" as const, breakdown: { flagged: 0, away: 0, written_off: 2, returned_to_service: 1, returned_to_supplier: 0 } };
  assertEquals(serviceBucketBounds(closed, "written_off"), { min: 0, max: 2 });
  assertEquals(serviceBucketBounds(closed, "away"), { min: 0, max: null });
  assertEquals(canEditServiceBreakdown(closed), true);
  assertEquals(canEditServiceBreakdown({ ...closed, breakdown: { ...closed.breakdown, written_off: 0 } }), false);
  assertEquals(serviceBreakdownViolation(open, { ...open.breakdown, returned_to_service: 0, flagged: 2 }) !== null, true);
  assertEquals(serviceBreakdownViolation(open, { ...open.breakdown, away: 1 }), null);
  for (const key of OOS_BREAKDOWN_KEYS) assert(serviceBucketBounds(open, key).min >= 0);
  // A settle that was a mistake re-opens a closed record, like a found write-off.
  const settled = { ...open, status: "complete" as const, breakdown: { flagged: 0, away: 0, written_off: 0, returned_to_service: 1, returned_to_supplier: 2 } };
  assertEquals(serviceBucketBounds(settled, "returned_to_supplier"), { min: 0, max: 2 });
  assertEquals(canEditServiceBreakdown(settled), true);
  // A closed record with nothing reversible stays locked.
  assertEquals(canEditServiceBreakdown({ ...closed, breakdown: { flagged: 0, away: 0, written_off: 0, returned_to_service: 3, returned_to_supplier: 0 } }), false);
});

Deno.test("serviceUnitMovesFor: a settle names its units; undoing one lands away or flagged and must name them too", () => {
  assertEquals(unitPlan(ob({ flagged: 2 }), ou({ flagged: [1, 2] }), ob({ flagged: 1, returned_to_supplier: 1 }), ou({ flagged: [2], returned_to_supplier: [1] }), 2, "damaged"), {
    ok: true,
    moves: [{ from: "flagged", to: "returned_to_supplier", quantity: 1, units: [1] }],
  });
  // Un-settling comes FIRST, for the writer to resolve into a reversal.
  assertEquals(unitPlan(ob({ returned_to_supplier: 1, away: 1 }), ou({ returned_to_supplier: [1], away: [2] }), ob({ away: 2 }), ou({ away: [1, 2] }), 2, "lost"), {
    ok: true,
    moves: [{ from: "returned_to_supplier", to: "away", quantity: 1, units: [1] }],
  });
  refusedWith(
    unitPlan(ob({ returned_to_supplier: 1 }), ou({ returned_to_supplier: [1] }), ob({ returned_to_service: 1 }), ou({ returned_to_service: [1] }), 1, "damaged"),
    "away or flagged",
  );
  // Two settled, one of them historic and unnamed: bringing both back names only one.
  refusedWith(
    unitPlan(ob({ returned_to_supplier: 2 }), ou({ returned_to_supplier: [1] }), ob({ away: 2 }), ou({ away: [1] }), 2, "lost"),
    "must name the units it brings back",
  );
  // A record stored before the key existed plans as if it stated [] / 0.
  assertEquals(
    unitPlan(
      { flagged: 1, away: 0, written_off: 0, returned_to_service: 0, returned_to_supplier: 0 },
      { away: [], flagged: [5], returned_to_service: [], returned_to_supplier: [], written_off: [] },
      ob({ returned_to_supplier: 1 }),
      ou({ returned_to_supplier: [5] }),
      1,
      "damaged",
    ),
    { ok: true, moves: [{ from: "flagged", to: "returned_to_supplier", quantity: 1, units: [5] }] },
  );
});

Deno.test("custody - every core enforced_by ref names a file that contains its anchor", async () => {
  let checked = 0;
  for (const r of CUSTODY_RULES) {
    assert(r.enforced_by.length > 0, `${r.id} names nothing that enforces it`);
    for (const e of r.enforced_by) {
      assert(!/:\d+$/.test(e.ref), `${r.id}: a :line ref is banned (${e.ref})`);
      if (!e.ref.startsWith("core/")) continue;
      const [path, anchor] = e.ref.slice("core/".length).split("::");
      const text = await Deno.readTextFile(new URL(`../${path}`, import.meta.url));
      if (anchor) assert(text.includes(anchor), `${r.id}: "${anchor}" is not in ${path}`);
      checked++;
    }
  }
  assertEquals(checked, CUSTODY_RULES.length);
});

// ── 5. cleaning and maintenance as booking buckets (P2b) ─────────────

Deno.test("custody P2b - applying every matched decomposition over ALL nine keys lands on next", () => {
  const keys: CustodyStage[] = ["committed", "staged", "held", "ended", "lost", "damaged", "cleaning", "maintenance"];
  const states = statesAt(2, keys);
  let applied = 0;
  let newRules = 0;
  for (const prev of states) {
    for (const next of states) {
      const d = decomposeCustodyDelta(prev, next, "rental", canonicalLossUndos(prev, next));
      if (!d.matched || d.steps.length === 0) continue;
      try {
        const r = applyCustodyActions(booking(2, prev, "active"), d.steps.map((st) => ({ ...st, path_source_item: ROW })));
        assertEquals(r.breakdown, next, `${JSON.stringify(prev)} → ${JSON.stringify(next)}`);
        assertEquals(shape(r.transitions), shape(d.transitions));
        applied++;
        if (d.steps.some((st) => /cleaning|maintenance/.test(st.rule))) newRules++;
      } catch (e) {
        assert(e instanceof CustodyRefusal, String(e));
        assert(/same "[a-z_]+" movement/.test(e.message), e.message);
      }
    }
  }
  assert(applied > 500, `only ${applied} applied`);
  // The sweep has to REACH the new rows, or a clean run says nothing about them.
  assert(newRules > 100, `only ${newRules} decompositions used a cleaning/maintenance rule`);
});

Deno.test("custody P2b - a dirty return is mark_cleaning, one movement, and the booking completes", () => {
  const r = applyCustodyActions(booking(3, { held: 3 }, "active"), [
    { rule: "check_in", path_source_item: ROW, quantity: 1 },
    { rule: "mark_cleaning", path_source_item: ROW, quantity: 1 },
    { rule: "mark_maintenance", path_source_item: ROW, quantity: 1 },
  ]);
  assertEquals(r.breakdown, bd({ ended: 1, cleaning: 1, maintenance: 1 }));
  assertEquals(r.status, "complete");
  assertEquals(r.transitions.map((t) => [t.type, t.from, t.to, t.service]), [
    ["check_in", "held", "ended", null],
    ["mark_cleaning", "held", "cleaning", null],
    ["mark_maintenance", "held", "maintenance", null],
  ]);
});

Deno.test("custody P2b - a sale refuses cleaning and maintenance (ruling 4)", () => {
  for (const rule of ["mark_cleaning", "mark_maintenance"] as const) {
    assertThrows(
      () => applyCustodyActions(booking(2, { held: 2 }, "active", "sale"), [{ rule, quantity: 1, path_source_item: ROW }]),
      CustodyRefusal,
      "cannot take",
    );
  }
  assertEquals(decomposeCustodyDelta(bd({ held: 2 }), bd({ held: 1, cleaning: 1 }), "sale").matched, false);
});

Deno.test("custody P2b - a returned unit flagged in place moves the bucket, bounded by unflagged returns", () => {
  const r = applyCustodyActions(booking(3, { ended: 3 }, "complete"), [{ rule: "flag_cleaning_returned", path_source_item: ROW, quantity: 2 }]);
  assertEquals(r.breakdown, bd({ ended: 1, cleaning: 2 }));
  assertEquals(r.transitions[0].service, { from: null, to: "cleaning" });
  assertThrows(
    () => applyCustodyActions(booking(3, { ended: 3 }, "complete"), [{ rule: "flag_maintenance_returned", path_source_item: ROW, quantity: 2 }], { unflaggedReturned: 1 }),
    CustodyRefusal,
    "only 1",
  );
  // The bound follows `returned` down: units already flagged are not flaggable again.
  assertThrows(
    () =>
      applyCustodyActions(booking(3, { ended: 3 }, "complete"), [
        { rule: "flag_cleaning_returned", path_source_item: ROW, quantity: 2 },
        { rule: "flag_damaged_returned", path_source_item: ROW, quantity: 2 },
      ]),
    CustodyRefusal,
  );
});

Deno.test("custody P2b - a reclassification among the three reasons is a bucket move (G3)", () => {
  const r = applyCustodyActions(booking(2, { damaged: 2 }, "complete"), [{ rule: "reclassify_damaged_to_cleaning", path_source_item: ROW, quantity: 2 }]);
  assertEquals(r.breakdown, bd({ cleaning: 2 }));
  assertEquals(r.status, "complete");
  assertEquals(r.transitions[0].service, { from: "damaged", to: "cleaning" });
  const d = decomposeCustodyDelta(bd({ cleaning: 1, maintenance: 1 }), bd({ damaged: 1, cleaning: 1 }), "rental");
  assertEquals(d.steps, [{ rule: "reclassify_maintenance_to_damaged", quantity: 1 }]);
  // A reclassification is a record-page action, never a row offer.
  const offers = custodyActionsFor(booking(2, { damaged: 1, cleaning: 1 }, "complete"), { canPrepCheckout: true });
  assert(!offers.some((o) => o.rule.startsWith("reclassify_")));
});

Deno.test("custody P2b - the undos are loss undos, applied first, and read their origin", () => {
  for (const id of ["mark_cleaning_undo", "mark_maintenance_undo", "flag_cleaning_returned_undo", "flag_maintenance_returned_undo"] as const) {
    assert(isLossUndo(id), id);
  }
  assert(!isLossUndo("reclassify_cleaning_to_damaged"));
  const out = decomposeCustodyDelta(bd({ cleaning: 2 }), bd({ held: 2 }), "rental", canonicalLossUndos(bd({ cleaning: 2 }), bd({ held: 2 })));
  assertEquals(out.steps, [{ rule: "mark_cleaning_undo", quantity: 2 }]);
  const shelf = decomposeCustodyDelta(bd({ maintenance: 1 }), bd({ ended: 1 }), "rental", [
    { reason: "maintenance", origin: "ended", quantity: 1 },
  ]);
  assertEquals(shelf.steps, [{ rule: "flag_maintenance_returned_undo", quantity: 1 }]);
  // Absent a record, every cleaning unit reads as marked off `out`.
  const offers = Object.fromEntries(
    custodyActionsFor(booking(2, { cleaning: 1, maintenance: 1 }, "complete"), { canPrepCheckout: true }).map((o) => [o.key, o.max]),
  );
  assertEquals([offers["mark_cleaning_undo"], offers["mark_maintenance_undo"]], [1, 1]);
});

Deno.test("custody P2b - stored movements find their rows; the R2 no-custody flag still does", () => {
  assertEquals(custodyRuleForMovement("mark_cleaning", { from: "held", to: "cleaning" }, null, "rental")?.id, "mark_cleaning");
  assertEquals(custodyRuleForMovement("mark_maintenance_undo", { from: "maintenance", to: "held" }, null, "rental")?.id, "mark_maintenance_undo");
  assertEquals(
    custodyRuleForMovement("flag", { from: "ended", to: "cleaning" }, { from: null, to: "cleaning" }, "rental")?.id,
    "flag_cleaning_returned",
  );
  assertEquals(
    custodyRuleForMovement("flag", { from: "cleaning", to: "maintenance" }, { from: "cleaning", to: "maintenance" }, "rental")?.id,
    "reclassify_cleaning_to_maintenance",
  );
  assertEquals(custodyRuleForMovement("flag", null, { from: null, to: "cleaning" }, "rental"), null);
  // A custody pair and a service axis that disagree are no row.
  assertEquals(custodyRuleForMovement("flag", { from: "ended", to: "cleaning" }, { from: null, to: "maintenance" }, "rental"), null);
});


// ── the ladder's movements and where they put units ──────────────────

Deno.test("custody - custodyMovementTypes: the rental set is the api's LADDER_MOVEMENT_TYPES, the sale set its four", () => {
  // api-cloudrun src/lib/bookingMovements.ts LADDER_MOVEMENT_TYPES, frozen here as the oracle.
  assertEquals(new Set(custodyMovementTypes("rental")), new Set([
    "prep", "check_out", "check_in", "mark_damaged", "mark_lost", "unprep", "check_out_undo", "check_in_undo",
    "mark_lost_undo", "mark_damaged_undo", "mark_cleaning", "mark_cleaning_undo", "mark_maintenance",
    "mark_maintenance_undo", "flag",
  ]));
  assertEquals(custodyMovementTypes("sale"), [
    "prep", "unprep", "sale", "sale_undo", "sale_return", "sale_return_undo",
    "sale_lost", "sale_lost_undo", "sale_damaged", "sale_damaged_undo",
  ]);
  assertEquals(custodyMovementTypes("service"), []);
});

Deno.test("custody - custodyPlaces: out is a booking for a rental and outside for a sale; a flag stays in place", () => {
  assertEquals(custodyPlaces("check_out", { from: "staged", to: "held" }), { from: "locations", to: "bookings" });
  assertEquals(custodyPlaces("sale", { from: "staged", to: "held" }), { from: "locations", to: "outside" });
  assertEquals(custodyPlaces("mark_lost_undo", { from: "lost", to: "ended" }), { from: "out-of-service", to: "locations" });
  assertEquals(custodyPlaces("flag", { from: "ended", to: "damaged" }), { from: "locations", to: "locations" });
  // A prep is a physical move since api-cloudrun#1302: shelf → staging location.
  assertEquals(custodyPlaces("prep", { from: "committed", to: "staged" }), { from: "locations", to: "locations" });
  assertEquals(custodyPlaces("rebook_out", { from: "held", to: "held" }), null);
});

Deno.test("custody - isReleasingRewind: every rule arm, as the api's line-netting form measured it (2026-10-08)", () => {
  // The 32 pre-campaign arms were measured by running api-cloudrun's own
  // isReleasingRewind over them: 32 compared, 0 disagree. The six sale arms
  // added by decision 5 are read off their contracts: a sale_undo puts units
  // back on a shelf, a sale_return_undo takes them off, and the custody-only
  // loss undos move nothing.
  const releasing: Record<"rental" | "sale", Set<string>> = {
    rental: new Set([
      "unprep", "check_out_undo", "mark_lost_undo", "mark_lost_returned_undo",
      "flag_damaged_returned_undo", "flag_cleaning_returned_undo", "flag_maintenance_returned_undo",
    ]),
    sale: new Set(["unprep", "check_out_undo", "mark_lost_undo", "mark_damaged_undo"]),
  };
  let checked = 0;
  for (const r of CUSTODY_RULES) {
    for (const [type, arm] of [["rental", r.rental], ["sale", r.sale]] as const) {
      if (!arm?.movement) continue;
      assertEquals(
        isReleasingRewind({ rule: r.id, type: arm.movement, from: r.from, to: r.to, quantity: 2 }),
        releasing[type].has(r.id),
        `${r.id} (${arm.movement})`,
      );
      checked++;
    }
  }
  assertEquals(checked, 38);
});

Deno.test("custody - splitLeadingReleases stops at the first transition that is not a releasing rewind", () => {
  const t = (rule: CustodyRuleId) => {
    const r = custodyRule(rule);
    return { rule, type: r.rental!.movement!, from: r.from, to: r.to, quantity: 1 };
  };
  const { first, rest } = splitLeadingReleases([t("check_out_undo"), t("unprep"), t("prep"), t("unprep")]);
  assertEquals(first.map((x) => x.rule), ["check_out_undo", "unprep"]);
  assertEquals(rest.map((x) => x.rule), ["prep", "unprep"]);
});

// ── loss-undo eligibility ────────────────────────────────────────────

function lossView(over: {
  reason?: "lost" | "damaged" | "cleaning" | "maintenance";
  quantity?: number;
  markFrom?: "held" | "ended";
  markType?: MovementTypeType;
  markTo?: string;
  markQuantity?: number;
  booking?: string;
  written_off?: number;
  billed?: number | null;
  noMark?: boolean;
  toRecord?: boolean;
} = {}): LossRecordView {
  const reason = over.reason ?? "damaged";
  const quantity = over.quantity ?? 2;
  const from = over.markFrom ?? "held";
  return {
    record: {
      uid: "r1",
      number: 7,
      reason,
      quantity,
      breakdown: { flagged: quantity, away: 0, written_off: over.written_off ?? 0, returned_to_service: 0, returned_to_supplier: 0 },
      status: "active",
      canceled_at: null,
      query_by_sources: ["bookings:b1"],
      path_source_item: ROW,
    } as LossRecordView["record"],
    mark: over.noMark ? null : {
      type: over.markType ?? (reason === "lost" ? "mark_lost" : from === "ended" ? "flag" : `mark_${reason}` as MovementTypeType),
      uid_booking: over.booking ?? "b1",
      quantity: over.markQuantity ?? quantity,
      custody: { from, to: (over.markTo ?? reason) as CustodyStage },
      lines: [{
        quantity,
        location: {
          from: null,
          to: over.toRecord ? { collection: "out-of-service", uid: "r1" } : { collection: "locations", uid: "L1" },
        },
      }],
    } as LossRecordView["mark"],
    billed: over.billed === undefined ? 0 : over.billed,
  };
}

Deno.test("custody - lossUndoRefusal: one code per refusal, in the api's order, and null when consumable", () => {
  const code = (v: LossRecordView, reason: "lost" | "damaged" | "cleaning" | "maintenance" = "damaged") =>
    lossUndoRefusal(v, "b1", ROW, reason)?.code ?? null;
  assertEquals(code(lossView()), null);
  assertEquals(code(lossView({ markTo: "cleaning" })), "reclassified");
  assertEquals(code(lossView({ markType: "flag", markFrom: "ended", markTo: "cleaning" }), "damaged"), "reclassified");
  assertEquals(code(lossView({ noMark: true })), "no_mark");
  assertEquals(code(lossView({ toRecord: true })), "pre_journal_model");
  assertEquals(code(lossView({ written_off: 1 })), "resolved");
  assertEquals(code(lossView({ billed: 1 })), "billed");
  // Billing unknown (the warehouse role): not refused here, the server decides.
  assertEquals(code(lossView({ billed: null })), null);
  assertEquals(code(lossView({ quantity: 1, markQuantity: 2 })), "split_original");
  assertEquals(code(lossView({ quantity: 3, markQuantity: 2 })), "quantity_mismatch");
  assertEquals(lossUndoRefusal(lossView(), "b2", ROW, "damaged")?.code, "other_booking");
  // Ruling 65a D8: two rows share one booking, so an undo consumes only its own row's record.
  const otherRow = [ROW[0], "another0000000000000", ROW[1]];
  assertEquals(lossUndoRefusal(lossView(), "b1", otherRow, "damaged")?.code, "other_row");
  const rowless = lossView();
  assertEquals(lossUndoRefusal({ ...rowless, record: { ...rowless.record, path_source_item: null } }, "b1", ROW, "damaged")?.code, "other_row");
  // The api's sentence, verbatim, so the 400 wrapper passes it through.
  assertEquals(
    lossUndoRefusal(lossView({ billed: 2 }), "b1", ROW, "damaged")?.message,
    "Cannot undo out-of-service record #7: 2 unit(s) of it are billed on an invoice. " +
      "Credit the invoice, then return the units to service through the record (PUT /out-of-service-records/r1).",
  );
});

Deno.test("custody - undoableFromRecords: offers exactly what lossUndoRefusal lets through, by origin", () => {
  assertEquals(
    undoableFromRecords("b1", ROW, [
      lossView({ quantity: 2 }),
      { ...lossView({ quantity: 1, markFrom: "ended" }), record: { ...lossView().record, uid: "r2", quantity: 1 } },
      lossView({ billed: 1 }),
      lossView({ reason: "lost", quantity: 1 }),
    ]),
    { mark_damaged_undo: 2, flag_damaged_returned_undo: 1, mark_lost_undo: 1 },
  );
  // The sibling row of the same booking is offered none of them.
  assertEquals(undoableFromRecords("b1", [ROW[0], "another0000000000000", ROW[1]], [lossView({ quantity: 2 })]), {});
});

// ── reclassifying a record (gap G3 / G11 (b)) ────────────────────────

Deno.test("custody - planReclassification: the flagged units move, the rest split off, and every api refusal holds", () => {
  const record = (b: Partial<OOSBreakdown>, over: Partial<{ reason: OOSReasonType; status: string; quantity: number; path_source_item: string[] | null }> = {}) => ({
    number: 4,
    reason: over.reason ?? "damaged" as OOSReasonType,
    status: (over.status ?? "active") as "active",
    quantity: over.quantity ?? 3,
    breakdown: { flagged: 0, away: 0, written_off: 0, returned_to_service: 0, returned_to_supplier: 0, ...b },
    units: null,
    path_source_item: over.path_source_item === undefined ? ROW : over.path_source_item,
  });
  const rental = { type: "rental" as const, name: "Light", breakdown: bd({ damaged: 3 }) };
  const ok = planReclassification({ record: record({ flagged: 2, away: 1 }), owner: "booking", booking: rental, to: "cleaning", uncounted: false });
  assertEquals(ok.ok && [ok.transition.rule, ok.transition.quantity, ok.split], ["reclassify_damaged_to_cleaning", 2, true]);
  const refused = (args: Parameters<typeof reclassifyRefusal>[0]) => reclassifyRefusal(args) ?? "";
  const base = { record: record({ flagged: 3 }), owner: "booking" as const, booking: rental, to: "cleaning" as OOSReasonType, uncounted: false };
  assertEquals(refused(base), "");
  // Ruling 65a D8: the flag moves the row's custody, read off the RECORD's stored row.
  assert(refused({ ...base, record: record({ flagged: 3 }, { path_source_item: null }) }).includes("names no row"));
  const named = planReclassification(base);
  assertEquals(named.ok && named.transition.path_source_item, ROW);
  assert(refused({ ...base, record: record({ flagged: 3 }, { status: "complete" }) }).includes("it is complete"));
  assert(refused({ ...base, to: "lost" }).includes("from damaged to lost"));
  assert(refused({ ...base, record: record({ away: 3 }, { reason: "lost" }) }).includes("from lost to cleaning"));
  assert(refused({ ...base, owner: "legacy" }).includes("no mark movement"));
  assert(refused({ ...base, booking: { ...rental, type: "sale" } }).includes("a sale booking takes no cleaning"));
  assert(refused({ ...base, record: record({ away: 3 }) }).includes("nothing to re-describe"));
  assert(refused({ ...base, booking: { ...rental, breakdown: bd({ damaged: 1 }) } }).includes("holds 1 damaged"));
  // Uncounted: the away units are relabelled whole, or not at all.
  const uncounted = planReclassification({ ...base, record: record({ away: 3 }), uncounted: true });
  assertEquals(uncounted.ok && [uncounted.transition.quantity, uncounted.split], [3, false]);
  assert(refused({ ...base, record: record({ away: 2, written_off: 1 }), uncounted: true }).includes("relabelled whole"));
  // A standalone record's edit needs no booking.
  assertEquals(refused({ ...base, owner: "standalone", booking: null }), "");
});

Deno.test("custody - recordOwner reads the mark", () => {
  const rec = { query_by_sources: ["bookings:b1"] };
  assertEquals(recordOwner(rec, { uid_booking: "b1", custody: { from: "held", to: "damaged" } }), { kind: "booking", uid_booking: "b1" });
  assertEquals(recordOwner(rec, null), { kind: "legacy" });
  assertEquals(recordOwner({ query_by_sources: [] }, null), { kind: "standalone" });
  assertEquals(recordOwner(rec, { uid_booking: null, custody: null }), { kind: "standalone" });
});

Deno.test("custody - recordOwner: a CARRIED record is owned by the booking its sources name, the mark is provenance", () => {
  // A repoint or grain carry moved the custody X → Y and rewrote the record's
  // sources; the mark still names X (api-cloudrun#1313).
  const mark = { uid_booking: "x", custody: { from: "held", to: "lost" } } as const;
  assertEquals(recordOwner({ query_by_sources: ["orders:o", "bookings:y"] }, mark), { kind: "booking", uid_booking: "y" });
  // Two bookings named, neither the mark's: not decidable, so not a booking's.
  assertEquals(recordOwner({ query_by_sources: ["bookings:y", "bookings:z"] }, mark), { kind: "standalone" });
  // The mark's own booking wins where it is still named.
  assertEquals(recordOwner({ query_by_sources: ["bookings:x", "bookings:y"] }, mark), { kind: "booking", uid_booking: "x" });
});

Deno.test("custody - lossUndoRefusal: a carried record is undoable on its successor, and on no other booking", () => {
  const carried = (): LossRecordView => {
    const v = lossView({ reason: "lost", booking: "x" });
    return { ...v, record: { ...v.record, query_by_sources: ["bookings:b1"] } };
  };
  assertEquals(lossUndoRefusal(carried(), "b1", ROW, "lost"), null);
  assertEquals(lossUndoRefusal(carried(), "x", ROW, "lost")?.code, "other_booking");
});

// ── serviceUnitMovesFor: api-cloudrun tests/unit/oosUnits.test.ts, carried over, plus the editor's checks ──

const ob = (over: Partial<OOSBreakdown>): OOSBreakdown => ({ flagged: 0, away: 0, written_off: 0, returned_to_service: 0, returned_to_supplier: 0, ...over });
const ou = (over: Partial<OOSUnitsType>): OOSUnitsType => ({ away: [], flagged: [], returned_to_service: [], returned_to_supplier: [], written_off: [], ...over });
const unitPlan = (prevB: OOSBreakdown, prevU: OOSUnitsType, next: OOSBreakdown, nextU: OOSUnitsType, quantity: number, reason: OOSReasonType, shelf?: number[]) =>
  serviceUnitMovesFor({ quantity, reason, breakdown: prevB, units: prevU }, next, nextU, shelf ? { shelf } : {});
const refusedWith = (plan: ReturnType<typeof unitPlan>, text: string) => {
  assert(!plan.ok, "expected a refusal");
  assert(!plan.ok && plan.message.includes(text), !plan.ok ? plan.message : "");
};

Deno.test("serviceUnitMovesFor: each unit's own move, journaled in the table's order", () => {
  assertEquals(unitPlan(ob({ flagged: 3 }), ou({ flagged: [1, 2, 3] }), ob({ flagged: 1, away: 1, written_off: 1 }), ou({ flagged: [2], away: [3], written_off: [1] }), 3, "damaged"), {
    ok: true,
    moves: [
      { from: "flagged", to: "written_off", quantity: 1, units: [1] },
      { from: "flagged", to: "away", quantity: 1, units: [3] },
    ],
  });
  // A swap a count-only plan nets to nothing is two moves.
  assertEquals(unitPlan(ob({ flagged: 1, away: 1 }), ou({ flagged: [2], away: [1] }), ob({ flagged: 1, away: 1 }), ou({ flagged: [1], away: [2] }), 2, "damaged"), {
    ok: true,
    moves: [
      { from: "flagged", to: "away", quantity: 1, units: [2] },
      { from: "away", to: "flagged", quantity: 1, units: [1] },
    ],
  });
  assertEquals(unitPlan(ob({}), ou({}), ob({ flagged: 2 }), ou({ flagged: [7, 9] }), 2, "cleaning"), {
    ok: true,
    moves: [{ from: "unplaced", to: "flagged", quantity: 2, units: [7, 9] }],
  });
  assertEquals(unitPlan(ob({}), ou({}), ob({ returned_to_service: 2, returned_to_supplier: 0 }), ou({}), 2, "maintenance"), {
    ok: true,
    moves: [{ from: "unplaced", to: "returned_to_service", quantity: 2, units: [] }],
  });
  // A found unit is a written_off → X move, first (D8).
  assertEquals(unitPlan(ob({ written_off: 2 }), ou({ written_off: [1, 2] }), ob({ away: 1, returned_to_service: 1, returned_to_supplier: 0 }), ou({ away: [1], returned_to_service: [2] }), 2, "lost"), {
    ok: true,
    moves: [
      { from: "written_off", to: "away", quantity: 1, units: [1] },
      { from: "written_off", to: "returned_to_service", quantity: 1, units: [2] },
    ],
  });
});

Deno.test("serviceUnitMovesFor: every api refusal, and the editor's own (G11 (c))", () => {
  refusedWith(unitPlan(ob({ flagged: 2 }), ou({ flagged: [1, 2] }), ob({ returned_to_service: 2, returned_to_supplier: 0 }), ou({ flagged: [1, 2] }), 2, "damaged"), '"flagged → returned_to_service" must name the 2 unit(s)');
  refusedWith(unitPlan(ob({ flagged: 2 }), ou({ flagged: [1, 2] }), ob({ flagged: 2 }), ou({ flagged: [1] }), 2, "damaged"), "cannot leave this record's buckets");
  refusedWith(unitPlan(ob({ written_off: 1 }), ou({}), ob({ away: 1 }), ou({}), 1, "lost"), "written-off units back");
  // Out of returned_to_service: the manager offered it, the api refused it.
  refusedWith(unitPlan(ob({ returned_to_service: 1, returned_to_supplier: 0 }), ou({ returned_to_service: [1] }), ob({ flagged: 1 }), ou({ flagged: [1] }), 1, "damaged"), "cannot be taken back out");
  refusedWith(unitPlan(ob({ away: 1 }), ou({ away: [1] }), ob({ flagged: 1 }), ou({ flagged: [1] }), 1, "lost"), "lost unit");
  refusedWith(unitPlan(ob({ written_off: 1 }), ou({ written_off: [1] }), ob({}), ou({}), 1, "lost"), "cannot leave this record's buckets");
  // The editor's checks, now the api's too.
  refusedWith(unitPlan(ob({}), ou({}), ob({ flagged: 1, away: 1 }), ou({ flagged: [5], away: [5] }), 2, "damaged"), "in two of this record's buckets");
  refusedWith(unitPlan(ob({}), ou({}), ob({ flagged: 1 }), ou({ flagged: [5] }), 1, "damaged", [6]), "not on the unflagged shelf");
  // A unit new to the record when none is unplaced (an unnamed historic `away` count holds the rest).
  refusedWith(unitPlan(ob({ flagged: 1, away: 1 }), ou({ flagged: [5] }), ob({ flagged: 2 }), ou({ flagged: [5, 6] }), 2, "damaged"), "not yet in effect");
});

// ── extension undo (G11 (d)) ─────────────────────────────────────────

Deno.test("custody - extensionUndoRefusal: one rule for the route, the transaction and the manager's offer", () => {
  const A = "ord:prod:legA";
  const B = "ord:prod:legB";
  const bookingB = (over: Partial<{ breakdown: Partial<BookingBreakdown>; quantity_ordered: number; units: number[] | null }> = {}) => ({
    uid: B,
    name: "Light",
    breakdown: bd(over.breakdown ?? { held: 2 }),
    quantity_ordered: over.quantity_ordered ?? 2,
    units: over.units === undefined || over.units === null
      ? null
      : { cleaning: [], damaged: [], lost: [], maintenance: [], lost_unrecovered: [], transit_to_holder: [], transit_to_owner: [], held: over.units, staged: [], ended: [] },
  });
  const rebookIn = (units: number[] = []) => ({
    uid: "m1",
    type: "rebook_in" as const,
    uid_booking: B,
    sources: [{ collection: "bookings" as const, uid: A }],
    quantity: 2,
    units: units.map((n) => ({ uid_unit: `u${n}`, number: n, serial_number: null })),
  });
  const base = { pairUid: "legB", orderPairUids: ["legA", "legB"], bookings: [bookingB()], movements: [rebookIn()] };
  assertEquals(extensionUndoRefusal(base), { ok: true, pairFrom: "legA", units: 2 });
  const why = (args: Parameters<typeof extensionUndoRefusal>[0]) => {
    const r = extensionUndoRefusal(args);
    return r.ok ? "" : r.message;
  };
  assert(why({ ...base, bookings: [] }).includes("holds no units"));
  assert(why({ ...base, movements: [] }).includes("not made by an extension"));
  assert(why({ ...base, movements: [rebookIn(), { ...rebookIn(), uid: "m2", type: "check_in" as const }] }).includes("check in since"));
  assert(why({ ...base, bookings: [bookingB({ breakdown: { held: 1, ended: 1 } })] }).includes("have moved since"));
  assert(why({ ...base, bookings: [bookingB({ quantity_ordered: 1 })] }).includes("have moved since"));
  // Leg A gone from the order — the manager offered it.
  assert(why({ ...base, orderPairUids: ["legB"] }).includes("no longer on the order"));
  // Renamed units — the manager offered it.
  assertEquals(extensionUndoRefusal({ ...base, bookings: [bookingB({ units: [3, 4] })], movements: [rebookIn([3, 4])] }).ok, true);
  assert(why({ ...base, bookings: [bookingB({ units: [3, 5] })], movements: [rebookIn([3, 4])] }).includes("units changed"));
});

Deno.test("custody - extensionUndoRefusal on the inbound ladder: a subrent leg made by subrent_rebook_in (ruling 57)", () => {
  const A = "po:prod:legA";
  const B = "po:prod:legB";
  const bookingB = (over: Partial<{ held: number; ended: number; quantity_ordered: number; units: number[] | null }> = {}) => ({
    uid: B,
    name: "Hotspot",
    breakdown: { ...emptyBookingBreakdown(), held: over.held ?? 2, ended: over.ended ?? 0 },
    quantity_ordered: over.quantity_ordered ?? 2,
    units: over.units === undefined || over.units === null
      ? null
      : { ...emptyBookingUnitSets(), held: over.units },
  });
  const rebookIn = (units: number[] = []) => ({
    uid: "m1",
    type: "subrent_rebook_in" as const,
    uid_booking: B,
    sources: [{ collection: "bookings-inbound" as const, uid: A }],
    quantity: 2,
    units: units.map((n) => ({ uid_unit: `u${n}`, number: n, serial_number: null })),
  });
  const base = {
    pairUid: "legB",
    orderPairUids: ["legA", "legB"],
    bookings: [bookingB()],
    movements: [rebookIn()],
    ladder: INBOUND_REBOOK,
  };
  assertEquals(extensionUndoRefusal(base), { ok: true, pairFrom: "legA", units: 2 });
  const why = (args: Parameters<typeof extensionUndoRefusal>[0]) => {
    const r = extensionUndoRefusal(args);
    return r.ok ? "" : r.message;
  };
  // The outbound pair is not this ladder's: a leg rebooked by `rebook_in` is no subrent extension.
  assert(why({ ...base, movements: [{ ...rebookIn(), type: "rebook_in" as const }] }).includes("not made by an extension"));
  // The counterpart is named under `bookings-inbound`, never `bookings`.
  assert(why({ ...base, movements: [{ ...rebookIn(), sources: [{ collection: "bookings" as const, uid: A }] }] }).includes("more than one leg"));
  assert(why({ ...base, movements: [rebookIn(), { ...rebookIn(), uid: "m2", type: "subrent_out" as const }] }).includes("subrent out since"));
  assert(why({ ...base, bookings: [bookingB({ held: 1, ended: 1 })] }).includes("sent back, settled or re-ordered"));
  assert(why({ ...base, orderPairUids: ["legB"] }).includes("no longer on the purchase"));
  assertEquals(extensionUndoRefusal({ ...base, bookings: [bookingB({ units: [3, 4] })], movements: [rebookIn([3, 4])] }).ok, true);
  assert(why({ ...base, bookings: [bookingB({ units: [3, 5] })], movements: [rebookIn([3, 4])] }).includes("units changed"));
});

Deno.test("custody - rebookProblems on the inbound ladder reads `held` and the receipt (ruling 57)", () => {
  const A = "po:prod:legA";
  const B = "po:prod:legB";
  const a = (held: number, units: number[] | null = null) => ({
    uid: A,
    name: "Hotspot",
    breakdown: { ...emptyBookingBreakdown(), staged: 1, held },
    quantity_ordered: held + 1,
    units: units === null ? null : { ...emptyBookingUnitSets(), held: units },
  });
  const line = (over: Partial<{ quantity: number; units: number[]; picked: number | null; serialized: boolean }> = {}) => ({
    path: ["legA", "prod"],
    name: "Hotspot",
    uidProduct: "prod",
    quantity: over.quantity ?? 2,
    ...(over.units === undefined ? {} : { units: over.units }),
    orderQuantity: 4,
    pickedQuantity: over.picked === undefined ? 4 : over.picked,
    serialized: over.serialized ?? false,
    from: A,
    to: B,
  });
  const codes = (lines: ReturnType<typeof line>[], booking = a(3)) =>
    rebookProblems({
      kind: "extend",
      lines,
      bookings: new Map([[A, booking]]),
      unattributed: () => [],
      ladder: INBOUND_REBOOK,
    }).map((p) => `${p.code}: ${p.message}`);
  assertEquals(codes([line()]), []);
  // `staged` (not yet put away) is not `held`: only shelved units extend.
  assertEquals(codes([line({ quantity: 4 })]), ["exceeds_out: Hotspot: extends 4, but 3 are held on this leg"]);
  assertEquals(codes([line({ picked: 3 })]), [
    "picker_mismatch: Hotspot: the receipt holds 3 on this row against the purchase's 4 — align the receipt before extending it",
  ]);
  assertEquals(codes([line({ serialized: true, units: [7, 9] })], a(3, [7, 8, 9])), []);
  assertEquals(codes([line({ serialized: true, units: [7, 6] })], a(3, [7, 8, 9])), [
    "unit_not_out: Hotspot: unit 6 is not held on this leg",
  ]);
  assertEquals(codes([line({ serialized: true })], a(3, [7, 8, 9])), [
    "units_required: Hotspot: its units are tracked by number — name the units that stay with CFS",
  ]);
});

// ── custody transfer between bookings (decisions 1 and 11) ───────────

/**
 * api-cloudrun `buildCarryMovements`' output on three carry shapes, MEASURED by
 * running it (2026-10-08): `[type, booking, quantity, custody, counterpart]` in
 * order. The api mints each half's id from these, so matching them is what
 * keeps the grain carry's ids byte-identical once it adopts the planner.
 */
const API_CARRY = {"legacyShapeA": [["rebook_out", "o:p:l", 96, {"from": "ended", "to": null}, "o:p:l:s1"], ["rebook_in", "o:p:l:s1", 61, {"from": null, "to": "ended"}, "o:p:l"], ["rebook_in", "o:p:l:s2", 35, {"from": null, "to": "ended"}, "o:p:l"], ["rebook_out", "o:p:l", 4, {"from": "lost", "to": null}, "o:p:l:s1"], ["rebook_in", "o:p:l:s1", 3, {"from": null, "to": "lost"}, "o:p:l"], ["rebook_in", "o:p:l:s2", 1, {"from": null, "to": "lost"}, "o:p:l"]], "legacyShapeB": [["rebook_out", "o:p:l", 6, {"from": "ended", "to": null}, "o:p:l:s1"], ["rebook_in", "o:p:l:s1", 6, {"from": null, "to": "ended"}, "o:p:l"]], "twoGivers": [["rebook_out", "o:p:l", 2, {"from": "held", "to": null}, "o:p:l:s2"], ["rebook_out", "o:p:l:s1", 2, {"from": "held", "to": null}, "o:p:l:s2"], ["rebook_in", "o:p:l:s2", 4, {"from": null, "to": "held"}, "o:p:l"], ["rebook_out", "o:p:l", 2, {"from": "ended", "to": null}, "o:p:l:s2"], ["rebook_in", "o:p:l:s2", 2, {"from": null, "to": "ended"}, "o:p:l"]]} as Record<string, unknown[]>;

Deno.test("custody - planCustodyTransfer reproduces the api grain carry's halves, in order, on every measured shape", () => {
  const cases: Record<string, Parameters<typeof planCustodyTransfer>[0]["members"]> = {
    legacyShapeA: [
      { uid: "o:p:l", before: bd({ ended: 96, lost: 4 }), after: null },
      { uid: "o:p:l:s1", before: null, after: bd({ ended: 61, lost: 3 }) },
      { uid: "o:p:l:s2", before: null, after: bd({ ended: 35, lost: 1 }) },
    ],
    legacyShapeB: [
      { uid: "o:p:l", before: bd({ ended: 10 }), after: bd({ ended: 4 }) },
      { uid: "o:p:l:s1", before: null, after: bd({ ended: 6 }) },
    ],
    twoGivers: [
      { uid: "o:p:l", before: bd({ held: 3, ended: 2 }), after: bd({ held: 1 }) },
      { uid: "o:p:l:s1", before: bd({ held: 2 }), after: null },
      { uid: "o:p:l:s2", before: null, after: bd({ held: 4, ended: 2 }) },
    ],
  };
  for (const [name, members] of Object.entries(cases)) {
    const plan = planCustodyTransfer({ members, sameProduct: true });
    assert(plan.ok, name);
    const got = plan.ok
      ? plan.steps.flatMap((st) => st.halves.map((h) => [h.type, h.uid_booking, h.quantity, h.custody, h.counterpart]))
      : [];
    assertEquals(got, API_CARRY[name], name);
  }
});

Deno.test("custody - planCustodyTransfer: never creates custody; cross-product moves prepped only, bulk only", () => {
  const unbalanced = planCustodyTransfer({
    members: [{ uid: "a", before: bd({ ended: 2 }), after: bd({ ended: 1 }) }, { uid: "b", before: null, after: bd({ ended: 2 }) }],
    sameProduct: true,
  });
  assert(!unbalanced.ok && unbalanced.message.includes("cannot create or remove custody"));
  // A substitution after prep: X unpreps, Y preps (decision 1).
  const sub = planCustodyTransfer({
    members: [{ uid: "x", before: bd({ staged: 2, committed: 1 }), after: bd({ committed: 3 }) }, { uid: "y", before: bd({ committed: 2 }), after: bd({ staged: 2 }) }],
    sameProduct: false,
  });
  assertEquals(sub.ok && sub.steps.flatMap((st) => st.halves.map((h) => [h.type, h.uid_booking, h.quantity])), [
    ["unprep", "x", 2],
    ["prep", "y", 2],
  ]);
  // After check-out it is refused.
  const late = planCustodyTransfer({
    members: [{ uid: "x", before: bd({ held: 2 }), after: null }, { uid: "y", before: null, after: bd({ held: 2 }) }],
    sameProduct: false,
  });
  assert(!late.ok && late.message.includes("Only prepped units move"));
  // A serialized substitution is refused.
  const sets = (staged: number[]) => ({ ...emptyBookingUnitSets(), staged });
  const serial = planCustodyTransfer({
    members: [
      { uid: "x", before: bd({ staged: 1 }), after: bd({ committed: 1 }), unitsBefore: sets([5]), unitsAfter: sets([]) },
      { uid: "y", before: bd({ committed: 1 }), after: bd({ staged: 1 }), unitsBefore: sets([]), unitsAfter: sets([5]) },
    ],
    sameProduct: false,
  });
  assert(!serial.ok && serial.message.includes("tracked by number"));
  // A same-product rebook of named units carries them, and mismatched units are refused.
  const ext = planCustodyTransfer({
    members: [
      { uid: "a", before: bd({ held: 2 }), after: bd({}), unitsBefore: { ...sets([]), held: [3, 4] }, unitsAfter: sets([]) },
      { uid: "b", before: null, after: bd({ held: 2 }), unitsBefore: null, unitsAfter: { ...sets([]), held: [3, 4] } },
    ],
    sameProduct: true,
  });
  assertEquals(ext.ok && ext.steps[0].halves.map((h) => h.units), [[3, 4], [3, 4]]);
});

Deno.test("custody - substitutionCapacity: prepped units move; anything past the prep shelf, or a tracked unit, refuses", () => {
  assertEquals(substitutionCapacity({ uid: "x", breakdown: bd({ staged: 2, committed: 1 }) }), { staged: 2, refusal: null });
  assert(substitutionCapacity({ uid: "x", breakdown: bd({ held: 1, staged: 1 }) }).refusal?.includes("past the prep shelf"));
  assert(substitutionCapacity({ uid: "x", breakdown: bd({ staged: 1 }), units: { cleaning: [], damaged: [], lost: [], maintenance: [], lost_unrecovered: [], transit_to_holder: [], transit_to_owner: [], held: [], staged: [5], ended: [] } }).refusal?.includes("tracked by number"));
});

// ── offers on a tracked booking ──────────────────────────────────────

Deno.test("custody - custodyOfferSources and a unit-aware expandCustodyOffer", () => {
  assertEquals(custodyOfferSources("check_out"), ["committed", "staged"]);
  assertEquals(custodyOfferSources("check_in"), ["held"]);
  const sets = (staged: number[]) => ({ ...emptyBookingUnitSets(), staged });
  // 2 prepped and named (3, 4), 1 prepped untracked, 1 reserved: picking 3, 7, 8 sends 3 out,
  // lets 7 stand for the untracked prepped unit, and preps 8 on the way.
  const b = { type: "rental" as const, quantity: 4, status: "part_staged" as const, breakdown: bd({ staged: 3, committed: 1 }), units: sets([3, 4]) };
  assertEquals(expandCustodyOffer(b, { rule: "check_out" }, 3, ROW, [8, 3, 7]), [
    { rule: "prep", path_source_item: ROW, quantity: 1, units: [8] },
    { rule: "check_out", path_source_item: ROW, quantity: 3, units: [3, 7, 8] },
  ]);
  assertEquals(expandCustodyOffer(b, { rule: "unprep" }, 1, ROW, []), [{ rule: "unprep", path_source_item: ROW, quantity: 1 }]);
  assertEquals(expandCustodyOffer(b, { rule: "unprep" }, 1, ROW, [4]), [{ rule: "unprep", path_source_item: ROW, quantity: 1, units: [4] }]);
  // And what it sends applies.
  const applied = applyCustodyActions(b, expandCustodyOffer(b, { rule: "check_out" }, 3, ROW, [8, 3, 7]));
  assertEquals(applied.units?.held, [3, 7, 8]);
});
