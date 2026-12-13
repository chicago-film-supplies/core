# core#139: finish giving each invoice rule one author

**Date:** 2026-12-12 • **Repo:** core (+ api-cloudrun, manager) • **Status:** Phases 1, 2, 2b and 3 are on `main` (dev and preview); the production release is left
**Origin:** chicago-film-supplies/core#139, every claim re-checked on 2026-12-12 against core `283996f1`, api-cloudrun `f8867675f`, manager `58e07511`
**Related:** `api-cloudrun/.claude/plans/freeze-centralization-RECORD.md` (the edit-lock half, done), `api-cloudrun/.claude/plans/one-document-model-RECORD.md` (rulings 22, 84, 162, 171), `api-cloudrun/.claude/skills/cfs-invoices/SKILL.md`

## START HERE

Phase 1 is published as `10.0.0-beta.828`. Phase 2 is on api-cloudrun `main` (`63668f73d`). Phase 2b, below, is published as `10.0.0-beta.829` and on api-cloudrun `main` (`a2eaa821d`, dev only). Phase 3 is on manager `main` (`f7602560`, preview only), on `.829`. Next: § Release, which needs the owner's go-ahead.

⚠️ **manager#472's buttons wait for the production API to run `.829`** (agreed with that session, 2026-12-12). Its manager commits landed with this phase's push. Tell it when the API is released.

What Phase 3 did differently from § Design, each for a reason:

- **A PAID bill may change its supplier too.** Core's freeze table leaves it open, because Xero takes it there; only a void bill or a card payment locks it. § Design said "a pushed unpaid bill".
- **The bill's Xero message still follows CFS's freeze**, and only the invoice's reads what Xero holds, because that is what each side's push reads. The difference is a table cell (`SIDE_DOCUMENTS.settledPushReads`).
- **The status menu says why a draft cannot be issued**, in core's `issueRefusal` words.

**Phase 2b (owner, 2026-12-12): four more defects, one beta.** Specified in `manager/.claude/plans/document-diff-pulls.md` (manager#472), whose manager buttons wait for this beta, and in api-cloudrun#1638.

- A line a settled document bills may move, on both sides: the row names the line's new path (`pointRowsAtMovedLines`). The purchase's refusal is gone, as "no good reason for the difference" (owner).
- An order that takes up its invoice's substitute keeps the row.
- A per-line resync undoes a substitution on both lines, and takes only the units other documents leave (`unitsBilledElsewhere`). It starts at units no other row holds, not "after the units billed elsewhere" as the spec had it, which overlapped when the FIRST invoice was resynced.
- No write cuts a row below the units a live credit took.

Production, 2026-12-12: 4 paid CRMS-era invoices hold a row whose line sits elsewhere, no open document holds a substitute, and no live customer credit lacks an invoice pointer. No repair is planned.

⚠️ **The manager has to take `beta.829` before the API RELEASES** (§ Release). On dev nothing is blocked.

What Phase 2 did differently from § Design, each for a reason:

- **The purchase edit's own move check reads a credit's POINTER now.** `assertBillingFollowedMoves` (`api-cloudrun/src/lib/purchaseRowMoves.ts`) judged a supplier credit by its own path, so it would have refused every move ruling 4 allows.
- **One call answers the over-billing refusal**, core's `overbillingCreditRefusal`, on both sides. `assertInitiatorAction` `credit_overbilling` asks the same account and gives a vaguer message, so it is not called as well.
- **An order cancel that would strip a credited row** off an invoice billing other orders too leaves that invoice alone, as the sync does. A cancel that would VOID a credited invoice still refuses, as before.
- **A resynced invoice reports its credits under `update-invoice`**, and only when one moved.

What Phase 1 did differently from § Design, each for a reason:

- **`repointCredits(stored, next, credits)` takes no side**: nothing in it differs by side. `creditedRowRefusal(side, stranded)` words the refusal.
- **It also refuses a GUESS.** When rows of one product moved and one went in the same write, the pairing cannot say which survived, so the credit is stranded rather than moved to what may be the wrong row.
- **A whole resync DROPS a substitute's claim on a line it restored**, rather than trimming it by units. The substitute's own line is also back at its order quantity, so any claim left would leave that line unbilled. The two rules agree whenever the claim is no larger than the order line.
- **`settlementRoom`** is the one room function (was `creditRoom`), still private.
- **The coverage tests kept their facts.** They now read the account through a lens in `core/tests/helpers/account.ts`; only the alignment gate moves to the audit script.
- The resync of an INVOICE logs no transaction of its own today; its credit writes go under `update-invoice:rows-to-credit-notes`.

Consumers type-checked against this tree on 2026-12-12: the manager is clean, and api-cloudrun breaks only in `api-cloudrun/scripts/audit-order-invoice-coverage.ts`, as planned.

## Context

The issue lists seven clusters of invoice rules decided in more than one place. Its evidence dates from 2026-10-26. Since then one-document-model, custody W2 and freeze centralization have resolved about half of it. What is left is a few places where two spellings give **different answers**, plus repetition that could drift.

Outcome: core answers each question once, the API and manager call it, and a test fails when someone writes a second copy. core#139 closes.

Nothing here is an incident. Prod on 2026-12-12 has one draft invoice ($0), no live invoice missing a `xero_id`, one `part_paid` invoice (#2439, its payment held by Xero), and 16 customer credit notes, none with credit left except voided ones. So no data repair is planned.

## What the review found

| Cluster | Verdict | What is left |
|---|---|---|
| 1. Status literals, buckets, "held by Xero" | Partly true | ~11 hand-written void tests (same answer today). `voidRefusal` reads `> 0` where the freeze reads `!== 0`. "Settled" means *frozen in CFS* in some places and *held by Xero* in others |
| 2. Offers vs server | Partly true | Issue offers do not state the missing-address rule. An issue that fails in Xero leaves no button to retry. The hand-written edit gates are **gone** |
| 3. Credit notes | Mostly resolved | Drafts in the cap is **false now** (ruling 171; a credit cannot be a draft). One credit keyer exists. Left: transaction fees are offered but cannot be credited, the customer side skips the catalog asserts, and a moved row forgets its credit |
| 4. "Open" / receivable | One real disagreement | A draft with lines counts as owed in AR aging and on customer statements, yet cannot take a payment |
| 5. Re-addressing | Mostly legitimate | An org merge rewrites the billing address on paid invoices. The manager blocks a supplier change the API allows |
| 6. Coverage vs remaining | No operator impact | `computeOrderInvoiceCoverage` still reads 2 of 5 as covered, but only an audit script calls it. The UI uses the remaining-to-bill rule |
| 7. Line field lists | True | 11 of 19 invoice line keys have no freeze class and no stated exemption. The resync ratchet tests a function production no longer calls |

## Owner rulings (2026-12-12, all four as recommended)

1. **Drafts leave AR aging and statements.** They have not been issued to the customer.
2. **An org merge keeps the billing address on a frozen invoice** (paid, part-paid, credited, void) and moves only the organization link and name path. This matches freeze decision 5.
3. **A contact edit does not reach an unpaid invoice whose order is complete.** Behaviour is unchanged; write the reason into the contact cascade's propagation rule (`core/src/schemas/propagation/`) in Phase 1: the contact is who was on site for a finished job.
4. **A credit still counts after its row moves.** The owner ruled yes to the outcome on 2026-12-12. Matching by product closes only half the gap, so the credit follows its line instead (below).

## How ruling 4 is met: the credit follows its line

The owner pointed out (2026-12-12) that substitutions, exchanges and extensions already follow their rows. A credit does the same.

- **The move map exists.** `pairItemsAcrossRebuild` (`core/src/utils/item-pairing.ts`) pairs stored rows with next rows: exact path, then product and kit ancestry, then product. `repointExchangedFor` (`core/src/utils/substitutions.ts`) is the model: same row, new position, so it is identity and not a decision.
- **Only the pointer moves.** Rewrite `path_billing_item`. The credit's own rows, `path` and dividers stay as issued, because `path` is a row identity within ONE document (`cfs-items`) and the credit records where the line stood. The schema allows it: it checks only `path[0] === uid_billing`. Amend the docblock on the credit line's `path`, which says it equals the billing row's path.
- **Units stay right.** `units_from` and the first-come segment `(c, c + n]` belong to the row, so prior credits are found again and the next one prices correctly.
- **Where there is no row to follow, refuse:** the credited line is deleted, merged into another row, or dragged to another order's block (its `sources` would change). Message: "void the credit first". A sync never refuses: it skips that document, as it skips a frozen one, and the diff shows it.
- **Same transaction, lazily.** Read the live credits naming the document only when a row moved or went, then write them beside it, as `flushVoidNoteWrites` already writes credits from a billing transaction. Bump the credit's `version`.
- **Xero is not involved.** Credit pushes are queued by name from the service, not from a document write, and no path is sent.

**Rejected:** refusing every move (needs the same reads in the same four writers, and makes an operator void a credit to tidy a layout); matching a lost credit by product (leaves pricing and the over-billing offer wrong).

## Design

### core

- **Void:** add column `counts_as_billed: boolean` to `INVOICE_STATUS_CONTRACTS` (`core/src/schemas/invoice.ts`), false only for `void`. `billingIsLive` (`core/src/utils/invoices.ts`) reads it, and answers `false` for an unknown status as its sibling accessors do (today it answers `true`). It is not `live_in_xero`: a draft bills (ruling 162). Replace the literals in `core/src/utils/replacements.ts` and `core/src/utils/quantityAccounting.ts`.
- **Owed:** `billingOnAccount(doc)` reads `reached_xero` (so a draft is off and a void still prints beside its void row), and `billingIsOwed(doc)` is that plus `amount_due_cents > 0`. Both sit beside `billingIsLive`. Amend the "never a status set" docblock in `core/src/schemas/reporting.ts` with ruling 1.
- **Takes money:** the private `creditRoom` in `core/src/utils/document-actions.ts` already holds all three terms. Read it from the payment offer, the `add_payment` assert and `allocationRefusal`, keeping each one's own message.
- **Settled sum:** `settledCents(totals)`, over the DISTINCT non-null `sums_into` buckets (a payment and its reversal share one, so summing per type double-counts), plus `settlementTypesOf(bucket)`. `voidRefusal` uses `invoiceHasMoneySettlement`.
- **Issue:** `issueRefusal` also refuses gaps from `unplacedEndpoints` (`core/src/schemas/order.ts`), passing the literal `"issued"` because a draft reports none. `OfferBillingCore` gains a required `destinations`. Receivable only, declared as a `KEPT_SEPARATE` difference in `core/src/schemas/sided.ts` and its baseline, with a domain reason: an invoice's legs decide its sales tax and print on it, while a bill records what the supplier states.
- **Retry a failed issue:** delete `pushCreates`, so both sides may push to create. This supersedes billing ruling 279's note that kept it: its reason, "pushed by issuing it", is unreachable once the invoice is issued. `billingXeroSyncStatus` needs no change: an unlinked `issued` or `part_paid` invoice reads `out_of_sync`, a `paid` one `not_applicable`.
- **Credits:**
  - `creditRows` filters fees out of `offered` only, by `itemContract(type)?.pricing === "pre_tax"`. Its `rows` still feed the kit roots.
  - A shared `overbillingCreditRefusal` (returning `string | null`, the house form) replaces the two per-row caps in the API. The check that the invoice bills that order stays separate.
  - Ruling 4: `repointCredits(side, stored, next, credits)` returns the credits to rewrite and the credited rows with nowhere to go; `creditedRowRefusal` words the latter. One function, both sides. Fix the docblock on `billLineCredited`, which says the pool cap still sees a stale pointer; it does not.
- **Frozen money:** `moneyOf` (`core/src/utils/billing-freeze.ts`) also compares `price.stated_cents`, absent equal to `null`, only on a side whose `xero_line_money` tells the two apart (receivable). A bill sends Xero the same shape either way, so comparing it there would refuse a harmless edit.
- **Coverage:** delete `computeOrderInvoiceCoverage`, its two types, its denylist entry and its test helper. `api-cloudrun/scripts/audit-order-invoice-coverage.ts` takes the body over, including `document_only` and the alignment gate, in the same commit as the API pin bump.
- **Line key census, as a test rather than a merged list:** `core/tests/billing-line-keys.test.ts` holds an exhaustive `Record` over the invoice line's keys, and one over the bill line's. Each key states:
  - its freeze class, or why it has none;
  - whether a client sends it or the server authors it;
  - whether a resync carries, re-projects or resets it.

  The test checks every answer against `INVOICE_FIELD_FREEZE`, the input schema, and what `resyncInvoiceLines` / `resyncPurchaseBillLines` actually do. ⚠️ Do not export `INVOICE_ONLY_ITEM_FIELDS` or its bill twin for this: their comments reject that. The bill line is a union, so union the `keyof` of each member. A new key then fails to compile until someone answers. One test holding all three answers is a NEW PATTERN in core; `BILLING_ROW_CELLS` and the `propagate` tags are referenced, not restated.
- **Resync ratchet:** delete `carryForwardOverrides`, `pickInvoiceOnlyFields` and their denylist entries (no production caller), and point the tests at the live resync, covering `substituted_for` and `out_of_service`.
- **Catalog text** (`core/src/schemas/propagation/`): the invoice arm of `merge-org` says a frozen invoice keeps its address (the factory is shared with orders and credit notes, so qualify that arm alone); the contact cascade's `invariant` states ruling 3 and names `invoiceIsFrozen`; remove the mention of `carryForwardOverrides`.
- **Export duties:** every new `utils/` export gets a denylist entry or is emitted, then regenerate the helpers. Anything in `schemas/` goes into the `core/src/schemas/mod.ts` barrel by hand. State return types explicitly.

### api-cloudrun

- **Aging and statements:** `readOpenReceivables` and `readInvoicesForOrganizations` (`api-cloudrun/src/services/reporting/facts.ts`) select `status` and filter in memory: aging with `billingIsOwed`, statements with `billingOnAccount` (they replay the journal and deliberately do not read the stored balance). No new index. Rewrite the "never a status set" docblock: status is now refined against the totals.
- **Literals:** replace the void tests in `api-cloudrun/src/lib/rentalExtension.ts`, `api-cloudrun/src/lib/subrentExtension.ts`, `api-cloudrun/src/lib/subrentMarginFold.ts`, `api-cloudrun/src/services/reporting/subrentMargin.ts` and `api-cloudrun/src/services/purchases.ts` with `billingIsLive` or `creditIsLive`.
- **Issue:** the issue assert passes `updated.destinations` as well as `updated.items`; today it passes only items, so a save that sets the address and issues together would be refused. `assertPlacedEndpoints` STAYS for edits to an issued invoice, where the schema would otherwise answer 500. `canOperatorTransition` stays only for targets that are not actions.
- **Retry:** when the invoice has no `xero_id`, the push route enqueues `{ invoiceUid }` alone. With `version` or `expectedHash` the task takes the edit path and skips silently. Also report a Xero refusal there as a manual seam: today it is logged as a quote rejection and dropped.
- **Credit create, both sides:** the customer side goes through `assertBillingAction` `add_credit` and `assertInitiatorAction` `credit_overbilling`. Every "more than you may credit" refusal becomes 400 `ACTION_REFUSED` on BOTH sides; supplier credits still answer 409 for a line over the cap and for a draft bill. Version and session conflicts stay 409. Test an open-ended hire: the assert meters to now, the customer path does not today.
- **Credit line copy:** keep the explicit literal. Add a test that every invoice line key is either copied or named as left out.
- **Credits follow their rows:** `updateInvoice`, `updatePurchaseBill`, the order → invoice sync and the purchase → bill sync call `repointCredits` and write its result in their own transaction. A resync that moves rows goes through the same call. Each writer declares a propagation rule for it on its own transaction id.
- **Settled sum:** `api-cloudrun/src/services/purchaseBills.ts` uses `settledCents`.
- **Merge:** in `api-cloudrun/src/services/organizationMerge.ts`, a frozen invoice (`invoiceIsFrozen`) keeps its own `billing_address`.
- **Edit sweep:** keep `isEditSweepCandidate` synchronous and void excluded, and stop excluding CFS-settled documents there. `findStaleEdits` then drops a stale one whose settlement Xero holds (`settlementsHeldByXero`).

### manager

- `manager/src/routes/BillingDetail.tsx`: drop the `xero_id === null` condition and its outdated comment. `billingFieldLock` and the `edit_counterparty` offer already decide this.
- `manager/src/components/BillingXeroSyncNotice.tsx`: for an invoice, say "Xero takes tracking only" when Xero holds the settlement, not merely when CFS is frozen. The page already streams the settlements. Without `settlements.read`, show the general message.
- Issue and Push buttons follow the new offers. An issued invoice missing from Xero now gets a Push button.
- `manager/src/stores/purchases.ts` and `manager/src/stores/invoices.ts` use `settledCents` and `settlementTypesOf`. Delete the unused `billTakesCredit`.

### Ratchet

Extend `api-cloudrun/tests/unit/handWrittenEditGate.test.ts`, and add a core twin shaped like `core/tests/stage-literal-ratchet.test.ts` (exact per-file counts with a reason, a stale-entry arm, a planted-hit arm), to fail on a billing or credit `status` compared with `"void"` outside an allowlist of named sites. The allowlist covers transitions, replays and schema refines, each with a reason.

### Money rules this design keeps (`cfs-money`)

- Every new figure is an integer-cent sum or comparison, so nothing rounds. No new divide, and no rate is touched.
- `settledCents` only reads buckets. The sanctioned settlement folds stay the only writers of `amount_*_cents` (api Ratchet I).
- Credit money stays with `priceCreditNote` and the line-money functions. The shared refusals compare quantities only.
- Each ratchet ships with a value test beside it, and each new comparison with a companion proving the old form disagrees: a negative bucket for `voidRefusal`, a rate/stated switch for `moneyOf`, a draft for aging.

### Checked and left alone

- Order sync keeping an invoice's organization when the Xero contact would change, the merge repointing finished orders, and suppliers having no rename cascade all have stated reasons.
- The archive's "open" includes an issued $0 invoice. It means "accepts payment".
- `push_to_xero`'s remaining checks depend on what Xero holds, so they cannot be offers. They keep their alerts.
- `uid_tax_class` sits in a frozen class without being compared. The census test records why: its effect on money is compared through `taxes`.

## Remaining

### Phase 1 — core
**Launch from:** `core/`
**Skills:** `cfs-skills:core-conformance`, `cfs-skills:cfs-money`, `cfs-skills:cfs-items`, `cfs-skills:cfs-order-projections`, `cfs-skills:cfs-release-order`
**Read (not auto-loaded from here):** `core/CLAUDE.md`, `api-cloudrun/.claude/skills/cfs-invoices/SKILL.md`
- [x] Plan promoted to this file
- [x] `core-conformance` run 2026-12-12 over three dimensions; every accidental divergence is fixed in § Design above
- [x] Write failing tests first for the four behaviour changes: a fee-only invoice offers no credit; moving a credited row moves the credit's pointer and leaves 0 more to credit, while deleting or merging it is refused; a rate/stated switch on a paid line is refused; issue is refused with a missing address. Proof: red, then green
- [x] Check two edges of `repointCredits`: whether a pointer change marks a saved credit PDF stale (`core/src/utils/contentHash.ts`), and what a replayed credit create does after a move (`api-cloudrun/src/lib/derivedId.ts` compares the path). Proof: a test for each. **Answer:** no saved credit PDF exists and no source hash covers a credit (pinned in `core/tests/credit-follows-row.test.ts`). A replay naming the OLD path is a 409, as it is today, and never a second credit, because the document id comes from the session (proved against `api-cloudrun/src/lib/derivedId.ts`; its lasting test is a Phase 2 item)
- [x] Resync fault, confirmed by two readings and not yet by a test: a whole resync restores every order line AND carries a substitute's claim on it, so the units can be billed twice. Proof: a failing test first; then the resync trims a carried claim by the units the restored line bills
- [x] Build § core. Proof: `deno task check && deno task lint && deno task check:declarations && deno task check:generated && deno task test`
- [x] Rewrite the tests that pin the old answers, reading each one first: `core/tests/document-actions-receivable.test.ts` (unlinked push refused; draft fixture without addresses), `core/tests/invoices.test.ts`, `core/tests/invoice-moved-lines.test.ts`, `core/tests/items-parent-ancestry.test.ts`, `core/tests/quantityAccounting.test.ts`. Proof: the commit body says why each changed
- [x] Type-check both consumers against the working tree before publishing. Proof: `deno task check` in `api-cloudrun/`, the manager typecheck
- [x] Push `beta` as `feat!`. Proof: a barrel import of each new symbol from the published version

### Phase 2 — api-cloudrun
**Launch from:** `api-cloudrun/`
**Skills:** `api-cloudrun:cfs-invoices`, `api-cloudrun:organization-tree`, `api-cloudrun:xero-writes`, `api-cloudrun:cfs-testing`, `api-cloudrun:firestore-transactions`, `cfs-skills:cfs-money`, `cfs-skills:cfs-external-systems`, `cfs-skills:cfs-worktrees`
**Read (not auto-loaded from here):** `core/CLAUDE.md`
**Tests:** seed with core's `getTestDoc`, and `testFid()` for ids; register a new hermetic ratchet in `api-cloudrun/scripts/gate.sh`
- [x] Bump the pin and build § api-cloudrun. Proof: `deno task check`
- [x] Tests: a draft with lines is absent from aging and both statement formats, while a void still nets to zero; a merge leaves a paid invoice's address alone; pushing an unlinked issued invoice enqueues an issue; a credit refusal is 400. Proof: the named files under `api-cloudrun/tests/` pass
- [x] Add the replay test to `api-cloudrun/tests/unit/`: after `repointCredits`, a retry naming the new path matches and one naming the old path does not
- [x] Emit the five credit-pointer steps from their writers, in the pin-bump commit. Proof: `api-cloudrun/tests/unit/propagationCoverage.test.ts`
- [ ] Aging is unchanged in prod, since no draft carries money. Proof: `get_reports_ar_aging` totals match before and after release
- [x] Rewrite the 409 expectations in `api-cloudrun/tests/integration/creditNotes/creditNotes.test.ts` and `api-cloudrun/tests/unit/creditNoteCap.test.ts`, and the sweep case in `api-cloudrun/tests/integration/invoices/billingEditSweep.test.ts`. Proof: those files pass
- [x] Update the `cfs-invoices`, `organization-tree` and `write-path-invariants` skills, and in the plugin `cfs-items` and `cfs-order-projections`. Proof: citation audit

### Phase 3 — manager
**Launch from:** `manager/`
**Skills:** `manager:testing-conventions`, `manager:manager-gates`, `manager:design-system`, `cfs-skills:cfs-release-order`
**Read (not auto-loaded from here):** `core/src/utils/document-actions.ts`
- [x] Bump the pin and build § manager. Rewrite `manager/tests/routes/BillingDetail.payable.test.tsx`, which pins the old supplier rule, and `manager/tests/components/BillingXeroSyncNotice.test.tsx`, which pins "no button". Proof: `npm run gate`, `npx vitest run`
- [x] In a browser, the new build on the dev API: a draft that cannot be issued does not offer Issue and says why (checked on one with no lines; dev holds no draft missing an address, so that case is proven by the route test); a pushed unpaid bill's supplier can be edited. Proof: Playwright, read back with `db_purchase_bills_get` (CFS-BILL-305 there and back)

### Release
**Launch from:** `api-cloudrun/`
**Skills:** `cfs-skills:cfs-release-order`, `cfs-skills:cfs-obs`, `api-cloudrun:infra-releases`
- [ ] Manager first, then the API, in one sitting. The Push button on an unlinked invoice comes with the core pin, so for those minutes the old API would refuse it. Accepted: prod has no such invoice. Re-check just before release. Proof: `requires-manager` is green, and the count of live invoices with no `xero_id` is 0
- [ ] Count 400 and 409 responses for a day on `PUT /invoices` and `POST /credit-notes`. Proof: VictoriaLogs query, each 400 read
- [ ] Close core#139 with the verdict table, and delete the promoted plan

## Verification

Each item above carries its proof. End to end on dev: create an invoice with lines and confirm it is missing from aging; issue it and confirm it appears; record a payment and confirm the Xero notice wording; credit a row and confirm the remaining offer. ⚠️ Dev has no Xero tenant, so the retry-issue path is proven only by tests until it is first needed in prod.

## Context recommendation
**Context:** CLEAR CONTEXT — three repos in sequence, and the findings and rulings are all recorded here.
**Execute with:** opus — the credit cap, frozen-money comparison and receivable population all compile and pass when wrong.
