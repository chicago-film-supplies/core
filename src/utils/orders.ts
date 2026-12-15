/**
 * Shared order utility functions for CFS applications.
 * Includes pricing calculations, item consolidation, and destination grouping.
 *
 * Stored money is integer cents. A document is priced by `priceDocument`
 * (`@cfs/core/utils/price-document`); this module holds the per-line pricers it
 * composes, and the audit oracle {@link rederiveDocumentTotalsForAudit}.
 *
 * @module
 */

import type {
  COACodeType,
  ExchangedForEntryType,
  DiscountType,
  PriceModifierType,
  OrderDocTotalsType,
  OrderDocItemPriceType,
  InvoiceDocItemPriceType,
  OrderDocDatesType,
  DestinationType,
  DocDestinationType,
  DocDestinationEndpointType,
  JurisdictionType,
  OrderDocDestinationItemType,
  FirestoreTimestampType,
  ConsolidatedItemType,
  GroupPathType,
  ItemTypeType,
  PriceFormulaRef,
  PreTaxItemType,
  FromTotalItemType,
  RateType,
  TaxRefType,
  XeroTaxComponentType,
  BookingBreakdown,
  OrderStatusType,
} from "../schemas/mod.ts";
import isEqual from "lodash-es/isEqual";
import {
  TERMINAL_ORDER_STATUSES,
  DOC_LINE_ITEM_TYPES,
  hasCollectionLine,
  isCollectionLineType,
  itemContract,
  legDirectionFromBreakdown,
  zeroPricedFlaggedNonComponents,
} from "../schemas/mod.ts";
import { componentSignatureHash } from "./booking-id.ts";
import { closestAncestor } from "./item-pairing.ts";
import { applyDateEdit, type ChargeDates, chargeWindowBusinessDays, chargeWindowsOf, toChicagoYmd } from "./dates.ts";
import { formulaPartMoney, lineKindOf, type RateSnapshot, statedLineSubtotals, type TierCount } from "./price-formulas.ts";

// A stated line's Unit Price, for the document templates (`it.orders` /
// `it.invoices` reach this module's exports, not `utils/price-formulas`).
export { statedUnitGrossCents } from "./price-formulas.ts";
import {
  fromCents,
  roundDivHalfAwayFromZero,
  roundDivHalfUp,
  toCentsBig,
} from "./money.ts";

// ── Types ────────────────────────────────────────────────────────

/** @see {@link DiscountType} from `@cfs/core/schemas` */
export type Discount = DiscountType;

/** @see {@link PriceModifierType} from `@cfs/core/schemas` */
export type PriceModifier = PriceModifierType;

/**
 * @see {@link OrderDocItemPriceType} from `@cfs/core/schemas` — the shadow every
 * priced grain's line price satisfies. `replacement_cents` and `base_percent`
 * are not on every grain's price (an invoice line has no replacement, a payable
 * line no percent fee), so the shadow keeps them optional; each stored schema
 * requires its own keys (ruling 204).
 */
export type PriceObject = Omit<OrderDocItemPriceType, "replacement_cents" | "base_percent"> & {
  replacement_cents?: number | null;
  base_percent?: number | null;
};

/**
 * A tax RATE in the pricing shape — what `pricingTaxesOf` projects the
 * `taxes-codes` × `taxes-rates` catalog to, one entry per rate named by its code.
 *
 * It is structural, not a stored document: the `taxes` collection it was once a
 * subset of is retired (api-cloudrun#993). Only `uid`/`name`/`rate`/`type` are
 * required — those are what the pricing helpers read. Everything else is
 * resolution metadata that only the Xero boundary touches, and it stays optional
 * so partial `Tax` literals in tests and callers keep type-checking.
 *
 * ⚠️ **`applied_from`/`applied_to` stay optional HERE while being required on
 * `TaxRate`.** The class resolver reads windows off `TaxRate`, never off this
 * shape; a partial literal in a test is allowed to omit them, a stored rate is
 * not.
 */
export interface Tax {
  uid: string;
  name: string;
  rate: number;
  type: RateType;
  applied_from?: string;
  applied_to?: string | null;
  effective_from?: string | null;
  /** The code's jurisdiction (`pricingTaxesOf`). */
  jurisdiction?: JurisdictionType | null;
  xero_tax_type?: string | null;
  xero_account_code?: number | null;
  xero_item_code?: string | null;
  xero_components?: XeroTaxComponentType[];
}

/**
 * A single item in an order/invoice/fulfillment array — product, divider,
 * surcharge or fee.
 *
 * A structural supertype, not a shadow of the real unions. Every member of
 * `OrderDocItemType`, `InvoiceDocItemType` and `FulfillmentItemType` is
 * assignable to it, so a caller holding real doc items passes them straight in
 * and the generic helpers (`computeItemPaths`, `getItemSubtreeRange`, …) hand
 * back the caller's own type. It exists because the manager also calls these
 * helpers on STAGED, mid-edit items that are not yet valid doc items — narrowing
 * the helpers to the doc unions would force those callers back into casts.
 *
 * `type` is `ItemTypeType`, NOT `string`. That is the difference between a
 * supertype and a hole: the pricing and billability predicates all resolve
 * through `ITEM_CONTRACTS`, and a `string` here made "a type with no contract" a
 * reachable state for every one of them. The runtime guards still handle it —
 * these items come off Firestore documents — but no caller can construct it.
 *
 * Member-specific fields are still reached through the type guards
 * (`isPriceableItem`, `isPreTaxItem`, `isTransactionFeeItem`).
 */
export interface LineItem {
  uid: string;
  name: string;
  type: ItemTypeType;
  quantity?: number;
  price?: PriceObject;
  stock_method?: string;
  path: string[];
  zero_priced?: boolean | null;
  /** @see `LineItemCore.quantity_per_parent` (`schemas/_items.ts`). */
  quantity_per_parent?: number | null;
  /**
   * An exchange line's take-back list (`OrderDocLineItemType.exchanged_for`), carried
   * onto the invoice line by `projectOrderItemToInvoiceItem`. Source-relative.
   */
  exchanged_for?: ExchangedForEntryType[];
  description?: string;
  order_number?: number | null;
  uid_order?: string | null;
  /**
   * Revenue chart-of-accounts code — **where the line's income POSTS in Xero**.
   * Stored on order and invoice lines alike (`LedgerPostingCore`); optional here
   * because this shadow also types lines still being built.
   *
   * ⚠️ It does **not** decide taxability, and until 2026-08-20 it did. Owner:
   * *"an item's tax is item type × jurisdiction, it has nothing to do with
   * coa."* {@link isTaxableCoa} is the retired gate.
   *
   * `COACodeType`, the widest a stored line names: this type generalises both
   * sides' rows. A receivable line narrows it to the revenue accounts
   * (`ReceivableLedgerAccount`, `schemas/_items.ts`), and `null` is a payable
   * kit header's (`isKitHeaderLine`).
   */
  ledger_account?: COACodeType | null;
  /** The line's tracking category (`LedgerPostingCore`) — a `tracking-categories` uid. */
  uid_tracking_category?: string | null;
  /**
   * A PAYABLE line's stated net (purchase, bill and credit lines; the
   * receivable grains carry none). `priceDocument`'s payable arms read it, and
   * its pushed time arm writes it (one-document-model Phase 3).
   */
  amount_cents?: number | null;
  /** The product's tax-class snapshot (`LineTaxCore`) — see `deriveLineTaxClass`. */
  uid_tax_class?: string | null;
  /** The operator's per-line tax-class override (`LineTaxCore`); wins over the snapshot. */
  uid_tax_class_override?: string | null;
}

/**
 * A pre-tax line item with a full price object — every type the contract table
 * marks `pricing: "pre_tax"`.
 *
 * The member list is DERIVED from `ITEM_CONTRACTS`, not written out. It used to
 * be the literal `"rental" | "sale" | "service" | "surcharge" | "replacement"`,
 * which made this a sixth place to remember when an item type was added.
 */
export interface PreTaxLineItem extends LineItem {
  type: PreTaxItemType;
  quantity: number;
  price: PriceObject;
}

/**
 * A transaction fee line item.
 *
 * Carries the same `PriceObject` every other line carries — a fee is an
 * ordinary line whose `price.base_percent` makes it percent-of-total, not a second price
 * shape. It differs from a `PreTaxLineItem` only in that it is priced FROM the
 * document total rather than into it, which is why it has its own predicate and
 * its own stage in `priceDocument`.
 */
export interface TransactionFeeLineItem extends LineItem {
  type: FromTotalItemType;
  quantity: number;
  price: PriceObject;
}

/** Any item that has pricing — pre-tax or transaction fee. */
export type PriceableLineItem = PreTaxLineItem | TransactionFeeLineItem;

/**
 * The price fields the pricing pipeline actually READS — deliberately narrower
 * than the stored {@link PriceObject}.
 *
 * `taxes` needs only a `uid`, because the name/rate/type/amount_cents are what
 * `calculateItemTax` resolves and computes; `subtotal_cents`,
 * `subtotal_discounted_cents`, `total_cents` and `taxes_base` are pricing's
 * OUTPUT and are never read as input.
 *
 * That is not a convenience: it is the shape an order-input item genuinely
 * arrives in (`ItemPriceType` in `@cfs/core/schemas`, whose `taxes` is
 * `{ uid }[]`). Typing the pricing entry points here is what lets a writer price
 * an item it has not built yet, instead of casting the input through
 * `as unknown as LineItem` and claiming a stored price it does not have —
 * which is what `api-cloudrun`'s `buildLineItem` did, twice, on the money path.
 */
export interface PricingPrice {
  /** The formula snapshot; `null` exactly on a percent-of-total fee line. */
  price_formula?: { uid: string; basis?: string } | null;
  /** The rates the line prices with, integer cents per counted period. */
  rates?: readonly RateSnapshot[];
  /**
   * The line's exact tier counts (ruling 8) — metered by `priceDocument` from
   * the line's windows through its formula, or stated. A line priced on its own
   * must already carry them.
   */
  counts?: readonly TierCount[];
  /** The percent-of-total percentage at 4dp — see {@link checkLinePrice}. */
  base_percent?: number | null;
  /**
   * `rate` is 4dp DOLLARS on the `flat` arm and a percentage on `percent`.
   * `amount_cents` is read only on a STATED line, where it is the stored money
   * (D7, `statedLineSubtotals`); a rate line re-derives it.
   */
  discount?: { rate: number; type: RateType; amount_cents?: number } | null;
  taxes?: readonly { uid: string }[];
  /**
   * The line's stated GROSS (one-document-model ruling 189): set, the line is
   * STATED and prices as `stated_cents − discount.amount_cents`; absent or
   * `null`, it prices from `rates × counts`.
   */
  stated_cents?: number | null;
}

/**
 * The item surface the pricing pipeline reads: a type (to look up the contract),
 * a quantity, and a {@link PricingPrice}. Both a stored {@link LineItem} and an
 * order-input item satisfy it.
 */
export interface PricingItem {
  type: ItemTypeType;
  quantity?: number;
  /** A part's first source unit (ruling 174, `UnitsFromField`); absent prices the whole line. */
  units_from?: number | null;
  price?: PricingPrice | null;
  /**
   * Revenue chart-of-accounts code — where the line's income posts in Xero, and
   * **not** an input to what it is taxed (owner ruling, 2026-08-20; see
   * {@link isTaxableCoa}, the retired gate).
   *
   * Optional because an order-INPUT item may omit it (the server keeps or
   * resolves it); a stored order or invoice line always states it. Nothing in the
   * pricing pipeline reads it any more, so an unresolved one no longer changes
   * a price; the Xero push still needs it for `AccountCode`.
   */
  ledger_account?: number | null;
}

/** A {@link PricingItem} that has passed {@link isPreTaxPricingItem}. */
export type PreTaxPricingItem = PricingItem & { quantity: number; price: PricingPrice };

/** A {@link PricingItem} that has passed {@link isTransactionFeePricingItem}. */
export type TransactionFeePricingItem = PricingItem & { quantity: number; price: PricingPrice };

/** @see {@link OrderDocTotalsType} from `@cfs/core/schemas` */
export type OrderTotals = OrderDocTotalsType;

/** @see {@link ConsolidatedItemType} from `@cfs/core/schemas` */
export type ConsolidatedItem = ConsolidatedItemType;

/** @see {@link GroupPathType} from `@cfs/core/schemas` */
export type GroupPath = GroupPathType;

// ── Date & destination comparison ───────────────────────────────

/**
 * Whether the pair charges exactly its possession: one charge window from
 * delivery start to collection start (no custom charge period has been set).
 * Instants are compared, not strings.
 */
export function isSameAsDeliveryDates(dates: ChargeDates): boolean {
  const windows = chargeWindowsOf(dates);
  if (!windows || windows.length !== 1 || !dates.delivery_start || !dates.collection_start) return false;
  return Date.parse(windows[0].start) === Date.parse(dates.delivery_start)
    && Date.parse(windows[0].end) === Date.parse(dates.collection_start);
}

/**
 * Whether a destination's collection endpoint matches its delivery endpoint
 * (address, contact, and instructions are all equal).
 */
export function isSameAsDeliveryDestination(destination: Pick<DestinationType, "delivery" | "collection">): boolean {
  if (!destination.delivery && !destination.collection) return true;
  if (!destination.collection) return true;
  if (!destination.delivery) return false;

  // 🔴 **`JSON.stringify` compares KEY ORDER, not value.** Firestore preserves
  // the order keys were written in, so two addresses with identical values but
  // different key order compared UNEQUAL — measured across every pair in prod
  // on 2026-09-07: **197 of 3,040 verdicts wrong (6.5%)**, 29 on `orders` and
  // 168 on `invoices`. The failure direction suppresses the manager's
  // auto-select, so the operator sees "Pickup From" with a duplicated address
  // (`manager/src/primitives/createDestinationPair.ts`). core#87.
  //
  // ⚠️ Count VERDICT changes, not field divergences: 341 comparands were
  // key-order divergent but only 197 flipped the verdict, because in the rest
  // another comparand already differed for a real reason. The easier query
  // overstates by 73%.
  //
  // `instructions` stays `===` — it is a string, so it has no key order to
  // disagree about.
  return isEqual(destination.delivery.address, destination.collection.address)
    && isEqual(destination.delivery.contact, destination.collection.contact)
    && destination.delivery.instructions === destination.collection.instructions;
}

/** A pair as far as {@link normalizeCollectionLegs} reads and writes it. */
export interface CollectionLegPair<E> {
  delivery: E;
  collection: E | null;
  customer_collecting: boolean;
  customer_returning: boolean | null;
  dates: ChargeDates & { collection_start_fs?: unknown; collection_end_fs?: unknown };
}

/**
 * **The one author of an ORDER's collection legs** (api-cloudrun#1154, owner
 * 2026-09-28) — run by the manager on every items edit and status change, and by
 * api-cloudrun's `createOrder` / `updateOrder` BEFORE validation, so every
 * writer converges on one answer rather than each deciding it.
 *
 * "Needs a leg" is {@link hasCollectionLine} over the order's own items — a
 * `rental` anywhere in the document. Document-wide, like the leg itself.
 *
 * | the order | each pair becomes |
 * |---|---|
 * | past draft, nothing comes back | `collection`, `customer_returning`, the collection dates (+ `_fs`), `days_active` and `charge_windows` all `null` |
 * | a rental, and the pair's `collection` is `null` | re-seeded (below) |
 * | a placed leg with a `null` flag | the flag re-seeded from `customer_collecting` |
 * | a `null` leg with a flag (a draft) | the flag nulled |
 * | anything else | as stored |
 *
 * **The re-seed mirrors the delivery leg**: `collection` is a copy of `delivery`
 * and `customer_returning = customer_collecting` — an in-store pickup (whose
 * delivery endpoint IS the store) becomes an in-store return, a delivered pair
 * becomes "Same As Delivery" with us collecting. The dates are
 * `applyDateEdit`'s `seed_collection`: collection 5 business days after the
 * pair's delivery start, one window over possession. A seed for the operator
 * to change, not a guess about them.
 *
 * ⚠️ **`holidays === null` defers the re-seed** — the pair is left exactly as
 * it is, and the caller re-runs this once holidays load (the manager's holiday
 * listener is not awaited at boot). Pass the LOADED list or `null`, never an
 * empty stand-in: `[]` would count every holiday as a business day. The nulling
 * half needs no holidays and always runs. The API always has its snapshot, so a
 * save that lands in the gap is re-seeded server-side.
 *
 * ⚠️ **A DRAFT keeps what the operator set.** The manager saves on blur, and an
 * operator may place both legs before adding a single item; nulling on that
 * save would throw their work away. The legs, dates and windows are dropped at
 * the first status past draft.
 *
 * ⚠️ **Orders only.** A fulfillment and an invoice follow their order through
 * the three-way merge and keep what their OWN items still need
 * (`deriveProjectionCollection`, `@cfs/core/utils/shared-fields`). Do not call
 * this on them.
 *
 * Pure. Does not mint the `_fs` mirrors of a re-seeded date — the API's date
 * canonicalization does, on the write. Returns the SAME object when nothing
 * changes, so a caller can compare by reference to skip a write.
 */
export function normalizeCollectionLegs<
  E,
  P extends CollectionLegPair<E>,
  O extends { status: string; items: ReadonlyArray<unknown>; destinations: ReadonlyArray<P> },
>(order: O, holidays: readonly string[] | null): O {
  const hasReturns = hasCollectionLine(order.items);
  const dropLegs = !hasReturns && order.status !== "draft";
  let changed = false;
  const destinations = order.destinations.map((pair): P => {
    let next: P | null = null;
    if (dropLegs) {
      if (!legIsDropped(pair)) next = dropLeg(pair);
    } else if (hasReturns && pair.collection === null) {
      if (holidays !== null) next = seedLeg(pair, holidays);
    } else if (pair.collection !== null && pair.customer_returning === null) {
      next = { ...pair, customer_returning: pair.customer_collecting };
    } else if (pair.collection === null && pair.customer_returning !== null) {
      next = { ...pair, customer_returning: null };
    }
    if (next === null) return pair;
    changed = true;
    return next;
  });
  return changed ? { ...order, destinations } : order;
}

/** Is this pair already in the dropped state {@link dropLeg} writes? */
function legIsDropped<E>(pair: CollectionLegPair<E>): boolean {
  const d = pair.dates;
  return pair.collection === null && pair.customer_returning === null &&
    d.collection_start == null && d.collection_end == null &&
    d.collection_start_fs == null && d.collection_end_fs == null &&
    d.days_active == null && d.charge_windows == null;
}

/** The pair collecting nothing and billing no days. Keys the dates do not carry stay absent. */
function dropLeg<E, P extends CollectionLegPair<E>>(pair: P): P {
  const dates: Record<string, unknown> = {
    ...pair.dates,
    collection_start: null,
    collection_end: null,
    charge_windows: null,
  };
  for (const key of ["collection_start_fs", "collection_end_fs", "days_active"] as const) {
    if (key in pair.dates) dates[key] = null;
  }
  return { ...pair, collection: null, customer_returning: null, dates: dates as P["dates"] };
}

/**
 * A rental came back: the leg mirrors delivery, the dates come from
 * `seed_collection`. A pair with no delivery start yet (a draft being built)
 * gets its leg and keeps its dates — there is nothing to count from.
 */
function seedLeg<E, P extends CollectionLegPair<E>>(pair: P, holidays: readonly string[]): P {
  // A JSON copy, not `structuredClone`: the manager passes Solid store proxies,
  // which `structuredClone` refuses, and an endpoint is plain data (strings,
  // arrays, nulls — no Timestamp to flatten).
  const collection = JSON.parse(JSON.stringify(pair.delivery)) as E;
  const seeded = applyDateEdit(pair.dates, { type: "seed_collection" }, { holidays });
  const dates = "dates" in seeded ? seeded.dates as P["dates"] : pair.dates;
  return { ...pair, collection, customer_returning: pair.customer_collecting, dates };
}

/**
 * Build a display name for a destination pair from its delivery/collection addresses.
 * Falls back to "Destination N" when no addresses are present.
 */
export function getDestinationPairItemName(
  destination: Pick<DestinationType, "delivery" | "collection">,
  index: number,
): string {
  const deliveryName = destination.delivery?.address?.name || destination.delivery?.address?.street || "";
  const collectionName = destination.collection?.address?.name || destination.collection?.address?.street || "";

  if (!deliveryName && !collectionName) {
    return "Destination " + (index + 1);
  }

  if (!collectionName || deliveryName === collectionName) {
    return deliveryName || "Destination " + (index + 1);
  }

  return deliveryName + " - " + collectionName;
}

/**
 * Pair-derived legend strings for the order's start/end dates.
 *
 * Each pair contributes a label based on its `customer_collecting` /
 * `customer_returning` flags. Labels are deduped and joined with " / ", so
 * a mixed-mode order (one pair we deliver, one pair the customer picks up)
 * renders as "In Store Pickup / Delivery".
 *
 * Mapping:
 *   start: customer_collecting === true → "In Store Pickup", else → "Delivery"
 *   end:   customer_returning  === true → "In Store Return", false → "Pickup",
 *          null (no collection leg) → nothing
 *
 * Empty input returns empty strings.
 */
export function getDestinationsLegend(
  destinations: readonly Pick<DestinationType, "customer_collecting" | "customer_returning">[] | undefined | null,
): { start: string; end: string } {
  if (!destinations || destinations.length === 0) {
    return { start: "", end: "" };
  }

  const startSet = new Set<string>();
  const endSet = new Set<string>();
  for (const d of destinations) {
    startSet.add(d.customer_collecting ? "In Store Pickup" : "Delivery");
    // `null` = the pair has no collection leg, so it contributes no end label.
    if (d.customer_returning !== null) endSet.add(d.customer_returning ? "In Store Return" : "Pickup");
  }

  return {
    start: Array.from(startSet).join(" / "),
    end: Array.from(endSet).join(" / "),
  };
}

/**
 * The business days a pair's charge windows span, counted against `holidays`:
 * Σ each window's business days — a formula-free DISPLAY count. What a line
 * bills is its own `price.counts`, metered through its formula. Returns `null`
 * when the dates are incomplete or a window cannot be counted.
 */
export function getDefaultChargeDays(
  dates: ChargeDates,
  holidays: string[],
): number | null {
  if (!dates?.delivery_start || !dates?.collection_start) return null;
  const windows = chargeWindowsOf(dates) ?? [{ start: dates.delivery_start, end: dates.collection_start }];
  try {
    return chargeWindowBusinessDays(windows, holidays).reduce((sum, d) => sum + d, 0);
  } catch {
    return null;
  }
}

// ── Per-destination date rollups ─────────────────────────────────

/**
 * Order-level date envelope derived on demand from per-destination dates.
 *
 * Mirrors the field set of the old top-level `order.dates`, except the `_fs`
 * companions are nullable: utilities can't mint a Firestore Timestamp, so each
 * boundary copies the `_fs` from whichever destination owns the extreme value
 * (and is null when no destination sets that boundary).
 */
export interface OrderDateEnvelope {
  delivery_start: string | null;
  delivery_start_fs: FirestoreTimestampType | null;
  delivery_end: string | null;
  delivery_end_fs: FirestoreTimestampType | null;
  collection_start: string | null;
  collection_start_fs: FirestoreTimestampType | null;
  collection_end: string | null;
  collection_end_fs: FirestoreTimestampType | null;
  days_active: number | null;
}

/**
 * Pick the extreme (earliest for `"min"`, latest for `"max"`) value of one
 * date boundary across destinations, carrying along the `_fs` companion from
 * the owning destination. Instants are compared by epoch ms so mixed
 * CST/CDT offsets compare correctly. Returns nulls when no destination sets
 * the boundary.
 */
function pickEnvelopeBound(
  destinations: ReadonlyArray<Pick<DocDestinationType, "dates">>,
  isoKey: keyof OrderDocDatesType,
  fsKey: keyof OrderDocDatesType,
  dir: "min" | "max",
): { iso: string | null; fs: FirestoreTimestampType | null } {
  let bestT: number | null = null;
  let iso: string | null = null;
  let fs: FirestoreTimestampType | null = null;
  for (const d of destinations) {
    const value = d.dates?.[isoKey] as string | null | undefined;
    if (!value) continue;
    const t = new Date(value).getTime();
    if (Number.isNaN(t)) continue;
    if (bestT === null || (dir === "min" ? t < bestT : t > bestT)) {
      bestT = t;
      iso = value;
      fs = (d.dates[fsKey] as FirestoreTimestampType | undefined) ?? null;
    }
  }
  return { iso, fs };
}

/**
 * Collapse per-destination dates into one order-level envelope.
 *
 * There is no persisted order-level `dates` anymore — every destination owns
 * its own range. This derives a bounding envelope on demand for the consumers
 * that still want one order-level range: the Typesense projection's sort key
 * and the quote / Xero / Calendar / Trello exporters.
 *
 * `*_start` boundaries take the earliest value across destinations, `*_end`
 * boundaries take the latest; `days_active` takes the largest non-null value.
 *
 * There is no charge half (charge-windows step 5): a pair's charge is its
 * windows, read with `chargeEnvelope` from `utils/dates`.
 */
export function deriveOrderDateEnvelope(
  destinations: ReadonlyArray<Pick<DocDestinationType, "dates">>,
): OrderDateEnvelope {
  const ds = pickEnvelopeBound(destinations, "delivery_start", "delivery_start_fs", "min");
  const de = pickEnvelopeBound(destinations, "delivery_end", "delivery_end_fs", "max");
  const cs = pickEnvelopeBound(destinations, "collection_start", "collection_start_fs", "min");
  const ce = pickEnvelopeBound(destinations, "collection_end", "collection_end_fs", "max");
  let days_active: number | null = null;
  for (const d of destinations) {
    if (d.dates?.days_active != null) {
      days_active = Math.max(days_active ?? 0, d.dates.days_active);
    }
  }

  return {
    delivery_start: ds.iso, delivery_start_fs: ds.fs,
    delivery_end: de.iso, delivery_end_fs: de.fs,
    collection_start: cs.iso, collection_start_fs: cs.fs,
    collection_end: ce.iso, collection_end_fs: ce.fs,
    days_active,
  };
}

/**
 * When an order's fulfillment is next due — the minimum, across destinations,
 * of each destination's LEG-APPROPRIATE start. Backs `fulfillments.due_at` /
 * `due_at_fs`.
 *
 * The leg is resolved once, order-wide, from the summed `bookings_breakdown`
 * ({@link legDirectionFromBreakdown}) — not per destination — because the
 * field answers "when is this FULFILLMENT next due", one leg at a time,
 * mirroring `dueAtForLeg` (`core/src/utils/pick-sheet-fold.ts`) per
 * destination: a `collection` leg reads `collection_start`, falling back to
 * `delivery_start` when a pair states only one date; a `delivery` leg reads
 * the reverse.
 *
 * `{ iso: null, fs: null }` for a `complete`/`canceled` order — there is
 * nothing left to be due for, and returning a stale date would rank a closed
 * order ahead of live work on an ascending sort.
 *
 * Returns the `_fs` companion FROM THE SAME destination as the winning ISO
 * value, the same reason {@link pickEnvelopeBound} carries one: this module
 * cannot mint a Firestore `Timestamp`, so the caller needs the source
 * destination's own value rather than re-deriving it.
 */
export function deriveNextEventDate(
  order: {
    status: OrderStatusType;
    bookings_breakdown: BookingBreakdown;
    destinations: ReadonlyArray<Pick<DocDestinationType, "dates">>;
  },
): { iso: string | null; fs: FirestoreTimestampType | null } {
  if (TERMINAL_ORDER_STATUSES.includes(order.status)) {
    return { iso: null, fs: null };
  }
  const leg = legDirectionFromBreakdown(order.bookings_breakdown);
  const [primaryIso, primaryFs, fallbackIso, fallbackFs]: [
    keyof OrderDocDatesType,
    keyof OrderDocDatesType,
    keyof OrderDocDatesType,
    keyof OrderDocDatesType,
  ] = leg === "collection"
    ? ["collection_start", "collection_start_fs", "delivery_start", "delivery_start_fs"]
    : ["delivery_start", "delivery_start_fs", "collection_start", "collection_start_fs"];

  let bestT: number | null = null;
  let iso: string | null = null;
  let fs: FirestoreTimestampType | null = null;
  for (const d of order.destinations) {
    const primaryValue = d.dates?.[primaryIso] as string | null | undefined;
    const value = primaryValue ?? (d.dates?.[fallbackIso] as string | null | undefined);
    if (!value) continue;
    const t = new Date(value).getTime();
    if (Number.isNaN(t)) continue;
    if (bestT === null || t < bestT) {
      bestT = t;
      iso = value;
      fs = (primaryValue
        ? (d.dates[primaryFs] as FirestoreTimestampType | undefined)
        : (d.dates[fallbackFs] as FirestoreTimestampType | undefined)) ?? null;
    }
  }
  return { iso, fs };
}

/** Minimal destination shape consumed by {@link buildQueryByDates}. */
interface QueryByDatesDestination {
  dates: {
    delivery_start: string | null;
    delivery_end: string | null;
    collection_start: string | null;
    collection_end: string | null;
  };
}

/**
 * Deduped, ascending list of Chicago `YYYY-MM-DD` boundary days across every
 * destination's delivery + collection windows. Server-maintained on the order
 * (and fulfillment) doc as `query_by_dates`, reserved for exact-day Firestore
 * `array-contains` lookups. Charge dates are billing-only and excluded.
 */
export function buildQueryByDates(
  destinations: ReadonlyArray<QueryByDatesDestination>,
): string[] {
  const days = new Set<string>();
  for (const d of destinations) {
    for (
      const iso of [
        d.dates?.delivery_start,
        d.dates?.delivery_end,
        d.dates?.collection_start,
        d.dates?.collection_end,
      ]
    ) {
      if (iso) days.add(toChicagoYmd(iso));
    }
  }
  return [...days].sort();
}

/** Minimal destination shape consumed by {@link buildQueryByContacts}. */
interface QueryByContactsDestination {
  delivery?: { contact?: { uid?: string | null } | null } | null;
  collection?: { contact?: { uid?: string | null } | null } | null;
}

/**
 * Every contact uid named by a destination's delivery or collection endpoint.
 * Server-maintained on the order (and fulfillment) doc as `query_by_contacts`,
 * for reverse `array-contains` lookups from a contact.
 *
 * ⚠️ **Order is preserved and duplicates are NOT removed** — this is the
 * behaviour of the two inline copies it replaces (`createOrder` and
 * `updateOrder` in `api-cloudrun/src/services/orders.ts`), and deduping here
 * would rewrite the field on every stored order the first time each one is
 * touched. `array-contains` is indifferent to both, so the change would be pure
 * write amplification on an Eventarc-fanned-out collection.
 *
 * `initiatedBy` — the document's `initiated_by` — is appended LAST, so the one
 * discovery path a contact merge uses finds the initiator too; a document whose
 * initiator is `null` (every one backfilled) keeps its stored value unchanged.
 */
export function buildQueryByContacts(
  destinations: ReadonlyArray<QueryByContactsDestination>,
  initiatedBy?: { uid: string } | null,
): string[] {
  const uids: string[] = [];
  for (const d of destinations) {
    if (d.delivery?.contact?.uid) uids.push(d.delivery.contact.uid);
    if (d.collection?.contact?.uid) uids.push(d.collection.contact.uid);
  }
  if (initiatedBy) uids.push(initiatedBy.uid);
  return uids;
}

// ── Type guards ──────────────────────────────────────────────────

// All three predicates below read the SAME fact — `ITEM_CONTRACTS[type].pricing`
// — instead of each restating type membership. They used to be three
// independent lists of type literals, and a fourth type would have had to be
// added to all three (and to the 11 rival billability predicates across the
// three repos) to be priced correctly. `pricing` is the one place that decides.
//
// An unrecognized `type` has no contract and every predicate answers `false`
// (it was previously TRUE for `isPriceableItem`). `LineItem.type` is now
// `ItemTypeType` rather than `string`, so a caller cannot reach that branch
// through the type system — but the runtime check stays, because these items
// come off Firestore documents and a type predicate is not a parse.

/**
 * Determine whether a line item is priceable (has a price object, not a structural item).
 */
export function isPriceableItem(item: LineItem): item is PriceableLineItem {
  if (!item || typeof item !== "object") return false;
  const pricing = itemContract(item.type)?.pricing;
  if (pricing !== "pre_tax" && pricing !== "from_total") return false;
  if (!item.price || typeof item.price !== "object") return false;
  return true;
}

/**
 * Determine whether a line item is a transaction fee.
 */
export function isTransactionFeeItem(item: LineItem): item is TransactionFeeLineItem {
  if (!item || typeof item !== "object") return false;
  if (itemContract(item.type)?.pricing !== "from_total") return false;
  if (!item.price || typeof item.price !== "object") return false;
  // core#49's remaining arm. `TransactionFeeLineItem` DECLARES `quantity: number`
  // while `LineItem` has it optional, so omitting this check made the predicate
  // lie — and the lie reached the money. Measured before the fix: a `from_total`
  // line with no quantity passed this predicate, and
  // `calculateTransactionFeeAmountCents` then threw
  // `The number NaN cannot be converted to a BigInt` out of `perUnitSubtotal` on
  // the non-`percent_of_total` branch. Loud rather than silent — unlike core#49's
  // `currency(NaN).value === null` — but an opaque BigInt error in place of this
  // function's own message, and a predicate that returns `true` for a value it
  // has just declared well-typed. The `percent_of_total` branch never reads
  // `quantity` and was never affected.
  if (typeof item.quantity !== "number") return false;
  return true;
}

/**
 * Determine whether a line item participates in subtotal/discount/tax calculations.
 * Standalone predicate (not composed) because TS doesn't support negated predicates.
 */
export function isPreTaxItem(item: LineItem): item is PreTaxLineItem {
  if (!item || typeof item !== "object") return false;
  if (itemContract(item.type)?.pricing !== "pre_tax") return false;
  if (!item.price || typeof item.price !== "object") return false;
  // `PreTaxLineItem` DECLARES `quantity: number`, so not checking it made the
  // predicate lie, and the lie was quiet rather than loud: `currency(NaN).value`
  // is `null`, not `NaN`, so `calculateReplacementTotals` returned
  // `{subtotal: null, tax: 0, total: null}` against a declared `subtotal: number`.
  // A blank or $0.00 replacement value is what a loss-liability figure is read
  // off — the wrong direction to fail in. core#49.
  if (typeof item.quantity !== "number") return false;
  return true;
}

/**
 * {@link isPreTaxItem} at the {@link PricingItem} surface — the same three
 * checks, narrowing to a shape the pricing pipeline can read rather than to a
 * stored line item. Used by the three pricing entry points so they accept an
 * order-input item without being handed a stored price that does not exist yet.
 */
export function isPreTaxPricingItem(item: PricingItem): item is PreTaxPricingItem {
  if (!item || typeof item !== "object") return false;
  if (itemContract(item.type)?.pricing !== "pre_tax") return false;
  if (!item.price || typeof item.price !== "object") return false;
  // Same unsoundness as `isPreTaxItem`, and this is the one that guards the
  // MONEY path — `calculateItemSubtotal` narrows through here before
  // `perUnitSubtotal` multiplies by `item.quantity`. `PricingItem.quantity` is
  // `?: number` while `PreTaxPricingItem` intersects `{quantity: number}`, so
  // the cast was unchecked in exactly the place it matters most. core#49 named
  // only `isPreTaxItem`; fixing one and not the other would have left the
  // subtotal path lying while making the replacement path honest.
  if (typeof item.quantity !== "number") return false;
  return true;
}

/**
 * {@link isTransactionFeeItem} at the {@link PricingItem} surface — the same
 * checks, narrowing to a shape the pricing pipeline can read rather than to a
 * stored line item.
 *
 * The exact {@link isPreTaxItem} / {@link isPreTaxPricingItem} pairing, applied
 * to the fee family (core#56). It exists so a writer holding an item it has not
 * built yet can reach the fee pricer without inventing `uid`, `name` and `path`
 * — which an api-cloudrun shim was doing until api-cloudrun#570 moved the fee
 * pricer here and deleted it. {@link priceTransactionFeeLine} is the caller.
 *
 * ⚠️ The `quantity` check is load-bearing HERE in a way it is not at the
 * `LineItem` surface: `PricingItem.quantity` is `?: number` by design, because
 * the whole point of the shape is to describe an item mid-construction. A
 * caller reaching this predicate with the quantity not yet resolved is the
 * expected case, not a malformed document.
 */
export function isTransactionFeePricingItem(item: PricingItem): item is TransactionFeePricingItem {
  if (!item || typeof item !== "object") return false;
  if (itemContract(item.type)?.pricing !== "from_total") return false;
  if (!item.price || typeof item.price !== "object") return false;
  if (typeof item.quantity !== "number") return false;
  return true;
}

// ── Exact money arithmetic ───────────────────────────────────────
//
// Line subtotals are computed as exact rationals in BigInt and rounded to cents
// exactly once, at the end. currency.js is still the right tool for *summing*
// money (see `sumPricedLines`), but it is the wrong tool for applying a
// factor, because it quantizes every intermediate at its precision — including
// intermediates that are not money.
//
// The old form applied the factors as pre-divided floats:
//
//     currency(base).multiply(quantity).multiply(chargeable_days / 5)
//     subtotal.multiply((100 - discount.rate) / 100)
//
// Neither quotient is representable in binary. The days factor happened to be
// harmless — currency.js re-quantizes after each multiply and, over 300k random
// rental lines, never flipped a rounding tie. The discount factor was not: it
// mis-rounded 14 of those 300k lines by a cent, always upward, i.e. it undercharged
// the discount. Applying `× n ÷ d` instead of `× (n/d)` removes the class.

/** Scale for a possibly-fractional `quantity` (orders are `z.int()`; invoices are not). */
const QTY_SCALE = 10_000n;
/** Scale for a discount `rate`, in millionths of a percentage point. */
const RATE_SCALE = 1_000_000n;

// ── Item-level calculations ──────────────────────────────────────

/**
 * Calculate the pre-discount and post-discount subtotals for a single line item,
 * by how the LINE states its money (one-document-model ruling 189, `lineKindOf`):
 *
 * - **rate:** `priceFromFormula(rates, counts, quantity, discount)` — Σ tier
 *   `rate × quantity × num ÷ den`, rounded once, then the discount
 *   (purchases-as-documents Phase 2 ruling 8). Five-day week's one-week minimum
 *   and an extension's skipped minimum are already in the counts.
 * - **stated:** the stated gross less its discount cents, by the one stated
 *   pricer (`statedLineSubtotals`, D7): a rate is never re-applied to cents a
 *   line already stores.
 *
 * Every receivable reader reaches a line's money through here (the pricer, the
 * tax amounts, the #575 audit oracle, the per-line account), so none can price
 * a stated line as a rate line.
 */
export function calculateItemSubtotal(
  item: PricingItem,
): { subtotal_cents: number; subtotal_discounted_cents: number } {
  if (!isPreTaxPricingItem(item)) {
    throw new Error(
      "Item is not priceable: missing price object or is a destination/group/transaction_fee",
    );
  }
  if (lineKindOf(item) === "stated") {
    return statedLineSubtotals({ quantity: item.quantity, price: item.price });
  }
  return perUnitSubtotal(item.price, item.quantity, item.units_from ?? 0);
}

/**
 * A pricer refusal caused by the document it was handed — a time-formula line
 * under no pair, a percent fee line of quantity ≠ 1, a line under two extension
 * sections, a stated line in an extension, a formula the context does not
 * carry, a bad credit request — rather than by a fault in the pricer. The API
 * maps it to a 400; every other throw stays a 500. Declared here, below
 * `price-document.ts`, so the line pricer can raise it; that module re-exports it.
 */
export class PriceRefusalError extends Error {
  /**
   * The line the refusal names, structurally, or `null` for one about the
   * document or a pair. Its message keeps naming the line in words
   * ({@link lineRefusalLabel}); a reader that must find the line reads this,
   * never the text (owner-rulings 2026-12-09: a repeated uid made a text match
   * mark every copy).
   */
  readonly line: PriceRefusalLine | null;
  constructor(message: string, line: PriceRefusalLine | null = null) {
    super(message);
    this.name = "PriceRefusalError";
    this.line = line;
  }
}

/** The key of a line a {@link PriceRefusalError} is about, as a dotted path under the line. */
export type PriceRefusalField =
  | "price.price_formula"
  | "price.counts"
  | "price.rates"
  | "price.stated_cents"
  | "amount_cents"
  | "quantity"
  | "type";

/** The line a {@link PriceRefusalError} names. */
export interface PriceRefusalLine {
  /**
   * The line's `path`, its row identity in the items the pricer was handed
   * (the `cfs-items` rule; never an index, and never the uid, which repeats).
   * On a credit note's pricing it is the CREDITED line's path on its invoice.
   */
  path: readonly string[];
  /** The key the refusal is about, or `null` when it is about the line as a whole. */
  field: PriceRefusalField | null;
}

/**
 * **How a pricer refusal names a line in words**: `"<name>" (<uid>)`, or the
 * uid alone when the line has no name (owner, 2026-12-09; api-cloudrun#1596,
 * where an operator could not tell which line a uid-only refusal meant). Every
 * line-naming `PriceRefusalError` uses it, so the uid stays in every message and
 * a log search by uid still works.
 */
export function lineRefusalLabel(line: { uid: string; name?: string | null }): string {
  const name = line.name ?? "";
  return name.trim() === "" ? line.uid : `"${name}" (${line.uid})`;
}

/**
 * Pricing inputs that come from the DOCUMENT rather than the line.
 *
 * Only `priceDocument` (`@cfs/core/utils/price-document`) and its credit and
 * remainder siblings derive these.
 */
export interface LinePricingOptions {
  /**
   * The line sits in a date-EXTENSION section (#680): its `counts` are the
   * days an order's window grew past what an earlier invoice billed, stated
   * with the minimum skipped, and may be zero or negative. Only a flat TAX
   * reads this — a per-unit levy would be charged a second time — and is
   * refused.
   */
  extension?: boolean;
}

/**
 * The per-unit half of `calculateItemSubtotal`, split out so the fee path can
 * reach it without spoofing a discriminator. Takes the price and quantity
 * directly, because "which item type is this" is the caller's question.
 *
 * ⚠️ `Discount.rate` stays 4dp DOLLARS on the `flat` arm (dollars per unit per
 * counted period) — Xero's `DiscountRate` holds 4dp and is a line's only
 * discount channel, and quantizing it to the cent is the beta.117 regression.
 * `priceFromFormula` converts it once, inside.
 *
 * @throws on a percent-of-total price (it prices from the DOCUMENT total), on a
 *   line with no formula, rates or counts, and on a count whose rate key the
 *   rates lack.
 */
function perUnitSubtotal(
  price: PricingPrice,
  itemQuantity: number,
  unitsFrom = 0,
): { subtotal_cents: number; subtotal_discounted_cents: number } {
  if (price.base_percent != null) {
    // Not a per-unit price: the rate is a percentage of the DOCUMENT's
    // subtotal_discounted, which this function cannot see. Only a
    // `transaction_fee` may be priced this way, and it is costed by
    // `calculateTransactionFeeAmountCents` in the totals pass instead.
    throw new Error(
      "A percent-of-total price prices from the document total, not the line: use calculateTransactionFeeAmountCents",
    );
  }
  if (price.price_formula == null || price.rates == null || price.counts == null) {
    throw new Error("A line priced from itself carries price_formula, rates and counts");
  }
  // A part prices its source's units (from, from + quantity] (ruling 174).
  return formulaPartMoney(price.rates, price.counts, unitsFrom, itemQuantity, price.discount ?? null);
}

/**
 * The dollar amount a `transaction_fee` line contributes to a document.
 *
 * A fee is priced from the document, not from itself, so it needs the one input
 * `calculateItemSubtotal` cannot see: `basis`, the document's
 * `subtotal_discounted` (pre-tax, post-discount — the same base the fee has
 * always been computed against).
 *
 * - percent-of-total (`base_percent`) → `basisCents × base_percent / 100`.
 * - anything else → the ordinary per-unit subtotal from the line's formula, so
 *   a flat processing charge stays expressible on the Fixed formula.
 *
 * Exact: the percentage is applied as `× rate ÷ 100` over integer cents rather
 * than as a pre-divided float factor, and rounds half-up exactly once.
 *
 * The form this replaced was `currency(basis).multiply(rate / 100)`. That is the
 * *benign* float form, and an earlier version of this docstring was wrong about
 * why — `multiply` takes a plain JS number and never wraps it, so nothing
 * quantizes the ratio; it carries only the ~1e-18 representation error in
 * `rate / 100`, which flips a tie so rarely that it mis-costs **0** of the fee
 * sweep's pairs. The form that genuinely loses money is **divide-first**,
 * `currency(rate).divide(100)`, which does re-enter the constructor and
 * quantizes: `currency(12.345).divide(100) === 0.12`. Both are measured on every
 * run by the fail-closed companion in `tests/orders.test.ts` — the assertion
 * pins divide-first, the benign form is reported.
 */
export function calculateTransactionFeeAmountCents(item: PricingItem, basisCents: number): number {
  if (!isTransactionFeePricingItem(item)) {
    throw new Error("Item is not a transaction fee: missing price object or wrong type");
  }
  if (item.price.base_percent == null) {
    return perUnitSubtotal(item.price, item.quantity).subtotal_discounted_cents;
  }
  // The percentage lives in its own named field. Reading a rate here
  // is exactly the 100× D1 exists to prevent, and it no longer type-checks as
  // the same thing.
  //
  // Non-negative on both sides — `roundDivHalfUp` truncates toward zero, so a
  // negative numerator would round the wrong way. A negative fee rate or a
  // negative document total is not a thing either side of this expresses.
  const rate = BigInt(Math.round(Math.max(item.price.base_percent ?? 0, 0) * Number(RATE_SCALE)));
  const scale = 100n * RATE_SCALE;
  return Number(roundDivHalfUp(BigInt(Math.max(basisCents, 0)) * rate, scale));
}

/**
 * The basis a document's `transaction_fee` lines are costed against:
 * `subtotal_discounted + Σ tax`, read off a document's `totals`.
 *
 * The audit oracle costs its fees through this same function, so a
 * reader that needs ONE fee line's amount (a row cell, where a percent line's
 * stored `total_cents` is 0 by contract) gets the number the totals pass used
 * rather than a second derivation of it.
 */
export function transactionFeeBasisCents(
  totals: { subtotal_discounted_cents: number; taxes: ReadonlyArray<{ amount_cents: number }> },
): number {
  let taxSumCents = 0;
  for (const entry of totals.taxes) taxSumCents += entry.amount_cents;
  return totals.subtotal_discounted_cents + taxSumCents;
}

/**
 * The amount ONE `transaction_fee` line contributes, given its document's
 * `totals`. A percent line stores no money (see {@link priceTransactionFeeLine}),
 * and `totals.transaction_fees` aggregates by NAME, so neither answers per row.
 */
export function transactionFeeLineAmountCents(
  item: PricingItem,
  totals: { subtotal_discounted_cents: number; taxes: ReadonlyArray<{ amount_cents: number }> },
): number {
  return calculateTransactionFeeAmountCents(item, transactionFeeBasisCents(totals));
}

/**
 * Calculate the discount amount, in cents, for a single line item.
 *
 * Plain integer subtraction: both operands are exact counts of cents, so there
 * is nothing for currency.js to be careful about.
 */
export function calculateItemDiscountCents(item: LineItem): number {
  const { subtotal_cents, subtotal_discounted_cents } = calculateItemSubtotal(item);
  return subtotal_cents - subtotal_discounted_cents;
}

/**
 * The revenue COAs that sales/rental tax is actually owed on — 4000 Rental
 * Income, 4140 Pass Through Income, 4200 Retail Sales Income, 4210 Replacement
 * Sales Income.
 *
 * 🔴 **This is no longer a taxability rule.** It was the single source of truth
 * for line taxability until the owner ruling of 2026-08-20 — *"an item's tax is
 * item type × jurisdiction, it has nothing to do with coa"* — and both gates
 * built on it (the engine's {@link isTaxableCoa} and api-cloudrun's
 * `resolveXeroTaxType`) were removed together. What it records now is which
 * accounts CFS's Xero history taxed.
 *
 * It existed because the set previously lived only on the *Xero push* side and
 * nowhere in the engine computing CFS's own totals. So CFS taxed lines it then
 * told Xero were untaxable (`TaxType: "NONE"`), inflating `total` and leaving
 * the difference as a phantom `amount_due`. Measured on prod 2026-07-30:
 * **19 invoices / $2,741.78**, plus 9 orders / $453.50. ⚠️ That failure is why
 * the two gates had to be deleted in ONE commit rather than one at a time —
 * removing either alone recreates it exactly.
 *
 * Everything outside the set is a service or fee — Service Income, Delivery
 * Surcharges, Transaction Fee, Other Income — and sales tax is not owed on it.
 * Xero was right and the engine was wrong, so there is no historical
 * under-collection: the customer was always billed the untaxed amount and CFS
 * merely displayed a balance that was never real.
 *
 * **4140 Pass Through Income was added 2026-08-02, and the direction matters.**
 * Every other member of this set was here because Xero disagreed with the engine
 * and Xero was right. 4140 is the one case where the two agreed with each other
 * and the constant was the outlier: prod invoice #1897 carries its SSD Card line
 * at `AccountCode: 4140` in CFS *and* in Xero, taxed `TAX003` (Chicago Rental,
 * 11%) for $510.40 in both, paid in full. Excluding 4140 meant the next reprice
 * of that invoice would have deleted tax that was charged, collected and
 * remitted. Operator decision: pass-through income is taxable.
 *
 * `api-cloudrun/src/lib/xeroTax.ts` consumes this same constant so the push and
 * the totals cannot drift apart again.
 */
export const TAXABLE_REVENUE_COAS: readonly number[] = [4000, 4140, 4200, 4210];

/**
 * Was a line with this revenue COA subject to tax **under the retired
 * account-keyed gate**?
 *
 * 🔴 **Nothing in the pricing pipeline calls this.** Owner, 2026-08-20: *"an
 * item's tax is item type × jurisdiction, it has nothing to do with coa, coa is
 * not a determining factor for tax."* The gate was deleted from
 * `resolveLineTax`, from {@link calculateItemTax} and from api-cloudrun's
 * `resolveXeroTaxType` in one commit — **one alone recreates api-cloudrun#409**,
 * where CFS computed a tax it then told Xero not to charge and the difference
 * stood as a phantom `amount_due` on 19 invoices / $2,741.78.
 *
 * What it is FOR now: explaining the corpus the gate shaped — why a frozen
 * invoice line carries no tax while its order line does.
 *
 * **`null`/`undefined` meant UNKNOWN, and unknown was TAXABLE** — the opposite
 * of the Xero push's `![4000, 4200, 4210].includes(coa ?? 0)`. That asymmetry
 * was deliberate (an order line carried no account at all then, so folding
 * unknown into "untaxable" would have zeroed the tax on every order line in the
 * corpus) and it is preserved here, because a historical explanation has to
 * reproduce the rule that ran — not a tidier one.
 *
 * ⚠️ Do not reintroduce it as a taxability test. The class it was really
 * covering — a TAX billed as a line, the CRMS bottled-water levy at coa 2210 —
 * is said on the axis the rule reads now: the line's tax class (Non-Taxable).
 */
export function isTaxableCoa(coaRevenue: number | null | undefined): boolean {
  if (coaRevenue === null || coaRevenue === undefined) return true;
  return TAXABLE_REVENUE_COAS.includes(coaRevenue);
}

/**
 * Pure per-item tax amount for one tax against a given subtotal.
 * `percent` → `subtotalDiscounted × rate/100`; `flat` → `rate × quantity`.
 *
 * `subtotalDiscounted` is a **parameter** (not recomputed) so both the order
 * path (which passes its `calculateItemSubtotal` result) and the CRMS invoice
 * webhook (which passes its `charge_total`-authoritative stored subtotal) share
 * one formula. Lives here (base module) and is re-exported from
 * `@cfs/core/utils/taxes` to avoid a `taxes ↔ orders` import cycle.
 *
 * Exact: both factors are applied as `× n ÷ d` over integer cents and rounded
 * half-up exactly once (core#47). The form this replaced was
 * `currency(subtotalDiscounted).multiply(tax.rate / 100)` — a pre-divided float
 * ratio, and **the one percent-of-money path that never migrated to integer
 * cents**: inside a single `calculateItemPrice` call the discount on a line was
 * already exact BigInt while the tax on that same line was not. It was measured
 * benign across CFS's six live rates, which is precisely why it survived; the
 * sweep in `tests/orders.test.ts` is what makes a future rate or magnitude
 * unable to change that silently.
 *
 * A negative `subtotalDiscounted` is legal — `calculateItemSubtotal` lets a flat
 * discount exceed its line rather than clamping — so the rounding is half *away
 * from zero* and the tax carries the subtotal's sign, exactly as the currency.js
 * form did.
 */
export function computeItemTaxAmountCents(
  tax: Pick<Tax, "rate" | "type">,
  subtotalDiscountedCents: number,
  quantity: number,
): number {
  if (tax.type === "percent") {
    // subtotal × rate ÷ 100, as cents × (rate·RATE_SCALE) / (100·RATE_SCALE).
    const rate = BigInt(Math.round(tax.rate * Number(RATE_SCALE)));
    return Number(roundDivHalfAwayFromZero(
      BigInt(subtotalDiscountedCents) * rate,
      100n * RATE_SCALE,
    ));
  }
  // `flat`: DOLLARS per unit — `Tax.rate` is a rate and keeps its dollar
  // denomination, so `toCentsBig` stays here for the same reason it stays on
  // the flat-discount arm of `perUnitSubtotal`. Invoice quantities are not
  // `z.int()`, so the quantity is a factor too and gets the same treatment.
  const qty = BigInt(Math.round(quantity * Number(QTY_SCALE)));
  return Number(roundDivHalfAwayFromZero(toCentsBig(tax.rate) * qty, QTY_SCALE));
}

/**
 * Calculate tax amounts for a single line item from the Tax[] parameter.
 * Returns a PriceModifier[] with computed amounts.
 *
 * **It prices the refs the line carries; it does not decide taxability.** That
 * decision is `resolveLineTax` / `assignLineTaxes`, which writes `price.taxes`
 * from `(tax class, jurisdiction)`. A revenue-account gate stood here
 * until the owner ruling of 2026-08-20 — *"an item's tax is item type ×
 * jurisdiction, it has nothing to do with coa"* — and removing it is what makes
 * the two functions answer one question instead of two.
 */
export function calculateItemTax(
  item: PricingItem,
  taxes: Tax[],
  opts: LinePricingOptions = {},
): PriceModifier[] {
  if (!isPreTaxPricingItem(item)) {
    throw new Error(
      "Item is not priceable: missing price object or is a destination/group/transaction_fee",
    );
  }

  if (opts.extension && lineKindOf(item) === "stated") {
    // An extension states the DAYS it adds; a total over the line's units cannot
    // say that (spec S3), as a per-unit flat tax cannot either (below).
    throw new PriceRefusalError("A stated line cannot sit in an extension section: an extension bills added days, not a total");
  }
  const { subtotal_discounted_cents } = calculateItemSubtotal(item);
  const quantity = item.quantity;

  return (item.price.taxes ?? []).map((itemTax) => {
    const taxDoc = taxes.find((t) => t.uid === itemTax.uid);
    if (!taxDoc) {
      throw new Error("Unknown tax uid: " + itemTax.uid);
    }
    if (opts.extension && taxDoc.type === "flat") {
      // A flat tax is per UNIT, not per day, so an extension would charge it a
      // second time for units already levied. No catalog rental carries one;
      // refuse rather than pick an answer.
      throw new Error(`An extension line cannot carry the flat tax "${taxDoc.name}"`);
    }

    return {
      uid: taxDoc.uid,
      name: taxDoc.name,
      rate: taxDoc.rate,
      type: taxDoc.type,
      amount_cents: computeItemTaxAmountCents(taxDoc, subtotal_discounted_cents, quantity),
    };
  });
}

/**
 * Calculate the complete price for a single line item.
 * Runs the full pipeline: subtotal → discount → taxes → total.
 */
export function calculateItemPrice(
  item: PricingItem,
  taxes: Tax[],
  opts: LinePricingOptions = {},
): {
  subtotal_cents: number;
  subtotal_discounted_cents: number;
  discount: Discount | null;
  taxes: PriceModifier[];
  total_cents: number;
} {
  if (!isPreTaxPricingItem(item)) {
    throw new Error(
      "Item is not priceable: missing price object or is a destination/group/transaction_fee",
    );
  }

  const { subtotal_cents, subtotal_discounted_cents } = calculateItemSubtotal(item);
  const itemTaxes = calculateItemTax(item, taxes, opts);

  // Integer addition over exact cent counts — currency.js has nothing left to
  // protect here, and summing through it would only re-introduce a float.
  let taxSumCents = 0;
  for (const t of itemTaxes) {
    taxSumCents += t.amount_cents;
  }

  let discount: Discount | null = null;
  if (item.price.discount) {
    discount = {
      rate: item.price.discount.rate,
      type: item.price.discount.type,
      amount_cents: subtotal_cents - subtotal_discounted_cents,
    };
  }

  return {
    subtotal_cents,
    subtotal_discounted_cents,
    discount,
    taxes: itemTaxes,
    total_cents: subtotal_discounted_cents + taxSumCents,
  };
}

// ── The one line-price author ────────────────────────────────────
//
// Assembling a stored line's `price` object used to be one copy per writer —
// six in `api-cloudrun/src/`, one in a repair script, and four more in the
// manager — so teaching the system a new item type cost one edit per writer and
// needed a static ratchet purely to guarantee the last one was not forgotten
// (api-cloudrun#570, and `286a7b78` for the worked example). The branch lives
// here now, once, for the server and the client alike.
//
// The price object decomposes into THREE halves, not two:
//
//   declared   `price_formula`, `rates`, `counts`, `base_percent`,
//              `replacement_cents` — the caller's input and the metered counts
//   computed   the five keys of {@link LinePriceMoney} — the pricer
//   projected  `taxes_base` — the WRITER, from a source only it knows: the
//              line's charged taxes for the two order writers, the PRODUCT's
//              taxes for the product cascade. It does not exist until after the
//              pricer has run, and it is not money, so it fits in neither of
//              the other two and is passed in explicitly.

/**
 * The money half of a stored line price — the shape {@link calculateItemPrice}
 * already returns, so a writer can swap one call for the other without
 * reshaping anything around it.
 *
 * `taxes` is `PriceModifier[]` rather than `never[]` on the fee branch for that
 * assignability — it is always empty there, and
 * {@link priceTransactionFeeLine} is where that is decided, not where it is
 * hoped.
 */
export interface LinePriceMoney {
  subtotal_cents: number;
  subtotal_discounted_cents: number;
  discount: Discount | null;
  taxes: PriceModifier[];
  total_cents: number;
}

/**
 * Is this item TYPE priced from the document total?
 *
 * The same single fact as {@link isTransactionFeePricingItem}, asked of a type
 * alone. It exists because one writer legitimately has to decide before it has
 * a price object to decide on: `setInvoiceItem` (the CRMS invoice ingest)
 * resolves the line type first and then uses it to pick a tax class, a formula
 * and a day count, all of which are inputs to the price rather than outputs of
 * it. Asking that writer to assemble a provisional price object just to reach
 * the item-level predicate would be inventing a value to interrogate.
 *
 * Reads `ITEM_CONTRACTS[type].pricing` — the same single fact every other
 * predicate here reads — rather than testing `type === "transaction_fee"`.
 *
 * ⚠️ **Do not reintroduce `type === "transaction_fee"` at a call site.** That
 * is the shape this package deleted when it collapsed three type-literal lists
 * into `ITEM_CONTRACTS`, and re-growing one is how the next `from_total` type
 * gets handled in five places out of six.
 */
export function isFromTotalItemType(type: string): boolean {
  return itemContract(type)?.pricing === "from_total";
}

/**
 * Price one `transaction_fee` line for storage.
 *
 * ## A flat fee is priced from its own formula, and the basis is not read
 *
 * A **flat** fee (on the Fixed formula) is priced entirely from its own fields, so
 * the document basis is irrelevant and is passed as `0`.
 * {@link calculateTransactionFeeAmountCents} falls through to the ordinary
 * per-unit subtotal for any fee that is not percent-of-total, honouring
 * the discount — a flat fee is legitimate and `checkItemPriceFormula`
 * (`@cfs/core/schemas/common.ts`) deliberately does not assert the converse.
 *
 * This is what keeps the CRMS window honest: during it CRMS remains the author
 * of the fee amount and CFS computes nothing, so there is nothing for the two to
 * drift about. The rate authority moves at cutover, not here.
 *
 * ## ⚠️ `subtotal_cents` is load-bearing for Xero, and this is where it differs
 * ## from the totals rollup
 *
 * The totals rollup costs a fee into the SAME discounted amount in all three
 * of `subtotal_cents` / `subtotal_discounted_cents` / `total_cents`. That is
 * right for what it feeds — {@link getTransactionFeeTotals} reads only
 * `total_cents` — but it is the wrong thing to STORE, because `xeroLineMoney`
 * (`api-cloudrun/src/lib/xeroBodies.ts`) derives `UnitAmount` from
 * `price.subtotal_cents` and derives `DiscountRate` from
 * `price.discount.amount_cents` over that same base. Storing the discounted
 * amount in `subtotal_cents` would hand Xero a pre-discounted unit price AND
 * the discount rate to apply to it — the discount taken twice, on a live ledger
 * with no dev tenant.
 *
 * So this returns the pre-discount subtotal in `subtotal_cents`, exactly as
 * {@link calculateItemPrice} does for every other line type. The totals rollup
 * is unaffected either way: it reads a fee's `total_cents` (the discounted
 * amount), never the stored subtotal.
 *
 * ⚠️ **The two now sit ~330 lines apart in one file, deliberately disagreeing
 * about what `subtotal_cents` means for a fee.** They used to be held apart by
 * living in different repos. `tests/orders.test.ts` pins the disagreement, so
 * "tidying" one into the other goes red rather than double-discounting a live
 * Xero ledger.
 *
 * ## Taxes are `[]` structurally, not by policy
 *
 * `ITEM_CONTRACTS` gives `transaction_fee` `pricing: "from_total"`, and every
 * tax path here gates on {@link isPreTaxItem} / {@link isPreTaxPricingItem} —
 * so a fee is untaxable by construction rather than by a data carve-out on COA
 * 4700. That structural exemption is the payoff the whole migration bought, and
 * returning anything but `[]` here would hand it back.
 *
 * ## No money arithmetic happens here
 *
 * Every cent comes out of {@link calculateTransactionFeeAmountCents}. The
 * single expression below is an integer subtraction of two exact cent counts,
 * which is closed under the storage quantum (`cfs-money`: add/subtract/
 * multiply-by-integer are exact; 0 wrong in 200,000 measured). Nothing here
 * rounds, so nothing here can round differently from the pre-tax path.
 *
 * @param item the line being priced — input shape or stored shape, either works.
 * @throws Error on a non-fee item. A `percent_of_total` price is NO LONGER a
 *   throw — see the percent arm in the body for the contract it stores instead,
 *   and why the "a stored zero is dropped from the rollup" half of the old
 *   reasoning was never true.
 */
export function priceTransactionFeeLine(item: PricingItem): LinePriceMoney {
  if (!isTransactionFeePricingItem(item)) {
    throw new Error(
      "Item is not a transaction fee: wrong type, or missing price/quantity",
    );
  }
  // ── The percent arm returns NO money: the document supplies it ──────
  //
  // A `percent_of_total` fee's amount is a property of the DOCUMENT, not of
  // the line: it is not knowable until every pre-tax line has been summed. So
  // this returns zeros as a placeholder, and `priceDocument` stage 4 overwrites
  // them with the costed amount, which it STORES on the line (D6 of
  // api-cloudrun#997). A fee line stored before D6 still carries the zeros.
  //
  // This used to throw, on the reasoning that storing a zero would be dropped
  // from the rollup and would push `UnitAmount: 0` to Xero. The first half was
  // never true — {@link getTransactionFeeTotals} runs on the COPIES
  // the totals pass produces, never on the stored line, so a stored zero
  // is invisible to it. The second half was true and is now the Xero seam's
  // job: it reads the rollup for a percent fee and the stored pre-discount
  // `subtotal_cents` for a flat one. Reading the rollup for BOTH would hand
  // Xero a discounted `UnitAmount` beside a `DiscountRate` — the discount
  // taken twice, on a live ledger with no dev tenant.
  //
  // ⚠️ **A discount is dropped rather than carried**, deliberately.
  // {@link calculateTransactionFeeAmountCents}'s percent arm never reads
  // `price.discount`, so a stored discount would describe a reduction nothing
  // applies. Storing `null` makes the line agree with the only function that
  // prices it; carrying it would make the document assert a charge it did not
  // make.
  if (item.price.base_percent != null) {
    return {
      subtotal_cents: 0,
      subtotal_discounted_cents: 0,
      discount: null,
      taxes: [],
      total_cents: 0,
    };
  }

  const subtotal_discounted_cents = calculateTransactionFeeAmountCents(item, 0);

  // The undiscounted subtotal, from the SAME function over a discount-free
  // copy — so both numbers come out of one implementation and cannot round
  // differently. Reimplementing `base × quantity` here would be a second money
  // author for the same line, which is the thing this function exists to
  // prevent.
  const subtotal_cents = item.price.discount
    ? calculateTransactionFeeAmountCents(
      { ...item, price: { ...item.price, discount: null } },
      0,
    )
    : subtotal_discounted_cents;

  return {
    subtotal_cents,
    subtotal_discounted_cents,
    // Integer subtraction of two exact cent counts — closed, nothing rounds.
    // Signed: `calculateItemSubtotal` deliberately admits a `flat` discount
    // larger than the line, so this can legitimately be negative.
    discount: item.price.discount
      ? {
        rate: item.price.discount.rate,
        type: item.price.discount.type,
        amount_cents: subtotal_cents - subtotal_discounted_cents,
      }
      : null,
    taxes: [],
    // No tax term: a fee is never taxed, so the total IS the discounted amount.
    total_cents: subtotal_discounted_cents,
  };
}

/**
 * THE branch decision — the one place a new item type is taught how its money
 * is computed.
 *
 * Three arms, and the residual one **throws**. It used to be
 * `isPreTaxPricingItem(…) ? price : {…all zeros}` at one writer, read as a safe
 * fallback for structural items. It is not one: a divider has already been
 * filtered out by every caller, so by here the item is a LINE, and a line with
 * no price is a defect rather than a shape. Adding a fee arm beside the zeros
 * would have fixed the fee and left the next item type to zero itself the same
 * way, so the branch is closed instead: priced, or refused by name.
 *
 * ⚠️ The three arms are NOT a partition of two — an item can be neither pre-tax
 * nor from-total. A `destination`/`group` divider has `pricing: "none"`, and an
 * item off a Firestore document can carry a type with no contract at all.
 *
 * @param label an identifier for the refusal message — a line uid, typically.
 *   Message quality only; nothing branches on it.
 * @throws Error when the item's type has no pricing rule, and (through
 *   {@link priceTransactionFeeLine}) on a `percent_of_total` fee. Callers that
 *   need an HTTP status convert at their own boundary — this package throws
 *   plain `Error` by convention throughout.
 */
export function computeLineMoney(
  item: PricingItem,
  taxes: Tax[],
  label?: string,
  opts: LinePricingOptions = {},
): LinePriceMoney {
  if (isPreTaxPricingItem(item)) return calculateItemPrice(item, taxes, opts);
  if (isTransactionFeePricingItem(item)) {
    if ((item.price.stated_cents ?? null) !== null) {
      throw new PriceRefusalError(`Line ${label ?? "(unidentified)"} is a transaction fee: its money is the document's, so it states no total`);
    }
    return priceTransactionFeeLine(item);
  }
  throw new Error(
    `Line ${label ?? "(unidentified)"} has type "${item.type}", which has no ` +
      `pricing rule — it is neither a pre-tax line nor a transaction fee`,
  );
}

/**
 * Assemble a stored line `price` object from its declared half and its money
 * half.
 *
 * Generic in the caller's own price shape, so an order caller keeps
 * `replacement_cents` and an invoice caller can never gain one — **the spread
 * carries the shape, and this function never names it.** That is what lets one
 * implementation serve both documents; a builder that knew which document it
 * was building for would have to be right about it at every call site.
 *
 * ## The fee normalization, applied once
 *
 * On a `from_total` line four things are forced, and each is forced **only
 * where the key is already present** on `declared` — so an invoice line never
 * gains a `replacement_cents` it does not declare:
 *
 * - `replacement_cents: null` — `ITEM_CONTRACTS.transaction_fee.replacement` is
 *   `forbidden` and `checkItemContract` reads `!= null`, so a `0` fails as
 *   surely as a real amount. A stored `sale` line legitimately carries `0`, and
 *   the product cascade RE-TYPES such a line in place.
 * - `taxes: []` — the structural exemption above.
 * - `taxes_base: []` — only when the caller authors the key at all; see below.
 *
 * ## `taxesBase` is the PROJECTED half
 *
 * Supplied by the writer because only the writer knows the source: the line's
 * own charged taxes for the CRMS-order and native-order writers, and the
 * **product's** taxes for the product-write cascade, which is a product-default
 * snapshot rather than what the line charges. Deriving it here would silently
 * replace that snapshot.
 *
 * **Omitting `taxesBase` means "this writer does not author the key"**, and the
 * result then carries none — which is what keeps the CRMS invoice writer's
 * 8-key literal at 8 keys. Widening a writer's key set is not free: the items
 * array is `isEqual`-diffed on every CRMS event, so a new key on ~9k stored
 * lines reads as a replacement on each, bumps `version`, and re-pushes every
 * CRMS invoice to Xero against a ~1,000/day cap.
 *
 * ⚠️ **Never introduce a key holding `undefined`.** Firestore rejects it
 * outright and lodash `isEqual` counts it as a difference from an absent key.
 * The spread form below is the one `projectOrderItemToInvoiceItem` uses.
 *
 * ## It asserts the money it is handed
 *
 * Two writers supply their own {@link LinePriceMoney} rather than computing one
 * — the CRMS invoice ingest (money from CRMS) and the Xero restate script
 * (money from Xero) — and between them they account for the whole stored
 * invoice corpus. The identities {@link calculateItemPrice} guarantees by
 * construction are therefore *unguaranteed* on exactly the path where the money
 * did not come from this package, so they are checked here rather than assumed.
 * A location ratchet needs a value assertion beside it.
 *
 * ## No arithmetic
 *
 * This function computes nothing. It spreads already-computed integer cents and
 * carries the 4dp rate families (`base_percent`, `discount.rate`,
 * `taxes[].rate`) through untouched — a rate is not an amount, and a spread
 * cannot commit the `beta.117` class of defect.
 *
 * @throws Error when the supplied money fails one of its internal identities.
 */
export function assembleLinePrice<P extends object>(
  declared: P,
  money: LinePriceMoney,
  item: PricingItem,
  opts?: { taxesBase?: TaxRefType[] },
): P & LinePriceMoney & { taxes_base?: TaxRefType[] } {
  const isFee = isFromTotalItemType(item.type);

  // Built through a string-keyed record rather than a spread literal so the
  // presence checks below can be written against a generic `P` at all. The
  // one cast is on the way OUT, where the intersection is the whole claim.
  const out: Record<string, unknown> = {};
  Object.assign(out, declared, money);

  if (isFee) {
    out.taxes = [];
    if ("replacement_cents" in out) out.replacement_cents = null;
  }
  if (opts?.taxesBase !== undefined) {
    out.taxes_base = isFee ? [] : opts.taxesBase;
  }

  assertLineMoneyIdentities(out as unknown as LinePriceMoney, item.type);

  return out as P & LinePriceMoney & { taxes_base?: TaxRefType[] };
}

/**
 * The keys of a stored price that are neither money nor `taxes_base` — the
 * DECLARED half {@link assembleLinePrice} is handed.
 */
export type DeclaredPriceKey<T> = Exclude<keyof T, keyof LinePriceMoney | "taxes_base">;

/**
 * The declared half of a stored ORDER line price, derived from
 * `OrderDocItemPriceType` rather than listed at each writer.
 *
 * 🔴 **A hand-written declared literal drops every key it does not name, and
 * that is not hypothetical.** `buildLineItem` (api-cloudrun) named four keys and
 * not `base_percent`, so every percent-of-total fee line lost its rate after
 * the catalog had filled it and the price-shape check refused the write
 * (api-cloudrun#984) — at least the fourth drop of that shape.
 *
 * The `Record` annotation makes this exhaustive in BOTH directions: a key added to the
 * interface and not here, or named here and not on the interface, is a compile
 * error. `tests/orders.test.ts` asserts the same set against the runtime schema,
 * which the type cannot see.
 */
export const ORDER_DECLARED_PRICE_KEYS: Record<DeclaredPriceKey<OrderDocItemPriceType>, true> = {
  price_formula: true,
  rates: true,
  counts: true,
  base_percent: true,
  replacement_cents: true,
  stated_cents: true,
};

/** The declared half of a stored INVOICE line price — see {@link ORDER_DECLARED_PRICE_KEYS}. */
export const INVOICE_DECLARED_PRICE_KEYS: Record<DeclaredPriceKey<InvoiceDocItemPriceType>, true> = {
  price_formula: true,
  rates: true,
  counts: true,
  base_percent: true,
  stated_cents: true,
};

/** What a writer must have resolved before it can declare a price. */
interface DeclaredPriceInput {
  price_formula: PriceFormulaRef | null;
  rates: RateSnapshot[];
  /** Absent on a line `priceDocument` has not metered yet: declared as `[]`. */
  counts?: TierCount[];
  base_percent?: number | null;
  replacement_cents?: number | null;
  /** The stated gross (ruling 189); `null` on a rate line. */
  stated_cents?: number | null;
}

/**
 * An order line's declared price half: EVERY declared key of the stored price,
 * read off `OrderDocItemPriceType` (so a key added there is a compile error in
 * the builder below), each stated — `null` for none (ruling 204: a stored row
 * states every key, so a rate line states `stated_cents: null`).
 */
export type OrderDeclaredPrice = Pick<OrderDocItemPriceType, DeclaredPriceKey<OrderDocItemPriceType>>;

/** An invoice line's declared price half — see {@link OrderDeclaredPrice}. */
export type InvoiceDeclaredPrice = Pick<InvoiceDocItemPriceType, DeclaredPriceKey<InvoiceDocItemPriceType>>;

/**
 * Copy exactly the declared keys off an input price, normalizing an absent
 * nullable key to `null`. Extra keys (computed money, `discount`, `taxes`) are
 * ignored — they are the pricer's, not the caller's.
 *
 * ⚠️ **Every order line therefore carries `base_percent`** — `null` on all but a
 * percent-of-total fee line — and `stated_cents`, `null` on a rate line.
 */
export function declaredOrderPrice(price: DeclaredPriceInput): OrderDeclaredPrice {
  return { ...declaredInvoicePrice(price), replacement_cents: price.replacement_cents ?? null };
}

/** Copy exactly the invoice's declared keys — see {@link declaredOrderPrice}. */
export function declaredInvoicePrice(price: DeclaredPriceInput): InvoiceDeclaredPrice {
  return {
    price_formula: price.price_formula,
    rates: price.rates,
    // An unmetered line declares `[]`.
    counts: price.counts ?? [],
    base_percent: price.base_percent ?? null,
    stated_cents: price.stated_cents ?? null,
  };
}

/**
 * The two identities {@link calculateItemPrice} produces by construction, and
 * which a caller-supplied {@link LinePriceMoney} can violate:
 *
 * ```
 * discount.amount_cents === subtotal_cents − subtotal_discounted_cents
 * total_cents           === subtotal_discounted_cents + Σ taxes[].amount_cents
 * ```
 *
 * Whole cents on both sides — a money comparison is never a float epsilon.
 * `discount: null` asserts nothing: a line with no discount says nothing about
 * the two subtotals, and the CRMS ingest legitimately derives a subtotal that
 * differs from its charge total for reasons other than a discount.
 */
function assertLineMoneyIdentities(money: LinePriceMoney, type: string): void {
  if (money.discount) {
    const expected = money.subtotal_cents - money.subtotal_discounted_cents;
    if (money.discount.amount_cents !== expected) {
      throw new Error(
        `Line price is internally inconsistent (type "${type}"): ` +
          `discount.amount_cents is ${money.discount.amount_cents} but ` +
          `subtotal_cents − subtotal_discounted_cents is ${expected}`,
      );
    }
  }
  let taxSumCents = 0;
  for (const t of money.taxes) taxSumCents += t.amount_cents;
  const expectedTotal = money.subtotal_discounted_cents + taxSumCents;
  if (money.total_cents !== expectedTotal) {
    throw new Error(
      `Line price is internally inconsistent (type "${type}"): total_cents is ` +
        `${money.total_cents} but subtotal_discounted_cents + Σ taxes is ` +
        `${expectedTotal}`,
    );
  }
}

// ── Aggregation functions ────────────────────────────────────────

/**
 * Calculate the total discount amount, in cents, across all pre-tax items.
 */
function getTotalDiscountCents(items: LineItem[]): number {
  if (!Array.isArray(items)) {
    throw new Error("items must be an array");
  }

  let totalCents = 0;
  for (const item of items) {
    if (!isPreTaxItem(item)) continue;
    totalCents += calculateItemDiscountCents(item);
  }

  return totalCents;
}

/**
 * Aggregate tax PriceModifiers by name across all pre-tax items.
 */
function getTaxTotals(
  items: LineItem[],
  taxes: Tax[],
): PriceModifier[] {
  if (!Array.isArray(items)) {
    throw new Error("items must be an array");
  }

  const totals: Record<
    string,
    { uid: string; rate: number; type: "percent" | "flat"; amount_cents: number }
  > = {};

  for (const item of items) {
    if (!isPreTaxItem(item)) continue;

    const itemTaxes = calculateItemTax(item, taxes);
    for (const tax of itemTaxes) {
      if (tax.amount_cents === 0) continue;

      if (!totals[tax.name]) {
        totals[tax.name] = { uid: tax.uid, rate: tax.rate, type: tax.type, amount_cents: 0 };
      }
      totals[tax.name].amount_cents += tax.amount_cents;
    }
  }

  return Object.entries(totals).map(([name, { uid, rate, type, amount_cents }]) => ({
    uid,
    name,
    rate,
    type,
    amount_cents,
  }));
}

/**
 * Aggregate priced fee lines into the document-level `transaction_fees` rollup.
 *
 * Input is fee ITEMS carrying a costed `price` (as produced by the second pass
 * of the audit oracle, or `priceDocument`'s stored fee lines); output is a
 * `PriceModifier[]` — a rate-and-amount summary, which is a genuinely different
 * shape from a line and stays one. The fee's identity comes from the item
 * itself now that the price no longer carries a nested `{uid, name}`: a line
 * item's `uid` IS its product uid, which is exactly what the old
 * `price.uid` held.
 */
export function getTransactionFeeTotals(items: LineItem[]): PriceModifier[] {
  const totals: Record<
    string,
    { uid: string; rate: number; type: "percent" | "flat"; amount_cents: number }
  > = {};

  for (const item of items) {
    if (!isTransactionFeeItem(item)) continue;

    const amountCents = item.price.total_cents;
    if (amountCents === 0) continue;

    if (!totals[item.name]) {
      const isPercent = item.price.base_percent != null;
      totals[item.name] = {
        uid: item.uid,
        // `PriceModifier.rate` is DOLLARS on the flat arm and a PERCENTAGE on
        // the percent arm — the same discriminated contract as `Discount.rate`
        // — so the two arms read different source fields. This single line is
        // what `price.base`'s two units used to hide: it read one field and
        // relabelled it `rate` regardless of which unit was in it.
        // A flat fee is on the Fixed formula: its one rate is the flat amount.
        rate: isPercent ? (item.price.base_percent ?? 0) : fromCents(item.price.rates[0]?.amount_cents ?? 0),
        type: isPercent ? "percent" : "flat",
        amount_cents: 0,
      };
    }
    totals[item.name].amount_cents += amountCents;
  }

  return Object.entries(totals).map(([name, { uid, rate, type, amount_cents }]) => ({
    uid,
    name,
    rate,
    type,
    amount_cents,
  }));
}

/**
 * Cost every `transaction_fee` line against a document subtotal, returning
 * copies with the computed amount written into `price`.
 *
 * Shared by the order and invoice totals so the two cannot drift — they were
 * two byte-identical loops, and the invoice copy was reading `price.rate` /
 * `price.type` off a shape invoice line items have never had.
 */
function costTransactionFees(items: LineItem[], basisCents: number): LineItem[] {
  const costed: LineItem[] = [];
  for (const item of items) {
    if (!isTransactionFeeItem(item)) continue;
    const amountCents = calculateTransactionFeeAmountCents(item, basisCents);
    costed.push({
      ...item,
      price: {
        ...item.price,
        subtotal_cents: amountCents,
        subtotal_discounted_cents: amountCents,
        total_cents: amountCents,
      },
    });
  }
  return costed;
}

/**
 * The six totals fields an order and an invoice compute identically.
 *
 * Deliberately the **intersection**, not a superset: both document totals are
 * `z.strictObject`s embedded in schemas `assertValidPatch` enforces at write
 * time, so an order doc carrying `amount_paid_cents` — or an invoice doc
 * carrying `replacement_total_cents` — fails validation. Each caller appends
 * its own tail.
 *
 * ⭐ **DERIVED from `OrderDocTotalsType`, not hand-declared — core#97.** This
 * docblock used to say it was "one of the places a rename does NOT arrive as a
 * compile error automatically", and that was true: it was a third hand-written
 * copy of six fields the order and invoice schemas each declared separately, and
 * it had to be remembered in the same commit as both.
 *
 * A `Pick` closes the loop the schema side opened. The two schemas now reference
 * one `TotalsCore` instance per field (`schemas/order.ts`, guarded by
 * `tests/totals-parity.test.ts`), and this names the six keys literally against
 * the order's interface — so renaming any of them breaks HERE, at compile time,
 * rather than being caught by whoever remembers.
 *
 * ⚠️ **`Pick` and not the shared shape's inferred type**, deliberately: an
 * explicit type expression is what JSR can emit and what
 * `deno task check:declarations` requires, and a mapped type over a const's
 * inference is exactly the "slow type" that ships a wrong `.d.ts` to npm
 * consumers rather than failing.
 */
export type DocumentTotalsCore = Pick<
  OrderDocTotalsType,
  | "discount_amount_cents"
  | "subtotal_cents"
  | "subtotal_discounted_cents"
  | "taxes"
  | "transaction_fees"
  | "total_cents"
>;

/**
 * The two-pass totals RE-DERIVATION behind the audit oracle: pre-tax subtotals
 * re-priced from each line's inputs, then transaction fees costed against
 * `subtotal_discounted` + tax. Private: since api-cloudrun#997 step 2 a writer
 * never totals this way — `priceDocument` sums stored line money — and the only
 * question left for re-derivation is the audit one.
 *
 * - **`replacement_total` stays outside**, because
 *   {@link calculateReplacementTotals} reads the **unfiltered** items and is
 *   order-only.
 * - **The invoice oracle pre-filters `flattenForXero(items)` and the document
 *   one does not**, which is safe because that filter is arithmetically inert here: it
 *   keeps `itemContract(type).kind === "line"`, every `kind: "divider"` member
 *   has `pricing: "none"` (pinned both directions at compile time by
 *   `_lineParity` in `schemas/common.ts`), and every predicate below gates on
 *   `pricing`. An unrecognised type is dropped by both. `filter` preserves
 *   order, and the fold accumulates in integer cents, so no float
 *   associativity hazard exists even if it did not.
 *
 * Not exported to templates — a rendered document reads its **stored**
 * `totals`, and recomputing at render time is how a document comes to disagree
 * with the doc it renders.
 */
function rederiveTotalsFromInputs(items: LineItem[], taxes: Tax[]): DocumentTotalsCore {
  // Pass 1: compute subtotals from pre-tax items.
  //
  // Plain `+=` over integer cents. currency.js was here to make summing money
  // safe against float associativity; with every addend an exact integer count
  // of cents there is nothing left for it to protect, and routing integers
  // through a decimal type would only re-introduce the float it was guarding.
  let subtotalCents = 0;
  let subtotalDiscountedCents = 0;

  for (const item of items) {
    if (!isPreTaxItem(item)) continue;
    const result = calculateItemSubtotal(item);
    subtotalCents += result.subtotal_cents;
    subtotalDiscountedCents += result.subtotal_discounted_cents;
  }

  const discount_amount_cents = getTotalDiscountCents(items);
  const taxTotals = getTaxTotals(items, taxes);


  // Pass 2: cost the transaction fees, against the CAPTURED amount.
  //
  // The basis is `subtotal_discounted + tax`, not the pre-tax subtotal, and that
  // is a decided product question rather than an implementation detail
  // (api-cloudrun#401, decided 2026-08-14): a card processor charges on the
  // amount actually captured, and the customer pays tax. Costing the fee off the
  // pre-tax figure under-charges by the fee rate times the tax.
  //
  // ⚠️ **No circularity, and it is worth stating because the expression looks
  // like there could be.** A `transaction_fee` is not an `isPreTaxItem`, so
  // `getTaxTotals` above never sees one: the tax half of `feeBasisCents` is fully determined
  // before this line, and the fee it feeds is itself untaxed (Card Fee and the
  // Distance/Holiday/Rush surcharges are all `tax_class: none` by policy). A
  // future decision to TAX a fee would make this genuinely circular and needs a
  // different shape, not a bigger expression.
  //
  // ⚠️ **No longer inert.** This said "0 prod invoices carry a non-empty
  // `totals.transaction_fees`, because the Card Fee is still a CRMS-authored
  // `sale` line" — true when it was written, false since 2026-08-18, when
  // api-cloudrun#401 flipped both Card Fee products to `transaction_fee`. **124
  // prod invoices and 79 orders now carry one**, so this arm runs on the money
  // path rather than standing ready for a migration.
  //
  // Worth knowing because the claim was load-bearing elsewhere: the manager's
  // `TotalsTable` flat-rate arm had never executed for the same reason, and it
  // shipped a 100x error ($43.60 rendering as $0.43) that only became reachable
  // when this stopped being true.
  // `subtotal_discounted + Σ tax` — through the exported helper, so a per-row
  // reader of one fee's amount costs it against exactly this basis.
  const feeBasisCents = transactionFeeBasisCents({ subtotal_discounted_cents: subtotalDiscountedCents, taxes: taxTotals });
  const transaction_fees = getTransactionFeeTotals(
    costTransactionFees(items, feeBasisCents),
  );

  let feeSumCents = 0;
  for (const entry of transaction_fees) {
    feeSumCents += entry.amount_cents;
  }

  return {
    discount_amount_cents,
    subtotal_cents: subtotalCents,
    subtotal_discounted_cents: subtotalDiscountedCents,
    taxes: taxTotals,
    transaction_fees,
    total_cents: feeBasisCents + feeSumCents,
  };
}

/**
 * **The audit oracle: document totals RE-DERIVED from line inputs**, independently
 * of the money stored on the lines.
 *
 * `priceDocument` (`@cfs/core/utils/price-document`) makes totals a SUM of stored
 * line money. The hourly totals-drift check (api-cloudrun#575) must keep asking
 * the other question — "do the stored numbers still follow from the inputs?" —
 * because pointing it at the sum would check the implementation against itself
 * (D2 of api-cloudrun#997). Since step 2 of that campaign it is the ONLY way
 * core re-derives totals; the writers' `calculateOrderTotals` /
 * `calculateInvoiceTotals` are deleted.
 */
export function rederiveDocumentTotalsForAudit(items: LineItem[], taxes: Tax[]): DocumentTotalsCore {
  return rederiveTotalsFromInputs(items, taxes);
}

// ── Order inspection helpers ─────────────────────────────────────

/** Check whether any line item is a rental. */
export function orderHasRentals(items: LineItem[]): boolean {
  if (!Array.isArray(items)) throw new Error("items must be an array");
  return items.some((item) => item.type === "rental");
}

/** Check whether any pre-tax line item has a discount. */
export function orderHasDiscount(items: LineItem[]): boolean {
  if (!Array.isArray(items)) throw new Error("items must be an array");
  return items.some((item) =>
    isPreTaxItem(item) && item.price.discount !== null
  );
}

/** Check whether any pre-tax line item has taxes applied. */
export function orderHasTax(items: LineItem[]): boolean {
  if (!Array.isArray(items)) throw new Error("items must be an array");
  return items.some((item) =>
    isPreTaxItem(item) && item.price.taxes.length > 0
  );
}

// ── Replacement totals ──────────────────────────────────────────

/** Replacement cost totals for an order, with and without tax. */
export interface ReplacementTotals {
  subtotal_cents: number;
  tax_cents: number;
  total_cents: number;
}

/**
 * Calculate the total replacement cost across all pre-tax items that carry a
 * NON-ZERO replacement value on their price object.
 *
 * **Non-zero, not "present".** `price.replacement_cents` is a field on every
 * priced line rather than a rental-only one, so presence says nothing; see the
 * guard below for what testing presence used to admit, and what it started to
 * cost once a `flat` tax became reachable.
 *
 * Returns `subtotal_cents` (sum of replacement × quantity), `tax_cents` (taxes
 * applied to that subtotal), and `total_cents` (subtotal + tax).
 *
 * **Multiply-then-round, per line.** The per-line product is rounded once, at
 * the line, and the rounded lines are summed — which is not the same number as
 * rounding a per-unit figure first and multiplying it. `quote.eta` in the
 * `templates` repo hand-rolls the opposite order, and under integer cents the
 * two diverge systematically rather than coincidentally; that divergence is
 * tracked as Phase C3 work, and this function is the side that is right.
 */
export function calculateReplacementTotals(
  items: LineItem[],
  taxes: Tax[],
): ReplacementTotals {
  if (!Array.isArray(items)) {
    throw new Error("items must be an array");
  }

  let subtotalCents = 0;
  let taxTotalCents = 0;

  for (const item of items) {
    if (!isPreTaxItem(item)) continue;

    // `0` means "nothing to replace", and it is what every non-rental priced
    // line carries — `replacement_cents` is schema-REQUIRED whenever
    // `stock_method !== "none"` (`schemas/common.ts`), so a sale, a service and
    // a `replacement` twin all store it, and all store it at 0. Nothing writes
    // `null`: measured across the whole `quote` fixture set, 0 nulls against 38
    // lines sitting at exactly 0.
    //
    // So the old `== null` test admitted EVERY priced line. That cost blank
    // rows for as long as a zero row contributed zero — and stopped being free
    // the moment a `flat` tax existed, because the flat arm of
    // `computeItemTaxAmountCents` reads the QUANTITY and ignores the subtotal.
    // A zero-priced component carrying a $0.05/unit levy at quantity 240 then
    // adds $12.00 of tax to a $0.00 replacement subtotal, and the caller's
    // "Total Replacement Cost" is inflated by a levy no replacement triggers.
    //
    // Truthy rather than `> 0` deliberately: a NEGATIVE replacement cost is
    // meaningless rather than merely absent, and dropping it silently would
    // hide the corruption instead of showing it.
    if (!item.price.replacement_cents) continue;

    const quantity = item.quantity;
    // `× qty ÷ QTY_SCALE`, matching `perUnitSubtotal` — an order quantity is
    // `z.int()` today, so the scale is a no-op there, but the fold is written
    // once for a possibly-fractional quantity rather than assuming.
    const qty = BigInt(Math.round(quantity * Number(QTY_SCALE)));
    const itemReplacementSubtotalCents = Number(
      roundDivHalfUp(BigInt(item.price.replacement_cents) * qty, QTY_SCALE),
    );
    subtotalCents += itemReplacementSubtotalCents;

    for (const itemTax of item.price.taxes) {
      const taxDoc = taxes.find((t) => t.uid === itemTax.uid);
      if (!taxDoc) continue;

      // Delegated rather than repeated. This WAS a second, independent copy of
      // the percent/flat branch — so core#47's fix to `computeItemTaxAmountCents`
      // would not have reached it, and the replacement path would have kept the
      // float ratio the rest of the module had migrated off. One formula, one
      // place to be wrong.
      taxTotalCents += computeItemTaxAmountCents(
        taxDoc,
        itemReplacementSubtotalCents,
        quantity,
      );
    }
  }

  return {
    subtotal_cents: subtotalCents,
    tax_cents: taxTotalCents,
    total_cents: subtotalCents + taxTotalCents,
  };
}

// ── Path computation ──────────────────────────────────────────────

/**
 * The structural divider hierarchy of an ORDER's items array, outermost first.
 *
 * A divider's index here is its level: encountering one closes every level at
 * or below it and opens its own. So a `destination` (level 0) ends the group
 * that preceded it, while a `group` (level 1) only ends a sibling group.
 *
 * Invoices nest one level deeper — see `INVOICE_ITEM_LEVELS` in
 * `@cfs/core/utils/invoices`. Fulfillments share the order hierarchy.
 */
export const ORDER_ITEM_LEVELS = ["destination", "group"] as const;

/**
 * The item surface the structural/path helpers read: identity, type, and path.
 *
 * Narrower than {@link LineItem} deliberately — these helpers never look at
 * `name`, `price` or `quantity`, and callers legitimately hold items that have
 * none of them yet (api-cloudrun's CRMS `ItemLike` is exactly this shape). Typing
 * them at `LineItem` is what forced `as unknown as LineItem[]` at those sites.
 */
export interface StructuralItem {
  uid: string;
  type: ItemTypeType;
  path?: string[];
}

/**
 * Build a set of structural item uids (dest/group) from items array.
 * Used to distinguish structural path elements from product parent refs.
 *
 * Order-shaped by default. `computeItemPaths` does NOT call this — it derives
 * the set from whichever `levels` it was handed, so an invoice's `order`
 * dividers count as structural there too. That asymmetry is why this keeps its
 * own two-type test rather than reading `ITEM_CONTRACTS[type].kind`: switching
 * to the contract would silently make `order` dividers structural here, for
 * every invoice caller.
 */
export function getStructuralUids(items: StructuralItem[]): Set<string> {
  return new Set(
    items.filter((i) => i.type === "destination" || i.type === "group").map((i) => i.uid),
  );
}

/**
 * Get the parent product uid from an item's path.
 * Returns null for non-components (where path.at(-2) is a structural uid or absent).
 */
export function getParentProductUid(item: StructuralItem, structuralUids: Set<string>): string | null {
  const secondToLast = item.path?.at(-2);
  if (!secondToLast) return null;
  if (structuralUids.has(secondToLast)) return null;
  return secondToLast;
}

/**
 * Return the contiguous index range covering an item and every descendant of it,
 * derived purely from `path` (not from item types or adjacency rules).
 *
 * `computeItemPaths` lays items out depth-first, so descendants of `items[index]`
 * are always contiguous starting at `index + 1` and run until the first item
 * whose path does not start with `items[index].path`.
 *
 * Generic over any `{ path: string[] }` so it works on order line items, invoice
 * line items (whose paths are scoped by an order divider uid), and any other
 * path-keyed flat array.
 */
export function getItemSubtreeRange<T extends { path: string[] }>(
  items: T[],
  index: number,
): { startIndex: number; endIndex: number } {
  const prefix = items[index].path;
  let endIndex = index;
  for (let i = index + 1; i < items.length; i++) {
    const p = items[i].path;
    if (p.length < prefix.length) break;
    let matches = true;
    for (let j = 0; j < prefix.length; j++) {
      if (p[j] !== prefix[j]) { matches = false; break; }
    }
    if (!matches) break;
    endIndex = i;
  }
  return { startIndex: index, endIndex };
}

/**
 * A single path mismatch reported by {@link validateItemPaths} or
 * {@link validateInvoiceItemPaths} (re-exported from `@cfs/core/utils/invoices`).
 */
export interface ItemPathIssue {
  /** Index of the offending item in the input array. */
  index: number;
  /** The item's `uid` (or `undefined` if missing). */
  uid: string | undefined;
  /** The path that was actually persisted on the item. */
  path: string[];
  /** The path that {@link computeItemPaths} would produce for this item. */
  expected: string[];
}

/**
 * Assert every line item's `path` matches what {@link computeItemPaths} would
 * produce — i.e. structural prefix + component ancestry + self uid, with no
 * stale dest/group uids from prior drag positions.
 *
 * Use as a defensive write-time invariant: any client (manager, webhook
 * handlers, manual firestore_admin pokes) that writes orders should pipe
 * `items` through `computeItemPaths` first, so a non-empty result here means
 * the client skipped the recompute step.
 *
 * Reports per-index mismatches; under the depth-first contiguity invariant,
 * an index whose `uid` doesn't match the recomputed array's uid at the same
 * index is also a violation (the array needs re-linearization). The original
 * path is reported so the caller can diff against `expected`.
 *
 * Returns `[]` when every path is clean and order is canonical.
 */
export function validateItemPaths<T extends LineItem>(items: T[]): ItemPathIssue[] {
  return validatePathsAgainst(items, computeItemPaths);
}

/**
 * The fixed-point comparison behind {@link validateItemPaths} and
 * `validateInvoiceItemPaths`, parameterised on the recompute.
 *
 * **Call the named wrappers, not this.** The workspace rule that invoice items
 * must go through `computeInvoiceItemPaths` *by name* exists because handing
 * invoice items the order hierarchy silently drops every `order` divider out of
 * every path — and a `recompute` parameter is exactly the shape that lets that
 * happen at a call site rather than at a definition. This exists so the two
 * wrappers cannot drift, not to make the recompute a caller's choice.
 *
 * It is also a **fixed-point** check, and therefore cannot be the only guard:
 * it agrees with whatever `recompute` produces, so it inherits every hole in
 * it. Pair it with a property that holds independently — `validateItemParentage`
 * against the contract table, and the direct `path.length >= 1` /
 * `path.at(-1) === uid` assertions in `api-cloudrun/src/lib/validate.ts`.
 */
export function validatePathsAgainst<T extends LineItem>(
  items: T[],
  recompute: (items: T[]) => { uid: string; path: string[] }[],
): ItemPathIssue[] {
  const recomputed = recompute(items);
  const issues: ItemPathIssue[] = [];
  for (let i = 0; i < items.length; i++) {
    const original = items[i].path ?? [];
    const expected = recomputed[i].path;
    const orderMismatch = items[i].uid !== recomputed[i].uid;
    if (
      orderMismatch ||
      original.length !== expected.length ||
      original.some((seg, j) => seg !== expected[j])
    ) {
      issues.push({ index: i, uid: items[i].uid, path: original, expected });
    }
  }
  return issues;
}

/** A single parentage violation reported by {@link validateItemParentage}. */
export interface ItemParentageIssue {
  /** Index of the offending item in the input array. */
  index: number;
  /** The item's `uid`. */
  uid: string;
  /** The item's own `type`. */
  type: string;
  /** Uid of the item's immediate structural parent (`path.at(-2)`). */
  parentUid: string;
  /** The parent's `type`, or `"<unresolved>"` when no item in the array carries that uid. */
  parentType: string;
}

/**
 * Assert every item's structural parent is a type its contract admits —
 * `ITEM_CONTRACTS[item.type].parentable_by`, resolved through `path.at(-2)`.
 *
 * **This is an INDEPENDENT property, and that is the whole point.**
 * `validateItemPaths` is a fixed-point check — "`path` equals what the
 * recompute produces" — so it can only ever agree with `computeItemPaths` and
 * inherits every hole in it. That is not hypothetical: when
 * `computeInvoiceItemPaths` returned its input unchanged on a divider-less
 * invoice, the fixed-point guard certified 79 provably-wrong items as clean,
 * corpus-wide, for as long as the hole existed. This check consults the contract
 * table instead of the normalizer, so a future hole cannot hide behind its own
 * oracle — the same reason `path.length >= 1` and `path.at(-1) === uid` are
 * asserted directly in `api-cloudrun/src/lib/validate.ts`.
 *
 * The rule it enforces is the asymmetry the corpus supports: **a divider is
 * never parented by a line item.** A `group` nested under a rental would make
 * the structural prefix `computeItemPaths` derives meaningless. Line items are
 * deliberately permissive — they are parented by dividers AND by other line
 * items (kit components).
 *
 * The document root is always legal, so an item whose `path` is just `[self]`
 * is never reported; the "must sit under a divider" rule is NOT asserted here,
 * because 78 legacy flat invoice items live at the root in prod and rejecting
 * them would make those invoices unwritable.
 *
 * Returns `[]` when every parent is admissible.
 */
export function validateItemParentage<T extends LineItem>(items: T[]): ItemParentageIssue[] {
  const typeByUid = new Map<string, string>();
  for (const item of items) typeByUid.set(item.uid, item.type);

  const issues: ItemParentageIssue[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const path = item.path ?? [];
    if (path.length < 2) continue; // root-parented — always legal
    const parentUid = path[path.length - 2];
    const contract = itemContract(item.type);
    if (!contract) continue; // unknown type — the schema union rejects it first
    const parentType = typeByUid.get(parentUid);
    if (parentType !== undefined && (contract.parentable_by as readonly string[]).includes(parentType)) {
      continue;
    }
    issues.push({
      index: i,
      uid: item.uid,
      type: item.type,
      parentUid,
      parentType: parentType ?? "<unresolved>",
    });
  }
  return issues;
}

/** A single violation reported by {@link validateZeroPricedComponents}. */
export interface ZeroPricedComponentIssue {
  /** Index of the offending item in the input array. */
  index: number;
  /** The item's `uid`. */
  uid: string;
  /** The item's `name`, for an operator-readable message. */
  name: string;
  /** The type of the resolved parent, or `"<root>"` when the line sits at the document root. */
  parentType: string;
}

/**
 * **Invariant (2) of the `zero_priced` campaign: a flagged line is a COMPONENT.**
 * Owner ruling 2026-09-07 — `path.at(-2)` must name a LINE, not a divider and not
 * the document root.
 *
 * ⚠️ **ARRAY-LEVEL, and it cannot be anything else.** Deciding whether a line is
 * a component requires resolving its parent, which requires its siblings. A
 * per-item refinement would turn the 29 test sites that parse a line item in
 * isolation red for having no sibling array — including this campaign's own pin
 * in `tests/invoices.test.ts` — and none of those failures would be about
 * `zero_priced`. Invariant (1) has no such need and IS per-item
 * ({@link checkZeroPricedAmount}).
 *
 * 🔴 **`isDividerItemType`, NOT `getStructuralUids`.** The obvious implementation
 * reuses `getStructuralUids`, which is ORDER-shaped and does not count an
 * invoice's `order` divider — so every top-level invoice line would resolve to a
 * non-divider parent and read as a legitimate component, and the check would
 * pass on exactly the documents it exists to reject.
 *
 * ⭐ **What made this reachable at all: the corpus was emptied first.** 44
 * flagged top-level lines existed across both environments — all from the deleted
 * CRMS ingest, which spread `zero_priced` into every line variant with no
 * component check — and this refinement would have made all 35 of their documents
 * unwritable. They were repaired on 2026-09-07; ordering a contract behind its
 * corpus is the whole of `optional → stop the writer → empty storage → delete`
 * applied to a refinement rather than a deletion.
 *
 * ⚠️ **A DELEGATE since 2026-09-10, and it kept its name because templates call
 * it** (`it.orders.validateZeroPricedComponents`). The rule itself is
 * `zeroPricedFlaggedNonComponents` in `schemas/common.ts`, where the ARRAY-level
 * refinement can reach it — a schema cannot import from `utils/`, and two copies
 * of one predicate is what `core#100` asked to avoid when it said to put both
 * directions in one place.
 *
 * ⭐ **The delegate also resolves the parent by PATH rather than by uid**, which
 * this body did not. The uid form was never wrong in practice — divider uids are
 * per-order UUIDs and line uids are Firestore ids, so the two sets cannot
 * collide — but `item.uid` repeats within one document in 18% of prod orders, so
 * path resolution is right by construction instead of right by coincidence.
 *
 * Returns `[]` when every flagged line is a component.
 */
export function validateZeroPricedComponents<T extends LineItem>(items: T[]): ZeroPricedComponentIssue[] {
  return zeroPricedFlaggedNonComponents(items);
}

/**
 * How deep a line sits UNDER ANOTHER LINE — 0 for a top-level line, 1 for a kit
 * component, 2 for a component of a component. What a document indents by.
 *
 * Returns a lookup built once over `items`, because every row asks and the
 * answer needs the whole array: an ancestor counts only when it is a LINE
 * present in `items`, resolved by `path` prefix.
 *
 * ⭐ **Counts line ancestors rather than subtracting divider levels**, so it is
 * indifferent to how many divider levels a grain has — `[destination, group]`
 * on an order, `[order, destination, group]` on an invoice — and to a divider
 * being ABSENT from the array. A pick-sheet leg carries its group dividers but
 * not its destination divider; a "skip the divider uids" form would count that
 * missing destination as a line and indent every row one level too deep.
 *
 * 🔴 **One document's items, never a pool.** `path` is a row identity within ONE
 * document, so on a cross-order view (a pick sheet) build one lookup per
 * `(order, destination)` section.
 *
 * ⚠️ Pass the FULL array, before any rows are hidden. A row hidden from the
 * render is still its children's ancestor, and dropping it first would pull its
 * components up a level.
 */
export function componentDepthOf(
  items: readonly { type: string; path?: readonly string[] | null }[],
): (item: { path?: readonly string[] | null }) => number {
  const SEP = String.fromCharCode(0);
  const lines = new Set<string>();
  for (const item of items) {
    if (item.path && itemContract(item.type)?.kind !== "divider") lines.add(item.path.join(SEP));
  }
  return (item) => {
    const path = item.path ?? [];
    let depth = 0;
    for (let n = 1; n < path.length; n++) {
      if (lines.has(path.slice(0, n).join(SEP))) depth++;
    }
    return depth;
  };
}

/** The money one visible row absorbs from the zero-priced components hidden beneath it. */
export interface RolledUpMoney {
  /** Σ the hidden rows' tax `amount_cents`. */
  tax: number;
  /** Σ the hidden rows' `subtotal_discounted_cents ?? subtotal_cents`. */
  subtotal: number;
  /** Σ the hidden rows' `total_cents`. */
  total: number;
}

/** The item surface {@link documentRenderRows} reads. */
export interface RenderRowItem {
  uid: string;
  type: string;
  path?: string[];
  zero_priced?: boolean | null;
  price?: {
    subtotal_cents?: number;
    subtotal_discounted_cents?: number | null;
    total_cents?: number;
    taxes?: readonly { amount_cents: number }[] | null;
  } | null;
}

/** {@link documentRenderRows}' answer — every set the quote and invoice grids draw from. */
export interface DocumentRenderRows<T extends RenderRowItem> {
  /** Every non-divider row. */
  lineItems: T[];
  /** {@link lineItems} without the document-level `transaction_fee` lines. */
  shownLineItems: T[];
  /** The rows to draw, in document order: dividers with a live descendant, lines that are not fees. */
  shownItems: T[];
  /** {@link shownItems} minus the hidden zero-priced components. */
  renderedItems: T[];
  /** Keyed by {@link pathKey}: the money a visible row absorbs from hidden components beneath it. */
  rolledUp: Map<string, RolledUpMoney>;
  /** Nesting depth under another LINE ({@link componentDepthOf}, over the full array). */
  componentDepth: (item: { path?: readonly string[] | null }) => number;
  /** A row's identity as a map key — its `path`, NUL-joined. Never its uid. */
  pathKey: (item: { path?: readonly string[] | null }) => string;
}

/**
 * **The rows a customer document draws** — the one author of what the quote and
 * invoice templates hand-copied (core#130 row 11), which differed only in the
 * `order` divider level.
 *
 * 1. A `transaction_fee` is stored in `items[]` but is NOT a line of the
 *    document: it is priced from the total, and the totals block carries it
 *    with its rate. Drawing both prints its money twice.
 * 2. A divider is drawn only when a shown line hangs beneath it, so filtering
 *    the fee cannot strand a `Transaction Fees` banner over nothing.
 * 3. With `hideZeroPricedComponents`, a COMPONENT (depth > 0) with
 *    `zero_priced === true` is hidden and its money rolls up to the nearest
 *    visible LINE ancestor. A row with no visible ancestor STAYS: losing money
 *    silently would make the table stop reconciling with its own footer. A
 *    top-level zero-priced line is never hidden — it is something the customer
 *    was given at no charge.
 *
 * Keyed by PATH, never by uid: `item.uid` repeats within one document.
 *
 * @param items - The document's full `items[]`
 * @param levels - Its divider hierarchy — `ORDER_ITEM_LEVELS` for a quote,
 *   `INVOICE_ITEM_LEVELS` for an invoice
 * @param options.hideZeroPricedComponents - The family's declared param
 */
export function documentRenderRows<T extends RenderRowItem>(
  items: readonly T[],
  levels: readonly string[],
  options: { hideZeroPricedComponents?: boolean } = {},
): DocumentRenderRows<T> {
  const levelSet = new Set(levels);
  const isDivider = (i: T) => levelSet.has(i.type);
  const isDocumentFee = (i: T) => i.type === "transaction_fee";
  const lineItems = items.filter((i) => !isDivider(i));
  const shownLineItems = lineItems.filter((i) => !isDocumentFee(i));
  const liveAncestors = new Set(shownLineItems.flatMap((i) => i.path ?? []));
  const shownItems = items.filter((i) => !isDocumentFee(i) && (!isDivider(i) || liveAncestors.has(i.uid)));

  const componentDepth = componentDepthOf(items);
  const SEP = String.fromCharCode(0);
  const pathKey = (item: { path?: readonly string[] | null }) => (item.path ?? []).join(SEP);
  const itemTaxCents = (item: T) => (item.price?.taxes ?? []).reduce((sum, t) => sum + t.amount_cents, 0);

  const hiddenPaths = new Set<string>();
  const rolledUp = new Map<string, RolledUpMoney>();
  if (options.hideZeroPricedComponents === true) {
    const byPath = new Map(lineItems.map((i) => [pathKey(i), i]));
    const eligible = lineItems.filter((i) => i.zero_priced === true && componentDepth(i) > 0);
    const eligibleKeys = new Set(eligible.map(pathKey));
    for (const hidden of eligible) {
      // Walk up to the nearest ancestor that is a line AND still visible, so a
      // component of a hidden component rolls all the way to what renders.
      let up = (hidden.path ?? []).slice(0, -1);
      while (up.length > 0) {
        const key = up.join(SEP);
        if (byPath.has(key) && !eligibleKeys.has(key)) {
          const acc = rolledUp.get(key) ?? { tax: 0, subtotal: 0, total: 0 };
          acc.tax += itemTaxCents(hidden);
          acc.subtotal += hidden.price?.subtotal_discounted_cents ?? hidden.price?.subtotal_cents ?? 0;
          acc.total += hidden.price?.total_cents ?? 0;
          rolledUp.set(key, acc);
          hiddenPaths.add(pathKey(hidden));
          break;
        }
        up = up.slice(0, -1);
      }
    }
  }
  const renderedItems = shownItems.filter((i) => !hiddenPaths.has(pathKey(i)));
  return { lineItems, shownLineItems, shownItems, renderedItems, rolledUp, componentDepth, pathKey };
}

/**
 * A single uniqueness violation reported by {@link validateItemUniqueness}
 * (and the invoice-scoped variant in `@cfs/core/utils/invoices`).
 */
export interface ItemUniquenessIssue {
  /** Index of the second (offending) occurrence in the array. */
  index: number;
  /** The duplicated item's `uid`. */
  uid: string;
  /**
   * Uid of the immediate structural parent (group, destination, or order
   * divider) or — for components — the parent product line. `null` when the
   * item is at the top level with no enclosing structural item. ⚠️ A uid is NOT
   * a row identity (it repeats across legs and groups), so this names the
   * parent for a MESSAGE only; the key is {@link ItemUniquenessIssue.parentPath}.
   */
  parentUid: string | null;
  /**
   * The immediate parent's full `path` (`[]` at the top level) — the row
   * identity the uniqueness key is built from. Unique `(parentPath, uid)` is
   * the same statement as unique `path`.
   */
  parentPath: string[];
  /** Index of the first occurrence sharing the same `(parentPath, uid)`. */
  firstIndex: number;
}

/**
 * Shared engine for every path-keyed uniqueness check: orders, invoices,
 * fulfillments and product components all key on `(parent PATH, uid)`.
 *
 * 🔴 The key is the parent's PATH, never its uid. A uid repeats within one
 * document (a kit on two legs, a kit split into a group within one leg), so a
 * uid-keyed check collides the components of the second occurrence and refuses
 * a legal save. Two rows with the same parent path and the same uid have the
 * same `path`, which is the one thing that is genuinely a duplicate.
 *
 * `parentPathOf` is the only thing that differs per convention.
 */
function collectUniquenessIssues<T extends LineItem>(
  items: T[],
  parentPathOf: (path: string[]) => string[],
): ItemUniquenessIssue[] {
  const seen = new Map<string, number>();
  const issues: ItemUniquenessIssue[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const parentPath = parentPathOf(item.path ?? []);
    const key = parentPath.join("\0") + "\0\0" + item.uid;
    const firstIndex = seen.get(key);
    if (firstIndex !== undefined) {
      issues.push({ index: i, uid: item.uid, parentUid: parentPath.at(-1) ?? null, parentPath, firstIndex });
    } else {
      seen.set(key, i);
    }
  }
  return issues;
}

/**
 * The parent path of a self-INCLUDED `path` (`computeItemPaths` writes
 * `[...ancestors, self]`), shared by the order and invoice checks.
 */
const selfIncludedParentPath = (path: string[]): string[] => path.slice(0, -1);

/**
 * Assert that within each items array, no two entries share the same `uid`
 * AND the same immediate parent PATH (`path.slice(0, -1)`; `[]` for a
 * top-level row).
 *
 * This is the uniqueness invariant orders/invoices rely on so that path-based
 * line identity is unambiguous. Violations indicate a duplicate that should
 * be merged — manager's `mergeStagedIntoOrder` (`manager/src/stores/orders.ts`)
 * and the migration script consolidate. The same kit on two legs, or split
 * into a group within one leg, is legal: its components sit under different
 * parent paths.
 *
 * Returns `[]` when uniqueness holds.
 *
 * NOTE: assumes the self-INCLUDED `path` convention. Product `components`
 * exclude self from `path` — use {@link validateComponentUniqueness} for them.
 */
export function validateItemUniqueness<T extends LineItem>(items: T[]): ItemUniquenessIssue[] {
  return collectUniquenessIssues(items, selfIncludedParentPath);
}

/**
 * Products' `components` variant of {@link validateItemUniqueness}. A product
 * component `path` is the ancestor chain and EXCLUDES the component's own uid,
 * so the immediate parent's path is the WHOLE `path`. Reusing
 * {@link validateItemUniqueness} here is off by one (api-cloudrun#348). Keying
 * on the parent path rather than its uid additionally lets one sub-product sit
 * under two direct children that themselves share a uid at different depths.
 * Exact-duplicate rows (identical full `path` + `uid`) still collide and are
 * still rejected.
 *
 * Returns `[]` when uniqueness holds.
 */
export function validateComponentUniqueness<T extends LineItem>(items: T[]): ItemUniquenessIssue[] {
  return collectUniquenessIssues(items, (path) => path);
}

/**
 * Compute full structural paths for a flat items array AND linearize it
 * depth-first with `zero_priced` items sorted before priced ones inside each
 * parent's direct-children block.
 *
 * Each item's path = [structural context...] + [component ancestry...] + [self uid].
 *
 * Client-sent paths carry component ancestry (from ProductComponent.path).
 * This function prepends structural context (dest/group) and appends self uid.
 *
 * `path` has exactly ONE author: the resolved parent. Per (destination, group)
 * block, in order:
 *  1. Resolve each line item's parent — a row named by the last segment of the
 *     client-supplied path that names another line item IN THE SAME BLOCK
 *     (structural uids and the item's own uid are skipped, as are orphan
 *     segments that resolve to no item in the block, e.g. catalog-only
 *     intermediate kit uids). When that uid occurs more than once in the block,
 *     the copy whose own ancestry best matches the item's chain wins — see
 *     `resolveBlock` (core#129). No parent resolves to a block root. Parent
 *     cycles are broken deterministically.
 *  2. Derive `path` as `[...parent.path, self uid]`, or `[...structural prefix,
 *     self uid]` at a block root. Deriving from the parent's own path rather
 *     than from the client's chain is what makes ancestry transitively
 *     consistent: a client chain that skips or misnames an intermediate cannot
 *     survive, and `path.at(-2)` is the resolved parent BY CONSTRUCTION.
 *  3. Emit depth-first from that same parent relation — each parent followed by
 *     its full subtree before the next sibling — stable-sorting `zero_priced
 *     === true` before priced within each parent's direct children. Drag-drop
 *     reorders preserve intra-band order. Destination and group dividers keep
 *     their source positions; only the line items between them are reordered.
 *
 * Steps 2 and 3 read the SAME resolved parent, so the written path and the
 * emitted position cannot disagree. (They used to be decided independently —
 * the path from a globally-filtered client chain, the position from a
 * block-scoped bucketing — and a parent living in a different block was a
 * stable fixed point of the pair: 26 such order items in prod.)
 *
 * Pure: returns a fresh array of fresh items. Inputs are not mutated, so it is
 * safe to pass items that originate from a Solid store proxy (the manager app
 * routes reordered arrays through this function inside `setEntity` updaters).
 * Callers should replace their working array with the return value.
 *
 * Post-condition (under the within-parent uniqueness invariant — `path` unique,
 * keyed on the parent's PATH, so one uid MAY repeat in a block under different
 * parents): a parent and its full subtree occupy a contiguous index range, so
 * `getItemSubtreeRange` and `getGroupItems` can rely on path-prefix matching
 * alone. A correctly-pathed document is a fixed point. Unconditionally: every
 * returned `path` is non-empty and ends in the item's own uid.
 */
export function computeItemPaths<T extends LineItem>(
  items: T[],
  levels: readonly string[] = ORDER_ITEM_LEVELS,
): T[] {
  const levelOf = new Map(levels.map((type, index) => [type, index]));
  const structuralUids = new Set(
    items.filter((it) => levelOf.has(it.type)).map((it) => it.uid),
  );

  const result: T[] = [];
  // The uids of the structural dividers currently in scope, outermost first,
  // and each one's level.
  const stack: string[] = [];
  const stackLevels: number[] = [];

  let i = 0;
  while (i < items.length) {
    const level = levelOf.get(items[i].type);
    if (level !== undefined) {
      // A divider closes every level at or below its own, then opens itself.
      // That one rule is what used to be `currentGroupUid = null` on a new
      // destination, and separately the order-divider scoping in
      // `computeInvoiceItemPaths`.
      //
      // ⚠️ Closed by LEVEL, not by stack length (one-document-model ruling
      // 107): the two agree only while every outer level is present. A bill
      // has no `billing` row above its `purchase` divider, so a length rule
      // nested its second group under its first.
      while (stackLevels.length > 0 && stackLevels[stackLevels.length - 1] >= level) {
        stack.pop();
        stackLevels.pop();
      }
      stack.push(items[i].uid);
      stackLevels.push(level);
      result.push({ ...items[i], path: [...stack] });
      i++;
      continue;
    }
    let j = i;
    while (j < items.length && !levelOf.has(items[j].type)) j++;
    result.push(...resolveBlock(items.slice(i, j), [...stack], structuralUids));
    i = j;
  }
  return result;
}

/**
 * Resolve parents, derive paths, and depth-first linearize one contiguous run
 * of line items inside a single (destination, group) block.
 *
 * **A parent is resolved by ANCESTRY, not by uid alone** (core#129). An item's
 * *line chain* is its input path with its own uid, the structural uids and any
 * uid not in the block filtered out. Its parent is a row whose uid is the
 * chain's last segment — and since a uid legitimately repeats within one block
 * (the 25' Extension Cord standalone and inside a Hair & Makeup Mirror; one
 * sub-kit inside two different kits), the candidate chosen is the one whose own
 * identity — `[...its line chain, its uid]` — shares the LONGEST common suffix
 * with the item's chain; among equals, one whose identity is exactly as long as
 * the chain, then the first in input order. Resolving by uid alone collapsed
 * every copy's components onto the first copy, which `validateItemUniqueness`
 * then refused, and rewrote a correct stored document — so the API's
 * fixed-point check refused that too.
 *
 * This needs the FULL line ancestry on the input, which every path author
 * supplies: a stored path, `buildOrderComponentLines`' threaded chain,
 * `moveLinesToLeg`'s kept stored paths. A short `[K, a]` chain against two
 * nested Ks is genuinely ambiguous and falls to the first occurrence. Both the
 * derived path and the emission position read the same resolved parent, so they
 * agree, and every input item appears in the output exactly once regardless.
 */
function resolveBlock<T extends LineItem>(block: T[], prefix: string[], structuralUids: Set<string>): T[] {
  if (block.length === 0) return [];

  const blockUids = new Set(block.map((it) => it.uid));
  const indicesByUid = new Map<string, number[]>();
  for (let idx = 0; idx < block.length; idx++) {
    const bucket = indicesByUid.get(block[idx].uid);
    if (bucket) bucket.push(idx);
    else indicesByUid.set(block[idx].uid, [idx]);
  }
  const chainOf: string[][] = block.map((item) =>
    (item.path ?? []).filter((seg) => seg !== item.uid && !structuralUids.has(seg) && blockUids.has(seg))
  );

  // Step 1: resolve each item's parent index (-1 = block root).
  const parentIdx: number[] = block.map((_, idx) => {
    const chain = chainOf[idx];
    const parentUid = chain.at(-1);
    if (parentUid === undefined) return -1;
    const candidates = indicesByUid.get(parentUid) ?? [];
    const pick = closestAncestor(chain, candidates.map((c) => [...chainOf[c], block[c].uid]));
    return pick === -1 ? -1 : candidates[pick];
  });

  // Break parent cycles (only reachable via duplicate uids): the first member
  // of each cycle encountered becomes a block root, which severs it for the
  // rest. Deterministic, and guarantees every walk terminates at -1.
  for (let idx = 0; idx < block.length; idx++) {
    const seen = new Set<number>([idx]);
    let cur = parentIdx[idx];
    while (cur !== -1) {
      if (seen.has(cur)) {
        parentIdx[idx] = -1;
        break;
      }
      seen.add(cur);
      cur = parentIdx[cur];
    }
  }

  // Step 2: derive paths from the resolved parent, root-downwards.
  const pathByIdx: (string[] | null)[] = new Array(block.length).fill(null);
  for (let idx = 0; idx < block.length; idx++) {
    if (pathByIdx[idx]) continue;
    const chain: number[] = [];
    let cur = idx;
    while (cur !== -1 && !pathByIdx[cur]) {
      chain.push(cur);
      cur = parentIdx[cur];
    }
    let base = cur === -1 ? prefix : pathByIdx[cur]!;
    for (let k = chain.length - 1; k >= 0; k--) {
      base = [...base, block[chain[k]].uid];
      pathByIdx[chain[k]] = base;
    }
  }

  // Step 3: emit depth-first off the same parent relation, zero-priced first
  // within each parent's direct children.
  const childrenOf = new Map<number, number[]>();
  for (let idx = 0; idx < block.length; idx++) {
    const key = parentIdx[idx];
    const bucket = childrenOf.get(key);
    if (bucket) bucket.push(idx);
    else childrenOf.set(key, [idx]);
  }
  for (const bucket of childrenOf.values()) {
    bucket.sort((a, b) => {
      const az = block[a].zero_priced === true ? 0 : 1;
      const bz = block[b].zero_priced === true ? 0 : 1;
      return az - bz;
    });
  }

  const result: T[] = [];
  const emitted = new Set<number>();
  function emitChildren(parentKey: number) {
    const bucket = childrenOf.get(parentKey);
    if (!bucket) return;
    for (const childIdx of bucket) {
      if (emitted.has(childIdx)) continue;
      emitted.add(childIdx);
      result.push({ ...block[childIdx], path: pathByIdx[childIdx]! });
      emitChildren(childIdx);
    }
  }
  emitChildren(-1);

  // Belt-and-braces: nothing can escape the walk once cycles are broken, but
  // never drop an item if it somehow does.
  if (emitted.size < block.length) {
    for (let idx = 0; idx < block.length; idx++) {
      if (!emitted.has(idx)) {
        emitted.add(idx);
        result.push({ ...block[idx], path: pathByIdx[idx]! });
      }
    }
  }

  return result;
}

// ── Item consolidation and destination grouping ──────────────────

const NON_PRODUCT_TYPES = new Set(["destination", "group", "surcharge", "transaction_fee"]);
const PACKING_LIST_ITEM_TYPES = new Set(["rental", "sale"]);
const DELIVERY_TYPES = new Set(["rental", "sale"]);
// Not a second set: `@cfs/core/schemas`' `isCollectionLineType` owns "what comes
// back", and the stored schemas' null-collection rule reads the same predicate.
const COLLECTION_TYPES: ReadonlySet<string> = new Set(DOC_LINE_ITEM_TYPES.filter(isCollectionLineType));

/**
 * The structural dividers a row sits under, keyed by divider level, plus its
 * parent product — read off the row's own `path` (core#130 row 3).
 *
 * `path` is the row identity and `computeItemPaths` its one author, and it
 * already names every divider in scope: `[…dividers outermost first, …kit
 * ancestry, self]`. So this matches each segment against the dividers in
 * `items` BY TYPE and never walks positions. A positional walk is how the
 * manager's invoice copy went wrong: it stepped past a destination divider, so
 * for `[O, A, G, X, B, Y]` it put Y in group G — collapsing G hid Y, and Y
 * indented one level too deep. Y's path is `[O, B, Y]`; B closed G.
 *
 * The row's own uid is never one of its dividers: a group row reports the
 * destination it sits in and `group: null`; a destination row reports only the
 * levels above it.
 *
 * `product` is the parent product's uid (`path.at(-2)` when that is not a
 * divider) and `productPath` its full path. Key anything per-parent on
 * `productPath`: a uid repeats within one group (core#129).
 *
 * @param item - The row
 * @param items - The document's items, to tell divider segments from kit ones
 * @param levels - The document's divider hierarchy — `ORDER_ITEM_LEVELS`, or
 *   `INVOICE_ITEM_LEVELS` from `@cfs/core/utils/invoices`
 */
export function itemDividers<L extends string>(
  item: StructuralItem,
  items: readonly StructuralItem[],
  levels: readonly L[],
): ItemDividers<L> {
  const levelSet = new Set<string>(levels);
  const dividerType = new Map<string, L>();
  for (const it of items) if (levelSet.has(it.type)) dividerType.set(it.uid, it.type as L);

  const dividers = Object.fromEntries(levels.map((l) => [l, null])) as Record<L, string | null>;
  const path = item.path ?? [];
  const ancestry = path.slice(0, -1);
  for (const uid of ancestry) {
    const type = dividerType.get(uid);
    if (type !== undefined) dividers[type] = uid;
  }
  const parent = ancestry.at(-1);
  const product = parent !== undefined && !dividerType.has(parent) ? parent : null;
  return { ...dividers, product, productPath: product === null ? null : ancestry };
}

/** {@link itemDividers}' answer: one uid (or `null`) per divider level, plus the parent product. */
export type ItemDividers<L extends string> = Record<L, string | null> & {
  /** The parent product's uid — `null` for a non-component. Not a row identity. */
  product: string | null;
  /** The parent product's full `path` — `null` for a non-component. */
  productPath: string[] | null;
};

/**
 * Which destination and group an ORDER row belongs to — {@link itemDividers}
 * over `ORDER_ITEM_LEVELS`. Both are the DIVIDER's own `uid` (not its display
 * name, and not the endpoint it ships to) — keying on uid lets display names be
 * edited without losing collapse state, and stops two sections that happen to
 * deliver to one address from sharing a collapse key.
 *
 * ⚠️ **Read off `path` since core#130**, not by walking back from `index`. The
 * one visible difference is on a DIVIDER row: a destination row reports
 * `destination: null` (it used to report the previous section's), and a group
 * row reports its destination with `group: null`, as before.
 *
 * `product` is the parent product's UID and `productPath` its full path. Key
 * anything per-parent on `productPath`: a uid repeats within one group (a kit
 * standalone and nested in another kit), so `product` names both (core#129).
 */
export function getGroupPath(items: LineItem[], index: number): GroupPath {
  const { destination, group, product, productPath } = itemDividers(items[index], items, ORDER_ITEM_LEVELS);
  return { destination, group, product, productPath };
}

/**
 * Deduplicate line items by product UID and sum quantities. The seed a
 * `bookings` document is built from.
 *
 * ## 🔴 It emits NO MONEY, as of api-cloudrun#922
 *
 * This function used to emit `total_price_cents` and derive a lossy
 * `unit_price_cents` beside it, and that is what put money on `bookings` at all.
 * **Owner ruling, 2026-09-07: `bookings` does not need price data.** Removing the
 * fields from {@link ConsolidatedItemType} is what STOPS THE WRITER — step 2 of
 * `optional → stop the writer → empty storage → delete` — and the compiler is
 * what finds every consumer, which is why the fields were deleted from the type
 * rather than left unset.
 *
 * ⭐ **The justification is not "nothing read them".** `bookings` is not the
 * revenue fact and the MCP surface said it was: `buildBookingIdMap` returns
 * early for a `draft`/`canceled` order, skips every `stock_method: "none"` line
 * and every line that is not `rental`/`sale`, so `service`, `surcharge`,
 * `transaction_fee` and `replacement` never produce a row; document-level
 * discounts, taxes and fees are not lines at all; and the prices were ORDER-side,
 * blind to invoice edits, credit notes and voids. Every reader summing them
 * under-reported revenue, always in the same direction.
 *
 * ⚠️ **What went with it, so it is not re-derived as a gap:** the per-unit denorm
 * was one of CFS's four money÷quantity sites, and the ONLY one whose residual was
 * discarded on purpose (3 units totalling $100 gave $33.33, and `33.33 × 3` is
 * $99.99 — correct, and it never looked correct). It has no successor because the
 * question it answered — *"show me every line over $500/unit"* — is not one this
 * collection should be asked. Contrast `getXeroUnitAmountFromCents`, whose
 * residual IS real money because Xero recomputes `LineAmount = UnitAmount ×
 * Quantity` on the other side of a wire; that one stays, and the two must not be
 * swept into each other.
 *
 * ## Groups on `(uid, component_signature_hash)`, not bare `uid`
 *
 * A standalone unit of a product and an occurrence of the same product nested
 * inside a kit are genuinely different bookings (`@cfs/core/utils/booking-id`'s
 * `componentSignatureHash`) — grouping on the bare uid alone is exactly the
 * conflation that let a fully-checked-out kit component and a still-reserved
 * standalone unit of the same product collapse onto one seed row. Two
 * occurrences with the SAME signature (including two top-level ones, both
 * `null`) still merge, which is what keeps a priced principal and its own
 * zero-priced accessories, or a `splitItem` clone, on one row.
 */
export function consolidateItems(lineItems: LineItem[]): ConsolidatedItem[] {
  if (!Array.isArray(lineItems)) {
    throw new Error("lineItems must be an array");
  }

  const map = new Map<
    string,
    {
      uid: string;
      name: string;
      type: string;
      quantity: number;
      stock_method: string;
      component_signature_hash: string | null;
    }
  >();

  for (const item of lineItems) {
    if (NON_PRODUCT_TYPES.has(item.type)) continue;
    if (!item.uid) continue;

    const signatureHash = componentSignatureHash(item.path);
    // A hash cannot collide with `""`: it is `null` or 12 hex chars.
    const key = `${item.uid}:${signatureHash ?? ""}`;

    const existing = map.get(key);
    if (existing) {
      existing.quantity += item.quantity || 0;
    } else {
      map.set(key, {
        uid: item.uid,
        name: item.name || "",
        type: item.type || "",
        quantity: item.quantity || 0,
        stock_method: item.stock_method || "none",
        component_signature_hash: signatureHash,
      });
    }
  }

  return [...map.values()].map((entry) => ({
    uid: entry.uid,
    name: entry.name,
    type: entry.type,
    quantity: entry.quantity,
    stock_method: entry.stock_method,
    component_signature_hash: entry.component_signature_hash,
  }));
}

// ── Minting a destination pair and its divider ──────────────────

/** What {@link buildDestinationPairWithDivider} takes. */
export interface DestinationPairMintInput {
  /**
   * Reuse an existing divider's uid instead of minting one. Pass the STORED
   * divider's uid on a rebuild — a CRMS webhook re-derives its items array on
   * every event, and letting the uid churn un-keys every pair, every path and
   * every invoice-side override that points at it.
   */
  uid?: string;
  /** The operator-typed divider label — a VENUE, not a person. */
  name: string;
  description?: string;
  dates: OrderDocDatesType;
  delivery: DocDestinationEndpointType;
  /** `null` mints a pair that collects nothing; its `customer_returning` is then `null` too. */
  collection: DocDestinationEndpointType | null;
  customer_collecting?: boolean;
  customer_returning?: boolean;
  jurisdiction?: JurisdictionType | null;
  /** Injectable so a test or a migration can be deterministic. */
  mintUid?: () => string;
}

/** What {@link buildDestinationPairWithDivider} returns. */
export interface DestinationPairWithDivider {
  pair: DocDestinationType;
  /** `path` is `[]`; run `computeItemPaths` after placing it in the array. */
  divider: OrderDocDestinationItemType;
}

/**
 * **The ONE author of a destination pair AND its divider** — build them
 * together, from one identity, so they cannot be built inconsistently.
 *
 * A destination is stored as two rows that have to agree: a `type:"destination"`
 * divider in `items[]`, and a pair in `destinations[]`. Three facts couple them,
 * and this returns both halves so all three hold **by construction** rather than
 * by two call sites remembering to agree:
 *
 * ```
 * pair.uid === divider.uid     // the row identity, and now the ONLY coupling
 * ```
 *
 * ⚠️ **There used to be THREE couplings and there is now one.** The divider also
 * carried `uid_delivery`/`uid_collection`, copies of the pair's own
 * `delivery.uid`/`collection.uid`, and this function emitted them from the
 * pair's endpoints so they could not disagree. This function stopped emitting
 * them first — the earliest of the three steps that removed them, before the
 * corpus purge and before the schema dropped the field, because a strict schema
 * refuses a document carrying a key it no longer declares
 * (api-cloudrun#662/#663/#664). **Nothing is lost:** a reader wanting
 * this section's endpoint asks the pair the uid names, which is the only copy.
 *
 * 🔴 **Every one of api-cloudrun#662, #663 and #664 is one of those three
 * equalities broken by a writer that authored only one side.** #662 moved the
 * pair and left the divider; #664 re-minted the divider and left the pair;
 * #663 lost an override because the *identity* it was keyed on moved. Before
 * this, each writer spelled the coupling itself — the manager minted a uuid
 * inline for the divider and built the pair beside it, and the CRMS webhook did
 * the same 120 lines apart.
 *
 * ⚠️ **This is the MINT side. {@link assignDestinationPairUids} is the DERIVE
 * side, and they are not interchangeable.** Use this where you are authoring a
 * destination — you know its identity because you are creating it. Use that one
 * where two arrays arrive from a client and you have to work out which pair
 * belongs to which divider, which is a different question with a different
 * failure mode (it can be undecidable, and reports rather than guesses).
 *

 * `path` comes back `[]` — the caller places the divider in its array and runs
 * {@link computeItemPaths}, which is the one author of a path.
 */
export function buildDestinationPairWithDivider(
  input: DestinationPairMintInput,
): DestinationPairWithDivider {
  const uid = input.uid ?? (input.mintUid ?? (() => crypto.randomUUID()))();
  const pair: DocDestinationType = {
    uid,
    dates: input.dates,
    delivery: input.delivery,
    collection: input.collection,
    customer_collecting: input.customer_collecting ?? false,
    // Tied to the leg (`checkCollectionLegs`): no leg, no flag.
    customer_returning: input.collection === null ? null : input.customer_returning ?? false,
    // 🔴 Required-nullable on the stored pair, so it is always written. This
    // mints an ORDINARY leg — an exchange pair is never minted here, because an exchange
    // pair names a parent that must already exist on the document.
    exchange: null,
  };
  // ⚠️ ONE representation for "asserts nothing", and it is an ABSENT key —
  // `buildDestinationPair` (api-cloudrun) and `resolveJurisdiction` both read
  // presence, so writing an explicit `null` here would make a cleared claim and
  // an unstated one two states that compare unequal.
  if (input.jurisdiction != null) pair.jurisdiction = input.jurisdiction;

  const divider: OrderDocDestinationItemType = {
    uid,
    type: "destination",
    name: input.name,
    description: input.description ?? "",
    path: [],
  };
  return { pair, divider };
}

// ── The divider ↔ pair join ─────────────────────────────────────

/**
 * The shape {@link assignDestinationPairUids} needs from an items array.
 *
 * ⚠️ **A uid and a type, and that is now the whole of it.** It also carried
 * `uid_delivery`/`uid_collection` while the endpoint derivation existed; the
 * contract step deleted both from the divider arm, so there is nothing left for
 * a rung to match on but the identity the pair states.
 */
export interface DestinationDividerLike {
  uid: string;
  type: string;
}

/** The shape {@link assignDestinationPairUids} needs from a destinations array. */
export interface DestinationPairLike {
  delivery?: { uid?: string | null } | null;
  collection?: { uid?: string | null } | null;
  uid?: string;
}

/** What {@link assignDestinationPairUids} returns. */
export interface DestinationPairUidResult<P extends DestinationPairLike> {
  /** The pairs in their original order, each carrying the uid of its divider. */
  destinations: (P & { uid: string })[];
  /**
   * Indices into the INPUT array of pairs no rung could match to a divider.
   * Under the pair-uid model such a pair is unaddressable — no line reaches it
   * through `item.path` and no divider names it — so a caller writing a
   * document should refuse rather than mint.
   *
   * ⚠️ Each of these still carries a `uid` in `destinations` (its own, or one
   * from `fallbackUid`), so the array stays well-formed for a caller that has
   * decided to proceed anyway — a migration reporting rather than halting.
   * **The presence of a uid is not a claim that the pair is joined.**
   */
  orphanPairs: number[];
  /** Uids of destination dividers no pair answers. */
  orphanDividers: string[];
}

/**
 * **The ONE author of `destinations[i].uid`** — the join between a document's
 * destination DIVIDERS (`items[]`) and its destination PAIRS
 * (`destinations[]`).
 *
 * A pair's identity IS its divider's uid ({@link DocDestinationType.uid}), and
 * a caller that states it is simply believed. This exists for the callers that
 * do not, and for the one shape where the answer is a deduction rather than a
 * guess.
 *
 * ## The rungs, in strict precedence
 *
 * 0. **A stated uid wins.** If the pair already names a divider this document
 *    carries, that is its identity and nothing re-derives it.
 *
 *    🔴 **This rung is not an optimization, and inverting it is a live
 *    defect.** `createInvoice`'s projected arm inherits each pair's uid from
 *    its source order, where it is already correct; re-deriving those would let
 *    one order's divider claim another order's pair whenever two orders happen
 *    to deliver to the same address — silently re-pointing a section of a
 *    multi-order invoice.
 * 1. **The FORCED leftover** — if exactly one divider and exactly one pair
 *    remain, they are each other's only possible partner, so pairing them is a
 *    deduction rather than a guess.
 *
 * ⚠️ **There used to be an ENDPOINT-MATCH rung between those two**, joining
 * `divider.uid_delivery`/`uid_collection` against
 * `pair.delivery.uid`/`collection.uid`. It died with those two fields at the
 * contract step, and it must not come back in any form: it was a join by VALUE
 * across two arrays, which is the mechanism api-cloudrun#662/#663/#664 each
 * describe. What replaced it is the boundary — `Destination` (the order input
 * arm) carries an optional `uid`, so a caller states the identity instead of
 * the server inferring it.
 *
 * 🔴 **There is deliberately no ordinal rung.** Two-or-more leftovers on both
 * sides is precisely the state a drifted multi-destination document is in, and
 * pairing those by position is what `destinationsForItems`'s own comment calls
 * *"the tempting fix… silently wrong the first time a multi-destination
 * document drifted."* Both sides are reported instead.
 *
 * ⚠️ **Rung 1 is load-bearing and must not be removed as "dead" alongside the
 * endpoint rung.** It is the only thing that lets a client which states no
 * `pair.uid` write a single-destination document at all, which is every caller
 * that has not been updated.
 *
 * ⚠️ **Idempotent by construction**, which is what lets a writer call it
 * unconditionally: run it twice and rung 0 answers everything the first run
 * assigned.
 *
 * Measured 2026-08-25, prod and dev identically: **996 of 996 orders, 987 of
 * 988 divider-bearing invoices and 996 of 996 fulfillments carry exactly one
 * divider and one pair.** The single exception is invoice #2241 (1 divider, 2
 * pairs), which reaches `orphanPairs`.
 *
 * @param items - The document's items array. Non-destination rows are ignored.
 * @param destinations - The document's destination pairs, in stored order.
 * @param fallbackUid - Mints a uid for a pair that states none and matches no
 *   divider. Defaults to `crypto.randomUUID`; injectable so a migration can be
 *   deterministic.
 */
export function assignDestinationPairUids<P extends DestinationPairLike>(
  items: readonly DestinationDividerLike[],
  destinations: readonly P[],
  fallbackUid: () => string = () => crypto.randomUUID(),
): DestinationPairUidResult<P> {
  const dividers = items.filter((it) => it.type === "destination");
  const dividerUids = new Set(dividers.map((d) => d.uid));
  /** Pair index → the divider uid that answers it. */
  const assigned: (string | undefined)[] = destinations.map(() => undefined);
  const claimed = new Set<string>();

  // Rung 0 — a stated identity wins, once. A second pair repeating a claimed
  // uid falls through to the rungs below and, failing those, is reported: two
  // pairs cannot be the same row.
  destinations.forEach((pair, i) => {
    const stated = pair.uid;
    if (stated && dividerUids.has(stated) && !claimed.has(stated)) {
      assigned[i] = stated;
      claimed.add(stated);
    }
  });

  // Rung 1 — the forced leftover, and ONLY when it is forced.
  const freeDividers = dividers.filter((d) => !claimed.has(d.uid));
  const freePairs = assigned
    .map((uid, i) => (uid === undefined ? i : -1))
    .filter((i) => i >= 0);
  if (freeDividers.length === 1 && freePairs.length === 1) {
    assigned[freePairs[0]] = freeDividers[0].uid;
    claimed.add(freeDividers[0].uid);
    freeDividers.length = 0;
    freePairs.length = 0;
  }

  return {
    destinations: destinations.map((pair, i) => ({
      ...pair,
      uid: assigned[i] ?? pair.uid ?? fallbackUid(),
    })),
    orphanPairs: freePairs,
    orphanDividers: freeDividers.map((d) => d.uid),
  };
}

/** A destination section with its delivery/collection UIDs and child items. */
export interface DestinationGroup {
  /**
   * The destination DIVIDER's uid — this section's identity, and the key its
   * pair is addressed by. `null` on the synthetic leading group a divider-less
   * items array produces, which answers for no pair.
   */
  uid: string | null;
  /**
   * The section's delivery ADDRESS — a `destinations/{uid}` document id, read
   * off its pair (or off `destinations[0]` for a section with no pair).
   *
   * ⚠️ **`null` only on a DRAFT, a canceled order or a void invoice**
   * (`UNPLACED_STATUSES`). On every other status each stored endpoint names a
   * place (`checkStoredEndpoints`), so a writer that runs only on a live
   * document may treat `null` as a violated invariant and refuse — never
   * substitute a placeholder, which mints an id naming no document.
   */
  uid_delivery: string | null;
  /** The section's collection address. Same nullability as {@link DestinationGroup.uid_delivery}. */
  uid_collection: string | null;
  /** Every non-destination row of this section, **dividers included**. */
  items: LineItem[];
  /**
   * This section's deliverable lines — `{rental, sale}`.
   *
   * 🔴 **STRIPPED OF DIVIDERS, so this does NOT compose with
   * {@link buildPackingList}** (core#80). `group` is in neither leg's type set,
   * and `buildPackingList` derives `group_name` by walking for the last `group`
   * row it passed — so feeding this to it returns `group_name: null` on every
   * row, with the right length, the right names, no error and no type
   * complaint. On a packing list that means the section headings a picker
   * navigates by are simply absent, on a document that goes in a truck.
   *
   * ⭐ **Use {@link buildPackingListForLeg} with `items` instead**, which keeps
   * the leg filter and the divider walk at one depth so they cannot disagree.
   *
   * ⚠️ **Do not "fix" this by keeping the dividers here.** Seven consumers read
   * these two arrays — the booking builders in `api-cloudrun/src/services/orders.ts`
   * and the deleted `api-cloudrun/src/services/webhooks/opportunity.ts`, the calendar, the
   * event cards, and an audit script. Most funnel through `consolidateItems`,
   * which skips `NON_PRODUCT_TYPES` and would be unharmed; but
   * `api-cloudrun/src/lib/eventCards.ts` tests `.length > 0` directly, so a
   * section holding a divider and no deliverable product would begin minting a
   * card for an empty leg.
   */
  packing_list_delivery: LineItem[];
  /** This section's returnable lines — `{rental}` only; a sold unit does not come back. See {@link DestinationGroup.packing_list_delivery} for the divider caveat. */
  packing_list_collection: LineItem[];
}

/**
 * Slice the flat items array into destination sections, each carrying the
 * endpoints its PAIR names.
 *
 * ⚠️ **`destinations` is a required parameter and used to be absent, because
 * the endpoints used to be read off the divider itself** — the second copy that
 * api-cloudrun#662/#663/#664 are all instances of. The divider now carries only
 * its `uid`; the endpoints live on the pair that uid addresses, and the contract
 * step deleted `uid_delivery`/`uid_collection` from the divider outright
 * (api-cloudrun#662/#663/#664). Reading them here
 * again would re-open the class.
 *
 * A section with no pair of its own — a divider-less items array, or a divider
 * whose uid names no pair — takes `destinations[0]`'s endpoints. That is the
 * positional rule every caller used to restate as a pair of fallback arguments
 * (`destinations[0]?.delivery?.uid || "unknown"`), six copies of it in
 * api-cloudrun; it has one home here now (api-cloudrun#1110).
 *
 * ⚠️ **There is no placeholder uid.** The old callers passed `"unknown"`, which
 * could only ever surface as an id naming no document. An endpoint with no uid
 * — legal on a draft alone — comes back as `null`, and the caller decides.
 *
 * `uid_delivery` is the ADDRESS, not the booking key: a booking id's third
 * segment has been the LEG — the pair's own `uid` — since api-cloudrun#933.
 *
 * @param items - The document's flat items array
 * @param destinations - The document's destination pairs, joined by `uid`
 */
export function groupByDestination(
  items: LineItem[],
  destinations: readonly DestinationPairLike[],
): DestinationGroup[] {
  if (!Array.isArray(items)) {
    throw new Error("items must be an array");
  }

  const first = destinations?.[0];
  const fallbackDelivery = first?.delivery?.uid ?? null;
  const fallbackCollection = first?.collection?.uid ?? null;
  const pairByUid = new Map<string, DestinationPairLike>();
  for (const pair of destinations ?? []) {
    if (pair?.uid) pairByUid.set(pair.uid, pair);
  }

  const groups: DestinationGroup[] = [];
  let current: DestinationGroup | null = null;

  for (const item of items) {
    if (item.type === "destination") {
      if (current) groups.push(current);
      const pair = item.uid ? pairByUid.get(item.uid) : undefined;
      current = {
        uid: item.uid ?? null,
        uid_delivery: pair ? pair.delivery?.uid ?? null : fallbackDelivery,
        uid_collection: pair ? pair.collection?.uid ?? null : fallbackCollection,
        items: [],
        packing_list_delivery: [],
        packing_list_collection: [],
      };
      continue;
    }

    if (!current) {
      current = {
        uid: null,
        uid_delivery: fallbackDelivery,
        uid_collection: fallbackCollection,
        items: [],
        packing_list_delivery: [],
        packing_list_collection: [],
      };
    }

    current.items.push(item);

    if (DELIVERY_TYPES.has(item.type) && item.uid) {
      current.packing_list_delivery.push(item);
    }
    if (COLLECTION_TYPES.has(item.type) && item.uid) {
      current.packing_list_collection.push(item);
    }
  }

  if (current) groups.push(current);

  if (groups.length === 0) {
    return [{
      uid: null,
      uid_delivery: fallbackDelivery,
      uid_collection: fallbackCollection,
      items: [],
      packing_list_delivery: [],
      packing_list_collection: [],
    }];
  }

  return groups;
}

/**
 * Collect the child product items belonging to a collapsible section.
 *
 * Destination / group: walk forward to the next divider of the same or
 * outer level, collecting every line item.
 *
 * Product: walk only its own contiguous subtree (via `getItemSubtreeRange`)
 * and return the immediate children (`path.at(-2) === item.uid`). Under the
 * within-parent uniqueness invariant, `path.at(-2) === uid` is unambiguous
 * inside the subtree; constraining to the subtree range protects against
 * accidental cross-parent collisions if an upstream invariant violation
 * slips through.
 */
export function getGroupItems(items: LineItem[], index: number): LineItem[] {
  if (!Array.isArray(items) || index < 0 || index >= items.length) return [];

  const item = items[index];

  if (item.type === "destination") {
    const result: LineItem[] = [];
    for (let i = index + 1; i < items.length; i++) {
      if (items[i].type === "destination") break;
      if (items[i].type === "group") continue;
      result.push(items[i]);
    }
    return result;
  }

  if (item.type === "group") {
    const result: LineItem[] = [];
    for (let i = index + 1; i < items.length; i++) {
      if (items[i].type === "group" || items[i].type === "destination") break;
      result.push(items[i]);
    }
    return result;
  }

  const range = getItemSubtreeRange(items, index);
  const result: LineItem[] = [];
  for (let i = range.startIndex + 1; i <= range.endIndex; i++) {
    if (items[i].path.at(-2) === item.uid) result.push(items[i]);
  }
  return result;
}

/**
 * Collect the indices of all items that should be removed when the item
 * at `index` is deleted — the item itself plus all its descendants.
 * Returns indices sorted ascending.
 */
export function getRemovalIndices(items: LineItem[], index: number): number[] {
  if (!Array.isArray(items) || index < 0 || index >= items.length) return [];

  const item = items[index];

  // Destination: self + everything until the next destination
  if (item.type === "destination") {
    const indices = [index];
    for (let i = index + 1; i < items.length; i++) {
      if (items[i].type === "destination") break;
      indices.push(i);
    }
    return indices;
  }

  // Group: self + everything until the next group or destination
  if (item.type === "group") {
    const indices = [index];
    for (let i = index + 1; i < items.length; i++) {
      if (items[i].type === "group" || items[i].type === "destination") break;
      indices.push(i);
    }
    return indices;
  }

  // Product: self + descendants. Under the depth-first contiguity invariant,
  // a product's full subtree is the contiguous range from `index` to the last
  // item whose path extends this item's path.
  const range = getItemSubtreeRange(items, index);
  const result: number[] = [];
  for (let i = range.startIndex; i <= range.endIndex; i++) result.push(i);
  return result;
}

/** An expanded packing list entry preserving group context. */
export interface PackingListItem {
  uid: string;
  name: string;
  type: string;
  quantity: number;
  stock_method: string;
  group_name: string | null;
}

/**
 * Build a packing list from order line items.
 *
 * When `consolidated` is true, deduplicates by product UID and sums quantities
 * (delegates to {@link consolidateItems}). When false (default), returns
 * expanded entries with `group_name` preserved.
 *
 * Pass `destinationDividerUid` to scope to a single destination section; omit
 * for the full order.
 *
 * ⚠️ **That parameter is the DIVIDER's uid, and it used to be a
 * `destinations/{uid}` endpoint id** — matched against the divider's
 * `uid_delivery` *or* its `uid_collection`, so a document whose delivery and
 * collection legs differ was reachable under two different values and two
 * sections delivering to one address were **both** returned as one list. The
 * divider's uid is the section's identity and matches exactly one section.
 * (No caller passed the old argument: the parameter is reached only through the
 * `it.orders.buildPackingList` template helper, and no template calls it —
 * measured across the `templates` repo, 2026-08-25.)
 *
 * Excludes structural rows, surcharges, transaction fees, and services.
 */
export function buildPackingList(
  items: LineItem[],
  consolidated?: boolean,
  destinationDividerUid?: string,
): PackingListItem[] | ConsolidatedItem[] {
  return buildPackingListFiltered(
    items,
    PACKING_LIST_ITEM_TYPES,
    consolidated,
    destinationDividerUid,
  );
}

/**
 * Build a packing list for ONE leg — the composable form (core#80).
 *
 * 🔴 **This exists because {@link groupByDestination} and
 * {@link buildPackingList} read as a pipeline and are not one.** The
 * `packing_list_delivery` / `packing_list_collection` arrays are filtered to
 * `{rental, sale}` / `{rental}`, and `group` is in neither — so they arrive
 * **stripped of dividers**, while `buildPackingList` derives `group_name` by
 * WALKING for the last `group` row it passed. Feed one to the other and every
 * `group_name` is null: the grid renders, the lengths and quantities are right,
 * nothing throws, and the section headings a picker navigates by are simply
 * absent, on a document that goes in a truck.
 *
 * ⭐ **Pass the array that still HAS its dividers** — `group.items`, or the
 * document's own `items`. The leg filter happens here, at the same depth as the
 * `group_name` walk, so the two cannot disagree. That is the whole fix: the
 * ordering dependency was never the defect, *splitting the filter from the walk*
 * was.
 *
 * ⚠️ **Deliberately NOT fixed by making the `packing_list_*` arrays keep their
 * dividers**, which is the tempting one-line version. Those arrays feed the
 * BOOKING builders (`services/orders.ts`, and `webhooks/opportunity.ts` until it
 * was deleted), the
 * calendar and the event cards. Most of those go through `consolidateItems`,
 * which skips `NON_PRODUCT_TYPES` and would be unharmed — but
 * `lib/eventCards.ts` tests `packing_list_delivery.length > 0` directly, so a
 * section holding a divider and no deliverable product would start minting a
 * card for an empty leg. Seven consumers, one of them counting rather than
 * filtering: not a shape to widen for a rendering convenience.
 *
 * ⚠️ **`delivery` is rental + sale; `collection` is rental only** — a sold unit
 * does not come back. So the two legs' line sets genuinely differ and a sheet
 * rendered for "both" double-counts every rental.
 *
 * @param items - Items **including** their `group` dividers
 * @param leg - Which leg's line set to admit
 * @param consolidated - Dedupe by product uid and sum quantities
 * @param destinationDividerUid - Scope to one destination section
 */
export function buildPackingListForLeg(
  items: LineItem[],
  leg: "delivery" | "collection",
  consolidated?: boolean,
  destinationDividerUid?: string,
): PackingListItem[] | ConsolidatedItem[] {
  return buildPackingListFiltered(
    items,
    leg === "collection" ? COLLECTION_TYPES : DELIVERY_TYPES,
    consolidated,
    destinationDividerUid,
  );
}

/** The shared implementation of {@link buildPackingList} and {@link buildPackingListForLeg}. */
function buildPackingListFiltered(
  items: LineItem[],
  admitted: ReadonlySet<string>,
  consolidated?: boolean,
  destinationDividerUid?: string,
): PackingListItem[] | ConsolidatedItem[] {
  if (!Array.isArray(items)) {
    throw new Error("items must be an array");
  }

  // Scope to destination if requested
  let scoped: LineItem[];
  if (destinationDividerUid) {
    scoped = [];
    let inDestination = false;
    for (const item of items) {
      if (item.type === "destination") {
        inDestination = item.uid === destinationDividerUid;
        continue;
      }
      if (inDestination) scoped.push(item);
    }
  } else {
    scoped = items;
  }

  // Filter to the leg's eligible items
  const filtered = scoped.filter(
    (item) => item.uid && admitted.has(item.type),
  );

  if (consolidated) {
    return consolidateItems(filtered);
  }

  // Expanded: walk the scoped array to track current group name
  const result: PackingListItem[] = [];
  let currentGroup: string | null = null;

  for (const item of scoped) {
    if (item.type === "group") {
      currentGroup = item.name ?? null;
      continue;
    }
    if (item.type === "destination") {
      currentGroup = null;
      continue;
    }
    if (!item.uid || !admitted.has(item.type)) continue;

    result.push({
      uid: item.uid,
      name: item.name || "",
      type: item.type || "",
      quantity: item.quantity || 0,
      stock_method: item.stock_method || "none",
      group_name: currentGroup,
    });
  }

  return result;
}

// ── Moving lines to another leg (rental extension) ──────────────

/** One row to move, and how many of its units. @see {@link moveLinesToLeg} */
export interface LegMoveLine {
  /** The row's CURRENT path on the source leg. */
  path: readonly string[];
  /** Units to move; a positive integer, at most the row's quantity. */
  quantity: number;
}

/** A move {@link moveLinesToLeg} cannot make. The API maps it to a 400. */
export class LegMoveRefusal extends Error {
  /** The requested path the refusal is about, when there is one. */
  readonly path: readonly string[] | null;
  constructor(message: string, path: readonly string[] | null = null) {
    super(message);
    this.name = "LegMoveRefusal";
    this.path = path;
  }
}

/** The shape {@link moveLinesToLeg} reads; deliberately narrower than an order item. */
export interface LegMoveItem {
  uid: string;
  type: string;
  path: string[];
  quantity?: number;
}

const isLegMoveDivider = (it: LegMoveItem) => it.type === "destination" || it.type === "group";
const legMoveKey = (path: readonly string[]) => path.join("\x1f");
const isUnder = (path: readonly string[], prefix: readonly string[]) =>
  path.length > prefix.length && prefix.every((seg, i) => path[i] === seg);

/**
 * Move some units of some rows from one leg (A) to a NEW leg (B) — the order
 * half of a rental extension (api-cloudrun#1235).
 *
 * - **Every row states its own quantity.** Nothing is scaled here: a kit's
 *   components can be partly back already, so a ratio can exceed what is still
 *   out. The caller (the API, from the operator's form) decides each number.
 * - **A component needs its kit.** Every line-item ancestor of a moved row must
 *   be moved too, or the row would land in B as a root, detached from its kit.
 * - **Rentals only.** A sale's units left ownership and a service has none, so
 *   neither has a collection date to extend.
 * - **Groups are CLONED under B with newly minted uids.** A group uid is a row
 *   identity the manager collapses on (`"group:" + uid`), so B's copy of a group
 *   must not share A's.
 * - **A's rows keep the remainder.** A row left at 0 is removed, unless a row
 *   under it stays on A (a component whose units are still due back on A's
 *   date), in which case it stays at 0 as their parent. A's groups stay as
 *   they are, even if emptied.
 * - **B's block goes right after A's**: the divider, then the rows directly under
 *   the leg, then each cloned group with its rows, in A's order.
 *
 * ⚠️ **The output is NOT pathed.** Moved rows keep their OLD paths, which is
 * deliberate: `computeItemPaths` resolves a parent from the last path segment
 * naming another line in the same block, so the old chain is what carries the
 * kit ancestry into B. The caller must run {@link computeItemPaths}, which stays
 * the one author of a path, and then reprice.
 *
 * @param items - The order's items, pathed (as stored)
 * @param args.divider - B's destination divider, from {@link buildDestinationPairWithDivider}
 * @param args.lines - The rows to move, all on one leg
 * @param args.mintUid - Group-uid minter; defaults to `crypto.randomUUID`
 * @throws {LegMoveRefusal} on any request it cannot carry out
 */
export function moveLinesToLeg<T extends LegMoveItem>(
  items: readonly T[],
  args: { divider: T; lines: readonly LegMoveLine[]; mintUid?: () => string },
): T[] {
  const { divider, lines } = args;
  const mint = args.mintUid ?? (() => crypto.randomUUID());
  if (divider.type !== "destination") throw new LegMoveRefusal("the new leg's divider must be a destination divider");
  if (items.some((it) => it.uid === divider.uid)) {
    throw new LegMoveRefusal(`the new leg ${divider.uid} is already on the order`);
  }
  if (lines.length === 0) throw new LegMoveRefusal("nothing to move");

  const leg = lines[0].path[0];
  const legIdx = items.findIndex((it) => it.type === "destination" && it.uid === leg);
  if (legIdx === -1) throw new LegMoveRefusal(`the source leg ${leg} is not on the order`, lines[0].path);
  let blockEnd = items.length;
  for (let i = legIdx + 1; i < items.length; i++) {
    if (items[i].type === "destination") {
      blockEnd = i;
      break;
    }
  }

  const indexByKey = new Map<string, number>();
  for (let i = legIdx; i < blockEnd; i++) indexByKey.set(legMoveKey(items[i].path), i);

  const moved = new Map<number, number>();
  for (const line of lines) {
    if (line.path[0] !== leg) throw new LegMoveRefusal("every moved row must be on the same leg", line.path);
    const idx = indexByKey.get(legMoveKey(line.path));
    if (idx === undefined) throw new LegMoveRefusal("no row on the source leg at this path", line.path);
    const row = items[idx];
    if (isLegMoveDivider(row)) throw new LegMoveRefusal("a divider is not a line", line.path);
    if (row.type !== "rental") throw new LegMoveRefusal(`a ${row.type} line has no collection to extend`, line.path);
    if (!Number.isInteger(line.quantity) || line.quantity <= 0) {
      throw new LegMoveRefusal("a moved quantity must be a positive whole number", line.path);
    }
    if (line.quantity > (row.quantity ?? 0)) {
      throw new LegMoveRefusal(`moves ${line.quantity}, but the row holds ${row.quantity ?? 0}`, line.path);
    }
    if (moved.has(idx)) throw new LegMoveRefusal("the same row is named twice", line.path);
    moved.set(idx, line.quantity);
  }

  // A component needs its kit: every line-item ancestor moves too.
  for (const idx of moved.keys()) {
    const path = items[idx].path;
    for (let d = 2; d < path.length; d++) {
      const anc = indexByKey.get(legMoveKey(path.slice(0, d)));
      if (anc === undefined || isLegMoveDivider(items[anc])) continue;
      if (!moved.has(anc)) {
        throw new LegMoveRefusal(`a component moves without its kit ${items[anc].uid}`, items[idx].path);
      }
    }
  }

  // A's side, bottom-up: a row at 0 stays only as the parent of a row that stays.
  const aBlock: T[] = [];
  const keptPaths: string[][] = [];
  for (let i = blockEnd - 1; i > legIdx; i--) {
    const row = items[i];
    const k = moved.get(i);
    if (isLegMoveDivider(row) || k === undefined) {
      aBlock.push(row);
      if (!isLegMoveDivider(row)) keptPaths.push(row.path);
      continue;
    }
    const remaining = (row.quantity ?? 0) - k;
    if (remaining > 0 || keptPaths.some((p) => isUnder(p, row.path))) {
      aBlock.push({ ...row, quantity: remaining });
      keptPaths.push(row.path);
    }
  }
  aBlock.reverse();

  // B's side, in A's order: rows directly under the leg, then each cloned group.
  const roots: T[] = [];
  const groups = new Map<string, { clone: T; rows: T[] }>();
  for (let i = legIdx + 1; i < blockEnd; i++) {
    const k = moved.get(i);
    if (k === undefined) continue;
    const row = items[i];
    const clone: T = { ...row, quantity: k, path: [...row.path] };
    const groupIdx = indexByKey.get(legMoveKey(row.path.slice(0, 2)));
    const group = groupIdx === undefined ? undefined : items[groupIdx];
    if (group === undefined || group.type !== "group") {
      roots.push(clone);
      continue;
    }
    let entry = groups.get(group.uid);
    if (!entry) {
      entry = { clone: { ...group, uid: mint(), path: [] }, rows: [] };
      groups.set(group.uid, entry);
    }
    entry.rows.push(clone);
  }
  const bBlock: T[] = [{ ...divider, path: [] }, ...roots];
  for (const { clone, rows } of groups.values()) bBlock.push(clone, ...rows);

  return [...items.slice(0, legIdx + 1), ...aBlock, ...bBlock, ...items.slice(blockEnd)];
}

/** The shape {@link mergeLegBack} reads: a {@link LegMoveItem} plus the two fields its placement needs. */
export interface LegMergeItem extends LegMoveItem {
  name?: string | null;
  zero_priced?: boolean | null;
}

/**
 * Put leg B's rows back on leg A and drop leg B — the order half of UNDOING a
 * rental extension (api-cloudrun#1235),
 * the inverse of {@link moveLinesToLeg}.
 *
 * - **A row B shares with A merges by quantity.** B's path maps onto A by
 *   swapping the leg and mapping each of B's groups onto A's group of the same
 *   NAME ({@link moveLinesToLeg} cloned it under a fresh uid, keeping the name;
 *   among same-named groups the one already holding most of its rows wins). A
 *   row A still has (a remainder, or a kit kept at 0 for a component that
 *   stayed) gains B's quantity.
 * - **A row A no longer has is re-inserted** under its mapped parent: a
 *   zero-priced row after its parent's last zero-priced child, any other row at
 *   the end of its parent's block, and a row directly under the leg before the
 *   leg's first group. So the zero-priced-first and contiguity invariants hold;
 *   the original position among priced siblings is not recoverable and is not
 *   attempted. A group A no longer has is recreated at the end of A's block.
 * - **B's divider and every row in B's block are removed.**
 * - **Rentals only**, as on the way out: anything else on B was not put there
 *   by an extension.
 *
 * ⚠️ **The output is pathed with the MAPPED paths but must still go through
 * {@link computeItemPaths}**, which stays the one author of a path, and then be
 * repriced.
 *
 * @param items - The order's items, pathed (as stored)
 * @param args.from - Leg B, the leg being merged away
 * @param args.into - Leg A, the leg the rows return to
 * @throws {LegMoveRefusal} on any request it cannot carry out
 */
export function mergeLegBack<T extends LegMergeItem>(
  items: readonly T[],
  args: { from: string; into: string },
): T[] {
  const { from, into } = args;
  if (from === into) throw new LegMoveRefusal("a leg cannot be merged into itself");
  const block = (leg: string) => {
    const start = items.findIndex((it) => it.type === "destination" && it.uid === leg);
    if (start === -1) return null;
    let end = items.length;
    for (let i = start + 1; i < items.length; i++) {
      if (items[i].type === "destination") {
        end = i;
        break;
      }
    }
    return { start, end };
  };
  const a = block(into);
  const b = block(from);
  if (a === null) throw new LegMoveRefusal(`the leg ${into} is not on the order`);
  if (b === null) throw new LegMoveRefusal(`the leg ${from} is not on the order`);

  const aRows: T[] = items.slice(a.start + 1, a.end).map((it) => ({ ...it, path: [...it.path] }));
  const bRows = items.slice(b.start + 1, b.end);
  for (const row of bRows) {
    if (row.type !== "rental" && !isLegMoveDivider(row)) {
      throw new LegMoveRefusal(`a ${row.type} line on leg ${from} was not put there by an extension`, row.path);
    }
  }

  // Map each of B's groups onto one of A's, by name.
  const remap = (path: readonly string[], groupMap: ReadonlyMap<string, string>) =>
    [into, ...path.slice(1).map((seg, i) => (i === 0 ? groupMap.get(seg) ?? seg : seg))];
  const aKeys = () => new Set(aRows.map((r) => legMoveKey(r.path)));
  const groupMap = new Map<string, string>();
  const taken = new Set<string>();
  for (const g of bRows.filter((r) => r.type === "group")) {
    const keys = aKeys();
    const candidates = aRows.filter((r) => r.type === "group" && !taken.has(r.uid) && (r.name ?? "") === (g.name ?? ""));
    let best: T | undefined;
    let bestScore = -1;
    for (const c of candidates) {
      const trial = new Map([[g.uid, c.uid]]);
      const score = bRows.filter((r) => r.path[1] === g.uid && keys.has(legMoveKey(remap(r.path, trial)))).length;
      if (score > bestScore) [best, bestScore] = [c, score];
    }
    if (best !== undefined) {
      groupMap.set(g.uid, best.uid);
      taken.add(best.uid);
    } else {
      // A has no such group any more: recreate it at the end of A's block.
      aRows.push({ ...g, path: [into, g.uid] });
      groupMap.set(g.uid, g.uid);
      taken.add(g.uid);
    }
  }

  const subtreeEnd = (idx: number) => {
    const p = aRows[idx].path;
    let i = idx + 1;
    while (i < aRows.length && isUnder(aRows[i].path, p)) i++;
    return i;
  };
  for (const row of bRows) {
    if (row.type === "group") continue;
    const target = remap(row.path, groupMap);
    const existing = aRows.findIndex((r) => legMoveKey(r.path) === legMoveKey(target));
    if (existing !== -1) {
      aRows[existing] = { ...aRows[existing], quantity: (aRows[existing].quantity ?? 0) + (row.quantity ?? 0) };
      continue;
    }
    const parent = target.slice(0, -1);
    const zero = row.zero_priced === true;
    let lo: number;
    let hi: number;
    if (parent.length === 1) {
      lo = 0;
      const firstGroup = aRows.findIndex((r) => r.type === "group");
      hi = firstGroup === -1 ? aRows.length : firstGroup;
    } else {
      const p = aRows.findIndex((r) => legMoveKey(r.path) === legMoveKey(parent));
      if (p === -1) throw new LegMoveRefusal("a row's parent is on neither leg", row.path);
      lo = p + 1;
      hi = subtreeEnd(p);
    }
    let at = hi;
    if (zero) {
      at = lo;
      for (let i = lo; i < hi; i++) {
        const r = aRows[i];
        if (r.path.length === target.length && r.zero_priced === true) at = subtreeEnd(i);
      }
    }
    aRows.splice(at, 0, { ...row, path: target });
  }

  const out: T[] = [];
  for (let i = 0; i < items.length; i++) {
    if (i > b.start && i < b.end) continue;
    if (i === b.start) continue;
    if (i === a.start) {
      out.push(items[i], ...aRows);
      continue;
    }
    if (i > a.start && i < a.end) continue;
    out.push(items[i]);
  }
  return out;
}
