/**
 * What a lever request naming several documents' bookings carries, on either
 * ladder (custody unification ruling 250). A leaf, so `schemas/booking.ts` can
 * spread it; not an entrypoint.
 *
 * @module
 */
import { z } from "zod";
import { chicagoInstant } from "./_datetime.ts";

/** What a lever request naming several documents' bookings carries beside its rows (ruling 250). */
export interface CrossDocumentLeverInputType {
  /** ONE session for the whole action, reused across retries. */
  uuid_session: string;
  /**
   * The custody document's version at read time, by its uid. A document it omits
   * is not checked; a stale one is a 409.
   */
  versions?: Record<string, number>;
  /** The physical instant of every step that states no `date` of its own; see `UpdateBookingInputType.date`. */
  date?: string;
  /** Stamped on every movement: a delivery note, a waybill (ruling 253). */
  reference?: string;
}

/** The keys of {@link CrossDocumentLeverInputType}. */
export const CrossDocumentLeverInputShape: {
  uuid_session: z.ZodType<string>;
  versions: z.ZodOptional<z.ZodType<Record<string, number>>>;
  date: z.ZodOptional<z.ZodType<string>>;
  reference: z.ZodOptional<z.ZodType<string>>;
} = {
  uuid_session: z.uuid(),
  versions: z.record(z.string(), z.int().min(0)).optional(),
  date: chicagoInstant().optional(),
  reference: z.string().max(200).optional(),
};
