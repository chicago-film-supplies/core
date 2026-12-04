/**
 * **A custody document's legs, on either ladder** (custody unification M1b-2,
 * ruling 216; owner 2026-12-01).
 *
 * A fulfillment and a receipt carry the SAME scheme: `destinations[]` pairs
 * (`PairCore`: `uid`, `dates`, `delivery`, `collection`) joined to `items[]`
 * destination dividers by uid, with group dividers and lines under them. Their
 * bookings name a leg the same way too (`{source}:{product}:{leg}[:{sig}]`,
 * `buildBookingId` and `inboundBookingIdFor` assemble one grammar). So the walk
 * from a document to its legs — which lines sit under which leg, which booking
 * each line resolves to, which way the leg's work is going and when it is due —
 * is ONE walk, written once here and read by the pick-sheet fold (outbound) and
 * by the custody page on both sides.
 *
 * The leg's DIRECTION is read in stages through the ladder's table, never in
 * stored keys: a leg is on its way BACK once nothing on it is still before the
 * holder (`quoted`, `committed`, `transit_to_holder`, `staged`) and some unit is
 * held at a stage that does not close for its line type. On the outbound ladder
 * that is `pickSheetLegDirection` exactly (pinned in
 * `tests/custody-legs.test.ts`): a rental `held` is in flight, a sale's `held` is
 * terminal. On the inbound ladder it is a Subrent whose units are all in:
 * the leg's next step is the send-back.
 *
 * @module
 */
import {
  type BookingLadderType,
  chainIndex,
  CUSTODY_LADDERS,
  CUSTODY_STAGES,
  isChainStage,
  type LadderLineType,
  type PickSheetLegType,
  stageCloses,
} from "../schemas/mod.ts";
import { buildBookingId } from "./booking-id.ts";
import type { StageCounts } from "./custody-status.ts";
import { getItemSubtreeRange } from "./orders.ts";

/** An `items[]` row as the leg walk reads it: a divider, or a line with its quantity. */
export interface CustodyLegItem {
  uid: string;
  type: string;
  name: string;
  path: string[];
  quantity?: number;
}

/** A `destinations[]` pair as the leg walk reads it (`PairCore`, both sides). */
export interface CustodyLegPair {
  uid: string;
  dates: { delivery_start: string | null; collection_start: string | null };
}

/** A booking as the leg walk reads it: its id, line type and stored breakdown. */
export interface CustodyLegBooking<L extends BookingLadderType> {
  readonly uid: string;
  readonly type: LadderLineType<L>;
  readonly breakdown: StageCounts;
}

/** The document the walk reads: the SOURCE document's uid (its bookings' first segment), its items and pairs. */
export interface CustodyLegDoc<I extends CustodyLegItem, P extends CustodyLegPair> {
  /** The order or purchase uid — a fulfillment and a receipt carry their source's. */
  uid: string;
  items: readonly I[];
  destinations: readonly P[];
}

/** One row under a leg's divider, and the supplied booking it resolves to. */
export interface CustodyLegLine<I extends CustodyLegItem> {
  item: I;
  /** `null` for a divider, and for a line whose booking is not among those supplied. */
  uid_booking: string | null;
}

/** One leg: a destination divider, its pair, its rows and the bookings they resolve to. */
export interface CustodyLeg<I extends CustodyLegItem, P extends CustodyLegPair, B> {
  /** The divider's uid, which is also its pair's. */
  uid: string;
  /** The divider's name. */
  name: string;
  /** The divider's index in `items[]`. */
  index: number;
  pair: P;
  /** Every row under the divider, in document order (group dividers included). */
  lines: CustodyLegLine<I>[];
  /** The distinct bookings the lines resolve to, first-seen order. */
  bookings: B[];
  /** Which way the leg's work is going ({@link legDirection} over `bookings`). */
  direction: PickSheetLegType;
  /** When the leg is next due ({@link legDueAt}). */
  due_at: string | null;
}

/** A divider row: a destination or a group. */
function isDivider(item: CustodyLegItem): boolean {
  return item.type === "destination" || item.type === "group";
}

/**
 * Which way a leg's work is going, from its bookings' custody.
 *
 * `collection` once nothing on the leg is still before the holder and some
 * unit is held at a stage that does not close for its line type; else
 * `delivery`. Empty → `delivery`. An open off-chain stage stands at its origin
 * (an open outbound `lost` is held, ruling 212); a closed one is past the leg.
 */
export function legDirection<L extends BookingLadderType>(
  ladder: L,
  bookings: readonly Pick<CustodyLegBooking<L>, "type" | "breakdown">[],
): PickSheetLegType {
  const held = chainIndex("held");
  let pendingBefore = false;
  let inFlight = false;
  for (const b of bookings) {
    const stages = b.breakdown ?? {};
    for (const stage of CUSTODY_STAGES) {
      const units = stages[stage] ?? 0;
      if (units <= 0) continue;
      const closes = stageCloses(ladder, b.type, stage);
      let at: number;
      if (isChainStage(stage)) at = chainIndex(stage);
      else {
        const origin = CUSTODY_LADDERS[ladder].stages[stage].origin;
        if (closes || origin === null) continue;
        at = chainIndex(origin);
      }
      if (at < held) pendingBefore = true;
      else if (at === held && !closes) inFlight = true;
    }
  }
  return !pendingBefore && inFlight ? "collection" : "delivery";
}

/** When a leg is next due: its collection start on the way back, its delivery start on the way out, each falling back to the other. */
export function legDueAt(direction: PickSheetLegType, pair: CustodyLegPair): string | null {
  return direction === "collection"
    ? pair.dates.collection_start ?? pair.dates.delivery_start
    : pair.dates.delivery_start ?? pair.dates.collection_start;
}

/**
 * Every leg of a custody document, in document order: each destination divider
 * that has a pair, the rows under it, and the supplied bookings those rows
 * resolve to. A leg whose rows resolve to no booking is still listed, with no
 * bookings; a caller that wants only legs with work filters on that.
 *
 * `bookings` is whatever slice the caller holds (an order's whole membership,
 * an open band): a line whose booking is not in it resolves to `null`.
 */
export function custodyLegs<
  L extends BookingLadderType,
  I extends CustodyLegItem,
  P extends CustodyLegPair,
  B extends CustodyLegBooking<L>,
>(ladder: L, doc: CustodyLegDoc<I, P>, bookings: readonly B[]): CustodyLeg<I, P, B>[] {
  const byUid = new Map(bookings.map((b) => [b.uid, b] as const));
  const pairs = new Map(doc.destinations.map((d) => [d.uid, d] as const));
  const items = doc.items as I[];
  const legs: CustodyLeg<I, P, B>[] = [];
  for (let i = 0; i < items.length; i++) {
    const divider = items[i];
    if (divider.type !== "destination") continue;
    const pair = pairs.get(divider.uid);
    if (!pair) continue;
    const { endIndex } = getItemSubtreeRange(items, i);
    const lines: CustodyLegLine<I>[] = [];
    const legBookings: B[] = [];
    for (let j = i + 1; j <= endIndex; j++) {
      const item = items[j];
      // ⚠️ **No `delivery.uid === null` guard, deliberately** (moved here with
      // the fold's walk). The id no longer embeds the delivery uid, and a
      // booking cannot be written without `uid_destination_delivery`, so
      // refusing an endpoint-less leg here would be a second, weaker copy of
      // that rule, and would drop real work off a packing list.
      const uid =isDivider(item) ? null : buildBookingId(doc.uid, item, item.path, pair.uid);
      const booking = uid === null ? undefined : byUid.get(uid);
      lines.push({ item, uid_booking: booking ? booking.uid : null });
      if (booking && !legBookings.includes(booking)) legBookings.push(booking);
    }
    const direction = legDirection(ladder, legBookings);
    legs.push({
      uid: divider.uid,
      name: divider.name,
      index: i,
      pair,
      lines,
      bookings: legBookings,
      direction,
      due_at: legDueAt(direction, pair),
    });
  }
  return legs;
}
