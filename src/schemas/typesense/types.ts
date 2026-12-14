/**
 * Type definitions for Typesense collection schemas.
 */
import { z } from "zod";
import type { CollectionName } from "../mod.ts";

const TYPESENSE_FIELD_TYPES = [
  "string", "string[]",
  "int32", "int32[]",
  "int64", "int64[]",
  "float", "float[]",
  "bool", "bool[]",
  "object", "object[]",
  "geopoint", "geopoint[]",
] as const;

/** Field type in a Typesense collection schema. */
export type TypesenseFieldType = typeof TYPESENSE_FIELD_TYPES[number];

/** Zod schema for TypesenseFieldType. */
export const TypesenseFieldTypeEnum: z.ZodType<TypesenseFieldType> =
  z.enum(TYPESENSE_FIELD_TYPES);

/** A single field definition in a Typesense collection schema. */
export interface TypesenseField {
  name: string;
  type: TypesenseFieldType;
  sort?: boolean;
  stem?: boolean;
  facet?: boolean;
  index?: boolean;
  optional?: boolean;
  /**
   * This numeric field carries **money as an integer count of cents**, so its
   * `_str` search mirror must be rendered rather than stringified.
   *
   * `addStringMirrors` writes `String(value)`, which is right for an identifier
   * and catastrophic for cents: a `$1,500.00` total is stored as the int64
   * `150000` and would mirror as `"150000"` — an operator searching `1500.00`
   * matches nothing, and typo tolerance offers unrelated numbers instead. Even
   * before the cents migration this was wrong in a subtler way: the float
   * `1500` mirrored as `"1500"`, the query `1500.00` tokenized to `1500` + `00`,
   * and the index handed back **$15,000 and $10,000** — measured against the
   * live index 2026-08-01.
   *
   * ⚠️ **The contract INVERTED with Phase 11 and this is the load-bearing
   * sentence.** The mirror renderer used to take dollars and format them;
   * `moneyMirrorString` now takes **cents** and formats them, with no
   * `toCents` step. A surviving dollars-taking copy of that expression renders
   * every money mirror 100× while the index imports perfectly cleanly and
   * nothing errors — which is why the expression was hoisted into exactly one
   * file (`api-cloudrun/src/lib/moneyMirrorString.ts` in api-cloudrun) and pinned there by
   * Ratchet G before this flag's meaning changed.
   *
   * A money mirror renders at 2dp, the precision money is denominated in.
   * **4dp would be worse, not merely redundant**: `"1500.0000"` tokenizes to
   * `1500` + `0000`, and matching `00` against `0000` costs two edits, exactly
   * the default `num_typos` boundary.
   *
   * **Not for rates.** `Discount.rate`, `TaxRef.rate`, `cost.unit_cost` and
   * `average_unit_cost` are `float` and sit right beside the `int64` amounts,
   * but a rate is not money — it holds 4dp to match Xero's `DiscountRate`, and
   * nobody searches for one. Marking a rate here would coarsen it in the mirror
   * and buy nothing; worse, a rate is NOT in cents, so the renderer would
   * divide it by 100.
   *
   * The numeric field still owns every facet, sort and range filter; the mirror
   * is purely a `query_by` text target and is always `facet: false, sort: false`
   * — faceting formatted text buckets by string, and range-filtering it compares
   * lexically.
   */
  money?: boolean;
  /**
   * This **facet** is also a free-text `query_by` target in the manager.
   *
   * The operator search rule (`getQueryByStringFields`, `schemas/mod.ts`)
   * excludes facets, because most of them are closed vocabularies — a status or
   * a type — and folding one into full-text search makes every row whose
   * status merely contains the query term match. Some facets are not
   * vocabularies but human text an operator types: a tag name, a category
   * name, a contact's name. Those were invisible to search — measured
   * 2026-10-12, prod `q=janitorial` over products found **0** of the 48
   * products the `tags.name` facet reports.
   *
   * Only legal on a `string` / `string[]` field that is also `facet: true`
   * (`tests/typesenseFieldCoverage.test.ts`): on a non-facet it is redundant,
   * on a non-string it means nothing.
   *
   * A QUERY-time annotation: it changes no indexed value, so `toHashSchema`
   * removes it and toggling it never forces a reindex. Contrast `money`.
   */
  text?: boolean;
}

/** Zod schema for TypesenseField. */
export const TypesenseFieldSchema: z.ZodType<TypesenseField> = z.strictObject({
  name: z.string(),
  type: TypesenseFieldTypeEnum,
  sort: z.boolean().optional(),
  stem: z.boolean().optional(),
  facet: z.boolean().optional(),
  index: z.boolean().optional(),
  optional: z.boolean().optional(),
  money: z.boolean().optional(),
  text: z.boolean().optional(),
});

/**
 * Field keys that are **CFS annotations, not Typesense field properties**, and
 * must be stripped before the schema reaches the collections API.
 *
 * `sort`, `stem`, `facet`, `index` and `optional` are all real Typesense
 * properties and pass through. `money` and `text` are not — `money` instructs
 * *our* `_str` mirror builder and `text` the manager's `query_by` rule, and
 * neither means anything to the search engine.
 *
 * ⚠️ **They split by whether they change what is INDEXED**, and that split is
 * what the reindex hash reads (`toHashSchema`):
 * - `money` changes every `_str` mirror's content → stays in the hash.
 * - `text` changes only which fields a caller searches → excluded from it.
 * A new key must be added to exactly one of the two lists.
 */
const CFS_INDEX_FIELD_KEYS = ["money"] as const;
const CFS_QUERY_FIELD_KEYS = ["text"] as const;
const CFS_ONLY_FIELD_KEYS = [...CFS_INDEX_FIELD_KEYS, ...CFS_QUERY_FIELD_KEYS] as const;

/**
 * Prefix marking a **Firestore reverse-index mirror** — a denormalized flat
 * array (`query_by_sources`, `query_by_components`, …) that exists purely so
 * Firestore can `array-contains` a value it cannot reach inside an object array.
 *
 * Typesense CAN query inside a nested array, so the mirror is redundant there
 * and is deleted from every document on the way to the index.
 */
export const QUERY_BY_PREFIX = "query_by_";

/**
 * Is this document key / declared field name removed before it reaches the
 * index?
 *
 * **This is the single source of truth for that rule**, imported by BOTH sides:
 * api-cloudrun's `deleteQueryByFields` (`lib/typesenseTranslate.ts`), which
 * performs the strip, and `tests/typesenseFieldCoverage.test.ts`, which fails
 * when a collection declares a field the strip would remove. A restated copy in
 * either place is a rule that can drift into blessing exactly the declarations
 * it exists to forbid — and it did: six `query_by_*` fields were declared across
 * five collections, four of them `facet: true`, and none ever held a value.
 *
 * **Top-level keys only, matching the strip.** `deleteQueryByFields` iterates
 * `Object.keys(doc)`, so a nested `sources.query_by_x` survives; a predicate
 * that tested the whole dotted name would be stricter than the code it stands
 * in for and would reject a legal declaration.
 */
export function isStrippedAtIndexTime(fieldName: string): boolean {
  return fieldName.split(".")[0].startsWith(QUERY_BY_PREFIX);
}

/**
 * The wire form of a collection schema — what actually gets POSTed to
 * `collections`.
 *
 * A CFS annotation left on a field would be sent to Typesense as if it were a
 * field property. Call this at the one place the create-collection body is
 * built; everywhere else wants the annotated schema.
 *
 * **Deliberately not used for the reindex schema hash** — that is
 * `toHashSchema`. The hash keeps `money`, so adding or removing a `money`
 * marker forces a reindex — which is exactly right, because the marker changes
 * what every `_str` mirror in that collection contains. A hash over the wire
 * form would call the change a no-op and leave a stale index that no
 * dollar-amount query could reach.
 */
export function toWireSchema(schema: TypesenseSchema): TypesenseSchema {
  return {
    ...schema,
    fields: schema.fields.map((field) => {
      const wire: Record<string, unknown> = { ...field };
      for (const key of CFS_ONLY_FIELD_KEYS) delete wire[key];
      return wire as unknown as TypesenseField;
    }),
  };
}

/**
 * The schema the reindex hash covers — the annotated schema minus the
 * QUERY-time annotations (`text`), which change no indexed value.
 *
 * Feed this, never `toWireSchema`, to api-cloudrun's `computeSchemaHash`
 * (`api-cloudrun/src/lib/typesenseReindexHash.ts`): the INDEX-time `money`
 * marker must stay in the hash (see `toWireSchema`), while toggling `text`
 * must not rebuild a collection whose documents it does not touch.
 *
 * Field key order is preserved and an absent key is not added, so for a schema
 * carrying no query-time key the result serializes byte-identically to the
 * input — which is what lets this land without reindexing anything.
 */
export function toHashSchema(schema: TypesenseSchema): TypesenseSchema {
  return {
    ...schema,
    fields: schema.fields.map((field) => {
      const hashed: Record<string, unknown> = { ...field };
      for (const key of CFS_QUERY_FIELD_KEYS) delete hashed[key];
      return hashed as unknown as TypesenseField;
    }),
  };
}

/** The schema portion passed to the Typesense collections API. */
export interface TypesenseSchema {
  name: string;
  enable_nested_fields?: boolean;
  token_separators?: string[];
  fields: TypesenseField[];
  default_sorting_field?: string;
}

/** Zod schema for TypesenseSchema. */
export const TypesenseSchemaSchema: z.ZodType<TypesenseSchema> = z.strictObject({
  name: z.string(),
  enable_nested_fields: z.boolean().optional(),
  token_separators: z.array(z.string()).optional(),
  fields: z.array(TypesenseFieldSchema),
  default_sorting_field: z.string().optional(),
});

/** A multi-way synonym where all terms are interchangeable. */
export interface TypesenseMultiWaySynonym {
  id: string;
  synonyms: string[];
}

/** A one-way synonym where a root term expands to alternatives. */
export interface TypesenseOneWaySynonym {
  id: string;
  root: string;
  synonyms: string[];
}

/** A synonym rule for a Typesense collection. */
export type TypesenseSynonym = TypesenseMultiWaySynonym | TypesenseOneWaySynonym;

/** Zod schema for TypesenseMultiWaySynonym. */
export const TypesenseMultiWaySynonymSchema: z.ZodType<TypesenseMultiWaySynonym> = z.strictObject({
  id: z.string(),
  synonyms: z.array(z.string()).min(2),
});

/** Zod schema for TypesenseOneWaySynonym. */
export const TypesenseOneWaySynonymSchema: z.ZodType<TypesenseOneWaySynonym> = z.strictObject({
  id: z.string(),
  root: z.string(),
  synonyms: z.array(z.string()).min(1),
});

/** Zod schema for TypesenseSynonym. */
export const TypesenseSynonymSchema: z.ZodType<TypesenseSynonym> = z.union([
  TypesenseOneWaySynonymSchema,
  TypesenseMultiWaySynonymSchema,
]);

/**
 * Describes how a client should enumerate the keys a groupBy axis produces.
 *
 * - `enum` — keys come from the Zod enum at `field` (e.g. card status).
 * - `collectionFeed` — keys come from a live Firestore collection (e.g. one
 *   section per list); `collection` names the source.
 * - `dateBucket` — keys are computed client-side from the row's date value;
 *   no separate per-key query.
 *
 * A single "None" / ungrouped axis is represented with `field: null` and no
 * `kind` — the axis lists which *groupings are available*, and "no grouping"
 * is always one of them.
 */
export interface GroupByAxis {
  /** Firestore field the per-key query filters on. `null` for the ungrouped axis. */
  field: string | null;
  /** User-facing label for the picker. */
  label: string;
  /** How the client should enumerate keys. Omitted for the ungrouped axis. */
  kind?: "enum" | "collectionFeed" | "dateBucket";
  /** Source Firestore collection when `kind === "collectionFeed"`. */
  collection?: string;
}

/** Zod schema for GroupByAxis. */
export const GroupByAxisSchema: z.ZodType<GroupByAxis> = z.strictObject({
  field: z.string().nullable(),
  label: z.string(),
  kind: z.enum(["enum", "collectionFeed", "dateBucket"]).optional(),
  collection: z.string().optional(),
});

/**
 * Display defaults for a Typesense collection in the UI.
 *
 * **`facet` and `group` used to sit here and were write-only.** Both were
 * carried into every saved prefs blob by manager's `buildTypesensePrefs` and
 * read back by nothing — measured 2026-08-09: `typesenseDisplayDefaults` is read
 * in three places, all for `columns` or `filters`.
 *
 * `facet: string[]` is easy to mistake for Typesense's own faceting. It is not:
 * that is {@linkcode TypesenseField.facet}, a per-field boolean on the index
 * schema, which is load-bearing. This was a list of field NAMES — the facet
 * analogue of `columns`, meaning "which filters does this collection open with".
 * The filter bar was built on a different mechanism (`getFilters()` derives what
 * is *offered* from `TypesenseField.facet` + a covering column; the sibling
 * `filters` key holds what is *active*), so it never acquired a reader.
 *
 * Because the object is strict and both keys were required, all 22 collections
 * had to declare them, 21 of them `facet: []` purely to satisfy the type — and
 * an entry inside a field nothing reads is unfalsifiable. `cards` named
 * `uid_list` there and carried a comment asserting the facet UI resolved it to a
 * list name; no such resolution existed anywhere (core#50).
 *
 * Deleted rather than left empty, so a future entry cannot be inert: with the
 * key gone every reference is a compile error. Re-adding either is ~2 lines the
 * day something actually renders it.
 */
export interface TypesenseDisplayDefaults {
  columns: string[];
  filters: Record<string, (string | boolean)[]>;
  /** Available groupBy axes the UI can offer for this collection. */
  groupBy?: GroupByAxis[];
}

/** Zod schema for TypesenseDisplayDefaults. */
export const TypesenseDisplayDefaultsSchema: z.ZodType<TypesenseDisplayDefaults> = z.strictObject({
  columns: z.array(z.string()),
  filters: z.record(z.string(), z.array(z.union([z.string(), z.boolean()]))),
  groupBy: z.array(GroupByAxisSchema).optional(),
});

/**
 * The shared synonym set holding every `name-synonyms` group (Tim ↔ Timothy).
 *
 * Its CONTENTS are data, edited in the manager and pushed by the API, so they are
 * in no config. A config names the set to use it.
 */
export const PERSON_NAMES_SYNONYM_SET = "person-names" as const;

/** A synonym set several collections use. */
export type SharedSynonymSet = "person-names";

/** Full collection config with alias, version, and Firestore mapping. */
export interface TypesenseCollectionConfig {
  alias: string;
  version: number;
  /**
   * The Firestore collection this index is built from — a {@link CollectionName},
   * not a bare string.
   *
   * Typed so a renamed or mistyped collection is a COMPILE error in the config
   * rather than an empty index nobody notices. That is the same defect class
   * `typesenseFieldCoverage` exists for: a declared field nothing populates is
   * byte-identical to an absent one in a search response, and a config pointed
   * at a collection that does not exist fails just as quietly.
   */
  firestoreCollection: CollectionName;
  collectionName: string;
  schema: TypesenseSchema;
  /** The collection's OWN rules, held in a set named for it. */
  synonyms: TypesenseSynonym[];
  /**
   * The shared sets this collection uses as well, by name.
   *
   * The LINK belongs in the reindex hash, so adding one takes effect. A set's
   * contents do not: editing a set applies at once, and must not rebuild every
   * index that uses it.
   */
  synonym_sets?: readonly SharedSynonymSet[];
  displayDefaults: TypesenseDisplayDefaults;
  /** Whether this collection is actively synced to Typesense. Defaults to true. */
  enabled?: boolean;
  /**
   * How many sync-pulse shards this collection writes to. Defaults to 1.
   *
   * The pulse is one Firestore write per synced document, so a collection whose
   * documents are committed in bulk concentrates writes on one key — a single
   * checkout commits ~135 bookings in one transaction. Sharding spreads those
   * writes; it does **not** reduce listener cost, which is one read per pulse
   * write per connected client, so the right number is the smallest one that
   * clears contention. See `typesense/pulse.ts`.
   */
  pulseShards?: number;
}

/** Zod schema for TypesenseCollectionConfig. */
export const TypesenseCollectionConfigSchema: z.ZodType<TypesenseCollectionConfig> = z.strictObject({
  alias: z.string(),
  version: z.number(),
  // `z.custom<CollectionName>` rather than `z.string()`, so the parsed shape
  // matches the interface above. The predicate stays loose (string-ness only)
  // deliberately: narrowing it at runtime would need `isCollectionName` as a
  // VALUE from `../mod.ts`, turning a type-only import cycle into a real one.
  // No regression — the field accepted any string before — and the check that
  // matters is the compile-time one on the 15 config literals.
  firestoreCollection: z.custom<CollectionName>((v) => typeof v === "string"),
  collectionName: z.string(),
  schema: TypesenseSchemaSchema,
  synonyms: z.array(TypesenseSynonymSchema),
  synonym_sets: z.array(z.enum([PERSON_NAMES_SYNONYM_SET])).readonly().optional(),
  displayDefaults: TypesenseDisplayDefaultsSchema,
  enabled: z.boolean().optional(),
  pulseShards: z.int().positive().optional(),
});

/**
 * Generate Typesense field definitions for a nested address object.
 *
 * Coordinates use the `geopoint` type with `[latitude, longitude]` order.
 * The API translates Firestore `{latitude, longitude}` objects into this format.
 */
export function typesenseAddressFields(
  prefix: string,
  opts: { array?: boolean; sortFull?: boolean; parentOptional?: boolean } = {},
): TypesenseField[] {
  const t = (base: string): TypesenseFieldType =>
    (opts.array ? `${base}[]` : base) as TypesenseFieldType;
  const parentOptional = opts.parentOptional ?? true;

  return [
    { name: prefix, type: t("object"), ...(parentOptional && { optional: true }) },
    { name: `${prefix}.full`, type: t("string"), stem: true, optional: true, ...(opts.sortFull && { sort: true }) },
    { name: `${prefix}.name`, type: t("string"), stem: true, optional: true },
    { name: `${prefix}.city`, type: t("string"), facet: true, optional: true },
    { name: `${prefix}.region`, type: t("string"), facet: true, optional: true },
    { name: `${prefix}.street`, type: t("string"), stem: true, optional: true },
    { name: `${prefix}.street2`, type: t("string"), stem: true, optional: true },
    { name: `${prefix}.postcode`, type: t("string"), optional: true },
    { name: `${prefix}.country_name`, type: t("string"), facet: true, optional: true },
    { name: `${prefix}.mapbox_id`, type: t("string"), index: false, optional: true },
    { name: `${prefix}.address_coordinates`, type: t("geopoint"), optional: true },
    { name: `${prefix}.user_coordinates`, type: t("geopoint"), optional: true },
  ];
}
