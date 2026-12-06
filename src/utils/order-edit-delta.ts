/**
 * An order edit's handled rows: the outbound caller of
 * {@link computeCustodyEdit} (`utils/custody-edit.ts`, which holds the rule —
 * rulings 323 and 334: an edit never changes a row the warehouse has handled).
 *
 * One function, two callers that must agree: api-cloudrun's fulfillment sync
 * (inside the order-edit transaction) and the manager's removal prompt (before
 * the edit is sent). The prompt fires exactly where the server keeps a row.
 *
 * The BOOKING half is the api's reconcile, which books a kept row at its
 * quantity (`fulfillmentOnlyBookingRows`) and keeps any booking with custody
 * history (`hasCustodyHistory`).
 *
 * Pure and db-free.
 */
import { computeCustodyEdit, type CustodyEdit, type CustodyEditLine } from "./custody-edit.ts";
import { buildBookingIdFromSignature, componentSignatureHash } from "./booking-id.ts";
import type { SourceItemMovement } from "./journal.ts";
import { groupByDestination } from "./orders.ts";
import { isFulfillableItem } from "../schemas/mod.ts";
import type { FulfillmentItemType, Order } from "../schemas/mod.ts";

const keyOf = (path: readonly string[]): string => path.join("/");

/**
 * Each row's booking id on one order-shaped document, by path key — the ONE
 * enumeration of which booking a row belongs to, shared by the edit delta and
 * {@link bookingIdsByPath}. The id IS the grain: order, product, leg and
 * component signature.
 */
function bookingIdByPathKey(doc: Pick<Order, "uid" | "items" | "destinations">): Map<string, string> {
  const out = new Map<string, string>();
  for (const group of groupByDestination(doc.items, doc.destinations)) {
    // Same leg derivation as the booking writer. A draft's unplaced leg has
    // neither and books nothing, so it has no grain.
    const legUid = group.uid ?? group.uid_delivery;
    if (legUid === null) continue;
    for (const item of group.items) {
      out.set(keyOf(item.path), buildBookingIdFromSignature(doc.uid, item.uid, legUid, componentSignatureHash(item.path)));
    }
  }
  return out;
}

/**
 * Every row path on an order (or on its fulfillment, which shares the order's
 * path space) that books, and the booking id it books into. Several rows can
 * share one id: a grain is `(product, leg, signature)`, and two groups on one
 * leg holding the same product are one grain.
 *
 * ⚠️ Derived by the same walk the order-edit delta keeps custody by, so a
 * reader filing something per booking (an out-of-service record, in
 * `computeDocumentDiffs`) cannot disagree with the writer about which row a
 * booking belongs to. Do not rebuild the id with `buildBookingId` beside it.
 *
 * @returns `[path, bookingId]` pairs in document order
 */
export function bookingIdsByPath(
  doc: Pick<Order, "uid" | "items" | "destinations">,
): Array<{ path: readonly string[]; bookingId: string }> {
  const ids = bookingIdByPathKey(doc);
  const out: Array<{ path: readonly string[]; bookingId: string }> = [];
  for (const item of doc.items) {
    // Only a fulfillable line books; the walk also passes dividers and fees.
    if (!isFulfillableItem(item)) continue;
    const bookingId = ids.get(keyOf(item.path));
    if (bookingId !== undefined) out.push({ path: item.path, bookingId });
  }
  return out;
}

/** An order's fulfillable lines, each with the booking it books into. */
function editLines(order: Order): CustodyEditLine[] {
  const ids = bookingIdByPathKey(order);
  return order.items.filter((i) => isFulfillableItem(i)).map((i) => ({
    uid: i.uid,
    path: i.path,
    quantity: i.quantity ?? 0,
    bookingId: ids.get(keyOf(i.path)) ?? null,
  }));
}

/**
 * What one order edit must leave alone on its fulfillment.
 *
 * @param args.movements - The order's movements as stored, COMPLETE
 * @param args.pending - The movements this same commit posts: a rental
 *   extension's rebooks, a regroup's row moves. Empty for a plain edit.
 * @param args.closedPaths - Previous paths the operator closes (ruling 336)
 *
 * ```ts
 * const delta = computeOrderEditDelta({ prevOrder, nextOrder, fulfillmentRows, movements, pending: [] });
 * for (const row of prevOrder.items) {
 *   const keep = delta.keepFor(row.path); // { quantity, quantity_ordered, sameGrain, handled, bookingId } | undefined
 * }
 * ```
 */
export function computeOrderEditDelta(args: {
  prevOrder: Order;
  nextOrder: Order;
  fulfillmentRows: readonly FulfillmentItemType[];
  movements: readonly SourceItemMovement[];
  pending: readonly SourceItemMovement[];
  closedPaths?: readonly (readonly string[])[];
}): CustodyEdit {
  return computeCustodyEdit("outbound", {
    prev: editLines(args.prevOrder),
    next: editLines(args.nextOrder),
    prevLegs: args.prevOrder.destinations.map((p) => p.uid),
    nextLegs: args.nextOrder.destinations.map((p) => p.uid),
    rows: args.fulfillmentRows.flatMap((r) => "quantity" in r ? [{ path: r.path, quantity: r.quantity ?? 0 }] : []),
    movements: args.movements,
    pending: args.pending,
    closedPaths: args.closedPaths,
  });
}
