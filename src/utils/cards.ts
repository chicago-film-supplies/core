/**
 * Pure helpers over event-card lifecycle. Shared by api-cloudrun (writers
 * inside the booking-update transaction) and the manager (optimistic
 * client-side projections in `applyBookingActions`) so both sides agree on
 * exactly what `card.status` becomes after a booking write.
 *
 * ```ts
 * import { computeCardStatusFromBookings } from "@cfs/core/utils/cards";
 * ```
 *
 * @module
 */
import {
  type Booking,
  type Card,
  type CardAction,
  type CardLockKey,
  CARD_STATUSES,
  type CardStatus,
  type FileRootNode,
  isEventCard,
  isPurchaseCard,
  ownsKey,
  type Purchase,
  purchaseHireWindow,
} from "../schemas/mod.ts";
import { sumBreakdownKeys, terminalQuantity } from "./bookings.ts";
import { inboundReceived, inboundReturned } from "./bookings-inbound.ts";
import { parseBookingId } from "./booking-id.ts";

/**
 * Which side of the order's lifecycle a card represents:
 * - `"start"` — delivery event (items leave the warehouse for a destination).
 * - `"end"`   — collection event (items return from a destination).
 *
 * Both sides of a leg are backed by the SAME sibling set: the bookings on that
 * destination pair (segment 3 of the booking id, segment 2 of the card id).
 * They used to be filtered by address — `uid_destination_delivery` /
 * `uid_destination_collection` — which pooled two legs sharing one address
 * (api-cloudrun#1097).
 */
export type CardSide = "start" | "end";

/**
 * A destination PAIR's uid — `crypto.randomUUID()`, matching `DocDestination.uid`.
 * Segment 2 of every event card id, and segment 3 of every booking id.
 */
const PAIR_UID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An event card's document id: `{uid_fulfillment}:{uid_pair}:{side}`.
 *
 * 🔴 **The ONE constructor, and {@link parseEventCardUid} the one parser.**
 * Both lived only in api-cloudrun while manager built the same string by hand
 * for its optimistic card fan — and when the middle segment changed from an
 * address to the destination pair, the hand-built copy kept naming the
 * address, matched no card, and every optimistic update was a silent no-op for
 * months (manager#531). A fulfillment's uid IS its order's uid.
 */
export function eventCardUid(fulfillmentUid: string, pairUid: string, side: CardSide): string {
  return `${fulfillmentUid}:${pairUid}:${side}`;
}

/** The three parts of an event card id. */
export interface ParsedEventCardUid {
  fulfillmentUid: string;
  pairUid: string;
  side: CardSide;
}

/**
 * Split an event card id into its fulfillment, pair and side, or `null` when it
 * is not one — a to-do or list card, or an id from before the pair re-key.
 *
 * ⚠️ **Strict on the pair segment.** An address-keyed id (the pre-2026-09 form)
 * returns `null` rather than a pair that names no leg: both corpora hold 0 of
 * them, so one reaching here is a card nothing should treat as a leg.
 */
export function parseEventCardUid(cardUid: string): ParsedEventCardUid | null {
  const parts = cardUid.split(":");
  if (parts.length !== 3) return null;
  const [fulfillmentUid, pairUid, edge] = parts;
  if (!fulfillmentUid || !PAIR_UID.test(pairUid)) return null;
  if (edge !== "start" && edge !== "end") return null;
  return { fulfillmentUid, pairUid, side: edge };
}

/** Subset of `Booking` the formula reads. Keeps the helper dependency-light. */
export type CardSiblingBooking = Pick<Booking, "type" | "quantity" | "breakdown">;

/**
 * Recompute an event card's `status` from its sibling bookings on the
 * destination it belongs to. Pure function — no Firestore reads.
 *
 * Preserves manual overrides and the one source-driven status:
 * - `"blocked"` — manually set on the card; sticks until either the parent
 *   order transitions to canceled (handled in update-order) or a future
 *   "Clear block" affordance writes a new auto value through the same path.
 * - `"canceled"` — terminal; sourced from order.status only.
 * - `"draft"` — a QUOTED order's card (the api-cloudrun
 *   cards-from-fulfillments plan). A quote's bookings sit at
 *   `quoted`, so the start roll-up would read them as `planned` and promote a
 *   quote's card into the work queue. The writer leaves `draft` when the order
 *   leaves `quoted`, and the roll-up takes over from there.
 *
 * Otherwise, applies per-side roll-up rules:
 *
 * **Start card (delivery)** — the leg's bookings:
 *   - `pre_delivery = Σ (quoted + committed + staged)` — still in the warehouse.
 *   - `out          = Σ breakdown.held` — delivery in flight.
 *   - if `pre_delivery === 0`            → `complete` (everything has at least left)
 *   - else if `out > 0`                  → `active`   (delivery in progress)
 *   - else                                → `planned`  (nothing has moved yet)
 *
 *   Known limitation: `pre_delivery === 0 → complete` would read `complete` for
 *   a hypothetical phased order where every unit has *at least* left the
 *   warehouse but some legs are still mid-cycle. No live incidence today;
 *   tracked as a low-priority follow-up, not a code change.
 *
 * **End card (collection)** — the leg's bookings, filtered to **rentals only** (`ownsKey(b.type, "held")`: the lines that come back). Only a rental has a
 *   collection event — checked out (`breakdown.held > 0`) and later returned —
 *   so only a rental can drive the card to `complete`. Sale, service, and
 *   surcharge lines are all excluded:
 *   - a kept **sale** sits permanently at `held = quantity` (a sale is only
 *     rarely returned, and then via the fulfillment flow, never via the card);
 *   - **service** / **surcharge** lines have no return event at all, so their
 *     `breakdown.held` is always 0 and they never reach a terminal
 *     terminal-key (`BOOKING_BREAKDOWN_TERMINAL_KEYS`) counts.
 *   Counting any of their `quantity` toward `total` would leave
 *   `terminal < total` forever and pin the end card `active` after the rentals
 *   are all back.
 *   - `terminal  = Σ terminalQuantity(breakdown)` (`BOOKING_BREAKDOWN_TERMINAL_KEYS`; an open `lost` is not one)
 *   - `total     = Σ booking.quantity`
 *   - `still_out = Σ breakdown.held`
 *   - if `terminal === total`              → `complete` (everything collected/written-off)
 *   - else if `terminal > 0 || still_out > 0` → `active`   (collection in progress)
 *   - else                                  → `planned`  (nothing has come back yet)
 *
 * If the end-side roll-up has no rental siblings (e.g. a sale/service-only
 * destination), the card resolves to `complete` — there is nothing to collect.
 *
 * @param edge       Which card edge this is — drives which key set we sum and
 *                   which sibling set the caller is expected to have prepared.
 * @param siblings   Bookings filtered to the relevant destination side.
 * @param current    The card's current status — preserved if `blocked` or
 *                   `canceled` so manual overrides aren't clobbered.
 */
export function computeCardStatusFromBookings(
  edge: CardSide,
  siblings: CardSiblingBooking[],
  current: CardStatus,
): CardStatus {
  if (current === "blocked" || current === "canceled" || current === "draft") return current;

  if (edge === "start") {
    let preDelivery = 0;
    let out = 0;
    for (const b of siblings) {
      preDelivery += sumBreakdownKeys(b.breakdown, ["quoted", "committed", "staged"]);
      out += b.breakdown.held;
    }
    if (preDelivery === 0) return "complete";
    if (out > 0) return "active";
    return "planned";
  }

  // edge === "end" — rentals only; sale/service/surcharge have no return event.
  const rentals = siblings.filter((b) => ownsKey(b.type, "held"));
  if (rentals.length === 0) return "complete";

  let terminal = 0;
  let total = 0;
  let stillOut = 0;
  for (const b of rentals) {
    // Every terminal key: a collection whose units came back dirty is complete.
    terminal += terminalQuantity(b.breakdown);
    total += b.quantity;
    stillOut += b.breakdown.held;
  }
  if (terminal === total) return "complete";
  if (terminal > 0 || stillOut > 0) return "active";
  return "planned";
}

/**
 * Recompute a card's denormalized **next fulfillment action** from its sibling
 * bookings — the value the `CardTile` button shows on surfaces (Dashboard
 * kanban, Calendar agenda) where no bookings are loaded. Pure function — no
 * Firestore reads. Computed in lockstep with `computeCardStatusFromBookings`
 * on every booking write.
 *
 * Returns `null` (no actionable next step) when:
 * - `current` is `blocked | canceled | complete | draft` — **wider than the
 *   status helper**, which only preserves `blocked`/`canceled`. A complete or
 *   draft card must never surface a stale action.
 * - the relevant side has nothing pending (see per-side rules).
 *
 * **Start side (delivery)** — the leg's bookings.
 * No sale filter: sale lines are genuinely prepped + checked out on delivery.
 *   - `committed > 0` → `prep`    (still has unprepped quantity)
 *   - else `staged > 0` → `checkout` (prepped, awaiting check-out)
 *   - else → `null`               (nothing committed/staged; quote-only or fully out)
 *
 * **End side (collection)** — **rentals only** (`ownsKey(b.type, "held")`: the lines that come back),
 * mirroring the end-card status formula. Sale, service, and surcharge lines
 * have no collection event.
 *   - `held > 0` → `return`       (checked-out rental quantity awaiting return)
 *   - else → `null`               (nothing out yet — end card shows no action
 *                                  until check-out produces `held > 0`)
 *
 * Side-scoped by design: a start card never reports `return` and an end card
 * never reports `prep`/`checkout` — unlike the manager's destination-wide
 * `sectionForBookings` (`utils/custody-sections.ts`), which collapses both sides into one section.
 *
 * @param edge     Which card edge — selects the per-edge rule + sibling set.
 * @param siblings Bookings filtered to the relevant destination side.
 * @param current  The card's current status — non-actionable statuses null out.
 */
export function computeCardActionFromBookings(
  edge: CardSide,
  siblings: CardSiblingBooking[],
  current: CardStatus,
): CardAction | null {
  if (
    current === "blocked" || current === "canceled" ||
    current === "complete" || current === "draft"
  ) {
    return null;
  }

  if (edge === "start") {
    let reserved = 0;
    let prepped = 0;
    for (const b of siblings) {
      reserved += b.breakdown.committed;
      prepped += b.breakdown.staged;
    }
    if (reserved > 0) return { source: "fulfillment", value: "prep" };
    if (prepped > 0) return { source: "fulfillment", value: "checkout" };
    return null;
  }

  // edge === "end" — rentals only; sale/service/surcharge have no return event.
  let out = 0;
  for (const b of siblings) {
    if (!ownsKey(b.type, "held")) continue;
    out += b.breakdown.held;
  }
  if (out > 0) return { source: "fulfillment", value: "return" };
  return null;
}

/**
 * The literal `pick_bucket` value for "the customer comes to the store", as
 * opposed to a destination uid. The same vocabulary as
 * `fulfillments:destinations.pick_bucket`, so a manager roll-up folds either
 * facet with one function.
 */
export const PICK_BUCKET_CUSTOMER_COLLECT = "customer-collect";

/**
 * A card's by-destination roll-up key: `"customer-collect"` for an IN-STORE leg,
 * otherwise the card's `destination.uid`. `null` when neither can be said — a
 * to-do, or an event card built before its source payload existed.
 *
 * 🔴 **Why the store's own uid is not good enough.** api-cloudrun#662 repoints
 * every customer-collect leg at the store's destination, so without the split
 * one warehouse row swallows the answer — 24 of 43 open prod cards on
 * 2026-09-20.
 *
 * ⚠️ **Per LEG, and the leg picks the flag** — the same table `cardKind` uses in
 * api-cloudrun's `eventCards.ts`: a `:start` card is in-store when the customer
 * COLLECTS, an `:end` card when the customer RETURNS. The fulfillments bucket
 * reads `customer_collecting` alone because a fulfillment is keyed on its
 * delivery leg; a card is one leg, so it can say which.
 *
 * ⚠️ **An event card with no source payload yields `null`, never a guess from
 * `destination.uid`.** Guessing would file every unbuilt in-store leg under the
 * store's own row, which is the defect this key exists to remove. Absent is
 * correct until the card is rebuilt.
 */
export function cardPickBucket(
  card: Pick<Card, "destination" | "fulfillments">,
): string | null {
  const o = card.fulfillments;
  if (o === undefined) return null;
  const inStore = o.leg === "start" ? o.customer_collecting : o.customer_returning;
  if (inStore) return PICK_BUCKET_CUSTOMER_COLLECT;
  const uid = card.destination?.uid;
  return typeof uid === "string" && uid.length > 0 ? uid : null;
}

// ── Field locks and status options (core#130 row 6) ─────────────────

export { isEventCard, isPurchaseCard };

// ── Where a card's files live ───────────────────────────────────────

/**
 * The record a card's files hang from: an event card's fulfillment, a purchase
 * card's purchase, else the card itself. Decided by what the card was made
 * from, not by its lock. Built new, because a stored source may carry a
 * `label`, which a file's path refuses.
 */
export function cardFilesRecord(card: Pick<Card, "uid" | "sources" | "purchases">): FileRootNode {
  const collection = isEventCard(card) ? "fulfillments" : isPurchaseCard(card) ? "purchases" : null;
  const source = card.sources.find((s) => s.collection === collection);
  if (collection === null || source === undefined) return { collection: "cards", uid: card.uid };
  return { collection, uid: source.uid };
}

// ── A subrent's return-to-supplier card ──────────────────────────────

/**
 * The locks a subrent's return card carries — the `ORDER_CARD_LOCKED`
 * analogue (`api-cloudrun/src/lib/eventCards.ts`), stated here because the
 * card's whole shape is core's. `card` because the purchase owns the card's
 * lifetime; `subject` and `sources` because the purchase writer
 * derives them; `status_auto` because status is computed from the purchase.
 * `dates` stays editable: an operator may want the reminder earlier than the
 * due-back date, and the writer carries an edited date forward.
 */
export const PURCHASE_CARD_LOCKED: readonly CardLockKey[] = ["card", "subject", "sources", "status_auto"];

/**
 * What the return card reads off one of its purchase's inbound bookings
 * (custody unification W2 C14): its grain, its custody and what the purchase
 * asks of it. A stored `Booking` is assignable as is.
 */
export type PurchaseCardBooking = Pick<Booking, "uid" | "type" | "breakdown" | "quantity_ordered">;

/** The purchase's Subrent bookings — the only ones a return card is about. A Buy has nothing to send back. */
function subrentBookings(bookings: readonly PurchaseCardBooking[]): PurchaseCardBooking[] {
  return bookings.filter((b) => b.type === "rental");
}

/** Units a Subrent booking holds received and not yet sent back or settled. */
function inCustody(b: PurchaseCardBooking): number {
  return inboundReceived(b.breakdown) - inboundReturned(b.breakdown);
}

/**
 * A subrent return card's status, from its purchase's SUBRENT bookings. A
 * purchase holding a subrent item has one card (whatever else it holds, D3);
 * its Buy bookings have nothing to return and do not enter.
 *
 * - `canceled` — the purchase is canceled (closed with nothing received).
 * - `active` — some Subrent booking holds units received and not yet returned:
 *   there is a return to make.
 * - `complete` — nothing is in custody and nothing more is coming: every
 *   booking has received what the purchase asks of it (`quantity_ordered`; a
 *   kept booking asks nothing), and every unit received went back.
 * - `planned` otherwise — waiting on the supplier's delivery.
 *
 * `blocked` is an operator's statement and is preserved, as on event cards.
 * Billing does not enter: the card is the RETURN, and an unbilled hire is the
 * purchase's own `active`.
 *
 * ⭐ **Custody is read off the inbound BOOKINGS** (W2 C14), at the grain, as
 * supply is: two rows of one product, leg and ancestry share a booking, and
 * the card asks only whether any unit is owed back, which is a grain question.
 */
export function computeCardStatusFromPurchase(
  purchase: Pick<Purchase, "status">,
  current: CardStatus,
  bookings: readonly PurchaseCardBooking[],
): CardStatus {
  if (current === "blocked") return current;
  if (purchase.status === "canceled") return "canceled";
  const subrents = subrentBookings(bookings);
  if (subrents.some((b) => inCustody(b) > 0)) return "active";
  const settled = subrents.every((b) => inboundReceived(b.breakdown) >= b.quantity_ordered);
  return settled ? "complete" : "planned";
}

/**
 * A subrent return card's next action: `send_back` while any unit is
 * in custody, `null` otherwise. Derived from the same buckets as
 * {@link computeCardStatusFromPurchase}, so the two cannot disagree about
 * whether there is a return to make.
 */
export function computeCardActionFromPurchase(bookings: readonly PurchaseCardBooking[]): CardAction | null {
  return subrentBookings(bookings).some((b) => inCustody(b) > 0) ? { source: "purchase", value: "send_back" } : null;
}

/**
 * The instant a subrent return card is dated at: the EARLIEST due-back (its
 * pair's `dates.collection_end`) among Subrent bookings still OPEN — units in
 * custody, or units still to arrive — or, once nothing is open, the earliest
 * due-back of any, so a completed card keeps a stable date.
 *
 * The window is read off the booking's LEG on the purchase (the booking id's
 * leg segment, `parseBookingId`), not off the booking's own `dates`: an
 * exchange leg's booking is due with its PARENT leg (C16), because a purchase
 * has ONE card and an exchange leg's own window never drives it. A booking
 * whose leg is gone (a kept booking) has no due-back.
 *
 * `null` when no Subrent booking has a due-back: a purchase with no subrent, or
 * one whose subrents are all STANDING (`collection_end: null`).
 */
export function purchaseCardDue(
  purchase: Pick<Purchase, "destinations">,
  bookings: readonly PurchaseCardBooking[],
): string | null {
  const subrents = subrentBookings(bookings);
  const open = subrents.filter((b) => inCustody(b) > 0 || inboundReceived(b.breakdown) < b.quantity_ordered);
  const parentOf = new Map(purchase.destinations.flatMap((d) => (d.exchange ? [[d.uid, d.exchange.uid_pair] as const] : [])));
  const dueOf = (b: PurchaseCardBooking): string | null => {
    const leg = parseBookingId(b.uid)?.destUid;
    if (leg === undefined) return null;
    return purchaseHireWindow(purchase, { path: [parentOf.get(leg) ?? leg] })?.end ?? null;
  };
  const pool = (open.length > 0 ? open : subrents).map(dueOf).filter((d): d is string => d !== null);
  if (pool.length === 0) return null;
  return pool.reduce((a, b) => (Date.parse(b) < Date.parse(a) ? b : a));
}

/**
 * Which lock key guards a PATCHable card field. `all_day` rides on the `dates`
 * lock — they describe one calendar concept, so locking one locks both. Every
 * other field is guarded by the lock of its own name.
 */
function lockKeyFor(field: string): string {
  return field === "all_day" ? "dates" : field;
}

/**
 * Is this field locked against an operator edit? The api's PATCH gate
 * (`api-cloudrun/src/services/cards.ts`) refuses exactly these, so a client
 * that disables on this answer cannot offer an edit the server 403s.
 *
 * ⚠️ **`status` under `status_auto` alone is NOT locked** — it is NARROWED, to
 * `blocked` or its current value. Ask {@link cardStatusOptions} for that; this
 * answers `true` for `status` only under a `status` lock.
 */
export function isCardFieldLocked(card: Pick<Card, "locked">, field: string): boolean {
  return (card.locked as readonly string[]).includes(lockKeyFor(field));
}

/** Does the server compute this card's status (`status_auto`)? */
export function isCardStatusAuto(card: Pick<Card, "locked">): boolean {
  return card.locked.includes("status_auto" satisfies CardLockKey);
}

/**
 * The statuses an operator may set on this card — the api's PATCH gate, as a
 * list.
 *
 * - **`[]` under a `status` lock**: nothing is settable. The manager used to
 *   offer the full list here and the api 403'd the pick.
 * - Under `status_auto`: `[current, "blocked"]` (or just `["blocked"]` once
 *   blocked), so an operator can flag a card blocked but cannot desync the
 *   lifecycle from the booking roll-up.
 * - Otherwise every status.
 */
export function cardStatusOptions(card: Pick<Card, "locked" | "status">): CardStatus[] {
  if (isCardFieldLocked(card, "status")) return [];
  if (!isCardStatusAuto(card)) return [...CARD_STATUSES];
  return card.status === "blocked" ? [card.status] : [card.status, "blocked"];
}

/**
 * The status one forward step takes this card to, or `null` when there is none
 * (the card's default action disables). Always one of
 * {@link cardStatusOptions}.
 *
 * - Under a `status` lock: `null`.
 * - Under `status_auto`: toggles to `blocked`; once blocked the server reclaims
 *   it on its next recompute, so there is no forward step from a client.
 * - Otherwise `draft → planned → active → complete`, `blocked → active`, and
 *   `complete` / `canceled` are terminal.
 */
export function cardNextStatus(card: Pick<Card, "locked" | "status">): CardStatus | null {
  if (isCardFieldLocked(card, "status")) return null;
  if (isCardStatusAuto(card)) return card.status === "blocked" ? null : "blocked";
  switch (card.status) {
    case "draft":
      return "planned";
    case "planned":
      return "active";
    case "active":
      return "complete";
    case "blocked":
      return "active";
    case "complete":
    case "canceled":
      return null;
  }
}
