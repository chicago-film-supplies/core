/**
 * **One billing row** (billing ruling 275): an invoice, a credit note, a bill and
 * a supplier credit carry the same row, and every key one side's row has and the
 * other's lacks is an entry in `BILLING_ROW_CELLS`, with its reason. Read off the
 * stored schemas, so a key added to one side fails here until the other side has
 * it or the difference is declared.
 */
import { assert, assertEquals } from "@std/assert";
import { BILLING_ROW_CELLS, CreditRowCore, isSideDifference, schemas, SHARED_LINE_TYPES, SIDE_COLLECTIONS, sidedValue, type SharedLineType, type Side } from "../src/schemas/mod.ts";

const ROLES = ["billing", "credit"] as const;
const SIDES = ["receivable", "payable"] as const;

/** Peel wrappers until the node holds `key`. */
// deno-lint-ignore no-explicit-any
function peel(node: any, key: "shape" | "element" | "options"): any {
  let n = node;
  for (let i = 0; i < 12 && n && !n._zod.def[key]; i++) n = n._zod.def.innerType ?? n._zod.def.in ?? n._zod.def.schema;
  return n?._zod.def[key];
}

/** Every key of the row arm one line type takes, `price.` keys included. */
function rowKeys(role: typeof ROLES[number], side: Side, type: SharedLineType): string[] {
  const collection = SIDE_COLLECTIONS[side][role];
  const arms = peel(peel(peel(schemas[collection], "shape").items, "element"), "options");
  for (const arm of arms) {
    const shape = peel(arm, "shape");
    if (!shape.type.safeParse(type).success) continue;
    const keys = Object.keys(shape).filter((k) => k !== "price");
    // The payable arms are one shape for a bill and a credit; `checkPurchaseBill` refuses these on a bill.
    const credit = role === "billing" ? ["uid_billing", "path_billing_item", "reverses_billing"] : [];
    return [...keys.filter((k) => !credit.includes(k)), ...Object.keys(peel(shape.price, "shape")).map((k) => `price.${k}`)];
  }
  throw new Error(`${collection} has no ${type} row`);
}

/** `role:key` → the shared line types each side's row carries it on, where the two sides differ. */
function differences(): Map<string, Record<Side, string>> {
  const out = new Map<string, Record<Side, string>>();
  for (const role of ROLES) {
    const on = { receivable: new Map<string, string[]>(), payable: new Map<string, string[]>() };
    for (const side of SIDES) {
      for (const type of SHARED_LINE_TYPES) {
        for (const key of rowKeys(role, side, type)) on[side].set(key, [...(on[side].get(key) ?? []), type]);
      }
    }
    for (const key of new Set([...on.receivable.keys(), ...on.payable.keys()])) {
      const said = (side: Side) => (on[side].get(key) ?? []).join(", ");
      if (said("receivable") !== said("payable")) out.set(`${role}:${key}`, { receivable: said("receivable"), payable: said("payable") });
    }
  }
  return out;
}

/** The declared table in {@link differences}' shape. */
function declared(): Map<string, Record<Side, string>> {
  return new Map(
    Object.entries(BILLING_ROW_CELLS).map(([key, cell]) => {
      const said = (side: Side) => (sidedValue(cell, side) ?? []).join(", ");
      return [key, { receivable: said("receivable"), payable: said("payable") }];
    }),
  );
}
const sorted = (m: Map<string, Record<Side, string>>) => [...m].sort(([a], [b]) => a.localeCompare(b));

Deno.test("275: the two sides' billing and credit rows differ exactly where BILLING_ROW_CELLS says", () => {
  assertEquals(sorted(differences()), sorted(declared()));
  for (const [key, cell] of Object.entries(BILLING_ROW_CELLS)) assert(isSideDifference(cell), `${key} states no difference, so it needs no cell`);
});

Deno.test("275: the walk reaches the rows it compares", () => {
  for (const role of ROLES) {
    for (const side of SIDES) {
      for (const type of SHARED_LINE_TYPES) {
        const keys = rowKeys(role, side, type);
        for (const k of ["uid", "path", "name", "quantity", "ledger_account", "uid_tracking_category", "units_from", "price.rates", "price.stated_cents"]) {
          assert(keys.includes(k), `${side} ${role} ${type}: ${k}`);
        }
      }
      // A retired account or product key on any row is a defect on both sides at once, which the comparison cannot see.
      assertEquals(rowKeys(role, side, "sale").filter((k) => k.startsWith("coa_") || k === "xero_id"), [], `${side} ${role}`);
    }
  }
});

Deno.test("275: both credits state the row they credit, and no billing row does", () => {
  for (const side of SIDES) {
    const keys = rowKeys("credit", side, "sale");
    for (const k of Object.keys(CreditRowCore)) assert(keys.includes(k), `${side}: ${k}`);
  }
  const invoice = rowKeys("billing", "receivable", "sale");
  assertEquals(Object.keys(CreditRowCore).filter((k) => invoice.includes(k)), []);
});
