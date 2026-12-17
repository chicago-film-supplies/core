/**
 * Booking document schema — Firestore collection: `bookings`, BOTH ladders.
 *
 * One collection holds an order's bookings (`ladder: "outbound"`) and a
 * purchase's (`ladder: "inbound"`), custody unification W2 step C13 (ruling
 * 233; `api-cloudrun/.claude/plans/custody-unification-RECORD.md`). Every booking
 * names the document it books as `source`, a `DocSource` narrowed to the
 * ladder's collection (`CUSTODY_LADDERS[l].source_collection`). The ids are not
 * prefixed: order and purchase uids are disjoint auto-ids, so `source.uid` (the
 * id's first segment) already says which ladder a booking is on.
 *
 * @module
 */
import { z } from "zod";
import { BookedProductUid, BookingId, FirestoreId, isCustomItemUid, ItemUid } from "./_uid.ts";
import { chicagoInstant } from "./_datetime.ts";
import {
  BOOKING_UNIT_BUCKETS,
  type BookingBreakdown,
  BookingBreakdownSchema,
  type BookingUnitSetsType,
  BookingUnitSetsSchema,
} from "./_breakdown.ts";
import { BookingActions, type BookingActionType } from "./custody.ts";
import { CrossDocumentLeverInputShape, type CrossDocumentLeverInputType } from "./_lever-input.ts";
import {
  checkBookingCollection,
  checkBookingDelivery,
  checkBookingLadder,
  checkBookingUnitsWithin,
  checkStagedClaims,
} from "./_booking-refines.ts";
import {
  BOOKING_SOURCE_COLLECTIONS,
  type BookingSourceCollection,
  BookingTypeEnum,
  type BookingTypeType,
} from "./_booking-types.ts";
import { BOOKING_LADDERS, type BookingLadderType } from "./transaction.ts";
import {
  Address,
  type AddressType,
  FirestoreTimestamp,
  type FirestoreTimestampType,
  OrgSnapshotCore,
  type OrgPathNodeType,
  STORE_ENTRY_HEAD,
  STORE_LOCATION_HEAD,
  type StoreEntryBase,
  type StoreLocationBase,
  storeLocationsField,
  storeQuantityField,
} from "./common.ts";

/**
 * A booking's status on EITHER ladder (ruling 223): one vocabulary, derived by
 * one function from the stage table (`deriveLadderStatus`,
 * `@cfs/core/utils/custody-status`). The labels are the ladder's
 * (`CUSTODY_LADDERS[l].statuses`). `draft` is not a booking status: a draft
 * initiator books nothing.
 */
export const BOOKING_STATUSES = ["quoted", "committed", "part_staged", "staged", "active", "complete"] as const;
/** One {@link BOOKING_STATUSES} member. */
export type BookingStatusType = typeof BOOKING_STATUSES[number];
/** Zod enum over {@link BOOKING_STATUSES}. */
export const BookingStatusEnum: z.ZodType<BookingStatusType> = z.enum(BOOKING_STATUSES);

/**
 * Every booking status but `complete` — the statuses whose booking may still
 * consume stock (`unavailableFromBooking` drops a complete booking and nothing
 * else). An ARRAY, because its main readers are Firestore
 * `where("status", "in", …)` queries (core#110: the api's pick sheets and the
 * manager's stock store each derived it by hand). Derived as the complement, so
 * a new status is open until someone says otherwise.
 */
export const OPEN_BOOKING_STATUSES: readonly BookingStatusType[] = BOOKING_STATUSES.filter((s) => s !== "complete");

/** A reference to a destination with its address, used in booking delivery/collection. */
export interface BookingDestinationRef {
  uid: string;
  address: AddressType | null;
}

export {
  BOOKING_BREAKDOWN_TERMINAL_KEYS,
  type BookingBreakdown,
  BookingBreakdownSchema,
  BOOKING_UNIT_BUCKETS,
  type BookingUnitBucketType,
  type BookingUnitSetsType,
  BookingUnitSetsSchema,
  CUSTODY_HISTORY_KEYS,
  emptyBookingBreakdown,
  emptyBookingUnitSets,
  INBOUND_RECEIVED_KEYS,
  INBOUND_RETURNED_KEYS,
  InboundBreakdownSchema,
  OUTBOUND_RECEIVED_KEYS,
  OUTBOUND_RETURNED_KEYS,
  OUT_OF_SERVICE_KEYS,
  RECORD_STAGES,
  type OutOfServiceKeyType,
} from "./_breakdown.ts";

export {
  BOOKING_SOURCE_COLLECTIONS,
  BOOKING_TYPES,
  type BookingLadderField,
  type BookingLadderFields,
  type BookingSourceCollection,
  BookingTypeEnum,
  type BookingTypeType,
} from "./_booking-types.ts";

/**
 * The document a booking books: its order (outbound) or its purchase
 * (inbound). A `DocSource` narrowed to the two collections that book, so it is
 * assignable wherever a `DocSourceType` is read (a movement's `sources[]`, an
 * out-of-service record's) without a cast. Queried as `source.uid` (ruling 233).
 */
export interface BookingSource {
  collection: BookingSourceCollection;
  uid: string;
}

/** Zod schema for {@link BookingSource}. */
export const BookingSourceSchema: z.ZodType<BookingSource> = z.strictObject({
  collection: z.enum(BOOKING_SOURCE_COLLECTIONS),
  uid: FirestoreId,
});

/**
 * The customer snapshot an OUTBOUND booking carries: the order's organization,
 * for the pick sheets and the bookings table. `null` on an inbound booking —
 * the purchase and its receipt carry the supplier.
 */
export interface BookingOrganization {
  uid: string | null;
  path: OrgPathNodeType[];
  crms_id: number | null;
}

/**
 * One location entry of a booking's `stores`: a PLAN entry (where the allocator
 * points pickers) or a staged CLAIM (units prepped for one row of this booking,
 * standing at that location — a staging location, or a shelf when prepped in
 * place: shelf-free-count, any location role). `path_source_item` says which
 * (api-cloudrun#1553, staging-per-row D2), and it is REQUIRED:
 *
 * - **an array** — a CLAIM for that row (`path_source_item` is a path of the
 *   booking's source document, a row of THIS booking: `rowOffBookingIssue`).
 *   Re-derived from the journal by `stagedClaims` (`@cfs/core/utils/journal`),
 *   never edited by hand. The ladder's staging key bounds the total:
 *   Σ claims ≤ `breakdown.staged`, on both ladders.
 * - **`null`** — a PLAN entry, whatever the location's role: free stock in
 *   staging is legal and drawn last.
 *
 * ⚠️ **A hard cutover** (owner, 2026-11-29): there is no legacy arm. The
 * stored entries were backfilled in the window that deployed this beta
 * (2026-11-29, api-cloudrun#1553; the plan is retired, in api-cloudrun's git
 * history), so a role-and-cap guess at which entries are staged no longer
 * exists anywhere.
 *
 * The key sits on each entry, not on the booking, because a booking aggregates
 * several rows (`cfs-items`). One (location, path) appears at most once.
 */
export interface BookingStoreLocation extends StoreLocationBase {
  path_source_item: string[] | null;
}

/** A store and its locations assigned to a booking. */
export type BookingStore = StoreEntryBase<BookingStoreLocation>;

/**
 * Full Firestore document for a booking — an AGGREGATE per
 * `(order, product, LEG, component_signature_hash)`, **not a line**.
 *
 * 🔴 **The leg is the destination PAIR (`destinations[i].uid`), not the
 * address it ships to.** An order may carry two legs to one address; keyed on
 * the address they collapse to one row and every per-leg total then states its
 * whole quantity once per leg (api-cloudrun#933). `uid_destination_delivery` /
 * `uid_destination_collection` remain the ADDRESSES and are what every
 * address-filtered query reads; the LEG is recovered from `uid` via
 * `parseBookingId`.
 *
 * The same product may repeat within one leg in ways that ARE
 * fungible (a priced principal plus its own zero-priced accessories, a
 * `splitItem` clone of the same subtree) and every such occurrence resolves
 * to this ONE row.
 *
 * ⚠️ **It is NOT one row per `(order, product, leg)` alone** — a
 * standalone unit of a product and an occurrence of the same product nested
 * inside a kit are genuinely different bookings, disambiguated by
 * `component_signature_hash` / `uid`'s 4th segment
 * (`@cfs/core/utils/booking-id`). Reading a shared `(order, product,
 * leg)` as one booking is the prod-961 defect class this field
 * exists to close; reading a shared `(…, component_signature_hash)` row as a
 * line is the OTHER standing defect — it renders one booking's quantities N
 * times, every unit total N× wrong. Stated the same way in
 * `api-cloudrun/src/lib/orderProjection.ts`, the manager's since-deleted `orderBookingJoin`,
 * `core/src/schemas/pick-sheet.ts` and `manager/src/utils/pickSheet.ts`.
 */
/**
 * **Whether a booking is a CUSTOM line's** (custody unification ruling 228):
 * its `uid_product` is the line's `custom-` uid, not a product. Such a booking
 * holds custody like any other, but its product has no inventory ledger and no
 * `stock/{P}`, so its movements are LINELESS (`MovementSchema` rule 7) — no
 * ledger fold and no Xero posting — and the stock projection skips it.
 */
export function isCustomLineBooking(b: Pick<Booking, "uid_product">): boolean {
  return isCustomItemUid(b.uid_product);
}

export interface Booking {
  uid: string;
  /** Which ladder: an order's booking (`outbound`) or a purchase's (`inbound`). Refined to agree with {@link source}. */
  ladder: BookingLadderType;
  /**
   * The order or purchase this booking books. Its `uid` is the id's first
   * segment and its `collection` is the ladder's (`checkBookingLadder`).
   */
  source: BookingSource;
  /**
   * The product booked — or, for a CUSTOM `rental` / `sale` line, the line's own
   * `custom-` uid (ruling 228, W2 C14): it books with the same id grammar and
   * names no ledger and no `stock/{P}` ({@link isCustomLineBooking}).
   */
  uid_product: string;
  /**
   * `null` for a top-level (non-component) occurrence; else the 12-hex digest
   * of `componentAncestry(item's current path)` (`@cfs/core/utils/booking-id`)
   * — the fact that distinguishes this booking's `uid` from another
   * occurrence of the same product elsewhere in the order. Mirrors `uid`'s
   * own 4th segment 1:1; needs its own indexed field because Firestore
   * cannot filter on a value computed at read time. Never goes stale: a path
   * change that would change this value produces a genuinely different
   * `uid`, which the booking-reconciliation diff (`api-cloudrun`'s
   * `writableEntries`) already creates/orphans through its existing
   * missing-id arm.
   *
   * ⭐ **Required (a key, nullable), since the 2026-09-19 backfill.** The field was
   * declared before anything wrote it, and read `null`/absent on all 7,306 prod
   * bookings until api-cloudrun v0.281.0 gave both writers (`createOrder`,
   * `reconcileOrderBookings`) the value. A one-shot api-cloudrun backfill
   * (deleted once run) then stamped the rest off the id — the 4th segment, else `null` — and the
   * key-presence census reads 7,306 of 7,306 in prod. `null` therefore means "the
   * id is the 3-segment form", NOT "unknown": a legacy aggregate booking that
   * spans several ancestries carries `null` like any top-level one, so read
   * ancestry off the fulfillment's paths, never off this field, for those.
   */
  component_signature_hash: string | null;
  name: string;
  /** The order's or the purchase's number. */
  number: number;
  type: BookingTypeType;
  status: BookingStatusType;
  /**
   * The PHYSICAL number — how many units of this product this booking's
   * custody actually accounts for, defined as `sumBookingBreakdown(breakdown)`.
   *
   * ⚠️ **It is no longer a synonym for what the order asked for.** It was, for
   * every booking written before this field's twin existed, and the runtime
   * check in `api-cloudrun/src/services/bookings.ts` (`sum(breakdown) ===
   * quantity`) read as a CONSTRAINT on the warehouse. It is now the
   * DEFINITION of this field: the warehouse may hold more units than were
   * ordered (an over-send) or fewer, and availability has to reflect the shelf
   * rather than the paperwork. What the order asked for is
   * {@link Booking.quantity_ordered}.
   */
  quantity: number;
  /**
   * What the order or purchase asked for at this booking's grain — Σ line
   * quantity over the consolidated lines. `0` on a KEPT booking (its line was
   * closed with units in hand).
   *
   * 🔴 **Growing `quantity` in place without this field ERASES the source's
   * number from the booking** and turns "we over-sent" into "this is what was
   * ordered" — which is why the two-operand split exists here rather than a
   * single mutable number. The same split already exists one document over:
   * `FulfillmentLineItem` carries `quantity` (picker-owned, physical) beside
   * `quantity_ordered`.
   *
   * ⭐ **Required on both ladders since W2 C13.** Key-presence census
   * 2026-12-04: 8,966 / 8,966 prod and 8,983 / 8,983 dev outbound bookings
   * state it; every inbound booking always has.
   */
  quantity_ordered: number;
  /**
   * How many units the allocator could not place on a shelf. OUTBOUND only: a
   * purchase draws on no shelf, so an inbound booking states `null`
   * (`checkBookingLadder`).
   */
  shortage: number | null;
  /** The order's subject. OUTBOUND only; `null` on an inbound booking. */
  subject: string | null;
  /** CRMS ids, written by the retired CRMS sync. Outbound history only: an inbound booking never states one. */
  crms_id?: number | null;
  crms_product_id?: number | null;
  breakdown: BookingBreakdown;
  /**
   * Which units sit in each unit-holding bucket — `null` when this booking is
   * not unit-tracked (a bulk product, or a serialized one whose roster is not
   * seeded yet). See {@link BookingUnitSetsType}.
   *
   * Written by the booking chunk beside `breakdown`, from the units each
   * custody action names (`BookingAction.units`). `units[k].length ≤
   * breakdown[k]`; the difference is the bucket's untracked count, left by a
   * bulk → serialized conversion and derived rather than stored
   * (`untrackedUnitCount`, `@cfs/core/utils/bookings`).
   *
   * 🔴 **REQUIRED-nullable, never optional** (`api-cloudrun/.claude/plans/serial-tracking.md`
   * D2). A `?` is exactly what lets a writer that builds a literal `Booking`
   * drop the field silently (the api-cloudrun#782 class); required turns that
   * into a compile error. It got here in four steps: added optional (beta.593),
   * every writer stamping `null` with `reconcileOrderBookings` carrying it
   * forward, a backfill, then this. Census 2026-10-04 after the backfill:
   * 7,449/7,449 prod and 7,468/7,468 dev bookings carry the key.
   */
  units: BookingUnitSetsType | null;
  dates: {
    start: string | null;
    start_fs: FirestoreTimestampType | null;
    end: string | null;
    end_fs: FirestoreTimestampType | null;
  };
  destinations: {
    delivery: BookingDestinationRef | null;
    collection: BookingDestinationRef | null;
  };
  /** The order's organization. OUTBOUND only; `null` on an inbound booking. */
  organization: BookingOrganization | null;
  stores: BookingStore[];
  query_by_uid_store: string[];
  query_by_uid_location: string[];
  /**
   * The delivery ADDRESS, flat — the indexed query surface. Refined on
   * {@link BookingSchema} (`checkBookingDelivery`) to equal
   * `destinations.delivery.uid` (core#103).
   */
  uid_destination_delivery: string;
  /**
   * The collection ADDRESS — or `null` on a booking that does not come back.
   * On an inbound booking a Subrent (`rental`) goes back to its supplier from
   * here; a Buy (`sale`) never leaves CFS.
   *
   * 🔴 **A booking's collection is decided by its OWN `type`**
   * (api-cloudrun#1154): a `rental` returns and carries its pair's collection
   * leg; a `sale` never returns, so it carries `null` here and on
   * `destinations.collection`, even on an order whose other lines do come back.
   * One author: `bookingCollectionFor` (`@cfs/core/utils/bookings`). Every writer
   * used to fall back to the DELIVERY address, so all 492 stored sale bookings
   * (prod and dev, 2026-09-28) claim a collection that never happens; the
   * api-cloudrun#1154 Phase 4 backfill nulls them.
   *
   * Refined on {@link BookingSchema} (`checkBookingCollection`): a `rental`
   * states a collection and a non-rental states none, and this id is always
   * `destinations.collection?.uid ?? null`. That shipped the beta after the
   * backfill, because a whole-document booking write (custody replace, a kept
   * booking) would otherwise have 500'd on the sale bookings still carrying the
   * old value.
   */
  uid_destination_collection: string | null;
  version: number;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/** Zod schema for BookingDestinationRef — also the out-of-service record's `destination`. */
export const BookingDestinationRefSchema: z.ZodType<BookingDestinationRef> = z.strictObject({
  uid: FirestoreId,
  address: Address,
});

const BookingStoreLocationSchema: z.ZodType<BookingStoreLocation> = z.strictObject({
  ...STORE_LOCATION_HEAD,
  quantity: storeQuantityField(z.int()),
  // A row's CLAIM, or `null` for a PLAN entry — see the interface.
  path_source_item: z.array(ItemUid).min(1).nullable(),
});

/**
 * Zod schema for a booking's store allocation.
 *
 * Exported because the pick sheet carries it verbatim — *"where do I walk"* is
 * the question that surface exists for, and a narrowed twin of this shape would
 * be a copy to keep in step for no gain.
 */
export const BookingStoreSchema: z.ZodType<BookingStore> = z.strictObject({
  ...STORE_ENTRY_HEAD,
  quantity: storeQuantityField(z.int()),
  locations: storeLocationsField(BookingStoreLocationSchema),
});

// ── Update input ──────────────────────────────────────────────

/**
 * A key the delta wire carried and the actions wire retired, declared only so a
 * payload still carrying it is REFUSED rather than stripped (custody-actions P4).
 *
 * Stripping is the dangerous half: `breakdown` was an ABSOLUTE next state, so a
 * stale client sending it beside `actions` — or a script replaying an old body —
 * would have its intent dropped with a 200. Every other unknown key still strips,
 * as an input schema's does; only these three were ever meaningful.
 */
function retiredKey(key: "status" | "breakdown" | "return_flags") {
  const why = key === "status"
    ? "a booking's status is derived from its breakdown, never sent"
    : "send custody `actions` instead";
  // ⚠️ The meta is what lets a consumer's OpenAPI generator render the key.
  // zod-to-openapi has no mapping for `never` and throws `UnknownZodTypeError`
  // for the WHOLE document unless the schema states a `type` — the same reason
  // `FirestoreTimestamp` carries its representation (`src/schemas/common.ts`). `{ type:
  // "null", not: {} }` is JSON Schema's "nothing validates", which is what
  // `never` means; the description says why a reader should not send it.
  return z.never({ error: `"${key}" is retired: ${why}` })
    .meta({ type: "null", not: {}, description: `Retired: ${why}. Present is a 400.` })
    .optional();
}

/**
 * Input for updating a single booking via `PUT /bookings/{uid}`.
 *
 * A save is the ordered list of custody steps the operator took
 * ({@link BookingActionType}, `schemas/custody.ts`), applied to the booking's
 * CURRENT state rather than a state the client computed — so a short source
 * bucket after a concurrent write is a refusal, not an overwrite. `status` is
 * derived by the server. Version is required for optimistic concurrency.
 *
 * ⚠️ The absolute-`breakdown` delta wire is retired from every operator route
 * (custody-actions P4). The api keeps a server-actor-only delta path for repair
 * scripts, typed on its own side; it is not this input.
 *
 * {@link UpdateBookingInputType.uuid_session} is what makes this endpoint safe to
 * retry — see the field's own note.
 */
export interface UpdateBookingInputType {
  actions: BookingActionType[];
  /** Retired — see `retiredKey`. Present is a 400. */
  status?: never;
  /** Retired — see `retiredKey`. Present is a 400. */
  breakdown?: never;
  /** Retired — see `retiredKey`. Present is a 400. */
  return_flags?: never;
  version: number;
  /**
   * The client-minted uuid identifying ONE operator action, required.
   *
   * A custody change appends movement events, and appending is not idempotent
   * the way an absolute-set write was: a lost response plus the manager's retry
   * would say the operator returned the units twice. Every movement's document
   * id is `{uuid_session}|{type}|{subject}`, so a retry carrying the same session
   * resolves to the same documents and collapses to one event by construction.
   *
   * **Required, with no server-side fallback.** A server-minted session would be
   * fresh on every attempt, which is precisely the retry the id exists to
   * absorb — an optional field would therefore be silently wrong exactly when it
   * mattered. Mint it per operator action (not per request, and not per
   * keystroke) and reuse it across retries of that action.
   */
  uuid_session: string;
  /**
   * The physical instant the step happened, for a step recorded after the fact
   * (a check-in typed the next morning). Absent is now. It is the DEFAULT: every
   * movement the request writes takes it as its `date`, unless its action
   * states its own (`BookingAction.date`, backdated-custody ruling 3). The same
   * field on both levers
   * (ruling 76; the inbound twin is `BulkInboundBookingUpdateInputType.date`).
   *
   * 🔴 **The api bounds it** (rulings 76, 77). It refuses a date LATER than now:
   * a custody movement records what happened, and the write moves custody and
   * stock at once whatever it says; an expected arrival is a pair's dates. It
   * refuses a date that would make the booking's journal, replayed in `date`
   * order (`journalOrder`), take a bucket NEGATIVE at any instant — a step
   * dated before the step that filled its source bucket, which the replay audit
   * reads as missing history. Any other backdating is legal. A step whose
   * movement posts to Xero is refused when its date falls inside Xero's LIVE
   * lock date, read at the request; CFS keeps no copy of it. Only the api's
   * clock decides "now"; a client check is a courtesy.
   *
   * ⚠️ **Release order:** a stripping `z.object`, so an api older than this
   * field drops it silently and records the step at now. The api release that
   * reads it must be live in prod before the manager sends it.
   */
  date?: string;
  /** Stamped on every movement: a waybill or a customer's note, as a receipt's delivery note is (ruling 253). */
  reference?: string;
}

/** Zod schema for UpdateBookingInput. */
export const UpdateBookingInput: z.ZodType<UpdateBookingInputType> = z.object({
  actions: BookingActions,
  status: retiredKey("status"),
  breakdown: retiredKey("breakdown"),
  return_flags: retiredKey("return_flags"),
  version: z.int().min(0),
  uuid_session: z.uuid(),
  date: chicagoInstant().optional(),
  reference: z.string().max(200).optional(),
});

// ── Bulk update input (PUT /fulfillments/{uid}/bookings) ───────

/**
 * Per-row entry for the bulk fulfillment-bookings endpoint. Matches
 * `UpdateBookingInputType` field-for-field, plus the booking `uid` to address
 * the row (since the URL carries the fulfillment uid, not the booking uid).
 */
export interface BookingUpdateType {
  uid: string;
  actions: BookingActionType[];
  /** Retired — see `retiredKey`. Present is a 400. */
  status?: never;
  /** Retired — see `retiredKey`. Present is a 400. */
  breakdown?: never;
  /** Retired — see `retiredKey`. Present is a 400. */
  return_flags?: never;
  version: number;
}

export const BookingUpdate: z.ZodType<BookingUpdateType> = z.object({
  uid: BookingId,
  actions: BookingActions,
  status: retiredKey("status"),
  breakdown: retiredKey("breakdown"),
  return_flags: retiredKey("return_flags"),
  version: z.int().min(0),
});

/**
 * Body of `PUT /fulfillments/{uid}/bookings` — applies N booking transitions
 * for one order in a single Firestore transaction.
 *
 * Top-level `version` is the fulfillment doc version at read time. Currently
 * advisory: a stale value 409s. Per-row `version` carries each booking's
 * current version for optimistic concurrency.
 *
 * No fixed cap on `updates.length`. Bound only by the real Firestore limits
 * (270s tx duration, 10 MiB request size). The bulk service rejects empty
 * arrays with 400.
 */
export interface BulkBookingUpdateInputType {
  version: number;
  updates: BookingUpdateType[];
  /**
   * ONE session for the whole request, not one per row.
   *
   * A bulk apply IS one operator action — "check out these five rows", or a
   * picker action cascading onto a kit's component bookings — so the rows share
   * a session. They cannot collide on it: a movement's id carries the subject,
   * and every row addresses a different booking. See
   * {@link UpdateBookingInputType.uuid_session}.
   */
  uuid_session: string;
  /** The physical instant of every step that states no `date` of its own; see {@link UpdateBookingInputType.date}. */
  date?: string;
  /** Stamped on every movement; see {@link UpdateBookingInputType.reference}. */
  reference?: string;
}

export const BulkBookingUpdateInput: z.ZodType<BulkBookingUpdateInputType> = z.object({
  version: z.int().min(0),
  updates: z.array(BookingUpdate).min(1),
  uuid_session: z.uuid(),
  date: chicagoInstant().optional(),
  reference: z.string().max(200).optional(),
});

/**
 * Body of `PUT /fulfillments/bookings`: steps on bookings of ANY number of
 * orders in one request. `versions` is keyed by order uid. Its inbound twin is
 * `CrossReceiptBookingUpdateInput` (ruling 250).
 */
export interface CrossOrderBookingUpdateInputType extends CrossDocumentLeverInputType {
  updates: BookingUpdateType[];
}

/** Zod schema for {@link CrossOrderBookingUpdateInputType}. */
export const CrossOrderBookingUpdateInput: z.ZodType<CrossOrderBookingUpdateInputType> = z.object({
  ...CrossDocumentLeverInputShape,
  updates: z.array(BookingUpdate).min(1),
});

/**
 * Response from `PUT /fulfillments/{uid}/bookings`. Per-row `results` carry the
 * post-write booking versions in input order.
 *
 * ⚠️ **`success` is a boolean, not `true`** — and that is a fact about the
 * server, not a loosening. Rows commit in transaction-sized chunks
 * (api-cloudrun#391), so a failure after an earlier chunk has committed is a
 * PARTIAL success: the earlier writes exist and cannot be rolled back. A
 * `z.literal(true)` cannot describe that state, so the route restated the whole
 * shape inline rather than use this one — which is the drift api-cloudrun#624
 * item 3 names. `failures` + `chunks` are what make the partial case legible to
 * a client (manager#272).
 *
 * There is deliberately **no `order_completed`**. It was edge-triggered — true
 * only when THIS run flipped the order into `complete` — while its name read
 * level-triggered, so a replayed request reported `false` for an order that IS
 * complete. Completion is level-triggered at the call site, where the client's
 * order listener already holds `status === "complete"`.
 */
export interface BulkBookingUpdateResponseType {
  /** False when at least one chunk failed after another had already committed. */
  success: boolean;
  oos_records_written: number;
  results: Array<{ uid: string; version: number }>;
  /** Rows no chunk committed. Empty whenever `success` is true. */
  failures: Array<{ uid: string; error: string }>;
  /**
   * Transactions the rows were split across. 1 for the p50 order; 0 when every
   * row was cut to nothing by a short shelf (see {@link ShelfShortfallType}).
   */
  chunks: number;
  /**
   * See {@link PrepShortfallType}. Absent when every prep was covered.
   * @deprecated A short prep clamps and reports in `shelf_shortfalls` (shelf-free-count R3).
   */
  prep_shortfalls?: PrepShortfallType[];
  /** See {@link ShelfShortfallType}. Absent when every check-out was covered. */
  shelf_shortfalls?: ShelfShortfallType[];
  /** See {@link HistoryShortfallType}. Absent when no backdated step left the record short. */
  history_shortfalls?: HistoryShortfallType[];
  /** See {@link StagedFromOtherRowType}. Absent when no step drew another row's claim. */
  staged_from_other_rows?: StagedFromOtherRowType[];
  /** See {@link PreppedElsewhereType}. Absent when no other booking was left short. */
  prepped_elsewhere?: PreppedElsewhereType[];
  /** See {@link UnprocessedReceiptType}. Absent when no step rode a put-away. */
  unprocessed_receipts?: UnprocessedReceiptType[];
  /**
   * See {@link PutAwayWithoutShelfType}. ⚠️ RETIRED, never emitted: a ridden
   * put-away is in place since one-allocator Phase B (owner ruling 2), so it
   * needs no shelf. Kept optional until the manager stops reading it, then
   * deleted (readers stop first).
   */
  put_away_without_shelf?: PutAwayWithoutShelfType[];
}

/**
 * A check-out the shelves could not fully cover. The server moved what the
 * shelves hold (`moved`, possibly 0) and left the rest of the row's units in the
 * bucket they were in before the request — reserved or prepped. Never a 400:
 * the operator is told, and recounts, receives stock, or checks out the rest.
 *
 * A row clamped to 0 wrote nothing, so it is absent from `results` and is not a
 * `failures` entry either: nothing failed.
 */
export interface ShelfShortfallType {
  uid: string;
  /** The units the row would have taken off the shelves. */
  requested: number;
  /** The units it did take. `0 <= moved < requested`. */
  moved: number;
}

/** Zod schema for {@link ShelfShortfallType}. */
export const ShelfShortfall: z.ZodType<ShelfShortfallType> = z.object({
  uid: BookingId,
  requested: z.int().min(1),
  moved: z.int().min(0),
});

/**
 * A backdated request that leaves the product's shelf history SHORT: at
 * `as_of`, the record has `shortfall` fewer in-service units on shelves than
 * the steps need (`firstShelfShortfall`, `@cfs/core/utils/journal`). The write
 * still goes through (backdated-custody ruling 1): the count today is fine, so
 * the record is missing an earlier fact, usually a purchase, a receipt or a
 * return dated before `as_of`. Today's count is never this warning: a step that
 * would make TODAY short is a 400.
 *
 * Counted against the steps the request adds: history that was already short
 * is not reported again. Distinct from {@link ShelfShortfallType}, which is a
 * check-out cut short against today's shelves.
 */
export interface HistoryShortfallType {
  uid_product: string;
  /** The first instant the request leaves short, as the movements' own `date` states it. */
  as_of: string;
  /** The most units short at any instant from `as_of` on. */
  shortfall: number;
}

/** Zod schema for {@link HistoryShortfallType}. */
export const HistoryShortfall: z.ZodType<HistoryShortfallType> = z.object({
  uid_product: BookedProductUid,
  as_of: chicagoInstant(),
  shortfall: z.int().min(1),
});

/**
 * A prep the shelves could not fully cover (api-cloudrun#1302 ruling 8). The
 * covered units moved to staging; the `shortfall` was prepped IN PLACE with no
 * shelf, because the units are not on any shelf to move. Never a 400: the
 * operator is told, and resolves it with a recount or by cleaning up bookings.
 *
 * @deprecated Ruling 8 is retired (shelf-free-count R3): a short prep CLAMPS —
 * it moves what is there, the rest stays `committed`, and the remainder is
 * reported in `shelf_shortfalls` as a check-out's is. Deleted with the
 * `prep_shortfalls` response keys once the api stops writing them.
 */
export interface PrepShortfallType {
  uid: string;
  shortfall: number;
}

/** Zod schema for {@link PrepShortfallType}. */
export const PrepShortfall: z.ZodType<PrepShortfallType> = z.object({
  uid: BookingId,
  shortfall: z.int().min(1),
});

/**
 * Units a step drew from ANOTHER row's staged claim on the same booking
 * (staging-per-row ruling 2, api-cloudrun#1553). A check-out (or an inbound
 * put-away) takes its own row's claims, then the shelf, then other rows' claims
 * at one location in ascending row-key order, and the drawn row's claim shrinks.
 * Staging warns and never blocks, so this is a warning, never a 400: the
 * operator learns that row `from_path_source_item` lost units it had staged.
 *
 * Both levers carry it: `PUT /fulfillments/{uid}/bookings` and `PUT /bookings/{uid}`
 * (outbound), and `PUT /purchase-receipts/{uid}/bookings` (inbound).
 */
export interface StagedFromOtherRowType {
  /** The booking whose claim was drawn. */
  uid: string;
  /** The row the step acted for. */
  path_source_item: string[];
  /** The row whose claim shrank. */
  from_path_source_item: string[];
  /** The staging location the units left. */
  uid_location: string;
  quantity: number;
}

/** Zod schema for {@link StagedFromOtherRowType}. */
export const StagedFromOtherRow: z.ZodType<StagedFromOtherRowType> = z.object({
  uid: BookingId,
  path_source_item: z.array(ItemUid).min(1),
  from_path_source_item: z.array(ItemUid).min(1),
  uid_location: FirestoreId,
  quantity: z.int().min(1),
});

/**
 * Another order's booking a step UN-PREPPED (shelf-free-count R5, the one
 * decrease rule; `propagation/decrease-unprep.ts`): the step took units off a
 * location whose free units did not cover it, so that booking's staged claim
 * there was released in the same save and its row is back at `committed`. A
 * warning, never a 400 — the operator re-preps it, or not.
 *
 * Until R5 it named a booking a check-out had left short of units it prepped
 * IN PLACE with no staging claim (api-cloudrun#1491). Every prep has written
 * lines since shelf-free-count phase 2, so that case has no claimless units to
 * report and the field took over the decrease rule's warning.
 */
export interface PreppedElsewhereType {
  /** The booking un-prepped. */
  uid: string;
  uid_order: string;
  name: string;
  /** How many of its prepped units were un-prepped. */
  quantity: number;
}

/** Zod schema for {@link PreppedElsewhereType}. */
export const PreppedElsewhere: z.ZodType<PreppedElsewhereType> = z.object({
  uid: BookingId,
  uid_order: FirestoreId,
  name: z.string(),
  quantity: z.int().min(1),
});

/**
 * Units an order's prep or check-out took off a purchase's receipt that nobody
 * had put away, by the put-away rider (`propagation/put-away-rider.ts`): the
 * rider put them away in the same commit, and the operator is told the receipt
 * was not processed. A warning, never a 400.
 */
export interface UnprocessedReceiptType {
  /** The purchase's (inbound) booking the rider moved. */
  uid: string;
  uid_purchase: string;
  /** The purchase's number. */
  number: number;
  name: string;
  quantity: number;
}

/** Zod schema for {@link UnprocessedReceiptType}. */
export const UnprocessedReceipt: z.ZodType<UnprocessedReceiptType> = z.object({
  uid: BookingId,
  uid_purchase: FirestoreId,
  number: z.int().min(1),
  name: z.string(),
  quantity: z.int().min(1),
});

/**
 * A ridden put-away that found NO storage shelf (api-cloudrun#1594 item 5): the
 * product's ledger has no non-staging location in that store, so the units were
 * put away where they stand, on the staging location. The step still goes
 * through; the operator is told to give the product a shelf there. A warning,
 * never a 400.
 */
export interface PutAwayWithoutShelfType {
  uid_product: string;
  name: string;
  /** The store the product has no storage shelf in. */
  uid_store: string;
  quantity: number;
}

/** Zod schema for {@link PutAwayWithoutShelfType}. */
export const PutAwayWithoutShelf: z.ZodType<PutAwayWithoutShelfType> = z.object({
  uid_product: BookedProductUid,
  name: z.string(),
  uid_store: FirestoreId,
  quantity: z.int().min(1),
});

export const BulkBookingUpdateResponse: z.ZodType<BulkBookingUpdateResponseType> =
  z.object({
    success: z.boolean(),
    oos_records_written: z.int().min(0),
    results: z.array(z.object({
      uid: BookingId,
      version: z.int().min(0),
    })),
    failures: z.array(z.object({
      uid: BookingId,
      error: z.string(),
    })),
    chunks: z.int().min(0),
    prep_shortfalls: z.array(PrepShortfall).optional(),
    shelf_shortfalls: z.array(ShelfShortfall).optional(),
    history_shortfalls: z.array(HistoryShortfall).optional(),
    staged_from_other_rows: z.array(StagedFromOtherRow).optional(),
    prepped_elsewhere: z.array(PreppedElsewhere).optional(),
    unprocessed_receipts: z.array(UnprocessedReceipt).optional(),
    put_away_without_shelf: z.array(PutAwayWithoutShelf).optional(),
  });

/**
 * Response from `PUT /bookings/{uid}` — the single-row form.
 *
 * One row plans to exactly one chunk, so it cannot partially succeed and
 * carries no `failures`/`chunks`. Kept a distinct shape from
 * {@link BulkBookingUpdateResponseType} for that reason rather than sharing
 * one loosened type: N rows and one row genuinely differ in what can go wrong.
 */
export interface UpdateBookingResponseType {
  success: boolean;
  version: number;
  oos_records_written: number;
  /**
   * See {@link PrepShortfallType}. Absent when the prep was covered.
   * @deprecated A short prep clamps and reports in `shelf_shortfalls` (shelf-free-count R3).
   */
  prep_shortfalls?: PrepShortfallType[];
  /** See {@link ShelfShortfallType}. Absent when the check-out was covered. */
  shelf_shortfalls?: ShelfShortfallType[];
  /** See {@link HistoryShortfallType}. Absent when no backdated step left the record short. */
  history_shortfalls?: HistoryShortfallType[];
  /** See {@link StagedFromOtherRowType}. Absent when no step drew another row's claim. */
  staged_from_other_rows?: StagedFromOtherRowType[];
  /** See {@link PreppedElsewhereType}. Absent when no other booking was left short. */
  prepped_elsewhere?: PreppedElsewhereType[];
  /** See {@link UnprocessedReceiptType}. Absent when the step rode no put-away. */
  unprocessed_receipts?: UnprocessedReceiptType[];
  /**
   * See {@link PutAwayWithoutShelfType}. ⚠️ RETIRED, never emitted: a ridden
   * put-away is in place since one-allocator Phase B (owner ruling 2), so it
   * needs no shelf. Kept optional until the manager stops reading it, then
   * deleted (readers stop first).
   */
  put_away_without_shelf?: PutAwayWithoutShelfType[];
}

export const UpdateBookingResponse: z.ZodType<UpdateBookingResponseType> = z.object({
  success: z.boolean(),
  version: z.int().min(0),
  oos_records_written: z.int().min(0),
  prep_shortfalls: z.array(PrepShortfall).optional(),
  shelf_shortfalls: z.array(ShelfShortfall).optional(),
  history_shortfalls: z.array(HistoryShortfall).optional(),
  staged_from_other_rows: z.array(StagedFromOtherRow).optional(),
  prepped_elsewhere: z.array(PreppedElsewhere).optional(),
  unprocessed_receipts: z.array(UnprocessedReceipt).optional(),
  put_away_without_shelf: z.array(PutAwayWithoutShelf).optional(),
});

/** Zod schema for Booking. Key order is the column order. */
export const BookingSchema: z.ZodType<Booking> = z.strictObject({
  uid: BookingId,
  ladder: z.enum(BOOKING_LADDERS).meta({ column: true, label: "Ladder" }),
  source: BookingSourceSchema,
  uid_product: BookedProductUid,
  // Required and NULLABLE — see the interface field's own note: `null` is the
  // 3-segment (top-level) id, and every stored booking states one or the other.
  component_signature_hash: z.string().regex(/^[0-9a-f]{12}$/, "Must be a 12-hex component signature hash")
    .nullable(),
  name: z.string().meta({ column: true, label: "Product", linkTo: "productDetail" }),
  // No `linkTo`: `TableCell` resolves a link through the uid of the object the
  // value sits in, which for a bare `number` is the BOOKING's uid, naming
  // neither the fulfillment nor the purchase. Both former targets were dead.
  number: z.int().meta({ column: true, label: "#", serverSortVia: "number" }),
  type: BookingTypeEnum.meta({ column: true, label: "Type" }),
  status: BookingStatusEnum.meta({ column: true, label: "Status" }),
  quantity: z.int().meta({ serverSortVia: "quantity", column: true, label: "Quantity" }),
  // Not "Ordered": that heading is `breakdown.committed`'s on the outbound ladder (display rule T9).
  quantity_ordered: z.int().min(0).meta({ column: true, label: "Quantity ordered" }),
  shortage: z.int().nullable().meta({ column: true, label: "Shortage" }),
  // `mask` — see the note on `subject` in `order.ts`; same field, same ruling.
  subject: z.string().nullable().meta({ pii: "mask", column: true, label: "Subject" }),
  // crms_id and crms_product_id were written back post-transaction by the retired CRMS sync
  crms_id: z.int().nullable().optional(),
  crms_product_id: z.int().nullable().optional(),
  // One breakdown on both ladders; its column headings are the OUTBOUND
  // ladder's. A per-row heading is not a thing a column can state, so the
  // inbound labels (`INBOUND_STAGE_LABELS`) are the custody page's, not the table's.
  breakdown: BookingBreakdownSchema,
  // Required-nullable — see the interface field's own note. `null` is "not unit-tracked".
  units: BookingUnitSetsSchema.nullable(),
  dates: z.strictObject({
    start: chicagoInstant().meta({ serverSortVia: "dates.start_fs", column: true, label: "Start" }).nullable(),
    start_fs: FirestoreTimestamp.nullable(),
    end: chicagoInstant().meta({ serverSortVia: "dates.end_fs", column: true, label: "End" }).nullable(),
    end_fs: FirestoreTimestamp.nullable(),
  }),
  destinations: z.strictObject({
    delivery: BookingDestinationRefSchema.nullable().meta({ label: "Delivery" }),
    collection: BookingDestinationRefSchema.nullable().meta({ label: "Collection" }),
  }),
  organization: z.strictObject({
    ...OrgSnapshotCore,
    crms_id: z.int().nullable(),
  }).nullable().meta({ label: "Organization" }),
  stores: z.array(BookingStoreSchema).meta({ label: "Store" }),
  query_by_uid_store: z.array(FirestoreId),
  query_by_uid_location: z.array(FirestoreId),
  uid_destination_delivery: FirestoreId,
  uid_destination_collection: FirestoreId.nullable(),
  version: z.int().min(0).default(0),
  created_at: FirestoreTimestamp.meta({ column: true, label: "Created" }),
  updated_at: FirestoreTimestamp.meta({ column: true, label: "Updated" }),
})
  .superRefine(checkBookingLadder)
  .superRefine(checkBookingCollection)
  .superRefine(checkBookingDelivery)
  .superRefine(checkBookingUnitsWithin(BOOKING_UNIT_BUCKETS))
  .superRefine(checkStagedClaims("staged"))
  .meta({
    title: "Booking",
    collection: "bookings",
    displayDefaults: {
      columns: ["number", "status", "organization.path", "quantity", "dates.start", "dates.end"],
      filters: {},
      sort: { column: "number", direction: "desc" },
      groupBy: [
        { field: null, label: "None" },
        { field: "ladder", label: "Ladder", kind: "enum" },
        { field: "status", label: "Status", kind: "enum" },
      ],
    },
  });
