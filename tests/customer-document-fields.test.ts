/**
 * Every field of the four documents a customer may read, pinned to a reviewed
 * list. A Firestore read grant covers the whole document and rules cannot hide a
 * field, so whatever is stored here is shown to the customer.
 *
 * 🔴 **Adding a line to `fixtures/customer-document-fields.json` is a statement
 * that a customer may see that field.** A staff name, what CFS paid, or an
 * internal note does not belong on these documents. Store it elsewhere.
 *
 * The `name` paths under an actor are there until `ActorRef` refuses a name.
 */
import { assert, assertEquals } from "@std/assert";
import type { z } from "zod";
import { FulfillmentSchema, InvoiceSchema, OrderSchema, OrganizationSchema } from "../src/schemas/mod.ts";
import { collectLeafPaths } from "../src/schemas/zod-walk.ts";

const DOCUMENTS: Record<string, z.ZodType> = {
  orders: OrderSchema,
  fulfillments: FulfillmentSchema,
  invoices: InvoiceSchema,
  organizations: OrganizationSchema,
};

const REVIEWED: Record<string, string[]> = JSON.parse(
  await Deno.readTextFile(new URL("./fixtures/customer-document-fields.json", import.meta.url)),
);

function fieldPaths(schema: z.ZodType): string[] {
  const { leaves, unhandled } = collectLeafPaths(schema);
  assertEquals(unhandled, [], "the walk reached every node");
  return [...new Set(leaves.map((l) => l.path))].sort();
}

Deno.test("the reviewed list covers exactly the four customer-readable documents", () => {
  assertEquals(Object.keys(REVIEWED).sort(), Object.keys(DOCUMENTS).sort());
});

for (const [collection, schema] of Object.entries(DOCUMENTS)) {
  Deno.test(`${collection}: every field a customer can read is on the reviewed list`, () => {
    const actual = fieldPaths(schema);
    assert(actual.length > 40, `${collection} walked only ${actual.length} fields`);
    const reviewed = REVIEWED[collection];
    assertEquals(actual.filter((p) => !reviewed.includes(p)), [], "a new field: may a customer see it?");
    assertEquals(reviewed.filter((p) => !actual.includes(p)), [], "a listed field is gone: delete its line");
  });
}
