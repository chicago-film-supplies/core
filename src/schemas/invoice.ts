/**
 * Invoice document schema — Firestore collection: invoices
 */
import { z } from "zod";
import { checkEndpointMirrors } from "./_endpoint-mirrors.ts";
import { FirestoreId, ItemUid, OutOfServiceId, ThreadId, XeroId } from "./_uid.ts";
import { chicagoStartOfDay } from "./_datetime.ts";
import { DestinationSectionDividerArm, GroupDividerArm, OrderDividerArm } from "./_dividers.ts";
import { type COACodeType, ReceivableAccountCode } from "./chart-of-accounts.ts";
import { LineItemCore, LedgerPostingCore, ReceivableLedgerAccount, LineTaxCore } from "./_items.ts";
import { InvoiceFileKey, parseFileKey } from "./file-key.ts";
import {
  type RenderParamsContext,
  RenderParamsContextSchema,
} from "./template-version.ts";
import {
  ActorRef,
  type ActorRefType,
  checkItemPriceFormula,
  checkLinePrice,
  checkLinePriceInput,
  checkDueDate,
  checkZeroPricedAmount,
  checkZeroPricedComponents,
  DOC_LINE_ITEM_TYPES,
  type DocLineItemTypeType,
  DocumentOrganizationSnapshot,
  type DocumentOrganizationSnapshotType,
  FirestoreTimestamp,
  type FirestoreTimestampType,
  InvoiceStatusEnum,
  type InvoiceStatusType,
  isLineItemType,
  SubstitutedForList,
  type SubstitutedForEntryType,
  ExchangedForList,
  ExchangedForListInput,
  type ExchangedForEntryType,
  BilledOutOfServiceList,
  BilledOutOfServiceListInput,
  type OutOfServiceEntryType,
  outOfServiceEntries,
  outOfServiceLinkIssues,
  TimestampFields,
} from "./common.ts";
import {
  type PriceFormulaRef,
  PriceFormulaRefInput,
  PriceFormulaRefSchema,
  RateKey,
  RateSnapshotSchema,
  type RateSnapshotType,
  TierCountSchema,
  type TierCountType,
} from "./price-formula.ts";
import { checkItemsLineMoney, StatedCore, UnitsFromField } from "./_line-money.ts";
import { deriveInvoiceStatus, invoiceIsFrozen, isVoided } from "./_invoice-freeze.ts";
import type { FreezeEnforcement } from "./initiator-freeze.ts";
import type { SidedCell } from "./sided.ts";
import type {
  PurchaseBill,
  PurchaseDocumentProductItem,
  PurchaseDocumentReplacementItem,
  PurchaseDocumentServiceItem,
} from "./purchase-bill.ts";
import {
  billingExchangedForViolations,
  checkLeadingDivider,
  checkStoredEndpoints,
  DestinationPairCore,
  DestinationPairInputCore,
  type DestinationType,
  Discount,
  DiscountInput,
  type DiscountInputType,
  type DiscountType,
  type DocDestinationType,
  type OrderDocDestinationItemType,
  type OrderDocGroupItemType,
  PriceModifier,
  type PriceModifierType,
  TaxRef,
  type TaxRefType,
  TotalsCore,
} from "./order.ts";

export { type InvoiceStatusType } from "./common.ts";
const InvoiceStatus: z.ZodType<InvoiceStatusType> = InvoiceStatusEnum;

// ── Status contracts ────────────────────────────────────────────

/**
 * What one invoice status admits, on every axis anything in CFS asks about.
 *
 * Five hand-written status sets used to live in four repos, and three of them
 * were textually identical while a fourth looked identical and was not. As
 * columns they stop looking like duplicates of each other and start being
 * separate answers to separate questions — which is what makes collapsing them
 * safe where a naive merge was not.
 */
export interface InvoiceStatusContract {
  /**
   * Statuses an **operator** may move to via `PUT /invoices/{uid}`.
   *
   * **Not the legal transition graph**, and the distinction is load-bearing.
   * `deriveInvoiceStatus` produces `issued → part_paid → paid`, and both
   * `markInvoiceVoidedFromXero` and the CRMS void hook force `→ void` from any
   * state; none of those appear here, and all of them are correct. Applying
   * this column to a Xero-authoritative path would break it.
   */
  operator_moves: readonly InvoiceStatusType[];
  /**
   * Has the invoice **ever** reached Xero? `INVOICE_STATUSES \ {draft}`.
   *
   * `void` is a member and that is deliberate: `selectXeroInvoiceTwin` lets a
   * void CFS invoice adopt a VOIDED Xero twin, so excluding it would strand
   * every void invoice at `xero_id == null` and bury the exact divergence
   * `reconcile-xero-invoice-links.ts` exists to find.
   */
  reached_xero: boolean;
  /**
   * Is the invoice **currently** live in Xero — i.e. is a Xero counterpart
   * expected to exist and be non-VOIDED? The near-twin of `reached_xero`; the
   * two differ only on `void`, which is the whole reason both exist.
   */
  live_in_xero: boolean;
  /**
   * Is the embedded snapshot frozen — no longer rewritten by an organization
   * name/address cascade? Neither `reached_xero`'s nor `live_in_xero`'s
   * complement; a third question.
   *
   * This column is why `"voided"` — a string that is not a member of
   * {@link InvoiceStatusType} — silently matched nothing in three org-cascade
   * queries and re-wrote every VOID invoice on any org edit.
   */
  settled: boolean;
  /**
   * May an operator record a further payment against it? Deliberately excludes
   * `paid`: without that, a payment against a fully-settled invoice drives
   * `amount_due` negative, and `deriveInvoiceStatus` then re-derives `paid`
   * from it and absorbs the overpayment silently.
   */
  accepts_payment: boolean;
  /**
   * Does the Xero twin track CFS edits — and on what condition?
   *
   * - `"always"` — every edit is pushed (`issued`, `part_paid`).
   * - `"once_pushed"` — only once a push has recorded a projection hash. **CFS
   *   `paid` is not Xero paid** (owner, 2026-10-22): an operator records a
   *   settlement ahead of Xero's bank feed, so Xero may still accept an edit,
   *   and the edit task's Xero-held-settlements check is the gate. Without a
   *   recorded hash the sync status would read `unknown` and enqueue on every
   *   write — 979 of 1,026 prod paid invoices (2026-10-22) have none.
   * - `null` — there is no live twin to track (`draft`, `void`).
   *
   * `null` rather than a third string, per this package's convention for a
   * column with no answer. Non-null exactly where {@link live_in_xero} is true;
   * a test holds the two together, because they used to be hand-kept copies.
   */
  tracks_xero_edits: "always" | "once_pushed" | null;
  /**
   * Do this document's lines count as BILLED? `false` only on `void`: a draft
   * bills (one-document-model ruling 162), which is why this is neither
   * {@link live_in_xero} nor {@link reached_xero}. Read it through
   * {@link billingIsLive}.
   */
  counts_as_billed: boolean;
}

/**
 * The per-status contract table.
 *
 * The `Readonly<Record<InvoiceStatusType, …>>` annotation is what enforces
 * totality: a new status is a type error **here**, at the declaration, which
 * forces an answer to every column rather than defaulting any of them.
 * No separate parity guard — a `T extends keyof typeof TABLE` assertion beside
 * this would read `T extends T` and could not fail.
 *
 * Deliberately **not** carrying an `amounts` column: the status↔amounts rule is
 * one function, `deriveInvoiceStatus`, and the schema refines `status` against
 * it. Two earlier per-status rules were killed by paging all 962 prod invoices
 * in 2026 (`issued ⟹ amount_paid == 0` failed on 75 of 98, a bucket whose
 * `status` was what was stale). Those repairs have since landed: on 2026-11-08
 * 0 of 1,115 prod and 1,118 dev invoices disagreed with the derivation.
 */
export const INVOICE_STATUS_CONTRACTS: Readonly<
  Record<InvoiceStatusType, InvoiceStatusContract>
> = {
  draft: {
    operator_moves: ["issued", "void"],
    reached_xero: false,
    live_in_xero: false,
    settled: false,
    accepts_payment: false,
    tracks_xero_edits: null,
    counts_as_billed: true,
  },
  issued: {
    operator_moves: ["void"],
    reached_xero: true,
    live_in_xero: true,
    settled: false,
    accepts_payment: true,
    tracks_xero_edits: "always",
    counts_as_billed: true,
  },
  part_paid: {
    operator_moves: ["void"],
    reached_xero: true,
    live_in_xero: true,
    settled: false,
    accepts_payment: true,
    tracks_xero_edits: "always",
    counts_as_billed: true,
  },
  paid: {
    operator_moves: ["void"],
    reached_xero: true,
    live_in_xero: true,
    settled: true,
    accepts_payment: false,
    tracks_xero_edits: "once_pushed",
    counts_as_billed: true,
  },
  // `paid`, settled wholly by credit. A separate status so an operator can tell
  // the two apart; every column answers as `paid` does.
  credited: {
    operator_moves: ["void"],
    reached_xero: true,
    live_in_xero: true,
    settled: true,
    accepts_payment: false,
    tracks_xero_edits: "once_pushed",
    counts_as_billed: true,
  },
  void: {
    operator_moves: [],
    reached_xero: true,
    live_in_xero: false,
    settled: true,
    accepts_payment: false,
    tracks_xero_edits: null,
    counts_as_billed: false,
  },
};

/**
 * **Is this billing document in the CREDIT POOL?** — what a credit may draw on:
 * {@link InvoiceStatusContract.live_in_xero}, so an issued, part-paid, paid or
 * credited invoice or bill, never a `draft` or a `void` one, on BOTH sides (one
 * vocabulary). One-document-model ruling 162: a draft still counts as BILLED in
 * remaining-to-bill (the fold's own liveness, {@link billingIsLive}), but no credit
 * draws on it; edit the draft instead. A status outside the vocabulary answers
 * `false`.
 */
export function billingInCreditPool(billing: { status: string }): boolean {
  return (INVOICE_STATUS_CONTRACTS as Record<string, InvoiceStatusContract | undefined>)[billing.status]?.live_in_xero ?? false;
}

/**
 * **Is this billing document live — do its lines count as billed?** One rule for
 * an invoice and a bill (billing ruling 279), and the one spelling of "not void":
 * {@link InvoiceStatusContract.counts_as_billed}. A status outside the vocabulary
 * answers `false`, as {@link billingInCreditPool} does.
 */
export function billingIsLive(billing: { status: string }): boolean {
  return (INVOICE_STATUS_CONTRACTS as Record<string, InvoiceStatusContract | undefined>)[billing.status]?.counts_as_billed ?? false;
}

/**
 * **Does this billing document belong on an account statement?** — it was issued
 * (core#139, owner ruling 1 of 2026-12-12): {@link InvoiceStatusContract.reached_xero}.
 * A draft is off it, because the counterparty was never sent one. A `void` stays
 * ON it, so its retraction prints beside it and the two net to zero.
 */
export function billingOnAccount(billing: { status: string }): boolean {
  return (INVOICE_STATUS_CONTRACTS as Record<string, InvoiceStatusContract | undefined>)[billing.status]?.reached_xero ?? false;
}

/**
 * **Is money owed on this billing document?** — it is on the account
 * ({@link billingOnAccount}) and something is due. The aging population.
 */
export function billingIsOwed(billing: { status: string; totals: { amount_due_cents: number } }): boolean {
  return billingOnAccount(billing) && billing.totals.amount_due_cents > 0;
}

/**
 * May an operator move `from` to `to` via `PUT /invoices/{uid}`?
 *
 * Read this rather than the column, so the manager cannot offer a button the
 * server will 400 — and so a status outside the vocabulary answers `false`
 * instead of throwing on an undefined lookup.
 */
export function canOperatorTransition(from: string, to: string): boolean {
  const contract = (INVOICE_STATUS_CONTRACTS as Record<
    string,
    InvoiceStatusContract | undefined
  >)[
    from
  ];
  return contract?.operator_moves.some((s) => s === to) ?? false;
}

/** Every status whose contract answers `true` for `column`. */
function statusesWhere(
  column: "reached_xero" | "live_in_xero" | "settled" | "accepts_payment",
): InvoiceStatusType[] {
  return (Object.keys(INVOICE_STATUS_CONTRACTS) as InvoiceStatusType[])
    .filter((s) => INVOICE_STATUS_CONTRACTS[s][column]);
}

/**
 * Statuses whose Xero counterpart is expected to exist and be non-VOIDED.
 *
 * Was three textually identical copies — `lib/xeroQuoteStatus.ts`,
 * `services/invoices.ts` and `api-cloudrun/scripts/audit-xero-quotes.ts`, the last carrying
 * a "keep in lockstep" comment that nothing enforced.
 */
export const LIVE_IN_XERO_STATUSES: readonly InvoiceStatusType[] =
  statusesWhere("live_in_xero");

/**
 * Statuses that have **ever** reached Xero. Includes `void` — see
 * {@link InvoiceStatusContract.reached_xero}. NOT interchangeable with
 * {@link LIVE_IN_XERO_STATUSES}, which is exactly the mistake this pair exists
 * to prevent.
 */
export const REACHED_XERO_STATUSES: readonly InvoiceStatusType[] =
  statusesWhere("reached_xero");

/** Statuses whose embedded snapshot is frozen against org-cascade rewrites. */
export const SETTLED_STATUSES: readonly InvoiceStatusType[] = statusesWhere(
  "settled",
);

/** Statuses that still admit a further payment. Excludes `paid` deliberately. */
export const ACCEPTS_PAYMENT_STATUSES: readonly InvoiceStatusType[] =
  statusesWhere(
    "accepts_payment",
  );

// ── Field-class freeze table ────────────────────────────────────

/**
 * The classes a billing document's editable fields fall into, for the freeze
 * question *"may an operator still change this field?"* — one list for invoices
 * and supplier bills (one-document-model Phase 4).
 *
 * Explicit tuple type rather than `as const` alone: core#43 is JSR's npm
 * `.d.ts` emit truncating an inferred tuple.
 */
export const INVOICE_FIELD_CLASSES: readonly [
  "counterparty",
  "date",
  "line_money",
  "ledger_account",
  "tracking",
  "text",
] = ["counterparty", "date", "line_money", "ledger_account", "tracking", "text"];

/** One of {@link INVOICE_FIELD_CLASSES}. */
export type InvoiceFieldClass = typeof INVOICE_FIELD_CLASSES[number];

/**
 * When a billing field class freezes:
 *
 * - `"frozen"` — while `invoiceIsFrozen` (`@cfs/core/utils/invoices`): a live
 *   settlement or closure, or a `paid` / `credited` / `void` status.
 * - `"void"` — only on a `void` document.
 * - `"never"` — always editable.
 */
export type BillingFrozenWhen = "frozen" | "void" | "never";

/** When a field class freezes, who refuses it, and what Xero does with it once settled. */
export type InvoiceFieldFreezeContract = FreezeEnforcement & {
  /** When the class freezes, per side: a supplier bill follows what Xero refuses on an ACCPAY. */
  frozen_when: SidedCell<BillingFrozenWhen>;
  /**
   * When it freezes on a payable CARD bill (`xero_document: "bank_transaction"`)
   * instead: a reconciled SPEND, which Xero refuses every edit to (billing ruling
   * 260). Its tracking alone stays editable, saved in CFS only.
   */
  card_bill_frozen_when: BillingFrozenWhen;
  /**
   * Does Xero accept a change to this class on a document it holds a payment or
   * credit allocation against, per side (ACCREC, ACCPAY)? Read by the Xero edit
   * push, which on a settled document may push only when every changed class says
   * `true`, and by `billingFieldLock`. A card bill takes no edit at all, whatever
   * this says, so read it through `xeroAcceptsOnSettled` (`@cfs/core/utils/invoices`)
   * and never as a truthy value: the cell is an object.
   *
   * `true` only where an edit Xero has ALREADY ACCEPTED shows it:
   *
   * - **tracking**, both sides: paid invoices (2026-10-26, from prod history,
   *   including #1689 with a payment and a credit allocation) and a paid ACCPAY
   *   (BILL-267, 2026-11-08). Accepted only in the shape that GETs the document
   *   and round-trips Xero's own lines by `LineItemID`.
   * - **ledger_account on an ACCREC**: line accounts on five paid and part-paid
   *   invoices, sent as Xero's own lines by `LineItemID` (2026-12-28). Totals,
   *   tax, payments, dates, reference and tracking re-read unchanged. Same
   *   `Warnings[]` as the ACCPAY probe below.
   * - **counterparty, text and ledger_account on an ACCPAY**: contact, reference,
   *   due date, line description and line account, each changed alone on a paid
   *   bill and re-read (2026-12-11). The same probes saw `date` refused. ⚠️ The
   *   accepted account change came back with a `Warnings[]` saying some fields
   *   cannot be changed, so only the re-read says whether an edit landed.
   *
   * `false` is "not shown", which is not "refused": it keeps the push at its
   * manual seam. ACCREC text and counterparty have not been probed. Xero
   * opened paid bills to edits of "non financial fields" (changelog, 2026-03-19),
   * so line money is not among them.
   */
  xero_takes_settled_edit: SidedCell<boolean>;
  /**
   * The document and line keys in the class, per side: a bill line also states its
   * `amount_cents`. Typed against the stored shapes, so a misspelled member is a
   * compile error rather than a field that never freezes. Descriptive for
   * `line_money`: the writers decide that class over the REBUILT lines, not by
   * comparing these keys.
   */
  members: {
    receivable: readonly (keyof Invoice | keyof InvoiceDocLineItemType)[];
    payable: readonly (
      | keyof PurchaseBill
      | keyof PurchaseDocumentProductItem
      | keyof PurchaseDocumentServiceItem
      | keyof PurchaseDocumentReplacementItem
    )[];
  };
};

/** The one assert per writer that refuses every frozen class: one judge (`frozenBillingChanges`) decides them all. */
const BILLING_EDIT_REFUSERS: readonly [string, ...string[]] = [
  'api-cloudrun/src/services/invoices.ts::assertBillingEdit("receivable"',
  'api-cloudrun/src/services/purchaseBills.ts::assertBillingEdit("payable"',
];

/**
 * **The one field-class freeze table**, for invoices and supplier bills. The
 * writers' refusals, the offers (`edit_items.frozen_classes`) and the Xero edit
 * pushes all read it, through `invoiceFieldIsFrozen` and `billingFieldLock`
 * (`@cfs/core/utils/invoices`).
 *
 * **The rule follows Xero's** (owner, 2026-10-26; bills, 2026-12-11). Once a
 * payment or credit is on it, an invoice's counterparty, date and line money are
 * locked. A bill's counterparty is not: Xero takes it on a paid ACCPAY. Accounts
 * and tracking stay editable on both sides and freeze only on `void` (a card bill's
 * accounts freeze with it).
 *
 * ⚠️ `text` is `"never"`, and the document-level initiator → billing sync must
 * NOT route through it: that sync freezes the whole document on
 * `invoiceIsFrozen`. Reading the text class there would let an order edit
 * rewrite a paid invoice's subject.
 */
export const INVOICE_FIELD_FREEZE: Readonly<
  Record<InvoiceFieldClass, InvoiceFieldFreezeContract>
> = {
  counterparty: {
    frozen_when: {
      receivable: "frozen",
      payable: "void",
      kind: "xero_forced",
      reason: "Xero takes a new contact on a paid ACCPAY (probed 2026-12-11); on a paid ACCREC it is not shown",
    },
    card_bill_frozen_when: "frozen",
    xero_takes_settled_edit: {
      receivable: false,
      payable: true,
      kind: "xero_forced",
      reason: "a paid ACCPAY took a contact change (probed 2026-12-11); an ACCREC has not been probed",
    },
    enforced: "refuse",
    enforced_by: BILLING_EDIT_REFUSERS,
    members: { receivable: ["counterparty"], payable: ["counterparty"] },
  },
  date: {
    frozen_when: { same: "frozen" },
    card_bill_frozen_when: "frozen",
    xero_takes_settled_edit: { same: false },
    enforced: "refuse",
    enforced_by: BILLING_EDIT_REFUSERS,
    members: { receivable: ["date"], payable: ["date"] },
  },
  line_money: {
    frozen_when: { same: "frozen" },
    card_bill_frozen_when: "frozen",
    xero_takes_settled_edit: { same: false },
    enforced: "refuse",
    enforced_by: BILLING_EDIT_REFUSERS,
    members: {
      receivable: ["quantity", "price", "uid_tax_class", "uid_tax_class_override"],
      payable: ["quantity", "amount_cents", "price", "uid_tax_class", "uid_tax_class_override"],
    },
  },
  ledger_account: {
    // Both sides: Xero takes a new line account on a settled document (ACCPAY
    // probed 2026-12-11, ACCREC 2026-12-28).
    frozen_when: { same: "void" },
    card_bill_frozen_when: "frozen",
    xero_takes_settled_edit: { same: true },
    enforced: "refuse",
    enforced_by: BILLING_EDIT_REFUSERS,
    members: { receivable: ["ledger_account"], payable: ["ledger_account"] },
  },
  tracking: {
    frozen_when: { same: "void" },
    card_bill_frozen_when: "void",
    xero_takes_settled_edit: { same: true },
    enforced: "refuse",
    enforced_by: BILLING_EDIT_REFUSERS,
    members: { receivable: ["uid_tracking_category"], payable: ["uid_tracking_category"] },
  },
  text: {
    frozen_when: { same: "never" },
    card_bill_frozen_when: "frozen",
    xero_takes_settled_edit: {
      receivable: false,
      payable: true,
      kind: "xero_forced",
      reason: "a paid ACCPAY took a reference, due date and line description change (probed 2026-12-11); an ACCREC has not been probed",
    },
    enforced: "refuse",
    enforced_by: ['api-cloudrun/src/services/purchaseBills.ts::assertBillingEdit("payable"'],
    members: {
      receivable: ["reference", "subject", "due_date", "name", "description"],
      payable: ["reference", "subject", "due_date", "name", "description"],
    },
  },
};

// Invoice item types are a superset of order item types — they add the "order"
// divider. That superset had a name here (`InvoiceItemTypeType`, an alias of
// `ITEM_TYPES`) for exactly one purpose: typing the flat input schema's
// `type` field. Both input unions are discriminated now, so each arm names its
// own literal and the combined enum has no consumer left. The vocabulary itself
// still lives in `schemas/common.ts` (`ITEM_TYPES` / `ITEM_CONTRACTS`).

// ── Payment tracking: GONE, not deprecated ──────────────────────
//
// `Invoice.payments[]` and its `InvoicePayment` type were deleted here on
// 2026-08-03. Settlement lives in the top-level append-only `settlements`
// collection, which is what made credit notes expressible at all: Xero settles
// an invoice two ways — cash (`Payments[]`) and credit allocation
// (`CreditNotes[]`) — and this array could only ever model the first. Invoice
// #1322 recorded $4,495.62 as cash collected that was never collected, and
// every reconciliation reported it clean because CFS and Xero agreed on the one
// number they could both express.
//
// The field survived one beta past its replacement purely as PARSE TOLERANCE:
// `InvoiceSchema` is a `z.strictObject`, so an undeclared `payments` would have
// failed validation on the next write of any document still carrying one. That
// is now moot — `migrate-payments-to-settlements.ts --drop-legacy` stripped it
// from all 967 prod / 968 dev invoices on 2026-08-02, and
// `audit-settlement-totals.ts` reports both envs clean. A strict object is the
// enforcement: an invoice cannot acquire a `payments` array again.
//
// `PAYMENT_STATUSES` and `UpdatePaymentInput` went with it — the endpoints they
// typed (`POST /invoices/{uid}/payments`, `PATCH .../payments/{payment_uid}`)
// no longer exist, because correcting an append-only journal is another append.

// ── Item price ───────────────────────────────────────────────────

/** Pricing breakdown for a single invoice line item. */
export interface InvoiceDocItemPriceType {
  /** See {@link OrderDocItemPriceType.price_formula}. */
  price_formula: PriceFormulaRef | null;
  /** See {@link OrderDocItemPriceType.rates} — the snapshot the line owns. */
  rates: RateSnapshotType[];
  /** See {@link OrderDocItemPriceType.counts} — frozen when the line is priced. */
  counts: TierCountType[];
  /** See {@link OrderDocItemPriceType.base_percent} — same biconditional. */
  base_percent: number | null;
  subtotal_cents: number;
  subtotal_discounted_cents: number;
  discount: DiscountType | null;
  taxes: PriceModifierType[];
  /**
   * Intrinsic (pre-override) tax snapshot — see
   * {@link OrderDocItemPriceType.taxes_base}, whose semantics this shares
   * exactly. Projected from the source order line, or set at build time on an
   * invoice-native line.
   *
   * ⚠️ **It is no longer a revert buffer.** It existed because the doc-level
   * `tax_profile` override rewrote `taxes` and nothing else, so a revert had
   * nothing to restore from. `tax_profile` is deleted and the jurisdiction rule
   * is total — `assignLineTaxes` writes both fields on every document write —
   * so the field now carries the meaning it always described: the tax this line
   * would attract were the customer not exempt. (`priceDocument` has no early
   * return either; it reprices unconditionally.)
   *
   * Optional, and it will stay optional: no invoice line written before
   * 2026-08 carries one.
   */
  taxes_base?: TaxRefType[];
  total_cents: number;
  /**
   * The line's stated GROSS over its `quantity`, before `discount` — a STATED
   * line, as on its order line (one-document-model ruling 189; `StatedCore`, `schemas/_line-money.ts`).
   * `null` is a RATE line, priced from `rates × counts`: every line stored
   * before ruling 189. Set, `subtotal_cents` is this total and the net is it
   * less `discount.amount_cents` (D7), and a quantity edit keeps the total.
   */
  stated_cents: number | null;
}

const InvoiceDocItemPrice: z.ZodType<InvoiceDocItemPriceType> = z.strictObject({
  price_formula: PriceFormulaRefSchema.nullable(),
  rates: z.array(RateSnapshotSchema).meta({ shared: "value", label: "Rate" }),
  // Metered from the invoice pair's charge windows, as on an order line.
  counts: z.array(TierCountSchema).meta({ derived: true }),
  base_percent: z.number().nullable(),
  // `xero: true` on the three keys the edit body prices a line from (F16);
  // `discount` and `taxes` are tagged at the KEY, so the tag covers the block
  // without tagging `Discount` / `PriceModifier` everywhere else.
  subtotal_cents: z.int().meta({ column: true, label: "Subtotal", xero: true }),
  subtotal_discounted_cents: z.int().meta({
    column: true,
    label: "Discounted Subtotal",
  }),
  discount: Discount.nullable().meta({ label: "Discount", xero: true }),
  taxes: z.array(PriceModifier).meta({ label: "Tax", xero: true }),
  // Labelled for the same reason the order side's is: `TaxRef` carries `name`
  // and `rate` as columns, so every key holding one inherits two columns and has
  // to name them, or the pre-override snapshot collides with the live `taxes`.
  // `derived: true`, as on the order line: the pricer writes both.
  taxes_base: z.array(TaxRef).optional().meta({ label: "Base Tax", derived: true }),
  total_cents: z.int().meta({ column: true, label: "Total", derived: true }),
  // Appended LAST so no existing column moves.
  ...StatedCore,
}).superRefine((price, ctx) => checkLinePrice(price, ctx));

// ── Line items ───────────────────────────────────────────────────

/** A billable line item on an invoice. */
export interface InvoiceDocLineItemType {
  uid: string;
  type: DocLineItemTypeType;
  name: string;
  description: string;
  quantity: number;
  price: InvoiceDocItemPriceType;
  path: string[];
  /**
   * Was this line included at no charge as part of its parent product?
   *
   * ⭐ **Mirrored from `OrderDocLineItemType.zero_priced` so the invoice line
   * carries the same fact as the order line it is projected from**
   * (`manager#421`). The manager's `isZeroPricedComponent` on this side read it
   * through a CAST — the schema had no such key, so the predicate could only
   * ever return `false`, and four guards plus a collapse rule below it were
   * dead. The cast is what hid it: without one it would have been a compile
   * error the day this schema was written.
   *
   * ⚠️ **Same shape as the order's — `.nullable().optional()`, deliberately.**
   * Making it required here would make an invoice line STRICTER than the order
   * line it mirrors, which is the opposite of the alignment this exists for; a
   * divider row and a plain top-level rental have no meaningful boolean.
   *
   * ⭐ **EMITTED since 2026-09-10**, unconditionally as `?? null`, by
   * `projectOrderItemToInvoiceItem` and by `api-cloudrun`'s hand-mirrored
   * `buildInvoiceItems`. The corpus was backfilled first — 1,037 of 1,040 prod
   * invoices, 9,590 rows — because the sync badge's comparator (retired, ruling
   * 93) compared top-level KEY SETS and `buildOrderLine` writes the key on every
   * order line, so an emit ahead of the backfill would have made every paired
   * line differ at once.
   *
   * ⚠️ **The key is present on every line, valued `null` where the order line
   * states nothing.** Absence means a line written before the backfill, not "no
   * answer" — a component with no answer is what the core#100 refine refuses.
   */
  zero_priced: boolean | null;
  /** @see `LineItemCore.quantity_per_parent` (`schemas/_items.ts`) — the per-parent ratio, stamped at expansion. */
  quantity_per_parent: number | null;
  /**
   * @see `OrderDocLineItemType.ledger_account`. Shared with the order line
   * (`LedgerPostingCore`), so it follows the order line until an operator
   * overrides it here. Required + nullable since the 2026-10-28 migration.
   */
  ledger_account: COACodeType;
  /**
   * @see `OrderDocLineItemType.uid_tracking_category`. Replaced the stored
   * category NAME (`tracking_category`) and the Xero option id
   * (`xero_tracking_option_id`): the option is looked up from the category doc
   * when a Xero body is built, and the name is read live.
   */
  uid_tracking_category: string | null;
  /**
   * @see `OrderDocLineItemType.uid_tax_class`. Mirrored onto the invoice so an
   * order→invoice projection round-trips it.
   */
  uid_tax_class: string;
  /** @see `OrderDocLineItemType.uid_tax_class_override`. */
  uid_tax_class_override: string | null;
  /** @deprecated Legacy CRMS field — not set on new invoices; `null` there (ruling 204 Q2). */
  crms_id: number | string | null;
  /**
   * Operator-set on substitution line items (manager#414): the ORDER lines this
   * row stands in for, with how many units each — see `SubstitutedForList`. It is
   * the record that this invoice deliberately diverges from its order; the
   * invoice sync re-points each entry when its X moves on the order.
   *
   * ⚠️ **The invoice's divergence is a MONEY concern and moves no bookings** —
   * that is the one place it differs from `FulfillmentLineItemType`'s field of
   * the same name, whose divergence is a physical fact.
   *
   * `[]` on a line that stands in for nothing (ruling 204: a list's empty value
   * is `[]`, and the key is required, so a stored row is a valid input row). The
   * earlier "why `.optional()`" argument — that no writer could supply it on
   * every line — was overturned by that ruling: a writer states `[]`.
   */
  substituted_for: SubstitutedForEntryType[];
  /**
   * The `out-of-service` records this line BILLS, each with its share of the
   * line's `quantity` (`OutOfServiceList`; ruling 16, 2026-11-10) — a lost or
   * damaged unit charged at its replacement value (`type: "replacement"`), or a
   * cleaning or maintenance one charged as a service (`type: "service"`). Valid
   * on those two types only; the API checks each record's reason fits the type.
   *
   * It is both the provenance and the double-bill key: what a record has been
   * billed is DERIVED — Σ the SHARES naming it across non-void invoices
   * (`billedOutOfService`, `@cfs/core/utils/replacements`) — so nothing has to
   * be released when an invoice is voided or a line deleted. A list, not one
   * id, so that two records of one replacement twin under one parent MERGE into
   * one line. The invoice mirrors every `uid` here into
   * `Invoice.query_by_out_of_service` so that sum is one `array-contains-any`
   * query. The shares sum to `quantity`.
   *
   * ⚠️ **It is also what keeps the line on the invoice.** An invoice-only line
   * inside an order's section is removed by the next order save
   * (`syncOrderToInvoiceSelective`'s removal pass); a line carrying this key is
   * kept, the same way a `substituted_for` row is.
   *
   * It replaced the single `uid_out_of_service` (W4R), retired at W4K's
   * contract publish once every stored line was migrated.
   *
   * Required, `[]` on a line that bills no record (ruling 204), so this grain
   * takes the min-less `BilledOutOfServiceList`; the payable lines keep
   * `OutOfServiceList`'s `.min(1)`.
   */
  out_of_service: OutOfServiceEntryType[];
  /**
   * The ORDER line this row bills, when the row sits somewhere else (core#125):
   * an operator dragged it into another group or destination inside its own
   * order block, or split some of its units into a new group. Order-relative —
   * no order-divider prefix — and stated on the ROOT row only; a kit's
   * components follow by suffix (`[...row, c]` bills `[...path_source_item, c]`).
   *
   * The row IS that order line, at another position: quantity, labels and
   * price merge three-way against it, and coverage credits it. That is why this
   * is not a `substituted_for` entry, which names a DIFFERENT product standing
   * in for X — placement, quantity, labels and the diff kind would all fork on
   * a "same product?" test.
   *
   * Several rows may claim one order line, and the order line may also stay at
   * its own path (a split). That is surfaced as a `quantity` diff when the sum
   * disagrees, never refused (owner, 2026-10-03). When the order removes the
   * line and the row survives as an override, the sync drops this key and the
   * row is plainly invoice-authored.
   *
   * ⚠️ **NOT an invoice-only override field.** A resync rebuilds every row at
   * its order line's own path, where this pointer would claim the row itself.
   *
   * Required, `null` on a row that sits at its own source path (ruling 204,
   * class C: a POINTER path's empty value is `null`, never `[]`).
   *
   * One key on both sides (ruling 109; it replaced `path_order_item`). Write it
   * through `withRowSourcePath`.
   */
  path_source_item: string[] | null;
  /**
   * The first unit of its SOURCE line this line covers (one-document-model ruling
   * 174, `UnitsFromField` in `schemas/_line-money.ts`, one declaration on every
   * billing and credit line): a rate line prices units `(units_from, units_from +
   * quantity]` of its source as cumulative formula differences, so its parts sum
   * exactly to the source's money. `null` is a whole line.
   */
  units_from: number | null;
  /**
   * An exchange line's take-back list, as the order line states it
   * (`OrderDocLineItemType.exchanged_for`; ruling 82 of the one-document-model
   * plan): the rows of the order this line goes out against, with how many units
   * and why each comes back. **Order-relative** — no order-divider prefix — as
   * {@link path_source_item} and `substituted_for` are, so an un-overridden line
   * takes the order's own (already re-pointed) list through the three-way merge,
   * and nothing re-paths it.
   *
   * A billing fact only: the invoice moves no custody, so it carries no quantity
   * cap (that is the custody documents' authoring rule). The document refine
   * ({@link checkInvoiceExchangedFor}) checks what this invoice can see; the
   * writer checks the rest against the order's pairs.
   *
   * Required, `[]` off an exchange line (ruling 204). Untagged: the order line's
   * `shared: "value"` tag already classifies it, as the fulfillment line's is.
   */
  exchanged_for: ExchangedForEntryType[];
}

/**
 * `out_of_service` bills an out-of-service unit: a `replacement` line for a
 * lost or damaged one, a `service` line for a cleaning or maintenance one
 * (`OOS_BILLING_POLICY`). Nowhere else — the tax resolver keys CFS's
 * replacement treatment (origin jurisdiction, never exempt) on the line TYPE,
 * so a charge on any other type would be taxed as the wrong thing.
 *
 * ⚠️ This refine cannot see the RECORD, so it cannot check that the type fits
 * the record's reason; the API's `assertOosLinePairing` does. Shared by the
 * stored line and the input line.
 */
/**
 * An invoice line's `exchanged_for` (ruling 82): the order's rules
 * (`checkExchangedFor`) over each order block, through
 * {@link billingExchangedForViolations}. An entry naming a leg this invoice does not
 * carry is left to the writer, which checks it against the ORDER's pairs.
 */
export function checkInvoiceExchangedFor(
  inv: {
    destinations: ReadonlyArray<{ uid: string; exchange?: DocDestinationType["exchange"]; uid_source: string }>;
    items: ReadonlyArray<{ path: readonly string[] }>;
  },
  ctx: z.RefinementCtx,
): void {
  for (const v of billingExchangedForViolations(inv)) {
    ctx.addIssue({
      code: "custom",
      path: v.entry === null ? ["items", v.index, "exchanged_for"] : ["items", v.index, "exchanged_for", v.entry, v.field],
      message: v.message,
    });
  }
}

function checkOutOfServiceLineType(
  line: {
    type: string;
    quantity?: number | null;
    out_of_service?: readonly OutOfServiceEntryType[];
  },
  ctx: z.RefinementCtx,
): void {
  if (outOfServiceEntries(line).length > 0 && line.type !== "replacement" && line.type !== "service") {
    ctx.addIssue({
      code: "custom",
      path: ["out_of_service"],
      message: `out_of_service is valid only on a replacement or service line, not "${line.type}"`,
    });
  }
  // The list's shares sum to the line's quantity (W4R).
  for (const [path, message] of outOfServiceLinkIssues(line)) ctx.addIssue({ code: "custom", path, message });
}

// Un-annotated so `_zod.propValues` survives for the discriminated union below
// — see `_dividers.ts`.
const InvoiceDocLineItemInner = z.strictObject({
  // The six shared fields come from `_items.ts` as ONE instance each. Two of
  // them are a TIGHTENING here and nowhere else: this grain declared `name` as a
  // bare `z.string()` and `quantity` as `z.int()` with no lower bound, so an
  // invoice line could store an empty name and a negative quantity that the
  // order line it was billed from could not. Cleared by
  // `api-cloudrun/scripts/audit-document-grain-parity.ts` — 0 offenders in
  // either project — and by the 154 line items across the 23 committed
  // `invoice`+`quote` fixtures in `templates`.
  // 🔴 **SPREAD, not per key** — the six shared fields, one instance each, from
  // `_items.ts`, in one canonical order at the head of every grain. A grain that
  // omits one is now a compile error; `tests/item-shape-parity.test.ts` still
  // holds the SHADOWING case, which no spread can catch.
  type: z.enum(DOC_LINE_ITEM_TYPES).meta({ column: true, label: "Type" }),
  ...LineItemCore,
  price: InvoiceDocItemPrice,
  // The account + the tracking category, and the tax levers — both shared with
  // the order line (`_items.ts`), so the projected line carries them under the
  // same declarations.
  ...LedgerPostingCore,
  ledger_account: ReceivableLedgerAccount,
  ...LineTaxCore,
  // Server-set keys are present, `null` until set (ruling 204 Q2). The
  // deprecated `crms_opportunity_id` is deleted (no reader; unset by the window).
  crms_id: z.union([z.int(), z.string()]).nullable(),
  // Every key below is required with its empty value (ruling 204): `[]` for a
  // list of facts, `null` for a pointer path. See each interface docblock.
  substituted_for: SubstitutedForList,
  out_of_service: BilledOutOfServiceList,
  // See the interface docblock (core#125). The credit note's
  // `path_billing_item` is its twin one grain down.
  path_source_item: z.array(ItemUid).min(1).nullable(),
  units_from: UnitsFromField,
  exchanged_for: ExchangedForList,
}).superRefine(checkItemPriceFormula).superRefine(checkZeroPricedAmount)
  .superRefine(checkOutOfServiceLineType);

// 🔴 `checkZeroPricedAmount` moved onto the **Inner** const on 2026-09-09, and
// until then it never ran when an invoice document parsed. It was attached here,
// to the exported alias, while `InvoiceDocItem`'s discriminated union below is
// built from the un-refined `InvoiceDocLineItemInner` — so `validateBeforeWrite`
// on an invoice never asked whether a `zero_priced` line carried a charge. The
// order grain has always attached it to its Inner (`order.ts`), which is why the
// two grains disagreed. Fulfillment attaches it too, but there it is vacuous:
// a fulfillment line has no `price`, so the check returns early.
//
// Cleared to land by the census: 0 invoice lines in either project carry
// `zero_priced === true` with a non-zero base price, and 0 across the fixture
// corpus. This is a tightening of what PARSES, not a new field — it belongs in
// the census-gated set even though nothing about it looks like a migration.
export const InvoiceDocLineItem: z.ZodType<InvoiceDocLineItemType> =
  InvoiceDocLineItemInner;

// ── Order divider ───────────────────────────────────────────────

/** Order divider item — scopes invoice items to a source order for multi-order invoices. */
export interface InvoiceDocOrderItemType {
  uid: string;
  type: "order";
  name: string;
  path: string[];
  description: string;
}

// Declared once in `schemas/_dividers.ts` (`OrderDividerArm`), so the credit
// note's row union carries the same instance (ruling 107).
const InvoiceDocOrderItemInner = OrderDividerArm;

/** Zod schema for an order divider item. */
export const InvoiceDocOrderItem: z.ZodType<InvoiceDocOrderItemType> =
  InvoiceDocOrderItemInner;

// ── Item union ──────────────────────────────────────────────────

// ── Destination divider (invoice grain) ─────────────────────────

/**
 * A BILLING document's destination divider: the initiator's divider, plus the
 * one key only a billing document can carry, `path_extension_for`, which marks a
 * **date-extension section**. The schema arm and its rules are declared once for
 * both sides (`DestinationSectionDividerArm`, `schemas/_dividers.ts`): an
 * invoice's rows and a bill's or supplier credit's rows take it.
 *
 * `null` on every divider that does not open a section (ruling 204, class C).
 */
export interface InvoiceDocDestinationItemType extends OrderDocDestinationItemType {
  /** The initiator-relative path of the initiator destination divider this section extends; `null` off a section (ruling 204). */
  path_extension_for: string[] | null;
}

/** Zod schema for an invoice destination divider. */
export const InvoiceDocDestinationItem: z.ZodType<InvoiceDocDestinationItemType> = DestinationSectionDividerArm;

/** Union of all item types stored in an invoice document. */
export type InvoiceDocItemType =
  | InvoiceDocLineItemType
  | OrderDocGroupItemType
  | InvoiceDocDestinationItemType
  | InvoiceDocOrderItemType;

/**
 * Zod schema for any invoice document item — discriminated on `type`.
 *
 * The invoice side never carried a second `transaction_fee` claimant, so it was
 * always discriminable; it stayed a plain union only because the order side
 * wasn't. See `OrderDocItem`.
 */
export const InvoiceDocItem: z.ZodType<InvoiceDocItemType> = z
  .discriminatedUnion("type", [
    InvoiceDocLineItemInner,
    GroupDividerArm,
    DestinationSectionDividerArm,
    InvoiceDocOrderItemInner,
  ]);

/**
 * Type guard that narrows an invoice doc item to a billable line item (excludes
 * structural dividers).
 *
 * The narrowing target is invoice-specific, but the DECISION is not: it is
 * `ITEM_CONTRACTS[type].kind`, shared with `isLineItem` in `order.ts`. Written
 * out by hand this read `!== "destination" && !== "group" && !== "order"` — one
 * clause longer than the order guard, which is exactly the kind of difference
 * that looks like a bug and is not.
 */
export function isInvoiceLineItem(
  item: InvoiceDocItemType,
): item is InvoiceDocLineItemType {
  return isLineItemType(item.type);
}

// ── Totals ───────────────────────────────────────────────────────

/**
 * Invoice-level totals with settlement tracking.
 *
 * `amount_paid`, `amount_credited` and `amount_due` are a **co-written
 * projection** of the `settlements` journal — produced only by
 * `recomputeSettlementTotals`, written in the same transaction as the settlement
 * that changed them, and rebuildable from the log by
 * `api-cloudrun/scripts/repair-invoice-settlement-totals.ts`. They are not a denormalization
 * to apologise for; they are the target architecture, and the same shape
 * `stock/{P}` already has against the movement journal.
 *
 * `total` is NOT part of that projection — it derives from `items[]`. So the
 * rebuild is deliberately **partial**: it repairs the settlement-fed fields
 * without re-pricing anything.
 */
export interface InvoiceDocTotalsType {
  subtotal_cents: number;
  subtotal_discounted_cents: number;
  discount_amount_cents: number;
  taxes: PriceModifierType[];
  transaction_fees: PriceModifierType[];
  total_cents: number;
  amount_paid_cents: number;
  /**
   * Value settled by credit note rather than cash. **Sits beside `total` and
   * never reduces it** — keeping "billed 18,196 / collected 16,000 / wrote off
   * 2,196" legible is the entire point.
   *
   * Required since the W2 cutover (billing ruling 272), which stamps the
   * invoices that predate it, as the bill's always was.
   */
  amount_credited_cents: number;
  /**
   * Value annulled by voiding the invoice. **The third settlement bucket**, and
   * the reason `amount_due_cents` on a void invoice is now derived like every
   * other invoice's instead of being assigned.
   *
   * A void used to be a *field override*: `amount_due_cents` was set to 0 while
   * the journal still folded to `total`. That forced the identity refine below
   * to exempt void invoices, which made the exemption a blind spot — an invoice
   * voided by a path that forgot to zero the balance looked exactly like one
   * that had zeroed it correctly, and 7 prod invoices sat that way undetected
   * (api-cloudrun#436). As a `void` settlement row the fold produces the 0
   * itself, so the identity holds on every invoice and the class becomes
   * visible to the corpus audit.
   *
   * Required since the W2 cutover, as {@link amount_credited_cents} is.
   */
  amount_void_cents: number;
  amount_due_cents: number;
  /**
   * How many live `closure` rows the invoice carries — the fold of
   * `closure` (+1) and `closure_reversal` (−1) through `counts_into`
   * (api-cloudrun#1169). `> 0` means an operator closed a $0 invoice: it reads
   * `paid` and freezes. It is NOT money and sits outside the identity refine.
   *
   * Optional with no default for the same reason as `amount_void_cents`: it
   * postdates the corpus and `validateBeforeWrite` persists the RAW doc. Absent
   * reads as 0. ⚠️ A `z.strictObject`: no reader older than the beta that
   * declares this can parse an invoice carrying it, so manager AND api must be
   * in prod before anyone closes an invoice (`cfs-release-order`).
   */
  closure_count?: number;
}

// The six shared fields come from `TotalsCore` (`schemas/order.ts`) as ONE
// instance each, referenced per key rather than spread: this grain orders
// `discount_amount_cents` THIRD where the order puts it first, and a schema's
// key order is its Firestore column order. `tests/totals-parity.test.ts` holds
// the anti-drift guarantee the syntax cannot.
const InvoiceDocTotals: z.ZodType<InvoiceDocTotalsType> = z.strictObject({
  subtotal_cents: TotalsCore.subtotal_cents,
  subtotal_discounted_cents: TotalsCore.subtotal_discounted_cents,
  discount_amount_cents: TotalsCore.discount_amount_cents,
  taxes: TotalsCore.taxes,
  transaction_fees: TotalsCore.transaction_fees,
  total_cents: TotalsCore.total_cents,
  amount_paid_cents: z.int().meta({
    column: true,
    label: "Amount Paid",
  }),
  // Required since the W2 cutover (billing ruling 272), which fills the
  // invoices that predate the field; the bill's were always required.
  amount_credited_cents: z.int().meta({
    column: true,
    label: "Amount Credited",
  }),
  amount_void_cents: z.int().meta({
    column: true,
    label: "Amount Voided",
  }),
  // Unbounded on purpose: an over-credited invoice must stay negative.
  amount_due_cents: z.int().meta({
    column: true,
    label: "Amount Due",
  }),
  // NOT a column: an operator reads it as the `paid` status it produces, and a
  // count of zero-cent rows in a money table invites summing it. Non-negative —
  // a negative count is a reversal with no closure behind it, i.e. a defect,
  // where a negative `amount_due_cents` is a real over-credit.
  closure_count: z.int().nonnegative().optional(),
});

// ── Destinations ────────────────────────────────────────────────

/**
 * Destination pair on an invoice — mirrors the order's `DocDestinationType`
 * with a `uid_source` scope field so multi-order invoices can carry pairs
 * from several orders and have them selectively synced per source order.
 * Carries `dates` (rendered on the invoice) snapshotted from the source order.
 *
 * ⭐ **A new field on this pair is now ONE edit, and it is not in this file.**
 * It used to be four, of which the compiler caught one. The `extends` below hands
 * over the TYPE; `InvoiceDocDestination` restated the same six keys by hand and
 * inherited nothing, so a field added to the order's pair type-checked here and
 * was then REFUSED at write. That is not hypothetical — it is how both flags kept
 * a `.default(false)` the order grain had already removed (core#101, 16 absent
 * flags across 8 prod invoices). The schema now spreads `DestinationPairCore`, so
 * declaring a field there lands it on both grains.
 *
 * The other enumerators have all become walks and need no edit either:
 * `toInvoiceDestinationPair` projects with `Object.entries` (its docblock says the
 * spread is deliberate — do not tidy it into a field list), the merge reads the
 * field set off the two schemas (`orderInvoiceSharedFields`), and api-cloudrun's
 * CRMS invoice webhook map is deleted.
 *
 * ⭐ **A new field no longer needs an override RULING, and that is the point of
 * the campaign this paragraph used to describe.** It said a new field had to be
 * placed either in `INVOICE_OVERRIDABLE_PAIR_FIELDS` — payload the invoice owned
 * and a separate carry reconciled — or left order-authored to freeze the whole
 * pair when it differed. Both that list and the whole-pair freeze are deleted.
 * Every shared field is now merged per field by construction: it follows the
 * order unless the invoice's value differs from the order's PREVIOUS value.
 *
 * ⚠️ **What a new field DOES need is a classification, and it is a declaration
 * rather than a policy**: `.meta({ propagate: true })` for a payload field,
 * `.meta({ derived: true })` if a derivation writes it (it is then never
 * compared and recomputed afterwards), or `.meta({ propagate: false })` if the
 * key means different things on the two documents. An untagged shared field is
 * reported `undeclared` and both shared-field callers THROW (core#116) — it used
 * to propagate by default, which silently merged homonyms.
 */
export interface InvoiceDocDestinationType extends DocDestinationType {
  /**
   * The source order this pair is scoped to (ruling 109: one key on both sides,
   * the collection read off the side).
   */
  uid_source: string;
}

export const InvoiceDocDestination: z.ZodType<InvoiceDocDestinationType> = z
  .strictObject({
    // The one key the invoice grain adds: which of a multi-order invoice's source
    // orders this pair is scoped to (ruling 109: `uid_source`, one spelling on both
    // sides; it replaced `uid_order`). It sits FIRST, which is what makes the spread
    // below order-preserving: `DestinationPairCore` is the rest of this object in
    // its existing order.
    uid_source: FirestoreId,
    // 🔴 **THIS LIST USED TO INHERIT NOTHING.** It restated `DocDestination`'s six
    // keys by hand, and had already drifted: it kept `z.boolean().default(false)`
    // on `customer_collecting` / `customer_returning` after `9435a15` made both
    // REQUIRED on the order grain. Nothing could see it — the TYPE is inherited
    // through `extends`, so the compiler was satisfied, and the default is inert on
    // a write, so no document ever gained the flag it let a writer omit.
    //
    // ⚠️ **The 16 absent flags this dropped default produced were REPAIRED before
    // it was removed** (core#101, 2026-09-09, prod and dev), and repaired by
    // projecting each invoice's source order rather than by writing the default —
    // it would have been wrong on 5 of the 8 documents. The tightening is only safe
    // because the census reads 0, and it reads 0 because a migration ran.
    //
    // ⚠️ The invoice's divider REUSES the order's (`adoptOrderDividerStructure`
    // keeps a divider the invoice already carries under the same uid), so a pair
    // projected by `toInvoiceDestinationPair` arrives already keyed correctly.
    ...DestinationPairCore,
  });

/**
 * A destination pair as a client sends it to an invoice: the receivable pair
 * input ({@link DestinationPairInputCore}) scoped to its source order. `uid` is
 * required, because a pair is addressed by `(uid_source, uid)`.
 *
 * The input twin of {@link InvoiceDocDestination}. It strips rather than refuses,
 * so a stored pair echoed back loses its `_fs` mirrors and `days_active` at the
 * boundary, and a writer must read neither off it.
 */
export interface InvoiceDestinationInputType extends DestinationType {
  /** The source order (ruling 109). */
  uid_source: string;
  uid: string;
}

/** Zod schema for {@link InvoiceDestinationInputType}. */
export const InvoiceDestinationInput: z.ZodType<InvoiceDestinationInputType> = z.object({
  uid_source: FirestoreId,
  uid: z.uuid(),
  ...DestinationPairInputCore,
});

// ── Document schema ──────────────────────────────────────────────

/** An invoice document in the invoices Firestore collection. */
export interface Invoice {
  uid: string;
  number: number;
  status: InvoiceStatusType;
  query_by_orders: string[];
  number_orders: number[];
  /**
   * Flat mirror of every record a line bills (`out_of_service[].uid`),
   * deduplicated — written by
   * the invoice writer, never sent by a client. It exists so "which invoices
   * bill this lost/damaged record" is one `array-contains-any` query rather
   * than a scan of every line of every invoice.
   *
   * Optional while the reader ships ahead of the writer (the add-a-field
   * order); absent reads as `[]`.
   */
  query_by_out_of_service?: string[];
  /**
   * Every `destinations/{uid}` an endpoint of this document names, once each:
   * the index a destination merge finds it by. `deriveEndpointMirrors` writes it
   * with `query_by_contacts`, from this document's own pairs, and the schema
   * refuses a stale one.
   */
  query_by_destinations: string[];
  /**
   * Every contact an endpoint of this document names: the index a contact merge
   * finds it by. A billing or credit document has no initiator, so its endpoints
   * are the whole list. Written with {@link query_by_destinations}.
   */
  query_by_contacts: string[];
  /**
   * This invoice's exemption, or `null` to inherit the organization's.
   *
   * ⚠️ **Sticky**: `org.tax_exempt || doc.tax_exempt === true`, never
   * `doc ?? org` — see `Order.tax_exempt` for the full rule and why `false`
   * asserts nothing rather than un-exempting.
   *
   * Optional through api-cloudrun#409 Phase 1.
   */
  tax_exempt?: boolean | null;
  /**
   * Which store this invoice sells FROM — the ORIGIN for Illinois origin
   * sourcing, and the invoice-side twin of {@link Order.uid_store}.
   * `null`/absent means the `default: true` store, so the 1,019 existing
   * invoices need no migration.
   *
   * ⚠️ **Not `booking.uid_store`**, which is per-line and records which store's
   * stock filled that line. Origin sourcing is a property of the DOCUMENT.
   *
   * ⚠️ An invoice's origin is its OWN, not its source order's. It is projected
   * from the order at create and then editable, exactly as
   * `destinations[i].jurisdiction` is — because a correction arrives on the
   * invoice (api-cloudrun#630).
   */
  uid_store?: string | null;
  date: string;
  date_fs: FirestoreTimestampType;
  /**
   * When payment is due, or `null` for none — ONE spelling of "no due date",
   * the bill's (billing ruling 274, ruling 204's explicit empty). It was absent
   * on the invoice and `null` on the bill. Checked with its mirror by
   * `checkDueDate` (`schemas/common.ts`).
   */
  due_date: string | null;
  /** The `Timestamp` mirror of {@link due_date}; `null` exactly when it is. */
  due_date_fs: FirestoreTimestampType | null;
  /**
   * Required, non-nullable, and the SAME declaration as `Order.subject` and
   * `Fulfillment.subject` — `""` is "no subject" at all three grains
   * (core#97 increment 3, 2026-09-09). This grain used to be the outlier:
   * `z.string().nullable()`, because `createInvoice` wrote `input.subject ??
   * null` while `createOrder` wrote `subject: ""` and the fulfillment
   * projection wrote `orderNew.subject ?? ""`. One document, three grains, two
   * spellings of the same absence.
   *
   * 🔴 **The census did NOT license this on its own, and reading it that way
   * was the error worth recording.** `subject` measured 0 null and 0 absent
   * across all three grains in prod and dev (1,020 orders / 1,040 invoices /
   * 1,020 fulfillments, 2026-09-09) — and that is evidence about the INPUTS SO
   * FAR, not about the writer. `CreateInvoiceInputType.subject` is
   * `z.string().optional()`, so the very next invoice created without one would
   * have been written `null` and refused here. This is the `orders.crms_status`
   * trap in `core/CLAUDE.md` § *Making a field REQUIRED* verbatim: 995/995
   * present, and requiring it would 400 the native create path the first time
   * it ran. **The WRITER is what distinguishes the two cases, and it moved
   * first** — `api-cloudrun` `createInvoice` now writes `input.subject ?? ""`,
   * landed and pinned before this tightened.
   *
   * ⚠️ Note this is a bare `z.string()` and not `z.string().default("")`, which
   * is what order and fulfillment carried until this same commit. A
   * `.default()` is inert on a write (`validateBeforeWrite` discards
   * `result.data`), so its one effect was to let a writer OMIT the key — the
   * looser accepted set, and the one that yields `undefined` from
   * `docData<T>`. `getInitialValues` is unaffected: its `case "string"` already
   * returns `""`, which is why all three grains' form seeds are byte-identical
   * before and after.
   *
   * ⚠️ `CreateInvoiceInputType.subject` stays `.optional()`: a CLIENT may omit
   * it and the writer supplies `""`. Normalize at the writer, require at
   * storage — the same split `reference` below describes, which differs
   * only in that its absence really is `null` at every grain.
   */
  subject: string;
  /**
   * ⚠️ **`.nullable()`, deliberately NOT `.optional()`** — present-and-null, never
   * absent. Under `z.strictObject` those are different accepted sets, and the
   * absent one is the state that yields `undefined`: an invoice missing this key
   * made `stageOrderInvoiceSync` hand `patch.reference = undefined` to the write
   * boundary, which 400s the whole ORDER update (api-cloudrun#850's test found
   * it). Tightened 2026-09-05 on evidence: all four invoice writers already do
   * `reference: input.reference ?? null`, all 1,037 prod invoices carry the key
   * (857 of them `null`), and its sibling `subject` above was already bare
   * `.nullable()` — so this field was the outlier, not the convention.
   *
   * `CreateInvoiceInputType.reference` stays optional: a CLIENT may omit it and
   * the writer supplies `null`. Normalize at the writer, require at storage.
   */
  reference: string | null;
  counterparty: DocumentOrganizationSnapshotType;
  /**
   * Required, and possibly empty — but only for a STANDALONE invoice. The lower
   * bound is real and already here; it lives on the document `.refine()` at the
   * bottom of `InvoiceSchema` rather than on the array:
   * `query_by_orders.length === 0 || destinations.length >= 1`. So an invoice
   * linked to at least one source order is held to `.min(1)` exactly as
   * `OrderDocument.destinations` and `Fulfillment.destinations` are; an invoice
   * with no source order is not.
   *
   * ⭐ **That conditional bound was a design intention, and core#97 increment 3
   * turned it into a measured one.** **31 stored invoices carry `[]` in prod and
   * dev** — 29 always did, and 2 more were repaired into it from an ABSENT key
   * on 2026-09-09 (see below), which is why the total is 31 and not 29 and why
   * nothing about the population changed. All 31 are FLAT
   * CRMS-ingested invoices: every one has a `crms_id`, an empty `number_orders`
   * and an empty `query_by_orders` (26 from the 2025-12-02 import, 5 from the
   * CRMS webhook between 2026-07-28 and 2026-08-17). **0 of 1,040 are empty AND
   * order-linked, in both projects** — so the refine is being used by precisely
   * the class it was written for, rather than exempting a population nobody had
   * looked at.
   *
   * 🔴 **So do NOT "add the missing `.min(1)`" to the array.** An unconditional
   * bound is strictly stronger than that refine and would refuse every one of
   * those 31 on its next write — 30 are `paid` and #2386 is `issued` and
   * future-dated (2026-09-17), so all of them are still writable, and the refusal would
   * surface on an operator unable to save rather than on a deploy. A pair is
   * PROJECTED from its order by `toInvoiceDestinationPair`; an invoice with no
   * order has nothing to project, and `[]` is its true state rather than a gap.
   *
   * ⭐ And it would buy nothing going forward: `createInvoice` always assigns
   * this key, `CreateInvoiceInputType.query_by_orders` is `.min(1)`, and an
   * order's own `destinations` is `.min(1)` — so a natively created invoice
   * structurally cannot have fewer than one pair. The empty array is an artifact
   * of an ingest that closed on 2026-09-04.
   *
   * 🔴 **What WAS a defect is the `.default([])`, and it is now dropped.** A
   * default is inert on a write (`validateBeforeWrite` discards `result.data`),
   * so its one effect was to let a writer omit the key entirely — which 2
   * invoices did, against a declaration that is non-optional. `docData<Invoice>`
   * casts rather than parses, so those two handed every reader `undefined` where
   * this type promises an array, and the document `.refine()` above would have
   * thrown on `inv.destinations.length` had anything actually parsed them. That
   * is `reference`'s failure above verbatim (api-cloudrun#850), and core#83's
   * class. Both were repaired to an explicit `[]` in prod and dev before this
   * dropped, by `api-cloudrun/scripts/backfill-invoice-destinations-key.ts` —
   * **a one-shot, since deleted with the pin bump that adopted this schema.**
   * ⚠️ The re-runnable check is not that script but
   * `api-cloudrun/scripts/audit-document-grain-parity.ts`, whose
   * "invoices: destinations key ABSENT" row is this field's gate and must read
   * 0, beside an "EMPTY array" row that is EXPECTED to read 31.
   */
  destinations: InvoiceDocDestinationType[];
  items: InvoiceDocItemType[];
  totals: InvoiceDocTotalsType;
  xero_id: string | null;
  pdf_versions: Array<{
    version: number;
    /** The PDF, under this invoice: `invoices/{uid}/{uuid}.pdf`. */
    file_key: string;
    created_at: FirestoreTimestampType;
    created_by: ActorRefType;
    deleted_at: FirestoreTimestampType | null;
    /**
     * The render params this version's PDF was actually rendered at, as the
     * renderer resolved them. `{}` means none were recorded (every row written
     * before the field existed — of which there are none, the array being
     * empty corpus-wide when it landed).
     */
    params: Record<string, boolean>;
    /**
     * The param DECLARATION this row's `params` was resolved against — see
     * {@link RenderParamsContext}. `null` = not recorded.
     */
    params_context: RenderParamsContext | null;
    /**
     * `documentSourceHash("invoice", …)` of the invoice this row's PDF was
     * rendered from — see `Quote.source_hash`. Required.
     */
    source_hash: string;
  }>;
  /** @deprecated Legacy CRMS field — not set on new invoices. */
  /**
   * ⚠️ **1,019 of 1,019 in both environments, and it stays optional.** The
   * number describes the INGEST, not the document: `createInvoice`
   * (`api-cloudrun/src/services/invoices.ts`) writes no top-level `crms_id` at
   * all, so a natively created invoice has no key. Every stored invoice carries
   * one because every stored invoice came from CRMS.
   *
   * ⚠️ Note the asymmetry with `Order.crms_id`, which IS required-and-nullable:
   * `createOrder` stamps an explicit `null` and this writer does not. The two
   * corpora read identically and the schemas correctly differ.
   */
  crms_id?: number | null;
  /** @deprecated Legacy CRMS field — not set on new invoices. */
  crms_opportunity_ids?: number[];
  /**
   * When the invoice was voided, stamped by every void path: the bill's field
   * and the bill's rule (billing ruling 272, `isVoided`,
   * `schemas/_invoice-freeze.ts`). **Absent means not voided**, or voided before
   * the stamp existed (`amount_void_cents` then says so). The W2 cutover stamps
   * it only on void invoices whose void money is 0 (prod: 2), where nothing else
   * records the void.
   */
  voided_at?: FirestoreTimestampType;
  /**
   * Required. `createInvoice` stamps `invoiceThreadDoc.uid` in the same
   * transaction that writes the invoice, and **1,019 of 1,019 in prod and dev
   * carry the key** (2026-08-23, `orderBy` key-presence).
   */
  uid_thread: string;
  version: number;
  created_by: ActorRefType;
  updated_by: ActorRefType;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/** Zod schema for an Invoice document. */
export const InvoiceSchema: z.ZodType<Invoice> = z.strictObject({
  uid: FirestoreId,
  number: z.int().meta({ column: true, label: "#", linkTo: "invoiceDetail" }),
  status: InvoiceStatus.meta({ column: true, label: "Status" }),
  query_by_orders: z.array(z.string()),
  number_orders: z.array(z.int()).meta({
    column: true,
    label: "Order #",
  }),
  query_by_out_of_service: z.array(OutOfServiceId).optional(),
  query_by_destinations: z.array(FirestoreId).meta({ derived: true }),
  query_by_contacts: z.array(FirestoreId).meta({ derived: true }),
  // `tax_profile` was DELETED here — api-cloudrun#596 item 3's contract third,
  // applied to prod (2,317 documents) and dev on 2026-08-22. The three steps
  // were forced, not ceremonial: every write validates the FULL document and
  // this is a `z.strictObject`, so a schema that has dropped the key REJECTS
  // every stored document still carrying it. Optional → empty storage → delete.
  tax_exempt: z.boolean().nullable().optional().meta({
    column: true,
    label: "Tax Exempt",
  }),
  uid_store: FirestoreId.nullable().optional(),
  // The ISO field carries the annotation; its `_fs` Timestamp mirror is the
  // same column under the other encoding — see `FS_MIRROR_SUFFIX`.
  date: chicagoStartOfDay().meta({
    column: true,
    label: "Date",
    serverSortVia: "date_fs",
    xero: true,
  }),
  date_fs: FirestoreTimestamp,
  due_date: chicagoStartOfDay().nullable().meta({
    column: true,
    label: "Due Date",
    serverSortVia: "due_date_fs",
    xero: true,
  }),
  due_date_fs: FirestoreTimestamp.nullable(),
  // `mask` — see the note on `subject` in `order.ts`; same field, same ruling.
  // Bare `z.string()`, identical to the other two grains as of core#97
  // increment 3 — the interface above carries the evidence and the ordering.
  subject: z.string().meta({
    pii: "mask",
    column: true,
    label: "Subject",
    linkTo: "invoiceDetail",
    xero: true,
  }),
  // `.max(255)` matches `OrderDocument.reference` and `Fulfillment.reference`;
  // this grain was the only one without a bound. 0 of 1,040 stored invoices
  // exceed it in either project (2026-09-09 census).
  reference: z.string().max(255).nullable().meta({
    column: true,
    label: "Reference",
    linkTo: "invoiceDetail",
    xero: true,
  }),
  counterparty: DocumentOrganizationSnapshot,
  // No `.default([])`, and the lower bound is CONDITIONAL and lives on the
  // document `.refine()` at the bottom of this schema — see the interface,
  // which carries both rulings and the populations behind them. Do not add an
  // unconditional `.min(1)` here: it is strictly stronger than that refine and
  // refuses the standalone class the refine deliberately admits. Re-run
  // `api-cloudrun/scripts/audit-document-grain-parity.ts` before changing
  // either — its "destinations key ABSENT" row is this field's gate and must
  // read 0, and its "destinations is an EMPTY array" row is EXPECTED to read 31
  // and must NOT be driven down.
  destinations: z.array(InvoiceDocDestination),
  items: z.array(InvoiceDocItem).meta({ label: "Item" })
    .superRefine(checkZeroPricedComponents),
  totals: InvoiceDocTotals,
  xero_id: XeroId.nullable(),
  // REQUIRED as of the documents-menu campaign (api-cloudrun#651), and the
  // writer is what licenses it: `createInvoice` has always written
  // `pdf_versions: []` on create (`services/invoices.ts`), so the 143 prod
  // invoices lacking the key are legacy, not output of the current create path
  // — backfilled to `[]` in the same campaign. Contrast `crms_id` four lines
  // below, same census shape and deliberately NOT tightened, because
  // `createInvoice` writes no top-level `crms_id` at all.
  // The journal now has a client: manager's Documents menu appends through
  // `saveInvoicePdfVersion` and lists these rows.
  pdf_versions: z.array(z.strictObject({
    version: z.number(),
    file_key: InvoiceFileKey,
    created_at: FirestoreTimestamp,
    // Not a display column — this is the PDF version's author, not the
    // invoice's, and it sits inside an array nothing tabulates.
    created_by: ActorRef,
    deleted_at: FirestoreTimestamp.nullable(),
    params: z.record(z.string(), z.boolean()),
    params_context: RenderParamsContextSchema.nullable(),
    // Required — see `Quote.source_hash`. An array member cannot be censused
    // (`stored-optionality`'s `array-member-uncensusable`), so this one rests on
    // the backfill's per-row count (55 rows over 33 invoices, 0 pending in both
    // projects, 2026-09-24) rather than on a corpus census.
    source_hash: z.string(),
  })),
  // NOT tightened — see the interface. `createInvoice` writes no top-level
  // `crms_id`; the 1,019/1,019 reading is about the CRMS ingest.
  crms_id: z.int().nullable().optional(),
  crms_opportunity_ids: z.array(z.int()).optional(),
  voided_at: FirestoreTimestamp.optional(),
  uid_thread: ThreadId,
  /** Optimistic-concurrency if-match token — bumped on every whole-doc write, not a revision pointer (mirrors orders/orgs/contacts). */
  version: z.int().min(0).default(0),
  created_by: ActorRef.meta({ column: true, label: "Created By" }),
  updated_by: ActorRef.meta({ column: true, label: "Updated By" }),
  ...TimestampFields,
}).superRefine(checkStoredEndpoints).superRefine(checkLeadingDivider("invoice"))
  .superRefine(checkInvoiceExchangedFor).superRefine(checkDueDate).superRefine(checkEndpointMirrors)
  .superRefine((inv, ctx) => {
    inv.pdf_versions.forEach((version, index) => {
      if (parseFileKey(version.file_key)?.owner === inv.uid) return;
      ctx.addIssue({
        code: "custom",
        path: ["pdf_versions", index, "file_key"],
        message: "file_key must sit under this invoice",
      });
    });
  })
  // Line money is checked only while the invoice may still be repriced — see
  // `checkItemsLineMoney` for why a frozen invoice keeps money no counts reproduce.
  .superRefine((inv, ctx) => {
    if (!invoiceIsFrozen(inv)) checkItemsLineMoney(inv.items, ctx);
  }).refine(
  // The mirror must be EXACTLY the set its lines carry — a mirror is a claim
  // about the lines, and one a writer forgot to refresh would hide a billed
  // record from the double-bill check. Absent reads as `[]`, so an invoice with
  // no L&D line needs no key at all.
  (inv) => {
    const fromLines = new Set<string>();
    for (const item of inv.items) {
      for (const entry of outOfServiceEntries(item as { quantity?: number | null })) fromLines.add(entry.uid);
    }
    const mirror = inv.query_by_out_of_service ?? [];
    return mirror.length === fromLines.size && mirror.every((u) => fromLines.has(u));
  },
  {
    message: "query_by_out_of_service must list exactly the distinct out-of-service records on items",
    path: ["query_by_out_of_service"],
  },
).refine(
  (inv) => inv.query_by_orders.length === 0 || inv.destinations.length >= 1,
  {
    message:
      "destinations must be provided when the invoice is linked to at least one source order",
    path: ["destinations"],
  },
).refine(
  // EXACT, not a tolerance. Every operand is an integer count of cents, so
  // there is no representation error left to absorb and "within half a cent"
  // no longer describes anything — a half-cent gap is now unrepresentable, and
  // a one-cent gap is a real projection defect that the old epsilon would have
  // caught too.
  //
  // **The `void` exemption is RETIRED (api-cloudrun#436).** It read
  // `inv.status === "void" || …` because Xero closes a voided invoice's balance
  // while the journal still folded to `total` — true of the old field-override
  // model, and the cost was that the identity said nothing at all about a void
  // invoice. It could not distinguish "balance correctly zeroed" from "voided by
  // a path that forgot to zero it", which is the entire class #436 describes. A
  // void is now a `void` settlement summing into `amount_void_cents`, the fold
  // produces the 0 by itself, and the identity holds on all four buckets for
  // every invoice in the corpus.
  (inv) =>
    inv.totals.amount_paid_cents + inv.totals.amount_credited_cents + inv.totals.amount_void_cents +
        inv.totals.amount_due_cents === inv.totals.total_cents,
  {
    message:
      "amount_paid_cents + amount_credited_cents + amount_void_cents + amount_due_cents must equal total_cents exactly",
    path: ["totals", "amount_due_cents"],
  },
).refine(
  // A closure says "this $0 invoice is done". On an invoice that owes money it
  // would read `paid` with a balance outstanding — the #2396 shape from the other
  // side — so it is unrepresentable rather than policed by every writer.
  (inv) => (inv.totals.closure_count ?? 0) === 0 || inv.totals.total_cents === 0,
  {
    message: "closure_count > 0 is legal only on an invoice whose total_cents is 0",
    path: ["totals", "closure_count"],
  },
).refine(
  // The stored status IS the derivation's answer (one-document-model Phase 4), so
  // a writer that moved the money and forgot the status cannot commit. Measured
  // 2026-11-08: 0 of 1,115 prod and 1,118 dev invoices disagreed.
  (inv) => inv.status === deriveInvoiceStatus(inv),
  { message: "status must equal deriveInvoiceStatus over the totals", path: ["status"] },
).refine(
  // The bill's rule (billing ruling 272), one function for both.
  (inv) => (inv.status === "void") === isVoided(inv),
  { message: "an invoice is void exactly when it carries a void stamp or void money", path: ["status"] },
).meta({
  title: "Invoice",
  collection: "invoices",
  displayDefaults: {
    columns: ["number", "counterparty.path", "reference", "subject", "status"],
    filters: { status: [] },
    sort: { column: "number", direction: "desc" },
  },
});

// ── Input schemas ────────────────────────────────────────────────

/**
 * Item price input: every key stated (ruling 204), the derived keys the
 * pricer's (Q3). See {@link ItemPriceType}.
 */
export interface InvoiceItemInputPriceType {
  /** See {@link ItemPriceType.price_formula}. */
  price_formula: PriceFormulaRef | null;
  /** See {@link ItemPriceType.rates}. */
  rates: RateSnapshotType[];
  base_percent: number | null;
  discount: DiscountInputType | null;
  /**
   * The line's stated GROSS over its quantity (ruling 189) — set makes a STATED
   * line, `null` a RATE line priced from `rates` (ruling 190: a submitted row is
   * the row). The writer turns the discount terms into cents once against it
   * (`applyDiscountTerms`, D7).
   */
  stated_cents: number | null;
}

const InvoiceItemInputPrice: z.ZodType<InvoiceItemInputPriceType> = z.object({
  price_formula: PriceFormulaRefInput.nullable(),
  rates: z.array(z.object({ rate_key: RateKey, amount_cents: z.int() })),
  base_percent: z.number().nullable(),
  // No `counts`, `taxes` or other derived key: the pricer's (Q3), stripped if sent.
  discount: DiscountInput.nullable(),
  // Untagged: an input declares its own twin of `StatedCore` (the payable
  // inputs' precedent); the merge and the Xero hash read the stored schema.
  stated_cents: z.int().min(0).nullable(),
}).superRefine(checkLinePriceInput);

/**
 * A billable invoice line as a client sends it — the input mirror of
 * `InvoiceDocLineItem`.
 *
 * `uid_order` / `uid_delivery` / `uid_collection` are absent on purpose. The
 * flat schema this replaces accepted all three on any item; `buildInvoiceItems`
 * reads the destination pair only on a destination divider and reads `uid_order`
 * nowhere at all (the order divider's identity IS the source order's uid — the
 * transitional field was retired in Phase D, and the manager stopped sending
 * it). Prod agrees: 0 of 8,744 invoice line items carry any of the three.
 */
export interface InvoiceItemInputLineType {
  uid: string;
  type: DocLineItemTypeType;
  name: string;
  description: string;
  quantity: number;
  price: InvoiceItemInputPriceType;
  path: string[];
  /** @see `OrderItemLineType.ledger_account` — the same rule: stated by the client, `null` only on a custom line (ruling 205). */
  ledger_account: COACodeType;
  /** @see `OrderItemLineType.uid_tracking_category` — the same set/clear rule. */
  uid_tracking_category: string | null;
  /** @see `OrderDocLineItemType.uid_tax_class_override` — operator-authored, so it is accepted here. */
  uid_tax_class_override: string | null;
  /**
   * @see `InvoiceDocLineItemType.substituted_for`. Operator-authored, so it
   * needs an input channel: this schema is a plain `z.object` and STRIPS
   * unknown keys, and `buildInvoiceItems` rebuilds each stored line from typed
   * fields — so a field absent here is silently dropped on every PUT rather
   * than rejected.
   */
  substituted_for: SubstitutedForEntryType[];
  /**
   * @see `InvoiceDocLineItemType.exchanged_for`. Needs an input channel for the
   * `substituted_for` reason above. A stripping list ({@link ExchangedForListInput}),
   * so this input adds no strict node.
   */
  exchanged_for: ExchangedForEntryType[];
  /**
   * @see `InvoiceDocLineItemType.zero_priced`. NOT operator-authored — it is
   * projected from the order line — and it still needs an input channel, for
   * exactly the reason above: `buildInvoiceItems` rebuilds every stored line
   * from typed fields, so without this key here the next `PUT /invoices` would
   * strip the backfilled value off every line of that invoice, silently.
   *
   * ⚠️ The API does not trust it blindly either — `checkZeroPricedAmount` ties
   * `true` to every rate being `0`, so a client cannot flag a line it also
   * charges for.
   */
  zero_priced: boolean | null;
  /**
   * @see `InvoiceDocLineItemType.quantity_per_parent`. Projected from the order
   * line, and needs an input channel for the `zero_priced` reason above:
   * `buildInvoiceItems` rebuilds every line from typed fields.
   */
  quantity_per_parent: number | null;
  /**
   * @see `InvoiceDocLineItemType.out_of_service`. Needs an input channel for
   * the `substituted_for` reason: `buildInvoiceItems` rebuilds every stored line
   * from typed fields, so a key absent here is dropped on every PUT.
   */
  out_of_service: OutOfServiceEntryType[];
  /**
   * @see `InvoiceDocLineItemType.path_source_item`. Operator-authored (a drop or
   * a split in the manager), so it needs an input channel for the
   * `substituted_for` reason. The API checks it names a line of the row's own
   * order (core#125 D3).
   */
  path_source_item: string[] | null;
  /**
   * @see `InvoiceDocLineItemType.units_from`. Echoed by the client so an operator
   * edit of a part keeps the units it covers (ruling 174); the server stamps it.
   */
  units_from: number | null;
}

// Un-annotated for `_zod.propValues`, `z.object` so unknown keys are stripped
// rather than rejected — see the note on `OrderItemLineInner`.
const InvoiceItemInputLineInner = z.object({
  uid: ItemUid,
  type: z.enum(DOC_LINE_ITEM_TYPES),
  // Catalog product name — not customer data. See `OrderDocLineItem.name`.
  //
  // 🔴 **Bounded to match the STORED schema (core#102).** Until 2026-09-09 this
  // was a bare `z.string()` while `LineItemCore.name` is `.min(1).max(100)`, so
  // a client could send `""`, pass request validation, and have the document
  // refused one layer down at `validateBeforeWrite` — an opaque failure inside
  // the write path instead of a clean rejection at the boundary. `CLAUDE.md`
  // § *Making a field REQUIRED* step 3 is the rule: tighten the input in the
  // same pass, wherever the writer cannot supply the value itself. The API
  // cannot invent an item name.
  //
  // ⭐ **`initial: ""` is what keeps "add a blank row, then type into it"
  // working**, and it is deliberately NOT a loosening of the constraint: the
  // form seeds an empty box, and a SUBMIT of `""` is still refused. ⚠️ Measured
  // 2026-09-09: it is redundant against `getInitialValues` today — `resolveField`
  // hits `case "string": return ""` whether or not the node carries `.min(1)`,
  // so all three spellings yield `{"name":""}`. Kept as an explicit statement of
  // intent, because the bound would otherwise read as forbidding a blank row.
  name: z.string().min(1).max(100).meta({ pii: "none", initial: "" }),
  // Line-item text — not customer data. See `OrderDocLineItem.description`.
  description: z.string().meta({ pii: "none" }),
  // `.min(0)` to match `LineItemCore.quantity`; the input admitted a negative.
  // ⚠️ **No `.meta({ initial })` beside it, and that is checked rather than
  // assumed** — no `quantity` field anywhere in the package carries one, and
  // `getInitialValues` derives `0` from `case "number"`, which is the RIGHT
  // seed. The five fields that do carry an `initial` are `z.boolean().default(true)`,
  // where the type-derived zero is wrong. Same reasoning `9435a15` recorded for
  // the destination pair's two flags.
  quantity: z.int().min(0),
  price: InvoiceItemInputPrice,
  path: z.array(ItemUid),
  // Every key below is required with its empty value (ruling 204).
  ledger_account: ReceivableAccountCode,
  uid_tracking_category: FirestoreId.nullable(),
  uid_tax_class_override: FirestoreId.nullable(),
  substituted_for: SubstitutedForList,
  zero_priced: z.boolean().nullable(),
  quantity_per_parent: z.number().min(0).nullable(),
  out_of_service: BilledOutOfServiceListInput,
  path_source_item: z.array(ItemUid).min(1).nullable(),
  units_from: UnitsFromField,
  exchanged_for: ExchangedForListInput,
}).superRefine(checkItemPriceFormula).superRefine(checkOutOfServiceLineType);

/** Zod schema for a billable invoice line (input). */
export const InvoiceItemInputLine: z.ZodType<InvoiceItemInputLineType> =
  InvoiceItemInputLineInner;

/** A destination divider as a client sends it. */
export interface InvoiceItemInputDestinationType {
  uid: string;
  type: "destination";
  name: string;
  description: string;
  path: string[];
  /** See {@link InvoiceDocDestinationItemType.path_extension_for}. */
  path_extension_for: string[] | null;
}

// `z.strictObject`, unlike the line arm above — see the note on
// `OrderItemDestinationInner`: a divider has no extra stored fields for a client
// to ship back, so strictness turns "a divider carrying a price" into a 400 that
// names the key rather than a silent strip.
const InvoiceItemInputDestinationInner = z.strictObject({
  uid: ItemUid,
  type: z.literal("destination"),
  // Venue label, not a person. See `DestinationDividerArm.name`. Every key
  // required (ruling 204 Q7); `""` is a value.
  name: z.string().max(200).meta({ pii: "none" }),
  description: z.string().meta({ pii: "none" }),
  path: z.array(ItemUid),
  path_extension_for: z.array(ItemUid).min(1).nullable(),
  // `.nullable()`, not merely `.optional()` (api-cloudrun#492). The divider
  // BUILDER writes `?? null`, so the stored shape carries an explicit `null`
  // whenever the client omitted the id — and the manager drafts an invoice from
  // an order by projecting those stored dividers straight back through this
  // schema. Accepting only `undefined` therefore 400s on a payload the system
  // itself produced: `expected string, received null`, making an order created
  // through POST /orders un-invoiceable through the manager's own draft flow.
  //
  // Widening what the boundary ACCEPTS, and nothing downstream: every reader on
  // a stored divider already treats `null` and absent identically, and the
  // builder already writes `?? null`. It cannot break an older client either —
  // a widening never rejects what was previously valid.
});

/** Zod schema for a destination divider (invoice input). */
export const InvoiceItemInputDestination: z.ZodType<
  InvoiceItemInputDestinationType
> = InvoiceItemInputDestinationInner;

/** A group divider as a client sends it. */
export interface InvoiceItemInputGroupType {
  uid: string;
  type: "group";
  name: string;
  description: string;
  path: string[];
}

// Strict for the same reason as the destination arm above.
const InvoiceItemInputGroupInner = z.strictObject({
  uid: ItemUid,
  type: z.literal("group"),
  // Section header drawn from the catalog. See `GroupDividerArm.name`. Required
  // and bounded as the stored arm (ruling 204 Q7).
  name: z.string().min(1).max(100).meta({ pii: "none" }),
  description: z.string().meta({ pii: "none" }),
  path: z.array(ItemUid),
});

/** Zod schema for a group divider (invoice input). */
export const InvoiceItemInputGroup: z.ZodType<InvoiceItemInputGroupType> =
  InvoiceItemInputGroupInner;

/** An order divider as a client sends it — invoice-only, scopes items to a source order. */
export interface InvoiceItemInputOrderType {
  uid: string;
  type: "order";
  name: string;
  description: string;
  path: string[];
}

// Strict for the same reason as the destination arm above.
const InvoiceItemInputOrderInner = z.strictObject({
  // The divider's identity IS the source order's doc id — see
  // `InvoiceDocOrderItem`.
  uid: ItemUid,
  type: z.literal("order"),
  name: z.string().max(200).meta({ pii: "none" }),
  description: z.string().meta({ pii: "none" }),
  path: z.array(ItemUid),
});

/** Zod schema for an order divider (invoice input). */
export const InvoiceItemInputOrder: z.ZodType<InvoiceItemInputOrderType> =
  InvoiceItemInputOrderInner;

/** Input version of an invoice item — a line, or one of the three dividers. */
export type InvoiceItemInputType =
  | InvoiceItemInputLineType
  | InvoiceItemInputDestinationType
  | InvoiceItemInputGroupType
  | InvoiceItemInputOrderType;

/**
 * Zod schema for an invoice item (input) — discriminated on `type`, mirroring
 * the stored {@link InvoiceDocItem} union.
 *
 * `type` was itself `.optional()` here, which is why `buildInvoiceItems`
 * carried two `item.type ?? "rental"` defaults — and `rental` is the one type
 * whose stored contract demands a `price.replacement` that path never supplies,
 * so an item that omitted `type` was defaulted into the single most restrictive
 * shape. It is required now; the manager has always sent it (0 of 10,603 stored
 * invoice items lack one).
 *
 * The line arm comes first for the same `getInitialValues` reason as
 * {@link OrderItem}, and carries `checkItemPriceFormula` for the same reason —
 * it is the one contract axis an invoice price shape can answer (no
 * `stock_method`, no `price.replacement`; running the full check would reject
 * all 7,076 prod invoice rentals).
 *
 * NOTE there is deliberately no "first item must be a destination" refine on the
 * invoice side, unlike `CreateOrderInput`: 28 prod invoices legitimately start
 * with a line item — the flat CRMS invoices with no order divider at all.
 */
const InvoiceItemInputSchema: z.ZodType<InvoiceItemInputType> = z
  .discriminatedUnion("type", [
    InvoiceItemInputLineInner,
    InvoiceItemInputDestinationInner,
    InvoiceItemInputGroupInner,
    InvoiceItemInputOrderInner,
  ]);

/** Input schema for POST /invoices — create an invoice from orders. */
export interface CreateInvoiceInputType {
  /**
   * One per submit: the invoice's id is derived from it, so a retried create
   * returns the invoice it made (billing ruling 271), as a bill's and a credit's do.
   */
  uuid_session: string;
  /**
   * Every order the invoice bills. **With no `items`, the invoice IS the
   * remainder of every one of them** (one-document-model rulings 168, 172; the
   * one remainder builder, both sides): what each bills that no live invoice
   * has, owed time included as date-extension sections, built by the server
   * from the orders and every invoice linked to them. When nothing is left
   * anywhere, that is exactly the divider skeleton. `items` present are the
   * client's rows. `remaining_of_order` (one order, a flag) retired here: the
   * remainder is derived, never asked for.
   */
  query_by_orders: string[];
  counterparty: { uid: string };
  /**
   * **The only tax fact a draft states.** `tax_profile` left this input at
   * api-cloudrun#596 item 2: the server derives an invoice's tax from the
   * organization's axes and the destinations it already projects, and the
   * document-level LOCATION profiles that were once the only home for an
   * order's jurisdiction now live on `destinations[i].jurisdiction` (migrated
   * 2026-08-21, 55 documents).
   *
   * The precedent for the removal is #409, which stripped `ledger_account` from
   * the input on the same argument: the account is server-resolved from the
   * product, and the client reads it rather than authoring it.
   *
   * Sticky with the customer's — see `CreateOrderInput.tax_exempt`.
   */
  tax_exempt?: boolean;
  /**
   * The ORIGIN axis. `null`/absent means the `default: true` store — so this is
   * additive for every existing caller. See {@link Invoice.uid_store}.
   */
  uid_store?: string | null;
  items?: InvoiceItemInputType[];
  destinations?: InvoiceDestinationInputType[];
  date?: string;
  due_date?: string;
  subject?: string;
  reference?: string | null;
}

/** Input schema for creating an invoice. */
export const CreateInvoiceInput: z.ZodType<CreateInvoiceInputType> = z.object({
  uuid_session: z.uuid(),
  query_by_orders: z.array(z.string()).min(
    1,
    "At least one source order is required",
  ),
  counterparty: z.object({ uid: FirestoreId }),
  tax_exempt: z.boolean().optional(),
  uid_store: FirestoreId.nullable().optional(),
  items: z.array(InvoiceItemInputSchema).optional(),
  destinations: z.array(InvoiceDestinationInput).optional(),
  date: chicagoStartOfDay().optional(),
  due_date: chicagoStartOfDay().optional(),
  subject: z.string().optional(),
  // Bounded at the stored maximum (core#102); `Invoice.reference` is `.max(255)`.
  reference: z.string().max(255).nullable().optional(),
});

/** Input schema for PUT /invoices/:uid — partial update. */
export interface UpdateInvoiceInputType {
  /**
   * RE-ADDRESS this invoice — the organization it bills.
   *
   * **Uid only, and deliberately non-strict**: every other key a caller sends is
   * stripped, because the server is the sole author of the stored snapshot
   * (`buildResolvedOrganizationSnapshot`). A client cannot state the frozen
   * chain, the resolved billing address or either tax axis.
   *
   * ⚠️ **OPTIONAL, not required.** This is a partial update and the manager's
   * `buildDiff` ships only dirty keys, so requiring it would 400 every
   * `subject`-only PUT.
   *
   * ⚠️ **There is deliberately no clear verb.** An invoice always bills
   * somebody; `null` would have no meaning.
   *
   * 🔴 **FROZEN once the invoice carries a settlement, is `paid`, or is
   * `void`** — `invoiceIsFrozen`. Reversing the payment to zero unfreezes it,
   * with no stored flag anywhere. Re-addressing also REPRICES, because the
   * resolved `jurisdiction_claim` and `tax_exempt` move with the organization.
   */
  counterparty?: { uid: string };
  /**
   * The one operator transition a PUT makes: `"issued"`, the bill's
   * `UpdatePurchaseBillInput.status` (one-document-model ruling 188). A void is
   * `POST /invoices/{uid}/void` (`VoidBillingInput`); `paid` / `part_paid` are
   * derived from settlements; `draft` is never returned to.
   */
  status?: "issued";
  /**
   * The EXEMPTION axis. Absent = leave unchanged; `false` = this invoice
   * asserts none. No `null` arm, for the reason on `UpdateOrderInput`.
   *
   * ⚠️ There is deliberately no `tax_profile` here, and there is none on
   * {@link CreateInvoiceInputType} either any more — an invoice's profile was
   * never editable after create, and it stopped being writable at all at
   * api-cloudrun#596 item 2.
   */
  tax_exempt?: boolean;
  /**
   * The ORIGIN axis. Absent = leave unchanged; `null` = fall back to the
   * `default: true` store. See {@link Invoice.uid_store}.
   */
  uid_store?: string | null;
  items?: InvoiceItemInputType[];
  /**
   * The invoice's OWN values for its destination pairs, matched by
   * `(uid_source, uid)`. Every field the order → invoice shared-field
   * classification calls `propagated` or `atom` is writable — dates, both
   * endpoints, the customer flags and `jurisdiction` (api-cloudrun#890; it was
   * `jurisdiction` alone before that). Derived fields (`_fs` mirrors, day
   * counts) are recomputed, never read. The editable set is derived, not
   * listed: see `api-cloudrun/src/lib/pairEdit.ts`.
   *
   * ⚠️ **`uid` is REQUIRED on every pair a caller sends, and it is the pair's
   * own identity — its destination divider's uid, not `delivery.uid`.** The
   * match was on the two ENDPOINT uids until api-cloudrun#663, so correcting an
   * address changed the very key the correction was addressed by. A caller
   * echoing the stored pair back gets this right for free.
   *
   * ⚠️ **Present-vs-absent and `null` are different verbs.** An absent key
   * preserves the stored value; an explicit `null` writes it — for
   * `jurisdiction`, CLEARING the override so the pair falls back to the
   * customer's claim and then the derivation.
   *
   * ⚠️ **A pair is joined to a destination DIVIDER in `items`, both ways.** An
   * invoice may own a pair no order carries (core#124: the order → invoice sync
   * keeps a pair on neither order as the invoice's own), but only together with
   * its divider — a pair with none is refused by the write guard. Which pairs a
   * write may ADD or remove is the API's to state (core#124 Phase 2,
   * `api-cloudrun/src/services/invoices.ts`).
   *
   * ⚠️ This field was declared and **silently discarded** by the API until
   * api-cloudrun#630 — a wrong jurisdiction on an invoice could not be
   * corrected by any call.
   */
  destinations?: InvoiceDestinationInputType[];
  date?: string;
  /**
   * Explicit `null` **clears** the due date; an absent key preserves it.
   *
   * The null arm exists on the UPDATE input only, and that asymmetry is the
   * point: it is a wire-level clear VERB, not a storable value. {@link Invoice}
   * keeps `due_date` plainly `.optional()` and a cleared invoice simply loses
   * both `due_date` and `due_date_fs` — which is already a reachable document
   * shape, because `createInvoice` writes neither key when no due date is
   * supplied. {@link CreateInvoiceInputType} takes no null for the same reason:
   * omitting the field is how you create an invoice without a due date.
   *
   * ⚠️ **Whoever consumes this must clear the `_fs` MIRROR too.** `null !==
   * undefined`, `new Date(null)` is the epoch, and `Timestamp.fromDate` accepts
   * it — so a naive `if (input.due_date !== undefined)` arm stamps
   * `due_date_fs = 1970-01-01` into the field `serverSortVia` sorts on, with no
   * error anywhere. Guarded in `api-cloudrun/src/services/invoices.ts`.
   *
   * Origin: chicago-film-supplies/manager#326 — clearing the control wrote `""`,
   * which fails `chicagoStartOfDay()`, so the store aborted before any request
   * and the field showed an error indicator with no message.
   */
  due_date?: string | null;
  subject?: string;
  reference?: string | null;
  version: number;
}

/** Input schema for updating an invoice. */
export const UpdateInvoiceInput: z.ZodType<UpdateInvoiceInputType> = z.object({
  // Mirrors `UpdateOrderInput.organization` exactly — see the interface.
  counterparty: z.object({ uid: FirestoreId }).optional(),
  status: z.literal("issued").optional(),
  tax_exempt: z.boolean().optional(),
  uid_store: FirestoreId.nullable().optional(),
  items: z.array(InvoiceItemInputSchema).optional(),
  destinations: z.array(InvoiceDestinationInput).optional(),
  date: chicagoStartOfDay().optional(),
  // `.nullish()`, not `.optional()` — null is the clear verb. See the interface.
  // `""` stays rejected, which is what manager#326 needs: an empty control must
  // send null, not an empty string.
  due_date: chicagoStartOfDay().nullish(),
  subject: z.string().optional(),
  // Bounded at the stored maximum (core#102); `Invoice.reference` is `.max(255)`.
  reference: z.string().max(255).nullable().optional(),
  version: z.int().min(0),
});

/**
 * Input for an operator's void of a billing document, on EITHER side: an
 * invoice (`POST /invoices/{uid}/void`) or a supplier bill
 * (`POST /purchase-bills/{uid}/void`). One shape because it is one action,
 * `void` in `utils/document-actions.ts` (one-document-model rulings 33 and 188,
 * the billing twin of {@link VoidCreditInputType}'s ruling 182). `version` is
 * the billing document's, and a stale one is refused (409).
 *
 * Refused (the catalog's `voidRefusal`) while anything is paid or credited on
 * the document or a live credit names it. The route voids in Xero FIRST and
 * answers `VoidResponse`: 202 `queued` when Xero's limit held it. It replaced
 * `VoidPurchaseBillInput`.
 */
export interface VoidBillingInputType {
  version: number;
}

/** Zod schema for {@link VoidBillingInputType}. */
export const VoidBillingInput: z.ZodType<VoidBillingInputType> = z.object({
  version: z.int().min(0),
});
