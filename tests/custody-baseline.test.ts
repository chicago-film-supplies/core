/**
 * Custody unification W1, step C1 (`api-cloudrun/.claude/plans/custody-unification.md`):
 * today's custody answers, FROZEN before any new table lands.
 *
 * `tests/fixtures/custody-baseline.json` was captured on 2026-11-30 from
 * `captureCustodyBaseline()` (`tests/helpers/custody-baseline.ts`) at core
 * `94927379`. It holds, per (ladder, line type, stage), ownership, closure,
 * live custody, history, the derived status, the outbound offer menu, and what
 * each rule does to one unit there.
 *
 * The fixture is the oracle. W1's new tables (`CUSTODY_LADDERS`, the transition
 * table, the one status derivation, the one offer function) are pinned against
 * IT through their old→new maps, so a change to the functions it was captured
 * from cannot move the target they are checked against. Never regenerate it to
 * make this pass. When an owner rules a change, state it in a `RULED_CHANGES`
 * table with its reason, as `tests/movement-contract-pins.test.ts` does; anything
 * else that moves is a regression. The W2 cutover retires this file with the
 * functions it reads.
 */
import { assertEquals } from "@std/assert";
import { captureCustodyBaseline, type CustodyBaseline } from "./helpers/custody-baseline.ts";

const fixture = JSON.parse(
  Deno.readTextFileSync(new URL("./fixtures/custody-baseline.json", import.meta.url)),
) as CustodyBaseline;

Deno.test("custody baseline: today's functions still produce the frozen answers", () => {
  assertEquals(JSON.parse(JSON.stringify(captureCustodyBaseline())), fixture);
});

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
