/**
 * Every freeze table's rows, and the readers of `INITIATOR_FIELD_FREEZE` and
 * `CUSTODY_FIELD_FREEZE` (`utils/field-freeze.ts`): every class has a row, every row says who enforces
 * it, and each `frozen_when` freezes exactly when it says.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  CUSTODY_FIELD_CLASSES,
  CUSTODY_FIELD_FREEZE,
  type CustodyStage,
  type FreezeEnforcement,
  INITIATOR_FIELD_CLASSES,
  INITIATOR_FIELD_FREEZE,
  INITIATOR_STATUSES,
  INVOICE_FIELD_FREEZE,
  OOS_FIELD_FREEZE,
  type InitiatorFieldClass,
  type InitiatorStatus,
  PLAN_STAGES,
  SHARED_LINE_TYPES,
  SIDES,
  unitsPastPlan,
} from "../src/schemas/mod.ts";
import { assertInitiatorEdit, DocumentActionRefusal, initiatorActionsFor } from "../src/utils/document-actions.ts";
import { custodyFieldIsFrozen, initiatorFieldIsFrozen, rowUnitsIn } from "../src/utils/field-freeze.ts";

// ── the tables ───────────────────────────────────────────────────────

Deno.test("every class has a row, in both tables", () => {
  assertEquals(Object.keys(INITIATOR_FIELD_FREEZE), [...INITIATOR_FIELD_CLASSES]);
  assertEquals(Object.keys(CUSTODY_FIELD_FREEZE), [...CUSTODY_FIELD_CLASSES]);
});

Deno.test("every side of every row names a member, or says why it has none; no class is empty on both", () => {
  for (const [cls, row] of [...Object.entries(INITIATOR_FIELD_FREEZE), ...Object.entries(CUSTODY_FIELD_FREEZE)]) {
    let answered = 0;
    for (const side of SIDES) {
      const members = row.members[side];
      if ("not_applicable" in members) assert(members.not_applicable.length > 20, `${cls} ${side}: state the reason`);
      else {
        assert(members.length > 0, `${cls} ${side}`);
        answered++;
      }
    }
    assert(answered > 0, `${cls} applies to neither side`);
  }
});

Deno.test("every refuse row names its refusing call sites, and each core/ one resolves", async () => {
  // The propagation catalog's form (`tests/propagation.test.ts`), with the anchor
  // REQUIRED: a path alone would not say which refusal is meant. api-cloudrun's
  // `enforcedByResolves` resolves the refs into that repo.
  const shape = /^[a-z0-9-]+\/[A-Za-z0-9_./-]+\.ts::.+$/;
  let refusing = 0;
  let resolved = 0;
  const tables = [INVOICE_FIELD_FREEZE, INITIATOR_FIELD_FREEZE, CUSTODY_FIELD_FREEZE, OOS_FIELD_FREEZE];
  for (const [cls, row] of tables.flatMap((t): [string, FreezeEnforcement][] => Object.entries(t))) {
    if (row.enforced !== "refuse") continue;
    refusing++;
    assert(row.enforced_by.length > 0, cls);
    for (const ref of row.enforced_by) {
      assert(shape.test(ref), `${cls}: ${ref}`);
      const [path, anchor] = ref.split("::");
      if (!path.startsWith("core/")) continue;
      const text = await Deno.readTextFile(new URL(`../${path.slice("core/".length)}`, import.meta.url));
      assert(text.includes(anchor), `${cls}: "${anchor}" is not in ${path}`);
      resolved++;
    }
  }
  assert(refusing >= 19 && resolved >= 1, `only ${refusing} refusing rows and ${resolved} core refs reached`);
});

// ── the initiator reader ─────────────────────────────────────────────

const at = (status: InitiatorStatus) => ({ status });
/** The statuses a document-scope class is frozen on. */
const frozenOn = (side: typeof SIDES[number], cls: InitiatorFieldClass) =>
  INITIATOR_STATUSES.filter((s) => initiatorFieldIsFrozen(side, at(s), cls));

Deno.test("items freeze on canceled alone, both sides: a complete initiator takes an edit and reopens", () => {
  for (const side of SIDES) assertEquals(frozenOn(side, "items"), ["canceled"], side);
});

Deno.test("line_days are kept on finished business, orders only", () => {
  assertEquals(frozenOn("receivable", "line_days"), ["complete", "canceled"]);
  assertEquals(frozenOn("payable", "line_days"), []);
});

Deno.test("each line-scope class: the side, line type and fact that freeze it", () => {
  // Every (class, side, type) that freezes once its fact holds, written out by hand.
  const all = ["sale", "rental", "service", "replacement"];
  const want: Record<string, Record<string, string[]>> = {
    unit_cost: { receivable: [], payable: ["sale"] },
    hire_start: { receivable: [], payable: ["rental"] },
    basis: { receivable: all, payable: all },
    product: { receivable: [], payable: ["sale", "rental"] },
    grain: { receivable: [], payable: all },
  };
  const lineScope = INITIATOR_FIELD_CLASSES.filter((c) => INITIATOR_FIELD_FREEZE[c].scope === "line");
  assertEquals(lineScope, Object.keys(want) as InitiatorFieldClass[]);
  for (const cls of lineScope) {
    const byUnits = INITIATOR_FIELD_FREEZE[cls].frozen_when === "units_in";
    for (const side of SIDES) {
      const frozen = SHARED_LINE_TYPES.filter((type) => initiatorFieldIsFrozen(side, null, cls, { type, received: 1, touched: true }));
      assertEquals(frozen, want[cls][side], `${cls} ${side}`);
      for (const type of SHARED_LINE_TYPES) {
        // The OTHER fact never freezes it: a billed line with nothing received keeps its cost editable.
        const other = { type, received: byUnits ? 0 : 1, touched: byUnits };
        assertEquals(initiatorFieldIsFrozen(side, null, cls, other), false, `${cls} ${side} ${type}`);
      }
    }
  }
  assertEquals(initiatorFieldIsFrozen("receivable", null, "basis", { type: "surcharge", touched: true }), true, "a receivable-only type reads a class open to every type");
});

Deno.test("an unstated fact throws; it never reads as editable", () => {
  assertThrows(() => initiatorFieldIsFrozen("payable", null, "items"), Error, "the status");
  assertThrows(() => initiatorFieldIsFrozen("payable", at("active"), "basis"), Error, "the line");
  assertThrows(() => initiatorFieldIsFrozen("receivable", at("active"), "unit_cost"), Error, "the line");
  assertThrows(() => initiatorFieldIsFrozen("payable", null, "unit_cost", { type: "sale", touched: true }), Error, "received");
  assertThrows(() => initiatorFieldIsFrozen("payable", null, "basis", { type: "sale", received: 1 }), Error, "touched");
});

// ── the offer and the assert ─────────────────────────────────────────

Deno.test("edit_items is offered on every initiator status, naming its frozen document classes; the assert refuses items", () => {
  const want: Record<typeof SIDES[number], Partial<Record<InitiatorStatus, InitiatorFieldClass[]>>> = {
    receivable: { complete: ["line_days"], canceled: ["items", "line_days"] },
    payable: { canceled: ["items"] },
  };
  for (const side of SIDES) {
    for (const status of INITIATOR_STATUSES) {
      const initiator = { uid: "i", number: 93, status, items: [], destinations: [] };
      const offers = initiatorActionsFor(side, initiator, {
        billing: [],
        credits: [],
        accounting: { formulas: new Map(), holidays: [] },
        custody: new Map(),
        now: "2026-12-11T12:00:00.000-06:00",
        replacement_units: 0,
        on_request_units: 0,
      });
      const offer = offers.find((o) => o.action === "edit_items");
      assertEquals(offer, { key: "edit_items", action: "edit_items", frozen_classes: want[side][status] ?? [] }, `${side} ${status}`);
      const edit = () => assertInitiatorEdit(side, initiator, { action: "edit_items" });
      if (status === "canceled") assertThrows(edit, DocumentActionRefusal, "93 is canceled, so its items cannot change");
      else edit();
    }
  }
});

// ── the custody reader ───────────────────────────────────────────────

Deno.test("a custody row's quantity: lowering below the units in is frozen, a raise never is", () => {
  const frozen = (units_in: number, quantity: number, next_quantity: number) => custodyFieldIsFrozen("quantity", { units_in, quantity, next_quantity });
  assertEquals(frozen(3, 5, 4), false, "still above what moved");
  assertEquals(frozen(3, 5, 3), false, "down to exactly what moved");
  assertEquals(frozen(3, 5, 2), true);
  assertEquals(frozen(3, 5, 0), true, "removing the row");
  assertEquals(frozen(0, 5, 0), false, "nothing moved");
  // More came than the row states: a raise that is still short is allowed, and so is no change.
  assertEquals(frozen(8, 5, 6), false);
  assertEquals(frozen(8, 5, 5), false);
  assertEquals(frozen(8, 5, 4), true);
});

Deno.test("unitsPastPlan counts every stage but the plan's, returned and lost units included", () => {
  assertEquals(unitsPastPlan({}), 0);
  const stages: Partial<Record<CustodyStage, number>> = { quoted: 1, committed: 2, staged: 4, held: 8, ended: 16, lost: 32 };
  assertEquals(unitsPastPlan(stages), 60);
  assertEquals(unitsPastPlan(Object.fromEntries(PLAN_STAGES.map((s) => [s, 5]))), 0);
});

Deno.test("rowUnitsIn: the ladder's received units, less staged units swapped out, plus units swapped in", () => {
  const stages = { committed: 4, transit_to_holder: 1, staged: 2, held: 3, ended: 1, lost: 1 };
  assertEquals(rowUnitsIn("outbound", stages), 8, "every stage past the plan");
  assertEquals(rowUnitsIn("inbound", stages), 7, "a unit still arriving is not in");
  assertEquals(rowUnitsIn("outbound", stages, { out: 1 }), 7);
  assertEquals(rowUnitsIn("outbound", stages, { out: 5 }), 6, "only the staged units follow a swap");
  assertEquals(rowUnitsIn("inbound", { staged: 5 }, { in: 2 }), 7, "a receipt row taking units from X holds them too");
  assertEquals(rowUnitsIn("inbound", {}), 0);
});
