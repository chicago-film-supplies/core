/**
 * The stage-literal comparison ratchet (custody-unification C9, P1).
 *
 * A comparison against a custody stage name by literal (`key === "held"`,
 * `stage !== "received"`) is a place where code decides something about a
 * stage by its SPELLING rather than reading `CUSTODY_LADDERS`. Spellings are
 * the weak point: the same name means different places on the two ladders
 * (`held` is the customer's hands outbound and CFS's shelf inbound; `lost` and
 * `damaged` exist on both with different owners), and W2 rewrites every stored
 * stage name. Each such comparison is a site the cutover must find by hand.
 *
 * So the sites are counted per file and the counts only FALL. Ask the table
 * instead: `stageOwned`, `stageCloses`, `stageLive`, `stageIsHistory`, the
 * stock predicates, a slot field. A new comparison that genuinely needs the
 * spelling raises its file's count in the same commit and says why.
 *
 * The literal set is DERIVED from the three live vocabularies — the outbound
 * and inbound breakdown keys today and the stage vocabulary W2 stores — so a
 * stage added to any of them is counted on arrival. A literal that is also a
 * status (`quoted`, `reserved`) or an out-of-service reason (`lost`, `damaged`)
 * is counted too: each is coupled to a stage name and moves with it at W2.
 *
 * Comment lines are skipped.
 */
import { assert, assertEquals } from "@std/assert";
import { CUSTODY_STAGES, LADDER_CHAIN, OFF_CHAIN_STAGES } from "../src/schemas/mod.ts";

const SRC_DIR = new URL("../src/", import.meta.url);
const COMMENT_LINE_RE = /^\s*(?:\/\/|\*|\/\*)/;

/**
 * The stored keys W2 step C10 retired, written out by hand because the lists
 * that declared them are deleted. A comparison with one of these in `src/` can
 * never match a stored value after the cutover, so it stays counted.
 */
const RETIRED_STORED_KEYS: readonly string[] = [
  "reserved", "prepped", "out", "returned",
  "ordered", "transit_inbound", "received", "stocked", "transit_outbound", "sent_back",
];

/** Every stage spelling, old and new, longest first so the alternation never stops at a prefix. */
export const STAGE_LITERALS: readonly string[] = [
  ...new Set<string>([...CUSTODY_STAGES, ...LADDER_CHAIN, ...OFF_CHAIN_STAGES, ...RETIRED_STORED_KEYS]),
].sort((a, b) => b.length - a.length || a.localeCompare(b));

const alt = STAGE_LITERALS.join("|");
/** A comparison with a stage literal, either way round. */
export const STAGE_COMPARISON_RE: RegExp = new RegExp(`[!=]==?\\s*"(?:${alt})"|"(?:${alt})"\\s*[!=]==?`, "g");

async function srcFiles(dir = SRC_DIR, rel = "src"): Promise<[string, string][]> {
  const out: [string, string][] = [];
  for await (const e of Deno.readDir(dir)) {
    const path = `${rel}/${e.name}`;
    if (e.isDirectory) out.push(...await srcFiles(new URL(`${e.name}/`, dir), path));
    else if (e.name.endsWith(".ts")) out.push([path, await Deno.readTextFile(new URL(e.name, dir))]);
  }
  return out;
}

/** `file → number of stage-literal comparisons` over the code lines of `files`. */
export function countStageComparisons(files: readonly [string, string][]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [file, content] of files) {
    let n = 0;
    for (const line of content.split("\n")) {
      if (!COMMENT_LINE_RE.test(line)) n += line.match(STAGE_COMPARISON_RE)?.length ?? 0;
    }
    if (n > 0) out[file] = n;
  }
  return out;
}

/** The measured counts (2026-11-30, core C9). They only FALL; a file absent here holds none. */
const BASELINE: Readonly<Record<string, number>> = {
  "src/schemas/custody.ts": 1,
  "src/schemas/order.ts": 1,
  "src/utils/bookings-inbound.ts": 1,
  "src/utils/bookings.ts": 1,
  "src/utils/custody-offers.ts": 1,
  "src/utils/custody-status.ts": 2,
  "src/utils/custody.ts": 19,
  "src/utils/fulfillment-stage.ts": 4,
  "src/utils/journal.ts": 5,
  "src/utils/movements.ts": 3,
  "src/utils/replacements.ts": 3,
  "src/utils/units.ts": 16,
};

Deno.test("stage-literal ratchet: the literal set is the union of the three vocabularies", () => {
  for (const s of ["committed", "held", "received", "sent_back", "committed", "held", "lost_unrecovered", "transit_to_owner"]) {
    assert(STAGE_LITERALS.includes(s), `${s} is missing from the derived stage literals`);
  }
});

Deno.test("stage-literal ratchet: comparisons against a stage name per file only FALL", async () => {
  const files = await srcFiles();
  assert(files.length > 100, `the src/ walk reached only ${files.length} files`);
  const live = countStageComparisons(files);
  const keys = [...new Set([...Object.keys(live), ...Object.keys(BASELINE)])].sort();
  const grew = keys.filter((k) => (live[k] ?? 0) > (BASELINE[k] ?? 0)).map((k) => `  + ${k}: ${BASELINE[k] ?? 0} → ${live[k]}`);
  const fell = keys.filter((k) => (live[k] ?? 0) < (BASELINE[k] ?? 0)).map((k) => `  - ${k}: ${BASELINE[k]} → ${live[k] ?? 0}`);
  assertEquals(
    grew.join("\n"),
    "",
    "A new comparison against a custody stage NAME (custody C9). Read the stage's meaning off " +
      "`CUSTODY_LADDERS` (`stageOwned`, `stageCloses`, `stageLive`, `stageIsHistory`, the stock " +
      "predicates, a transition slot) — the same spelling means different places on the two ladders, " +
      "and W2 rewrites every stored name. If the spelling is genuinely needed, raise the count and say why:\n",
  );
  assertEquals(fell.join("\n"), "", "A count fell: lower BASELINE to match, so it cannot creep back up:\n");
});

Deno.test("stage-literal ratchet: the counter bites and skips comments (non-vacuity)", () => {
  const planted: [string, string][] = [[
    "f.ts",
    [
      'if (key === "held" || key === "staged") a();',
      'const r = "received" !== stage;',
      'if (k === "lost_unrecovered") b();',
      ' * if (key === "held") — prose',
      '// key === "held"',
      'const o = { held: 1 }; const s = b.breakdown["held"];',
      'if (status === "outstanding") c();',
    ].join("\n"),
  ]];
  assertEquals(countStageComparisons(planted), { "f.ts": 4 });
});
