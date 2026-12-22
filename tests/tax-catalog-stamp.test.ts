import { assertEquals } from "@std/assert";
import { TaxCatalogStampSchema } from "../src/schemas/tax-catalog-stamp.ts";
import { schemas, TaxCatalogStampSchema as Exported } from "../src/schemas/mod.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";
import { fid } from "./helpers/ids.ts";

const actor = { uid: fid("botManager") };
const stamp = {
  uid: "tax-catalog",
  version: 1,
  created_by: actor,
  updated_by: actor,
  created_at: mockTimestamp,
  updated_at: mockTimestamp,
};

Deno.test("TaxCatalogStampSchema: the singleton, a version of at least 1, nothing else", () => {
  assertEquals(TaxCatalogStampSchema.safeParse(stamp).success, true);
  assertEquals(TaxCatalogStampSchema.safeParse({ ...stamp, version: 0 }).success, false);
  assertEquals(TaxCatalogStampSchema.safeParse({ ...stamp, version: 1.5 }).success, false);
  assertEquals(TaxCatalogStampSchema.safeParse({ ...stamp, uid: "pricing" }).success, false);
  assertEquals(TaxCatalogStampSchema.safeParse({ ...stamp, catalog_hash: "x" }).success, false);
});

Deno.test("TaxCatalogStampSchema: a member of the settings collection schema, and on the barrel", () => {
  assertEquals(schemas.settings.safeParse(stamp).success, true);
  assertEquals(Exported, TaxCatalogStampSchema);
});
