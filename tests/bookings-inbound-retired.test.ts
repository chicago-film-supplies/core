/**
 * **`bookings-inbound` is retired as a collection** (custody unification W2
 * C13, ruling 233): both ladders' bookings are one collection, `bookings`.
 *
 * Before C13, these registry schemas admitted the string `"bookings-inbound"`
 * somewhere in their tree — a `DocSource` collection, an out-of-service
 * `sources[]` entry, a movement's counterpart reference. Measured by running
 * {@link namesValue} over the registry of the commit before C13 (an archive of
 * `86b69820`, 2026-12-04):
 *
 *   card(s), comment(s), credit-note(s), out-of-service, purchase-credit(s),
 *   recurrence(s), thread(s), transaction(s)
 *
 * After it, none does. The list is kept as a literal so the test says what moved,
 * not just that nothing names it now: if a walk that stopped reaching these trees
 * reported "none", the planted case below would fail first.
 *
 * ⚠️ The walk reads schema DEFINITIONS, so a string a `superRefine` closure
 * compares against is invisible to it; `CFS_SOURCE_COLLECTIONS` is checked
 * directly for that reason.
 *
 * `utils/bookings-inbound.ts` is a MODULE of inbound-ladder helpers, not the
 * collection, and keeps its name.
 */
import { assert, assertEquals } from "@std/assert";
import { z } from "zod";
import { CFS_SOURCE_COLLECTIONS, schemas } from "../src/schemas/mod.ts";

const RETIRED = "bookings-inbound";

/** The registry keys that named the retired collection before C13 (see the module header). */
const NAMED_IT_BEFORE_C13: readonly string[] = [
  "card", "cards", "comment", "comments", "credit-note", "credit-notes", "out-of-service",
  "purchase-credit", "purchase-credits", "recurrence", "recurrences", "thread", "threads",
  "transaction", "transactions",
];

/** Does any enum member, literal or default in `node`'s Zod definition tree equal `needle`? */
function namesValue(node: unknown, needle: string, seen: Set<unknown> = new Set()): boolean {
  if (typeof node === "string") return node === needle;
  if (node === null || typeof node !== "object") return false;
  if (seen.has(node)) return false;
  seen.add(node);
  if (Array.isArray(node)) return node.some((v) => namesValue(v, needle, seen));
  if (node instanceof Set) return [...node].some((v) => namesValue(v, needle, seen));
  const zod: unknown = "_zod" in node ? node._zod : undefined;
  if (typeof zod === "object" && zod !== null && "def" in zod) return namesValue(zod.def, needle, seen);
  if (zod !== undefined) return false;
  return Object.values(node).some((v) => namesValue(v, needle, seen));
}

Deno.test("the walk finds the retired name where it is planted (so an empty answer below is real)", () => {
  const planted = z.strictObject({
    source: z.strictObject({ collection: z.enum(["orders", RETIRED]), uid: z.string() }),
    sources: z.array(z.strictObject({ collection: z.literal(RETIRED) })),
  });
  assert(namesValue(planted, RETIRED));
  assert(namesValue(z.array(z.literal(RETIRED)).optional(), RETIRED), "through wrappers");
  assert(!namesValue(z.strictObject({ collection: z.enum(["orders", "bookings"]) }), RETIRED), "the near miss");
  // And the walk still reaches the trees that named it: the same schemas name `bookings`.
  const registry: Readonly<Record<string, unknown>> = schemas;
  for (const key of NAMED_IT_BEFORE_C13) {
    assert(namesValue(registry[key], "bookings"), `${key} no longer reaches its collection vocabulary`);
  }
});

Deno.test("no registry schema names `bookings-inbound` after C13, and the registry has no such key", () => {
  const naming = Object.entries(schemas).filter(([, schema]) => namesValue(schema, RETIRED)).map(([k]) => k);
  assertEquals(naming, [], `named before C13: ${NAMED_IT_BEFORE_C13.join(", ")}`);
  assert(!(RETIRED in schemas));
  assert(!CFS_SOURCE_COLLECTIONS.some((c: string) => c === RETIRED));
});
