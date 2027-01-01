/**
 * Order schemas — Firestore collection: orders
 */
import { z } from "zod";
import { checkEndpointMirrors } from "./_endpoint-mirrors.ts";
import { FirestoreId, isProductShapedUid, ItemUid, ThreadId, XeroId } from "./_uid.ts";
import { chicagoInstant, toChicagoYmd as toChicagoYmdForSchema } from "./_datetime.ts";
import { DestinationDividerArm, GroupDividerArm } from "./_dividers.ts";
import { type COACodeType, ReceivableAccountCode } from "./chart-of-accounts.ts";
import { LineItemCore, LedgerPostingCore, ReceivableLedgerAccount, LineTaxCore } from "./_items.ts";
import { UnitSet } from "./unit.ts";
import { type BookingBreakdown, breakdownObjectSchema } from "./_breakdown.ts";
import type { BookingStatusType } from "./booking.ts";
import { CUSTODY_LADDERS, INITIATOR_CREATE_STATUSES, type InitiatorCreateStatus, type InitiatorStatus } from "./custody-ladders.ts";
import {
  Address,
  AddressInput,
  DocumentOrganizationSnapshot,
  type DocumentOrganizationSnapshotType,
  type AddressType,
  checkItemContract,
  checkZeroPricedAmount,
  checkZeroPricedComponents,
  checkZeroQuantityComponents,
  checkItemPriceFormula,
  checkLinePrice,
  checkLinePriceInput,
  DOC_LINE_ITEM_TYPES,
  type DocLineItemTypeType,
  FirestoreTimestamp,
  type FirestoreTimestampType,
  InclusionTypeEnum,
  type InclusionTypeType,
  JurisdictionEnum,
  type JurisdictionType,
  type NameParts,
  NamePartsFields,
  NamePartsFieldsInput,
  type NamePartsInput,
  Phone,
  PhoneListInput,
  RATE_UNIT_META,
  RateTypeEnum,
  type RateType,
  StockMethodEnum,
  type StockMethodType,
  type ExchangedForEntryType,
  ExchangedForList,
  OOS_REASONS,
  type OOSReasonType,
  type InvoiceStatusType,
  InvoiceStatusEnum,
  type CreditNoteStatusType,
  CreditNoteStatusEnum,
  NameField,
  TimestampFields,
  ActorRef,
  InitiatorRef,
  InitiatorRefInput,
  type InitiatorRefType,
  type ActorRefType,
  isFulfillableItemType,
  isLineItemType,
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
import { checkFormulaLineMoney, StatedCore } from "./_line-money.ts";

export const ORDER_STATUSES = [
  "draft", "quoted", "committed", "active", "complete", "canceled",
] as const;
export type OrderStatusType = typeof ORDER_STATUSES[number];
const OrderStatus: z.ZodType<OrderStatusType> = z.enum(ORDER_STATUSES);

/*
 * Which of these an operator writes, which a create may carry and which moves
 * are legal are one rule for both sides since the W2 cutover (ruling 228):
 * `INITIATOR_USER_STATUSES`, `INITIATOR_CREATE_STATUSES`,
 * `INITIATOR_COMPUTED_STATUSES`, `initiatorStatusTransitions` and
 * `isValidInitiatorStatusTransition` (`schemas/custody-ladders.ts`). The order
 * statuses ARE the initiator statuses, both ways (the guard below).
 */
type _Both<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _orderIsInitiator: _Both<OrderStatusType, InitiatorStatus> = true;
void _orderIsInitiator;

// ── Status traits ───────────────────────────────────────────────────

/**
 * Everything the system decides from an order's status, as ONE row per status
 * (stock campaign P1). Every status subset below is DERIVED from this table;
 * about a dozen hand-written `["complete", "canceled"]`-style lists across the
 * api, the manager and scripts had drifted (a "frozen" order meant two
 * different sets in two audits; a card-bearing order meant two in two writers).
 *
 * - `authored` — an operator sets it (`INITIATOR_USER_STATUSES`); otherwise it
 *   is read off the bookings (`INITIATOR_COMPUTED_STATUSES`).
 * - `allocates` — bookings claim specific shelf units (the allocator runs).
 * - `frozen` — the order is finished business: its stored days and taxes stand,
 *   and no tax or rate change reprices it ({@link REPRICEABLE_ORDER_STATUSES}).
 *   Not an edit lock: what an edit may change is `INITIATOR_FIELD_FREEZE`'s answer.
 * - `billable` — a Xero quote is live for it.
 * - `planBucket` — where a booking's unstarted units sit; `null` books nothing.
 * - `asBookingStatus` — the status a fresh booking takes; `null` writes none.
 * - `cardBearing` — the order has live event cards.
 * - `booksNothing` — the projection keeps no plan for it (custody stays).
 */
export interface OrderStatusTraits {
  authored: boolean;
  allocates: boolean;
  frozen: boolean;
  billable: boolean;
  planBucket: "quoted" | "committed" | null;
  asBookingStatus: BookingStatusType | null;
  cardBearing: boolean;
  booksNothing: boolean;
}

/**
 * The traits {@link CUSTODY_LADDERS} already states for every initiator
 * (`outbound.initiator_statuses`), which this table READS rather than restates.
 */
type LadderOrderStatusTrait = "authored" | "planBucket" | "asBookingStatus" | "booksNothing";

/** One status's row: the ladder's four traits, then the order's own. */
function orderStatusRow(
  status: OrderStatusType,
  own: Omit<OrderStatusTraits, LadderOrderStatusTrait>,
): OrderStatusTraits {
  const ladder = CUSTODY_LADDERS.outbound.initiator_statuses[status];
  return {
    authored: ladder.authored,
    allocates: own.allocates,
    frozen: own.frozen,
    billable: own.billable,
    planBucket: ladder.plan_stage,
    asBookingStatus: ladder.booking_status,
    cardBearing: own.cardBearing,
    booksNothing: ladder.creates === null,
  };
}

/**
 * The table. `Record<OrderStatusType, …>`, so a new status is a compile error
 * here rather than a silent fall-through in a dozen sets.
 *
 * `authored`, `planBucket`, `asBookingStatus` and `booksNothing` are DERIVED
 * from `CUSTODY_LADDERS.outbound.initiator_statuses` (`orderStatusRow`): the
 * ladder is their one author, shared with the purchase, so only the order's
 * own four traits are written here.
 *
 * ⚠️ **`complete`'s plan bucket is `committed`** (decision 2): a complete order
 * reopened by a raise books the raise as committed work, and the order re-derives
 * `active`. Its stored custody is kept, never re-projected.
 */
export const ORDER_STATUS_TRAITS: Readonly<Record<OrderStatusType, OrderStatusTraits>> = {
  draft: orderStatusRow("draft", { allocates: false, frozen: false, billable: false, cardBearing: false }),
  quoted: orderStatusRow("quoted", { allocates: false, frozen: false, billable: true, cardBearing: true }),
  committed: orderStatusRow("committed", { allocates: false, frozen: false, billable: true, cardBearing: true }),
  active: orderStatusRow("active", { allocates: true, frozen: false, billable: true, cardBearing: true }),
  complete: orderStatusRow("complete", { allocates: false, frozen: true, billable: true, cardBearing: true }),
  canceled: orderStatusRow("canceled", { allocates: false, frozen: true, billable: false, cardBearing: false }),
};

/** The statuses whose `trait` is true, in {@link ORDER_STATUSES} order. */
function statusesWhere(trait: keyof OrderStatusTraits): OrderStatusType[] {
  return ORDER_STATUSES.filter((s) => ORDER_STATUS_TRAITS[s][trait] === true);
}

/** Does a booking at this order status claim specific shelf units? (`allocates`) */
export const ORDER_STATUS_ALLOCATES_STOCK: Readonly<Record<OrderStatusType, boolean>> = Object.freeze({
  draft: ORDER_STATUS_TRAITS.draft.allocates,
  quoted: ORDER_STATUS_TRAITS.quoted.allocates,
  committed: ORDER_STATUS_TRAITS.committed.allocates,
  active: ORDER_STATUS_TRAITS.active.allocates,
  complete: ORDER_STATUS_TRAITS.complete.allocates,
  canceled: ORDER_STATUS_TRAITS.canceled.allocates,
});

/**
 * An order's status as a fresh booking's status (`asBookingStatus`). `canceled`
 * maps to `null`: a booking has no canceled status, and a writer `continue`s.
 */
export const ORDER_STATUS_AS_BOOKING_STATUS: Readonly<Record<OrderStatusType, BookingStatusType | null>> = Object
  .freeze({
    draft: ORDER_STATUS_TRAITS.draft.asBookingStatus,
    quoted: ORDER_STATUS_TRAITS.quoted.asBookingStatus,
    committed: ORDER_STATUS_TRAITS.committed.asBookingStatus,
    active: ORDER_STATUS_TRAITS.active.asBookingStatus,
    complete: ORDER_STATUS_TRAITS.complete.asBookingStatus,
    canceled: ORDER_STATUS_TRAITS.canceled.asBookingStatus,
  });

/** Finished business, `{complete, canceled}` (`frozen`): stored days and taxes stand. */
export const TERMINAL_ORDER_STATUSES: readonly OrderStatusType[] = statusesWhere("frozen");

/**
 * A tax or rate change may reprice these: every status but finished business
 * ({@link TERMINAL_ORDER_STATUSES}), so `{draft, quoted, committed, active}`.
 *
 * The complement, not a trait of its own: whether a status keeps its stored days
 * (`INITIATOR_FIELD_FREEZE.line_days`) and whether a rate change may move its
 * money are one question. As two columns they disagreed on `active`, which was
 * neither repriceable nor frozen until 2026-12-11 (owner).
 */
export const REPRICEABLE_ORDER_STATUSES: readonly OrderStatusType[] = ORDER_STATUSES.filter((s) => !ORDER_STATUS_TRAITS[s].frozen);

/** These carry live event cards (`cardBearing`): `{quoted, committed, active, complete}`. */
export const CARD_BEARING_ORDER_STATUSES: readonly OrderStatusType[] = statusesWhere("cardBearing");

/** A Xero quote is live for these (`billable`): `{quoted, committed, active, complete}`. */
export const BILLABLE_ORDER_STATUSES: readonly OrderStatusType[] = statusesWhere("billable");

/** The projection keeps no plan for these (`booksNothing`): `{draft, canceled}`. */
export const BOOKS_NOTHING_ORDER_STATUSES: readonly OrderStatusType[] = statusesWhere("booksNothing");

// Item type constants imported from common.ts:
// DOC_LINE_ITEM_TYPES / DocLineItemTypeType — the billable types, the line arm of
// both the input union (`OrderItem`) and the stored one (`OrderDocItem`). The
// divider types are literals on their own arms rather than members of a
// combined enum, which is what discriminates the unions.

const INCLUSION_TYPES_NULLABLE = ["default", "mandatory", "optional"] as const;

/**
 * One charge window as a client states it: a start and an end instant — the
 * same shape as the stored {@link ChargeWindow}.
 */
export interface ChargeWindowInputType {
  start: string;
  end: string;
}

/** Zod schema for {@link ChargeWindowInputType}. */
export const ChargeWindowInput: z.ZodType<ChargeWindowInputType> = z.object({
  start: chicagoInstant(),
  end: chicagoInstant(),
});

/**
 * One stored charge window: a start and an end instant, and nothing else.
 *
 * A pair holds one or more of these (`OrderDocDates.charge_windows`). A hotspot
 * out for three months and switched on three times is one pair with three
 * windows: splitting it into three pairs would invent deliveries and free up the
 * stock between windows.
 *
 * - 🔴 **No day count** (purchases-as-documents Phase 2 ruling 8). A window
 *   used to store the business days it charged, but a pair's lines may be on
 *   different price formulas, so no one count per window is every line's. Each
 *   priced line freezes its OWN tier counts (`price.counts`), metered from these
 *   windows by its formula when the line is priced.
 * - **No `_fs` twins and no `uid`.** The array is one value to the shared-field
 *   merge (`shared: "value"` on the field).
 */
export interface ChargeWindowType {
  start: string;
  end: string;
}

/** Zod schema for {@link ChargeWindowType}. */
export const ChargeWindow: z.ZodType<ChargeWindowType> = z.strictObject({
  start: chicagoInstant(),
  end: chicagoInstant(),
});

/** A window's Chicago calendar date, as `YYYY-MM-DD`. */
const windowYmd = (instant: string): string => toChicagoYmdForSchema(instant);

/**
 * The windows are in order and do not overlap, compared by CALENDAR DAY: each
 * window starts on a later Chicago date than the one before it ends.
 *
 * Two checks need holidays and so live in the API instead: an adjacent pair of
 * windows with no business day between them, and a window whose end is too far
 * before its start to count.
 */
function checkChargeWindowsOrdered(
  windows: readonly { start: string; end: string }[],
  ctx: z.RefinementCtx,
): void {
  for (let i = 1; i < windows.length; i++) {
    if (windowYmd(windows[i].start) <= windowYmd(windows[i - 1].end)) {
      ctx.addIssue({
        code: "custom",
        path: [i, "start"],
        message: `Charge window ${i + 1} must start on a later day than window ${i} ends`,
      });
    }
  }
}

/**
 * Order dates as a client states them.
 *
 * Possession (delivery and collection) and the charge windows are separate:
 * possession drives bookings and availability, and the windows decide what is
 * billed.
 *
 * 🔴 **`charge_windows` is required and the legacy charge fields are gone**
 * (charge-windows campaign, decision 9). This schema is a `z.object`, so a
 * client that still sends the old keys has them stripped. A client that sends no
 * windows is refused, so the manager must ship before the API.
 */
export interface OrderDatesType {
  delivery_start: string | null;
  delivery_end: string | null;
  collection_start: string | null;
  collection_end: string | null;
  /**
   * `null` = this pair bills no days — see {@link OrderDocDatesType.charge_windows}.
   */
  charge_windows: ChargeWindowInputType[] | null;
}

/** Zod schema for order dates. */
export const OrderDates: z.ZodType<OrderDatesType> = z.object({
  delivery_start: chicagoInstant().nullable(),
  delivery_end: chicagoInstant().nullable(),
  collection_start: chicagoInstant().nullable(),
  collection_end: chicagoInstant().nullable(),
  charge_windows: z.array(ChargeWindowInput).min(1).superRefine(checkChargeWindowsOrdered).nullable(),
});

/**
 * Order dates with Firestore timestamp companions — the persisted, per-destination
 * date set. Each destination on an order/fulfillment/invoice owns one of these;
 * there is no order-level rollup (derive on demand via deriveOrderDateEnvelope).
 */
export interface OrderDocDatesType {
  delivery_start: string | null;
  delivery_start_fs: FirestoreTimestampType | null;
  delivery_end: string | null;
  delivery_end_fs: FirestoreTimestampType | null;
  collection_start: string | null;
  collection_start_fs: FirestoreTimestampType | null;
  collection_end: string | null;
  collection_end_fs: FirestoreTimestampType | null;
  days_active: number | null;
  /**
   * The pair's charge windows, in order — or `null`, meaning **this pair bills
   * no days**.
   *
   * 🔴 **`null` exactly when the document has no line that bills days**
   * (api-cloudrun#1154, owner 2026-09-28). A window meters only a `rental` on a
   * time-basis formula (`metersWindows`, `@cfs/core/utils/price-document`); on a
   * sale, replacement or service document it billed nothing and only fed quote
   * expiry and a charge-period row the operator could not act on. Keyed on the
   * same predicate as the collection leg ({@link hasCollectionLine}),
   * document-wide.
   *
   * ⚠️ **Never `[]`.** A present array still means at least one window
   * (`.min(1)`); `[]` is the manager's client-side "not authored yet" seed and
   * never reaches storage.
   */
  charge_windows: ChargeWindowType[] | null;
}

/**
 * Zod schema for order dates with Firestore timestamp companions.
 *
 * 🔴 **The twelve BOUNDARY fields carry no `.default(null)`, deliberately.** A
 * default is inert on the CFS write path — `validateBeforeWrite` discards
 * `result.data` and writes the raw document — so its only live effect was to let
 * a payload OMIT a key and still parse, which is how a non-optional field ends
 * up absent in Firestore. Without one, an omitted boundary is a refused write.
 * Same reasoning that dropped `Invoice.destinations`' `.default([])`, and the
 * same house rule: prefer making a defect class unrepresentable over policing
 * it.
 *
 * Verified before removing, because a stored document missing a key is
 * invisible until its next WRITE (reads cast via `docData<T>`, they do not
 * parse) and would then be refused in front of an operator: **0 absent
 * boundary keys across all 1,020 orders, 1,009 invoice destinations and 1,020
 * fulfillments, in BOTH projects** (census 2026-09-09). The one constructor is
 * `canonicalizeDestinationDates` (`api-cloudrun/src/services/orders.ts`), which
 * builds all fourteen explicitly; every other path copies the whole map.
 *
 * 🔴 **The census BLOCKED on the two derived fields, and what it found was not
 * two missing keys.** `days_active` / `days_charged` were absent on 20 invoice
 * pairs — the 2025-12-02 CRMS import — and the absence was a SYMPTOM: all six
 * boundary instants on those pairs held one value, `2026-01-24T15:37:56.xxx`, a
 * migration's own clock written into delivery, collection and charge alike,
 * while the real 2023 windows sat on the source orders. There was no duration
 * because there was no window. Repaired 2026-09-09 with owner approval by
 * projecting each order's whole `dates` map
 * (`api-cloudrun/scripts/backfill-invoice-destination-windows.ts` — since
 * DELETED as an applied one-shot, with the charge-windows campaign in
 * api-cloudrun `f6da4a20`, which also removed the `days_charged` key it
 * repaired), prod then dev-by-mirror, both verified at 0 by two independent
 * instruments.
 *
 * ⭐ **The instrument that caught it was an anti-vacuity arm, not the census.**
 * The first repair drafted here projected only the two durations and asserted
 * the windows already agreed before doing so. They did not — on all twelve
 * boundaries, on all 20 — so it wrote nothing. Without that arm it would have
 * grafted each order's real duration onto a fabricated window and the census
 * would have gone green.
 */
export const OrderDocDates: z.ZodType<OrderDocDatesType> = z.strictObject({
  delivery_start: chicagoInstant().nullable().meta({ propagate: true }),
  delivery_start_fs: FirestoreTimestamp.nullable().meta({ derived: true }),
  delivery_end: chicagoInstant().nullable().meta({ propagate: true }),
  delivery_end_fs: FirestoreTimestamp.nullable().meta({ derived: true }),
  collection_start: chicagoInstant().nullable().meta({ propagate: true }),
  collection_start_fs: FirestoreTimestamp.nullable().meta({ derived: true }),
  collection_end: chicagoInstant().nullable().meta({ propagate: true }),
  collection_end_fs: FirestoreTimestamp.nullable().meta({ derived: true }),
  days_active: z.int().nullable().meta({ derived: true }),
  charge_windows: z.array(ChargeWindow).min(1).superRefine(checkChargeWindowsOrdered).nullable()
    .meta({ shared: "value" }),
});

/**
 * Contact reference embedded in a destination endpoint.
 * When present (not null), uid and first_name are required. `name` is the
 * server-derived display string (see `deriveName` in common.ts) — populated
 * by api-cloudrun on every write so consumers don't re-derive client-side.
 */
export interface DestinationContactType extends NamePartsInput {
  uid: string;
  name: string;
  phones?: string[];
}

/** Zod schema for destination contact reference. */
export const DestinationContact: z.ZodType<DestinationContactType> = z.object({
  uid: FirestoreId,
  ...NamePartsFieldsInput,
  name: NameField,
  phones: PhoneListInput.optional(),
});

/**
 * Contact reference in a destination endpoint (document schema — uid & first_name required).
 *
 * ⚠️ **`phones` is REQUIRED here and `.optional()` on {@link DestinationContact},
 * and that asymmetry is deliberate** (core#95 batch 4). It carried
 * `.default([])`, which is inert on a stored schema — `validateBeforeWrite`
 * discards `result.data` and writes the raw document — so its only effect was
 * to let a writer omit the key.
 *
 * The input stays lenient because a client that names a contact need not know
 * its phone numbers; api-cloudrun's `buildDestinationPair` supplies the empty
 * list, which is what makes this requirement reachable. Tightening the input
 * instead would 400 a payload that is semantically fine.
 *
 * Measured 2026-09-10 before the tightening: **0 of 4,560 prod and 0 of 4,571
 * dev documents** fail it across the six embedding collections. ⚠️ The
 * denominator is thin on the destination positions — 18 prod / 22 dev non-null
 * contact objects, and `invoices.destinations[].delivery.contact` has **none in
 * either project** — so this rests on the WRITER audit, not on the corpus.
 */
export interface DocDestinationContactType extends NameParts {
  uid: string;
  name: string;
  phones: string[];
}

/** Zod schema for destination contact reference (document version). */
export const DocDestinationContact: z.ZodType<DocDestinationContactType> = z.strictObject({
  uid: FirestoreId,
  ...NamePartsFields,
  name: NameField,
  phones: z.array(Phone),
});

/**
 * A single destination endpoint (delivery or collection).
 */
export interface DestinationEndpointType {
  uid?: string | null;
  address?: AddressType | null;
  instructions?: string | null;
  contact?: DestinationContactType | null;
}

/** Zod schema for a destination endpoint. An input node, so its address strips too. */
export const DestinationEndpoint: z.ZodType<DestinationEndpointType> = z.object({
  uid: FirestoreId.nullable().optional(),
  address: AddressInput.optional(),
  // Free-text operator notes ("key under the mat", "ask for John") routinely
  // carry PII — tagged so the fixture sanitizer + logger masks them.
  instructions: z.string().meta({ pii: "mask" }).nullable().optional(),
  contact: DestinationContact.nullable().optional(),
});

/**
 * Destination endpoint in the full document (uid is nullable, contact uses doc version).
 */
export interface DocDestinationEndpointType {
  uid: string | null;
  address: AddressType | null;
  instructions: string | null;
  contact: DocDestinationContactType | null;
}

/** Zod schema for a destination endpoint (document version). */
export const DocDestinationEndpoint: z.ZodType<DocDestinationEndpointType> = z.strictObject({
  uid: FirestoreId.nullable(),
  address: Address,
  instructions: z.string().meta({ pii: "mask", column: true, label: "Instructions" }).nullable(),
  // The whole contact is one column — a joined name with a popover, not four
  // columns of name parts. That is why an object node has to be annotatable.
  contact: DocDestinationContact.nullable().meta({ column: true, label: "Contact" }),
});

/**
 * {@link DocDestinationEndpoint} for an INPUT: the whole stored endpoint, with
 * unknown keys stripped at every level (§ *Document vs input schemas*).
 */
export const DocDestinationEndpointInput: z.ZodType<DocDestinationEndpointType> = z.object({
  uid: FirestoreId.nullable(),
  address: AddressInput,
  instructions: z.string().meta({ pii: "mask" }).nullable(),
  contact: z.object({ uid: FirestoreId, ...NamePartsFields, name: NameField, phones: PhoneListInput }).nullable(),
});

/** What happens to the unit an exchange line is going out against. */
export const EXCHANGE_DISPOSITIONS = ["same_trip", "send_now"] as const;
/**
 * `same_trip` — the units taken back come back on the exchange's own trip.
 * `send_now` — the exchange line goes out now and the units come back at the
 * normal return (or, for a `lost` entry, never). A fact about the TRIP; why each
 * unit comes back is the `exchanged_for` entry's `reason`.
 *
 * `same_trip` was stored as `exchange` until api-cloudrun#1147 renamed it
 * (backfilled 2026-10-01; prod and dev held no exchange pair).
 */
export type ExchangeDispositionType = typeof EXCHANGE_DISPOSITIONS[number];
/** Zod schema for {@link ExchangeDispositionType}. */
export const ExchangeDispositionEnum: z.ZodType<ExchangeDispositionType> = z.enum(EXCHANGE_DISPOSITIONS);

/**
 * A mid-rental exchange, stated ON the destination pair that carries it.
 *
 * 🔴 **An exchange IS a destination pair — an exchange LEG — not a structure of
 * its own.** The exchange line's unit goes out on its own trip, so it needs its own
 * dates, its own booking, its own card and its own section of items; a
 * destination pair is all four already. Making it a pair is what puts an exchange
 * through the three-way merge (`utils/shared-fields.ts`) and the diff
 * (`utils/documentDiff.ts`) unchanged: an exchange made on the order propagates to
 * the fulfillment and the invoice unless overridden, and an exchange made on the
 * fulfillment shows as a diff against both.
 *
 * ⚠️ **The parent's collection endpoint and dates are COPIED, not referenced.**
 * The units go back on the parent leg's return trip, which is why an exchange
 * pair gets no `:end` card (`utils/cards.ts`) and why its collection half must
 * agree with its parent's.
 */
export interface DestinationExchangeType {
  /**
   * The pair this one exchanges units on — another pair of the SAME document,
   * and never itself an exchange pair. Chaining is FLAT (api-cloudrun#1116, owner
   * 2026-09-26): a replacement that is itself exchanged later gets a new pair on
   * the SAME parent, whose `exchanged_for` names the earlier exchange's row
   * ({@link checkExchangedFor}) — never a pair naming an exchange pair.
   */
  uid_pair: string;
  disposition: ExchangeDispositionType;
}

const DestinationExchangeObject = z.strictObject({
  // The parent pair's uid — a destination divider uid, `z.uuid()` exactly as
  // `DestinationPairCore.uid` is.
  uid_pair: z.uuid().meta({ propagate: true }),
  disposition: ExchangeDispositionEnum.meta({ propagate: true }),
});

/** Zod schema for {@link DestinationExchangeType}. */
export const DestinationExchange: z.ZodType<DestinationExchangeType> = DestinationExchangeObject;

/** {@link DestinationExchange} for an INPUT schema: unknown keys strip, the leaves are the same instances. */
const DestinationExchangeInput: z.ZodType<DestinationExchangeType> = DestinationExchangeObject.strip();

/**
 * Every exchange pair names a parent pair of the same document, and that parent
 * is not itself an exchange. Shared by the order and fulfillment destination
 * arrays — one statement, so the two grains cannot disagree about what an
 * exchange is. ⚠️ **The INVOICE array deliberately does not carry it** (see the note at
 * `FulfillmentSchema.destinations`): an invoice is scoped to what it bills, so it
 * can hold an exchange pair whose parent leg another invoice carries.
 *
 * ⚠️ **It reads the array, so it is attached at `z.array(...)` rather than to a
 * pair** — a pair alone cannot see its siblings.
 */
export function checkExchangePairs(
  pairs: ReadonlyArray<{ uid: string; exchange?: DestinationExchangeType | null }>,
  ctx: z.RefinementCtx,
): void {
  const byUid = new Map(pairs.map((p) => [p.uid, p]));
  pairs.forEach((pair, i) => {
    const exchange = pair.exchange;
    if (!exchange) return;
    const parent = byUid.get(exchange.uid_pair);
    if (!parent) {
      ctx.addIssue({
        code: "custom",
        path: [i, "exchange", "uid_pair"],
        message: `exchange.uid_pair ${exchange.uid_pair} names no destination pair on this document`,
      });
      return;
    }
    if (parent.uid === pair.uid) {
      ctx.addIssue({
        code: "custom",
        path: [i, "exchange", "uid_pair"],
        message: "an exchange pair cannot name itself as its parent",
      });
      return;
    }
    if (parent.exchange) {
      ctx.addIssue({
        code: "custom",
        path: [i, "exchange", "uid_pair"],
        message: `exchange.uid_pair ${exchange.uid_pair} names another exchange pair — an exchange is against an ordinary leg`,
      });
    }
  });
}

/**
 * A STORED order, fulfillment or invoice that has moved FORWARD past `draft`
 * names a real place on every leg: each endpoint carries a `uid` and an
 * `address`. A canceled order or fulfillment and a void invoice are exempt with
 * the draft — they send goods nowhere ({@link UNPLACED_STATUSES} says why each
 * is safe: a canceled order re-asks at reopen, a void invoice is terminal).
 *
 * 🔴 **Stored, not input, and not on a draft** (owner, 2026-09-22 —
 * fulfillment-surface Phase 4 item 2). `DocDestinationEndpoint.address` stays
 * nullable because the manager saves on every change, and a "Deliver To" leg
 * legitimately has no address until the operator picks one; refusing that would
 * 400 every keystroke on a half-built draft. What the refinement refuses is a
 * document that has moved PAST draft still missing one — the state that put
 * 15 endpoints in each corpus, all of them in-store legs whose endpoint had never
 * been pointed at the store (api-cloudrun `substituteStoreEndpoints` now does
 * that on every order write).
 *
 * The corpus was backfilled to 0 before this shipped (api-cloudrun's
 * repair-null-endpoint-addresses script, verified by its
 * scan-null-endpoint-addresses census), because under
 * `z.strictObject` every write re-parses the whole stored document: a stored
 * violator would have been unwritable the moment the API pinned this.
 *
 * ⚠️ **A `null` collection leg is not an unplaced one.** It is the answer
 * *"this document collects nothing"*, legal whenever the document's items hold
 * no line that comes back — see {@link unplacedEndpoints}, which reads `items`
 * for exactly that.
 *
 * ⚠️ **A document-level refinement, so a single-field PATCH does not see it.**
 * `assertValidPatch` validates each key alone; a writer patching `destinations`
 * on a non-draft document is checked only when it supplies the merged document.
 */
export function checkStoredEndpoints(
  doc: {
    status: string;
    destinations: ReadonlyArray<PlaceablePair>;
    items: ReadonlyArray<unknown>;
  },
  ctx: z.RefinementCtx,
): void {
  for (const gap of unplacedEndpoints(doc.status, doc.destinations, doc.items)) {
    ctx.addIssue(
      gap.field === "endpoint"
        ? {
          code: "custom",
          path: ["destinations", gap.index, gap.side],
          message: `a ${doc.status} document with a rental line needs a collection leg on every pair — ` +
            `only a document with nothing to collect may leave it null`,
        }
        : {
          code: "custom",
          path: ["destinations", gap.index, gap.side, gap.field],
          message: `a ${doc.status} document's ${gap.side} endpoint needs a ${gap.field} — ` +
            `only a draft, canceled or void document may leave a leg unplaced`,
        },
    );
  }
}

/**
 * An `exchanged_for` entry is a claim about two rows of THIS document, so only the
 * document can check it:
 *
 * 1. the row carrying it sits under a pair marked `exchange` — an exchange
 *    line, not an ordinary one;
 * 2. every path it names is on that pair's PARENT leg, or on ANOTHER exchange leg
 *    of the same parent (`path[0]`) — the units taken back are ones the family of
 *    legs sent out. The second arm is FLAT chaining (api-cloudrun#1116, owner
 *    2026-09-26): a replacement that breaks or gets dirty in turn is taken back
 *    by a new exchange on the ORIGINAL leg naming the earlier exchange's row, so
 *    `exchange.uid_pair` is never an exchange pair and `:end` stays one level deep;
 * 3. a `lost` entry sits on a `send_now` leg — a lost unit cannot come back on
 *    the exchange's own trip.
 *
 * ⚠️ **(2) is what stops the field from becoming a free-form pointer.** Without
 * it an exchange could name a row on an unrelated leg, and the checkout rider would
 * move units on a trip that never carried them.
 *
 * 🔴 **It deliberately does NOT require the named row to EXIST** (api-cloudrun#1114,
 * owner 2026-09-22). The order, the fulfillment and the invoice legitimately
 * differ, and a difference is surfaced for an operator to realign — never
 * resolved by a write. A pointer at a row this document no longer carries is
 * such a difference: sales removes the damaged line from the order while the
 * unit is still out on set; the warehouse substitutes it away on the
 * fulfillment. Requiring existence forced every writer to choose between
 * REFUSING the edit and DROPPING the pointer, and both decide the operator's
 * question for them. A dangling entry marks nothing — the rider finds no booking
 * — and the manager surfaces it.
 *
 * Shared by the order and fulfillment documents, attached exactly as
 * {@link checkStoredEndpoints} is. Lives HERE rather than in `fulfillment.ts`
 * because `fulfillment.ts` already imports this module; the reverse import would
 * be a cycle.
 */
export function checkExchangedFor(
  doc: {
    destinations: ReadonlyArray<{ uid: string; exchange?: DestinationExchangeType | null }>;
    items: ReadonlyArray<{ path: readonly string[] }>;
  },
  ctx: z.RefinementCtx,
): void {
  for (const v of exchangedForViolations(doc)) {
    ctx.addIssue({
      code: "custom",
      path: v.entry === null ? ["items", v.index, "exchanged_for"] : ["items", v.index, "exchanged_for", v.entry, v.field],
      message: v.message,
    });
  }
}

/** One way an `exchanged_for` entry breaks {@link checkExchangedFor}'s rules. */
export interface ExchangedForViolation {
  /** The row's position in `items`. */
  index: number;
  /** The entry's position in `exchanged_for`; `null` when the whole field is misplaced. */
  entry: number | null;
  /** What is wrong: the row carrying it, an entry's `path`, or an entry's `reason`. */
  field: "exchanged_for" | "path" | "reason";
  message: string;
}

/**
 * **The take-back reasons an exchange of `disposition` may give** — why a unit
 * comes back on it (core#130 row 14). `lost` only on `send_now`: a lost unit
 * cannot come back on the exchange's own trip. Every other disposition takes
 * every other reason. The one author: {@link exchangedForViolations} refuses
 * outside it, the api's fulfillment edit refuses outside it, and the manager
 * offers exactly it.
 */
export function takeBackReasonsFor(disposition: ExchangeDispositionType): readonly OOSReasonType[] {
  return disposition === "send_now" ? OOS_REASONS : OOS_REASONS.filter((r) => r !== "lost");
}

/**
 * {@link checkExchangedFor}'s rules as DATA, so a writer or a client can ask the
 * same question without a Zod context — the refinement is this function plus an
 * `addIssue` per entry, as {@link checkDestinationJoin} is for
 * {@link destinationJoinViolations}. Read {@link checkExchangedFor} for the three
 * rules and why existence is deliberately not one of them.
 */
export function exchangedForViolations(
  doc: {
    destinations: ReadonlyArray<{ uid: string; exchange?: DestinationExchangeType | null }>;
    items: ReadonlyArray<{ path: readonly string[] }>;
  },
  options: {
    /**
     * `refuse` (the default, a custody document's rule): an entry naming a leg this
     * document does not carry is outside the exchange's family. `defer` (a billing
     * document, {@link billingExchangedForViolations}): the leg may be a sibling
     * exchange billed on ANOTHER document, which only the writer can see against the
     * source's pairs, so it is left to the writer rather than refused here.
     */
    unknownLegs?: "refuse" | "defer";
  } = {},
): ExchangedForViolation[] {
  const unknownLegs = options.unknownLegs ?? "refuse";
  const pairUids = new Set(doc.destinations.map((p) => p.uid));
  const exchangeByPair = new Map(
    doc.destinations.filter((p) => p.exchange != null).map((p) => [p.uid, p.exchange!]),
  );
  const out: ExchangedForViolation[] = [];

  doc.items.forEach((item, i) => {
    // A CLAIM is a non-empty list: every line states the key, `[]` off an
    // exchange line (ruling 204), and a divider states none.
    const entries = (item as { exchanged_for?: ExchangedForEntryType[] }).exchanged_for;
    if (entries === undefined || entries.length === 0) return;
    const leg = item.path[0];
    const exchange = leg === undefined ? undefined : exchangeByPair.get(leg);
    if (exchange === undefined) {
      out.push({
        index: i,
        entry: null,
        field: "exchanged_for",
        message: "exchanged_for is valid only on a row under a destination pair marked as an exchange",
      });
      return;
    }
    const parentLeg = exchange.uid_pair;
    entries.forEach((entry, j) => {
      const target = entry.path[0];
      // Flat chaining (api-cloudrun#1116): the parent leg, or a SIBLING exchange
      // on the same parent — never this row's own leg.
      const onFamily = target === parentLeg ||
        (target !== leg && target !== undefined && exchangeByPair.get(target)?.uid_pair === parentLeg);
      const deferred = unknownLegs === "defer" && target !== undefined && !pairUids.has(target);
      if (!onFamily && !deferred) {
        out.push({
          index: i,
          entry: j,
          field: "path",
          message: `exchanged_for names ${entry.path.join("/")}, which is neither the leg this exchange is ` +
            `against nor another exchange on it`,
        });
      }
      if (!takeBackReasonsFor(exchange.disposition).includes(entry.reason)) {
        out.push({
          index: i,
          entry: j,
          field: "reason",
          message: "a lost unit cannot be collected on the exchange's trip — use disposition send_now",
        });
      }
    });
  });
  return out;
}

/**
 * `row` with its move pointer (`path_source_item`, ruling 109: the initiator
 * line a billing row bills from another position, initiator-relative) set to
 * `pointer`; `undefined` clears it to `null` — the key is required on a billing
 * LINE (ruling 204, class C). A row whose arm has no such key (a divider) is
 * returned as it is when cleared.
 */
export function withRowSourcePath<R extends object>(row: R, pointer: readonly string[] | undefined): R {
  if (pointer !== undefined) return { ...row, path_source_item: [...pointer] };
  return "path_source_item" in row ? { ...row, path_source_item: null } : row;
}

/**
 * {@link exchangedForViolations} on a BILLING document (an invoice, a bill, a supplier
 * credit; ruling 82 of the one-document-model plan). Its rows sit one level deeper than
 * their source's (`[scope, leg, …]`, the scope divider being the source document's uid),
 * its pairs are keyed `(scope, uid)`, and an `exchanged_for` entry stays SOURCE-relative,
 * as every billing-line pointer does. So the rule runs once per scope over that scope's
 * rows with the scope prefix stripped and that scope's pairs — the SAME rule, not a copy.
 *
 * ⚠️ **One rule is deferred, never dropped:** an entry naming a leg this document does
 * not carry may be a sibling exchange billed on another document, so it is the writer's
 * to check against the source's pairs (`unknownLegs: "defer"`). The parent leg always
 * resolves locally: it is named on the exchange pair itself (`exchange.uid_pair`).
 *
 * A pair's scope is its `uid_source`, one key on both sides (ruling 109).
 */
export function billingExchangedForViolations(
  doc: {
    destinations: ReadonlyArray<{ uid: string; uid_source?: string; exchange?: DestinationExchangeType | null }>;
    items: ReadonlyArray<{ path: readonly string[] }>;
  },
): ExchangedForViolation[] {
  const scopes = new Map<string, number[]>();
  doc.items.forEach((item, i) => {
    // A claim is a non-empty list (ruling 204), as in `exchangedForViolations`.
    if (!("exchanged_for" in item) || !Array.isArray(item.exchanged_for) || item.exchanged_for.length === 0) return;
    const scope = item.path[0];
    if (scope === undefined) return;
    scopes.set(scope, [...(scopes.get(scope) ?? []), i]);
  });
  const out: ExchangedForViolation[] = [];
  for (const [scope, indices] of scopes) {
    const items = indices.map((i) => ({ ...doc.items[i], path: doc.items[i].path.slice(1) }));
    const destinations = doc.destinations.filter((p) => p.uid_source === scope);
    for (const v of exchangedForViolations({ destinations, items }, { unknownLegs: "defer" })) {
      out.push({ ...v, index: indices[v.index] });
    }
  }
  return out;
}

/** One way the destination dividers and the destination pairs fail to join. */
export interface DestinationJoinViolation {
  /**
   * `pair_without_divider`: a pair whose `uid` names no destination divider.
   * `divider_without_pair`: a divider no pair answers — its whole section
   * resolves to no destination, which every reader takes as "source to the origin".
   */
  kind: "pair_without_divider" | "divider_without_pair";
  /** The pair's `uid` or the divider's `uid`, whichever is unjoined. */
  uid: string;
  /** The pair's position in `destinations`; absent for a divider. */
  index?: number;
}

/**
 * Where the destination dividers and pairs of one document disagree — the rule
 * {@link checkDestinationJoin} enforces on the order and fulfillment schemas, as
 * data, so a WRITER can refuse the same input with a 400 before it builds a
 * document the schema would reject with a 500. One author: the refinement is this
 * function plus an `addIssue` per entry, and api-cloudrun's write guard (which
 * also covers invoices) calls it rather than keeping a second copy.
 *
 * The join is the divider's `uid` = the pair's `uid` (see
 * {@link DocDestinationType.uid}), and it is a plain biconditional: every divider
 * is answered by a pair and every pair names a divider.
 *
 * 🔴 **There is no divider-less exemption any more** (api-cloudrun#1154, owner
 * 2026-09-28). A document with no dividers and ONE pair used to be legal as a
 * "single-entry deduction" — the lone pair answered every line — and it was the
 * shape that let a second destination be added beside an unjoined first one.
 * Every order is now born with its divider (`items.min(1)` plus
 * {@link leadingDividerViolations}), so the shape is unrepresentable on the
 * order and fulfillment and the exemption had nothing left to exempt. 0 stored
 * documents used it in either project (measured 2026-09-28).
 *
 * A row with a non-string `uid` is skipped: the schema parse owns it.
 */
export function destinationJoinViolations(
  items: ReadonlyArray<unknown>,
  destinations: ReadonlyArray<unknown>,
): DestinationJoinViolation[] {
  const dividerUids = new Set<string>();
  for (const row of items) {
    const it = row as { uid?: unknown; type?: unknown } | null;
    if (it?.type !== "destination" || typeof it.uid !== "string") continue;
    dividerUids.add(it.uid);
  }

  const violations: DestinationJoinViolation[] = [];
  const claimed = new Set<string>();
  destinations.forEach((dest, index) => {
    const uid = (dest as { uid?: unknown } | null)?.uid;
    if (typeof uid !== "string") return;
    if (dividerUids.has(uid)) claimed.add(uid);
    else violations.push({ kind: "pair_without_divider", uid, index });
  });
  for (const uid of dividerUids) {
    if (!claimed.has(uid)) violations.push({ kind: "divider_without_pair", uid });
  }
  return violations;
}

/**
 * {@link destinationJoinViolations} as a document-level refinement. Attached to
 * the ORDER and FULFILLMENT documents only.
 *
 * ⚠️ **The INVOICE deliberately does not carry it**: an invoice is scoped to what
 * it bills, so its dividers and pairs are whatever the billed lines need. The
 * API's write guard still applies the same function to an invoice at write time.
 *
 * ⚠️ **A document-level refinement, so a single-field PATCH does not see it** —
 * `assertValidPatch` validates each key alone, and a writer patching only
 * `items` or only `destinations` is checked when it supplies the merged document.
 * It is a REFINE, so under `z.strictObject` a stored violator becomes unwritable
 * the moment a consumer pins it: the corpus has to read 0 first.
 */
export function checkDestinationJoin(
  doc: { items: ReadonlyArray<unknown>; destinations: ReadonlyArray<unknown> },
  ctx: z.RefinementCtx,
): void {
  for (const v of destinationJoinViolations(doc.items, doc.destinations)) {
    ctx.addIssue(
      v.kind === "pair_without_divider"
        ? {
          code: "custom",
          path: ["destinations", v.index!, "uid"],
          message: `destinations[${v.index}].uid ${v.uid} names no destination divider`,
        }
        : {
          code: "custom",
          path: ["items"],
          message: `destination divider ${v.uid} is answered by no pair`,
        },
    );
  }
}

/** Which document a {@link leadingDividerViolations} call is judging. */
export type LeadingDividerGrain =
  | "order"
  | "fulfillment"
  | "invoice"
  | "purchase"
  | "purchase_receipt"
  | "purchase_document"
  | "credit_note";

/** A document whose first row is not the divider its grain leads with. */
export interface LeadingDividerViolation {
  /** The divider type the first row had to be. */
  expected: "destination" | "order" | "purchase";
  /**
   * A credit's other legal first row (ruling 107): a credit may also lead with
   * the `billing` divider of a document it credits.
   */
  or_billing?: true;
  /** The type the first row actually has (`null` when it has none). */
  found: string | null;
}

/**
 * Whether a document's `items[0]` is the top divider its grain leads with —
 * the rule {@link checkLeadingDivider} enforces on the stored order, fulfillment
 * and invoice schemas, as data, so a WRITER can refuse the same input with a 400
 * before it builds a document the schema would reject with a 500. One author:
 * the refinement is this function plus an `addIssue`, and api-cloudrun's write
 * guard calls it rather than keeping a second copy (api-cloudrun#1154).
 *
 * | grain | `items[0]` must be |
 * |---|---|
 * | order, fulfillment, purchase, purchase receipt | a `destination` divider |
 * | invoice with a source order (`linked`) | an `order` divider |
 * | invoice with no source order | unruled |
 *
 * ⚠️ **Only the FIRST row, deliberately.** An order-linked invoice may carry
 * order-level lines (a card fee, a replacement, a service) between its `order`
 * divider and its first `destination` — 11 prod invoices do (measured
 * 2026-09-28), so an `items[1] === "destination"` rule would refuse correct
 * documents.
 *
 * ⚠️ **The order-less invoice is unruled, not exempted by accident.** 31 legacy
 * invoices carry no source order and bill a bare line first; no writer produces
 * that shape any more, and api-cloudrun's invoice writers require a source
 * order rather than a refine here, so those 31 stay readable.
 *
 * Empty `items` returns `[]`: an empty order or fulfillment is `items.min(1)`'s
 * error, not this one's, so the two never report one defect twice.
 *
 * @param linked - Whether the document has a source order. Read only for the
 *   invoice grain; an order or fulfillment always leads with a destination.
 */
export function leadingDividerViolations(
  items: ReadonlyArray<unknown>,
  grain: LeadingDividerGrain,
  linked: boolean,
): LeadingDividerViolation[] {
  if (items.length === 0) return [];
  const expected = grain === "invoice"
    ? (linked ? "order" : null)
    : grain === "credit_note"
    ? (linked ? "order" : null)
    : grain === "purchase_document"
    ? (linked ? "purchase" : null)
    : "destination";
  if (expected === null) return [];
  const type = (items[0] as { type?: unknown } | null)?.type;
  if (type === expected) return [];
  // A credit's rows may open under the billing document they credit (ruling
  // 107); a bill never carries a `billing` row, so the payable grain admits it
  // for the supplier credit only in effect.
  const orBilling = grain === "credit_note" || grain === "purchase_document";
  if (orBilling && type === "billing") return [];
  return [{ expected, found: typeof type === "string" ? type : null, ...(orBilling ? { or_billing: true as const } : {}) }];
}

/**
 * {@link leadingDividerViolations} as a document-level refinement, for one
 * grain. Attached to `OrderSchema`, `FulfillmentSchema` and `InvoiceSchema`; the
 * invoice's `linked` is `query_by_orders.length > 0`.
 *
 * ⚠️ **A REFINE, so under `z.strictObject` a stored violator becomes unwritable
 * the moment a consumer pins it.** The corpus read 0 in both projects before it
 * shipped (2026-09-28: every order and fulfillment leads with a `destination`,
 * every one of 1,035 order-linked invoices with an `order`).
 */
export function checkLeadingDivider(
  grain: LeadingDividerGrain,
): (
  doc: {
    items: ReadonlyArray<unknown>;
    query_by_orders?: ReadonlyArray<string>;
    query_by_purchases?: ReadonlyArray<string>;
  },
  ctx: z.RefinementCtx,
) => void {
  return (doc, ctx) => {
    // A payable billing document is linked when it names a purchase, through
    // `query_by_purchases` (a supplier credit's caller states its source there).
    const linked = (doc.query_by_orders?.length ?? 0) > 0 || (doc.query_by_purchases?.length ?? 0) > 0;
    for (const v of leadingDividerViolations(doc.items, grain, linked)) {
      const subject = grain === "invoice"
        ? "an order-linked invoice"
        : grain === "credit_note"
        ? "a credit note holding dividers"
        : grain === "purchase_document"
        ? "a purchase-linked bill or credit"
        : grain === "purchase_receipt"
        ? "a purchase receipt"
        : `a ${grain}`;
      ctx.addIssue({
        code: "custom",
        path: ["items", 0, "type"],
        message: `${subject} must lead with ${v.or_billing ? "a billing or " : v.expected === "order" ? "an " : "a "}${v.expected} divider, ` +
          `not ${v.found ?? "an untyped row"}`,
      });
    }
  };
}

/**
 * The line types that come BACK — the only lines a collection leg exists to
 * collect. `rental` alone: a sold unit stays sold, and a kit component inherits
 * nothing (a `rental` component is itself a rental row).
 *
 * The one author of "does this document need a collection leg". Private so the
 * set cannot be restated; read it through {@link hasCollectionLine} /
 * {@link isCollectionLineType}. `@cfs/core/utils/orders` builds its collection
 * packing lists on the same predicate.
 */
const COLLECTION_LINE_TYPES: ReadonlySet<string> = new Set(["rental"]);

/** Whether a line of this `type` comes back on a collection leg. See {@link hasCollectionLine}. */
export function isCollectionLineType(type: unknown): boolean {
  return typeof type === "string" && COLLECTION_LINE_TYPES.has(type);
}

/**
 * Whether ANY row of these items comes back on a collection leg — i.e. whether
 * the document needs a collection leg at all.
 *
 * 🔴 **Document-wide, not per pair** (owner, 2026-09-28). A per-pair rule would
 * be a fourth definition of "needs a collection" beside the manager's
 * order-wide `showCollectionFor`. Evaluated on EACH document's own items: a
 * fulfillment keeps a `quantity_ordered: 0` rental while custody is out, and an
 * invoice keeps lines its order dropped, so the three documents can answer
 * differently and each answer is right for its own document.
 */
export function hasCollectionLine(items: ReadonlyArray<unknown>): boolean {
  return items.some((row) => isCollectionLineType((row as { type?: unknown } | null)?.type));
}

/** A destination pair as far as {@link unplacedEndpoints} reads it. */
export type PlaceablePair = {
  delivery?: { uid?: string | null; address?: unknown } | null;
  collection?: { uid?: string | null; address?: unknown } | null;
};

/** One missing half of one endpoint, as {@link unplacedEndpoints} reports it. */
export interface UnplacedEndpoint {
  /** The pair's position in `destinations`. */
  index: number;
  side: "delivery" | "collection";
  /**
   * `uid` / `address`: that half of a present endpoint is missing.
   * `endpoint`: the collection leg is `null` on a document whose items include a
   * line that comes back ({@link hasCollectionLine}) — ONE gap, not two, because
   * there is no endpoint to be missing halves of.
   */
  field: "uid" | "address" | "endpoint";
}

/**
 * The statuses in which a document may leave a leg unplaced — every one in which
 * it sends goods NOWHERE. The placement rule exists so a document moving FORWARD
 * past draft names where its goods go; these three are not moving forward.
 *
 * - `draft` — still being built; the operator has not picked an address yet.
 * - `canceled` (order, and so fulfillment, whose status IS its order's) — goes
 *   nowhere, and requiring an address to cancel would make the operator invent
 *   one (api-cloudrun Order #1062). Safe because a reopen CHANGES the status, so
 *   the check re-runs on the target and anything past draft demands the address.
 * - `void` (invoice) — terminal: `INVOICE_STATUS_CONTRACTS.void.operator_moves`
 *   is empty and `deriveInvoiceStatus` returns `void` unchanged, so an unplaced
 *   void invoice can never come back to life. Without this an invoice whose own
 *   legs were unplaced (only possible on a draft) could not be voided at all.
 *
 * One set serves all three documents because their vocabularies do not overlap:
 * an order has no `void`, an invoice no `canceled`.
 *
 * ⚠️ **This is the placement rule only.** `checkCollectionLegs` clause 4 and
 * `normalizeCollectionLegs` stay keyed on `draft` — a different rule.
 */
export const UNPLACED_STATUSES: ReadonlySet<string> = new Set(["draft", "canceled", "void"]);

/**
 * Every endpoint half a document at `status` is missing — the rule
 * {@link checkStoredEndpoints} enforces on the stored schemas, as data, so a
 * WRITER can refuse the same input with a 400 before it builds a document the
 * schema would reject with a 500. One author: the refinement is this function
 * plus an `addIssue` per entry. Empty for every {@link UNPLACED_STATUSES} member
 * — a draft, a canceled order or fulfillment, a void invoice.
 *
 * 🔴 **`items` is what decides a `null` collection leg** (api-cloudrun#1154).
 * A document whose items hold no line that comes back has nothing to collect,
 * so its collection leg may be `null`; one that holds a rental needs a PLACED
 * leg on every pair, and a `null` there is one `endpoint` gap. Without `items`
 * this function could not tell the two apart, which is why the signature grew.
 *
 * ⚠️ **It does not require `null` on a sales-only document.** A placed
 * collection there is still accepted: 160 sales-only orders per project store
 * one today, and the refusal waits until the backfill has nulled them —
 * `normalizeCollectionLegs` (`@cfs/core/utils/orders`) is what writes the
 * `null` in the meantime.
 */
export function unplacedEndpoints(
  status: string,
  destinations: ReadonlyArray<PlaceablePair>,
  items: ReadonlyArray<unknown>,
): UnplacedEndpoint[] {
  if (UNPLACED_STATUSES.has(status)) return [];
  const needsCollection = hasCollectionLine(items);
  const gaps: UnplacedEndpoint[] = [];
  destinations.forEach((pair, index) => {
    for (const half of ["delivery", "collection"] as const) {
      const endpoint = pair[half];
      if (half === "collection" && endpoint === null) {
        if (needsCollection) gaps.push({ index, side: half, field: "endpoint" });
        continue;
      }
      for (const field of ["uid", "address"] as const) {
        if (endpoint?.[field] == null) gaps.push({ index, side: half, field });
      }
    }
  });
  return gaps;
}

/**
 * A destination pair — delivery and collection endpoints.
 *
 * `customer_collecting` is true when the customer picks up the items at our
 * warehouse for the delivery side of this pair. `customer_returning` is true
 * when the customer drops the items off at our warehouse for the collection
 * side, and `null` exactly when there is no collection side.
 *
 * 🔴 **Both flags are REQUIRED here, as of api-cloudrun#1154** — they used to be
 * optional and the writer filled `?? false`, which moved the failure the stored
 * tightening (`9435a15`) was written against into the writer: an omitted flag
 * reads as *"we deliver"* / *"we collect"*, the answer that sends a crew to an
 * address. The manager already sends both on every pair (it PUTs the stored
 * pair back whole, and `addDestinationPair` states both), so the refusal lands
 * on callers that were silently getting a default nobody chose.
 *
 * 🔴 **`jurisdiction` is REQUIRED-NULLABLE here for the same reason**
 * (api-cloudrun#668). An omitted tax override used to be guessed from the stored
 * pair at the same two addresses; it is now refused, and `null` is how a caller
 * says "no override, work it out".
 */
export interface DestinationType {
  /**
   * **The pair's identity — the destination DIVIDER's uid** — stated by the
   * client rather than derived. See {@link DocDestinationType.uid} for what the
   * identity IS and why `delivery.uid` cannot be it.
   *
   * ⚠️ **Optional here and REQUIRED on the stored pair, and that asymmetry is
   * the whole point of this field.** A client that states it is answered by
   * `assignDestinationPairUids` rung 0 and nothing derives; a client that omits
   * it falls to the endpoint derivation, which is what every caller does today.
   *
   * 🔴 **Declaring it is what lets the endpoint derivation die.** `Destination`
   * is `z.object`, so an undeclared key is STRIPPED at the boundary — the
   * manager has minted the correct value since
   * `buildDestinationPairWithDivider` landed and ships the whole pair, and it
   * was being thrown away here. Without this field the ONLY join a native
   * create has is rung 1 (`divider.uid_delivery` against `pair.delivery.uid`),
   * so removing those two divider fields at the contract step would leave a
   * multi-destination create with no join at all: measured on
   * `assignDestinationPairUids`, two destinations with the endpoint fields gone
   * yields two MINTED pair uids naming no divider — 2 orphan dividers and 2
   * orphan pairs, which api-cloudrun's `findDestinationJoinIssues` refuses with
   * a 400.
   *
   * ⚠️ **And the one-destination case hides it completely.** Rung 2 — the
   * forced leftover — answers a single divider beside a single pair with no
   * endpoints at all, and every one of the 2,980 prod documents is 1:1. So the
   * corpus, the audits and the write guard would all report clean right up to
   * the first multi-destination order.
   */
  uid?: string;
  dates: OrderDatesType;
  delivery: DestinationEndpointType;
  /**
   * `null` = this pair collects nothing. See {@link DocDestinationType.collection};
   * a client may send it, and api-cloudrun's `normalizeCollectionLegs` call
   * decides the stored value either way.
   */
  collection: DestinationEndpointType | null;
  customer_collecting: boolean;
  /**
   * `null` = there is no collection side — see {@link DocDestinationType.customer_returning}.
   *
   * ⚠️ **Not refined against `collection` here, deliberately.** The input is
   * normalized before it is stored (`normalizeCollectionLegs`), which settles
   * the pair either way; refusing a half-state at the route would 400 a manager
   * mid-edit for a disagreement the writer resolves.
   */
  customer_returning: boolean | null;
  /**
   * Level 1 of the jurisdiction precedence — see {@link DocDestinationType.jurisdiction}.
   * `null` = no override: the customer's claim, then the delivery address, then
   * the selling store. A pair with no address yet sends `null`.
   */
  jurisdiction: JurisdictionType | null;
  /** @see {@link DocDestinationType.exchange} — operator-authored, so it has an input channel. */
  exchange?: DestinationExchangeType | null;
}

/**
 * The side-neutral half of a destination pair as a client sends it — the input
 * twin of {@link PairCore} (one-document-model Phase 5b). Every node strips, so a
 * stored pair echoed back loses its `_fs` mirrors and `days_active` at the
 * boundary instead of carrying a client's `{seconds, nanoseconds}` to a writer.
 *
 * One standard on all four documents: `z.object` for input, `z.strictObject` for
 * stored. `uid` is left out because it differs per grain: required on a purchase
 * or invoice pair, optional on an order's until its endpoint derivation retires.
 *
 * ⚠️ Separate composed types rather than one type with refines, because a refine
 * does not narrow the TypeScript type. `tests/destination-pair-parity.test.ts`
 * asserts instance identity on each input: a spread cannot see a shadowed key.
 *
 * ⚠️ Not on the `@cfs/core/schemas` barrel, for the reason {@link PairCore} is not.
 */
export const PairInputCore: {
  dates: z.ZodType<OrderDatesType>;
  delivery: z.ZodType<DestinationEndpointType>;
  collection: z.ZodType<DestinationEndpointType | null>;
} = {
  dates: OrderDates,
  delivery: DestinationEndpoint,
  collection: DestinationEndpoint.nullable(),
};

/**
 * The receivable pair as a client sends it: {@link PairInputCore} plus the keys
 * only a CUSTOMER leg has. The input twin of {@link DestinationPairCore}.
 */
export const DestinationPairInputCore: {
  dates: z.ZodType<OrderDatesType>;
  delivery: z.ZodType<DestinationEndpointType>;
  collection: z.ZodType<DestinationEndpointType | null>;
  customer_collecting: z.ZodType<boolean>;
  customer_returning: z.ZodType<boolean | null>;
  jurisdiction: z.ZodNullable<z.ZodType<JurisdictionType>>;
  exchange: z.ZodOptional<z.ZodNullable<z.ZodType<DestinationExchangeType>>>;
} = {
  ...PairInputCore,
  customer_collecting: z.boolean(),
  customer_returning: z.boolean().nullable(),
  jurisdiction: JurisdictionEnum.nullable(),
  exchange: DestinationExchangeInput.nullable().optional(),
};

/** Zod schema for a destination pair. */
export const Destination: z.ZodType<DestinationType> = z.object({
  // `z.uuid()`, matching the STORED pair (`DocDestination.uid`) and the divider
  // arm this value names (`DestinationDividerArm.uid`) — deliberately NOT
  // `ItemUid`, which also admits a 20-char `FirestoreId` and would therefore
  // accept the `destinations/{uid}` document id this identity exists not to be.
  // All 2,980 prod destination dividers are uuid-shaped. See
  // {@link DestinationType.uid}.
  uid: z.uuid().optional(),
  ...DestinationPairInputCore,
});

/**
 * Document-level destination pair. See `DestinationType` for flag semantics.
 */
export interface DocDestinationType {
  /**
   * **The pair's identity, and it is the DESTINATION DIVIDER's uid** — the
   * `items[]` row (`type: "destination"`) whose section delivers here.
   *
   * 🔴 **This is the join, and it is the only one.** *"Which destination does
   * this section of the document deliver to"* used to be stored twice — on the
   * divider as `uid_delivery`/`uid_collection`, and on this pair as
   * `delivery.uid`/`collection.uid` — joined by a **value** (a
   * `destinations/{uid}` document id) rather than by identity. Every one of
   * api-cloudrun#662 / #663 / #664 is one copy moving without the other.
   *
   * ⚠️ **`delivery.uid` cannot be this identity, by construction.**
   * `findOrCreateDestination` is a **global address-book dedupe** — matched on
   * `mapbox_ids` → coordinates → exact `address.full`, scoped to neither the
   * organization nor the document — so two pairs on one document delivering to
   * one address legitimately SHARE a `delivery.uid`.
   * `findDuplicateDestinations` (api-cloudrun `lib/firestoreWrite.ts`) has said
   * so in its own words for as long as it has existed: *"a destination has no
   * stable single-field identity."*
   *
   * ⚠️ **An address correction is now ordinary payload.** Repointing
   * `delivery.uid` moves the ENDPOINT, not the row — which is what lets
   * the merge see the difference and run on the population it was written for
   * (api-cloudrun#663: 239 of 989 prod invoice pairs named no order pair at all,
   * 14 carrying a `jurisdiction` that prices their lines).
   *
   * ⚠️ **NOT a `destinations/{uid}` document id.** It is an `items[].uid` — a
   * UUID, and the same value `path[k]` already carries for that divider. All
   * 2,980 prod destination dividers are UUID-shaped (measured 2026-08-25,
   * orders + invoices + fulfillments, dev identical).
   */
  uid: string;
  dates: OrderDocDatesType;
  delivery: DocDestinationEndpointType;
  /**
   * The return leg — or `null`, meaning **this document collects nothing**.
   *
   * 🔴 **`null` is legal only when the document's own items hold no line that
   * comes back** ({@link hasCollectionLine} — `rental` alone), and past draft a
   * document with a rental needs a placed leg on every pair
   * ({@link checkStoredEndpoints}). Document-wide rather than per pair (owner,
   * 2026-09-28), and judged on EACH document's items: a fulfillment keeping a
   * `quantity_ordered: 0` rental, or an invoice keeping a line its order dropped,
   * legitimately needs a leg its order no longer does.
   *
   * ⚠️ **Never `{ uid: null, address: null, … }` for "nothing to collect".** That
   * is an UNPLACED leg — a place nobody has picked yet — and past draft it is
   * refused. The two states used to share one spelling, which is why every
   * sales-only order stored a collection leg it would never use.
   *
   * On the ORDER one writer decides it: `normalizeCollectionLegs`
   * (`@cfs/core/utils/orders`), run by the manager and by api-cloudrun's order
   * writers before validation. The fulfillment and the invoice follow the order
   * through the sync (`collection` merges whole); neither normalizes its own.
   */
  collection: DocDestinationEndpointType | null;
  customer_collecting: boolean;
  /**
   * Whether the customer drops the units off at our warehouse — a fact about the
   * COLLECTION leg, so it is `null` exactly when {@link DocDestinationType.collection}
   * is (`checkCollectionLegs`, on the order).
   *
   * 🔴 **`null`, not `false`, when there is nothing to collect.** `false` means
   * *"we collect"* — a crew and a truck — and a stored `true` beside a null leg
   * would still count as a customer return (the Typesense `pickups` facet reads
   * this flag). Tying the flag to the leg makes both unrepresentable rather than
   * policed at each reader.
   */
  customer_returning: boolean | null;
  /**
   * **Level 1** of the jurisdiction precedence (`resolveJurisdiction` in
   * `@cfs/core/utils/taxes`) — this document's OWN answer for this
   * destination, and the one that wins.
   *
   * 🔴 **Nothing seeds it.** A create stores exactly what the payload states
   * per destination, on the native path and the CRMS path alike — so `null` is
   * the ordinary case and it means *inherit*, not *no jurisdiction*. The seed
   * that used to write `organization.jurisdiction_claim` down onto every
   * destination was deleted because a stored copy is not a convenience but an
   * OVERRIDE that outranks the thing it copied: level 2 already answers on its
   * own rung, and the copy made `update-org:tax-axes-to-orders` relabel the
   * snapshot while repricing nothing. The reasoning lives at the deletion,
   * `api-cloudrun/src/services/orders.ts`. Which rung answered is visible
   * through `destinationJurisdictions` (manager#304), never by reading a
   * stored value here.
   *
   * ⚠️ **Per DESTINATION, which is the whole point.** A document is never
   * re-welded to one jurisdiction the way `tax_profile` welds it — a
   * Rantoul-claim customer taking a one-off Chicago delivery edits that one
   * entry, and a mixed order prices each leg correctly. A line reaches its
   * destination through `item.path`.
   *
   * ⚠️ **This is a SNAPSHOT.** An order records what it was billed, so level 1
   * must not re-resolve out from under a live document.
   *
   * `null` asserts nothing and asks the next level; the answer "sources
   * somewhere CFS collects no tax" is the `no_nexus` value
   * ({@link JurisdictionType}).
   *
   * 🔴 **REQUIRED-NULLABLE, stored and input** (api-cloudrun#668). "No override"
   * is `null` and never a missing key, so a caller that leaves the key out is
   * refused instead of having its tax override guessed. Every stored pair
   * carries it (`api-cloudrun/scripts/audit-destination-jurisdiction.ts` is the
   * census that licensed it).
   */
  jurisdiction: JurisdictionType | null;
  /**
   * Set when this pair is a mid-rental EXCHANGE against another leg of the same
   * document — see {@link DestinationExchangeType}. `null`/absent is an
   * ordinary leg, which is nearly every pair.
   *
   * 🔴 **REQUIRED-NULLABLE** since the api-cloudrun#1107 backfill: `null` is an
   * ordinary leg and the key is always present, so a reader never has to tell
   * "no exchange" from "this document predates exchanges". It shipped
   * `.nullable().optional()` so the readers could deploy ahead of the writers,
   * and tightened once every stored pair carried the key
   * (`api-cloudrun/scripts/audit-destination-exchange.ts` is the census that
   * licensed it).
   *
   * ⚠️ **The INPUT twin (`DestinationType.exchange`) stays optional**: the writer
   * takes the stored value when a caller does not mention it, so no client has to
   * ship before the API can. `jurisdiction` and the two customer flags are
   * required on the input instead, because a missing one would have to be guessed
   * and the guess sets the tax or sends a crew.
   */
  exchange: DestinationExchangeType | null;
}

/**
 * The side-neutral half of a destination pair — identity, dates and the two
 * endpoints — shared by BOTH sides (one-document-model Phase 3). A supplier leg
 * has no collecting/returning flags and no customer jurisdiction; its exchange-leg
 * marker is the receivable one's instance, added by the purchase pair itself
 * (`PurchaseDestination`, ruling 81), never here. Read off {@link DocDestinationType}
 * so the two cannot drift.
 */
export type PairCoreType = Pick<DocDestinationType, "uid" | "dates" | "delivery" | "collection">;

/**
 * The destination-pair fields the ORDER/FULFILLMENT grain and the INVOICE grain
 * both carry, as ONE instance per field.
 *
 * 🔴 **This exists because the invoice's hand-copy of these six keys had already
 * drifted, in the one direction a destination pair can least afford.** `9435a15`
 * (2026-09-08) made `customer_collecting` / `customer_returning` REQUIRED on the
 * order grain, because the `.default(false)` they carried never materialized in
 * Firestore (`validateBeforeWrite` discards `result.data`) and its one effect was
 * to let a writer omit a flag that reads downstream as *"we deliver"* — the answer
 * that sends a crew to an address. `InvoiceDocDestination` was a separate
 * `z.strictObject` restating the same keys, so it kept both defaults and the
 * compiler could not see the gap: `InvoiceDocDestinationType extends
 * DocDestinationType` hands over the TYPE and the schema inherited nothing.
 * 16 flags were absent across 8 prod invoices (core#101, repaired 2026-09-09).
 *
 * ⭐ **SPREAD here, where the line item is referenced per key — and the difference
 * is key ORDER, not a change of mind.** `getFirestoreColumns` walks the shape, so
 * a spread sets the operator's column order. `schemas/_items.ts` cannot spread
 * because its six shared fields sit at three different arrangements across the
 * grains and no key order leaves all three unchanged. Here the shared fields are
 * the WHOLE of `DocDestination` in its existing order, and the invoice's only
 * extra key (`uid_order`) already sits first — so `{ uid_order, ...this }`
 * reproduces both current shapes exactly. Verified by dumping
 * `getFirestoreColumns` / `getTypesenseColumns` / `getInitialValues` for `orders`,
 * `invoices` and `fulfillments` before and after: byte-identical, order included.
 *
 * ⚠️ **A grain that SHADOWS a key after the spread is the one thing the spread
 * cannot see** — `{ ...DestinationPairCore, customer_collecting: z.boolean() }`
 * compiles and the later key silently wins, which is exactly how the invoice
 * drifted the first time. `tests/destination-pair-parity.test.ts` asserts instance
 * identity on both grains for that reason; do not delete it as redundant.
 *
 * 🔴 **Sharing the instance is what makes `.meta()` safe.** `z.globalRegistry` is
 * a WeakMap keyed on the schema instance, so a re-declaration carries none of the
 * base's annotations. A grain needing a different heading writes
 * `DestinationPairCore.delivery.meta({ … })`, which clones visibly at the call site.
 *
 * ⚠️ **Not on the `@cfs/core/schemas` barrel, deliberately** — no consumer assembles
 * a pair from parts, and publishing the parts would publish a second way to spell
 * one. It is reachable at `@cfs/core/schemas/order` only because `order.ts` is an
 * entrypoint; `DocDestination` is the shape to import.
 */
export const PairCore: {
  uid: z.ZodType<string>;
  dates: z.ZodType<OrderDocDatesType>;
  delivery: z.ZodType<DocDestinationEndpointType>;
  collection: z.ZodType<DocDestinationEndpointType | null>;
} = {
  // The destination divider's uid — see {@link DocDestinationType.uid}. Typed
  // `z.uuid()` to match `DestinationDividerArm.uid` exactly, because it IS that
  // value; a looser type here would admit a pair no divider can name.
  uid: z.uuid(),
  dates: OrderDocDates,
  // Two keys, ONE schema instance — and two headings, because `.meta()` clones.
  // `DocDestinationEndpoint.meta({ label: "Delivery" }) !== DocDestinationEndpoint`,
  // so the base stays unannotated and every column below each leg inherits its
  // own prefix ("Delivery Address" / "Collection Address").
  delivery: DocDestinationEndpoint.meta({ label: "Delivery", propagate: true }),
  // Nullable — see {@link DocDestinationType.collection}. The label sits on the
  // nullable wrapper, exactly as `contact` does on the endpoint itself.
  collection: DocDestinationEndpoint.nullable().meta({ label: "Collection", propagate: true }),
};

/**
 * The receivable pair: {@link PairCore} plus the keys only a CUSTOMER leg has —
 * the collecting/returning flags, the tax jurisdiction and the exchange-leg
 * marker. Spread by `DocDestination` (orders, fulfillments) and
 * `InvoiceDocDestination`. See the docblock above {@link PairCore} for why the
 * pair is a spread and why the parity test stays.
 */
export const DestinationPairCore: {
  uid: z.ZodType<string>;
  dates: z.ZodType<OrderDocDatesType>;
  delivery: z.ZodType<DocDestinationEndpointType>;
  collection: z.ZodType<DocDestinationEndpointType | null>;
  customer_collecting: z.ZodType<boolean>;
  customer_returning: z.ZodType<boolean | null>;
  jurisdiction: z.ZodNullable<z.ZodType<JurisdictionType>>;
  exchange: z.ZodNullable<z.ZodType<DestinationExchangeType>>;
} = {
  ...PairCore,
  // 🔴 **REQUIRED, and the `.default(false)` they carried until 2026-09-08 was
  // doing the opposite of what it looked like.** `validateBeforeWrite` discards
  // `result.data` and writes the RAW doc (`api-cloudrun/src/lib/validate.ts`
  // says so in place), so a `.default()` on a stored schema never materializes
  // in Firestore. Its one effect was to let a writer omit the field and pass
  // validation — which is the failure this pair can least afford, because the
  // two flags are DIRECTIONAL and independent and every consumer reads them as
  // booleans. An absent flag reads as `false`, i.e. *"we deliver"*, which is
  // the answer that sends a crew to an address.
  //
  // ⚠️ **The invoice grain kept both defaults until 2026-09-09 and this shape is
  // what closes it.** Its 16 absent flags were NOT backfilled `false`: they were
  // projected from each invoice's source order, because a blanket default would
  // have been wrong on 5 of the 8 documents (core#101). An inert default is what
  // let those rows omit the field, so they are a biased sample by construction —
  // see `CLAUDE.md` § *`.default()` and `.optional()`*.
  //
  // ⭐ **No `.meta({ initial })` beside them, deliberately.** `getInitialValues`
  // falls through to `case "boolean": return false`, so the form seed is
  // unchanged — an `initial` here would restate what the type already says.
  // The five `z.boolean().default(true)` fields needed one because their
  // type-derived zero was the WRONG seed; see `schemas/initial.ts`.
  //
  // ⚠️ The INPUT (`Destination`, above) requires both too, since
  // api-cloudrun#1154: a writer default was the same hole one layer up.
  //
  // `customer_returning` is nullable because the collection leg is — `null`
  // exactly when the leg is (`checkCollectionLegs` on the order).
  customer_collecting: z.boolean().meta({ propagate: true }),
  customer_returning: z.boolean().nullable().meta({ propagate: true }),
  // ⭐ **Adding a field to this pair is now ZERO schema edits beyond this
  // object.** It used to be two, and only one was enforced: the invoice
  // inherited the TYPE through `InvoiceDocDestinationType extends
  // DocDestinationType` and its schema was a hand-list that inherited nothing,
  // so a document carrying the new field type-checked and was then REFUSED at
  // write. Both grains now spread this shape.
  //
  // ⭐ **There is no OVERRIDE POLICY to decide any more.**
  // `toInvoiceDestinationPair` walks the pair with `Object.entries` and the merge
  // reads its field set off the two schemas, so a new field is carried and
  // merged PER FIELD for free. The hand-maintained owned-field list this comment
  // used to point at is deleted. What a new field needs instead is a
  // classification on its declaration, and it is NOT optional (core#116):
  // `.meta({ propagate: true })` for an ordinary shared value,
  // `.meta({ derived: true })` when a derivation writes it, and
  // `.meta({ propagate: false })` when it is a homonym. An untagged shared key
  // lands in `classifySharedFields`' `undeclared[]` and both callers throw.
  jurisdiction: JurisdictionEnum.nullable().meta({
    column: true,
    label: "Jurisdiction",
    propagate: true,
  }),
  // Each LEAF of the exchange object carries its own `propagate: true`, which is
  // what makes an exchange a per-field three-way merge like every other pair value —
  // see {@link DestinationExchangeType}. No `column: true`: an exchange is read off
  // the pair's own row in the editor, not tabulated.
  //
  // ⚠️ **Unlabelled on purpose, and that has a second consequence worth knowing**:
  // `meaningfulChangedPaths` filters the activity feed on LABELLED paths, so a
  // exchange writes no activity row. That is not an exchange-shaped gap — `fulfillments`
  // is in no activity feed at all (chicago-film-supplies/api-cloudrun#1112) —
  // and labelling this field would only cover order-authored exchanges while making
  // any future corpus write emit a row per document.
  exchange: DestinationExchange.nullable(),
};

/**
 * The ORDER's collection legs agree with themselves and with its items — the
 * rule `normalizeCollectionLegs` (`@cfs/core/utils/orders`) writes, asserted on
 * the order only.
 *
 * Per pair:
 * 1. `customer_returning` is `null` exactly when `collection` is — the flag
 *    describes the leg, so no leg means no flag;
 * 2. a `null` leg has no collection dates: `collection_start` / `collection_end`
 *    (and their `_fs` mirrors) and `days_active` are `null`;
 * 3. an order holding a `rental` states charge windows on every pair — a rental
 *    with no window has no days to bill;
 * 4. an order PAST DRAFT holding no `rental` has no leg and no windows on any
 *    pair — nothing comes back and no day is billed. A draft keeps what the
 *    operator set (the manager saves on blur, and legs are placed before items).
 *
 * 🔴 **The ORDER only, never the fulfillment or the invoice.** Those follow the
 * order through the three-way merge (`@cfs/core/utils/shared-fields`), which
 * merges `collection` whole but the flag and the dates per FIELD — so an invoice
 * that overrode its flag would keep it while its leg synced to `null`, and a
 * stored refine there would turn that sync into a 500. The merge's post-step
 * re-derives the three on a projection instead (`deriveProjectionCollection`),
 * and an audit covers the rest.
 *
 * ⚠️ **Clause 4 shipped a beta after the other three**, once the
 * api-cloudrun#1154 Phase 4 backfill had nulled the 160 sales-only orders per
 * project that still stored a placed leg and windows. Whole-document order
 * writers other than `createOrder` / `updateOrder` (the tax recompute, the
 * Xero-quote writeback, the invoice mirror) do not normalize; they preserve the
 * stored legs and items, so they stay legal only because the corpus already
 * is. The only paths out of draft run through `updateOrder`, which normalizes.
 */
export function checkCollectionLegs(
  doc: {
    status: string;
    items: ReadonlyArray<unknown>;
    destinations: ReadonlyArray<{
      collection: unknown;
      customer_returning: boolean | null;
      dates: {
        collection_start: string | null;
        collection_end: string | null;
        collection_start_fs?: unknown;
        collection_end_fs?: unknown;
        days_active?: number | null;
        charge_windows: ReadonlyArray<unknown> | null;
      };
    }>;
  },
  ctx: z.RefinementCtx,
): void {
  const hasRental = hasCollectionLine(doc.items);
  const dropsLegs = !hasRental && doc.status !== "draft";
  doc.destinations.forEach((pair, i) => {
    const noLeg = pair.collection === null;
    if (dropsLegs && !noLeg) {
      ctx.addIssue({
        code: "custom",
        path: ["destinations", i, "collection"],
        message: "an order past draft with no rental line has no collection leg — nothing comes back",
      });
    }
    if (dropsLegs && pair.dates.charge_windows !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["destinations", i, "dates", "charge_windows"],
        message: "an order past draft with no rental line has no charge windows — a window prices only a rental",
      });
    }
    if (noLeg !== (pair.customer_returning === null)) {
      ctx.addIssue({
        code: "custom",
        path: ["destinations", i, "customer_returning"],
        message: noLeg
          ? "customer_returning must be null when there is no collection leg"
          : "customer_returning must be true or false when the pair has a collection leg",
      });
    }
    if (noLeg) {
      for (const key of ["collection_start", "collection_end", "collection_start_fs", "collection_end_fs", "days_active"] as const) {
        if (pair.dates[key] != null) {
          ctx.addIssue({
            code: "custom",
            path: ["destinations", i, "dates", key],
            message: `a pair with no collection leg has no ${key}`,
          });
        }
      }
    }
    if (hasRental && pair.dates.charge_windows === null) {
      ctx.addIssue({
        code: "custom",
        path: ["destinations", i, "dates", "charge_windows"],
        message: "an order with a rental line needs charge windows on every pair — a rental with no window has no days to bill",
      });
    }
  });
}

/** Two lines of one booking grain that disagree on `type`. */
export interface MixedBookingGrain {
  /** The later line's position in `items`. */
  index: number;
  uid: string;
  /** The first line's type, and this one's. */
  types: [string, string];
}

/**
 * Lines that would consolidate into ONE booking while disagreeing on `type`.
 *
 * A booking is an aggregate per `(order, product, LEG, component ancestry)`
 * (`@cfs/core/utils/booking-id`) and its id carries no type, so two lines of one
 * product under one destination — in two different GROUPS, which path
 * uniqueness allows — with the same product ancestry are one booking. If one is
 * a `rental` and the other a `sale`, `consolidateItems` keeps whichever came
 * first and the booking's return leg, stock claim and pick sheet follow that
 * accident.
 *
 * The manager cannot produce it — a catalog line's type is not editable, and a
 * custom line has its own uid — so this closes it for the API and MCP callers.
 * 0 of 9,370 booking grains mixed in either project (measured 2026-09-28).
 *
 * The grain key mirrors `componentAncestry` exactly: the leg is `path[0]` (an
 * order's top divider), the ancestry is `path`'s product-shaped segments minus
 * the line's own.
 */
export function mixedBookingGrains(items: ReadonlyArray<unknown>): MixedBookingGrain[] {
  const first = new Map<string, string>();
  const found: MixedBookingGrain[] = [];
  items.forEach((row, index) => {
    const it = row as { uid?: unknown; type?: unknown; path?: unknown } | null;
    if (typeof it?.uid !== "string" || typeof it.type !== "string" || !Array.isArray(it.path)) return;
    if (!BOOKING_GRAIN_TYPES.has(it.type)) return;
    const path = it.path as string[];
    const ancestry = path.filter((seg) => isProductShapedUid(seg)).slice(0, -1);
    const key = [path[0] ?? "", it.uid, ...ancestry].join("\u001f");
    const seen = first.get(key);
    if (seen === undefined) first.set(key, it.type);
    else if (seen !== it.type) found.push({ index, uid: it.uid, types: [seen, it.type] });
  });
  return found;
}

/**
 * The line types `consolidateItems` folds into a product row — everything but
 * the dividers and the two price-modifier types. Mirrors its `NON_PRODUCT_TYPES`
 * exclusion, so a mix `consolidateItems` would merge is a mix this reports.
 */
const BOOKING_GRAIN_TYPES: ReadonlySet<string> = new Set(["rental", "sale", "service", "replacement"]);

/** {@link mixedBookingGrains} as a refinement on the order's `items`. */
export function checkMixedBookingGrains(items: ReadonlyArray<unknown>, ctx: z.RefinementCtx): void {
  for (const m of mixedBookingGrains(items)) {
    ctx.addIssue({
      code: "custom",
      path: [m.index, "type"],
      message: `${m.uid} is a ${m.types[1]} here and a ${m.types[0]} elsewhere under the same destination — ` +
        "one product in one leg is one booking, so it has one type",
    });
  }
}

/**
 * Zod schema for a document-level destination pair.
 *
 * Spread from {@link DestinationPairCore}, which the invoice grain spreads too —
 * see that object for why this is a spread where the line item is referenced per
 * key.
 */
export const DocDestination: z.ZodType<DocDestinationType> = z.strictObject({
  ...DestinationPairCore,
});

// ── Shared modifier types ─────────────────────────────────────────

/**
 * A rate-based charge applied to an item or order (tax or transaction fee).
 * uid references a tax doc (for taxes) or a product doc (for transaction fees).
 */
export interface PriceModifierType {
  uid: string;
  name: string;
  rate: number;
  type: RateType;
  amount_cents: number;
}

/**
 * Zod schema for a rate-based price modifier (tax or transaction fee).
 *
 * `rate` and `amount_cents` are deliberately DIFFERENT units and the names say
 * so: `rate` stays a 4dp dollars-or-percent rate discriminated on `type` (see
 * {@link DiscountType}), while `amount_cents` is the computed money in integer
 * cents. A sweep that "converts every number in this object" restores exactly
 * the rate/amount confusion the suffix exists to prevent.
 */
export const PriceModifier: z.ZodType<PriceModifierType> = z.strictObject({
  uid: FirestoreId,
  // Tax or fee label ("IL Sales Tax") — see `OrderDocLineItem.name`.
  // No `label`: the heading comes from whichever key holds the array, so this
  // one annotation reads "Tax" under `totals.taxes` and "Transaction Fee" under
  // `totals.transaction_fees`.
  name: z.string().meta({ pii: "none", column: true }),
  rate: z.number().meta({ column: true, label: "Rate", ...RATE_UNIT_META }),
  type: RateTypeEnum,
  amount_cents: z.int().meta({ column: true, label: "Amount" }),
});

/**
 * Denormalized tax snapshot without computed amount — used on product catalog entries.
 * PriceModifier extends this shape with `amount` for order-time computation.
 */
export interface TaxRefType {
  uid: string;
  name: string;
  rate: number;
  type: RateType;
}

/** Zod schema for a denormalized tax snapshot without computed amount. */
export const TaxRef: z.ZodType<TaxRefType> = z.strictObject({
  uid: FirestoreId,
  // Tax label ("IL Sales Tax") — see `OrderDocLineItem.name`.
  name: z.string().meta({ pii: "none", column: true }),
  rate: z.number().meta({ column: true, label: "Rate", ...RATE_UNIT_META }),
  type: RateTypeEnum,
});

/**
 * Discount applied to an item price. Nullable — null means no discount.
 * rate is per-unit for flat discounts (rate × quantity × days_factor = amount).
 */
export interface DiscountType {
  rate: number;
  type: RateType;
  amount_cents: number;
}

/**
 * `rate` means two different things depending on `type`, so the bounds differ:
 *
 * - `percent` → a percentage, and the only valid range is `[0, 100]`. Xero's
 *   `DiscountRate` rejects anything outside it, and `calculateItemSubtotal`
 *   would otherwise produce a `subtotal_discounted` above the subtotal (rate < 0)
 *   or below zero (rate > 100).
 * - `flat` → dollars **per unit, per pricing factor**
 *   (`rate × quantity × pricingFactor === amount_cents / 100`), so it has no
 *   upper bound — a $150/unit discount on a $200/unit line is legal — but it
 *   cannot be negative.
 *
 * A single `.min(0).max(100)` on `rate` would therefore be wrong: it silently
 * forbids most flat discounts.
 *
 * ⚠️ **`rate` stays DOLLARS on the `flat` arm and is NOT renamed `_cents`.**
 * It sits one line above `amount_cents`, which is integer cents, and that
 * adjacency is the whole hazard: Xero's `DiscountRate` holds 4 decimal places
 * and is a line's only discount channel, so CFS stores the rate at 4dp to
 * match. Quantizing it to the cent is the `@cfs/core@10.0.0-beta.117`
 * regression in a second location.
 */
function checkDiscountRate(
  d: { rate: number; type: RateType },
  ctx: z.RefinementCtx,
): void {
  if (d.type === "percent" && (d.rate < 0 || d.rate > 100)) {
    ctx.addIssue({
      code: "custom",
      path: ["rate"],
      message: `percent discount rate must be between 0 and 100, got ${d.rate}`,
    });
  }
  if (d.type === "flat" && d.rate < 0) {
    ctx.addIssue({
      code: "custom",
      path: ["rate"],
      message: `flat discount rate must not be negative, got ${d.rate}`,
    });
  }
}

/** Zod schema for an item discount. */
export const Discount: z.ZodType<DiscountType> = z.strictObject({
  rate: z.number().meta({ column: true, label: "Rate", ...RATE_UNIT_META, propagate: true }),
  type: RateTypeEnum.meta({ propagate: true }),
  amount_cents: z.int().min(0).meta({ column: true, label: "Amount", derived: true }),
}).superRefine(checkDiscountRate);

/** Discount input — rate and type only. Amount is computed by calculateItemPrice. */
export interface DiscountInputType {
  rate: number;
  type: RateType;
}

/** Zod schema for a discount input (without computed amount). */
export const DiscountInput: z.ZodType<DiscountInputType> = z.object({
  rate: z.number(),
  type: RateTypeEnum,
}).superRefine(checkDiscountRate);

// ── Input schemas ─────────────────────────────────────────────────

/**
 * Price breakdown for an order item (input). **A submitted row states every key**
 * (ruling 204): a clear is an explicit `null`, and an omitted key is a 400 —
 * never a keep, never a fill. The DERIVED keys (`counts`, `subtotal_cents`,
 * `subtotal_discounted_cents`, `taxes`, `taxes_base`, `total_cents`) are the
 * pricer's and are not on the input (ruling 204 Q3): an echoed stored line
 * carries them and has them stripped.
 */
export interface ItemPriceType {
  /**
   * The formula, as a STORED line carries it — the one spelling (ruling 204 R3;
   * the `uid_price_formula` alias is retired). Only `uid` is read; the writer
   * re-derives `name` and `basis`. `null` keeps its meaning: with `base_percent`
   * set, a percent-of-total fee. See {@link OrderDocItemPriceType.price_formula}.
   */
  price_formula: PriceFormulaRef | null;
  /** The rates to price with, per `rate_key` — the line's rates, stated whole. */
  rates: RateSnapshotType[];
  base_percent: number | null;
  replacement_cents: number | null;
  discount: DiscountInputType | null;
  /**
   * The line's stated GROSS over its quantity (ruling 189) — set makes a STATED
   * line, `null` a RATE line priced from `rates` (ruling 190: a submitted row is
   * the row). The writer turns the discount terms into cents once against it
   * (`applyDiscountTerms`, D7).
   */
  stated_cents: number | null;
}

/** Zod schema for item price breakdown (input). */
export const ItemPrice: z.ZodType<ItemPriceType> = z.object({
  price_formula: PriceFormulaRefInput.nullable(),
  rates: z.array(z.object({ rate_key: RateKey, amount_cents: z.int() })),
  base_percent: z.number().nullable(),
  replacement_cents: z.int().nullable(),
  // No `counts`: a line's tier counts are metered from its pair's charge windows
  // by `priceDocument` (Phase 2 ruling 8). A client that sends them has them
  // stripped, as every derived key.
  discount: DiscountInput.nullable(),
  // Untagged: an input declares its own twin of `StatedCore` (the payable
  // inputs' precedent); the merge and the Xero hash read the stored schema.
  stated_cents: z.int().min(0).nullable(),
}).superRefine(checkLinePriceInput);

/**
 * A billable order line as a client sends it — the input mirror of
 * `OrderDocLineItem`.
 *
 * **A submitted row states every key** (ruling 204, "clients should submit
 * valid shapes; no presumptive fallbacks"): an omitted key is a 400 naming the
 * row and the key, a clear is an explicit `null` or `[]`. Creates too (R4). The
 * stored row is a valid input row, so echoing it changes nothing (ruling 193).
 *
 * `uid_delivery` / `uid_collection` are absent here on purpose. The flat schema
 * this replaces accepted both on any item, and `buildOrderLineItem` has never
 * propagated them to a line — prod agrees: 0 of 9,303 order line items carry
 * either key. They belong to the destination divider, which is where they now
 * live exclusively.
 */
export interface OrderItemLineType {
  uid: string;
  type: DocLineItemTypeType;
  name: string;
  description: string;
  quantity: number;
  price: ItemPriceType;
  stock_method: StockMethodType;
  path: string[];
  inclusion_type: InclusionTypeType | null;
  zero_priced: boolean | null;
  /**
   * @see `OrderDocLineItemType.quantity_per_parent`. Needs an input channel: this
   * is a `z.object`, so an undeclared key is STRIPPED and every order PUT would
   * silently drop the stamp off every line.
   */
  quantity_per_parent: number | null;
  order_number: number | null;
  uid_order: string | null;
  /**
   * @see `OrderDocLineItemType.ledger_account` — operator-authored, so it is accepted
   * here. The client STATES it (pre-filled from the product, or on a custom line
   * from its type's `DEFAULT_REVENUE_ACCOUNTS` entry); no server fills it (ruling 205). Clearing
   * it is refused (`account_required`, `utils/line-edit.ts`).
   */
  ledger_account: COACodeType;
  /** @see `OrderDocLineItemType.uid_tracking_category` — set/clear exactly as `ledger_account`. */
  uid_tracking_category: string | null;
  /** @see `OrderDocLineItemType.uid_tax_class_override` — operator-authored, so it is accepted here. */
  uid_tax_class_override: string | null;
  /**
   * @see `OrderDocLineItemType.exchanged_for`. Declared on the INPUT because this
   * is a `z.object`: an undeclared key is STRIPPED, so without it every order PUT
   * would silently drop an exchange's link to the damaged row it goes out against.
   */
  exchanged_for: ExchangedForEntryType[];
}

// Un-annotated for `_zod.propValues` — see `_dividers.ts`. `z.object`, not
// `z.strictObject`: an input has always stripped unknown keys and tightening
// that would 400 every client that ships a stored item back verbatim (the
// manager ships `items` whole, so a line arrives carrying `crms_id`,
// `taxes_base` and computed price fields).
const OrderItemLineInner = z.object({
  uid: ItemUid,
  type: z.enum(DOC_LINE_ITEM_TYPES),
  // Catalog product name — not customer data. See `OrderDocLineItem.name`.
  // Bounded to match the stored `LineItemCore.name`, so a refusal lands at the
  // boundary rather than at `validateBeforeWrite` (core#102's rule).
  name: z.string().min(1).max(100).meta({ pii: "none", initial: "" }),
  // Line-item text — equipment and service wording, of a piece with a PO number
  // or a product name. Not customer data. See the note on
  // `OrderDocLineItem.description` for why this is tagged rather than left bare.
  description: z.string().meta({ pii: "none" }),
  quantity: z.int().min(0),
  price: ItemPrice,
  stock_method: StockMethodEnum,
  path: z.array(ItemUid),
  inclusion_type: InclusionTypeEnum.nullable(),
  zero_priced: z.boolean().nullable(),
  quantity_per_parent: z.number().min(0).nullable(),
  order_number: z.int().nullable(),
  uid_order: FirestoreId.nullable(),
  ledger_account: ReceivableAccountCode,
  uid_tracking_category: FirestoreId.nullable(),
  uid_tax_class_override: FirestoreId.nullable(),
  exchanged_for: ExchangedForList,
}).superRefine(checkItemPriceFormula);

/**
 * Zod schema for a billable order line (input). The bare Inner, exactly as
 * `InvoiceItemInputLine` is: the input union `OrderItem` is built from
 * `OrderItemLineInner`, so a refine attached here would run only for a caller
 * parsing this alias directly — it carried `checkZeroPricedAmount`, which never
 * checked an order input. Storage enforces that rule (`OrderDocLineItemInner`).
 */
export const OrderItemLine: z.ZodType<OrderItemLineType> = OrderItemLineInner;

/** A destination divider as a client sends it. */
export interface OrderItemDestinationType {
  uid: string;
  type: "destination";
  name: string;
  description: string;
  path: string[];
}

// `z.strictObject`, unlike the line arm above — the asymmetry is the point.
// A divider's stored shape has no extra fields for a client to ship back, so
// strictness here costs nothing and turns "a divider carrying a price" into a
// 400 naming the offending key instead of a silent strip. The line arm cannot
// afford the same: a client that PUTs a stored line back verbatim brings
// `crms_id`, `taxes_base` and the computed price fields with it.
const OrderItemDestinationInner = z.strictObject({
  uid: ItemUid,
  type: z.literal("destination"),
  // Venue label, not a person. See `DestinationDividerArm.name`. Required, as
  // every key of a submitted row (ruling 204 Q7); `""` is a value.
  name: z.string().max(200).meta({ pii: "none" }),
  description: z.string().meta({ pii: "none" }),
  path: z.array(ItemUid),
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

/** Zod schema for a destination divider (input). */
export const OrderItemDestination: z.ZodType<OrderItemDestinationType> = OrderItemDestinationInner;

/** A group divider as a client sends it. */
export interface OrderItemGroupType {
  uid: string;
  type: "group";
  name: string;
  description: string;
  path: string[];
}

// Strict for the same reason as the destination arm above.
const OrderItemGroupInner = z.strictObject({
  uid: ItemUid,
  type: z.literal("group"),
  // Section header drawn from the catalog. See `GroupDividerArm.name`. Required
  // and bounded as the stored arm (ruling 204 Q7).
  name: z.string().min(1).max(100).meta({ pii: "none" }),
  description: z.string().meta({ pii: "none" }),
  path: z.array(ItemUid),
});

/** Zod schema for a group divider (input). */
export const OrderItemGroup: z.ZodType<OrderItemGroupType> = OrderItemGroupInner;

/** An individual order item (input) — a line, or one of the two dividers. */
export type OrderItemType = OrderItemLineType | OrderItemDestinationType | OrderItemGroupType;

/**
 * Zod schema for an individual order item (input) — discriminated on `type`,
 * mirroring the stored {@link OrderDocItem} union.
 *
 * This was one flat `z.object` where every field but `uid`/`type`/`path` was
 * optional, so `PUT /orders` accepted a `destination` divider carrying a
 * `quantity` and a `price`. Nothing stripped them: `buildOrderLineItem` passes a
 * divider through verbatim, so the payload reached `validateBeforeWrite` and
 * failed there as `unrecognized_keys` against the stored strict arm — a layer
 * too late, and phrased as a storage complaint rather than "a divider has no
 * price". Now it is unwritable at the boundary. Prod says nothing relied on it:
 * 0 of 3,635 order dividers carry any line-only key.
 *
 * **The line arm comes first, and the order is load-bearing.**
 * `getInitialValues` resolves a union by taking its first arm, and the manager
 * seeds a new order line with `getInitialValues(OrderItem)`. Putting a divider
 * first would silently reshape every staged line.
 *
 * Only `checkItemPriceFormula` is attached, not the full `checkItemContract`.
 * The `replacement` axis keys on `stock_method`, which an order INPUT does not
 * own — the product does, and the server reads it there — so enforcing it here
 * would reject a legal payload for an unstocked product. Storage already
 * enforces it against the resolved `stock_method`. Tighten storage, not the
 * input.
 */
export const OrderItem: z.ZodType<OrderItemType> = z.discriminatedUnion("type", [
  OrderItemLineInner,
  OrderItemDestinationInner,
  OrderItemGroupInner,
]);

/**
 * Input schema for POST /orders — what the endpoint accepts.
 */
export interface CreateOrderInputType {
  uid: string;
  counterparty: { uid: string };
  /**
   * A new order starts in a PLAN status: `draft`, `quoted` or `committed`
   * (`INITIATOR_CREATE_STATUSES`, shared with the purchase). `active`/`complete` are read off custody,
   * which a new order has none of — a create at `complete` minted custody with no
   * movement (stock campaign gap G5) — and a `canceled` create has nothing to cancel.
   */
  status: InitiatorCreateStatus;
  /**
   * **The document's only tax lever, and the only exemption channel there is**
   * — `tax_profile` left this input at api-cloudrun#596 item 2, so a create
   * says *whether this order is exempt* and nothing else.
   *
   * ⚠️ **Sticky from either side**: the rule is
   * `org.tax_exempt || doc.tax_exempt === true`, never `doc ?? org`. So `false`
   * and absent mean the same thing here — *"this document asserts no
   * exemption"* — and neither un-exempts an exempt customer.
   *
   * The JURISDICTION half is not a document-wide field at all: it lives on
   * `destinations[i].jurisdiction`, because an order can deliver to two
   * jurisdictions at once and one enum slot could never say so.
   */
  tax_exempt?: boolean;
  /**
   * Which store this order sells FROM — the ORIGIN half of the tax rule, and
   * the other axis this input states. `null`/absent means the `default: true`
   * store, so no existing caller changes meaning.
   *
   * ⚠️ Present on the UPDATE input too, deliberately. Create-only would make
   * the value unchangeable after the first write — the same half-built override
   * api-cloudrun#630 is about.
   *
   * ⚠️ **Not `booking.uid_store`** — see {@link Order.uid_store}.
   */
  uid_store?: string | null;
  destinations: DestinationType[];
  items?: OrderItemType[];
  subject?: string;
  reference?: string | null;
  /** The initiating contact; the writer reads only `uid`, re-derives `name`, and states `?? null`. */
  initiated_by?: InitiatorRefType | null;
}

/** Input schema for creating an order. */
export const CreateOrderInput: z.ZodType<CreateOrderInputType> = z.object({
  uid: FirestoreId,
  counterparty: z.object({ uid: FirestoreId }),
  status: z.enum(INITIATOR_CREATE_STATUSES),
  tax_exempt: z.boolean().optional(),
  uid_store: FirestoreId.nullable().optional(),
  destinations: z.array(Destination).min(1, "At least one destination is required"),
  // `.min(1)` — an order is born with its divider (api-cloudrun#1154). Absent
  // is still legal: `createOrder` seeds one divider per pair, `updateOrder`
  // leaves the stored items alone. An explicit `[]` is what is refused.
  items: z.array(OrderItem)
    .min(1, "An order carries at least its destination divider")
    .refine(
      (items) => leadingDividerViolations(items, "order", false).length === 0,
      { message: "First item must be a destination divider" },
    )
    .superRefine(checkZeroQuantityComponents)
    .superRefine(checkMixedBookingGrains)
    .optional(),
  subject: z.string().optional(),
  reference: z.string().nullable().optional(),
  initiated_by: InitiatorRefInput.nullable().optional(),
});

/**
 * Input schema for PUT /orders/:uid — partial update.
 */
export interface UpdateOrderInputType {
  uid?: string;
  counterparty?: { uid: string };
  status?: OrderStatusType;
  /**
   * Absent = leave unchanged; `false` = this order asserts no exemption.
   *
   * ⚠️ **`null` is deliberately NOT accepted.** Exemption is sticky, so `false`
   * and absent already mean the same thing, and admitting `null` would invite a
   * caller to believe it un-set something. The retired `tax_profile` did need a
   * `null` arm, because "inherit" and "explicitly ordinary" were different
   * statements it had to spell with the same field — which is one of the
   * reasons it is gone.
   */
  tax_exempt?: boolean;
  /**
   * The ORIGIN axis. Absent = leave unchanged; `null` = fall back to the
   * `default: true` store. See {@link CreateOrderInputType.uid_store}.
   *
   * ⚠️ Unlike `tax_exempt` beside it, `null` IS accepted and IS distinct from
   * absent — origin is not sticky, so "use the default store" is a real answer
   * an operator can set back.
   */
  uid_store?: string | null;
  destinations?: DestinationType[];
  items?: OrderItemType[];
  subject?: string;
  reference?: string | null;
  /** See {@link CreateOrderInputType.initiated_by}; absent keeps the stored value. */
  initiated_by?: InitiatorRefType | null;
  version: number;
}

/** Input schema for updating an order. */
export const UpdateOrderInput: z.ZodType<UpdateOrderInputType> = z.object({
  uid: FirestoreId.optional(),
  counterparty: z.object({ uid: FirestoreId }).optional(),
  status: OrderStatus.optional(),
  tax_exempt: z.boolean().optional(),
  uid_store: FirestoreId.nullable().optional(),
  destinations: z.array(Destination).min(1, "At least one destination is required").optional(),
  // `.min(1)` — an order is born with its divider (api-cloudrun#1154). Absent
  // is still legal: `createOrder` seeds one divider per pair, `updateOrder`
  // leaves the stored items alone. An explicit `[]` is what is refused.
  items: z.array(OrderItem)
    .min(1, "An order carries at least its destination divider")
    .refine(
      (items) => leadingDividerViolations(items, "order", false).length === 0,
      { message: "First item must be a destination divider" },
    )
    .superRefine(checkZeroQuantityComponents)
    .superRefine(checkMixedBookingGrains)
    .optional(),
  subject: z.string().optional(),
  reference: z.string().nullable().optional(),
  initiated_by: InitiatorRefInput.nullable().optional(),
  version: z.int().min(0),
});

// ── Rental extension input ───────────────────────────────────────

/** One row of a rental extension: one leg-A row, every unit of it still out (ruling 348). */
export interface ExtendRentalLineType {
  /** The row's CURRENT path on leg A. */
  path: string[];
  /** Units to move onto leg B: every unit the row holds out. Stated so a row that moved since the client read it is refused. */
  quantity: number;
  /**
   * Which units stay out, on a `serialized` product: a canonical `UnitSet` of
   * exactly `quantity` numbers, each in leg A's booking `units.held` — or, up
   * to A's untracked `held` count (`breakdown.held − units.held.length`, a
   * conversion residue), a roster `unattributed_out` unit, as a check-in may
   * name one. Required
   * for a serialized product and refused for any other — the operator picks,
   * the server never infers (`api-cloudrun/.claude/plans/serial-tracking.md` D3).
   * Rows sharing one booking grain must pick disjoint units.
   */
  units?: number[];
}

/**
 * The body of `POST /orders/{uid}/extensions` — the customer keeps a leg's
 * rental units past its collection date (api-cloudrun#1235): one line, or every
 * line of the leg, each whole (ruling 348).
 *
 * A `z.object`, so an api older than a field STRIPS it: an api that does not
 * read `units` yet refuses a serialized product rather than mis-moving it.
 */
export interface ExtendRentalInputType {
  /** Leg A — the destination pair whose units the customer keeps. */
  uid_pair_from: string;
  /** Where the new leg is collected from; `null` is leg A's own collection endpoint. */
  collection: DestinationEndpointType | null;
  /** The new collection; it must be later than leg A's. */
  collection_start: string;
  /** Defaults to `collection_start`. */
  collection_end?: string | null;
  lines: ExtendRentalLineType[];
  /** The order's version, as for `PUT /orders/{uid}`. */
  version: number;
}

/** Zod schema for {@link ExtendRentalInputType}. */
export const ExtendRentalInput: z.ZodType<ExtendRentalInputType> = z.object({
  uid_pair_from: z.uuid(),
  collection: DestinationEndpoint.nullable(),
  collection_start: chicagoInstant(),
  collection_end: chicagoInstant().nullable().optional(),
  lines: z.array(
    z.object({
      path: z.array(z.string()).min(2),
      quantity: z.int().min(1),
      units: UnitSet.optional(),
    }).refine((l) => l.units === undefined || l.units.length === l.quantity, {
      message: "a line that names units names exactly `quantity` of them",
      path: ["units"],
    }),
  ).min(1),
  version: z.int().min(0),
});

/**
 * Body of `POST /orders/{uid}/extensions/{uid_pair}/undo` — undo a rental
 * extension while leg B is still exactly what it made. The server derives leg A
 * from B's `rebook_in` movements, never from the client.
 */
export interface UndoRentalExtensionInputType {
  /** The order's version, as for `PUT /orders/{uid}`. */
  version: number;
}

/** Zod schema for {@link UndoRentalExtensionInputType}. */
export const UndoRentalExtensionInput: z.ZodType<UndoRentalExtensionInputType> = z.object({
  version: z.int().min(0),
});

// ── Full document schemas ────────────────────────────────────────

/**
 * Line item price in the full order document (all fields required after server compute).
 *
 * - subtotal = `priceFromFormula(rates, counts, quantity)` — Σ tier
 *   `rate × quantity × num ÷ den`, each tier rounded once (purchases-as-documents
 *   Phase 2 ruling 8).
 * - subtotal_discounted = post-discount.
 * - total = subtotal_discounted + sum(taxes[].amount).
 *
 * A percent-of-total fee line states `base_percent` instead of a formula
 * ({@link checkLinePrice}).
 */
export interface OrderDocItemPriceType {
  /**
   * The formula the line priced by — `null` exactly on a percent-of-total fee.
   * A point-in-time snapshot: a formula is immutable once referenced.
   */
  price_formula: PriceFormulaRef | null;
  /**
   * The rates the line priced with, one per `rate_key` its formula names — the
   * snapshot the line OWNS (Q13): taken from the product for the line's pricing
   * date, overridable by the operator, never repriced by a later rate change.
   */
  rates: RateSnapshotType[];
  /**
   * The engine's exact tier counts, FROZEN when the line was priced (ruling 8):
   * the holiday list and the formula documents are editable and unversioned, so
   * recounting on read would move a sent document's money. With `rates`,
   * `quantity` and `discount` they reproduce the line's money from the line
   * alone. Derived by `priceDocument`; an extension section's line states the
   * days it ADDS, and a complete or canceled order's line keeps what it stored.
   */
  counts: TierCountType[];
  /**
   * The percent-of-total percentage, at 4dp — present on exactly the fee lines
   * that carry no formula, and absent everywhere else. See
   * {@link checkLinePrice}, which enforces the biconditional.
   */
  base_percent: number | null;
  replacement_cents: number | null;
  subtotal_cents: number;
  subtotal_discounted_cents: number;
  discount: DiscountType | null;
  taxes: PriceModifierType[];
  /**
   * **The tax this line would carry if the customer were not exempt.**
   *
   * ⚠️ It used to be the *product's* intrinsic tax, written once at line-build
   * time so that reverting a `tax_profile` override could restore `taxes` from
   * it. With the jurisdiction rule there is nothing to revert TO — the rule is
   * total and re-derived on every write — so `assignLineTaxes` is now the ONE
   * author of both fields and they cannot drift. What the field buys is that an
   * exempt document still records which tax it was exempt FROM.
   *
   * Optional: absent on documents written before the field existed.
   */
  taxes_base?: TaxRefType[];
  total_cents: number;
  /**
   * The line's stated GROSS over its `quantity`, before `discount` — a STATED
   * line (one-document-model ruling 189; `StatedCore`, `schemas/_line-money.ts`).
   * `null` is a RATE line, priced from `rates × counts`: every line stored
   * before ruling 189. Set, `subtotal_cents` is this total and the net is it
   * less `discount.amount_cents` (D7), and a quantity edit keeps the total.
   */
  stated_cents: number | null;
}

export const OrderDocItemPrice: z.ZodType<OrderDocItemPriceType> = z.strictObject({
  price_formula: PriceFormulaRefSchema.nullable().meta({ propagate: true }),
  // Merged WHOLE, like `charge_windows`: the entries carry no `uid`.
  rates: z.array(RateSnapshotSchema).meta({ shared: "value", propagate: true, label: "Rate" }),
  counts: z.array(TierCountSchema).meta({ derived: true }),
  base_percent: z.number().nullable().meta({ propagate: true }),
  // `.nullable()` and NOT defaulted: a null replacement means "this
  // line has no replacement value", which is not the fact `0` states, and
  // `checkItemContract`'s `forbidden` arm reads the difference.
  replacement_cents: z.int().nullable().meta({ column: true, label: "Replacement" }),
  // `xero: true` on the three keys the quote body prices a line from (F16), the
  // blocks tagged at the KEY as on the invoice line.
  subtotal_cents: z.int().meta({ column: true, label: "Subtotal", derived: true, xero: true }),
  subtotal_discounted_cents: z.int().meta({ column: true, label: "Discounted Subtotal", derived: true }),
  discount: Discount.nullable().meta({ label: "Discount", xero: true }),
  taxes: z.array(PriceModifier).meta({ label: "Tax", derived: true, xero: true }),
  // Labelled although nothing here is a column in its own right: `TaxRef`'s
  // `name` and `rate` ARE columns (the product catalog offers them), so every
  // key holding a `TaxRef` inherits two columns and needs to name them. Without
  // this the pre-override snapshot would collide with the live `taxes`.
  taxes_base: z.array(TaxRef).optional().meta({ label: "Base Tax", derived: true }),
  total_cents: z.int().meta({ column: true, label: "Total", derived: true }),
  // Appended LAST so no existing column moves (core CLAUDE.md § Display columns).
  ...StatedCore,
}).superRefine((price, ctx) => checkLinePrice(price, ctx));

/**
 * Line item in the full order document.
 *
 * `price` and `stock_method` are REQUIRED, and that is a statement about the
 * writers rather than a convenience: every one of the 9,303 line items in prod
 * (and in dev) carries both, because `buildOrderLineItem` resolves them off the
 * backing product doc — or off the `custom-` line's own payload — before it can
 * build anything at all. While they were optional, three call sites downstream
 * had to compensate for a shape no writer has ever produced: two `item.price!`
 * assertions, and a `"stock_method" in item` duck-type that answered "not a line
 * item" for a line item that merely omitted the field.
 *
 * `uid_delivery` / `uid_collection` are absent, matching the input arm. They
 * belong to the destination divider — 0 of 9,303 stored lines carry either key,
 * no writer has ever set one on a line, and both readers in
 * `@cfs/core/utils/orders` gate on `type === "destination"` before looking. The
 * FULFILLMENT line arm keeps its own pair: 9,304 prod rows carry an explicit
 * `null` there, so removing it would be a backfill, not a tightening.
 */
export interface OrderDocLineItemType {
  uid: string;
  type: DocLineItemTypeType;
  name: string;
  description: string;
  quantity: number;
  price: OrderDocItemPriceType;
  stock_method: StockMethodType;
  /** Required, `null` where no order number is stamped (ruling 204 Q1a). */
  order_number: number | null;
  /** Required, `null` where no order is stamped (ruling 204 Q1a). */
  uid_order: string | null;
  path: string[];
  inclusion_type: "default" | "mandatory" | "optional" | null;
  zero_priced: boolean | null;
  /** @see `LineItemCore.quantity_per_parent` (`schemas/_items.ts`) — the per-parent ratio, stamped at expansion. */
  quantity_per_parent: number | null;
  crms_id: number | null;
  /**
   * Revenue chart-of-accounts code, denormalized from the product at write time
   * — **where the line's income posts in Xero**.
   *
   * ⚠️ It decided taxability until 2026-08-20 (`isTaxableCoa` in
   * `@cfs/core/utils/orders`, now retired); everything below is the history of
   * that gate, kept because it is what the field was added for.
   *
   * **It was absent on every line written before `10.0.0-beta.120`** (the
   * 2026-10-28 migration filled them) — which is api-cloudrun#421 tail 3, and the
   * reason this field exists. `isTaxableCoa`
   * treats an absent COA as *taxable* (unknown means unknown, and the engine may
   * only remove tax from a line it can positively identify), so while an order
   * line carried no COA the gate was **inert for the entire order corpus**: CFS
   * taxed delivery, labour and pass-through lines on the order while the Xero
   * quote push (which resolves from the product) sent `TaxType: NONE` and the
   * resulting invoice (which stores a product-resolved COA) charged nothing.
   * Measured on prod 2026-08-03: 16 lines / 9 orders / $453.50 of tax an invoice
   * would not carry. Order #563 and its invoice #1978 disagreed by exactly the
   * $67.50 that invoice's own repair had already stripped.
   *
   * **Operator-settable since the line-tracking-uid campaign, reversing
   * api-cloudrun#409.** #409 kept this off the INPUT because a client-sent value
   * round-tripped a stale COA into the taxability decision; that reason died with
   * `isTaxableCoa` (api-cloudrun#596), and the field is now purely an
   * `AccountCode`. The input accepts it, and api-cloudrun's `lineDenorms` decides
   * it: a missing key keeps the stored value, `null` resets it to the product's,
   * a value sets it. A line built from a product starts at the product's.
   *
   * **Required + nullable, and SHARED with the invoice line** — see
   * `LedgerPostingCore` (`schemas/_items.ts`), which declares it once for both
   * priced grains and makes it propagate order → invoice. Every stored order line
   * states it since the 2026-10-28 migration; `null` on a custom line.
   */
  ledger_account: COACodeType;
  /**
   * The `tracking-categories` document this line reports under — **a bare uid,
   * with no stored name** (see `LedgerPostingCore`). Starts at the product's
   * `uid_tracking_category`; `null` on a custom line, on a kit component (whose
   * catalog row carries no category until the server stamps the product's), and
   * on a product with none. Settable on the input exactly as `ledger_account` is.
   */
  uid_tracking_category: string | null;
  /**
   * The `taxes-classes` document this line is taxed as — **snapshotted from the
   * product at build**, the way `type` is, and carried forward on items
   * rebuilds. Server-resolved, never on input. (api-cloudrun#993)
   *
   * **Required.** Every stored priceable line carried it after the 2026-09-15
   * backfill (census 0 absent / 0 null in both envs), and the API stamps it on
   * every build: the product's class, else the active class defaulting the
   * line's type — which `validateTaxSetup` (`missing_type_default`) guarantees
   * exists, so the stamp cannot be null.
   */
  uid_tax_class: string;
  /**
   * An operator's per-line class override (the D365 per-line item sales tax
   * group override). `null`/absent follows `uid_tax_class`. Kept separate from
   * the snapshot so a product re-class reaches live lines without clobbering an
   * override, and so an override is visible as one.
   *
   * It replaced the retired `taxed_as` type override: the 2026-09-15 backfill
   * translated `taxed_as: "none"` into the Non-Taxable class here.
   */
  uid_tax_class_override: string | null;
  /**
   * Set on a mid-rental EXCHANGE LINE: the DAMAGED rows this one goes
   * out against, with how many units each — see `ExchangedForList`. Only valid
   * on a row under a pair carrying `exchange`, naming rows on that pair's parent
   * leg ({@link checkExchangedFor}).
   *
   * ⭐ **Authored on the order so sales can stage an exchange** (api-cloudrun#1114):
   * the customer reports the damage, the exchange is added here, and it reaches the
   * fulfillment like any other line. Before this the field lived on the
   * fulfillment alone, so an order-authored exchange sent its trip but could not say
   * which unit it replaced — the checkout rider marked nothing damaged.
   *
   * ⚠️ **`shared: "value"`, not `propagate: true`** — the entries carry no `uid`,
   * so the classifier cannot walk them as rows; the list is taken or kept whole,
   * exactly as `charge_windows` is. Merged by hand in api-cloudrun's
   * `mergeLineItem` (three-way, and a custody-frozen row keeps its stored value,
   * because the list decides which UNITS the rider moves). The paths are ORDER
   * paths, re-pointed across every rebuild by `repointExchangedFor`
   * (`@cfs/core/utils/substitutions`). An entry naming a row the document no
   * longer carries is KEPT — a difference to surface, not a defect to fix.
   *
   * The invoice does not carry it: `projectOrderItemToInvoiceItem` picks its keys.
   *
   * Stored as `replaces` until api-cloudrun#1147 renamed it (backfilled
   * 2026-10-01; prod and dev held no exchange row).
   *
   * `[]` on every line that is not an exchange (ruling 204: a list's empty value
   * is `[]` and the key is required). A refine reads a CLAIM as `length > 0`.
   */
  exchanged_for: ExchangedForEntryType[];
}

// Un-annotated so `_zod.propValues` survives for `z.discriminatedUnion` below;
// the annotated public alias is exported immediately after. `z.enum(...)` is
// inlined rather than reusing `DocLineItemTypeEnum` for the same reason — the
// shared const carries a `z.ZodType<…>` annotation that erases the literals.
// See `_dividers.ts` for the full rationale.
const OrderDocLineItemInner = z.strictObject({
  // 🔴 **SPREAD, not per key** — `uid`, `name`, `description`, `quantity`, `path`
  // and `zero_priced` are the six fields all three grains share, one instance
  // each, from `_items.ts`. The spread puts them in one canonical order at the
  // head of every grain, which is the point: it is what makes a grain that
  // OMITS one a compile error rather than something only a test can see.
  // `tests/item-shape-parity.test.ts` still holds the SHADOWING case, which no
  // spread can catch.
  type: z.enum(DOC_LINE_ITEM_TYPES).meta({ column: true, label: "Type", propagate: true }),
  ...LineItemCore,
  price: OrderDocItemPrice,
  // Required for every line type, `transaction_fee` included — a fee holds no
  // stock, which `"none"` says exactly (1,533 prod lines already use it). That
  // keeps the fee an ordinary line item, which is the whole point of W1's
  // collapse of the separate fee arm, rather than earning it a contract axis.
  stock_method: StockMethodEnum.meta({ column: true, label: "Stock Method", propagate: true }),
  // Required with `null` (ruling 204 Q1a): stamped on every line in both
  // projects at the window, `.nullable()` by owner ruling.
  order_number: z.int().nullable().meta({ column: true, label: "Order #", propagate: true }),
  uid_order: FirestoreId.nullable().meta({ propagate: true }),
  inclusion_type: z.enum(INCLUSION_TYPES_NULLABLE).nullable().meta({ column: true, label: "Inclusion" }),
  // `propagate: false` — the CRMS line id is a different record on each document.
  // Untagged since 6e-0b4 K2.2: the quote body looks a line's product up by `uid`.
  crms_id: z.int().nullable().meta({ propagate: false }),
  // The account + the tracking category — one declaration shared with the
  // invoice line (`_items.ts`), both `propagate: true`. That reverses
  // manager#309's `propagate: false`: the invoice follows its order line on both
  // until an operator overrides one there, by the ordinary three-way merge.
  ...LedgerPostingCore,
  ledger_account: ReceivableLedgerAccount,
  // The class snapshot + the operator's class override — one declaration
  // shared with the invoice line (`_items.ts`).
  ...LineTaxCore,
  // Required, `[]` on a line that is not an exchange (ruling 204). See the
  // interface docblock.
  exchanged_for: ExchangedForList.meta({ shared: "value" }),
}).superRefine(checkItemContract).superRefine(checkZeroPricedAmount).superRefine(checkFormulaLineMoney);

export const OrderDocLineItem: z.ZodType<OrderDocLineItemType> = OrderDocLineItemInner;

/** Destination divider item in the order document items array. */
export interface OrderDocDestinationItemType {
  uid: string;
  type: "destination";
  name: string;
  path: string[];
  description: string;
}

/** Destination divider in items array. */
export const OrderDocDestinationItem: z.ZodType<OrderDocDestinationItemType> = DestinationDividerArm;

/** Group divider in items array. */
export interface OrderDocGroupItemType {
  uid: string;
  type: "group";
  name: string;
  path: string[];
  description: string;
}

export const OrderDocGroupItem: z.ZodType<OrderDocGroupItemType> = GroupDividerArm;

/**
 * Union of all item types in the document — discriminated on `type`.
 *
 * There is exactly ONE claimant per discriminator value, which is what makes
 * the discrimination possible at all. `transaction_fee` used to be claimed
 * twice — once by `DOC_LINE_ITEM_TYPES` here and once by a separate
 * `OrderDocTransactionFeeItem` arm carrying a `PriceModifier` instead of an
 * `OrderDocItemPrice` — and Zod answers a duplicate discriminator with a bare
 * `Error`, not a `ZodError`, so `safeParse` could not trap it. A fee is now an
 * ordinary line item whose `price.base_percent` makes it percent-of-total; the
 * per-document rollup (`totals.transaction_fees`) keeps the `PriceModifier`
 * shape, because that IS a rate-and-amount summary rather than a line.
 */
export const OrderDocItem: z.ZodType<OrderDocItemType> = z.discriminatedUnion("type", [
  OrderDocLineItemInner,
  DestinationDividerArm,
  GroupDividerArm,
]);

/** Union of all item types stored in the order document. */
export type OrderDocItemType = OrderDocLineItemType | OrderDocDestinationItemType | OrderDocGroupItemType;

/**
 * Type guard that narrows an order doc item to a line item (excludes
 * destination/group dividers). Sound: every non-divider `type` is now backed by
 * exactly one shape, so the narrowing cannot hand a caller a `price` of the
 * wrong kind.
 */
export function isLineItem(item: OrderDocItemType): item is OrderDocLineItemType {
  return isLineItemType(item.type);
}

/**
 * Narrows an order doc item to one the fulfillment carries — the `fulfillable`
 * axis, which additionally excludes `transaction_fee`, `replacement` and
 * `surcharge`.
 *
 * Lives beside {@link isLineItem} because the two are constantly confused: a fee
 * is a line (it is billed) and is not fulfillable (the warehouse has nothing to
 * do for it). The same holds for a replacement and a surcharge.
 * `isFulfillableItemType` alone cannot do this job — a type predicate on
 * `item.type` narrows the property, not the union — which is why both
 * `services/fulfillment.ts` and `services/fulfillmentEdits.ts` had grown their
 * own item-level copy.
 *
 * The narrowing is deliberately imprecise in the same way `isLineItem` is: it
 * reports `OrderDocLineItemType`, whose `type` still nominally includes
 * `transaction_fee`. Every field a caller reads after this guard is shared
 * across all line types, so the imprecision costs nothing.
 */
export function isFulfillableItem(item: OrderDocItemType): item is OrderDocLineItemType {
  return isFulfillableItemType(item.type);
}

/**
 * Denormalized organization snapshot on the order document.
 *
 * Was a hand-maintained literal one field short of the invoice's — no
 * `tax_profile`, which is the whole of api-cloudrun#486. Now the shared
 * {@link DocumentOrganizationSnapshot}; see its docstring for the union taken
 * on the two fields the three copies disagreed about.
 */
const OrderDocOrganization = DocumentOrganizationSnapshot;

/** Order totals. */
/**
 * The six totals fields an order and an invoice declare identically.
 *
 * ⭐ **Referenced PER KEY, not spread — and unlike `DestinationPairCore` above,
 * that was forced.** The shared fields are contiguous in both grains, but their
 * internal order differs: `discount_amount_cents` is FIRST on the order and
 * THIRD on the invoice. A schema's key order is its Firestore-surface column
 * order (`getFirestoreColumns` walks the shape), so `{ ...TotalsCore, … }` would
 * move that column on whichever grain did not supply the ordering — an
 * operator-visible change wearing a refactor's clothes. Same answer as the line
 * item in `_items.ts`, same reason, and the opposite answer to the destination
 * pair. **Contiguity is not the test; agreement on ORDER is.**
 *
 * 🔴 **So the anti-drift guarantee lives in `tests/totals-parity.test.ts`, not in
 * the syntax.** A per-key reference cannot stop a grain re-declaring a field
 * inline any more than a spread can stop one shadowing it; only instance
 * identity (`shape[k] === TotalsCore[k]`) sees either. Structural equality would
 * NOT do — `z.globalRegistry` is keyed on the instance, so a separately-declared
 * twin carries none of these `.meta()` annotations and every heading below would
 * silently vanish from the tables.
 *
 * ⚠️ **`replacement_total_cents` being INITIATOR-only is correct, not a gap.**
 * An invoice price has no `replacement_cents`, so an invoice structurally cannot
 * compute one; an order line and a purchase's subrent line both state one. Written
 * down because it reads like an omission.
 *
 * ⚠️ **Not on the `@cfs/core/schemas` barrel**, for the same reason as
 * `DestinationPairCore`: no consumer assembles a totals object from parts, and
 * publishing the parts publishes a second way to spell one.
 */
export const TotalsCore: {
  discount_amount_cents: z.ZodType<number>;
  subtotal_cents: z.ZodType<number>;
  subtotal_discounted_cents: z.ZodType<number>;
  taxes: z.ZodType<PriceModifierType[]>;
  transaction_fees: z.ZodType<PriceModifierType[]>;
  total_cents: z.ZodType<number>;
} = {
  discount_amount_cents: z.int().meta({ column: true, label: "Discount" }),
  subtotal_cents: z.int().meta({ column: true, label: "Subtotal" }),
  subtotal_discounted_cents: z.int().meta({ column: true, label: "Discounted Subtotal" }),
  taxes: z.array(PriceModifier).meta({ label: "Tax" }),
  transaction_fees: z.array(PriceModifier).meta({ label: "Transaction Fee" }),
  total_cents: z.int().meta({ column: true, label: "Total" }),
};

export interface OrderDocTotalsType {
  discount_amount_cents: number;
  subtotal_cents: number;
  subtotal_discounted_cents: number;
  taxes: PriceModifierType[];
  transaction_fees: PriceModifierType[];
  total_cents: number;
  replacement_total_cents: number;
}

/**
 * The initiator's totals, one shape on both sides (one-document-model ruling 33,
 * D5): the order's and the purchase's `totals`. On a purchase `taxes` and
 * `transaction_fees` are always `[]` (the payable side is exempt and has no fee
 * line) and `replacement_total_cents` sums its subrent lines' replacements.
 */
export type InitiatorTotalsType = OrderDocTotalsType;

// Key order is this grain's own and is preserved exactly — see `TotalsCore`.
/** Zod schema for {@link InitiatorTotalsType}; not on the barrel, as `TotalsCore` is not. */
export const InitiatorTotals: z.ZodType<InitiatorTotalsType> = z.strictObject({
  discount_amount_cents: TotalsCore.discount_amount_cents,
  subtotal_cents: TotalsCore.subtotal_cents,
  subtotal_discounted_cents: TotalsCore.subtotal_discounted_cents,
  taxes: TotalsCore.taxes,
  transaction_fees: TotalsCore.transaction_fees,
  total_cents: TotalsCore.total_cents,
  // Initiator-only, and correctly so: an invoice price has no `replacement_cents`.
  replacement_total_cents: z.int().meta({ column: true, label: "Replacement Total" }),
});

/**
 * Full order document schema (Firestore document shape).
 * Used for validation before writing to Firestore.
 */
export interface Order {
  uid: string;
  number: number;
  status: OrderStatusType;
  counterparty: DocumentOrganizationSnapshotType;
  destinations: DocDestinationType[];
  items: OrderDocItemType[];
  // `tax_profile` was DELETED from this interface (#596). Its docblock
  // outlived it here until 2026-08-22, describing a `getEffectiveProfileTax`
  // precedence scan for a field with nothing beneath it.
  /**
   * This order's exemption, or `null` to inherit the organization's.
   *
   * ⚠️ **Exemption is STICKY**: the rule is `org.tax_exempt || doc.tax_exempt
   * === true`, never `doc ?? org`. A `false` here must not un-exempt an exempt
   * customer — that is a legal fact about the buyer, not a per-order choice.
   * Which is why the type is `boolean | null` and not `boolean`: `null` is
   * "inherit", `true` is "exempt this document too", and `false` is "this
   * document asserts nothing", NOT "tax this exempt customer".
   *
   * Splitting this out of `tax_profile` is what lets an exempt customer still
   * carry a jurisdiction — the welded enum gives a document exactly one of the
   * two facts.
   *
   * Optional through api-cloudrun#409 Phase 1.
   */
  tax_exempt?: boolean | null;
  /**
   * Which store this order sells FROM — the origin for Illinois origin
   * sourcing. `null`/absent means the `default: true` store.
   *
   * ⚠️ **Not `booking.uid_store`**, which is per-line and records which store's
   * stock filled that line (`storeAllocation`). Origin sourcing is a property
   * of the DOCUMENT, and the two answer different questions.
   *
   * Optional through api-cloudrun#409 Phase 1.
   */
  uid_store?: string | null;
  totals: OrderDocTotalsType;
  invoices: Array<{ uid: string; number: number; status: InvoiceStatusType }>;
  query_by_invoices: string[];
  /**
   * The AR credit notes that credit this order — `{ uid, number, status }`, the
   * twin of {@link invoices} (one-document-model ruling 32). One author per
   * write path (`convergeOrderCreditNoteRefs` in api-cloudrun), converged by
   * compare-and-set OUTSIDE the credit note's transaction (two writers on one
   * order deadlocked inside it, api-cloudrun#1293), with an eventarc backstop on
   * `credit-notes`. A note names this order when its `query_by_sources` carries
   * `orders:<uid>` (`deriveCreditNoteSources`, `schemas/credit-note.ts`).
   *
   * Required since the 6e-0a backfill (2026-11-11) stated it on every stored
   * order, in prod, dev and the api suite's `test` database; a new order is born
   * with `[]`.
   */
  credit_notes: Array<{ uid: string; number: number; status: CreditNoteStatusType }>;
  /** Uid list of {@link credit_notes}, for `array-contains` and point-gets. */
  query_by_credit_notes: string[];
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
   * Roll-up of breakdown across all bookings on this order. Mirrors the keys
   * of `booking.breakdown` but
   * aggregated along the order axis. Maintained incrementally by booking
   * writes (createOrder seeds it; updateBooking applies a delta).
   *
   * Invariant: sum of all values === sum of `booking.quantity` across the
   * order's bookings. ⚠️ Completion is NOT read off this roll-up: it is judged per
   * booking (`isOrderBookingsClosed`), because whether `held` closes depends on
   * the line type.
   */
  bookings_breakdown: BookingBreakdown;
  /**
    * The CRMS opportunity id, or `null` for an order CFS created itself.
    *
    * Required and NULLABLE, which is the whole distinction: `null` is a real
    * answer ("no CRMS twin") and absence was not. `createOrder`
    * (`api-cloudrun/src/services/orders.ts`) writes an explicit `null`, and
    * every one of **995 prod and 995 dev orders carries the key** (measured
    * 2026-08-23 by `orderBy(field)` key-presence — see CLAUDE.md § "Is a field
    * dead?" — with 0 nulls, because the whole live corpus is CRMS-authored).
    *
    * ⚠️ Contrast {@link crms_status} directly below, which is 995/995 for the
    * same reason and is NOT required, because the reason differs.
    */
  crms_id: number | null;
  /**
   * ⚠️ **995 of 995 in both environments, and it must stay optional.** That
   * number is a fact about the GENERATOR, not about the document: the only
   * writer in the repo is the CRMS opportunity webhook
   * (`api-cloudrun/src/services/webhooks/opportunity.ts`, since deleted), and `createOrder`
   * sets it nowhere. Every stored order carries it because every stored order
   * came from CRMS — a natively created one has no key at all, so requiring it
   * would 400 the native create path the first time it ran.
   *
   * Same shape as `cards.destination`/`organization`: a machine-generated
   * corpus proves what the generator does, never what the document permits.
   * And CRMS is being retired, so the native path is the future one.
   */
  crms_status?: string;
  /**
   * Required, non-nullable, and the SAME declaration as `Invoice.subject` and
   * `Fulfillment.subject` — `""` is "no subject" at all three grains
   * (core#97 increment 3, 2026-09-09).
   *
   * ⚠️ **The `?` and the `.default("")` went together, and both were wrong for
   * the same reason.** A `.default()` is inert on a write —
   * `validateBeforeWrite` discards `result.data` — so its only effect here was
   * to widen the accepted set to include an ABSENT key, which is the state that
   * yields `undefined` from `docData<T>`. Every stored order already carries
   * it: **1,020 of 1,020 in prod and dev, 0 absent, 0 null** (2026-09-09), and
   * `createOrder` writes a literal `subject: ""` while `updateOrder` only ever
   * assigns a string. Nothing produced the absence the declaration allowed.
   *
   * ⚠️ `getInitialValues` is unaffected — its `case "string"` already returns
   * `""`, which is the value the dropped `.default()` named. Verified as a
   * byte-identical dump of all three document schemas' seeds.
   *
   * `UpdateOrderInputType.subject` stays `.optional()`: a CLIENT may omit it.
   * Normalize at the writer, require at storage.
   */
  subject: string;
  reference: string | null;
  /**
   * The order's live Xero Quote id, `null` until `xeroQuotes.ts` creates or
   * recovers one. Required (no `?`) as of core#95 batch 16 — `createOrder`
   * now states `xero_id: null` explicitly, matching `reference`'s own
   * `|| null` pattern above.
   */
  xero_id: string | null;
  /**
   * Required. Every order is born with a default thread — `createOrder` stamps
   * `orderThreadDoc.uid` in the same transaction that writes the order — and
   * **995 of 995 in prod and dev carry the key** (2026-08-23, `orderBy`
   * key-presence). The `?` described a document no writer can produce.
   */
  uid_thread: string;
  version: number;
  /**
   * Who created this order — optional, and paired with an `updated_by` twin
   * declared below.
   *
   * ⚠️ **This docstring used to say the twin was "deliberately absent", citing
   * api-cloudrun#407, and it stayed saying so after the field shipped on
   * 2026-09-04.** It is the paragraph a reader hits FIRST, ~130 lines above the
   * field it denied the existence of, so it read as current intent while being
   * flatly contradicted by the schema — the "a stale plan reads as current
   * intent" failure, one level down in a docstring.
   *
   * The original ruling was sound while it held: `orders` was the most
   * machine-written collection in the system (holiday recompute, the draft
   * fan-out, calendar, the Xero and CRMS sweeps), corpus-wide
   * **15,885 of 16,046 prod ActorRefs already named a bot**, and a second field
   * reading "Cloud Task Worker" on almost every order is worse than no field.
   * **CRMS being switched off expired that reasoning** — see `updated_by`'s own
   * docstring below for the measurement that retired it.
   *
   * Optional because it is **not backfilled**. Every historical order is
   * CRMS-authored, so a backfill could only write `crms-bot`, i.e. the field
   * would ship saying "we don't know" on 100% of the corpus. Absent means
   * absent.
   *
   * ⚠️ **The `null` arm is load-bearing, not decoration.** `getInitialValues`
   * recurses INTO an `optional` rather than skipping it, so a bare
   * `ActorRef.optional()` seeds an object with an empty `uid`, which `ActorRef`
   * then rejects (`min(1)`). That seed is not a test detail: manager
   * builds its order draft from `getInitialValues(OrderSchema)`
   * (`src/stores/orders.ts`), and api's invoice and credit-note suites spread it
   * into orders they WRITE. `nullable` makes `resolveField` yield `null`, which
   * every one of them can store. `comment.ts`'s `deleted_by` is the precedent
   * for a nullable ActorRef.
   */
  /**
   * The CONTACT who initiated this order, or `null` when nobody recorded it —
   * beside `created_by`, the USER who entered it. It decides Own access, so the
   * fulfillment copies it unconditionally and cannot override it
   * (`propagate: false`; the custody writer projects it), and it is folded into
   * `query_by_contacts` so a contact merge finds and moves it.
   *
   * Required: backfilled `null` in the customer-access window (2026-12),
   * filled in for old orders later where a source can show who it was.
   */
  initiated_by: InitiatorRefType | null;
  created_by?: ActorRefType | null;
  /**
   * Who last changed this order — **optional and nullable for exactly the same
   * reasons as `created_by` above, and added 2026-09-04 because the reason it
   * was absent expired.**
   *
   * The original ruling (api-cloudrun#407) was that a field reading
   * "Cloud Task Worker" on almost every order is worse than no field, and it
   * was right while CRMS authored the corpus. **CRMS is switched off**: the
   * last order-rebuilding `opportunity` webhook reached prod on
   * 2026-09-03 20:00 UTC and the last CRMS webhook of any kind on
   * 2026-09-04 15:00 UTC, against ~48 opportunity/day before that. Orders are
   * operator-authored from here, and the ~47 human `PUT /orders/{uid}` a week
   * that were already happening had nowhere to record who made them.
   *
   * ⚠️ **Not backfilled, and it must not be.** Every historical order is
   * CRMS-authored, so a backfill could only write `crms-bot` — the field would
   * ship saying "we don't know" on the whole corpus, which is the exact defect
   * `created_by` avoids. Absent means absent.
   *
   * ⚠️ **The `null` arm is load-bearing** — same trap as `created_by`:
   * `getInitialValues` recurses INTO an `optional`, so a bare
   * `ActorRef.optional()` seeds an object with an empty `uid` and `ActorRef`
   * (`min(1)`) then rejects it.
   *
   * ⚠️ **Adding the KEY is not the free half of expand/migrate/contract.**
   * `OrderSchema` is a `z.strictObject`, so a build that does not declare this
   * field REFUSES any document carrying it. Nothing writes it yet, which is
   * what makes this schema change safe on its own — **the first writer may only
   * land once the manager is deployed on a core that declares it**
   * (api-cloudrun#782 is the same class, measured at 9,214 documents).
   */
  updated_by?: ActorRefType | null;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/** Zod schema for the full order Firestore document. */
export const OrderSchema: z.ZodType<Order> = z.strictObject({
  // ── `propagate: false` / `derived: true` ──
  // Read by `classifySharedFields` (`utils/shared-fields.ts`), which decides how
  // the order → invoice / fulfillment sync treats every key the documents share.
  // `propagate: false` marks a HOMONYM: the downstream document carries the same
  // key with a different meaning (its own uid, number, status, Xero record).
  // `derived: true` marks a key a derivation writes, so the sync recomputes it
  // rather than comparing it. A tag on either schema counts; these live on the
  // order because the order is the source of every sync.
  uid: FirestoreId.meta({ propagate: false }),
  number: z.int().meta({ column: true, label: "#", linkTo: "orderDetail", propagate: false, xero: true }),
  status: OrderStatus.meta({ column: true, label: "Status", propagate: false }),
  counterparty: OrderDocOrganization.meta({ label: "Organization", propagate: true }),
  destinations: z.array(DocDestination).min(1).superRefine(checkExchangePairs),
  // "Item" prefixes every column under here, which is what keeps
  // `items.price.taxes.rate` ("Item Tax Rate") distinct from the order-level
  // `totals.taxes.rate` ("Tax Rate") — the same field shape at two depths.
  // `.min(1)`: every order carries at least its destination divider, and the
  // FIRST row is that divider (`checkLeadingDivider("order")` below). Together
  // they make the old divider-less single-entry shape unrepresentable
  // (api-cloudrun#1154; 0 stored violators in either project, 2026-09-28).
  items: z.array(OrderDocItem).min(1).meta({ label: "Item" })
    .superRefine(checkZeroPricedComponents)
    .superRefine(checkZeroQuantityComponents)
    .superRefine(checkMixedBookingGrains),
  // Present but NULLABLE, not optional — `null` is a value meaning "inherit the
  // organization's profile", so it has to be stored rather than absent. Still
  // no `.default()`: one never materializes on a write (see the note in
  // `product.ts`), and the Typesense config declares the field required.
  // `tax_profile` was DELETED here — api-cloudrun#596 item 3's contract third,
  // applied to prod (2,317 documents) and dev on 2026-08-22. The three steps
  // were forced, not ceremonial: every write validates the FULL document and
  // this is a `z.strictObject`, so a schema that has dropped the key REJECTS
  // every stored document still carrying it. Optional → empty storage → delete.
  // ⚠️ **Nullable AND optional, where the ORGANIZATION's twin is a plain
  // optional boolean — and the asymmetry is deliberate.** On a document `null`
  // is the meaningful "asserts nothing, inherit the customer's" value, and
  // `undefined` is every order written before #409 Phase 1. A customer has no
  // one to inherit from, so its axis needs no third state.
  //
  // This is why `getInitialValues` seeds `null` here and `false` there, and why
  // the fold is `org.tax_exempt || doc.tax_exempt === true` rather than
  // `doc ?? org`: a `false` on the document must not un-exempt an exempt
  // customer.
  tax_exempt: z.boolean().nullable().optional().meta({ column: true, label: "Tax Exempt", propagate: true }),
  // No `column: true` — `display-columns.test.ts` bans a heading ending in "Uid".
  // 0 of 995 prod orders carry the KEY (2026-08-23) — expected mid-migration,
  // not dead. `null`/absent already means the default store, and
  // `api-cloudrun/src/lib/locationIntegrity.ts` reasons about exactly that.
  uid_store: FirestoreId.nullable().optional().meta({ propagate: true }),
  totals: InitiatorTotals.meta({ derived: true }),
  invoices: z.array(z.strictObject({
    uid: FirestoreId,
    number: z.int().meta({ column: true, label: "#" }),
    status: InvoiceStatusEnum.meta({ column: true, label: "Status" }),
  })).meta({ label: "Invoice" }),
  query_by_invoices: z.array(z.string()).meta({ derived: true }),
  // 6e-0a (ruling 32): required once the backfill stated it everywhere.
  credit_notes: z.array(z.strictObject({
    uid: FirestoreId,
    number: z.int().meta({ column: true, label: "#" }),
    status: CreditNoteStatusEnum.meta({ column: true, label: "Status" }),
  })).meta({ label: "Credit Note" }),
  query_by_credit_notes: z.array(FirestoreId).meta({ derived: true }),
  query_by_items: z.array(z.string()).meta({ derived: true }),
  query_by_contacts: z.array(z.string()).meta({ derived: true }),
  query_by_destinations: z.array(FirestoreId).meta({ derived: true }),
  query_by_dates: z.array(z.string()).meta({ derived: true }),
  // Derived from `CUSTODY_STAGES`, so a new booking key reaches the
  // roll-up; no column meta, because the roll-up is not a table column.
  bookings_breakdown: breakdownObjectSchema(() => z.number(), "strict"),
  crms_id: z.int().nullable().meta({ propagate: false }),
  // NOT tightened — see the interface. 995/995 is a fact about the CRMS
  // webhook, the only writer; `createOrder` stamps no `crms_status` at all.
  crms_status: z.string().optional(),
  // 🔴 **`mask`, reversing core#35 — on a MEASUREMENT, not a re-reading.** That
  // issue weighed `subject` as a dictionary candidate and ruled the order /
  // invoice / booking / fulfillment ones business labels, which they mostly are.
  // Measured 2026-09-05 against prod: **8 of 100 consecutive orders carry a
  // literal street address here** (an origin-to-destination pair typed by an
  // operator). Both things are true at once — it IS a label and operators DO
  // type shoot addresses into it — so this is a judgement about acceptable
  // exposure rather than a defect with a correct answer, and the owner made it.
  //
  // ⚠️ Same shape as `DestinationDividerArm.name` one file over: a field whose
  // NAME is innocuous and whose CONTENTS sometimes are not. The dictionary asks
  // what a field is called; the hazard is what it holds.
  //
  // ⚠️ Known give-back, deliberately accepted: `fixturePiiStrategy.fakeForMask`
  // shape-detects 2-3 alphabetic tokens as a person, so a subject like
  // `3100 W Fillmore St` will be faked as a person's name until that detection
  // is fixed (api-cloudrun#778 is open on exactly that machinery). A
  // plausible-but-wrong fake reads as sanitized, which is why this is written
  // down rather than left to be rediscovered.
  //
  // Bare `z.string()` — the dropped `.default("")` is core#97 increment 3; the
  // interface above carries the census and the reason.
  subject: z.string().meta({ pii: "mask", column: true, label: "Subject", linkTo: "orderDetail", propagate: true, xero: true }),
  // Bare `.nullable()` — the dropped `.default(null)` is core#95 batch 10.
  // 1,022 of 1,022 in both projects already carry the key (`createOrder`
  // writes `reference: orderData.reference || null` and `updateOrder` only
  // ever assigns a string-or-null), so nothing produced the absence the
  // declaration allowed.
  reference: z.string().max(255).nullable().meta({ column: true, label: "Reference", linkTo: "orderDetail", propagate: true, xero: true }),
  xero_id: XeroId.nullable().meta({ propagate: false }),
  uid_thread: ThreadId.meta({ propagate: false }),
  version: z.int().min(0).default(0).meta({ propagate: false }),
  // Both actor fields — see the interface for why each is optional rather than
  // backfilled, and why `updated_by` arrived only once CRMS was switched off.
  // They put `orders` into the user-rename cascade, which is safe ONLY because
  // api-cloudrun's `ORDER_FANOUT_EXCLUDED_FIELDS` already refuses both names —
  // and it listed `updated_by` before this field existed, precisely so adding it
  // would be a schema change rather than a schema change plus a guard nobody
  // remembers to write. `api-cloudrun/tests/unit/actorRefPaths.test.ts` asserts
  // every order ActorRef path appears in that set, so the two cannot drift.
  // `propagate: false`: the custody writer copies it UNCONDITIONALLY (it decides
  // access, so a fulfillment cannot override it) — the way `number` and `status`
  // already reach the projection, not through the three-way merge.
  initiated_by: InitiatorRef.nullable().meta({ column: true, label: "Initiated By", propagate: false }),
  created_by: ActorRef.nullable().optional().meta({ column: true, label: "Created By", propagate: false }),
  updated_by: ActorRef.nullable().optional().meta({ column: true, label: "Updated By", propagate: false }),
  created_at: TimestampFields.created_at.meta({ propagate: false }),
  updated_at: TimestampFields.updated_at.meta({ propagate: false }),
}).superRefine(checkStoredEndpoints).superRefine(checkDestinationJoin).superRefine(checkExchangedFor)
  .superRefine(checkLeadingDivider("order")).superRefine(checkCollectionLegs)
  .superRefine(checkEndpointMirrors).meta({
  title: "Order",
  collection: "orders",
  displayDefaults: {
    columns: ["number", "counterparty.path", "subject", "status"],
    filters: { status: [] },
    sort: { column: "number", direction: "desc" },
  },
}) as z.ZodType<Order>;

// ── Shared utility types ─────────────────────────────────────────

/**
 * A consolidated line item — aggregated quantity and price for display.
 * Used by consolidateItems() in utilities and the manager app.
 */
/**
 * One (product) row of an order's lines, consolidated across every line naming
 * that product. The seed a `bookings` document is built from.
 *
 * 🔴 **It carries NO MONEY, and that is the point of api-cloudrun#922.** It used
 * to emit `total_price_cents` and a lossy `unit_price_cents` denorm beside it,
 * which is what put money on `bookings` at all. Owner ruling 2026-09-07: those
 * fields come off the collection. Removing them from HERE is what stops the
 * writer, and the compiler is what finds every site that was consuming them.
 */
export interface ConsolidatedItemType {
  uid: string;
  name: string;
  type: string;
  quantity: number;
  stock_method: string;
  /**
   * `null` for a top-level (non-component) row; else the 12-hex component
   * signature (`@cfs/core/utils/booking-id`'s `componentSignatureHash`) that
   * disambiguates this row from another occurrence of the same product
   * elsewhere in the order — `consolidateItems` now groups on
   * `(uid, component_signature_hash)`, not bare `uid`, so a standalone unit
   * and a kit-component occurrence of one product are two rows here too.
   */
  component_signature_hash: string | null;
}

/**
 * Path context for an item — which destination and group it belongs to.
 * Used by getGroupPath() in utilities and consumed by the manager app.
 */
export interface GroupPathType {
  destination: string | null;
  group: string | null;
  /** The parent product's UID — `null` for a non-component. Not a row identity: two copies of one kit share it. */
  product: string | null;
  /**
   * The parent product's full `path` — `null` for a non-component. The row
   * identity `product` is not: one kit standalone and nested in another kit in
   * one group are two parents with one uid (core#129), so a collapse or lookup
   * keyed on `product` treats them as one.
   */
  productPath: string[] | null;
}
