import { assertEquals } from "@std/assert";
import { LocationTypeSchema } from "../src/schemas/location-type.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const actor = { uid: "testuser100000000000" };
const ts = { created_by: actor, updated_by: actor, created_at: mockTimestamp, updated_at: mockTimestamp };
const valid = {
  uid: "testlt10000000000000",
  name: "Shelf",
  name_key: "shelf",
  product_capacities: [],
  active: true,
  ...ts,
};

/** The paths a refused document fails on, so a negative case fails for the reason it names. */
const issuesOf = (doc: unknown) =>
  (LocationTypeSchema.safeParse(doc).error?.issues ?? []).map((i) =>
    i.code === "unrecognized_keys" ? `unrecognized:${i.keys.join(",")}` : i.path.join(".")
  );

Deno.test("LocationTypeSchema validates a complete document", () => {
  const doc = {
    uid: "testlt10000000000000",
    name: "Shelf",
    name_key: "shelf",
    product_capacities: [{ uid: "testp100000000000000", max: 10 }],
    active: true,
    dimensions: { width: 100, depth: 50, height: 200, weight_capacity: 500 },
    ...ts,
  };
  assertEquals(LocationTypeSchema.safeParse(doc).success, true);
});

Deno.test("LocationTypeSchema accepts null max in capacities", () => {
  const doc = {
    uid: "testlt10000000000000",
    name: "Floor",
    name_key: "floor",
    product_capacities: [{ uid: "testp100000000000000", max: null }],
    active: true,
    ...ts,
  };
  assertEquals(LocationTypeSchema.safeParse(doc).success, true);
});

Deno.test("LocationTypeSchema accepts null dimensions", () => {
  const doc = {
    uid: "testlt10000000000000",
    name: "Bin",
    name_key: "bin",
    product_capacities: [],
    active: false,
    dimensions: null,
    ...ts,
  };
  assertEquals(LocationTypeSchema.safeParse(doc).success, true);
});

Deno.test("LocationTypeSchema rejects missing name", () => {
  const { name: _omitted, ...doc } = valid;
  assertEquals(issuesOf(doc), ["name"]);
});

Deno.test("LocationTypeSchema rejects additional properties", () => {
  assertEquals(issuesOf({ ...valid, bogus: true }), ["unrecognized:bogus"]);
});

Deno.test("LocationTypeSchema requires created_by and updated_by", () => {
  const { created_by: _a, ...noCreatedBy } = valid;
  assertEquals(issuesOf(noCreatedBy), ["created_by"]);
  const { updated_by: _b, ...noUpdatedBy } = valid;
  assertEquals(issuesOf(noUpdatedBy), ["updated_by"]);
});
