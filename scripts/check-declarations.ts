/**
 * The declaration gate: does every public symbol in `src/` have a type a
 * SYNTACTIC emitter can write down?
 *
 * ## Why this exists
 *
 * This package is consumed two ways, and only one of them type-checks against
 * this source. Deno consumers (api-cloudrun, templates) resolve the `.ts` from
 * JSR and infer exactly what `deno task check` infers here. npm consumers
 * (manager, via the `@jsr/cfs__core` shim) get a `.d.ts` that **JSR generates**,
 * and that generator does not run type inference — that is the whole point of
 * the `no-slow-types` rule.
 *
 * So a construct whose declared type needs inference to expand does not fail to
 * publish. It publishes a DIFFERENT, WRONG type, to npm consumers only. Nothing
 * that reads source can see it: the suite, `deno task check` and `deno publish
 * --dry-run` all read the source and all agree with each other.
 *
 * Two instances have shipped, both green through `deno publish --dry-run`:
 *
 * - **core#43** — `ITEM_TYPES = [...DOC_ITEM_TYPES, "order"] as const` published
 *   as `readonly ["order"]`, 9 members collapsed to 1. It took `ItemTypeType`,
 *   `LineItem.type` and `ITEM_CONTRACTS` with it: 57 of the 75 type errors on
 *   manager's `beta.88` → `beta.109` pin bump, none of them manager's.
 * - **core#44** — `parentable_by: LINE_PARENTS` inside an `as const` object
 *   published as `readonly parentable_by;`, a bare property signature with no
 *   type at all, on six arms of `beta.185`.
 *
 * ## What it does
 *
 * Runs TypeScript's `--isolatedDeclarations` over `src/`, which asks exactly the
 * right question: *can this declaration be emitted without inference?* It is a
 * conservative **over-approximation** of JSR's emitter, not a model of it — see
 * {@link EXEMPTIONS}, where a class it flags and JSR gets right is exempted with
 * a reason.
 *
 * It runs TypeScript 7's `tsc` once, over a **copy** of `src/` in a temp
 * directory, with a few planted files beside it. `tsc` 7 is a native binary with
 * no in-process compiler API of the old kind, so this reads its text output and
 * the files it emits. The copy has no `node_modules`, so `tsc` also reports
 * unresolved imports and what follows from them. Those codes are ignored: the
 * question here is syntactic, and `deno task check` owns the type errors.
 *
 * ## Four traps
 *
 * 1. 🔴 **`--noEmit` produces a silent false zero.** TypeScript collects
 *    declaration diagnostics only while emitting, so a `--noEmit` run reports
 *    **zero TS9xxx** on a tree full of them. It does not look broken; it looks
 *    green. So this really emits, and {@link assertGateIsLive} fails the run
 *    unless the planted core#43 and core#44 constructs were caught.
 * 2. 🔴 **`rootDir` decides where emit LANDS, and getting it wrong writes into
 *    the repo.** `tsc -p` with a config outside the tree emitted 183 `.d.ts`
 *    files into `src/` while developing this gate, because tsc falls back to
 *    emitting beside the source for any file outside the inferred `rootDir`.
 *    That is the hazard `deno task test` was stripped of its write permission to
 *    prevent (see `CLAUDE.md` § Commands). Here `--rootDir` and `--outDir` are
 *    both in the temp directory, and so are the sources: `tsc` is never given a
 *    path in the repo, so even its fallback lands in the copy. ⚠️ Do not
 *    "simplify" the copy away. The task's `--deny-write=.` binds this script
 *    only; a child process runs outside Deno's permissions.
 * 3. 🔴 **A `tsc` that did not do the work also reports zero diagnostics.** One
 *    that crashes, is killed, rejects a flag or skips files must not read as
 *    clean, and the exit status does not settle it: 1 and 2 are ordinary here
 *    (the plants guarantee diagnostics), and a Go panic also exits 2. So
 *    {@link runTsc} rejects any output it does not recognise, and
 *    {@link assertEveryFileAnswered} requires every file to have either a
 *    `.d.ts` on disk or a declaration diagnostic saying why not.
 * 4. ⚠️ **The error codes in circulation are wrong.** Verified against the
 *    shipped compiler: **TS9018** = spread in an array (the core#43 construct);
 *    **TS9010** = un-annotated variable, including `satisfies`; **TS9013** =
 *    "expression type can't be inferred", the code that flagged core#44 and the
 *    one missing from every prior write-up.
 *
 * ## Finding the binary
 *
 * `npm:typescript` is a JS launcher over a per-platform package
 * (`@typescript/typescript-<platform>-<arch>`), and its launcher finds that
 * package by walking up `node_modules` directories. Deno's global npm cache has
 * none, so `deno run npm:typescript` fails with *"Unable to resolve"*.
 * {@link tscPath} asks Deno's own resolver instead, which works from the cache
 * and from a `node_modules` directory alike. `deno.lock` pins every platform's
 * package by hash, and Deno downloads only the current one.
 *
 * ## Why it is a task and not a test
 *
 * It spawns a process and writes a temp directory, and `deno task test` is
 * deliberately `--allow-read` only. Same reasoning as `deno task
 * check:generated`; see `CLAUDE.md` § Commands. It replaced the now-deleted
 * `jsr-emit-safety.test.ts`, whose single source-text regex matched the core#43
 * construct but missed four other spellings of it and all three other codes —
 * two checks of one property, one provably weaker.
 *
 * Run: `deno task check:declarations`
 *
 * @module
 */
import { createRequire } from "node:module";
import process from "node:process";
// A static import, so that Deno installs the package (and its platform binary)
// before this script runs. `import.meta.resolve` alone does not.
import { version as TSC_VERSION } from "typescript";

const REPO = new URL("../", import.meta.url);
const SRC = new URL("src/", REPO);

/** A declaration diagnostic, flattened to the fields this gate reasons about. */
export interface DeclarationDiagnostic {
  /** Repo-relative, e.g. `src/schemas/common.ts`. */
  file: string;
  line: number;
  column: number;
  /** The numeric part, e.g. `9013`. */
  code: number;
  message: string;
}

/**
 * A class of diagnostic this gate reports and we deliberately accept.
 *
 * Keyed on a **predicate over the source**, never on a line number. Both
 * write-ups of core#44 cited line numbers for these and both had rotted before
 * anyone acted on them — `schemas/common.ts:612-620` became `:686-698`, and
 * `utils/citations.ts:101,173` became `:115,187` inside a fortnight. A rule does not
 * rot, and it covers the next instance of its class for free: the regex-literal
 * class below grew from one member to three in a single day.
 */
export interface DeclarationExemption {
  id: string;
  reason: string;
  matches(diagnostic: DeclarationDiagnostic, source: string): boolean;
}

/**
 * Is the declaration reported at `line` a bare top-level regex literal?
 *
 * Exported for the self-test. The diagnostic points at the *identifier*, and a
 * formatter often puts a long literal on the following line, so this reads the
 * declaration head plus a short lookahead rather than the single reported line.
 */
export function isTopLevelRegexLiteral(source: string, line: number): boolean {
  const lines = source.split("\n");
  // 1-indexed diagnostic line, plus two lines of lookahead for a wrapped
  // initializer. Two is enough for a formatter's line break after `=`; a
  // literal further away than that is not the shape this rule describes.
  const head = lines.slice(line - 1, line + 2).join("\n");
  return /^export const [A-Za-z0-9_$]+\s*(?::[^=]+)?=\s*\//.test(head.trim());
}

/**
 * The accepted classes. Anything else is a failure.
 *
 * ⚠️ An entry that stops firing is itself a failure — see
 * {@link checkDeclarations}. A stale exemption silences a class nothing exhibits
 * any more, and `tests/template-helpers.test.ts` records what that costs: a
 * denylist entry naming a deleted function sat there for months, accounting for
 * nothing, invisible to the guard it was weakening.
 */
export const EXEMPTIONS: readonly DeclarationExemption[] = [
  {
    id: "internal-discriminated-union-arms",
    reason:
      "`src/schemas/_dividers.ts` is INTERNAL — not an entrypoint in `deno.json`'s " +
      "`exports`, so JSR never emits a declaration for it. Its consts carry no " +
      "annotation deliberately: a `z.discriminatedUnion` arm must expose " +
      "`_zod.propValues` at the type level and a `z.ZodType<T>` annotation erases it. " +
      "Annotating these would BREAK the unions rather than harden them; the module " +
      "docstring carries the full justification.",
    matches: (d) => d.file === "src/schemas/_dividers.ts",
  },
  {
    id: "top-level-regex-literal",
    reason:
      "A bare `export const X = /…/flags`. isolatedDeclarations is a conservative " +
      "over-approximation of JSR's emitter, not a model of it, and this is a class " +
      "where they disagree in our favour: JSR emits `RegExp` correctly (measured on " +
      "`MEDIA_CONTAINER_RE`). Stated as a rule rather than a file list because the " +
      "class grew from one member to three in a single day.",
    matches: (d, source) => d.code === 9010 && isTopLevelRegexLiteral(source, d.line),
  },
];

/** Every `.ts` file under `src/`, as repo-relative path → text. */
async function readSources(dir: URL = SRC, out = new Map<string, string>()): Promise<Map<string, string>> {
  for await (const entry of Deno.readDir(dir)) {
    const child = new URL(entry.name + (entry.isDirectory ? "/" : ""), dir);
    if (entry.isDirectory) await readSources(child, out);
    else if (entry.name.endsWith(".ts")) {
      out.set(child.pathname.slice(REPO.pathname.length), await Deno.readTextFile(child));
    }
  }
  return out;
}

/**
 * The flags the gate runs under.
 *
 * ⚠️ Emit is really performed: `--noEmit` here is trap 1. `--rootDir` and
 * `--outDir` are relative to the temp directory `tsc` runs in (trap 2).
 * `--ignoreConfig` keeps a stray `tsconfig.json` above it out of the run.
 */
const TSC_FLAGS: readonly string[] = [
  "--isolatedDeclarations",
  "--declaration",
  "--emitDeclarationOnly",
  ...["--rootDir", "."],
  ...["--outDir", "out"],
  "--strict",
  "--skipLibCheck",
  "--allowImportingTsExtensions",
  ...["--module", "preserve"],
  ...["--moduleResolution", "bundler"],
  ...["--target", "esnext"],
  "--ignoreConfig",
  ...["--pretty", "false"],
];

/** The native `tsc` for this platform. See *Finding the binary* in the module doc. */
function tscPath(): string {
  const require = createRequire(import.meta.resolve("typescript/package.json"));
  const manifest = require.resolve(
    `@typescript/typescript-${process.platform}-${process.arch}/package.json`,
  );
  const exe = process.platform === "win32" ? "tsc.exe" : "tsc";
  return manifest.replace(/package\.json$/, `lib/${exe}`);
}

/**
 * Run `tsc` in `cwd` over `files` and return every diagnostic it reported, of
 * any code. Throws when the output is not that of a normal run (trap 3).
 */
async function runTsc(cwd: string, files: string[]): Promise<DeclarationDiagnostic[]> {
  const { code, signal, stdout, stderr } = await new Deno.Command(tscPath(), {
    args: [...TSC_FLAGS, ...files],
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).output();
  const out = new TextDecoder().decode(stdout);
  const err = new TextDecoder().decode(stderr);
  const broken = (why: string) =>
    new Error(`🔴 declaration gate: tsc ${why} (exit ${code}, signal ${signal}).\n${err || out}`.slice(0, 4000));

  // 0 = clean, 1 and 2 = diagnostics reported. Anything else is not a verdict.
  if (signal !== null || code > 2) throw broken("did not finish");
  if (err.trim() !== "") throw broken("wrote to stderr");

  const diagnostics: DeclarationDiagnostic[] = [];
  for (const line of out.split(/\r?\n/)) {
    if (line === "") continue;
    const match = /^(.+?)\((\d+),(\d+)\): error TS(\d+): (.*)$/.exec(line);
    const last = diagnostics.at(-1);
    if (match) {
      const [, file, row, column, tsCode, message] = match;
      diagnostics.push({ file, line: +row, column: +column, code: +tsCode, message });
    } else if (/^\s/.test(line) && last) {
      last.message += ` ${line.trim()}`;
    } else {
      // Includes an `error TSnnnn` with no file: a rejected flag, a missing input.
      throw broken(`printed a line this gate does not recognise: ${line}`);
    }
  }
  return diagnostics.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

const isDeclarationCode = (code: number): boolean => code >= 9000 && code < 10000;

/** Files written beside the copy of `src/` on every run, and what each must report. */
const PLANTS: readonly { file: string; name: string; source: string; expectCode: number | null }[] = [
  {
    file: "plants/spread.ts",
    name: "core#43: spread inside an `as const` array",
    source: `const A = ["x", "y"] as const;\nexport const B = [...A, "z"] as const;\n`,
    expectCode: 9018,
  },
  {
    file: "plants/reference.ts",
    name: "core#44: an identifier reference inside an `as const` object",
    source: `const P = ["a"];\nexport const T = { k: { p: P } } as const;\n`,
    expectCode: 9013,
  },
  {
    file: "plants/safe.ts",
    name: "the safe form must NOT trip it",
    source: `export const A = ["x", "y", "z"] as const;\n`,
    expectCode: null,
  },
];

/**
 * A gate that cannot fail is not a gate.
 *
 * Asserts that the run caught the exact core#43 and core#44 constructs and
 * passed the safe form. This is the companion to trap 1: `--noEmit` or a future
 * compiler change would turn this gate into a green light over a live defect,
 * and those failure modes report **zero diagnostics** — indistinguishable from a
 * clean tree unless something plants a dirty one. The plants are compiled by the
 * same `tsc` invocation as `src/`, so they vouch for the run being reported and
 * not for a separate one.
 */
export function assertGateIsLive(diagnostics: readonly DeclarationDiagnostic[]): void {
  for (const plant of PLANTS) {
    const codes = diagnostics.filter((d) => d.file === plant.file && isDeclarationCode(d.code))
      .map((d) => d.code);
    const got = codes.length === 0 ? "NOTHING" : codes.map((c) => `TS${c}`).join(", ");

    if (plant.expectCode === null) {
      if (codes.length > 0) {
        throw new Error(
          `declaration gate self-test: "${plant.name}" should be clean but reported ${got}`,
        );
      }
    } else if (!codes.includes(plant.expectCode)) {
      throw new Error(
        `🔴 declaration gate self-test FAILED: "${plant.name}" was not caught.\n` +
          `   Expected TS${plant.expectCode}, got ${got}.\n` +
          `   The gate is not looking at what it claims to look at — a clean run would be ` +
          `meaningless. See trap 1 in this module's doc.`,
      );
    }
  }
}

/**
 * Trap 3: every file handed to `tsc` must have produced an answer.
 *
 * `tsc` skips the `.d.ts` of a file whose declarations it cannot write, so "no
 * output" is legitimate only beside a declaration diagnostic on that same file.
 * TS4xxx is the older half of that family (a private name in an exported
 * declaration); it explains a missing file here and is otherwise ignored.
 * Returns how many of `files` were emitted.
 */
async function assertEveryFileAnswered(
  cwd: string,
  files: readonly string[],
  diagnostics: readonly DeclarationDiagnostic[],
): Promise<number> {
  const explained = new Set(
    diagnostics.filter((d) => isDeclarationCode(d.code) || (d.code >= 4000 && d.code < 5000))
      .map((d) => d.file),
  );
  let emitted = 0;
  const silent: string[] = [];
  for (const file of files) {
    const output = `${cwd}/out/${file.replace(/\.ts$/, ".d.ts")}`;
    const written = await Deno.stat(output).then(() => true, (error) => {
      if (error instanceof Deno.errors.NotFound) return false;
      throw error;
    });
    if (written) emitted++;
    else if (!explained.has(file)) silent.push(file);
  }
  if (files.length === 0 || silent.length > 0) {
    throw new Error(
      `🔴 declaration gate: tsc gave no answer for ${silent.length} of ${files.length} file(s) — ` +
        `neither a .d.ts nor a declaration diagnostic. See trap 3 in this module's doc.\n   ` +
        silent.slice(0, 10).join("\n   "),
    );
  }
  return emitted;
}

/** Result of one full gate run. */
export interface GateResult {
  sourceCount: number;
  emitted: number;
  exempt: { diagnostic: DeclarationDiagnostic; exemption: DeclarationExemption }[];
  unexpected: DeclarationDiagnostic[];
  /** Exemptions that matched nothing — stale, and a failure. */
  staleExemptions: DeclarationExemption[];
}

/** Run the gate over `src/`. Throws if the run itself cannot be trusted. */
export async function checkDeclarations(): Promise<GateResult> {
  const sources = await readSources();
  const files = [...sources.keys()];

  const temp = await Deno.makeTempDir({ prefix: "cfs-declarations-" });
  let diagnostics: DeclarationDiagnostic[];
  let emitted: number;
  try {
    for (const [file, text] of [...sources, ...PLANTS.map((p) => [p.file, p.source] as const)]) {
      await Deno.mkdir(`${temp}/${file.slice(0, file.lastIndexOf("/"))}`, { recursive: true });
      await Deno.writeTextFile(`${temp}/${file}`, text);
    }
    diagnostics = await runTsc(temp, [...PLANTS.map((p) => p.file), ...files]);
    assertGateIsLive(diagnostics);
    emitted = await assertEveryFileAnswered(temp, files, diagnostics);
  } finally {
    await Deno.remove(temp, { recursive: true });
  }

  const exempt: GateResult["exempt"] = [];
  const unexpected: DeclarationDiagnostic[] = [];
  const fired = new Set<string>();

  for (const diagnostic of diagnostics) {
    if (!isDeclarationCode(diagnostic.code)) continue;
    if (PLANTS.some((p) => p.file === diagnostic.file)) continue; // judged above
    const source = sources.get(diagnostic.file) ?? "";
    const exemption = EXEMPTIONS.find((e) => e.matches(diagnostic, source));
    if (exemption) {
      exempt.push({ diagnostic, exemption });
      fired.add(exemption.id);
    } else {
      unexpected.push(diagnostic);
    }
  }

  return {
    sourceCount: files.length,
    emitted,
    exempt,
    unexpected,
    staleExemptions: EXEMPTIONS.filter((e) => !fired.has(e.id)),
  };
}

if (import.meta.main) {
  const result = await checkDeclarations();

  // Belt and braces on trap 2. `tsc` only ever sees the temp copy, so this
  // cannot fire — which is the point of asserting it: if someone points it at
  // the repo again, this is what says so.
  const strays = [...(await readSources()).keys()].filter((file) => file.endsWith(".d.ts"));

  let failed = false;

  if (result.unexpected.length > 0) {
    failed = true;
    console.error(
      `\n🔴 ${result.unexpected.length} declaration(s) in src/ cannot be emitted without ` +
        `inference.\n` +
        `   JSR will publish a WRONG type for these to npm consumers, and ` +
        `\`deno publish --dry-run\` will stay green on it.\n`,
    );
    for (const d of result.unexpected) {
      console.error(`   ${d.file}:${d.line}:${d.column}  TS${d.code}  ${d.message}`);
    }
    console.error(
      "\n   Fix: give the symbol an explicit type annotation. If the diagnostic sits on a " +
        "USE site\n   inside an `as const`, annotating the referenced const does NOT help — " +
        "the reference has to\n   leave the `as const` altogether (see `schemas/common.ts` " +
        "§ ITEM_CONTRACTS_INNER).\n",
    );
  }

  if (result.staleExemptions.length > 0) {
    failed = true;
    console.error(
      `\n🔴 ${result.staleExemptions.length} exemption(s) matched nothing — delete them.\n` +
        `   A stale exemption silences a class nothing exhibits any more, and is invisible ` +
        `to the gate it weakens.\n`,
    );
    for (const e of result.staleExemptions) console.error(`   ${e.id}`);
  }

  if (strays.length > 0) {
    failed = true;
    console.error(
      `\n🔴 ${strays.length} .d.ts file(s) under src/ — the gate wrote into the repo.\n` +
        `   tsc must run on the temp copy only; see trap 2 in scripts/check-declarations.ts.\n`,
    );
  }

  if (failed) Deno.exit(1);

  const byExemption = new Map<string, number>();
  for (const { exemption } of result.exempt) {
    byExemption.set(exemption.id, (byExemption.get(exemption.id) ?? 0) + 1);
  }
  console.log(
    `declarations: tsc ${TSC_VERSION}, ${result.sourceCount} source files, ${result.emitted} declarations derivable, ` +
      `0 unexpected, ${result.exempt.length} exempt (` +
      [...byExemption].map(([id, n]) => `${id}:${n}`).join(", ") +
      `). Self-test passed — the gate caught the planted core#43 and core#44 constructs.`,
  );
}
