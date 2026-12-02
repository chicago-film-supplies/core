/**
 * The INBOUND booking's line types: what a purchase's units can be booked as.
 *
 * INTERNAL — not an entrypoint in `deno.json`'s `exports` map. `booking.ts`
 * re-exports every public name here, so `@cfs/core/schemas` is the address.
 *
 * ⚠️ **The inbound breakdown that used to live here is gone** (custody
 * unification W2 step C10, `api-cloudrun/.claude/plans/custody-unification.md`).
 * Both ladders store one breakdown keyed by stage (`BookingBreakdown`,
 * `_breakdown.ts`), and what each stage MEANS on the inbound ladder (owned,
 * terminal, live) is derived from `CUSTODY_LADDERS` by `stageOwned`,
 * `stageCloses` and `stageLive`, never from a per-ladder key table.
 *
 * @module
 */
import { z } from "zod";

/**
 * An inbound booking's `type`: a Buy is a `sale` line, a Subrent a `rental`
 * line. Narrower than `ComponentTypeEnum` on purpose, so every predicate over
 * it is total — a `service` (Charge) line moves no units and books nothing.
 */
export const INBOUND_BOOKING_TYPES = ["sale", "rental"] as const;
/** One inbound booking type. */
export type InboundBookingTypeType = typeof INBOUND_BOOKING_TYPES[number];
/** Zod enum over {@link INBOUND_BOOKING_TYPES}. */
export const InboundBookingTypeEnum: z.ZodType<InboundBookingTypeType> = z.enum(INBOUND_BOOKING_TYPES);
