/**
 * The receivable billing documents' W2 fields (billing rulings 273, 274). The
 * payable twins (bill, supplier credit) are asserted in `tests/purchases.test.ts`
 * with the same arms, over its hand-built fixtures: `getTestDoc` cannot build
 * either, because their cross-field refines are not derivable from structure.
 *
 * ⚠️ A fixture built by `getTestDoc` states every key, so it cannot show that a
 * key is REQUIRED (`core/CLAUDE.md` § *Seeding*). Each arm drops exactly ONE key
 * and requires the parse to name exactly it.
 */
import { assertEquals } from "@std/assert";
import type { z } from "zod";
import { CreditNoteSchema, InvoiceSchema } from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const NOW = { now: mockTimestamp };

function paths<T>(schema: z.ZodType<T>, doc: unknown): string[] {
  const r = schema.safeParse(doc);
  return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
}

function requires<T extends object>(schema: z.ZodType<T>, doc: T, keys: readonly (keyof T & string)[]): void {
  assertEquals(paths(schema, doc), [], "parses as built");
  for (const key of keys) {
    const rest = Object.fromEntries(Object.entries(doc).filter(([k]) => k !== key));
    assertEquals(paths(schema, rest), [key], `without ${key}`);
  }
}

Deno.test("receivable billing: invoice and credit note require uid_thread; the invoice requires due_date and its mirror (billing ruling 274)", () => {
  requires(InvoiceSchema, getTestDoc(InvoiceSchema, {}, NOW), ["uid_thread", "due_date", "due_date_fs"]);
  requires(CreditNoteSchema, getTestDoc(CreditNoteSchema, {}, NOW), ["uid_thread"]);
});

function creditRole<T extends { query_by_sources: string[] }>(schema: z.ZodType<T>, doc: T): void {
  assertEquals(paths(schema, doc), [], "parses as built");
  assertEquals(paths(schema, { ...doc, status: "draft" }), ["status"], "a credit has no draft");
  assertEquals(paths(schema, { ...doc, query_by_sources: [...doc.query_by_sources, "orders:x"] }), ["query_by_sources"]);
  assertEquals(paths(schema, { ...doc, remaining_credit_cents: -1 }), ["remaining_credit_cents"]);
}

Deno.test("credit role (credit note): no draft, the sources mirror, the balance bounds (billing ruling 273)", () => {
  creditRole(CreditNoteSchema, getTestDoc(CreditNoteSchema, {}, NOW));
});
