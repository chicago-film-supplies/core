/**
 * What a thread, comment or card belongs to (api-cloudrun#853): a pointer with
 * no name, and the `query_by_sources` strings a lookup queries.
 */
import { assertEquals, assertThrows } from "@std/assert";
import type { z } from "zod";
import {
  CardSchema,
  CommentSchema,
  CreateCardInput,
  CreateRecurrenceInput,
  docRefKeys,
  RecurrencePrototype,
  ThreadSchema,
  UpdateCardInput,
  UpdateRecurrenceInput,
} from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const INVOICE = { collection: "invoices" as const, uid: "inv10000000000000000" };
const PRODUCT = { collection: "products" as const, uid: "product1000000000000" };
const NAMED = { ...INVOICE, label: "#1042" };
const sources = [INVOICE, PRODUCT];
const keys = ["invoices:inv10000000000000000", "products:product1000000000000"];

const now = { now: mockTimestamp };
const STORED: [string, z.ZodType, Record<string, unknown>][] = [
  ["thread", ThreadSchema, { ...getTestDoc(ThreadSchema, {}, now) }],
  ["comment", CommentSchema, { ...getTestDoc(CommentSchema, {}, now) }],
  ["card", CardSchema, { ...getTestDoc(CardSchema, {}, now) }],
];

const issuePaths = (schema: z.ZodType, doc: unknown): string[] => [
  ...new Set(schema.safeParse(doc).error?.issues.map((i) => i.path.join(".")) ?? []),
];

Deno.test("docRefKeys is <collection>:<uid> of each source, in order", () => {
  assertEquals(docRefKeys(sources), keys);
  assertEquals(docRefKeys([]), []);
});

for (const [name, schema, doc] of STORED) {
  Deno.test(`a ${name} stores its source keys, and a stale list is refused`, () => {
    assertEquals(issuePaths(schema, { ...doc, sources, query_by_sources: keys }), []);
    const { query_by_sources: _, ...bare } = doc;
    assertEquals(issuePaths(schema, { ...bare, sources }), ["query_by_sources"]);
    for (const stale of [[], keys.slice(0, 1), keys.toReversed(), [...keys, "orders:order100000000000000"]]) {
      assertEquals(issuePaths(schema, { ...doc, sources, query_by_sources: stale }), ["query_by_sources"]);
    }
  });

  Deno.test(`a ${name} refuses a source that carries a name`, () => {
    assertEquals(issuePaths(schema, { ...doc, sources: [NAMED], query_by_sources: keys.slice(0, 1) }), ["sources.0"]);
  });
}

Deno.test("a recurrence's prototype refuses a source that carries a name", () => {
  const prototype = {
    subject: "x", body: null, body_text: "", status: "planned", destination: null, uid_assignees: [], locked: [],
  };
  const paths = (s: unknown[]) => issuePaths(RecurrencePrototype, { ...prototype, sources: s });
  assertEquals(paths([NAMED]).filter((p) => p.startsWith("sources")), ["sources.0"]);
  assertEquals(paths([INVOICE]).filter((p) => p.startsWith("sources")), []);
});

Deno.test("the four inputs drop a source's name instead of refusing it", () => {
  assertEquals(
    CreateCardInput.parse({ uid_list: "list1000000000000000", subject: "x", sources: [NAMED] }).sources,
    [INVOICE],
  );
  assertEquals(UpdateCardInput.parse({ version: 1, sources: [NAMED] }).sources, [INVOICE]);
  assertEquals(
    UpdateRecurrenceInput.parse({ version: 1, prototype: { sources: [NAMED] } }).prototype?.sources,
    [INVOICE],
  );
  const org = { collection: "organizations", uid: "org10000000000000000" };
  const create = (s: unknown[]) =>
    CreateRecurrenceInput.safeParse({ prototype: { subject: "x", sources: s } }).error?.issues
      .map((i) => i.path.join(".")).filter((p) => p.startsWith("prototype"));
  // The other required fields are missing on purpose; only `sources` is read.
  assertEquals(create([NAMED]), []);
  assertEquals(create([org]), ["prototype.sources"]);
});

Deno.test("getTestDoc states the keys of the sources it is given, unless the test states its own", () => {
  const built = getTestDoc(ThreadSchema, { sources }, now);
  assertEquals(built.query_by_sources, keys);
  assertThrows(() => getTestDoc(ThreadSchema, { sources, query_by_sources: [] }, now), Error, "query_by_sources");
});
