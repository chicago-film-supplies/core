/**
 * The document refines of `BookingSchema` (`bookings`), which holds both
 * ladders' bookings (W2 C13, ruling 233). Each rule is stated once for both
 * ladders; {@link checkBookingLadder} is the one that reads the ladder.
 *
 * INTERNAL — not an entrypoint in `deno.json`'s `exports` map, and no barrel
 * re-exports it.
 *
 * @module
 */
import type { z } from "zod";
import { isCollectionLineType } from "./order.ts";
import { CUSTODY_LADDERS } from "./custody-ladders.ts";
import type { BookingLadderType } from "./transaction.ts";
import { rowOffBookingIssue } from "../utils/booking-id.ts";

/**
 * A booking's collection follows its OWN `type` (api-cloudrun#1154): a `rental`
 * comes back, so it names a collection; anything else never does, so both
 * `destinations.collection` and `uid_destination_collection` are `null`. The
 * flat id always equals the ref's `uid`, since every address-filtered query
 * reads the flat one. `bookingCollectionFor` (`@cfs/core/utils/bookings`) is the
 * one writer-side author; this is its stored mirror. Held on all 7,409 prod /
 * 7,414 dev bookings after the Phase 4 backfill (2026-09-29).
 *
 * On an INBOUND booking the same rule reads the other way round and is still
 * right: a Subrent (`rental`) goes BACK to its supplier, which is the pair's
 * collection leg; a Buy (`sale`) never leaves CFS.
 */
export function checkBookingCollection(
  doc: {
    type: string;
    destinations: { collection: { uid: string } | null };
    uid_destination_collection: string | null;
  },
  ctx: z.RefinementCtx,
): void {
  const collection = doc.destinations.collection;
  if (isCollectionLineType(doc.type) !== (collection !== null)) {
    ctx.addIssue({
      code: "custom",
      path: ["destinations", "collection"],
      message: collection === null
        ? "a rental booking comes back, so it names a collection"
        : `a ${doc.type} booking never comes back, so it names no collection`,
    });
  }
  if (doc.uid_destination_collection !== (collection?.uid ?? null)) {
    ctx.addIssue({
      code: "custom",
      path: ["uid_destination_collection"],
      message: "uid_destination_collection must equal destinations.collection.uid (null when there is no collection)",
    });
  }
}

/**
 * The flat delivery id always equals its nested ref's `uid` (core#103). The flat
 * one is the indexed query surface (`bookings: [uid_destination_delivery,
 * status]`, read by api-cloudrun's pick sheets), so a disagreement would send a
 * booking to the wrong sheet silently. The collection side has held the same
 * rule since `checkBookingCollection`; a census before this refine shipped read 0
 * disagreements on all 8,390 prod / 8,409 dev bookings (2026-10-09,
 * `api-cloudrun/scripts/audit-collection-legs.ts`, `booking-delivery-mirror`).
 */
export function checkBookingDelivery(
  doc: { destinations: { delivery: { uid: string } | null }; uid_destination_delivery: string },
  ctx: z.RefinementCtx,
): void {
  if (doc.uid_destination_delivery !== doc.destinations.delivery?.uid) {
    ctx.addIssue({
      code: "custom",
      path: ["uid_destination_delivery"],
      message: "uid_destination_delivery must equal destinations.delivery.uid",
    });
  }
}

/**
 * A bucket can name at most as many units as it holds: `units[k].length ≤
 * breakdown[k]`, over the ladder's own unit buckets. Fewer is the untracked
 * count a conversion left; more is a unit the breakdown does not account for.
 * Disjointness is the unit-sets schema's own refine (`unitSetsSchema`).
 */
export function checkBookingUnitsWithin<B extends string>(
  buckets: readonly B[],
): (doc: { breakdown: Record<B, number>; units?: Record<B, number[]> | null }, ctx: z.RefinementCtx) => void {
  return (doc, ctx) => {
    if (doc.units == null) return;
    for (const key of buckets) {
      if (doc.units[key].length > doc.breakdown[key]) {
        ctx.addIssue({
          code: "custom",
          path: ["units", key],
          message: `"${key}" names ${doc.units[key].length} units but holds ${doc.breakdown[key]}`,
        });
      }
    }
  };
}

/** The location entry fields {@link checkStagedClaims} reads. */
interface StagedClaimEntry {
  uid_location: string;
  quantity: number;
  path_source_item: readonly string[] | null;
}

/**
 * A booking's staged CLAIMS (api-cloudrun#1553, staging-per-row D2), checked
 * over its whole `stores`, on either ladder — the staging stage is `staged` on
 * both (ruling 220; `CUSTODY_LADDERS[l].staging`, read by the claims fold in
 * `@cfs/core/utils/journal`):
 *
 * - a (location, `path_source_item`) pair appears at most once, a `null` plan
 *   entry included;
 * - a claim (an array path) holds at least one unit, since `z.int()` admits
 *   zero and negatives;
 * - a claim's path is a row of THIS booking (`rowOffBookingIssue`);
 * - Σ claims ≤ `breakdown[stageKey]`.
 *
 * ⚠️ Holds on a FULL-document parse only. A patch writer is covered by
 * api-cloudrun scripts/audit-staged-claims.ts (to be created), which also
 * re-derives each claim from the journal.
 */
export function checkStagedClaims<K extends string>(
  stageKey: K,
): (
  doc: {
    uid: string;
    breakdown: Record<K, number>;
    stores: readonly { locations: readonly StagedClaimEntry[] }[];
  },
  ctx: z.RefinementCtx,
) => void {
  return (doc, ctx) => {
    const seen = new Set<string>();
    let claimed = 0;
    doc.stores.forEach((store, si) => {
      store.locations.forEach((loc, li) => {
        const at = ["stores", si, "locations", li];
        const path = loc.path_source_item;
        const key = `${loc.uid_location}|${path === null ? "null" : path.join("/")}`;
        if (seen.has(key)) {
          ctx.addIssue({
            code: "custom",
            path: [...at, "uid_location"],
            message: `location ${loc.uid_location} appears twice with the same path_source_item`,
          });
        }
        seen.add(key);
        if (path === null) return;
        if (loc.quantity < 1) {
          ctx.addIssue({ code: "custom", path: [...at, "quantity"], message: "a staged claim holds at least one unit" });
        }
        const off = rowOffBookingIssue(path, doc.uid);
        if (off !== null) ctx.addIssue({ code: "custom", path: [...at, "path_source_item"], message: off });
        claimed += loc.quantity;
      });
    });
    if (claimed > doc.breakdown[stageKey]) {
      ctx.addIssue({
        code: "custom",
        path: ["stores"],
        message: `the staged claims hold ${claimed} units but "${stageKey}" holds ${doc.breakdown[stageKey]}`,
      });
    }
  };
}

/**
 * A booking's `ladder` and `source` agree, and the outbound-only fields are
 * stated exactly on the outbound ladder (ruling 233):
 *
 * - `source.collection` is the ladder's (`CUSTODY_LADDERS[l].source_collection`);
 * - `source.uid` is the id's first segment — the ids are not prefixed, so this
 *   is what ties a booking to its order or purchase;
 * - the fields only one ladder states are read off the table
 *   (`CUSTODY_LADDERS[l].booking_fields`): `shortage`, `subject` and
 *   `organization` are non-null on an outbound booking, which may also carry
 *   CRMS ids, and `null` on an inbound one, which carries no customer.
 */
export function checkBookingLadder(
  doc: {
    uid: string;
    ladder: BookingLadderType;
    source: { collection: string; uid: string };
    shortage: number | null;
    subject: string | null;
    organization: object | null;
    crms_id?: number | null;
    crms_product_id?: number | null;
  },
  ctx: z.RefinementCtx,
): void {
  const want = CUSTODY_LADDERS[doc.ladder].source_collection;
  if (doc.source.collection !== want) {
    ctx.addIssue({
      code: "custom",
      path: ["source", "collection"],
      message: `an ${doc.ladder} booking books a document in "${want}", not "${doc.source.collection}"`,
    });
  }
  if (doc.uid.split(":")[0] !== doc.source.uid) {
    ctx.addIssue({
      code: "custom",
      path: ["source", "uid"],
      message: "source.uid must be the document the booking id names (its first segment)",
    });
  }
  const fields = CUSTODY_LADDERS[doc.ladder].booking_fields;
  for (const key of ["shortage", "subject", "organization", "crms_id", "crms_product_id"] as const) {
    const value = doc[key];
    const stated = value !== undefined && value !== null;
    if (fields.required.includes(key) && !stated) {
      ctx.addIssue({ code: "custom", path: [key], message: `an ${doc.ladder} booking states its ${key}` });
    } else if (stated && !fields.required.includes(key) && !fields.optional.includes(key)) {
      ctx.addIssue({ code: "custom", path: [key], message: `an ${doc.ladder} booking states no ${key}, so it is null` });
    }
  }
}
