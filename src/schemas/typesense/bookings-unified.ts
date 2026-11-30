import type { BookingLadderType } from "../transaction.ts";
import { CUSTODY_LADDERS, CUSTODY_STAGES } from "../custody-ladders.ts";
import { bookings } from "./bookings.ts";
import { bookingsInbound } from "./bookings-inbound.ts";
import type { TypesenseCollectionConfig, TypesenseField } from "./types.ts";

/**
 * The live config each ladder's bookings are indexed under today. The merged
 * index is read off these, so a field either live config gains reaches it.
 */
export const BOOKINGS_UNIFIED_SOURCES: readonly { ladder: BookingLadderType; config: TypesenseCollectionConfig }[] = [
  { ladder: "outbound", config: bookings },
  { ladder: "inbound", config: bookingsInbound },
];

const BREAKDOWN_PREFIX = "breakdown.";

/**
 * The merged fields, derived (custody-unification rulings 233, 239/290):
 *
 * - every non-breakdown field of either live config, declared as it is there.
 *   A field only one ladder's config declares is `optional` (an inbound booking
 *   has no `organization` or `uid_order`; an outbound one, today, no `source`).
 *   A field both declare must be declared identically apart from `optional`;
 *   it is optional if either says so;
 * - `breakdown.<stage>` for every stage of the stage vocabulary, sortable ints.
 *   A stage is required only when some ladder maps a key to it and every
 *   ladder that does declares that key required: `held` (outbound `out`,
 *   inbound `stocked`) is required, `cleaning` (outbound only, optional today)
 *   is not, and a stage no key reaches yet is optional;
 * - `ladder`, a string facet — the field every scoped key filters on.
 */
function unifiedFields(): TypesenseField[] {
  const byName = new Map<string, TypesenseField>();
  const seenIn = new Map<string, number>();
  for (const { config } of BOOKINGS_UNIFIED_SOURCES) {
    for (const f of config.schema.fields) {
      if (f.name.startsWith(BREAKDOWN_PREFIX)) continue;
      seenIn.set(f.name, (seenIn.get(f.name) ?? 0) + 1);
      const prev = byName.get(f.name);
      if (prev === undefined) {
        byName.set(f.name, { ...f });
        continue;
      }
      const { optional: a, ...restPrev } = prev;
      const { optional: b, ...restNext } = f;
      if (JSON.stringify(restPrev) !== JSON.stringify(restNext)) {
        throw new Error(`bookings-unified: the two ladders declare "${f.name}" differently; unify the live configs first`);
      }
      byName.set(f.name, { ...prev, optional: (a ?? false) || (b ?? false) || undefined });
    }
  }
  const fields: TypesenseField[] = [];
  for (const f of byName.values()) {
    const both = seenIn.get(f.name) === BOOKINGS_UNIFIED_SOURCES.length;
    const { optional, ...rest } = f;
    fields.push(both && !optional ? rest : { ...rest, optional: true });
  }

  // Which stages some ladder's live key reaches, and whether every such key is required.
  const reached = new Map<string, boolean>();
  for (const { ladder, config } of BOOKINGS_UNIFIED_SOURCES) {
    const live = new Map(
      config.schema.fields.filter((f) => f.name.startsWith(BREAKDOWN_PREFIX)).map((f) => [f.name.slice(BREAKDOWN_PREFIX.length), f]),
    );
    for (const map of Object.values(CUSTODY_LADDERS[ladder].key_map)) {
      for (const [key, stage] of Object.entries(map as Readonly<Record<string, string>>)) {
        const f = live.get(key);
        if (f === undefined) throw new Error(`bookings-unified: ${ladder} key "${key}" has no breakdown field in "${config.alias}"`);
        reached.set(stage, (reached.get(stage) ?? true) && !(f.optional ?? false));
      }
    }
  }
  const at = fields.findIndex((f) => f.name === "breakdown");
  const breakdown: TypesenseField[] = CUSTODY_STAGES.map((stage) => ({
    name: `${BREAKDOWN_PREFIX}${stage}`,
    type: "int32",
    sort: true,
    index: true,
    facet: false,
    ...(reached.get(stage) === true ? {} : { optional: true }),
  }));
  fields.splice(at + 1, 0, ...breakdown);
  const ladderField: TypesenseField = { name: "ladder", type: "string", facet: true };
  fields.splice(fields.findIndex((f) => f.name === "type") + 1, 0, ladderField);
  return fields;
}

const VERSION = 6;

/**
 * **The ONE bookings index, both ladders** (custody-unification rulings 233,
 * 239 as revised by 290). Built in W1 beside the live `bookings` and
 * `bookings-inbound` configs and deliberately NOT in `typesenseSchemas`: the
 * api's sync rolls only registered configs, and the stored bookings carry no
 * `ladder` and no stage-vocabulary keys until the W2 cutover, whose stage 5.1
 * builds this collection and moves the `bookings` alias onto it. Then it
 * replaces `bookings`, and `bookings-inbound` retires.
 *
 * Who sees which rows is the scoped search key's embedded `filter_by` on
 * `ladder` ({@link BOOKINGS_LADDER_SEARCH_FILTERS} in `./mod.ts`), never a
 * second index.
 */
export const bookingsUnified: TypesenseCollectionConfig = {
  alias: "bookings",
  version: VERSION,
  firestoreCollection: "bookings",
  collectionName: `bookings_v${VERSION}`,
  enabled: true,
  schema: {
    name: `bookings_v${VERSION}`,
    enable_nested_fields: true,
    fields: unifiedFields(),
    default_sorting_field: "updated_at",
  },
  synonyms: [],
  // The larger of the two: an outbound checkout's ~135-booking burst (see `bookings`).
  pulseShards: Math.max(...BOOKINGS_UNIFIED_SOURCES.map((s) => s.config.pulseShards ?? 1)),
  displayDefaults: {
    columns: [
      "number",
      "name",
      "type",
      "status",
      "quantity",
      "breakdown.committed",
      "breakdown.staged",
      "breakdown.held",
      "dates.start_fs",
      "dates.end_fs",
    ],
    filters: { status: [] },
  },
};
