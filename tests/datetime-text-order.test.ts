/**
 * The lint rule `cfs/no-datetime-text-order` (`scripts/lint/datetimeTextOrder.ts`,
 * api-cloudrun#911) reports what it claims to, is switched on, and knows every
 * stored datetime field.
 *
 * `deno task lint` proves the tree is clean. Only this proves a clean tree means
 * anything. Hermetic: schemas and source text, no Firestore.
 */
import { assert, assertEquals } from "@std/assert";
import { collectLeafPaths, schemas } from "../src/schemas/mod.ts";
import plugin, { DATETIME_FIELDS } from "../scripts/lint/datetimeTextOrder.ts";

const hits = (source: string): number => Deno.lint.runPlugin(plugin, "planted.ts", source).length;

const REPORTED: Record<string, string> = {
  "Z form against a stored offset": "const live = rate.applied_from <= new Date().toISOString();",
  "the bound on the other side": "const live = nowIso >= rate.applied_from;",
  "a start-of-day bound against an instant": "rows.filter((s) => s.date <= input.asOfPaymentDate);",
  "a bare day against a datetime": 'const locked = (inv.date ?? "") <= LOCK_DATE;',
  "localeCompare, as receiver": "rows.sort((a, b) => a.date.localeCompare(b.date));",
  "localeCompare, as argument": "today.localeCompare(inv.due_date);",
  "mapped out and sorted": "const first = rows.map((m) => m.date).sort()[0];",
  "through ! and ?.": "const late = order?.dates!.delivery_start! > bound;",
  "through a cast": "const late = (doc.data().date as string) >= today;",
};

const ALLOWED: Record<string, string> = {
  "instants, parsed": "const live = Date.parse(rate.applied_from) <= Date.parse(nowIso);",
  "Chicago days": "const counts = chicagoDaysBetween(s.date, asOf) <= 0;",
  "a sort with a comparator": "const first = rows.map((m) => m.date).sort(compareAsc)[0];",
  "cache age arithmetic": "const fresh = Date.now() - hit.at < TTL_MS;",
  "a numeric bound": "const early = range.start < 3;",
  "an unrelated field": "const more = a.quantity > b.quantity;",
};

Deno.test("no-datetime-text-order reports each way a stored datetime is ordered as text", () => {
  for (const [name, source] of Object.entries(REPORTED)) assertEquals(hits(source), 1, name);
});

Deno.test("no-datetime-text-order leaves the correct comparisons alone", () => {
  for (const [name, source] of Object.entries(ALLOWED)) assertEquals(hits(source), 0, name);
});

Deno.test("the rule knows every ISO datetime field of every stored schema", () => {
  const stored = new Map<string, string>();
  for (const [collection, schema] of Object.entries(schemas)) {
    const { leaves, unhandled } = collectLeafPaths(schema);
    assertEquals(unhandled, [], `${collection}: the schema walk is incomplete`);
    for (const leaf of leaves) {
      if (leaf.format === "datetime") stored.set(leaf.path.split(".").at(-1)!.replace("[]", ""), `${collection}.${leaf.path}`);
    }
  }
  // Floor: an empty walk would pass the check below. One field from each factory.
  assert(stored.has("date") && stored.has("applied_from") && stored.has("delivery_start"), "the walk found no datetimes");
  const missing = [...stored].filter(([name]) => !DATETIME_FIELDS.has(name)).map(([, path]) => path);
  assertEquals(missing, [], "add these field names to DATETIME_FIELDS, here and in api-cloudrun's copy");
});

Deno.test("deno.json loads the rule", async () => {
  const config = JSON.parse(await Deno.readTextFile(new URL("../deno.json", import.meta.url)));
  assert(config.lint.plugins?.includes("./scripts/lint/datetimeTextOrder.ts"));
  assert(!config.lint.rules?.exclude?.includes("cfs/no-datetime-text-order"));
});
