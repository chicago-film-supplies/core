/**
 * Inbound booking document schema — Firestore collection: `bookings-inbound`.
 *
 * A purchase line's units on the SUPPLIER ladder, the twin of an order line's
 * units on the customer ladder (`bookings`). Written by the purchase writers
 * through the inbound booking lever; read by the receipt projection
 * (`purchase-receipts`), the purchase status derivation and, from 7b, supply
 * (`api-cloudrun/.claude/plans/one-document-model.md` § *7a core spec*, C5).
 *
 * ## The two booking collections share declarations, not a schema
 *
 * Every field both grains mean identically is the SAME Zod instance, referenced
 * key by key from `BOOKING_CORE` (`schemas/booking.ts`) and pinned by
 * `tests/booking-core-parity.test.ts`. What differs is declared here:
 *
 * - `uid` — the same grammar (`{purchaseUid}:{productUid}:{legUid}[:{sig}]`); the
 *   COLLECTION is what tells an inbound id from an outbound one;
 * - `source` — the purchase, as a `DocSource` (`{ collection: "purchases", uid }`),
 *   which is what a movement's `sources[]` holds. Phase 9 gives outbound
 *   bookings the same field in place of `uid_order`;
 * - `number` — the PURCHASE's number;
 * - `type` — `sale | rental` only (`InboundBookingTypeEnum`);
 * - `status` — the one booking status vocabulary (`BOOKING_STATUSES`, ruling 223);
 * - `breakdown` / `units` — the inbound ladder;
 * - `quantity_ordered` — REQUIRED: there is no legacy population to forgive.
 *
 * Deliberately absent: an organization or supplier snapshot (the receipt and the
 * purchase carry the supplier), `subject`, `shortage` (a purchase draws on no
 * shelf), and the CRMS ids.
 *
 * @module
 */
import { z } from "zod";
import { BookingId, FirestoreId, OutOfServiceId } from "./_uid.ts";
import { type InboundBookingTypeType, InboundBookingTypeEnum } from "./_inbound-breakdown.ts";
import {
  BOOKING_UNIT_BUCKETS,
  type BookingBreakdown,
  type BookingUnitSetsType,
  BookingUnitSetsSchema,
  InboundBreakdownSchema,
} from "./_breakdown.ts";
import { checkBookingCollection, checkBookingDelivery, checkBookingUnitsWithin, checkStagedClaims } from "./_booking-refines.ts";
import { BOOKING_CORE, type Booking, BookingStatusEnum, type BookingStatusType, type BookingStore } from "./booking.ts";
import type { FirestoreTimestampType } from "./common.ts";
import { ItemUid } from "./_uid.ts";
import { chicagoInstant } from "./_datetime.ts";
import {
  allocationUnitsIssue,
  MovementAllocationInput,
  type MovementAllocationInputType,
  MovementUnitInput,
  type MovementUnitInputType,
} from "./transaction.ts";
import { InboundTransitionIdEnum } from "./custody.ts";
import { type CustodyTransitionId, type InboundTransitionId, transitionSlot } from "./custody-transitions.ts";

/**
 * The purchase an inbound booking books — a `DocSource` narrowed to its one
 * legal collection, so it is assignable wherever a `DocSourceType` is read
 * (a movement's `sources[]`, a thread's) without a cast.
 */
export interface InboundBookingSource {
  collection: "purchases";
  uid: string;
}

/** Zod schema for {@link InboundBookingSource}. */
export const InboundBookingSourceSchema: z.ZodType<InboundBookingSource> = z.strictObject({
  collection: z.literal("purchases"),
  uid: FirestoreId,
});

/**
 * Full Firestore document for an inbound booking — an AGGREGATE per
 * `(purchase, product, LEG, component_signature_hash)`, exactly as an outbound
 * booking aggregates per `(order, product, leg, signature)`. Not a line: two
 * purchase lines of one product on one leg with the same ancestry share a row.
 */
export interface InboundBooking {
  uid: string;
  /** The purchase this booking books. Its `uid` is the id's first segment. */
  source: InboundBookingSource;
  uid_product: string;
  /** As {@link Booking.component_signature_hash}: `null` is the 3-segment (top-level) id. */
  component_signature_hash: string | null;
  name: string;
  /** The PURCHASE's number. */
  number: number;
  type: InboundBookingTypeType;
  status: BookingStatusType;
  /** The PHYSICAL number — `Σ breakdown`, as on the outbound grain. */
  quantity: number;
  /**
   * What the PURCHASE asked for at this grain — Σ line quantity. REQUIRED, unlike
   * the outbound field, because every inbound booking is written by a writer that
   * knows it. `0` on a KEPT booking (its line was closed to 0 with units in hand).
   */
  quantity_ordered: number;
  breakdown: BookingBreakdown;
  /** Named units per bucket on a serialized product; `null` when not unit-tracked. */
  units: BookingUnitSetsType | null;
  dates: Booking["dates"];
  destinations: Booking["destinations"];
  stores: BookingStore[];
  query_by_uid_store: string[];
  query_by_uid_location: string[];
  /** The delivery ADDRESS (where the supplier delivers), flat. */
  uid_destination_delivery: string;
  /** The collection ADDRESS (where a Subrent goes back from); `null` on a Buy. */
  uid_destination_collection: string | null;
  version: number;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/** The id's first segment is the purchase the booking names in `source`. */
function checkInboundSource(doc: { uid: string; source: InboundBookingSource }, ctx: z.RefinementCtx): void {
  if (doc.uid.split(":")[0] !== doc.source.uid) {
    ctx.addIssue({
      code: "custom",
      path: ["source", "uid"],
      message: "source.uid must be the purchase the booking id names (its first segment)",
    });
  }
}

/** Zod schema for {@link InboundBooking}. Key order is its own column order. */
export const InboundBookingSchema: z.ZodType<InboundBooking> = z.strictObject({
  uid: BookingId,
  source: InboundBookingSourceSchema,
  uid_product: BOOKING_CORE.uid_product,
  component_signature_hash: BOOKING_CORE.component_signature_hash,
  name: BOOKING_CORE.name,
  // ⚠️ Links the PURCHASE detail page: a receipt shares its purchase's id, and
  // the manager has no receipt page until 6e-0c. Re-point to the receipt
  // detail when it exists.
  number: z.int().meta({ column: true, label: "#", linkTo: "purchaseDetail", serverSortVia: "number" }),
  type: InboundBookingTypeEnum.meta({ column: true, label: "Type" }),
  status: BookingStatusEnum.meta({ column: true, label: "Status" }),
  quantity: BOOKING_CORE.quantity,
  // Not "Ordered": that heading is `breakdown.committed`'s (display rule T9).
  quantity_ordered: z.int().min(0).meta({ column: true, label: "Quantity ordered" }),
  breakdown: InboundBreakdownSchema,
  units: BookingUnitSetsSchema.nullable(),
  dates: BOOKING_CORE.dates,
  destinations: BOOKING_CORE.destinations,
  stores: BOOKING_CORE.stores,
  query_by_uid_store: BOOKING_CORE.query_by_uid_store,
  query_by_uid_location: BOOKING_CORE.query_by_uid_location,
  uid_destination_delivery: BOOKING_CORE.uid_destination_delivery,
  uid_destination_collection: BOOKING_CORE.uid_destination_collection,
  version: BOOKING_CORE.version,
  created_at: BOOKING_CORE.created_at,
  updated_at: BOOKING_CORE.updated_at,
})
  .superRefine(checkInboundSource)
  .superRefine(checkBookingCollection)
  .superRefine(checkBookingDelivery)
  .superRefine(checkBookingUnitsWithin(BOOKING_UNIT_BUCKETS))
  .superRefine(checkStagedClaims("staged"))
  .meta({
    title: "InboundBooking",
    collection: "bookings-inbound",
    displayDefaults: {
      columns: ["number", "status", "quantity", "dates.start", "dates.end"],
      filters: {},
      sort: { column: "number", direction: "desc" },
      groupBy: [
        { field: null, label: "None" },
        { field: "status", label: "Status", kind: "enum" },
      ],
    },
  });

// ── The inbound lever's wire (PUT /purchase-receipts/{uid}/bookings) ───────

/**
 * One step an operator takes on an inbound booking — the twin of
 * `BookingAction` (`schemas/custody.ts`), a transition id on the inbound ladder
 * (`CUSTODY_TRANSITIONS`, W2 C11). One lever route takes these (ruling 75, owner
 * 2026-11-12): the receipt, return and reversal routes are retired onto it, and
 * a rewind is an `undo` transition, never a movement reversal (C3).
 *
 * - `path_source_item` — the purchase ROW this step acts for (ruling 65). Two
 *   lines of one product on one leg share a booking, so the booking alone cannot
 *   say which line's price a receipt posts; the movement names the row, and its
 *   leg and product must be the booking id's (`checkMovementContract`).
 * - `allocations` — where the units land (a receive, `committed_to_staged`:
 *   absent is the store's default staging location; a put-away,
 *   `staged_to_held`: absent is the product's default storage) or leave from (a
 *   send-back, `held_to_ended`: absent lets the writer pick, as a check-out
 *   does). The api refuses a location the step cannot use.
 * - `units` — on a serialized product, exactly `quantity`, ascending. Only a
 *   step whose `wire_extras` holds `serial_number` (the receive) captures a
 *   serial; every other step names units by number.
 * - `uid_out_of_service` — names the record a received-damaged undo
 *   (`damaged_to_staged`) consumes, as `BookingAction.uid_out_of_service` names
 *   an outbound loss undo's (api-cloudrun#1218; ruling 80 keeps the two sides
 *   aligned). Optional: without it the undo consumes the row's received-damaged
 *   records newest first. Any step whose `wire_extras` lacks it is refused.
 *
 * ⚠️ **A settle is not an operator step — with ONE paired exception.** A step
 * whose slot says `wire_allowed: false` (the lost settle and every settle undo)
 * moves only in the out-of-service record's `return_to_supplier` commit (C4, the
 * 0b lost-subrent trace), which reaches the lever as an internal row; on this
 * wire it is refused, as a reclassification is on the outbound one. The damaged
 * settle (`held_to_damaged`) is accepted here ONLY as the take-back of a
 * `same_trip` exchange line received in the same request (ruling 83; its slot's
 * `wire_pairing`): on a serialized X it is how the operator names which units go
 * back damaged, as the outbound operator sends X's marks. This schema checks
 * only that the request carries the paired step
 * ({@link BulkInboundBookingUpdateInput}); the LEVER does the real pairing,
 * since only it can read `exchanged_for` and the disposition, and refuses an
 * unpaired one.
 */
export interface InboundBookingActionType {
  /** The step, as a transition id on the inbound ladder (`CUSTODY_TRANSITIONS`, W2 C11). */
  transition: InboundTransitionId;
  quantity: number;
  path_source_item: string[];
  allocations?: MovementAllocationInputType[];
  units?: MovementUnitInputType[];
  uid_out_of_service?: string;
}

/** Zod schema for {@link InboundBookingActionType}. */
export const InboundBookingAction: z.ZodType<InboundBookingActionType> = z.object({
  transition: InboundTransitionIdEnum,
  quantity: z.int().min(1),
  path_source_item: z.array(ItemUid).min(1),
  allocations: z.array(MovementAllocationInput).min(1).optional(),
  units: z.array(MovementUnitInput).optional(),
  uid_out_of_service: OutOfServiceId.optional(),
}).superRefine((a, ctx) => {
  const slot = transitionSlot("inbound", a.transition);
  if (a.uid_out_of_service !== undefined && !slot.wire_extras.includes("uid_out_of_service")) {
    ctx.addIssue({
      code: "custom",
      path: ["uid_out_of_service"],
      message: "only a received-damaged undo (damaged_to_staged) names the out-of-service record it consumes",
    });
  }
  if (!slot.wire_allowed) {
    ctx.addIssue({
      code: "custom",
      path: ["transition"],
      message: `"${a.transition}" settles a rented unit on its out-of-service record; make it there (return_to_supplier)`,
    });
  }
  if (a.allocations && a.quantity !== a.allocations.reduce((sum, l) => sum + l.quantity, 0)) {
    ctx.addIssue({ code: "custom", path: ["quantity"], message: "quantity must equal the sum of per-location allocation quantities" });
  }
  if (a.units !== undefined) {
    if (a.units.length !== a.quantity) {
      ctx.addIssue({ code: "custom", path: ["units"], message: "an action that names units names exactly `quantity` of them" });
    }
    for (let i = 1; i < a.units.length; i++) {
      if (a.units[i].number <= a.units[i - 1].number) {
        ctx.addIssue({ code: "custom", path: ["units", i], message: "units must be ascending by number, each named once" });
        break;
      }
    }
    if (!slot.wire_extras.includes("serial_number")) {
      a.units.forEach((u, i) => {
        if (u.serial_number !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["units", i, "serial_number"],
            message: "only a receive (committed_to_staged) captures a serial; every other step names units by number",
          });
        }
      });
    }
  }
  const issue = allocationUnitsIssue(a.units?.map((u) => u.number), a.allocations);
  if (issue !== null) ctx.addIssue({ code: "custom", path: ["allocations"], message: issue });
});

/**
 * An inbound step's movement-id slot, read off its arm's `slot_key`
 * (`CUSTODY_TRANSITIONS`). The RENTAL arm is read first, as the outbound
 * `duplicateCustodySlots` does: wherever an inbound step has both arms they
 * carry the same slot, and a Subrent-only step has no sale arm.
 */
function inboundMovementSlot(id: InboundTransitionId): string {
  const { arms } = transitionSlot("inbound", id);
  return (arms.rental ?? arms.sale)?.slot_key ?? id;
}

/**
 * An ordered list of actions on ONE inbound booking. Each (movement slot, row)
 * pair at most once: a movement's id is `{session}|{type}|{subject}` under the
 * ROW's sub-session (ruling 65), so a repeat would write one movement twice.
 * Keyed on the SLOT, not the transition (core#159): `staged_to_damaged` and its
 * undo both write a `receive_flag`, and the two settles (`damaged_to_damaged_settled`,
 * `lost_to_lost_unrecovered`) both a `return_to_supplier`. The applier (`applyInboundCustodyActions`) refuses the
 * same pairs. Make it two saves, or one action with the summed quantity.
 */
export const InboundBookingActions: z.ZodType<InboundBookingActionType[]> = z.array(InboundBookingAction).min(1).superRefine(
  (actions, ctx) => {
    const seen = new Set<string>();
    actions.forEach((a, i) => {
      const movement = inboundMovementSlot(a.transition);
      const slot = `${movement}|${a.path_source_item.join("/")}`;
      if (seen.has(slot)) {
        ctx.addIssue({
          code: "custom",
          path: [i],
          message: `two actions would write the same "${movement}" movement for one row; sum the quantity or make two saves`,
        });
      }
      seen.add(slot);
    });
  },
);

/** One inbound booking's actions in a lever request — the twin of `BookingUpdate`. */
export interface InboundBookingUpdateType {
  uid: string;
  /** The booking's version at read time; a stale one is a 409. */
  version: number;
  actions: InboundBookingActionType[];
}

/** Zod schema for {@link InboundBookingUpdateType}. */
export const InboundBookingUpdate: z.ZodType<InboundBookingUpdateType> = z.object({
  uid: BookingId,
  version: z.int().min(0),
  actions: InboundBookingActions,
});

/**
 * Body of `PUT /purchase-receipts/{uid}/bookings` — the inbound lever, the twin
 * of `BulkBookingUpdateInput` (`PUT /fulfillments/{uid}/bookings`).
 *
 * - `version` — the receipt document's version at read time.
 * - `uuid_session` — ONE session for the operator action, reused across retries
 *   (see `UpdateBookingInputType.uuid_session`); each row's movements take the
 *   row's sub-session under it.
 * - `date` — the physical instant the steps happened; absent is now. The same
 *   field as the outbound lever's (ruling 76), with the same api bounds: never
 *   later than now, never a date that replays a bucket negative, never inside
 *   Xero's live lock date for a step that posts (`UpdateBookingInputType.date`).
 * - `reference` — the supplier's delivery note, stamped on every movement.
 */
export interface BulkInboundBookingUpdateInputType {
  version: number;
  updates: InboundBookingUpdateType[];
  uuid_session: string;
  date?: string;
  reference?: string;
}

/** Zod schema for {@link BulkInboundBookingUpdateInputType}. */
export const BulkInboundBookingUpdateInput: z.ZodType<BulkInboundBookingUpdateInputType> = z.object({
  version: z.int().min(0),
  updates: z.array(InboundBookingUpdate).min(1),
  uuid_session: z.uuid(),
  date: chicagoInstant().optional(),
  reference: z.string().max(200).optional(),
}).superRefine((b, ctx) => {
  const seen = new Set<string>();
  b.updates.forEach((u, i) => {
    if (seen.has(u.uid)) ctx.addIssue({ code: "custom", path: ["updates", i, "uid"], message: "a booking is addressed once per request" });
    seen.add(u.uid);
  });
  // A step with a `wire_pairing` travels with that step: the damaged settle is
  // an exchange take-back (ruling 83) and goes with the exchange line's receive.
  // The lever checks the pairing itself.
  const sent = new Set<CustodyTransitionId>(b.updates.flatMap((u) => u.actions.map((a) => a.transition)));
  b.updates.forEach((u, i) => {
    u.actions.forEach((a, j) => {
      const pairing = transitionSlot("inbound", a.transition).wire_pairing;
      if (pairing !== null && !sent.has(pairing)) {
        ctx.addIssue({
          code: "custom",
          path: ["updates", i, "actions", j, "transition"],
          message: `${a.transition} is accepted only as the take-back of a same_trip exchange line received (${pairing}) ` +
            "in the same request; settle a record's units on the record (return_to_supplier)",
        });
      }
    });
  });
});
