/**
 * A booking's line types and the documents a booking can book — one
 * vocabulary for both ladders (custody unification W2 step C13, ruling 233).
 *
 * INTERNAL — not an entrypoint in `deno.json`'s `exports` map. `booking.ts`
 * re-exports every public name here, so `@cfs/core/schemas` is the address.
 * A leaf module (it imports nothing but zod), so `custody-ladders.ts` can type
 * its table from it without a cycle.
 *
 * @module
 */
import { z } from "zod";

/**
 * A booking's `type`, on either ladder: the line types that move units. An
 * order's `rental` / `sale`, a purchase's Subrent (`rental`) / Buy (`sale`).
 *
 * A `service`, `surcharge`, `transaction_fee` or `replacement` line books
 * nothing on either ladder: a service is not tangible, so it is never held
 * (owner, 2026-12-04, at C13). How a service is fulfilled is not designed yet.
 * Zero stored bookings carried `service` or `surcharge` when the outbound type
 * narrowed (prod and dev, 2026-12-04).
 */
export const BOOKING_TYPES = ["sale", "rental"] as const;
/** One {@link BOOKING_TYPES} member. */
export type BookingTypeType = typeof BOOKING_TYPES[number];
/** Zod enum over {@link BOOKING_TYPES}. */
export const BookingTypeEnum: z.ZodType<BookingTypeType> = z.enum(BOOKING_TYPES);

/**
 * The documents a booking books, one per ladder: an order (`outbound`) or a
 * purchase (`inbound`). Which ladder takes which is `CUSTODY_LADDERS[l].source_collection`.
 */
export const BOOKING_SOURCE_COLLECTIONS = ["orders", "purchases"] as const;
/** One {@link BOOKING_SOURCE_COLLECTIONS} member. */
export type BookingSourceCollection = typeof BOOKING_SOURCE_COLLECTIONS[number];

/**
 * A booking field that one ladder states and the other does not: what an
 * order's booking copies from its order, or carries from CRMS. Which ladder
 * states which is `CUSTODY_LADDERS[l].booking_fields` (W2 C13).
 */
export type BookingLadderField = "shortage" | "subject" | "organization" | "crms_id" | "crms_product_id";

/**
 * What a booking on one ladder states of the {@link BookingLadderField}s.
 * `required` are stated non-null; `optional` may be stated; every other one is
 * `null` or absent.
 */
export interface BookingLadderFields {
  required: readonly BookingLadderField[];
  optional: readonly BookingLadderField[];
}
