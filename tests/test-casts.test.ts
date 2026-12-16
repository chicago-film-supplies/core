/**
 * Ratchet: type casts and `getInitialValues` seeds in `tests/` (core#169).
 *
 * A cast in a fixture is a promise to the compiler that the literal has a type
 * it was never checked against, and a `getInitialValues` seed states every key
 * whether the schema requires it or not — so neither can notice a schema
 * tightening that breaks the fixture. Casts are frozen here PER FILE and may only
 * go down: a rise fails, and so does a drop nobody wrote into the table (a stale
 * entry hides the next regression behind its own slack). Form seeds have no table:
 * they are banned outside the two files that test them.
 *
 * Counts come from `countCasts` (`tests/helpers/source-scan.ts`), a regex over
 * comment- and string-blanked source. A cast the compiler really forces carries
 * a `// cast: <reason>` marker on its line or the line above; marked casts are
 * counted apart (`marked`), not under the unmarked kinds.
 *
 * `getInitialValues(` belongs in `initial.test.ts` and `testing.test.ts` only.
 */
import { assert, assertEquals } from "@std/assert";
import {
  CAST_KINDS,
  type CastCounts,
  countCasts,
} from "./helpers/source-scan.ts";

type Frozen = Partial<Omit<CastCounts, "getInitialValues">>;

/** Debt, not license. Lower a number in the same commit that removes a cast. */
const FROZEN: Record<string, Frozen> = {
  "activity.test.ts": { marked: 1 },
  "billing-line-keys.test.ts": { marked: 1 },
  "common.test.ts": { marked: 1 },
  "display-columns.test.ts": { marked: 1 },
  "fulfillment-booking-rows.test.ts": { marked: 1 },
  "helpers/custody-oracle.ts": { other: 2 },
  "helpers/formulas.ts": { marked: 1 },
  "helpers/legacyTaxCatalog.ts": { marked: 3 },
  "helpers/lines.ts": { marked: 1 },
  "helpers/payable.ts": { marked: 6 },
  "helpers/sample-value.ts": { marked: 1 },
  "initial.test.ts": { marked: 2 },
  "interface-optionality.test.ts": { marked: 2 },
  "item-rules.test.ts": { marked: 1 },
  "log-records.test.ts": { marked: 2 },
  "meta-preservation.test.ts": { marked: 1 },
  "moved-line-pointers.test.ts": { marked: 4 },
  "one-credit-fold.test.ts": { marked: 2 },
  "order-refines.test.ts": { marked: 1 },
  "orders.test.ts": { marked: 3 },
  "org-snapshot-parity.test.ts": { marked: 2 },
  "permissions.test.ts": { marked: 1 },
  "pick-sheet.test.ts": { marked: 2 },
  "pii-walker.test.ts": { marked: 1 },
  "pii.test.ts": { marked: 1 },
  "propagation.test.ts": { marked: 1 },
  "reporting.test.ts": { marked: 1 },
  "schema-fields.test.ts": { marked: 2 },
  "shelf-history.test.ts": { marked: 1 },
  "xero-sync.test.ts": { marked: 4 },
};

/** Files where `getInitialValues(` is the thing under test, not a fixture seed. */
const SEED_ALLOWED = new Set(["initial.test.ts", "testing.test.ts"]);

const TESTS_DIR = new URL("./", import.meta.url);
const SELF = "test-casts.test.ts";

async function* walk(dir: URL, rel = ""): AsyncGenerator<string> {
  for await (const e of Deno.readDir(dir)) {
    if (e.isDirectory) {
      yield* walk(new URL(`${e.name}/`, dir), `${rel}${e.name}/`);
    } else if (e.name.endsWith(".ts")) yield `${rel}${e.name}`;
  }
}

const scanned = new Map<string, { counts: CastCounts; raw: string }>();
for await (const rel of walk(TESTS_DIR)) {
  if (rel === SELF) continue;
  const raw = await Deno.readTextFile(new URL(rel, TESTS_DIR));
  scanned.set(rel, { counts: countCasts(raw), raw });
}

Deno.test("the scan reaches the whole tests/ tree", () => {
  assert(
    scanned.size >= 200,
    `only ${scanned.size} files scanned — the walk stopped reaching them`,
  );
});

Deno.test("no file's cast or seed count rises, and none sits above its frozen entry", () => {
  const rose: string[] = [];
  const stale: string[] = [];
  for (const [rel, { counts }] of scanned) {
    const frozen = FROZEN[rel] ?? {};
    for (const k of CAST_KINDS) {
      if (k === "getInitialValues") continue; // banned outright, below — no table
      const want = frozen[k] ?? 0;
      if (counts[k] > want) {
        rose.push(`${rel} ${k}: ${counts[k]} > frozen ${want}`);
      } else if (counts[k] < want) {
        stale.push(
          `${rel} ${k}: ${counts[k]} < frozen ${want} — lower the table`,
        );
      }
    }
  }
  for (const rel of Object.keys(FROZEN)) {
    if (!scanned.has(rel)) {
      stale.push(
        `${rel}: in the table but no longer scanned — delete the entry`,
      );
    }
  }
  assertEquals(
    rose,
    [],
    "casts or seeds rose — use a typed builder, or mark a forced cast with `// cast: <reason>`",
  );
  assertEquals(stale, [], "the table is stale");
});

Deno.test("getInitialValues( appears only in the two files that test it", () => {
  const offenders = [...scanned]
    .filter(([rel, { counts }]) => counts.getInitialValues > 0 && !SEED_ALLOWED.has(rel))
    .map(([rel, { counts }]) => `${rel}: ${counts.getInitialValues}`);
  assertEquals(offenders, [], "a form seed is not a fixture — build with getTestDoc / a tests/helpers builder");
});


Deno.test("every @ts-expect-error states a reason of at least three words", () => {
  const bare: string[] = [];
  for (const [rel, { raw }] of scanned) {
    raw.split("\n").forEach((line, i) => {
      const m = line.match(/\/\/\s*@ts-expect-error\b(.*)$/);
      if (!m) return;
      const words = m[1].replace(/^[\s—–:-]+/, "").split(/\s+/).filter(Boolean);
      if (words.length < 3) bare.push(`${rel}:${i + 1}`);
    });
  }
  assertEquals(bare, []);
});

// ── the counter proves it can fail ───────────────────────────────────

Deno.test("countCasts counts casts in code and ignores prose, strings and renames", () => {
  const src = [
    "const a = x as unknown as Foo;",
    "const b = y as never;",
    "const c = z as any;",
    "const d = w as Record<string, unknown>;",
    "const e = v as Bar;",
    "const f = ['a'] as const;",
    "// a comment saying x as Foo and as the",
    "/* block: y as never */",
    'const s = "text as never";',
    "const t = `tpl as any`;",
    'import * as ns from "x";',
    'import { a as b } from "x";',
    "export { c as d };",
    "const g = getInitialValues(S);",
    "// getInitialValues(Commented)",
    "const re = /x'as never'/;",
  ].join("\n");
  assertEquals(countCasts(src), {
    unknownAs: 1,
    record: 1,
    never: 1,
    any: 1,
    other: 1,
    marked: 0,
    getInitialValues: 1,
  });
});

Deno.test("a // cast: marker is counted apart and excuses its own line and the next", () => {
  const src = [
    "const a = x as Foo; // cast: variance the compiler cannot express",
    "// cast: ZodType<T> variance",
    "const b = y as unknown as Bar;",
    "const c = z as Baz;",
  ].join("\n");
  assertEquals(countCasts(src), {
    unknownAs: 0,
    record: 0,
    never: 0,
    any: 0,
    other: 1,
    marked: 2,
    getInitialValues: 0,
  });
});
