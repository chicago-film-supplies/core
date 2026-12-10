/**
 * A purchase edit's handled rows: the inbound caller of
 * {@link computeCustodyEdit} (`utils/custody-edit.ts`, which holds the rule —
 * rulings 229, 323 and 334: an edit never changes a row the warehouse has
 * handled). The twin of `computeOrderEditDelta` (`utils/order-edit-delta.ts`).
 *
 * One function, two callers that must agree: api-cloudrun's receipt sync
 * (inside the purchase-edit transaction) and the manager's purchase edit prompt
 * (before the edit is sent). The prompt fires exactly where the server keeps a
 * row.
 *
 * Not combined with the order's delta (twin-module-collapse, owner
 * 2026-12-10): each assembles its own ladder's lines and booking ids, and the
 * rule they share is already one function.
 *
 * Pure and db-free.
 *
 * @module
 */
import { computeCustodyEdit, type CustodyEdit, type CustodyEditLine } from "./custody-edit.ts";
import { inboundBookingIdFor } from "./bookings-inbound.ts";
import type { SourceItemMovement } from "./journal.ts";
import { projectReceiptItems } from "./purchase-receipts.ts";
import { isKitHeaderLine, isPurchaseLine, isPurchaseReceiptLineItem } from "../schemas/mod.ts";
import type { Purchase, PurchaseReceiptItemType } from "../schemas/mod.ts";

const keyOf = (path: readonly string[]): string => path.join("/");

/**
 * The kit headers either purchase carries, by path key. A header receives
 * nothing (ruling 4), so it books nothing and keeps nothing — where an order's
 * kit parent books (`KEPT_SEPARATE.kit_header_books_nothing`).
 */
function kitHeaderKeys(prev: Purchase, next: Purchase): ReadonlySet<string> {
  return new Set(
    [...prev.items, ...next.items].flatMap((r) => (isPurchaseLine(r) && isKitHeaderLine(r) ? [keyOf(r.path)] : [])),
  );
}

/**
 * A purchase's receipt lines, each with the inbound booking it books into.
 * The keep reads only `uid`, `path` and `quantity`, so the projection is run
 * with no stock methods: a row's stock method is no part of the decision.
 */
function editLines(purchase: Purchase, headers: ReadonlySet<string>): CustodyEditLine[] {
  return projectReceiptItems(purchase, new Map()).filter(isPurchaseReceiptLineItem).map((row) => ({
    uid: row.uid,
    path: row.path,
    quantity: row.quantity,
    bookingId: headers.has(keyOf(row.path)) ? null : inboundBookingIdFor(purchase.uid, row),
  }));
}

/**
 * What one purchase edit must leave alone on its receipt.
 *
 * @param args.receiptRows - The stored receipt's rows; `[]` when there is none
 * @param args.movements - The purchase's movements as stored, COMPLETE
 * @param args.pending - The movements this same commit posts: a subrent
 *   extension's rebooks, a regroup's row moves. Empty for a plain edit.
 *
 * ```ts
 * const delta = computePurchaseEditDelta({ prevPurchase, nextPurchase, receiptRows, movements, pending: [] });
 * for (const row of prevPurchase.items) {
 *   const keep = delta.keepFor(row.path); // { quantity, quantity_ordered, sameGrain, handled, bookingId } | undefined
 * }
 * ```
 */
export function computePurchaseEditDelta(args: {
  prevPurchase: Purchase;
  nextPurchase: Purchase;
  receiptRows: readonly PurchaseReceiptItemType[];
  movements: readonly SourceItemMovement[];
  pending: readonly SourceItemMovement[];
}): CustodyEdit {
  const headers = kitHeaderKeys(args.prevPurchase, args.nextPurchase);
  return computeCustodyEdit("inbound", {
    prev: editLines(args.prevPurchase, headers),
    next: editLines(args.nextPurchase, headers),
    prevLegs: args.prevPurchase.destinations.map((d) => d.uid),
    nextLegs: args.nextPurchase.destinations.map((d) => d.uid),
    rows: args.receiptRows.filter(isPurchaseReceiptLineItem).map((r) => ({ path: r.path, quantity: r.quantity })),
    movements: args.movements,
    pending: args.pending,
  });
}
