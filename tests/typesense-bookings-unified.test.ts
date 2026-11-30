/**
 * The one bookings index (custody-unification C9, rulings 233 and 239/290),
 * built in W1 beside the live configs and rolled at W2 stage 5.1.
 *
 * Its fields are DERIVED from the two live configs and the stage vocabulary,
 * so these tests pin what the derivation must produce against facts stated
 * elsewhere: the live configs, `CUSTODY_LADDERS`' key maps, and literals for
 * the choices a derivation could silently get wrong.
 */
import { assert, assertEquals } from "@std/assert";
import { CUSTODY_LADDERS, CUSTODY_STAGES } from "../src/schemas/mod.ts";
import {
  BOOKINGS_LADDER_SEARCH_FILTERS,
  BOOKINGS_UNIFIED_SOURCES,
  bookings,
  bookingsInbound,
  bookingsUnified,
  SEARCH_PERMISSION_BY_ALIAS,
  TypesenseCollectionConfigSchema,
  typesenseSchemas,
} from "../src/schemas/typesense/mod.ts";

const field = (name: string) => bookingsUnified.schema.fields.find((f) => f.name === name);

Deno.test("bookingsUnified is not registered: the sync rolls it only at W2", () => {
  assert(typesenseSchemas.bookings === bookings, "the live `bookings` alias must still resolve to the live config");
  assert(typesenseSchemas["bookings-inbound"] === bookingsInbound, "`bookings-inbound` stays live until W2");
  assert(Object.values(typesenseSchemas).every((c) => c !== bookingsUnified), "bookingsUnified joined the registry before W2");
  assertEquals(bookingsUnified.alias, "bookings");
  assert(bookingsUnified.version > bookings.version, "the merged index must be a new version of the `bookings` alias");
  assertEquals(bookingsUnified.collectionName, `bookings_v${bookingsUnified.version}`);
  assertEquals(bookingsUnified.schema.name, bookingsUnified.collectionName);
});

Deno.test("bookingsUnified parses as a collection config, and its sources are both ladders' live configs", () => {
  TypesenseCollectionConfigSchema.parse(bookingsUnified);
  assertEquals(BOOKINGS_UNIFIED_SOURCES.map((s) => [s.ladder, s.config.alias]), [["outbound", "bookings"], ["inbound", "bookings-inbound"]]);
  assertEquals(new Set(bookingsUnified.schema.fields.map((f) => f.name)).size, bookingsUnified.schema.fields.length, "a field is declared twice");
});

Deno.test("every non-breakdown field of either live config is in the merged index, same type; one-sided fields are optional", () => {
  for (const { config } of BOOKINGS_UNIFIED_SOURCES) {
    const other = BOOKINGS_UNIFIED_SOURCES.find((s) => s.config !== config)!.config;
    for (const f of config.schema.fields) {
      if (f.name.startsWith("breakdown.")) continue;
      const m = field(f.name);
      assert(m, `${config.alias}.${f.name} is missing from the merged index`);
      assertEquals(m.type, f.type, f.name);
      const onBoth = other.schema.fields.some((g) => g.name === f.name);
      if (!onBoth || f.optional) assertEquals(m.optional, true, `${f.name} must be optional in the merged index`);
    }
  }
  // The literals the ruling names: an inbound booking has no organization or order.
  for (const name of ["organization", "organization.name", "uid_order", "source", "source.uid"]) {
    assertEquals(field(name)?.optional, true, name);
  }
});

Deno.test("breakdown is exactly the stage vocabulary, in order, and every live key lands on one of its fields", () => {
  const stages = bookingsUnified.schema.fields.filter((f) => f.name.startsWith("breakdown.")).map((f) => f.name.slice(10));
  assertEquals(stages, [...CUSTODY_STAGES]);
  for (const { ladder } of BOOKINGS_UNIFIED_SOURCES) {
    for (const map of Object.values(CUSTODY_LADDERS[ladder].key_map)) {
      for (const stage of Object.values(map as Readonly<Record<string, string>>)) assert(field(`breakdown.${stage}`), stage);
    }
  }
  // The required/optional split, as literals (a wrong merge rule moves these).
  for (const s of ["quoted", "committed", "staged", "held", "ended", "damaged"]) assertEquals(field(`breakdown.${s}`)?.optional, undefined, s);
  for (const s of ["cleaning", "maintenance"]) assertEquals(field(`breakdown.${s}`)?.optional, true, s);
});

Deno.test("`ladder` is a string facet, and the default columns are declared fields", () => {
  const ladder = field("ladder");
  assertEquals(ladder?.type, "string");
  assertEquals(ladder?.facet, true);
  assertEquals(ladder?.optional, undefined, "every booking states its ladder at W2; an optional filter field drops rows from a filtered search");
  for (const c of bookingsUnified.displayDefaults?.columns ?? []) assert(field(c), `default column ${c} is not a field`);
});

Deno.test("BOOKINGS_LADDER_SEARCH_FILTERS: each permission sees exactly the rows it sees today", () => {
  assertEquals(BOOKINGS_LADDER_SEARCH_FILTERS, [
    { ladder: "outbound", permission: "bookings.search", filter_by: "ladder:=outbound" },
    { ladder: "inbound", permission: "receipts.search", filter_by: "ladder:=inbound" },
  ]);
  // And that literal is today's map, read the other way round.
  assertEquals(SEARCH_PERMISSION_BY_ALIAS.bookings, "bookings.search");
  assertEquals(SEARCH_PERMISSION_BY_ALIAS["bookings-inbound"], "receipts.search");
});
