/**
 * Custody unification W1, step C1 (`api-cloudrun/.claude/plans/custody-unification-RECORD.md`):
 * the frozen answers of 2026-11-30, `tests/fixtures/custody-baseline.json`.
 *
 * Until W2 C10 this file also re-captured the fixture from the functions it
 * was taken from and required equality. Those functions were deleted at C10
 * (the stored keys became the stages), so that half retired with them, as the
 * plan said it would; the per-cell ownership, closure and live answers it
 * guarded are now the hand-written literal table in
 * `tests/custody-stage-table.test.ts` (ruling 237). What stays is the fixture
 * as frozen DATA for the W1 pins that still read it (offers, statuses, the
 * reachability measure), and these checks that it can still be read.
 */
import { assert, assertEquals } from "@std/assert";
import { CUSTODY_STAGES } from "../src/schemas/mod.ts";
import { loadCustodyBaseline, RETIRED_KEY_STAGE, shapeStages, stageOfRetired } from "./helpers/custody-baseline.ts";

const fixture = loadCustodyBaseline();

Deno.test("custody baseline: the enumeration covers both ladders and both line types", () => {
  assertEquals(Object.keys(fixture.outbound).sort(), ["rental", "sale"]);
  assertEquals(Object.keys(fixture.inbound).sort(), ["rental", "sale"]);
  // A refusal is recorded as null, so a cell whose every step reads null on
  // BOTH line types would mean the projection stopped reaching the appliers.
  const anyStep = (cells: Record<string, { steps: Record<string, unknown> }>) =>
    Object.values(cells).some((c) => Object.values(c.steps).some((s) => s !== null));
  for (const ladder of [fixture.outbound, fixture.inbound]) {
    for (const cells of Object.values(ladder)) assertEquals(anyStep(cells), true);
  }
});

Deno.test("custody baseline: every retired key the fixture names maps to a stage, and no two keys of a ladder to one", () => {
  for (const ladder of ["outbound", "inbound"] as const) {
    const map = RETIRED_KEY_STAGE[ladder];
    const stages = Object.values(map);
    assertEquals(new Set(stages).size, stages.length, `${ladder}: two keys map to one stage`);
    for (const s of stages) assert((CUSTODY_STAGES as readonly string[]).includes(s), `${ladder}: ${s} is not a stage`);
    const cellsByType: Record<string, Record<string, { steps: Record<string, { moved: Record<string, number> } | null> }>> = fixture[ladder];
    for (const cells of Object.values(cellsByType)) {
      for (const [shape, cell] of Object.entries(cells)) {
        shapeStages(ladder, shape);
        for (const step of Object.values(cell.steps)) {
          if (step !== null) for (const k of Object.keys(step.moved)) stageOfRetired(ladder, k);
        }
      }
    }
  }
  // The one entry that is not a rename (inbound `lost` was the settled loss).
  assertEquals(RETIRED_KEY_STAGE.inbound.lost, "lost_unrecovered");
  assertEquals(RETIRED_KEY_STAGE.outbound.lost, "lost");
});
