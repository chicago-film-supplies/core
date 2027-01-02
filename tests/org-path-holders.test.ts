/**
 * Every schema that holds an organization path uses `OrgPath`, found by walking the
 * schemas for the ENTRY's shape and never by a key's name: a statement file calls its
 * path `organization_path`, a cost rule's supplier is `provider`.
 *
 * The pinned list is also what a migration of the path's shape has to reach.
 */
import { assert, assertEquals } from "@std/assert";
import { z } from "zod";
import { collectLeafPaths, ORG_LEVELS, OrgPathNode, schemas, TEMPLATE_COLLECTION_SCHEMAS } from "../src/schemas/mod.ts";
import { supplierSnapshot } from "./helpers/payable.ts";

interface Def {
  type: string;
  innerType?: z.ZodType;
  in?: z.ZodType;
  shape?: Record<string, z.ZodType>;
  element?: z.ZodType;
  valueType?: z.ZodType;
  options?: z.ZodType[];
}
const defOf = (node: z.ZodType): Def => Reflect.get(Reflect.get(node, "_zod"), "def");

/** Is this an entry of an organization path? By shape, so a copy of the node is found too. */
function isPathEntry(node: z.ZodType): boolean {
  const level = defOf(node).shape?.level;
  return level !== undefined && ORG_LEVELS.every((l) => level.safeParse(l).success) && !level.safeParse("season").success;
}

/** Every array of path entries under `node`, by path. */
function pathArrays(node: z.ZodType, at = "", seen: z.ZodType[] = []): [string, z.ZodType][] {
  if (seen.includes(node)) return [];
  const next = [...seen, node];
  const d = defOf(node);
  if (d.element) return isPathEntry(d.element) ? [[at, node]] : pathArrays(d.element, `${at}[]`, next);
  if (d.shape) return Object.entries(d.shape).flatMap(([key, child]) => pathArrays(child, at ? `${at}.${key}` : key, next));
  if (d.options) return d.options.flatMap((option) => pathArrays(option, at, next));
  if (d.valueType) return pathArrays(d.valueType, `${at}.<key>`, next);
  const inner = d.innerType ?? d.in;
  return inner ? pathArrays(inner, at, next) : [];
}

const holders = (registry: object): Map<string, z.ZodType> =>
  new Map(
    Object.entries(registry)
      // The registry also lists each collection under its singular name.
      .filter(([name]) => !(`${name}s` in registry))
      .flatMap(([name, schema]) => pathArrays(schema).map(([path, node]): [string, z.ZodType] => [`${name}:${path}`, node])),
  );

const STORED = holders(schemas);
const RENDERED = holders(TEMPLATE_COLLECTION_SCHEMAS);

Deno.test("every stored organization path, by collection and field", () => {
  assertEquals([...STORED.keys()].sort(), [
    "bookings:organization.path",
    "cards:organization.path",
    "cards:purchases.supplier.path",
    "credit-notes:counterparty.path",
    "files:recipe.organization_path",
    "fulfillments:counterparty.path",
    "invoices:counterparty.path",
    "orders:counterparty.path",
    "organizations:path",
    "out-of-service:organization.path",
    "out-of-service:supplier.path",
    "products:cogs[].provider.path",
    "purchase-bills:counterparty.path",
    "purchase-credits:counterparty.path",
    "purchase-receipts:counterparty.path",
    "purchases:counterparty.path",
    "transactions:supplier.path",
    "units:serial_history[].supplier.path",
  ]);
});

const ORG = "aaaaaaaaaaaaaaaaaaaa";
const DEPT = "cccccccccccccccccccc";
const entry = (uid: string, level: string) => ({ uid, name: "Acme", level });

Deno.test("every holder, stored or rendered, accepts the path and refuses the old shape and an illegal level", () => {
  const all = [...STORED, ...RENDERED];
  assert(all.length > 25, `only ${all.length} holders were reached`);
  for (const [where, node] of all) {
    const ok = (value: unknown) => node.safeParse(value).success;
    assertEquals(ok([entry(ORG, "organization"), entry(DEPT, "department")]), true, where);
    assertEquals(ok([{ uid: ORG, name: "Acme" }]), false, `${where}: no level`);
    assertEquals(ok([{ uid: ORG, name: "Acme", derived: false }]), false, `${where}: the old shape`);
    assertEquals(ok([{ ...entry(ORG, "organization"), derived: false }]), false, `${where}: both`);
    // A bare `z.array(OrgPathNode)` passes every line above and fails here.
    assertEquals(ok([entry(ORG, "department")]), false, `${where}: a department at the top`);
  }
});

Deno.test("the walk finds a bare array of entries, which the check above then refuses", () => {
  const planted = holders({ planted: z.strictObject({ anywhere: z.array(OrgPathNode).nullable() }) });
  assertEquals([...planted.keys()], ["planted:anywhere"]);
  assertEquals(planted.get("planted:anywhere")?.safeParse([entry(ORG, "department")]).success, true);
});

Deno.test("every supplier copy refuses the old `{ uid, name }`, and its name is masked in logs", () => {
  const copies = ["cards:purchases.supplier", "out-of-service:supplier", "products:cogs[].provider", "transactions:supplier", "units:serial_history[].supplier"];
  for (const copy of copies) assert(STORED.has(`${copy}.path`), copy);
  const supplier = supplierSnapshot({ uid: ORG, name: "Vision" });
  assertEquals(supplier.path, [{ uid: ORG, name: "Vision", level: "organization" }]);

  for (const collection of ["cards", "out-of-service", "products", "transactions", "units"] as const) {
    const names = collectLeafPaths(schemas[collection], { inherit: ["pii"] }).leaves
      .filter((leaf) => /(supplier|provider)\.path\[\]\.name$/.test(leaf.path));
    assert(names.length > 0, collection);
    for (const leaf of names) assertEquals(leaf.meta.pii, "mask", `${collection}:${leaf.path}`);
  }
});
