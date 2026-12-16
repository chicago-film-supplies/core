/**
 * Tests for the generated template schema field metadata.
 *
 * Verifies correctness of the static output and includes a staleness check that
 * re-renders the generator's output IN PROCESS and compares it against the
 * committed file.
 *
 * The generator derives its fields from `z.toJSONSchema()`. Two of its
 * behaviours cannot be proven by the generated output alone and are guarded by
 * the synthetic test at the bottom — see the comment there.
 */
import { assert, assertEquals, assertExists, assertNotEquals } from "@std/assert";
import { z } from "zod";
import { TEMPLATE_SOURCE_COLLECTIONS, TEMPLATE_TARGET_COLLECTIONS } from "../src/schemas/template.ts";
import { templateSchemaFor } from "../src/schemas/template-schemas.ts";
import { isCollectionName, schemaFor } from "../src/schemas/mod.ts";
import { templateSchemaFields } from "../src/schemas/template-schema-fields.generated.ts";
import type { SchemaField } from "../src/schemas/template-schema-fields.generated.ts";
import { walkSchema } from "../scripts/schema-walk.ts";
import { renderTemplateSchemaFields } from "../scripts/generate-schema-template-fields.ts";

/**
 * `templateSchemaFields` is `Partial`, so indexing it yields
 * `SchemaField[] | undefined` under `strict: true`. Narrow once, here, rather
 * than sprinkling non-null assertions through the assertions below.
 */
function fieldsFor(collection: string): SchemaField[] {
  // cast: the caller names a collection as a plain string
  const fields = templateSchemaFields[collection as keyof typeof templateSchemaFields];
  assertExists(fields, `missing fields for ${collection}`);
  return fields;
}

/**
 * Collections we expect to be present: every source, plus targets with a schema.
 *
 * 🔴 **The filter is the SCHEMA map, not `isCollectionName`.** It was the latter
 * until api-cloudrun#700, and the swap is not cosmetic: `movement-sessions` is a
 * source with a schema and no Firestore collection, so under the old filter it
 * was emitted by the generator and then **excluded from the three hygiene
 * assertions below** — the `_fs`, `created_at`/`updated_at` and `query_by_`
 * checks — while every other assertion still passed. A guard that stops
 * covering a member reports exactly the same green as one that covers it.
 */
const PRESENT_COLLECTIONS = [
  ...new Set<string>([...TEMPLATE_SOURCE_COLLECTIONS, ...TEMPLATE_TARGET_COLLECTIONS]),
].filter((c) => templateSchemaFor(c) !== undefined);

// ── Structural tests ────────────────────────────────────────────────

Deno.test("every source collection has a non-empty field array", () => {
  for (const collection of TEMPLATE_SOURCE_COLLECTIONS) {
    assertNotEquals(fieldsFor(collection).length, 0, `empty fields for ${collection}`);
  }
});

Deno.test("target collections with a schema are present and non-empty", () => {
  // `quotes` has a real z.strictObject schema and must be walked.
  const quotes = fieldsFor("quotes");
  assertNotEquals(quotes.length, 0, "empty fields for quotes");
  assertExists(quotes.find((f) => f.path === "uid_order"), "quotes.uid_order missing");

  // `invoices` is both a source and a target — one entry serves both.
  assertNotEquals(fieldsFor("invoices").length, 0, "empty fields for invoices");
});

Deno.test("packing_lists is absent — it has no walkable schema", () => {
  assertEquals(
    templateSchemaFields["packing_lists"],
    undefined,
    "packing_lists has no schema in the `schemas` map, so it must not be emitted",
  );
  // Guard the premise: if a schema is ever added, this test should force a
  // re-think. ⚠️ Phrased as `isCollectionName(...) === false` rather than
  // `schemas["packing_lists"] === undefined`, because once `schemas` is the
  // precise mapped type the latter is a COMPILE error on an unknown key — a
  // stronger guarantee, but one that would delete this runtime premise-guard
  // instead of keeping it. Both now hold.
  assertEquals(isCollectionName("packing_lists"), false);
});

Deno.test("no _fs suffix fields appear", () => {
  for (const collection of PRESENT_COLLECTIONS) {
    const fsFields = fieldsFor(collection).filter((f) => {
      const lastSegment = f.path.split(".").at(-1) || "";
      return lastSegment.endsWith("_fs");
    });
    assertEquals(fsFields, [], `_fs fields found in ${collection}: ${fsFields.map((f) => f.path).join(", ")}`);
  }
});

Deno.test("no created_at/updated_at fields appear", () => {
  for (const collection of PRESENT_COLLECTIONS) {
    const timestampFields = fieldsFor(collection).filter((f) =>
      f.path === "created_at" || f.path === "updated_at"
    );
    assertEquals(timestampFields, [], `timestamp fields found in ${collection}`);
  }
});

Deno.test("no query_by_ fields appear", () => {
  for (const collection of PRESENT_COLLECTIONS) {
    const queryFields = fieldsFor(collection).filter((f) => {
      const firstSegment = f.path.split(".")[0];
      return firstSegment.startsWith("query_by_");
    });
    assertEquals(queryFields, [], `query_by_ fields found in ${collection}`);
  }
});

Deno.test("nested paths appear, and the customer name is reachable in each source", () => {
  for (const collection of TEMPLATE_SOURCE_COLLECTIONS) {
    const fields = fieldsFor(collection);
    const nested = fields.filter((f) => f.path.includes("."));
    assertNotEquals(nested.length, 0, `no nested fields in ${collection}`);

    // 🔴 **The path DIFFERS by population, and that is the point rather than an
    // inconvenience.** `organization.name` was this test's example until
    // api-cloudrun#780 removed it from the three FROZEN document schemas — those
    // now carry the chain and a template composes with
    // `it.organizations.composeOrgName(...)`. The light shapes
    // (`fulfillments`, and `movement-sessions`, which folds one per render) keep
    // a plain `{uid, name}` and are population A's own, separate question.
    //
    // ⭐ Asserting "one of the two" rather than dropping the arm keeps it a real
    // check: a template author must be able to reach the customer's name from
    // EVERY source collection, whichever shape that source carries.
    // ⚠️ **A THIRD population, and it is not a light-shape variant of the other
    // two — it is a document with NO document-level customer at all.** A
    // `pick-sheets` sheet is scoped to a destination or an organization subtree
    // and may legitimately span two customers; `schemas/pick-sheet.ts` says so
    // outright, and the per-order headers exist precisely because a worker at a
    // shared stage must not hand one production's gear to another. So the
    // customer lives at `orders[].organization.name`, once per order.
    //
    // ⭐ Widening the arm rather than exempting the collection keeps the check
    // doing its job: the requirement was always REACHABILITY, never a fixed
    // path, and a template author can still reach a customer name here.
    //
    // ⚠️ **A FOURTH population, and the reason it differs is not shape but
    // SUBJECT.** In the three above the customer is a PROPERTY of the document —
    // an order has a customer, a pick sheet's orders each have one — so the name
    // sits under an `organization` block. A `statements` document IS about the
    // customer: `schemas/reporting.ts`'s `OrgStatement` is one organization
    // subtree's receivable position, so the chain sits at the ROOT with no
    // wrapper to nest under, and a wrapper would be naming the document's own
    // subject twice.
    //
    // ⭐ `organization_path[].name` rather than `scope.name`, which also holds a
    // name and is the WRONG one to assert on: `scope.kind` is
    // `organization | all`, so on an `all` scope `scope.name` is a label for the
    // whole book rather than any customer — and `pick-sheets` already records
    // the sharper version of that trap, where `scope.name` is a street address
    // for `kind: "destination"`. **A field that sometimes holds a customer name
    // does not make one reachable.** `organization_path[]` is also what the
    // heading actually renders, through `it.organizations.composeOrgName`.
    //
    // ⚠️ **A FIFTH population, and it is the statements one PLURALIZED.** An
    // `aging-reports` document is about a whole receivable book, not one
    // customer, so the chain cannot sit at the root: it repeats, once per
    // grouped account, at `organizations[].organization_path[].name`. That is
    // the level a template renders as an account heading, which is the same test
    // the statements arm applies one level up.
    //
    // ⭐ **`organizations[]` rather than `rows[]`, and both exist.** A row is one
    // open INVOICE and carries the frozen chain its own document recorded; the
    // grouped node is the ACCOUNT. Asserting on the grouped one keeps this arm
    // aligned with what the heading renders — and `rows[]` would still pass, so
    // picking it would make the arm agree for a reason that is not the one
    // stated. **Neither is `scope.name`**, for exactly the reason spelled out
    // above: on an `all` scope it labels the whole book and names no customer,
    // which is the default scope for this source rather than an edge case.
    // ⚠️ **Every clause below is LIVE — re-derive, never append.** core#93 turned
    // the two light-shape refs from `{uid, name}` into `{uid, organization_path}`,
    // which killed the `organization.name` and `orders[].organization.name`
    // clauses this list used to carry. A dead clause here is the dead-denylist
    // failure: the arm keeps passing on its other terms while the one it was
    // written for has stopped matching anything. Current mapping, measured:
    //   orders / invoices / fulfillments  organization.path[].name
    //   movement-sessions                 organization.organization_path[].name
    //   pick-sheets                       orders[].organization.organization_path[].name
    //                                     organizations[].organization_path[].name
    //   statements / aging-reports        organization_path[].name
    //   aging-reports                     organizations[].organization_path[].name
    // (`aging-reports` gained the ROOT chain in core#92, as the replacement for
    // the deleted `scope.name`; before that only its grouped nodes carried one.)
    const reachable = fields.some((f) =>
      f.path === "counterparty.path[].name" ||
      f.path === "organization.organization_path[].name" ||
      f.path === "orders[].organization.organization_path[].name" ||
      f.path === "organization_path[].name" ||
      f.path === "organizations[].organization_path[].name"
    );
    assertEquals(reachable, true, `no reachable customer name in ${collection}`);
  }
});

Deno.test("order items union variants are shown separately", () => {
  const fields = fieldsFor("orders");
  const variantPaths = fields.filter((f) => f.path.includes("items[] (type:"));
  assertNotEquals(variantPaths.length, 0, "no union variant paths found");

  const destinationVariant = variantPaths.find((f) => f.path.includes("(type: destination)"));
  assertNotEquals(destinationVariant, undefined, "destination variant missing");

  const groupVariant = variantPaths.find((f) => f.path.includes("(type: group)"));
  assertNotEquals(groupVariant, undefined, "group variant missing");
});

Deno.test("nullable fields are labelled nullable", () => {
  // Regression guard for the bug the toJSONSchema migration fixed: the old
  // walker recursed `optional` but not `default`, so a `.nullable().default(null)`
  // field (TS: `string | null`) was labelled a plain non-null `string`.
  const dates = fieldsFor("orders").find((f) => f.path === "destinations[].dates.delivery_start");
  assertExists(dates, "destinations[].dates.delivery_start missing");
  assert(
    dates.type.includes("| null"),
    `delivery_start is \`.nullable().default(null)\` but labelled "${dates.type}"`,
  );
});

// ── PII ─────────────────────────────────────────────────────────────

Deno.test("no pii:\"redact\" path leaks into any collection (incl. targets)", () => {
  for (const collection of PRESENT_COLLECTIONS) {
    // `PRESENT_COLLECTIONS` is filtered by `isCollectionName` above, so this
    // cannot miss — but the filter erases the narrowing, hence the re-check.
    if (!isCollectionName(collection)) continue;
    const schema = schemaFor(collection);
    const redactPaths = collectRedactPaths(schema);
    const emitted = new Set(fieldsFor(collection).map((f) => f.path));

    for (const path of redactPaths) {
      assert(!emitted.has(path), `pii:"redact" path ${collection}.${path} leaked into the reference`);
    }
  }
});

/** Walk a Zod schema for the top-level keys tagged `pii: "redact"`. */
function collectRedactPaths(schema: z.ZodType): string[] {
  // cast: toJSONSchema's output is an open JSON object
  const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as {
    properties?: Record<string, { pii?: string }>;
  };
  return Object.entries(json.properties ?? {})
    .filter(([, node]) => node?.pii === "redact")
    .map(([key]) => key);
}

/**
 * **The synthetic PII guard.**
 *
 * The migration to `z.toJSONSchema()` had to preserve PII omission, but the
 * parity diff could not prove it: `pii: "redact"` exists only on auth/user/
 * invite/log/email schemas, and *none* of those are walked here. orders /
 * invoices / quotes carry only `pii: "mask"` / `"hash"`, which are deliberately
 * shown. So the redact branch is never exercised by the real collections — the
 * test above is vacuously green and would stay green if omission broke entirely.
 *
 * This builds a schema that *does* reach the branch, with the leaf behind every
 * wrapper the walker must see through (optional / nullable / default / array /
 * nested object), and asserts the path is gone while a sibling `mask` field —
 * which must NOT be omitted — survives.
 */
Deno.test("synthetic: pii:\"redact\" leaves are omitted under every wrapper", () => {
  const Nested = z.object({
    secret: z.string().meta({ pii: "redact" }),
    kept: z.string(),
  });

  const Synthetic = z.object({
    direct: z.string().meta({ pii: "redact" }),
    optional: z.string().meta({ pii: "redact" }).optional(),
    nullable: z.string().meta({ pii: "redact" }).nullable(),
    defaulted: z.string().meta({ pii: "redact" }).default("x"),
    array: z.array(z.string().meta({ pii: "redact" })),
    nested: Nested,
    masked: z.string().meta({ pii: "mask" }),
    plain: z.string(),
  });

  const paths = new Set(walkSchema(Synthetic).map((f) => f.path));

  for (const omitted of ["direct", "optional", "nullable", "defaulted", "array", "nested.secret"]) {
    assert(!paths.has(omitted), `pii:"redact" path "${omitted}" was NOT omitted`);
  }

  // Omission must be surgical: `mask`/`hash` are intentionally shown, and a
  // redact leaf must not take its whole parent object down with it.
  assert(paths.has("masked"), 'pii:"mask" field was omitted — only "redact" should be');
  assert(paths.has("plain"), "an untagged field was omitted");
  assert(paths.has("nested"), "the parent object of a redact leaf was omitted");
  assert(paths.has("nested.kept"), "a clean sibling of a redact leaf was omitted");
});

/**
 * **The synthetic union guard.**
 *
 * `z.union()` serializes to `anyOf`; `z.discriminatedUnion()` serializes to
 * `oneOf`. A walker reading only `anyOf` does not fail on a discriminated union
 * — it silently reports the whole array as `unknown[]` and drops every field
 * beneath it. That is exactly what happened when `OrderDocItem` became a
 * discriminated union: the entire `items[]` catalog vanished from the generated
 * file in one commit.
 *
 * The staleness check below cannot catch this. It regenerates and compares, so
 * it certifies whatever the walker currently produces — a fixed-point check
 * agreeing with its own oracle. This asserts the property independently: both
 * union spellings must be descended into, and their variants labelled.
 */
Deno.test("synthetic: both union spellings are walked (anyOf AND oneOf)", () => {
  const lineArm = z.object({ type: z.enum(["rental", "sale"]), base: z.number() });
  const dividerArm = z.object({ type: z.literal("group"), label: z.string() });

  const plain = z.object({ items: z.array(z.union([lineArm, dividerArm])) });
  const discriminated = z.object({
    items: z.array(z.discriminatedUnion("type", [lineArm, dividerArm])),
  });

  for (const [spelling, schema] of [["anyOf/union", plain], ["oneOf/discriminatedUnion", discriminated]] as const) {
    const fields = walkSchema(schema);
    const paths = new Set(fields.map((f) => f.path));

    assertEquals(
      fields.find((f) => f.path === "items")?.type,
      "union[]",
      `${spelling}: items was not labelled as a union — the walker did not see the branches`,
    );
    assert(
      paths.has("items[] (type: rental | sale).base"),
      `${spelling}: the line-item variant's fields are missing`,
    );
    assert(
      paths.has("items[] (type: group).label"),
      `${spelling}: the divider variant's fields are missing`,
    );
  }
});

// ── Staleness check ─────────────────────────────────────────────────

/**
 * ⚠️ This compares against the generator's RETURN VALUE, not against the file
 * it would have written.
 *
 * It used to spawn the generator as a subprocess and re-read the file. A
 * spawned child carries its own permission set, so that test wrote into `src/`
 * on every green run regardless of what the test process was allowed to do —
 * i.e. a passing suite silently rewrote two tracked files, which is exactly
 * what you do not want happening underneath a schema migration. `deno task
 * test` now runs without `--allow-run` or `--allow-write`, and that permission
 * removal *is* the enforcement; this shape is what lets the check survive it.
 *
 * Its sibling `template-helpers.generated.ts` cannot be checked this way — its
 * generator shells out to `deno doc` — so that one is gated by
 * `deno task check:generated` instead. See that task and this file's sibling.
 */
Deno.test("generated file is up to date", async () => {
  const generatedPath = new URL("../src/schemas/template-schema-fields.generated.ts", import.meta.url);

  const committed = await Deno.readTextFile(generatedPath);

  assertEquals(
    renderTemplateSchemaFields(),
    committed,
    "template-schema-fields.generated.ts is stale — run: deno task generate-schema-template-fields",
  );
});
