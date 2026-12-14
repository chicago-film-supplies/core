# Contacts: alternate names, name synonyms and phone numbers

**Date:** 2026-12-13 • **Repo:** core (+ api-cloudrun, templates, manager) • **Status:** in-progress (Phases 1 to 4 built; 1b, 2, the second half of 3, and 4 held; Phase 5 next, once the owner picks a date)
**Reviewed:** 2026-12-13, against core `b7e157cb`, by four read-only conformance passes (names: schema and permissions, indexes and rollout; phones: schema and validation, invoice index and backfill). Their corrections are included.
**Origin:** a contact review in which one person appeared as "Nate" in CFS and "Nathan" everywhere else. A production search for "Nathan" returns 0 contacts.
**Related:** `core/src/schemas/contact.ts`, `core/src/schemas/typesense/contacts.ts`, `api-cloudrun/src/lib/typesenseTranslate.ts`, `api-cloudrun/src/lib/organizationNameIndex.ts`, `api-cloudrun/src/services/reindexTypesense.ts`

> ## ⚠️ STATUS UPDATE 2026-12-14: Phases 1 to 4 are built, and everything but 1a is held
>
> **Phase 4** is commit `5c72fb6f` on the manager branch `hold/contact-names-4`, worktree
> `manager/.claude/worktrees/contact-names-4`, **not pushed**. It passes the gate, 4,838 unit tests and 508 rules
> tests. Its `package.json` still pins beta.832: that worktree's `node_modules/@cfs/core` holds a local build of 1b,
> which `npm ci` would undo. At the cutover, rebase it and bump the pin to the 1b beta.
> **Not run:** the e2e sweep. Until dev has the new API and indexes, every contact, order and organization search
> from this build is a 404 ("Could not find a field named …"). Seen on dev, and why the API goes first.
> The contact page and Settings were checked in a browser, light, dark and at phone width, with a stand-in
> synonym list. The invoices table, a synonym hit and a saved synonym have not been seen against a real server.
>
> The main bundle grew 36 KB gzipped (1,250 to 1,286 KB, development-mode builds), the phone library included.
>
> **Phase 4 changed 1b:** `phoneCountry` in `core/src/utils/phone.ts` (commit `e32e124e`), because the manager must
> show the country it read a number as and only that module may know the library. Nothing in Phase 2 or 3 uses it.
>
> **Phase 3** is two commits in templates, **neither pushed**:
> - `8ce868f` on `chore/phone-e164-tooling` (worktree `templates/.claude/worktrees/phone-tooling`): the two PII
>   scripts and the preview's `phone` entry. It needs only beta.832, so it can land any time, by PR.
> - The commit on top of it on `hold/contact-names-3` (worktree `templates/.claude/worktrees/contact-names-3`): both
>   partials, the three fixtures and the `it.phone` line in `templates/CLAUDE.md`. **Held**: until the released API
>   injects `it.phone`, both partials throw at render. Its PR carries the templates pin bump to the 1b beta, because
>   that beta refuses the old fixtures and the old beta does not inject the helper.
>
> Against local 1b core, all 45 fixtures render the same HTML before and after, so no golden should move. No
> template turns on the `items-grid` contact line (`destinationDetail`), so no golden covers it; it was checked by
> turning it on by hand. **Not run:** the visual diff, which needs the released API.
>
> ⚠️ An open quote or packing-list draft keeps its own copy of the old partials. After the cutover it needs
> "Update from main", or it prints `+1…`. Two are open: templates PRs 365 and 472. PR 365 also edits `multi-dest.json`.
>
> **Phase 1a** is published. **Phase 1b** is commits `d228c40e` and `e32e124e` on the core branch `hold/contact-names-1b`,
> worktree `core/.claude/worktrees/contact-names-1b`. Rebase it onto `beta` before publishing.
> **Phase 2** is complete in the API worktree `api-cloudrun/.claude/worktrees/contact-names-2` (branch
> `hold/contact-names-2`), **uncommitted**: its `deno.json` points at the core worktree by `file://`, so the commit
> hook refuses it until 1b publishes. Before committing, restore `deno.json` and `deno.lock`, then add a
> `utils/phone` entry and the new pin. **No hold branch in any repo is pushed, so all four exist on one machine only.**
>
> **Tested:** type check and lint pass, and 3,316 hermetic tests. Three fail by design under `file://` pins:
> `captureFloor`, `lockfileSync`, `referenceCoverage`. The contacts, users, cards, recurrences and tasks integration
> suites pass. Four organizations steps fail because they copy unconverted contacts out of the `test` database; with
> the key added to the copies, that file passes. **The full suite has not been run.**
>
> **Backfill dry run:** 0 problems on dev `(default)` and on `test`. Production has not been dry-run with this script.
> **The `test` database was not converted or given the new permissions**, because `main`'s tests use it and would
> refuse the converted contacts. Both are Phase 5 steps.
>
> **Measured on a local Typesense 30.2:**
> - 🔴 **While a linked synonym set does not exist, every search on every collection linked to it is a 404.** Never
>   delete `person-names`. To empty it, push no groups; an empty set is accepted.
> - Linking a set that does not exist is also a 404, so the API pushes the set before each link.
> - Typos must be off on `phones` as well as `phones_str`. With only the second, a number nobody has returns
>   somebody else's.
> - Typesense reads 4 prefix candidates by default: "312" found 10 of 402 numbers, and all 402 with
>   `max_candidates: 1000`.
> - `num_typos` takes one value per `query_by` field, and any other count is a 400.
>
> **Changed from the design below:**
> - One document's sync reads the alternates of the contacts it names, uncached. A 60 s cache on another instance
>   would put old names back over rows a merge had just refreshed. Rebuilds still read the whole collection.
> - The backfill stamps `updated_at` as well as `updated_by`, so the record does not show the migration as its
>   last editor at an older date.
> - A merge refreshes the indexes every time, because a resumed merge cannot tell whether it gained a name.
> - On the contact page, adding a name needs no edit mode; removing one does, and asks to confirm.
> - "Everyone named X" cannot be saved until the affected contacts are shown, so it is blocked if that search fails.
>
> **Learned:** `audit:reparse --core=` needs `libphonenumber-js/min` in the API's import map, so run it from the API
> worktree. Newly captured template fixtures carry E.164 phones, so they print as `+1…` until the held Phase 3 commit lands.
>
> **Context recommendation, reaffirmed:** CLEAR CONTEXT, execute with opus.

## START HERE

This spec adds two ways to find a person by another name, and gives every stored phone one format, in the same cutover. Phases 1 to 4 are built. Continue with Phase 5 (the cutover), once the owner has picked a date. First command:

```sh
git -C ~/cfs/api-cloudrun/.claude/worktrees/contact-names-2 status --short   # Phase 2, uncommitted: do not clean it
```

| Piece | What it is | Where it lives |
|---|---|---|
| **Alternates** | Facts about one person: a stage name, a former surname, a confirmed "Nathan" | `contacts.alternate_names` in Firestore, composed into the indexes that carry contact names |
| **Synonyms** | Shared rules: Tim ↔ Timothy for everyone | A new `name-synonyms` collection, edited in the manager, pushed to one Typesense synonym set |
| **Phones** | One stored format (E.164), one shared parser, search in any format | `parsePhone` / `formatPhone` in core, and every document that stores a phone |

## Owner decisions (2026-12-13)

1. `alternate_names` is an array of strings on the contact. Not per name part, not typed objects.
2. Alternates are stored **only** on the contact and composed into the search indexes. They are not copied into orders, fulfillments, invoices or organizations.
3. Synonyms are edited in the manager.
4. When an operator adds an alternate, the form offers "just this person" (default) or "everyone named X".
5. Synonyms are **shown** on a contact, never copied onto it automatically. An operator may confirm one as an alternate.
6. Hard cutover in a maintenance window. No compatibility shims.
7. Stemming stays as it is in every index. "Harris" also returning "Harry" is accepted.
8. Invoices join the searchable set: contact names and alternates, from data invoices already store.
9. Phones are validated by one synchronous function in core, used by the API and the manager. Input schemas (`z.object`) convert; stored schemas (`z.strictObject`) accept only the finished format. **Every stored copy is tightened and backfilled**, finished orders and paid invoices included.
10. The starting synonym list leaves out names that are ordinary words (Bill, Art, Will, Mark, Grant).
11. The first entry of `contacts.emails` is the primary email. Nothing in the schema says so today; Phase 1 documents it.

## Measured facts

Production, 2026-12-13, read-only, after the contact import and the merges:

| Fact | Value |
|---|---|
| Contacts | 544: 496 with an email, 107 with a phone |
| Orders naming a contact (`query_by_contacts` non-empty) | 31 of 1,098 |
| Cards naming a contact | 64 |
| Destinations with a non-empty `contacts` list | **0 of 284** |
| Users linked to a contact (`uid_contact`) | **0** |
| Invoices naming a contact | 30 |
| Phones on contacts and organizations | 141 values: 75 already E.164, 66 in older formats. All have ten national digits, and one carries a hidden U+202C. No record has two entries that become one number |
| Documents storing a phone | contacts 107, organizations 31, orders 30, fulfillments 30, invoices 27, cards 62 |
| Documents that can store one and hold none | credit notes, recurrences, purchases, purchase receipts, bills, purchase credits |
| Typesense server | 30.2, the latest release |

Local Typesense 30.2 with fictional people, 2026-12-13:

- "Nathan" in `alternate_names` plus a surname in another field matches, in either word order and with a typo in either word.
- Listed after the name fields, alternates rank below real name matches. Listed first, they outrank them.
- A synonym pair works in both directions. Groups that share a word do not chain: Alexander does not match Alexandra through Alex.
- Without `demote_synonym_match`, "Jim Reed" ranks James Reed first. With it, Jim is first.
- Editing a synonym set takes effect immediately, with no reindex, and a search-only key scoped to one collection can use it.
- Synonyms do not expand a partly typed or misspelled word.

**Not tested:** synonyms in an index that also carries stemmed organization names, a phone typed with a country code, and behavior at production size.

## Design

### 1. `alternate_names` on the contact

```ts
// core/src/schemas/contact.ts
alternate_names: z.array(AlternateName).max(20).meta({ column: true, label: "Also Known As" })
```

- `AlternateName` is a trimmed string, 1 to 150 characters, `pii: "mask"`.
- Required on the stored document, `[]` when empty, matching `emails` and `phones`. No `.default()`.
- Optional on `CreateContactInput` and `UpdateContactInput`; the writer supplies `[]` on create.
- A refine refuses entries that repeat each other or equal `name`, compared case-folded. The one fold helper lives in `core/src/schemas/common.ts` beside `deriveName` (a schema refine uses it), re-exported from `core/src/utils/contact-name.ts`, using `toLowerCase`.
- **An entry holds only what differs.** Nate Example stores `["Nathan"]`, not `["Nathan Example"]`, so it survives a surname change. A full stage name is stored whole.
- It is **not** added to `NamePartsFields`. That block is spread into organizations, orders, fulfillments, invoices, destinations, users and invites.
- `deriveName` never reads it. It appears on no document, PDF or customer-facing page.
- A rename never adds the old name automatically. A former name is added deliberately and can be removed.

**Writers that must supply the key:** five literals. `createContact` in `api-cloudrun/src/services/contacts.ts`, and four in `api-cloudrun/src/services/organizations.ts` (two on create, two on update). All are typed `Contact`, so the compiler catches an omission. `NewContactInput` does not take alternates; those writers store `[]`.

**Trimming** happens in the input schema or the writer. `validateBeforeWrite` discards parsed output, so a `.trim()` on the stored schema would change nothing; storage refuses an untrimmed entry instead.

**A rename that makes `name` equal an existing alternate** drops that alternate in the writer, so the refine never blocks a rename.

**A contact merge must combine them.** `combineContacts` in `core/src/utils/contact-merge.ts` spreads the survivor, so without a change the removed record's alternates are lost, and nothing fails to compile. It takes the survivor's, then what the removed record adds, compared case-folded, dropping any that equals the survivor's `name`. It must stay idempotent. Past the limit of 20, the merge is refused with a reason, not cut short. The preview offers the removed record's name as an alternate, unticked, so `POST /contacts/{uid}/merge` takes an optional alternate to add. The merge also calls the refresh in § 2: it rewrites the documents naming the removed contact, but not the finished ones that already named the survivor.

**PII.** `alternate_names` matches no sensitive pattern, so add it to both `core/src/schemas/pii/dictionary.ts` and `core/src/schemas/pii/runtime-denylist.ts`.

### 2. Alternates in the search indexes

Alternates are composed when a document is indexed, from the live contact, joined by `contact.uid`. This is the mechanism `organizations.name` already uses on contacts (`composeEdgeOrgNames`).

| Index | Field | Source |
|---|---|---|
| contacts | `alternate_names` | stored |
| organizations | `contacts.alternate_names` | composed |
| orders | `destinations.delivery.contact.alternate_names`, `destinations.collection.contact.alternate_names` | composed |
| fulfillments | same two | composed |
| cards | `destination.contact.alternate_names` | composed |
| invoices | `destinations.delivery.contact.*` and `destinations.collection.contact.*`: `uid`, name parts, `name`, `alternate_names`. Declare the parent object for both legs too, or operator search skips all of them | names stored, alternates composed |

All are `string[]`, optional on the composed ones, placed directly after the name fields, with no custom weights and `stem: true`, matching the name fields beside them.

**Not included, with the reason:** destinations (0 of 284 carry a contact, and no update rule maintains them), users (0 linked to a contact). Synonyms still apply to users.

**Why not a stored fan-out.** The name cascade skips terminal orders and settled or frozen invoices by design. An alternate added later would never reach a completed order, and backfilling would rewrite frozen invoices. Composing at index time reaches every order, completed ones included, and changes no document.

**Composer.** A sibling of `api-cloudrun/src/lib/organizationNames.ts`: uid → alternates, 60 s cache, read from Firestore, and it throws when the contacts read returns zero documents. An empty alternates map is legitimate; zero contacts is not.

`translateForTypesense` takes the organization names as a required third argument so a caller cannot forget it. Replace that argument with one required object holding both maps. Do not default either, and load each map only for the indexes that need it. Three non-test callers: `api-cloudrun/src/lib/typesense.ts`, `api-cloudrun/src/services/reindexTypesense.ts` and `api-cloudrun/scripts/audit-typesense-int-fields.ts`. Compose on the source document, **before** undeclared fields are stripped, beside the existing organization-name step.

**Refresh.** When `alternate_names` changes, invalidate the cache first, then re-index every carrier. Same shape as `refreshOrganizationNameIndex`:

| Carrier | Lookup |
|---|---|
| orders, fulfillments | `query_by_contacts array-contains uid`, **every status** |
| organizations | `query_by_contacts array-contains uid` |
| cards | `destination.contact.uid == uid` |
| invoices | the invoice index itself, filtered on contact uid. Firestore cannot query inside `destinations[]`, and an invoice may name a different contact from its order. Use the export endpoint, so no page is missed. This is a new pattern; it is acceptable because it only refreshes an index and writes no document |

The existing contact cascade excludes terminal orders. This lookup must not reuse that scan. No new Firestore index is needed. Failures are logged per document and never fail the save.

### 3. Synonyms

**Collection `name-synonyms`**, modeled on `core/src/schemas/department-type.ts`:

```ts
{ uid, names: string[], names_key: string, version, created_by, updated_by, created_at, updated_at }
```

- `names`: 2 to 10 single words, stored lower-case, sorted, unique.
- `names_key`: derived from `names`, refused by the schema if it disagrees, and queried by equality for the uniqueness guard.
- One word may appear in several groups. That is how Alex covers Alexander and Alexandra without joining them.
- **Delete is a real delete.** Department types only deactivate because other documents point at them. Nothing points at a synonym group.
- Permissions: `nameSynonyms.create`, `.read`, `.update`, `.delete`. Deploy first, then seed the roles at once: a permission string the running build does not know logs an alert. Any role that can read contacts needs `nameSynonyms.read`, warehouse included, and hand-made roles need a manual edit.

**Typesense.** One set, `person-names`, linked to contacts, users, organizations, orders, fulfillments, cards and invoices. Item id is the group's `uid`.

- Products keeps its own set. It has four live groups in `core/src/schemas/typesense/products.ts`, so the `synonyms` config key stays.
- Add an optional `synonym_sets` key to `TypesenseCollectionConfig` naming shared sets.
- `syncSynonyms` currently links exactly one set and overwrites the list. It must link the collection's own set plus the shared ones, on both call sites. It also returns early when `synonyms` is empty, which is true of all seven person indexes, so as written the shared set would never link.
- The synonym **link** must be added to the schema hash (`api-cloudrun/src/lib/typesenseReindexHash.ts`, which covers only `schema` and `synonyms` today); the group **contents** are not, because an edit must not rebuild seven indexes.

**Writing.** The API saves to Firestore, then replaces the whole set from a fresh read. `sync-typesense-hourly` re-pushes it (new work: synonyms are only pushed during a reindex today), which repairs a failed push and the case where two saves overlap and the older read lands last. An empty collection is legitimate and pushes an empty set; a failed read pushes nothing.

**Registries the new collection joins:** `CollectionDocs` and the schema registry in `core/src/schemas/mod.ts` (singular and plural), `READABLE_COLLECTIONS`, the manager store and its listener ratchet, the rules file, and `MIRRORED_ROOTS` in `api-cloudrun/scripts/reset-dev-from-prod.ts`, without which the weekly dev reset stops. Three transactions with no steps: `create-`, `update-` and `delete-name-synonym`.

**Activity feed: left out.** The feed allows 30 distinct read permissions and uses 29. This collection would take the last one. The version and actor fields still record who last edited a group.

**Searching.** `demote_synonym_match: true` is set in two places only: the manager's search wrapper (`manager/src/primitives/createTypesenseSearch.ts`) and the API's `api-cloudrun/src/services/search.ts`. Not at each call site. The manager wrapper has two branches (single and multi-search) and needs it on both. The installed `typesense` 3.0.6 client has no type for the option, so its parameter type needs widening. Demotion only matters when results sort by relevance: the API search defaults to name order, and so does a manager table with a saved sort. This also applies to product searches, which is intended: an exact "trash" should beat "garbage".

**Starting list.** 20 to 30 common pairs, reviewed by the owner before the cutover. Leave out names that are ordinary words in order text (Bill, Art, Will, Mark, Grant) unless the owner asks for them: in the test, "Timothy" matched an order called "tim tams".

### 4. Phones

**Stored format.** E.164: `+13125550142`. `phones` stays a list of strings, first entry primary. Considered and not taken: an object per number with the typed text, a label and an extension. Every current value converts without loss, and the list is copied onto ten kinds of document.

**One parser, in core**, in `core/src/utils/phone.ts`, following `parseUnitRanges` in `core/src/utils/units.ts` (the manager's input already calls that one directly):

```ts
parsePhone(text: string): { ok: true; value: string } | { ok: false; kind: PhoneErrorKind }
formatPhone(text: string): string   // (312) 555-0142, or +44 20 7946 0958
```

Both are synchronous, pure and idempotent on finished numbers. They are the only code that knows which library is used. `formatPhone` returns anything that is not E.164 unchanged, so it is safe to release before the backfill. Export `PhoneErrorKind` and the result type by name. The file imports nothing from `core/src/schemas/mod.ts`, or it creates a cycle.

**Library: `libphonenumber-js/min`, pinned exactly.** About 30 to 45 KB gzipped. Its own subpath does not keep it out of a bundle, because `PhoneInput` brings it into `@cfs/core/schemas`. Accept that, and measure the manager bundle before and after. The alternative was hand-written rules. Those match it for US/Canada numbers, but store some foreign numbers wrong without any error: `+44 (0)20 …` keeps its zero, and no simple rule fixes that because Italian numbers need theirs. Other libraries were larger, rejected foreign landlines, or are too new.

**What the wrapper must do**, because version 1.13.18 has two open defects (a regular expression that can hang on crafted input, and one that gives alternating answers):

1. Refuse text over 40 characters, and anything containing `;phone-context=`, before calling the library. That avoids both defects.
2. Strip hidden direction marks (U+200E, U+202A to U+202C).
3. Parse with default region US.
4. Require `isPossible()`. Never use `isValid()`: its patterns go stale and reject new numbers.
5. Refuse an extension, with its own message. None exist today and the manager's field cannot accept one now. Adding them later is additive.
6. Refuse letters. The library cuts `1-800-FLOWERS` to `1-800`.

**Schemas.**

```ts
Phone      = z.e164()                                           // stored
PhoneInput = z.string().transform(parsePhone…).pipe(z.e164())   // input
```

- `validateBeforeWrite` saves the original object, so a converting rule in a stored schema would pass and still save the unconverted text. Add a test that refuses a transform, pipe or overwrite on any stored phone.
- Writers that bypass input schemas (scripts, imports) call `parsePhone` themselves. The stored schema refuses the write if one forgets.
- Input lists refuse duplicates after conversion.
- **Cards and recurrences reuse the stored endpoint as an input** (`core/src/schemas/card.ts`, `core/src/schemas/recurrence.ts`), so they would refuse a typed phone. Switch them to `DocDestinationEndpointInput` in `core/src/schemas/order.ts`, and delete the entries this clears from `core/tests/input-strictness.test.ts`.
- Keep `pii: "mask"` and `cell: "phone"`, applied last. The OpenAPI generator does not know `z.e164()`, so state the format in the metadata, on the inner string: `sanitizeSchemaForOpenApi` keeps only the input side of a pipe.

**A foreign number typed without `+` is the remaining risk.** `55 1234 5678` from Mexico City reads as a US number in area code 551, and no check can tell. So the manager shows what it understood, country included, before saving.

**Privacy filters must learn the new format before the backfill.** They look for separators, so `+13125550142` would pass through unmasked:

- the API log filter, `api-cloudrun/src/lib/logger.ts`
- the fixture check in `core/src/utils/template-lint.ts`
- `templates/scripts/lint-pii.ts` and `templates/scripts/scan-fixture-history.ts`
- the fake-phone generator in `core/src/utils/fixture-pii.ts`, which must produce and recognize E.164. Its area code comes from a hash and may not be a possible one; check it.

Add `phones_str` to both PII lists beside `alternate_names`.

**Display.** The manager, and the templates `templates/partials/shared/items-grid.eta` and `templates/partials/shared/destinations.eta`, print through `formatPhone`. The manager offers both call and text links; today it offers only text. Four manager sites: `manager/src/components/TableCell.tsx`, `manager/src/components/collection-cells/CellContact.tsx`, `manager/src/components/ManageStringList.tsx` and `manager/src/components/orders/OrderDestination.tsx`. The field's own `pattern` and `minlength` go, or the browser refuses text before `parsePhone` sees it.

**Search.** Two defects today: `3125550142` does not match `(312) 555-0142`, and a query with no letters uses `getQueryByNumberFields`, which for contacts returns `crms_id_str` alone.

- Add `phones_str` (`string[]`) to contacts and organizations, built at index time: the full digits, the national digits, the last seven and the last four.
- `_str` has meant "mirror of a numeric field" until now. This extends it on purpose, so it needs its own producer and `DERIVED_FIELDS` entries.
- Typos off for this field **and for `phones`**, and `max_candidates: 1000` on a query with no letters so an area code returns every match. Both are query settings, made in the same two places as `demote_synonym_match`. The API's version is `searchTextParams` in api-cloudrun/src/lib/searchableCollections.ts (in the Phase 2 worktree); the manager must send the same.
- A query with no letters that looks like a phone is reduced to digits before it is sent. Matching `+1 312 555 0142` otherwise depends on Typesense joining the pieces, which is untested.
- `getQueryByNumberFields` admits `string[]`. That also brings in `invoices.number_orders_str`, so typing an order number finds its invoices.

**Backfill.** Phones are stored on contacts, organizations, orders, fulfillments, invoices, cards, credit notes, recurrences, purchases, purchase receipts, bills and purchase credits.

- The dry run lists every value that does not convert, and every contact or organization where two entries become the same number. Those are settled by hand first. Nothing is guessed or dropped.
- Paid and frozen invoices are rewritten by this script only. It changes the phone strings and stamps `updated_by` as `BOT_MIGRATION`, and proves every other field is identical before and after. Without that stamp the activity feed credits each record's last editor.
- Orders, fulfillments and invoices convert in one run. Half converted, an order edit would read the old copy as an operator's override and keep it.
- `version` is held. The writes still queue work, because a phone counts as a real change: a Trello task per order, a calendar task per event card, and a Xero task for any document already out of step with Xero. Phase 5 clears those before reopening.
- **Saved PDFs.** Each saved quote and invoice PDF stores a fingerprint of its document (`source_hash`), and contact phones are part of it. Where the stored fingerprint **equals** the document's hash before the rewrite, the script sets the new one, as `api-cloudrun/scripts/backfill-full-row-shape.ts` does. Equality, not "not stale": a missing or older-version fingerprint also reads as not stale. `SOURCE_HASH_VERSION` does not change. Packing lists are a cache and are left to re-render.

### 5. Manager

**Contact page.** Below the name:

> **Also known as:** Stage Name ✕
> **Also found by:** Alexander **+** Alexandra **+**

- The first line is `alternate_names`. The second is read from `name-synonyms` for the contact's first name, and is never saved.
- **+** saves that name as an alternate for this person.
- A hit that matched an alternate says which one.

**Adding an alternate** offers the wider choice inline, never as a pop-up:

> **Nathan** applies to:
> ● Just Nate Example
> ○ Everyone named Nate (Nate ↔ Nathan)

| Rule | Behavior |
|---|---|
| Default | Just this person |
| Shown when | The entry is one word, the pair is not already a synonym, and the user holds `nameSynonyms.create` |
| "Everyone" saves | A new two-name group, and **no** alternate |
| Existing groups | Never extended automatically. Adding Nathan to Nate ↔ Nathaniel would make Nathan match Nathaniel |
| Before saving | Show which other contacts are affected |
| Pair already a synonym | Say so, and still allow saving it as a confirmed alternate |

**Settings page.** A "Name synonyms" section beside `manager/src/components/settings/DepartmentTypeManager.tsx`: list, add, edit, delete. Deleting warns that contacts relying on the pair will no longer be found by it.

## Remaining

### Phase 1 — core
**Launch from:** `core/`
**Skills:** `cfs-skills:cfs-release-order`, `cfs-skills:core-conformance`, `cfs-skills:cfs-auth`, `cfs-skills:cfs-worktrees`
**Read (not auto-loaded from here):** `api-cloudrun/CLAUDE.md`, `api-cloudrun/.claude/skills/write-path-invariants/SKILL.md`

**Two parts, because the second blocks everyone.** Once the stricter schemas publish, no consumer can take any newer core until it is ready for this cutover.

- **1a, published as soon as it is done.** Nothing in it refuses a document or an input that is accepted today: `parsePhone` and `formatPhone`, the privacy filters and the fake-phone generator, the converted fixtures, the `emails` docblock, and `parsePhone` in place of the private `phoneKey` in `core/src/utils/contact-merge.ts`.
- **1b, held on a branch until the cutover is scheduled.** Everything else below. Phases 2 to 4 are written against it locally. Pick a branch name that does not publish to JSR (`cfs-skills:cfs-worktrees`).

- [x] `combineContacts` merges alternates (`phoneKey` went in 1a) — proof: `deno task test`, with a case for each record's alternates, one equal to the kept name, and combining twice
- [x] `alternate_names` on the contact document and inputs, with the fold helper and refine — proof: `deno task test`, with one case each for a duplicate, a case-only duplicate, and an entry equal to `name`
- [x] Docblock on `Contact.emails` stating that the first entry is primary
- [x] `name-synonyms` schema, inputs, registry entries, permissions and propagation ids — proof: `deno task check`
- [x] `parsePhone` and `formatPhone` (`core/src/utils/phone.ts`, cases in `core/src/utils/phone-cases.ts`) — proof: one shared case file run in Deno and in the manager's test build: every current format, the hidden character, UK `(0)`, Italy, Mexico with and without the old `1`, Argentina, `011`, too short, too long, letters, an extension, `;phone-context=`, and parsing twice
- [x] Core's privacy filters and the fake-phone generator recognize E.164 (the API log filter is Phase 2, the templates scripts Phase 3) — proof: a test that `+13125550142` is masked, and one that the generator's output passes `Phone`
- [x] Test fixtures converted across core, api-cloudrun and manager, and an E.164 candidate in `core/src/schemas/testing.ts`
- [x] `Phone` tightened and `PhoneInput` added on every input, cards and recurrences included — proof: a test that no stored phone converts, and `audit:reparse` listing exactly the documents the backfill will fix
- [x] Typesense configs: alternates on six indexes, contact names on invoices, `phones_str` on two, `synonym_sets`, version bumps — proof: `core/tests/typesenseFieldCoverage.test.ts`, with the composed fields in its `DERIVED_FIELDS`
- [x] `getQueryByStringFields` includes alternates for all six indexes, and contact names on invoices, and `getQueryByNumberFields` includes `phones_str` — proof: a test asserting both lists
- [x] New symbols exported from `core/src/schemas/mod.ts` — proof: `deno eval` that references each one
- [x] The API consumer written against local core before publishing, both the read and the write side: the contact writers, the merge, the index composer and `phones_str`, the synonym links and the `name-synonyms` service

### Phase 2 — API
**Launch from:** `api-cloudrun/`, then work in `api-cloudrun/.claude/worktrees/contact-names-2`, never in the main checkout
**Skills:** `cfs-skills:cfs-release-order`, `cfs-skills:cfs-auth`, `cfs-skills:cfs-worktrees`, `cfs-skills:cfs-order-projections`, `api-cloudrun:organization-tree`, `api-cloudrun:write-path-invariants`, `api-cloudrun:firestore-transactions`, `api-cloudrun:cfs-testing`, `api-cloudrun:logging-propagation`, `api-cloudrun:infra-releases`, `api-cloudrun:templates`
**Read (not auto-loaded from here):** `core/CLAUDE.md`

- [x] Contact writers supply and validate `alternate_names` — proof: `deno task test --only tests/integration/contacts/contacts.test.ts`
- [x] The contact merge takes an optional alternate, previews the combined list, and refreshes the indexes — proof: an integration test where the removed record had an alternate and the survivor is on a completed order
- [x] Composer and refresh — proof: a test that adds an alternate to a contact on a **completed** order and finds the order document re-indexed with it, and one where the contacts read is empty and indexing throws
- [x] The API search sets `demote_synonym_match`, reduces a phone query with `phoneSearchQuery`, and turns typos off for `phones_str` — proof: a test on the request it sends
- [x] The log filter masks E.164, released **before** the backfill — proof: a unit test on free text
- [x] `phones_str` producer — proof: unit cases for a US and a UK number
- [x] `name-synonyms` routes and service — proof: create, update, delete, duplicate group refused, word shared by two groups allowed
- [x] `syncSynonyms` links several sets — proof: products keeps its four groups after a rebuild
- [x] The hourly sync re-pushes the synonym set — proof: the sync test sees the push on every pass. Do not prove it by deleting the set: that breaks search until the job runs
- [x] A ratchet that every alternates write calls the refresh, modeled on `api-cloudrun/tests/unit/organizationNameIndexCoverage.test.ts` — proof: it fails when one call is removed
- [x] Scripts, dry-run by default: the alternates and phone backfill (dev, `test` and prod), with the PDF fingerprint update, the direct loader for the starting synonyms, and the rebuild runner — proof: a dry run against dev lists 0 phones that do not convert. The scripts are backfill-contact-names-phones.ts, seed-name-synonyms.ts and rebuild-typesense-indexes.ts

### Phase 3 — templates
**Launch from:** `templates/`
**Skills:** `cfs-skills:cfs-template-authoring`, `cfs-skills:cfs-release-order`
**Read (not auto-loaded from here):** `core/CLAUDE.md`, `api-cloudrun/.claude/skills/templates/SKILL.md`

Without this phase, quotes and packing lists print `+13125550142`.

- [x] A `phone` helper namespace for templates: `core/src/schemas/template-context.ts`, `api-cloudrun/src/lib/templates/eta.ts`, `templates/scripts/preview.ts`, and the regenerated helper list — proof: `check:generated`
- [x] Both partials print through it — proof: a render of one old-format and one E.164 phone, both reading `(312) 555-0142`
- [x] `templates/scripts/lint-pii.ts` and `templates/scripts/scan-fixture-history.ts` recognize E.164, as a finding and as a masked value
- [x] Fixtures converted (`templates/fixtures/quote/multi-dest.json` and two packing-list fixtures) — proof: the fixture check passes against local 1b core
- [ ] The template checks, visual diff included, pass on the held PR with the new pin. They can only run once the API is released (Phase 5, step 8)

### Phase 4 — manager
**Launch from:** `manager/`
**Skills:** `cfs-skills:cfs-auth`, `manager:data-layer`, `manager:design-system`, `manager:testing-conventions`, `manager:manager-gates`
**Read (not auto-loaded from here):** `core/CLAUDE.md`

- [x] Contact page lines and the inline choice — proof: component tests for every row of the rules table
- [x] Settings section, plus the `manager/firestore.rules` read grant — proof: the rules test
- [x] Phone field calls `parsePhone` on add **and** edit (edit has no check today) and shows the country and number it understood; `formatPhone` everywhere a phone is shown — proof: component tests, including `55 1234 5678`
- [x] The merge dialog (`manager/src/components/contacts/ContactMerge.tsx`) shows alternates and offers the removed name, unticked — proof: a component test
- [x] Contact page lists the person's invoices beside their orders — proof: a component test
- [x] `demote_synonym_match`, and the same phone settings as the API (§ 4 *Search*), in the search wrapper — proof: a test on the request it sends

### Phase 5 — cutover
**Launch from:** `api-cloudrun/`
**Skills:** `cfs-skills:cfs-release-order`, `cfs-skills:cfs-order-projections`, `api-cloudrun:infra-releases`, `api-cloudrun:queueing`, `api-cloudrun:write-path-invariants`
**Read (not auto-loaded from here):** `core/CLAUDE.md`

`ContactSchema` is strict, so a contact carrying the key is refused by the old build and one missing it is refused by the new build. The window is what makes that safe. The worked example for every step here is `api-cloudrun/.claude/plans/custody-unification-RECORD.md`.

**Before the prod window, in dev:**

- [ ] Publish Phase 1b. From here until the cutover, no other core change reaches the API or the manager.
- [ ] Convert the `test` database **before** pushing the API, and seed its roles (`seed-rbac.ts --write`). The pre-push suite reads it, so the push fails otherwise. Proof: a second dry run lists nothing to change. From this point `main`'s older build fails against it.
- [ ] Pause the `mirror-top-level` trigger from the dev backfill until prod is converted. Each prod contact write replaces the dev document without the new key, and the new dev build then refuses to write it.
- [ ] Do not leave dev converted and prod unconverted across the Sunday 03:00 reset. It re-imports unconverted contacts.
- [ ] Rehearse the whole sequence below, rollback included.

**Prod:**

1. [ ] Capture the current contact search results that the checks below compare against.
2. [ ] Open the window: `api-cloudrun/scripts/maintenance.ts --env=prod --on --write`.
3. [ ] Release the API. It goes **before** the manager: the manager searches every declared column, and Typesense rejects a search naming a field the live index lacks. The `requires-manager` check will be red for this release. It is advisory; say so on the PR. Then seed the roles with the new permissions (`api-cloudrun/scripts/seed-rbac.ts --write`).
4. [ ] Backfill alternates (`[]` on every contact) and phones (every stored copy). Proof: `audit:reparse` reports 0 failures across all collections, and 0 saved quote or invoice PDFs changed from current to stale. This must finish before step 6: one contact without the key is rejected and the new index never goes live.
5. [ ] Load the starting synonyms (seed-name-synonyms.ts, 32 groups, reviewed by the owner 2026-12-13) with a script that writes Firestore and Typesense **directly**. The window refuses writes through the API.
6. [ ] Rebuild the indexes from a checkout of the released tag, with prod's Typesense host and key: call `syncTypesenseCollections()`, then `runReindexWorker(alias)` for each alias. Not through the hourly job or the admin route: the window pauses or refuses both. The order matters, because the worker builds whatever hash the sync last stored. Proof: `intended_hash == schema_hash` for each rebuilt index.
7. [ ] Run the checks below.
8. [ ] Publish the templates, then release the manager (rebase `hold/contact-names-4` and bump its core pin first, in dev as well as here). Templates: rebase `hold/contact-names-3`, bump every core pin, open the PR and merge it once its checks pass. Then bring the open quote and packing-list drafts up to date with main.
9. [ ] Clear what the rewrite queued, following the same step in the custody record: purge the five Xero queues that step 2 drained, and in the others delete only tasks created during the window. **Never purge `xeroWebhookQueue`:** those are real payments. Proof: every queue empty apart from that one.
10. [ ] Close the window: `--off --write`. `--off` never purges, so anything left runs now.

**Checks before reopening:**

**This repository is public.** The names and numbers here are fictional. Pick real contacts for these checks at cutover, and keep them and the captured results out of the repo.

| Search | Expect |
|---|---|
| contacts "Nathan" | Nate Example |
| contacts "Timothy Sample", sorted by relevance | Tim Sample first |
| orders "Nathan Example" | his completed orders |
| contacts "3125550142", "312-555-0142", "+1 312 555 0142", "5550142", "0142" | Nate Example each time |
| contacts "312" | everyone in area code 312 |
| invoices "Nathan" | Nate Example's paid invoices |
| a saved PDF of a paid invoice, saved after 2026-09-25 | still reported current |
| a newly rendered quote and packing list | phones read `(312) 555-0142` |
| products "trash" | garbage products still found |
| contacts "productions", "production", "studios", "films" | the same contacts as before the cutover, captured beforehand |

**Rollback**, with the window still open:

1. If the manager and templates were released, put them back **first**. A new manager on old indexes searches fields that are not there.
2. Remove `alternate_names` from every contact. The old build refuses a contact that carries it. Phones can stay converted: E.164 passes the old rule.
3. Put back the previous API release. Leave the `person-names` set in Typesense: deleting it while any index links to it breaks search on that index.
4. Rebuild the indexes from a checkout of the **old** tag, with the same two calls as step 6. The old indexes are deleted once the new ones go live, so there is nothing to switch back to.
5. Hold `main`, or the next release ships the change again.

The added permissions can stay: the old build still parses those roles.

### Phase 6 — the `cfs-contacts` skill
**Launch from:** `claude-plugins/`
**Skills:** `cfs-skills:cfs-citations`, `cfs-skills:cfs-plan-docs`
**Read (not auto-loaded from here):** `core/CLAUDE.md`, this plan

Written **after** the cutover is verified, from the code as shipped. Written earlier, it would describe things that do not exist yet. It is the last step, because this plan is deleted once the work lands and the reasoning needs a home.

- [ ] A shared skill, `cfs-contacts`, in the `cfs-skills` plugin. Keep it short, and link to the skills that own organizations, sign-in and search setup instead of repeating them. It covers:
  - **Names:** what goes in the first name, in alternates and in synonyms, and why alternates never appear on documents
  - **Copies:** which records carry a contact's name or phone, which update on a change, and which stay as they were
  - **Phones:** one stored format, one parser, and why inputs convert while storage only checks
  - **Order:** the first email and the first phone are the primary ones
  - **Search:** how alternates reach each index, and why finished orders are included
  - **Duplicates:** suggest, never merge automatically
  - **Rejected ideas**, from the list below, so they are not proposed again

  Proof: every rule cites a file that exists, and a fresh session in each of `core/`, `api-cloudrun/`, `templates/` and `manager/` lists the skill
- [ ] Anything unfinished becomes a GitHub issue, then this plan is deleted

## Rejected

- **Changing stemming to separate Harris from Harry.** Turning it off loses singular and plural company matches ("productions" no longer finds "Production"), stemming only the company names breaks them too, and a stemming dictionary works but has to be maintained by hand. Not worth it (owner, 2026-12-13).
- **Typed alternates** (`{ value, kind }`). Nothing would behave differently by kind. Former names that need restricted visibility should get their own field.
- **One list per name part.** Loses which parts belong together and has no place for a stage name.
- **A public nickname dictionary.** In one, 583 of 1,426 nicknames map to several names.
- **Synonyms only, or alternates only.** Synonyms cannot hold a stage name. Alternates make an operator repeat Tim ↔ Timothy on every Tim.
- **Automatic merging on a name match.** A match may suggest a duplicate. A person decides, with the merge in `api-cloudrun/src/services/contactMerge.ts`.

## Open questions

1. Does the Typesense API key the service uses carry synonym-set permissions? Products' groups suggest so; confirm in both environments.
2. Are former names allowed only when the person is happy to be found that way? Proposed yes, as a line of help text. Not yet confirmed by the owner.
3. ~~How many purchases, bills, credits, credit notes and recurrences store a phone?~~ **None** (production, 2026-12-13). Keep them in the script, which then finds nothing.
4. ~~`libphonenumber-js` behavior above comes from its source and documentation.~~ Settled by running it in Phase 1a.

## Context recommendation
**Context:** CLEAR CONTEXT — this plan and the four worktrees carry everything; Phase 5 reads different files.
**Execute with:** opus — a missing composed name or a wrong cutover order fails silently and passes type checks.
