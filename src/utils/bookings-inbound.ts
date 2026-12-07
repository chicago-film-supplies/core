/**
 * The inbound booking ladder's derivations: the projection of a purchase line
 * onto its inbound booking, the booking's own status, the PURCHASE's status
 * read off its inbound bookings, and the cancel refusal — each the twin of an
 * outbound function in `utils/bookings.ts`
 * (`api-cloudrun/.claude/plans/one-document-model.md` § *7a core spec*, C6–C7).
 *
 * ⭐ **Each ladder has its own function; nothing branches on side** (C6). The
 * per-type key sets are the predicates in `schemas/_booking-types.ts`
 * (`stageCloses`, `stageLive` on the inbound ladder), never a table keyed here.
 *
 * @module
 */
import type { InitiatorLineCustody } from "./journal.ts";
import {
  emptyBookingBreakdown,
  type InboundBookingActionType,
  CUSTODY_TRANSITIONS,
  type DocSourceType,
  type HireRowType,
  INBOUND_TRANSITION_IDS,
  inverseTransition,
  isLadderTransitionId,
  OOS_BREAKDOWN_TERMINAL_KEYS,
  type OutOfService,
  recordBookingSources,
  sumOOSBuckets,
  type InboundTransitionId,
  type TransitionServiceAxis,
  transitionSlot,
  BOOKING_UNIT_BUCKETS,
  type BookingUnitBucketType,
  type BookingUnitSetsType,
  type MovementKindCode,
  movementKindCodeOf,
  type OOSReasonType,
  OUT_OF_SERVICE_KEYS,
  CUSTODY_LADDERS,
  CUSTODY_STAGES,
  CUSTODY_HISTORY_KEYS,
  INBOUND_RECEIVED_KEYS,
  INBOUND_RETURNED_KEYS,
  type Booking,
  type BookingStatusType,
  type BookingTypeType,
  type BookingBreakdown,
  type CustodyStage,
  type Movement,
  stageCloses,
  stageLive,
  type PurchaseStatusType,
} from "../schemas/mod.ts";
import { CustodyRefusal } from "./custody.ts";
import { deriveLadderStatus } from "./custody-status.ts";

import { buildBookingIdFromSignature, componentSignatureHash, parseBookingId } from "./booking-id.ts";

/**
 * The KIND CODE a RECEIVED-damaged out-of-service record's mark carries in its
 * id (ruling 80). Since W2 its type is `flag`, like a shelf flag's, so the
 * cause is read off the code (ruling 222).
 */
export const RECEIVE_DAMAGED_MARK = "receive_flag" as const;

/**
 * Is `mark` a received-damaged flag (`receive_flag`) — the mark of an out-of-service record a
 * unit RECEIVED damaged opened (ruling 80)? The forward flag only
 * (`{none → damaged}`) naming its inbound booking; a clearing one is an undo and
 * opens nothing. A record's mark is the movement sharing its id.
 *
 * The ONE author, read by the api's record PUT (reason edit, settle) and by the
 * manager's record page, so the page never offers an edit the api refuses. Such
 * a record names `purchases:` and an inbound booking, never an outbound one
 * (`recordBookingSources`), so `recordOwner` reads it as its hire's; ask this for the cause.
 */
export function isReceiveDamagedMark(
  mark: Pick<Movement, "uid" | "service" | "uid_booking"> | null,
): mark is Pick<Movement, "uid" | "service"> & { uid_booking: string } {
  return mark !== null && movementKindCodeOf(mark.uid) === RECEIVE_DAMAGED_MARK && mark.service?.from === null &&
    mark.service?.to === "damaged" && typeof mark.uid_booking === "string";
}

/**
 * **The out-of-service reasons a supplier settles** (one-document-model F12): the
 * reasons of the inbound stages the table marks `supplier_settles`
 * (`lost_unrecovered` → `lost`, `damaged`), i.e. those a `return_to_supplier`
 * settle can carry. A purchase compares a record of one of
 * these against its bills.
 *
 * ⚠️ Deliberately NOT `BILLABLE_OOS_REASONS` (`utils/replacements.ts`), which
 * means "a CUSTOMER is billed for this mark". The two sets are equal today and
 * answer different questions, so a cleaning reason becoming customer-billable
 * never reaches the purchase.
 */
export const PAYABLE_OOS_REASONS: readonly OOSReasonType[] = OUT_OF_SERVICE_KEYS.filter((reason) =>
  CUSTODY_STAGES.some((stage) => {
    const entry = CUSTODY_LADDERS.inbound.stages[stage];
    return entry.supplier_settles && entry.reason === reason;
  })
);

/**
 * Was this out-of-service record opened by a unit RECEIVED damaged (ruling 80)?
 * Read off the record's id, which IS its mark movement's id (ruling 99), through
 * the one parser — a received-damaged record's reason cannot move, so it never
 * splits, and its id keeps naming its `receive_flag` mark even once settled.
 * A legacy auto-id record reads `false`.
 *
 * @param record - The record, by its uid
 * @returns Whether its mark was a `receive_flag`
 */
export function isReceivedDamagedRecord(record: { uid: string }): boolean {
  return movementKindCodeOf(record.uid) === RECEIVE_DAMAGED_MARK;
}

/**
 * Why a received-damaged record's reason cannot change: its units sit in the
 * inbound booking's `damaged` key, and the inbound ladder holds no other
 * out-of-service reason. One sentence for the api's refusal and the manager's hint.
 */
export function receiveDamagedReasonRefusal(recordNumber: number): string {
  return `Cannot change the reason of out-of-service record #${recordNumber}: it was received damaged, and a ` +
    "purchase's inbound booking holds no other reason. Return it to service and flag it again, or settle it.";
}

/** Σ of an inbound breakdown, over every key — never spelled key by key. */
export function sumInboundBreakdown(b: BookingBreakdown): number {
  let n = 0;
  for (const key of CUSTODY_STAGES) n += b[key];
  return n;
}

/**
 * The inbound booking a purchase row books into: `{purchase}:{product}:{leg}[:{sig}]`.
 * The leg is the row's destination divider (`path[0]`), never an address; the
 * product is the row's uid (ruling 12: a payable catalog line's uid is its
 * product's). The ONE author of that mapping, read by the api's reconcile and
 * by the manager's receipt actions, so the two cannot address different grains.
 * Two rows of one product, leg and component ancestry share a booking (ruling 65).
 */
export function inboundBookingIdFor(purchaseUid: string, row: { uid: string; path: readonly string[] }): string {
  return buildBookingIdFromSignature(purchaseUid, row.uid, row.path[0], componentSignatureHash(row.path));
}

function sumKeys(b: BookingBreakdown, keys: readonly CustodyStage[]): number {
  let n = 0;
  for (const key of keys) n += b[key];
  return n;
}

// ── Received and returned, derived (C8) ─────────────────────────────

/**
 * What a purchase line has received and returned — the two co-written buckets
 * `quantity_received` / `quantity_returned` retired by one-document-model C8,
 * now DERIVED from custody. Per GRAIN they are an inbound booking's
 * ({@link inboundCustodyCounts}); per LINE they are the net custody of the
 * movements naming that row (`custodyBySourceItem("inbound", …)`,
 * `utils/journal.ts`, ruling 65), because two lines may share one booking. The
 * shape is `InitiatorLineCustody`, one interface for both ladders.
 */

/** Units an inbound breakdown holds as received: Σ {@link INBOUND_RECEIVED_KEYS}. */
export function inboundReceived(b: BookingBreakdown): number {
  return sumKeys(b, INBOUND_RECEIVED_KEYS);
}

/** Units an inbound breakdown holds as no longer owed: Σ {@link INBOUND_RETURNED_KEYS}. */
export function inboundReturned(b: BookingBreakdown): number {
  return sumKeys(b, INBOUND_RETURNED_KEYS);
}

/** Both counts of one breakdown — a booking's, or a row's net custody. */
export function inboundCustodyCounts(b: BookingBreakdown): InitiatorLineCustody {
  return { received: inboundReceived(b), returned: inboundReturned(b) };
}

/** The history keys only, every plan key at zero: what custody a booking has REACHED. */
function carriedCustody(prev: BookingBreakdown): BookingBreakdown {
  const out = emptyBookingBreakdown();
  for (const key of CUSTODY_HISTORY_KEYS) out[key] = prev[key];
  return out;
}

/**
 * Project an inbound booking's breakdown for a PURCHASE status, line type and
 * quantity — the twin of `calculateBookingBreakdown`, over the inbound
 * initiator traits (`CUSTODY_LADDERS.inbound.initiator_statuses`) as that one
 * reads `ORDER_STATUS_TRAITS`.
 *
 * ONE rule: carry every history key as it stands and put the rest of the
 * quantity in the status's plan bucket.
 *
 * | purchase status | breakdown |
 * |---|---|
 * | `quoted` | `quoted` = quantity − carried, floored at 0 (an RFQ supplies nothing) |
 * | `committed` / `active` / `complete` | `committed` = quantity − carried, floored at 0 |
 * | `draft` / `canceled` | custody kept, no plan (the outbound `keepCustodyOnly` arm) |
 *
 * A `complete` purchase raised past what came books the raise as `committed`,
 * and the purchase re-derives (`deriveInitiatorStatus`).
 *
 * The open bucket is floored at zero, so the result sums to `max(quantity,
 * carried)`: an over-receipt keeps its units, and `quantity` (the PHYSICAL
 * number) follows the breakdown rather than the paperwork.
 */
export function calculateInboundBreakdown(
  status: PurchaseStatusType,
  _type: BookingTypeType,
  quantity: number,
  existing?: BookingBreakdown,
): BookingBreakdown {
  const carried = carriedCustody(existing ?? emptyBookingBreakdown());
  const plan = CUSTODY_LADDERS.inbound.initiator_statuses[status].plan_stage;
  if (plan === null) return carried;
  return { ...carried, [plan]: Math.max(0, quantity - sumInboundBreakdown(carried)) };
}

/** Keys an inbound booking of `type` still has work in: neither plan-free nor terminal. */
function openKeysFor(type: BookingTypeType): CustodyStage[] {
  return CUSTODY_STAGES.filter((k) => !stageCloses("inbound", type, k));
}

/**
 * Per-booking closure rule: every unit sits in a TERMINAL key for its type
 * (`stageCloses`). A Buy closes on a shelf or damaged; a Subrent once
 * every unit is back with its supplier or settled lost or damaged — a rented
 * unit on a CFS shelf holds the booking open. A booking holding nothing is
 * closed.
 */
export function isInboundBookingClosed(b: Pick<Booking, "type" | "breakdown">): boolean {
  return sumKeys(b.breakdown, openKeysFor(b.type)) === 0;
}

/**
 * Units physically moving or in CFS's hands and not at an end: the
 * `stageLive` stages for the booking's type. The twin of `liveCustody`.
 */
export function inboundLiveCustody(b: Pick<Booking, "type" | "breakdown">): number {
  return sumKeys(b.breakdown, CUSTODY_STAGES.filter((k) => stageLive("inbound", b.type, k)));
}

/** One inbound booking that blocks a purchase cancel, and what it still holds. */
export interface InboundCancelBlocker {
  uid: string;
  /** Live units per key (`stageLive`), zero keys omitted. */
  live: Partial<Record<CustodyStage, number>>;
}

/**
 * Why a purchase may not be canceled yet, or `null` when it may — the twin of
 * `cancelRefusal`. Refused while any inbound booking holds LIVE custody
 * (`inboundLiveCustody`): a Buy's units arriving or in receiving, and a
 * Subrent's anywhere in CFS's hands, rented units on a shelf included. They go
 * back to the supplier, or the receipt is undone, first, each an ordinary
 * custody step with its movement.
 */
export function inboundCancelRefusal(
  bookings: ReadonlyArray<Pick<Booking, "uid" | "type" | "breakdown">>,
): { message: string; bookings: InboundCancelBlocker[] } | null {
  const blockers: InboundCancelBlocker[] = [];
  let units = 0;
  for (const b of bookings) {
    const live: Partial<Record<CustodyStage, number>> = {};
    for (const key of CUSTODY_STAGES) {
      if (stageLive("inbound", b.type, key) && b.breakdown[key] > 0) live[key] = b.breakdown[key];
    }
    const n = inboundLiveCustody(b);
    if (n === 0) continue;
    units += n;
    blockers.push({ uid: b.uid, live });
  }
  if (blockers.length === 0) return null;
  return {
    message: `${units} unit(s) on ${blockers.length} inbound booking(s) are arriving or in CFS's hands — ` +
      `send them back or undo the receipt before canceling (${blockers.map((b) => b.uid).join(", ")})`,
    bookings: blockers,
  };
}

// ── apply: the inbound lever's pure half (W3) ───────────────────────

/** An inbound booking as {@link applyInboundCustodyActions} reads it. */
export type InboundCustodyBooking =
  & Pick<Booking, "type" | "breakdown">
  & Partial<Pick<Booking, "units">>;

/** One movement's worth of inbound custody change — the twin of `CustodyTransition`. */
export interface InboundCustodyTransition {
  /** The step taken: a transition id on the inbound ladder. */
  transition: InboundTransitionId;
  /** The kind code the writer builds the movement's id from (see `CustodyTransition.code`). */
  code: MovementKindCode;
  from: CustodyStage;
  to: CustodyStage;
  quantity: number;
  /** The flag or settle's service axis; `null` off those rows. */
  service: { from: OOSReasonType | null; to: OOSReasonType | null } | null;
  /** The units the action named, ascending by number; `[]` when it named none. */
  units: number[];
  /** The purchase row the step acts for (ruling 65). */
  path_source_item: string[];
}

/** What a list of inbound actions does to a booking — the twin of `CustodyApplication`. */
export interface InboundCustodyApplication {
  breakdown: BookingBreakdown;
  status: BookingStatusType;
  /** One per action that writes a movement, in action order (every inbound arm does today). */
  transitions: InboundCustodyTransition[];
  /** The unit sets after the actions, or `null` for a booking that is not unit-tracked. */
  units: BookingUnitSetsType | null;
}

const INBOUND_UNIT_BUCKET_SET: ReadonlySet<CustodyStage> = new Set(BOOKING_UNIT_BUCKETS);

function isInboundUnitBucket(key: CustodyStage): key is BookingUnitBucketType {
  return INBOUND_UNIT_BUCKET_SET.has(key);
}

function inboundService(axis: TransitionServiceAxis): OOSReasonType | null {
  return axis === "none" ? null : axis;
}

/**
 * Apply `actions`, in order, to an inbound booking's CURRENT state — the twin of
 * `applyCustodyActions` over the inbound slots of `CUSTODY_TRANSITIONS`, and the pure half of the
 * inbound lever (`PUT /purchase-receipts/{uid}/bookings`, ruling 75).
 *
 * Throws {@link CustodyRefusal} on a step the booking type may not take (a Buy
 * is never sent back or settled), a non-positive quantity, a short source
 * bucket, or two actions that would write one movement id: an id is
 * `{row sub-session}|{type}|{booking}`, so the slot is (movement type, row),
 * the same key the wire refine (`InboundBookingActions`) checks since core#159:
 * `staged_to_damaged` and its undo are both a `receive_flag`. Never clamps.
 *
 * ⚠️ **A reclassification is legal HERE.** The wire refuses it
 * (`InboundBookingAction`); the out-of-service record's reason edit reaches the
 * lever as an internal row, and this function serves both. A loss-mark undo
 * after a forward step is refused, as `applyCustodyActions` refuses it.
 *
 * On a unit-tracked booking (`units` non-null) every action names its units:
 * a receive draws units the booking holds nowhere (it leaves the `committed`
 * PLAN stage, which has no set, as an outbound prep does); every other step
 * takes units from its source bucket's set, plus — up to that bucket's
 * UNTRACKED count — units the booking holds nowhere. An untracked booking may
 * name no units.
 */
export function applyInboundCustodyActions(
  booking: InboundCustodyBooking,
  actions: readonly InboundBookingActionType[],
): InboundCustodyApplication {
  const breakdown: BookingBreakdown = { ...emptyBookingBreakdown(), ...booking.breakdown };
  const units: BookingUnitSetsType | null = booking.units == null
    ? null
    : Object.fromEntries(BOOKING_UNIT_BUCKETS.map((k) => [k, [...booking.units![k]]])) as BookingUnitSetsType;
  const slots = new Set<string>();
  let seenForward = false;
  const transitions: InboundCustodyTransition[] = [];

  for (const action of actions) {
    const id = action.transition;
    const { from, to } = CUSTODY_TRANSITIONS[id];
    const step = transitionSlot("inbound", id);
    const arm = booking.type === "rental" ? step.arms.rental : step.arms.sale;
    const what = booking.type === "rental" ? "Subrent" : "Buy";
    if (arm === null) throw new CustodyRefusal(`a ${what} line cannot take "${id}"`);
    if (!Number.isInteger(action.quantity) || action.quantity <= 0) {
      throw new CustodyRefusal(`"${id}" needs a positive whole quantity`);
    }
    if (step.direction === "forward") seenForward = true;
    else if (seenForward && step.must_precede_forward) {
      throw new CustodyRefusal(`"${id}" undoes a loss mark and must come before every forward action`);
    }
    const row = action.path_source_item.join("/");
    const slot = `${arm.slot_key}|${row}`;
    if (slots.has(slot)) {
      throw new CustodyRefusal(
        `two actions would write the same "${arm.slot_key}" movement for row ${row}; make them two separate saves`,
      );
    }
    slots.add(slot);
    if (breakdown[from] < action.quantity) {
      throw new CustodyRefusal(
        `"${id}" moves ${action.quantity} from ${from}, which holds ${breakdown[from]}`,
      );
    }
    const named = (action.units ?? []).map((u) => u.number);
    if (units === null) {
      if (named.length > 0) throw new CustodyRefusal(`"${id}" names units, but this booking is not unit-tracked`);
    } else {
      moveInboundUnits(units, breakdown, id, from, to, action.quantity, action.units === undefined ? null : named);
    }
    breakdown[from] -= action.quantity;
    breakdown[to] += action.quantity;
    transitions.push({
      transition: id,
      code: arm.movement,
      from,
      to,
      quantity: action.quantity,
      service: step.service === null
        ? null
        : { from: inboundService(step.service.from), to: inboundService(step.service.to) },
      units: named,
      path_source_item: [...action.path_source_item],
    });
  }
  return {
    breakdown,
    status: deriveLadderStatus("inbound", { type: booking.type, breakdown }),
    transitions,
    units,
  };
}

/** Fold one action's named units into a tracked inbound booking's sets, BEFORE the breakdown moves. */
function moveInboundUnits(
  units: BookingUnitSetsType,
  breakdown: BookingBreakdown,
  id: InboundTransitionId,
  from: CustodyStage,
  to: CustodyStage,
  quantity: number,
  named: number[] | null,
): void {
  if (named === null) throw new CustodyRefusal(`"${id}" must name the units it moves on a unit-tracked booking`);
  for (let i = 1; i < named.length; i++) {
    if (named[i] <= named[i - 1]) throw new CustodyRefusal(`"${id}" names its units out of order or twice`);
  }
  if (named.length !== quantity) throw new CustodyRefusal(`"${id}" moves ${quantity} but names ${named.length} units`);
  const holder = new Map<number, BookingUnitBucketType>();
  for (const key of BOOKING_UNIT_BUCKETS) for (const n of units[key]) holder.set(n, key);
  const untracked = isInboundUnitBucket(from) ? breakdown[from] - units[from].length : 0;
  let drawn = 0;
  for (const n of named) {
    const at = holder.get(n);
    if (isInboundUnitBucket(from) && at === from) continue;
    if (at !== undefined) throw new CustodyRefusal(`"${id}" moves unit ${n} from ${from}, but this booking holds it in ${at}`);
    if (isInboundUnitBucket(from)) drawn++;
  }
  if (drawn > untracked) {
    throw new CustodyRefusal(
      `"${id}" names ${drawn} unit(s) this booking does not hold in ${from}, and ${from} has ${untracked} untracked`,
    );
  }
  if (isInboundUnitBucket(from)) {
    const leaving = new Set(named);
    units[from] = units[from].filter((n) => !leaving.has(n));
  }
  if (isInboundUnitBucket(to)) units[to] = [...units[to], ...named].sort((a, b) => a - b);
}

// ── changing a record's owner (rulings 327, 344) ─────────────────────

/** One step an owner change takes on one hire. */
export interface OwnerChangeStep {
  /** The hire's inbound booking. */
  uid_booking: string;
  transition: InboundTransitionId;
  quantity: number;
  /**
   * The row it acts for: the new hire's as sent. `null` on the OLD hire, whose
   * row is the one its own mark movement names (ruling 212).
   */
  path_source_item: string[] | null;
}

/** What an owner change writes, or why it may not. */
export type OwnerChangePlan =
  | {
    ok: true;
    /** The units that move: the record's OPEN ones. */
    quantity: number;
    /** Some units are resolved: they stay on the original, and a sibling takes the open ones. */
    split: boolean;
    /** The hires' steps, in order: the old hire's units go back to `held`, the new hire's go out of service. */
    steps: OwnerChangeStep[];
    /** The new hire is settled in the same save, because the loss is already closed (ruling 344). */
    settles: boolean;
    /** The moved units' record afterwards. */
    sources: DocSourceType[];
    query_by_sources: string[];
    path_source_item: string[] | null;
  }
  | { ok: false; message: string };

/**
 * **Moving a record's open units between two hires, or a hire and CFS** (ruling
 * 327), the one rule behind the record PUT's `hire` and the manager's Owner
 * control. The customer's order does not change.
 *
 * The owner is the record's inbound booking, so the change rewrites
 * `sources[]`: the old hire's `bookings:` and `purchases:` go TOGETHER (one
 * without the other reads as a customer's booking, `recordBookingSources`) and
 * the new hire's arrive together. On a record born on a RECEIPT the cause row
 * is the hire's row, so it moves too, and is `null` for CFS's; on one an order
 * caused it stays the order's.
 *
 * Ruling 344: an order already closed as not recovered leaves nothing open to
 * wait for, so a unit reassigned to a hire settles that hire in the same save.
 *
 * Refused: units named by number (the booking holding the number owns it), a
 * unit received damaged (the supplier it came from owns it), a closed record, a
 * record a supplier bill names, a hire of another product, the hire it already
 * has, and a hire holding too few.
 */
export function planOwnerChange(args: {
  record: Pick<
    OutOfService,
    "uid" | "uid_product" | "number" | "reason" | "status" | "quantity" | "breakdown" | "units" | "sources" | "path_source_item"
  >;
  /** The new hire, or `null` for CFS's. */
  hire: HireRowType | null;
  /** Units the new hire holds at `held`, read inside the api's transaction; ignored for CFS's. */
  held: number;
  /** Units of the record a supplier bill names. */
  billed: number;
  /** The order's booking has these units at `lost_unrecovered`. */
  unrecovered: boolean;
}): OwnerChangePlan {
  const { record, hire } = args;
  const label = `out-of-service record #${record.number}`;
  const refuse = (message: string): OwnerChangePlan => ({ ok: false, message: `Cannot change the owner of ${label}: ${message}` });
  const quantity = record.quantity - sumOOSBuckets(record.breakdown, OOS_BREAKDOWN_TERMINAL_KEYS);
  if (record.status !== "active" || quantity <= 0) return refuse("none of its units is still out of service.");
  if (record.units !== null) return refuse("its units are named by number, and the purchase holding the number hired it.");
  if (isReceivedDamagedRecord(record)) return refuse("its units were received damaged, so they are on the purchase that brought them.");
  if (args.billed > 0) return refuse(`${args.billed} unit(s) of it are on a supplier's bill.`);
  const keyOf = (s: { collection: string; uid: string }) => `${s.collection}:${s.uid}`;
  const { outbound, inbound } = recordBookingSources(record.sources.map(keyOf));
  if (inbound.length > 1) return refuse(`it names ${inbound.length} hires.`);
  const old = inbound.length === 1 ? inbound[0] : null;
  if (hire === null && old === null) return refuse("its units are already CFS's.");
  if (hire !== null) {
    if (hire.uid_booking === old) return refuse("its units are already on that hire.");
    if (parseBookingId(hire.uid_booking)?.itemUid !== record.uid_product) return refuse("that hire is of another product.");
    if (args.held < quantity) return refuse(`that hire has ${args.held} in stock, not the ${quantity} this record holds.`);
  }

  const { reason } = record;
  const mark = INBOUND_TRANSITION_IDS.find((id) => {
    const t = CUSTODY_TRANSITIONS[id];
    return t.to === reason && transitionSlot("inbound", id).arms.rental?.movement === `subrent_${reason}`;
  });
  if (mark === undefined) throw new Error(`no inbound mark reaches ${reason}`);
  const unmark = inverseTransition(mark);
  const settle = INBOUND_TRANSITION_IDS.find((id) =>
    CUSTODY_TRANSITIONS[id].from === reason && CUSTODY_LADDERS.inbound.stages[CUSTODY_TRANSITIONS[id].to].supplier_settles
  );
  if (!isLadderTransitionId("inbound", unmark)) throw new Error(`inbound ${mark} has no undo`);
  const settles = hire !== null && args.unrecovered;
  const steps: OwnerChangeStep[] = [];
  if (old !== null) steps.push({ uid_booking: old, transition: unmark, quantity, path_source_item: null });
  if (hire !== null) {
    const row = { uid_booking: hire.uid_booking, quantity, path_source_item: [...hire.path_source_item] };
    steps.push({ ...row, transition: mark });
    if (settles) {
      if (settle === undefined) return refuse(`a unit in ${reason} is not settled with its supplier.`);
      steps.push({ ...row, transition: settle });
    }
  }

  const purchaseOf = (bookingId: string): string => bookingId.split(":")[0];
  const gone = new Set(old === null ? [] : [`bookings:${old}`, `purchases:${purchaseOf(old)}`]);
  const sources: DocSourceType[] = record.sources.filter((s) => !gone.has(keyOf(s)));
  if (hire !== null) {
    sources.push({ collection: "bookings", uid: hire.uid_booking }, { collection: "purchases", uid: purchaseOf(hire.uid_booking) });
  }
  return {
    ok: true,
    quantity,
    split: quantity < record.quantity,
    steps,
    settles,
    sources,
    query_by_sources: sources.map(keyOf),
    // A row is the cause's: an order's stays, a receipt's is the hire's, and CFS's own has none.
    path_source_item: outbound.length > 0 ? record.path_source_item : hire === null ? null : [...hire.path_source_item],
  };
}
