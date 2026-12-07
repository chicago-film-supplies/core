/**
 * **The hire a unit belongs to, as an operator names it** (custody unification
 * rulings 212, 324, 327): a Subrent row of a purchase, by its inbound booking
 * and its path. Two rows of one product and leg share a booking (ruling 65), so
 * the booking alone cannot say which row's units these are.
 *
 * Input only. Nothing stores it: a record's hire is read off its `sources[]`
 * (`recordHire`, `schemas/out-of-service.ts`), and the row off the hire's own
 * movement.
 *
 * @module
 */
import { z } from "zod";
import { BookingId, ItemUid } from "./_uid.ts";
import { rowOffBookingIssue } from "../utils/booking-id.ts";

/** One Subrent row: its inbound booking and its path on the purchase. */
export interface HireRowType {
  uid_booking: string;
  path_source_item: string[];
}

/** A {@link HireRowType} and how many of a mark's units it hired. */
export interface HireShareType extends HireRowType {
  quantity: number;
}

const HIRE_ROW = { uid_booking: BookingId, path_source_item: z.array(ItemUid).min(1) };

function refineRow(row: HireRowType, ctx: z.RefinementCtx): void {
  const issue = rowOffBookingIssue(row.path_source_item, row.uid_booking);
  if (issue !== null) ctx.addIssue({ code: "custom", path: ["path_source_item"], message: issue });
}

/** Zod schema for {@link HireRowType}. */
export const HireRow: z.ZodType<HireRowType> = z.object(HIRE_ROW).superRefine(refineRow);

/** Zod schema for {@link HireShareType}. */
export const HireShare: z.ZodType<HireShareType> = z.object({ ...HIRE_ROW, quantity: z.int().min(1) }).superRefine(refineRow);

/**
 * **Whose units a mark takes** (ruling 324): `[]` is all CFS's, and units no
 * entry covers are CFS's. Each entry opens its own record. ABSENT says nothing,
 * which the writer refuses where more than one answer is possible.
 */
export const HireShares: z.ZodType<HireShareType[]> = z.array(HireShare);

/**
 * Why `hires` cannot divide a mark of `quantity` units, or `null`: a row named
 * twice, more units than the mark, or a mark that names its units by number (a
 * numbered unit's hire is the booking that holds it, so nothing is asked).
 */
export function hireSharesIssue(
  hires: readonly HireShareType[] | undefined,
  quantity: number,
  units: readonly unknown[] | undefined,
): string | null {
  if (hires === undefined) return null;
  if (units !== undefined && units.length > 0) return "units named by number already say whose they are, so hires is not sent";
  const rows = hires.map((h) => `${h.uid_booking}|${h.path_source_item.join("/")}`);
  if (new Set(rows).size !== rows.length) return "a hire row is named once";
  const hired = hires.reduce((n, h) => n + h.quantity, 0);
  return hired > quantity ? `hires covers ${hired} units but the mark takes ${quantity}` : null;
}
