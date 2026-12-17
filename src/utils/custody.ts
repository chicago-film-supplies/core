/**
 * The custody ruleset, applied: what a booking may do next, what a list of
 * actions does to it, and how an absolute breakdown delta decomposes into the
 * same actions.
 *
 * The table itself is `CUSTODY_TRANSITIONS` in `schemas/custody-transitions.ts`
 * (the wire validates against it, and schemas never import utils); this module
 * reads its OUTBOUND slots, and `utils/bookings-inbound.ts` its inbound ones.
 * Everything here is
 * pure and platform-free: the manager's optimistic update and the api's apply
 * are the same {@link applyCustodyActions}.
 *
 * ## Stays server-only, deliberately
 *
 * Shelf allocation, the undo origin (read off the consumed record's mark
 * movement), write-off cost, idempotency and `checkMovementService` all need
 * Firestore state or the journal. This module decides WHICH step is legal and
 * WHAT the booking reads afterwards; the api decides where the units go.
 *
 * ## Kept apart on purpose
 *
 * `sectionForBookings` and `unitsOnSide` (`utils/custody-sections.ts`) and
 * `hasCustodyHistory` (`utils/bookings.ts`) answer rendering and freeze
 * questions, not legality ones, and must not be folded in here.
 *
 * @module
 */
import {
  CUSTODY_STAGES,
  BOOKING_UNIT_BUCKETS,
  type Booking,
  type BookingActionType,
  type BookingBreakdown,
  type CustodyStage,
  type BookingLadderType,
  type BookingTypeType,
  type BookingUnitBucketType,
  type BookingUnitSetsType,
  CUSTODY_LADDERS,
  CUSTODY_TRANSITIONS,
  type CustodyTransitionId,
  isLadderTransition,
  isLadderTransitionId,
  INBOUND_TRANSITION_IDS,
  type LadderSectionId,
  type LadderTransition,
  type LadderTransitionId,
  OUTBOUND_TRANSITION_IDS,
  type OutboundTransitionId,
  type TransitionArm,
  type TransitionServiceAxis,
  transitionSlot,
  duplicateCustodySlots,
  isLossUndo,
  type Movement,
  type MovementKindCode,
  MOVEMENT_KIND_CODES,
  MOVEMENT_KINDS,
  movementKindCodeOf,
  movementKindLadder,
  type MovementTypeType,
  OOS_FLAG_REASONS,
  type OOSBreakdown,
  type OOSBreakdownKeyType,
  OOS_BREAKDOWN_KEYS,
  OOS_BREAKDOWN_TERMINAL_KEYS,
  fullOOSBreakdown,
  oosBucketQuantity,
  oosBucketUnits,
  sumOOSBuckets,
  type OOSUnitsType,
  type OOSReasonType,
  type OutOfService,
  recordBookingSources,
  OUT_OF_SERVICE_KEYS,
  type OutOfServiceKeyType,
  ownsKey,
  CUSTODY_HISTORY_KEYS,
  placeKindsForCustodyKey,
  MOVEMENT_CONTRACTS,
  type PlaceKindType,
} from "../schemas/mod.ts";
import {
  breakdownQuantity,
  type FullBookingBreakdown,
  fullBookingBreakdown,
  sumBreakdownKeys,
} from "./bookings.ts";
import { parseBookingId } from "./booking-id.ts";
import { deriveOOSStatus, sumOOSBreakdown } from "./out-of-service.ts";
import { TERMINAL_OOS_STATUSES } from "./stock.ts";
import { deriveLadderStatus } from "./custody-status.ts";

/**
 * A booking as the ruleset reads it. `units` is read when present: `null` or
 * absent means the booking is not unit-tracked, and its actions may name no
 * units. Optional HERE although `Booking.units` is required: the ruleset is
 * also driven from bare custody states (a replay, a manager preview) that
 * carry no unit sets at all.
 */
export type CustodyBooking =
  & Pick<Booking, "type" | "breakdown" | "quantity" | "status">
  & Partial<Pick<Booking, "units">>;

/** A refused action: illegal for the booking, or short of units. Map it to a 400. */
export class CustodyRefusal extends Error {
  /** The outbound step the refusal is about, when there is one. */
  readonly transition: OutboundTransitionId | null;
  constructor(message: string, transition: OutboundTransitionId | null = null) {
    super(message);
    this.name = "CustodyRefusal";
    this.transition = transition;
  }
}

/** One movement's worth of custody change, as the journal will record it. */
export interface CustodyTransition {
  /** The step taken: a transition id on the outbound ladder. */
  transition: OutboundTransitionId;
  /**
   * The KIND CODE of the movement the step writes: the writer builds its id
   * from this, and its stored type is `MOVEMENT_KINDS[code].type` (ruling 222).
   * Never a type: a `prep` and a `put_away_undo` are both a `stage`.
   */
  code: MovementKindCode;
  from: CustodyStage;
  to: CustodyStage;
  quantity: number;
  /** The flag's service axis; `null` off the flag rows. */
  service: { from: OOSReasonType | null; to: OOSReasonType | null } | null;
  /** The units the action named, ascending; `[]` when it named none. */
  units: number[];
  /**
   * The row the action named (`BookingAction.path_source_item`, ruling 65a),
   * which every movement the transition writes carries. `null` from a server
   * DELTA ({@link decomposeCustodyDelta}), which names no row: its caller states
   * the row, or splits the delta per row first.
   */
  path_source_item: string[] | null;
  /**
   * The action's own `date` (backdated-custody ruling 3), carried so the writer
   * resolves `date ?? the request's date ?? now` per movement without matching
   * a transition back to its action. Absent when the action stated none.
   */
  date?: string;
}

/**
 * One outbound step as this module reads it: the transition's stages and
 * direction beside the outbound slot, so a reader never re-looks either up.
 */
interface OutboundStep {
  id: OutboundTransitionId;
  from: CustodyStage;
  to: CustodyStage;
  direction: "forward" | "undo";
  slot: LadderTransition;
}

function outboundStep(id: OutboundTransitionId): OutboundStep {
  const { from, to } = CUSTODY_TRANSITIONS[id];
  const slot = transitionSlot("outbound", id);
  return { id, from, to, direction: slot.direction, slot };
}

/** The arm a booking type takes under a step, or `null`: the type may not take it. */
function armFor(step: OutboundStep, type: Booking["type"]): TransitionArm | null {
  if (type === "rental") return step.slot.arms.rental;
  if (type === "sale") return step.slot.arms.sale;
  return null;
}

function serviceFor(step: OutboundStep): CustodyTransition["service"] {
  const service = step.slot.service;
  if (service === null) return null;
  const reasonOf = (s: TransitionServiceAxis): OOSReasonType | null => s === "none" ? null : s;
  return { from: reasonOf(service.from), to: reasonOf(service.to) };
}

// ── status ───────────────────────────────────────────────────────────

// ── apply ────────────────────────────────────────────────────────────

/** What a list of actions does to a booking. */
export interface CustodyApplication {
  /** Every key stated, so a writer taking it authors `cleaning`/`maintenance` too. */
  breakdown: FullBookingBreakdown;
  status: Booking["status"];
  /** One per action that writes a movement, in action order. */
  transitions: CustodyTransition[];
  /**
   * The booking's unit sets after the actions, or `null` for a booking that is
   * not unit-tracked. A writer stores it beside `breakdown`.
   */
  units: BookingUnitSetsType | null;
}

/** Server knowledge the pure booking cannot carry. */
export interface CustodyApplyContext {
  /**
   * Returned units carrying no flag, before this save. Bounds the flags a save
   * may add off `ended` (every `flag_*_returned`). Defaults to
   * `breakdown.ended`, and is re-checked by the server against the shelves.
   */
  unflaggedReturned?: number;
}

/**
 * Apply `actions`, in order, to the booking's CURRENT state.
 *
 * Throws {@link CustodyRefusal} on a step the booking type may not take, a
 * short source bucket, two actions that
 * would write one movement id, or a loss-mark undo after a forward step. Never
 * clamps: a short bucket after a concurrent write is a refusal, not an
 * overwrite — the lost-update bug the absolute-breakdown wire had.
 */
export function applyCustodyActions(
  booking: CustodyBooking,
  actions: readonly BookingActionType[],
  ctx: CustodyApplyContext = {},
): CustodyApplication {
  if (booking.type !== "rental" && booking.type !== "sale") {
    throw new CustodyRefusal(`a ${booking.type} booking holds no stock and takes no custody action`);
  }
  const dup = duplicateCustodySlots(actions);
  if (dup.length > 0) {
    throw new CustodyRefusal(
      `two actions would write the same "${dup[0].split(/[:|]/)[0]}" movement for one row; make them two separate saves`,
    );
  }
  const breakdown = fullBookingBreakdown(booking.breakdown);
  const units = booking.units == null ? null : copyUnitSets(booking.units);
  let unflagged = Math.min(ctx.unflaggedReturned ?? breakdown.ended, breakdown.ended);
  let seenForward = false;
  const transitions: CustodyTransition[] = [];

  for (const action of actions) {
    const rule = outboundStep(action.transition);
    const arm = armFor(rule, booking.type);
    if (arm === null) {
      throw new CustodyRefusal(`a ${booking.type} booking cannot take "${rule.id}"`, rule.id);
    }
    if (!Number.isInteger(action.quantity) || action.quantity <= 0) {
      throw new CustodyRefusal(`"${rule.id}" needs a positive whole quantity`, rule.id);
    }
    if (rule.direction === "forward") seenForward = true;
    else if (seenForward && isLossUndo(rule.id)) {
      throw new CustodyRefusal(`"${rule.id}" undoes a loss mark and must come before every forward action`, rule.id);
    }
    if (breakdown[rule.from] < action.quantity) {
      throw new CustodyRefusal(
        `"${rule.id}" moves ${action.quantity} from ${rule.from}, which holds ${breakdown[rule.from]}`,
        rule.id,
      );
    }
    if (action.uid_credit_note !== undefined && arm.movement !== "sale_return") {
      throw new CustodyRefusal(
        `"${rule.id}" names a credit note, but only a sale's return is refunded against one`,
        rule.id,
      );
    }
    // A new flag lands on units that carry none.
    if (addsFlag(rule)) {
      if (unflagged < action.quantity) {
        throw new CustodyRefusal(
          `"${rule.id}" flags ${action.quantity}, but only ${unflagged} returned unit(s) are unflagged`,
          rule.id,
        );
      }
      unflagged -= action.quantity;
    }
    if (units === null) {
      if (action.units !== undefined) {
        throw new CustodyRefusal(`"${rule.id}" names units, but this booking is not unit-tracked`, rule.id);
      }
    } else {
      moveUnits(units, breakdown, rule, action);
    }
    breakdown[rule.from] -= action.quantity;
    breakdown[rule.to] += action.quantity;
    // Units landing on `ended` with no flag: a check-in, a flag cleared, a
    // shelf loss undone. Units leaving it take their unflagged share with them.
    if (rule.slot.flag_bound === "restores") {
      unflagged += action.quantity;
    }
    unflagged = Math.min(unflagged, breakdown.ended);

    transitions.push({
      transition: rule.id,
      code: arm.movement,
      from: rule.from,
      to: rule.to,
      quantity: action.quantity,
      service: serviceFor(rule),
      units: action.units ? [...action.units] : [],
      path_source_item: [...action.path_source_item],
      ...(action.date !== undefined ? { date: action.date } : {}),
    });
  }
  return {
    breakdown,
    status: deriveLadderStatus("outbound", { type: booking.type, breakdown }),
    transitions,
    units,
  };
}

const UNIT_BUCKETS: ReadonlySet<CustodyStage> = new Set(BOOKING_UNIT_BUCKETS);

function isUnitBucket(key: CustodyStage): key is BookingUnitBucketType {
  return UNIT_BUCKETS.has(key);
}

function copyUnitSets(sets: BookingUnitSetsType): BookingUnitSetsType {
  const out = {} as BookingUnitSetsType;
  for (const key of BOOKING_UNIT_BUCKETS) out[key] = [...sets[key]];
  return out;
}

/**
 * Fold one action's named units into a tracked booking's sets, BEFORE the
 * breakdown moves (it reads the source bucket's count as it stands).
 *
 * What an action may name (`api-cloudrun/.claude/plans/serial-tracking.md`
 * D1, D7):
 *
 * - out of a unit bucket: units already in that bucket's set, plus — up to the
 *   bucket's UNTRACKED count (`breakdown[k] − units[k].length`, left by a
 *   conversion) — units this booking does not hold anywhere. Those are shelf
 *   or `unattributed_out` units the roster vouches for, which is the server's
 *   check, not this one;
 * - out of `committed` (a `prep`): units this booking does not hold anywhere;
 * - nothing at all: only a step whose slot says `unnamed_units_allowed` (the
 *   unprep, `staged_to_committed`) over untracked units, which drains a count
 *   no unit was ever named for. Every other action on a tracked booking names
 *   its units.
 *
 * ⚠️ **A unit is in at most one of a booking's sets**, so a unit this booking
 * already returned cannot be prepped onto it a second time. Pick another unit.
 */
function moveUnits(
  units: BookingUnitSetsType,
  breakdown: BookingBreakdown,
  rule: OutboundStep,
  action: BookingActionType,
): void {
  const from = rule.from;
  const untracked = isUnitBucket(from) ? breakdown[from] - units[from].length : 0;
  if (action.units === undefined) {
    if (rule.slot.unnamed_units_allowed && untracked >= action.quantity) return;
    throw new CustodyRefusal(
      rule.slot.unnamed_units_allowed
        ? `"${rule.id}" may omit units only for untracked ${from} units; ${untracked} are untracked`
        : `"${rule.id}" must name the units it moves on a unit-tracked booking`,
      rule.id,
    );
  }
  const named = action.units;
  for (let i = 1; i < named.length; i++) {
    if (named[i] <= named[i - 1]) {
      throw new CustodyRefusal(`"${rule.id}" names its units out of order or twice`, rule.id);
    }
  }
  if (named.length !== action.quantity) {
    throw new CustodyRefusal(`"${rule.id}" moves ${action.quantity} but names ${named.length} units`, rule.id);
  }
  const holder = new Map<number, BookingUnitBucketType>();
  for (const key of BOOKING_UNIT_BUCKETS) for (const n of units[key]) holder.set(n, key);

  let drawn = 0;
  for (const n of named) {
    const at = holder.get(n);
    if (isUnitBucket(from) && at === from) continue;
    if (at !== undefined) {
      throw new CustodyRefusal(`"${rule.id}" moves unit ${n} from ${from}, but this booking holds it in ${at}`, rule.id);
    }
    if (isUnitBucket(from)) drawn++;
  }
  if (drawn > untracked) {
    throw new CustodyRefusal(
      `"${rule.id}" names ${drawn} unit(s) this booking does not hold in ${from}, and ${from} has ${untracked} untracked`,
      rule.id,
    );
  }
  if (isUnitBucket(from)) {
    const leaving = new Set(named);
    units[from] = units[from].filter((n) => !leaving.has(n));
  }
  if (isUnitBucket(rule.to)) {
    units[rule.to] = [...units[rule.to], ...named].sort((a, b) => a - b);
  }
}

/** A step that puts a flag on units carrying none: every flag off `ended` (`ended_to_damaged`, …). */
function addsFlag(rule: OutboundStep): boolean {
  return rule.slot.flag_bound === "consumes";
}

// ── the ladder's movements and where they put units ──────────────────

/**
 * Every movement type the custody ladder can write for a booking of this type,
 * in table order, each once — read off the outbound slots' arms, so a new
 * step's movement is included without an edit. `[]` for a type that holds no
 * stock. The api's `LADDER_MOVEMENT_TYPES` (rental) was a hand-kept copy.
 */
export function custodyMovementTypes(bookingType: Booking["type"]): MovementTypeType[] {
  const types: MovementTypeType[] = [];
  for (const id of OUTBOUND_TRANSITION_IDS) {
    const code = armFor(outboundStep(id), bookingType)?.movement ?? null;
    const type = code === null ? null : MOVEMENT_KINDS[code].type;
    if (type !== null && !types.includes(type)) types.push(type);
  }
  return types;
}

/** The two places a custody movement's lines run between. */
export interface CustodyPlaces {
  from: PlaceKindType;
  to: PlaceKindType;
}

/**
 * The kind of place each end of a custody movement's lines stands in ON ITS
 * LADDER, or `null` when the movement writes no lines (`places: null`, a
 * rebook or a row move).
 *
 * Each end is the first kind its stage stands in on the ladder
 * (`placeKindsForCustodyKey`, the one place table) that the movement's
 * contract allows on that side: an outbound `held` is a `bookings` place for a
 * rental and `outside` for a sale, an inbound `held` is a CFS shelf, and a
 * `lost` unit stands at its `out-of-service` record. A flag is
 * `locations → locations`: in place.
 *
 * Ladder-aware since one-allocator Phase A: it read the outbound table alone,
 * so an inbound step threw, and api-cloudrun carried a ladder-aware copy
 * (`endPlace` in `api-cloudrun/src/lib/custodyFold.ts`) beside it.
 *
 * @throws Error when the custody pair names no place the contract allows — a
 *   row the table test would already have refused.
 */
export function custodyPlaces(
  ladder: BookingLadderType,
  type: MovementTypeType,
  custody: { from: CustodyStage; to: CustodyStage },
): CustodyPlaces | null {
  const places = MOVEMENT_CONTRACTS[type].places;
  if (places === null) return null;
  const pick = (key: CustodyStage, allowed: readonly PlaceKindType[]): PlaceKindType => {
    const kind = placeKindsForCustodyKey(ladder, key).find((k) => allowed.includes(k));
    if (kind === undefined) {
      throw new Error(`"${type}" cannot carry ${ladder} ${key}: none of its places is one ${key} stands in`);
    }
    return kind;
  };
  return { from: pick(custody.from, places.from), to: pick(custody.to, places.to) };
}

/**
 * Units a custody step puts ON shelves on its ladder, net: `+quantity`
 * landing on a `locations` place, `−quantity` leaving one, `0` for a move or
 * flag between shelves or a movement with no lines.
 */
export function shelfNet(
  ladder: BookingLadderType,
  t: Pick<CustodyTransition, "code" | "from" | "to" | "quantity">,
): number {
  const places = custodyPlaces(ladder, MOVEMENT_KINDS[t.code].type, t);
  if (places === null) return 0;
  return ((places.to === "locations" ? 1 : 0) - (places.from === "locations" ? 1 : 0)) * t.quantity;
}

/**
 * Whether a transition is a RELEASING rewind: an undo that takes no units off
 * a shelf — it adds shelf units (`check_out_undo`, a shelf loss undone), clears
 * a flag in place, or moves nothing physical (`unprep`, a booking-side loss
 * undone). Moved from the api's `bookingMovements.ts`, where it netted the
 * lines its own line builder produced; here it reads the contracts directly
 * ({@link shelfNet}), the same answer for every step.
 *
 * ⚠️ Not every undo releases. `check_in_undo` and the damaged-family mark undos
 * (`mark_{damaged,cleaning,maintenance}_undo`) take units OFF a shelf back to
 * the booking, and on a bulk product the shelf is fungible: `[A: check_in 5,
 * B: check_in_undo 5]` against an empty shelf works only because A refills it
 * first. Moving such a rewind earlier could refuse a request that passes in row
 * order, so it holds its place.
 */
export function isReleasingRewind(
  ladder: BookingLadderType,
  t: { transition: CustodyTransitionId } & Pick<CustodyTransition, "code" | "from" | "to" | "quantity">,
): boolean {
  // The direction is the SLOT's: `cleaning_to_ended` undoes an order's mark and returns a hire (ruling 326).
  const slot = CUSTODY_TRANSITIONS[t.transition][ladder];
  return isLadderTransition(slot) && slot.direction === "undo" && shelfNet(ladder, t) >= 0;
}

/**
 * Split one row's transitions into the leading run of releasing rewinds and
 * the rest (serial-tracking D7). The chunk folds every row's `first` before any
 * row's `rest`, so units a rewind frees are free before any forward step looks
 * for them — which is what lets a two-order swap (a cycle no row order
 * resolves) go in one request. The prefix stops at the first transition that is
 * not a releasing rewind, so a row's own steps keep their order.
 */
export function splitLeadingReleases<
  T extends { transition: CustodyTransitionId } & Pick<CustodyTransition, "code" | "from" | "to" | "quantity">,
>(
  ladder: BookingLadderType,
  transitions: readonly T[],
): { first: T[]; rest: T[] } {
  let i = 0;
  while (i < transitions.length && isReleasingRewind(ladder, transitions[i])) i++;
  return { first: transitions.slice(0, i), rest: transitions.slice(i) };
}

// ── offers ───────────────────────────────────────────────────────────

/**
 * One action the UI may offer on a booking row.
 *
 * `key` is what a menu de-duplicates on — the transition id. Expand an offer
 * into the actions to send with {@link expandCustodyOffer}; a check-out
 * (`staged_to_held`) over committed units is two steps.
 */
export interface CustodyOffer {
  key: string;
  transition: OutboundTransitionId;
  /** The most units the offer can take right now. Always > 0. */
  max: number;
  /** The row's natural next action. At most one offer per booking carries it. */
  natural: boolean;
  direction: "forward" | "undo";
  /** The menu group: the slot's `section` (ruling 236). */
  section: LadderSectionId;
}

/** What an offer list needs that the booking alone does not carry. */
export interface CustodyOfferContext {
  /**
   * Whether prep and check-out are open for the fulfillment's status
   * (`forwardWorkOpen`, `utils/custody-sections.ts`). Returns and losses are
   * never gated: a checked-out rental always needs returning.
   */
  canPrepCheckout: boolean;
  /** As {@link CustodyApplyContext.unflaggedReturned}. */
  unflaggedReturned?: number;
  /**
   * How many units each loss-mark undo may take back — the booking's open loss
   * records, split by the origin their mark movement names, net of any that are
   * billed, written off or returned to service.
   *
   * Absent, every `lost`/`damaged`/`cleaning`/`maintenance` unit is read as
   * marked off `held` and undoable, which is the reading the delta form always planned with
   * (`canonicalLossUndos`); the server re-checks against the records.
   */
  undoable?: Partial<Record<OutboundTransitionId, number>>;
}

/**
 * Every action the UI may offer on this booking, natural next first, then
 * forward in ladder order, then undos.
 *
 * It replaced the alternates vocabulary in the since-deleted
 * `fulfillment-stage` module (removed in custody-actions P4). Two behaviours
 * change, both by owner ruling (2026-09-29):
 *
 * - **No pre-departure loss.** `committed`/`staged` units are never offered
 *   Lost or Damaged (gap G1). The fulfillment offers `unprep` plus a shelf
 *   out-of-service record instead.
 * - **Returned units get their own losses and flags** (gap G5): Lost, Damaged,
 *   Cleaning and Maintenance off `ended`, so `‹ Out` is no longer the only
 *   way to reach them. Since P2b those are the flags off `ended`.
 */
export function custodyActionsFor(booking: CustodyBooking, ctx: CustodyOfferContext): CustodyOffer[] {
  if (booking.type !== "rental" && booking.type !== "sale") return [];
  const b = fullBookingBreakdown(booking.breakdown);
  const unflagged = Math.min(ctx.unflaggedReturned ?? b.ended, b.ended);
  const undoable: Partial<Record<OutboundTransitionId, number>> = ctx.undoable ?? {
    lost_to_held: b.lost,
    damaged_to_held: b.damaged,
    cleaning_to_held: b.cleaning,
    maintenance_to_held: b.maintenance,
  };
  const natural: OutboundTransitionId | null = b.committed > 0
    ? "committed_to_staged"
    : b.staged > 0
    ? "staged_to_held"
    : b.held > 0 && ownsKey(booking.type, "held")
    ? "held_to_ended"
    : null;

  const maxFor = (rule: OutboundStep): number => {
    // A reclassification is a record-page action, never a booking-row offer.
    if (!rule.slot.wire_allowed) return 0;
    if (gatedByPrepCheckout(rule) && !ctx.canPrepCheckout) return 0;
    if (addsFlag(rule)) return unflagged;
    if (isLossUndo(rule.id)) return Math.min(undoable[rule.id] ?? 0, b[rule.from]);
    return sumBreakdownKeys(b, custodyOfferSources("outbound", rule.id));
  };

  const offers: CustodyOffer[] = [];
  for (const id of OUTBOUND_TRANSITION_IDS) {
    const rule = outboundStep(id);
    if (armFor(rule, booking.type) === null) continue;
    const max = maxFor(rule);
    if (max <= 0) continue;
    offers.push({
      key: id,
      transition: id,
      max,
      natural: id === natural,
      direction: rule.direction,
      section: rule.slot.section,
    });
  }
  const rank = (o: CustodyOffer) => (o.natural ? 0 : o.direction === "forward" ? 1 : 2);
  return offers.sort((x, y) => rank(x) - rank(y));
}

/** A forward step onto staging or the customer: the steps a fulfillment's status gates (prep, check out). */
function gatedByPrepCheckout(rule: OutboundStep): boolean {
  return rule.direction === "forward" && (rule.slot.section === "prep" || rule.slot.section === "checkout");
}

/**
 * The breakdown buckets an offer draws from, on either ladder: a step whose slot
 * `draws_through` another reads that step's `from` first, then its own; every
 * other step its own `from`. The outbound check-out preps `committed` units on
 * the way, the only composite today. The manager's `sourcesOf` restated it.
 */
export function custodyOfferSources<L extends BookingLadderType>(ladder: L, transition: LadderTransitionId<L>): CustodyStage[] {
  const { from } = CUSTODY_TRANSITIONS[transition];
  const through = transitionSlot(ladder, transition).draws_through;
  return through === null ? [from] : [CUSTODY_TRANSITIONS[through].from, from];
}

/**
 * The actions an offer sends for `quantity` units.
 *
 * Every offer is one action except `check_out` over units still `committed`:
 * those are prepped on the way, so the offer sends `[prep, check_out]`. It
 * draws the already-prepped units FIRST — the ones on the prep shelf are the
 * ones going out — and preps only the shortfall.
 *
 * **With `units`** (a unit-tracked booking, the operator's pick): a
 * check-out (`staged_to_held`) sends every picked unit the booking holds in
 * `staged` straight out, lets up to its UNTRACKED prepped count (a
 * conversion's leftover) go out as well, and preps exactly the rest, naming
 * them. A step whose slot says `unnamed_units_allowed` (the unprep) with no
 * units picked drains an untracked count and names none. This is the manager's
 * `wireActions` for one dispatch, so the menu and the wire cannot disagree.
 */
export function expandCustodyOffer(
  booking: CustodyBooking,
  offer: Pick<CustodyOffer, "transition">,
  quantity: number,
  path: readonly string[],
  units?: readonly number[],
): BookingActionType[] {
  // Every action names the ROW the offer is for (ruling 65a): the offer is made
  // per row, so its `[prep, check_out]` pair acts for that one row.
  const path_source_item = [...path];
  const transition = offer.transition;
  const slot = transitionSlot("outbound", transition);
  const through = slot.draws_through !== null && isLadderTransitionId("outbound", slot.draws_through) ? slot.draws_through : null;
  const ownFrom = CUSTODY_TRANSITIONS[transition].from;
  if (units === undefined) {
    if (through !== null) {
      const toFirst = Math.max(0, quantity - booking.breakdown[ownFrom]);
      return [
        ...(toFirst > 0 ? [{ transition: through, quantity: toFirst, path_source_item }] : []),
        { transition, quantity, path_source_item },
      ];
    }
    return [{ transition, quantity, path_source_item }];
  }
  const picked = [...units].sort((a, b) => a - b);
  if (through !== null && isUnitBucket(ownFrom)) {
    const there = new Set(booking.units?.[ownFrom] ?? []);
    const shelf = picked.filter((n) => !there.has(n));
    const untrackedThere = Math.max(0, booking.breakdown[ownFrom] - (booking.units?.[ownFrom].length ?? 0));
    const viaUntracked = Math.min(untrackedThere, shelf.length);
    const toFirst = shelf.slice(viaUntracked);
    return [
      ...(toFirst.length > 0
        ? [{ transition: through, quantity: toFirst.length, units: toFirst, path_source_item }]
        : []),
      { transition, quantity, units: picked, path_source_item },
    ];
  }
  if (slot.unnamed_units_allowed && picked.length === 0) return [{ transition, quantity, path_source_item }];
  return [{ transition, quantity, units: picked, path_source_item }];
}

// ── decomposing a delta ──────────────────────────────────────────────

/** An out-of-service key a delta may lower, and where its mark took the units from. */
export interface CustodyLossUndo {
  reason: CustodyLossKey;
  origin: CustodyStage;
  quantity: number;
}

/** The breakdown keys a mark puts units in, and an undo takes them out of: `OutOfServiceKeyType`. */
export type CustodyLossKey = OutOfServiceKeyType;

/**
 * Every {@link CustodyLossKey}, in breakdown order — `OUT_OF_SERVICE_KEYS`
 * (`@cfs/core/schemas`) under the name existing importers use.
 */
export const CUSTODY_LOSS_KEYS: readonly CustodyLossKey[] = OUT_OF_SERVICE_KEYS;

/** One step of a decomposition: an outbound transition and its quantity. */
export interface CustodyStep {
  transition: OutboundTransitionId;
  quantity: number;
}

/** What a breakdown delta is, in transitions. */
export interface CustodyDecomposition {
  /** `false` ⇒ some of the delta matches no sequence of transitions. */
  matched: boolean;
  /** The steps that DID match, in apply order — undos first. */
  steps: CustodyStep[];
  /** Their movements, merged per step exactly as the journal writes them. */
  transitions: CustodyTransition[];
  /** What no transition could pair: units still to fall and still to rise. Empty when matched. */
  residue: { falls: Partial<Record<CustodyStage, number>>; rises: Partial<Record<CustodyStage, number>> };
}

/** The undo for a loss mark of `reason` taken from `origin`: `${reason}_to_${origin}`. */
function undoTransitionFor(reason: CustodyLossKey, origin: CustodyStage): OutboundTransitionId {
  if (origin === "held") return `${reason}_to_held`;
  if (origin === "ended") return `${reason}_to_ended`;
  throw new Error(`a ${reason} mark cannot have come from "${origin}"`);
}

/**
 * Every fallen loss unit read as marked off `held` — for PLANNING, where no
 * record is at hand. The server reads the real origin off each consumed
 * record's mark movement.
 */
export function canonicalLossUndos(prev: BookingBreakdown, next: BookingBreakdown): CustodyLossUndo[] {
  const undos: CustodyLossUndo[] = [];
  for (const reason of CUSTODY_LOSS_KEYS) {
    const fall = breakdownQuantity(prev, reason) - breakdownQuantity(next, reason);
    if (fall > 0) undos.push({ reason, origin: "held", quantity: fall });
  }
  return undos;
}

/**
 * The transitions an ABSOLUTE breakdown change represents — the successor to the
 * api's `deriveCustodyTransitions` / `deriveWithLossUndos`, for repair scripts,
 * the parity sweeps and the transition window while the delta wire is still
 * accepted.
 *
 * `undos` are the loss marks the caller is undoing, with the origin read off
 * each consumed record. They apply first, and the ladder then decomposes the
 * breakdown in between. A fall of `lost`/`damaged` with no undo for it is
 * residue: the pure delta cannot say where the units go back to.
 *
 * ## Pairing order, carried over unchanged
 *
 * Rises are paired in order of how CONSTRAINED they are, not by direction:
 * `committed` can only be fed by `staged`, so that pairing is resolved first,
 * and only then the contested `staged`/`held` rises. Take
 * `{ended: 2, staged: 2}` → `{held: 2, committed: 2}`: forward-first pairs
 * `staged → held` and strands `ended → committed`, while the forced reading
 * is `staged_to_committed` + `ended_to_held`.
 *
 * A forward multi-hop (`committed → held`) is `[committed_to_staged,
 * staged_to_held]` with the implicit prep counted once; a rewind is matched at
 * every depth (`ended → committed` is `ended_to_held`, `held_to_staged`,
 * `staged_to_committed`).
 *
 * ⚠️ **What stays residue is a DECISION, not a gap in this function.**
 * `staged → ended` is a forward multi-hop past `held`, which would record
 * units going out and coming back that nobody saw (api-cloudrun#1053); a
 * pre-departure stage into `lost`/`damaged` has no transition at all (gap G1); and a
 * sale never takes a shelf loss, a flag, `cleaning` or `maintenance` (P2b ruling
 * 4). A sale's rewinds and its loss undos ARE matched since decision 5
 * (`sale_undo`, `sale_return_undo`, `sale_lost_undo`, `sale_damaged_undo`). A service or surcharge booking holds no
 * stock, so its delta is always matched with no steps.
 */
export function decomposeCustodyDelta(
  prev: BookingBreakdown,
  next: BookingBreakdown,
  bookingType: Booking["type"],
  undos: readonly CustodyLossUndo[] = [],
): CustodyDecomposition {
  const empty: CustodyDecomposition = { matched: true, steps: [], transitions: [], residue: { falls: {}, rises: {} } };
  if (bookingType !== "rental" && bookingType !== "sale") return empty;
  const isSale = bookingType === "sale";

  const steps: CustodyStep[] = [];
  const add = (transition: OutboundTransitionId, quantity: number) => {
    if (quantity > 0) steps.push({ transition, quantity });
  };

  // ── the undone marks first, grouped per transition in input order ──
  // A sale takes them too since decision 5 (`sale_lost_undo` / `sale_damaged_undo`);
  // an undo the sale has no arm for stays unapplied, so its fall is residue.
  const mid = fullBookingBreakdown(prev);
  const grouped = new Map<OutboundTransitionId, number>();
  for (const u of undos) {
    const id = undoTransitionFor(u.reason, u.origin);
    if (armFor(outboundStep(id), bookingType) === null) continue;
    mid[u.reason] -= u.quantity;
    mid[u.origin] += u.quantity;
    grouped.set(id, (grouped.get(id) ?? 0) + u.quantity);
  }
  for (const [id, q] of grouped) add(id, q);

  const falls = new Map<CustodyStage, number>();
  const rises = new Map<CustodyStage, number>();
  for (const key of CUSTODY_STAGES) {
    const delta = breakdownQuantity(next, key) - mid[key];
    if (delta < 0) falls.set(key, -delta);
    else if (delta > 0) rises.set(key, delta);
  }
  const take = (fallKey: CustodyStage, riseKey: CustodyStage): number => {
    const taken = Math.min(falls.get(fallKey) ?? 0, rises.get(riseKey) ?? 0);
    if (taken > 0) {
      falls.set(fallKey, (falls.get(fallKey) ?? 0) - taken);
      rises.set(riseKey, (rises.get(riseKey) ?? 0) - taken);
    }
    return taken;
  };

  const unprepDirect = take("staged", "committed");
  const prepDirect = take("committed", "staged");
  const outFromPrepped = take("staged", "held");
  const outFromReserved = take("committed", "held");
  add("committed_to_staged", prepDirect + outFromReserved);
  add("staged_to_held", outFromPrepped + outFromReserved);
  add("held_to_ended", take("held", "ended"));
  add("held_to_damaged", take("held", "damaged"));
  add("held_to_lost", take("held", "lost"));
  // A sale takes no shelf loss, no flag and no cleaning/maintenance (P2b ruling 4).
  if (!isSale) {
    add("ended_to_lost", take("ended", "lost"));
    add("ended_to_damaged", take("ended", "damaged"));
    for (const r of ["cleaning", "maintenance"] as const) {
      add(`held_to_${r}`, take("held", r));
      add(`ended_to_${r}`, take("ended", r));
    }
    // A fall of one flag reason against a rise of another is a correction on
    // the record, and the booking moves with it (P2b ruling 1).
    for (const id of OUTBOUND_TRANSITION_IDS) {
      const step = outboundStep(id);
      if (step.slot.section === "service") add(id, take(step.from, step.to));
    }
  }

  // ── rewinds, at every depth, for both types (a sale's are typed reversals) ──
  const outFromReturned = take("ended", "held");
  const preppedFromOut = take("held", "staged");
  const reservedFromOut = take("held", "committed");
  const preppedFromReturned = take("ended", "staged");
  const reservedFromReturned = take("ended", "committed");
  add("ended_to_held", outFromReturned + preppedFromReturned + reservedFromReturned);
  add("held_to_staged", preppedFromOut + reservedFromOut + preppedFromReturned + reservedFromReturned);
  add("staged_to_committed", unprepDirect + reservedFromOut + reservedFromReturned);

  const residue: CustodyDecomposition["residue"] = { falls: {}, rises: {} };
  for (const [k, q] of falls) if (q > 0) residue.falls[k] = q;
  for (const [k, q] of rises) if (q > 0) residue.rises[k] = q;
  const matched = Object.keys(residue.falls).length === 0 && Object.keys(residue.rises).length === 0;

  const transitions: CustodyTransition[] = [];
  for (const s of steps) {
    const rule = outboundStep(s.transition);
    const arm = armFor(rule, bookingType);
    if (arm !== null) {
      transitions.push({
        transition: rule.id,
        code: arm.movement,
        from: rule.from,
        to: rule.to,
        quantity: s.quantity,
        service: serviceFor(rule),
        // A delta names no units; the api refuses a delta row on a seeded
        // serialized product (serial-tracking D3).
        units: [],
        // Nor a row: the caller states it (ruling 65a).
        path_source_item: null,
      });
    }
  }
  return { matched, steps, transitions, residue };
}

/**
 * The outbound transition a STORED movement's `(code, custody, service)` is an
 * instance of, or `null` — the population assertion's lookup. The code is the
 * one its id carries (`movementKindCodeOf`), since a type no longer says which
 * step wrote it (a `stage` is a prep or a put-away walked back).
 * (`audit-custody-rules` in the api replays every stored custody movement
 * through it).
 *
 * ⚠️ A `flag` with NO custody pair maps to nothing. That was R2's check-in
 * flag (`flag_returned`), retired in P4 after the audit found none stored in
 * either project (2026-09-30), so one appearing now is a finding.
 */
export function custodyTransitionForMovement(
  code: MovementKindCode,
  custody: { from: CustodyStage | null; to: CustodyStage | null } | null,
  service: { from: OOSReasonType | null; to: OOSReasonType | null } | null | undefined,
  bookingType: "rental" | "sale",
): OutboundTransitionId | null {
  const matches = (axis: TransitionServiceAxis, r: OOSReasonType | null) => axis === "none" ? r === null : r === axis;
  return OUTBOUND_TRANSITION_IDS.find((id) => {
    const rule = outboundStep(id);
    if (armFor(rule, bookingType)?.movement !== code) return false;
    if (custody === null || custody.from !== rule.from || custody.to !== rule.to) return false;
    const axis = rule.slot.service;
    if (axis === null) return true;
    if (!service) return false;
    return matches(axis.from, service.from) && matches(axis.to, service.to);
  }) ?? null;
}

// ── the record side ──────────────────────────────────────────────────

/** A bucket a record's units can move between. `unplaced` is quantity − Σ breakdown. */
export type ServicePlace = "unplaced" | OOSBreakdownKeyType;

/** One move of `quantity` units between two of a record's buckets. */
export interface ServiceBucketMove {
  from: ServicePlace;
  to: ServicePlace;
  quantity: number;
}

/** The moves a record breakdown change makes, or why it cannot be made. */
export type ServiceMovePlan =
  | { ok: true; moves: ServiceBucketMove[] }
  | {
    ok: false;
    message: string;
    /**
     * `true` for a caller mistake rather than an operator one: units leaving a
     * resolved bucket must be resolved into a reversal before planning.
     */
    internal: boolean;
  };

/**
 * The moves that take an out-of-service record from its stored breakdown to
 * `next` — lifted from the api's `planBucketMoves`, which was already a
 * table-driven, refusing planner. The record PUT stays target-shaped because
 * this is deterministic: there is nothing to infer.
 *
 * Each INCREASE is fed from the buckets that DECREASED, in a fixed preference:
 *
 * | into                   | drawn from, in order   |
 * |------------------------|------------------------|
 * | `written_off`          | `away`, `flagged`, then `unplaced` |
 * | `returned_to_service`  | `away`, `flagged`, then `unplaced` |
 * | `returned_to_supplier` | `away`, `flagged` — never `unplaced` |
 * | `away`                 | `flagged`, then `unplaced` |
 * | `flagged`              | `away`, then `unplaced` |
 *
 * Refused: leaving `written_off`, `returned_to_supplier` or
 * `returned_to_service` (resolve those units into reversals first); going back to `unplaced` (an effect that happened
 * cannot un-happen); a `lost` record's units into `flagged` (lost is a place,
 * not a flag — R3); a record not yet in effect settling to its supplier (a unit
 * still in service on its shelf is a plain `subrent_out`).
 *
 * Every bucket is read through `oosBucketQuantity`, so a stored record with no
 * `returned_to_supplier` key plans exactly as one stating 0.
 */
export function serviceMovesFor(
  record: Pick<OutOfService, "quantity" | "reason" | "breakdown">,
  next: OOSBreakdown,
): ServiceMovePlan {
  const { quantity, reason } = record;
  const placed = sumOOSBreakdown;
  const level = (b: OOSBreakdown): Record<ServicePlace, number> => ({
    unplaced: quantity - placed(b),
    ...fullOOSBreakdown(b),
  });
  const before = level(record.breakdown);
  const after = level(next);
  const refuse = (message: string, internal = false): ServiceMovePlan => ({ ok: false, message, internal });
  if (after.unplaced < 0) return refuse(`breakdown places ${placed(next)} units but the record holds ${quantity}`);
  if (after.returned_to_service < before.returned_to_service) {
    return refuse("serviceMovesFor: resolve units taken back out of service into reversals before planning", true);
  }
  if (after.written_off < before.written_off) {
    return refuse("serviceMovesFor: resolve found units into reversals before planning", true);
  }
  if (after.returned_to_supplier < before.returned_to_supplier) {
    return refuse("serviceMovesFor: resolve un-settled units into reversals before planning", true);
  }
  if (after.unplaced > before.unplaced) {
    return refuse(
      "Units that went out of service cannot go back to 'not yet in effect'; " +
        "return them to service, or cancel the record",
    );
  }
  if (reason === "lost" && after.flagged > 0) {
    return refuse(
      "A lost unit is not on a shelf, so it cannot be flagged. Return it to service " +
        "and flag it on a new record if it turned up damaged.",
    );
  }

  const places: ServicePlace[] = ["unplaced", ...OOS_BREAKDOWN_KEYS];
  const spare = {} as Record<ServicePlace, number>;
  const need = {} as Record<ServicePlace, number>;
  for (const p of places) {
    const d = after[p] - before[p];
    spare[p] = d < 0 ? -d : 0;
    need[p] = d > 0 ? d : 0;
  }
  const moves: ServiceBucketMove[] = [];
  for (const [to, sources] of SERVICE_MOVE_PREFERENCE) {
    for (const from of sources) {
      const q = Math.min(need[to], spare[from]);
      if (q <= 0) continue;
      moves.push({ from, to, quantity: q });
      need[to] -= q;
      spare[from] -= q;
    }
  }
  const stuck = places.filter((p) => spare[p] > 0);
  if (stuck.length > 0) {
    return refuse(`This breakdown change is not a move the record can make (${stuck.join(", ")} would have nowhere to go)`);
  }
  return { ok: true, moves };
}

/**
 * Each record bucket an increase lands in, and the buckets that feed it, in
 * preference order — {@link serviceMovesFor}'s table, exported so the api's
 * planner and a manager editor read the same one (api-cloudrun `serviceFlag.ts`
 * restated it as `BUCKET_MOVE_PREFERENCE`).
 */
export const SERVICE_MOVE_PREFERENCE: ReadonlyArray<readonly [ServicePlace, readonly ServicePlace[]]> = [
  ["written_off", ["away", "flagged", "unplaced"]],
  ["returned_to_service", ["away", "flagged", "unplaced"]],
  // No `unplaced`: a unit not yet in effect is still in service on its shelf,
  // and handing it back is a plain `subrent_out` on the purchase.
  ["returned_to_supplier", ["away", "flagged"]],
  ["away", ["flagged", "unplaced"]],
  ["flagged", ["away", "unplaced"]],
];

/** One bucket move naming its units (`[]` only for an unnamed resolve). */
export interface ServiceUnitMove extends ServiceBucketMove {
  units: number[];
}

/** The moves a unit-tracked record's change makes, or why it cannot be made. */
export type ServiceUnitMovePlan = { ok: true; moves: ServiceUnitMove[] } | { ok: false; message: string };

/** Where a found unit lands: back where its write-off took it from. */
const FOUND_LANDINGS: readonly ServicePlace[] = ["away", "flagged", "returned_to_service"];

/**
 * Where an UN-SETTLED unit lands: back where its `return_to_supplier` took it
 * from. Never `returned_to_service` — a settle that was a mistake puts the unit
 * back out of service, and returning it to service is then its own move.
 */
const UNSETTLE_LANDINGS: readonly ServicePlace[] = ["away", "flagged"];

/**
 * Where a unit lands when its return to service is UNDONE (ruling 330): back
 * where the return took it from. The same record reopens. Refused by the writer
 * once the unit has left the shelf; a unit out of service AGAIN is a new record.
 */
const UNRETURN_LANDINGS: readonly ServicePlace[] = ["away", "flagged"];

/** The buckets a unit leaves only by reversing the movement that put it there. */
const REVERSED_BUCKETS: ReadonlyArray<readonly [ServicePlace, readonly ServicePlace[]]> = [
  ["written_off", FOUND_LANDINGS],
  ["returned_to_supplier", UNSETTLE_LANDINGS],
  ["returned_to_service", UNRETURN_LANDINGS],
];

/**
 * The moves a UNIT-TRACKED record makes from its stored breakdown and unit sets
 * to `next` / `nextUnits`, each naming its units, in the journal's order —
 * lifted from `api-cloudrun/src/lib/oosUnits.ts` `planUnitMoves`, with the
 * manager editor's own checks folded in, so the editor offers exactly what the
 * api accepts (gap G11 (c)).
 *
 * Refused, beside everything {@link serviceMovesFor} refuses:
 * - a unit in two buckets, or a unit the record holds left in none — an
 *   effect cannot un-happen;
 * - a unit new to the record that is not on the unflagged shelf (`shelf`, when
 *   the caller has it), or more new units than the record has not placed;
 * - a unit whose move is no row of {@link SERVICE_MOVE_PREFERENCE};
 * - a FOUND unit (leaving `written_off`) landing anywhere but `away`,
 *   `flagged` or `returned_to_service`, or an UN-SETTLED or UN-RETURNED unit
 *   (leaving `returned_to_supplier` or `returned_to_service`) landing anywhere
 *   but `away` or `flagged`. These
 *   moves come FIRST, for the writer to resolve into reversals of the
 *   movement that named each unit;
 * - a count change the named units do not account for, other than the unnamed
 *   `unplaced → returned_to_service` (a scheduled record resolved before it
 *   took effect).
 */
export function serviceUnitMovesFor(
  record: Pick<OutOfService, "quantity" | "reason" | "breakdown"> & { units: OOSUnitsType },
  next: OOSBreakdown,
  nextUnits: OOSUnitsType,
  options: { shelf?: readonly number[] } = {},
): ServiceUnitMovePlan {
  const refuse = (message: string): ServiceUnitMovePlan => ({ ok: false, message });
  const reverses = REVERSED_BUCKETS.some(([k]) =>
    oosBucketQuantity(next, k as OOSBreakdownKeyType) < oosBucketQuantity(record.breakdown, k as OOSBreakdownKeyType)
  );
  if (!reverses) {
    const counts = serviceMovesFor(record, next);
    if (!counts.ok) return refuse(counts.message);
  }
  const placements = new Map<number, number>();
  for (const key of OOS_BREAKDOWN_KEYS) {
    for (const n of oosBucketUnits(nextUnits, key)) placements.set(n, (placements.get(n) ?? 0) + 1);
  }
  const twice = [...placements].filter(([, c]) => c > 1).map(([n]) => n);
  if (twice.length > 0) return refuse(`Unit ${twice[0]} is in two of this record's buckets; a unit is in one at a time.`);
  const held = new Set(OOS_BREAKDOWN_KEYS.flatMap((k) => oosBucketUnits(record.units, k)));
  const added = [...placements.keys()].filter((n) => !held.has(n));
  if (options.shelf !== undefined) {
    const shelf = new Set(options.shelf);
    const stray = added.find((n) => !shelf.has(n));
    if (stray !== undefined) return refuse(`Unit ${stray} is not on the unflagged shelf, so this record cannot take it.`);
  }
  const unplaced = record.quantity - sumOOSBreakdown(record.breakdown);
  if (added.length > unplaced) {
    return refuse(`${added.length} unit(s) are new to this record, but only ${unplaced} of its units are not yet in effect.`);
  }

  const bucketOf = (sets: OOSUnitsType, n: number): ServicePlace =>
    OOS_BREAKDOWN_KEYS.find((k) => oosBucketUnits(sets, k).includes(n)) ?? "unplaced";
  const allowed = new Set(SERVICE_MOVE_PREFERENCE.flatMap(([to, froms]) => froms.map((from) => `${from}>${to}`)));
  const groups = new Map<string, number[]>();
  for (const n of [...new Set([...held, ...placements.keys()])].sort((a, b) => a - b)) {
    const from = bucketOf(record.units, n);
    const to = bucketOf(nextUnits, n);
    if (from === to) continue;
    if (to === "unplaced") {
      return refuse(
        `Unit ${n} cannot leave this record's buckets: an effect that happened cannot un-happen. ` +
          "Return it to service, or write it off.",
      );
    }
    if (from === "written_off" && !FOUND_LANDINGS.includes(to)) {
      return refuse(
        `Unit ${n} was written off, so it comes back to where its write-off took it from — away, ` +
          `flagged or returned to service — never to ${to}`,
      );
    }
    if (from === "returned_to_supplier" && !UNSETTLE_LANDINGS.includes(to)) {
      return refuse(
        `Unit ${n} was returned to its supplier, so undoing that puts it back where it was — away or ` +
          `flagged — never ${to}`,
      );
    }
    if (from === "returned_to_service" && !UNRETURN_LANDINGS.includes(to)) {
      return refuse(
        `Unit ${n} was returned to service, so undoing that puts it back where it was — away or flagged — never ${to}`,
      );
    }
    if (!REVERSED_BUCKETS.some(([k]) => k === from) && !allowed.has(`${from}>${to}`)) {
      return refuse(`Unit ${n} cannot move from ${from} to ${to} on an out-of-service record`);
    }
    groups.set(`${from}>${to}`, [...(groups.get(`${from}>${to}`) ?? []), n]);
  }

  const named: ServiceUnitMove[] = [];
  const level = fullOOSBreakdown(record.breakdown);
  for (const [from, landings] of REVERSED_BUCKETS) {
    if (from === "unplaced") continue;
    for (const to of landings) {
      const units = groups.get(`${from}>${to}`);
      if (!units || to === "unplaced" || to === from) continue;
      named.push({ from, to, quantity: units.length, units });
      level[from] -= units.length;
      level[to] += units.length;
    }
  }
  for (const [to, froms] of SERVICE_MOVE_PREFERENCE) {
    for (const from of froms) {
      const units = groups.get(`${from}>${to}`);
      if (!units) continue;
      named.push({ from, to, quantity: units.length, units });
      if (from !== "unplaced") level[from] -= units.length;
      if (to !== "unplaced") level[to] += units.length;
    }
  }
  if (OOS_BREAKDOWN_KEYS.some((k) => level[k] < 0)) {
    return refuse("The named units move more units out of a bucket than the record holds there");
  }
  if (next.written_off < level.written_off) {
    return refuse("This product tracks units, so bringing written-off units back must name the units that were found");
  }
  if (oosBucketQuantity(next, "returned_to_supplier") < level.returned_to_supplier) {
    return refuse("This product tracks units, so undoing a return to supplier must name the units it brings back");
  }
  if (next.returned_to_service < level.returned_to_service) {
    return refuse("This product tracks units, so undoing a return to service must name the units it takes back");
  }
  const residual = serviceMovesFor({ quantity: record.quantity, reason: record.reason, breakdown: level }, next);
  if (!residual.ok) return refuse(residual.message);
  const unnamed = residual.moves.find((m) => !(m.from === "unplaced" && m.to === "returned_to_service"));
  if (unnamed) {
    return refuse(
      `This product tracks units, so "${unnamed.from} → ${unnamed.to}" must name the ${unnamed.quantity} ` +
        "unit(s) it moves",
    );
  }
  return { ok: true, moves: [...named, ...residual.moves.map((m) => ({ ...m, units: [] }))] };
}

/** The range an editor may put one of a record's buckets in. `max: null` is unbounded. */
export interface ServiceBucketBounds {
  min: number;
  max: number | null;
}

type BoundsRecord = Pick<OutOfService, "status" | "reason" | "quantity" | "breakdown">;

/**
 * The bounds the api enforces on one bucket, so an editor shows the limit at
 * the input rather than a failed save. Lifted from the manager's own bounds
 * util, since deleted: its out-of-service breakdown editor calls these now.
 *
 * - A `lost` record flags nothing: its `flagged` bucket is pinned at 0.
 * - A complete/canceled record admits ONE kind of edit: units LEAVING a
 *   resolved bucket — `written_off` ("found after write-off"),
 *   `returned_to_supplier` (a settle that was a mistake) or
 *   `returned_to_service` (ruling 330) — into another bucket. The api re-opens
 *   it.
 */
export function serviceBucketBounds(
  record: Pick<BoundsRecord, "status" | "reason" | "breakdown">,
  key: OOSBreakdownKeyType,
): ServiceBucketBounds {
  const stored = oosBucketQuantity(record.breakdown, key);
  const closed = TERMINAL_OOS_STATUSES.has(record.status);
  if (key === "flagged" && record.reason === "lost") return { min: 0, max: 0 };
  if (closed) return isReversibleTerminal(key) ? { min: 0, max: stored } : { min: stored, max: null };
  return { min: 0, max: null };
}

/** A resolved bucket: terminal, and left only by reversing the movement that put the unit there. */
function isReversibleTerminal(key: OOSBreakdownKeyType): boolean {
  return REVERSED_BUCKETS.some(([k]) => k === key);
}

/**
 * Whether a record's breakdown can be edited at all. A closed record with
 * nothing in a resolved bucket (a canceled one) cannot.
 */
export function canEditServiceBreakdown(record: Pick<OutOfService, "status" | "breakdown">): boolean {
  const closed = TERMINAL_OOS_STATUSES.has(record.status);
  return !closed || OOS_BREAKDOWN_KEYS.some((k) => isReversibleTerminal(k) && oosBucketQuantity(record.breakdown, k) > 0);
}

/**
 * The first rule `next` breaks, as the sentence the operator reads: a bucket
 * outside its bounds first, then the sum against the record. `null` when
 * `next` is within bounds (the planner may still refuse the MOVE).
 */
export function serviceBreakdownViolation(record: BoundsRecord, next: OOSBreakdown): string | null {
  for (const key of OOS_BREAKDOWN_KEYS) {
    const { min, max } = serviceBucketBounds(record, key);
    const value = oosBucketQuantity(next, key);
    if (value < min) {
      return `${key.replace(/_/g, " ")} cannot go below ${min} on a closed record`;
    }
    if (max !== null && value > max) {
      return key === "flagged" && record.reason === "lost"
        ? "A lost unit is not on a shelf, so it cannot be flagged — return it to service and flag it on a new record"
        : `${key.replace(/_/g, " ")} can only go down on a closed record`;
    }
  }
  const sum = sumOOSBreakdown;
  if (sum(next) > record.quantity) return `Buckets place ${sum(next)} units but the record holds ${record.quantity}`;
  if (sum(next) < sum(record.breakdown)) {
    return "Units that went out of service cannot go back to 'not yet in effect' — return them to service, or cancel the record";
  }
  return null;
}

// ── back in service (rulings 212, 325, 330) ─────────────────────────

/** One booking's half of a record's return to service, or of its undo. */
export interface BackInServiceStep {
  /** The kind code the writer builds the movement's id from. */
  code: MovementKindCode;
  from: CustodyStage;
  to: CustodyStage;
}

/**
 * **What a record's return to service does to one of its bookings** (rulings
 * 212, 325), or `null` where the booking does not move: an order's found unit
 * goes `lost → ended`; a hire's out-of-service unit goes back to `held`, or to
 * `staged` when it was received damaged (`received`). `undo` is ruling 330's:
 * the same step the other way, so undoing a FOUND unit puts its order back to
 * Lost, while an order a damaged unit closed does not move either way.
 *
 * @param stage - The out-of-service stage: where the units are, or for an undo
 *   where they go back to
 */
export function backInServiceStep(
  ladder: BookingLadderType,
  stage: CustodyStage,
  options: { undo?: boolean; received?: boolean } = {},
): BackInServiceStep | null {
  const lands = CUSTODY_LADDERS[ladder].stages[stage].back_in_service;
  const { staging } = CUSTODY_LADDERS[ladder];
  const back = options.received ? lands.find((s) => s === staging) : lands[0];
  if (back === undefined) return null;
  const type: MovementTypeType = options.undo ? "back_in_service_undo" : "back_in_service";
  const code = MOVEMENT_KIND_CODES.find((c) => MOVEMENT_KINDS[c].type === type && movementKindLadder(c) === ladder);
  if (code === undefined) throw new Error(`no ${ladder} movement kind is a "${type}"`);
  return options.undo ? { code, from: back, to: stage } : { code, from: stage, to: back };
}

/**
 * Apply a {@link BackInServiceStep} to a booking: its breakdown, status and
 * unit sets after `quantity` units take it. Throws {@link CustodyRefusal} on a
 * short stage, on units named by an untracked booking, or on a unit the booking
 * does not hold there (beyond the stage's untracked count). Never clamps.
 */
export function applyBackInService(
  booking: Pick<Booking, "ladder" | "type" | "breakdown" | "units">,
  step: BackInServiceStep,
  quantity: number,
  named: readonly number[] = [],
): Pick<Booking, "breakdown" | "status" | "units"> {
  const { code, from, to } = step;
  if (!Number.isInteger(quantity) || quantity <= 0) throw new CustodyRefusal(`"${code}" needs a positive whole quantity`);
  const breakdown = fullBookingBreakdown(booking.breakdown);
  if (breakdown[from] < quantity) {
    throw new CustodyRefusal(`"${code}" moves ${quantity} from ${from}, which holds ${breakdown[from]}`);
  }
  let units: BookingUnitSetsType | null = null;
  if (booking.units === null) {
    if (named.length > 0) throw new CustodyRefusal(`"${code}" names units, but this booking is not unit-tracked`);
  } else {
    if (!isUnitBucket(from) || !isUnitBucket(to)) throw new Error(`"${code}" moves units between ${from} and ${to}`);
    units = copyUnitSets(booking.units);
    const own = new Set(units[from]);
    const untracked = breakdown[from] - own.size;
    const elsewhere = named.find((n) => !own.has(n) && BOOKING_UNIT_BUCKETS.some((k) => booking.units![k].includes(n)));
    if (elsewhere !== undefined) throw new CustodyRefusal(`"${code}" moves unit ${elsewhere}, which this booking does not hold in ${from}`);
    if (new Set(named).size !== quantity || named.length !== quantity) {
      throw new CustodyRefusal(`"${code}" moves ${quantity} but names ${named.length} units`);
    }
    if (named.filter((n) => !own.has(n)).length > untracked) {
      throw new CustodyRefusal(`"${code}" names units this booking does not hold in ${from}`);
    }
    const leaving = new Set(named);
    units[from] = units[from].filter((n) => !leaving.has(n));
    units[to] = [...units[to], ...named].sort((a, b) => a - b);
  }
  breakdown[from] -= quantity;
  breakdown[to] += quantity;
  return { breakdown, status: deriveLadderStatus(booking.ladder, { type: booking.type, breakdown }), units };
}

// ── generated docs ───────────────────────────────────────────────────

/**
 * One ladder's steps as a markdown rung table, read off that ladder's slots of
 * `CUSTODY_TRANSITIONS` — the source for the api's `fulfillment-ladder` skill
 * (one generated block per ladder) and each custody lever's `/openapi.json`
 * description, so none restates a table by hand.
 *
 * The ladder is a parameter, never both at once: each lever's wire takes only
 * its own ladder's transition ids (`BookingAction.transition`,
 * `InboundBookingAction.transition`), and a step from the other ladder in its
 * docs would describe one it refuses. One function renders both, because the
 * table is one table (W2 C11). The arm columns carry the ladder's own
 * line-type labels (`CUSTODY_LADDERS`), so the inbound table reads Subrent /
 * Buy.
 */
export function getCustodyRulesMarkdown(ladder: BookingLadderType): string {
  const ids: readonly CustodyTransitionId[] = ladder === "outbound" ? OUTBOUND_TRANSITION_IDS : INBOUND_TRANSITION_IDS;
  const types = CUSTODY_LADDERS[ladder].line_types;
  const heading = (t: "rental" | "sale") => `${t} (${types[t].label})`;
  const armCell = (a: TransitionArm | null, slot: LadderTransition): string =>
    a === null
      ? "refused"
      : `\`${a.movement}\`` + (slot.service === null ? "" : ` \`{${slot.service.from} → ${slot.service.to}}\``);
  const lines = [
    `| transition | step | custody | ${heading("rental")} | ${heading("sale")} | section | billable | what it means |`,
    "|---|---|---|---|---|---|---|---|",
    ...ids.map((id) => {
      const { from, to } = CUSTODY_TRANSITIONS[id];
      const slot = transitionSlot(ladder, id);
      return `| \`${id}\` | ${slot.label} | ${from} → ${to} | ${armCell(slot.arms.rental, slot)} | ${
        armCell(slot.arms.sale, slot)
      } | ${slot.section} | ${slot.billable ? "yes" : "no"} | ${slot.description} |`;
    }),
  ];
  return lines.join("\n") + "\n";
}

// ── loss-undo eligibility (stock campaign P1, api-cloudrun#1218) ─────

/** One out-of-service record as a loss undo reads it, with the mark that opened it. */
export interface LossRecordView {
  record: Pick<
    OutOfService,
    "uid" | "number" | "reason" | "quantity" | "breakdown" | "status" | "canceled_at" | "query_by_sources" | "path_source_item"
  >;
  /** The record's mark movement — the movement whose id the record carries — or `null` when none exists. */
  mark: Pick<Movement, "type" | "uid_booking" | "quantity" | "custody" | "lines"> | null;
  /**
   * Units of the record billed on an invoice, or `null` when the caller cannot
   * read invoices (the warehouse role): the refusal is then the server's alone.
   */
  billed: number | null;
}

/** Why a loss undo may not consume a record. */
export type LossUndoRefusalCode =
  | "canceled"
  | "other_booking"
  | "other_row"
  | "reclassified"
  | "split_sibling"
  | "no_mark"
  | "pre_journal_model"
  | "resolved"
  | "billed"
  | "split_original"
  | "quantity_mismatch";

/**
 * Why `view`'s record may NOT be consumed by an undo of `reason` on row
 * `path_source_item` of booking `uid_booking`, or `null` when it may — the one rule behind the api's
 * `assertUndoable` and the manager's revert offer, which had drifted on billed
 * units (gap G11 (e)). Each message names the route that owns the record
 * instead, and is the api's 400 sentence verbatim.
 *
 * Checked in the api's order: a reclassified record (gap G3) and a split
 * sibling (api-cloudrun#1164) first, then a missing or wrong mark (the six
 * legacy auto-id records, #985), the pre-journal damaged model, any
 * written-off / returned-to-service progress, billed units, and a record a
 * reason edit split smaller than its mark.
 *
 * ⚠️ A PARTIAL undo of a record that passes is legal (api-cloudrun#1218): the
 * api cancels the record and re-opens the remainder with the original's
 * details and shelf, `flag_*_returned_undo` and unit-tracked bookings
 * included. A sale's loss writes no record (`sale_lost` is custody-only), so
 * this question never arises for one.
 */
export function lossUndoRefusal(
  view: LossRecordView,
  uid_booking: string,
  path_source_item: readonly string[],
  reason: CustodyLossKey,
): { code: LossUndoRefusalCode; message: string } | null {
  const { record, mark } = view;
  const label = `out-of-service record #${record.number}`;
  const at = `PUT /out-of-service-records/${record.uid}`;
  const refuse = (code: LossUndoRefusalCode, message: string) => ({ code, message });
  if (deriveOOSStatus(record) === "canceled") {
    return refuse("canceled", `Cannot undo ${label}: it is already canceled.`);
  }
  if (!record.query_by_sources.includes(`bookings:${uid_booking}`)) {
    return refuse("other_booking", `Cannot undo ${label}: it was not raised from this booking.`);
  }
  // The ROW, not just the booking (ruling 65a, D8): two rows can share one
  // booking, and undoing row B's record on row A would cancel B's loss and
  // drive A's per-row custody negative. The record states its row.
  if (record.path_source_item === null || record.path_source_item.join("/") !== path_source_item.join("/")) {
    return refuse(
      "other_row",
      record.path_source_item === null
        ? `Cannot undo ${label}: it names no row, so no row's undo can consume it; adjust the record itself (${at}).`
        : `Cannot undo ${label}: it was raised from row ${record.path_source_item.join("/")}, not this one.`,
    );
  }
  // The record's OWNER, not its mark's booking: a complete-order repoint or
  // grain carry moves the record with the custody, so the mark (immutable
  // journal history) may name the booking it was raised on (api-cloudrun#1313).
  const owner = recordOwner(record, mark);
  const mine = (owner.kind === "booking" || owner.kind === "hire") && owner.uid_booking === uid_booking;
  if (mark?.custody && mine && mark.custody.to !== record.reason) {
    return refuse(
      "reclassified",
      `Cannot decrease breakdown.${reason} via PUT /bookings — ${label} was reclassified from ` +
        `${mark.custody.to} to ${record.reason}; change it on the record (${at}).`,
    );
  }
  if (
    mark?.type === "flag" && mine && mark.custody?.from != null &&
    (OOS_FLAG_REASONS as readonly string[]).includes(mark.custody.from)
  ) {
    return refuse(
      "split_sibling",
      `Cannot decrease breakdown.${reason} via PUT /bookings — ${label} was split off another ` +
        `record when its reason changed, so it has no mark of its own to undo; adjust it on the record (${at}).`,
    );
  }
  // A mark sent from a receipt is the hire's own; on an order, an in-building mark off `ended` is a
  // `flag` and every other mark is its own type.
  const expectedType = owner.kind === "hire"
    ? `subrent_${reason}`
    : reason === "lost"
    ? "mark_lost"
    : mark?.type === "flag" && mark.custody?.from === "ended"
    ? "flag"
    : `mark_${reason}`;
  if (
    mark === null || mark.type !== expectedType || !mine ||
    mark.custody === null || mark.custody.from === null
  ) {
    return refuse(
      "no_mark",
      `Cannot decrease breakdown.${reason} via PUT /bookings — ${label} has no mark movement ` +
        `to undo; adjust the OOS record itself (${at}).`,
    );
  }
  if (reason !== "lost" && mark.lines.some((l) => l.location.to?.collection !== "locations")) {
    return refuse(
      "pre_journal_model",
      `Cannot decrease breakdown.${reason} via PUT /bookings — ${label} predates the shelf-side ` +
        `damaged model; adjust the OOS record itself (${at}).`,
    );
  }
  if (sumOOSBuckets(record.breakdown, OOS_BREAKDOWN_TERMINAL_KEYS) > 0) {
    return refuse(
      "resolved",
      `Cannot undo ${label}: it already has units written off, returned to service or returned to their supplier. ` +
        `A unit that was lost and has turned up goes back through the record (${at}).`,
    );
  }
  if (view.billed !== null && view.billed > 0) {
    return refuse(
      "billed",
      `Cannot undo ${label}: ${view.billed} unit(s) of it are billed on an invoice. ` +
        `Credit the invoice, then return the units to service through the record (${at}).`,
    );
  }
  if (record.quantity < mark.quantity) {
    return refuse(
      "split_original",
      `Cannot undo ${label}: ${mark.quantity - record.quantity} of the ${mark.quantity} unit(s) its mark ` +
        `moved were split onto another record when the reason changed. Adjust it on the record (${at}).`,
    );
  }
  // More units on the record than its mark moved is a corrupt pair, not a state
  // any writer produces; refuse rather than negate a mark that undercounts.
  if (record.quantity !== mark.quantity) {
    return refuse("quantity_mismatch", `Cannot undo ${label}: it holds ${record.quantity} but its mark moved ${mark.quantity}.`);
  }
  return null;
}

/** Where a consumable record's mark took its units from: `held` or `ended`, or `null` when unreadable. */
export function lossRecordOrigin(view: LossRecordView): "held" | "ended" | null {
  const from = view.mark?.custody?.from;
  return from === "held" || from === "ended" ? from : null;
}

/**
 * How many units each loss-mark undo may take back on one ROW of a booking — core's
 * {@link CustodyOfferContext.undoable}, read off the booking's records through
 * {@link lossUndoRefusal}, so the menu offers exactly what the api accepts.
 * Replaces the manager's `undoableFromRecords`, which restated the rule and
 * skipped billed units.
 */
export function undoableFromRecords(
  uid_booking: string,
  path_source_item: readonly string[],
  views: readonly LossRecordView[],
): Partial<Record<OutboundTransitionId, number>> {
  const out: Partial<Record<OutboundTransitionId, number>> = {};
  for (const view of views) {
    const reason = view.record.reason;
    if (!(OUT_OF_SERVICE_KEYS as readonly string[]).includes(reason)) continue;
    if (lossUndoRefusal(view, uid_booking, path_source_item, reason as CustodyLossKey) !== null) continue;
    const origin = lossRecordOrigin(view);
    if (origin === null) continue;
    const undo = undoTransitionFor(reason as CustodyLossKey, origin);
    out[undo] = (out[undo] ?? 0) + view.record.quantity;
  }
  return out;
}

// ── reclassifying a record's reason (gap G3, api-cloudrun#1164) ──────

/**
 * Who owns a record's reason, read off its mark movement (the movement whose id
 * the record shares). Lifted from `api-cloudrun/src/lib/recordReclassify.ts`.
 *
 * - `booking` — the mark carries custody on an ORDER's booking: a reason edit
 *   moves that booking's bucket. The owner is the order booking the record's
 *   sources name — the mark's own, or, once a complete-order repoint or grain
 *   carry moved the custody and the record with it, its ONE successor
 *   (api-cloudrun#1313). The mark is provenance: journal history, never
 *   rewritten.
 * - `hire` — the mark carries custody on a PURCHASE's booking (a mark sent from
 *   the receipt, or a unit received damaged): no customer's bucket is involved.
 *   Found as `booking`'s is, among the record's inbound bookings.
 * - `standalone` — POSTed on its own; its mark names no booking, so the edit is
 *   the record's alone.
 * - `legacy` — no mark, and the sources name a booking: units in a bucket no
 *   movement raised. Refused, as its undo is.
 *
 * Whichever it is, a record naming a hire ({@link recordHire}) moves that hire
 * too, in the same save.
 */
export function recordOwner(
  record: Pick<OutOfService, "query_by_sources">,
  mark: Pick<Movement, "uid_booking" | "custody"> | null,
): { kind: "booking" | "hire"; uid_booking: string } | { kind: "standalone" } | { kind: "legacy" } {
  const { outbound, inbound } = recordBookingSources(record.query_by_sources);
  if (mark === null) return outbound.length + inbound.length > 0 ? { kind: "legacy" } : { kind: "standalone" };
  if (!mark.uid_booking || !mark.custody) return { kind: "standalone" };
  if (outbound.includes(mark.uid_booking)) return { kind: "booking", uid_booking: mark.uid_booking };
  if (inbound.includes(mark.uid_booking)) return { kind: "hire", uid_booking: mark.uid_booking };
  if (outbound.length === 1) return { kind: "booking", uid_booking: outbound[0] };
  if (outbound.length === 0 && inbound.length === 1) return { kind: "hire", uid_booking: inbound[0] };
  return { kind: "standalone" };
}

/** What a reason edit writes, or why it may not. */
export type ReclassificationPlan =
  | {
    ok: true;
    /** The one `flag {old → new}`; on a booking-raised record it carries custody `{old → new}`. */
    transition: CustodyTransition;
    /** Some units are away, written off or returned to service: they stay on the original, and a sibling takes the flagged ones. */
    split: boolean;
  }
  | { ok: false; message: string };

/**
 * The reason edit `to` on a record, or why it is refused — the one rule behind
 * the api's `planReclassification` and the manager's reason dropdown, which
 * offered edits the api refused (gap G11 (b)).
 *
 * Only the units still FLAGGED take the new reason (api-cloudrun#1164): the
 * movement is a `flag` in place, so a unit already cleared, written off or away
 * stays on the original as history and the flagged ones SPLIT onto a sibling.
 * On an UNCOUNTED product the units stand `away` and the whole record is
 * relabelled, or refused once any is resolved (api-cloudrun#1205 item 3).
 *
 * `booking` is the owning booking for a `booking`-owned record and `null`
 * otherwise: a `hire`-owned record has no customer's bucket to move, so its
 * edit is the record's own flag. The record's VERSION is the api's precondition,
 * not this rule. A record naming a hire also takes the plan's `transition` id on
 * the hire's booking (`hireTransitionFor`, a `subrent_reclassify`); a unit
 * received damaged keeps its reason (rulings 80, 331), which the api refuses.
 *
 * The `flag` moves the custody of the ROW a booking-owned record was raised
 * from (ruling 65a), and names it: the record's own stored
 * `path_source_item` (D8), which a carry or a row move keeps current. Ignored
 * on a standalone record, whose flag names no booking; a booking-owned record
 * naming no row is refused.
 */
export function planReclassification(args: {
  record: Pick<OutOfService, "number" | "reason" | "status" | "quantity" | "breakdown" | "units" | "path_source_item">;
  owner: ReturnType<typeof recordOwner>["kind"];
  booking: Pick<Booking, "type" | "name" | "breakdown"> | null;
  to: OOSReasonType;
  uncounted: boolean;
}): ReclassificationPlan {
  const { record, owner, booking, to, uncounted } = args;
  const label = `out-of-service record #${record.number}`;
  const refuse = (message: string): ReclassificationPlan => ({ ok: false, message });
  if (TERMINAL_OOS_STATUSES.has(record.status)) {
    return refuse(`Cannot change the reason of ${label}: it is ${record.status}.`);
  }
  const flagReasons = OOS_FLAG_REASONS as readonly string[];
  const from = record.reason;
  if (!flagReasons.includes(from) || !flagReasons.includes(to) || from === to) {
    return refuse(`Cannot change ${label} from ${from} to ${to}.`);
  }
  if (owner === "legacy") {
    return refuse(
      `Cannot change the reason of ${label}: it has no mark movement, so the booking's bucket was never raised by one. Adjust the booking by hand.`,
    );
  }
  // Only a line that comes back carries cleaning and maintenance buckets (P2b ruling 4).
  if (owner === "booking" && (booking === null || !ownsKey(booking.type, "held"))) {
    return refuse(
      `Cannot change the reason of ${label}: a ${booking?.type ?? "missing"} booking takes no cleaning or maintenance.`,
    );
  }
  if (uncounted) {
    const resolved = sumOOSBuckets(record.breakdown, OOS_BREAKDOWN_TERMINAL_KEYS);
    if (resolved > 0) {
      return refuse(
        `Cannot change the reason of ${label}: its product is uncounted, so the record is relabelled whole, ` +
          `and ${resolved} of its units are already resolved (written off, returned to service or to their supplier). Open a new record ` +
          "for the units still away instead.",
      );
    }
  }
  const flagged = uncounted ? record.breakdown.away : record.breakdown.flagged;
  if (flagged === 0) {
    return refuse(
      `Cannot change the reason of ${label}: none of its units is flagged on a shelf, so there is ` +
        "nothing to re-describe.",
    );
  }
  if (owner === "booking" && booking !== null) {
    const held = breakdownQuantity(booking.breakdown, from as OutOfServiceKeyType);
    if (held < flagged) {
      return refuse(
        `Cannot change the reason of ${label}: ${booking.name} holds ${held} ${from}, ` +
          `not the ${flagged} this record has flagged. Reconcile the booking by hand.`,
      );
    }
  }
  if (owner === "booking" && record.path_source_item === null) {
    return refuse(
      `Cannot change the reason of ${label}: it was raised from a booking and names no row, so the edit cannot say whose custody it moves.`,
    );
  }
  const id = OUTBOUND_TRANSITION_IDS.find((t) => {
    const c = CUSTODY_TRANSITIONS[t];
    return c.from === from && c.to === to && transitionSlot("outbound", t).section === "service";
  });
  if (id === undefined) throw new Error(`no outbound reclassification from ${from} to ${to}`);
  const rule = outboundStep(id);
  return {
    ok: true,
    transition: {
      transition: rule.id,
      code: "flag",
      from: rule.from,
      to: rule.to,
      quantity: flagged,
      service: serviceFor(rule),
      units: record.units?.flagged ?? [],
      path_source_item: owner === "booking" && record.path_source_item !== null ? [...record.path_source_item] : null,
    },
    split: !uncounted && flagged < record.quantity,
  };
}

/** {@link planReclassification}'s refusal sentence, or `null` when the edit is legal. */
export function reclassifyRefusal(args: Parameters<typeof planReclassification>[0]): string | null {
  const plan = planReclassification(args);
  return plan.ok ? null : plan.message;
}

// ── undoing a rental extension (api-cloudrun#1235, gap G11 (d)) ──────

/**
 * The ladder a rental extension rebooks on. Both move the units still on the
 * leg's terms ({@link RebookLadder.carries}): an order's between outbound bookings with `rebook_out` / `rebook_in`,
 * a subrent's (one-document-model ruling 57) between inbound bookings with
 * their twins' kind codes `subrent_rebook_out` / `subrent_rebook_in` (ruling
 * 59). The rules are the same rules, so they are ONE function over this table,
 * never a copy per side; only the kind codes and the nouns differ. Since W2
 * both ladders' halves are the types `rebook_out` / `rebook_in` (ruling 222),
 * so a movement is matched by the code its id carries.
 */
export interface RebookLadder {
  /** The kind code of the movement that puts units on the new leg's booking. */
  rebookIn: "rebook_in" | "subrent_rebook_in";
  /** The kind code of the movement that takes them off the old leg's. */
  rebookOut: "rebook_out" | "subrent_rebook_out";
  /**
   * The stages whose units an extension moves, each unit keeping its own: what
   * is still on the leg's terms. An order's is what the customer holds. A
   * hire's is also every unit out of service and not yet settled (ruling 343:
   * losing a unit does not change the hire's terms).
   */
  carries: readonly CustodyStage[];
  /** Nouns for the messages. */
  words: {
    /** The initiator: "order" or "purchase". */
    document: string;
    /** Who holds the custody document's row quantity: "the warehouse" or "the receipt". */
    custodian: string;
    /** The custody document, as the fix names it. */
    custodyDocument: string;
    /** The held bucket as a predicate: "out" or "held". */
    held: string;
    /** What moving the units means, past tense: "checked in, marked or re-ordered". */
    moved: string;
  };
}

/** An order's extension: `rebook_out` / `rebook_in`. */
export const OUTBOUND_REBOOK: RebookLadder = {
  rebookIn: "rebook_in",
  rebookOut: "rebook_out",
  carries: ["held"],
  words: {
    document: "order",
    custodian: "the warehouse",
    custodyDocument: "the fulfillment",
    held: "out",
    moved: "checked in, marked or re-ordered",
  },
};

/** A subrent's extension (ruling 57): `subrent_rebook_out` / `subrent_rebook_in`. */
export const INBOUND_REBOOK: RebookLadder = {
  rebookIn: "subrent_rebook_in",
  rebookOut: "subrent_rebook_out",
  carries: ["lost", "damaged", "cleaning", "maintenance", "held"],
  words: {
    document: "purchase",
    custodian: "the receipt",
    custodyDocument: "the receipt",
    held: "held",
    moved: "sent back, settled or re-ordered",
  },
};

/**
 * A booking as the extension rules read it, on either ladder: its breakdown and
 * unit sets by key, on either ladder.
 */
export interface RebookBooking {
  uid: string;
  name: string;
  /** Every key a breakdown carries is summed; the stages an extension carries are read by name. */
  breakdown: Readonly<Partial<Record<CustodyStage, number>>>;
  quantity_ordered?: number | null;
  units: Readonly<Partial<Record<CustodyStage, readonly number[]>>> | null;
}

/** Units of a booking an extension on `ladder` may move. */
const carriedUnits = (ladder: RebookLadder, b: RebookBooking): number =>
  ladder.carries.reduce((n, stage) => n + (b.breakdown[stage] ?? 0), 0);

/** The numbers of those units, on a unit-tracked booking. */
const carriedNumbers = (ladder: RebookLadder, b: RebookBooking): number[] =>
  ladder.carries.flatMap((stage) => [...(b.units?.[stage] ?? [])]);

/** One stage's share of an extension: one rebook pair, `{stage → null}` and `{null → stage}`. */
export interface ExtensionShare {
  stage: CustodyStage;
  quantity: number;
  /** The units it names, ascending; `[]` on a bulk booking. */
  units: number[];
}

/**
 * **Which stage each extended unit is at, and stays at** (rulings 343, 348): one
 * share per stage the LINE holds units at, in the order the ladder carries
 * them. A line extends whole, so nothing is chosen: the shares are its own
 * custody, never its booking's, which another line may share.
 *
 * A named unit is at the stage whose set holds it; a number in none of them is
 * an unrecorded `held` one (a conversion residue). The caller has already
 * refused what cannot move ({@link rebookProblems}).
 */
export function extensionSplit(
  ladder: RebookLadder,
  line: Pick<RebookLine, "carried" | "units">,
  booking: Pick<RebookBooking, "units">,
): ExtensionShare[] {
  const { units } = line;
  const stageOf = (n: number): CustodyStage => ladder.carries.find((s) => booking.units?.[s]?.includes(n)) ?? "held";
  return ladder.carries.flatMap((stage) => {
    const own = units === undefined ? [] : units.filter((n) => stageOf(n) === stage).sort((a, b) => a - b);
    const quantity = units === undefined ? line.carried[stage] ?? 0 : own.length;
    return quantity <= 0 ? [] : [{ stage, quantity, units: own }];
  });
}

/** Σ every key of a breakdown, whichever ladder's it is. */
const breakdownTotal = (b: object): number => {
  let n = 0;
  for (const v of Object.values(b)) n += v as number;
  return n;
};

/** What an extension undo returns, or why it may not. */
export type ExtensionUndoPlan =
  | {
    ok: true;
    /** Leg A, the pair the units go back to. */
    pairFrom: string;
    /** The units out on leg B, all of which return to A. */
    units: number;
  }
  | { ok: false; message: string };

/**
 * Whether leg `pairUid` is an extension leg that can still be undone — the one
 * rule behind the api route's journal check, its in-transaction
 * `assertUntouched`, and the manager's offer (which skipped the unit and leg-A
 * checks, gap G11 (d)). No stored marker says a leg came from an extension; the
 * journal does.
 *
 * Refused unless:
 * - the leg holds bookings, and every movement on them is the `rebook_in` that
 *   put their units there (a check-in, mark or prep since refuses);
 * - every booking on the leg holds nothing but the `held` the order still asks
 *   for (`quantity_ordered`), exactly the quantity its `rebook_in`s brought,
 *   and on a serialized booking exactly the units they named;
 * - the `rebook_in`s name bookings on ONE other leg, A, which the order still
 *   carries.
 *
 * A live invoice billing leg B is the api's refusal alone: it needs invoices.
 * The api must evaluate this on bookings read INSIDE its transaction.
 */
export function extensionUndoRefusal(args: {
  pairUid: string;
  /** Every destination pair uid the order (or purchase) carries now. */
  orderPairUids: readonly string[];
  /** The document's bookings; those on leg B are picked by their id's leg segment. */
  bookings: readonly RebookBooking[];
  /** Every movement on leg B's bookings. */
  movements: readonly Pick<Movement, "uid" | "type" | "uid_booking" | "sources" | "quantity" | "units">[];
  /** The ladder; absent is an order's ({@link OUTBOUND_REBOOK}). */
  ladder?: RebookLadder;
}): ExtensionUndoPlan {
  const ladder = args.ladder ?? OUTBOUND_REBOOK;
  const w = ladder.words;
  const refuse = (message: string): ExtensionUndoPlan => ({ ok: false, message });
  const onLeg = args.bookings.filter((b) => parseBookingId(b.uid)?.destUid === args.pairUid);
  if (onLeg.length === 0) return refuse("This leg holds no units an extension moved");
  const ids = new Set(onLeg.map((b) => b.uid));
  const moves = args.movements.filter((m) => m.uid_booking != null && ids.has(m.uid_booking));
  const isRebookIn = (m: { uid: string }): boolean => movementKindCodeOf(m.uid) === ladder.rebookIn;
  const rebooksIn = moves.filter(isRebookIn);
  if (rebooksIn.length === 0) return refuse("This leg was not made by an extension, so there is nothing to undo");
  const later = moves.find((m) => !isRebookIn(m));
  if (later !== undefined) {
    // Named by its kind code, the operator's word for it: `subrent_out` and
    // `return_to_supplier` are both a `rented_out`.
    const what = movementKindCodeOf(later.uid) ?? later.type;
    return refuse(`This leg has had a ${what.replaceAll("_", " ")} since the extension, so it cannot be undone`);
  }
  const legs = new Set(
    rebooksIn.flatMap((m) =>
      m.sources.filter((s) => s.collection === "bookings").map((s) => parseBookingId(s.uid)?.destUid ?? "")
    ),
  );
  const [pairFrom] = legs;
  if (legs.size !== 1 || !pairFrom || pairFrom === args.pairUid) {
    return refuse("This leg's units came from more than one leg, so it cannot be undone in one step");
  }
  if (!args.orderPairUids.includes(pairFrom)) {
    return refuse(`The leg this one was extended from is no longer on the ${w.document}`);
  }

  let units = 0;
  for (const b of onLeg) {
    const out = carriedUnits(ladder, b);
    const brought = rebooksIn.filter((m) => m.uid_booking === b.uid);
    if (brought.length === 0) {
      if (breakdownTotal(b.breakdown) === 0) continue;
      return refuse(`${b.name}: this leg's booking was changed after the extension, so it cannot be undone`);
    }
    if (breakdownTotal(b.breakdown) !== out || b.quantity_ordered !== out) {
      return refuse(
        `${b.name}: units on this leg have moved since the extension (${w.moved}), so it cannot be undone`,
      );
    }
    const quantity = brought.reduce((n, m) => n + m.quantity, 0);
    if (quantity !== out) return refuse(`${b.name}: the undo returns ${quantity} of the ${out} ${w.held} on this leg`);
    if (b.units != null) {
      const named = new Set(brought.flatMap((m) => m.units.map((u) => u.number)));
      const held = carriedNumbers(ladder, b);
      if (held.length !== out || held.some((n) => !named.has(n)) || named.size !== out) {
        return refuse(`${b.name}: this leg's units changed since the extension, so it cannot be undone`);
      }
    }
    units += out;
  }
  if (units === 0) return refuse("This leg holds no units an extension moved");
  return { ok: true, pairFrom, units };
}

// ── custody moving between bookings (stock campaign decisions 1 and 11) ──

/** One booking in a custody transfer: its breakdown (and unit sets) before and after the write. */
export interface CustodyTransferMember {
  uid: string;
  /** The booking's line type: which arm a cross-product transfer's halves take. */
  type: BookingTypeType;
  /** `null` for a booking the write creates. */
  before: BookingBreakdown | null;
  /** `null` for a booking the write deletes. */
  after: BookingBreakdown | null;
  /** Unit sets before and after, on a unit-tracked booking; absent or `null` on a bulk one. */
  unitsBefore?: BookingUnitSetsType | null;
  unitsAfter?: BookingUnitSetsType | null;
}

/** One movement half a transfer journals. */
export interface CustodyTransferHalf {
  /**
   * The kind code the writer builds the half's id from; its type is
   * `MOVEMENT_KINDS[code].type` (an `unprep` half is an `unstage`).
   */
  code: MovementKindCode;
  uid_booking: string;
  quantity: number;
  custody: { from: CustodyStage | null; to: CustodyStage | null };
  /** The booking on the other side, named in the movement's `sources[]`. */
  counterpart: string;
  /** The units it names, ascending; `[]` on a bulk booking. */
  units: number[];
}

/** One bucket's worth of a transfer: its halves, outs before ins, in apply order. */
export interface CustodyTransferStep {
  bucket: CustodyStage;
  halves: CustodyTransferHalf[];
}

/** What a transfer journals, or why it may not happen. */
export type CustodyTransferPlan = { ok: true; steps: CustodyTransferStep[] } | { ok: false; message: string };

/**
 * The movements that journal custody moving BETWEEN bookings — the one planner
 * behind the complete-order grain carry (api-cloudrun#1204), the rental
 * extension's rebook pair (decision 11), a receipt substitution's received
 * units (ruling 337) and a complete-order repoint. The caller decides each member's
 * `after`; this says whether that is a legal transfer and what records it.
 *
 * **Same product** (carry, extension, repoint): per custody-history bucket, a
 * lineless `rebook_out` `{bucket → null}` on every booking that gives units and
 * a `rebook_in` `{null → bucket}` on every one that takes them, outs before
 * ins. A `rebook_in` names the LARGEST giver as its counterpart (the legacy
 * booking, in every measured carry) and a `rebook_out` the FIRST taker, so a
 * caller minting ids from these reproduces the grain carry's byte for byte. On
 * unit-tracked members each half names the units that left or joined the
 * bucket, and the two sides must name the same ones.
 *
 * An inbound transfer takes the inbound pair (`subrent_rebook_out` / `_in`).
 *
 * **Different products** (a receipt substitution): only `staged` may move, as the
 * ladder's own `staged_to_committed` on each giver and `committed_to_staged` on
 * each taker: an `unprep` and a `prep` on an order, a receipt undone and a
 * receipt on a purchase (ruling 337; a Buy's cost moves with it, X's relieved
 * basis onto Y).  Refused when any custody past `staged`
 * would move, or when a member is unit-tracked (its units cannot be renamed
 * onto another product). A sale has no rewind path here: the operator adds a
 * line. ⚠️ An ORDER substitution no longer moves custody here: X's prepped
 * units are released in place and Y reserves fresh (shelf-free-count S3), so
 * the outbound cross-product arm has no caller in the api.
 *
 * Refused in both modes when a custody bucket does not net to zero across the
 * members: a transfer moves custody, it never creates or destroys it. The plan
 * keys (`quoted`, `committed`) are the order's and are not compared, except
 * that a cross-product `unprep`/`prep` lands in them.
 */
export function planCustodyTransfer(args: {
  ladder: BookingLadderType;
  members: readonly CustodyTransferMember[];
  sameProduct: boolean;
}): CustodyTransferPlan {
  const refuse = (message: string): CustodyTransferPlan => ({ ok: false, message });
  const { ladder, members, sameProduct } = args;
  const word = CUSTODY_LADDERS[ladder].stages.staged.label.toLowerCase();
  const rebook = { outbound: OUTBOUND_REBOOK, inbound: INBOUND_REBOOK }[ladder];
  const armOf = (id: "staged_to_committed" | "committed_to_staged", m: CustodyTransferMember): MovementKindCode => {
    const arm = transitionSlot(ladder, id).arms[m.type];
    if (arm === null) throw new Error(`${ladder} ${id} has no ${m.type} arm`);
    return arm.movement;
  };
  const tracked = members.filter((m) => m.unitsBefore != null || m.unitsAfter != null);
  if (tracked.length > 0 && tracked.length !== members.length) {
    return refuse("Custody cannot move between a booking that tracks units and one that does not");
  }
  const steps: CustodyTransferStep[] = [];
  for (const bucket of CUSTODY_HISTORY_KEYS) {
    const deltas = members
      .map((m) => ({
        m,
        delta: (m.after ? fullBookingBreakdown(m.after)[bucket] : 0) - (m.before ? fullBookingBreakdown(m.before)[bucket] : 0),
      }))
      .filter((d) => d.delta !== 0);
    if (deltas.length === 0) continue;
    const net = deltas.reduce((n, d) => n + d.delta, 0);
    if (net !== 0) {
      return refuse(`The ${bucket} units on these bookings change by ${net} in total: a transfer cannot create or remove custody`);
    }
    if (!sameProduct) {
      if (bucket !== "staged") {
        return refuse(
          `${deltas[0].m.uid}: ${bucket} units cannot move to another product. Only ${word} units move with a substitution; ` +
            "add a line for the rest.",
        );
      }
      if (tracked.length > 0) {
        return refuse(
          `${tracked[0].uid}: its units are tracked by number, so ${word} units cannot move to another product. ` +
            "Undo that step, and take it with the substitute's units.",
        );
      }
    }
    const givers = deltas.filter((d) => d.delta < 0);
    const takers = deltas.filter((d) => d.delta > 0);
    const moved = (m: CustodyTransferMember, sign: 1 | -1): number[] => {
      if (m.unitsBefore == null && m.unitsAfter == null) return [];
      const key = bucket as BookingUnitBucketType;
      const before = new Set(m.unitsBefore?.[key] ?? []);
      const after = new Set(m.unitsAfter?.[key] ?? []);
      const [from, to] = sign < 0 ? [before, after] : [after, before];
      return [...from].filter((n) => !to.has(n)).sort((a, b) => a - b);
    };
    if (tracked.length > 0) {
      const out = givers.flatMap((g) => moved(g.m, -1)).sort((a, b) => a - b);
      const inn = takers.flatMap((t) => moved(t.m, 1)).sort((a, b) => a - b);
      if (JSON.stringify(out) !== JSON.stringify(inn) || out.length !== -givers.reduce((n, g) => n + g.delta, 0)) {
        return refuse(`The ${bucket} units leaving and joining these bookings are not the same units`);
      }
    }
    const main = [...givers].sort((a, b) => a.delta - b.delta)[0].m;
    const halves: CustodyTransferHalf[] = [];
    for (const g of givers) {
      halves.push(
        sameProduct
          ? { code: rebook.rebookOut, uid_booking: g.m.uid, quantity: -g.delta, custody: { from: bucket, to: null }, counterpart: takers[0].m.uid, units: moved(g.m, -1) }
          : { code: armOf("staged_to_committed", g.m), uid_booking: g.m.uid, quantity: -g.delta, custody: { from: "staged", to: "committed" }, counterpart: takers[0].m.uid, units: [] },
      );
    }
    for (const t of takers) {
      halves.push(
        sameProduct
          ? { code: rebook.rebookIn, uid_booking: t.m.uid, quantity: t.delta, custody: { from: null, to: bucket }, counterpart: main.uid, units: moved(t.m, 1) }
          : { code: armOf("committed_to_staged", t.m), uid_booking: t.m.uid, quantity: t.delta, custody: { from: "committed", to: "staged" }, counterpart: main.uid, units: [] },
      );
    }
    steps.push({ bucket, halves });
  }
  return { ok: true, steps };
}

/**
 * How many of X's units a substitution may carry onto another product, or why
 * it may carry none — the picker's offer, from the same rule
 * {@link planCustodyTransfer} enforces (decision 1; ruling 337 for a receipt).
 */
export function substitutionCapacity(
  ladder: BookingLadderType,
  x: Pick<Booking, "uid" | "breakdown"> & Partial<Pick<Booking, "units">>,
): { staged: number; refusal: string | null } {
  const b = fullBookingBreakdown(x.breakdown);
  const past = sumBreakdownKeys(b, CUSTODY_HISTORY_KEYS.filter((k) => k !== "staged"));
  if (past > 0) {
    return {
      staged: 0,
      refusal: `${past} unit(s) are already past ${CUSTODY_LADDERS[ladder].stages.staged.label}, so this line cannot be ` +
        "substituted. Add a line for the replacement instead.",
    };
  }
  if (x.units != null && b.staged > 0) {
    return { staged: 0, refusal: "Its units are tracked by number: undo that step, then take it with the substitute's units." };
  }
  return { staged: b.staged, refusal: null };
}

// ── Rental extension: per-line rebook checks (core#130 row 12) ──────

/** One requested extension line, with the facts its checks read. */
export interface RebookLine {
  /** The order row's `path` — its identity. */
  path: readonly string[];
  /** The order row's name, for the message. */
  name: string;
  uidProduct: string;
  /** Units the request extends from this row. */
  quantity: number;
  /** The units it names — present exactly when the request named some. */
  units?: readonly number[];
  /**
   * The units this ROW holds per custody stage (`custodyNetBySourceItem`). An
   * extension takes every one the ladder carries (ruling 348).
   */
  carried: Readonly<Partial<Record<CustodyStage, number>>>;
  /** The ORDER row's quantity. */
  orderQuantity: number;
  /**
   * The FULFILLMENT row's quantity at this path, or `null` when the warehouse
   * has no line there. The two must agree before a row may extend.
   */
  pickedQuantity: number | null;
  /** The product is `serialized`: the request names WHICH units stay out. */
  serialized: boolean;
  /** The booking id on the source leg A, or `null` when the row books nothing. */
  from: string | null;
  /** The booking id on the target leg B. */
  to: string | null;
}

/** Why one extension (or undo) line may not rebook. */
export type RebookProblemCode =
  /** The fulfillment row's quantity disagrees with the order row's. */
  | "picker_mismatch"
  /** A serialized row named no units. */
  | "units_required"
  /** A non-serialized row named units. */
  | "units_forbidden"
  /** A unit is named on two rows of one booking. */
  | "unit_named_twice"
  /** The product has no unit roster yet. */
  | "not_numbered"
  /** More extended than are out on the booking. */
  | "exceeds_out"
  /** An EXTEND of part of a line: a line extends whole (ruling 348). */
  | "partial_line"
  /** An EXTEND whose target leg already holds this booking. */
  | "target_exists"
  /** A named unit is neither out on the booking nor one of the roster's unrecorded units. */
  | "unit_not_out"
  /** More unrecorded units named than the booking's out leaves untracked. */
  | "too_many_unrecorded"
  /** A serialized row named a different count of units than its quantity. */
  | "unit_count"
  /** UNDO: the leg's booking has moved since the extension. */
  | "booking_moved"
  /** UNDO: returns fewer than the leg holds out. */
  | "undo_partial"
  /** UNDO: the leg's named units changed since the extension. */
  | "undo_units_changed";

/** One {@link rebookProblems} finding. */
export interface RebookProblem {
  code: RebookProblemCode;
  message: string;
  path?: readonly string[];
  uid_booking?: string;
  units?: number[];
}

/**
 * **Every reason an extension's lines may not rebook** — the api's in-transaction
 * checks (`stageRebook`) and the manager's form validation, as ONE list
 * (core#130 row 12). The manager skipped the picker check: on a row the order
 * books 10 of and the fulfillment holds 8, it offered the extension and the api
 * 400'd. The api is right — extending a row the warehouse disagrees with
 * rebooks units nobody knows the location of.
 *
 * Checked, per line then per booking grain (one product may sit at one grain
 * on several rows, so quantities and units are FOLDED before the booking
 * checks):
 *
 * 1. the fulfillment row holds what the order row does;
 * 2. a serialized row names its units, a counted row names none, and a pick
 *    names each unit once per booking and exactly `quantity` of them;
 * 3. a line extends every unit it holds (ruling 348: a destination's extension
 *    is every line under it), no more than the booking carries extends ({@link RebookLadder.carries}), and an `extend` never lands on a
 *    leg that already holds the booking;
 * 4. a named unit is out on the booking — or, up to the booking's untracked
 *    count, one of the roster's `unattributed_out` units (owner, 2026-10-07);
 * 5. an `undo` returns the leg exactly as the extension left it (every unit
 *    out, nothing checked in or re-ordered, the same units).
 *
 * A line whose `from` booking does not exist is skipped, as the api skips it:
 * a row booking nothing moves no custody.
 *
 * @param args.bookings - The stored bookings, by id — read inside the api's transaction
 * @param args.unattributed - The roster's `unattributed_out` units for a product,
 *   or `null` when the product has no roster (not numbered yet)
 */
export function rebookProblems(args: {
  kind: "extend" | "undo";
  lines: readonly RebookLine[];
  bookings: ReadonlyMap<string, RebookBooking>;
  unattributed: (uidProduct: string) => readonly number[] | null;
  /** The ladder; absent is an order's ({@link OUTBOUND_REBOOK}). */
  ladder?: RebookLadder;
}): RebookProblem[] {
  const ladder = args.ladder ?? OUTBOUND_REBOOK;
  const w = ladder.words;
  const problems: RebookProblem[] = [];
  const grains = new Map<string, { line: RebookLine; quantity: number; units: number[] | null }>();
  for (const line of args.lines) {
    const path = line.path;
    if (line.pickedQuantity !== null && line.pickedQuantity !== line.orderQuantity) {
      problems.push({
        code: "picker_mismatch",
        path,
        message: `${line.name}: ${w.custodian} holds ${line.pickedQuantity} on this row against the ${w.document}'s ` +
          `${line.orderQuantity} — align ${w.custodyDocument} before extending it`,
      });
    }
    if (line.serialized && line.units === undefined) {
      const stay = ladder.words.held === "out" ? "stay out" : "stay with CFS";
      problems.push({ code: "units_required", path, message: `${line.name}: its units are tracked by number — name the units that ${stay}` });
    }
    if (!line.serialized && line.units !== undefined) {
      problems.push({ code: "units_forbidden", path, message: `${line.name}: its units are not tracked by number, so name none` });
    }
    if (line.serialized && line.units !== undefined && line.units.length !== line.quantity) {
      const q = line.quantity;
      problems.push({
        code: "unit_count",
        path,
        message: `${line.name}: name ${q} unit${q === 1 ? "" : "s"}, ${line.units.length} named`,
      });
    }
    if (line.from === null || !args.bookings.has(line.from)) continue;
    const onLine = ladder.carries.reduce((n, stage) => n + (line.carried[stage] ?? 0), 0);
    if (args.kind === "extend" && line.quantity !== onLine && line.quantity <= carriedUnits(ladder, args.bookings.get(line.from)!)) {
      problems.push({
        code: "partial_line",
        path,
        message: `${line.name}: an extension takes all ${onLine} ${w.held} on this line, not ${line.quantity}`,
      });
    }
    const prior = grains.get(line.from);
    const units = line.units === undefined ? null : [...(prior?.units ?? []), ...line.units];
    if (units !== null && new Set(units).size !== units.length) {
      problems.push({ code: "unit_named_twice", path, message: `${line.name}: a unit is named on two rows of the same booking` });
    }
    grains.set(line.from, {
      line,
      quantity: (prior?.quantity ?? 0) + line.quantity,
      units: units === null ? null : [...new Set(units)].sort((a, b) => a - b),
    });
  }

  for (const [from, grain] of grains) {
    const a = args.bookings.get(from)!;
    const out = carriedUnits(ladder, a);
    if (args.kind === "undo") {
      if (breakdownTotal(a.breakdown) !== out || a.quantity_ordered !== out) {
        problems.push({
          code: "booking_moved",
          uid_booking: a.uid,
          message: `${a.name}: units on this leg have moved since the extension (${w.moved}), ` +
            "so it cannot be undone",
        });
      } else if (grain.quantity !== out) {
        problems.push({ code: "undo_partial", uid_booking: a.uid, message: `${a.name}: the undo returns ${grain.quantity} of the ${out} ${w.held} on this leg` });
      } else {
        const named = carriedNumbers(ladder, a);
        if (grain.units !== null && (named.length !== out || named.some((n) => !grain.units!.includes(n)))) {
          problems.push({ code: "undo_units_changed", uid_booking: a.uid, message: `${a.name}: this leg's units changed since the extension, so it cannot be undone` });
        }
      }
    }
    if (grain.quantity > out) {
      problems.push({ code: "exceeds_out", uid_booking: a.uid, message: `${a.name}: extends ${grain.quantity}, but ${out} are ${w.held} on this leg` });
    }
    if (args.kind === "extend" && grain.line.to !== null && args.bookings.has(grain.line.to)) {
      problems.push({ code: "target_exists", uid_booking: grain.line.to, message: `${a.name}: the new leg already holds this booking` });
    }
    if (grain.units === null) continue;
    const pool = args.unattributed(grain.line.uidProduct);
    if (pool === null) {
      problems.push({
        code: "not_numbered",
        uid_booking: a.uid,
        message: `${a.name}: its units are not numbered yet — finish its conversion before extending it`,
      });
      continue;
    }
    const aOut = carriedNumbers(ladder, a);
    const unrecorded = new Set(pool);
    const notOwn = grain.units.filter((n) => !aOut.includes(n));
    const notOut = notOwn.filter((n) => !unrecorded.has(n));
    if (notOut.length > 0) {
      problems.push({ code: "unit_not_out", uid_booking: a.uid, units: notOut, message: `${a.name}: unit ${notOut.join(", ")} is not ${w.held} on this leg` });
    }
    // Only the units drawn from the pool spend the untracked allowance: a unit
    // in neither set is already `unit_not_out`, and counting it here too made
    // one bad number read as two problems (core#135).
    const drawn = notOwn.filter((n) => unrecorded.has(n));
    // Untracked = the bucket's count less its named units (a conversion residue).
    const untracked = Math.max(0, out - aOut.length);
    if (drawn.length > untracked) {
      problems.push({
        code: "too_many_unrecorded",
        uid_booking: a.uid,
        units: drawn,
        message: `${a.name}: names ${drawn.length} unrecorded unit(s), but only ${untracked} of this leg's out are unrecorded`,
      });
    }
  }
  return problems;
}
