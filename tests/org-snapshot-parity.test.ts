/**
 * Every organization snapshot shares ONE instance of `uid` and `path`.
 *
 * `OrgSnapshotCore` (`schemas/common.ts`) declares the two keys every snapshot
 * carries: the document snapshot on orders, invoices and credit notes,
 * plus the fulfillment, card, booking and out-of-service ones. Until it existed
 * each re-declared the pair, and the document snapshot declared its own `path`,
 * a node structurally identical to `OrderDerivedOrgPath` and unrelated to it in
 * `z.globalRegistry`. "The fulfillment's organization is a subset of the
 * order's" held only because two literals happened to agree.
 *
 * 🔴 **Instance identity, not structural equality, and a spread does not retire
 * it.** `{ ...OrgSnapshotCore, path: z.array(OrgPathNode) }` compiles and the
 * later key silently wins, carrying none of the base's `.meta()` (`column`,
 * `label`, the `pii` on `OrgPathNode.name` reached through it). Only `===` sees
 * that, which is the `tests/item-shape-parity.test.ts` argument one level up.
 *
 * Reached through the PUBLIC collection schemas, so what is checked is what a
 * consumer parses with.
 */
import { assert, assertEquals } from "@std/assert";
import { z } from "zod";
import { OrgPathNode, OrgSnapshotCore } from "../src/schemas/common.ts";
import { buildSupplierSnapshot, schemas, SIDE_OF_COLLECTION, SupplierSnapshot, UpdateInvoiceInput, UpdateOrderInput, UpdatePurchaseBillInput, UpdatePurchaseInput } from "../src/schemas/mod.ts";

const SNAPSHOT_HOLDERS = [
  "orders",
  "invoices",
  "credit-notes",
  "fulfillments",
  "cards",
  "bookings",
  "out-of-service",
] as const;

/** Peel optional / nullable / default / pipe wrappers down to the object node. */
// deno-lint-ignore no-explicit-any
function objectShape(node: any, where: string): Record<string, unknown> {
  let n = node;
  for (let i = 0; i < 10 && n._zod.def.type !== "object"; i++) {
    n = n._zod.def.innerType ?? n._zod.def.in ?? n._zod.def.schema;
    assert(n !== undefined, `${where}: no object under the wrappers`);
  }
  assertEquals(n._zod.def.type, "object", `${where}: not an object`);
  return n._zod.def.shape;
}

/** The two shared keys a snapshot shape does NOT take from `OrgSnapshotCore`. */
function shadowed(shape: Record<string, unknown>): string[] {
  return (["uid", "path"] as const).filter((k) => shape[k] !== OrgSnapshotCore[k]);
}

Deno.test("org snapshot parity: every holder's organization takes uid and path from OrgSnapshotCore", () => {
  const checked: string[] = [];
  for (const collection of SNAPSHOT_HOLDERS) {
    // deno-lint-ignore no-explicit-any
    const root = (schemas as Record<string, any>)[collection]; // cast: indexing the schema barrel by a runtime collection name
    assert(root !== undefined, `${collection} is not in the schemas registry`);
    const shape = objectShape(root, collection);
    // The sided documents name it `counterparty` (ruling 50), the rest `organization`.
    assertEquals("counterparty" in shape, collection in SIDE_OF_COLLECTION, collection);
    const org = shape.counterparty ?? shape.organization;
    assert(org !== undefined, `${collection} carries no organization`);
    assertEquals(shadowed(objectShape(org, collection)), [], `${collection} re-declares`);
    checked.push(collection);
  }
  // Not vacuous: a renamed collection would otherwise drop out of the loop silently.
  assertEquals(checked, [...SNAPSHOT_HOLDERS]);
});

Deno.test("org snapshot parity: the predicate catches a holder that shadows a shared key", () => {
  // The negative control. A structurally identical re-declaration is exactly
  // what `DocumentOrganizationSnapshot.path` was, and it must read as shadowed.
  const shadowing = z.strictObject({ ...OrgSnapshotCore, path: z.array(OrgPathNode).min(1).max(3) });
  assertEquals(shadowed(objectShape(shadowing, "planted")), ["path"]);
  const spreadOnly = z.strictObject({ ...OrgSnapshotCore, crms_id: z.int().nullable() });
  assertEquals(shadowed(objectShape(spreadOnly, "planted")), []);
});

Deno.test("ruling 50: all eight sided documents name their counterparty by one key, and none keeps the old one", () => {
  for (const collection of Object.keys(SIDE_OF_COLLECTION)) {
    // deno-lint-ignore no-explicit-any
    const shape = objectShape((schemas as Record<string, any>)[collection], collection); // cast: indexing the schema barrel by a runtime collection name
    assertEquals(["counterparty", "organization", "supplier"].filter((k) => k in shape), ["counterparty"], collection);
    const keys = Object.keys(objectShape(shape.counterparty, collection));
    assertEquals(keys.slice(0, 2), ["uid", "path"], `${collection}: the shared half leads`);
  }
});

Deno.test("ruling 50: a supplier is a chain of one that ends at itself", () => {
  const sup = buildSupplierSnapshot({ uid: "testsupp100000000000", name: "Vision" });
  assertEquals(sup, { uid: "testsupp100000000000", path: [{ uid: "testsupp100000000000", name: "Vision", derived: false }] });
  assert(SupplierSnapshot.safeParse(sup).success);
  assert(!SupplierSnapshot.safeParse({ ...sup, path: [] }).success);
  assert(!SupplierSnapshot.safeParse({ ...sup, path: [...sup.path, ...sup.path] }).success);
  assert(!SupplierSnapshot.safeParse({ ...sup, uid: "testsupp200000000000" }).success, "the chain ends at the supplier it names");
  assert(!SupplierSnapshot.safeParse({ uid: sup.uid, name: "Vision" }).success, "the old shape is refused");
});

Deno.test("ruling 50: an edit that re-addresses the document keeps its counterparty — the inputs strip what they do not declare", () => {
  const edit = { version: 1, counterparty: { uid: "testsupp200000000000" } };
  for (const [label, input] of [["order", UpdateOrderInput], ["invoice", UpdateInvoiceInput], ["purchase", UpdatePurchaseInput], ["bill", UpdatePurchaseBillInput]] as const) {
    const r = input.safeParse(edit);
    assertEquals(r.success && r.data.counterparty, edit.counterparty, label);
  }
});
