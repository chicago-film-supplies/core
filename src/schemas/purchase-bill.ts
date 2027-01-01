/**
 * Purchase bill and supplier credit schemas — Firestore collections
 * `purchase-bills` and `purchase-credits`.
 *
 * What a supplier BILLED CFS for a purchase (an ACCPAY bill, or a SPEND bank
 * transaction — a bill born paid), and what it CREDITED back (an ACCPAYCREDIT).
 * Many bills per purchase, each its own document; each bill product item bills
 * some quantity of one purchase item; what the item has billed is the billing
 * fold over the purchase's bills and credits (ruling 42), never a stored count.
 * Design: api-cloudrun#1210; the item shape,
 * api-cloudrun#1407.
 *
 * ## Own collections, one MODEL (superseded ruling)
 *
 * This docblock used to argue against `invoices` with a direction: every AR
 * reader would need a direction filter. That argument stands for the
 * COLLECTION — bills and supplier credits stay their own collections (owner,
 * 2026-11-07) — and it was never an argument against sharing a MODEL.
 * api-cloudrun's `one-document-model` plan moves the supplier side onto the
 * customer side's: a bill is the payable twin of an invoice, a supplier credit
 * of a credit note, and every difference is an entry in `SIDE_CONTRACTS`
 * (`schemas/side.ts`) rather than a branch on the collection. No sign enters the
 * math; the side is derived from the collection, never stored.
 *
 * The bill shares the invoice's line head, posting and tax cores, its pricer and
 * sync, its status vocabulary (stored, refined against `deriveInvoiceStatus`), its
 * freeze table and its diff (`computeDocumentDiffs`).
 *
 * ## Pushed or linked
 *
 * `origin` says who authored the Xero document, and it decides which money rule
 * binds:
 *
 * - **`pushed`** — CFS authored it and POSTs it (`CFS-BILL-n` as the number, the
 *   supplier's in `Reference`). Each product item must equal its purchase
 *   item's cumulative share for the quantity it bills, to the cent, and the
 *   total is the Σ of the items — refined here as far as one document can say it, and
 *   the share itself asserted by the writer, which holds the purchase.
 * - **`linked`** — an existing Xero document CFS attaches to without pushing:
 *   every backfilled bill, and an operator linking a bill or card payment
 *   entered in Xero. Its total is XERO's, and it holds every line of that
 *   document, so its lines sum to the total exactly as a pushed bill's do
 *   (owner, 2026-12-12: Xero is the source of truth for bills, and a divergence
 *   is prevented, never supported). A Xero line that bills no purchase line is a
 *   charge on the bill alone, which the purchase ↔ bill diff shows. What is
 *   exempt is the SHARE: a linked line's money is Xero's, whatever its purchase
 *   line's cumulative share would be.
 *
 * A **card-paid purchase is a linked `bank_transaction` bill** (owner,
 * 2026-10-05; 276 of the 299 historic documents are SPEND). It is never pushed,
 * carries no due date, and gets one payable payment settlement for its whole
 * total, so "billed" and "paid" need no second code path.
 *
 * ## Totals are a settlement projection
 *
 * `totals.amount_{paid,credited,void,due}_cents` are the invoice's keys exactly,
 * because `SETTLEMENT_CONTRACTS[type].sums_into` names those storage fields and
 * `recomputeSettlementTotals` never sees which document it is folding for. The
 * identity `paid + credited + void + due === total` is refined, as on the
 * invoice.
 *
 * No tax is charged: purchases are resale-exempt (owner, 2026-10-05) and push
 * `NoTax`. A line still carries its type's tax class and `price.taxes: []` —
 * exemption, not absence (`PurchaseLinePrice`, `schemas/purchase.ts`).
 *
 * ## A bill freezes under the invoice's rules (D10)
 *
 * `INVOICE_FIELD_FREEZE` is the one table, with per-side members, and
 * `invoiceIsFrozen` (`@cfs/core/utils/invoices`) the one predicate, over a bill's
 * status and totals. `updatePurchaseBill` and the purchase → bill sync both read
 * it. Supplier credits get no table, matching sales credit notes.
 *
 * @module
 */
import { SIDE_CONTRACTS } from "./side.ts";
import { z } from "zod";
import { checkEndpointMirrors } from "./_endpoint-mirrors.ts";
import { CreditRowCore } from "./billing-row.ts";
import { FirestoreId, ItemUid, ThreadId, XeroId } from "./_uid.ts";
import { chicagoStartOfDay } from "./_datetime.ts";
import { type COACodeType, PayableAccountCode } from "./chart-of-accounts.ts";
import {
  isKitHeaderLine,
  isPurchaseLine,
  kitHeaderIssues,
  zeroPricedMoneyIssues,
  PayablePriceMoneyCore,
  payablePostingIssues,
  PURCHASE_PRODUCT_ITEM_TYPES,
  type PurchaseLinePrice,
  purchaseLineMoneyIssues,
  type PurchaseProductItemTypeType,
  type PurchaseDestinationInputType,
  purchaseDestinationInputIssues,
  payableInputUidIssue,
  payableLineUidIssue,
} from "./purchase.ts";
import { StatedCore, UnitsFromField } from "./_line-money.ts";
import {
  billingExchangedForViolations,
  checkDestinationJoin,
  checkLeadingDivider,
  type DestinationExchangeType,
  DestinationPairCore,
  DestinationPairInputCore,
  type OrderDocGroupItemType,
  PairCore,
  type PairCoreType,
  PairInputCore,
  Discount,
  DiscountInput,
  type DiscountInputType,
  PriceModifier,
  type PriceModifierType,
  TaxRef,
  TotalsCore,
} from "./order.ts";
import { LedgerPostingCore, LineItemCore, LineTaxCore, PayableKitLedgerAccount } from "./_items.ts";
import { BillingDividerArm, DestinationSectionDividerArm, GroupDividerArm } from "./_dividers.ts";
import { type CreditDocBillingItemType, CreditNoteDocTotalsSchema, type CreditNoteDocTotals, creditLineShapeIssues } from "./credit-note.ts";
import type { InvoiceDocDestinationItemType } from "./invoice.ts";
import { type PriceFormulaRef, PriceFormulaRefInput, PriceFormulaRefSchema, RateKey, RateSnapshotSchema, TierCountSchema, type TierCountType } from "./price-formula.ts";
import { deriveInvoiceStatus, isVoided } from "./_invoice-freeze.ts";
import { INVOICE_STATUS_CONTRACTS } from "./invoice.ts";
import {
  type OutOfServiceLinkCarrier,
  ActorRef,
  type ActorRefType,
  checkDueDate,
  checkDueDateInput,
  checkZeroPricedComponents,
  DocSource,
  type DocSourceType,
  FirestoreTimestamp,
  type FirestoreTimestampType,
  InvoiceStatusEnum,
  type InvoiceStatusType,
  type SettlementReasonType,
  ExchangedForList,
  ExchangedForListInput,
  type ExchangedForEntryType,
  SubstitutedForList,
  SubstitutedForListInput,
  type SubstitutedForEntryType,
  OutOfServiceList,
  OutOfServiceListInput,
  type OutOfServiceEntryType,
  outOfServiceLinkIssues,
  TimestampFields,
  SupplierSnapshot,
  type SupplierSnapshotType,
} from "./common.ts";

// ── Shared vocabulary ────────────────────────────────────────────

/** Who authored the Xero document — see the module docblock. */
export const PURCHASE_DOCUMENT_ORIGINS = ["pushed", "linked"] as const;
/** One {@link PURCHASE_DOCUMENT_ORIGINS} member. */
export type PurchaseDocumentOriginType = typeof PURCHASE_DOCUMENT_ORIGINS[number];
/** Zod schema for PurchaseDocumentOriginType. */
export const PurchaseDocumentOriginEnum: z.ZodType<PurchaseDocumentOriginType> = z.enum(
  PURCHASE_DOCUMENT_ORIGINS,
);

/**
 * Which Xero collection a bill's `xero_id` lives in. A GUID cannot say: ACCPAY
 * bills and SPEND bank transactions are both plain GUIDs, which is the
 * ambiguity `Movement.xero_id` carries unresolved (api-cloudrun#1091). A bill
 * states it.
 */
export const PURCHASE_BILL_XERO_DOCUMENTS = ["invoice", "bank_transaction"] as const;
/** One {@link PURCHASE_BILL_XERO_DOCUMENTS} member. */
export type PurchaseBillXeroDocumentType = typeof PURCHASE_BILL_XERO_DOCUMENTS[number];
/** Zod schema for PurchaseBillXeroDocumentType. */
export const PurchaseBillXeroDocumentEnum: z.ZodType<PurchaseBillXeroDocumentType> = z.enum(
  PURCHASE_BILL_XERO_DOCUMENTS,
);

/**
 * How a bill or credit line is priced: the purchase line's {@link PurchaseLinePrice}
 * (formula snapshot, rates, discount — each `propagate: true` there, so an
 * un-overridden bill line follows its purchase line; the exempt tax keys; and
 * the computed money `priceDocument` writes from the line's stated
 * `amount_cents`) plus the line's metered `counts` — `[]` on a flat line, the counts
 * a time line bills on a time one (one-document-model Phase 3).
 *
 * A LINKED document's `amount_cents` is Xero's money, stamped by the link
 * writer; the computed money follows from it like any other stated total.
 */
export interface PurchaseDocumentLinePrice extends Omit<PurchaseLinePrice, "replacement_cents"> {
  counts: TierCountType[];
}

/** Zod schema for {@link PurchaseDocumentLinePrice}. */
export const PurchaseDocumentLinePriceSchema: z.ZodType<PurchaseDocumentLinePrice> = z.strictObject({
  price_formula: PriceFormulaRefSchema,
  rates: z.array(RateSnapshotSchema).meta({ label: "Rate" }),
  discount: Discount.nullable().meta({ label: "Discount" }),
  taxes: z.array(PriceModifier).meta({ label: "Tax", derived: true }),
  taxes_base: z.array(TaxRef).optional().meta({ label: "Base Tax", derived: true }),
  counts: z.array(TierCountSchema).meta({ derived: true }),
  ...StatedCore,
  ...PayablePriceMoneyCore,
});

/**
 * The keys every bill or credit line carries beside its arm — the purchase
 * line's shared head, posting and tax cores (`schemas/_items.ts`, one instance
 * per key; see `PurchaseItemBase` for why `quantity` is still each grain's own),
 * plus the line's money.
 *
 * A line carries no per-unit windows and no span of its own: a time line
 * meters its PAIR's `charge_windows` (`destinations`), as an invoice line does
 * (one-document-model Phase 3 retired `units[]` and `dates`; 0 stored lines
 * carried either).
 *
 * `xero_line_id` is the Xero `LineItemID` of the line on a LINKED document —
 * the one id a tracking edit can address a line CFS did not author by. It is
 * stamped when the document is linked and backfilled for older links; an item
 * that cannot be paired to exactly one Xero line (several items folded into
 * one line, or lines with no item code to choose between) stays absent and is
 * refused for a tracking edit, never guessed (one-document-model, § Linked-bill
 * tracking). A PUSHED document carries none: CFS authored its lines, so the
 * settled-edit path pairs them by position, as it does an invoice's, and one
 * item may be two Xero lines (`splitExactLines`).
 */
interface PurchaseDocumentLineBase {
  uid: string;
  name: string;
  description: string;
  /** Units this item bills or un-bills (on a time line, the units its windows cover). */
  quantity: number;
  /**
   * Self-inclusive, under its purchase divider: `[purchase uid, ...the
   * purchase line's path]` for a line that bills a purchase line, authored by
   * `computePurchaseDocumentItemPaths`. A line's `uid` is its purchase line's,
   * as an invoice line's is its order line's.
   */
  path: string[];
  zero_priced: boolean | null;
  quantity_per_parent: number | null;
  ledger_account: COACodeType;
  uid_tracking_category: string | null;
  uid_tax_class: string;
  uid_tax_class_override: string | null;
  /** Net money, integer cents. */
  amount_cents: number;
  price: PurchaseDocumentLinePrice;
  /** A linked document's Xero `LineItemID`; server-set, `null` until set (ruling 204 Q2). */
  xero_line_id: string | null;
  /**
   * **The billing document this credit line credits** (ruling 34, one name on
   * both sides): a bill's uid here, an invoice's on an AR credit note. Set
   * together with {@link path_billing_item} by every writer raising the credit
   * from a bill row, because a path is a row identity within ONE document;
   * `null` on a pool, linked or charge-only credit line (ruling 104), and on a
   * close (no single bill). A pointed line sits under the bill's `billing`
   * divider: `path[0] === uid_billing` (ruling 107).
   *
   * ⚠️ **The `?` is the SHARED GRAIN's, as `reverses_billing`'s** (ruling 204
   * Q2): a bill line carries neither key (`checkPurchaseBill` refuses them), and
   * `checkPurchaseCredit` REQUIRES both on every credit line, `null` on an
   * unpointed one.
   */
  uid_billing?: string | null;
  /**
   * The `path` of the bill row credited, on the bill (ruling 34); `null` on an
   * unpointed credit line. It follows the row when a write moves it
   * (`repointCredits`, core#139); the credit line's own `path` stays as issued.
   */
  path_billing_item?: string[] | null;
  /**
   * **The first unit of its SOURCE line this line covers** (one-document-model
   * D7, ruling 174; `UnitsFromField` in `schemas/_line-money.ts`, one declaration
   * on every billing and credit line, both sides): a bill line's units
   * `(units_from, units_from + quantity]` of its purchase line, a credit line's
   * of the bill row it credits. A STATED line's money is its slice of the
   * source's stored gross (`sliceStoredMoney`) and the field is the marker the
   * purchase → bill sync reads to tell an untouched part from an overridden one;
   * a RATE line prices the part from it (`formulaPartMoney`). `null` on a line
   * that is not a part (a bill-authored row, a memo credit, a pool credit): read
   * as 0.
   */
  units_from: number | null;
  /**
   * On a supplier CREDIT line only: this line reverses BILLING — it un-bills the
   * units (or money, or counts) it credits, so the purchase stops counting them
   * as billed. The AR credit note's `reverses_billing`, one grain over (ruling 84
   * of the one-document-model plan, api-cloudrun#1455): a credit row nets iff
   * it is marked, on both sides, and never by inference from `reason`.
   *
   * The writer derives it (ruling R4): a line placed on a purchase line — a bill
   * row, a `path_source_item`, or its own path under the purchase — is `true`;
   * a document-only charge line (a goodwill or freight credit) is `false`.
   *
   * ⚠️ **The `?` is the SHARED GRAIN's, not the credit's.** Bills and credits
   * share these arms, and a bill line reverses nothing, so `checkPurchaseBill`
   * refuses the key on a bill, and `checkPurchaseCredit` REQUIRES it on every
   * credit line row (kit headers included, dividers excluded). The stored lines
   * were backfilled `true` before the requirement landed (prod 2, dev 6, `test`
   * 0 on 2026-11-13, each placed on a purchase line).
   */
  reverses_billing?: boolean;
}

/**
 * A bill or credit item that PROJECTS a purchase item — some quantity of one
 * sale (Buy) or rental (Subrent) item (D5). It sits AT that item's path under
 * the item's purchase divider, as an invoice line sits at its order line's
 * (one-document-model Phase 3), and carries its own copy of the shared fields, each of
 * which it may override until the bill is settled: the billed `quantity` and
 * `amount_cents` (homonyms of the purchase item's ordered ones), `price`,
 * `name`, `description`, `ledger_account`, `uid_tracking_category` and the tax
 * class (`propagate: true` on the shared declarations).
 *
 * On a LINKED bill the posting is the Xero document's where it has one; the
 * purchase item's is the expected one, so an account divergence is an ordinary
 * field difference between projection and source. A `sale` row's account still
 * has to be one a Buy posts to (`payablePostingIssues`).
 */
export interface PurchaseDocumentProductItem extends Omit<PurchaseDocumentLineBase, "ledger_account"> {
  /** `null` marks a kit header (`isKitHeaderLine`). */
  ledger_account: COACodeType | null;
  type: PurchaseProductItemTypeType;
  /**
   * A MOVE pointer (ruling 109: one key on both sides, the invoice line's own):
   * the purchase item this line bills when it sits at another path in its
   * purchase's block, relative to that purchase. `null` when the line sits at
   * its purchase line's own path (ruling 204, class C). Server-owned (Q6): a
   * client echoes it and never changes it.
   *
   * Several rows may name one purchase line: a split bills it in two places.
   */
  path_source_item: string[] | null;
  /**
   * The purchase lines this row stands in for, with how many units: the
   * invoice line's `substituted_for`. It records that the bill deliberately
   * bills a DIFFERENT product, which is what makes the purchase read X as
   * billed rather than still open. `[]` on a line standing in for nothing.
   */
  substituted_for: SubstitutedForEntryType[];
  /**
   * An exchange line's take-back list, as the purchase line states it
   * (`PurchaseRentalItem.exchanged_for`; ruling 82): the invoice line's twin.
   * PURCHASE-relative — no purchase-divider prefix — as `path_source_item` and
   * `substituted_for` are, so an un-overridden line takes the purchase's list
   * through the merge. A billing fact only: no quantity cap here. The document
   * checks what it can see ({@link billingExchangedForViolations} over
   * `uid_source`); the writer checks the rest against the purchase's pairs.
   * Untagged: the purchase line's `shared: "value"` tag classifies it. A
   * supplier credit copied from a bill line carries it as the row states it, as
   * it carries `substituted_for` (owner, 2026-11-12: every row carries both).
   * `[]` off an exchange line (ruling 204).
   */
  exchanged_for: ExchangedForEntryType[];
}

/**
 * A bill or credit SERVICE (Charge) line — freight, a fee, a carrier line.
 * Posts to its own account and never touches basis.
 *
 * A **document-only** service line (at a path its purchase does not carry, or
 * outside any purchase divider) is the document's own row, like an invoice's
 * loss-and-damage line: freight nobody expected. One that projects a purchase
 * `service` item sits at its path.
 *
 * Its uid is its catalog service product's, else `custom-`, as on the purchase
 * ({@link payableLineUid}). No attribution key (owner, 2026-11-11): a carrier
 * line's device is read through its units (api-cloudrun#1488).
 */
export interface PurchaseDocumentServiceItem extends PurchaseDocumentLineBase {
  type: "service";
  /** A move pointer, as on {@link PurchaseDocumentProductItem}; `null` at its own path. */
  path_source_item: string[] | null;
}

/**
 * A bill or credit REPLACEMENT line — the supplier billing CFS for its unit
 * lost or damaged in CFS's hands, naming the out-of-service record(s) (until
 * 2026-11 a `charge` with a single record id). A `mark_lost` record's id is a
 * `MovementId`, hence `OutOfServiceId`.
 *
 * Its uid names the lost rental's money-only twin when it names a product, never
 * the rental (owner ruling 15; see `PurchaseReplacementItem`).
 */
export interface PurchaseDocumentReplacementItem extends Omit<PurchaseDocumentServiceItem, "type"> {
  type: "replacement";
  /**
   * The records this line bills, each with its share of `quantity` (ruling 16).
   * Follows its purchase line's with `quantity` and `amount_cents` as one unit
   * (`PurchaseReplacementItem.out_of_service`). Required since W4K's contract
   * publish, which retired the pre-W4R single `uid_out_of_service`.
   */
  out_of_service: OutOfServiceEntryType[];
}

/** Union of a bill or credit LINE's arms, discriminated on `type`. */
export type PurchaseDocumentItem =
  | PurchaseDocumentProductItem
  | PurchaseDocumentServiceItem
  | PurchaseDocumentReplacementItem;

/**
 * A bill's or supplier credit's `purchase` divider — the `InvoiceDocOrderItem`
 * twin. Its `uid` IS the purchase's document id, so the lines under it are
 * scoped to that purchase by path alone (one-document-model Phase 3).
 */
export interface PurchaseDocPurchaseItemType {
  uid: string;
  type: "purchase";
  /** `PO-n`, machine-written. */
  name: string;
  path: string[];
  description: string;
}

const PurchaseDocPurchaseItemInner = z.strictObject({
  uid: ItemUid,
  type: z.literal("purchase"),
  name: z.string().max(200).meta({ pii: "none" }),
  path: z.array(ItemUid),
  description: z.string().meta({ pii: "none" }),
});

/** Zod schema for {@link PurchaseDocPurchaseItemType}. */
export const PurchaseDocPurchaseItem: z.ZodType<PurchaseDocPurchaseItemType> = PurchaseDocPurchaseItemInner;

/**
 * Any row of a bill's or supplier credit's `items[]`: a line, or a
 * purchase / destination / group divider (`PURCHASE_DOCUMENT_ITEM_LEVELS`).
 */
export type PurchaseDocumentRow =
  | PurchaseDocumentItem
  | PurchaseDocPurchaseItemType
  // A supplier credit's billing divider (ruling 107): the shared credit arm,
  // one level above the bill's own purchase divider. A bill refuses it.
  | CreditDocBillingItemType
  // The billing destination divider, `path_extension_for` included (ruling 89):
  // a bill bills extra time as an extension section, as an invoice does.
  | InvoiceDocDestinationItemType
  | OrderDocGroupItemType;

/** A bill or credit line that bills and posts: never a kit header. */
export type PurchaseDocumentPostedItem = PurchaseDocumentItem & { ledger_account: COACodeType };

/** The lines of a bill's or credit's rows, with dividers and kit headers dropped. */
export function purchaseDocumentLines(rows: readonly PurchaseDocumentRow[]): PurchaseDocumentPostedItem[] {
  return rows.filter((r): r is PurchaseDocumentPostedItem => isPurchaseLine(r) && !isKitHeaderLine(r));
}

/**
 * A bill's or supplier credit's destination pair — the purchase's pair
 * ({@link PurchaseDestination}) scoped by `uid_source`, the
 * `InvoiceDocDestination` twin, so a document billing several purchases
 * carries each one's pairs.
 */
export interface PurchaseDocDestination extends PairCoreType {
  /** The source purchase (ruling 109: one key on both sides). */
  uid_source: string;
  /**
   * The purchase pair's exchange-leg marker (`PurchaseDestination.exchange`),
   * as an invoice pair carries its order pair's. Forced: the purchase pair is
   * spread into this one. No `checkExchangePairs` on the array, as on the
   * invoice: a bill may carry an exchange pair whose parent another bill bills.
   */
  exchange: DestinationExchangeType | null;
}

/** Zod schema for {@link PurchaseDocDestination}. */
export const PurchaseDocDestinationSchema: z.ZodType<PurchaseDocDestination> = z.strictObject({
  uid_source: FirestoreId,
  ...PairCore,
  exchange: DestinationPairCore.exchange,
});

/**
 * The purchase line a bill or credit line bills, as `[purchase uid, ...path in
 * that purchase]` joined by `/` — its move pointer when it has one, else its
 * own path under its purchase divider — or `null` for a line outside any
 * purchase divider. The one join key for "which purchase line is this".
 */
export function purchaseLineKeyOf(
  row: Pick<PurchaseDocumentItem, "path" | "path_source_item" | "uid_billing">,
): string | null {
  // A supplier credit line under its bill's `billing` divider (ruling 107)
  // keys as the bill row it copies: the billing level is not the purchase's.
  const path = row.uid_billing != null && row.path[0] === row.uid_billing ? row.path.slice(1) : row.path;
  if (path.length < 2) return null;
  const uidPurchase = path[0];
  const local = row.path_source_item ?? path.slice(1);
  return [uidPurchase, ...local].join("/");
}

/**
 * The move pointer (ruling 109), ONE instance on every bill and credit line arm:
 * required, `null` at the line's own path (ruling 204, class C), and
 * `server_owned` (Q6) — only the bill writer authors it, so a submitted row may
 * echo it and never change it (`@cfs/core/utils/line-edit`).
 */
const SourcePathField = z.array(ItemUid).min(1).nullable().meta({ server_owned: true });

// The shared head, posting and tax cores (one instance per key) and the line's
// own money. The shared keys carry their `propagate` tags on the shared
// declarations; a tag on either schema counts. The billed quantity and amount
// are homonyms (`propagate: false` on the purchase side).
const docItemHead = {
  uid: LineItemCore.uid,
  name: LineItemCore.name,
  description: LineItemCore.description,
};
const docItemShape = {
  // ≥ 0, as an invoice line's (one-document-model ruling 180): the remainder
  // carries a kit header at quantity 0 when only a component has units left, so
  // the component's path still resolves from its parent (ruling 176, AR's rule).
  quantity: z.int().min(0).meta({ column: true, label: "Quantity", xero: true }),
  path: LineItemCore.path,
  zero_priced: LineItemCore.zero_priced,
  quantity_per_parent: LineItemCore.quantity_per_parent,
  ...LedgerPostingCore,
  ...LineTaxCore,
  // `xero: true` here, `type` on each arm and the shared cores' tags: what the bill
  // body reads of a line (F16). Shared with the supplier credit line, where nothing
  // walks them.
  amount_cents: z.int().min(0).meta({ column: true, label: "Amount", xero: true }),
  price: PurchaseDocumentLinePriceSchema,
  // A linked document's Xero `LineItemID` (docblock above). Not shared.
  // Server-set: present, `null` until set (ruling 204 Q2).
  xero_line_id: XeroId.nullable(),
  // A credit line's pointer at the bill row it credits (the docblock above): the
  // one pointer name on both sides (ruling 34). `.optional()` on the SHARED row
  // only (ruling 204 Q2, the `reverses_billing` precedent): `checkPurchaseCredit`
  // requires both on every credit line (`null` unpointed), `checkPurchaseBill`
  // refuses them on a bill. `seed: false`: a bill must not be seeded with them.
  uid_billing: CreditRowCore.uid_billing.optional().meta({ seed: false }),
  path_billing_item: CreditRowCore.path_billing_item.optional().meta({ seed: false }),
  // A part's first unit of its source line (the docblock above). Writer-set.
  units_from: UnitsFromField,
  // A credit line's billing-reversal marker (the docblock above). `seed: false`:
  // a seeded `false` would put the key on a bill line, which the bill refuses.
  reverses_billing: CreditRowCore.reverses_billing.optional().meta({ seed: false }),
};

/**
 * A line's own shape rules — the purchase line's flat rule and stated-total
 * money (`purchaseLineMoneyIssues`), the type's posting class
 * (`payablePostingIssues`), and the bill line's: a flat line meters no counts,
 * and an unpointed time line states the counts its money is priced from, or a
 * stated gross. No rule differs by authorship (api-cloudrun#1608): a line's
 * money kind is its own (ruling 189), and its computed money follows from its
 * stated `amount_cents`.
 */
function documentLineIssues(
  item: PurchaseDocumentItem,
): { path: (string | number)[]; message: string }[] {
  const issues = purchaseLineMoneyIssues(
    {
      price: item.price,
      amount_cents: item.amount_cents,
      quantity: item.quantity,
      units_from: item.units_from ?? null,
      pointed: item.path_billing_item != null,
    },
    "document",
  );
  // A bill line and a supplier credit line share this check; the payable credit
  // class IS the billing class (`schemas/side.ts`, pinned in `tests/side.test.ts`).
  issues.push(...payablePostingIssues(item.type, item.ledger_account, "billing"), ...kitHeaderIssues(item), ...zeroPricedMoneyIssues(item));
  // The credit line's shape rules, shared with the AR note and keyed on the
  // POINTER (ruling 34; Q4 ruling 106, Q6 ruling 108): an unpointed time line
  // states the counts it moves or a stated gross, on either origin, and a
  // pointed line states only the time it takes back (`[]` = whole units of the
  // bill row). A flat line's own counts are `purchaseLineMoneyIssues`'.
  issues.push(...creditLineShapeIssues(item));
  return issues;
}

// Un-annotated so `_zod.propValues` survives for the discriminated union below.
// The line rules run at the document level (`documentItemsIssues`), which knows
// the document's `origin`.
const PurchaseDocumentProductItemInner = z.strictObject({
  type: z.enum(PURCHASE_PRODUCT_ITEM_TYPES).meta({ column: true, label: "Type", xero: true }),
  ...docItemHead,
  ...docItemShape,
  ledger_account: PayableKitLedgerAccount,
  // The move pointer, exactly as invoice's: `path_source_item` (ruling 109).
  path_source_item: SourcePathField,
  // Required with their empty value, as the invoice line's (ruling 204).
  substituted_for: SubstitutedForList,
  exchanged_for: ExchangedForList,
});

const noCustodyLine = {
  ...docItemHead,
  ...docItemShape,
  path_source_item: SourcePathField,
};

const PurchaseDocumentServiceItemInner = z.strictObject({
  type: z.literal("service").meta({ column: true, label: "Type", xero: true }),
  ...noCustodyLine,
});

const PurchaseDocumentReplacementItemInner = z.strictObject({
  type: z.literal("replacement").meta({ column: true, label: "Type", xero: true }),
  ...noCustodyLine,
  out_of_service: OutOfServiceList.meta({ seed: false }),
}).superRefine((item, ctx) => {
  for (const [path, message] of outOfServiceLinkIssues(item)) {
    ctx.addIssue({ code: "custom", path, message });
  }
});

/** Zod schema for PurchaseDocumentProductItem. */
export const PurchaseDocumentProductItemSchema: z.ZodType<PurchaseDocumentProductItem> =
  PurchaseDocumentProductItemInner;
/** Zod schema for PurchaseDocumentServiceItem. */
export const PurchaseDocumentServiceItemSchema: z.ZodType<PurchaseDocumentServiceItem> =
  PurchaseDocumentServiceItemInner;
/** Zod schema for PurchaseDocumentReplacementItem. */
export const PurchaseDocumentReplacementItemSchema: z.ZodType<PurchaseDocumentReplacementItem> =
  PurchaseDocumentReplacementItemInner;

/** Zod schema for any bill or credit LINE — discriminated on `type`. */
export const PurchaseDocumentItemSchema: z.ZodType<PurchaseDocumentItem> = z.discriminatedUnion("type", [
  PurchaseDocumentProductItemInner,
  PurchaseDocumentServiceItemInner,
  PurchaseDocumentReplacementItemInner,
]);

/** Zod schema for any {@link PurchaseDocumentRow}. */
export const PurchaseDocumentRowSchema: z.ZodType<PurchaseDocumentRow> = z.discriminatedUnion("type", [
  BillingDividerArm,
  PurchaseDocPurchaseItemInner,
  DestinationSectionDividerArm,
  GroupDividerArm,
  PurchaseDocumentProductItemInner,
  PurchaseDocumentServiceItemInner,
  PurchaseDocumentReplacementItemInner,
]);

function documentItemsIssues(
  doc: { items: PurchaseDocumentRow[] },
  total: number,
  totalPath: (string | number)[],
  ctx: z.RefinementCtx,
  opts: { sums: boolean } = { sums: true },
): void {
  const paths = new Set<string>();
  doc.items.forEach((row, i) => {
    if (row.path.length === 0 || row.path.at(-1) !== row.uid) {
      ctx.addIssue({ code: "custom", path: ["items", i, "path"], message: "an item's path is self-inclusive: it ends in its own uid" });
    }
    const pathKey = row.path.join("/");
    if (paths.has(pathKey)) {
      ctx.addIssue({ code: "custom", path: ["items", i, "path"], message: "an item's path appears once per document" });
    }
    paths.add(pathKey);
    if (!isPurchaseLine(row)) return;
    const item = row as PurchaseDocumentItem;
    // Keyed by its product, or `custom-` (W4K), as a purchase line is.
    const uidMessage = payableLineUidIssue(item);
    if (uidMessage !== null) ctx.addIssue({ code: "custom", path: ["items", i, "uid"], message: uidMessage });
    for (const issue of documentLineIssues(item)) {
      ctx.addIssue({ code: "custom", path: ["items", i, ...issue.path], message: issue.message });
    }
  });
  // A document with value must say what it is for. A bill's `items` is also
  // `.min(1)` on its schema; a credit may be empty only at zero.
  const lines = purchaseDocumentLines(doc.items);
  if (lines.length === 0 && total > 0) {
    ctx.addIssue({ code: "custom", path: ["items"], message: "a document with value names at least one item" });
  }
  // On a linked document as on a pushed one (module docblock). The sum reads the
  // PRICED money, as `priceDocument`'s stage 5 totals it.
  if (opts.sums) {
    const sum = lines.reduce((s, item) => s + item.price.total_cents, 0);
    if (sum !== total) {
      ctx.addIssue({
        code: "custom",
        path: totalPath,
        message: `a document's total ${total} must equal its items' ${sum}`,
      });
    }
  }
}

// ── Purchase bill ────────────────────────────────────────────────

/**
 * A bill's totals — the invoice's keys (ruling 105, one shape per role): the
 * breakdown `priceDocument`'s stage 5 sums from the stored lines, and the
 * settlement projection.
 */
export interface PurchaseBillTotals {
  /**
   * The breakdown keys, the invoice's (`InvoiceDocTotalsType`), summed by
   * `priceDocument`'s stage 5 from the stored lines (the F14 migration wrote
   * them on every stored bill, 2026-11-18). `taxes` is `[]` (payable is
   * exempt); `transaction_fees` is `[]` (no payable fee line exists).
   */
  subtotal_cents: number;
  subtotal_discounted_cents: number;
  discount_amount_cents: number;
  taxes: PriceModifierType[];
  transaction_fees: PriceModifierType[];
  total_cents: number;
  amount_paid_cents: number;
  amount_credited_cents: number;
  amount_void_cents: number;
  amount_due_cents: number;
  /**
   * How many live `closure` rows close this bill: 1 on a $0 bill an operator
   * marked paid. Stated only where it says something, as on the invoice.
   */
  closure_count?: number;
}

/**
 * Zod schema for PurchaseBillTotals. The shared fields reference `TotalsCore`
 * per key, as the invoice's do (`tests/totals-parity.test.ts`), so a column or
 * label reaches every grain from one declaration.
 *
 * ⚠️ **Except `total_cents`**, which keeps its own declaration: a bill's total
 * is never negative (`.min(0)`), and `TotalsCore.total_cents` carries no bound
 * because an order's or invoice's may be.
 */
export const PurchaseBillTotalsSchema: z.ZodType<PurchaseBillTotals> = z.strictObject({
  subtotal_cents: TotalsCore.subtotal_cents,
  subtotal_discounted_cents: TotalsCore.subtotal_discounted_cents,
  discount_amount_cents: TotalsCore.discount_amount_cents,
  taxes: TotalsCore.taxes,
  transaction_fees: TotalsCore.transaction_fees,
  total_cents: z.int().min(0).meta({ column: true, label: "Total" }),
  amount_paid_cents: z.int().meta({ column: true, label: "Paid" }),
  amount_credited_cents: z.int().meta({ column: true, label: "Credited" }),
  amount_void_cents: z.int().meta({ column: true, label: "Voided" }),
  amount_due_cents: z.int().meta({ column: true, label: "Due" }),
  closure_count: z.int().nonnegative().optional(),
});

/**
 * The purchases a bill's `purchase` dividers name, in document order — the
 * one author of `PurchaseBill.query_by_purchases`.
 */
export function deriveQueryByPurchases(rows: readonly Pick<PurchaseDocumentRow, "type" | "uid">[]): string[] {
  return [...new Set(rows.filter((r) => r.type === "purchase").map((r) => r.uid))];
}

/** Every `purchase` divider names a distinct purchase, and the mirrors agree with them. */
function purchaseScopeIssues(
  doc: { items: PurchaseDocumentRow[]; query_by_purchases?: string[]; number_purchases?: number[] },
  ctx: z.RefinementCtx,
  uidPurchase?: string,
): void {
  const scoped = deriveQueryByPurchases(doc.items);
  // Per PARENT, not per document: a supplier credit naming two bills of one
  // purchase holds its purchase divider once under each bill's `billing`
  // divider (ruling 107). A bill's purchase dividers all sit at the root.
  const dividerPaths = doc.items.filter((r) => r.type === "purchase").map((r) => r.path.join("/"));
  if (new Set(dividerPaths).size !== dividerPaths.length) {
    ctx.addIssue({ code: "custom", path: ["items"], message: "a purchase is scoped by one purchase divider per document" });
  }
  if (doc.query_by_purchases !== undefined) {
    if (doc.query_by_purchases.join("/") !== scoped.join("/")) {
      ctx.addIssue({
        code: "custom",
        path: ["query_by_purchases"],
        message: "query_by_purchases must list the purchase dividers' uids, in order",
      });
    }
    if (doc.number_purchases !== undefined && doc.number_purchases.length !== doc.query_by_purchases.length) {
      ctx.addIssue({
        code: "custom",
        path: ["number_purchases"],
        message: "number_purchases carries one number per query_by_purchases entry",
      });
    }
  }
  if (uidPurchase !== undefined && scoped.some((u) => u !== uidPurchase)) {
    ctx.addIssue({ code: "custom", path: ["items"], message: "a supplier credit's purchase dividers name the purchase in its sources" });
  }
}

/** A supplier bill against one or more purchases. */
export interface PurchaseBill {
  uid: string;
  /** Monotonic (`counters/purchase-bills`); pushed as `CFS-BILL-n`. Matches key on `uid` / `xero_id`, never this. */
  number: number;
  /**
   * The purchases this bill bills — its `purchase` dividers' uids, in order
   * ({@link deriveQueryByPurchases}, refined). The `Invoice.query_by_orders`
   * twin: one bill may bill several purchases, as a supplier's statement does.
   * `[]` on a charge-only bill with no purchase.
   */
  query_by_purchases: string[];
  /** The purchases' numbers, one per {@link query_by_purchases} entry — the `Invoice.number_orders` twin. */
  number_purchases: number[];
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
   * The invoice's status vocabulary, stored and refined equal to
   * `deriveInvoiceStatus`. A PUSHED bill is born `draft` and issued by the
   * operator (one-document-model rulings 41, 160), as an invoice is; a draft has
   * not reached Xero, so it carries no `xero_id`. A LINKED bill is a document Xero
   * already holds, so it is never a draft.
   */
  status: InvoiceStatusType;
  /** The supplier. Follows its purchase's until an operator re-addresses the bill (`edit_counterparty`). */
  counterparty: SupplierSnapshotType;
  origin: PurchaseDocumentOriginType;
  xero_document: PurchaseBillXeroDocumentType;
  /** Xero's `InvoiceID` or `BankTransactionID`; `null` only on a pushed bill not yet pushed. */
  xero_id: string | null;
  /** The bill date. A calendar date. */
  date: string;
  date_fs: FirestoreTimestampType;
  /**
   * `null` on a `bank_transaction` — a bill born paid is due on nothing — and on
   * a linked ACCPAY Xero holds without one (Xero does not require `DueDate`).
   * A pushed bill, draft or issued, always states one: `CreatePurchaseBillInput` requires it.
   */
  due_date: string | null;
  /**
   * The server's queryable mirror of `due_date`, so a "what's due" list can sort
   * and range-filter it (api-cloudrun#1223). `null` exactly when `due_date` is
   * (`checkDueDate`, `schemas/common.ts`): required since the W2 cutover, which
   * fills every bill, as on the invoice (billing ruling 274).
   */
  due_date_fs: FirestoreTimestampType | null;
  /** What the bill is for: its purchase's `subject`, followed by the shared-field merge, as an invoice's follows its order. */
  subject: string;
  /** The supplier's own invoice number. */
  reference: string | null;
  /** Product projections and charge items under their dividers ({@link PurchaseDocumentRow}). */
  items: PurchaseDocumentRow[];
  /** The billed purchases' pairs ({@link PurchaseDocDestination}), one per destination divider. */
  destinations: PurchaseDocDestination[];
  totals: PurchaseBillTotals;
  /**
   * When the bill was voided, stamped by every void path. **Absent means not
   * voided**, or voided before this stamp existed (`amount_void_cents` then says
   * so). A bare `.optional()` rather than `.nullable()` on purpose:
   * required-nullable would mean backfilling every bill, for a key only a void
   * ever writes. Not a display column and not a Typesense field:
   * `totals.amount_void_cents` already is both, and a new field would force a
   * `purchase-bills` reindex for nothing an operator reads.
   */
  voided_at?: FirestoreTimestampType;
  /** The document's comment thread. Required since the W2 cutover (billing ruling 274), as on the invoice. */
  uid_thread: string;
  version: number;
  created_by: ActorRefType;
  updated_by: ActorRefType;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

function checkPurchaseBill(b: PurchaseBill, ctx: z.RefinementCtx): void {
  // A VOIDED linked bill keeps what it held: it bills nothing, and BILL-141 and
  // BILL-183 (2026-12-12) were voided for the negative line their total nets off.
  documentItemsIssues(b, b.totals.total_cents, ["totals", "total_cents"], ctx, { sums: b.origin === "pushed" || !isVoided(b) });
  purchaseScopeIssues(b, ctx);
  checkLeadingDivider("purchase_document")(b, ctx);
  checkDestinationJoin(b, ctx);
  for (const v of billingExchangedForViolations(b)) {
    ctx.addIssue({
      code: "custom",
      path: v.entry === null ? ["items", v.index, "exchanged_for"] : ["items", v.index, "exchanged_for", v.entry, v.field],
      message: v.message,
    });
  }
  if (b.origin === "linked" && b.xero_id === null) {
    ctx.addIssue({ code: "custom", path: ["xero_id"], message: "a linked bill names the Xero document it links" });
  }
  if (b.xero_document === "bank_transaction") {
    if (b.origin !== "linked") {
      ctx.addIssue({
        code: "custom",
        path: ["origin"],
        message: "a bank transaction is a card payment entered in Xero; CFS links it and never pushes one",
      });
    }
    if (b.due_date !== null) {
      ctx.addIssue({ code: "custom", path: ["due_date"], message: "a bill born paid is due on nothing; due_date must be null" });
    }
  }
  checkDueDate(b, ctx);
  const t = b.totals;
  if (t.amount_paid_cents + t.amount_credited_cents + t.amount_void_cents + t.amount_due_cents !== t.total_cents) {
    ctx.addIssue({
      code: "custom",
      path: ["totals"],
      message: "amount_paid_cents + amount_credited_cents + amount_void_cents + amount_due_cents must equal total_cents exactly",
    });
  }
  checkBillStatus(b, ctx);
  purchaseDocumentLines(b.items).forEach((l) => {
    if (l.uid_billing !== undefined || l.path_billing_item !== undefined) {
      ctx.addIssue({ code: "custom", path: ["items"], message: "a bill line credits nothing; only a supplier credit line names a bill line" });
    }
  });
  b.items.forEach((row, i) => {
    if (row.type === "billing") {
      ctx.addIssue({ code: "custom", path: ["items", i, "type"], message: "a bill holds no billing divider; only a credit sits under the document it credits" });
    }
  });
  // Every row, not `purchaseDocumentLines`: that drops kit headers, and a kit
  // header reverses nothing either.
  b.items.forEach((row, i) => {
    if ("reverses_billing" in row && row.reverses_billing !== undefined) {
      ctx.addIssue({ code: "custom", path: ["items", i, "reverses_billing"], message: "a bill line reverses no billing; only a supplier credit line carries reverses_billing" });
    }
  });
}

/**
 * `status` is the derivation's answer, and `void` says exactly what the money and
 * the stamp say: a $0 bill's void folds to 0, so the stamp carries it.
 */
function checkBillStatus(b: PurchaseBill, ctx: z.RefinementCtx): void {
  // One vocabulary with the invoice, draft included (rulings 41, 160). A status
  // that has not reached Xero is read off the contract, never a literal, so the
  // rule names no status: such a bill is a pushed one with no Xero id yet.
  if (!INVOICE_STATUS_CONTRACTS[b.status].reached_xero) {
    if (b.origin !== "pushed") {
      ctx.addIssue({ code: "custom", path: ["origin"], message: `a ${b.status} bill has not reached Xero, so it cannot be a linked one` });
    }
    if (b.xero_id !== null) {
      ctx.addIssue({ code: "custom", path: ["xero_id"], message: `a ${b.status} bill has not reached Xero, so it names no Xero document` });
    }
  }
  // The #2396 shape from the other side: a closed bill that still owes money.
  if ((b.totals.closure_count ?? 0) > 0 && b.totals.total_cents !== 0) {
    ctx.addIssue({ code: "custom", path: ["totals", "closure_count"], message: "closure_count > 0 is legal only on a bill whose total_cents is 0" });
  }
  const derived = deriveInvoiceStatus(b);
  if (b.status !== derived) {
    ctx.addIssue({ code: "custom", path: ["status"], message: `a bill with these totals is ${derived}, not ${b.status}` });
  }
  if ((b.status === "void") !== isVoided(b)) {
    ctx.addIssue({ code: "custom", path: ["status"], message: "a bill is void exactly when it carries a void stamp or void money" });
  }
}

/** Zod schema for PurchaseBill. */
export const PurchaseBillSchema: z.ZodType<PurchaseBill> = z.strictObject({
  uid: FirestoreId,
  number: z.int().min(1).meta({ column: true, label: "#", linkTo: "purchaseBillDetail", serverSortVia: "number" }),
  query_by_purchases: z.array(FirestoreId).meta({ derived: true }),
  number_purchases: z.array(z.int().min(1)).meta({ column: true, label: "Purchase #" }),
  query_by_destinations: z.array(FirestoreId).meta({ derived: true }),
  query_by_contacts: z.array(FirestoreId).meta({ derived: true }),
  status: InvoiceStatusEnum.meta({ column: true, label: "Status" }),
  counterparty: SupplierSnapshot,
  origin: PurchaseDocumentOriginEnum.meta({ column: true, label: "Origin" }),
  xero_document: PurchaseBillXeroDocumentEnum.meta({ column: true, label: "Xero Document" }),
  xero_id: XeroId.nullable(),
  date: chicagoStartOfDay().meta({ serverSortVia: "date_fs", column: true, label: "Date", xero: true }),
  date_fs: FirestoreTimestamp,
  due_date: chicagoStartOfDay().nullable().meta({ column: true, label: "Due Date", serverSortVia: "due_date_fs", xero: true }),
  due_date_fs: FirestoreTimestamp.nullable(),
  subject: z.string().meta({ pii: "mask", column: true, label: "Subject", linkTo: "purchaseBillDetail" }),
  reference: z.string().max(255).nullable().meta({ column: true, label: "Reference", xero: true }),
  // `.min(1)`: a bill bills at least one item. With charge items in the same
  // array that holds without a special case — a historic Vision bill is one
  // document-only or standing-line charge item (D5).
  // A component states `zero_priced`, and only a component may be flagged (C15
  // item 1), as on the purchase. The supplier credit does not take it, as the
  // AR credit note does not.
  items: z.array(PurchaseDocumentRowSchema).min(1).meta({ label: "Item" }).superRefine(checkZeroPricedComponents),
  destinations: z.array(PurchaseDocDestinationSchema).meta({ label: "Destination" }),
  totals: PurchaseBillTotalsSchema,
  voided_at: FirestoreTimestamp.optional(),
  uid_thread: ThreadId,
  version: z.int().min(0).default(0),
  created_by: ActorRef.meta({ column: true, label: "Created By" }),
  updated_by: ActorRef.meta({ column: true, label: "Updated By" }),
  ...TimestampFields,
}).superRefine(checkPurchaseBill).superRefine(checkEndpointMirrors).meta({
  title: "Purchase Bill",
  collection: "purchase-bills",
  displayDefaults: {
    columns: ["number", "date", "counterparty.path", "subject", "reference", "status", "totals.total_cents", "totals.amount_due_cents"],
    filters: { status: [] },
    sort: { column: "number", direction: "desc" },
    groupBy: [
      { field: null, label: "None" },
      { field: "origin", label: "Origin", kind: "enum" },
      { field: "status", label: "Status", kind: "enum" },
    ],
  },
});

// ── Supplier credit ──────────────────────────────────────────────

/**
 * Why a supplier credited CFS — the payable `credit` arm of
 * `SIDE_CONTRACTS.payable.settlement_reasons` (`schemas/side.ts`, ruling 130),
 * derived rather than re-listed, so a supplier credit and the allocation rows it
 * spawns can never offer different reasons (the `CREDIT_NOTE_REASONS` twin).
 */
export const PURCHASE_CREDIT_REASONS: readonly SettlementReasonType[] = Object.keys(
  SIDE_CONTRACTS.payable.settlement_reasons.credit,
) as SettlementReasonType[];
/** Zod schema for a supplier credit's reason: one of {@link PURCHASE_CREDIT_REASONS}. */
export const PurchaseCreditReasonEnum: z.ZodType<SettlementReasonType> = z.enum(
  PURCHASE_CREDIT_REASONS as unknown as [SettlementReasonType, ...SettlementReasonType[]],
);

// The status vocabulary lives in `schemas/common.ts` so `purchase.ts` can mirror it
// (`purchase.credits[]`) without importing this file (6e-0a, api-cloudrun#1455).
export { deriveCreditStatus, PURCHASE_CREDIT_STATUSES, PurchaseCreditStatusEnum, type PurchaseCreditStatusType } from "./common.ts";
import { checkCreditRole, PurchaseCreditStatusEnum, type PurchaseCreditStatusType } from "./common.ts";

/** A supplier credit (ACCPAYCREDIT) against one purchase. */
export interface PurchaseCredit {
  uid: string;
  /** Monotonic (`counters/purchase-credits`). */
  number: number;
  /**
   * What the credit was raised on — the `CreditNote` shape: one `purchases`
   * source, then a `purchase-bills` source per bill its lines name
   * ({@link derivePurchaseCreditSources}). "Raised on" is read here and "allocated
   * to" from the journal, as on a credit note.
   */
  sources: DocSourceType[];
  query_by_sources: string[];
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
  counterparty: SupplierSnapshotType;
  origin: PurchaseDocumentOriginType;
  reason: SettlementReasonType;
  status: PurchaseCreditStatusType;
  /** Xero's `CreditNoteID`; `null` only on a pushed credit not yet pushed. */
  xero_id: string | null;
  date: string;
  date_fs: FirestoreTimestampType;
  reference: string | null;
  /**
   * Each product item UN-bills that quantity of its purchase item: the billing
   * fold subtracts it. Under its purchase's dividers, as a bill's are.
   */
  items: PurchaseDocumentRow[];
  /** The purchase's pairs the credited lines sit under ({@link PurchaseDocDestination}). */
  destinations: PurchaseDocDestination[];
  /**
   * The AR credit note's totals (ruling 105, one shape per role); `taxes` is
   * `[]` (payable is exempt).
   */
  totals: CreditNoteDocTotals;
  /**
   * Credit not yet consumed: a **co-written projection** of the journal,
   * `creditRemainingFromJournal("payable", totals.total_cents, rows)` — the total minus
   * every signed `credit` allocation and `refund` drawing on it. A supplier's
   * cash refund is a `refund` row, so unlike the AR note before
   * api-cloudrun#1207 this is rebuildable from the first document.
   */
  remaining_credit_cents: number;
  /** The document's comment thread. Required since the W2 cutover (billing ruling 274), as on the invoice. */
  uid_thread: string;
  version: number;
  created_by: ActorRefType;
  updated_by: ActorRefType;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/** The purchase a credit was raised on, or `undefined` when its sources name none. */
export function purchaseCreditPurchaseUid(credit: Pick<PurchaseCredit, "sources">): string | undefined {
  return credit.sources.find((s) => s.collection === "purchases")?.uid;
}

/**
 * **The one author of a supplier credit's `sources`**: its purchase, then each
 * bill its lines name, in line order. `query_by_sources` is
 * `<collection>:<uid>` of each, as on a credit note.
 */
export function derivePurchaseCreditSources(
  uidPurchase: string,
  rows: readonly PurchaseDocumentRow[],
): Pick<PurchaseCredit, "sources" | "query_by_sources"> {
  const bills = [...new Set(purchaseDocumentLines([...rows]).flatMap((l) => l.uid_billing ?? []))];
  const sources: DocSourceType[] = [
    { collection: "purchases", uid: uidPurchase },
    ...bills.map((uid) => ({ collection: "purchase-bills" as const, uid })),
  ];
  return { sources, query_by_sources: sources.map((s) => `${s.collection}:${s.uid}`) };
}

function checkPurchaseCredit(c: PurchaseCredit, ctx: z.RefinementCtx): void {
  const total = c.totals.total_cents;
  // The supplier credit's old top-level total was `.min(0)`; it keeps that bound.
  if (total < 0) ctx.addIssue({ code: "custom", path: ["totals", "total_cents"], message: "a supplier credit's total is not negative" });
  checkCreditRole(c, ctx);
  documentItemsIssues(c, total, ["totals", "total_cents"], ctx);
  if (c.totals.taxes.length > 0) {
    ctx.addIssue({ code: "custom", path: ["totals", "taxes"], message: "a supplier credit carries no taxes: the payable side is exempt" });
  }
  // A pointed line sits under the billing divider of the bill it names (ruling 107).
  c.items.forEach((row, i) => {
    if (!isPurchaseLine(row) || row.uid_billing == null) return;
    if (row.path[0] !== row.uid_billing) {
      ctx.addIssue({ code: "custom", path: ["items", i, "path"], message: "a line naming a bill row sits under that bill's billing divider: path[0] is uid_billing" });
    }
  });
  // Every LINE row states whether it reverses billing (ruling 84, R1 beta B):
  // kit headers included, as the writer stamps them (`stampReversesBilling`),
  // dividers excluded. Absent never means a value: the fold reads `=== true`.
  // And every LINE row states both back-pointers (ruling 204 Q2), `null` on an
  // unpointed line: the shared row declares them `.optional()` only because a
  // bill line carries neither.
  c.items.forEach((row, i) => {
    if (!isPurchaseLine(row)) return;
    if (typeof row.reverses_billing !== "boolean") {
      ctx.addIssue({ code: "custom", path: ["items", i, "reverses_billing"], message: "a supplier credit line states reverses_billing" });
    }
    if (row.uid_billing === undefined) {
      ctx.addIssue({ code: "custom", path: ["items", i, "uid_billing"], message: "a supplier credit line states uid_billing (null when it names no bill row)" });
    }
    if (row.path_billing_item === undefined) {
      ctx.addIssue({ code: "custom", path: ["items", i, "path_billing_item"], message: "a supplier credit line states path_billing_item (null when it names no bill row)" });
    }
  });
  const uidPurchase = purchaseCreditPurchaseUid(c);
  purchaseScopeIssues(c, ctx, uidPurchase);
  if (uidPurchase === undefined) {
    ctx.addIssue({ code: "custom", path: ["sources"], message: "a supplier credit names the purchase it was raised on" });
  } else {
    const want = derivePurchaseCreditSources(uidPurchase, c.items);
    if (want.sources.map((s) => s.uid).join(" ") !== c.sources.map((s) => s.uid).join(" ")) {
      ctx.addIssue({ code: "custom", path: ["sources"], message: "sources must name the purchase, then each bill the lines credit" });
    }
  }
  // An empty credit (allowed at zero) has no rows to lead with.
  if (c.items.length > 0) checkLeadingDivider("purchase_document")({ items: c.items, query_by_purchases: uidPurchase ? [uidPurchase] : [] }, ctx);
  checkDestinationJoin(c, ctx);
  if (c.origin === "linked" && c.xero_id === null) {
    ctx.addIssue({ code: "custom", path: ["xero_id"], message: "a linked credit names the Xero document it links" });
  }
}

/** Zod schema for PurchaseCredit. */
export const PurchaseCreditSchema: z.ZodType<PurchaseCredit> = z.strictObject({
  uid: FirestoreId,
  number: z.int().min(1).meta({ column: true, label: "#", linkTo: "purchaseCreditDetail", serverSortVia: "number" }),
  sources: z.array(DocSource).min(1),
  query_by_sources: z.array(z.string()),
  query_by_destinations: z.array(FirestoreId).meta({ derived: true }),
  query_by_contacts: z.array(FirestoreId).meta({ derived: true }),
  counterparty: SupplierSnapshot,
  origin: PurchaseDocumentOriginEnum.meta({ column: true, label: "Origin" }),
  reason: PurchaseCreditReasonEnum.meta({ column: true, label: "Reason" }),
  status: PurchaseCreditStatusEnum.meta({ column: true, label: "Status" }),
  xero_id: XeroId.nullable(),
  date: chicagoStartOfDay().meta({ serverSortVia: "date_fs", column: true, label: "Date" }),
  date_fs: FirestoreTimestamp,
  reference: z.string().max(255).nullable().meta({ column: true, label: "Reference" }),
  items: z.array(PurchaseDocumentRowSchema).meta({ label: "Item" }),
  destinations: z.array(PurchaseDocDestinationSchema).meta({ label: "Destination" }),
  // The AR note's totals (ruling 105); the refine keeps its total non-negative.
  totals: CreditNoteDocTotalsSchema,
  remaining_credit_cents: z.int().meta({ column: true, label: "Remaining Credit" }),
  uid_thread: ThreadId,
  version: z.int().min(0).default(0),
  created_by: ActorRef.meta({ column: true, label: "Created By" }),
  updated_by: ActorRef.meta({ column: true, label: "Updated By" }),
  ...TimestampFields,
}).superRefine(checkPurchaseCredit).superRefine(checkEndpointMirrors).meta({
  title: "Supplier Credit",
  collection: "purchase-credits",
  displayDefaults: {
    columns: ["number", "date", "counterparty.path", "reason", "totals.total_cents", "remaining_credit_cents"],
    filters: { status: [] },
    sort: { column: "number", direction: "desc" },
    groupBy: [
      { field: null, label: "None" },
      { field: "reason", label: "Reason", kind: "enum" },
      { field: "status", label: "Status", kind: "enum" },
    ],
  },
});

// ── Inputs ───────────────────────────────────────────────────────

/** A bill or credit item as an operator matches it to a purchase item. */
export interface PurchaseDocumentItemInputType {
  /**
   * The purchase item billed, by its path on the purchase {@link uid_source}
   * names: the row identity. Its uid is its product's (W4K), and one product may
   * sit on two items. One key on both sides (ruling 109).
   */
  path_source_item: string[];
  /**
   * The purchase this line bills, one of the bill's `query_by_purchases`: a bill
   * may bill several, so the path alone is ambiguous (one-document-model 6e-0d2).
   * The initiator, as `uid_source` means on a pair (ruling 109). The first use of
   * the key on a LINE: lines are otherwise scoped by their leading divider.
   */
  uid_source: string;
  quantity: number;
}

/** Zod schema for PurchaseDocumentItemInputType. */
export const PurchaseDocumentItemInput: z.ZodType<PurchaseDocumentItemInputType> = z.object({
  path_source_item: z.array(ItemUid).min(1),
  uid_source: FirestoreId,
  quantity: z.int().min(1),
});

/**
 * One line of a supplier CREDIT as an operator states it: a purchase item, or a
 * bill line (one-document-model 6d), and what it un-bills.
 *
 * - **flat, naming no bill line** — `quantity` units, priced from the line's
 *   billed pool (`billedPoolCreditMoney`): the pool's share, or the supplier's
 *   memo, which the pool caps.
 * - **flat, naming a bill line** — units `(c, c + quantity]` of that line, `c`
 *   what live credits already took from it, priced first-come from the line's
 *   own money with its discount terms (`billLineCreditMoney`), or the supplier's
 *   memo, capped at what is left of it. The units are capped per bill line and
 *   by the pools behind them (`creditableBillLines`).
 * - **the memo** (6e-0b1 D4) is the credit line's own `price.stated_cents`, net
 *   by nature, so the line stores `discount: null`.
 * - **time** — credited by COUNTS, as an AR credit note is (0b ruling 3):
 *   `quantity` units over `counts`, priced `rates × counts` like the bill line
 *   it reverses. Absent `counts`, the writer takes the line's billed time
 *   newest first and states its quantity-weighted mean (`creditTimeCounts`,
 *   6e-0b2 F5). The per-unit windows this
 *   input used to take retired with the unit charge windows
 *   (one-document-model Phase 3).
 */
export interface PurchaseCreditItemInputType extends Omit<PurchaseDocumentItemInputType, "path_source_item" | "uid_source"> {
  /**
   * The purchase item credited, by its path on the purchase named by
   * {@link uid_source} (ruling 109: one key on both sides). Required unless the
   * line names a row of the credited bill ({@link path_billing_item}): a line
   * pointed at a bill row is keyed on that ROW, and the writer derives the
   * purchase line from it (one-document-model 6d, owner ruling 23), so a
   * substitute or a bill-authored line, which projects no purchase line of its
   * own, can be credited. A client may still send both.
   */
  path_source_item?: string[];
  /**
   * The purchase an UNPOINTED line credits (one-document-model ruling 169): one of
   * the credited bill's `query_by_purchases`, since a bill may bill several.
   * Required with {@link path_source_item} on a line that names no bill row. The
   * initiator, as `uid_source` means everywhere (ruling 109); the billing
   * document is the credit's own `uid_billing`.
   */
  uid_source?: string;
  /** A time line's counts to credit; refused on a flat line by the writer. */
  counts?: TierCountType[];
  /**
   * The row of the credited bill (the credit's `uid_billing`, ruling 169) this
   * line credits, by its path on the bill (ruling 34). Refused on a link. Its
   * units are capped per bill row (`creditableLines`) and priced first-come from
   * it (`billLineCreditMoney`). The stored credit line carries the bill as its
   * own `uid_billing` beside it.
   */
  path_billing_item?: string[];
  /** The supplier's memo for a pushed flat line: the credit line's own stated total (D4), capped at what it credits. */
  price?: { stated_cents?: number | null };
}

/** Zod schema for PurchaseCreditItemInputType. */
export const PurchaseCreditItemInput: z.ZodType<PurchaseCreditItemInputType> = z.object({
  // Optional only beside a named bill row; `uniqueItemInputs` requires one or the other.
  path_source_item: z.array(ItemUid).min(1).optional(),
  quantity: z.int().min(1),
  counts: z.array(z.object({ rate_key: RateKey, num: z.int().min(0), den: z.int().min(1) })).min(1).optional(),
  uid_source: FirestoreId.optional(),
  path_billing_item: z.array(ItemUid).min(1).optional(),
  price: z.object({ stated_cents: z.int().min(0).nullable().optional() }).optional(),
});

/**
 * The supplier's memo a credit item input states (6e-0b1 D4): its
 * `price.stated_cents`. `undefined` when it states none, so the line is priced
 * by its default partition.
 */
export function creditItemMemoCents(item: Pick<PurchaseCreditItemInputType, "price">): number | undefined {
  return item.price?.stated_cents ?? undefined;
}

/**
 * A document-only charge item as an operator states it on a PUSHED bill or
 * credit (freight nobody expected, a fee). The writer mints its `uid`/`path`,
 * stamps a Fixed formula snapshot and `quantity: 1`.
 * `uid_tracking_category` follows the order/invoice line rule: absent or `null`
 * takes the attributed product's category (none when it names no product); a
 * uid sets it and must name a live category.
 *
 * ⚠️ **The node stays STRICT, though the credit's push input embeds it.** Stripping
 * would let an api that predates a field silently drop it rather than 400, and
 * an attribution would vanish with nothing failing (api-cloudrun#1360).
 */
export interface PurchaseDocumentChargeItemInputType {
  name: string;
  description?: string;
  ledger_account: COACodeType;
  amount_cents: number;
  /**
   * The catalog product the charge IS, named by its uid as every line input
   * names its product (7a, owner 2026-11-11): a `service` product on a service
   * charge. Absent mints a `custom-` uid. A replacement charge's twin is the
   * writer's, derived from the record (ruling 15).
   */
  uid?: string;
  /** The records a replacement charge bills; its shares sum to 1. */
  out_of_service?: OutOfServiceEntryType[];
  uid_tracking_category?: string | null;
}

// Not exported: it is reached only through the credit's push input (a bill's
// charge is a row since 6e-0d2), and an exported
// `*Input` would be a strict node of its own in `tests/input-strictness.test.ts`.
const PurchaseDocumentChargeItemInput: z.ZodType<PurchaseDocumentChargeItemInputType> = z.strictObject({
  name: LineItemCore.name,
  description: LineItemCore.description.optional(),
  ledger_account: PayableAccountCode,
  amount_cents: z.int().min(0),
  uid: ItemUid.optional(),
  // The stripping twin, as `tests/input-strictness.test.ts` requires of a new
  // node: the charge node itself stays strict (see the docblock above).
  out_of_service: OutOfServiceListInput.optional(),
  uid_tracking_category: FirestoreId.nullable().optional(),
}).superRefine((item, ctx) => {
  // The writer stamps `quantity: 1` on a charge, so its shares sum to 1.
  for (const [path, message] of outOfServiceLinkIssues(item, { quantity: 1 })) {
    ctx.addIssue({ code: "custom", path, message });
  }
});

/**
 * Each credited or billed ROW once per write, and every line names what it bills
 * or credits.
 *
 * - A line names a row of the credited bill (`path_billing_item`, a credit only),
 *   or a purchase item: `uid_source` + `path_source_item` (ruling 169; a bill may
 *   bill several purchases, so the path alone is ambiguous).
 * - `uid_source` must be one of the document's `query_by_purchases` when the
 *   input states them (a link bill); a credit's purchases are its bill's, which
 *   the writer checks.
 * - Keyed on the ROW the write produces: a pointed line copies the bill row's
 *   path (owner ruling 23), which leads with its purchase divider; an unpointed
 *   one lands at `[uid_source, ...path_source_item]`. Two items resolving to one
 *   row would store one path twice.
 */
function uniqueItemInputs(
  items: readonly { path_source_item?: string[]; uid_source?: string; path_billing_item?: readonly string[] }[],
  ctx: z.RefinementCtx,
  sources: readonly string[] | null,
): void {
  const seen = new Set<string>();
  items.forEach((item, i) => {
    let row: readonly string[];
    if (item.path_billing_item !== undefined) {
      row = item.path_billing_item;
    } else if (item.path_source_item === undefined) {
      ctx.addIssue({ code: "custom", path: ["items", i, "path_source_item"], message: "a line names a purchase item, or a row of the bill it credits" });
      return;
    } else if (item.uid_source === undefined) {
      ctx.addIssue({ code: "custom", path: ["items", i, "uid_source"], message: "a line naming a purchase item names its purchase (uid_source)" });
      return;
    } else {
      if (sources !== null && !sources.includes(item.uid_source)) {
        ctx.addIssue({ code: "custom", path: ["items", i, "uid_source"], message: "uid_source must be one of query_by_purchases" });
      }
      row = [item.uid_source, ...item.path_source_item];
    }
    const key = row.join("/");
    if (seen.has(key)) {
      ctx.addIssue({
        code: "custom",
        path: ["items", i, item.path_billing_item !== undefined ? "path_billing_item" : "path_source_item"],
        message: "one item per row",
      });
    }
    seen.add(key);
  });
}


/**
 * Input for recording a supplier credit against a purchase — push a new
 * ACCPAYCREDIT, or link one the supplier's credit was entered as in Xero.
 *
 * Each `items` entry UN-bills that quantity of its purchase item, or of the
 * bill line it names (the billing fold subtracts it), and a PUSHED credit prices it
 * from the line's billed pool (`billedPoolCreditMoney`) or from the named bill
 * line (`billLineCreditMoney`), so more than was billed cannot be credited. A price correction with no quantity is a `charge_items` entry
 * (push only). A LINKED credit reads its date, reference and total from Xero,
 * as a linked bill does.
 */
export type CreatePurchaseCreditInputType =
  | {
    mode: "push";
    /** The bill the credit is raised from (ruling 169; AR's `CreateCreditNoteInput.uid_billing`). */
    uid_billing: string;
    reason: SettlementReasonType;
    date: string;
    reference?: string | null;
    items: PurchaseCreditItemInputType[];
    charge_items?: PurchaseDocumentChargeItemInputType[];
    /**
     * Names the purchase whose OVER-BILLING this credit gives back (one-document-model
     * ruling 119; AR's `CreateCreditNoteInput.overbilling_of_order`). Turns on the
     * purchase-level guard: the writer rebuilds `buildOverbillingCreditsFor` inside its
     * transaction and refuses a line beyond what it offers on this bill's row. So every
     * line names a bill row and states no memo, and no charge is credited: the money
     * is the bill row's, sliced (`billLineCreditMoney`), as `priceCreditNote` prices an
     * invoice row. ⚠️ Opt-in, as on AR: unconditional, it would refuse every ordinary
     * credit. A pointed line already stores `reverses_billing: true`, so no stamp differs.
     */
    overbilling_of_purchase?: string;
    uuid_session: string;
  }
  | {
    mode: "link";
    /** The bill the linked Xero credit is raised from (ruling 169). */
    uid_billing: string;
    reason: SettlementReasonType;
    xero_id: string;
    items: PurchaseCreditItemInputType[];
    uuid_session: string;
  };

const pushCreditInput = z.object({
  mode: z.literal("push"),
  uid_billing: FirestoreId,
  reason: PurchaseCreditReasonEnum,
  date: chicagoStartOfDay(),
  reference: z.string().max(255).nullable().optional(),
  items: z.array(PurchaseCreditItemInput),
  charge_items: z.array(PurchaseDocumentChargeItemInput).optional(),
  overbilling_of_purchase: FirestoreId.optional(),
  uuid_session: z.uuid(),
});

const linkCreditInput = z.object({
  mode: z.literal("link"),
  uid_billing: FirestoreId,
  reason: PurchaseCreditReasonEnum,
  xero_id: XeroId,
  items: z.array(PurchaseCreditItemInput),
  uuid_session: z.uuid(),
});

/** Zod schema for CreatePurchaseCreditInputType. */
export const CreatePurchaseCreditInput: z.ZodType<CreatePurchaseCreditInputType> = z.discriminatedUnion("mode", [
  pushCreditInput,
  linkCreditInput,
]).superRefine((c, ctx) => {
  uniqueItemInputs(c.items, ctx, null);
  if (c.mode === "link") {
    c.items.forEach((item, i) => {
      if (item.path_billing_item !== undefined) {
        ctx.addIssue({ code: "custom", path: ["items", i, "path_billing_item"], message: "a linked credit's lines name no bill row: its money is Xero's" });
      }
    });
  }
  if (c.mode === "push" && c.items.length + (c.charge_items?.length ?? 0) === 0) {
    ctx.addIssue({ code: "custom", path: ["items"], message: "a pushed credit names at least one item or charge item" });
  }
  // An over-billing credit gives back billed ROWS at the bill row's money (ruling 119).
  if (c.mode === "push" && c.overbilling_of_purchase !== undefined) {
    if ((c.charge_items?.length ?? 0) > 0) {
      ctx.addIssue({ code: "custom", path: ["charge_items"], message: "an over-billing credit credits billed rows, never a charge" });
    }
    c.items.forEach((item, i) => {
      if (item.path_billing_item === undefined) {
        ctx.addIssue({ code: "custom", path: ["items", i, "path_billing_item"], message: "an over-billing credit names the bill row it credits" });
      } else if (item.path_billing_item[0] !== c.overbilling_of_purchase) {
        ctx.addIssue({ code: "custom", path: ["items", i, "path_billing_item"], message: "the bill row is not on the over-billed purchase" });
      }
      if (creditItemMemoCents(item) !== undefined) {
        ctx.addIssue({ code: "custom", path: ["items", i, "price"], message: "an over-billing credit is priced from the bill row, never a memo" });
      }
    });
  }
}) as z.ZodType<CreatePurchaseCreditInputType>;

/** A divider row of a bill's whole-array input. Every key stated (ruling 204 Q7). */
export interface PurchaseBillDividerInputType {
  type: "purchase" | "destination" | "group";
  uid: string;
  path: string[];
  name: string;
  /**
   * On a DESTINATION divider only: the purchase-relative path of the purchase
   * destination it extends — the section bills extra time (ruling 89,
   * `InvoiceDocDestinationItemType.path_extension_for`). `null` off a section.
   */
  path_extension_for?: string[] | null;
}

/** A bill line row's price: every key stated (ruling 204), the formula by its stored snapshot (R3). */
export interface PurchaseBillLinePriceInputType {
  /**
   * The line's formula, as a STORED line carries it (only `uid` is read; ruling
   * 204 R3). The client states it: a new line takes the catalog's (manager
   * behaviour), never a server fill.
   */
  price_formula: PriceFormulaRef;
  /** Retired (ruling 204 R3) — present is a 400. */
  uid_price_formula?: never;
  rates: { rate_key: string; amount_cents: number }[];
  discount: DiscountInputType | null;
  /**
   * The row's GROSS (ruling 39): the one money input of a flat STATED row;
   * `null` on a RATE row. A stored row's `amount_cents` echoed back is
   * stripped: it is derived.
   */
  stated_cents: number | null;
}

/**
 * The keys every line row of a bill's whole-array input states (ruling 204,
 * "clients should submit valid shapes; no presumptive fallbacks"): an omitted
 * key is a 400 naming the row and the key, a clear is an explicit `null` or
 * `[]`. Each arm takes ITS STORED ARM's keys (F3), so a row cannot state a key
 * its stored line has no slot for.
 *
 * The writer pairs each row to a stored one (exact path, then the row's uid and
 * ancestry). A row no stored row pairs with is, in order: a split's clone if it
 * states {@link path_source_item}; a line of the purchase named by its path; or
 * a line the bill itself authors. A sale or rental names its product by its uid.
 *
 * `path_source_item` is SERVER-OWNED (ruling 204 Q6): the writer stamps every
 * moved row's pointer and clears one a move back made pointless, so a client
 * echoes it and never changes it. The writer assigns the tax class.
 */
interface PurchaseBillLineInputBase {
  uid: string;
  path: string[];
  name: string;
  description: string;
  quantity: number;
  /** A kit component's flag, as on an order line's input; `null` off a kit. */
  zero_priced: boolean | null;
  /** A kit component's ratio to its direct parent; `null` off a kit. */
  quantity_per_parent: number | null;
  /** The purchase line this row bills from another position (ruling 109); `null` at its own path. */
  path_source_item: string[] | null;
  /** `null` clears the operator's class, restoring the line's own. */
  uid_tax_class_override: string | null;
  /** A uid sets it; `null` restores its product's, the order/invoice line rule (none with no product). */
  uid_tracking_category: string | null;
  price: PurchaseBillLinePriceInputType;
}

/** A sale or rental row: the stored product arm's keys. */
export interface PurchaseBillProductLineInputType extends PurchaseBillLineInputBase {
  type: "sale" | "rental";
  /** `null` only on an uncounted kit header (ruling 204 S15). */
  ledger_account: COACodeType | null;
  /** What this row stands in for ({@link PurchaseDocumentProductItem.substituted_for}); `[]` for nothing. */
  substituted_for: SubstitutedForEntryType[];
  /** An exchange line's take-back list ({@link PurchaseDocumentProductItem.exchanged_for}); `[]` off an exchange. */
  exchanged_for: ExchangedForEntryType[];
}

/** A service row: the stored service arm's keys. The account is required (S15). */
export interface PurchaseBillServiceLineInputType extends PurchaseBillLineInputBase {
  type: "service";
  ledger_account: COACodeType;
}

/** A replacement row: a service row naming its records, shares summing to `quantity`. */
export interface PurchaseBillReplacementLineInputType extends PurchaseBillLineInputBase {
  type: "replacement";
  ledger_account: COACodeType;
  out_of_service: OutOfServiceEntryType[];
}

/** A line row of a bill's whole-array input, one arm per stored arm. */
export type PurchaseBillLineInputType =
  | PurchaseBillProductLineInputType
  | PurchaseBillServiceLineInputType
  | PurchaseBillReplacementLineInputType;

/** One row of a bill's whole-array input. */
export type PurchaseBillRowInputType = PurchaseBillDividerInputType | PurchaseBillLineInputType;

/**
 * Input for editing a bill (`PUT /purchase-bills/{uid}`). `items`, when present,
 * is the WHOLE array in its new order, the invoice's shape (one-document-model
 * Phase 5): a row it omits is removed. Refused per field class once the bill is
 * settled (`INVOICE_FIELD_FREEZE`); a settled linked bill takes a tracking edit
 * alone. An accepted edit is pushed to Xero through the ACCPAY edit push (D5).
 *
 * `destinations`, when present, edits the pairs it names, each stated whole; a
 * pair it leaves out is unchanged. A pair's membership follows its divider in
 * `items`, as on an invoice.
 *
 * `status: "issued"` ISSUES a draft bill, the invoice's twin (one-document-model
 * ruling 160): the writer asserts the catalog's `issue` and enqueues the bill's
 * first Xero post. It is the only status this input takes: a bill is voided
 * through its own route (`VoidBillingInput`, the invoice's too), and every other status is
 * derived from the settlement fold.
 */
export interface UpdatePurchaseBillInputType {
  version: number;
  status?: "issued";
  date?: string;
  due_date?: string;
  /** Re-address the bill to another supplier, as `UpdateInvoiceInput.counterparty` does an invoice; refused once settled. */
  counterparty?: { uid: string };
  subject?: string;
  reference?: string | null;
  items?: PurchaseBillRowInputType[];
  destinations?: PurchaseBillDestinationInputType[];
}

/**
 * A bill's pair as a client sends it: a purchase's pair input scoped by
 * `uid_source`, the `InvoiceDocDestination` input's twin.
 */
export interface PurchaseBillDestinationInputType extends PurchaseDestinationInputType {
  /** The source purchase (ruling 109). */
  uid_source: string;
}

/** Zod schema for {@link PurchaseBillDestinationInputType}. */
export const PurchaseBillDestinationInput: z.ZodType<PurchaseBillDestinationInputType> = z.object({
  uid_source: FirestoreId,
  uid: z.uuid(),
  ...PairInputCore,
  exchange: DestinationPairInputCore.exchange,
}).superRefine(purchaseDestinationInputIssues);

// Each divider's `name` carries its stored arm's bounds, required (ruling 204 Q7).
const billDividerInput = (type: "purchase" | "group", name: z.ZodType<string>) =>
  z.object({ type: z.literal(type), uid: ItemUid, path: z.array(ItemUid).min(1), name });
/** A destination divider input: the shape above, and the extension-section key (ruling 89). */
const billDestinationDividerInput = z.object({
  type: z.literal("destination"),
  uid: ItemUid,
  path: z.array(ItemUid).min(1),
  name: z.string().max(200),
  path_extension_for: z.array(ItemUid).min(1).nullable(),
});

const BillLinePriceInput: z.ZodType<PurchaseBillLinePriceInputType> = z.object({
  price_formula: PriceFormulaRefInput,
  uid_price_formula: z.never({ error: `"uid_price_formula" is retired: name the formula as a stored line does, price.price_formula (ruling 204 R3)` })
    .meta({ type: "null", not: {}, description: "Retired: name the formula as price.price_formula (ruling 204 R3). Present is a 400." })
    .optional(),
  rates: z.array(z.object({ rate_key: RateKey, amount_cents: z.int() })),
  discount: DiscountInput.nullable(),
  stated_cents: z.int().min(0).nullable(),
});

// The keys every arm states (ruling 204); each arm adds its stored arm's own (F3).
const billLineHead = {
  uid: ItemUid,
  path: z.array(ItemUid).min(1),
  name: LineItemCore.name,
  description: LineItemCore.description,
  // ≥ 0 (ruling 180): a draft's remainder kit header is echoed back at 0.
  quantity: z.int().min(0),
  zero_priced: z.boolean().nullable(),
  quantity_per_parent: z.number().min(0).nullable(),
  path_source_item: z.array(ItemUid).min(1).nullable(),
  uid_tax_class_override: FirestoreId.nullable(),
  uid_tracking_category: FirestoreId.nullable(),
  price: BillLinePriceInput,
};

function billLineIssues(
  row:
    & { type: string; uid: string }
    & OutOfServiceLinkCarrier,
  ctx: z.RefinementCtx,
): void {
  // A sale or rental row names its product by its uid (W4K, 7a), as a purchase line input does.
  const message = payableInputUidIssue(row);
  if (message !== null) ctx.addIssue({ code: "custom", path: ["uid"], message });
  for (const [path, msg] of outOfServiceLinkIssues(row)) ctx.addIssue({ code: "custom", path, message: msg });
}

const billProductLineInput = (type: "sale" | "rental") =>
  z.object({
    type: z.literal(type),
    ...billLineHead,
    ledger_account: PayableAccountCode.nullable(),
    substituted_for: SubstitutedForListInput,
    exchanged_for: ExchangedForListInput,
  }).superRefine(billLineIssues);
const billServiceLineInput = z.object({ type: z.literal("service"), ...billLineHead, ledger_account: PayableAccountCode })
  .superRefine(billLineIssues);
const billReplacementLineInput = z.object({
  type: z.literal("replacement"),
  ...billLineHead,
  ledger_account: PayableAccountCode,
  out_of_service: OutOfServiceListInput,
}).superRefine(billLineIssues);

/** Zod schema for one {@link PurchaseBillRowInputType}. */
export const PurchaseBillRowInput: z.ZodType<PurchaseBillRowInputType> = z.discriminatedUnion("type", [
  billDividerInput("purchase", z.string().max(200)),
  billDestinationDividerInput,
  billDividerInput("group", z.string().min(1).max(100)),
  billProductLineInput("sale"),
  billProductLineInput("rental"),
  billServiceLineInput,
  billReplacementLineInput,
]);

/** Zod schema for UpdatePurchaseBillInputType. */
export const UpdatePurchaseBillInput: z.ZodType<UpdatePurchaseBillInputType> = z.object({
  version: z.int().min(0),
  status: z.literal("issued").optional(),
  date: chicagoStartOfDay().optional(),
  due_date: chicagoStartOfDay().optional(),
  counterparty: z.object({ uid: FirestoreId }).optional(),
  subject: z.string().optional(),
  reference: z.string().max(255).nullable().optional(),
  items: z.array(PurchaseBillRowInput).optional(),
  destinations: z.array(PurchaseBillDestinationInput).optional(),
}).superRefine((u, ctx) => {
  checkDueDateInput(u, ctx);
  const seen = new Set<string>();
  u.items?.forEach((item, i) => {
    const key = item.path.join("/");
    if (seen.has(key)) ctx.addIssue({ code: "custom", path: ["items", i, "path"], message: "a row appears once per write" });
    seen.add(key);
  });
}) as z.ZodType<UpdatePurchaseBillInputType>;

/**
 * **Input for creating a bill** (`POST /purchase-bills`, one-document-model
 * 6e-0d2): the INVOICE's create shape on the payable side (ruling 168), naming
 * every purchase it bills in `query_by_purchases` (ruling 30), the
 * `CreateInvoiceInput.query_by_orders` twin.
 *
 * - **push** — a bill CFS authors, born `draft` with its number and posted to
 *   Xero only when issued (rulings 41, 160). No `items` is the REMAINDER of every
 *   purchase (ruling 172, the one remainder builder): what each bills that no
 *   live bill has, owed time included, as extension sections. `items` (with
 *   `destinations`) are the client's rows, in the row shape
 *   {@link UpdatePurchaseBillInput} takes, purchase dividers included; a charge
 *   line is a row. Partial billing is an edit of the draft, as on an invoice.
 * - **link** — an existing Xero bill or card payment. Its lines are PICKS, each
 *   naming its purchase (`uid_source`, one of `query_by_purchases`) and purchase
 *   item: the link states which purchase lines the Xero document bills, and its
 *   money is Xero's. Its date, due date, reference and total are read FROM Xero,
 *   so the stored bill cannot disagree with the document it links.
 *
 * No `version`: the writer re-reads every purchase inside its transaction, and a
 * draft is reviewed before it is issued, as an invoice's create has none.
 */
export type CreatePurchaseBillInputType =
  | {
    mode: "push";
    query_by_purchases: string[];
    date: string;
    due_date: string;
    subject?: string;
    reference?: string | null;
    items?: PurchaseBillRowInputType[];
    destinations?: PurchaseBillDestinationInputType[];
    uuid_session: string;
  }
  | {
    mode: "link";
    query_by_purchases: string[];
    xero_document: PurchaseBillXeroDocumentType;
    xero_id: string;
    items: PurchaseDocumentItemInputType[];
    uuid_session: string;
  };

const pushBillInput = z.object({
  mode: z.literal("push"),
  query_by_purchases: z.array(FirestoreId).min(1, "A bill bills at least one purchase"),
  date: chicagoStartOfDay(),
  due_date: chicagoStartOfDay(),
  subject: z.string().optional(),
  reference: z.string().max(255).nullable().optional(),
  items: z.array(PurchaseBillRowInput).optional(),
  destinations: z.array(PurchaseBillDestinationInput).optional(),
  uuid_session: z.uuid(),
});

const linkBillInput = z.object({
  mode: z.literal("link"),
  query_by_purchases: z.array(FirestoreId).min(1, "A bill bills at least one purchase"),
  xero_document: PurchaseBillXeroDocumentEnum,
  xero_id: XeroId,
  items: z.array(PurchaseDocumentItemInput).min(1),
  uuid_session: z.uuid(),
});

/** Zod schema for CreatePurchaseBillInputType. */
export const CreatePurchaseBillInput: z.ZodType<CreatePurchaseBillInputType> = z.discriminatedUnion("mode", [
  pushBillInput,
  linkBillInput,
]).superRefine((b, ctx) => {
  if (new Set(b.query_by_purchases).size !== b.query_by_purchases.length) {
    ctx.addIssue({ code: "custom", path: ["query_by_purchases"], message: "a purchase is named once" });
  }
  if (b.mode === "link") {
    uniqueItemInputs(b.items, ctx, b.query_by_purchases);
    return;
  }
  checkDueDateInput(b, ctx);
  // The client's rows, each once, every purchase divider one of the bill's.
  const seen = new Set<string>();
  b.items?.forEach((item, i) => {
    const key = item.path.join("/");
    if (seen.has(key)) ctx.addIssue({ code: "custom", path: ["items", i, "path"], message: "a row appears once per write" });
    seen.add(key);
    if (item.type === "purchase" && !b.query_by_purchases.includes(item.uid)) {
      ctx.addIssue({ code: "custom", path: ["items", i, "uid"], message: "a purchase divider names one of query_by_purchases" });
    }
  });
}) as z.ZodType<CreatePurchaseBillInputType>;


