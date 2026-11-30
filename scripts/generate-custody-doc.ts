/**
 * Generates `src/schemas/custody.generated.md`: the custody model as one
 * readable page, rendered from the tables that ARE the model
 * (custody-unification C9, P1 and P2). Nothing in the page is written by hand,
 * so it cannot drift from `schemas/custody-ladders.ts`,
 * `schemas/custody-transitions.ts`, `schemas/movement-kinds.ts` or
 * `schemas/sided.ts`. The `cfs-custody` skill (claude-plugins, K1) cites it and
 * gates its glossary against it.
 *
 * `tests/custody-doc.test.ts` compares {@link renderCustodyDoc}'s return value
 * to the committed file, and `deno task check:generated` diffs `--stdout`
 * against it, so a table edit without a regenerate fails both.
 *
 * Usage:
 *   deno task generate-custody-doc            # write the file
 *   deno run --allow-read scripts/generate-custody-doc.ts --stdout
 */
import { COMPONENT_TYPES } from "../src/schemas/common.ts";
import {
  CUSTODY_LADDERS,
  CUSTODY_STAGES,
  CUSTODY_TRANSITION_IDS,
  CUSTODY_TRANSITIONS,
  type CustodyStage,
  INBOUND_BOOKING_TYPES,
  INITIATOR_DERIVATION,
  isLadderTransition,
  type LadderTransition,
  KEPT_SEPARATE,
  KEPT_SEPARATE_IDS,
  MOVEMENT_KIND_CODES,
  MOVEMENT_KINDS,
  MOVEMENT_TWINS,
  type SidedCell,
  type TransitionNotApplicable,
  stageCloses,
  stageIsHistory,
  stageLive,
  stageOwned,
} from "../src/schemas/mod.ts";

export const CUSTODY_DOC_PATH = "src/schemas/custody.generated.md";

/** One table cell: pipes and newlines would break the row. */
const cell = (s: string): string => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");

function table(head: readonly string[], rows: readonly (readonly string[])[]): string {
  return [
    `| ${head.join(" | ")} |`,
    `|${head.map(() => "---").join("|")}|`,
    ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`),
  ].join("\n");
}

function stagesSection(): string {
  const rows = CUSTODY_STAGES.map((s) => [
    `\`${s}\``,
    CUSTODY_LADDERS.outbound.stages[s].label,
    CUSTODY_LADDERS.inbound.stages[s].label,
    stageIsHistory(s) ? "yes" : "",
  ]);
  return [
    "## Stages",
    "",
    "One stored vocabulary for both ladders (ruling 220); the label is the ladder's. `history` marks a stage whose units have left the plan.",
    "",
    table(["stage", "outbound", "inbound", "history"], rows),
  ].join("\n");
}

/** `owned · closes · live` for one cell, from the derived predicates. */
function flags(owned: boolean, closes: boolean, live: boolean): string {
  return [owned ? "owned" : "", closes ? "closes" : "", live ? "live" : ""].filter((x) => x !== "").join(" · ") || "—";
}

function derivedSection(): string {
  const outbound = table(
    ["stage", ...COMPONENT_TYPES],
    CUSTODY_STAGES.map((s: CustodyStage) => [
      `\`${s}\``,
      ...COMPONENT_TYPES.map((t) =>
        flags(stageOwned("outbound", t, s), stageCloses("outbound", t, s), stageLive("outbound", t, s))
      ),
    ]),
  );
  const inbound = table(
    ["stage", ...INBOUND_BOOKING_TYPES],
    CUSTODY_STAGES.map((s: CustodyStage) => [
      `\`${s}\``,
      ...INBOUND_BOOKING_TYPES.map((t) =>
        flags(stageOwned("inbound", t, s), stageCloses("inbound", t, s), stageLive("inbound", t, s))
      ),
    ]),
  );
  return [
    "## Ownership, closure and live custody",
    "",
    "Derived from each ladder's ownership edges and closure stage (rulings 219, 224), per line type. `owned`: CFS owns units at that stage. `closes`: units there are done. `live`: units there hold custody an edit must keep. A cell no stored key reaches today is shown as the table derives it; the tests pin the reachable cells (ruling 237).",
    "",
    "### Outbound",
    "",
    outbound,
    "",
    "### Inbound",
    "",
    inbound,
  ].join("\n");
}

function keyMapSection(): string {
  const rows: string[][] = [];
  for (const ladder of ["outbound", "inbound"] as const) {
    const seen = new Map<string, string>();
    for (const map of Object.values(CUSTODY_LADDERS[ladder].key_map)) {
      for (const [key, stage] of Object.entries(map as Readonly<Record<string, string>>)) seen.set(key, stage);
    }
    for (const [key, stage] of seen) rows.push([ladder, `\`${key}\``, `\`${stage}\``]);
  }
  return [
    "## Stored keys today → stages",
    "",
    "The hand-written old → new map the W2 rewrite reuses. It is the same for every line type of a ladder.",
    "",
    table(["ladder", "stored key", "stage"], rows),
  ].join("\n");
}

/** An arm's cell: the movement it writes, or why it writes none (`utils/custody.ts`' `armCell` wording). */
function armCell(a: { movement: string | null } | null): string {
  return a === null ? "refused" : a.movement === null ? "no movement" : `\`${a.movement}\``;
}

function transitionsSection(): string {
  const side = <R extends string>(t: TransitionNotApplicable | LadderTransition<R>): string => {
    if (!isLadderTransition(t)) return `n/a${t.removed_by ? ` (until ${t.removed_by})` : ""}`;
    const arms = Object.entries(t.arms).map(([type, a]) => [type, armCell(a)] as const);
    const distinct = new Set(arms.map(([, c]) => c));
    return distinct.size === 1 ? `${t.label} (${arms[0][1]})` : `${t.label} (${arms.map(([type, c]) => `${type}: ${c}`).join("; ")})`;
  };
  const rows = CUSTODY_TRANSITION_IDS.map((id) => {
    const t = CUSTODY_TRANSITIONS[id];
    return [`\`${id}\``, t.direction, side(t.outbound), side(t.inbound)];
  });
  return [
    "## Transitions",
    "",
    "One rule table keyed by stage transition (ruling 221), in menu order. A cell names the arm's label and the movement(s) it writes; `n/a` is a declared absence.",
    "",
    table(["transition", "direction", "outbound", "inbound"], rows),
  ].join("\n");
}

function movementKindsSection(): string {
  const rows = MOVEMENT_KIND_CODES.map((code) => {
    const k = MOVEMENT_KINDS[code];
    const twin = MOVEMENT_TWINS[code];
    const off = k.decrease_offset;
    return [
      `\`${code}\``,
      `\`${k.w2_type}\``,
      k.ownership,
      k.basis_source,
      k.posting_document,
      off.sale === off.rental ? (off.sale ?? "—") : `sale: ${off.sale ?? "—"}, rental: ${off.rental ?? "—"}`,
      "twin" in twin ? `\`${twin.twin}\`` : "—",
    ];
  });
  return [
    "## Movement kinds",
    "",
    "Frozen id codes (append-only, ruling 222), the type each becomes at W2, and the money facts a movement will store.",
    "",
    table(["code", "W2 type", "ownership", "basis source", "posting document", "decrease offset", "twin"], rows),
  ].join("\n");
}

function sidedRow(id: string, c: SidedCell<unknown>): string[] {
  if ("same" in c) return [`\`${id}\``, "same", "", ""];
  return [`\`${id}\``, c.kind, c.reason, "removed_by" in c && c.removed_by ? c.removed_by : ""];
}

function decisionsSection(): string {
  const kept = KEPT_SEPARATE_IDS.map((id) => {
    const d = KEPT_SEPARATE[id];
    return [`\`${id}\``, d.kind, d.reason, "removed_by" in d && d.removed_by ? d.removed_by : ""];
  });
  const initiator = Object.entries(INITIATOR_DERIVATION).map(([id, c]) => sidedRow(id, c));
  return [
    "## Decisions not to unify",
    "",
    "Every difference between the ladders that stays, with its reason (P1). A `gap` names what removes it.",
    "",
    table(["id", "kind", "reason", "removed by"], kept),
    "",
    "### Reading an initiator's bookings",
    "",
    table(["case", "kind", "reason", "removed by"], initiator),
  ].join("\n");
}

/** The whole page. Pure: the test compares it to the committed file. */
export function renderCustodyDoc(): string {
  return [
    "# The custody model",
    "",
    "<!-- GENERATED by scripts/generate-custody-doc.ts — do not edit; run `deno task generate-custody-doc`. -->",
    "",
    "Rendered from `schemas/custody-ladders.ts`, `schemas/custody-transitions.ts`, `schemas/movement-kinds.ts` and `schemas/sided.ts`. The rationale lives in the `cfs-custody` skill; this page is the vocabulary and the tables.",
    "",
    stagesSection(),
    "",
    derivedSection(),
    "",
    keyMapSection(),
    "",
    transitionsSection(),
    "",
    movementKindsSection(),
    "",
    decisionsSection(),
    "",
  ].join("\n");
}

if (import.meta.main) {
  const out = renderCustodyDoc();
  if (Deno.args.includes("--stdout")) {
    await Deno.stdout.write(new TextEncoder().encode(out));
  } else {
    await Deno.writeTextFile(new URL(`../${CUSTODY_DOC_PATH}`, import.meta.url), out);
    console.log(`Wrote ${CUSTODY_DOC_PATH}`);
  }
}
