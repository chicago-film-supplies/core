/**
 * **The custody keep's one core, for both ladders** (custody unification ruling
 * 229; W1 step C8, `api-cloudrun/.claude/plans/custody-unification.md`).
 *
 * An initiator edit (an order's or a purchase's) never moves custody. Where it
 * removes or shrinks rows whose units are already staged or held, the custody
 * projection (the fulfillment, the receipt) keeps a row for the part the
 * initiator no longer covers. Both projections answer that the same way:
 *
 * 1. group the affected rows by GRAIN — the booking they book into (one
 *    `(product, leg, component signature)`, so several rows can share one);
 * 2. read the grain's LIVE custody off `CUSTODY_LADDERS`
 *    ({@link ladderLiveCustody}: past the plan, before the line type's end);
 * 3. keep only the shortfall the remaining rows leave uncovered, on the rows
 *    that decreased (`grainKeep`, `utils/bookings.ts`).
 *
 * {@link custodyGrainKeeps} is those three steps. `computeOrderEditDelta`
 * (`utils/order-edit-delta.ts`) assembles the fulfillment's rows and calls it;
 * the api's `receiptKeep` assembles the receipt's. **Rows follow live custody;
 * bookings follow history** on both sides: a booking with history is kept by
 * the api's reconcile whatever this says.
 *
 * **Both callers cover the same way** (ruling 229): every row that stays on the
 * projection through the edit covers its grain at its quantity — the next
 * initiator's rows, and the projection's own stored-only rows (a row an earlier
 * edit kept, a substitute, an exchange unit). Without the second half a grain
 * kept on twice over two edits kept its live custody twice (core#158). The
 * receipt has covered this way since W0; the fulfillment since core#158.
 *
 * Pure and db-free.
 *
 * @module
 */
import type { BookingLadderType, LadderLineType } from "../schemas/mod.ts";
import { grainKeep, type GrainRow } from "./bookings.ts";
import { type LadderBreakdown, ladderLiveCustody } from "./custody-status.ts";

/** What {@link custodyGrainKeeps} reads of a stored booking on ladder `L`. */
export interface LadderCustodyFacts<L extends BookingLadderType> {
  readonly type: LadderLineType<L>;
  readonly breakdown: LadderBreakdown<L>;
}

/** One row at a grain, before and after an initiator edit. */
export interface CustodyGrainRow extends GrainRow {
  /** The booking the row books into: its grain. */
  bookingId: string;
}

/** What one decreasing row keeps of its grain's uncovered live custody. */
export interface CustodyGrainShare {
  /** Units this row keeps. Always > 0. */
  share: number;
  /** The booking holding the grain's custody. */
  bookingId: string;
  /** The grain's whole live custody, of which {@link share} is this row's part. */
  live: number;
}

/**
 * **Which rows keep how much of their grain's live custody** after an edit.
 * Rows are grouped by `bookingId` in the order given (which decides which
 * decreasing row a shortfall lands on first). A grain whose booking is not in
 * `storedBookings`, or holds no live custody, keeps nothing.
 *
 * ```ts
 * custodyGrainKeeps("inbound", bookings, [
 *   { key: "a", bookingId: "p:x:leg", before: 4, after: 0 }, // removed
 *   { key: "b", bookingId: "p:x:leg", before: 1, after: 1 }, // stays, covers 1
 * ]); // a → { share: live − 1, … } when the grain holds `live` > 1 units
 * ```
 *
 * @returns Each keeping row's share, by {@link GrainRow.key}
 */
export function custodyGrainKeeps<L extends BookingLadderType>(
  ladder: L,
  storedBookings: ReadonlyMap<string, LadderCustodyFacts<L>>,
  rows: readonly CustodyGrainRow[],
): Map<string, CustodyGrainShare> {
  const byGrain = new Map<string, CustodyGrainRow[]>();
  for (const row of rows) {
    const list = byGrain.get(row.bookingId);
    if (list) list.push(row);
    else byGrain.set(row.bookingId, [row]);
  }
  const out = new Map<string, CustodyGrainShare>();
  for (const [bookingId, grainRows] of byGrain) {
    const booking = storedBookings.get(bookingId);
    if (booking === undefined) continue;
    const live = ladderLiveCustody(ladder, booking);
    if (live === 0) continue;
    for (const [key, share] of grainKeep(live, grainRows).byRow) out.set(key, { share, bookingId, live });
  }
  return out;
}
