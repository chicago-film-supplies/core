/**
 * The inbound booking ladder's declarations (`schemas/_inbound-breakdown.ts`)
 * and the movement contract's `booking_ladder` — one-document-model 7a, C1 and
 * the additive half of C2.
 *
 * Since W2 C10 the inbound breakdown is keyed by the one stage vocabulary, so
 * what this file used to pin per inbound key (ownership, terminality, live
 * keys, the plan/history split, the unit buckets, the stage twins) is the
 * hand-written literal table in `tests/custody-stage-table.test.ts` and the
 * shared assertions in `tests/custody.test.ts`. What stays here is the
 * inbound-only surface: its labels, its schema, its place table.
 */
import { assert, assertEquals } from "@std/assert";
import {
  CUSTODY_PLACE_KINDS,
  CUSTODY_STAGES,
  emptyBookingBreakdown,
  INBOUND_CUSTODY_PLACE_KINDS,
  INBOUND_STAGE_LABELS,
  InboundBreakdownSchema,
  MOVEMENT_CONTRACTS,
  MOVEMENT_KIND_CODES,
  MOVEMENT_KIND_UNDOES,
  MOVEMENT_KINDS,
  MOVEMENT_TYPES,
  movementKindLadder,
  PLAN_STAGES,
  stageOwned,
} from "../src/schemas/mod.ts";

Deno.test("inbound labels are UNIQUE (display rule T9: one heading per key)", () => {
  const labels = Object.values(INBOUND_STAGE_LABELS);
  assertEquals(new Set(labels).size, labels.length, `duplicate label in ${labels.join(", ")}`);
  assertEquals(new Set(Object.keys(INBOUND_STAGE_LABELS)), new Set(CUSTODY_STAGES));
});

Deno.test("the empty breakdown parses and has every stage at zero; a retired key is refused", () => {
  const empty = emptyBookingBreakdown();
  assertEquals(InboundBreakdownSchema.safeParse(empty).success, true);
  for (const k of CUSTODY_STAGES) assertEquals(empty[k], 0, k);
  // strict: a pre-W2 key no longer parses, so a stored document missed by the rewrite is loud
  assertEquals(InboundBreakdownSchema.safeParse({ ...empty, stocked: 0 }).success, false);
});

Deno.test("the inbound place table is total, and owned stages are places CFS holds", () => {
  for (const k of CUSTODY_STAGES) {
    const kinds = INBOUND_CUSTODY_PLACE_KINDS[k];
    assert(kinds.length > 0, k);
  }
  // The stages a Buy REACHES and owns are somewhere in CFS (a shelf). Literal, not
  // `stageOwned`: a Buy also owns `transit_to_owner` (on the road back to its vendor,
  // ruling 227) and the open out-of-service stages it never reaches (ruling 225).
  for (const k of ["staged", "held", "damaged"] as const) {
    assert(stageOwned("inbound", "sale", k), `a Buy owns ${k}`);
    assert(INBOUND_CUSTODY_PLACE_KINDS[k].includes("locations"), `${k} is owned but placed nowhere in CFS`);
  }
  // The plan stages are outside.
  for (const k of PLAN_STAGES) assertEquals([...INBOUND_CUSTODY_PLACE_KINDS[k]], ["outside"], k);
  // ⚠️ A shared stage can mean a different place on the two ladders: the reason
  // for a second table. If this ever reads equal, the second table is dead weight.
  assert(
    JSON.stringify(INBOUND_CUSTODY_PLACE_KINDS.held) !== JSON.stringify(CUSTODY_PLACE_KINDS.held),
    "inbound held and outbound held now name the same place",
  );
});

Deno.test("a type's ladders are exactly its booking-bearing codes' ladders, and empty EXACTLY when the booking axis is forbidden", () => {
  for (const type of MOVEMENT_TYPES) {
    const c = MOVEMENT_CONTRACTS[type];
    const ofCodes = new Set(
      MOVEMENT_KIND_CODES.filter((code) => MOVEMENT_KINDS[code].type === type).map((code) => movementKindLadder(code)),
    );
    assertEquals(c.ladders.length === 0, c.booking === "forbidden", type);
    if (c.booking !== "forbidden") assertEquals([...c.ladders].sort(), [...ofCodes].sort(), type);
  }
  // The merge is real: `stage` runs on both.
  assertEquals([...MOVEMENT_CONTRACTS.stage.ladders].sort(), ["inbound", "outbound"]);
});

Deno.test("an undo code's ladder is its forward's", () => {
  for (const code of MOVEMENT_KIND_CODES) {
    const forward = MOVEMENT_KIND_UNDOES[code];
    if (forward !== undefined) assertEquals(movementKindLadder(code), movementKindLadder(forward), code);
  }
  assertEquals(movementKindLadder("put_away_undo"), "inbound");
});
