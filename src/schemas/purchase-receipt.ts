/**
 * Purchase receipt schemas — Firestore collection: `purchase-receipts`.
 *
 * The CUSTODY document of the payable side: what a supplier actually sent, the
 * twin of the fulfillment (`schemas/fulfillment.ts`), which is what the
 * warehouse actually did for an order (one-document-model ruling 37, 7a C9).
 *
 * | | receivable | payable |
 * |---|---|---|
 * | initiator | `orders` | `purchases` |
 * | custody | `fulfillments` (id = order id) | `purchase-receipts` (id = purchase id) |
 *
 * ## It mirrors the fulfillment field for field
 *
 * - `uid` and `number` ARE the purchase's, as a fulfillment's are its order's;
 * - `status` IS the purchase's status, so it reuses `PURCHASE_STATUSES` rather
 *   than restating it (the fulfillment reuses `ORDER_STATUSES` for the same
 *   reason: a member added to one list alone would fail every projection write);
 * - `supplier` stands where the fulfillment's `organization` does — the
 *   purchase's `{ uid, name }`, taken whole;
 * - `destinations` are the purchase's own pair schema, so the three arguments to
 *   the merge are already in the receipt's shape;
 * - `reference`, the three `query_by_*` mirrors, `version`, the actors and the
 *   timestamps are the fulfillment's;
 * - `items` are the purchase's CUSTODY rows (its `sale` and `rental` rows, kit
 *   headers included) and its dividers, at order depth, each line carrying a
 *   physical `quantity` and the purchase's `quantity_ordered`.
 *
 * No price: money is not a receiving concern, exactly as it is not a picking one.
 * A `service` or `replacement` purchase line moves no custody, so it has no row.
 *
 * ## The receiver owns the row's quantity, and nothing writes the receipt from the bookings
 *
 * The direction is the outbound one (conformance on the 7a spec: the draft's
 * "bookings project into the receipt" was a second upstream, a new pattern). A
 * short or extra delivery is a receipt-row EDIT, as a short pick is a
 * fulfillment-row edit; the inbound bookings reconcile from the receipt, and the
 * custody steps act on the bookings through the inbound lever. The purchase →
 * receipt cascade is a three-way merge over {@link PurchaseReceipt}'s shared
 * fields (`purchaseReceiptSharedFields`, `utils/shared-fields.ts`), with the
 * custody keep at booking grain.
 *
 * ⚠️ **`number`, `status` and `reference` classify as homonyms and the merge
 * skips them**: the purchase tags them `propagate: false` because a BILL's
 * number, status and reference are its own. On a receipt all three are genuine
 * copies of the purchase's, so the writer sets them unconditionally, as
 * `stageOrderFulfillmentSync` does a fulfillment's `number` and `status`.
 *
 * Why a row exists that the purchase does not carry is ONE classifier for both
 * custody documents, `custodyRowSources` (`utils/custody-row-sources.ts`).
 *
 * @module
 */
import { z } from "zod";
import { checkEndpointMirrors } from "./_endpoint-mirrors.ts";
import { FirestoreId } from "./_uid.ts";
import { chicagoInstant, chicagoStartOfDay } from "./_datetime.ts";
import {
  ActorRef,
  type ActorRefType,
  InitiatorRef,
  type InitiatorRefType,
  BillingLineRefList,
  type BillingLineRefType,
  checkZeroPricedAmount,
  checkZeroPricedComponents,
  ExchangedForList,
  type ExchangedForEntryType,
  FirestoreTimestamp,
  type FirestoreTimestampType,
  StockMethodEnum,
  type SubstitutedForEntryType,
  SubstitutedForList,
  type StockMethodType,
  TimestampFields,
  SupplierSnapshot,
  type SupplierSnapshotType,
} from "./common.ts";
import { checkDestinationJoin, checkExchangedFor, checkExchangePairs, checkLeadingDivider } from "./order.ts";
import { DestinationDividerArm, GroupDividerArm } from "./_dividers.ts";
import { LineItemCore } from "./_items.ts";
import { CrossDocumentLeverInputShape, type CrossDocumentLeverInputType } from "./_lever-input.ts";
import {
  CustodyPairInputShape,
  type CustodyPairInputType,
  CustodyRowInputShape,
  type CustodyRowInputType,
} from "./_custody-input.ts";
import { InboundBookingUpdate, type InboundBookingUpdateType } from "./booking-inbound.ts";
import {
  type PurchaseDestination,
  PurchaseDestinationSchema,
  PURCHASE_PRODUCT_ITEM_TYPES,
  type PurchaseProductItemTypeType,
  PURCHASE_STATUSES,
  type PurchaseStatusType,
} from "./purchase.ts";

/** A receipt line — one custody row of the purchase, with no price. */
export interface PurchaseReceiptLineItemType {
  /** The purchase line's uid: its product's, as on the purchase (ruling 12). Not a row identity; `path` is. */
  uid: string;
  /** `sale` (a Buy) or `rental` (a Subrent): the only purchase lines that move custody. */
  type: PurchaseProductItemTypeType;
  name: string;
  description: string;
  /**
   * The PHYSICAL count: what the supplier sent for this row. The receiver owns
   * it, as the picker owns a fulfillment row's, so a short or extra delivery is
   * an edit here and a later purchase edit does not reach an edited row.
   */
  quantity: number;
  /**
   * The product's stock method, copied from the product at the row's FIRST
   * write and carried after (custody ruling 215). A purchase line states none,
   * so this is the receipt's twin of the fulfillment re-deriving it from the
   * order line. Required (ruling 204, class D: no empty value).
   */
  stock_method: StockMethodType;
  /** @see `LineItemCore.zero_priced` (`schemas/_items.ts`). */
  zero_priced: boolean | null;
  /** @see `LineItemCore.quantity_per_parent` (`schemas/_items.ts`). */
  quantity_per_parent: number | null;
  /** The purchase line's path — the row identity, at order depth. */
  path: string[];
  /**
   * The PURCHASE's quantity for this row, server-set on every line, as a
   * fulfillment row's `quantity_ordered` is the order's.
   *
   * - a number: the purchase's line at this path. `0` is a KEPT row — the
   *   purchase removed the line once the warehouse had handled it (ruling 323)
   *   — and is unambiguous, because a purchase line is
   *   never stored at 0.
   * - `null`: the purchase has no line here — a supplier sent something the PO
   *   lacks (ruling 35).
   *
   * A conflict is the COMPARISON `quantity !== quantity_ordered`, never the
   * field's presence. Required-nullable: there is no legacy population.
   */
  quantity_ordered: number | null;
  /**
   * An exchange line's take-back list, as the purchase line states it
   * (`PurchaseRentalItem.exchanged_for`, ruling 81): merged three-way from the
   * purchase like any shared value, but a row whose booking grain holds live
   * custody keeps its stored list, as the fulfillment row does. Untagged: the
   * purchase line's `shared: "value"` tag classifies it. Refused on a `sale` row
   * (a Buy is not hired, so nothing goes back on an exchange). `[]` off an
   * exchange line (ruling 204): a claim is a non-empty list.
   */
  exchanged_for: ExchangedForEntryType[];
  /**
   * Receiver-set on a substitute: the rows this one stands in for, with how many
   * units each, as on a fulfillment row (custody rulings 215, 337). The supplier
   * sent Y for X, so X's received units are un-received and Y's received; on a
   * Buy at X's price. `[]` on a row that stands in for nothing (ruling 204).
   */
  substituted_for: SubstitutedForEntryType[];
  /**
   * The bill lines this row stands for, when a bill line the purchase lacks is
   * projected onto the receipt (custody ruling 215's `billing_projected`).
   * `[]` on every other row. @see `BillingLineRefList` (`schemas/common.ts`).
   */
  billing_lines: BillingLineRefType[];
}

// Un-annotated so `_zod.propValues` survives for the discriminated union below
// — see `_dividers.ts`.
const PurchaseReceiptLineItemInner = z.strictObject({
  type: z.enum(PURCHASE_PRODUCT_ITEM_TYPES).meta({ column: true, label: "Type" }),
  ...LineItemCore,
  stock_method: StockMethodEnum.meta({ column: true, label: "Stock Method" }),
  quantity_ordered: z.int().min(0).nullable(),
  // See the interface docblock. Required, `[]` off an exchange line (ruling 204).
  exchanged_for: ExchangedForList,
  substituted_for: SubstitutedForList,
  billing_lines: BillingLineRefList,
  // Vacuous at this grain, as on the fulfillment: no `price`, so it returns
  // early. Attached so the custody grains read identically.
}).superRefine(checkZeroPricedAmount).superRefine((row, ctx) => {
  if (row.type === "sale" && row.exchanged_for.length > 0) {
    ctx.addIssue({
      code: "custom",
      path: ["exchanged_for"],
      message: "a Buy row takes nothing back: exchanged_for is valid only on a Subrent row",
    });
  }
});

export const PurchaseReceiptLineItem: z.ZodType<PurchaseReceiptLineItemType> = PurchaseReceiptLineItemInner;

/** Destination divider in a receipt's items array — the purchase's own divider arm. */
export interface PurchaseReceiptDestinationItemType {
  uid: string;
  type: "destination";
  name: string;
  path: string[];
  description: string;
}

/** Group divider in a receipt's items array — the purchase's own divider arm. */
export interface PurchaseReceiptGroupItemType {
  uid: string;
  type: "group";
  name: string;
  path: string[];
  description: string;
}

/** Any row of a receipt's `items[]`. */
export type PurchaseReceiptItemType =
  | PurchaseReceiptLineItemType
  | PurchaseReceiptDestinationItemType
  | PurchaseReceiptGroupItemType;

export const PurchaseReceiptItem: z.ZodType<PurchaseReceiptItemType> = z
  // The destination arm FIRST, as on the fulfillment: `getTestDoc` builds the
  // first arm, and a receipt leads with its destination divider.
  .discriminatedUnion("type", [
    DestinationDividerArm,
    PurchaseReceiptLineItemInner,
    GroupDividerArm,
  ]);

/**
 * Narrows a receipt row to a line (excludes the two dividers).
 *
 * ⚠️ Not a key-presence test: the decision is the row's TYPE, as
 * `isFulfillmentLineItem`'s is.
 */
export function isPurchaseReceiptLineItem(item: PurchaseReceiptItemType): item is PurchaseReceiptLineItemType {
  return item.type === "sale" || item.type === "rental";
}

/** A purchase receipt: the custody projection of one purchase, keyed by its uid. */
export interface PurchaseReceipt {
  /** The purchase's uid. One receipt per purchase. */
  uid: string;
  /** The purchase's number. */
  number: number;
  /** The purchase's status. */
  status: PurchaseStatusType;
  /** The purchase's supplier. */
  counterparty: SupplierSnapshotType;
  destinations: PurchaseDestination[];
  items: PurchaseReceiptItemType[];
  /** The purchase's `subject`, merged per field as a fulfillment's is its order's. */
  subject: string;
  /** The purchase's reference. */
  reference: string | null;
  /**
   * The store the units come to (`stores/{uid}`): the purchase's, set by the
   * receipt writer on every write (custody ruling 215). `propagate: false`, so
   * the merge skips it and the writer owns it, as it owns `number` and
   * `status`. The fulfillment's `uid_store` is its twin (ruling 241).
   */
  uid_store: string;
  /**
   * The receipt's own date: its purchase's `date`, stamped at the FIRST write
   * and carried after (owner, 2026-12-04). A homonym on the purchase, so the
   * merge never moves it. A calendar date.
   */
  date: string;
  /** The `Timestamp` mirror of {@link date}. */
  date_fs: FirestoreTimestampType;
  /**
   * When this receipt is next due — the earliest of its open legs: a unit still
   * to ARRIVE is due at its pair's `delivery_start`, a subrent unit held for
   * SEND-BACK at its pair's `collection_start` (the hire end; `collection_end`
   * is supply's). `null` once the purchase is complete or canceled, or when no
   * pair states the date. The fulfillment's `due_at`, on the payable side, so
   * one custody page sorts both (ruling 29). Derived by `deriveReceiptDueAt`
   * (`utils/purchase-receipts.ts`) from the purchase and its inbound bookings.
   */
  due_at: string | null;
  /** The `Timestamp` mirror of {@link due_at}, from the same pair. */
  due_at_fs: FirestoreTimestampType | null;
  /**
   * The stores this receipt's units come to or sit in: the purchase's store,
   * then every store its inbound bookings name (`receiptQueryByUidStore`). For
   * a store-scoped "what's arriving here" list (owner, 2026-11-11).
   */
  query_by_uid_store: string[];
  /** The products this receipt carries (its line rows' uids), for reverse lookup. */
  query_by_items: string[];
  /** Every contact a pair's endpoint names, and the initiating contact (`deriveEndpointMirrors`). */
  query_by_contacts: string[];
  /**
   * Every `destinations/{uid}` an endpoint of this document names, once each:
   * the index a destination merge finds it by. `deriveEndpointMirrors` writes it
   * with `query_by_contacts`, from this document's own pairs, and the schema
   * refuses a stale one.
   */
  query_by_destinations: string[];
  /**
   * The purchase's initiating contact (the staff member's), copied
   * UNCONDITIONALLY by the receipt writer — see `Purchase.initiated_by`.
   */
  initiated_by: InitiatorRefType | null;
  /** The Chicago days a pair's windows touch (`buildQueryByDates`, `utils/orders.ts`). */
  query_by_dates: string[];
  /** Optimistic-concurrency token, bumped on every write — projection writes and receiver writes. */
  version: number;
  /** The actor of the purchase write that projected it. */
  created_by: ActorRefType | null;
  /** The receiver, or the actor of the PURCHASE edit whose projection wrote it, as on the fulfillment. */
  updated_by: ActorRefType | null;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

export const PurchaseReceiptSchema: z.ZodType<PurchaseReceipt> = z.strictObject({
  uid: FirestoreId,
  number: z.int().min(1).meta({ column: true, label: "#", linkTo: "purchaseDetail" }),
  status: z.enum(PURCHASE_STATUSES).meta({ column: true, label: "Status" }),
  counterparty: SupplierSnapshot,
  destinations: z.array(PurchaseDestinationSchema).min(1).superRefine(checkExchangePairs).meta({ label: "Destination" }),
  items: z.array(PurchaseReceiptItem).min(1).meta({ label: "Item" }).superRefine(checkZeroPricedComponents),
  subject: z.string().meta({ pii: "mask", column: true, label: "Subject", linkTo: "purchaseDetail" }),
  reference: z.string().max(200).nullable().meta({ column: true, label: "Reference" }),
  uid_store: FirestoreId.meta({ column: true, label: "Store", propagate: false }),
  date: chicagoStartOfDay().meta({ serverSortVia: "date_fs", column: true, label: "Date" }),
  // Never a column — the `_fs` mirror of `date`.
  date_fs: FirestoreTimestamp,
  // Bare `.nullable()`: a new collection has no corpus to forgive, so a writer
  // that omits the key fails rather than storing an absence (unlike the
  // fulfillment's catalogued `.default(null)`).
  due_at: chicagoInstant().meta({ column: true, label: "Due", serverSortVia: "due_at_fs" }).nullable(),
  // Never a column — an `_fs` mirror is `due_at` under the Timestamp encoding.
  due_at_fs: FirestoreTimestamp.nullable(),
  query_by_uid_store: z.array(FirestoreId),
  query_by_items: z.array(z.string()),
  query_by_contacts: z.array(z.string()).meta({ derived: true }),
  query_by_destinations: z.array(FirestoreId).meta({ derived: true }),
  // Copied from the purchase unconditionally; the purchase's declaration carries
  // the `propagate: false` tag for the merge.
  initiated_by: InitiatorRef.nullable().meta({ column: true, label: "Initiated By" }),
  query_by_dates: z.array(z.string()),
  version: z.int().min(0).default(0),
  // `propagate: false`, as on the fulfillment: the purchase's actor authored the
  // PO, this one the receipt.
  created_by: ActorRef.nullable().meta({ column: true, label: "Created By", propagate: false }),
  updated_by: ActorRef.nullable().meta({ column: true, label: "Updated By", propagate: false }),
  ...TimestampFields,
}).superRefine(checkDestinationJoin).superRefine(checkLeadingDivider("purchase_receipt")).superRefine(checkExchangedFor)
  .superRefine(checkEndpointMirrors)
  .meta({
  title: "Purchase Receipt",
  collection: "purchase-receipts",
  displayDefaults: {
    columns: ["number", "counterparty.path", "subject", "status", "due_at"],
    filters: { status: [] },
    sort: { column: "number", direction: "desc" },
  },
}) as z.ZodType<PurchaseReceipt>;

// ── Inputs (custody rulings 215, 250, api-cloudrun#1581) ─────────────

/**
 * One row of `PUT /purchase-receipts/{uid}/items`: the fulfillment's row input,
 * plus what a NEW row is.
 */
export interface PurchaseReceiptItemInputLineType extends CustodyRowInputType {
  /**
   * Buy or Subrent, for a row the receipt does not carry: something the supplier
   * sent that the purchase lacks, or a substitute. Read for such a row only; a
   * stored row keeps its type. A product alone cannot say it: CFS both buys and
   * hires its rental products.
   */
  type?: PurchaseProductItemTypeType;
}

/**
 * Body of `PUT /purchase-receipts/{uid}/items`, the twin of
 * `UpdateFulfillmentItemsInput`: `lineItems` is the COMPLETE set of the
 * receipt's lines, and its dividers stay the server's.
 *
 * Lowering a row is how units that will not arrive leave (ruling 340): the
 * purchase and its billing stay, and the difference is flagged.
 */
export interface UpdatePurchaseReceiptItemsInputType {
  lineItems: PurchaseReceiptItemInputLineType[];
  version: number;
}

/** Zod schema for {@link UpdatePurchaseReceiptItemsInputType}. */
export const UpdatePurchaseReceiptItemsInput: z.ZodType<UpdatePurchaseReceiptItemsInputType> = z.object({
  lineItems: z.array(z.object({ ...CustodyRowInputShape, type: z.enum(PURCHASE_PRODUCT_ITEM_TYPES).optional() })).min(1),
  version: z.int().min(0),
});

/** Body of `PUT /purchase-receipts/{uid}/destinations`: the pairs to correct, never their membership. */
export interface UpdatePurchaseReceiptDestinationsInputType {
  version: number;
  destinations: CustodyPairInputType[];
}

/** Zod schema for {@link UpdatePurchaseReceiptDestinationsInputType}. */
export const UpdatePurchaseReceiptDestinationsInput: z.ZodType<UpdatePurchaseReceiptDestinationsInputType> = z.object({
  version: z.int().min(0),
  destinations: z.array(z.object(CustodyPairInputShape)).min(1),
});

/**
 * Body of `PUT /purchase-receipts/bookings`: inbound steps on bookings of ANY
 * number of purchases in one request (ruling 250), the twin of
 * `CrossOrderBookingUpdateInput`. `versions` is keyed by receipt uid.
 */
export interface CrossReceiptBookingUpdateInputType extends CrossDocumentLeverInputType {
  updates: InboundBookingUpdateType[];
}

/** Zod schema for {@link CrossReceiptBookingUpdateInputType}. */
export const CrossReceiptBookingUpdateInput: z.ZodType<CrossReceiptBookingUpdateInputType> = z.object({
  ...CrossDocumentLeverInputShape,
  updates: z.array(InboundBookingUpdate).min(1),
}).superRefine((b, ctx) => {
  const seen = new Set<string>();
  b.updates.forEach((u, i) => {
    if (seen.has(u.uid)) ctx.addIssue({ code: "custom", path: ["updates", i, "uid"], message: "a booking is addressed once per request" });
    seen.add(u.uid);
  });
});
