/**
 * Purchase document schema — Firestore collection: `purchases`
 *
 * What CFS ORDERED from a supplier: one ITEM per thing ordered, each with the
 * quantity and the amount agreed. It moves nothing. api-cloudrun#1210 split a
 * `purchase` movement, which used to be the order, the delivery, the bill and
 * (through Xero) the debt all at once, into four facts with four homes:
 *
 * | fact     | home                                                   | moves                         |
 * |----------|--------------------------------------------------------|-------------------------------|
 * | ordered  | this document                                          | nothing                       |
 * | received | `purchase` movements naming it in `sources[]`          | `quantity_held`, basis, units |
 * | billed   | `purchase-bills` / `purchase-credits` naming it        | the Xero document             |
 * | paid     | `settlements` rows against a bill                      | the bill's `totals`           |
 *
 * The owner's real sequence is order → bill → delivery (days or weeks later,
 * possibly partial) → payment, and before this document nothing could hold
 * "billed, not received" — movement #3882 recorded three radios that had not
 * arrived. Design: api-cloudrun#1210.
 *
 * ## The shape is the out-of-service record's, on purpose
 *
 * `schemas/out-of-service.ts` is the package's parent-with-movements shape and this
 * copies every part of it:
 *
 * - **Its receipts name it in `sources[]`** and it finds them through
 *   `query_by_sources`. There is no `Movement.purchase` field and no back-list
 *   of movement ids here — the HISTORY of a purchase is the journal.
 * - **Custody lives on the inbound bookings, not here** (one-document-model
 *   C8): what a line has received and returned is DERIVED, per grain from its
 *   inbound booking and per row from the movements naming it
 *   (`custodyBySourceItem`, `@cfs/core/utils/bookings-inbound`). What a line
 *   has BILLED is derived too: the billing fold over its bills and credits
 *   (`purchaseBillingFold`, ruling 42). No co-written bucket is left.
 * - **A line cut to 0 is removed**, as an order line is (ruling 47); there is no
 *   line status, and no Close (custody ruling 340).
 * - **A derived status** in the record's vocabulary (`active | complete |
 *   canceled`), custody-only (rulings 55, 56): read off the purchase's INBOUND
 *   bookings by `deriveInitiatorStatus` (`@cfs/core/utils/custody-status`), and
 *   written by the writer that finalizes them. It reads another collection, so
 *   no document refine can check it, as none checks an order's.
 *
 * ## Items take the invoice's shape (api-cloudrun#1407)
 *
 * `items[]` is discriminated on `type`, the house key for a stored line union
 * (`OrderDocItem`, `InvoiceDocItem`), and the ARM is per item — there is no
 * document-level `kind`, so one purchase may mix arms:
 *
 * | `type` (label) | what CFS gets | custody | supply | priced |
 * |---|---|---|---|---|
 * | `sale` (Buy) | ownership | receipts raise `quantity_held` and basis | `inbound` until received | flat |
 * | `rental` (Subrent) | units for a hire window | `subrent_in` / `subrent_out`, never owned | `subrent` over `dates` | flat or time |
 * | `service` (Charge) | a service with no custody — a carrier line on an owned device, freight, a fee | none | none | flat or time |
 * | `replacement` | the supplier billing CFS for its unit lost in CFS's hands | none | none | flat or time |
 *
 * The types are the receivable side's, labelled per side (`SIDE_CONTRACTS`,
 * `schemas/side.ts`; stored as `buy` / `subrent` / `charge` until the
 * one-document-model Phase 1 migration). (`usage` and `direct` retired into
 * `charge`, and the nested `SubrentBilling` union into the price rule below —
 * purchases-as-documents Phase 2.)
 *
 * Each item carries its own **row identity** (`uid`, and `path` = `[uid]`
 * until a divider type exists — the writer is its one author), so one product
 * may sit on two items: a buy plus a re-order, or two hire windows. Bills and
 * credits name an item by `path` (`path_source_item`), the way an invoice line
 * names its order line.
 *
 * Each item also carries its own **posting** — `ledger_account` and
 * `uid_tracking_category` (`LedgerPostingCore`), stamped at write rather than
 * worked out at push. A sale posts to an inventory asset account
 * (`COA_ASSET_CODES`, or a temporary de minimis expense account), which
 * {@link payablePostingIssues} refines; a rental to a Direct Costs account and a
 * service or replacement to any account switched on for payable lines, which the
 * API checks when the line takes it (`accountRefusal`, `utils/accounts.ts`). Both are `propagate: true`, so a bill item follows its purchase
 * item's posting until an operator changes it there.
 *
 * ## Money — flat lines state a total, time lines carry rates
 *
 * Every item snapshots the formula it is priced by
 * (`price.price_formula = { uid, name, basis }`, see {@link PurchaseLinePrice}):
 *
 * - **flat** — `amount_cents` is what the whole item costs, NET of any supplier
 *   discount, integer cents, and `price.rates` is empty. The k-th receipt or
 *   bill against an item is priced by the one line-money function
 *   (`lineUnitsCents`, `@cfs/core/utils/price-formulas`), which rounds the
 *   CUMULATIVE value once, so the partials sum to `amount_cents` exactly with no
 *   remainder rule. There is no
 *   stored per-unit rate: measured on prod, most buys cost a total that does
 *   not divide by their quantity, and no reader needs one (`perUnitCostAt4dp`
 *   derives the display rate).
 * - **time** — commits nothing on the purchase (`amount_cents` null, money
 *   zero); each bill meters it from its
 *   destination pair's charge windows as an order line is metered, and bills in
 *   parts by COUNTS: never-billed units over their pair, owed time as an
 *   extension section (`splitBillTime`, one-document-model 6e-0b2 F5).
 *
 * Either way the line's `price` carries the money `priceDocument` computes —
 * see {@link PurchaseLinePrice}.
 *
 * A per-line REFINE ({@link purchaseLineMoneyIssues}) rather than union arms,
 * because `basis` cuts across all three types; arms would split each in two.
 * Over-billing is never refused (D5) — the purchase↔bill diff flags it.
 *
 * The purchase's `totals.total_cents` is the COMMITTED amount (owner,
 * 2026-10-30; the order's `totals` since D5): Σ of the lines' stored money. A
 * time line prices to 0; what was billed against it is its bills' totals.
 *
 * No tax is CHARGED on a purchase (owner, 2026-10-05): stock bought for sale or
 * rent is bought resale-exempt and the tax is collected from the end user. The
 * line still carries a tax class and `taxes: []` — exemption, not absence (see
 * {@link PurchaseLinePrice}).
 *
 * The document stays one `z.strictObject` with a `superRefine` rather than a
 * root `discriminatedUnion`: no registered document schema has one, and the
 * column walker, `getInitialValues`, `getTestDoc` and the stored-defaults walk
 * all assume a root object.
 *
 * @module
 */
import { z } from "zod";
import { FirestoreId, ItemUid, ThreadId } from "./_uid.ts";
import { chicagoInstant, chicagoStartOfDay } from "./_datetime.ts";
import { UnitSet } from "./unit.ts";
import { type COACodeType, PayableAccountCode } from "./chart-of-accounts.ts";
import {
  ActorRef,
  type ActorRefType,
  InitiatorRef,
  InitiatorRefInput,
  type InitiatorRefType,
  checkZeroPricedComponents,
  type ZeroPricedChargeLike,
  zeroPricedChargeIssue,
  COA_ASSET_CODES,
  COA_EXPENSED_ASSET_CODES,
  ExchangedForList,
  ExchangedForListInput,
  type ExchangedForEntryType,
  FirestoreTimestamp,
  type FirestoreTimestampType,
  InvoiceStatusEnum,
  type InvoiceStatusType,
  OutOfServiceList,
  OutOfServiceListInput,
  type OutOfServiceEntryType,
  outOfServiceLinkIssues,
  PurchaseCreditStatusEnum,
  type PurchaseCreditStatusType,
  TimestampFields,
  SupplierSnapshot,
  type SupplierSnapshotType,
} from "./common.ts";
import {
  Discount,
  DiscountInput,
  type DiscountInputType,
  type DiscountType,
  PriceModifier,
  type PriceModifierType,
  TaxRef,
  type TaxRefType,
  checkDestinationJoin,
  checkExchangedFor,
  checkExchangePairs,
  checkLeadingDivider,
  DestinationEndpoint,
  type DestinationExchangeType,
  DestinationPairCore,
  DestinationPairInputCore,
  type DestinationEndpointType,
  InitiatorTotals,
  type InitiatorTotalsType,
  leadingDividerViolations,
  type OrderDatesType,
  PairInputCore,
  type OrderDocDestinationItemType,
  type OrderDocGroupItemType,
  PairCore,
  type PairCoreType,
} from "./order.ts";
import { LedgerPostingCore, LineItemCore, LineTaxCore, PayableKitLedgerAccount } from "./_items.ts";
import { formulaMoneyMismatch, STATED_TOTAL_GROUP, StatedCore } from "./_line-money.ts";
import { DestinationDividerArm, GroupDividerArm } from "./_dividers.ts";
import { type BookingBreakdown, InboundBreakdownSchema } from "./_breakdown.ts";
import { type PostingRole, SIDE_CONTRACTS, type SharedLineType } from "./side.ts";
import { INITIATOR_CREATE_STATUSES, type InitiatorCreateStatus, type InitiatorStatus } from "./custody-ladders.ts";
import {
  type PriceFormulaBasis,
  type PriceFormulaRef,
  PriceFormulaRefInput,
  PriceFormulaRefSchema,
  RateKey,
  type RateSnapshotType,
  RateSnapshotSchema,
  TierCountSchema,
  type TierCountType,
} from "./price-formula.ts";

// ── Status ───────────────────────────────────────────────────────

/**
 * A purchase's status: the initiator vocabulary, shared with the order since
 * the W2 cutover (ruling 228), labelled per side
 * (`CUSTODY_LADDERS.inbound.initiator_statuses`, which also holds its traits).
 *
 * - `draft` — being written; books no supply.
 * - `quoted` — an RFQ: its bookings sit in `quoted`, which supplies nothing.
 * - `committed` — ordered from the supplier: the plan supplies.
 * - `active` / `complete` — read off the inbound bookings by
 *   `deriveInitiatorStatus` (`@cfs/core/utils/custody-status`).
 * - `canceled` — an operator cancel, refused while custody is live.
 *
 * Which an operator writes, which a create may carry and which moves are legal
 * are `INITIATOR_USER_STATUSES`, `INITIATOR_CREATE_STATUSES` and
 * `initiatorStatusTransitions` (`schemas/custody-ladders.ts`), one rule for both
 * sides.
 *
 * Partial progress — some received, some billed — is read off the buckets, not
 * encoded here. A status per stage (`partially_received`, `billed`, …) would be
 * a second rendering of numbers the item already carries.
 */
export const PURCHASE_STATUSES: readonly ["draft", "quoted", "committed", "active", "complete", "canceled"] = [
  "draft",
  "quoted",
  "committed",
  "active",
  "complete",
  "canceled",
];
/** Allowed purchase statuses. See {@link PURCHASE_STATUSES}. */
export type PurchaseStatusType = typeof PURCHASE_STATUSES[number];
/** Zod schema for PurchaseStatusType. */
export const PurchaseStatusEnum: z.ZodType<PurchaseStatusType> = z.enum(PURCHASE_STATUSES);

// The purchase statuses ARE the initiator statuses, both ways.
type _Both<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _purchaseIsInitiator: _Both<PurchaseStatusType, InitiatorStatus> = true;
void _purchaseIsInitiator;

// ── Item type ────────────────────────────────────────────────────

/**
 * The item arms — the SHARED line types (`SHARED_LINE_TYPES`,
 * `schemas/side.ts`), labelled per side (owner, 2026-11-07): a payable `sale` is
 * a Buy, `rental` a Subrent, `service` a Charge, and `replacement` a supplier
 * billing CFS for a unit lost in CFS's hands. Until 2026-11 they were stored as
 * `buy` / `subrent` / `charge`. `sale` is FIRST so `getInitialValues` seeds a buy.
 *
 * ⚠️ **On this side a line's type is NOT its product's type** — a fleet buy is
 * a `sale` line naming a RENTAL product (posting to 1999). Never derive a
 * product type, stock method or asset account from it.
 *
 * 🔴 **Closed, and read through exhaustive switches.** Every reader that
 * branches on an item's arm switches over this union with a `never` default
 * (`purchaseItemSupplies`, `purchaseItemProduct`, …), so a new member is a
 * compile error at every one of them rather than a silent fall-through.
 *
 * Explicit tuple type rather than `as const` alone: core#43 is JSR's npm
 * `.d.ts` emit truncating an inferred tuple.
 */
export const PURCHASE_ITEM_TYPES: readonly ["sale", "rental", "service", "replacement"] = [
  "sale",
  "rental",
  "service",
  "replacement",
];
/** One {@link PURCHASE_ITEM_TYPES} member. */
export type PurchaseItemTypeType = typeof PURCHASE_ITEM_TYPES[number];
/** Zod schema for PurchaseItemTypeType. */
export const PurchaseItemTypeEnum: z.ZodType<PurchaseItemTypeType> = z.enum(PURCHASE_ITEM_TYPES);

/**
 * The arms that ORDER a product — the payable types whose
 * `SIDE_CONTRACTS.payable.custody` is `"custody"`. The line's `uid` IS the
 * product (ruling 12), as an order line's is. A `service` line's `uid_product`
 * is attribution only, and a `replacement` line's product is its lost rental's
 * money-only twin, so neither is one.
 */
export const PURCHASE_PRODUCT_ITEM_TYPES: readonly ["sale", "rental"] = ["sale", "rental"];
/** One {@link PURCHASE_PRODUCT_ITEM_TYPES} member. */
export type PurchaseProductItemTypeType = typeof PURCHASE_PRODUCT_ITEM_TYPES[number];

// ── Pieces ───────────────────────────────────────────────────────

/**
 * A line's span. On a subrent, the hire window: `start` is when the units
 * come; `end` is when they are due back to the SUPPLIER, not when the customer
 * returns them. On a charge, the span a span-metered formula reads (Verizon:
 * from the line's start to its end, less suspensions).
 *
 * `end: null` is open-ended — `+∞` in availability as on bookings and
 * out-of-service records (api-cloudrun#1392). The hire window doubles as the
 * expected delivery, as a Buy's pair's `delivery_start` does (C8).
 *
 * Named `dates` after out-of-service, bookings and cards. The object carries no
 * label of its own; its children are labelled.
 */
export interface PurchaseItemDates {
  start: string;
  end: string | null;
}

/** Zod schema for PurchaseItemDates. */
export const PurchaseItemDatesSchema: z.ZodType<PurchaseItemDates> = z.strictObject({
  start: chicagoInstant().meta({ column: true, label: "Start" }),
  end: chicagoInstant().nullable().meta({ column: true, label: "End" }),
});

// `quantity`, `amount_cents` and `price.stated_cents` follow the purchase onto
// its bills by the full three-way rule, as an order line's do onto its invoices
// (owner, 2026-11-07), and as ONE unit: the `stated_total` group
// (`STATED_TOTAL_GROUP`, `schemas/_line-money.ts`). A flat line's amount is a
// stated TOTAL, so an untouched bill line follows them all, and a line where any
// was edited keeps them all (one-document-model Phase 3). A partial bill differs
// from its purchase line on them, so it keeps them and a purchase edit never
// re-bills it.
const statedTotal = { propagate: true, shared_group: STATED_TOTAL_GROUP } as const;

/**
 * How a purchase line is priced (purchases-as-documents Phase 2 rulings 1, 2,
 * 7): the formula it is priced by, the rates it snapshots, a supplier
 * discount, and the money `priceDocument` computes from them.
 *
 * - A flat line states its WHOLE gross cost in `price.stated_cents` (the
 *   DECLARED stated total: a buy, a fixed-cost subrent, freight or a fee).
 *   Measured: most stored buys cost a total that does not divide by their
 *   quantity, and every reader slices the total (`sliceStoredMoney`), so no
 *   per-unit rate prices it. It may still keep its formula's `rates` for the
 *   record (core#154); they price nothing while the total is stated.
 * - The COMPUTED half is the receivable line's money (`subtotal_cents`,
 *   `subtotal_discounted_cents`, `taxes`, `total_cents`) and the line's
 *   `amount_cents`, written by `priceDocument`'s stated-total arm (ruling 39,
 *   D7): subtotal = `stated_cents`, discounted = `amount_cents` =
 *   `stated_cents − discount.amount_cents`, total = discounted + Σ taxes. Every
 *   money reader reads it, as on an order line; `stated_cents` is the input.
 *
 * ⚠️ **A TIME line** commits nothing here: its money is zero and its rates are
 * the formula's; its bills price it from their pair's windows
 * (`priceDocument`'s time arms, one-document-model Phase 3).
 *
 * `discount` is core's `Discount`. On a payable line it records what came off
 * the operator's GROSS, so `discount.amount_cents` is declared, not derived;
 * `amount_cents` is the NET — what CFS pays, which receipts, basis and bills
 * slice.
 *
 * **Tax is EXEMPTION, not absence** (api-cloudrun's `one-document-model` plan):
 * a payable line is stamped with its type's default tax class like any other
 * priced line (`LineTaxCore`), and the payable side resolves it exempt, so
 * `taxes` is `[]`. `taxes_base` is the class's rates BEFORE the exemption, as
 * on an order line, so an exempt line records a non-empty base. A taxable
 * purchase later (consumables, use tax) then needs no new path. Neither key
 * reaches a Xero body or the bill's projection hash.
 */
export interface PurchaseLinePrice {
  price_formula: PriceFormulaRef;
  rates: RateSnapshotType[];
  discount: DiscountType | null;
  /** The taxes charged — `[]` on the payable side, which is exempt. */
  taxes: PriceModifierType[];
  /** The class's taxes before the exemption; the order line's key. */
  taxes_base?: TaxRefType[];
  /** What this supplier charges CFS for a lost unit. A subrent line only; `null` when none was stated. */
  replacement_cents: number | null;
  /**
   * The line's stated GROSS over its `quantity`, before `discount` — the input
   * its money is derived from (one-document-model ruling 39, `StatedCore`, `schemas/_line-money.ts`).
   * `null` on a RATE line, whose money its rates and counts decide (ruling 189).
   */
  stated_cents: number | null;
  /** The gross: `amount_cents + discount.amount_cents`. Computed by `priceDocument`. */
  subtotal_cents: number;
  /** The net: equal to the line's `amount_cents`. Computed by `priceDocument`. */
  subtotal_discounted_cents: number;
  /** The net plus Σ `taxes`. Computed by `priceDocument`. */
  total_cents: number;
  /**
   * The meter's own output for the line, the AR shape (one-document-model Q6,
   * ruling 108): a flat line states its one tier, `[flat 1/1]`, as every AR
   * flat line does (the F14 migration wrote it on every stored purchase line,
   * 2026-11-18). A bill or credit line redeclares it
   * ({@link PurchaseDocumentLinePrice}).
   */
  counts: TierCountType[];
}

/**
 * Whether `counts` is the flat meter's output — its one tier at `1/1`
 * (`meterUnits`' `unit: "none"` arm, `utils/price-formulas.ts`), the shape every
 * AR flat line stores (one-document-model ruling 108).
 */
export function isFlatMeterCounts(counts: readonly TierCountType[]): boolean {
  return counts.length === 1 && counts[0].num === 1 && counts[0].den === 1;
}

/**
 * The computed money keys every payable line price carries — ONE instance per
 * key, spread by the purchase line and the bill/credit line alike, so the two
 * cannot drift (`tests/item-shape-parity.test.ts` asserts the identity).
 * Derived, so the purchase → bill merge never carries them: the pricer
 * re-derives them on every grain.
 *
 * ⚠️ Not on the `@cfs/core/schemas` barrel, like `TotalsCore`: no consumer
 * assembles a price from parts.
 */
export const PayablePriceMoneyCore: {
  subtotal_cents: z.ZodType<number>;
  subtotal_discounted_cents: z.ZodType<number>;
  total_cents: z.ZodType<number>;
} = {
  subtotal_cents: z.int().meta({ derived: true }),
  subtotal_discounted_cents: z.int().meta({ derived: true }),
  total_cents: z.int().meta({ derived: true }),
};


/** Zod schema for {@link PurchaseLinePrice}. */
export const PurchaseLinePriceSchema: z.ZodType<PurchaseLinePrice> = z.strictObject({
  price_formula: PriceFormulaRefSchema.meta({ propagate: true }),
  // One value to the purchase → bill merge, like `charge_windows`: its entries
  // carry no `uid`, and a rate set is overridden or followed as a whole.
  rates: z.array(RateSnapshotSchema).meta({ shared: "value", propagate: true, label: "Rate" }),
  discount: Discount.nullable().meta({ propagate: true, label: "Discount" }),
  // Derived by the pricer on each grain, never merged — the order line's
  // declarations (`schemas/order.ts`, `ItemPrice`).
  taxes: z.array(PriceModifier).meta({ label: "Tax", derived: true }),
  taxes_base: z.array(TaxRef).optional().meta({ label: "Base Tax", derived: true }),
  // What this supplier charges CFS for a lost unit, on a subrent line only: the
  // order line's declaration (`schemas/order.ts`, `ItemPrice`). A bill's price
  // has none, as an invoice's has none.
  replacement_cents: z.int().nullable().meta({ column: true, label: "Replacement" }),
  ...StatedCore,
  ...PayablePriceMoneyCore,
  // Derived by the meter, never merged (the interface docblock).
  counts: z.array(TierCountSchema).meta({ derived: true }),
});

/**
 * The single-document money rule (ruling 1), shared by every arm and by the
 * bill line. A refine rather than a union arm because it cuts across all four
 * line types.
 *
 * - **flat, STATED** — states its GROSS (`price.stated_cents`); its
 *   `amount_cents` and computed money are what `priceDocument`'s stated-total
 *   arm derives from it. It MAY keep its formula's `rates` (core#154, owner
 *   2026-12-09, aligned to the receivable rule): the stated total governs, and
 *   every payable reader asks `lineKindOf` (stated first) before it reads
 *   `rates`, so a switch back to the formula restores the rate it had.
 * - **flat, RATE** (one-document-model ruling 189, which retired core beta B's
 *   "a flat line states its gross") — carries its formula's `rates`, and its
 *   `amount_cents` is exactly what `rates × counts` give at its units (a part's
 *   from `units_from`, ruling 174), the AR flat line's money (ruling 108).
 * - **time** (one-document-model Phase 3) — carries its formula's `rates`.
 *   On a PURCHASE (`grain: "purchase"`) it commits nothing: `amount_cents` is
 *   null and its money is zero. On a BILL or CREDIT line
 *   (`grain: "document"`) it states its amount — `rates × counts` metered from
 *   its pair's windows on a pushed document, Xero's on a linked one — and its
 *   money follows from that amount as a flat line's does.
 */
export function purchaseLineMoneyIssues(
  item: {
    price?: Omit<PurchaseLinePrice, "replacement_cents">;
    amount_cents: number | null;
    /** The line's quantity, which a stated line's money is derived over. */
    quantity?: number;
    /** A part's first source unit (ruling 174): where a rate part's formula money starts. */
    units_from?: number | null;
    /**
     * A credit line naming a billing row (ruling 106): it states only the time it
     * takes back, so a units credit of a flat row states `[]`, not the meter's tier.
     */
    pointed?: boolean;
  },
  grain: "purchase" | "document" = "purchase",
): { path: (string | number)[]; message: string }[] {
  const issues: { path: (string | number)[]; message: string }[] = [];
  const basis = item.price?.price_formula.basis ?? "flat";
  const rates = item.price?.rates ?? [];
  const stated = item.price?.stated_cents ?? null;
  if (basis === "time") {
    if (rates.length === 0) issues.push({ path: ["price", "rates"], message: "a time line carries its formula's rates" });
    if (grain === "purchase") {
      if (item.amount_cents !== null) {
        issues.push({ path: ["amount_cents"], message: "a time line commits no amount; its bills decide its cost" });
      }
      if (stated !== null) {
        issues.push({ path: ["price", "stated_cents"], message: "a time line states no total; its bills decide its cost" });
      }
      // Its money is zero whatever it states; a stated total is reported once, above.
      if (item.price) issues.push(...statedTotalMoneyIssues({ ...item.price, stated_cents: null }, 0));
      return issues;
    }
    if (item.amount_cents === null) issues.push({ path: ["amount_cents"], message: "a bill or credit line states its amount" });
    else if (item.price) issues.push(...statedTotalMoneyIssues(item.price, item.amount_cents));
    return issues;
  }
  if (item.amount_cents === null) issues.push({ path: ["amount_cents"], message: "a flat line states its amount" });
  if (item.price && stated === null) {
    // A flat RATE line (ruling 189): its rates price it, at its units.
    if (rates.length === 0) {
      issues.push({ path: ["price", "rates"], message: "a flat line states its gross (price.stated_cents) or carries its rates" });
    } else if (item.amount_cents !== null && typeof item.quantity === "number") {
      const expected = formulaMoneyMismatch(item.price, item.quantity, item.amount_cents, item.units_from ?? null);
      if (expected !== null) {
        issues.push({
          path: ["amount_cents"],
          message: `a flat rate line's amount_cents ${item.amount_cents} must equal its rates × counts: ${expected}`,
        });
      }
    }
  }
  // Ruling 108: a flat line's counts are the meter's own output, `[flat 1/1]`.
  // A pointed credit line states only what it takes back (`creditLineShapeIssues`).
  const counts = item.price?.counts;
  if (item.price && item.pointed !== true && (counts === undefined || !isFlatMeterCounts(counts))) {
    issues.push({ path: ["price", "counts"], message: "a flat line's counts are its one tier at 1/1" });
  }
  if (item.price && item.amount_cents !== null) {
    issues.push(...statedTotalMoneyIssues(item.price, item.amount_cents));
  }
  return issues;
}

/**
 * The stated-total identities: the computed money is exactly what the declared
 * input gives (`priceDocument`'s stated-total arm is the author; this is the
 * value assertion beside it).
 *
 * - **`price.stated_cents` set** (ruling 39, D7): the gross is `stated_cents`,
 *   and the net (`amountCents`) is `stated_cents − discount.amount_cents`: a
 *   subtraction, checked on every line, whole or part. The RATE is not
 *   re-applied here: it becomes cents once, when an operator states the price
 *   (`applyDiscountTerms`), and a part slices the cents (`sliceStoredMoney`), so
 *   a part of a percent-discounted line is not 1¢ off its own re-derivation.
 * - **absent or `null`** (a TIME line, which states no gross: its money is its
 *   rates and counts, or Xero's on a linked bill): the gross is `amountCents +
 *   discount.amount_cents`, the priced discount record. A flat RATE line too
 *   (ruling 189), whose net {@link purchaseLineMoneyIssues} checks against its
 *   formula.
 */
function statedTotalMoneyIssues(
  price: Omit<PurchaseLinePrice, "replacement_cents">,
  amountCents: number,
): { path: (string | number)[]; message: string }[] {
  const issues: { path: (string | number)[]; message: string }[] = [];
  const stated = price.stated_cents ?? null;
  let gross = amountCents + (price.discount?.amount_cents ?? 0);
  if (stated !== null) {
    gross = stated;
    const net = stated - (price.discount?.amount_cents ?? 0);
    if (amountCents !== net) {
      issues.push({
        path: ["amount_cents"],
        message: `amount_cents ${amountCents} must equal the stated total less its discount: ${net}`,
      });
    }
  }
  if (price.subtotal_discounted_cents !== amountCents) {
    issues.push({
      path: ["price", "subtotal_discounted_cents"],
      message: `price.subtotal_discounted_cents ${price.subtotal_discounted_cents} must equal the stated amount ${amountCents}`,
    });
  }
  if (price.subtotal_cents !== gross) {
    issues.push({
      path: ["price", "subtotal_cents"],
      message: stated !== null
        ? `price.subtotal_cents ${price.subtotal_cents} must equal the stated total ${gross}`
        : `price.subtotal_cents ${price.subtotal_cents} must equal amount + discount: ${gross}`,
    });
  }
  // From the DECLARED amount, like the two above, so one wrong key is one issue.
  const total = price.taxes.reduce((sum, t) => sum + t.amount_cents, amountCents);
  if (price.total_cents !== total) {
    issues.push({
      path: ["price", "total_cents"],
      message: `price.total_cents ${price.total_cents} must equal the stated amount + Σ taxes: ${total}`,
    });
  }
  return issues;
}

function addIssues(issues: { path: (string | number)[]; message: string }[], ctx: z.RefinementCtx): void {
  for (const issue of issues) ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
}

/**
 * The basis of an item's formula. Every STORED item carries `price` (beta B);
 * the parameter stays loose for a client's draft line, which reads as flat
 * until it names a formula.
 */
export function purchaseItemBasis(item: { price?: PurchaseLinePrice }): PriceFormulaBasis {
  return item.price?.price_formula.basis ?? "flat";
}

/**
 * One landed cost on a BUY item: freight, duty or a fee the operator attributes
 * to the units still to arrive (api-cloudrun#1227). It is cost basis, so it
 * reaches the ledger only through the receipts that price it.
 *
 * ⚠️ **It lives on the PURCHASE ITEM, not on the bill.** 276 of 299 historic
 * bills are linked card-purchase bills with no charge items, and the receipt
 * transaction reads the purchase, never its bills. The Xero side is unchanged:
 * the freight still posts through a bill's charge item to its own account.
 * `uid_purchase_bill` is traceability only.
 *
 * **What it spreads over is fixed at entry.** `quantity` is the item's
 * outstanding count when the entry was made, and `received_at_entry` is
 * what the line had received at that moment (its row's custody, C8). The k-th receipt prices the units received
 * since the entry, `clamp(received − received_at_entry, 0, quantity)`, with the
 * one line-money function over the entry's amount (`statedLine`), so the shares telescope to `amount_cents` exactly when
 * every outstanding unit arrives (`purchaseLineReceiptTargetCents`,
 * `@cfs/core/utils/purchases`).
 *
 * **Append-only, the way the item amount is.** An entry no receipt has priced
 * (received `≤ received_at_entry`) is editable and removable. One that
 * a receipt has priced any part of is frozen. A cut still proceeds:
 * the unpriced remainder is DERIVED (`strandedLandedCents`), never stored. The
 * post-receipt re-base waits on depreciation (api-cloudrun#1388).
 */
export interface PurchaseLandedCost {
  /** Array-member id, minted by the writer (`crypto.randomUUID()`). */
  uid: string;
  description: string;
  /** What this entry adds to the item's units, integer cents. */
  amount_cents: number;
  /** The item's outstanding count (`quantity − received`) when the entry was made. */
  quantity: number;
  /** What the item had received when the entry was made (its row's custody). */
  received_at_entry: number;
  /** The bill this cost was charged on, or `null`. Traceability only; nothing reads it to price. */
  uid_purchase_bill: string | null;
}

/** Zod schema for PurchaseLandedCost. */
export const PurchaseLandedCostSchema: z.ZodType<PurchaseLandedCost> = z.strictObject({
  uid: z.uuid(),
  description: z.string().min(1).max(200).meta({ column: true, label: "Description" }),
  amount_cents: z.int().min(1).meta({ column: true, label: "Amount" }),
  quantity: z.int().min(1).meta({ column: true, label: "Spread Over" }),
  received_at_entry: z.int().min(0),
  uid_purchase_bill: FirestoreId.nullable(),
});

// ── Items ────────────────────────────────────────────────────────

/**
 * The keys every purchase item carries — the SHARED line head, posting and tax
 * cores (`schemas/_items.ts`), one instance per key across every grain that
 * spreads them (api-cloudrun's `one-document-model` plan, Phase 1).
 *
 * - **Head** — `LineItemCore` minus `quantity`. A purchase item's `quantity`
 *   is what was ORDERED and a bill item's is what it BILLS, so the two stay
 *   `propagate: false` homonyms until that plan's Phase 3 turns on the full
 *   three-way sync with `{quantity, amount_cents}` as one atom. Spreading the
 *   shared `quantity` (tagged `propagate: true`) now would make the existing
 *   purchase → bill merge overwrite a billed count with an ordered one.
 * - **Posting** — `LedgerPostingCore` (`ledger_account`, `uid_tracking_category`),
 *   the one posting key. The account a type may post to is
 *   `SIDE_CONTRACTS.payable.posting_class`; {@link payablePostingIssues} refines
 *   the half a schema can check.
 * - **Tax** — `LineTaxCore`; see {@link PurchaseLinePrice} for why an exempt
 *   line still carries a class.
 *
 * `name` is the product's name when ordered (or a charge's text), a
 * point-in-time snapshot like `Movement.supplier`; `description` is free text.
 * `zero_priced` and `quantity_per_parent` are a kit component's keys, as on an
 * order line. A `stock_method: "none"` kit parent is a ROW, not a line: see
 * {@link isKitHeaderLine}.
 */
interface PurchaseItemBase {
  /**
   * The line's product's uid, or a `custom-` uid for a line no product keys
   * ({@link payableLineUid}), as an order or invoice line's (W4K, owner ruling
   * 12, 2026-11-10). NOT a row identity: one product may sit on two items, under
   * two pairs or in two groups. `path` is the identity.
   */
  uid: string;
  name: string;
  description: string;
  /**
   * Units ordered, `≥ 1`: a line cut to 0 is REMOVED (ruling 47, which retired
   * the line `status`), and its inbound booking is kept while it holds custody.
   */
  quantity: number;
  /**
   * Self-inclusive, under its destination divider (and group, when there is
   * one): `[destination uid, ...group uid, uid]`, authored by
   * `computeItemPaths` at order depth (one-document-model Phase 3).
   */
  path: string[];
  zero_priced: boolean | null;
  quantity_per_parent: number | null;
  /** The Xero account the item posts to — per type, see {@link payablePostingIssues}. */
  ledger_account: COACodeType;
  /** The tracking category (`tracking-categories/{uid}`), or `null` for untracked. */
  uid_tracking_category: string | null;
  /** The line's tax class, stamped from its type's default; exempt on this side. */
  uid_tax_class: string;
  uid_tax_class_override: string | null;
}

/** A SALE (Buy) item — ownership of `quantity` units of one product. Always flat. */
export interface PurchaseSaleItem extends Omit<PurchaseItemBase, "ledger_account"> {
  type: "sale";
  /** `null` marks a kit header ({@link isKitHeaderLine}). */
  ledger_account: COACodeType | null;
  /** What the whole item costs, net, integer cents. */
  amount_cents: number;
  /**
   * The formula snapshot (always a flat one). Required since beta B: the Phase 5
   * backfill stamped it on every stored buy (2026-11-01 census, key present on
   * 415 of 415 buy lines in prod, 415 of 415 dev, 405 of 405 `test`).
   */
  price: PurchaseLinePrice;
  /** Freight, duty and fees spread onto the units still to arrive ({@link PurchaseLandedCost}). */
  landed_costs: PurchaseLandedCost[];
}

/** A RENTAL (Subrent) item — `quantity` units borrowed for a hire window and given back. Flat or time. */
export interface PurchaseRentalItem extends Omit<PurchaseItemBase, "ledger_account"> {
  /** `null` marks a kit header ({@link isKitHeaderLine}). */
  ledger_account: COACodeType | null;
  type: "rental";
  /** Net whole cost on a flat line; `null` on a time line (its bills decide it). */
  amount_cents: number | null;
  price: PurchaseLinePrice;
  /**
   * The orders this item was raised for, possibly none. For margin and for
   * raising a subrent from an order's shortage; it is NOT a reservation, and
   * the units stay fungible across every booking.
   */
  uid_orders: string[];
  /**
   * An EXCHANGE LINE's take-back list (ruling 81 of the one-document-model plan):
   * the rows of this purchase the line goes out against, with how many units and
   * why each goes back to the supplier — the order line's `exchanged_for`, on the
   * payable side. Valid only on a row under a pair marked `exchange`
   * ({@link checkExchangedFor}). A take-back keeps X's quantity and its billing.
   *
   * Tagged `shared: "value"`, as the order line's: its entries carry no `uid`, so
   * the merge takes it WHOLE. The receipt and bill lines carry it untagged.
   * Required, `[]` off an exchange line (ruling 204), as on the order.
   */
  exchanged_for: ExchangedForEntryType[];
}

/**
 * A SERVICE (Charge) item — something CFS pays for with no custody: a carrier
 * line on a device CFS owns (Verizon), freight, a fee, Vision's standing history
 * line. Flat (freight: one amount) or time (a carrier line).
 *
 * Its uid is its catalog SERVICE product's when it has one, as an order or
 * invoice service line's is, else `custom-` ({@link payableLineUid}). There is
 * no attribution key and no unit list (rulings 70–73, 2026-11-11): a charge that
 * costs a product sits as a ROW beneath that product's row, as a kit component
 * does, and a top-level charge costs its own product
 * (`costedProductUid`, `utils/purchases.ts`). Which units a charge covers is not
 * a fact this line states: a service product is never serialized, and a carrier
 * line follows the device it is placed under (api-cloudrun#1489 tracks a
 * unit-level installed-component link).
 */
export interface PurchaseServiceItem extends PurchaseItemBase {
  type: "service";
  /** Net whole cost on a flat line; `null` on a time line. */
  amount_cents: number | null;
  price: PurchaseLinePrice;
}

/**
 * A REPLACEMENT item — the supplier billing CFS for one of ITS units lost or
 * damaged in CFS's hands, naming the out-of-service record(s) the loss opened
 * (until 2026-11 a `charge` with a single record id). No custody: the
 * settlement movement (`return_to_supplier`) moves the units, not this line.
 * Otherwise a {@link PurchaseServiceItem}.
 *
 * ⚠️ **Its `uid` names the lost rental's money-only TWIN, never the rental**
 * (owner ruling 15, 2026-11-10): the rental's `uid_linked_replacement`, a
 * `stock_method: "none"` product, which the writer derives from the record —
 * as an invoice's replacement line names its twin by its uid. Naming the rental
 * itself would sit the line at the subrent line's own path. With no twin it
 * names no product and keys `custom-`. The lost rental stays reachable through
 * the record's `uid_product`. (The line's own `uid_product` key retired in 7a:
 * the uid is the one place a line names its product.)
 */
export interface PurchaseReplacementItem extends Omit<PurchaseServiceItem, "type"> {
  type: "replacement";
  /**
   * The records this line bills (a `mark_lost` record's id is a MovementId, so
   * `OutOfServiceId`), each with its share of `quantity` (ruling 16):
   * two records of one twin under one parent merge into one line. Follows the
   * purchase onto its bills in the `stated_total` group with `quantity` and
   * `amount_cents`, so a bill line either holds all three as the purchase does
   * or keeps all three of its own, and its shares always sum to its quantity.
   * An edit that lowers `quantity` re-shares it (`fitOutOfServiceEntries`).
   * Required: it replaced the pre-W4R single `uid_out_of_service`, retired at
   * W4K's contract publish (2026-11-10).
   */
  out_of_service: OutOfServiceEntryType[];
}

/** Union of every purchase LINE arm, discriminated on `type`. */
export type PurchaseItem = PurchaseSaleItem | PurchaseRentalItem | PurchaseServiceItem | PurchaseReplacementItem;

/**
 * Any row of a purchase's `items[]`: a line ({@link PurchaseItem}) or one of
 * the order's two dividers. A purchase uses `ORDER_ITEM_LEVELS` — every line
 * sits under a destination divider, which its pair in `destinations` answers
 * (one-document-model Phase 3). Read lines through {@link purchaseLines}.
 */
export type PurchaseRow = PurchaseItem | OrderDocDestinationItemType | OrderDocGroupItemType;

/** The divider row types on either payable grain. */
export type PayableDividerType = "purchase" | "destination" | "group" | "billing";

/** Is this row a line (not a divider)? */
export function isPurchaseLine<T extends { type: string }>(row: T): row is Exclude<T, { type: PayableDividerType }> {
  return row.type !== "destination" && row.type !== "group" && row.type !== "purchase" && row.type !== "billing";
}

/**
 * **Is this row a kit header?** A `stock_method: "none"` kit parent on a payable
 * document: stored as a sale or rental row with `ledger_account: null`, no money
 * and a flat formula, so that a kit reads the same as it does on an order. It is a
 * ROW and not a LINE: it holds no money, posts nothing and receives nothing, so
 * {@link purchaseLines} and `purchaseDocumentLines` drop it as they drop a divider.
 * A counted parent (a makeup mirror over its adapter) is an ordinary line.
 */
export function isKitHeaderLine(row: object): boolean {
  return "ledger_account" in row && row.ledger_account === null;
}

/** A purchase line that can be received, billed and posted: never a kit header. */
export type PurchasePostedItem = PurchaseItem & { ledger_account: COACodeType };

/** The lines of a purchase's rows, with dividers and kit headers dropped. */
export function purchaseLines(rows: readonly PurchaseRow[]): PurchasePostedItem[] {
  return rows.filter((r): r is PurchasePostedItem => isPurchaseLine(r) && !isKitHeaderLine(r));
}

// The shared head (one instance per key, `schemas/_items.ts`) — every key but
// `quantity`, which this side declares itself because it carries the payable
// `stated_total` merge group (see `quantityKey` below). Key ORDER is the column order: `type` stays first.
const itemHead = {
  uid: LineItemCore.uid,
  name: LineItemCore.name,
  description: LineItemCore.description,
} as const;
const itemShape = {
  path: LineItemCore.path,
  zero_priced: LineItemCore.zero_priced,
  quantity_per_parent: LineItemCore.quantity_per_parent,
  ...LedgerPostingCore,
  ...LineTaxCore,
} as const;

// `quantity`, `amount_cents` and `price.stated_cents` are the `stated_total`
// group (`statedTotal`, declared above the price schema).
// `≥ 1`: a line cut to 0 is removed (ruling 47), never stored at 0.
const quantityKey = z.int().min(1).meta({ column: true, label: "Quantity", ...statedTotal });
const amountKey = z.int().min(0).meta({ column: true, label: "Amount", ...statedTotal });

/**
 * May a payable line of `type`, on a document of posting `role`, post to
 * `account`? Only the half a SCHEMA can check: a Buy (`asset_or_expensed` in
 * `SIDE_CONTRACTS.payable.posting_class`, `schemas/side.ts`) posts to one of
 * `COA_ASSET_CODES`, or the TEMPORARY `COA_EXPENSED_ASSET_CODES` (de minimis
 * acquisitions expensed directly; owner, 2026-11-07).
 *
 * The rest reads the account itself, so it is `accountRefusal`'s
 * (`utils/accounts.ts`), asked by the API about an account new to the document: a
 * Subrent posts to a Direct Costs account, and every account must be switched on
 * for payable lines (core#177).
 *
 * One rule for the purchase, bill and credit lines alike. Until 2026-11 a bill
 * line took any account while the purchase's buy took an asset one; the
 * census found the bills' non-asset buys were all de minimis acquisitions
 * (6500 / 6300) plus one mis-coding (6000) the owner recodes.
 */
export function payablePostingIssues(
  type: SharedLineType,
  account: number | null,
  role: PostingRole,
): { path: (string | number)[]; message: string }[] {
  if (account === null || SIDE_CONTRACTS.payable.posting_class[role][type] !== "asset_or_expensed") return [];
  const allowed: readonly number[] = [...COA_ASSET_CODES, ...COA_EXPENSED_ASSET_CODES];
  if (allowed.includes(account)) return [];
  return [{
    path: ["ledger_account"],
    message: `a payable ${type} line posts to one of ${allowed.join(", ")}, not ${account}`,
  }];
}

/** A kit header holds no money: a `null` account requires a flat line stating $0. */
export function kitHeaderIssues(
  item: { ledger_account: number | null; amount_cents: number | null; price: { price_formula: { basis: string } } },
): { path: (string | number)[]; message: string }[] {
  if (item.ledger_account !== null) return [];
  const issues: { path: (string | number)[]; message: string }[] = [];
  if (item.amount_cents !== 0) issues.push({ path: ["amount_cents"], message: "a kit header holds no money" });
  if (item.price.price_formula.basis !== "flat") issues.push({ path: ["price", "price_formula"], message: "a kit header is flat" });
  return issues;
}

/**
 * A `zero_priced` payable line carries no charge: the one rule both sides ask,
 * `zeroPricedChargeIssue` (`schemas/common.ts`, api-cloudrun#1598), as an issue list.
 */
export function zeroPricedMoneyIssues(item: ZeroPricedChargeLike): { path: (string | number)[]; message: string }[] {
  const issue = zeroPricedChargeIssue(item);
  return issue === null ? [] : [{ path: issue.path, message: issue.message }];
}

/** Only a subrent states what its supplier charges for a lost unit. */
function replacementIssues(item: { price: { replacement_cents?: number | null } }): { path: (string | number)[]; message: string }[] {
  return item.price.replacement_cents != null
    ? [{ path: ["price", "replacement_cents"], message: "only a subrent line states a replacement" }]
    : [];
}

// Un-annotated so `_zod.propValues` survives for the discriminated union below
// — see `_dividers.ts`. Each arm's refine sits HERE, on the Inner const: a
// refine on an exported alias never runs inside the union (`invoice.ts`,
// `checkZeroPricedAmount`).
const SaleItemInner = z.strictObject({
  type: z.literal("sale").meta({ column: true, label: "Type", propagate: true }),
  ...itemHead,
  quantity: quantityKey,
  ...itemShape,
  ledger_account: PayableKitLedgerAccount,
  amount_cents: amountKey,
  price: PurchaseLinePriceSchema,
  landed_costs: z.array(PurchaseLandedCostSchema).meta({ label: "Landed Cost" }),
}).superRefine((item, ctx) => {
  storedUidIssue(item, ctx);
  addIssues(purchaseLineMoneyIssues(item), ctx);
  addIssues(payablePostingIssues(item.type, item.ledger_account, "initiator"), ctx);
  addIssues(kitHeaderIssues(item), ctx);
  addIssues(zeroPricedMoneyIssues(item), ctx);
  addIssues(replacementIssues(item), ctx);
  const entryUids = new Set<string>();
  item.landed_costs.forEach((entry, k) => {
    if (entryUids.has(entry.uid)) {
      ctx.addIssue({ code: "custom", path: ["landed_costs", k, "uid"], message: "a landed cost uid appears once per item" });
    }
    entryUids.add(entry.uid);
    // The units it spreads over had not arrived when it was entered, so they
    // fit inside what was ordered then. A later quantity cut must keep it so:
    // the writer re-bases an entry no receipt has priced, and refuses the cut
    // under a frozen one (lowering the RECEIPT row is the channel for "fewer
    // will come", ruling 340).
    if (entry.received_at_entry + entry.quantity > item.quantity) {
      ctx.addIssue({
        code: "custom",
        path: ["landed_costs", k, "quantity"],
        message: `a landed cost spreads over ${entry.quantity} units after ${entry.received_at_entry} received, ` +
          `more than the ${item.quantity} ordered`,
      });
    }
  });
});

const RentalItemInner = z.strictObject({
  type: z.literal("rental").meta({ column: true, label: "Type", propagate: true }),
  ...itemHead,
  quantity: quantityKey,
  ...itemShape,
  ledger_account: PayableKitLedgerAccount,
  amount_cents: amountKey.nullable(),
  price: PurchaseLinePriceSchema,
  uid_orders: z.array(FirestoreId),
  // See the interface docblock. Required, `[]` off an exchange line (ruling 204);
  // `checkExchangedFor` reads a claim as a non-empty list.
  exchanged_for: ExchangedForList.meta({ shared: "value" }),
}).superRefine((item, ctx) => {
  storedUidIssue(item, ctx);
  addIssues(purchaseLineMoneyIssues(item), ctx);
  addIssues(payablePostingIssues(item.type, item.ledger_account, "initiator"), ctx);
  addIssues(kitHeaderIssues(item), ctx);
  addIssues(zeroPricedMoneyIssues(item), ctx);
});

// The no-custody arms' shared keys; `replacement` adds a required record.
const noCustodyShape = {
  quantity: quantityKey,
  ...itemShape,
  amount_cents: amountKey.nullable(),
  price: PurchaseLinePriceSchema,
} as const;

function noCustodyIssues(
  item: PurchaseServiceItem | PurchaseReplacementItem,
  ctx: z.RefinementCtx,
): void {
  storedUidIssue(item, ctx);
  addIssues(purchaseLineMoneyIssues(item), ctx);
  addIssues(payablePostingIssues(item.type, item.ledger_account, "initiator"), ctx);
  addIssues(replacementIssues(item), ctx);
  if (item.type === "replacement") {
    for (const [path, message] of outOfServiceLinkIssues(item)) {
      ctx.addIssue({ code: "custom", path, message });
    }
  }
}

const ServiceItemInner = z.strictObject({
  type: z.literal("service").meta({ column: true, label: "Type", propagate: true }),
  ...itemHead,
  ...noCustodyShape,
}).superRefine((item, ctx) => noCustodyIssues(item, ctx));

const ReplacementItemInner = z.strictObject({
  type: z.literal("replacement").meta({ column: true, label: "Type", propagate: true }),
  ...itemHead,
  ...noCustodyShape,
  // A whole value in the `stated_total` group: it follows with `quantity` and
  // `amount_cents` as one unit, so a bill line's shares stay its quantity's.
  // Required since W4K's contract publish (it replaced `uid_out_of_service`).
  out_of_service: OutOfServiceList.meta({ seed: false, shared: "value", ...statedTotal }),
}).superRefine((item, ctx) => noCustodyIssues(item, ctx));

/** Zod schema for PurchaseSaleItem. */
export const PurchaseSaleItemSchema: z.ZodType<PurchaseSaleItem> = SaleItemInner;
/** Zod schema for PurchaseRentalItem. */
export const PurchaseRentalItemSchema: z.ZodType<PurchaseRentalItem> = RentalItemInner;
/** Zod schema for PurchaseServiceItem. */
export const PurchaseServiceItemSchema: z.ZodType<PurchaseServiceItem> = ServiceItemInner;
/** Zod schema for PurchaseReplacementItem. */
export const PurchaseReplacementItemSchema: z.ZodType<PurchaseReplacementItem> = ReplacementItemInner;

/** Zod schema for any purchase item — discriminated on `type`. */
export const PurchaseItemSchema: z.ZodType<PurchaseItem> = z.discriminatedUnion("type", [
  SaleItemInner,
  RentalItemInner,
  ServiceItemInner,
  ReplacementItemInner,
]);

/** Zod schema for any {@link PurchaseRow} — a line or a destination/group divider. */
export const PurchaseRowSchema: z.ZodType<PurchaseRow> = z.discriminatedUnion("type", [
  DestinationDividerArm,
  GroupDividerArm,
  SaleItemInner,
  RentalItemInner,
  ServiceItemInner,
  ReplacementItemInner,
]);

// ── Per-arm rules ────────────────────────────────────────────────
//
// Each is an exhaustive switch with a `never` default, so a new item type is a
// compile error here rather than a silent fall-through (D7). They live in the
// schema module because the document refine calls them and `utils/` imports
// `schemas/` one way only; `@cfs/core/utils/purchases` re-exports them.

function unreachableItem(item: never): never {
  throw new Error(`unknown purchase item type: ${JSON.stringify(item)}`);
}

/**
 * The product an item ORDERS — a sale or rental line's uid — or `undefined`: a
 * service line's `uid_product` is attribution, and a replacement's twin is not
 * an order.
 */
export function purchaseItemProduct(item: PurchaseItem): string | undefined {
  switch (item.type) {
    case "sale":
    case "rental":
      return item.uid;
    case "service":
    case "replacement":
      return undefined;
    default:
      return unreachableItem(item);
  }
}

/** The prefix a payable line no product keys carries, as an order or invoice custom line's (`order-lines.ts`). */
const CUSTOM_LINE_PREFIX = "custom-";

/** The payable line fields {@link payableLineUid} reads. */
export interface PayableLineUidFields {
  type: string;
  uid: string;
}

const isCustomUid = (uid: string): boolean => uid.startsWith(CUSTOM_LINE_PREFIX);
/** A uid shaped like a catalog document's: a Firestore id, as a product's is. */
const isCatalogUid = (uid: string): boolean => FirestoreId.safeParse(uid).success;

/**
 * The `uid` a payable line takes: its product's, as an order or invoice line's
 * is (one-document-model W4K, owner ruling 12). Since 7a the uid is the ONLY
 * place a line names its product: no line carries `uid_product` (owner,
 * 2026-11-11), so the payable line has the order line's shape exactly.
 *
 * - `sale` / `rental` → its own uid, which names the product.
 * - `service` / `replacement` → its own uid when it names a catalog product (a
 *   `service` product; a replacement's lost-rental TWIN, ruling 15), else a
 *   `custom-` uid. A line already carrying one keeps it; any other becomes
 *   `custom-` + its old uid, so a re-key is deterministic and repeatable.
 *
 * Which catalog product a service line may name (a `service` product, never
 * the rental it costs) is the WRITER's check: it needs the product's type.
 *
 * @throws when a `sale` or `rental` line carries a `custom-` uid, which every
 *   schema arm for those types refuses.
 */
export function payableLineUid(line: PayableLineUidFields): string {
  if (line.type === "sale" || line.type === "rental") {
    if (isCustomUid(line.uid)) throw new Error(`payableLineUid: a ${line.type} line names no product`);
    return line.uid;
  }
  if (isCustomUid(line.uid) || isCatalogUid(line.uid)) return line.uid;
  return `${CUSTOM_LINE_PREFIX}${line.uid}`;
}

/**
 * Why a stored payable line's `uid` is not {@link payableLineUid}'s, or `null`:
 * a `sale` or `rental` line's uid is a product's (never `custom-`); a `service`
 * or `replacement` line's names a catalog product or is `custom-`.
 *
 * Attached to every stored purchase line arm and, through `documentItemsIssues`
 * (`schemas/purchase-bill.ts`), to every bill and supplier-credit line.
 */
export function payableLineUidIssue(line: PayableLineUidFields): string | null {
  if (line.type === "sale" || line.type === "rental") {
    return isCustomUid(line.uid) ? `a ${line.type} line's uid is its product's, not ${line.uid}` : null;
  }
  return isCustomUid(line.uid) || isCatalogUid(line.uid)
    ? null
    : `a ${line.type} line's uid names a catalog product or is custom-, not ${line.uid}`;
}

/** {@link payableLineUidIssue} as a stored line arm's refine, at the line's `uid`. */
function storedUidIssue(line: PayableLineUidFields, ctx: z.RefinementCtx): void {
  const message = payableLineUidIssue(line);
  if (message !== null) ctx.addIssue({ code: "custom", path: ["uid"], message });
}

/**
 * Why a line INPUT carries a uid that cannot be its product, or `null`: a
 * `sale` or `rental` input names its product BY its uid, so a `custom-` one is
 * refused. Any `service` or `replacement` input uid is accepted: the writer
 * keeps a catalog one (after checking the product's type) and mints `custom-`
 * for the rest.
 */
export function payableInputUidIssue(line: { type: string; uid: string }): string | null {
  if ((line.type === "sale" || line.type === "rental") && isCustomUid(line.uid)) {
    return `a ${line.type} line names its product by its uid, not ${line.uid}`;
  }
  return null;
}

/**
 * Derive `query_by_products` — the distinct products the items ORDER, in first
 * appearance order. Attribution is not an order and is left out. The one author
 * of the mirror, called by every writer.
 */
export function deriveQueryByProducts(rows: readonly PurchaseRow[]): string[] {
  return [...new Set(purchaseLines(rows).map(purchaseItemProduct).filter((u): u is string => u !== undefined))];
}

/** Derive `query_by_orders` — the distinct union of the rental items' `uid_orders`, in first-seen order. */
export function deriveQueryByOrders(rows: readonly PurchaseRow[]): string[] {
  return [...new Set(purchaseLines(rows).flatMap((i) => (i.type === "rental" ? i.uid_orders : [])))];
}

/** Derive `query_by_item_types` — the distinct LINE types, in first-seen order (dividers are not a type of purchase). */
export function deriveQueryByItemTypes(rows: readonly Pick<PurchaseRow, "type">[]): PurchaseItemTypeType[] {
  return [...new Set(rows.filter(isPurchaseLine).map((i) => i.type as PurchaseItemTypeType))];
}

/**
 * A purchase line named from elsewhere — its purchase and its row identity
 * (`path`), the way a bill line names its purchase line. A report row states
 * which line covered a unit's window with it; nothing STORES it on a unit.
 */
export interface PurchaseLineRef {
  uid_purchase: string;
  path: string[];
}

/** Zod schema for {@link PurchaseLineRef}. */
export const PurchaseLineRefSchema: z.ZodType<PurchaseLineRef> = z.strictObject({
  uid_purchase: FirestoreId,
  path: z.array(ItemUid).min(1),
});

// ── Document ─────────────────────────────────────────────────────

/**
 * A purchase's destination pair — the side-neutral {@link PairCoreType} plus the
 * exchange-leg marker (ruling 81 of the one-document-model plan), with no
 * customer flags or jurisdiction.
 *
 * - `delivery` — where the goods come INTO CFS's hands: the store by default; a
 *   customer's address on a drop ship; the supplier's when CFS collects.
 * - `collection` — on a subrent, where they go BACK: the store by default, or
 *   the supplier's when CFS returns them there. `null` when nothing goes back.
 * - `dates` — the ORDER's shape (api-cloudrun#1469): possession runs
 *   `delivery_start` → `collection_start`, `delivery_end` and `collection_end`
 *   follow their starts (a real window later, api-cloudrun#943), `days_active`
 *   is counted, and `charge_windows` defaults to one window over possession.
 *   Supply reads `delivery_start` → `collection_end`, as a booking's hold does.
 *   A Buy's expected arrival IS its pair's `delivery_start` (C8, which retired
 *   the line `expected_date`): two buys expected on different days sit under
 *   two pairs.
 *   A standing hire states neither collection bound (`+∞` in supply); a pair
 *   with no hire states no dates at all.
 */
export interface PurchaseDestination extends PairCoreType {
  /**
   * Set when this pair is an EXCHANGE leg against another leg of the same
   * purchase — a supplier swapping units mid-hire (ruling 81). The order's
   * `DestinationExchangeType`, the same instance key by key, so the merge and
   * the pair-parity identity hold. Required-nullable, as the order's stored pair:
   * `null` is an ordinary leg.
   */
  exchange: DestinationExchangeType | null;
}

/**
 * Zod schema for {@link PurchaseDestination}. The receipt carries the same pair.
 * The pair-to-pair rule (an exchange names an ordinary leg of this document) is
 * on the ARRAY, `checkExchangePairs`, as on the order.
 */
export const PurchaseDestinationSchema: z.ZodType<PurchaseDestination> = z.strictObject({
  ...PairCore,
  exchange: DestinationPairCore.exchange,
}).superRefine(
  (pair, ctx) => hireOrderIssue(pair.dates, ctx),
);

/**
 * A hire's SUPPLY end (`collection_end`) is not before its start: the rule the
 * stored and the input pair share. Possession's own order (`collection_start`
 * after `delivery_start`) is `applyDateEdit`'s, which every writer runs.
 */
function hireOrderIssue(
  dates: { delivery_start: string | null; collection_end: string | null },
  ctx: z.RefinementCtx,
): void {
  const { delivery_start: start, collection_end: end } = dates;
  if (start !== null && end !== null && Date.parse(end) < Date.parse(start)) {
    ctx.addIssue({ code: "custom", path: ["dates", "collection_end"], message: "a hire ends at or after it starts" });
  }
}

/**
 * The pair a purchase line sits under — the destination divider at `path[0]`
 * — or `undefined` when the document carries no such pair.
 */
export function purchaseLinePair(
  purchase: Pick<Purchase, "destinations">,
  item: Pick<PurchaseItem, "path">,
): PurchaseDestination | undefined {
  return purchase.destinations.find((d) => d.uid === item.path[0]);
}

/**
 * A subrent line's hire window, read off its pair — `{start, end}` with a null
 * `end` open-ended — or `null` when the pair states no start.
 */
export function purchaseHireWindow(
  purchase: Pick<Purchase, "destinations">,
  item: Pick<PurchaseItem, "path">,
): PurchaseItemDates | null {
  const pair = purchaseLinePair(purchase, item);
  if (!pair || pair.dates.delivery_start === null) return null;
  return { start: pair.dates.delivery_start, end: pair.dates.collection_end };
}

/** A purchase order placed with a supplier. */
export interface Purchase {
  uid: string;
  /** Monotonic per-collection sequence (`counters/purchases`). Displayed `PO-n`; stored bare. */
  number: number;
  status: PurchaseStatusType;
  /**
   * Who CFS is buying from — a point-in-time `{uid, name}` snapshot. Every
   * receipt's `Movement.supplier` and every bill's `supplier` must equal it;
   * the writers assert that, since it spans documents.
   */
  counterparty: SupplierSnapshotType;
  /**
   * The store the goods come to (`stores/{uid}`) — the order's key, and REQUIRED
   * where the order's is optional nullable (C8): a purchase always names its
   * store, and tax ORIGIN reads it. A uid only, as on the order; a reader names
   * it from its stores cache.
   */
  uid_store: string;
  /** The day the order was placed. A calendar date. */
  date: string;
  date_fs: FirestoreTimestampType;
  /**
   * What the purchase is FOR, operator-typed, `""` for none — the order's
   * `subject`, on the payable side (owner, 2026-11-11: one model, no divergence
   * by default). It reaches the receipt and the bills by the shared-field merge.
   * `pii: "mask"`: operators type shoot addresses into it on the order.
   */
  subject: string;
  /** The supplier's order or quote number, or `null`. */
  reference: string | null;
  /**
   * The lines under their dividers ({@link PurchaseRow}). Every line sits under
   * a destination divider, and each divider is answered by one pair in
   * {@link Purchase.destinations} (one-document-model Phase 3).
   */
  items: PurchaseRow[];
  /**
   * The purchase's destination pairs ({@link PurchaseDestination}): where the
   * goods arrive (`delivery`) and, for a subrent, where they go back
   * (`collection`), with the hire window on `dates`. One per destination
   * divider, joined by `uid`.
   */
  destinations: PurchaseDestination[];
  /**
   * The order's `totals`, one initiator shape on both sides (one-document-model
   * ruling 62, D5): the sum of the lines' stored money, as `priceDocument`'s
   * stage 5 writes it. `taxes` and `transaction_fees` are always `[]` (the side is
   * exempt, and a purchase has no fee line); `replacement_total_cents` sums the
   * subrent lines' `replacement_cents × quantity`. A time line contributes 0, so
   * `total_cents` here is the committed amount the retired top-level
   * `total_cents` always was (deleted by D5 beta E after its purge, 2026-11-14).
   * Refined against the lines ({@link purchaseTotalsIssues}).
   *
   * Required since D5 beta D (backfilled 2026-11-15: prod 317 of 317, `test` 300
   * of 300, dev through the mirror); every writer states it from `purchaseTotals`.
   */
  totals: InitiatorTotalsType;
  /**
   * Mirror of the products the items order ({@link deriveQueryByProducts}), for
   * "which purchases name this product" as one `array-contains` — the stock
   * rebuild's supply read. Refused when it disagrees with the items.
   */
  query_by_products: string[];
  /** Mirror of the subrent items' `uid_orders` ({@link deriveQueryByOrders}): "which subrents were raised for this order". */
  query_by_orders: string[];
  /**
   * Mirror of the item types ({@link deriveQueryByItemTypes}) — "which
   * purchases hold a subrent" as one `array-contains`, replacing the retired
   * document `kind` (D3).
   */
  query_by_item_types: PurchaseItemTypeType[];
  /**
   * The bills raised against this purchase, co-written by every bill create
   * and void (D5), so the purchase → bill sync can point-get them inside the
   * purchase writer's transaction rather than range-read them. Required since
   * beta B (2026-11-01 census, 308 of 308 prod, 300 of 300 `test`; dev's one
   * dev-native seed purchase repaired): a create states `[]`.
   */
  query_by_bills: string[];
  /**
   * The bills raised against this purchase — `{ uid, number, status }`, the twin
   * of `order.invoices[]` (one-document-model ruling 32): display, Typesense
   * search/sort/filter, and a client read without opening each bill. Its uids
   * are exactly {@link query_by_bills}. Converged wherever a bill's status moves
   * (create, settle, void, close, reopen, the Xero webhook), with an eventarc
   * backstop on `purchase-bills`.
   *
   * Required since the 6e-0a backfill (2026-11-11); a new purchase is born with `[]`.
   */
  bills: Array<{ uid: string; number: number; status: InvoiceStatusType }>;
  /**
   * The supplier credits raised against this purchase — the twin of
   * `order.credit_notes[]`. Its uids are exactly {@link query_by_credits}. A
   * credit names this purchase as its first `sources` entry
   * (`derivePurchaseCreditSources`). Required since the 6e-0a backfill.
   */
  credits: Array<{ uid: string; number: number; status: PurchaseCreditStatusType }>;
  /** Uid list of {@link credits}. */
  query_by_credits: string[];
  /**
   * The purchase's inbound bookings' `breakdown`s summed — the order's
   * `bookings_breakdown`, on the supplier ladder (7a, owner 2026-11-11). Written
   * by the purchase finalize from committed bookings. A SUMMARY only: it adds
   * Buys and Subrents, whose `held` means different things (terminal for a
   * Buy, held for return on a Subrent), so no leg rule reads it; the receipt's
   * `due_at` reads the bookings themselves.
   */
  bookings_breakdown: BookingBreakdown;
  /**
   * The CONTACT who initiated this purchase — the staff member's own contact,
   * filled from the creator's linked contact — or `null`. The receipt copies it
   * unconditionally; see `Order.initiated_by`.
   */
  initiated_by: InitiatorRefType | null;
  /**
   * Every contact this purchase names: each pair endpoint's `contact` and its
   * initiator — the same derivation as an order's (`buildQueryByContacts`,
   * `utils/orders.ts`). The reverse index a contact merge finds documents by.
   * Required and derived (`checkPurchase`). A purchase endpoint is the shared
   * `DocDestinationEndpoint`, so it may name a contact like an order's, and the
   * index must see it or a merge deletes a contact the endpoint still names
   * (api-cloudrun#1659). Compared as a SET: the shared builder keeps a contact
   * once per place it appears.
   */
  query_by_contacts: string[];
  uid_thread?: string;
  version: number;
  created_by: ActorRefType;
  updated_by: ActorRefType;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/** Every contact a purchase names: its pairs' endpoint contacts and its initiator. */
function purchaseContactUids(p: Pick<Purchase, "destinations" | "initiated_by">): string[] {
  const uids: string[] = [];
  for (const d of p.destinations) {
    if (d.delivery.contact) uids.push(d.delivery.contact.uid);
    if (d.collection?.contact) uids.push(d.collection.contact.uid);
  }
  if (p.initiated_by) uids.push(p.initiated_by.uid);
  return uids;
}

/** Set equality, duplicates on either side ignored. */
function sameContactSet(mirror: readonly string[], derived: readonly string[]): boolean {
  const a = new Set(mirror);
  const b = new Set(derived);
  return a.size === b.size && [...a].every((u) => b.has(u));
}

function sameMembers(mirror: readonly string[], derived: readonly string[]): boolean {
  const want = new Set(derived);
  return mirror.length === want.size && mirror.every((u) => want.has(u));
}

/**
 * The row-identity invariants an items array owes every reader (cfs-items),
 * asserted directly rather than through a recompute: each `path` non-empty,
 * self-inclusive, and once per document. A `uid` may repeat across parents.
 */
function itemIdentityIssues(items: readonly { uid: string; path: readonly string[] }[], ctx: z.RefinementCtx): void {
  const paths = new Set<string>();
  items.forEach((item, i) => {
    if (item.path.length === 0 || item.path.at(-1) !== item.uid) {
      ctx.addIssue({ code: "custom", path: ["items", i, "path"], message: "an item's path is self-inclusive: it ends in its own uid" });
    }
    const key = item.path.join("/");
    if (paths.has(key)) {
      ctx.addIssue({ code: "custom", path: ["items", i, "path"], message: "an item's path appears once per document" });
    }
    paths.add(key);
  });
}

function checkPurchase(p: Purchase, ctx: z.RefinementCtx): void {
  itemIdentityIssues(p.items, ctx);
  // Dividers alone order nothing: a purchase orders at least one LINE.
  if (purchaseLines(p.items).length === 0) {
    ctx.addIssue({ code: "custom", path: ["items"], message: "a purchase orders at least one item" });
  }
  checkLeadingDivider("purchase")(p, ctx);
  checkDestinationJoin(p, ctx);
  checkExchangedFor(p, ctx);
  const mirrors = [
    ["query_by_products", p.query_by_products, deriveQueryByProducts(p.items), "the products the items order"],
    ["query_by_orders", p.query_by_orders, deriveQueryByOrders(p.items), "the distinct uid_orders on the subrent items"],
    ["query_by_item_types", p.query_by_item_types, deriveQueryByItemTypes(p.items), "the distinct item types"],
  ] as const;
  for (const [key, mirror, derived, what] of mirrors) {
    if (!sameMembers(mirror, derived)) {
      ctx.addIssue({ code: "custom", path: [key], message: `${key} must list exactly ${what}` });
    }
  }
  if (!sameContactSet(p.query_by_contacts, purchaseContactUids(p))) {
    ctx.addIssue({
      code: "custom",
      path: ["query_by_contacts"],
      message: "query_by_contacts must list exactly the endpoint contacts and the initiating contact",
    });
  }

  for (const issue of purchaseTotalsIssues(p.items, p.totals)) ctx.addIssue({ code: "custom", ...issue });
}

/**
 * Where a purchase's `totals` disagree with its lines (D5): each figure is the
 * sum of the lines' STORED money, as `priceDocument`'s stage 5 sums it — never a
 * re-price. Schema-side because the document refine calls it and `schemas/`
 * cannot import `sumPricedLines`; every step is a sum or an integer product, so
 * nothing rounds. `taxes` and `transaction_fees` are `[]` on the payable side.
 */
export function purchaseTotalsIssues(
  items: readonly PurchaseRow[],
  totals: InitiatorTotalsType,
): { path: (string | number)[]; message: string }[] {
  let subtotal = 0;
  let discounted = 0;
  let replacement = 0;
  for (const line of purchaseLines(items)) {
    subtotal += line.price.subtotal_cents;
    discounted += line.price.subtotal_discounted_cents;
    replacement += (line.price.replacement_cents ?? 0) * line.quantity;
  }
  const want: [keyof InitiatorTotalsType, number][] = [
    ["subtotal_cents", subtotal],
    ["subtotal_discounted_cents", discounted],
    ["discount_amount_cents", subtotal - discounted],
    ["total_cents", discounted],
    ["replacement_total_cents", replacement],
  ];
  const issues: { path: (string | number)[]; message: string }[] = [];
  for (const [key, value] of want) {
    if (totals[key] !== value) {
      issues.push({ path: ["totals", key], message: `totals.${key} ${String(totals[key])} must equal the lines' ${value}` });
    }
  }
  for (const key of ["taxes", "transaction_fees"] as const) {
    if (totals[key].length > 0) {
      issues.push({ path: ["totals", key], message: `totals.${key} is empty on a purchase: the payable side is exempt and has no fee line` });
    }
  }
  return issues;
}

// Root keys a bill or credit shares by NAME with the purchase, each a homonym:
// the bill's number, date and reference are its own, not copies of these.
// Declared so `classifySharedFields(PurchaseSchema, PurchaseBillSchema)` stays
// fail-closed (D5); nothing merges the pair yet.
const homonym = { propagate: false } as const;

/** Zod schema for Purchase. */
export const PurchaseSchema: z.ZodType<Purchase> = z.strictObject({
  uid: FirestoreId.meta(homonym),
  number: z.int().min(1).meta({ column: true, label: "#", linkTo: "purchaseDetail", serverSortVia: "number", ...homonym }),
  status: PurchaseStatusEnum.meta({ column: true, label: "Status", ...homonym }),
  counterparty: SupplierSnapshot.meta({ label: "Supplier", propagate: true }),
  uid_store: FirestoreId.meta({ column: true, label: "Store" }),
  date: chicagoStartOfDay().meta({ serverSortVia: "date_fs", column: true, label: "Date", ...homonym }),
  date_fs: FirestoreTimestamp.meta(homonym),
  // Bare `z.string()`, as on the order, fulfillment and invoice (`tests/subject-parity.test.ts`).
  subject: z.string().meta({ pii: "mask", column: true, label: "Subject", linkTo: "purchaseDetail", propagate: true }),
  reference: z.string().max(200).nullable().meta({ column: true, label: "Reference", ...homonym }),
  // A component (a charge placed under the product it costs, a kit's part)
  // states `zero_priced`, and only a component may be flagged — as on the order,
  // invoice, fulfillment and receipt (C15 item 1). The writer refused both
  // before; this is what lets a corpus re-parse see a stored violation.
  items: z.array(PurchaseRowSchema).min(1).meta({ label: "Item" }).superRefine(checkZeroPricedComponents),
  destinations: z.array(PurchaseDestinationSchema).min(1).superRefine(checkExchangePairs).meta({ label: "Destination" }),
  // The initiator's totals, `derived` as the order's are (which also tags the key
  // the bill shares by name). Required since beta D.
  totals: InitiatorTotals.meta({ derived: true }),
  query_by_products: z.array(FirestoreId).meta({ derived: true }),
  query_by_orders: z.array(FirestoreId).meta({ derived: true }),
  query_by_item_types: z.array(PurchaseItemTypeEnum).meta({ derived: true }),
  query_by_bills: z.array(FirestoreId).meta({ derived: true }),
  // 6e-0a (ruling 32): required once the backfill stated them everywhere.
  bills: z.array(z.strictObject({
    uid: FirestoreId,
    number: z.int().meta({ column: true, label: "#" }),
    status: InvoiceStatusEnum.meta({ column: true, label: "Status" }),
  })).meta({ label: "Bill" }),
  credits: z.array(z.strictObject({
    uid: FirestoreId,
    number: z.int().meta({ column: true, label: "#" }),
    status: PurchaseCreditStatusEnum.meta({ column: true, label: "Status" }),
  })).meta({ label: "Supplier Credit" }),
  query_by_credits: z.array(FirestoreId).meta({ derived: true }),
  // The inbound bookings' breakdowns summed, the order's `bookings_breakdown`
  // twin (7a, owner 2026-11-11). Written by `finalize-purchase`; a summary for
  // display, never a leg rule (it sums Buys and Subrents, whose keys differ).
  bookings_breakdown: InboundBreakdownSchema.meta({ derived: true }),
  // Copied to the receipt unconditionally (it decides access), so a homonym for the merge.
  initiated_by: InitiatorRef.nullable().meta({ column: true, label: "Initiated By", ...homonym }),
  query_by_contacts: z.array(FirestoreId).meta({ derived: true }),
  uid_thread: ThreadId.optional().meta(homonym),
  version: z.int().min(0).default(0).meta(homonym),
  created_by: ActorRef.meta({ column: true, label: "Created By", ...homonym }),
  updated_by: ActorRef.meta({ column: true, label: "Updated By", ...homonym }),
  // `.meta()` clones, so the shared `TimestampFields` instances stay untagged —
  // the order schema's spelling of the same homonym.
  created_at: TimestampFields.created_at.meta(homonym),
  updated_at: TimestampFields.updated_at.meta(homonym),
}).superRefine(checkPurchase).meta({
  title: "Purchase",
  collection: "purchases",
  displayDefaults: {
    columns: ["number", "date", "counterparty.path", "subject", "status", "totals.total_cents"],
    filters: { status: [] },
    sort: { column: "number", direction: "desc" },
    groupBy: [
      { field: null, label: "None" },
      { field: "status", label: "Status", kind: "enum" },
    ],
  },
});

// ── Inputs ───────────────────────────────────────────────────────

/**
 * One landed cost as the operator states it on a buy item. `quantity` and
 * `received_at_entry` are the server's, stamped from the stored item.
 *
 * `uid` names a stored entry to keep or edit. A uid the item does not hold
 * is a NEW entry stored under it (the manager mints one as it adds the entry, so
 * a re-send before the Firestore echo is the same entry), and absent mints one
 * server-side. Splitting one amount across several items is
 * `allocateLandedCostCents` (`@cfs/core/utils/purchases`), run by the client so
 * the preview it shows is the split it sends.
 */
export interface PurchaseLandedCostInputType {
  uid?: string;
  description: string;
  amount_cents: number;
  uid_purchase_bill: string | null;
}

/** Zod schema for PurchaseLandedCostInputType. */
export const PurchaseLandedCostInput: z.ZodType<PurchaseLandedCostInputType> = z.object({
  // Absent MINTS a new entry: creation, not a fallback (the stored entry requires it).
  uid: z.uuid().optional(),
  description: z.string().min(1).max(200),
  amount_cents: z.int().min(1),
  // Required, `null` until a bill prices it (ruling 204).
  uid_purchase_bill: FirestoreId.nullable(),
});

/**
 * How an operator prices an item input (ruling 1, 7). **Every key stated**
 * (ruling 204): an omitted key is a 400, never a writer default or a keep.
 *
 * - `price_formula` — the formula, as a STORED line carries it (ruling 204 R3:
 *   one spelling on both sides; only its `uid` is read, the writer re-derives
 *   the name and basis). The client states it: a new line takes the catalog's
 *   (manager behaviour), never a server fill. `uid_price_formula` is retired: a
 *   400 if sent, never stripped (a stripped formula would fall to a default).
 * - `rates` — the line's rates; `[]` on a STATED line.
 * - `discount` — a supplier discount, `{ rate, type }`; the writer computes its
 *   `amount_cents`. On a flat line `amount_cents` is then the GROSS the
 *   operator states, and the stored amount is net of the discount.
 */
export interface PurchaseLinePriceInputType {
  price_formula: PriceFormulaRef;
  /** Retired (ruling 204 R3) — present is a 400. */
  uid_price_formula?: never;
  rates: RateSnapshotType[];
  discount: DiscountInputType | null;
  /** What this supplier charges CFS for a lost unit. A subrent line only; `null` elsewhere. */
  replacement_cents: number | null;
  /**
   * The line's GROSS over its quantity (ruling 39): the one money input of a
   * flat STATED line, its stored `amount_cents` derived from it. `null` on a
   * RATE line. A stored line's `amount_cents` echoed back is stripped: it is
   * derived.
   */
  stated_cents: number | null;
}

/**
 * The keys every item input carries. `uid` is the line's product's uid on a
 * line naming one (refined on each arm, {@link payableInputUidIssue}), and the
 * row's identity is its `path`: an update pairs rows with the stored ones by
 * path, then by uid and ancestry, as an order's does. Both `uid` and `path` are
 * required: the uid is the path's last segment.
 *
 * **Every key is stated** (ruling 204, creates too, R4): an omitted key is a
 * 400 naming the row and the key; a clear is an explicit `null` or `[]`.
 *
 * `uid_tracking_category` takes the SAME rule as an order or invoice line's
 * (`resolveLinePosting`, `api-cloudrun/src/lib/lineDenorms.ts`): `null` returns
 * it to the product's category — never "untracked"; a uid SETS it and must name
 * a live category. `ledger_account` is REQUIRED on every counted line (ruling
 * 204 S15): there is no writer default and no server fill. "Default to the
 * catalog" is the CLIENT's behaviour — the manager pre-fills the product's
 * account (or, for a charge placed under a row, that row's, ruling 74) and the
 * operator may override it before saving. `null` is legal only on an uncounted
 * kit header (`sale`/`rental` arms). Whichever account is stated, the arm's
 * {@link payablePostingIssues} class binds.
 *
 * `uid_tax_class_override` `null` clears it. The line's `uid_tax_class` is the
 * writer's, stamped from its type's default class.
 */
interface PurchaseItemInputBase {
  uid: string;
  /** The row's identity, its last segment the `uid`; the first names the pair it sits under. */
  path: string[];
  description: string;
  /** A kit component's flag, as on an order line's input; `null` off a kit. */
  zero_priced: boolean | null;
  /** A kit component's ratio to its direct parent; `null` off a kit. */
  quantity_per_parent: number | null;
  uid_tracking_category: string | null;
  uid_tax_class_override: string | null;
  price: PurchaseLinePriceInputType;
}

/** A sale (Buy) item as an operator orders it — the buckets are the server's. */
export interface PurchaseSaleItemInputType extends PurchaseItemInputBase {
  type: "sale";
  quantity: number;
  /** `null` only on an uncounted kit header (ruling 204 S15); every counted line states its account. */
  ledger_account: COACodeType | null;
  /**
   * The item's WHOLE landed-cost set, `[]` for none (ruling 204). A stored entry
   * missing from it is removed, which the writer refuses once a receipt has
   * priced it.
   */
  landed_costs: PurchaseLandedCostInputType[];
}

/**
 * A rental (Subrent) item as an operator orders it. A flat line states its gross
 * as `price.stated_cents`; a time line states `null`. Its hire window is its pair's dates, stated on
 * `destinations[]`, never on the line (one-document-model Phase 5b).
 */
export interface PurchaseRentalItemInputType extends PurchaseItemInputBase {
  type: "rental";
  quantity: number;
  /** `null` only on an uncounted kit header (ruling 204 S15); every counted line states its account. */
  ledger_account: COACodeType | null;
  /** The orders the item was raised for; `[]` for none. */
  uid_orders: string[];
  /** @see {@link PurchaseRentalItem.exchanged_for}. A stripping list ({@link ExchangedForListInput}); `[]` off an exchange line. */
  exchanged_for: ExchangedForEntryType[];
  /** Retired — see `retiredUnitsKey`. Present is a 400. */
  uid_units?: never;
}

/**
 * A service (Charge) item as an operator raises it. Its account is the
 * operator's, except that a charge PLACED under a line and stating none takes
 * that line's (ruling 74); see {@link PurchaseItemInputBase}.
 */
export interface PurchaseServiceItemInputType extends PurchaseItemInputBase {
  type: "service";
  name: string;
  quantity: number;
  /** Required (ruling 204 S15): the client states it, pre-filled from the catalog or the row the charge is placed under. */
  ledger_account: COACodeType;
  /** Retired — see `retiredUnitsKey`. Present is a 400. */
  uid_units?: never;
}

/**
 * A replacement item as an operator raises it: a {@link PurchaseServiceItemInputType}
 * naming its record(s) in `out_of_service`. Its uid names the lost rental's twin
 * when the writer derives one (ruling 15), else the writer mints `custom-`.
 */
export interface PurchaseReplacementItemInputType extends Omit<PurchaseServiceItemInputType, "type"> {
  type: "replacement";
  /** Shares sum to `quantity`. */
  out_of_service: OutOfServiceEntryType[];
}

/** Union of every item input arm. */
export type PurchaseItemInputType =
  | PurchaseSaleItemInputType
  | PurchaseRentalItemInputType
  | PurchaseServiceItemInputType
  | PurchaseReplacementItemInputType;

/**
 * A key retired from an input, declared only so a payload still carrying it is
 * REFUSED rather than stripped (the input is a stripping `z.object`). Same shape
 * as `retiredKey` in `schemas/booking.ts`, including its OpenAPI meta.
 */
function retiredInputKey(key: string, why: string) {
  return z.never({ error: `"${key}" is retired: ${why}` })
    .meta({ type: "null", not: {}, description: `Retired: ${why}. Present is a 400.` })
    .optional();
}

const PurchaseLinePriceInput: z.ZodType<PurchaseLinePriceInputType> = z.object({
  price_formula: PriceFormulaRefInput,
  uid_price_formula: retiredInputKey(
    "uid_price_formula",
    "name the formula as a stored line does, price.price_formula (ruling 204 R3)",
  ),
  rates: z.array(z.object({ rate_key: RateKey, amount_cents: z.int().min(0) })),
  discount: DiscountInput.nullable(),
  replacement_cents: z.int().nullable(),
  stated_cents: z.int().min(0).nullable(),
});
const inputHead = {
  uid: ItemUid,
  path: z.array(ItemUid).min(1),
  description: LineItemCore.description,
  zero_priced: z.boolean().nullable(),
  quantity_per_parent: z.number().min(0).nullable(),
  uid_tracking_category: FirestoreId.nullable(),
  uid_tax_class_override: FirestoreId.nullable(),
  price: PurchaseLinePriceInput,
};

/**
 * A purchase line input's money (ruling 39; ruling 189 retired core beta B's
 * "a Buy line states its gross"): a Buy line is always flat, so it states its
 * gross (`price.stated_cents`, a STATED line) or the rates it prices from (a
 * RATE line, the AR flat line's shape). The other arms may state `null` (a time
 * line) or omit it.
 */
export function payableInputStatedIssues(
  item: { type: string; price?: { stated_cents?: number | null; rates?: readonly unknown[] } },
): { path: (string | number)[]; message: string }[] {
  if (item.type === "sale" && (item.price?.stated_cents ?? null) === null && (item.price?.rates?.length ?? 0) === 0) {
    return [{ path: ["price", "stated_cents"], message: "a Buy line states its gross or the rates it prices from" }];
  }
  return [];
}

function inputPostingIssue(
  item: {
    type: SharedLineType;
    ledger_account: number | null;
    price: PurchaseLinePriceInputType;
  },
  ctx: z.RefinementCtx,
): void {
  addIssues(payableInputStatedIssues(item), ctx);
  addIssues(payablePostingIssues(item.type, item.ledger_account, "initiator"), ctx);
  if (item.type !== "rental" && item.price?.replacement_cents != null) {
    ctx.addIssue({ code: "custom", path: ["price", "replacement_cents"], message: "only a subrent line states a replacement" });
  }
}

/**
 * `uid_units` on a line input, declared only so a payload still carrying it is
 * REFUSED rather than stripped. The input is a stripping `z.object`, so without
 * this a client naming units would get a 200 and a line that names nothing.
 * A charge lost it to ruling 73 (2026-11-11), a Subrent to ruling 79
 * (2026-11-12): a purchase line names no units, as an order line names none;
 * units are named at the custody step and held on the inbound booking. Same
 * shape as `retiredKey` in `schemas/booking.ts`, including the OpenAPI meta its
 * comment explains.
 */
function retiredUnitsKey(why: string) {
  return retiredInputKey("uid_units", why);
}

const noCustodyInput = {
  ...inputHead,
  name: LineItemCore.name,
  quantity: z.int().min(1),
  // Required, not nullable (ruling 204 S15): `null` is a kit header's, and a
  // charge is never one. The client states it, pre-filled from the catalog.
  ledger_account: PayableAccountCode,
  uid_units: retiredUnitsKey("a charge names no units; place it under the product row it costs"),
};

/** A line input names its product by its uid ({@link payableInputUidIssue}). */
function inputUidIssue(item: { type: string; uid: string }, ctx: z.RefinementCtx): void {
  const message = payableInputUidIssue(item);
  if (message !== null) ctx.addIssue({ code: "custom", path: ["uid"], message });
}

function noCustodyInputIssues(
  item: PurchaseServiceItemInputType | PurchaseReplacementItemInputType,
  ctx: z.RefinementCtx,
): void {
  inputPostingIssue(item, ctx);
  inputUidIssue(item, ctx);
}

// Un-annotated so both unions below can list them flat: an annotated union cannot
// nest inside another discriminated union (`order.ts`'s `OrderItem` arms).
const saleItemInputArm = z.object({
  type: z.literal("sale"),
  ...inputHead,
  quantity: z.int().min(1),
  ledger_account: PayableAccountCode.nullable(),
  landed_costs: z.array(PurchaseLandedCostInput),
}).superRefine((item, ctx) => {
  inputPostingIssue(item, ctx);
  inputUidIssue(item, ctx);
  const named = new Set<string>();
  item.landed_costs.forEach((entry, k) => {
    if (entry.uid === undefined) return;
    if (named.has(entry.uid)) {
      ctx.addIssue({ code: "custom", path: ["landed_costs", k, "uid"], message: "a landed cost uid appears once per item" });
    }
    named.add(entry.uid);
  });
});

const rentalItemInputArm = z.object({
  type: z.literal("rental"),
  ...inputHead,
  quantity: z.int().min(1),
  ledger_account: PayableAccountCode.nullable(),
  uid_orders: z.array(FirestoreId),
  exchanged_for: ExchangedForListInput,
  uid_units: retiredUnitsKey("a purchase line names no units; name them on the receipt's custody step"),
}).superRefine((item, ctx) => {
  inputPostingIssue(item, ctx);
  inputUidIssue(item, ctx);
});

const serviceItemInputArm = z.object({ type: z.literal("service"), ...noCustodyInput })
  .superRefine((item, ctx) => noCustodyInputIssues(item, ctx));

const replacementItemInputArm = z.object({
  type: z.literal("replacement"),
  ...noCustodyInput,
  out_of_service: OutOfServiceListInput.meta({ seed: false }),
}).superRefine((item, ctx) => {
  noCustodyInputIssues(item, ctx);
  for (const [path, message] of outOfServiceLinkIssues(item)) {
    ctx.addIssue({ code: "custom", path, message });
  }
});

/** Zod schema for PurchaseItemInputType — non-strict arms, so extra keys strip. */
export const PurchaseItemInput: z.ZodType<PurchaseItemInputType> = z.discriminatedUnion("type", [
  saleItemInputArm,
  rentalItemInputArm,
  serviceItemInputArm,
  replacementItemInputArm,
]);

/** A divider row as a client sends it on a purchase. */
/** A divider row of a purchase's input: every key stated (ruling 204 Q7); `""` is a value. */
interface PurchaseDividerInputBase {
  uid: string;
  path: string[];
  name: string;
  description: string;
}

/** A destination divider as a client sends it on a purchase; `uid` is its pair's. */
export interface PurchaseDestinationRowInputType extends PurchaseDividerInputBase {
  type: "destination";
}

/** A group divider as a client sends it on a purchase. */
export interface PurchaseGroupRowInputType extends PurchaseDividerInputBase {
  type: "group";
}

/** One row of a purchase's `items` input: a line, or one of the two dividers. */
export type PurchaseRowInputType =
  | PurchaseItemInputType
  | PurchaseDestinationRowInputType
  | PurchaseGroupRowInputType;

// Stripping `z.object`s, as the bill's are: the strict order and invoice divider
// arms are a ruling for those two documents, and `tests/input-strictness.test.ts`
// refuses a new strict input node. `uid` is `z.uuid()`, the stored arm's type;
// `ItemUid` would parse here and then fail at storage. Name bounds are the stored
// arms' (`_dividers.ts`).
const destinationRowInputArm = z.object({
  type: z.literal("destination"),
  uid: z.uuid(),
  path: z.array(ItemUid).min(1),
  name: z.string().max(200).meta({ pii: "mask" }),
  description: z.string().meta({ pii: "none" }),
});

const groupRowInputArm = z.object({
  type: z.literal("group"),
  uid: z.uuid(),
  path: z.array(ItemUid).min(1),
  name: z.string().min(1).max(100).meta({ pii: "none" }),
  description: z.string().meta({ pii: "none" }),
});

/**
 * Zod schema for {@link PurchaseRowInputType}. Line arms first, because
 * `getInitialValues` resolves a union by its first arm.
 */
export const PurchaseRowInput: z.ZodType<PurchaseRowInputType> = z.discriminatedUnion("type", [
  saleItemInputArm,
  rentalItemInputArm,
  serviceItemInputArm,
  replacementItemInputArm,
  destinationRowInputArm,
  groupRowInputArm,
]);

/**
 * A destination pair as a client sends it to a purchase: the side-neutral
 * {@link PairInputCore} and a required `uid`, its destination divider's.
 *
 * The input twin of {@link PurchaseDestination}, in the order's date shape:
 * `dates.delivery_start` → `dates.collection_start` is a subrent's hire
 * (possession), `collection_end` its supply end, and `charge_windows` what a
 * time line meters.
 *
 * `delivery` is required and `collection` required-nullable, as on an order:
 * `null` is no return leg, and the store is stated as `uid: null`.
 */
export interface PurchaseDestinationInputType {
  uid: string;
  dates: OrderDatesType;
  delivery: DestinationEndpointType;
  collection: DestinationEndpointType | null;
  /** @see {@link PurchaseDestination.exchange}. Optional on input: the writer stamps `null`. */
  exchange?: DestinationExchangeType | null;
}

/**
 * Zod schema for {@link PurchaseDestinationInputType}. `OrderDates` checks no
 * boundary against another, so the collection bounds are both-or-neither here:
 * a `collection_end` left null reads as `+∞` supply, so a stated
 * `collection_start` obliges an end; and a stated `collection_end` obliges a
 * `collection_start`.
 *
 * ⚠️ **The second half refuses the retired hire shape** (`delivery_start` →
 * `collection_end`, the rest null) rather than translating it — no backwards
 * compatibility (owner, api-cloudrun#1469). Accepted, that body would store a
 * hire with no possession end, no charge window and nothing for a time line to
 * meter. The order and invoice inputs carry no such cross-field rule; this one
 * exists only so an old client fails loudly.
 */
export const PurchaseDestinationInput: z.ZodType<PurchaseDestinationInputType> = z.object({
  uid: z.uuid(),
  ...PairInputCore,
  exchange: DestinationPairInputCore.exchange,
}).superRefine(purchaseDestinationInputIssues);

/** The rules a payable pair input carries, shared with a bill's pair input. */
export function purchaseDestinationInputIssues(
  pair: Pick<PurchaseDestinationInputType, "dates">,
  ctx: z.RefinementCtx,
): void {
  hireOrderIssue(pair.dates, ctx);
  const { collection_start: start, collection_end: end } = pair.dates;
  if (start === null) {
    if (end !== null) {
      ctx.addIssue({ code: "custom", path: ["dates", "collection_start"], message: "a hire with a collection end states its collection start" });
    }
    return;
  }
  if (end === null) {
    ctx.addIssue({ code: "custom", path: ["dates", "collection_end"], message: "a hire with a collection start states its end" });
  } else if (Date.parse(end) < Date.parse(start)) {
    ctx.addIssue({ code: "custom", path: ["dates", "collection_end"], message: "a hire ends at or after its collection starts" });
  }
}

/**
 * A row named twice in one write is ambiguous: which one is kept? Keyed on the
 * PATH, the row identity: a line's uid is its product's (W4K), and one product
 * legitimately sits in two groups or under two pairs.
 */
function uniqueRowPaths(items: readonly { path: readonly string[] }[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  items.forEach((item, i) => {
    const key = item.path.join("/");
    if (seen.has(key)) {
      ctx.addIssue({ code: "custom", path: ["items", i, "path"], message: "a row path appears once per write" });
    }
    seen.add(key);
  });
}

/**
 * The whole-array rules a purchase's `items` input carries: it leads with a
 * destination divider, and holds a line.
 *
 * ⚠️ **The leading-divider rule is also what refuses an old flat body.** A line's
 * arm strips, so a stale `dates` is dropped rather than refused, and only this
 * refine and the required `path` stop a hire window being lost silently. Neither
 * may be relaxed.
 */
function purchaseRowsIssues(items: readonly PurchaseRowInputType[], ctx: z.RefinementCtx): void {
  uniqueRowPaths(items, ctx);
  for (const v of leadingDividerViolations(items, "purchase", false)) {
    ctx.addIssue({
      code: "custom",
      path: ["items", 0, "type"],
      message: `a purchase must lead with a ${v.expected} divider, not ${v.found ?? "an untyped row"}`,
    });
  }
  if (items.length > 0 && items.every((row) => row.type === "destination" || row.type === "group")) {
    ctx.addIssue({ code: "custom", path: ["items"], message: "a purchase holds at least one line" });
  }
}

/**
 * Input for creating a purchase.
 *
 * `counterparty` is the supplier's uid only — the server resolves the name, as
 * `CreateTransactionInput.supplier` does, so a snapshot never disagrees with
 * its document. `uid_store` is stored as sent. Items of any arm may mix (D3).
 *
 * ⚠️ **`store` → `uid_store` (C8) has no safe order between the API and the
 * manager**: a required key on a stripping input. It ships under the 7a
 * window's manager freeze.
 */
export interface CreatePurchaseInputType {
  counterparty: { uid: string };
  /**
   * A new purchase starts in a PLAN status: `draft`, `quoted` (an RFQ) or
   * `committed` (`INITIATOR_CREATE_STATUSES`, shared with the order; ruling
   * 228). `active` / `complete` are read off custody, which a new purchase has
   * none of.
   */
  status: InitiatorCreateStatus;
  uid_store: string;
  date: string;
  subject?: string;
  reference?: string | null;
  /** The initiating contact; the writer reads only `uid`, re-derives `name`, and states `?? null`. */
  initiated_by?: InitiatorRefType | null;
  /**
   * The whole array in its order: dividers and lines. `computeItemPaths` authors
   * each stored path from the rows' positions and parents.
   */
  items: PurchaseRowInputType[];
  /** One per destination divider, joined `pair.uid === divider.uid`. */
  destinations: PurchaseDestinationInputType[];
  /**
   * One per operator action, client-minted OUTSIDE any retry loop. The purchase
   * id is derived from it (`derivedId("purchase:{uuid_session}")`), so a retried
   * create lands on the same document.
   */
  uuid_session: string;
}

/** Zod schema for CreatePurchaseInputType. */
export const CreatePurchaseInput: z.ZodType<CreatePurchaseInputType> = z.object({
  counterparty: z.object({ uid: FirestoreId }),
  status: z.enum(INITIATOR_CREATE_STATUSES),
  uid_store: FirestoreId,
  date: chicagoStartOfDay(),
  subject: z.string().optional(),
  reference: z.string().max(200).nullable().optional(),
  initiated_by: InitiatorRefInput.nullable().optional(),
  items: z.array(PurchaseRowInput).min(1),
  destinations: z.array(PurchaseDestinationInput).min(1, "At least one destination is required"),
  uuid_session: z.uuid(),
}).superRefine((p, ctx) => purchaseRowsIssues(p.items, ctx));

/**
 * Input for amending a purchase — a PATCH.
 *
 * `items`, when present, is the complete next array of dividers and lines, paired
 * with the stored rows by path (then uid and ancestry, `pairItemsAcrossRebuild`),
 * never by uid alone: a line's uid is its product's. A stored item absent from it is removed. A named item may not
 * change `type`. A line may be removed, or cut below what is received or billed
 * (custody unification rulings 229, 323): a receipt row the warehouse has handled
 * stays as it stands, and the difference is surfaced. On a buy the writer refuses
 * to change the UNIT COST once it has any receipt (ruling 289): received units
 * keep the cost they were journalled at. That is a cross-document fact the writer
 * holds, so it is not refined here.
 *
 * ⚠️ **A SUBRENT item's price is not frozen by a receipt**, because its receipts
 * carry no cost (`subrent_in` is cost-forbidden). So on a subrent the writer lets
 * `amount_cents` and its pair's `dates.collection_end` move after receipt — a
 * paid hire extension.
 *
 * `destinations`, when present, states the listed pairs. Absent keeps every
 * stored pair as it is.
 */
export interface UpdatePurchaseInputType {
  /**
   * A manual status move, gated server-side by
   * `isValidInitiatorStatusTransition` as the order's is (ruling 228).
   */
  status?: PurchaseStatusType;
  /**
   * Change the supplier, by uid, as `UpdateOrderInput.counterparty` changes an
   * order's organization (owner, 2026-12-06). The receipt, the return card and
   * each bill that has not overridden it follow; movements already journalled
   * keep the supplier they were made with.
   */
  counterparty?: { uid: string };
  date?: string;
  subject?: string;
  reference?: string | null;
  /** The initiating contact; the writer reads only `uid`, re-derives `name`, and states `?? null`. */
  initiated_by?: InitiatorRefType | null;
  items?: PurchaseRowInputType[];
  destinations?: PurchaseDestinationInputType[];
  version: number;
}

/** Zod schema for UpdatePurchaseInputType. */
export const UpdatePurchaseInput: z.ZodType<UpdatePurchaseInputType> = z.object({
  status: PurchaseStatusEnum.optional(),
  counterparty: z.object({ uid: FirestoreId }).optional(),
  date: chicagoStartOfDay().optional(),
  subject: z.string().optional(),
  reference: z.string().max(200).nullable().optional(),
  initiated_by: InitiatorRefInput.nullable().optional(),
  items: z.array(PurchaseRowInput).min(1).optional(),
  destinations: z.array(PurchaseDestinationInput).min(1, "At least one destination is required").optional(),
  version: z.int().min(0),
}).superRefine((p, ctx) => {
  if (p.items) purchaseRowsIssues(p.items, ctx);
});

// ── Subrent extension input (one-document-model ruling 57) ───────

/** One row of a subrent extension: the units of one leg-A subrent row CFS keeps. */
export interface ExtendSubrentLineType {
  /** The row's CURRENT path on leg A. */
  path: string[];
  /** Units to move onto leg B; at most the row's quantity, and at most what is `held` on A. */
  quantity: number;
  /**
   * Which units CFS keeps, on a `serialized` product: exactly `quantity` numbers,
   * each in leg A's inbound booking `units.held`. Required for a serialized
   * product and refused for any other (the operator picks, the server never
   * infers; serial-tracking D3).
   */
  units?: number[];
  /**
   * What the supplier charges for the extension on a FLAT line, integer cents,
   * on top of the moved units' share of the line's amount (owner, 2026-11-12:
   * "split, then add"). Required on a flat line (0 is a free extension) and
   * refused on a time line, whose rates meter leg B's window as an order's do.
   */
  extension_cents?: number;
}

/**
 * The body of `POST /purchases/{uid}/extensions`: CFS keeps some of a subrent
 * leg's units past the supplier's collection (ruling 57, the twin of
 * {@link ExtendRentalInputType} on an order).
 *
 * The write mints leg B (A's delivery, the new collection), moves each row's
 * `quantity` from A to B and rebooks the units' custody from A's inbound booking
 * to B's (`subrent_rebook_out` / `subrent_rebook_in`), so the bill meters each
 * window. A flat line's amount is split at the partition (A keeps the share of
 * its remaining units, B takes the moved units' share, each rounded on the
 * cumulative amount so they sum to the original) and B adds `extension_cents`.
 *
 * Its own schema rather than the order's: `extension_cents` has no order
 * meaning, since an order line is always priced by its rates. Undo takes
 * {@link UndoRentalExtensionInput} unchanged (the version alone).
 *
 * A `z.object`, as the order's: an api older than a field strips it.
 */
export interface ExtendSubrentInputType {
  /** Leg A: the pair whose units CFS keeps. */
  uid_pair_from: string;
  /** Where the supplier collects the new leg from; `null` is leg A's own collection endpoint. */
  collection: DestinationEndpointType | null;
  /** The new collection; it must be later than leg A's. */
  collection_start: string;
  /** Defaults to `collection_start`. */
  collection_end?: string | null;
  lines: ExtendSubrentLineType[];
  /** The purchase's version, as for `PUT /purchases/{uid}`. */
  version: number;
}

/** Zod schema for {@link ExtendSubrentInputType}. */
export const ExtendSubrentInput: z.ZodType<ExtendSubrentInputType> = z.object({
  uid_pair_from: z.uuid(),
  collection: DestinationEndpoint.nullable(),
  collection_start: chicagoInstant(),
  collection_end: chicagoInstant().nullable().optional(),
  lines: z.array(
    z.object({
      path: z.array(z.string()).min(2),
      quantity: z.int().min(1),
      units: UnitSet.optional(),
      extension_cents: z.int().min(0).optional(),
    }).refine((l) => l.units === undefined || l.units.length === l.quantity, {
      message: "a line that names units names exactly `quantity` of them",
      path: ["units"],
    }),
  ).min(1),
  version: z.int().min(0),
});
