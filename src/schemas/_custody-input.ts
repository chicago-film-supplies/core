/**
 * The operator inputs the two custody documents share: a fulfillment's and a
 * receipt's row edit, pair edit and cross-document lever (custody unification
 * ruling 215; api-cloudrun#1581: one source, two names). Each document's module
 * exports its own name over these, so the two cannot drift.
 *
 * Un-annotated shapes, spread by `schemas/fulfillment.ts` and
 * `schemas/purchase-receipt.ts`; not an entrypoint.
 *
 * @module
 */
import { z } from "zod";
import { chicagoInstant } from "./_datetime.ts";
import { ItemUid } from "./_uid.ts";
import { type ExchangedForEntryType, ExchangedForListInput, type SubstitutedForEntryType, SubstitutedForListInput } from "./common.ts";
import { DocDestinationEndpointInput, type DocDestinationEndpointType } from "./order.ts";

// ── rows ─────────────────────────────────────────────────────────────

/** One row of a custody document's `PUT …/items`. */
export interface CustodyRowInputType {
  uid: string;
  path: string[];
  quantity: number;
  /**
   * What this row stands in for, per replaced X (manager#414). Unique by path,
   * as on the stored line. `[]` for none: every key is stated (ruling 204).
   */
  substituted_for: SubstitutedForEntryType[];
  /**
   * The rows an exchange line takes back — see the stored line's
   * `exchanged_for`. `[]` off an exchange line.
   */
  exchanged_for: ExchangedForEntryType[];
  /**
   * Declared so the service can REFUSE it: the server sets it. Nullable like the
   * stored field, so a client echoing a stored line is refused by the service's
   * named check rather than by a type error here.
   */
  quantity_ordered?: number | null;
}

/** The keys of {@link CustodyRowInputType}. */
export const CustodyRowInputShape: {
  uid: z.ZodType<string>;
  path: z.ZodType<string[]>;
  quantity: z.ZodType<number>;
  substituted_for: z.ZodType<SubstitutedForEntryType[]>;
  exchanged_for: z.ZodType<ExchangedForEntryType[]>;
  quantity_ordered: z.ZodOptional<z.ZodType<number | null>>;
} = {
  uid: ItemUid,
  path: z.array(ItemUid),
  quantity: z.number().int().min(0),
  substituted_for: SubstitutedForListInput,
  exchanged_for: ExchangedForListInput,
  quantity_ordered: z.int().min(0).nullable().optional(),
};

// ── pairs ────────────────────────────────────────────────────────────

/** The dates of a pair edit: an absent bound is kept, `null` clears it. */
export interface CustodyPairDatesInputType {
  delivery_start?: string | null;
  delivery_end?: string | null;
  collection_start?: string | null;
  collection_end?: string | null;
  /**
   * The charge windows, stated whole; each window's `days` is derived and never
   * read. `null` is how a pair with no collection leg stores "no windows", so a
   * client echoes it back and it moves nothing.
   */
  charge_windows?: { start: string; end: string }[] | null;
}

/**
 * One pair of a custody document's `PUT …/destinations`. Deliberately PARTIAL:
 * an absent key preserves and a present key writes, so correcting one window
 * restates nothing else. An endpoint is stated WHOLE, because a partial one is
 * how a uid ends up beside another document's address.
 */
export interface CustodyPairInputType {
  /** The pair's uid, its divider's. Identity; never written. */
  uid: string;
  dates?: CustodyPairDatesInputType;
  delivery?: DocDestinationEndpointType;
  collection?: DocDestinationEndpointType | null;
}

const bound = chicagoInstant().nullable().optional();

/** The keys of {@link CustodyPairInputType}. */
export const CustodyPairInputShape: {
  uid: z.ZodType<string>;
  dates: z.ZodOptional<z.ZodType<CustodyPairDatesInputType>>;
  delivery: z.ZodOptional<z.ZodType<DocDestinationEndpointType>>;
  collection: z.ZodOptional<z.ZodType<DocDestinationEndpointType | null>>;
} = {
  uid: z.uuid(),
  dates: z.object({
    delivery_start: bound,
    delivery_end: bound,
    collection_start: bound,
    collection_end: bound,
    charge_windows: z.array(z.object({ start: chicagoInstant(), end: chicagoInstant() })).min(1).nullable().optional(),
  }).optional(),
  delivery: DocDestinationEndpointInput.optional(),
  collection: DocDestinationEndpointInput.nullable().optional(),
};
