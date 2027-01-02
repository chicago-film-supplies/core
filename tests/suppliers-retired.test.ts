/**
 * **`suppliers` is retired as a collection** (api-cloudrun
 * `.claude/plans/one-organization-model.md`, decisions 14 and 22): a supplier is an
 * organization whose `supplier` mark is set, read under `organizations.*`.
 *
 * {@link NAMED_IT_BEFORE} is what {@link namesValue} answered over the registry of
 * `11d57f42`, the commit before. It is a literal so that the test says what moved, and it
 * is also the list of stored fields whose values the cutover rewrites.
 *
 * ⚠️ The walk reads schema DEFINITIONS, so a string only a closure compares against is
 * invisible to it, and so is free text: `roles.permissions`, an app token's `permissions`,
 * `feed-entries.parts[].collection` and the `query_by_sources` mirrors parse any string.
 * The cutover has to rewrite those without a schema's help.
 *
 * The word stays wherever it names a ROLE and not the collection: `Movement.supplier`,
 * `SupplierSnapshot`, `supplierCredits.*`, `return_to_supplier`.
 */
import { assert, assertEquals } from "@std/assert";
import { z } from "zod";
import {
  ACTIVITY_READ_PERMISSION_BY_COLLECTION,
  CFS_SOURCE_COLLECTIONS,
  CreateCardInput,
  CreateOutOfServiceInput,
  CreateRecurrenceInput,
  FEED_ACTIONS,
  FEED_READ_PERMISSION_BY_COLLECTION,
  FEED_SUBJECT_COLLECTIONS,
  isOrganizationPermission,
  parseRolePermission,
  PERMISSIONS,
  ROW_ACCESS,
  schemas,
  SIDE_OF_COLLECTION,
} from "../src/schemas/mod.ts";
import { FILE_ROOTS } from "../src/schemas/_file-roots.ts";
import { rules, transactions } from "../src/schemas/propagation/mod.ts";
import { SEARCH_PERMISSION_BY_ALIAS, typesenseSchemas } from "../src/schemas/typesense/mod.ts";

/** The collection, its permissions and its feed actions. */
const RETIRED = /^suppliers$|^suppliers\.|^(create|update)-supplier$/;

/** The registry keys that named one of them, and the words each named. */
const NAMED_IT_BEFORE: Readonly<Record<string, readonly string[]>> = {
  activities: ["suppliers", "suppliers.read"],
  cards: ["suppliers"],
  comments: ["suppliers"],
  "credit-notes": ["suppliers"],
  "feed-entries": ["create-supplier", "suppliers", "update-supplier"],
  "out-of-service": ["suppliers"],
  "purchase-credits": ["suppliers"],
  recurrences: ["suppliers"],
  threads: ["suppliers"],
  transactions: ["suppliers"],
};

/** Every string in `node`'s Zod definition tree. */
function words(node: unknown, out: Set<string> = new Set(), seen: Set<unknown> = new Set()): Set<string> {
  if (typeof node === "string") return out.add(node);
  if (node === null || typeof node !== "object" || seen.has(node)) return out;
  seen.add(node);
  const zod: unknown = "_zod" in node ? node._zod : undefined;
  if (typeof zod === "object" && zod !== null && "def" in zod) return words(zod.def, out, seen);
  if (zod !== undefined) return out;
  for (const v of node instanceof Set ? node : Object.values(node)) words(v, out, seen);
  return out;
}
const retiredIn = (node: unknown): string[] => [...words(node)].filter((w) => RETIRED.test(w)).sort();

const PLURALS = Object.entries(schemas).filter(([key]) => !(`${key}s` in schemas));

Deno.test("the walk finds each retired word where it is planted, and passes the role's own words", () => {
  const planted = z.strictObject({
    about: z.array(z.strictObject({ collection: z.enum(["orders", "suppliers"]) })).optional(),
    read_permission: z.literal("suppliers.read"),
    action: z.union([z.literal("update-supplier"), z.null()]),
  });
  assertEquals(retiredIn(planted), ["suppliers", "suppliers.read", "update-supplier"]);
  assertEquals(retiredIn(z.enum(["supplier", "supplierCredits.read", "create-purchase"])), []);
  // It still reaches every tree that named one: each names `organizations` now, and did before.
  const registry: Readonly<Record<string, unknown>> = schemas;
  for (const key of Object.keys(NAMED_IT_BEFORE)) assert(words(registry[key]).has("organizations"), key);
});

Deno.test("no stored schema names the collection, its permissions or its actions", () => {
  assertEquals(PLURALS.map(([key, schema]) => [key, retiredIn(schema)]).filter(([, found]) => found.length > 0), []);
  assert(PLURALS.length > 50, "the registry was walked");
  for (const key of ["supplier", "suppliers"]) assert(!(key in schemas), key);
});

Deno.test("no vocabulary, search index or propagation rule names it", () => {
  const vocabularies = {
    permissions: PERMISSIONS,
    sources: CFS_SOURCE_COLLECTIONS,
    feed_subjects: FEED_SUBJECT_COLLECTIONS,
    feed_actions: Object.keys(FEED_ACTIONS),
    feed_reads: Object.entries(FEED_READ_PERMISSION_BY_COLLECTION).flat(),
    activity_reads: Object.entries(ACTIVITY_READ_PERMISSION_BY_COLLECTION).flat(),
    searches: Object.entries(SEARCH_PERMISSION_BY_ALIAS).flat(),
    indexes: Object.values(typesenseSchemas).flatMap((c) => [c.alias, c.firestoreCollection]),
    endpoints: rules.flatMap((r) => [r.source, r.target]),
    transactions: transactions.map((t) => t.id),
  };
  for (const [name, values] of Object.entries(vocabularies)) {
    const all: readonly string[] = values;
    assert(all.length > 10, `${name} is empty`);
    assertEquals(all.filter((v) => RETIRED.test(v)), [], name);
  }
});

Deno.test("an input naming the collection is refused, and a role naming its permission grants nothing", () => {
  const sources = (collection: string) => [{ collection, uid: "testsupp100000000000" }];
  for (const [name, input, wrap] of [
    ["card", CreateCardInput, (s: unknown) => ({ sources: s })],
    ["out-of-service", CreateOutOfServiceInput, (s: unknown) => ({ sources: s })],
    ["recurrence", CreateRecurrenceInput, (s: unknown) => ({ prototype: { sources: s } })],
  ] as const) {
    const at = (collection: string) =>
      input.safeParse(wrap(sources(collection))).error?.issues.filter((i) => i.path.at(-1) === "collection") ?? [];
    assertEquals(at("suppliers").length, 1, name);
    assertEquals(at("organizations").length, 0, name);
  }
  // `null` is "unknown": the API logs it, and refuses to grant a role that holds it.
  for (const verb of ["create", "read", "update", "delete", "search"]) assertEquals(parseRolePermission(`suppliers.${verb}`), null);
});

/**
 * A payable's `counterparty.uid` now names a node a customer's role may be held at, so
 * nothing may read one under a permission that can be held at a node.
 */
Deno.test("no role held at an organization reads a payable document, its files or its index", () => {
  const payables = Object.entries(SIDE_OF_COLLECTION).filter(([, side]) => side === "payable").map(([c]) => c);
  assertEquals(payables.sort(), ["purchase-bills", "purchase-credits", "purchase-receipts", "purchases"]);
  const read: Readonly<Record<string, string>> = ACTIVITY_READ_PERMISSION_BY_COLLECTION;
  const roots: Readonly<Record<string, { access: { customer: string | null } }>> = FILE_ROOTS;
  for (const collection of payables) {
    assert(!isOrganizationPermission(read[collection]), collection);
    assert(!(collection in ROW_ACCESS), collection);
    if (collection in roots) assertEquals(roots[collection].access.customer, null, collection);
  }
  assert(isOrganizationPermission(read.orders), "the customer's own documents still are");
});
