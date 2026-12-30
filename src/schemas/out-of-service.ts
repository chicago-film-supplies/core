/**
 * OutOfService document schema — Firestore collection: out-of-service
 *
 * An OOS record tracks a quantity of inventory taken out of service for one
 * reason (cleaning, damaged, maintenance, lost).
 *
 * ## A STATE on a shelf, or a PLACE at the record (owner, 2026-09-25)
 *
 * A `lost` unit is on no shelf anywhere; a `damaged`, `cleaning` or
 * `maintenance` unit HAS a location — usually in the building, sometimes at a
 * vendor. So the record's `breakdown` says WHERE its units are, the way a
 * booking's breakdown does:
 *
 * | bucket                | the units are                              | put there by                  |
 * |-----------------------|--------------------------------------------|-------------------------------|
 * | `flagged`             | on a CFS shelf, flagged                    | a `flag` movement             |
 * | `away`                | at the record: lost, or at `destination`   | `send_away` / `mark_lost`     |
 * | `written_off`         | gone                                       | `write_off`                   |
 * | `returned_to_service` | back in service                            | `return_to_service`, a clear  |
 * | `returned_to_supplier`| settled to the supplier's account (subrent)| `return_to_supplier`          |
 *
 * `returned_to_supplier` is a RENTED unit that cannot go back — lost at the
 * customer, or damaged — settled to the supplier's account rather than
 * physically returned (api-cloudrun#1360). ⚠️ The record's `supplier` field is
 * the REPAIR vendor, not this; the subrent is named by the settling movement's
 * `sources[]` AND, since one-document-model ruling 54, by the record's own
 * (below).
 *
 * ⭐ **The booking analogy.** A unit at a customer is `out` and stands AT THE
 * BOOKING, which names its destination; a unit at a vendor is `away` and stands
 * AT THIS RECORD, which names its `destination`. Coming back is
 * `return_to_service`, as coming back from a customer is `check_in`.
 *
 * `draft/planned/active/blocked` used to be buckets here. They are CARD
 * statuses — a card is an event or a task — and they said nothing about where a
 * unit was, which is the one question the ledger needs answered. The task of
 * repairing or cleaning goes to cards (deferred); the record keeps placement.
 *
 * **Σ buckets ≤ `quantity`, not `===`.** A record with a future start holds
 * units in NO bucket: they are still in service on their shelf, and its window
 * is reserved on `stock/{P}` through the record itself. The shortfall is "not
 * yet in effect".
 *
 * The HISTORY of a record is the movement journal — every movement naming it
 * in `sources[]` — not a field on it. The embedded `transactions[]` it carried
 * (a CRMS-era log that only ever held `open`) is gone.
 *
 * `sources` is a polymorphic 0..N list using the shared `DocSourceType` shape
 * (`{ collection, uid, label }`). Conventions:
 *   - OOS from a booking update → `bookings:<uid>` + `orders:<uid>`
 *   - OOS manually attached to an order → one entry: `orders:<uid>`
 *   - A HIRED unit, from the moment it goes out of service → also its hire,
 *     `bookings:<inbound uid>` + `purchases:<uid>` (ruling 212)
 *   - A unit RECEIVED damaged → its inbound booking and `purchases:<uid>`
 *   - Fully ad-hoc OOS (shelf maintenance) → empty array
 *
 * ⚠️ **The keys do not all mean the same thing, so read the collection, not
 * just the presence.** `orders:` and its booking name the CAUSE: the order
 * whose customer lost or damaged the unit, the party a replacement line bills.
 * `purchases:` and its booking name the OWNER: the hire the unit is owed back
 * on, whose supplier bills CFS for it (charged from the mark, ruling 335). A
 * record can carry both, and then surfaces on both sides' diffs. Neither binds
 * `dates.start` but a booking's.
 *
 * A record has ONE owner (ruling 324), derived and never stored
 * ({@link recordHire}); changing it (ruling 327) rewrites the hire's two keys
 * together. CFS's own unit never names a purchase here: where it was found is
 * `found_during`.
 *
 * The companion `query_by_sources: string[]` (`["<collection>:<uid>", ...]`)
 * gives Firestore `array-contains` filtering for both order- and
 * booking-detail lookups without sub-object equality issues.
 */
import { z } from "zod";
import { BookedProductUid, FirestoreId, ItemUid, OutOfServiceId, ThreadId } from "./_uid.ts";
import { HireRow, type HireRowType, HireShares, hireSharesIssue, type HireShareType } from "./hire.ts";
import { chicagoInstant } from "./_datetime.ts";
import {
  Address,
  type AddressType,
  ActorRef,
  type ActorRefType,
  DocSource,
  type DocSourceType,
  FirestoreTimestamp,
  type FirestoreTimestampType,
  OOS_FLAG_REASONS,
  type OOSFlagReasonType,
  OOSReasonEnum,
  type OOSReasonType,
  OrgSnapshotCore,
  type OrgPathNodeType,
  STORE_ENTRY_HEAD,
  STORE_LOCATION_HEAD,
  type StoreEntryBase,
  type StoreLocationBase,
  storeLocationsField,
  storeQuantityField,
  TimestampFields,
  UidNameRef,
  type UidNameRefType,
} from "./common.ts";
import { type BookingDestinationRef, BookingDestinationRefSchema } from "./booking.ts";
import { allocationUnitsIssue, MovementAllocationInput, type MovementAllocationInputType } from "./transaction.ts";
import { UnitSet } from "./unit.ts";
import { rowOffBookingIssue } from "../utils/booking-id.ts";

// ── Status ───────────────────────────────────────────────────────

/**
 * Derived, never client-set, by `deriveOOSStatus` (`@cfs/core/utils/out-of-service`):
 * `canceled` once `canceled_at` is set, `complete` once every unit is written
 * off or back in service, `active` otherwise.
 *
 * `active` rather than `open`: orders, bookings, cards and recurrences all say
 * `active` for "in progress".
 */
export const OOS_STATUSES = ["active", "complete", "canceled"] as const;
/** Allowed out-of-service statuses. See {@link OOS_STATUSES}. */
export type OOSStatusType = typeof OOS_STATUSES[number];
/** Zod schema for OOSStatusType. */
export const OOSStatusEnum: z.ZodType<OOSStatusType> = z.enum(OOS_STATUSES);

/** The only status a client may ask for; the writer translates it into `canceled_at`. */
export const OOS_USER_STATUSES = ["canceled"] as const;

// ── Breakdown ───────────────────────────────────────────────────────

/** Where a record's units are — see the module docblock's table. */
export const OOS_BREAKDOWN_KEYS = ["flagged", "away", "written_off", "returned_to_service", "returned_to_supplier"] as const;
/** One out-of-service breakdown bucket. */
export type OOSBreakdownKeyType = typeof OOS_BREAKDOWN_KEYS[number];

/**
 * The RESOLVED buckets: a unit in one of them is no longer out of service at
 * this record — gone, back in service, or settled to its supplier. A record
 * whose every unit is resolved is `complete` (`deriveOOSStatus`), and an open
 * record consumes stock only for its unresolved units (`oosConsumes`).
 *
 * 🔴 **Sum resolved units through this list, never by naming keys.** A sum
 * spelled `written_off + returned_to_service` compiled straight through the
 * arrival of `returned_to_supplier` and would have left a settled record
 * `active` and consuming stock forever.
 */
export const OOS_BREAKDOWN_TERMINAL_KEYS = ["written_off", "returned_to_service", "returned_to_supplier"] as const;
/** One {@link OOS_BREAKDOWN_TERMINAL_KEYS} member. */
export type OOSBreakdownTerminalKeyType = typeof OOS_BREAKDOWN_TERMINAL_KEYS[number];

/** Operator-facing labels, one per {@link OOS_BREAKDOWN_KEYS} member. */
export const OOS_BREAKDOWN_LABELS: Readonly<Record<OOSBreakdownKeyType, string>> = {
  flagged: "Flagged",
  away: "Away",
  written_off: "Written Off",
  returned_to_service: "Returned To Service",
  returned_to_supplier: "Returned To Supplier",
};

/**
 * Per-bucket quantities. Σ ≤ `quantity` — the shortfall is "not yet in effect".
 *
 * `returned_to_supplier` is REQUIRED: every stored record states it (the api's
 * writers state it, a backfill zero-filled the rest — prod, dev and `test`, read
 * 0 missing on 2026-10-26). The update INPUT still accepts it absent
 * ({@link OOSBreakdownInputType}): a client built before the bucket sends four
 * keys, and that is no change, not an un-settle.
 */
export interface OOSBreakdown {
  flagged: number;
  away: number;
  written_off: number;
  returned_to_service: number;
  /** Settled to the supplier's account (subrent). */
  returned_to_supplier: number;
}

/** Zod schema for OOSBreakdown. */
export const OOSBreakdownSchema: z.ZodType<OOSBreakdown> = z.strictObject({
  flagged: z.int().min(0).meta({ column: true, label: "Flagged" }),
  away: z.int().min(0).meta({ column: true, label: "Away" }),
  written_off: z.int().min(0).meta({ column: true, label: "Written Off" }),
  returned_to_service: z.int().min(0).meta({ column: true, label: "Returned To Service" }),
  returned_to_supplier: z.int().min(0).meta({ column: true, label: "Returned To Supplier" }),
});

/**
 * The breakdown a client SENDS: {@link OOSBreakdown} with `returned_to_supplier`
 * optional. Storage is tightened, not the input (a client built before the
 * bucket is not rebuilt in step), so an absent key reads as 0 here, through
 * {@link oosBucketQuantity}.
 */
export interface OOSBreakdownInputType {
  flagged: number;
  away: number;
  written_off: number;
  returned_to_service: number;
  /** Optional on input: a pre-bucket client sends four keys. */
  returned_to_supplier?: number;
}

/** Zod schema for {@link OOSBreakdownInputType}. */
export const OOSBreakdownInput: z.ZodType<OOSBreakdownInputType> = z.object({
  flagged: z.int().min(0),
  away: z.int().min(0),
  written_off: z.int().min(0),
  returned_to_service: z.int().min(0),
  // Optional on INPUT only — see the interface. Storage requires it.
  returned_to_supplier: z.int().min(0).optional(),
});

/**
 * One bucket of a breakdown, reading an ABSENT key as 0 — the way a
 * reader touches a bucket of an INPUT, where `returned_to_supplier` may be absent. An absent
 * key read raw is `undefined`, and `undefined` in a sum is `NaN`, which a `>`
 * comparison then reads as false: the guards that refuse over-placement go
 * silent rather than loud.
 */
export function oosBucketQuantity(b: Partial<OOSBreakdown>, key: OOSBreakdownKeyType): number {
  return b[key] ?? 0;
}

/** Σ of `keys` (every bucket by default), each read through {@link oosBucketQuantity}. */
export function sumOOSBuckets(
  b: Partial<OOSBreakdown>,
  keys: readonly OOSBreakdownKeyType[] = OOS_BREAKDOWN_KEYS,
): number {
  let total = 0;
  for (const key of keys) total += oosBucketQuantity(b, key);
  return total;
}

/** Every bucket stated, an absent one as 0 — for a caller that needs the full shape. */
export function fullOOSBreakdown(b: Partial<OOSBreakdown>): Required<OOSBreakdown> {
  const full = {} as Required<OOSBreakdown>;
  for (const key of OOS_BREAKDOWN_KEYS) full[key] = oosBucketQuantity(b, key);
  return full;
}

/**
 * Which units sit in each bucket of a record, on a serialized product
 * (`api-cloudrun/.claude/plans/serial-tracking.md` D6). Each set is a
 * canonical `UnitSet`, and the sets are pairwise disjoint.
 *
 * `units[k].length ≤ breakdown[k]`, not `===`: a historic record (24 walkie
 * losses on Replacement lines among them) names no unit at all, and writes off
 * without vacating anything.
 */
export interface OOSUnitsType {
  away: number[];
  flagged: number[];
  returned_to_service: number[];
  written_off: number[];
  /** Required in storage, as {@link OOSBreakdown.returned_to_supplier}. */
  returned_to_supplier: number[];
}

/** Every bucket's set must be disjoint from the others: a unit is in one bucket at a time. */
function unitsDisjoint(sets: Partial<OOSUnitsType>, ctx: z.RefinementCtx): void {
  const seen = new Map<number, OOSBreakdownKeyType>();
  for (const key of OOS_BREAKDOWN_KEYS) {
    for (const n of oosBucketUnits(sets, key)) {
      const other = seen.get(n);
      if (other !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `unit ${n} is in both "${other}" and "${key}"; a unit is in one bucket at a time`,
        });
      }
      seen.set(n, key);
    }
  }
}

/** Zod schema for {@link OOSUnitsType}. */
export const OOSUnitsSchema: z.ZodType<OOSUnitsType> = z.strictObject({
  away: UnitSet,
  flagged: UnitSet,
  returned_to_service: UnitSet,
  written_off: UnitSet,
  returned_to_supplier: UnitSet,
}).superRefine(unitsDisjoint);

/** The unit sets a client SENDS: {@link OOSUnitsType} with `returned_to_supplier` optional. */
export interface OOSUnitsInputType {
  away: number[];
  flagged: number[];
  returned_to_service: number[];
  written_off: number[];
  /** Optional on input, as {@link OOSBreakdownInputType.returned_to_supplier}. */
  returned_to_supplier?: number[];
}

/** Zod schema for {@link OOSUnitsInputType}. */
export const OOSUnitsInput: z.ZodType<OOSUnitsInputType> = z.object({
  away: UnitSet,
  flagged: UnitSet,
  returned_to_service: UnitSet,
  written_off: UnitSet,
  returned_to_supplier: UnitSet.optional(),
}).superRefine(unitsDisjoint);

/** One bucket's unit set, reading an ABSENT set as `[]` — {@link oosBucketQuantity}'s twin. */
export function oosBucketUnits(units: Partial<OOSUnitsType>, key: OOSBreakdownKeyType): number[] {
  return units[key] ?? [];
}

function unitsOverBreakdown(
  units: OOSUnitsInputType,
  breakdown: OOSBreakdownInputType,
  ctx: z.RefinementCtx,
  path: (string | number)[],
): void {
  for (const key of OOS_BREAKDOWN_KEYS) {
    const named = oosBucketUnits(units, key).length;
    const held = oosBucketQuantity(breakdown, key);
    if (named > held) {
      ctx.addIssue({
        code: "custom",
        path: [...path, key],
        message: `"${key}" names ${named} units but holds ${held}`,
      });
    }
  }
}

/** A location within a store affected by an out-of-service record. */
export interface OOSStoreLocation extends StoreLocationBase {
  transactionQuantity: number;
  max?: number | null;
}

/** A store affected by an out-of-service record. */
export type OOSStore = StoreEntryBase<OOSStoreLocation>;

/**
 * Date object — booking-style start/end with paired Firestore timestamps.
 *
 * `start` is the instant the units went out of service — or, for a record not
 * yet in effect, will. `end` is when they are due back (a vendor trip) or came
 * back.
 */
export interface OOSDates {
  start: string | null;
  start_fs: FirestoreTimestampType | null;
  end: string | null;
  end_fs: FirestoreTimestampType | null;
}

/**
 * A product named by `{uid, name}`. The `name` links to the PRODUCT's page,
 * not the row's: `TableCell` resolves `linkTo` through the uid of the object
 * the value sits in, which is why the name is nested here and not at the root.
 */
export interface ProductRefType {
  uid: string;
  name: string;
}

/** Zod schema for {@link ProductRefType}. Labelless — the key holding it names the column. */
export const ProductRef: z.ZodType<ProductRefType> = z.strictObject({
  // A custom line's own uid on a custom rental's record (ruling 328): its name links nowhere.
  uid: BookedProductUid,
  name: z.string().min(1).meta({ pii: "none", column: true, linkTo: "productDetail" }),
});

/** The collections a unit may be {@link FoundDuringType found out of service} working on. */
export const FOUND_DURING_COLLECTIONS: readonly ["orders", "purchases"] = ["orders", "purchases"];

/** The document and row someone was working on when they found units out of service. */
export interface FoundDuringType {
  source: { collection: typeof FOUND_DURING_COLLECTIONS[number]; uid: string };
  /** The row, in that document's path space. */
  path_source_item: string[];
}

const FOUND_DURING = {
  source: z.strictObject({ collection: z.enum(FOUND_DURING_COLLECTIONS), uid: FirestoreId }),
  path_source_item: z.array(ItemUid).min(1),
};

/** Zod schema for a stored {@link FoundDuringType}. */
export const FoundDuring: z.ZodType<FoundDuringType> = z.strictObject(FOUND_DURING);

/** Zod schema for a {@link FoundDuringType} a client sends. */
export const FoundDuringInput: z.ZodType<FoundDuringType> = z.object({
  ...FOUND_DURING,
  source: FOUND_DURING.source.strip(),
});

/** {@link OutOfService.query_by_found_during} for a pointer, or `null` for none. */
export function foundDuringKey(found: FoundDuringType | null): string | null {
  return found === null ? null : `${found.source.collection}:${found.source.uid}`;
}

/** An out-of-service record tracking inventory removed from active service. */
export interface OutOfService {
  uid: string;
  uid_product: string;
  /**
   * The product, with its name. `uid_product` is its flat query mirror. The
   * name is live while the record is `active` (a rename cascades to it) and
   * frozen once the record is terminal.
   */
  product: ProductRefType;
  number: number;
  reason: OOSReasonType;
  status: OOSStatusType;
  quantity: number;
  breakdown: OOSBreakdown;
  /**
   * Which units sit in each bucket — `null` when the record names no unit (a
   * bulk product, or a serialized one before its roster was seeded). See
   * {@link OOSUnitsType}.
   *
   * 🔴 **REQUIRED-nullable, never optional**, for the reason and by the four
   * steps `Booking.units` records (serial-tracking D2/D6). Census 2026-10-04
   * after the backfill: 325/325 prod and 382/382 dev records carry the key.
   */
  units: OOSUnitsType | null;
  canceled_at: FirestoreTimestampType | null;
  organization: {
    uid: string | null;
    path: OrgPathNodeType[];
    crms_id: number | null;
  } | null;
  dates: OOSDates;
  /**
   * Where the `away` units are — a vendor's address — or `null` (a lost unit
   * is nowhere; flagged units are on a shelf). The booking analogy: a booking
   * names where its `out` units went, and this names where its `away` ones did.
   * Same shape as a booking's delivery/collection ref.
   */
  destination: BookingDestinationRef | null;
  /** Flat query key for {@link destination}: `destination?.uid ?? null`. */
  uid_destination: string | null;
  /**
   * Who does the work — the Xero contact a repair or cleaning bill goes to.
   * Not always the `destination`'s occupant. A point-in-time `{uid, name}`
   * snapshot, like `Movement.supplier`.
   */
  supplier: UidNameRefType | null;
  sources: DocSourceType[];
  query_by_sources: string[];
  /**
   * The ROW the record was raised from (one-document-model ruling 65a, D8;
   * core#155): a row of its CAUSE booking's source document, in that source's
   * path space — the order's (shared with the fulfillment) for an outbound
   * booking source, the purchase's (shared with the receipt) for an inbound
   * one ({@link recordBookingSources}). `null` names no row: a record sourced to no booking, or one whose
   * writer was never told which row (a standalone record POSTed without one).
   *
   * Two rows of one product, leg and kit ancestry share one booking, so
   * `sources[]` cannot say whose units these are; without this every reader
   * guessed (first row, newest record, owner row) and the guesses disagreed.
   *
   * ⚠️ **The CAUSE, never the resolution.** When an outbound booking source is
   * named the row is on it; otherwise on an inbound one. A settle's
   * `purchases:` and inbound `bookings:` sources name where the units went BACK
   * (ruling 54), and the settle movement carries that row; this does not move.
   *
   * ⚠️ **Three meanings, one name, one path space.** A movement's
   * `path_source_item` is a FACT (the row it acted for, never edited); a billing
   * row's is the MOVE pointer (ruling 86); a record's is this cause row, a
   * POINTER that follows its row: the carry / repoint that moves the record to
   * a successor booking rewrites it with `sources[]`, and a row moved inside
   * its grain (D7) re-points it. Its writers are named in the propagation
   * catalog (`custody-transfer:bookings-to-out-of-service`,
   * `update-order:row-moves-to-out-of-service`,
   * `update-purchase:row-moves-to-out-of-service`).
   *
   * 🔴 **REQUIRED-nullable, never optional**, as {@link units}: every writer
   * states it, so an absent key is a writer that forgot, not a record with no row.
   */
  path_source_item: string[] | null;
  /**
   * Where the units were FOUND out of service, when that is not what they were
   * lost or damaged BY (rulings 225, 322): CFS's own unit found damaged while
   * prepping an order, or marked from the receipt that bought it. `null` is
   * everything else.
   *
   * 🔴 **Never billing.** `sources[]` is who may be billed for the units
   * (`orderOutOfServiceInputs`, `purchaseOutOfServiceInputs`), so a document
   * named here is never named there: an owned unit's record naming its purchase
   * in `sources[]` would expect a supplier charge for CFS's own damage. It says
   * where the mark was made, not which unit: no loss report reads it.
   *
   * A pointer that follows its row, as {@link path_source_item} does:
   * `update-order:row-moves-to-out-of-service` and
   * `update-purchase:row-moves-to-out-of-service` re-point it.
   */
  found_during: FoundDuringType | null;
  /** Flat query key for {@link found_during}: its `"<collection>:<uid>"`, or `null`. */
  query_by_found_during: string | null;
  /**
   * The record these units were split from, then the ones IT was split from;
   * `[]` for a record that is no split. A split is one record's units going to a
   * new one: a reason edit, a change of owner, or what a partial undo leaves out
   * of service. Two records opened by one mark, one per owner, are not a split.
   *
   * It is what finds the units' files: a photo stays on the record it was added
   * to, so a reader asks for `[uid, ...split_from]`, as `Organization.merged_from`
   * is read. Nothing is copied or moved.
   *
   * Stated by the writer that opens the record, and never changed after.
   */
  split_from: string[];
  crms_id?: number | null;
  crms_stock_level_id?: number | null;
  stores: OOSStore[];
  query_by_uid_store: string[];
  query_by_uid_location: string[];
  uid_thread?: string;
  version: number;
  created_by: ActorRefType;
  updated_by: ActorRefType;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

const OOSStoreLocationSchema: z.ZodType<OOSStoreLocation> = z.strictObject({
  ...STORE_LOCATION_HEAD,
  quantity: storeQuantityField(z.int()),
  transactionQuantity: z.int(),
  max: z.int().nullable().optional(),
});

// core#95 batch 12 REFUSED this default on the theory that
// `api-cloudrun/src/services/bookings.ts` names a real staged-input case ("the
// warehouse can fill these in via PUT once the actual location is known"). Batch
// 16 re-checked: `api-cloudrun/src/services/bookings.ts` creates an OOS record with a bare `stores: []` —
// no per-store `OOSStore` object ever constructed there, staged or otherwise —
// and neither `api-cloudrun/src/services/outOfService.ts` (`data.stores ?? []`,
// pass-through) nor any manager component builds one either
// (`manager/src/components/outOfService/OOSStores.tsx` only reads `.locations`;
// no add-store UI exists). `OOSStore.locations` was already required on the
// INTERFACE for both inputs (they type `stores?: OOSStore[]`, not a separate
// lenient shape), so the staged-input case this default was protecting has no
// call site anywhere in either repo. Removed rather than split.
const OOSStoreSchema: z.ZodType<OOSStore> = z.strictObject({
  ...STORE_ENTRY_HEAD,
  quantity: storeQuantityField(z.int()),
  locations: storeLocationsField(OOSStoreLocationSchema),
});

const OOSDatesSchema: z.ZodType<OOSDates> = z.strictObject({
  start: chicagoInstant().meta({ serverSortVia: "dates.start_fs", column: true, label: "Start" }).nullable(),
  start_fs: FirestoreTimestamp.nullable(),
  end: chicagoInstant().meta({ serverSortVia: "dates.end_fs", column: true, label: "End" }).nullable(),
  end_fs: FirestoreTimestamp.nullable(),
});

/** A record's booking sources, split by ladder ({@link recordBookingSources}). */
export interface RecordBookingSources {
  /** The booking ids of its order's bookings. */
  outbound: string[];
  /** The booking ids of its purchases' bookings. */
  inbound: string[];
}

/**
 * **Which ladder each of a record's `bookings:` sources is on.** Both ladders'
 * bookings are one collection (W2 C13, ruling 233), so the source prefix no
 * longer says; the booking id's first segment does, because order and purchase
 * uids are disjoint (ruling 233: a `source.uid` equality states the ladder).
 *
 * A booking is INBOUND exactly when the record also names `purchases:<its first
 * segment>` — every record a purchase settles or receives names its purchase,
 * which is the key `purchaseOutOfServiceInputs` (`@cfs/core/utils/quantityAccounting`)
 * finds it by. Every other booking source is OUTBOUND, as every `bookings:`
 * source was before the inbound collection folded in.
 *
 * The one reader of a record's booking sources by ladder; the api's
 * `recordOwner` and `lossUndoRefusal` read it rather than a prefix.
 */
export function recordBookingSources(queryBySources: readonly string[]): RecordBookingSources {
  const purchases = new Set(queryBySources.filter((s) => s.startsWith("purchases:")).map((s) => s.slice("purchases:".length)));
  const out: RecordBookingSources = { outbound: [], inbound: [] };
  for (const s of queryBySources) {
    if (!s.startsWith("bookings:")) continue;
    const id = s.slice("bookings:".length);
    (purchases.has(id.split(":")[0]) ? out.inbound : out.outbound).push(id);
  }
  return out;
}

/**
 * **The hire a record's units are owed back on** (ruling 327: the owner is
 * derived, never stored): its one inbound booking, or `null` when the units are
 * CFS's. A record has ONE owner (ruling 324), so at most one; a Buy's inbound
 * booking is the purchase that brought a unit CFS owns, so the caller, which
 * holds the booking, asks `type === "rental"` of it.
 */
export function recordHire(queryBySources: readonly string[]): string | null {
  const { inbound } = recordBookingSources(queryBySources);
  return inbound.length === 1 ? inbound[0] : null;
}

/**
 * Why a record's {@link OutOfService.path_source_item} is not a row of its cause
 * booking, or `null` when it is (or names none). The cause is the ONE outbound
 * booking when the record names one; otherwise the row must be on one of its
 * inbound bookings (a unit received damaged, a take-back: born on an inbound
 * booking, and a later settle may append another). {@link recordBookingSources}
 * says which ladder each source is on.
 */
function recordRowIssue(path: readonly string[] | null, queryBySources: readonly string[]): string | null {
  if (path === null) return null;
  const { outbound, inbound } = recordBookingSources(queryBySources);
  if (outbound.length > 1) {
    return "a record naming a row names ONE outbound booking in sources[], so the row is on it";
  }
  if (outbound.length === 1) return rowOffBookingIssue(path, outbound[0]);
  if (inbound.length === 0) {
    return "path_source_item names a row of the record's cause booking, and sources[] names no booking";
  }
  if (inbound.some((id) => rowOffBookingIssue(path, id) === null)) return null;
  return `row ${path.join("/")} is on none of the record's inbound bookings (${inbound.join(", ")})`;
}

/** Zod schema for OutOfService. */
export const OutOfServiceSchema: z.ZodType<OutOfService> = z.strictObject({
  uid: OutOfServiceId,
  uid_product: BookedProductUid,
  // Optional until the backfill — see the interface field's own note.
  product: ProductRef.meta({ label: "Product" }),
  number: z.int().meta({ column: true, label: "#", linkTo: "outOfServiceDetail", serverSortVia: "number" }),
  reason: OOSReasonEnum.meta({ column: true, label: "Reason" }),
  status: OOSStatusEnum.meta({ column: true, label: "Status" }),
  quantity: z.int().meta({ serverSortVia: "quantity", column: true, label: "Quantity" }),
  breakdown: OOSBreakdownSchema,
  // Required-nullable — see the interface field's own note. `null` names no unit.
  units: OOSUnitsSchema.nullable(),
  canceled_at: FirestoreTimestamp.nullable().meta({ column: true, label: "Canceled" }),
  organization: z.strictObject({
    ...OrgSnapshotCore,
    crms_id: z.int().nullable(),
  }).nullable().meta({ label: "Organization" }),
  dates: OOSDatesSchema,
  destination: BookingDestinationRefSchema.nullable().meta({ label: "Destination" }),
  uid_destination: FirestoreId.nullable(),
  // ⚠️ The `label` is REQUIRED: `UidNameRef.name` is a labelless column, so the
  // key holding it must name it (`display-columns.test.ts` T9).
  supplier: UidNameRef.nullable().meta({ label: "Supplier" }),
  // Bare `z.array(DocSource)` — the dropped `.default([])` is core#95 batch
  // 10. 2/2 prod, 4/4 dev already carry the key (`createOutOfServiceRecord`
  // writes a literal `sources: [...]`).
  sources: z.array(DocSource).meta({ label: "Source" }),
  query_by_sources: z.array(z.string()),
  // Required-nullable — see the interface field's own note. `null` names no row.
  path_source_item: z.array(ItemUid).min(1).nullable(),
  // Required-nullable: A11 stamps `null` on every stored record.
  found_during: FoundDuring.nullable(),
  query_by_found_during: z.string().nullable(),
  split_from: z.array(OutOfServiceId),
  crms_id: z.int().nullable().optional(),
  crms_stock_level_id: z.int().nullable().optional(),
  stores: z.array(OOSStoreSchema).meta({ label: "Store" }),
  query_by_uid_store: z.array(FirestoreId),
  query_by_uid_location: z.array(FirestoreId),
  uid_thread: ThreadId.optional(),
  version: z.int().min(0).default(0),
  created_by: ActorRef.meta({ column: true, label: "Created By" }),
  updated_by: ActorRef.meta({ column: true, label: "Updated By" }),
  ...TimestampFields,
}).superRefine((doc, ctx) => {
  const placed = sumOOSBuckets(doc.breakdown);
  if (placed > doc.quantity) {
    ctx.addIssue({
      code: "custom",
      path: ["breakdown"],
      message: `breakdown places ${placed} units but the record holds ${doc.quantity}`,
    });
  }
  if (doc.units != null) unitsOverBreakdown(doc.units, doc.breakdown, ctx, ["units"]);
  if (doc.uid_destination !== (doc.destination?.uid ?? null)) {
    ctx.addIssue({
      code: "custom",
      path: ["uid_destination"],
      message: "uid_destination must mirror destination.uid",
    });
  }
  if (doc.product.uid !== doc.uid_product) {
    ctx.addIssue({
      code: "custom",
      path: ["uid_product"],
      message: "uid_product must mirror product.uid",
    });
  }
  if (doc.split_from.includes(doc.uid)) {
    ctx.addIssue({ code: "custom", path: ["split_from"], message: `a record cannot be split from itself (${doc.uid})` });
  }
  const found = foundDuringKey(doc.found_during);
  if (doc.query_by_found_during !== found) {
    ctx.addIssue({ code: "custom", path: ["query_by_found_during"], message: "query_by_found_during must mirror found_during.source" });
  }
  if (found !== null && doc.query_by_sources.includes(found)) {
    ctx.addIssue({
      code: "custom",
      path: ["found_during"],
      message: `${found} is named in sources[], so the units were lost or damaged by it, not only found during it`,
    });
  }
  const rowIssue = recordRowIssue(doc.path_source_item, doc.query_by_sources);
  if (rowIssue !== null) ctx.addIssue({ code: "custom", path: ["path_source_item"], message: rowIssue });
}).meta({
  title: "Out of Service Record",
  collection: "out-of-service",
  displayDefaults: {
    columns: ["number", "product.name", "reason", "organization.path", "quantity", "dates.start", "dates.end"],
    filters: {},
    sort: { column: "number", direction: "desc" },
    groupBy: [
      { field: null, label: "None" },
      { field: "reason", label: "Reason", kind: "enum" },
    ],
  },
});

// ── Inputs ───────────────────────────────────────────────────────────

/**
 * Where an `away` unit went, as an operator names it: an existing
 * `destinations` document, or an address the server resolves to one.
 *
 * An address goes through the SAME dedupe as an order leg's endpoint
 * (api-cloudrun `findOrCreateDestination`: mapbox id → coordinates → exact
 * text), into the ONE `destinations` pool. A destination is an address and
 * stores no role — the role lives on the reference (an order pair says
 * "deliver here", the record's `supplier` says who is paid) — so a vendor's
 * workshop and a customer's stage at one address are one document. Owner
 * ruling, 2026-09-27.
 *
 * A DISCRIMINATED union — `{ kind: "uid", uid }` or `{ kind: "address",
 * address }` — with no optional keys. The discriminator is what lets the PII
 * walker (`pii/walker.ts`) pick the address arm and mask it; a plain
 * `z.union` of `{uid}` / `{address}` has nothing to dispatch on, so the walker
 * skips it and the address ships raw (`tests/pii.test.ts` caught exactly
 * that). The address arm refuses `null`, which `Address` alone admits.
 */
export type OOSDestinationInputType =
  | { kind: "uid"; uid: string }
  | { kind: "address"; address: AddressType };

/** Zod schema for {@link OOSDestinationInputType}. */
export const OOSDestinationInput: z.ZodType<OOSDestinationInputType> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("uid"), uid: FirestoreId }),
  z.strictObject({ kind: z.literal("address"), address: Address }).refine(
    (d): d is { kind: "address"; address: AddressType } => d.address !== null,
    { message: "address is required", path: ["address"] },
  ),
]);

/** Input for creating an out-of-service record. */
export interface CreateOutOfServiceInputType {
  uid_product: string;
  reason: OOSReasonType;
  quantity: number;
  dates: { start?: string | null; end?: string | null };
  sources?: DocSourceType[];
  /**
   * One per operator action, client-minted OUTSIDE any retry loop. The record
   * takes its id from its first movement (`{uuid_session}|{type}|{subject}`),
   * so a retried create lands on the same id instead of opening a second
   * record — the idempotency a booking update already has.
   */
  uuid_session: string;
  /**
   * Which shelves the units are on (a flag) or leave from (a loss, a send-out).
   * Absent means the server allocates. Replaces `stores`: the record's
   * `stores[]` is derived from its movements.
   */
  allocations?: MovementAllocationInputType[];
  /** An existing destination or a new address — see {@link OOSDestinationInput}. */
  destination?: OOSDestinationInputType | null;
  /** The uid only — the server resolves the name. */
  supplier?: { uid: string } | null;
  /**
   * Which units the record takes, on a serialized product: a canonical
   * `UnitSet` of at most `quantity` numbers. A manual record picks from
   * unflagged shelf units (serial-tracking D6). When allocations name units
   * too, they partition this list.
   */
  units?: number[];
  /**
   * Whose units these are, on a bulk product with hired units on the shelf
   * (rulings 324, 327): one record opens per owner. See {@link HireShares}.
   */
  hires?: HireShareType[];
  /** Where the units were found — see {@link OutOfService.found_during}. */
  found_during?: FoundDuringType;
  /**
   * The ORDER ROW a booking-sourced record is raised from (one-document-model
   * ruling 65a, D8; core#155): two rows of one product, leg and kit ancestry
   * share one booking, so the booking named in `sources` cannot say whose units
   * these are. The api STORES it on the record as
   * {@link OutOfService.path_source_item}, never on the raising movement: a
   * POSTed record is standalone and its `flag` / `send_away` names no booking,
   * so `MovementSchema` refuses a row there. Absent, the record names none
   * (`null`). Only with a `bookings` source, and on that booking (the stored
   * refine checks the leg and the item).
   *
   * A record raised from a lost one ("From Lost") names the LOST record's row:
   * it continues that record's story.
   */
  path_source_item?: string[];
}

/** Zod schema for CreateOutOfServiceInput. */
export const CreateOutOfServiceInput: z.ZodType<CreateOutOfServiceInputType> = z.object({
  uid_product: FirestoreId,
  reason: OOSReasonEnum,
  quantity: z.number().int().positive(),
  dates: z.object({
    start: chicagoInstant().nullable().optional(),
    end: chicagoInstant().nullable().optional(),
  }),
  sources: z.array(DocSource).optional(),
  uuid_session: z.uuid(),
  allocations: z.array(MovementAllocationInput).min(1).optional(),
  destination: OOSDestinationInput.nullable().optional(),
  supplier: z.object({ uid: FirestoreId }).nullable().optional(),
  units: UnitSet.optional(),
  path_source_item: z.array(ItemUid).min(1).optional(),
  hires: HireShares.optional(),
  found_during: FoundDuringInput.optional(),
}).refine(
  (t) => !t.allocations || t.quantity === t.allocations.reduce((sum, a) => sum + a.quantity, 0),
  { message: "quantity must equal the sum of per-location allocation quantities", path: ["quantity"] },
).superRefine((t, ctx) => {
  if (t.units !== undefined && t.units.length > t.quantity) {
    ctx.addIssue({ code: "custom", path: ["units"], message: `names ${t.units.length} units but the record holds ${t.quantity}` });
  }
  const issue = allocationUnitsIssue(t.units, t.allocations);
  if (issue !== null) ctx.addIssue({ code: "custom", path: ["allocations"], message: issue });
  const hires = hireSharesIssue(t.hires, t.quantity, t.units);
  if (hires !== null) ctx.addIssue({ code: "custom", path: ["hires"], message: hires });
  if (t.path_source_item !== undefined) {
    const bookings = (t.sources ?? []).filter((src) => src.collection === "bookings");
    if (bookings.length === 0) {
      ctx.addIssue({ code: "custom", path: ["path_source_item"], message: "path_source_item names the order row a booking-sourced record is raised from, so it is sent with a bookings source" });
    } else {
      // The stored record's refine, made at the door so a stray row is a 400.
      const issue = recordRowIssue(t.path_source_item, (t.sources ?? []).map((src) => `${src.collection}:${src.uid}`));
      if (issue !== null) ctx.addIssue({ code: "custom", path: ["path_source_item"], message: issue });
    }
  }
}) as z.ZodType<CreateOutOfServiceInputType>;

/**
 * Input for updating an out-of-service record.
 *
 * `breakdown` (when supplied) is the complete next state, Σ ≤ `quantity`. The
 * writer turns each bucket change into the movement that makes it true —
 * `flag`, `send_away`, `return_to_service`, `write_off`, or a reversal of one.
 * `status` is server-derived; only `"canceled"` is honored.
 *
 * `reason` edits the record IN PLACE, and only among the flag reasons: a
 * `lost` ↔ other change is a change of PLACE, not of reason (R3). The writer
 * records it as a `flag` `{r → r′}`, so the journal keeps the history.
 *
 * `dates.start` is honored only on a record with no sources (ad-hoc); a
 * source-bound record's start reflects the upstream event that pinned it.
 */
export interface UpdateOutOfServiceInputType {
  status?: typeof OOS_USER_STATUSES[number];
  reason?: OOSFlagReasonType;
  breakdown?: OOSBreakdownInputType;
  /**
   * The complete next unit sets, beside the complete next `breakdown` it
   * names units for (and only with it). The writer moves exactly the units
   * whose bucket changed; a set is a fact, so the diff guesses nothing.
   */
  units?: OOSUnitsInputType;
  dates?: { start?: string | null; end?: string | null };
  destination?: OOSDestinationInputType | null;
  supplier?: { uid: string } | null;
  /**
   * The Owner control (ruling 327): the hire the record's OPEN units are owed
   * back on. Absent is no change; `null` is CFS's. Resolved units stay where
   * they are, on a sibling, as a reason change splits (api-cloudrun#1164).
   * Never stored: the writer rewrites `sources[]` (`planOwnerChange`,
   * `@cfs/core/utils/custody`).
   */
  hire?: HireRowType | null;
  /** Retired — the hire is named at the loss, or by {@link hire}. Present is a 400. */
  uid_purchase?: undefined;
  /** Retired — see {@link uid_purchase}. Present is a 400. */
  path_source_item?: undefined;
  /** Client-minted per operator action; names the movements this save writes. */
  uuid_session: string;
  version: number;
}

/**
 * A retired key of the settle's purchase picker, refused rather than stripped
 * (as `retiredKey` in `schemas/booking.ts`, OpenAPI meta included): a stale
 * client naming a purchase meant to settle against it.
 */
function retiredHireKey(key: "uid_purchase" | "path_source_item") {
  const why = "a unit's hire is named when it goes out of service, or changed with `hire`";
  return z.never({ error: `"${key}" is retired: ${why}` })
    .meta({ type: "null", not: {}, description: `Retired: ${why}. Present is a 400.` })
    .optional();
}

/** Zod schema for UpdateOutOfServiceInput. */
export const UpdateOutOfServiceInput: z.ZodType<UpdateOutOfServiceInputType> = z.object({
  status: z.enum(OOS_USER_STATUSES).optional(),
  reason: z.enum(OOS_FLAG_REASONS).optional(),
  breakdown: OOSBreakdownInput.optional(),
  units: OOSUnitsInput.optional(),
  dates: z.object({
    start: chicagoInstant().nullable().optional(),
    end: chicagoInstant().nullable().optional(),
  }).optional(),
  destination: OOSDestinationInput.nullable().optional(),
  supplier: z.object({ uid: FirestoreId }).nullable().optional(),
  hire: HireRow.nullable().optional(),
  uid_purchase: retiredHireKey("uid_purchase"),
  path_source_item: retiredHireKey("path_source_item"),
  uuid_session: z.uuid(),
  version: z.int().min(0),
}).superRefine((u, ctx) => {
  if (u.units === undefined) return;
  if (u.breakdown === undefined) {
    ctx.addIssue({ code: "custom", path: ["units"], message: "units are sent with the breakdown they name units for" });
    return;
  }
  unitsOverBreakdown(u.units, u.breakdown, ctx, ["units"]);
});
