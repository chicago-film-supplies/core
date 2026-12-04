/**
 * **The custody stage table as a hand-written LITERAL** (custody unification
 * ruling 237, W2 step C10; `api-cloudrun/.claude/plans/custody-unification.md`).
 *
 * W1 pinned `stageOwned` / `stageCloses` / `stageLive` / `stageIsHistory`
 * (`schemas/custody-ladders.ts`) equal to TODAY's functions through the old→new
 * key map (`tests/custody-ladders.test.ts`). The W2 cutover deletes those
 * functions and that map, so the pins would have nothing left to compare
 * against. This file is what outlives them: every (ladder × line type × stage)
 * cell written out by hand, compared to the derived predicates.
 *
 * ⭐ **A change to the custody model is a visible edit here.** Rulings 212
 * (`lost` opens, `lost_unrecovered` terminal), 226 (inbound `damaged` splits
 * into the open `damaged` and the terminal `damaged_settled`, ruling 307) and
 * 293 (a Subrent's open out-of-service stages are live) changed cells of this
 * table at W2 C10 step 5; each change is a diff of the literal, never a silent
 * consequence of a table edit elsewhere.
 *
 * Each cell is four characters, one per question, `-` for no:
 *
 * | pos | letter | question | predicate |
 * |---|---|---|---|
 * | 1 | `O` | does CFS own units here? | `stageOwned` |
 * | 2 | `C` | are units here terminal (the booking closes)? | `stageCloses` |
 * | 3 | `L` | are units here live custody (an edit must keep them)? | `stageLive` |
 * | 4 | `H` | are units here custody history (past the plan)? | `stageIsHistory` |
 *
 * Do NOT regenerate this literal from the predicates: a table copied from the
 * function it checks can only agree with it. Change a cell by hand, and say
 * which ruling moved it in the commit.
 */
import { assertEquals } from "@std/assert";
import {
  CUSTODY_LADDERS,
  CUSTODY_STAGES,
  type CustodyStage,
  type LadderLineType,
  stageCloses,
  stageIsHistory,
  stageLive,
  stageOwned,
} from "../src/schemas/mod.ts";
import type { BookingLadderType } from "../src/schemas/mod.ts";

type Cell = string;
type Column = Readonly<Record<CustodyStage, Cell>>;

/** A Sale, Service and Surcharge line share one column: out at the hand-off, back on a return. */
const OUTBOUND_SOLD: Column = {
  quoted: "O---",
  committed: "O---",
  transit_to_holder: "O-LH",
  staged: "O-LH",
  held: "-C-H",
  transit_to_owner: "-C-H",
  ended: "OC-H",
  // Ruling 212: open until recovered or not.
  lost: "---H",
  damaged: "-C-H",
  cleaning: "-C-H",
  maintenance: "-C-H",
  lost_unrecovered: "-C-H",
  damaged_settled: "-C-H",
};

/** The expected table: `<ladder>:<line type>` → stage → cell. */
export const STAGE_TABLE: Readonly<Record<string, Column>> = {
  "outbound:rental": {
    quoted: "O---",
    committed: "O---",
    transit_to_holder: "O-LH",
    staged: "O-LH",
    held: "O-LH",
    transit_to_owner: "O-LH",
    ended: "OC-H",
    // Ruling 212: a lost unit holds the booking open, and is in nobody's hands.
    lost: "O--H",
    damaged: "OC-H",
    cleaning: "OC-H",
    maintenance: "OC-H",
    lost_unrecovered: "OC-H",
    // Ruling 307: reached by no outbound step.
    damaged_settled: "OC-H",
  },
  "outbound:sale": OUTBOUND_SOLD,
  "outbound:service": OUTBOUND_SOLD,
  "outbound:surcharge": OUTBOUND_SOLD,
  // A Buy: CFS owns the units from receipt, and they are done once stocked.
  "inbound:sale": {
    quoted: "----",
    committed: "----",
    transit_to_holder: "--LH",
    staged: "O-LH",
    held: "OC-H",
    transit_to_owner: "OC-H",
    ended: "-C-H",
    // Open and live on this ladder (rulings 226, 293). A Buy reaches only `damaged`
    // (received broken, a vendor claim); its loss after receipt is a shelf event (ruling 225).
    lost: "O-LH",
    damaged: "O-LH",
    cleaning: "O-LH",
    maintenance: "O-LH",
    // Settled: back with the vendor (ruling 248).
    lost_unrecovered: "-C-H",
    damaged_settled: "-C-H",
  },
  // A Subrent: never owned, done once sent back or settled.
  "inbound:rental": {
    quoted: "----",
    committed: "----",
    transit_to_holder: "--LH",
    staged: "--LH",
    held: "--LH",
    transit_to_owner: "--LH",
    ended: "-C-H",
    // Ruling 293: still supplying and still owed, so live for the keep and the cancel refusal.
    lost: "--LH",
    damaged: "--LH",
    cleaning: "--LH",
    maintenance: "--LH",
    lost_unrecovered: "-C-H",
    damaged_settled: "-C-H",
  },
};

/** The cell the predicates derive for one (ladder, line type, stage). */
function derivedCell<L extends BookingLadderType>(ladder: L, type: LadderLineType<L>, stage: CustodyStage): Cell {
  return [
    stageOwned(ladder, type, stage) ? "O" : "-",
    stageCloses(ladder, type, stage) ? "C" : "-",
    stageLive(ladder, type, stage) ? "L" : "-",
    stageIsHistory(stage) ? "H" : "-",
  ].join("");
}

/** Every cell where `expected` and the predicates disagree, as `<ladder>:<type> <stage>: expected X, derived Y`. */
function disagreements(expected: Readonly<Record<string, Column>>): string[] {
  const out: string[] = [];
  for (const ladder of ["outbound", "inbound"] as const) {
    for (const type of Object.keys(CUSTODY_LADDERS[ladder].line_types) as LadderLineType<typeof ladder>[]) {
      const column = expected[`${ladder}:${type}`];
      for (const stage of CUSTODY_STAGES) {
        const derived = derivedCell(ladder, type, stage);
        const want = column?.[stage];
        if (want !== derived) out.push(`${ladder}:${type} ${stage}: expected ${want}, derived ${derived}`);
      }
    }
  }
  return out;
}

Deno.test("the custody stage table: every (ladder × line type × stage) cell equals the hand-written literal", () => {
  assertEquals(disagreements(STAGE_TABLE), []);
});

Deno.test("the custody stage table: it covers exactly the table's line types, and every column every stage", () => {
  const ladders = ["outbound", "inbound"] as const;
  const columns = ladders.flatMap((l) => Object.keys(CUSTODY_LADDERS[l].line_types).map((t) => `${l}:${t}`));
  assertEquals(Object.keys(STAGE_TABLE).sort(), columns.sort());
  for (const [column, cells] of Object.entries(STAGE_TABLE)) {
    assertEquals(Object.keys(cells).sort(), [...CUSTODY_STAGES].sort(), column);
    for (const [stage, cell] of Object.entries(cells)) {
      assertEquals(/^[O-][C-][L-][H-]$/.test(cell), true, `${column} ${stage}: malformed cell ${cell}`);
    }
  }
});

Deno.test("the custody stage table: a planted wrong cell is reported, and only that cell", () => {
  const planted = {
    ...STAGE_TABLE,
    "inbound:rental": { ...STAGE_TABLE["inbound:rental"], held: "O-LH" },
  };
  assertEquals(disagreements(planted), ["inbound:rental held: expected O-LH, derived --LH"]);
});
