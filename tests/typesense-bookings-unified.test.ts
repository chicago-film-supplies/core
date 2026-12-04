/**
 * The ONE bookings index (custody unification W2 C13; rulings 233, 239 as
 * revised by 290): both ladders' bookings in `bookings_v7`, told apart by the
 * `ladder` facet, with each ladder's readers scoped by an embedded `filter_by`.
 *
 * Pinned against facts stated elsewhere (the stored schema, the stage
 * vocabulary, the permission catalog) and literals for the choices a config
 * could silently get wrong.
 */
import { assert, assertEquals } from "@std/assert";
import { BOOKING_LADDERS, BookingSchema, CUSTODY_STAGES, getInitialValues, schemas } from "../src/schemas/mod.ts";
import {
  BOOKINGS_LADDER_SEARCH_FILTERS,
  bookings,
  SEARCH_PERMISSION_BY_ALIAS,
  TypesenseCollectionConfigSchema,
  typesenseSchemas,
} from "../src/schemas/typesense/mod.ts";

const field = (name: string) => bookings.schema.fields.find((f) => f.name === name);

Deno.test("bookings: the unified index IS the live config, and bookings-inbound is gone", () => {
  TypesenseCollectionConfigSchema.parse(bookings);
  assert(typesenseSchemas.bookings === bookings);
  assert(!("bookings-inbound" in typesenseSchemas), "`bookings-inbound` retired at W2 C13");
  assertEquals(bookings.version, 7);
  assertEquals(bookings.collectionName, "bookings_v7");
  assertEquals(bookings.schema.name, bookings.collectionName);
  assertEquals(bookings.firestoreCollection, "bookings");
  assert(schemas.bookings === BookingSchema);
  assertEquals(new Set(bookings.schema.fields.map((f) => f.name)).size, bookings.schema.fields.length, "a field is declared twice");
});

Deno.test("bookings: `ladder` and `source` are required facets; the order-only fields are optional", () => {
  const ladder = field("ladder");
  assertEquals([ladder?.type, ladder?.facet, ladder?.optional], ["string", true, undefined],
    "every booking states its ladder; an optional filter field drops rows from a filtered search");
  assertEquals([field("source.collection")?.facet, field("source.collection")?.optional], [true, undefined]);
  assertEquals(field("source.uid")?.optional, undefined);
  assertEquals(field("uid_order"), undefined, "uid_order is retired: source.uid names the order or the purchase");
  // An inbound booking states none of these (`checkBookingLadder`).
  for (const name of ["organization", "organization.name", "subject", "shortage", "crms_id", "crms_product_id"]) {
    assertEquals(field(name)?.optional, true, name);
  }
  assertEquals(field("quantity_ordered")?.optional, undefined, "quantity_ordered is required on both ladders");
});

Deno.test("bookings: breakdown is exactly the stage vocabulary, in order, every stage required", () => {
  const stages = bookings.schema.fields.filter((f) => f.name.startsWith("breakdown.")).map((f) => f.name.slice(10));
  assertEquals(stages, [...CUSTODY_STAGES]);
  for (const s of CUSTODY_STAGES) assertEquals(field(`breakdown.${s}`)?.optional, undefined, s);
  // A stored breakdown states every stage, so a required field cannot drop a row.
  const seed = getInitialValues(BookingSchema) as { breakdown?: Record<string, unknown> };
  assertEquals(Object.keys(seed.breakdown ?? {}).sort(), [...CUSTODY_STAGES].sort());
});

Deno.test("bookings: the default columns are declared fields", () => {
  for (const c of bookings.displayDefaults?.columns ?? []) assert(field(c), `default column ${c} is not a field`);
});

Deno.test("BOOKINGS_LADDER_SEARCH_FILTERS: one entry per ladder, each key filtered to its own rows", () => {
  assertEquals(BOOKINGS_LADDER_SEARCH_FILTERS, [
    { ladder: "outbound", permission: "bookings.search", filter_by: "ladder:=outbound" },
    { ladder: "inbound", permission: "receipts.search", filter_by: "ladder:=inbound" },
  ]);
  assertEquals(BOOKINGS_LADDER_SEARCH_FILTERS.map((f) => f.ladder), [...BOOKING_LADDERS]);
  // The inbound ladder shares the receipts' verb (one supplier custody role).
  assertEquals(SEARCH_PERMISSION_BY_ALIAS["purchase-receipts"], "receipts.search");
  // And `bookings` is NOT in the unfiltered map: a key minted from it would show every ladder.
  assertEquals(SEARCH_PERMISSION_BY_ALIAS.bookings, undefined);
});
