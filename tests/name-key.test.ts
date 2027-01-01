import { assert, assertEquals, assertThrows } from "@std/assert";
import { z } from "zod";
import {
  CreateDepartmentTypeInput,
  CreateLocationInput,
  CreateLocationTypeInput,
  CreateOrganizationInput,
  CreateStoreInput,
  CreateSupplierInput,
  CreateTagInput,
  CreateTrackingCategoryInput,
  foldName,
  schemas,
  TagSchema,
  UpdateOrganizationInput,
  UpdatePriceFormulaInput,
  UpdateTagInput,
} from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

/** Cross-field rules other than the key's, which the fixture builder cannot satisfy. */
const ORGANIZATION = {
  path: [{ uid: "AAAAAAAAAAAAAAAAAAAA", name: "Fixture Org", derived: false }],
  query_by_path: ["AAAAAAAAAAAAAAAAAAAA"],
  derived_from: null,
  uid_department_type: null,
};
const PRICE_FORMULA = {
  uid_superseded_by: null,
  meter: { source: "none", count: "calendar_day", gap_allowance: null },
  segments: [{ rate_key: "flat", unit: "none", anchor: null, consume: "remainder", rounding: "ceil", divisor: null }],
  minimum: null,
};
const KEYED_OVERRIDES: Record<string, Record<string, unknown>> = {
  organization: ORGANIZATION,
  organizations: ORGANIZATION,
  "price-formula": PRICE_FORMULA,
  "price-formulas": PRICE_FORMULA,
};

// ── foldName ───────────────────────────────────────────

Deno.test("foldName folds case", () => {
  assertEquals(foldName("Shelf A"), "shelf a");
  assertEquals(foldName("SHELF A"), "shelf a");
  assertEquals(foldName("shelf a"), "shelf a");
});

Deno.test("foldName treats separators as interchangeable", () => {
  // hyphen, slash, underscore, and multiple spaces all fold to the same key
  const key = "shelf a";
  assertEquals(foldName("Shelf-A"), key);
  assertEquals(foldName("SHELF / A"), key);
  assertEquals(foldName("Shelf_A"), key);
  assertEquals(foldName("Shelf   A"), key);
  assertEquals(foldName("  Shelf A  "), key);
});

Deno.test("foldName keeps a missing separator significant", () => {
  // "Shelfa" is NOT the same bin as "Shelf A"
  assertEquals(foldName("Shelfa"), "shelfa");
  assertEquals(foldName("Shelfa") === foldName("Shelf A"), false);
});

Deno.test("foldName folds diacritics", () => {
  assertEquals(foldName("Café 1"), "cafe 1");
  assertEquals(foldName("naïve"), "naive");
});

Deno.test("foldName collapses a pure-separator name to empty", () => {
  // No alphanumerics → empty key. Two such names collide, which is correct
  // under "separators are insignificant".
  assertEquals(foldName("---"), "");
  assertEquals(foldName("  /  "), "");
});

Deno.test("foldName is idempotent", () => {
  const once = foldName("Shelf / A-1");
  assertEquals(foldName(once), once);
});

Deno.test("foldName reads punctuation as a space, so the plan's three spellings are one name", () => {
  for (const spelling of ["Hair & Makeup", "hair  makeup", "Hair/Makeup"]) {
    assertEquals(foldName(spelling), "hair makeup");
  }
});

Deno.test("🔴 a name that folds longer than it is still parses — the key has no length limit", () => {
  const name = "½".repeat(100);
  assertEquals(foldName(name).length > 100, true);
  const tag = getTestDoc(TagSchema, { name }, { now: mockTimestamp });
  assertEquals(TagSchema.safeParse(tag).success, true);
});

// Every schema that stores a required key, found from the registry rather than listed.
// `locations` is out: its key is optional and unrefined.
const KEYED = Object.entries(schemas).filter(([collection, schema]) =>
  collection !== "location" && collection !== "locations" &&
  schema instanceof z.ZodObject && "name_key" in schema.shape
);

Deno.test("every record with a required name_key refuses a missing one and a stale one", () => {
  const collections = KEYED.map(([c]) => c);
  for (
    const c of ["tags", "stores", "suppliers", "location-types", "department-types", "price-formulas", "tracking-categories", "organizations"]
  ) assert(collections.includes(c), `${c} carries no name_key`);

  for (const [collection, schema] of KEYED) {
    const doc = new Map(Object.entries(getTestDoc(schema, KEYED_OVERRIDES[collection] ?? {}, { now: mockTimestamp })));
    assertEquals(schema.safeParse(Object.fromEntries(doc)).success, true, collection);
    const stale = Object.fromEntries(new Map(doc).set("name_key", "something else"));
    doc.delete("name_key");
    for (const bad of [Object.fromEntries(doc), stale]) {
      assertEquals(schema.safeParse(bad).error?.issues.map((i) => i.path.join(".")), ["name_key"], collection);
    }
  }
});

Deno.test("getTestDoc derives name_key from an overridden name, and keeps one the caller states", () => {
  const tag = getTestDoc(TagSchema, { name: "Hair & Makeup" }, { now: mockTimestamp });
  assertEquals(tag.name_key, "hair makeup");
  assertThrows(() => getTestDoc(TagSchema, { name: "Grip", name_key: "stale" }, { now: mockTimestamp }), Error, "name_key");
});

Deno.test("🔴 a create or rename input refuses a name with no letter or number", () => {
  const uid = "testuid1000000000000";
  const cases = {
    createTag: CreateTagInput.safeParse({ name: "---" }),
    updateTag: UpdateTagInput.safeParse({ uid, name: "---", version: 0 }),
    createSupplier: CreateSupplierInput.safeParse({ name: "---" }),
    createTrackingCategory: CreateTrackingCategoryInput.safeParse({ uid, name: "---" }),
    createDepartmentType: CreateDepartmentTypeInput.safeParse({ name: "---" }),
    createLocationType: CreateLocationTypeInput.safeParse({ name: "---" }),
    createLocation: CreateLocationInput.safeParse({ uid, uid_store: uid, name: "---" }),
    createStore: CreateStoreInput.safeParse({ uid, name: "---", crms_store_id: 1, jurisdiction: "chicago", uid_destination: uid }),
    createOrganization: CreateOrganizationInput.safeParse({ uid, name: "---", billing_address: null }),
    updateOrganization: UpdateOrganizationInput.safeParse({ name: "---", version: 0 }),
    updatePriceFormula: UpdatePriceFormulaInput.safeParse({ uid, name: "---" }),
  };
  for (const [label, result] of Object.entries(cases)) {
    assertEquals(result.error?.issues.map((i) => i.path.join(".")), ["name"], label);
  }
  assertEquals(CreateTagInput.safeParse({ name: "A" }).success, true);
});
