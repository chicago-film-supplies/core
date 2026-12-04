/**
 * The custody documents' W2 fields (custody rulings 215, 241; billing rulings
 * 267, 285), asserted on BOTH twins by one table: the receipt and the
 * fulfillment each require `uid_store`, `date` and `date_fs`, and each line
 * requires `stock_method` and `billing_lines`.
 *
 * ⚠️ A fixture built by `getTestDoc` states every key, so it cannot show that a
 * key is REQUIRED (`core/CLAUDE.md` § *Seeding*). Each arm drops exactly ONE key
 * and requires the parse to name exactly it.
 */
import { assert, assertEquals } from "@std/assert";
import type { z } from "zod";
import {
  BillingLineRefList,
  FulfillmentLineItem,
  FulfillmentSchema,
  PurchaseReceiptLineItem,
  PurchaseReceiptSchema,
} from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const NOW = { now: mockTimestamp };

/**
 * For each of `keys`, the issue paths a parse of `doc` with that ONE key
 * dropped reports. Typed over the schema, so a misspelt key is a compile error.
 */
function requires<T extends object>(schema: z.ZodType<T>, doc: T, keys: readonly (keyof T & string)[]): void {
  assertEquals(schema.safeParse(doc).success, true, "parses as built");
  for (const key of keys) {
    const rest = Object.fromEntries(Object.entries(doc).filter(([k]) => k !== key));
    const r = schema.safeParse(rest);
    assertEquals(r.success ? [] : r.error.issues.map((i) => i.path.join(".")), [key], `without ${key}`);
  }
}

Deno.test("custody documents: both twins require uid_store, date and date_fs", () => {
  requires(FulfillmentSchema, getTestDoc(FulfillmentSchema, {}, NOW), ["uid_store", "date", "date_fs"]);
  requires(PurchaseReceiptSchema, getTestDoc(PurchaseReceiptSchema, {}, NOW), ["uid_store", "date", "date_fs"]);
});

Deno.test("custody lines: both twins require stock_method and billing_lines, [] off a projected row", () => {
  const fulfillment = getTestDoc(FulfillmentLineItem, { type: "rental" });
  const receipt = getTestDoc(PurchaseReceiptLineItem, { type: "rental" });
  assertEquals(fulfillment.billing_lines, []);
  assertEquals(receipt.billing_lines, []);
  requires(FulfillmentLineItem, fulfillment, ["stock_method", "billing_lines"]);
  requires(PurchaseReceiptLineItem, receipt, ["stock_method", "billing_lines"]);
});

Deno.test("billing_lines: unique by (uid_billing, path_billing_item); the same path on two billing documents is two entries", () => {
  const INV_A = "A".repeat(20);
  const INV_B = "B".repeat(20);
  const path = ["00000000-0000-4000-8000-000000000000", "C".repeat(20)];
  assert(BillingLineRefList.safeParse([
    { uid_billing: INV_A, path_billing_item: path },
    { uid_billing: INV_B, path_billing_item: path },
  ]).success);
  const dup = BillingLineRefList.safeParse([
    { uid_billing: INV_A, path_billing_item: path },
    { uid_billing: INV_A, path_billing_item: [...path] },
  ]);
  assert(!dup.success, "a repeated pointer is refused");
  assertEquals(dup.error.issues.map((i) => i.path.join(".")), ["1"]);
  assert(!BillingLineRefList.safeParse([{ uid_billing: INV_A, path_billing_item: [] }]).success, "an empty path points at nothing");
});
