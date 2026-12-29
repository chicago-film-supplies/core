/**
 * Fulfillment schemas — Firestore collection: fulfillments
 *
 * Sanitized projection of an Order for the fulfillment client view.
 * Strips pricing, financial totals, invoice refs, CRM/Xero ids, notes, and
 * transaction_fee line items. Keeps destination contacts, dates, quantities,
 * and item structure.
 *
 * ⚠️ **It does NOT strip the tax axis, and this line said "tax profile" until
 * api-cloudrun#674.** `tax_profile` was deleted outright in
 * `@cfs/core@10.0.0-beta.230` (#596); what replaced it —
 * `destinations[i].jurisdiction` — is carried through verbatim, because
 * `destinations` is copied whole. So the sentence named a field that no longer
 * exists AND implied a strip that does not happen. If the jurisdiction ever
 * needs to be withheld from picker clients, that is a decision to take here,
 * not a property to assume from this header.
 *
 * Picker-editable: every line item carries `quantity_ordered` (server-set: the
 * order's quantity for the row, `null` when the order has no line there) and may
 * carry `substituted_for` (picker-set on substitution line items, spent once the
 * order drops X). The doc
 * carries its own `version` for optimistic concurrency on picker writes.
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
  FirestoreTimestamp,
  type FirestoreTimestampType,
  type FulfillableItemType,
  FULFILLMENT_LINE_ITEM_TYPES,
  isLineItemType,
  OrgSnapshotCore,
  type OrgPathNodeType,
  StockMethodEnum,
  type StockMethodType,
  SubstitutedForList,
  ExchangedForList,
  type SubstitutedForEntryType,
  type ExchangedForEntryType,
  TimestampFields,
  JurisdictionEnum,
  type JurisdictionType,
} from "./common.ts";
import {
  checkDestinationJoin,
  checkLeadingDivider,
  checkExchangePairs,
  checkStoredEndpoints,
  checkExchangedFor,
  DocDestination,
  type DocDestinationType,
  ORDER_STATUSES,
  type OrderStatusType,
} from "./order.ts";
// 🔴 The SAME two divider arms the order and invoice unions are built from —
// imported, not restated. Two hand-written twins stood here and were
// byte-equivalent to these (api-cloudrun#674). A copy of a divider arm is
// exactly the shape this repo has already paid for: the `uid_delivery` /
// `uid_collection` removal had to be applied to FOUR arms rather than two
// because of them, and the measured PII rationale on
// `DestinationDividerArm.name` was stranded on the definition fulfillments did
// not use.
//
// ⚠️ These are the un-annotated consts, and they have to be: a
// `z.discriminatedUnion` arm must expose `_zod.propValues` at the type level,
// which a `z.ZodType<T>` annotation erases. That is why `_dividers.ts` exists
// and is not an entrypoint — see its module header.
import { DestinationDividerArm, GroupDividerArm } from "./_dividers.ts";
import { LineItemCore } from "./_items.ts";
import { CustodyPairInputShape, type CustodyPairInputType, CustodyRowInputShape, type CustodyRowInputType } from "./_custody-input.ts";

/**
 * 🔴 **A fulfillment's status IS the order's status, so this reuses
 * `ORDER_STATUSES` rather than restating it.** `buildFulfillment` passes
 * `orderNew.status` straight through, so the copy that stood here was the
 * riskiest of the three in this module: adding a member to `ORDER_STATUSES`
 * alone would make **every** fulfillment projection write fail at runtime —
 * the order accepts the new status, the projection copies it, and this enum
 * refuses it. The two lists were byte-identical when they were merged
 * (api-cloudrun#674), which is exactly the state in which a copy looks
 * harmless.
 */
type FulfillmentOrderStatusType = OrderStatusType;
const FulfillmentOrderStatus: z.ZodType<FulfillmentOrderStatusType> = z.enum(
  ORDER_STATUSES,
);

// The list and its "why" live in `schemas/common.ts`, beside `ITEM_CONTRACTS` and the
// compile-time assertion tying it to `fulfillable`.
type FulfillmentLineItemTypeType = FulfillableItemType;

/** Line item in the fulfillment order view — no price, no financial flags. */
export interface FulfillmentLineItemType {
  uid: string;
  type: FulfillmentLineItemTypeType;
  name: string;
  description: string;
  quantity: number;
  /** Required, as on the order line it projects (ruling 204, class D: no empty value). */
  stock_method: StockMethodType;
  /**
   * Was this line included at no charge as part of its parent product?
   *
   * ⭐ **Mirrored from `OrderDocLineItemType.zero_priced`** so a fulfillment
   * line carries the same fact as the order line it is projected from
   * (`manager#421`). A fulfillment has no `price` — money is not a warehouse
   * concern — so this is NOT a price field: it says the line moves with its
   * parent, which is a picking fact as much as a billing one.
   *
   * ⚠️ Same shape as the order's, `.nullable().optional()` — see the invoice
   * twin's docblock for why matching rather than tightening is the point.
   *
   * ⭐ **EMITTED since 2026-09-10**, unconditionally as `?? null`, by
   * `projectItem` (`api-cloudrun/src/services/fulfillment.ts`). The corpus was
   * backfilled first — 1,014 of 1,020 prod fulfillments, 9,981 rows.
   *
   * ⚠️ **`rebuildFulfillmentItems` still takes sequence from the STORED
   * document, and the reason has CHANGED rather than gone away.** It used to be
   * that a fulfillment carried no flag and so could not evaluate the
   * zero-priced-first invariant about itself; now it can. Sequence is still not
   * the picker's to author — the surface has no drag-reorder — so passing the
   * stored items is what keeps every line in the order the document already had.
   */
  zero_priced: boolean | null;
  /** @see `LineItemCore.quantity_per_parent` (`schemas/_items.ts`) — the per-parent ratio, stamped at expansion. */
  quantity_per_parent: number | null;
  path: string[];
  /**
   * The line's own order attribution — a DENORMALISED COPY of the document's
   * identity, not an independent fact.
   *
   * A fulfillment doc has no order FK: its `uid` IS the order's uid and its
   * `number` IS the order's number. So these can only ever disagree with the
   * document by mistake, and both writers are structurally incapable of
   * emitting a foreign order — the projection copies from the one order being
   * written, and the picker path re-derives from `orders/{same uid}`.
   *
   * Required on a LINE, `.nullable()` (ruling 204 Q1a); dividers carry neither.
   * Measured 2026-09-05 across both envs, 0 items disagree.
   *
   * ⚠️ Nothing READS them, so a divergence has no natural detector, and it
   * would not fail loudly: a pick sheet builds its booking key from the
   * DOCUMENT and skips a miss, so a mis-attributed line renders booking-less
   * and the section's unit total is silently short. `validateBeforeWrite`
   * asserts the agreement at write time for that reason (manager#357).
   */
  order_number: number | null;
  uid_order: string | null;
  /**
   * The ORDER's quantity for this row, as the booking's `quantity_ordered` carries
   * it (api-cloudrun#1147). Server-set on EVERY line; picker writes that include it
   * are rejected (400).
   *
   * - a number: the order's line at this path. `0` is a KEPT row — the order
   *   removed the line once the warehouse had handled it (ruling 323) — and is unambiguous because a
   *   zero-quantity component is never stored on an order.
   * - `null`: the order has no line here (a substitute, or a fulfillment-authored
   *   exchange unit).
   *
   * A conflict is the COMPARISON `quantity !== quantity_ordered`, never the
   * field's presence. ⚠️ It is not the ownership test: inside an order-edit
   * transaction the stored value is the PREVIOUS sync's, so the sync decides
   * picker ownership by comparing the row with the previous order's quantity.
   *
   * Required-nullable, not optional: measured 2026-10-01, all 10,348 line rows in
   * prod and dev carry it after the S8c backfill.
   */
  quantity_ordered: number | null;
  /**
   * Picker-set on substitution line items: the substitutions this row stands in
   * for, with how many units each — see `SubstitutedForList` (manager#414).
   * `[]` on a row that stands in for nothing (ruling 204).
   */
  substituted_for: SubstitutedForEntryType[];
  /**
   * Set on a mid-rental exchange line: the DAMAGED rows this one is
   * going out against, with how many units each — see `ExchangedForList`.
   *
   * ⚠️ **Not `substituted_for`, and the difference is physical**: a substitution
   * means X never left the warehouse, so the netting cancels its booking; an
   * exchange means X is on set and damaged, so its booking is KEPT and its units
   * are what the operator marks damaged when the exchange's trip completes.
   *
   * Only valid on a row under a pair carrying `exchange` — asserted at the
   * document level, because a row cannot see its own pair. `[]` off an
   * exchange line (ruling 204).
   */
  exchanged_for: ExchangedForEntryType[];
  /**
   * The invoice lines this row stands for, when an invoice-only line was
   * projected onto the fulfillment (api-cloudrun#1188; billing rulings 267,
   * 285). `[]` on every other row. @see `BillingLineRefList` (`schemas/common.ts`).
   */
  billing_lines: BillingLineRefType[];
}

// Un-annotated so `_zod.propValues` survives for the discriminated union below
// — see `_dividers.ts`.
const FulfillmentLineItemInner = z.strictObject({
  // The six shared fields, one instance each, from `_items.ts`. Every one of
  // them is a no-op for this grain — fulfillment already carried the canonical
  // declarations — which is the point: it is a projection of an order item, so
  // it must not be possible for it to accept something the order refuses.
  // 🔴 **SPREAD, not per key** — the six shared fields, one instance each, from
  // `_items.ts`, in one canonical order at the head of every grain. A grain that
  // omits one is now a compile error; `tests/item-shape-parity.test.ts` still
  // holds the SHADOWING case, which no spread can catch.
  type: z.enum(FULFILLMENT_LINE_ITEM_TYPES).meta({
    column: true,
    label: "Type",
  }),
  ...LineItemCore,
  // Every key required with its empty value (ruling 204; Q1a for the two
  // order attributions).
  stock_method: StockMethodEnum.meta({
    column: true,
    label: "Stock Method",
  }),
  order_number: z.int().nullable().meta({ column: true, label: "Order #" }),
  uid_order: FirestoreId.nullable(),
  quantity_ordered: z.int().min(0).nullable(),
  substituted_for: SubstitutedForList,
  exchanged_for: ExchangedForList,
  billing_lines: BillingLineRefList,
  // 🔴 Attached to the **Inner** const so `FulfillmentItem`'s discriminated union
  // below enforces it, matching `order.ts` and (since 2026-09-09) `invoice.ts`.
  // ⚠️ It is VACUOUS at this grain and that is deliberate rather than an
  // oversight: a fulfillment line carries no `price`, so `checkZeroPricedAmount`
  // returns early (`schemas/common.ts`). It is attached anyway so all three
  // grains read identically — a reader comparing them should not have to work
  // out whether the absence here is a decision or a gap.
}).superRefine(checkZeroPricedAmount);

export const FulfillmentLineItem: z.ZodType<FulfillmentLineItemType> =
  FulfillmentLineItemInner;

/** Destination divider in the fulfillment items array. */
export interface FulfillmentDestinationItemType {
  uid: string;
  type: "destination";
  name: string;
  path: string[];
  description: string;
}

const FulfillmentDestinationItemInner = DestinationDividerArm;

export const FulfillmentDestinationItem: z.ZodType<
  FulfillmentDestinationItemType
> = FulfillmentDestinationItemInner;

/** Group divider in the fulfillment items array. */
export interface FulfillmentGroupItemType {
  uid: string;
  type: "group";
  name: string;
  path: string[];
  description: string;
}

const FulfillmentGroupItemInner = GroupDividerArm;

export const FulfillmentGroupItem: z.ZodType<FulfillmentGroupItemType> =
  FulfillmentGroupItemInner;

// ── Input schemas ────────────────────────────────────────────────
//
// 🔴 **This grain had NO input schema until core#97, and the picker PUT
// validated its request body against the DOCUMENT schema
// (`FulfillmentLineItem`).** That is a real divergence from the other two
// grains, not a naming gap:
//
// | grain | stored | input |
// |---|---|---|
// | order | `OrderDocLineItemInner` — `z.strictObject` | `OrderItemLineInner` — `z.object` |
// | invoice | `InvoiceDocLineItemInner` — `z.strictObject` | `InvoiceItemInputLineInner` — `z.object` |
// | fulfillment | `FulfillmentLineItemInner` — `z.strictObject` | *the same object* |
//
// Two things followed from it. The picker boundary **rejected** an undeclared
// key where the other two **strip** it, against this package's own rule that an
// input is a `z.object` "so extra properties are silently stripped rather than
// rejected". And the object MODE decides who deploys first — `z.strictObject`
// means the SENDER must stop first — so a tightening of the stored line item
// silently put the manager on the REFINE row, where the same change on an order
// or an invoice line would not.
//
// ⭐ **The field list is MEASURED from the service, not chosen.** Every body
// field `updateFulfillmentItems` reads: `uid` (23 sites), `path` (19),
// `substituted_for`, `quantity` (5), and `quantity_ordered` (1, only to
// refuse it). Everything else on a stored line — `type`, `name`, `description`,
// `stock_method`, `order_number`, `uid_order`, `zero_priced` — is re-derived
// server-side from the order item, the replacement product or the catalog
// component entry, so the body's copy was read and discarded. The service says
// it in its own words: *"the picker owns `quantity` and the addressing, the
// server owns every descriptive field."*
//
// 🔴 **Deriving that list by eye is the one way this change can do harm**, and
// the invoice grain already has the scar: `InvoiceItemInputLineInner` is a
// `z.object`, so a field missing from the input channel is STRIPPED, the write
// succeeds, and the value is simply gone from the stored document —
// the retired `path_substituted_for` did exactly that, which is why
// `tests/invoice.test.ts` carries an arm named *"the INPUT schema accepts it, or
// every PUT drops it"*. The fulfillment twin of that arm is in
// `tests/fulfillment.test.ts`.

/**
 * One picker-editable line in a `PUT /fulfillments/{uid}/items` body.
 *
 * ⚠️ **`quantity_ordered` is declared here even though the API always refuses it,
 * and that is load-bearing rather than sloppy.** It is the ORDER's quantity for
 * the row, stamped by the order sync, so a client structurally cannot compute
 * it, and `updateFulfillmentItems` refuses any body carrying it as
 * server-managed.
 *
 * 🔴 **Omitting it here would DELETE that 400.** A `z.object` strips an
 * undeclared key, so the service would never see the field and would answer 200
 * while silently ignoring what the client asserted — the exact silent-acceptance
 * class this whole block exists to close. Declaring it keeps the key intact
 * through the parse so the service's check still fires.
 *
 * ⚠️ **The refusal deliberately stays in the SERVICE rather than moving to a
 * `z.never()` here**, though the boundary is where a constraint would normally
 * live. Two reasons, and the second is the stronger one: the service's message
 * names the field and says *why*, where Zod's would not; and `never` is a
 * construct nothing in this package walks — `collectLeafPaths`
 * (`schemas/zod-walk.ts`) reports it as uninterpretable and `tests/pii.test.ts`
 * fails rather than skipping it, correctly. Introducing the package's only
 * `never` node to save one runtime check would mean teaching a SHARED walker a
 * new arm, which is a worse trade than one owner in the service.
 *
 * ⚠️ **`path` is REQUIRED here, and the two existing input schemas disagree
 * about that** — `OrderItemLineInner` has `path: z.array(ItemUid)` while
 * `InvoiceItemInputLineInner` has `.optional()`. This grain follows the order,
 * for a reason rather than by majority: `updateFulfillmentItems` map-keys the
 * submission on `pathKey(li.path)` and `rebuildFulfillmentItems` treats it as a
 * SET keyed on `path`, so an absent one is not a defaulted value but a row that
 * addresses nothing. Requiring it turns a confusing failure deep in the rebuild
 * into a 400 that names the field.
 *
 * ⚠️ It is a refinement of the boundary — the DOCUMENT schema standing in as
 * the request contract accepted an absent `path` via `LineItemCore.path`'s
 * `.default([])` — but no writer can produce one: the manager sends stored
 * lines, and `computeItemPaths` authors `path` on every stored line.
 */
export type FulfillmentItemInputLineType = CustodyRowInputType;

// `quantity_ordered` is the stored line's declaration, optional, so a body
// carrying it survives the parse and reaches `updateFulfillmentItems`' explicit
// refusal. The shape is the receipt's too (`schemas/_custody-input.ts`).
const FulfillmentItemInputLineInner = z.object(CustodyRowInputShape);

export const FulfillmentItemInputLine: z.ZodType<FulfillmentItemInputLineType> =
  FulfillmentItemInputLineInner;

/**
 * The whole `PUT /fulfillments/{uid}/items` body.
 *
 * Lives here rather than in the route for the same reason `UpdateOrderInput`
 * and `UpdateInvoiceInput` do: the request contract is part of the grain's
 * shape, and a body declared beside its handler is invisible to every guard in
 * this package.
 *
 * ⚠️ **`lineItems` is the COMPLETE set of picker-editable lines, and structural
 * items are not in it.** The server preserves stored dividers and reassembles
 * via `computeItemPaths`, so there is no divider arm here and no union — the
 * one place the three grains' item schemas legitimately differ in ARITY rather
 * than in field list.
 */
export interface UpdateFulfillmentItemsInputType {
  /**
   * Required, not `?:` — this is the PARSED shape a handler receives, and
   * `.default([])` guarantees it. `z.ZodType<T>` is checked in one direction
   * only, so `?:` here would compile while telling every consumer to branch on
   * a case no parse can produce (`tests/interface-optionality.test.ts`).
   */
  lineItems: FulfillmentItemInputLineType[];
  version: number;
}

export const UpdateFulfillmentItemsInput: z.ZodType<
  UpdateFulfillmentItemsInputType
> = z.object({
  lineItems: z.array(FulfillmentItemInputLineInner).default([]),
  version: z.number().int().min(0),
});

/**
 * One pair of `PUT /fulfillments/{uid}/destinations`: {@link CustodyPairInputType}
 * and the keys only an order's pair carries.
 */
export interface FulfillmentPairInputType extends CustodyPairInputType {
  customer_collecting?: boolean;
  customer_returning?: boolean | null;
  jurisdiction?: JurisdictionType | null;
}

/** Body of `PUT /fulfillments/{uid}/destinations`: the pairs to correct, never their membership. */
export interface UpdateFulfillmentDestinationsInputType {
  version: number;
  destinations: FulfillmentPairInputType[];
}

/** Zod schema for {@link UpdateFulfillmentDestinationsInputType}. */
export const UpdateFulfillmentDestinationsInput: z.ZodType<UpdateFulfillmentDestinationsInputType> = z.object({
  version: z.int().min(0),
  destinations: z.array(z.object({
    ...CustodyPairInputShape,
    customer_collecting: z.boolean().optional(),
    customer_returning: z.boolean().nullable().optional(),
    jurisdiction: JurisdictionEnum.nullable().optional(),
  })).min(1),
});

/** Union of all item types in the fulfillment order view. */
export type FulfillmentItemType =
  | FulfillmentLineItemType
  | FulfillmentDestinationItemType
  | FulfillmentGroupItemType;

export const FulfillmentItem: z.ZodType<FulfillmentItemType> = z
  // The destination arm FIRST, like the order's: `getTestDoc` builds the first
  // arm, and a fulfillment must LEAD with its destination divider
  // (api-cloudrun#1154), so this order is what lets a minimal fulfillment
  // fixture build with no hand-written override.
  .discriminatedUnion("type", [
    FulfillmentDestinationItemInner,
    FulfillmentLineItemInner,
    FulfillmentGroupItemInner,
  ]);

/**
 * Narrows a fulfillment doc item to a line item (excludes the two dividers).
 *
 * 🔴 **core#90.** This grain was the only one of the three without a guard, so
 * the predicate was hand-written four times across three repos and two of those
 * copies returned `boolean` and therefore narrowed NOTHING — `isLineItemType`
 * tests the `type` STRING, so a caller reaching for it got a truth value and
 * still had to cast to touch `quantity_ordered` or `substituted_for`. The
 * order and invoice grains have had `isLineItem` / `isInvoiceLineItem` all
 * along; this closes the set.
 *
 * ⚠️ **A key-presence test is not a substitute and reverses the question.**
 * `"zero_priced" in item` narrows at compile time and, at runtime, skips exactly
 * the documents that OMIT the key — which is the population any component census
 * is counting. The decision is `ITEM_CONTRACTS[type].kind`, shared with the
 * other two grains, and it is the only thing that should decide it.
 */
export function isFulfillmentLineItem(
  item: FulfillmentItemType,
): item is FulfillmentLineItemType {
  return isLineItemType(item.type);
}

/**
 * Sanitized organization snapshot — uid and CHAIN.
 *
 * ⚠️ This said "uid and name only" until 2026-09-08 and had been wrong since
 * `beta.309` removed the composed `name`: the field is `path`, and the name is
 * composed from it by `composeOrgName`.
 *
 * ⚠️ **It also carries no `crms_id`, unlike `DocumentOrganizationSnapshot` on
 * orders, invoices and quotes.** Plausibly deliberate — this is the client-facing
 * warehouse view, which states no price and no financial flags, and an
 * operator-facing account number is neither — but nobody has written that down,
 * so it reads as an omission. core#94 asks for the ruling.
 */
const FulfillmentOrganization = z.strictObject(OrgSnapshotCore);

/**
 * Sanitized order document for the fulfillment client view.
 * Mirrors the order by uid — one fulfillment doc per order.
 */
export interface Fulfillment {
  uid: string;
  number: number;
  status: FulfillmentOrderStatusType;
  counterparty: {
    uid: string | null;
    path: OrgPathNodeType[];
  };
  destinations: DocDestinationType[];
  items: FulfillmentItemType[];
  subject: string;
  reference: string | null;
  /**
   * The store this fulfillment ships from (`stores/{uid}`): REQUIRED, where the
   * order's `uid_store` is optional-nullable and in practice absent (prod
   * 2026-12-04: 0 of 1,094 orders state one). The fulfillment writer resolves
   * it — the order's store, else the `default: true` store — so a custody page
   * can scope by store on both ladders. The twin of the receipt's
   * `uid_store` (custody ruling 241, D3).
   *
   * `propagate: false`: the order → fulfillment merge must not copy the order's
   * `null` over it. The receipt's is a homonym of the purchase's for the same
   * reason.
   */
  uid_store: string;
  /**
   * The fulfillment's own date: the Chicago day of its order's creation,
   * stamped at the FIRST write and carried after (owner, 2026-12-04). The
   * receipt's `date` is its purchase's `date` on the same terms; an order has
   * no `date` of its own, so its creation day stands in. A calendar date.
   */
  date: string;
  /** The `Timestamp` mirror of {@link date}. */
  date_fs: FirestoreTimestampType;
  /**
   * When this fulfillment is next due — the leg-appropriate start, minimum
   * across destinations. Authored by `buildFulfillment`
   * (`api-cloudrun/src/services/fulfillment.ts`) from
   * `orderNew.bookings_breakdown`/`.destinations` via
   * `deriveNextEventDate` (`@cfs/core/utils/orders`). `null` on a
   * `complete`/`canceled` order.
   */
  due_at: string | null;
  /** The `Timestamp` mirror of {@link due_at} — see `serverSortVia` below. */
  due_at_fs: FirestoreTimestampType | null;
  query_by_items: string[];
  query_by_contacts: string[];
  /**
   * Every `destinations/{uid}` an endpoint of this document names, once each:
   * the index a destination merge finds it by. `deriveEndpointMirrors` writes it
   * with `query_by_contacts`, from this document's own pairs, and the schema
   * refuses a stale one.
   */
  query_by_destinations: string[];
  query_by_dates: string[];
  /**
   * The order's initiating contact, copied UNCONDITIONALLY by the custody
   * writer: it decides Own access, so a fulfillment never overrides it. See
   * `Order.initiated_by`.
   */
  initiated_by: InitiatorRefType | null;
  /**
   * Optimistic-concurrency token. Bumped on every write — projection writes
   * (createOrder, updateOrder, opportunity webhook) and picker writes (PUT
   * /fulfillments/{uid}/items). Picker PUT body carries this value; server
   * 409s on mismatch. Mirrors `Order.version`.
   */
  version: number;
  /**
   * Who created this fulfillment — the actor of the order write that projected
   * it (`createOrder`), since the two are one transaction.
   *
   * Required-nullable since api-cloudrun#1112 phase B, after a one-shot
   * backfill (since deleted) gave all 1,046 stored fulfillments the key in both
   * projects. `null` means "not known" — a fulfillment whose order
   * carried no `created_by` either (1,017 of them at the backfill).
   */
  created_by: ActorRefType | null;
  /**
   * Who last wrote this fulfillment — a picker on the fulfillment routes, or the
   * actor of the ORDER edit whose projection wrote it.
   *
   * ⭐ **The projection is stamped with the order edit's actor, never a bot.**
   * That is what lets the activity feed treat it as one action with no extra
   * read: the order and fulfillment writes share a commit, so they share a
   * `correlation`, and manager's `groupActivityByAction` folds rows on
   * `(actor.uid, correlation)`. A bot actor here would split one operator edit
   * into two actions.
   *
   * `null` on a fulfillment no attributed write has touched since the
   * backfill.
   */
  updated_by: ActorRefType | null;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

export const FulfillmentSchema: z.ZodType<Fulfillment> = z.strictObject({
  uid: FirestoreId,
  number: z.int().meta({
    column: true,
    label: "#",
    linkTo: "fulfillmentDetail",
  }),
  status: FulfillmentOrderStatus.meta({ column: true, label: "Status" }),
  counterparty: FulfillmentOrganization.meta({ label: "Organization" }),
  // Same exchange invariant as the order's array — one statement, in `order.ts`.
  // ⚠️ **The INVOICE array deliberately does not carry it**: an invoice is
  // scoped to what it bills, so it can legitimately hold an exchange pair whose
  // parent leg another invoice carries, and the refusal would be a write
  // failure on a correct document.
  destinations: z.array(DocDestination).min(1).superRefine(checkExchangePairs),
  // `.min(1)` + `checkLeadingDivider("fulfillment")` — the order's rule, because a
  // fulfillment is built from its order's rows (api-cloudrun#1154).
  items: z.array(FulfillmentItem).min(1).meta({ label: "Item" })
    .superRefine(checkZeroPricedComponents),
  // `mask` — see the note on `subject` in `order.ts`; same field, same ruling.
  // Bare `z.string()`, identical to the other two grains as of core#97
  // increment 3 — the interface for `OrderDocument.subject` carries the census
  // and the reason the `.default("")` was a widening rather than a guarantee.
  // 1,020 of 1,020 stored fulfillments carry the key in prod and dev, and the
  // projection writes `orderNew.subject ?? ""` explicitly.
  subject: z.string().meta({
    pii: "mask",
    column: true,
    label: "Subject",
    linkTo: "fulfillmentDetail",
  }),
  // Bare `.nullable()` — the dropped `.default(null)` is core#95 batch 10.
  // 1,022 of 1,022 in both projects already carry the key
  // (`buildFulfillment` writes `reference: orderNew.reference ?? null`).
  reference: z.string().max(255).nullable().meta({
    column: true,
    label: "Reference",
    linkTo: "fulfillmentDetail",
  }),
  // Custody ruling 241 (D3); see the interface. Required from the W2 cutover,
  // which fills every stored fulfillment.
  uid_store: FirestoreId.meta({ column: true, label: "Store", propagate: false }),
  date: chicagoStartOfDay().meta({ serverSortVia: "date_fs", column: true, label: "Date" }),
  // Never a column — the `_fs` mirror of `date`.
  date_fs: FirestoreTimestamp,
  due_at: chicagoInstant().meta({ column: true, label: "Due", serverSortVia: "due_at_fs" })
    .nullable().default(null),
  // Never a column — an `_fs` mirror is `due_at` under the Timestamp encoding,
  // not a second fact (`core/CLAUDE.md` § *Display columns*).
  due_at_fs: FirestoreTimestamp.nullable().default(null),
  query_by_items: z.array(z.string()),
  query_by_contacts: z.array(z.string()).meta({ derived: true }),
  query_by_destinations: z.array(FirestoreId).meta({ derived: true }),
  query_by_dates: z.array(z.string()),
  version: z.int().min(0).default(0),
  // `propagate: false` — the order carries both keys too, and they are
  // HOMONYMS: the order's actor authored the quote, this one the fulfillment.
  // Copied from the order unconditionally — see the interface. The order's
  // declaration carries the `propagate: false` tag for the merge.
  initiated_by: InitiatorRef.nullable().meta({ column: true, label: "Initiated By" }),
  created_by: ActorRef.nullable().meta({ column: true, label: "Created By", propagate: false }),
  updated_by: ActorRef.nullable().meta({ column: true, label: "Updated By", propagate: false }),
  ...TimestampFields,
}).superRefine(checkStoredEndpoints).superRefine(checkDestinationJoin).superRefine(checkExchangedFor)
  .superRefine(checkLeadingDivider("fulfillment")).superRefine(checkEndpointMirrors).meta({
  title: "Fulfillment",
  collection: "fulfillments",
  displayDefaults: {
    columns: ["number", "counterparty.path", "subject", "status", "due_at"],
    filters: { status: [] },
    sort: { column: "number", direction: "desc" },
  },
}) as z.ZodType<Fulfillment>;
