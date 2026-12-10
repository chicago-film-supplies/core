/**
 * Purchase receipt derivations — the receipt's derived fields.
 *
 * The receipt (`schemas/purchase-receipt.ts`) is the payable side's custody
 * document, the twin of the fulfillment. Why a receipt row exists is the one
 * classifier both custody documents share, `custodyRowSources`
 * (`utils/custody-row-sources.ts`); this module's own `receiptRowSources` was
 * deleted at the W2 cutover with the fulfillment's twin.
 *
 * @module
 */
import type { Purchase, PurchaseStatusType } from "../schemas/purchase.ts";
import type { PurchaseReceiptItemType, PurchaseReceiptLineItemType } from "../schemas/purchase-receipt.ts";
import type { StockMethodType } from "../schemas/common.ts";
import type { OrderDocDatesType } from "../schemas/order.ts";
import type { FirestoreTimestampType } from "../schemas/common.ts";
import { parseBookingId } from "./booking-id.ts";
import { sumBreakdownKeys } from "./bookings.ts";
import { initiatorIsOpen } from "./custody-status.ts";
import { ORDER_ITEM_LEVELS } from "./orders.ts";

// ── The receipt's derived fields (7a, owner 2026-11-11) ──────────────

/** The inbound booking fields the receipt derivations read. */
export interface ReceiptBookingSource {
  readonly uid: string;
  readonly type: "sale" | "rental";
  readonly breakdown: Readonly<Record<"committed" | "transit_to_holder" | "staged" | "held" | "transit_to_owner", number>>;
  readonly query_by_uid_store: readonly string[];
}

/** The purchase pair fields {@link deriveReceiptDueAt} reads. */
export interface ReceiptPairSource {
  readonly uid: string;
  /** An exchange leg folds into its PARENT's dates (C16): a purchase has one card and one due date per leg family. */
  readonly exchange?: { readonly uid_pair: string } | null;
  readonly dates: Pick<
    OrderDocDatesType,
    "delivery_start" | "delivery_start_fs" | "collection_start" | "collection_start_fs" | "collection_end" | "collection_end_fs"
  >;
}

/** The stages whose units are still to ARRIVE at CFS. */
const TO_ARRIVE = ["committed", "transit_to_holder"] as const;
/** The stages a subrent's units are held in until they go BACK to the supplier. */
const TO_GO_BACK = ["staged", "held", "transit_to_owner"] as const;

/**
 * When a receipt is next due: the earliest open leg across its inbound
 * bookings, read off each booking's own pair (the booking id's leg segment).
 *
 * | the booking holds | it is due | at |
 * |---|---|---|
 * | units `committed` or `transit_to_holder` | to ARRIVE | `delivery_start` |
 * | a SUBRENT's units `staged`, `held` or `transit_to_owner` | to go BACK | `collection_start`, else `collection_end` |
 *
 * The receipt's twin of `deriveNextEventDate` (`utils/orders.ts`), with one
 * deliberate difference: the leg is decided PER BOOKING, not from a summed
 * breakdown, because the inbound ladder reads one stage two ways by type — a
 * Buy's `held` is terminal, a Subrent's is held for return — so a purchase
 * rollup cannot tell a send-back from a finished buy. `collection_start` is the
 * hire end; `collection_end` is where supply ends, the later bound.
 *
 * `{ iso: null, fs: null }` on a complete or canceled purchase, and when no
 * open leg's pair states its date. The `_fs` is the winning pair's own, since
 * this module cannot mint a `Timestamp`.
 *
 * ⭐ **An exchange leg's booking is dated by its PARENT leg** (C16, ruling 82):
 * pass the receipt-authored pairs alongside the purchase's, so a receipt-staged
 * leg's units fold into the parent rather than being dropped as a booking with no
 * pair; an exchange leg's own window never drives the date. A swap unit still to
 * ARRIVE reads the parent's COLLECTION, not its delivery: the parent's arrival is
 * history, so it would pull the family's due date into the past (owner,
 * 2026-11-13).
 */
export function deriveReceiptDueAt(
  purchase: { readonly status: PurchaseStatusType; readonly destinations: readonly ReceiptPairSource[] },
  bookings: readonly ReceiptBookingSource[],
): { iso: string | null; fs: FirestoreTimestampType | null } {
  if (!initiatorIsOpen("inbound", purchase.status)) return { iso: null, fs: null };
  const byUid = new Map(purchase.destinations.map((d) => [d.uid, d]));
  const pairs = new Map(
    purchase.destinations.map((d) => [d.uid, (d.exchange ? byUid.get(d.exchange.uid_pair) : undefined) ?? d]),
  );
  let best: { t: number; iso: string; fs: FirestoreTimestampType | null } | null = null;
  const consider = (iso: string | null | undefined, fs: FirestoreTimestampType | null | undefined) => {
    if (!iso) return;
    const t = Date.parse(iso);
    if (Number.isNaN(t)) return;
    if (best === null || t < best.t) best = { t, iso, fs: fs ?? null };
  };
  for (const b of bookings) {
    const leg = parseBookingId(b.uid)?.destUid;
    const pair = leg === undefined ? undefined : pairs.get(leg);
    if (!pair) continue;
    const d = pair.dates;
    const back = () => (d.collection_start ? consider(d.collection_start, d.collection_start_fs) : consider(d.collection_end, d.collection_end_fs));
    // A swap unit still to arrive on an exchange leg is not the family's next
    // event: its parent's arrival is history, and the family is due back at the
    // parent's collection (owner, 2026-11-13).
    const swap = leg !== undefined && byUid.get(leg)?.exchange != null;
    if (sumBreakdownKeys(b.breakdown, TO_ARRIVE) > 0) {
      if (swap) back();
      else consider(d.delivery_start, d.delivery_start_fs);
    }
    if (b.type === "rental" && sumBreakdownKeys(b.breakdown, TO_GO_BACK) > 0) back();
  }
  const won = best as { iso: string; fs: FirestoreTimestampType | null } | null;
  return won === null ? { iso: null, fs: null } : { iso: won.iso, fs: won.fs };
}

/**
 * A receipt's `query_by_uid_store`: the purchase's store (where the goods come
 * to), then every store an inbound booking names, each once, in that order.
 * The purchase's store stays even after the units land elsewhere, so a store
 * that expected a delivery still finds the receipt that answers it.
 */
export function receiptQueryByUidStore(
  purchase: { readonly uid_store: string },
  bookings: readonly Pick<ReceiptBookingSource, "query_by_uid_store">[],
): string[] {
  return [...new Set([purchase.uid_store, ...bookings.flatMap((b) => b.query_by_uid_store)])];
}

/**
 * **The receipt rows a purchase line's price covers** (ruling 337): its own, and
 * every row that stands in for it, since a substitute is received at X's price.
 * Receiving on any of them costs the line's cumulative target over ALL of them,
 * so pass `receiptCostCents` (`utils/buy-returns.ts`) their movements and counts
 * together.
 *
 * ```ts
 * receiptPathsPricedBy(["leg", "x"], receipt.items); // [["leg", "x"], ["leg", "y"]]
 * ```
 *
 * @param path - The purchase line's path
 * @param rows - The receipt's rows
 */
export function receiptPathsPricedBy(
  path: readonly string[],
  rows: ReadonlyArray<{ readonly path: readonly string[]; readonly substituted_for?: readonly { readonly path: readonly string[] }[] }>,
): string[][] {
  const key = path.join("/");
  const standIns = rows.filter((r) => (r.substituted_for ?? []).some((e) => e.path.join("/") === key));
  return [[...path], ...standIns.map((r) => [...r.path]).filter((p) => p.join("/") !== key)];
}

// ── The purchase → receipt row projection (twin-module-collapse 4f) ──

/** A row as {@link receiptLineOf} reads it: a purchase's, or a bill's. */
export interface ReceiptRowSource {
  uid: string;
  type: string;
  name: string;
  description: string;
  path: readonly string[];
  quantity: number;
  zero_priced: boolean | null;
  quantity_per_parent: number | null;
  exchanged_for: PurchaseReceiptLineItemType["exchanged_for"];
}

/**
 * The receipt LINE a `sale` or `rental` row becomes, at `quantity_ordered` = its
 * quantity; `null` for any other type. The twin of the fulfillment row a
 * `buildFulfillment` line becomes.
 *
 * @param stockMethod - The product's, stamped at the row's FIRST write (ruling 215)
 */
export function receiptLineOf(row: ReceiptRowSource, stockMethod: StockMethodType): PurchaseReceiptLineItemType | null {
  if (row.type !== "sale" && row.type !== "rental") return null;
  return {
    uid: row.uid,
    type: row.type,
    name: row.name,
    description: row.description,
    quantity: row.quantity,
    zero_priced: row.zero_priced,
    path: [...row.path],
    quantity_ordered: row.quantity,
    quantity_per_parent: row.quantity_per_parent,
    exchanged_for: row.exchanged_for.map((e) => ({ ...e, path: [...e.path] })),
    stock_method: stockMethod,
    // The purchase's own line. One only a bill carries names it (the api's billing-only projection).
    billing_lines: [],
    // The receipt's own (ruling 337): a purchase line substitutes nothing.
    substituted_for: [],
  };
}

/** The receipt DIVIDER a destination or group becomes; `null` for any other type. */
export function receiptDividerOf(
  row: Pick<ReceiptRowSource, "uid" | "type" | "name" | "description" | "path">,
): PurchaseReceiptItemType | null {
  // The initiator's levels: a billing document's own scope divider is no receipt row.
  const type = ORDER_ITEM_LEVELS.find((level) => level === row.type);
  if (type === undefined) return null;
  return { uid: row.uid, type, name: row.name, path: [...row.path], description: row.description };
}

/**
 * The receipt rows a purchase projects: its dividers, and its `sale` / `rental`
 * rows (kit headers included, for the tree), each at `quantity_ordered` = its
 * quantity. A charge or replacement moves no custody and has no row.
 *
 * @param stockMethods - Each line product's `stock_method`, by row uid; a line
 *   naming no product counts nothing (`"none"`)
 */
export function projectReceiptItems(
  purchase: Pick<Purchase, "items">,
  stockMethods: ReadonlyMap<string, StockMethodType>,
): PurchaseReceiptItemType[] {
  const rows: PurchaseReceiptItemType[] = [];
  for (const row of purchase.items) {
    const projected = row.type === "sale" || row.type === "rental"
      ? receiptLineOf(
        // An exchange line's take-back list (C16); a buy and a plain subrent state `[]`.
        { ...row, exchanged_for: row.type === "rental" ? row.exchanged_for : [] },
        // The product's, at the row's FIRST write; the merge carries the stored
        // row's after (ruling 215).
        stockMethods.get(row.uid) ?? "none",
      )
      : receiptDividerOf(row);
    if (projected !== null) rows.push(projected);
  }
  // A charge placed under a row is dropped, which can leave a divider whose only
  // child was that charge. Dividers stay: a pair follows its divider, and the
  // purchase's tree is the receipt's.
  return rows;
}
