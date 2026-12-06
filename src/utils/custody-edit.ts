/**
 * **What an initiator edit leaves alone on its custody document, on both
 * ladders** (custody unification rulings 229, 323, 334).
 *
 * 🔴 **An initiator edit never changes a row the warehouse has HANDLED.** A row
 * is handled when any of its units is at `staged` or beyond — prepped,
 * received, out, or already back. Where an edit of the order or the purchase
 * removes, reduces or moves away a handled line, the fulfillment or receipt row
 * stays exactly as it is, as an override, and the difference is flagged: its
 * `quantity_ordered` follows the initiator, to `0` on a removal or a move.
 *
 * - Ordered 5, 3 out, line removed or cut to 1: the row stays 5, and the 2 not
 *   yet out stay reserved until the fulfillment changes.
 * - A row whose units all came back stays too.
 * - A line moved to another leg stays at the old one, with NO row added at the
 *   new position (ruling 334, {@link CustodyEdit.isWithheld}).
 * - A row nothing was handled on follows the initiator, whatever its siblings
 *   hold. An increase always follows.
 *
 * **Handled is read per ROW, from the journal** (`custodyNetBySourceItem`),
 * never per booking: two rows can share one booking, and the rule this replaced
 * shared a booking's units out by the initiator's quantities, which are wrong
 * wherever a row holds an override.
 *
 * **The check runs BEFORE the three-way merge.** The merge would lower an
 * untouched row with its line; a kept row does not reach it for `quantity`.
 *
 * Nothing here moves custody. A write that also moves custody (an extension's
 * rebook pair, a regroup's row-move pair) passes those movements as
 * `pending`, and units they carry OFF a row leave its kept quantity with them.
 *
 * Pure and db-free.
 *
 * @module
 */
import { type BookingLadderType, CUSTODY_HISTORY_KEYS } from "../schemas/mod.ts";
import { mapPathsAcrossRebuild } from "./item-pairing.ts";
import { custodyNetBySourceItem, type SourceItemMovement } from "./journal.ts";

const keyOf = (path: readonly string[]): string => path.join("/");

/** Each row's handled units, by its path joined with `/`. A row with none is absent. */
export type HandledUnits = ReadonlyMap<string, number>;

/**
 * **How many units of each row the warehouse has handled**: the row's net
 * custody over every stage past the plan. An undone step nets out, so a row
 * prepped and then unprepped is not handled.
 *
 * ⚠️ Pass ONE source document's movements: a path is a row identity within one
 * document only.
 */
export function handledUnitsByRow(ladder: BookingLadderType, movements: readonly SourceItemMovement[]): HandledUnits {
  const out = new Map<string, number>();
  for (const [key, net] of custodyNetBySourceItem(ladder, movements)) {
    const units = CUSTODY_HISTORY_KEYS.reduce((n, stage) => n + net[stage], 0);
    if (units > 0) out.set(key, units);
  }
  return out;
}

/** One initiator line, as the edit reads it. */
export interface CustodyEditLine {
  uid: string;
  path: string[];
  quantity: number;
  /** The booking the line books into: its grain. `null` where it books nothing. */
  bookingId: string | null;
}

/** One stored line of the custody document, at its path. */
export interface CustodyEditRow {
  path: readonly string[];
  quantity: number;
}

/** What an edit does to one handled row it may not change. */
export interface RowKeep {
  /** The quantity the row stays at: its stored quantity, less units this same commit carries off it. */
  quantity: number;
  /** What the initiator now asks for at the row: `0` when the line was removed or moved away. */
  quantity_ordered: number;
  /**
   * True when the line survives at the SAME grain (a reduction, possibly
   * regrouped), so the next row carries {@link RowKeep.quantity}. False when it
   * was removed or changed grain: the stored row stays where it stood.
   */
  sameGrain: boolean;
  /** Units the warehouse has handled on the row. Always > 0. */
  handled: number;
  /** The booking the row books into. */
  bookingId: string;
}

/** @see {@link computeCustodyEdit} */
export interface CustodyEdit {
  /** The keep for the row that sat at `prevPath`, or `undefined` when it follows the initiator. */
  keepFor(prevPath: readonly string[]): RowKeep | undefined;
  /** Has the warehouse handled the stored row at `path`? */
  isHandled(path: readonly string[]): boolean;
  /**
   * True for a line of the NEXT initiator whose handled row stayed at its old
   * position (ruling 334): the custody document adds no row here.
   */
  isWithheld(nextPath: readonly string[]): boolean;
  /** Legs the next initiator dropped that still hold a handled row: their pair stays. */
  keptLegUids: ReadonlySet<string>;
}

/**
 * **One edit's handled rows, on either ladder.** `computeOrderEditDelta`
 * (`utils/order-edit-delta.ts`) assembles an order's arguments; the receipt
 * sync assembles a purchase's.
 *
 * @param args.movements - The initiator's movements as stored, COMPLETE
 * @param args.pending - The movements this same commit posts (rebooks, row moves)
 * @param args.rows - The custody document's stored lines
 * @param args.closedPaths - Previous paths the operator CLOSES: a purchase's
 *   Close, until ruling 340 retires it. A
 *   close asks for the unhandled units to go, so its row drops to what was
 *   handled, where an ordinary reduction leaves it.
 *
 * ```ts
 * const edit = computeCustodyEdit("inbound", { prev, next, prevLegs, nextLegs, rows, movements, pending: [] });
 * edit.keepFor(line.path); // { quantity: 5, quantity_ordered: 0, sameGrain: false, handled: 3, … } | undefined
 * ```
 */
export function computeCustodyEdit(ladder: BookingLadderType, args: {
  prev: readonly CustodyEditLine[];
  next: readonly CustodyEditLine[];
  prevLegs: readonly string[];
  nextLegs: readonly string[];
  rows: readonly CustodyEditRow[];
  movements: readonly SourceItemMovement[];
  pending: readonly SourceItemMovement[];
  closedPaths?: readonly (readonly string[])[];
}): CustodyEdit {
  const before = handledUnitsByRow(ladder, args.movements);
  const after = handledUnitsByRow(ladder, [...args.movements, ...args.pending]);
  const stored = new Map(args.rows.map((r) => [keyOf(r.path), r.quantity]));
  const closed = new Set((args.closedPaths ?? []).map(keyOf));
  const nextByKey = new Map(args.next.map((l) => [keyOf(l.path), l]));
  const moved = mapPathsAcrossRebuild(args.prev, args.next);

  const keeps = new Map<string, RowKeep>();
  const withheld = new Set<string>();
  for (const line of args.prev) {
    const key = keyOf(line.path);
    const quantity = stored.get(key);
    if (quantity === undefined || line.bookingId === null) continue;
    const nextPath = moved.toPath(line.path);
    const next = nextPath === undefined ? undefined : nextByKey.get(keyOf(nextPath));
    const sameGrain = next !== undefined && next.bookingId === line.bookingId;
    // A regrouped row's units are at its new path once its row-move pair lands.
    const handled = after.get(sameGrain ? keyOf(next.path) : key) ?? 0;
    if (handled === 0) continue;
    const carriedOff = Math.max(0, (before.get(key) ?? 0) - handled);
    const ordered = sameGrain ? next.quantity : 0;
    if (sameGrain && ordered >= line.quantity - carriedOff) continue;
    keeps.set(key, {
      quantity: closed.has(key) ? handled : quantity - carriedOff,
      quantity_ordered: ordered,
      sameGrain,
      handled,
      bookingId: line.bookingId,
    });
    if (next !== undefined && !sameGrain) withheld.add(keyOf(next.path));
  }

  const prevLegs = new Set(args.prevLegs);
  const nextLegs = new Set(args.nextLegs);
  const keptLegUids = new Set<string>();
  for (const row of args.rows) {
    const leg = row.path[0];
    if (leg === undefined || !prevLegs.has(leg) || nextLegs.has(leg)) continue;
    if (after.has(keyOf(row.path))) keptLegUids.add(leg);
  }

  return {
    keepFor: (prevPath) => keeps.get(keyOf(prevPath)),
    isHandled: (path) => after.has(keyOf(path)),
    isWithheld: (nextPath) => withheld.has(keyOf(nextPath)),
    keptLegUids,
  };
}
