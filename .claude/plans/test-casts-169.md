# core#169: drain test casts and `getInitialValues` fixtures, behind a ratchet

**Date:** 2026-12-15 (updated 2026-12-16) • **Repo:** core • **Status:** in-progress
**Origin:** review of chicago-film-supplies/core#169, re-measured. Three read-only Sonnet agents did the classification: `getInitialValues` sites, the cast taxonomy in the heaviest files, and missed reuse of the shared helpers.
**Related:** chicago-film-supplies/core#169, chicago-film-supplies/api-cloudrun#647 (precedent), `.claude/skills/core-testing/SKILL.md`

## START HERE

Phases A–D are landed (D in the commit after `ee847473`). Every test file is at 0 unmarked casts except `tests/helpers/custody-oracle.ts` (2 `as OOSPlace[]`), which is a frozen oracle and is deliberately not edited. A second pass removed the avoidable ones. The ratchet table (`tests/test-casts.test.ts`) now holds 14 entries: 13 files with 22 counted `// cast:` casts (`marked` counts each excused cast, not each marker), plus that oracle. Kept: Zod internals hidden behind `ZodType<T>` annotations, `applyPii` variance, the `loose<T>` stand-in, a bare-timestamp deep-equality fixture in `orders`, and three thin `xero-sync` documents.

Verified 2026-12-16: full suite 4,848 passing (re-run after the second pass), `deno task check`, lint, `check:declarations`, `check:generated`, `docs:check` and `audit:citations:ci` clean. One mutation control ran this phase (a planted `as never` in `dates.test.ts` turned the ratchet red). Not run: making a required schema field optional to see a converted test fail, and per-file negative-test breaks.

Left: comment on core#169 with the corrected measurements, then close it and delete this plan.

## Done

- **Phase A (`26576c6d`).** `tests/helpers/source-scan.ts` (comment/string-blanking scanner, `countCasts`) and `tests/test-casts.test.ts` (frozen per-file counts for `unknownAs`, `record`, `never`, `any`, `other`, `marked`; fails on a rise and on a stale entry; 200-file floor; planted constructs; every `@ts-expect-error` states a reason of 3+ words). `interface-optionality` and `typesenseFieldCoverage` share `blankComments`. Measured at the start: 1,463 casts across 239 files. Both mutation controls ran: a planted `as never` goes red, and an over-high frozen entry goes red as stale. `tests/helpers/*` is not at 0 casts (`payable.ts` 14, `legacyTaxCatalog.ts` 3, `custody-oracle.ts` 2, `formulas.ts` 1, `sample-value.ts` 1); the ratchet freezes them like any file.
- **Phase B (`0a788039`).** `fdwOrderLine`, `orderDestination`, `orderGroup`, `fulfillmentDestination`, `fulfillmentGroup` (`tests/helpers/lines.ts`), `receivablePair` and `TIME_PRICE` (`payable.ts`), `STAMPS` and `tsAt({ seconds })` (`timestamp.ts`), each asserted against its schema in `tests/helpers.test.ts`. The `core-testing` skill's helper table is updated. ⚠️ The ten copied FDW literals state `stock_method: "reserve"`, which is not a legal value (`none | bulk | serialized`); the builder uses `bulk`, so a test that depended on `"reserve"` will show up when Phase D swaps its copy.
- **Phase C (`87bad229`).** The 14 legitimate seed assertions live in `tests/initial.test.ts`. 18 files build their bases from `getTestDoc` / `getFullTestDoc` / `orderLine` / `invoiceLine`. The ratchet's `getInitialValues` table is deleted: it is a ban outside `initial.test.ts` and `testing.test.ts`. `MOVEMENT_OVERRIDES` is lifted to `tests/helpers/movement.ts`. What the swap exposed: the default fixture is a `sale` (`product.test.ts` now states `type: "rental"`); `taxes`, `price-document` and `tax-classes` state `uid_tax_class: ""` (unstamped, a pricer INPUT state the stored schema forbids); `taxes` strips `ledger_account` for its absent-account test; `shared-fields:537` uses `getFullTestDoc` for the sentinel scan.
- **Now (re-measured 2026-12-16, scanner over `tests/`):** 405 `unknownAs`, 108 `record`, 143 `never`, 50 `any`, 730 `other`. Phase D starts from these.

## Decisions
- **Allowed `getInitialValues` calls are counted per file, and the legit calls are moved into `tests/initial.test.ts`, not allowlisted where they are.** Rejected: the issue's allowlist of files, because four files mix legit and fixture calls.
- **End state: zero unmarked casts. A compiler-forced cast carries a counted `// cast: <reason>` marker.** Rejected: a literal zero, which would force changes to `src` signatures such as `applyPii`, and an uncounted "single `as` allowed", which reopens the hole.
- **Shared builders before the drain (Phase B).** The biggest source of casts is copied local builders, so per-site fixes would rewrite the same literal ten times.
- **`fdwOrderLine` money is an integer multiply, never the pricer.** A fixture priced by the code under test can only agree with it.
- **The counter is a regex over comment- and string-blanked source**, through one shared helper. Rejected: `npm:typescript`, which reads `process.env` while the suite is `--allow-read` only, and a third private `stripComments`.
- **Haiku is not used.** Locating the sites is a script; classifying them needs judgement.

## Context

Test fixtures in `core/tests` use type casts and `getInitialValues` seeds. Both stop a schema tightening from finding the fixtures it breaks. #169 proposes three steps: ratchet first, then remove the seeds, then drain the casts. The direction is right. The review found that the issue's numbers and two parts of its design are wrong, and that the cheapest way to remove casts is something the issue does not mention: shared builders.

## Review of the issue's claims (re-measured 2026-12-15)

Counter: comments, string and template contents, and `import`/`export` renames are stripped first. A plain grep counts prose such as "as the", "as a" and `import * as`.

| Claim | Issue | Measured | Verdict |
|---|---|---|---|
| non-`as const` casts | ~1,200 in ~135 files | **~1,467 in 143** of 238 `.ts` files | undercount |
| `as unknown as` | 399 / 60 files | 405 / 60 | ✓ |
| `as Record<string, unknown>` | ~192 | 133 bare, plus ~59 under `unknown as` | ✓ |
| `as never` / `as any` | ~151 / ~39 | 143 / 50 | `as any` undercounted |
| "heaviest files" | documentDiff 89, invoices 53, orders 30, single-authors 25, purchase-documents 25 | invoices **161**, purchase-documents **140**, documentDiff 114, orders 48, purchases 42, single-authors 36 | **wrong.** The issue's numbers are counts of `as unknown as` only, labelled as totals |
| `getInitialValues(` | 22 files | 22 files: ~70 real calls, ~33 in `initial.test.ts`, 14 legit elsewhere, **23 fixture** | ✓ files. `order-lines.test.ts` is unclassified, but its only hit is a comment |
| Phase A "allowlist of files" for `getInitialValues` | — | `invoice`, `invoices`, `order` and `product` `.test.ts` each **mix** legit and fixture calls | **design flaw.** A file allowlist cannot express a mixed file, so this plan moves the legit calls instead (Phase C) |
| "`@ts-expect-error` must carry a reason" | — | 7 exist. `invoices.test.ts:322,477` suppress an excess-property error on a **valid** fixture: the fixture has the wrong type, the input is not invalid | reason check is necessary but not sufficient |
| End state "zero casts" vs "keep a single `as` where forced" | contradicts itself | agent estimate: about 1–5% of casts really are forced (`applyPii`'s `ZodType<T>` variance, some `Parameters<>` sites) | settle it: zero unmarked casts, and a forced one carries a `// cast:` marker that is counted |
| Regex scan, not `npm:typescript` | ✓ | — | correct. Two divergent `stripComments` copies already exist (`tests/interface-optionality.test.ts`, `tests/typesenseFieldCoverage.test.ts`), and neither strips strings |

**The missed lever.** Most casts come from local builders that end in `as unknown as X`, not from individual call sites.
- One FDW rental-line literal is copied into about 10 files: `documentDiff`, `quantityAccounting`, `invoice-owned-rows`, `invoice-moved-lines`, `invoice-field-sync`, `billing-sync-loop`, `fixture-states`, `document-actions-receivable`, `one-credit-fold`, `stated-lines`.
- About 60 order and fulfillment divider literals have no shared builder. `billingDestinationDivider` covers only the billing grains.
- `makeItem` in `invoices.test.ts` and `orders.test.ts` duplicates `invoiceLine` / `orderLine`.

The agents estimate that replacing those builders removes about 150–200 casts in the top five files alone. About 60–65% of all casts are mechanical swaps.

## Remaining

### Phase A: ratchet and shared source scanner
**Launch from:** `core/` • **Skills:** `core-testing` (core-scoped), `cfs-skills:cfs-citations` • **Read:** `core/CLAUDE.md` § Commands, § Static guards
- [x] Create tests/helpers/source-scan.ts. Its `blankCommentsAndStrings(src)` blanks comments and string/template contents to spaces, so offsets are preserved, and blanks `import … from` / `export { … }` clauses. Point `tests/interface-optionality.test.ts` and `tests/typesenseFieldCoverage.test.ts` at it and delete their local copies. Limitation: a cast inside a `${…}` template interpolation is not scanned; state this in the helper.
- [x] Create tests/test-casts.test.ts. It holds frozen per-file counts for six kinds: `unknownAs`, `record`, `never`, `any`, `other`, `marked` (a `// cast:` line), plus per-file `getInitialValues(` counts. It scans `tests/**/*.ts` minus itself and the frozen oracles. The guard requirements:
  - fails on a rise **and** on a stale entry, meaning a count that dropped without the table being lowered;
  - a floor of ≥ 200 scanned files;
  - planted constructs that must be counted: a cast in code, the same text in a comment and in a string (must **not** count), `import * as`, and `as const` (must not count);
  - every `@ts-expect-error` carries a reason of ≥ 3 words;
  - `getInitialValues(` is allowed in `initial.test.ts` and `testing.test.ts` only. Every other file is a frozen count that must reach 0.
- Proof: `deno test --allow-read tests/test-casts.test.ts tests/interface-optionality.test.ts tests/typesenseFieldCoverage.test.ts` is green. Then add one `as never` to any test and the new test goes red. Remove a counted cast without lowering the table and it goes red again. `deno task check` and `deno task audit:citations` pass.
- Commit as `test(tests): …`, which does not release.

### Phase B: extend the shared helpers (unlocks Phases C and D)
**Launch from:** `core/` • **Skills:** `core-testing`, `cfs-skills:cfs-money`, `cfs-skills:cfs-items` • **Read:** `core/CLAUDE.md` § Money arithmetic
- [x] Add to `tests/helpers/lines.ts`:
  - `fdwOrderLine(uid, path, qty, baseCents, over?)`, built on `orderLine`. Money is stated by **integer multiply only** (`base × qty`), copying the existing literal. ⚠️ It must not call `calculateItemPrice` or `computeLineMoney`: a fixture priced by the code under test can only agree with it (the core-testing skill, "a different author").
  - `orderDestination(uid, over?)`, `orderGroup(uid, parent, over?)` and `fulfillmentDivider(...)`, with `path` defaulting to `[uid]` or `[parent, uid]`.
- [x] Add to `tests/helpers/payable.ts`:
  - `receivablePair(uid, window, over?)`, the receivable twin of `purchasePair`;
  - an exported `TIME_PRICE`.
- [x] Add to `tests/helpers/timestamp.ts`: a `tsAt` that also takes `{ seconds }`, and a `STAMPS` constant (`{ created_at, updated_at }`).
- [x] Update the helper table in the `core-testing` skill.
- Proof: the new builders add no cast (the Phase A ratchet freezes `tests/helpers/*` at today's counts, so a new one fails). `deno task check` passes. Each new builder's output parses against its schema: add one assertion per builder in `tests/testing.test.ts`, in `tests/helpers.test.ts`.

### Phase C (DONE): remove the 23 `getInitialValues` fixture sites, and move the 14 legit calls
**Launch from:** `core/` • **Skills:** `core-testing` • **Read:** `core/CLAUDE.md` § Seeding: form values vs test fixtures, § Making a field REQUIRED (step 5)
- [x] Move the legit seed assertions into `tests/initial.test.ts`. They are in `credit-note`, `invoice-moved-lines` ×3, `invoice` (:495, :1371), `invoices:3198`, `order:390`, `product` (:315, :968), `purchases:1500` and `typesense-bookings-unified:53`. `testing.test.ts:391` stays as the contrast case.
- [x] Replace the fixture bases with `getTestDoc` / `getFullTestDoc` and the Phase B builders. ⚠️ Five sites are not mechanical; handle each one deliberately:
  - `tax-classes.test.ts:139` relies on the seed's `uid_tax_class: ""` meaning "no class". State that explicitly as an override.
  - `shared-fields.test.ts:537` is a sentinel scan that needs every key present, so it needs `getFullTestDoc`. `getTestDoc` would let it pass silently.
  - `transaction.test.ts:52` needs `OVERRIDES.transaction`. Lift that from `tests/testing.test.ts` into a helper instead of copying it.
  - `invoices.test.ts:88` reads `priceBase` off the seed, and about 4,000 lines of tests depend on it.
  - `booking.test.ts:9` and `order.test.ts:10` read the `breakdown`, `dates` and `totals` sub-bases off the seed.
- [ ] (partly done: one control) After each file, **break one negative test on purpose** to confirm the file still fails for its stated reason. The negative tests built on `validProduct` and `validBooking` are the likeliest to now pass for the wrong reason.
- Proof: `grep -rn 'getInitialValues(' tests | grep -vE 'tests/(initial|testing)\.test\.ts|^\S+:\s*(//|\*)'` returns nothing. `deno test --allow-read tests/<file>` per file. Then the ratchet's `getInitialValues` table is deleted rather than emptied.

### Phase D: drain the casts, bulk levers first
**Launch from:** `core/` • **Skills:** `core-testing` (core-scoped, auto-loads), `cfs-skills:cfs-items` (item `path` fixtures) • **Read:** `core/CLAUDE.md` § Seeding: form values vs test fixtures, § Making a field REQUIRED (step 5) — re-run `grep -H '^description:' */.claude/skills/*/SKILL.md` from `~/cfs` first, the lists are advisory
Lower the ratchet table in the same commit as each change. Order:
1. Replace the local builders with shared ones: `line()`, `DEST_ITEM` and `GROUP_ITEM` in documentDiff, quantityAccounting, invoice-owned-rows and invoice-moved-lines; `makeItem` / `makeFeeItem` in invoices and orders; the `row = o => o as unknown as LineItem` helpers in bill-time, billing-account and billing-fold. That removes roughly 150–200.
2. Retype the test-local helpers that return widened types:
   - `purchase-documents`: `project()`, `priceDocument(...).items`, `linesOf`, and an `isQuantityEntry` guard (~60);
   - `invoice-rules-one-author`: `bill`, `draft`, `row` (~14);
   - `documentDiff`: a typed `fulfillmentItems(f)` accessor and a `patchLine` helper (~65).
3. Add a single `scrub()` wrapper in `pii-walker.test.ts`. It holds the one `// cast:` for `applyPii`'s `ZodType<T>` variance and removes 17.
4. Replace the `as never` / `as unknown as` casts on genuinely invalid input with `// @ts-expect-error <reason>`, or with `safeParse` (orders ~14, single-authors ~3). Replace under-specified **valid** fixtures with annotated consts. Most of single-authors' `as never` casts are this kind: `Pick<Card,…>`, `sources`.
5. Remove the rest file by file, largest first, re-running the counter after each.
6. Finish by fixing `invoices.test.ts:322,477`: use `OrderDocLineItemType` instead of `@ts-expect-error`.
- Proof per commit: `deno test --allow-read tests/<file>.test.ts tests/test-casts.test.ts`, then `deno task check`.
- End state: every count in the table is 0 except `marked`, and the table collapses to a ban plus a short list of `// cast:` sites.

## Use of agents
- **Haiku: not worth it.** Locating the sites is a 60-line counter script, exact and repeatable. That script is Phase A.
- **Sonnet: the right tier** for the classification, which needs judgement: whether a call is legit or a fixture, which builder fits, and whether a cast is forced. It is also the right tier for execution.
- During Phase D, one Sonnet agent per independent file works in parallel. Two rules:
  - Agents **do not edit `tests/test-casts.test.ts`**. The main session lowers the counts after merging, so the table never conflicts.
  - Each agent runs only its own file (`deno test --allow-read tests/X.test.ts`). The full suite runs once, from the main session, because of the shared-checkout contention described in the `cfs-worktrees` skill.
- Phases A and B are one session each, not delegated.

## Issue hygiene
- [ ] When Phase A lands, comment on core#169: corrected measurements (the table above), the per-file `getInitialValues` count instead of a file allowlist, the `// cast:` end state, and the helper-extension phase. Proof: `gh issue view 169 --comments` shows the comment.
- core#169 closes when Phase D's end state lands. Delete the promoted plan in that commit.

## Verification (end to end)
- `deno task test` (full suite, once, with `pgrep -fl "deno.*test"` empty first), then `deno task check`, `deno task check:declarations` and `deno task audit:citations`.
- Mutation controls: plant an `as never` and confirm the ratchet goes red. Revert one Phase C site to `getInitialValues` and confirm it goes red. Make one required field optional in a schema and confirm that a test converted in Phase C now **fails**. That last one is the whole point of the issue, and nothing else checks it.

## Context recommendation
**Context:** CLEAR CONTEXT — Phases A–C are landed and Phase D is a large, multi-file drain; the plan on `origin` is self-contained and the exploration that produced it is not needed to execute.
**Execute with:** sonnet — mechanical test refactors behind a ratchet and per-file runs; the verifier catches a wrong cast removal (the file fails to compile or its test goes red), and the one money builder is integer multiply only.
