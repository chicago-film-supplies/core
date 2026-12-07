/**
 * **The one billing row** (billing ruling 275): an invoice line, a credit-note
 * line, a bill line and a supplier-credit line are the same row, a credit being
 * a billing row of sign −1 that also names the row it credits
 * ({@link CreditRowCore}). The shared head, posting, tax and unit keys are one
 * instance each (`schemas/_items.ts`, `schemas/_line-money.ts`).
 *
 * Every key one side's row has and the other's lacks is an entry in
 * {@link BILLING_ROW_CELLS}. `tests/billing-row.test.ts` reads the stored schemas
 * and fails on a difference that is not declared, or a declared one that is gone.
 *
 * @module
 */
import { z } from "zod";
import { FirestoreId, ItemUid } from "./_uid.ts";
import type { SharedLineType } from "./side.ts";
import type { SidedCell } from "./sided.ts";

/**
 * What a credit row states beyond a billing row: the billing row it credits, by
 * document and path (both `null` on a line that names none), and whether it
 * un-bills what it credits. A payable bill and credit share one row shape, so
 * there the keys are optional and the document's check requires or refuses them.
 */
export const CreditRowCore: {
  uid_billing: z.ZodNullable<z.ZodType<string>>;
  path_billing_item: z.ZodNullable<z.ZodArray<z.ZodType<string>>>;
  reverses_billing: z.ZodBoolean;
} = {
  uid_billing: FirestoreId.nullable(),
  path_billing_item: z.array(ItemUid).min(1).nullable(),
  reverses_billing: z.boolean(),
};

/** A cell key of {@link BILLING_ROW_CELLS}: the role, then the row key (`price.` for a price key). */
export type BillingRowKey = `${"billing" | "credit"}:${string}`;

const EVERY_LINE: readonly SharedLineType[] = ["sale", "rental", "service", "replacement"];
const PRODUCT_LINES: readonly SharedLineType[] = ["sale", "rental"];

const PERCENT_FEE = "a percent-of-total fee is CFS's own charge; a supplier states its charges as money";
const STATED_NET = "a supplier states a line's total, so a payable row stores it; a receivable row's money is priced from its rates";
const LINKED_LINE = "only a supplier's document can be linked from Xero, and a tracking edit addresses a linked line by its Xero id";
const CUSTODY_ONLY =
  "only a Buy or Subrent line brings units in, so only those can be substituted or exchanged; the receivable row keeps one shape for every type and states []";
const READ_OFF_THE_INVOICE = "a credit note is priced from the invoice row it points at, which states this; a note imported from Xero points at none";

/**
 * **Every key the two sides' billing rows differ on, and why** — the value is the
 * shared line types whose row carries it. A key absent here is on both sides'
 * rows, on the same line types.
 */
export const BILLING_ROW_CELLS: Readonly<Record<BillingRowKey, SidedCell<readonly SharedLineType[]>>> = {
  "billing:crms_id": {
    only: "receivable",
    value: EVERY_LINE,
    kind: "business",
    reason: "invoices were imported from CRMS and bills never were",
  },
  "billing:price.base_percent": { only: "receivable", value: EVERY_LINE, kind: "business", reason: PERCENT_FEE },
  "billing:amount_cents": { only: "payable", value: EVERY_LINE, kind: "business", reason: STATED_NET },
  "billing:xero_line_id": { only: "payable", value: EVERY_LINE, kind: "xero_forced", reason: LINKED_LINE },
  "billing:substituted_for": { receivable: EVERY_LINE, payable: PRODUCT_LINES, kind: "business", reason: CUSTODY_ONLY },
  "billing:exchanged_for": { receivable: EVERY_LINE, payable: PRODUCT_LINES, kind: "business", reason: CUSTODY_ONLY },
  "billing:out_of_service": {
    receivable: EVERY_LINE,
    payable: ["replacement"],
    kind: "business",
    reason: "a supplier bills CFS only for a lost or damaged unit, on a replacement line; CFS also bills cleaning and maintenance, on a service line",
  },
  "credit:source_ledger_account": {
    only: "receivable",
    value: EVERY_LINE,
    kind: "business",
    reason: "a customer credit may post away from the revenue it reverses (a bad debt to 6900), so it records both accounts",
  },
  "credit:price.base_percent": { only: "receivable", value: EVERY_LINE, kind: "business", reason: PERCENT_FEE },
  "credit:amount_cents": { only: "payable", value: EVERY_LINE, kind: "business", reason: STATED_NET },
  "credit:xero_line_id": { only: "payable", value: EVERY_LINE, kind: "xero_forced", reason: LINKED_LINE },
  "credit:substituted_for": { receivable: EVERY_LINE, payable: PRODUCT_LINES, kind: "business", reason: CUSTODY_ONLY },
  "credit:exchanged_for": { receivable: EVERY_LINE, payable: PRODUCT_LINES, kind: "business", reason: CUSTODY_ONLY },
  "credit:out_of_service": { only: "payable", value: ["replacement"], kind: "business", reason: READ_OFF_THE_INVOICE },
  "credit:path_source_item": { only: "payable", value: EVERY_LINE, kind: "business", reason: READ_OFF_THE_INVOICE },
  "credit:zero_priced": { only: "payable", value: EVERY_LINE, kind: "business", reason: READ_OFF_THE_INVOICE },
  "credit:quantity_per_parent": { only: "payable", value: EVERY_LINE, kind: "business", reason: READ_OFF_THE_INVOICE },
  "credit:uid_tax_class": { only: "payable", value: EVERY_LINE, kind: "business", reason: READ_OFF_THE_INVOICE },
  "credit:uid_tax_class_override": { only: "payable", value: EVERY_LINE, kind: "business", reason: READ_OFF_THE_INVOICE },
  "credit:price.taxes_base": { only: "payable", value: EVERY_LINE, kind: "business", reason: READ_OFF_THE_INVOICE },
};
