/**
 * # `priceDocument` — the one author of stored line money and document totals
 *
 * The priceDocument campaign (api-cloudrun#997) collapses every path that turns
 * price inputs into stored money — the deleted `materializeDocumentTax` reprice
 * and totals functions, order→invoice copies, credit-note money — into this one
 * function.
 *
 * ## The five stages, in this order
 *
 * 1. **Tax.** {@link assignLineTaxes} writes each pre-tax line's tax refs and
 *    `taxes_base` from the class resolver. It does not assume a line carries
 *    `uid_tax_class`: order lines are never bulk-stamped, because a stamp
 *    re-pushes Xero quotes.
 * 2. **Per line.** {@link computeLineMoney}, with the document-derived inputs
 *    (the extension no-minimum rule, D7).
 * 3. **Assembly.** {@link assembleLinePrice}, so its money identities and the
 *    fee normalization always run.
 * 4. **Fees.** Percent fee lines are costed against the basis
 *    (Σ pre-tax `subtotal_discounted` + Σ pre-tax tax) and the amount is STORED
 *    on the line (D6). Flat fees are unchanged: pre-discount subtotal plus a
 *    discount, as {@link priceTransactionFeeLine} has always stored them.
 * 5. **Totals.** A SUM of the stored line money. Nothing here re-prices a line
 *    to total it. The re-deriving form survives only as the audit oracle,
 *    `rederiveDocumentTotalsForAudit` (D2).
 *
 * ## An issued invoice keeps its tax versions
 *
 * Past draft, the rate each line already carries wins over today's version of
 * the same tax (#997 decision (a)). A draft invoice and an order price at their
 * as-of instant.
 *
 * ## It refuses a settled or void invoice (D3)
 *
 * A settled invoice's money is agreed; a void one's is retracted. Neither is
 * re-priced on any path, so the refusal is part of the input type rather than a
 * gate each caller has to remember.
 *
 * ## Both sides (api-cloudrun `one-document-model` Phase 2)
 *
 * The same five stages price a PAYABLE document — a purchase, a bill or a
 * supplier credit — given a {@link PayablePriceDocumentContext}. Two arms
 * differ, both read off the side rather than the collection:
 *
 * - **Tax.** The side's `SIDE_CONTRACTS` tax entry is `exempt`, so stage 1
 *   records each line's `taxes_base` and charges nothing, `replacement`
 *   included.
 * - **Line money: the stated-total arm** ({@link priceStatedTotalLine}). A
 *   payable line states its whole net cost in `amount_cents` — a buy's cost
 *   rarely divides by its quantity — so the money is that amount, with the
 *   declared discount on top as the gross. It is the twin of stage 4's fee arm:
 *   a declared amount stored as the line's money. A TIME line commits nothing
 *   on a purchase, is metered from its pair's windows on a pushed bill or
 *   credit, and keeps Xero's amount on a linked one (one-document-model
 *   Phase 3; `payableLineMoney`).
 *
 * ## Pure
 *
 * The input items are not mutated. Items come back as copies with a new `price`
 * on every priced line; dividers are returned as they were.
 */
import {
  type DiscountType,
  type InitiatorTotalsType,
  type InvoiceStatusType,
  type JurisdictionType,
  type OrderStatusType,
  type PriceFormulaRef,
  type PriceModifierType,
  type PurchaseDocumentRow,
  type PurchaseRow,
  purchaseLines,
  type Side,
  SIDE_CONTRACTS,
  type TaxRefType,
  zeroPricedChargeIssue,
} from "../schemas/mod.ts";
import {
  assembleLinePrice,
  calculateReplacementTotals,
  calculateTransactionFeeAmountCents,
  computeItemTaxAmountCents,
  computeLineMoney,
  type DocumentTotalsCore,
  getTransactionFeeTotals,
  isPreTaxItem,
  isPriceableItem,
  isTransactionFeeItem,
  type LineItem,
  type LinePriceMoney,
  type LinePricingOptions,
  type PriceModifier,
  lineRefusalLabel,
  type PriceObject,
  PriceRefusalError,
  type PriceRefusalField,
  type PriceRefusalLine,
  type StructuralItem,
  type Tax,
} from "./orders.ts";
import {
  meterUnits,
  type MeterRate,
  type PricingFormula,
  type PricingFormulas,
  priceFormulaRefOf,
  type RateSnapshot,
  type TierCount,
} from "./price-formulas.ts";
import { billingFreezes, invoiceHasSettlement, type InvoiceSettledTotals } from "../schemas/_invoice-freeze.ts";
import type { AccountingContext, RowCredited } from "./quantityAccounting.ts";
import {
  applyDiscountTerms,
  type FormulaDiscount,
  lineDiscountAtCents,
  lineKindOf,
  type LineMoneyLike,
  lineUnitsCents,
  type MoneySlice,
  sliceStoredMoney,
  statedLineSubtotals,
  timeCreditMoney,
  type TimeCreditRowLike,
} from "../schemas/_line-money.ts";
import { initiatorFieldIsFrozen } from "./field-freeze.ts";
import { pairItemsAcrossRebuild, type PathedItem } from "./item-pairing.ts";
import {
  assignLineTaxes,
  buildDocumentTaxContext,
  buildInvoiceTaxContext,
  type DocumentTaxContext,
  deriveOrderTaxAsOf,
  type TaxOrganizationAxes,
  type UnreviewedTaxWarning,
} from "./taxes.ts";
import { pricingTaxesOf, type TaxCatalog } from "./tax-classes.ts";

/**
 * Which document is being priced, and whether it may be.
 *
 * An invoice states its `status` and `has_settlement`, which every caller
 * computes with `invoiceHasSettlement` (`utils/invoices.ts`) — money paid,
 * credited or voided, or a live closure. The refusal therefore reads exactly
 * what api-cloudrun's `updateInvoice` gate reads —
 * `invoiceHasSettlement || paid || void` — so the two cannot disagree about
 * what "settled" means. (An exported `hasSettlement` used to answer this with
 * `> 0` over two buckets; core#130 row 2 deleted it.)
 *
 * An order also states `stored_items`: the rows the order carries IN STORAGE,
 * before the edit being priced — `[]` for an order that does not exist yet. On
 * a `complete`/`canceled` order they decide which lines keep their own days
 * (see {@link lineChargeableDays}). ⚠️ **Required, with no default, because
 * both defaults are wrong:** "every line is carried" is api-cloudrun#1341 (a
 * line added to a finished order priced on whatever days the client sent), and
 * "no line is carried" re-derives every frozen line's money.
 *
 * 🔴 **A carried line's days are read off its STORED row, never off the row
 * being priced.** The order input schema strips `counts`, so on a PUT
 * every incoming row arrives with none. Reading the incoming row is how an
 * operator's quantity nudge on complete order 1013 nulled 25 lines' days and
 * repriced it from $4,952.91 to $2,667.17 at the one-week floor (2026-10-08).
 */
export type ReceivableDocumentKind =
  | { kind: "order"; status: OrderStatusType; stored_items: readonly StoredDaysRow[] }
  | { kind: "invoice"; status: InvoiceStatusType; has_settlement: boolean };

/**
 * A payable document. No arm carries a refusal: a payable line prices by its
 * own money kind (`lineKindOf`, ruling 189), never by who authored the document
 * — a STATED line's money is its gross less its discount cents, a RATE line's is
 * its `rates × counts`. A LINKED document's line states Xero's money where the
 * link could pair it (`stampLinkedMoney`) and is a rate line otherwise
 * (api-cloudrun#1608). What may be EDITED on a settled bill is the freeze
 * table's question (`INVOICE_FIELD_FREEZE`), asked by the writer.
 */
export type PayableDocumentKind =
  | { kind: "purchase" }
  | { kind: "purchase_bill" | "purchase_credit" };

/** Every document `priceDocument` prices, on either side. */
export type PriceDocumentKind = ReceivableDocumentKind | PayableDocumentKind;

/**
 * **What the pricer reads off a document's kind**, as entries rather than
 * branches (billing ruling 280).
 */
const DOCUMENT_KINDS: Readonly<
  Record<PriceDocumentKind["kind"], {
    side: Side;
    /** Does it ask for the goods (an order, a purchase)? Its lines then state what a lost unit costs, and a payable one's time is not billed yet. */
    initiates: boolean;
    /** Taxed where it is delivered, or at its store's origin: which of the two pricing contexts it takes. */
    taxed_at: "destinations" | "store";
  }>
> = {
  order: { side: "receivable", initiates: true, taxed_at: "destinations" },
  invoice: { side: "receivable", initiates: false, taxed_at: "destinations" },
  purchase: { side: "payable", initiates: true, taxed_at: "store" },
  purchase_bill: { side: "payable", initiates: false, taxed_at: "store" },
  purchase_credit: { side: "payable", initiates: false, taxed_at: "store" },
};

/** A stored order row as {@link carriedLines} reads it: its identity, and the counts it carries. */
export interface StoredDaysRow extends PathedItem {
  readonly price?: { readonly counts?: readonly TierCount[] | null } | null;
}

/**
 * The charge windows of one destination pair, as the pricer reads them.
 */
export interface PairChargeWindows {
  /**
   * The path of the pair's destination divider: `[pair.uid]` on an order,
   * `[uid_source, pair.uid]` on an invoice. A line belongs to the pair whose
   * divider path is a prefix of its own.
   */
  divider_path: readonly string[];
  /** The pair's windows, in order — instants only (ruling 8). */
  windows: readonly { start: string; end: string }[];
}

/** The pair shape {@link chargeWindowContext} reads. */
export interface ChargeWindowPair {
  uid?: string | null;
  /** Set on a billing or credit document's pair: the initiator it is scoped to (ruling 109). */
  uid_source?: string;
  dates: {
    /** `null` on a pair that bills no days (a document with no rental). */
    charge_windows: readonly { start: string; end: string }[] | null;
  };
}

/**
 * **Build {@link PriceDocumentContext.charge_windows}** from a document's stored
 * `destinations`.
 *
 * A pair whose windows are `null` bills no days (a document with no rental —
 * api-cloudrun#1154) and is simply absent from the context; a time-formula line
 * under it is refused where it is priced ({@link lineCounts}), which names the
 * line rather than the pair.
 *
 * @throws PriceRefusalError on a pair whose windows are an EMPTY array — never a
 *   stored shape (`.min(1)`), so a writer produced it by mistake.
 */
export function chargeWindowContext(destinations: readonly ChargeWindowPair[]): PairChargeWindows[] {
  for (const pair of destinations) {
    if (!pair.uid) continue;
    const windows = pair.dates?.charge_windows;
    if (windows != null && windows.length === 0) {
      throw new PriceRefusalError(`Destination pair ${pair.uid} states an empty charge_windows — null means none`);
    }
  }
  return statedChargeWindows(destinations);
}

/**
 * **The windows a document STATES** — the same traversal as
 * {@link chargeWindowContext} with the pricer's refusal left off, for a READER
 * rather than a writer (core#112).
 *
 * 🔴 **Use this one wherever a throw would be the wrong outcome**, which is every
 * comparator: `computeDocumentDiffs` documents itself as pure and never-throwing,
 * and raising a `PriceRefusalError` out of a diff view because one pair is
 * partial would take the whole page down to say nothing.
 */
export function statedChargeWindows(destinations: readonly ChargeWindowPair[]): PairChargeWindows[] {
  const out: PairChargeWindows[] = [];
  for (const pair of destinations) {
    if (!pair.uid) continue;
    const windows = pair.dates?.charge_windows;
    if (!windows || windows.length === 0) continue;
    out.push({
      divider_path: pair.uid_source !== undefined ? [pair.uid_source, pair.uid] : [pair.uid],
      windows: windows.map((w) => ({ start: w.start, end: w.end })),
    });
  }
  return out;
}

/** Re-exported from `./orders.ts`, which declares it below the line pricer. */
export { lineRefusalLabel, PriceRefusalError, type PriceRefusalField, type PriceRefusalLine };

/**
 * A date-extension section (#680, D7): every line whose `path` starts with
 * `divider_path` bills the days the order's window grew past what was billed.
 *
 * The count is the LINE's own `counts` — the ADDED days, stated once by the
 * writer that builds the section (owner, 2026-09-15) with the minimum skipped.
 * The section supplies only the rule, never a count, so a re-price reads
 * nothing beyond the document. Derive the sections with
 * {@link invoiceExtensionSections}.
 */
export interface PriceDocumentExtension {
  /** The path of the invoice destination divider that opens the section. */
  divider_path: readonly string[];
}

/**
 * The date-extension sections of an invoice's items: one per destination
 * divider carrying `path_extension_for`.
 *
 * The one derivation, run by {@link priceDocument} itself over the items it
 * prices, on both sides (an invoice's and a bill's sections alike). It was a
 * caller's input until 6e-0b2 F5, and a caller that forgot it re-metered
 * extension lines from their window, minimum included.
 */
export function invoiceExtensionSections(
  items: readonly { type: string; path: readonly string[]; path_extension_for?: readonly string[] | null }[],
): PriceDocumentExtension[] {
  return items
    .filter((it) => it.type === "destination" && (it.path_extension_for?.length ?? 0) > 0)
    .map((it) => ({ divider_path: [...it.path] }));
}

export { formulaUidsOf, type PricingFormula, type PricingFormulas, priceFormulaRefOf } from "./price-formulas.ts";

/** Everything {@link priceDocument} reads besides the items. */
export interface PriceDocumentContext {
  document: ReceivableDocumentKind;
  /** The tax rule's context: destinations, organization, origin, catalog, as-of. */
  tax: DocumentTaxContext;
  /**
   * Every destination pair's charge windows — build it with
   * {@link chargeWindowContext}. Required: a time-formula line meters them.
   */
  charge_windows: readonly PairChargeWindows[];
  /** Every formula the lines name ({@link formulaUidsOf}). */
  formulas: PricingFormulas;
  /**
   * CFS holidays, read by a `business_day` meter. Required (ruling 8): a
   * window no longer stores a count, so metering one needs the list.
   */
  holidays: readonly string[];
}

/**
 * A row of a payable document: a purchase, bill or credit line, or one of its
 * dividers, which every stage passes over as an invoice's dividers are.
 */
export type PayableLine = PurchaseRow | PurchaseDocumentRow;

/**
 * How a payable document is priced. There is no destination, organization,
 * formula or window input: a payable line is taxed exempt at the store's origin
 * (`SIDE_CONTRACTS.payable.tax`) and states its own money.
 */
export interface PayablePriceDocumentContext {
  document: PayableDocumentKind;
  /**
   * What a TIME line meters with (one-document-model Phase 3): its formula,
   * CFS holidays, and the document's pairs' windows
   * ({@link chargeWindowContext} over the bill's `destinations`). Required
   * only when a pushed bill or credit carries a time line that states no
   * counts of its own; a flat document never reads it.
   */
  time?: {
    formulas: PricingFormulas;
    holidays: readonly string[];
    charge_windows: readonly PairChargeWindows[];
  };
  tax: {
    /** The store's jurisdiction — where an exempt line's `taxes_base` resolves. */
    origin: JurisdictionType;
    /** The tax catalog, as on the receivable side. */
    catalog: TaxCatalog;
    /** The document's own date. */
    asOf: string;
  };
}

/** What {@link priceDocument} returns. */
export interface PricedDocument<T> {
  /** Copies of the input items, every priced line carrying its stored price. */
  items: T[];
  /** The six totals fields orders and invoices share, as a sum of `items`. */
  totals: DocumentTotalsCore;
  /**
   * An initiator's replacement cost (an order's or a purchase's), or `null` for
   * any other document: initiator-only, like the `replacement_total_cents` it
   * fills (D5). Untaxed on a purchase, whose lines charge no tax.
   */
  replacement_total_cents: number | null;
  /** Rates that priced on a lapsed review. A dropped value makes the lapse invisible. */
  warnings: UnreviewedTaxWarning[];
}

/**
 * Why a document's money may NOT move, or `null` when it may (D3): a void
 * invoice is retracted, and a paid or settled one is agreed. The rule
 * `priceDocument` refuses on, exported so the manager reads it instead of
 * restating it (`invoiceIsRepriceable`). An order always reprices.
 */
export function invoiceRepriceRefusal(document: PriceDocumentKind): string | null {
  // Only an invoice states whether it is settled; an order always reprices, and a bill is judged by its freeze.
  if (!("has_settlement" in document)) return null;
  if (!billingFreezes(document.status, document.has_settlement)) return null;
  if (document.status === "void") return "Cannot price a void invoice: its money is retracted, not re-priced";
  return `Cannot price a settled invoice (status "${document.status}"): its money is agreed. ` +
    "Void it and issue a new one, or reverse the settlement first";
}

/** Refuse a document whose money may not move (D3). */
function assertRepriceable(document: PriceDocumentKind): void {
  const refusal = invoiceRepriceRefusal(document);
  if (refusal !== null) throw new Error(refusal);
}

/**
 * **Stage 2 for one line: the line pricer.** `priceDocument` prices every line
 * through it, and so does the one reader that must price a line outside a
 * document — the per-line account (`accountInitiator`, `./quantityAccounting.ts`),
 * which prices a remainder and a billed row's extension (#997 D11).
 *
 * The line must already carry its `counts` ({@link lineCounts}). `extension`
 * marks a line whose counts are the days an extension section ADDS, stated with
 * the minimum skipped — only a flat tax reads it, and is refused.
 *
 * @throws Error on a line with no pricing rule, and on an extension line that
 *   carries a flat tax.
 */
export function priceLine(
  item: LineItem,
  taxes: Tax[],
  extension = false,
): LinePriceMoney {
  const opts: LinePricingOptions = {};
  if (extension) opts.extension = true;
  return computeLineMoney(item, taxes, lineRefusalLabel(item), opts);
}

/**
 * The pair a line hangs under: the entry whose `divider_path` is the longest
 * prefix of the line's `path`.
 */
function pairOf(item: { path: readonly string[] }, pairs: readonly PairChargeWindows[]): PairChargeWindows | undefined {
  let best: PairChargeWindows | undefined;
  for (const pair of pairs) {
    if (pair.divider_path.length > item.path.length) continue;
    if (!pair.divider_path.every((segment, i) => item.path[i] === segment)) continue;
    if (!best || pair.divider_path.length > best.divider_path.length) best = pair;
  }
  return best;
}

/**
 * **The lines that keep the counts they carry, and those counts**: on a
 * `complete` or `canceled` order (charge-windows census decision, 2026-09-16),
 * every line that pairs with a row of `stored_items`, mapped to THAT STORED
 * ROW's `counts` — never its own, which an API write has stripped (see
 * {@link PriceDocumentKind}). Empty on any other document. A void, paid or
 * settled invoice never reaches here: it is refused outright.
 *
 * The census decision protects counts the order ALREADY carried. A line the
 * edit adds has none to protect, so it meters its windows like any live line
 * (api-cloudrun#1341).
 *
 * ⚠️ **Paired with `pairItemsAcrossRebuild`, never by exact `path` and never by
 * `uid` alone.** A path changes when a line moves under another group or a
 * divider is re-minted; a uid repeats. The pairing's `(uid, k-th occurrence)`
 * fallback gives both: a moved row stays carried, an extra occurrence does not.
 */
export function carriedLines<T extends PathedItem>(
  items: readonly T[],
  document: PriceDocumentKind,
): ReadonlyMap<T, readonly TierCount[]> {
  if (!("stored_items" in document) || !initiatorFieldIsFrozen("receivable", document, "line_days")) return new Map();
  const pairs = pairItemsAcrossRebuild(items, document.stored_items).forward;
  return new Map([...pairs].map(([item, stored]) => [item, stored.price?.counts ?? []]));
}

/** The structured line of a refusal about `item` ({@link PriceRefusalLine}). */
function refusedAt(item: { path: readonly string[] }, field: PriceRefusalField | null): PriceRefusalLine {
  return { path: item.path, field };
}

/**
 * **A priced `zero_priced` line carrying a charge is refused, by name**
 * (api-cloudrun#1598): the one rule both sides' refines ask
 * (`zeroPricedChargeIssue`), raised here so every writer names the line rather
 * than answering with the schema's opaque issue path. Asked of the PRICED line,
 * whose three measures then agree (a payable stated line's `amount_cents` is the
 * pricer's output).
 */
function refuseZeroPricedCharge(item: LineItem): void {
  const issue = zeroPricedChargeIssue(item);
  if (issue === null) return;
  throw new PriceRefusalError(`Line ${lineRefusalLabel(item)} is zero_priced and carries a charge: ${issue.message}`, refusedAt(item, issue.field));
}

/**
 * Run one line's pricing, and give any refusal it raises without a line the
 * line's path: a refusal from inside the line pricer (`computeLineMoney`, which
 * sees no path) still names its row structurally.
 */
function pricingLine<R>(item: { path: readonly string[] }, price: () => R): R {
  try {
    return price();
  } catch (e) {
    if (e instanceof PriceRefusalError && e.line === null) throw new PriceRefusalError(e.message, refusedAt(item, null));
    throw e;
  }
}

/**
 * What metering reads of a line, on either side: its path (which pair it hangs
 * under), the formula it names and that formula's rates. A bill or credit row
 * meters exactly as an order line does.
 */
export interface MeterableLine {
  /** Names the line in a refusal ({@link lineRefusalLabel}); message only. */
  uid: string;
  name?: string | null;
  path: readonly string[];
  price?: { price_formula?: { uid: string } | null; rates?: readonly RateSnapshot[] } | null;
}

/** The formula a line names, from the context — refused by name when absent. */
function formulaOf(item: MeterableLine, formulas: PricingFormulas): PricingFormula {
  const uid = item.price?.price_formula?.uid;
  if (!uid) {
    throw new PriceRefusalError(`Line ${lineRefusalLabel(item)} names no price formula`, refusedAt(item, "price.price_formula"));
  }
  const formula = formulas.get(uid);
  if (!formula) {
    throw new PriceRefusalError(
      `Line ${lineRefusalLabel(item)} names price formula ${uid}, which the pricing context does not carry`,
      refusedAt(item, "price.price_formula"),
    );
  }
  return formula;
}

/**
 * **What a line's formula meters from its pair's windows** — `null` when the
 * line hangs under no pair with windows. A flat formula meters no time and
 * answers `[{ flat, 1, 1 }]` wherever the line sits.
 *
 * ⚠️ **It knows nothing about extension sections or carried lines**, which keep
 * counts they STATE. {@link lineCounts} owns that; this is the window half,
 * split out so the invoice sync comparator can ask the same question
 * (core#112).
 *
 * `opts.minimum: false` meters without the formula's minimum: a bill edit
 * re-metering an extension row over its own (extension) pair (6e-0b2 F5).
 */
export function meteredLineCounts(
  line: MeterableLine,
  ctx: Pick<PriceDocumentContext, "charge_windows" | "formulas" | "holidays">,
  opts: { minimum?: boolean } = {},
): TierCount[] | null {
  const formula = formulaOf(line, ctx.formulas);
  if (formula.meter.source === "none") {
    return meterUnits(formula, { windows: [], holidays: ctx.holidays }).tiers;
  }
  const pair = pairOf(line, ctx.charge_windows);
  if (!pair) return null;
  const envelope = { start: pair.windows[0].start, end: pair.windows[pair.windows.length - 1].end };
  return meterUnits(formula, {
    windows: pair.windows,
    span: envelope,
    holidays: ctx.holidays,
    rates: line.price?.rates,
    ...(opts.minimum === false ? { minimum: false } : {}),
  }).tiers;
}

/**
 * **A line's `counts`, the one derivation of them** (ruling 8).
 *
 * | line | `counts` |
 * |---|---|
 * | percent-of-total fee (no formula) | `[]` |
 * | in an extension section | its OWN stated counts — the days the section adds |
 * | in `carried` (a line a `complete`/`canceled` order already had) | its STORED row's counts |
 * | on a flat formula | `[{ flat, 1, 1 }]` |
 * | on a time formula under a pair with windows | what the formula meters from them |
 * | on a time formula under no such pair | refused |
 *
 * Five-day week's per-window minimum is the formula's own (`minimum.scope:
 * "window"`), so a 2+ window line stores Σ `max(days, 5)` business days ÷ 5 and
 * its own numbers multiply out to its subtotal.
 *
 * @throws PriceRefusalError on a time-formula line under no pair, an extension
 *   line that states no counts, and a formula the context does not carry.
 */
export function lineCounts(
  item: LineItem,
  ctx: Pick<PriceDocumentContext, "charge_windows" | "formulas" | "holidays"> & {
    /** The document's extension sections ({@link invoiceExtensionSections}); none when absent. */
    extensions?: readonly PriceDocumentExtension[];
  },
  carried: ReadonlyMap<LineItem, readonly TierCount[]>,
): TierCount[] {
  if (item.price?.price_formula == null) return [];
  if (extensionFor(item, ctx.extensions)) {
    const stated = item.price.counts ?? [];
    if (stated.length === 0) {
      throw new PriceRefusalError(`Line ${lineRefusalLabel(item)} sits in an extension section and states no counts to extend by`, refusedAt(item, "price.counts"));
    }
    return [...stated];
  }
  if (carried.has(item)) return [...(carried.get(item) ?? [])];
  const counts = meteredLineCounts(item, ctx);
  if (counts === null) {
    throw new PriceRefusalError(
      `Line ${lineRefusalLabel(item)} is on a time formula but under no destination pair with charge windows, so it has no time to bill. ` +
        "Move it under a destination, or give its pair charge dates",
      refusedAt(item, "price.counts"),
    );
  }
  return counts;
}

/**
 * **The counts to SEED on a line about to land under one destination divider**
 * (core#130 row 5) — the same rule {@link meteredLineCounts} prices with, for a
 * client building a line before the pricer has run. Joins the pair by the
 * divider's own `path`, exactly as the pricer does.
 *
 * @returns `null` when that pair states no windows or the divider is unknown
 *   (a flat formula still answers).
 */
export function seedLineCounts(
  items: readonly StructuralItem[],
  destinations: readonly ChargeWindowPair[],
  dividerUid: string,
  formula: PricingFormula,
  holidays: readonly string[],
  rates?: readonly MeterRate[] | null,
): TierCount[] | null {
  if (formula.meter.source === "none") return meterUnits(formula, { windows: [], holidays }).tiers;
  const divider = items.find((it) => it.uid === dividerUid && it.type === "destination");
  if (!divider?.path) return null;
  const path = divider.path;
  const pair = statedChargeWindows(destinations).find((p) =>
    p.divider_path.length === path.length && p.divider_path.every((segment, i) => path[i] === segment)
  );
  if (!pair) return null;
  const envelope = { start: pair.windows[0].start, end: pair.windows[pair.windows.length - 1].end };
  return meterUnits(formula, { windows: pair.windows, span: envelope, holidays, rates }).tiers;
}

/**
 * One line that breaks the charge-window pair invariant (core#113).
 *
 * `stored` is what the line carries; `expected` is what its formula meters from
 * the pair's windows. Both are stated so a report can show the difference
 * without re-deriving either.
 */
export interface ChargeWindowPairViolation {
  /** The offending line's `uid`. ⚠️ NOT a row identity — `path` is. */
  item_uid: string;
  /** The line's `path`, which IS its row identity within this document. */
  path: readonly string[];
  /** The divider path of the pair whose windows the line should meter. */
  divider_path: readonly string[];
  /** The line's stored `price.counts`. */
  stored: readonly TierCount[];
  /** What the line's formula meters from the pair's windows. */
  expected: readonly TierCount[];
}

/**
 * Does this document keep the line counts it already carries, rather than
 * re-metering them from its windows?
 *
 * ⚠️ **Deliberately WIDER than the pricer's own {@link carriedLines}, and it must
 * not be merged with it.** The pricer only ever sees orders in this state,
 * because {@link assertRepriceable} refuses a frozen invoice first. A WRITE is
 * the other case: a void, paid or settled invoice is still written
 * (`updateInvoice` admits non-money edits on one), and it carries its stored
 * counts through by design (charge-windows decision 10).
 *
 * The order arm is `INITIATOR_FIELD_FREEZE.line_days`, as {@link carriedLines}'
 * is. The invoice arm is {@link billingFreezes}, the predicate `invoiceIsFrozen`
 * reads, over a kind that states `has_settlement` rather than its totals.
 */
function keepsStoredLineDays(document: ReceivableDocumentKind): boolean {
  if (!("has_settlement" in document)) return initiatorFieldIsFrozen("receivable", document, "line_days");
  return billingFreezes(document.status, document.has_settlement);
}

/** Two count lists name the same tiers with the same exact values. */
function sameCounts(a: readonly TierCount[], b: readonly TierCount[]): boolean {
  return a.length === b.length &&
    a.every((t, i) => t.rate_key === b[i].rate_key && t.num * b[i].den === b[i].num * t.den);
}

/**
 * **The charge-window pair invariant, checked (core#113):** in a pair holding
 * two or more charge windows, every time-formula line outside an extension
 * section stores the counts its formula meters from those windows.
 *
 * It holds **by construction**: {@link lineCounts} is the one author of a
 * line's counts and every order/invoice writer prices through
 * {@link priceDocument}. This exists for the writers that do not — a `scripts/`
 * repair, a direct Firestore write — and is called from api-cloudrun's
 * `assertValidForWrite`, so a divergent document is refused at the write.
 *
 * ⚠️ **Returns violations rather than throwing** — the write path turns one into
 * a 400, the audit script reports every row.
 *
 * ⚠️ **Single-window pairs are NOT checked**: a one-window line whose counts
 * differ from its window is legacy CRMS divergence the 2026-09-16 census left
 * alone on purpose, carried into `counts` by the ruling-8 backfill.
 */
export function chargeWindowPairViolations(
  items: readonly LineItem[],
  ctx: Pick<PriceDocumentContext, "document" | "charge_windows" | "formulas" | "holidays">,
): ChargeWindowPairViolation[] {
  if (keepsStoredLineDays(ctx.document)) return [];
  const extensions = invoiceExtensionSections(items);
  const out: ChargeWindowPairViolation[] = [];
  for (const item of items) {
    if (!isPriceableItem(item) || item.price.price_formula?.basis !== "time") continue;
    // An extension line bills the days its section ADDS, not its pair's total.
    if (extensionFor(item, extensions)) continue;
    const pair = pairOf(item, ctx.charge_windows);
    // A time line with no pair at all is `lineCounts`' refusal to make.
    if (!pair || pair.windows.length < 2) continue;
    const expected = meteredLineCounts(item, ctx) ?? [];
    const stored = item.price.counts ?? [];
    if (sameCounts(stored, expected)) continue;
    out.push({ item_uid: item.uid, path: item.path, divider_path: pair.divider_path, stored, expected });
  }
  return out;
}

function extensionFor(
  item: { uid: string; name?: string | null; path: readonly string[] },
  extensions: readonly PriceDocumentExtension[] | undefined,
): PriceDocumentExtension | undefined {
  if (!extensions?.length) return undefined;
  const match = extensions.filter((ext) =>
    ext.divider_path.length <= item.path.length &&
    ext.divider_path.every((segment, i) => item.path[i] === segment)
  );
  if (match.length === 0) return undefined;
  if (match.length > 1) {
    throw new PriceRefusalError(
      `Line ${lineRefusalLabel(item)} falls under ${match.length} extension sections; a line extends one window`,
      refusedAt(item, null),
    );
  }
  return match[0];
}

/** The line surface {@link priceStatedTotalLine} reads. */
export interface StatedTotalLine {
  uid: string;
  /** Names the line in a refusal ({@link lineRefusalLabel}); message only. */
  name?: string | null;
  /** The line's row identity, stated on a refusal's `line` when present. */
  path?: readonly string[];
  quantity: number;
  amount_cents: number | null;
  price: {
    price_formula: { basis: string; name: string };
    discount: DiscountType | null;
    taxes: readonly PriceModifierType[];
    /** The stated GROSS (ruling 39). Set, the net and the discount record are derived from it. */
    stated_cents?: number | null;
  };
}

/**
 * **The stated-total arm: a payable line's money is its stated amount.**
 *
 * Its input is the stated GROSS, `price.stated_cents` (one-document-model
 * ruling 39, D7), priced by THE stated pricer both sides share
 * (`statedLineSubtotals`, ruling 189): the net is `stated_cents −
 * discount.amount_cents`, the declared discount CENTS, so a rate is never
 * re-applied to a line — a part's cents are its slice of its source's.
 * `amount_cents` is ignored here and re-derived by the caller. A line stating
 * no gross is a RATE line on either basis (ruling 189; for a time line,
 * api-cloudrun#1608): it prices from its rates, never here.
 *
 * Then:
 *
 * - `subtotal_discounted_cents` = the net CFS pays;
 * - `taxes` re-amounted on the net from each tax's own rate and type
 *   (`computeItemTaxAmountCents`, the one tax-amount author) — `[]` on an exempt
 *   side;
 * - `total_cents` = net + Σ taxes.
 *
 * The twin of stage 4's fee arm: a declared amount stored as the line's money,
 * not re-derived from rates. Exported for the projectors that default a bill
 * or credit line from its purchase line before the writer prices the document.
 *
 * Basis-blind: a stated TIME line (a linked one the link paired to Xero's
 * money, or one an operator stated) prices through here too.
 *
 * @throws PriceRefusalError on a RATE line (no `price.stated_cents`): it prices
 * from its rates.
 */
export function priceStatedTotalLine(line: StatedTotalLine): LinePriceMoney {
  const stated = line.price.stated_cents ?? null;
  if (stated === null) {
    throw new PriceRefusalError(
      `Line ${lineRefusalLabel(line)} is a RATE line (no price.stated_cents): it prices from its rates`,
      line.path === undefined ? null : { path: line.path, field: "price.stated_cents" },
    );
  }
  // D7: the stated GROSS less its discount CENTS, by the one stated pricer. A
  // rate is never re-applied here: it became cents when the price was stated
  // (`applyDiscountTerms`), and a part's cents are its slice of its source's.
  let discount = line.price.discount === null ? null : { ...line.price.discount };
  const money = statedLineSubtotals({ quantity: line.quantity, price: { stated_cents: stated, discount } });
  const amount = money.subtotal_discounted_cents;
  const gross = stated;
  if (discount !== null) discount = { ...discount, amount_cents: gross - amount };
  const taxes = line.price.taxes.map((t) => ({
    uid: t.uid,
    name: t.name,
    rate: t.rate,
    type: t.type,
    amount_cents: computeItemTaxAmountCents(t, amount, line.quantity),
  }));
  let taxSum = 0;
  for (const t of taxes) taxSum += t.amount_cents;
  return {
    subtotal_cents: gross,
    subtotal_discounted_cents: amount,
    discount,
    taxes,
    total_cents: amount + taxSum,
  };
}

/**
 * **A payable line's declared price, with its stated-total money added** —
 * {@link priceStatedTotalLine}'s three money keys spread onto the declared
 * half, and its `taxes` re-amounted on the net. For a writer BUILDING a line
 * (a projector, a charge line, a credit line) so that the line parses before
 * the document is priced; the writer still runs `priceDocument` over the whole
 * document, which states the same money and the line's `taxes_base`.
 *
 * @throws PriceRefusalError as {@link priceStatedTotalLine} does.
 */
export function withStatedTotalMoney<P extends StatedTotalLine["price"]>(
  declared: P,
  line: Omit<StatedTotalLine, "price">,
): P & { taxes: PriceModifierType[]; subtotal_cents: number; subtotal_discounted_cents: number; total_cents: number } {
  const money = priceStatedTotalLine({ ...line, price: declared });
  return {
    ...declared,
    // The pricer's record: on a stated line its `amount_cents` is derived
    // (ruling 39); otherwise it is the declared one, copied.
    discount: money.discount as P["discount"],
    taxes: money.taxes,
    subtotal_cents: money.subtotal_cents,
    subtotal_discounted_cents: money.subtotal_discounted_cents,
    total_cents: money.total_cents,
  };
}

/**
 * **The one builder of a FLAT payable line's price** — the declared half
 * (`price_formula`, `rates`, the discount record, the tax modifiers, and
 * `counts`) plus the stated-total money
 * ({@link withStatedTotalMoney}). Every payable line builder calls it: the
 * purchase-line writer, the bill-line projector, a bill's charge line, a credit
 * line. A hand-spelled declared literal per builder is how a key gets dropped
 * from one of them (`ORDER_DECLARED_PRICE_KEYS`' docblock, api-cloudrun#984).
 *
 * The line's net is the returned `subtotal_discounted_cents`, which the caller
 * writes to the line's `amount_cents`.
 *
 * A FLAT STATED line only; a time line's price is built by `projectTimeLine`
 * (`@cfs/core/utils/purchase-documents`) and priced by the document pricer.
 * `rates` are the formula's, kept for the record when the source states them
 * (core#154): the stated gross is the line's money whatever they hold.
 *
 * **Its `counts` are the meter's one flat tier on every payable document**
 * ({@link FLAT_METER_COUNTS}, one-document-model ruling 108), the shape every AR
 * flat line stores. The one exception is a credit line naming a billing row,
 * which states only the time it takes back: `[]`, whole units of that row
 * (ruling 106), `counts: "row_units"`.
 */
export function flatPayablePrice(args: {
  uid: string;
  quantity: number;
  /**
   * The line's stated GROSS (ruling 39), its one money input: stored on the
   * price, and the net is derived from it less the discount's cents.
   */
  stated_cents: number;
  price_formula: PriceFormulaRef;
  discount: DiscountType | null;
  /** The purchase line's tax modifiers, re-amounted on the net — `[]` on the exempt side. */
  taxes?: readonly PriceModifierType[];
  /** The class's pre-exemption rates, carried as the source line states them. */
  taxes_base?: readonly TaxRefType[];
  /** `"row_units"` on a credit line naming a billing row (`[]`); otherwise the flat tier. */
  counts?: "flat" | "row_units";
  /**
   * The formula's rates, kept beside the stated gross (core#154) so a switch
   * back to the formula restores them. They price nothing here; default `[]`.
   */
  rates?: readonly RateSnapshot[];
}): FlatPayablePrice {
  const declared = {
    price_formula: { ...args.price_formula },
    rates: (args.rates ?? []).map((r) => ({ ...r })),
    discount: args.discount === null ? null : { ...args.discount },
    taxes: (args.taxes ?? []).map((t) => ({ ...t })),
    ...(args.taxes_base !== undefined ? { taxes_base: args.taxes_base.map((t) => ({ ...t })) } : {}),
    counts: args.counts === "row_units" ? [] : FLAT_METER_COUNTS.map((t) => ({ ...t })),
    stated_cents: args.stated_cents,
  };
  return withStatedTotalMoney(declared, { uid: args.uid, quantity: args.quantity, amount_cents: null }) as FlatPayablePrice;
}

/**
 * **A flat line's counts: the flat meter's one tier at `1/1`** (`meterUnits`'
 * `unit: "none"` arm, ruling 108). Keyed `"flat"`, the basis name and the key of
 * prod's one flat formula, which every stored AR flat line carries. A stated
 * payable flat line's `rates` price nothing (its gross does), so its tier's key
 * prices nothing; the shape is what the schemas read (`isFlatMeterCounts`,
 * `schemas/purchase.ts`).
 */
export const FLAT_METER_COUNTS: readonly TierCount[] = Object.freeze([
  Object.freeze({ rate_key: "flat", num: 1, den: 1 }),
]);

/** What {@link flatPayablePrice} returns: a flat payable line price, money stated. */
export interface FlatPayablePrice {
  price_formula: PriceFormulaRef;
  /** The formula's rates, kept for the record; the stated gross prices the line. */
  rates: RateSnapshot[];
  discount: DiscountType | null;
  /** The stated gross. */
  stated_cents: number;
  /** {@link FLAT_METER_COUNTS}, or `[]` on a credit of a billing row's units. */
  counts: TierCount[];
  taxes: PriceModifierType[];
  taxes_base?: TaxRefType[];
  subtotal_cents: number;
  subtotal_discounted_cents: number;
  total_cents: number;
}

/**
 * **A payable line's money**, read off the line's basis, its own money kind
 * (`lineKindOf`, ruling 189) and the document kind — never the document's
 * authorship (api-cloudrun#1608):
 *
 * | line | money |
 * |---|---|
 * | flat, stated | its stated gross less its discount cents ({@link priceStatedTotalLine}) |
 * | flat, rate | `rates × counts` (`priceLine`) |
 * | time, on a PURCHASE | zero: a time line commits nothing up front; its bills decide its cost |
 * | time, stated, on a bill or credit | its stated gross less its discount cents — a linked line the link paired to Xero's money, or an operator's stated total |
 * | time, rate, on a bill or credit | `rates × counts`, the order line's rule (`priceLine`), where `counts` are the line's own when it states them (the count-based remaining a writer seeds, 0b ruling 3) and otherwise metered from its pair's windows |
 *
 * The rate time arm writes the metered `counts` onto the line's price and its
 * net onto `amount_cents`, so the stored line states the money it carries. A
 * stated time line in an extension section is refused, as on AR
 * (`calculateItemTax`): an extension bills added days, not a total.
 */
function payableLineMoney(item: LineItem, ctx: PayablePriceDocumentContext, pricing: Tax[], extension: boolean): LinePriceMoney {
  const price = item.price;
  if (!price || price.price_formula?.basis !== "time") {
    // A flat line stating no gross is a RATE line (ruling 189, spec S4): its
    // `rates × counts` through the one line pricer, the AR flat line's shape
    // (ruling 108), its net written back as the line's `amount_cents`.
    if (price && lineKindOf({ price }) === "rate") {
      if ((price.rates ?? []).length === 0) {
        throw new PriceRefusalError(
          `Line ${lineRefusalLabel(item)} is flat and states neither its gross (price.stated_cents) nor its rates`,
          refusedAt(item, "price.stated_cents"),
        );
      }
      const money = priceLine(item, pricing, extension);
      item.amount_cents = money.subtotal_discounted_cents;
      return money;
    }
    return statedLineMoney(item);
  }
  if (DOCUMENT_KINDS[ctx.document.kind].initiates) {
    const discount = price.discount ? { ...price.discount, amount_cents: 0 } : null;
    return { subtotal_cents: 0, subtotal_discounted_cents: 0, discount, taxes: [], total_cents: 0 };
  }
  if (lineKindOf({ price }) === "stated") {
    if (extension) {
      throw new PriceRefusalError(
        `Line ${lineRefusalLabel(item)} states a total and sits in an extension section: an extension bills added days, not a total`,
        refusedAt(item, "price.stated_cents"),
      );
    }
    return statedLineMoney(item);
  }
  const stated = (price.counts ?? []) as TierCount[];
  let counts: TierCount[] | null = stated.length > 0 ? [...stated] : null;
  // An extension row bills the days its section ADDS, stated by the writer (ruling 89).
  if (counts === null && extension) {
    throw new PriceRefusalError(`Line ${lineRefusalLabel(item)} sits in an extension section and states no counts to extend by`, refusedAt(item, "price.counts"));
  }
  if (counts === null) {
    if (!ctx.time) {
      throw new PriceRefusalError(
        `Line ${lineRefusalLabel(item)} is priced by time and states no counts; the pricer was given no windows to meter`,
        refusedAt(item, "price.counts"),
      );
    }
    counts = meteredLineCounts(item, ctx.time);
    if (counts === null) {
      throw new PriceRefusalError(
        `Line ${lineRefusalLabel(item)} is on a time formula but under no destination pair with charge windows, so it has no time to bill. ` +
          "Give its pair charge dates",
        refusedAt(item, "price.counts"),
      );
    }
  }
  item.price = { ...price, counts } as LineItem["price"];
  const money = priceLine(item, pricing, extension);
  item.amount_cents = money.subtotal_discounted_cents;
  return money;
}

/**
 * A stated line's money, and its `amount_cents` re-derived onto the line when it
 * states a total: `amount_cents` is then an OUTPUT (ruling 39), written here as
 * the pushed time arm writes its net, so the stored line states the money it
 * carries.
 */
function statedLineMoney(item: LineItem): LinePriceMoney {
  const line = statedLineOf(item);
  const money = priceStatedTotalLine(line);
  item.amount_cents = money.subtotal_discounted_cents;
  return money;
}

/** A payable line as {@link priceStatedTotalLine} reads it — its own fields, picked. */
function statedLineOf(item: LineItem): StatedTotalLine {
  const price = item.price;
  if (!price?.price_formula) throw new PriceRefusalError(`Line ${lineRefusalLabel(item)} carries no price formula`, refusedAt(item, "price.price_formula"));
  const stated = (price as { stated_cents?: number | null }).stated_cents;
  return {
    uid: item.uid,
    name: item.name,
    path: item.path,
    quantity: item.quantity ?? 0,
    amount_cents: item.amount_cents ?? null,
    price: {
      price_formula: price.price_formula,
      discount: price.discount ?? null,
      taxes: price.taxes ?? [],
      stated_cents: stated ?? null,
    },
  };
}

/** The tax context a payable document prices under — the side's rule, no destinations. */
function payableTaxContext(ctx: PayablePriceDocumentContext): DocumentTaxContext {
  const { tax } = ctx;
  const { side } = DOCUMENT_KINDS[ctx.document.kind];
  return {
    destinations: [],
    origin: tax.origin,
    exempt: SIDE_CONTRACTS[side].tax === "exempt",
    catalog: tax.catalog,
    asOf: tax.asOf,
    side,
  };
}

function isPayableContext(
  ctx: PriceDocumentContext | PayablePriceDocumentContext,
): ctx is PayablePriceDocumentContext {
  return DOCUMENT_KINDS[ctx.document.kind].taxed_at === "store";
}

/** Split a stored price into its declared half (everything that is not money or `taxes_base`). */
function declaredHalf(price: PriceObject): Record<string, unknown> {
  const {
    subtotal_cents: _s,
    subtotal_discounted_cents: _sd,
    discount: _d,
    taxes: _t,
    total_cents: _tt,
    taxes_base: _tb,
    ...declared
  } = price as PriceObject & { taxes_base?: unknown };
  return declared;
}

/**
 * Price a document: taxes, line money, fee amounts and totals, in one pass.
 *
 * @throws Error on a settled or void invoice (D3); on a line whose type has no
 *   pricing rule; on a percent fee line whose quantity is not 1 (D6); on an
 *   extension line carrying a flat tax (D7); and when assembled money fails its
 *   identities. PriceRefusalError on a line whose counts cannot be derived
 *   ({@link lineCounts}).
 */
export function priceDocument<T extends LineItem>(items: readonly T[], ctx: PriceDocumentContext): PricedDocument<T>;
export function priceDocument<T extends PayableLine>(
  items: readonly T[],
  ctx: PayablePriceDocumentContext,
): PricedDocument<T>;
export function priceDocument<T extends LineItem | PayableLine>(
  input: readonly T[],
  ctx: PriceDocumentContext | PayablePriceDocumentContext,
): PricedDocument<T> {
  const payable = isPayableContext(ctx);
  if (!payable) assertRepriceable(ctx.document);
  // A payable line enters the shared stages as a line item: it carries the
  // `type`, `quantity`, `price` and tax-class keys they read, and its price the
  // same money keys once priced. The cast is on the way IN; the return is `T`.
  const items = input as readonly LineItem[];
  // The document's date-extension sections, read off its own dividers: never a
  // caller's input, so no writer can forget them and re-meter an extension row
  // with its formula's minimum (one-document-model 6e-0b2 F5; both sides).
  const extensions = invoiceExtensionSections(items);

  // Copies, so the stages below can write prices without touching the caller's items.
  const out: LineItem[] = items.map((item) =>
    item.price ? { ...item, price: { ...item.price, taxes: [...(item.price.taxes ?? [])] } } : { ...item }
  );

  // ── Stage 1: tax refs and taxes_base ──
  // Every document resolves the rate live at its own `asOf` — the rate windows
  // (`applied_from` / `applied_to`) are what date a document's tax, so an issued
  // invoice or a completed order needs no stored-version freeze (owner,
  // 2026-09-15, superseding #997 decision (a)).
  const warnings = assignLineTaxes(out, payable ? payableTaxContext(ctx) : ctx.tax);
  const pricing = pricingTaxesOf(ctx.tax.catalog);

  // ── Stages 2 + 3: per-line counts and money, assembled ──
  // Each line's `counts` are metered here from its pair's windows through its
  // own formula (ruling 8), and its `price_formula` snapshot is re-stamped from
  // the formula document — the formula is immutable once referenced, so this
  // only ever fills `name`/`basis` on a line a writer built from a uid.
  const carried = payable ? new Map() : carriedLines(out, ctx.document);
  for (const item of out) {
    if (!isPriceableItem(item)) continue;
    if (payable) {
      const money = pricingLine(
        item,
        () => payableLineMoney(item, ctx as PayablePriceDocumentContext, pricing, extensionFor(item, extensions) !== undefined),
      );
      const price = item.price;
      const taxesBase = (price as { taxes_base?: TaxRefType[] }).taxes_base;
      item.price = assembleLinePrice(
        declaredHalf(price),
        money,
        item,
        taxesBase === undefined ? undefined : { taxesBase },
      ) as PriceObject;
      refuseZeroPricedCharge(item);
      continue;
    }
    const extension = extensionFor(item, extensions);
    const formulaRef = item.price.price_formula == null ? null : priceFormulaRefOf(formulaOf(item, ctx.formulas));
    item.price = { ...item.price, price_formula: formulaRef, counts: lineCounts(item, { ...ctx, extensions }, carried) };
    const price = item.price;
    const money: LinePriceMoney = pricingLine(item, () => priceLine(item, pricing, extension !== undefined));
    // ⚠️ Stage 1 has ALREADY written `taxes_base` on every pre-tax line, so it is
    // always present here, as the deleted `materializeDocumentTax` also left it.
    // That widens the key set of a stored line that never carried it (measured
    // on 3 live prod invoices, api-cloudrun#997 step 3). A fee line's key is
    // untouched by stage 1, so presence there still reflects what was stored.
    const taxesBase = (price as { taxes_base?: TaxRefType[] }).taxes_base;
    item.price = assembleLinePrice(
      declaredHalf(price),
      money,
      item,
      taxesBase === undefined ? undefined : { taxesBase },
    ) as PriceObject;
    refuseZeroPricedCharge(item);
  }

  // ── Stage 4: percent fee lines store their costed amount ──
  // The basis is stage 5's own sum over the pre-tax lines just priced; a fee
  // line is not pre-tax, so its stale stored amount cannot feed its own basis.
  const basis = sumPricedLines(out);
  const feeBasisCents = basis.subtotal_discounted_cents + basis.taxes.reduce((sum, tax) => sum + tax.amount_cents, 0);
  for (const item of out) {
    if (!isTransactionFeeItem(item) || item.price.base_percent == null) continue;
    if (item.quantity !== 1) {
      // Xero's UnitAmount is amount ÷ quantity, so a percent fee at any other
      // quantity would push a different unit price than the one CFS stored.
      throw new PriceRefusalError(
        `Percent fee line ${lineRefusalLabel(item)} has quantity ${item.quantity}; a percent fee line is quantity 1`,
        refusedAt(item, "quantity"),
      );
    }
    const amountCents = calculateTransactionFeeAmountCents(item, feeBasisCents);
    item.price = {
      ...item.price,
      subtotal_cents: amountCents,
      subtotal_discounted_cents: amountCents,
      discount: null,
      taxes: [],
      total_cents: amountCents,
    };
  }

  // ── Stage 5: totals are a sum of what is stored ──
  return {
    items: out as T[],
    totals: sumPricedLines(out),
    replacement_total_cents: DOCUMENT_KINDS[ctx.document.kind].initiates
      ? calculateReplacementTotals(out, pricing).total_cents
      : null,
    warnings,
  };
}

// ── One entry point per document kind: the context has one author (core#164) ──
//
// `priceDocument` is the one money author, but its CONTEXT was assembled by hand
// at every call site — ten in the api, three in the manager — and the two sides
// agreed only because both were written to the same pattern. A drift between
// them is optimistic money on screen that the save does not store. Each entry
// point below reads off the document everything the document carries, takes
// from the caller only what it cannot (catalog, origin, formulas, holidays, a
// stored read, a clock), and calls `priceDocument` ONCE. They do no arithmetic.
//
// Items come first, as in `priceDocument(items, ctx)`, the function they wrap.

/**
 * One destination pair as the entry points read it: the tax rule's leaves
 * (`TaxDestination`), the as-of's `delivery_start`
 * (`TaxSourcingDestination`) and the pricer's `charge_windows`
 * ({@link ChargeWindowPair}). Structural, and every field optional, because the
 * manager prices a mid-edit document whose pairs are not yet valid.
 */
export interface PricingDocumentPair {
  /** The pair's identity — its destination divider's uid, the join key for both the tax rule and the windows. */
  uid?: string | null;
  /** Set on an invoice's pair: the order it is scoped to (ruling 109). */
  uid_source?: string;
  /** Level 1 of the tax rule. */
  jurisdiction?: JurisdictionType | null;
  delivery?: { uid?: string | null; address?: { city?: string; region?: string } | null } | null;
  dates?: {
    /** The as-of instant's source. */
    delivery_start?: string | null;
    /** `null` on a pair that bills no days. */
    charge_windows?: readonly { start: string; end: string }[] | null;
  } | null;
}

/** The pricer's windows from a document's pairs — a null pair skipped, a pair stating no windows billing none. */
function pairWindows(destinations: ReadonlyArray<PricingDocumentPair | null | undefined> | undefined): PairChargeWindows[] {
  // `?? null`, never `?? []`: core refuses an EMPTY array as a writer's mistake,
  // while null is a pair that bills no days (api-cloudrun#1154).
  return chargeWindowContext(
    (destinations ?? []).flatMap((d) =>
      d == null ? [] : [{ uid: d.uid, uid_source: d.uid_source, dates: { charge_windows: d.dates?.charge_windows ?? null } }]
    ),
  );
}

/** What {@link priceOrderDocument} reads off an order. */
export interface OrderPricingDocument {
  /** A `complete`/`canceled` order keeps the stored counts of the lines it carried. */
  status: OrderStatusType;
  /** The customer snapshot: level 2 of the tax rule, and half the exemption. */
  counterparty?: TaxOrganizationAxes | null;
  /** The document's own exemption — sticky with the customer's, never `??`. */
  tax_exempt?: boolean | null;
  destinations?: ReadonlyArray<PricingDocumentPair | null | undefined>;
}

/** What an order cannot supply about itself. */
export interface OrderPricingInputs extends AccountingContext {
  /** The WHOLE tax catalog — never a live-only filter; the as-of selects among versions. */
  catalog: TaxCatalog;
  /** `stores/{uid}.jurisdiction` of the order's store: asserted, never derived. */
  origin: JurisdictionType;
  /**
   * The order's rows as STORED before this write — `[]` on a create. Never the
   * edited items: those would mark every added line as carried (api-cloudrun#1341).
   */
  stored_items: readonly StoredDaysRow[];
  /**
   * The caller's clock, a UTC-Z instant — the as-of when no pair states a
   * delivery start. A resolution instant handed to the tax resolver and never
   * written, so not a stored business date (see {@link deriveOrderTaxAsOf}).
   */
  now: string;
}

/**
 * **Price an ORDER** — {@link priceDocument} under the context the order itself
 * carries: its status and stored rows, its pairs' windows, and its tax context
 * at its earliest delivery start (else `now`).
 */
export function priceOrderDocument<T extends LineItem>(
  items: readonly T[],
  order: OrderPricingDocument,
  inputs: OrderPricingInputs,
): PricedDocument<T> {
  return priceDocument(items, {
    document: { kind: "order", status: order.status, stored_items: inputs.stored_items },
    tax: buildDocumentTaxContext({
      organization: order.counterparty,
      documentExempt: order.tax_exempt,
      destinations: order.destinations,
      origin: inputs.origin,
      catalog: inputs.catalog,
      asOf: deriveOrderTaxAsOf(order.destinations, inputs.now),
    }),
    charge_windows: pairWindows(order.destinations),
    formulas: inputs.formulas,
    holidays: inputs.holidays,
  });
}

/** What {@link priceInvoiceDocument} reads off an invoice. */
export interface InvoicePricingDocument {
  status: InvoiceStatusType;
  /** The as-of fallback for an invoice with no dated pairs (`invoiceTaxAsOf`). */
  date: string;
  counterparty?: TaxOrganizationAxes | null;
  tax_exempt?: boolean | null;
  destinations?: ReadonlyArray<PricingDocumentPair | null | undefined>;
  /**
   * The settlement fold — whether the invoice is settled is read off it
   * ({@link invoiceHasSettlement}). Absent on an invoice being created, which
   * has no settlement.
   */
  totals?: InvoiceSettledTotals;
}

/** What an invoice cannot supply about itself. No clock: its as-of falls back to its own `date`. */
export interface InvoicePricingInputs extends AccountingContext {
  /** The WHOLE tax catalog. */
  catalog: TaxCatalog;
  /** The invoice's OWN store's jurisdiction, never the default store's. */
  origin: JurisdictionType;
}

/**
 * **Ask what a settled invoice's money WOULD be**, without re-pricing it.
 *
 * A settled or void invoice is never re-priced (D3), so {@link priceInvoiceDocument}
 * refuses it. A writer editing one still has to ask whether the edit MOVES money
 * — and refuse it if so — so the probe prices the invoice as though issued and
 * unsettled. Named rather than a boolean, so it cannot be set by accident; the
 * result is stored only where it agrees with the money already stored.
 */
export interface InvoicePricingProbe {
  probe: "settled";
}

/**
 * **Price an INVOICE** — {@link priceDocument} under the context the invoice
 * itself carries: its status and settlement, its own pairs' windows, and its tax
 * context at its own rental start ({@link buildInvoiceTaxContext}). Past draft
 * the lines keep the rate versions they carry.
 *
 * @throws Error on a settled or void invoice, unless `probe` is given.
 */
export function priceInvoiceDocument<T extends LineItem>(
  items: readonly T[],
  invoice: InvoicePricingDocument,
  inputs: InvoicePricingInputs,
  probe?: InvoicePricingProbe,
): PricedDocument<T> {
  return priceDocument(items, {
    document: probe
      ? { kind: "invoice", status: "issued", has_settlement: false }
      : {
        kind: "invoice",
        status: invoice.status,
        has_settlement: invoice.totals !== undefined && invoiceHasSettlement({ totals: invoice.totals }),
      },
    tax: buildInvoiceTaxContext(invoice, inputs.catalog, inputs.origin),
    charge_windows: pairWindows(invoice.destinations),
    formulas: inputs.formulas,
    holidays: inputs.holidays,
  });
}

/**
 * What {@link pricePayableDocument} reads off a payable document.
 *
 * A purchase names no pairs: it initiates, so its time lines commit nothing
 * until its bills meter them. A bill or credit's pairs are the windows a pushed
 * time line meters — the document's own, or the scope a writer is building.
 */
export type PayablePricingDocument =
  | {
    document: Extract<PayableDocumentKind, { kind: "purchase" }>;
    /** The document's own date: the as-of. */
    date: string;
  }
  | {
    document: Exclude<PayableDocumentKind, { kind: "purchase" }>;
    /** The document's own date: the as-of. */
    date: string;
    destinations: readonly ChargeWindowPair[];
  };

/**
 * What a payable document cannot supply about itself. Formulas and holidays are
 * required for every kind, so a caller never prices a bill with nothing to meter
 * its time with (manager#828).
 */
export interface PayablePricingInputs extends AccountingContext {
  /** The WHOLE tax catalog. */
  catalog: TaxCatalog;
  /** The store's jurisdiction, where an exempt line's `taxes_base` resolves. Not a bill's `origin`, which says who authored it and prices nothing. */
  origin: JurisdictionType;
}

/**
 * **Price a PURCHASE, BILL or CREDIT** — {@link priceDocument}'s payable arm,
 * exempt at the store's origin as of the document's date; a bill or credit also
 * meters its time lines from its pairs' windows.
 */
export function pricePayableDocument<T extends PayableLine>(
  rows: readonly T[],
  doc: PayablePricingDocument,
  inputs: PayablePricingInputs,
): PricedDocument<T> {
  const tax = { origin: inputs.origin, catalog: inputs.catalog, asOf: doc.date };
  if (!("destinations" in doc)) return priceDocument(rows, { document: doc.document, tax });
  return priceDocument(rows, {
    document: doc.document,
    tax,
    time: { formulas: inputs.formulas, holidays: inputs.holidays, charge_windows: chargeWindowContext(doc.destinations) },
  });
}

// ── A credit of a billing row: one first-come function, both sides (F14 item 6) ──

/** A billing row as a credit part reads its money, on either side. */
export interface BillingRowMoneyLike {
  type?: LineItem["type"];
  quantity: number;
  /** A part row's first source unit (ruling 174). */
  units_from?: number | null;
  /** A payable row's stored net. */
  amount_cents?: number | null;
  price: {
    price_formula?: { basis: string } | null;
    rates?: readonly RateSnapshot[];
    counts?: readonly TierCount[];
    discount: (FormulaDiscount & { amount_cents?: number }) | null;
    stated_cents?: number | null;
    /** A receivable row's stored gross and net. */
    subtotal_cents?: number;
    subtotal_discounted_cents?: number;
  };
}

/**
 * **The money of units `(before, after]` of a billing row** — ONE door on both
 * sides, decided by what the row's money IS, never by side (one-document-model
 * ruling 178; it replaced the per-side `BILLING_ROW_PART`):
 *
 * - **a RATE row** (rates, no stated total; `lineKindOf`): the one line-money
 *   function, `formula(after) − formula(before)`, the gross and the discount each
 *   a difference of cumulative values. Its stored money is itself the formula at
 *   its quantity, so slicing that total would round twice; the formula rounds
 *   once. A payable TIME row stating no gross is a rate row, and moved from a
 *   slice of its stored net to this (±1¢ on a part).
 * - **a STATED row** (`price.stated_cents`): its stated gross and declared
 *   discount cents sliced (`sliceStoredMoney`). There is no formula to re-run,
 *   so the stated gross is the truth. A stated TIME row is one, whichever
 *   document authored it (api-cloudrun#1608): its stated total governs its
 *   rates (`statedOf`). Prod, 2026-11-23: all 534 payable
 *   rows are flat and stated, so ruling 178 moved no stored money.
 * - **neither** (a frozen CRMS row, a credit row): its stored gross and net.
 *
 * Every arm slices CUMULATIVE values, so the parts along any path from 0 to the
 * row's quantity sum exactly to it on every figure.
 */
export function billingRowPart(row: BillingRowMoneyLike, before: number, after: number): MoneySlice {
  // A fold's credit row may carry no price at all (it moves no money of its own).
  const price: Partial<BillingRowMoneyLike["price"]> = row.price ?? {};
  const rates = price.rates ?? [];
  if (rates.length > 0 && (price.stated_cents ?? null) === null) {
    // A part row's units are its source's, offset by its own `units_from`.
    const line: LineMoneyLike = {
      ...(row.type !== undefined ? { type: row.type } : {}),
      quantity: row.quantity,
      units_from: row.units_from ?? null,
      price: { rates, counts: price.counts ?? [], discount: price.discount ?? null, stated_cents: null },
    };
    const net = lineUnitsCents(line, before, after);
    const discount = lineDiscountAtCents(line, after) - lineDiscountAtCents(line, before);
    return { gross_cents: net + discount, discount_cents: discount, net_cents: net };
  }
  // A STATED row: its gross is `stated_cents` and its discount the declared
  // cents (D7, `priceStatedTotalLine`), so nothing re-derives either.
  const stated = price.stated_cents ?? null;
  if (stated !== null) {
    return sliceStoredMoney({ quantity: row.quantity, gross_cents: stated, discount_cents: price.discount?.amount_cents ?? 0 }, before, after);
  }
  // Neither (a frozen CRMS row, a credit row): its stored gross and net.
  const net = price.subtotal_discounted_cents ?? row.amount_cents ?? 0;
  const gross = price.subtotal_cents ?? net;
  return sliceStoredMoney({ quantity: row.quantity, gross_cents: gross, discount_cents: gross - net }, before, after);
}

/** A part's money as a stored credit line states it (one-document-model D7). */
export interface PartMoney {
  /** The net: `stated_cents − discount.amount_cents`. */
  amount_cents: number;
  /** The part's gross: its slice of the source's gross. */
  stated_cents: number;
  /** The source's discount TERMS, with the part's slice of its discount cents; `null` when it has none. */
  discount: DiscountType | null;
}

// ── A part of an initiator line, both sides (ruling 189, spec S2 / C4 / C5) ──

/** A source line a part is cut from: either side's, rate or stated. */
export type PartSourceLike = BillingRowMoneyLike & { price: { discount: DiscountType | null } };

/**
 * **Units `(from, to]` of a source line, as a part stores them** (D7), on both
 * sides: the part's gross and discount cents through the one part door
 * ({@link billingRowPart}), its net their difference, and the source's discount
 * TERMS carrying the part's cents. A part never re-applies a rate, so the parts
 * of a line sum to it exactly on every figure.
 */
export function partOf(line: PartSourceLike, from: number, to: number): PartMoney {
  const slice = billingRowPart(line, from, to);
  const terms = line.price.discount;
  return {
    amount_cents: slice.net_cents,
    stated_cents: slice.gross_cents,
    discount: terms === null ? null : { ...terms, amount_cents: slice.discount_cents },
  };
}

/**
 * **Is a stored row's money exactly `part`?** — the one untouched-part
 * predicate, both sides: the row's own gross and discount cents (read through
 * {@link billingRowPart} over its whole quantity, so a rate row and a stated row
 * answer alike) equal the part's. The net follows from the two.
 */
export function isExactPart(row: PartSourceLike, part: PartMoney): boolean {
  const own = billingRowPart(row, 0, row.quantity);
  return own.gross_cents === part.stated_cents && own.discount_cents === (part.discount?.amount_cents ?? 0);
}

/** A row a part is written onto: a billing row of either side. */
type PartRow = PartSourceLike & { units_from?: number | null; amount_cents?: number | null };

/**
 * A row at `quantity` units carrying `part` as a STATED part (D7): its gross,
 * its discount cents, `units_from` when given, and — on a payable row, which
 * stores it — its net as `amount_cents`.
 */
export function withPart<R extends PartRow>(row: R, quantity: number, part: PartMoney, from: number | null): R {
  return {
    ...row,
    quantity,
    ...("amount_cents" in row ? { amount_cents: part.amount_cents } : {}),
    ...(from !== null ? { units_from: from } : {}),
    price: { ...row.price, stated_cents: part.stated_cents, discount: part.discount },
  };
}

/**
 * A stated part turned into a RATE part of a source that is now a rate line:
 * the gross is cleared to `null` (ruling 204: never dropped), the terms stay
 * without cents (the pricer derives them at `units_from`, ruling 174), and the
 * money is the pricer's to restate.
 */
function asRatePart<R extends PartRow>(row: R): R {
  if (lineKindOf(row) === "rate") return row;
  const terms = row.price.discount;
  return {
    ...row,
    price: {
      ...row.price,
      stated_cents: null,
      discount: terms == null ? null : { rate: terms.rate, type: terms.type, amount_cents: 0 },
    },
  };
}

const termsKey = (d: FormulaDiscount | null | undefined) => (d == null ? null : `${d.type}:${d.rate}`);

/**
 * **The merge rule applied to a PART, both sides** (D7; spec S2, C4): the
 * engine cannot do it, because a part never equals the whole-line projection and
 * its discount cents are derived. Per row, against `was` (the stored row), `prev`
 * and `next` (the initiator line it bills, before and after the edit):
 *
 * - `was` exactly its slice of `prev` — money AND discount terms — is untouched,
 *   so it becomes its slice of `next` at the same units: re-sliced when `next` is
 *   stated, a rate part when `next` is a rate line (the pricer prices it at
 *   `units_from`).
 * - Anything else is the operator's and stays, except that terms the merge moved
 *   onto a STATED row whose money is its own are applied to that row's own gross,
 *   the one rate event (`applyDiscountTerms`). A rate row needs nothing: the
 *   pricer applies its terms.
 *
 * `units_from` absent reads as 0: a whole line, as every row stored before D7.
 */
export function followStatedPart<R extends PartRow>(row: R, was: R, prev: PartSourceLike, next: PartSourceLike): R {
  const from = was.units_from ?? 0;
  const sameTerms = termsKey(was.price.discount) === termsKey(prev.price.discount);
  if (!sameTerms || !isExactPart(was, partOf(prev, from, from + was.quantity))) {
    const terms = row.price.discount;
    if (termsKey(terms) === termsKey(was.price.discount) || lineKindOf(was) === "rate") return row;
    const gross = billingRowPart(was, 0, was.quantity).gross_cents;
    const applied = applyDiscountTerms(gross, row.quantity, terms === null ? null : { rate: terms.rate, type: terms.type });
    return withPart(row, row.quantity, { ...applied, stated_cents: gross }, null);
  }
  if (lineKindOf(next) === "rate") return asRatePart(row);
  const part = partOf(next, from, from + row.quantity);
  if (lineKindOf(row) === "stated" && isExactPart(row, part) && termsKey(row.price.discount) === termsKey(next.price.discount)) {
    return row;
  }
  return withPart(row, row.quantity, part, from);
}

/**
 * {@link followStatedPart} over a synced block, both sides. `keyOf` names the
 * initiator line a row bills (`null` outside one), and `prevLines` / `nextLines`
 * hold the initiator's lines by that key. A row with no stored twin (`scoped`, by
 * path), or whose line is absent from either revision, is left as the merge made
 * it, as is every row `skip` names (a payable time row, priced by its counts).
 */
export function followStatedParts<R extends PartRow & { path: readonly string[] }>(args: {
  synced: readonly R[];
  scoped: readonly R[];
  keyOf: (row: R) => string | null;
  prevLines: ReadonlyMap<string, PartSourceLike>;
  nextLines: ReadonlyMap<string, PartSourceLike>;
  isLine: (row: R) => boolean;
  skip?: (row: R) => boolean;
}): R[] {
  const held = new Map(args.scoped.filter(args.isLine).map((r) => [r.path.join("/"), r]));
  return args.synced.map((row) => {
    if (!args.isLine(row) || args.skip?.(row)) return row;
    const key = args.keyOf(row);
    const was = held.get(row.path.join("/"));
    const p = key === null ? undefined : args.prevLines.get(key);
    const n = key === null ? undefined : args.nextLines.get(key);
    if (!was || !p || !n) return row;
    return followStatedPart(row, was, p, n);
  });
}

/**
 * **A billing row at a new `quantity` with its money to match** — the
 * substitution offset's `requantify` (D2), both sides (spec C4). A RATE row is
 * quantity alone: the pricer derives its money. A STATED row still exactly its
 * slice of `source` (the initiator line) becomes its slice at the new count; one
 * whose own money is its own and lost units (`scaleFrom`, a spent entry) has its
 * stored money rescaled over the new count; anything else keeps its money.
 */
export function requantifyPart<R extends PartRow>(
  row: R,
  quantity: number,
  source: PartSourceLike | undefined,
  scaleFrom?: number,
): R {
  if (lineKindOf(row) === "rate") return { ...row, quantity };
  if (source !== undefined && source.quantity > 0) {
    const from = row.units_from ?? 0;
    if (isExactPart(row, partOf(source, from, from + row.quantity))) {
      return withPart(row, quantity, partOf(source, from, from + quantity), from);
    }
  }
  if (scaleFrom !== undefined && scaleFrom > 0 && scaleFrom !== quantity) {
    // A pseudo-source: the row's own stored money over the count it had, rescaled.
    return withPart(row, quantity, partOf({ ...row, quantity: scaleFrom }, 0, quantity), row.units_from ?? null);
  }
  return { ...row, quantity };
}

/**
 * **A freshly projected row as units `(from, from + quantity]` of its source**, on
 * both sides: what a resynced line bills when other documents bill the rest. A RATE
 * row states where its units start and the pricer does the rest; a STATED one
 * carries its slice. So the parts of a line sum to it exactly.
 */
export function asPartOfSource<R extends PartRow>(row: R, source: PartSourceLike, from: number, quantity: number): R {
  const placed = { ...row, units_from: from > 0 ? from : null };
  return lineKindOf(source) === "rate" ? { ...placed, quantity } : withPart(placed, quantity, partOf(source, from, from + quantity), null);
}

/**
 * **A substitute whose product the initiator now carries, at that line's units**
 * (core#139): it billed none of its own, only units standing in for another line,
 * so its own part is the initiator's from here on. A RATE row keeps its rate and
 * takes the quantity. A STATED row takes the line's stated money with the
 * quantity, because the two are one value; over a rate line it has no money to
 * take, and keeps its own per-unit money over `heldUnits`, the count it stored.
 */
export function adoptSourceUnits<R extends PartRow>(row: R, source: PartSourceLike, heldUnits: number): R {
  if (lineKindOf(row) === "rate") return { ...row, quantity: source.quantity };
  if (lineKindOf(source) === "stated") return withPart(row, source.quantity, partOf(source, 0, source.quantity), null);
  return withPart(row, source.quantity, partOf({ ...row, quantity: heldUnits }, 0, source.quantity), null);
}

/**
 * One credit line's money (one-document-model 6e-0b1 D4, D7): by default the
 * slice of what is credited; a supplier's MEMO overrides it as the credit line's
 * own `price.stated_cents` with `discount: null` (a memo is net).
 */
export interface CreditMoney extends PartMoney {
  /** The first unit of the billing row the credit covers; `null` on a memo or a pool credit, which is no slice. */
  units_from: number | null;
}

/**
 * **What a credit of `n` units of one billing row is worth, on both sides**
 * (ruling 34 F14 item 6; one-document-model 6d, D4): units `(c, c + n]` of the
 * row, `c` the units live credits already took (`credited.quantity`), priced
 * FIRST-COME through the one part door ({@link billingRowPart}), so
 * crediting a row in parts sums to exactly its money — $100.00 over 3 units
 * credited one at a time is 3333 + 3334 + 3333, never 9999. The credit
 * INHERITS the row's discount terms, its record over the same units.
 *
 * - `memo_cents` (payable only: a supplier states what it credits): it
 *   governs, refused above what is left of the row's money, and is stored as the
 *   credit line's `price.stated_cents`.
 * - The first-come share is capped at what is left of the row's money
 *   (`credited.amount_cents` taken), so a row part-credited by a memo cannot be
 *   over-credited.
 *
 * Pre-tax only: an AR credit's taxes are priced on the part by
 * {@link priceCreditNote}.
 *
 * @throws {RangeError} when `n` is outside `1..units left`, or a memo exceeds
 *   the money left or is stated on a receivable row
 */
export function billingRowCreditMoney(args: {
  side: Side;
  row: BillingRowMoneyLike;
  credited: { quantity: number; amount_cents: number };
  n: number;
  memo_cents?: number;
}): CreditMoney {
  const { side, row, credited, n, memo_cents } = args;
  const left = row.quantity - credited.quantity;
  if (!Number.isInteger(n) || n < 1 || n > left) {
    throw new RangeError(`crediting ${n} exceeds the ${Math.max(0, left)} left on the billing row`);
  }
  const whole = billingRowPart(row, 0, row.quantity).net_cents;
  const room = Math.max(0, whole - credited.amount_cents);
  if (memo_cents !== undefined) {
    if (!SIDE_CONTRACTS[side].credit_states_amount) {
      throw new RangeError(`a credit of a ${side} row is priced from the row; it states no amount`);
    }
    if (memo_cents > room) throw new RangeError(`a credit of ${memo_cents} cents exceeds the ${room} cents left on the billing row`);
    return { amount_cents: memo_cents, discount: null, stated_cents: memo_cents, units_from: null };
  }
  const from = credited.quantity;
  const slice = billingRowPart(row, from, from + n);
  // A row part-credited by a memo may have less left than the slice: what is left, as a net figure.
  if (slice.net_cents > room) return { amount_cents: room, discount: null, stated_cents: room, units_from: null };
  const terms = row.price.discount;
  return {
    amount_cents: slice.net_cents,
    stated_cents: slice.gross_cents,
    discount: terms === null ? null : { rate: terms.rate, type: terms.type, amount_cents: slice.discount_cents },
    units_from: from,
  };
}

/** A billing row a TIME credit is priced from, on either side ({@link timeCreditRowOf}). */
export interface TimeCreditSourceRow extends MeterableLine {
  type?: LineItem["type"];
  quantity: number;
  units_from?: number | null;
  price: {
    price_formula: { uid: string; basis: string; name?: string } | null;
    rates: readonly RateSnapshot[];
    counts: readonly TierCount[];
    /** The row's discount terms, with its stored cents when it states them (D7). */
    discount: (FormulaDiscount & { amount_cents?: number }) | null;
    stated_cents?: number | null;
    /** The row's stored gross and net: a counts-less row's money is these. */
    subtotal_cents?: number;
    subtotal_discounted_cents?: number;
  };
}

/** What meters a counts-less billing row: its document's pairs, and the pricing inputs. */
export interface TimeCreditMeter {
  /** The billing document's destination pairs, whose windows the row hangs under. */
  destinations: readonly ChargeWindowPair[];
  formulas: PricingFormulas;
  holidays: readonly string[];
}

/**
 * **A billing row as {@link timeCreditMoney} reads it** — side-blind, so the AR
 * credit note ({@link priceCreditNote}), the payable supplier credit and the
 * manager's preview price one time credit the same way (api-cloudrun#1607).
 *
 * | row | what it becomes |
 * |---|---|
 * | states `counts`, no stated total | itself: a RATE row, priced `rates × counts` |
 * | states a total (`price.stated_cents`) | a STATED row over that gross and its discount cents |
 * | states NO counts (a LINKED bill row) | a STATED row over its stored gross and net, its billed time METERED from its pair's windows |
 *
 * The third arm is what the billing fold reads such a row as (`meterWindows`), and
 * so what the over-billing offer was computed against: its money is Xero's, never
 * a re-price of `rates × counts`, so a credit takes a SHARE of it.
 *
 * ⚠️ A stated row's discount cents are its stored ones (D7). A row that carries
 * terms with no cents states its discount as `subtotal − subtotal_discounted`.
 *
 * @throws PriceRefusalError on a row not priced by time (it never read its time,
 *   so there is none to take back), a counts-less row with no `meter`, no pair
 *   with windows over it, or no stored gross.
 */
export function timeCreditRowOf(row: TimeCreditSourceRow, meter?: TimeCreditMeter): TimeCreditRowLike {
  const price = row.price;
  if (price.price_formula?.basis !== "time") {
    throw new PriceRefusalError(
      `Line ${lineRefusalLabel(row)} is priced "${price.price_formula?.name ?? "from the document"}", which never read its time — there is no time of it to credit`,
      refusedAt(row, "price.price_formula"),
    );
  }
  const head = {
    ...(row.type !== undefined ? { type: row.type } : {}),
    quantity: row.quantity,
    units_from: row.units_from ?? null,
  };
  const discountCents = (terms: FormulaDiscount & { amount_cents?: number }) =>
    terms.amount_cents ?? (price.subtotal_cents ?? 0) - (price.subtotal_discounted_cents ?? 0);
  const discount = price.discount === null ? null : { rate: price.discount.rate, type: price.discount.type, amount_cents: discountCents(price.discount) };
  if (price.counts.length > 0) {
    const stated = price.stated_cents ?? null;
    return { ...head, price: { rates: price.rates, counts: price.counts, discount, stated_cents: stated } };
  }
  if (meter === undefined) {
    throw new PriceRefusalError(`Line ${lineRefusalLabel(row)} states no billed time, and no windows were given to meter it`, refusedAt(row, "price.counts"));
  }
  const counts = meteredLineCounts(row, { charge_windows: statedChargeWindows(meter.destinations), formulas: meter.formulas, holidays: meter.holidays });
  if (counts === null || counts.length === 0) {
    throw new PriceRefusalError(`Line ${lineRefusalLabel(row)} states no billed time and its pair has no window to meter`, refusedAt(row, "price.counts"));
  }
  const gross = price.stated_cents ?? price.subtotal_cents;
  if (gross === undefined) {
    throw new PriceRefusalError(`Line ${lineRefusalLabel(row)} states no billed time and no stored gross to take a share of`, refusedAt(row, "price.counts"));
  }
  // Its stored money governs: the discount is what the stored net leaves of the gross.
  const stored = price.discount === null || price.subtotal_discounted_cents === undefined
    ? discount
    : { rate: price.discount.rate, type: price.discount.type, amount_cents: gross - price.subtotal_discounted_cents };
  return { ...head, price: { rates: price.rates, counts, discount: stored, stated_cents: gross } };
}

/** The invoice-line surface a credit is priced from (api-cloudrun#997 D4). */
export interface CreditSourceLine {
  uid: string;
  /** Names the line in a refusal ({@link lineRefusalLabel}); message only. */
  name?: string | null;
  /** The line's path on the invoice — what places it in a date-extension section. */
  path: readonly string[];
  type: LineItem["type"];
  quantity: number;
  price: {
    price_formula: PriceFormulaRef | null;
    rates: readonly RateSnapshot[];
    counts: readonly TierCount[];
    /** The row's discount terms, with its stored cents (D7), which a STATED row's time credit slices. */
    discount: { rate: number; type: "percent" | "flat"; amount_cents?: number } | null;
    taxes: readonly { uid: string }[];
    /** A stated row's gross total; the receivable part door slices it. */
    stated_cents?: number | null;
    /** The row's stored gross and net, which a stated row's part slices. */
    subtotal_cents?: number;
    subtotal_discounted_cents?: number;
  };
}

/** One invoice line to credit, and how many of it. */
export interface CreditSelectionLine<L extends CreditSourceLine = CreditSourceLine> {
  line: L;
  quantity: number;
  /**
   * What live credits already took of this row (`rowCreditedBefore`): whole units
   * (a time credit takes none, R3), money, and the row's total time taken back. A
   * whole-unit credit prices units `(c, c + quantity]` FIRST-COME
   * ({@link billingRowCreditMoney}); a time credit is priced net of `counts`.
   */
  credited: RowCredited;
  /**
   * Credit TIME rather than whole units: a charge window the order SHORTENED
   * after this line was billed (api-cloudrun#1028 phase 1c) — the magnitude of
   * the over-billing offer's `extension_counts` (`buildOverbillingCredits`).
   *
   * 🔴 **A difference of METERED counts, never a count of calendar days.** Both
   * sides were metered through the line's formula with its minimum (Five-day
   * week floors EACH window at five), so a window that shrank from 7 calendar
   * days to 6 credits nothing at all. The credit takes these counts back from the
   * row's billed counts and is priced as the difference (`timeCreditMoney`) —
   * pricing it as an ordinary line of N days would floor to a week and credit
   * more than was billed.
   *
   * ⚠️ Refused on a flat-formula line: it never read its time, so there is no
   * time of it to give back.
   */
  credited_counts?: readonly TierCount[];
}

/** The stored price of one credit-note line: the invoice line's declared half plus money. */
export interface CreditLinePrice extends LinePriceMoney {
  price_formula: PriceFormulaRef | null;
  rates: RateSnapshot[];
  counts: TierCount[];
  /**
   * Stated with its empty value (ruling 204): a credit is a part of a billing
   * row, priced from that row's money, never a percent-of-total fee and never a
   * stated gross of its own — exactly what the pre-204 writer stored ABSENT and
   * the window backfilled to `null`.
   */
  base_percent: null;
  stated_cents: null;
}

/** What {@link priceCreditNote} returns. */
export interface PricedCreditNote {
  /** One price per selection entry, in selection order. */
  prices: CreditLinePrice[];
  /**
   * Per selection entry, the first unit of its billing row the credit covers
   * (`billingRowCreditMoney`'s `units_from`, one-document-model ruling 174), the
   * value the payable credit writer stores on its line; `null` on a time credit,
   * which credits time rather than units.
   */
  units_from: (number | null)[];
  /** A credit note's totals: a sum of `prices`. A credit note has no fee rows. */
  totals: Omit<DocumentTotalsCore, "transaction_fees">;
}

/**
 * **Price a credit note from the invoice lines it credits** (api-cloudrun#997 D4).
 * The server stores this result, and the manager renders it as a preview.
 *
 * - **A whole-unit credit is a PART of its invoice row** (ruling 34 F14 item
 *   6, ruling 39): units `(c, c + n]` priced first-come through
 *   {@link billingRowCreditMoney}, so two partial credits of a row sum to the
 *   whole row, to the cent. Its `counts` are `[]` (ruling 106: a units credit
 *   of a named row states no time of its own). Its taxes are each tax of the
 *   row priced on the part's net.
 * - **A time credit** ({@link CreditSelectionLine.credited_counts}) is a
 *   DIFFERENCE of the row's cumulative money ({@link timeCreditRowOf} →
 *   `timeCreditMoney`), net of the time live credits already took back, so
 *   successive credits telescope onto the row (cfs-money D7, overbilling plan
 *   Phase 2b). It never re-prices the part at its own counts, which re-applies
 *   the discount rate to the part's gross and drifts 1¢. A STATED row is credited
 *   a share of its stated gross and discount cents. Stored as a part (`stated_cents:
 *   null`), its counts the time taken back, taxed on its net; a flat (per-unit) tax
 *   is refused, since it takes no units. A row stating no counts is refused.
 * - **Stage 1 is deliberately skipped.** The line keeps the tax refs STORED on
 *   the invoice line, so a credit is taxed at the rate that was charged.
 * - **No D3 refusal.** Credit is raised on settled invoices as a matter of
 *   course; crediting prices a NEW document and moves no invoice money.
 * - **Totals are stage 5's sum** ({@link sumPricedLines}).
 *
 * Whole-count rate rows price exactly as before; a row with a fractional count
 * or a percent discount moves by up to 1¢ per part against the per-line price
 * it replaced, which ruling 39 overruled (a credit is a part, not a re-charge).
 * A time credit moves the same way (Phase 2b).
 *
 * @throws Error on a line that is not a pre-tax line (a divider or a fee has no
 *   credit), on a quantity that is not a positive integer, and when assembled
 *   money fails its identities.
 */
export function priceCreditNote(
  selection: readonly CreditSelectionLine[],
  taxes: Tax[],
  extensions: readonly PriceDocumentExtension[],
): PricedCreditNote {
  const prices: CreditLinePrice[] = [];
  const unitsFrom: (number | null)[] = [];
  const priced: LineItem[] = [];
  for (const { line, quantity, credited, credited_counts } of selection) {
    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new PriceRefusalError(`Credit quantity for line ${lineRefusalLabel(line)} must be a positive integer, got ${quantity}`, refusedAt(line, "quantity"));
    }
    // A line in an extension section is credited as it was billed: at its own
    // stated added days, minimum skipped.
    const extension = extensionFor({ uid: line.uid, name: line.name, path: line.path }, extensions);
    const source = {
      uid: line.uid,
      path: [line.uid],
      name: "",
      type: line.type,
      quantity,
      price: {
        price_formula: line.price.price_formula,
        rates: [...line.price.rates],
        counts: [...line.price.counts],
        discount: line.price.discount,
        taxes: [...line.price.taxes],
      },
    } as LineItem;
    if (!isPreTaxItem(source)) {
      throw new PriceRefusalError(
        `Line ${lineRefusalLabel(line)} has type "${line.type}", which cannot be credited — only a pre-tax line has a credit`,
        refusedAt(line, "type"),
      );
    }
    // The row's taxes, each priced on the part's net. A time credit takes no
    // units, so a flat (per-unit) tax has nothing to price it on.
    const partTaxes = (net: number, time: boolean): PriceModifier[] =>
      line.price.taxes.map((ref) => {
        const taxDoc = taxes.find((t) => t.uid === ref.uid);
        if (!taxDoc) throw new PriceRefusalError(`Unknown tax uid: ${ref.uid}`);
        if (taxDoc.type === "flat" && (extension !== undefined || time)) {
          throw new PriceRefusalError(
            `${time ? "A time credit" : "An extension line"} cannot carry the flat tax "${taxDoc.name}"`,
            refusedAt(line, null),
          );
        }
        return { uid: taxDoc.uid, name: taxDoc.name, rate: taxDoc.rate, type: taxDoc.type, amount_cents: computeItemTaxAmountCents(taxDoc, net, quantity) };
      });
    // A part of the row, stored as the unit arm stores one: its gross, its slice
    // of the row's discount cents, its net, `stated_cents: null` (ruling 204).
    const storePart = (
      counts: TierCount[],
      part: { gross_cents: number; net_cents: number; discount: DiscountType | null },
      lineTaxes: PriceModifier[],
    ) => {
      const partItem = { ...source, price: { ...source.price, counts } } as LineItem;
      const price = assembleLinePrice(
        { price_formula: line.price.price_formula, rates: [...line.price.rates], counts },
        {
          subtotal_cents: part.gross_cents,
          subtotal_discounted_cents: part.net_cents,
          discount: part.discount,
          taxes: lineTaxes,
          total_cents: part.net_cents + lineTaxes.reduce((sum, t) => sum + t.amount_cents, 0),
        },
        partItem,
      ) as Omit<CreditLinePrice, "base_percent" | "stated_cents">;
      prices.push({ ...price, base_percent: null, stated_cents: null });
      priced.push({ ...partItem, price } as LineItem);
    };
    if (credited_counts === undefined) {
      // A whole-unit credit: a first-come part of the row, taxed on its net.
      const part = billingRowCreditMoney({ side: "receivable", row: line, credited, n: quantity });
      storePart([], { gross_cents: part.stated_cents, net_cents: part.amount_cents, discount: part.discount }, partTaxes(part.amount_cents, false));
      unitsFrom.push(part.units_from);
      continue;
    }
    // A TIME credit: a DIFFERENCE of the row's cumulative money, net of the time
    // live credits already took back of it (`timeCreditMoney`, cfs-money D7). It
    // never re-prices the part at its own counts, which re-applies the discount
    // rate to the part's gross and drifts 1¢.
    // Every CFS-priced invoice row states its counts (census 2026-12-10: 0 of
    // 8,791 prod time rows state none), so no meter: a row that states none is refused.
    const row = timeCreditRowOf(line);
    const keys = new Set(row.price.counts.map((t) => t.rate_key));
    // The tiers that move: an offer states an unmoved tier as `0` (or `-0`).
    const moved = credited_counts.filter((t) => t.num !== 0).map((t) => ({ rate_key: t.rate_key, num: t.num, den: t.den }));
    if (moved.length === 0 || moved.some((t) => !keys.has(t.rate_key) || t.den < 1 || t.num < 0)) {
      throw new PriceRefusalError(
        `Credited counts for line ${lineRefusalLabel(line)} must name the line's own billed tiers and credit a positive amount of time`,
        refusedAt(line, "price.counts"),
      );
    }
    // `rowCreditedBefore`'s counts are the row's TOTAL time taken; per unit of the units
    // credited now. Its `quantity`, the units whole-unit credits took, goes in whole (core#166).
    const prior = credited.counts.map((t) => ({ ...t, den: t.den * quantity }));
    let part: MoneySlice;
    try {
      part = timeCreditMoney(row, { units: quantity, credited: moved, prior, units_credited: credited.quantity });
    } catch (error) {
      if (error instanceof RangeError) throw new PriceRefusalError(`Line ${lineRefusalLabel(line)}: ${error.message}`, refusedAt(line, "price.counts"));
      throw error;
    }
    // ⚠️ The DECLARED counts are what the stored line credited, so a time
    // credit carries the credited counts rather than the invoice line's own.
    const terms = line.price.discount;
    storePart(
      moved,
      {
        gross_cents: part.gross_cents,
        net_cents: part.net_cents,
        discount: terms === null ? null : { rate: terms.rate, type: terms.type, amount_cents: part.discount_cents },
      },
      partTaxes(part.net_cents, true),
    );
    unitsFrom.push(null);
  }
  const { transaction_fees: _fees, ...totals } = sumPricedLines(priced);
  return { prices, units_from: unitsFrom, totals };
}

/**
 * **Stage 5 on its own: a document's totals as the SUM of its stored line
 * money.** Nothing is re-priced.
 *
 * `priceDocument` calls it after pricing. It is exported for the reader that
 * must total a document without pricing it — the manager when no tax catalog is
 * loaded, where the contract is "fold the stored lines, never re-price".
 *
 * - `subtotal_cents`, `subtotal_discounted_cents` and the discount are summed
 *   over PRE-TAX lines only, as the totals always have been.
 * - `taxes` aggregates each pre-tax line's stored taxes by NAME, in first-seen
 *   order, dropping zero amounts.
 * - `transaction_fees` aggregates fee lines' stored `total_cents`.
 * - `total_cents` = `subtotal_discounted` + Σ tax + Σ fees.
 *
 * ⚠️ A percent fee line stored before D6 carries `total_cents: 0`, so a document
 * not yet re-priced by `priceDocument` folds with no fee. Re-pricing it stores
 * the amount (api-cloudrun#997 step 7 re-prices the two live ones).
 */
export function sumPricedLines(items: readonly LineItem[]): DocumentTotalsCore {
  return sumPricedLinesOf(items);
}

/**
 * **Stage 5 for a PURCHASE, on its own: its `totals`** (one-document-model D5,
 * ruling 62) — the initiator's shape, folded from the STORED lines and never a
 * re-price, as {@link sumPricedLines} folds an order's. The purchase writers call
 * it on the lines `priceDocument` has just priced.
 *
 * Over `purchaseLines` (a kit header carries no money of its own, ruling 3), as
 * the document refine sums them, so the stored totals satisfy it by
 * construction. `replacement_total_cents` is the subrent lines' replacements,
 * untaxed: the payable side charges no tax.
 */
export function purchaseTotals(items: readonly PurchaseRow[]): InitiatorTotalsType {
  // A payable line enters the shared fold as a line item, as in `priceDocument`.
  const lines = purchaseLines(items) as LineItem[];
  return { ...sumPricedLinesOf(lines), replacement_total_cents: calculateReplacementTotals(lines, []).total_cents };
}

function sumPricedLinesOf(items: readonly LineItem[]): DocumentTotalsCore {
  let subtotalCents = 0;
  let subtotalDiscountedCents = 0;
  const taxTotals = new Map<string, PriceModifier>();
  for (const item of items) {
    if (!isPreTaxItem(item)) continue;
    subtotalCents += item.price.subtotal_cents;
    subtotalDiscountedCents += item.price.subtotal_discounted_cents;
    for (const tax of item.price.taxes) {
      if (tax.amount_cents === 0) continue;
      const entry = taxTotals.get(tax.name);
      if (entry) entry.amount_cents += tax.amount_cents;
      else taxTotals.set(tax.name, { uid: tax.uid, name: tax.name, rate: tax.rate, type: tax.type, amount_cents: tax.amount_cents });
    }
  }
  const taxes = [...taxTotals.values()];
  let taxSumCents = 0;
  for (const tax of taxes) taxSumCents += tax.amount_cents;

  const transaction_fees = getTransactionFeeTotals([...items]);
  let feeSumCents = 0;
  for (const fee of transaction_fees) feeSumCents += fee.amount_cents;

  return {
    discount_amount_cents: subtotalCents - subtotalDiscountedCents,
    subtotal_cents: subtotalCents,
    subtotal_discounted_cents: subtotalDiscountedCents,
    taxes,
    transaction_fees,
    total_cents: subtotalDiscountedCents + taxSumCents + feeSumCents,
  };
}
