---
name: core-testing
description: How to write tests in `core/tests/`. Covers how the hermetic, read-only, parallel suite runs; which fixture builder to use (`getTestDoc` / `getFullTestDoc` / `getTestDocPartial`, and why `getInitialValues` is never a fixture); the shared helpers in `tests/helpers/` to reuse instead of writing a local builder; why new test code carries no `as` casts, and what to write instead; why an expected value must not come from the code under test; how to build a static guard or ratchet that can actually fail; and negative tests that change one field. Use when writing or reviewing a test in core, building a fixture, choosing a helper, adding a ratchet, or about to type `as` in a test.
---

# Testing in `@cfs/core`

Core's suite is a different thing from api-cloudrun's and manager's. It has no database, no network, no clock and no browser: it is pure functions and Zod schemas. Most of the other two repos' testing skills therefore do not apply here; see *See also* at the end.

## How the suite runs

- `deno task test` is `deno test --allow-read --parallel tests/`. The suite is hermetic: no `Deno.env` mutation, no network, no clock, no fixed ports, no `Deno.chdir`. That is what makes `--parallel` safe, so keep it that way.
- 🔴 **Never add `--allow-run` or `--allow-write` to the test task.** A test that needs a subprocess or a write becomes a `deno task` instead, as `check:generated` does. The reason is in `core/CLAUDE.md` § *Commands*.
- ⚠️ **The suite is not in pre-commit.** Run it yourself while iterating. `.githooks/pre-push` and CI run it, so a red suite you skipped is found at push time.
- The other gates are `deno task check`, `check:declarations`, `check:generated` and `audit:citations`. CLAUDE.md § *Commands* says what each one catches.

## Fixture builders — which one

| want | use | from |
|---|---|---|
| a valid document, required keys only | `getTestDoc(Schema, overrides?, options?)` | `src/schemas/testing.ts` (`@cfs/core/schemas/testing`) |
| a valid document with optional keys present too | `getFullTestDoc` | same |
| a stand-in that is short **on purpose** | `getTestDocPartial` | same |
| a line row of any grain | a builder in `tests/helpers/lines.ts` / `tests/helpers/payable.ts` | below |
| a **form seed** for the manager | `getInitialValues` | `src/schemas/initial.ts`, **never as a fixture** |

The `getTestDoc` family returns `z.output<S>`, so no cast is needed. It checks every leaf and parses the whole document, or throws naming each path that failed.

🔴 **`getInitialValues` belongs in a test only when its own output is what the test checks**, for example `tests/initial.test.ts`, or a test asserting what a form seed contains. It is never the base of a fixture. Its values are derived from the type, so it fills in every key, and a fixture built on it cannot fail when a field becomes required. CLAUDE.md § *Seeding: form values vs test fixtures* has the measured cases.

- **A negative fixture spreads its invalid value on top of a valid base**: `{ ...getTestDoc(S), first_name: "" }`. Passing the bad value through the builder throws, because the builder parses.
- **`options.now` is required** for a schema with `created_at` / `updated_at`. In core that means `mockTimestamp` or `tsAt` from `tests/helpers/timestamp.ts`. Core does not fabricate a timestamp in `src/`, and must not start.
- The default product fixture is a **`sale`**. For a rental, supply `price.replacement_cents`.
- **`name_key` is derived for you.** When a schema requires one, the builder folds the document's name (an organization's last `path` node) after overrides merge, so override `name` alone. State `name_key` only to build a stale one.
- **A movement (`transactions`) is still built with `getTestDoc(MovementSchema, overrides, { now })`**, so a movement the contract would refuse fails at construction. It is the one schema that needs overrides to build at all: the uid's kind code (`movementId`), the code's money facts (`movementMoneyFacts`), and a `custody` / `ladder` / `uid_booking` / `path_source_item` set that agree with each other. `OVERRIDES.transaction` in `tests/testing.test.ts` is the minimal worked set, and that override list has an asserted length. An **inbound** movement also needs `sources: [{ collection: "purchases", … }]`, and a purchase movement needs its `cost`.

## Shared helpers — reuse before you write

Check this list first. If what you need is close, **extend the shared helper** rather than writing a local builder. api-cloudrun's deleted `makeDoc` is the warning: a local builder rebuilt the exact defect it was written to remove.

| helper | for |
|---|---|
| `tests/helpers/lines.ts` | one row builder per arm and grain: `orderLine`, `fdwOrderLine` (a Five-day-week rental at a path, money by integer multiply), `invoiceLine`, `fulfillmentLine`, `receiptLine`, `creditNoteLine`, `billProductLine` / `billServiceLine` / `billReplacementLine`, the `*LineInput` forms, `purchaseLineInput`, `billingDestinationDivider`; order and fulfillment dividers `orderDestination`, `orderGroup`, `fulfillmentDestination`, `fulfillmentGroup` (path defaults to `[uid]` / `[parent, uid]`) |
| `tests/helpers/payable.ts` | `payableLine`, `payablePrice`, `payableDocPrice`, `withPayableMoney`, `purchasePair`, `receivablePair` (its receivable twin), `purchaseDivider`, `billDivider`, `STORE_ENDPOINT`, `hireDates`, `TIME_PRICE` |
| `tests/helpers/formulas.ts` | `FIVE_DAY_WEEK`, `FIXED`, `FORMULAS`, `fdwPrice`, `fixedPrice`, `catalogPrice`, `datedPrice`, `businessDayWindow(s)` |
| `tests/helpers/charge-windows.ts` | `linePairs`: the charge-window pairs for a set of lines |
| `tests/helpers/account.ts` | per-line account views: `orderAccount`, `billedAR`, `remainderView`, `coverageOf`, `overbillingOf`, `billedNetAP` |
| `tests/helpers/ids.ts` | deterministic ids that pass the validators: `fid`, `legUid`, `bookingId` |
| `tests/helpers/timestamp.ts` | `mockTimestamp`, `tsAt` (an ISO string or `{ seconds }`), `STAMPS` (`created_at` + `updated_at`), kept test-local on purpose |
| `tests/helpers/legacyTaxCatalog.ts` | build a tax catalog from readable `(jurisdiction, item_types, window)` rows |
| `tests/helpers/sample-value.ts` | `sampleValues`: generated sample documents for driving a walker over every schema |

**Frozen oracles**: `tests/helpers/custody-oracle.ts`, `tests/helpers/frozen-line-money.ts`, `tests/helpers/w1-oracle.ts`, `tests/helpers/custody-baseline.ts` (with `tests/fixtures/*.json`). These are frozen copies of the earlier code, used for parity checks. 🔴 **Never edit one to make a test pass.** A changed answer goes in as a ruled, hand-written exception beside it (`tests/helpers/custody-ruled.ts`).

## No casts in new test code

🔴 **No `as` and no `as unknown as` in test code you write** (`as const` is fine). A cast on a literal turns off the missing-required-key error, which is how a schema tightening finds every fixture it breaks. `tests/test-casts.test.ts` freezes the remaining casts per file (22 counted, each carrying a `// cast: <reason>`) and fails on a rise or a stale entry, so a new cast needs a marker and a table line. `getInitialValues(` is banned outside `initial.test.ts` and `testing.test.ts`. A marker excuses its own line and the next, and each excused cast is counted, so two casts under one marker count two.

Use these instead, in order of preference:

1. **An annotated literal**: `const row: OrderDocLineItemType = {…}`, or `{…} satisfies T`.
2. **A builder** from the two sections above.
3. **`getTestDocPartial`** for a stand-in that is short on purpose.
4. **Deliberately invalid input:**
   - To a schema: call `Schema.safeParse(x)`. It takes `unknown`, so `x` needs no cast.
   - To a typed function: write `// @ts-expect-error <reason>` on the line, not `as never` / `as any`. It stops compiling the moment the input becomes valid, so the test cannot quietly turn into a positive one.
5. **A single `as`** only when `deno check` still demands it, with a one-line reason. Try no cast first, then a single `as`. Never start from `as unknown as`.

## The expected value comes from a different author

A test whose expected value is computed by the code under test can only agree with it, and it stays green when both are wrong. Write the expectation by hand, or take it from something with a different author: a fixture's stated total, a frozen oracle, a hand-worked example.

Where the property itself is the subject (idempotence, a round trip, an exact-arithmetic sweep), **pair it with a companion that must fail**. The worked example is `tests/orders.test.ts`: the 300k exact-rational sweep, and its companion asserting that a divide-first implementation DOES disagree. `tests/money.test.ts` has the same shape.

## Static guards and ratchets

Core's guards (`tests/moneyArithmeticCoverage.test.ts`, `tests/input-strictness.test.ts`, `tests/inert-defaults.test.ts`, `tests/typesenseFieldCoverage.test.ts`, `tests/citations.test.ts`) follow these rules, and a new one should too:

- **Per-file counts, never `file:line` lists.** A line-keyed list goes red on unrelated edits and gets updated without being read.
- **Fail in both directions.** The guard fails when a count rises, and also when a listed entry no longer applies.
- **A floor on the population** being scanned. Without one, an empty corpus reads as clean.
- **A planted construct that must be caught**, so "found nothing" cannot mean "stopped looking". Examples: the planted cases in `tests/inert-defaults.test.ts`, and the self-test in `scripts/check-declarations.ts`.
- **Exemptions are predicates, never line numbers**, and an exemption that stops matching is itself a failure.
- **Break it once before you commit.** Revert the fix, or raise the floor, and confirm the test goes red.

## Negative tests change exactly one field

Start from a minimal valid factory, then mutate or drop **one** field per case and assert the issue names that field. A negative case spelled out inline proves only that the input "fails for some reason", and the constraint it means to test could be deleted with the test still green. Examples: `tests/contact.test.ts`, `tests/organization.test.ts`.

## See also

- `core/CLAUDE.md`: § *Commands* (the gates), § *Seeding: form values vs test fixtures*, § *Making a field REQUIRED* (fixture sweeps).
- `api-cloudrun/.claude/skills/cfs-testing/SKILL.md`: database-backed tests, `trackDoc` / cleanup, external-API mocks, the gate ladder.
- `manager/.claude/skills/testing-conventions/SKILL.md`: the Firebase stub, `queryEqual`, wiring tests for reactive components, and the full seven rules for guards.
