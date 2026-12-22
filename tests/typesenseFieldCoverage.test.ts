/**
 * Typesense field coverage — **three questions about a declared field.**
 *
 * | question | arm |
 * |---|---|
 * | can it ever hold a value? | resolvability + not-stripped-at-index-time |
 * | is it referenced by something that renders? | displayDefaults |
 * | can the value it holds be one Typesense refuses? | integer parity + its inverse |
 *
 * The arms are named by their question rather than numbered, because the file
 * has outgrown two of them and an index is a name that goes stale the moment
 * one is added in the middle.
 *
 * The Firestore side of this question has had an answer since 2026-08-03:
 * `api-cloudrun/tests/unit/firestoreIndexCoverage.test.ts`, the *spec ⊆ schema*
 * side of the index triangle in that repo's CLAUDE.md. It landed finding **44 of
 * 210** index declarations dead. Typesense had no equivalent, and the same class
 * was sitting in these configs for five months:
 *
 * | declaration | landed | dead because |
 * |---|---|---|
 * | `orders:items.total_price_cents` | 2026-03-13 | the order item's field is `price.total_cents`; `total_price` is the **bookings** name. The correct `items.price.*` block landed five days later BESIDE it, and nobody removed the first. Renamed `→ _cents` and marked `money: true` by later sweeps, which made a field nothing writes look deliberately curated. |
 * | six `query_by_*` across five collections | 2026-03→ | deleted from every document by `deleteQueryByFields` — see the strip arm. Four carried `facet: true`. |
 * | `cards:date`, `cards:date_epoch`, `cards:destination.coordinates` | 2025-12 | written against a `Card` shape that never existed (`dates.start`/`date_fs`, geopoint nested under `destination.address`). `date_epoch` was `null` on all 1,097 prod cards; the map view's geopoint was never there at all. |
 *
 * **None of them failed anything.** A declared field that no document populates
 * is byte-identical to an absent one in a search response — which is how
 * `search_orders` over 977 orders returned zero `items.total_price_cents` for
 * five months without a single error. That is the whole reason this is a static
 * ratchet and not a probe: emptiness is not observable from outside.
 *
 * ## What each arm can and cannot see
 *
 * The arms catch disjoint classes, and any one alone is a false sense of
 * coverage. `items.total_price_cents` resolves to nothing in Zod but is not
 * stripped; the six `query_by_*` resolve in Zod **perfectly well** (they are
 * real stored Firestore fields, with real composite indexes) and are invisible
 * to the resolvability arm entirely. And a field can resolve, survive the strip,
 * be referenced by a live column — and still take the collection offline,
 * because the leaf it resolves to is a `z.number()` under an `int64`
 * declaration. That is the integer-parity arm, and it is the only one whose
 * failure mode is collection-wide rather than field-wide.
 *
 * ## It tests resolvability, not population
 *
 * Deliberately. `cards.uid_assignees` is `[]` on all 1,097 prod cards purely
 * because card assignment ships with the manager launch — empty today, live
 * tomorrow, and no static check should have an opinion about that. Resolvability
 * is the stronger and more honest question: every document schema here is a
 * `z.strictObject`, so a path that does not resolve cannot be written *by any
 * future document*, not merely by today's.
 *
 * ## Where it lives, and what runs it
 *
 * In `core`, because core owns both sides it compares — the Typesense configs
 * and the Zod document schemas. Run by **`deno task test`**; core has no gate
 * script, so api-cloudrun's "check it is in `api-cloudrun/scripts/gate.sh`, not
 * merely in `tests/unit/`" rule does not transfer here.
 *
 * ⚠️ The mention above is repo-qualified deliberately, and the unqualified form
 * is now a gate FAILURE rather than a style point: `manager/scripts/gate.sh` was
 * created on 2026-09-06, so the bare basename matches two files and the citation
 * audit reports AMBIGUOUS, which `--strict` fails. It resolved uniquely for as
 * long as api-cloudrun was the only repo with one — which is why this comment
 * names neither basename on its own. A scanner that quotes what it looks for
 * finds its own warning.
 */
import { assert, assertEquals } from "@std/assert";
import { z } from "zod";

import { FIRESTORE_TIMESTAMP_META, FirestoreTimestamp } from "../src/schemas/common.ts";
import { InvoiceSchema } from "../src/schemas/invoice.ts";
import { coveringColumn, getQueryByNumberFields, getQueryByStringFields, schemaFor } from "../src/schemas/mod.ts";
import {
  CUSTOMER_HIDDEN_SEARCH_FIELDS,
  CUSTOMER_SEARCH_FIELDS,
  ROW_SCOPED_ALIASES,
  ROW_SCOPED_SEARCH_PERMISSIONS,
  SEARCH_PERMISSION_BY_ALIAS,
  typesenseSchemas,
} from "../src/schemas/typesense/mod.ts";
import { isStrippedAtIndexTime } from "../src/schemas/typesense/types.ts";
import type { TypesenseField } from "../src/schemas/typesense/types.ts";
import { collectLeafPaths, getNodeMeta, isIntegerSafeLeaf } from "../src/schemas/zod-walk.ts";
import { blankComments } from "./helpers/source-scan.ts";

/**
 * Fields **computed at index time**, keyed `"<alias>:<field>"` with the
 * producing code as the value. An entry cannot exist without naming what writes
 * it — "derived" with no producer is how a dead field gets waved through, and a
 * dead field is precisely what this test exists to find.
 *
 * `_str` mirrors are NOT listed here: they are covered by a rule instead (see
 * {@link isStringMirrorOf}), because `addStringMirrors` produces one for *every*
 * numeric field mechanically, so a table would need an entry per numeric field
 * and would go stale the first time anyone added one.
 */
const DERIVED_FIELDS: Record<string, string> = {
  // ── deriveOrderDateEnvelope (@cfs/core/utils/orders), applied in
  //    api-cloudrun's `translateForTypesense` before `translateObject`.
  //    Orders and fulfillments stopped persisting a top-level `dates`; the flat
  //    envelope is synthesized from per-destination dates because Typesense
  //    cannot sort on a value inside an array.
  // ── composeOrgName(path), applied in api-cloudrun's `translateForTypesense`
  //    on the SOURCE document, before `stripUndeclaredFields`.
  //
  // 🔴 **The placement is load-bearing and is why this entry names it.** The
  // Typesense config declares `path`, `path.uid` and `path.name` but never
  // `path.derived`, so a producer running after the strip sees a path with the
  // flag gone — and `composeOrgName` filters with `!n.derived`, where
  // `!undefined` is TRUE. Every minted `(default)` segment then survives into
  // the label. Populated by `api-cloudrun/tests/unit/typesenseOrgLevel.test.ts`,
  // which plants a derived segment precisely to catch that.
  "organizations:name": "composeOrgName(path) — the stored scalar was removed (api-cloudrun#709)",
  // ── `path.at(-1).derived`, hoisted to a top-level facet by the SAME producer
  //    arm and for the SAME placement reason (api-cloudrun#791). There is no
  //    top-level `derived` on `Organization`, which is why it needs an entry
  //    here rather than resolving natively.
  //
  // 🔴 **It is the flag `organizations:name` above THROWS AWAY.** `composeOrgName`
  // drops derived segments, so a minted `(default)` project's composed label is
  // its root's exactly — and once the label is composed, nothing on the hit can
  // recover the distinction. The two entries are one derivation read twice.
  //
  // ⚠️ Same silent-failure geometry, and worse: a `postProcess` placement reads
  // the stripped path, `!undefined` is TRUE, and the index gets `derived: false`
  // corpus-wide with every arm green. Populated by
  // `api-cloudrun/tests/unit/typesenseOrgLevel.test.ts`, which asserts BOTH
  // polarities — a constant-false producer passes any single-polarity check.
  "organizations:derived": "path.at(-1).derived — hoisted to a top-level facet at index time (api-cloudrun#791)",
  // ── `isOrgTombstone(source)`, a bool stated in BOTH polarities, because
  //    Typesense cannot filter on whether `merged_to` EXISTS (api-cloudrun#978).
  //    Produced in api-cloudrun's `translateForTypesense` on the SOURCE document.
  //    Produced in `api-cloudrun/src/lib/typesenseTranslate.ts` (asserted by
  //    `api-cloudrun/tests/unit/typesenseOrgLevel.test.ts`). It shipped AFTER
  //    this declaration published, which is why the field is `optional: true`
  //    and readers ask `merged:!=true`.
  "organizations:merged": "isOrgTombstone(source) — a tombstone stated as a value (api-cloudrun#978)",
  // ── The SAME derivation, one level out: the frozen snapshot on a document.
  //    `translateForTypesense` composes these from `doc.organization.path` on
  //    the SOURCE document (api-cloudrun `af52c9f1`), keyed on the CHAIN rather
  //    than on a list of collection names — so a fourth snapshot-bearing
  //    collection inherits it instead of being forgotten.
  //
  // ⚠️ Added in the SAME publish that deleted `DocumentOrganizationSnapshot.name`
  // (api-cloudrun#780), because this vocabulary has **no expand phase**: the
  // resolvability arm goes red the moment the leaf is gone, and the stale arm
  // goes red if these are added while it is still there. One commit, both halves.
  "orders:counterparty.name": "composeOrgName(counterparty.path) — the stored scalar was removed (api-cloudrun#780)",
  "invoices:counterparty.name": "composeOrgName(counterparty.path) — the stored scalar was removed (api-cloudrun#780)",
  "credit-notes:counterparty.name": "composeOrgName(counterparty.path) — the stored scalar was removed (api-cloudrun#780)",
  // ── The SAME derivation again, for the ORDER-DERIVED documents — population A1
  //    of api-cloudrun#782. These carry a chain COPIED FROM THEIR ORDER, and
  //    `composeSnapshotOrgName` picks them up for free: it keys on the PRESENCE
  //    OF A CHAIN rather than on a list of collections, so giving these four a
  //    `path` was the entire Typesense change. Nothing in `typesenseTranslate.ts`
  //    names them.
  //
  // ⚠️ Added in the SAME publish that deleted `name` from those blocks, for the
  // reason recorded above: this vocabulary has no expand phase. `cards` needs no
  // entry — its collection config declares no organization fields at all.
  "purchases:counterparty.name": "composeOrgName(counterparty.path) — a supplier is a chain of one (ruling 50)",
  "purchase-receipts:counterparty.name": "composeOrgName(counterparty.path) — a supplier is a chain of one (ruling 50)",
  "purchase-bills:counterparty.name": "composeOrgName(counterparty.path) — a supplier is a chain of one (ruling 50)",
  "purchase-credits:counterparty.name": "composeOrgName(counterparty.path) — a supplier is a chain of one (ruling 50)",
  "bookings:organization.name": "composeOrgName(organization.path) — the stored scalar was removed (api-cloudrun#782)",
  "fulfillments:counterparty.name": "composeOrgName(counterparty.path) — the stored scalar was removed (api-cloudrun#782)",
  "out-of-service:organization.name": "composeOrgName(organization.path) — the stored scalar was removed (api-cloudrun#782)",
  // ── The ORG-SOURCED EDGES — population A2 of api-cloudrun#782, and the ONE
  //    derivation here that does NOT read the document.
  //
  // 🔴 **Every entry above composes from a chain the document itself carries;
  // these two have no chain at all.** The edge stores a uid alone, so
  // `translateForTypesense` JOINS through an organization map loaded from
  // Firestore (`api-cloudrun/src/lib/organizationNames.ts`) — never from the
  // Typesense `organizations` collection, which declares no `path.derived` and
  // would therefore keep every minted `(default)` segment.
  //
  // ⚠️ **So the failure mode is ABSENCE, not a wrong name**, which is the
  // sharper end of this table's own warning that an entry asserts a producer and
  // nothing checks that it runs. Two things stand beside it, and neither
  // subsumes the other: `loadOrganizationNames` REFUSES an empty read (the
  // population half — a map that never loaded), and
  // `api-cloudrun/tests/unit/typesenseEdgeOrgNames.test.ts` asserts the composed
  // VALUE, including that the live organization beats a stale stored scalar (the
  // value half — a map loaded wrong). Measured on prod 2026-09-02: with storage
  // emptied, a search by `organizations.name` for "Netflix" still returns 7
  // contacts.
  // ⚠️ `destinations:organizations.name` stood here and is GONE with the field:
  // `destinations_v6` declares no `organizations.*` at all (api-cloudrun#654).
  // The stale-entry arm below is what would have caught leaving it.
  "contacts:organizations.name": "composeOrgName joined through the LIVE organization — the stored scalar was removed (api-cloudrun#782)",
  // ── `alternate_names`, joined through the LIVE contact by `contact.uid`, as
  //    `contacts:organizations.name` is through the organization. Stored on the
  //    contact alone, so a finished order is found by a name added later.
  //    Composed on the SOURCE document, before undeclared fields are stripped.
  "organizations:contacts.alternate_names": "the live contact's alternate_names, joined by contact.uid in api-cloudrun's translateForTypesense",
  "orders:destinations.delivery.contact.alternate_names": "the live contact's alternate_names, joined by contact.uid in api-cloudrun's translateForTypesense",
  "orders:destinations.collection.contact.alternate_names": "the live contact's alternate_names, joined by contact.uid in api-cloudrun's translateForTypesense",
  "fulfillments:destinations.delivery.contact.alternate_names": "the live contact's alternate_names, joined by contact.uid in api-cloudrun's translateForTypesense",
  "fulfillments:destinations.collection.contact.alternate_names": "the live contact's alternate_names, joined by contact.uid in api-cloudrun's translateForTypesense",
  "cards:destination.contact.alternate_names": "the live contact's alternate_names, joined by contact.uid in api-cloudrun's translateForTypesense",
  "invoices:destinations.delivery.contact.alternate_names": "the live contact's alternate_names, joined by contact.uid in api-cloudrun's translateForTypesense",
  "invoices:destinations.collection.contact.alternate_names": "the live contact's alternate_names, joined by contact.uid in api-cloudrun's translateForTypesense",
  // ── Row-scoped access (`ROW_SCOPED_ALIASES`): computed from the stored
  //    document (its node, initiator, delivery and collection contacts) by
  //    api-cloudrun's indexer through `encodeAccessibleTo`. Its population
  //    assertion lives beside that producer, in the API release that takes it.
  "orders:accessible_to": "encodeAccessibleTo over the order's node and initiator, in api-cloudrun's translateForTypesense",
  "invoices:accessible_to": "encodeAccessibleTo over the invoice's node, in api-cloudrun's translateForTypesense",
  "fulfillments:accessible_to": "encodeAccessibleTo over the fulfillment's node, initiator and endpoint contacts, in api-cloudrun's translateForTypesense",
  // `phones` is text, so the numeric `_str` rule does not cover its mirror.
  "contacts:phones_str": "phoneSearchForms (@cfs/core/utils/phone) over phones[]",
  "organizations:phones_str": "phoneSearchForms (@cfs/core/utils/phone) over phones[]",
  "orders:dates": "deriveOrderDateEnvelope — synthesized, never stored",
  "orders:dates.delivery_start_fs": "deriveOrderDateEnvelope — envelope min over destinations[]",
  "orders:dates.delivery_end_fs": "deriveOrderDateEnvelope — envelope max over destinations[]",
  "orders:dates.collection_start_fs": "deriveOrderDateEnvelope — envelope min over destinations[]",
  "orders:dates.collection_end_fs": "deriveOrderDateEnvelope — envelope max over destinations[]",
  "orders:dates.days_active": "deriveOrderDateEnvelope — spanned days across the envelope",
  "fulfillments:dates": "deriveOrderDateEnvelope — same as orders:dates",
  "fulfillments:dates.delivery_start_fs": "deriveOrderDateEnvelope — same as orders",
  "fulfillments:dates.delivery_end_fs": "deriveOrderDateEnvelope — same as orders",
  "fulfillments:dates.collection_start_fs": "deriveOrderDateEnvelope — same as orders",
  "fulfillments:dates.collection_end_fs": "deriveOrderDateEnvelope — same as orders",

  // ── orgLevel (@cfs/core/utils/organizations), applied in api-cloudrun's
  //    `translateForTypesense` before `translateObject`.
  //    Typesense cannot facet on an ARRAY'S LENGTH, and the level is
  //    `ORG_LEVELS[path.length - 1]`. There is no stored `level` and there must
  //    not be — it could then disagree with `path`, which is the whole class the
  //    tree makes unrepresentable.
  //    ⚠️ The derivation FUNCTION is core's; only its application is api's.
  //    That is deliberate and it is the shape core#69 is about — the projection
  //    is declared here and transformed there, so neither repo can derive it
  //    alone.
  "organizations:level": "orgLevel (@cfs/core/utils/organizations) — ORG_LEVELS[path.length - 1], applied in api-cloudrun's translateForTypesense",

  // ── coerceArrayFields (api-cloudrun lib/typesenseTranslate.ts), deliberately
  //    computed BEFORE stripUndeclaredFields drops the fields they read.
  //
  // 🔴 **All five of these read a destination or item field the config does NOT
  // declare, and the placement is the whole correctness of them.**
  // `stripUndeclaredFields` deletes every undeclared key, and `postProcess` runs
  // AFTER it — so a producer there reads `undefined`.
  //
  // ⚠️ `deliveries` and `pickups` used to run in `postProcess` and this table
  // said so. `destinations[].customer_collecting` / `customer_returning` are not
  // declared on `orders` or `fulfillments`, so both predicates read `undefined`,
  // `undefined !== true` is TRUE, and **every document with at least one
  // destination indexed `deliveries: true, pickups: true`** — two constant-true
  // facets per collection, offered to operators as filters. Measured on prod
  // 2026-08-29 before the repair: 1,000 of 1,000 orders and 1,000 of 1,000
  // fulfillments indexed `true` on both, against a truth of 644 documents
  // carrying at least one wrong value (621 `deliveries`, 641 `pickups`).
  // The value assertion that would have caught it is
  // `api-cloudrun/tests/unit/typesenseDestinationDerived.test.ts`, which plants
  // a customer-collect leg — the same shape as `typesenseOrgLevel.test.ts`.
  "orders:deliveries": "coerceArrayFields — any destination pair with customer_collecting !== true",
  "orders:pickups": "coerceArrayFields — any destination pair with customer_returning !== true",
  "fulfillments:deliveries": "coerceArrayFields — same rule as orders:deliveries",
  "fulfillments:pickups": "coerceArrayFields — same rule as orders:pickups",
  "fulfillments:has_conflicts":
    "coerceArrayFields — any item whose picker quantity diverges from the order's projection",
  "fulfillments:destinations.pick_bucket":
    "coerceArrayFields — per leg, `customer_collecting ? \"customer-collect\" : delivery.uid`",
  "cards:pick_bucket":
    "cardPickBucket (@cfs/core/utils/cards) — per card, the LEG's in-store flag ? \"customer-collect\" : destination.uid",
};

const NUMERIC_TYPES: ReadonlySet<string> = new Set([
  "int32",
  "int32[]",
  "int64",
  "int64[]",
  "float",
  "float[]",
]);

/**
 * Is `name` the `_str` search mirror of a declared numeric field?
 *
 * `addStringMirrors` writes `<name>_str` for every numeric field in the config,
 * and `postProcess` does the same by hand for `invoices.number_orders_str`
 * (whose source is `int64[]`, which the generic pass skips). Either way the
 * mirror is produced at index time and has no storage counterpart.
 *
 * The rule is tight in the direction that matters: it requires the SOURCE to be
 * a declared numeric field, so a `foo_str` with no `foo` — or with a `foo` that
 * is a string — is still reported.
 */
function isStringMirrorOf(name: string, declared: Map<string, TypesenseField>): boolean {
  if (!name.endsWith("_str")) return false;
  const source = declared.get(name.slice(0, -"_str".length));
  return source !== undefined && NUMERIC_TYPES.has(source.type);
}

/**
 * Every path a document of `storage` can carry, as Typesense would name it.
 *
 * ⚠️ **Crossing arrays and unions is what makes this test usable rather than
 * noise.** Typesense flattens `items[].price.total_cents` to the dotted name
 * `items.price.total_cents`, and a resolver that stopped at the first array —
 * or took only the first arm of a discriminated union — would report the
 * overwhelming majority of these configs as unresolvable and be switched off
 * within a day. `collectLeafPaths` walks arrays (`path[]`), records
 * (`path.<key>`) and every union member at the same path; normalizing away its
 * container markers yields exactly the Typesense spelling.
 *
 * Interior nodes are included alongside leaves: a config legitimately declares
 * `{ name: "items", type: "object[]" }` and `{ name: "items.price", … }` as
 * container entries, and neither is a scalar leaf.
 */
function indexablePaths(storage: z.ZodType): { paths: Set<string>; unhandled: string[] } {
  const { leaves, unhandled } = collectLeafPaths(storage);
  const paths = new Set<string>();
  for (const leaf of leaves) {
    const segments = leaf.path.replaceAll("[]", "").replaceAll(".<key>", "").split(".");
    for (let i = 1; i <= segments.length; i++) {
      paths.add(segments.slice(0, i).join("."));
    }
  }
  return { paths, unhandled: unhandled.map((u) => `${u.path} [${u.type}]`) };
}

/**
 * Declared fields of `fields` that no document of `storage` can populate.
 *
 * Takes its inputs explicitly so the fail-closed companions below can run it
 * against a deliberately-wrong field list and assert it *reports* — an oracle
 * that has quietly drifted into agreeing with everything passes forever.
 */
function unresolvedFields(storage: z.ZodType, fields: TypesenseField[]): string[] {
  const { paths } = indexablePaths(storage);
  const declared = new Map(fields.map((f) => [f.name, f]));
  return fields
    .map((f) => f.name)
    .filter((name) => !paths.has(name) && !isStringMirrorOf(name, declared));
}

const CONFIGS_BY_ALIAS: Record<string, (typeof typesenseSchemas)[keyof typeof typesenseSchemas] | undefined> = typesenseSchemas;

/** The Typesense config for `alias`, or a hard failure when none is declared. */
function configOf(alias: string): (typeof typesenseSchemas)[keyof typeof typesenseSchemas] {
  const config = CONFIGS_BY_ALIAS[alias];
  if (config === undefined) throw new Error(`no Typesense config for ${alias}`);
  return config;
}

/** The storage schema backing a collection config, or a hard failure. */
function storageFor(alias: string): z.ZodType {
  const config = configOf(alias);
  // `firestoreCollection` is a `CollectionName` — the lookup cannot miss.
  const storage = schemaFor(config.firestoreCollection);
  if (!storage) {
    throw new Error(
      `${alias}: no storage schema registered for firestoreCollection ` +
        `"${config.firestoreCollection}" — this test would be silently blind for it`,
    );
  }
  return storage;
}

// ── The walk must be complete, or every arm below is unsound ────────

Deno.test("typesense coverage: every storage schema walks with no unhandled node", () => {
  // `collectLeafPaths` fails closed — a node type it does not recognise is
  // pushed to `unhandled` rather than emitted as a leaf, because emitting it
  // would silently swallow its whole subtree and make every path under it look
  // unresolvable. A non-empty `unhandled` means every verdict below is not
  // trustworthy, so it is checked first and separately.
  const broken: string[] = [];
  for (const alias of Object.keys(typesenseSchemas)) {
    const { unhandled } = indexablePaths(storageFor(alias));
    for (const u of unhandled) broken.push(`${alias}: ${u}`);
  }
  assertEquals(
    broken,
    [],
    "collectLeafPaths could not interpret these nodes, so the resolvability arm " +
      "below is walking an incomplete path set:\n" + broken.join("\n"),
  );
});

// ── Resolvability: can a declared field ever hold a value? ──────────

Deno.test("typesense coverage: every declared field resolves against the storage schema", () => {
  const dead: string[] = [];
  for (const [alias, config] of Object.entries(typesenseSchemas)) {
    for (const name of unresolvedFields(storageFor(alias), config.schema.fields)) {
      const key = `${alias}:${name}`;
      if (!(key in DERIVED_FIELDS)) dead.push(key);
    }
  }

  assertEquals(
    dead.sort(),
    [],
    "These fields are declared in a Typesense collection config but no path in " +
      "the backing Zod document schema can produce them, so they are indexed " +
      "empty forever — indistinguishable from absent in every search response.\n\n" +
      "Fix by pointing the declaration at the real stored path, or delete it. " +
      "If it is genuinely computed at index time, add it to DERIVED_FIELDS " +
      "naming the function that writes it.\n\n" + dead.join("\n"),
  );
});

Deno.test("typesense coverage: no stale DERIVED_FIELDS entry", () => {
  const live = new Set<string>();
  for (const [alias, config] of Object.entries(typesenseSchemas)) {
    for (const name of unresolvedFields(storageFor(alias), config.schema.fields)) {
      live.add(`${alias}:${name}`);
    }
  }
  const stale = Object.keys(DERIVED_FIELDS).filter((k) => !live.has(k)).sort();

  assertEquals(
    stale,
    [],
    "These DERIVED_FIELDS entries no longer describe a field that needs one — " +
      "either the field is gone, or it now resolves against the storage schema. " +
      "Delete them; an exemption that outlives its reason reads as a decision " +
      "when it is a leftover.\n" + stale.join("\n"),
  );
});

Deno.test("typesense coverage: every DERIVED_FIELDS entry names its producer", () => {
  const unexplained = Object.entries(DERIVED_FIELDS)
    .filter(([, reason]) => reason.trim().length < 20)
    .map(([key]) => key)
    .sort();

  assertEquals(
    unexplained,
    [],
    `These DERIVED_FIELDS entries have no usable reason:\n${unexplained.join("\n")}`,
  );
});

// ── Not stripped on the way to the index ────────────────────────────

Deno.test("typesense coverage: no declared field is deleted at index time", () => {
  // Invisible to the resolvability arm by construction: `query_by_*` fields are real stored
  // Firestore reverse-index arrays and resolve in Zod perfectly well. They are
  // dead in Typesense for a completely different reason — `deleteQueryByFields`
  // removes them from every document AFTER `stripUndeclaredFields` has kept
  // them. The predicate is imported rather than restated so the strip and this
  // assertion cannot drift apart.
  const stripped: string[] = [];
  for (const [alias, config] of Object.entries(typesenseSchemas)) {
    for (const field of config.schema.fields) {
      if (isStrippedAtIndexTime(field.name)) stripped.push(`${alias}:${field.name}`);
    }
  }

  assertEquals(
    stripped.sort(),
    [],
    "These fields are declared in a Typesense collection config and then " +
      "unconditionally deleted from every document by `deleteQueryByFields` " +
      "(api-cloudrun `lib/typesenseTranslate.ts`). The strip is correct — a " +
      "Firestore reverse-index mirror is redundant in an engine that can query " +
      "inside a nested array — so the DECLARATION is the defect. Delete it, and " +
      "declare the nested sub-fields you actually want to query.\n\n" +
      stripped.join("\n"),
  );
});

// ── `text: true` — a facet that is also a free-text target ───────────

/** Why a `text: true` declaration is wrong, or `null` when it is legal. */
function textFlagDefect(alias: string, field: TypesenseField): string | null {
  if (!field.text) return null;
  if (field.type !== "string" && field.type !== "string[]") return `${alias}:${field.name} is ${field.type}, not text`;
  if (!field.facet) return `${alias}:${field.name} is not a facet, so it is already a query_by target`;
  // The operator rule also requires a covering column, so a flag on an uncovered
  // field is DEAD — declared, and never searched. cards' `organization.path.name`
  // was flagged in the first draft and was exactly that.
  if (!coveringColumn(alias, field.name)) return `${alias}:${field.name} has no covering column, so it never reaches query_by`;
  return null;
}

Deno.test("typesense coverage: every `text: true` is a covered string facet", () => {
  const defects: string[] = [];
  let flagged = 0;
  for (const [alias, config] of Object.entries(typesenseSchemas)) {
    for (const field of config.schema.fields) {
      if (field.text) flagged++;
      const defect = textFlagDefect(alias, field);
      if (defect) defects.push(defect);
    }
  }
  assertEquals(defects, [], "`text: true` only makes sense on a string FACET that a column covers:\n" + defects.join("\n"));
  assert(flagged > 0, "no field declares `text: true` — this arm is vacuous");
});

Deno.test("typesense coverage companion: the `text` arm reports each kind of bad declaration", () => {
  const field = (over: Partial<TypesenseField>): TypesenseField => ({ name: "tags.name", type: "string[]", facet: true, text: true, ...over });
  assertEquals(textFlagDefect("products", field({})), null, "a real covered string facet must be legal");
  assert(textFlagDefect("products", field({ type: "int64[]" }))?.includes("not text"));
  assert(textFlagDefect("products", field({ facet: false }))?.includes("not a facet"));
  // A real indexed field with no covering column on its surface.
  assert(textFlagDefect("cards", field({ name: "organization.path.name" }))?.includes("no covering column"));
});

Deno.test("operator query_by: opted-in facets are searched, vocabulary facets and uids are not", () => {
  // Measured 2026-10-12, prod: `q=janitorial` over products found 0 hits under
  // the pre-`text` rule and 48 — the `tags.name` facet count — with `tags.name`.
  const products = getQueryByStringFields("products").split(",");
  for (const f of ["name", "tags.name", "tracking_category_name"]) assert(products.includes(f), `products query_by lacks ${f}`);
  for (const f of ["type", "stock_method", "uid", "price.formula"]) assert(!products.includes(f), `products query_by includes ${f}`);

  const orders = getQueryByStringFields("orders").split(",");
  for (const f of ["destinations.delivery.contact.name", "destinations.collection.contact.name"]) {
    assert(orders.includes(f), `orders query_by lacks ${f}`);
  }
  for (const f of ["status", "uid"]) assert(!orders.includes(f), `orders query_by includes ${f}`);

  assert(getQueryByStringFields("cards").split(",").includes("destination.contact.name"));
  assertEquals(getQueryByStringFields("not-a-collection"), "");
});

Deno.test("operator query_by: a person's other names are searched wherever their name is, and after it", () => {
  const legs = ["destinations.delivery.contact", "destinations.collection.contact"];
  const carriers: Record<string, string[]> = {
    contacts: [""],
    organizations: ["contacts"],
    orders: legs,
    fulfillments: legs,
    cards: ["destination.contact"],
    invoices: legs,
  };
  for (const [alias, prefixes] of Object.entries(carriers)) {
    const fields = getQueryByStringFields(alias).split(",");
    for (const prefix of prefixes) {
      const at = (key: string) => fields.indexOf(prefix === "" ? key : `${prefix}.${key}`);
      const names = ["name", "first_name", "middle_name", "last_name"].map(at).filter((i) => i >= 0);
      assert(names.length > 0, `${alias}:${prefix} searches no name`);
      assert(at("alternate_names") > Math.max(...names), `${alias}:${prefix} ${fields}`);
    }
  }
  const invoices = getQueryByStringFields("invoices").split(",");
  for (const leg of legs) assert(invoices.includes(`${leg}.name`), `invoices query_by lacks ${leg}.name`);
});

Deno.test("operator query_by: a query with no letters reaches phones, and an invoice's order numbers", () => {
  assertEquals(getQueryByNumberFields("contacts"), "crms_id_str,phones_str");
  assertEquals(getQueryByNumberFields("organizations"), "crms_id_str,phones_str");
  assert(getQueryByNumberFields("invoices").split(",").includes("number_orders_str"));
  for (const alias of ["contacts", "organizations"]) {
    assert(!getQueryByStringFields(alias).split(",").includes("phones_str"), `${alias} searches phones_str as text`);
  }
});

Deno.test("shared synonyms: every index carrying a person's name uses the person-names set, and no other does", () => {
  const using = Object.values(typesenseSchemas)
    .filter((c) => c.synonym_sets?.includes("person-names")).map((c) => c.alias).sort();
  assertEquals(using, ["cards", "contacts", "fulfillments", "invoices", "orders", "organizations", "users"]);
});

// ── Display defaults name declared fields ───────────────────────────

Deno.test("typesense coverage: every displayDefaults reference names a declared field", () => {
  // Green the day it landed, unlike the two arms above, and kept because it
  // closes the hole the two above OPEN: deleting a dead field is exactly the moment
  // a column, facet or sort still naming it becomes a reference to nothing.
  // `cards.displayDefaults.columns` held `"date"` — pointing at a field that had
  // never held a value — right up to the commit that removed it.
  const dangling: string[] = [];
  for (const [alias, config] of Object.entries(typesenseSchemas)) {
    const declared = new Set(config.schema.fields.map((f) => f.name));
    const d = config.displayDefaults;
    // `facet`, `group` and `sort` were checked here too, until all three keys
    // were deleted as write-only (core#50, B4). Worth knowing why this arm did
    // not catch them: it asks whether a reference names a DECLARED FIELD, and
    // `cards.facet`'s `uid_list` named a real one. A reference can be
    // perfectly resolvable and still render nothing, if the thing holding it
    // has no reader.
    const ref = (where: string, name: string): [string, string] => [where, name];
    const refs: Array<[string, string]> = [
      ...d.columns.map((c) => ref("columns", c)),
      ...Object.keys(d.filters).map((c) => ref("filters", c)),
      ...(d.groupBy ?? []).flatMap((g) => (g.field ? [ref("groupBy", g.field)] : [])),
    ];
    for (const [where, ref] of refs) {
      if (!declared.has(ref)) dangling.push(`${alias}.displayDefaults.${where}: ${ref}`);
    }
  }

  assertEquals(
    dangling.sort(),
    [],
    "These display defaults name a field the collection does not declare, so " +
      "the column renders nothing / the facet returns nothing / the sort is " +
      "rejected by Typesense:\n" + dangling.join("\n"),
  );
});

// ── Fail-closed companions ──────────────────────────────────────────
//
// Every arm here asserts that a set is EMPTY, and an empty set is what a
// checker that has quietly stopped checking also produces. These run each arm
// against the exact declarations that motivated it and assert it reports them —
// so a refactor that makes the resolver accept everything fails here rather than
// passing forever.

Deno.test("typesense coverage companion: the resolver reports the real historical dead fields", () => {
  const cases: Array<[string, TypesenseField]> = [
    // The five-month-old duplicate: the order item's field is `price.total_cents`.
    ["orders", { name: "items.total_price_cents", type: "int64[]", optional: true, money: true }],
    // `Card` has `dates.start`/`date_fs`, never a flat `date`.
    ["cards", { name: "date", type: "string", facet: true, optional: true }],
    // The geopoint lives at `destination.address.address_coordinates`.
    ["cards", { name: "destination.coordinates", type: "geopoint", optional: true }],
    // A `_str` mirror whose source is a string, not a number — the mirror rule
    // must not blanket-exempt every `*_str` name.
    ["orders", { name: "subject_str", type: "string", optional: true }],
  ];

  for (const [alias, field] of cases) {
    const config = configOf(alias);
    const withBad = [...config.schema.fields, field];
    assertEquals(
      unresolvedFields(storageFor(alias), withBad).includes(field.name),
      true,
      `the resolver accepted ${alias}:${field.name}, which no ${alias} document ` +
        `can carry — it has stopped being able to fail`,
    );
  }
});

Deno.test("typesense coverage companion: the strip rule reports a query_by_* field, and only top-level", () => {
  // The six that were live until 2026-08-09.
  for (
    const name of [
      "query_by_dates",
      "query_by_sources",
      "query_by_components",
      "query_by_component_of",
    ]
  ) {
    assertEquals(isStrippedAtIndexTime(name), true, `${name} must be reported as stripped`);
  }
  // …and not one segment further. `deleteQueryByFields` iterates top-level keys
  // only, so a predicate that matched the whole dotted name would reject a
  // declaration the code would have kept.
  assertEquals(isStrippedAtIndexTime("sources.query_by_uid"), false);
  assertEquals(isStrippedAtIndexTime("items.price.total_cents"), false);
});

// ── Integer parity: can the value it holds be one Typesense refuses? ─
//
// A different question from arms 1–3, on the same subject. Those ask whether a
// declared field can ever hold a value; this asks whether the value it holds can
// be one Typesense will refuse.
//
// The asymmetry is what makes it worth its own arm. A `string` declaration
// backed by a loose schema indexes whatever it is given. An `int32`/`int64`
// declaration backed by a `z.number()` is a promise the schema does not keep,
// and breaking it fails the import for the WHOLE collection rather than for the
// offending document — while the previous index keeps answering queries, so
// nothing looks wrong. Dev's `orders` alias sat on the pre-cents schema for
// three days that way (api-cloudrun#460), and both prod collections before it
// (#451), each time over a handful of `1249.2`-shaped values.
//
// It is deliberately a check on the DECLARATION, not on the corpus. The corpus
// was measured separately and found clean in both environments
// (api-cloudrun `api-cloudrun/scripts/audit-typesense-int-fields.ts`, 18k documents each);
// that proves today, this proves every future document.

/** Typesense field types that promise an integer. */
const INT_TYPES: ReadonlySet<string> = new Set(["int32", "int32[]", "int64", "int64[]"]);

/** Typesense field types that permit a fraction. */
const FLOAT_TYPES: ReadonlySet<string> = new Set(["float", "float[]"]);

/**
 * The storage leaves a Typesense field name resolves to, in the same spelling
 * the resolvability arm uses — container markers stripped.
 */
function leavesFor(storage: z.ZodType, fieldName: string) {
  return collectLeafPaths(storage).leaves.filter(
    (leaf) => leaf.path.replaceAll("[]", "").replaceAll(".<key>", "") === fieldName,
  );
}

/**
 * A leaf exempt from the integer rule.
 *
 * **One structural rule, and no named entries.** `FirestoreTimestamp` is a
 * `z.custom`, so it is not integer-safe by inspection — but every one of these
 * reaches the index as `Timestamp.toMillis()`, which is whole by construction.
 * There are 73 such declarations, and listing them would be a table nobody could
 * keep true.
 *
 * Keyed on the `firestoreTimestamp` meta marker rather than on a `*_fs` name
 * suffix, for two measured reasons: the marker survives a `.meta()` clone (the
 * whole reason it exists — annotating `created_at` with a display label produces
 * a different instance of the same type), and `organizations:activity_at` /
 * `out-of-service:canceled_at` are timestamps whose NAMES a suffix rule would
 * miss entirely.
 */
function isTimestampBacked(leaf: { meta: Record<string, unknown> }): boolean {
  return leaf.meta[FIRESTORE_TIMESTAMP_META] === true;
}

/**
 * Declarations of `fields` whose backing storage can hold a non-integer.
 *
 * ⚠️ **ALL leaves must be safe, not ANY**, and this is the single most
 * load-bearing line in the arm. `tags:count` resolved to TWO leaves — a
 * `z.record(…FieldValue…)` and a `z.number()` — and under an ANY rule,
 * tightening the number arm alone would have gone green while the record arm
 * still admitted a map into an `int32` field that is also the collection's
 * `default_sorting_field`. ANY is the natural "make it green" refactor, and it
 * is the `Tag.count` hole exactly.
 *
 * Takes its inputs explicitly, like `unresolvedFields`, so the companions can
 * run it against deliberately-wrong declarations and assert it reports.
 */
function fractionalRiskFields(storage: z.ZodType, fields: TypesenseField[]): string[] {
  const risky: string[] = [];
  for (const field of fields) {
    if (!INT_TYPES.has(field.type)) continue;
    const leaves = leavesFor(storage, field.name);
    if (leaves.length === 0) continue; // the resolvability arm's question, not this one
    const unsafe = leaves.filter((leaf) =>
      !isTimestampBacked(leaf) && !isIntegerSafeLeaf(leaf.node)
    );
    if (unsafe.length > 0) risky.push(field.name);
  }
  return risky;
}

Deno.test("typesense integer parity: every int declaration is backed by an integer-safe leaf", () => {
  const risky: string[] = [];
  for (const [alias, config] of Object.entries(typesenseSchemas)) {
    for (const name of fractionalRiskFields(storageFor(alias), config.schema.fields)) {
      risky.push(`${alias}:${name}`);
    }
  }

  assertEquals(
    risky.sort(),
    [],
    "These fields are declared int32/int64 in a Typesense collection config, " +
      "but the backing Zod schema would accept a fractional value at them. One " +
      "such value does not fail its own write — it fails the next rebuild of " +
      "the ENTIRE collection, while the stale index keeps serving.\n\n" +
      "Fix by tightening the storage leaf to `z.int()` (it infers `number`, so " +
      "no interface moves), not by widening the declaration to `float` — that " +
      "flips the default sort direction and sorts numbers lexically.\n\n" +
      risky.join("\n"),
  );
});

// ── The inverse: a rate is a float ──────────────────────────────────

Deno.test("typesense integer parity: no rate-family field is declared as an integer", () => {
  // This rule lived only in a docblock on `TypesenseField.money`, and it is what
  // stops someone running arm 4 backwards. A rate is NOT money and NOT a count:
  // it holds 4dp to match Xero's `DiscountRate`, so declaring one `int32` would
  // quantize every discount to whole percent — the beta.117 defect, where a
  // 100-unit $6.39 purchase reported $0.06/unit.
  //
  // ⚠️ `crms_rate_id` and `crms_linked_replacement_rate_id` contain "rate" and
  // are record IDs. They are integers, correctly, and are excluded by name here
  // — which is the honest cost of a name-based rule and the reason arm 4 is
  // structural instead.
  const misdeclared: string[] = [];
  for (const [alias, config] of Object.entries(typesenseSchemas)) {
    for (const field of config.schema.fields) {
      const last = field.name.split(".").at(-1) ?? "";
      const isRate = (last === "rate" || last.endsWith("_rate") || last.endsWith("_cost")) &&
        !last.endsWith("_rate_id") && !last.endsWith("_id");
      if (!isRate) continue;
      if (INT_TYPES.has(field.type)) misdeclared.push(`${alias}:${field.name} (${field.type})`);
    }
  }

  assertEquals(
    misdeclared.sort(),
    [],
    "A rate carries 4 decimal places to match Xero's DiscountRate and is not " +
      "money and not a count. Declaring one as an integer coarsens every value " +
      "it holds:\n" + misdeclared.join("\n"),
  );
});

// ── Fail-closed companions for the two integer arms ─────────────────

Deno.test("typesense integer parity companion: the predicate reads BOTH Zod 4 spellings", () => {
  // `z.int()` puts the format on the def; `z.number().int()` puts it in a
  // `checks[]` entry and leaves `def.format` undefined. Both spellings are live
  // in `src/schemas/`, so reading only the first lands the arm RED on correct
  // fields — and a red arm on correct fields acquires an allowlist, which is
  // what the arm exists to replace.
  assertEquals(isIntegerSafeLeaf(z.int()), true, "z.int()");
  assertEquals(isIntegerSafeLeaf(z.number().int()), true, "z.number().int()");
  assertEquals(isIntegerSafeLeaf(z.int32()), true, "z.int32()");
  assertEquals(isIntegerSafeLeaf(z.int().min(0)), true, "z.int().min(0)");

  // Negative control — the whole point is that these are distinguishable.
  assertEquals(isIntegerSafeLeaf(z.number()), false, "z.number()");
  assertEquals(isIntegerSafeLeaf(z.number().min(0)), false, "z.number().min(0)");
  assertEquals(isIntegerSafeLeaf(z.string()), false, "z.string()");
  assertEquals(isIntegerSafeLeaf(z.boolean()), false, "z.boolean()");

  // Integral in effect, not declared so. `multipleOf` takes an argument nothing
  // constrains, and accepting it gives this predicate an opinion about
  // arithmetic rather than about a declaration.
  assertEquals(isIntegerSafeLeaf(z.number().multipleOf(1)), false, "z.number().multipleOf(1)");
});

Deno.test("typesense integer parity companion: a numeric literal is integer-safe, a fractional one is not", () => {
  // `COARevenueEnum` is a union of numeric literals, which `collectLeafPaths`
  // emits as one leaf per member. Four of the int declarations in these configs
  // are backed that way, and retyping them to `z.int()` to satisfy the arm would
  // DELETE the enum — narrowing the check into a worse schema.
  assertEquals(isIntegerSafeLeaf(z.literal(4000)), true);
  assertEquals(isIntegerSafeLeaf(z.literal(1.5)), false);
  assertEquals(isIntegerSafeLeaf(z.literal("4000")), false);
  assertEquals(isIntegerSafeLeaf(z.literal([1, 2])), true);
  assertEquals(isIntegerSafeLeaf(z.literal([1, 2.5])), false);
});

Deno.test("typesense integer parity companion: FirestoreTimestamp is exempt by META, not by name", () => {
  // The exemption has to survive a `.meta()` clone, because annotating a
  // timestamp with a display label produces a different instance of the same
  // type — and `organizations:activity_at` / `out-of-service:canceled_at` are
  // timestamps whose names a `*_fs` suffix rule would miss entirely.
  assertEquals(isIntegerSafeLeaf(FirestoreTimestamp), false, "not a number, correctly");
  const annotated = FirestoreTimestamp.meta({ column: true, label: "Created" });
  assertEquals(
    (getNodeMeta(annotated) ?? {})[FIRESTORE_TIMESTAMP_META],
    true,
    "the marker must survive .meta() — otherwise 73 declarations go red",
  );
});

Deno.test("typesense integer parity companion: ALL leaves must be safe, not ANY", () => {
  // The `Tag.count` shape, reconstructed: a union of a record and a number.
  // Tightening only the number arm is the natural "make it green" move, and
  // under an ANY rule it goes green while the record arm still admits a map.
  const twoArmed = z.strictObject({
    count: z.union([z.record(z.string(), z.custom<unknown>()), z.number()]),
  });
  const halfFixed = z.strictObject({
    count: z.union([z.record(z.string(), z.custom<unknown>()), z.int()]),
  });
  const field: TypesenseField[] = [{ name: "count", type: "int32" }];

  assertEquals(fractionalRiskFields(twoArmed, field), ["count"], "both arms unsafe");
  assertEquals(
    fractionalRiskFields(halfFixed, field),
    ["count"],
    "ONE arm tightened is not a fix — under ANY this would report clean, which " +
      "is exactly how the Tag.count record arm would have survived",
  );
  assertEquals(
    fractionalRiskFields(z.strictObject({ count: z.int() }), field),
    [],
    "and a genuinely fixed schema must report nothing, or the arm reports everything",
  );
});

Deno.test("typesense integer parity companion: the arm reports a real schema loosened back", () => {
  // The mutation companion. Loosening a field on the REAL `InvoiceSchema` must
  // be reported — an arm built on a resolver that has drifted into agreeing with
  // everything passes forever, and an empty failure list is what both look like.
  //
  // `.safeExtend`, not `.extend`: Zod 4 refuses `.extend` on a refined object,
  // and `InvoiceSchema` carries the settlement-identity refine.
  if (!(InvoiceSchema instanceof z.ZodObject)) throw new Error("InvoiceSchema is no longer an object schema");
  const loosened = InvoiceSchema.safeExtend({ number: z.number() });

  const invoiceFields = typesenseSchemas.invoices.schema.fields;
  assertEquals(
    fractionalRiskFields(loosened, invoiceFields).includes("number"),
    true,
    "putting `number: z.number()` back on the real InvoiceSchema was NOT reported — " +
      "the arm has stopped being able to fail",
  );
  assertEquals(
    fractionalRiskFields(storageFor("invoices"), invoiceFields).includes("number"),
    false,
    "…and the unmodified schema must not be reported, or the above proves nothing",
  );
});

Deno.test("typesense integer parity companion: the inverse arm reports an integer-declared rate", () => {
  const misdeclared: TypesenseField[] = [
    { name: "discount.rate", type: "int32" },
    { name: "cost.unit_cost", type: "int64" },
  ];
  for (const field of misdeclared) {
    const last = field.name.split(".").at(-1)!;
    const isRate = (last === "rate" || last.endsWith("_rate") || last.endsWith("_cost")) &&
      !last.endsWith("_rate_id") && !last.endsWith("_id");
    assertEquals(isRate && INT_TYPES.has(field.type), true, `${field.name} must be reported`);
  }
  // …and the two record ids that contain "rate" must NOT be.
  for (const name of ["crms_rate_id", "crms_linked_replacement_rate_id"]) {
    const last = name.split(".").at(-1)!;
    const isRate = (last === "rate" || last.endsWith("_rate") || last.endsWith("_cost")) &&
      !last.endsWith("_rate_id") && !last.endsWith("_id");
    assertEquals(isRate, false, `${name} is a record id, not a rate`);
  }
});

Deno.test("typesense integer parity: the census, so an inert walker cannot report success", () => {
  // A correct predicate and a resolver that reaches nothing produce the SAME
  // empty failure list. This counts what each branch actually saw. The numbers
  // are a floor plus an exact split, not a pin on a remembered total: a new
  // collection or a new field should not fail this, but a walk that collapses
  // to zero must.
  let intDeclared = 0, timestampBacked = 0, indexDerived = 0, schemaBacked = 0;
  let floatDeclared = 0;

  for (const [alias, config] of Object.entries(typesenseSchemas)) {
    const storage = storageFor(alias);
    for (const field of config.schema.fields) {
      if (FLOAT_TYPES.has(field.type)) floatDeclared += 1;
      if (!INT_TYPES.has(field.type)) continue;
      intDeclared += 1;
      const leaves = leavesFor(storage, field.name);
      if (leaves.length === 0) indexDerived += 1;
      else if (leaves.every(isTimestampBacked)) timestampBacked += 1;
      else schemaBacked += 1;
    }
  }

  assertEquals(
    intDeclared,
    timestampBacked + indexDerived + schemaBacked,
    "every int declaration must land in exactly one bucket",
  );
  // The floor. `>= `, not `===`: growth is expected, collapse is the failure.
  // Lowered 190 → 180 on 2026-09-17: charge-windows step 5 deleted 15 int
  // declarations (the `charge_*_fs` / `days_charged` mirrors) from four indexes.
  assertEquals(intDeclared >= 180, true, `only ${intDeclared} int declarations seen — the walk went inert`);
  // Lowered 70 → 63 with the int floor above: 7 of those 15 were timestamp-backed.
  assertEquals(
    timestampBacked >= 63,
    true,
    `only ${timestampBacked} timestamp-backed — the meta exemption stopped matching, ` +
      `which would make the arm above red on 66 correct fields`,
  );
  assertEquals(
    schemaBacked >= 100,
    true,
    `only ${schemaBacked} schema-backed leaves reached — the resolver is not crossing ` +
      `arrays or unions, and the arm above is checking almost nothing`,
  );
  assertEquals(
    indexDerived > 0 && indexDerived < 30,
    true,
    `${indexDerived} index-derived declarations — the resolvability arm owns these, and a jump means ` +
      `the resolver stopped resolving`,
  );
  assertEquals(floatDeclared > 0, true, "no float declarations seen at all");
});


// ── document parity: the THIRD declaration ──────────────────────────
//
// ⭐ **This file's other arms all compare CONFIG ↔ STORAGE SCHEMA. Nothing
// compared either against `typesense/documents.ts`, and that is a third
// declaration of the same fact.** The consequence was core#57: the cents
// migration renamed money fields to `_cents`, the storage schema and the config
// both moved, and the hand-written document types did not — so manager read
// `.amount`, type-checked, and got `undefined` forever.
//
// ⚠️ **The reason it survived is worth keeping.** The rename made every NAMED
// reader a compile error exactly as designed, and this file has no reader inside
// the package:
//
//     $ grep -rln "typesense/documents" tests/ src/     # (nothing)
//
// It is consumed only downstream, so `core` never type-checked it against
// anything. Its population of in-package readers was zero, and a population of
// zero is why nothing objected.
//
// ⚠️ **A full type-level derive was considered and REJECTED on a measurement.**
// Deriving `XDocument` from its config would need `as const` on a published
// export — but the configs are annotated `: TypesenseCollectionConfig` precisely
// because JSR's `no-slow-types` requires it, which erases every literal field
// name to `string`. That is the same wall that disqualified a path type for the
// propagation catalog's `fields[]`. Deriving from the STORAGE schema instead is
// only half available: the `_str` mirrors, `_fs` timestamps and computed rollups
// have no storage counterpart by design. So the CHECK is derived even though the
// type cannot be.

/**
 * Typesense's own document id — never a declared config field, since the indexer
 * sets it from the doc's uid. One named exemption rather than a set: a second
 * entry here would mean the mapping is wrong, not that a second such field exists.
 */
const TYPESENSE_DOC_ID = "id";

/**
 * Drop comments before scraping property names out of an interface body.
 *
 * 🔴 **Both parity arms read SOURCE TEXT, so a docblock is indistinguishable
 * from a declaration to `/(\w+)\??:/`** — and this was not hypothetical. Adding
 * the sentence ``see `DERIVED_FIELDS["fulfillments:destinations.pick_bucket"]``` to
 * `FulfillmentDocument` took the forward arm RED on a property called
 * `fulfillments` that does not exist, because `fulfillments:` matched.
 *
 * ⚠️ **The two arms fail in OPPOSITE directions on this, which is why it is
 * fixed at the source rather than by wording around it.** A phantom property
 * makes the forward arm report a field nothing declares — loud, and merely
 * annoying. It makes the REVERSE arm report that a config field is reachable
 * when nothing declares it — silent, and exactly the class that arm exists to
 * catch. A guard that a comment can satisfy is not a guard.
 */
const stripComments = blankComments;

/** `OutOfServiceDocument` → `out-of-service`, `UserDocument` → `users`, … */
function aliasCandidatesFor(interfaceName: string): string[] {
  const base = interfaceName
    .replace(/Document$/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase();
  return [base, `${base}s`, base.replace(/y$/, "ies")];
}

Deno.test("typesense document parity: every hand-written document field is a declared config field", async () => {
  const source = await Deno.readTextFile(
    new URL("../src/schemas/typesense/documents.ts", import.meta.url),
  );
  const blocks = [...source.matchAll(/export interface (\w+Document)\b([\s\S]*?)\n}\n/g)];

  // Vacuity guards FIRST. If the block regex or the property regex stops
  // matching, every assertion below passes over an empty set and this arm reads
  // green while checking nothing — which is the exact defect it exists to catch.
  assertEquals(
    blocks.length >= 22,
    true,
    `only ${blocks.length} document interfaces matched — the block regex stopped reaching them`,
  );

  const offenders: string[] = [];
  const unmapped: string[] = [];
  let checkedProps = 0;

  for (const [, interfaceName, body] of blocks) {
    const alias = aliasCandidatesFor(interfaceName).find((a) => a in typesenseSchemas);
    if (!alias) {
      unmapped.push(`${interfaceName} → tried ${aliasCandidatesFor(interfaceName).join(", ")}`);
      continue;
    }
    const legalLeaves = new Set<string>();
    for (const field of configOf(alias).schema.fields) {
      for (const segment of field.name.split(".")) legalLeaves.add(segment);
    }
    // Property names anywhere in the interface, INCLUDING inside inline nested
    // object and array literals — `taxes?: Array<{ amount_cents?: number }>` has
    // to yield `amount_cents`, because that is where core#57's drift lived.
    // Comments first — see {@link stripComments}; a docblock naming `alias:field`
    // otherwise reads as a property declaration.
    for (const prop of new Set([...stripComments(body).matchAll(/([A-Za-z_]\w*)\??:/g)].map((m) => m[1]))) {
      if (prop === TYPESENSE_DOC_ID) continue;
      checkedProps++;
      if (!legalLeaves.has(prop)) offenders.push(`${interfaceName}.${prop} (config: ${alias})`);
    }
  }

  // An interface nothing maps to is NOT benign — it is this arm silently
  // skipping the interface most likely to have drifted.
  assertEquals(unmapped, [], `document interfaces with no matching config:\n  ${unmapped.join("\n  ")}`);
  assertEquals(
    checkedProps > 400,
    true,
    `only ${checkedProps} properties checked — the property regex stopped reaching them`,
  );
  assertEquals(
    offenders,
    [],
    `Hand-written document fields that no config declares — a consumer reads these and gets undefined:\n  ` +
      offenders.join("\n  "),
  );
});

Deno.test("typesense document parity companion: the arm reports a field the config does not declare", () => {
  // Proves the check can fire on core#57's exact drift. Every money field on the
  // orders config is `amount_cents`, so the un-suffixed form must be absent —
  // if it ever becomes legal, the arm above stops being able to see that class.
  const legalLeaves = new Set<string>();
  for (const field of typesenseSchemas.orders.schema.fields) {
    for (const segment of field.name.split(".")) legalLeaves.add(segment);
  }
  assertEquals(legalLeaves.has("amount_cents"), true, "orders should declare amount_cents");
  assertEquals(
    legalLeaves.has("amount"),
    false,
    "orders must NOT declare a bare `amount` — if it does, core#57's drift is undetectable",
  );
});

// ── document parity, THE OTHER WAY: config → documents (core#73) ────
//
// ⭐ **The arm above runs one way only, and the reverse is where `organizations`
// v12 actually drifted.** It asks *"is every hand-written field declared?"*, so
// a field the config declares that NO document type carries is invisible to it
// by construction. Two landed together in `beta.283` (`a6e5825`) and neither was
// caught: `level` — the field the whole `filter_by: level:=…` surface exists for
// — was declared in the config and absent from `OrganizationDocument`, so it was
// unreachable from any typed consumer without a cast at the call site.
//
// ⚠️ **A naive reverse check is noise, which is presumably why it was not
// written.** Measured while building this: comparing config names against the
// interface BODY alone reports **146** offenders, almost all of them false —
// `billing_address.full` looks missing because `billing_address` is typed as
// `TypesenseAddressFields` and the properties live in that alias, not inline.
// {@link documentPropsOf} resolving referenced interfaces transitively is what
// takes it to a real residue.
//
// 🔴 **Checking EVERY segment, not just the leaf, is what makes it more than a
// restatement.** The forward arm flattens both sides to bare segments — which is
// lossy in a way that bites harder in this direction, because a leaf name can be
// satisfied by a completely unrelated top-level property. `organizations` declares
// `path.uid` and `path.name`; against a leaf-only check both PASS, on the strength
// of `OrganizationDocument.uid` and `.name`, while `path` itself is undeclared.
// Requiring every segment found all three.
//
// What it found on its first run, all of it live and none of it introduced here:
// `ProductDocument.images` typed `string[]` against a config declaring
// `object[]` (core#57's exact drift, one level off for every consumer);
// `FulfillmentDocument` missing `has_conflicts`, its per-destination `dates`
// envelope and `pick_bucket`; and `InvoiceDocument` missing its whole
// `destinations` block. All repaired in the same commit — a guard whose first
// act is to bless the drift it found is not a guard.
//
// ⚠️ **This is the SECOND of three arms, not the last.** api-cloudrun holds the
// third — a config field declared non-optional over a nullable storage leaf,
// which is what made all 30 minted ancestors fail to index on `billing_address`.
// config↔storage, documents→config and config→documents close the class between
// them; none subsumes another.

/**
 * Config fields deliberately absent from their document type, with the reason.
 *
 * ⚠️ **Keyed on the EXACT dotted field name, never on a prefix.** A prefix entry
 * would exempt a subtree nobody has looked at, which is the failure mode of an
 * exemption list — it is supposed to shrink coverage by exactly what was argued
 * for and no more. The vacuity guard below refuses an entry naming no real
 * config field, so a stale one is loud rather than a silent hole.
 */
const DOCUMENT_PARITY_EXEMPT: Record<string, string> = {
  // 🔴 **The index carries the tree; the document type deliberately does NOT
  // expose it**, and `OrganizationDocument.name`'s docblock is where that line is
  // written down: `name` is `composeOrgName(path)`, so *"a consumer never needs
  // `path`"*. The config declares `path`, `path.uid` and `path.name` for
  // `filter_by: path.uid:=<rootUid>` — "every descendant of X" — which is a
  // FILTER surface, not a read surface.
  //
  // ⚠️ Exempting it is not the same as saying the chain is reachable: the config
  // declares no `path.derived`, so a hit could never re-compose the label anyway.
  // `api-cloudrun/.claude/skills/organization-tree/SKILL.md` records that as a
  // deliberate line reached after four independent consumers hit it. ⭐ The
  // top-level `derived` facet added in v15 (api-cloudrun#791) is what makes this
  // exemption stay correct rather than merely stand: the one question a consumer
  // needed the chain for is now answerable without it.
  "organizations:path": "the tree is a FILTER surface — a consumer reads the composed `name` (api-cloudrun#709)",
  "organizations:path.uid": "filter-only: `path.uid:=<rootUid>` answers 'every descendant of X'",
  "organizations:path.name": "filter-only, and never a label — `composeOrgName` owns that",
};

/**
 * Every property name reachable from a document interface, following references
 * to other interfaces declared in the same file.
 *
 * ⚠️ **The transitive step is what makes this arm usable rather than noise.**
 * `billing_address?: TypesenseAddressFields` puts `full`, `city`, `postcode` and
 * the rest one alias away; without following it, every address, actor-ref and
 * shared sub-shape in the file reads as undeclared.
 */
function documentPropsOf(
  name: string,
  all: Map<string, { body: string; props: Set<string> }>,
  seen: Set<string> = new Set(),
): Set<string> {
  if (seen.has(name)) return new Set();
  seen.add(name);
  const entry = all.get(name);
  if (!entry) return new Set();
  const out = new Set(entry.props);
  for (const other of all.keys()) {
    if (other === name) continue;
    if (new RegExp(`\\b${other}\\b`).test(entry.body)) {
      for (const p of documentPropsOf(other, all, seen)) out.add(p);
    }
  }
  return out;
}

Deno.test("typesense document parity, reverse: every declared config field is reachable from a document type", async () => {
  const source = await Deno.readTextFile(
    new URL("../src/schemas/typesense/documents.ts", import.meta.url),
  );

  // EVERY exported interface, not just `*Document` — the shared aliases
  // (`TypesenseAddressFields`, `TypesenseActorRef`) are the resolution targets.
  const all = new Map<string, { body: string; props: Set<string> }>();
  for (const [, name, rawBody] of source.matchAll(/export interface (\w+)\b([\s\S]*?)\n}\n/g)) {
    // Comments stripped BEFORE the property scrape. In this direction a phantom
    // property is silent — it makes a config field look reachable when no type
    // declares it, which is precisely what this arm exists to find.
    const body = stripComments(rawBody);
    all.set(name, {
      body,
      props: new Set([...body.matchAll(/([A-Za-z_]\w*)\??:/g)].map((m) => m[1])),
    });
  }

  // Vacuity guards FIRST, for the reason the forward arm states: if either regex
  // stops matching, every assertion below passes over an empty set.
  assertEquals(
    all.size >= 22,
    true,
    `only ${all.size} exported interfaces matched — the block regex stopped reaching them`,
  );

  const offenders: string[] = [];
  const unmapped: string[] = [];
  let checkedFields = 0;
  const exemptionsUsed = new Set<string>();

  for (const interfaceName of all.keys()) {
    if (!interfaceName.endsWith("Document")) continue;
    const alias = aliasCandidatesFor(interfaceName).find((a) => a in typesenseSchemas);
    if (!alias) {
      unmapped.push(`${interfaceName} → tried ${aliasCandidatesFor(interfaceName).join(", ")}`);
      continue;
    }
    const props = documentPropsOf(interfaceName, all);
    const config = configOf(alias);
    const declared = new Map(config.schema.fields.map((f) => [f.name, f]));

    for (const field of config.schema.fields) {
      // `_str` mirrors are covered by a RULE, exactly as in `DERIVED_FIELDS`:
      // `addStringMirrors` produces one for every numeric field mechanically, so
      // requiring each in a hand-written type would be an entry per numeric field.
      if (isStringMirrorOf(field.name, declared)) continue;
      // `query_by_*` never reaches Typesense at all — `deleteQueryByFields`
      // strips it. It is a Firestore-only reverse index.
      if (isStrippedAtIndexTime(field.name)) continue;
      // ⚠️ **No `_fs` carve-out, deliberately.** They looked exempt-shaped, but
      // document types DO carry them (`FulfillmentDocument.dates.delivery_start_fs`),
      // so a blanket rule would have hidden six real `invoices` gaps behind two.
      const key = `${alias}:${field.name}`;
      if (key in DOCUMENT_PARITY_EXEMPT) {
        exemptionsUsed.add(key);
        continue;
      }
      checkedFields++;
      const missing = field.name.split(".").filter((segment) => !props.has(segment));
      if (missing.length > 0) {
        offenders.push(`${alias}:${field.name} → ${interfaceName} declares no ${missing.join(", ")}`);
      }
    }
  }

  assertEquals(unmapped, [], `document interfaces with no matching config:\n  ${unmapped.join("\n  ")}`);
  assertEquals(
    checkedFields > 400,
    true,
    `only ${checkedFields} config fields checked — the walk stopped reaching them`,
  );
  // An exemption naming no real config field is a hole that reads as a decision.
  const stale = Object.keys(DOCUMENT_PARITY_EXEMPT).filter((k) => !exemptionsUsed.has(k));
  assertEquals(
    stale,
    [],
    `DOCUMENT_PARITY_EXEMPT names config fields that no longer exist — delete them:\n  ${stale.join("\n  ")}`,
  );
  assertEquals(
    offenders,
    [],
    `Config fields no document type declares — a typed consumer cannot reach these at all:\n  ` +
      offenders.join("\n  "),
  );
});

Deno.test("typesense document parity, reverse: the companion — the arm can actually fire", () => {
  // Proves both halves of the mechanism on a fixture, because the arm above is
  // green by construction once the repairs land and a green check that cannot
  // fail is the thing this file exists to distrust.
  const all = new Map<string, { body: string; props: Set<string> }>([
    ["Shared", { body: "\n  full?: string;\n", props: new Set(["full"]) }],
    [
      "ThingDocument",
      { body: "\n  uid: string;\n  address?: Shared;\n", props: new Set(["uid", "address"]) },
    ],
  ]);
  const props = documentPropsOf("ThingDocument", all);

  // 1. the transitive step resolves a referenced alias …
  assertEquals(props.has("full"), true, "`Shared.full` must resolve through `address?: Shared`");
  // 2. … and does not invent anything
  assertEquals(props.has("city"), false);
  // 3. every-segment checking catches a parent that is absent even when the leaf
  //    name is satisfied by an unrelated property — `organizations:path.uid`'s
  //    exact shape, and the case a leaf-only check waves through.
  assertEquals("path.uid".split(".").filter((s) => !props.has(s)), ["path"]);
  assertEquals("address.full".split(".").filter((s) => !props.has(s)), []);
});

/**
 * Read `TypesenseDocumentMap`'s keys out of the source. The interface is a TYPE
 * and is erased at runtime, so there is nothing to enumerate at import time —
 * the same reason the parity arm above reads source text.
 */
function documentMapKeys(source: string): string[] {
  const block = source.match(/export interface TypesenseDocumentMap \{([\s\S]*?)\n\}/);
  if (!block) return [];
  return [...block[1].matchAll(/^\s*"?([a-z][\w-]*)"?:/gm)].map((m) => m[1]);
}

/**
 * core#60 — `TypesenseDocumentMap` covered 20 of the 22 declared aliases, and
 * the two missing ones were `cards` and `threads`.
 *
 * `cards` is the one that cost something: `enabled: true`, live, 1,097 prod
 * documents, and **unreachable from manager's typed search surface**, because
 * every typed consumer there is generic over `keyof TypesenseDocumentMap`.
 *
 * ⚠️ **Assert EVERY declared alias, not the live ones.** `enabled` defaults to on and
 * `bookings` is disabled *and* mapped, so this map is about TYPE REACHABILITY,
 * not liveness. Keying it on `enabled` would drop a type the moment someone
 * toggled a flag, which is a config change silently becoming a type change.
 */
Deno.test("every declared Typesense alias is reachable from TypesenseDocumentMap", async () => {
  const source = await Deno.readTextFile(
    new URL("../src/schemas/typesense/documents.ts", import.meta.url),
  );
  const mapped = documentMapKeys(source);

  // Vacuity guard first — an empty parse would make the comparison below pass
  // against an empty set. ⚠️ It deliberately asks only whether the parser
  // REACHED the block, not whether the map is complete: a count-based guard set
  // to the current size overlaps the equality assertion, and then a genuinely
  // missing alias trips the vacuity message ("the regex stopped reaching them")
  // instead of the one that names it. Measured — removing `cards` reported 21
  // keys and blamed the regex. Completeness is the next assertion's job, and it
  // prints the diff.
  assertEquals(
    mapped.length > 0,
    true,
    "no TypesenseDocumentMap keys parsed at all — the regex stopped reaching the block",
  );

  const declared = Object.keys(typesenseSchemas).sort();
  assertEquals(
    [...mapped].sort(),
    declared,
    "TypesenseDocumentMap must name exactly the declared alias set — " +
      "a config with no map entry is invisible to every typed search consumer",
  );
});

Deno.test("document-map companion: the parser finds real keys, and reports a missing one", () => {
  // Fail-closed. The arm above can only bite if `documentMapKeys` actually
  // parses — and a parser that silently returns [] is indistinguishable from a
  // map that happens to be complete.
  const complete = `export interface TypesenseDocumentMap {\n  bookings: BookingDocument;\n  "chart-of-accounts": ChartOfAccountsDocument;\n  cards: CardDocument;\n}`;
  assertEquals(documentMapKeys(complete), ["bookings", "chart-of-accounts", "cards"]);

  // The core#60 shape itself: a declared alias with no map entry.
  const missingCards = `export interface TypesenseDocumentMap {\n  bookings: BookingDocument;\n}`;
  assertEquals(documentMapKeys(missingCards).includes("cards"), false);

  // And a parse that stops reaching the block returns empty rather than lying.
  assertEquals(documentMapKeys("export interface SomethingElse {\n  a: B;\n}"), []);
});

// ── A non-optional declaration must be backed by a non-nullable leaf ────────
//
// 🔴 **Typesense answers `HTTP 400 — Field <x> has an incorrect type` for a
// `null` in a field the config declared required**, and the sync for that
// document fails permanently. It looks like nothing until a document without
// the value arrives.
//
// `organizations.billing_address` carried exactly this for the whole life of
// the collection: `Organization.billing_address` is `Address.nullable()`, the
// config said the object was required, and it never bit because all 292 real
// customer records happened to have an address. The org tree's 30 MINTED
// ancestors — a root has no billing address by construction — were the first
// documents to exercise it, and all 30 failed to index while every real
// organization synced fine.
//
// ⚠️ **That is a present-tense claim about the CORPUS standing in for a claim
// about the SCHEMA**, which is Ratchet H's lesson in `api-cloudrun/CLAUDE.md`,
// and it was reachable through the API the whole time: `CreateOrganizationInput`
// accepts a null `billing_address`.

/**
 * Declarations that are non-optional over an optional leaf and MUST stay that
 * way, with the reason.
 *
 * ⚠️ **TWO different reasons live here now, and they discharge differently.**
 *
 * The `count` pair are `default_sorting_field`s, and Typesense requires that
 * field to be non-optional — so making them honest is not available; the
 * collection would fail to create. Each is therefore a live hazard, not a
 * blessed pattern: the first tag written without a `count` fails to index. The
 * fix is to make `count` REQUIRED on the storage schema (it is maintained by an
 * incremental `± 1` in the products writer and is present on every row today),
 * not to widen this list.
 *
 * The three `organization.name` entries are the opposite — **not a hazard at
 * all**, because the indexed value is not read from the leaf. They are
 * TEMPORARY, and the arm below is what deletes them.
 */
const NON_OPTIONAL_OVER_OPTIONAL_LEAF: Record<string, string> = {
  "tags:count": "`count` is this collection's default_sorting_field, which Typesense requires to be non-optional",
  "tracking-categories:count": "declared int32 for sorting alongside tags; same shape, same constraint",

  // ⭐ **The three `organization.name` entries that sat here are GONE**, and
  // their removal was mechanical rather than remembered: `beta.307` deleted the
  // storage leaf, so they stopped resolving, stopped being offenders, and the
  // stale arm below went red until they were deleted. They now live in
  // `DERIVED_FIELDS` above, which is where a field composed at index time
  // belongs once nothing in storage backs it.
};

/**
 * Every `<alias>:<field>` that IS non-optional over a nullable/optional leaf,
 * before any exemption is applied — the raw finding both arms below read.
 */
async function nonOptionalOverOptionalLeaf(): Promise<{ keys: Map<string, string>; checked: number }> {
  const { typesenseSchemas } = await import("../src/schemas/typesense/mod.ts");
  const { schemas } = await import("../src/schemas/mod.ts");
  const { resolveZodField } = await import("../src/schemas/zod-walk.ts");

  const keys = new Map<string, string>();
  let checked = 0;
  for (const [alias, cfg] of Object.entries(typesenseSchemas)) {
    const doc: z.ZodType | undefined = schemas[cfg.firestoreCollection];
    if (!doc) continue;
    for (const f of cfg.schema.fields) {
      if (f.optional === true || f.name === "id") continue;
      const leaf = resolveZodField(doc, f.name, { unwrap: false });
      if (!leaf) continue; // a derived field — covered by DERIVED_FIELDS above
      checked++;
      // deno-lint-ignore no-explicit-any
      let n: any = leaf;
      const wrappers: string[] = [];
      while (n?._zod?.def) {
        wrappers.push(n._zod.def.type);
        n = n._zod.def.innerType;
      }
      if (!wrappers.some((w) => w === "nullable" || w === "optional")) continue;
      keys.set(`${alias}:${f.name}`, wrappers.join(" > "));
    }
  }
  return { keys, checked };
}

Deno.test("typesense coverage: a non-optional declaration is backed by a non-nullable leaf", async () => {
  const { keys, checked } = await nonOptionalOverOptionalLeaf();
  const offenders = [...keys]
    .filter(([key]) => !(key in NON_OPTIONAL_OVER_OPTIONAL_LEAF))
    .map(([key, wrappers]) => `${key}  (leaf is ${wrappers})`);

  // Non-vacuity: the walk must actually reach a meaningful number of
  // declarations, or a resolver change would make this pass over nothing.
  assert(checked > 100, `only ${checked} non-optional declarations resolved — the walk stopped reaching the configs`);

  assertEquals(
    offenders.sort(),
    [],
    "These Typesense fields are declared NON-OPTIONAL over a leaf the storage schema " +
      "allows to be null or absent. Typesense answers HTTP 400 for such a document and " +
      "its sync fails permanently — invisibly, until the first document without the " +
      "value arrives.\n\nFix by adding `optional: true` to the declaration, or by making " +
      "the storage field required.\n\n" + offenders.join("\n"),
  );
});

Deno.test("typesense coverage: no stale NON_OPTIONAL_OVER_OPTIONAL_LEAF entry", async () => {
  // ⭐ **The exemption list had no stale arm, and three TEMPORARY entries are
  // what made that a problem worth fixing rather than noting.** An exemption
  // whose reason has expired reads as a decision when it is a leftover — the
  // same rule `STORED_ORG_NAME_ALLOWED` (api-cloudrun) states by pairing every
  // entry with the condition that discharges it. Here the discharge is
  // mechanical: the moment `DocumentOrganizationSnapshot.name` is deleted, the
  // three `organization.name` keys stop resolving, stop being offenders, and
  // this arm goes red until they are removed from the map above.
  //
  // ⚠️ It is deliberately NOT "the entry names a field that still exists" — a
  // declaration turning `optional: true`, or a leaf becoming required, expires
  // the exemption just as completely, and neither is visible to a name check.
  const { keys, checked } = await nonOptionalOverOptionalLeaf();
  assert(checked > 100, `only ${checked} non-optional declarations resolved — the walk stopped reaching the configs`);

  const stale = Object.keys(NON_OPTIONAL_OVER_OPTIONAL_LEAF).filter((k) => !keys.has(k)).sort();
  assertEquals(
    stale,
    [],
    "These NON_OPTIONAL_OVER_OPTIONAL_LEAF entries no longer describe a field that " +
      "needs one — the declaration is optional now, or the storage leaf is required, " +
      "or the field no longer resolves at all (in which case it belongs in " +
      "DERIVED_FIELDS). Delete them.\n" + stale.join("\n"),
  );
});

Deno.test("non-optional-over-nullable companion: the arm catches a real over-claim", () => {
  // The exact shape that broke `organizations.billing_address`: a required
  // object declaration over a `.nullable()` leaf. Planted structurally so the
  // arm cannot pass by failing to walk.
  const nullableLeaf = z.strictObject({ a: z.string() }).nullable();
  // deno-lint-ignore no-explicit-any
  let n: any = nullableLeaf;
  const wrappers: string[] = [];
  while (n?._zod?.def) {
    wrappers.push(n._zod.def.type);
    n = n._zod.def.innerType;
  }
  assert(wrappers.includes("nullable"), `the wrapper walk missed a .nullable(): got [${wrappers.join(", ")}]`);

  // …and a plain required leaf is NOT flagged.
  // deno-lint-ignore no-explicit-any
  let m: any = z.string();
  const plain: string[] = [];
  while (m?._zod?.def) {
    plain.push(m._zod.def.type);
    m = m._zod.def.innerType;
  }
  assertEquals(plain.some((w) => w === "nullable" || w === "optional"), false);
});

// ── `money: true` on an array type — the flag that decides nothing ────

/**
 * `TypesenseField.money` decides ONE thing: whether the `_str` search mirror is
 * rendered as currency or stringified raw. api-cloudrun's `addStringMirrors`
 * builds its candidate set from **scalar** numeric types only — deliberately,
 * because mirroring an array would join it into `"1,2"` and index a string no
 * operator will ever type.
 *
 * So on an array-typed field the flag is **inert**: no `_str` twin is ever
 * produced, and nothing the flag could decide gets decided. Nothing is broken.
 * What is missing is the repo's own rule that **a declaration needs a population
 * assertion beside it** — 17 fields currently read as carefully curated and are
 * decorative (core#72).
 *
 * ⚠️ **This is a catalogue, not a licence.** The alternative fix — refusing
 * `money: true` on an array type outright, so the class is unrepresentable — is
 * strictly better and is deliberately NOT taken here: it edits 17 declarations
 * and narrows a published type, which is a `@cfs/core` publish. Cataloguing
 * first turns a standing 17-instance fact into an assertion at zero release
 * cost; the narrowing can then land in a wave that is already publishing.
 *
 * ⚠️ **The one thing that must NOT be done is widening `addStringMirrors`.**
 * See the `money` docstring in `typesense/types.ts` for why a joined array
 * mirror is worse than no mirror.
 */
const INERT_MONEY_FLAGS: ReadonlyArray<[string, string, string]> = [
  ["orders", "totals.taxes.amount_cents", "per-tax rollup across the document's tax lines"],
  ["orders", "totals.transaction_fees.amount_cents", "per-fee rollup"],
  ["orders", "items.price.rates.amount_cents", "per-line-per-rate rollup"],
  ["orders", "items.price.subtotal_cents", "per-line rollup"],
  ["orders", "items.price.subtotal_discounted_cents", "per-line rollup"],
  ["orders", "items.price.total_cents", "per-line rollup"],
  ["orders", "items.price.discount.amount_cents", "per-line rollup"],
  ["orders", "items.price.taxes.amount_cents", "per-line-per-tax rollup"],
  ["orders", "items.price.replacement_cents", "per-line rollup"],
  ["products", "price.rates.amount_cents", "one open row per rate key (D4) — the catalogue price became an array"],
  ["products", "components.price.rates.amount_cents", "per-component-per-rate rollup"],
  ["products", "components.price.replacement_cents", "per-component rollup"],
  ["products", "component_of.price.rates.amount_cents", "per-parent-per-rate rollup"],
  ["products", "component_of.price.replacement_cents", "per-parent rollup"],
  ["webshop-products", "price.rates.amount_cents", "one open row per rate key (D4) — the catalogue price became an array"],
  ["webshop-products", "components.price.rates.amount_cents", "per-component-per-rate rollup"],
  ["webshop-products", "components.price.replacement_cents", "per-component rollup"],
  ["webshop-products", "component_of.price.rates.amount_cents", "per-parent-per-rate rollup"],
  ["webshop-products", "component_of.price.replacement_cents", "per-parent rollup"],
];

/** Every `money: true` declaration in the package, with its alias and type. */
function moneyFlaggedFields(): Array<{ alias: string; name: string; type: string }> {
  const out: Array<{ alias: string; name: string; type: string }> = [];
  for (const [alias, config] of Object.entries(typesenseSchemas)) {
    for (const f of config.schema.fields) {
      if (f.money === true) out.push({ alias, name: f.name, type: f.type });
    }
  }
  return out;
}

const isArrayType = (t: string) => t.endsWith("[]");

Deno.test("money flag — every array-typed `money: true` is catalogued as inert", () => {
  const flagged = moneyFlaggedFields();

  // Non-vacuity FIRST: a config walk that found nothing would make every arm
  // below pass over an empty set.
  assert(
    flagged.length >= 30,
    `only ${flagged.length} \`money: true\` declarations found — the config walk is inert`,
  );
  const scalars = flagged.filter((f) => !isArrayType(f.type));
  assert(scalars.length > 0, "no scalar `money: true` field found — the partition is degenerate");

  const catalogued = new Set(INERT_MONEY_FLAGS.map(([a, n]) => `${a}:${n}`));
  const arrays = flagged.filter((f) => isArrayType(f.type));

  const uncatalogued = arrays
    .filter((f) => !catalogued.has(`${f.alias}:${f.name}`))
    .map((f) => `  + ${f.alias}:${f.name} (${f.type})`)
    .sort();
  assertEquals(
    uncatalogued.join("\n"),
    "",
    "A new array-typed field declares `money: true`, where the flag decides " +
      "NOTHING — `addStringMirrors` only mirrors scalars, so no `_str` twin is " +
      "produced. Either drop the flag, or catalogue it in `INERT_MONEY_FLAGS` " +
      "with a reason. Do NOT widen `addStringMirrors` (see `money` in " +
      "`typesense/types.ts`):\n" + uncatalogued.join("\n"),
  );

  const declaredArrays = new Set(arrays.map((f) => `${f.alias}:${f.name}`));
  const stale = INERT_MONEY_FLAGS
    .map(([a, n]) => `${a}:${n}`)
    .filter((k) => !declaredArrays.has(k))
    .map((k) => `  + ${k}`)
    .sort();
  assertEquals(
    stale.join("\n"),
    "",
    "Catalogued as an inert array money flag, but the field is no longer " +
      "array-typed or no longer carries `money: true`. Delete the entry — a " +
      "stale exemption suppresses nothing and reads as a live decision:\n" + stale.join("\n"),
  );
});

Deno.test("money flag — the inert ones really have no `_str` twin, and the live ones do", () => {
  const strNames = new Map<string, Set<string>>();
  for (const [alias, config] of Object.entries(typesenseSchemas)) {
    strNames.set(alias, new Set((config.schema.fields).map((f) => f.name)));
  }

  // 🔴 THE value assertion. Without it this is a location ratchet that proves
  // only that someone counted. `_str` mirrors ARE declared in core (65 of them),
  // so "the flag decided nothing" is checkable right here rather than being a
  // claim about a file in another repo.
  const unexpectedTwin = INERT_MONEY_FLAGS
    .filter(([alias, name]) => strNames.get(alias)?.has(`${name}_str`))
    .map(([alias, name]) => `  + ${alias}:${name}_str`)
    .sort();
  assertEquals(
    unexpectedTwin.join("\n"),
    "",
    "An `_str` twin now exists for a field catalogued as INERT, so the flag is " +
      "no longer decorative and the catalogue is wrong. Re-adjudicate it — and " +
      "check the mirror is not a joined array, which is the failure this " +
      "catalogue exists to make visible:\n" + unexpectedTwin.join("\n"),
  );

  // Fail-closed companion: if NO money field anywhere had an `_str` twin, the
  // arm above would pass for the wrong reason — the mirror convention having
  // been abandoned rather than the flag being inert.
  const scalarsWithTwin = moneyFlaggedFields()
    .filter((f) => !isArrayType(f.type))
    .filter((f) => strNames.get(f.alias)?.has(`${f.name}_str`));
  assert(
    scalarsWithTwin.length > 0,
    "No scalar `money: true` field has an `_str` twin declared. Either the " +
      "mirror convention was dropped — in which case the flag is inert " +
      "EVERYWHERE and this whole catalogue is understated — or the twin naming " +
      "changed and the arm above is now vacuous.",
  );
});

// ── Row-scoped search: what a CUSTOMER's search may return ──────────────────

/** Every problem with one alias's customer allowlist; `[]` when it is sound. */
function customerAllowlistIssues(alias: string, allowlist: readonly string[]): string[] {
  const fields = new Map(configOf(alias).schema.fields.map((f) => [f.name, f]));
  const issues: string[] = [];
  for (const entry of allowlist) {
    const field = fields.get(entry);
    if (!field) {
      issues.push(`${alias}:${entry} is not a declared field`);
      continue;
    }
    // `include_fields` on a parent returns every child — a parent would leak
    // whatever staff-only field sits under it.
    if (field.type === "object" || field.type === "object[]") issues.push(`${alias}:${entry} is a parent object`);
    for (const hidden of CUSTOMER_HIDDEN_SEARCH_FIELDS) {
      if (entry === hidden || hidden.startsWith(`${entry}.`)) issues.push(`${alias}:${entry} is or contains ${hidden}`);
    }
  }
  return issues;
}

Deno.test("customer search: every allowlisted field is a declared LEAF of its alias, and none is or sits above a staff-only field", () => {
  assertEquals(Object.keys(CUSTOMER_SEARCH_FIELDS).sort(), [...ROW_SCOPED_ALIASES].sort());
  const issues = ROW_SCOPED_ALIASES.flatMap((alias) => customerAllowlistIssues(alias, CUSTOMER_SEARCH_FIELDS[alias]));
  assertEquals(issues, []);
});

Deno.test("customer search: the allowlist check bites — a parent, a staff-only field, the access field and an unknown field are each refused", () => {
  assertEquals(customerAllowlistIssues("invoices", ["created_by"]).length > 0, true, "a parent object");
  // An actor's name is no longer indexed, so it would be refused as undeclared
  // and prove nothing about the hidden list. This one is declared.
  assertEquals(
    customerAllowlistIssues("fulfillments", ["has_conflicts"]),
    ["fulfillments:has_conflicts is or contains has_conflicts"],
    "a staff-only field",
  );
  assertEquals(customerAllowlistIssues("orders", ["accessible_to"]).length > 0, true, "the access field");
  assertEquals(customerAllowlistIssues("orders", ["destinations"]).length > 0, true, "a parent of alternate_names");
  assertEquals(customerAllowlistIssues("orders", ["no_such_field"]).length > 0, true, "an undeclared field");
  assertEquals(customerAllowlistIssues("orders", ["number"]), [], "a plain leaf passes");
});

Deno.test("row-scoped search: every row-scoped alias declares a required, unreturned accessible_to string[]", () => {
  for (const alias of ROW_SCOPED_ALIASES) {
    const field = typesenseSchemas[alias].schema.fields.find((f) => f.name === "accessible_to");
    assert(field, `${alias} declares accessible_to`);
    assertEquals(field.type, "string[]");
    assertEquals(field.optional ?? false, false, `${alias}: required — [] means hidden, absent is never written`);
    assertEquals(CUSTOMER_SEARCH_FIELDS[alias].includes("accessible_to"), false);
  }
  assertEquals(
    [...ROW_SCOPED_SEARCH_PERMISSIONS].sort(),
    ROW_SCOPED_ALIASES.map((a) => SEARCH_PERMISSION_BY_ALIAS[a]).sort(),
  );
});
