/**
 * **Every key of an invoice line and a bill line, with its three answers**
 * (core#139): does settling the document freeze it, who states it, and what does a
 * resync from the order or purchase do to it?
 *
 * Each question already has an author: `INVOICE_FIELD_FREEZE`, the input schema
 * (with `server_owned`), and the resync. This restates them in ONE place so that a
 * new key cannot be added without someone answering all three: the records are
 * keyed on the interfaces, so the file does not compile until it is listed, and
 * every answer is checked against its author below.
 *
 * ⚠️ It is a test and not an export on purpose: the two `…_ONLY_ITEM_FIELDS`
 * lists say why a policy list must not become a public surface.
 */
import { assert, assertEquals } from "@std/assert";
import {
  INVOICE_FIELD_CLASSES,
  INVOICE_FIELD_FREEZE,
  InvoiceDocLineItem,
  type InvoiceDocLineItemType,
  type InvoiceFieldClass,
  type PurchaseDocumentItem,
  PurchaseDocumentProductItemSchema,
  PurchaseDocumentReplacementItemSchema,
  PurchaseDocumentServiceItemSchema,
  type Side,
} from "../src/schemas/mod.ts";
import { resyncInvoiceLines } from "../src/utils/invoices.ts";
import { resyncPurchaseBillLines } from "../src/utils/purchase-documents.ts";
import { fid, legUid } from "./helpers/ids.ts";
import { FIXED_REF } from "./helpers/formulas.ts";
import { payableLine } from "./helpers/payable.ts";
import { billProductLine, invoiceLine, orderLine, billProductLineInput, billReplacementLineInput, billServiceLineInput, invoiceLineInput } from "./helpers/lines.ts";

interface LineKey {
  /** The class that freezes it, or why no class does. */
  freeze: InvoiceFieldClass | { none: string };
  /**
   * `client` states it; `echo`: a client sends it back and may not change it
   * (`server_owned`); `server` authors it and no input carries it.
   */
  stated_by: "client" | "echo" | "server";
  /**
   * A resync `carries` the document's own value, `projects` the initiator line's, or
   * `resets` it to empty. `identity`: the row's own key. `credit_only`: no bill
   * line holds it.
   */
  resync: "carries" | "projects" | "resets" | "identity" | "credit_only";
}

/** Every key of every arm: `keyof` of a union is only the keys its arms share. */
type KeysOf<T> = T extends unknown ? keyof T : never;

const ROW = { none: "the row's identity: a changed one is a removed and an added line, which `line_money` refuses" };
const LABEL = { none: "a fact about the line that changes no amount and that Xero is not sent" };
const LINEAGE = { none: "says which units of which source line these are; the money it decides is compared through `price`" };
const LINK = { none: "an external id, written by its own integration" };

const INVOICE_LINE: Readonly<Record<keyof InvoiceDocLineItemType, LineKey>> = {
  uid: { freeze: ROW, stated_by: "client", resync: "identity" },
  type: { freeze: ROW, stated_by: "client", resync: "projects" },
  path: { freeze: ROW, stated_by: "client", resync: "identity" },
  name: { freeze: "text", stated_by: "client", resync: "projects" },
  description: { freeze: "text", stated_by: "client", resync: "projects" },
  quantity: { freeze: "line_money", stated_by: "client", resync: "projects" },
  price: { freeze: "line_money", stated_by: "client", resync: "projects" },
  // Frozen by its class and not compared by the money judge: what it does to the
  // money is compared through `price.taxes`.
  uid_tax_class: { freeze: "line_money", stated_by: "server", resync: "projects" },
  uid_tax_class_override: { freeze: "line_money", stated_by: "client", resync: "projects" },
  ledger_account: { freeze: "ledger_account", stated_by: "client", resync: "projects" },
  uid_tracking_category: { freeze: "tracking", stated_by: "client", resync: "projects" },
  zero_priced: { freeze: LABEL, stated_by: "client", resync: "projects" },
  quantity_per_parent: { freeze: LABEL, stated_by: "client", resync: "projects" },
  exchanged_for: { freeze: LABEL, stated_by: "client", resync: "projects" },
  crms_id: { freeze: LINK, stated_by: "server", resync: "carries" },
  substituted_for: { freeze: LINEAGE, stated_by: "client", resync: "carries" },
  out_of_service: { freeze: LINEAGE, stated_by: "client", resync: "carries" },
  path_source_item: { freeze: LINEAGE, stated_by: "client", resync: "resets" },
  units_from: { freeze: LINEAGE, stated_by: "echo", resync: "resets" },
};

const CREDIT = { none: "a supplier credit line's only; a bill line is refused one" };
const BILL_LINE: Readonly<Record<KeysOf<PurchaseDocumentItem>, LineKey>> = {
  uid: { freeze: ROW, stated_by: "client", resync: "identity" },
  type: { freeze: ROW, stated_by: "client", resync: "projects" },
  path: { freeze: ROW, stated_by: "client", resync: "identity" },
  name: { freeze: "text", stated_by: "client", resync: "projects" },
  description: { freeze: "text", stated_by: "client", resync: "projects" },
  quantity: { freeze: "line_money", stated_by: "client", resync: "projects" },
  amount_cents: { freeze: "line_money", stated_by: "server", resync: "projects" },
  price: { freeze: "line_money", stated_by: "client", resync: "projects" },
  uid_tax_class: { freeze: "line_money", stated_by: "server", resync: "projects" },
  uid_tax_class_override: { freeze: "line_money", stated_by: "client", resync: "projects" },
  ledger_account: { freeze: "ledger_account", stated_by: "client", resync: "projects" },
  uid_tracking_category: { freeze: "tracking", stated_by: "client", resync: "projects" },
  zero_priced: { freeze: LABEL, stated_by: "client", resync: "projects" },
  quantity_per_parent: { freeze: LABEL, stated_by: "client", resync: "projects" },
  exchanged_for: { freeze: LABEL, stated_by: "client", resync: "projects" },
  xero_line_id: { freeze: LINK, stated_by: "server", resync: "carries" },
  substituted_for: { freeze: LINEAGE, stated_by: "client", resync: "carries" },
  // The records are the purchase line's on this side, so a resync takes them from it.
  out_of_service: { freeze: LINEAGE, stated_by: "client", resync: "projects" },
  path_source_item: { freeze: LINEAGE, stated_by: "echo", resync: "resets" },
  units_from: { freeze: LINEAGE, stated_by: "server", resync: "resets" },
  uid_billing: { freeze: CREDIT, stated_by: "server", resync: "credit_only" },
  path_billing_item: { freeze: CREDIT, stated_by: "server", resync: "credit_only" },
  reverses_billing: { freeze: CREDIT, stated_by: "server", resync: "credit_only" },
};

type Shape = Record<string, { meta(): Record<string, unknown> | undefined }>;
// cast: the exports are annotated ZodType<T>, which hides the z.strictObject `.shape` they really are
const shapeOf = (schema: unknown) => (schema as { shape: Shape }).shape;
const shapes = (...schemas: unknown[]): Shape => Object.assign({}, ...schemas.map(shapeOf));

// ── one probe row per side: every key distinct on the document and on the initiator ──

const U = fid("product");
const S = fid("scope");
const D = legUid("leg");
const price = (each: number, cents: number) => ({
  price_formula: FIXED_REF, rates: [{ rate_key: "flat", amount_cents: each }], counts: [{ rate_key: "flat", num: 1, den: 1 }], base_percent: null, stated_cents: cents,
  subtotal_cents: cents, subtotal_discounted_cents: cents, discount: null, taxes: [], total_cents: cents,
});
// Stated, so a bill's amount is its purchase line's; a rated one's is the pricer's, after the resync.
/** A row whose every value names `n`, so the output says whose value it took. */
const marked = (n: 1 | 2, path: string[]) => ({
  uid: U, type: n === 1 ? "sale" as const : "rental" as const, path, name: `name${n}`, description: `text${n}`, quantity: n, price: price(n * 100, n * n * 100), amount_cents: n * n * 100,
  uid_tax_class: `class${n}`, uid_tax_class_override: `override${n}`, ledger_account: n === 1 ? 4000 as const : 4100 as const, uid_tracking_category: `track${n}`,
  zero_priced: n === 1, quantity_per_parent: n, crms_id: n, xero_line_id: `x${n}`, units_from: n,
  exchanged_for: [{ path: [D, `e${n}`], quantity: 1, reason: "damaged" as const }], substituted_for: [{ path: [D, `s${n}`], quantity: 1 }],
  out_of_service: [{ uid: `record${n}`, quantity: n }], path_source_item: [D, `m${n}`],
});
const stored = marked(1, [S, D, U]);
const source = marked(2, [D, U]);
// A purchase line also states its replacement price.
const purchased = { ...source, price: { ...source.price, replacement_cents: null } };
const storedRow: Record<string, unknown> = { ...stored };
const sourceRow: Record<string, unknown> = { ...source };
const comparable = (key: string, value: unknown) =>
  JSON.stringify(key === "price" && typeof value === "object" && value !== null && "subtotal_cents" in value ? value.subtotal_cents : value ?? null);

const SIDES: Record<Side, { answers: Readonly<Record<string, LineKey>>; stored: Shape; inputs: object[]; resync: (key: string) => object }> = {
  receivable: {
    answers: INVOICE_LINE,
    stored: shapes(InvoiceDocLineItem),
    inputs: [invoiceLineInput()],
    resync: () => resyncInvoiceLines([invoiceLine(stored)], [orderLine(source)], S, [[S, D, U]])[0],
  },
  payable: {
    answers: BILL_LINE,
    stored: shapes(PurchaseDocumentProductItemSchema, PurchaseDocumentServiceItemSchema, PurchaseDocumentReplacementItemSchema),
    inputs: [billProductLineInput("sale"), billServiceLineInput(), billReplacementLineInput()],
    // Only a `replacement` line holds records, so that key is asked of one.
    resync: (key) =>
      resyncPurchaseBillLines([billProductLine({ ...stored, type: "sale" })], { uid: S, items: [key === "out_of_service" ? payableLine("replacement", { ...purchased, type: "replacement" }) : payableLine("rental", { ...purchased, type: "rental" })] }, [[S, D, U]])[0],
  },
};

for (const side of ["receivable", "payable"] as const) {
  const probe = SIDES[side];
  Deno.test(`${side}: the census lists exactly the stored line's keys`, () => {
    assertEquals(Object.keys(probe.answers).sort(), Object.keys(probe.stored).sort());
  });

  Deno.test(`${side}: every freeze answer is INVOICE_FIELD_FREEZE's`, () => {
    const live: Record<string, InvoiceFieldClass> = {};
    for (const cls of INVOICE_FIELD_CLASSES) for (const key of INVOICE_FIELD_FREEZE[cls].members[side]) if (key in probe.stored) live[key] = cls;
    const stated = Object.fromEntries(Object.entries(probe.answers).flatMap(([k, a]) => typeof a.freeze === "string" ? [[k, a.freeze]] : []));
    assertEquals(stated, live);
  });

  Deno.test(`${side}: who states each key is the input schema's and server_owned's answer`, () => {
    const input = new Set(probe.inputs.flatMap((row) => Object.keys(row)));
    assert(input.size > 10, "the input rows state their keys");
    for (const [key, answer] of Object.entries(probe.answers)) {
      const live = !input.has(key) ? "server" : probe.stored[key].meta()?.server_owned === true ? "echo" : "client";
      assertEquals(answer.stated_by, live, key);
    }
  });

  Deno.test(`${side}: what a resync does to each key is what it does`, () => {
    for (const [key, answer] of Object.entries(probe.answers)) {
      const out: Record<string, unknown> = { ...probe.resync(key) };
      if (answer.resync === "identity") {
        assertEquals(comparable(key, out[key]), comparable(key, storedRow[key]), key);
        continue;
      }
      if (answer.resync === "credit_only") {
        assertEquals(key in out, false, key);
        continue;
      }
      const [was, from, now] = [storedRow, sourceRow, out].map((r) => comparable(key, r[key]));
      assert(was !== from, `the probe cannot tell ${key} apart`);
      assertEquals(answer.resync, now === was ? "carries" : now === from ? "projects" : "resets", key);
    }
  });
}
