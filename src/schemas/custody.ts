/**
 * The outbound custody wire and the ownership rule: what an operator sends to
 * move an order's booking, and which stages CFS still owns.
 *
 * The rules themselves are `CUSTODY_TRANSITIONS` (`schemas/custody-transitions.ts`),
 * one table for both ladders keyed by stage transition (ruling 221, W2 C11). It
 * replaced a per-ladder rule table here, which in turn replaced three drifted
 * copies (the manager's menus, the alternates vocabulary in the since-deleted
 * `fulfillment-stage` module, and the api's `deriveCustodyTransitions`): the
 * manager had offered `committed → lost` and the api accepted it with no
 * movement and no record. This module reads that table for the wire refines,
 * the movement-id slot and the loss-undo ordering.
 *
 * ## What a transition does NOT restate
 *
 * Places, cost, booking, custody mode and service mode belong to
 * {@link MOVEMENT_CONTRACTS}, and an arm names only its movement TYPE. What the
 * contracts lack, and what the transition table adds, is the binding between a
 * type and the custody pair it carries. `tests/custody-transitions.test.ts`
 * cross-checks every slot against the contracts and the ladder's place kinds.
 *
 * ## Kept apart from the propagation catalog, on purpose
 *
 * `@cfs/core/schemas/propagation` says which DATA flows between collections;
 * this says which STATE CHANGE is legal and which EVENT records it. The two
 * share conventions (typed ids, `enforced_by`, one exported table) and nothing
 * else.
 *
 * ## Sales (stock campaign decision 5)
 *
 * A sale's `held` is the customer's (`ownsKey`), so its sale arms split two ways:
 *
 * - `held → lost` / `held → damaged` and their undos write `sale_lost` /
 *   `sale_damaged` (and `_undo`): CUSTODY-ONLY movements with no place and no
 *   cost, so the journal replays. They wrote nothing until P1 (gap G6).
 * - the rewinds `held_to_staged` / `ended_to_held` write `sale_undo` /
 *   `sale_return_undo`: TYPED REVERSALS that move ownership and carry the exact
 *   basis back (api-cloudrun#1054).
 *
 * A sale never takes a shelf loss or flag, nor `cleaning`/`maintenance` (P2b
 * ruling 4).
 *
 * @module
 */
import { z } from "zod";
import { BookingId, FirestoreId, ItemUid, OutOfServiceId } from "./_uid.ts";
import { chicagoInstant } from "./_datetime.ts";
import { UnitSet } from "./unit.ts";
import { rowOffBookingIssue } from "../utils/booking-id.ts";
import {
  CUSTODY_STAGES,
  type CustodyStage,
  OUT_OF_SERVICE_KEYS,
  type OutOfServiceKeyType,
} from "./_breakdown.ts";
import {
  allocationUnitsIssue,
  duplicateAllocation,
  MovementAllocationInput,
  type MovementAllocationInputType,
  type MovementTypeType,
} from "./transaction.ts";
import {
  CUSTODY_TRANSITIONS,
  INBOUND_TRANSITION_IDS,
  type InboundTransitionId,
  isLadderTransitionId,
  OUTBOUND_TRANSITION_IDS,
  type OutboundTransitionId,
  transitionSlot,
  type TransitionWireExtra,
} from "./custody-transitions.ts";
import type { OOSFlagReasonType } from "./common.ts";
import { HireShares, hireSharesIssue, type HireShareType } from "./hire.ts";
import type { BookingTypeType } from "./_booking-types.ts";
import { isCollectionLineType } from "./order.ts";

// ── Ownership ────────────────────────────────────────────────────────

/**
 * The stages a booking's units reach only by LEAVING the building with the
 * customer: `held`, its way back (`transit_to_owner`), and every out-of-service
 * stage a unit can only reach from `held` or from a return of it. Whether CFS
 * still owns units there depends on whether the line comes back. Equal to
 * `stageOwned("outbound", …)`'s non-owned cells (`tests/custody-stage-table.test.ts`).
 */
const LEFT_WITH_THE_CUSTOMER: ReadonlySet<CustodyStage> = new Set([
  "held", "transit_to_owner", "lost", "damaged", "cleaning", "maintenance", "lost_unrecovered", "damaged_settled",
]);

/**
 * Whether CFS still OWNS a booking's units in `key` — **the one author of "a
 * sale's `out` is no longer CFS's"** (stock campaign, P1).
 *
 * | booking type | owns |
 * |---|---|
 * | a line that comes back (`rental`, {@link isCollectionLineType}) | every key |
 * | anything else (`sale`, `service`, `surcharge`) | the plan keys, `transit_to_holder`, `staged` and `ended` — never `held`, `transit_to_owner` or an out-of-service key |
 *
 * A sale's units leave CFS ownership at the check-out (the `sale` movement
 * draws cost) and re-enter it only on a `sale_return`, so the units a sale
 * holds in `held`, or in `lost`/`damaged` after leaving, are the customer's.
 *
 * Everything that asks "is this `held` unit in flight?", "does this booking still
 * hold units?", "is it closed?" reads this predicate rather than testing
 * `type === "rental"` or `type === "sale"`: about twenty hand-written copies
 * of that test had drifted (the since-deleted `deriveCustodyStatus` read a fully-out sale
 * as `active` while `isBookingClosed` read it closed).
 *
 * ⚠️ **`service` and `surcharge` read like a sale, and that settles a split.**
 * `heldByBooking` used to keep their `held` units counted while `isBookingClosed` and
 * `liveCustody` read it terminal. Neither type carries an inventory ledger, so
 * no availability answer moves; the rule just stops having two answers.
 */
export function ownsKey(bookingType: string, key: CustodyStage): boolean {
  return isCollectionLineType(bookingType) || !LEFT_WITH_THE_CUSTOMER.has(key);
}

/**
 * {@link ownsKey}, tabulated per booking type in breakdown order — for a reader
 * that wants the key list rather than the predicate. Derived, so it cannot
 * drift from the predicate.
 */
export const OWNED_KEYS_BY_TYPE: Readonly<Record<BookingTypeType, readonly CustodyStage[]>> = {
  sale: CUSTODY_STAGES.filter((k) => ownsKey("sale", k)),
  rental: CUSTODY_STAGES.filter((k) => ownsKey("rental", k)),
};

/**
 * The movement-id slot an action occupies in one save, or `null` when it writes
 * no movement for that booking type.
 *
 * A movement's id is `{session}|{type}|{booking}`, so two actions of one type
 * against one booking in one save collide. The exception is a `flag` into or
 * out of `cleaning`/`maintenance`, whose id is its reason's own (the api's
 * `transitionMovementId`), so `ended_to_cleaning` and `ended_to_damaged` in one
 * save are two slots. Read off the arm's `slot_key` (`CUSTODY_TRANSITIONS`),
 * which `tests/custody-transitions.test.ts` pins to {@link FLAG_SLOT_REASONS}.
 */
export function custodyMovementSlot(transition: OutboundTransitionId, bookingType: "rental" | "sale"): string | null {
  return transitionSlot("outbound", transition).arms[bookingType]?.slot_key ?? null;
}

/**
 * The reasons whose `flag` takes its own movement id — see
 * {@link custodyMovementSlot}. Exported so the api's movement-id minting reads
 * the same list (it restated it as `FLAG_ID_REASONS`).
 */
export const FLAG_SLOT_REASONS = ["cleaning", "maintenance"] as const;

/**
 * The flag reasons in the order an exchange's checkout takes units back off
 * `held` (the api's swap rider). `damaged` first: it is the billable state, so
 * under-recording it is the costly miss. Every flag reason, once — pinned
 * against `OOS_FLAG_REASONS` at compile time.
 */
export const TAKE_BACK_ORDER = ["damaged", "cleaning", "maintenance"] as const;
type _TakeBackCoversFlags = [OOSFlagReasonType] extends [typeof TAKE_BACK_ORDER[number]]
  ? ([typeof TAKE_BACK_ORDER[number]] extends [OOSFlagReasonType] ? true : never)
  : never;
const _takeBackParity: _TakeBackCoversFlags = true;
void _takeBackParity;

/**
 * The out-of-service reason a MARK movement puts units into — `mark_lost` →
 * `lost`, `mark_cleaning` → `cleaning`, … — or `null` for any other type.
 *
 * Read off the outbound slots of `CUSTODY_TRANSITIONS`: the forward step off
 * `held` whose rental arm writes `type`. A script that hand-mapped only
 * `mark_damaged`/`mark_lost` attributed every cleaning and maintenance mark to
 * nothing (api-cloudrun `_ledgerReplayRebuild.ts`, gap G15). A `flag` carries
 * its reason on the service axis, not here.
 */
export function markReasonOf(type: MovementTypeType): OutOfServiceKeyType | null {
  const id = OUTBOUND_TRANSITION_IDS.find((t) => {
    const { from, to } = CUSTODY_TRANSITIONS[t];
    const slot = transitionSlot("outbound", t);
    return slot.direction === "forward" && from === "held" && OUT_OF_SERVICE_FROM.has(to) &&
      slot.arms.rental?.movement === type;
  });
  return id === undefined ? null : CUSTODY_TRANSITIONS[id].to as OutOfServiceKeyType;
}

/**
 * Whether a movement of `type` carrying `custody` is a step that happens
 * entirely on the CUSTOMER's side: some outbound step whose `{from, to}` it
 * carries has an arm writing `type`, and every booking type writing it owns
 * NEITHER end (`ownsKey`). Today that is a sale's `sale_lost` / `sale_damaged`
 * and their undos. A type a rental writes too (`mark_unrecovered`) is not one:
 * the rental's unit is still CFS's, and the movement cannot say which it is.
 *
 * Keyed on the property, not on type names, so a new custody-only step past
 * the ownership boundary is covered without an edit. The roster fold reads it:
 * such a step names units that are no longer on any roster, and changes none.
 */
export function isCustomerCustodyStep(
  type: MovementTypeType,
  custody: { from: string | null; to: string | null } | null,
): boolean {
  if (custody === null || custody.from === null || custody.to === null) return false;
  const { from, to } = custody;
  // Only the OUTBOUND slots: the customer is an order's counterparty, so an
  // inbound-ladder movement (7a) is never a customer-side step.
  return OUTBOUND_TRANSITION_IDS.some((id) => {
    const t = CUSTODY_TRANSITIONS[id];
    if (t.from !== from || t.to !== to) return false;
    const { arms } = transitionSlot("outbound", id);
    const writers = (["rental", "sale"] as const).filter((bt) => arms[bt]?.movement === type);
    return writers.length > 0 && writers.every((bt) => !ownsKey(bt, t.from) && !ownsKey(bt, t.to));
  });
}

// ── The wire ─────────────────────────────────────────────────────────

/** Zod schema for {@link OutboundTransitionId}: the outbound lever's step. */
export const OutboundTransitionIdEnum: z.ZodType<OutboundTransitionId> = z.enum(OUTBOUND_TRANSITION_IDS);
/** Zod schema for {@link InboundTransitionId}: the inbound lever's step. */
export const InboundTransitionIdEnum: z.ZodType<InboundTransitionId> = z.enum(INBOUND_TRANSITION_IDS);

/**
 * One step an operator takes on a booking.
 *
 * - `uid_out_of_service` — names the record a reclassification or an undo acts
 *   on. Optional: an undo without one consumes the booking's open loss records
 *   newest first, as the delta form always has.
 *
 * No action names a reason: since P2b every reason is its own stage and its own
 * transition (`held_to_cleaning`, `ended_to_maintenance`, …).
 */
export interface BookingActionType {
  /**
   * The step, as a transition id on the outbound ladder (`CUSTODY_TRANSITIONS`,
   * W2 C11). A wire field a refine allows on one step only is that slot's
   * `wire_extras`.
   */
  transition: OutboundTransitionId;
  quantity: number;
  /**
   * The order ROW this step acts for — its path on the fulfillment (ruling 65a),
   * the twin of
   * `InboundBookingAction.path_source_item`. Two rows of one product, leg and
   * kit ancestry share one booking (two groups, or a `splitItem` clone), so the
   * booking alone cannot say which row's custody moved; every movement the step
   * writes names it, and each row's custody is the net of its own movements.
   * Its leg (`path[0]`) and row uid (`path.at(-1)`) must be the booking id's
   * ({@link BookingActionsInput}); the api also refuses a row its booking does
   * not span on the fulfillment (`buildBookingId` from the row).
   *
   * ⚠️ **Release order: the MANAGER sends it first** (a hard cutover, owner
   * 2026-11-28). This schema is a `z.object`, so an api older than this field
   * STRIPS it silently and keeps writing per-booking movements, which is safe
   * until the api that requires it deploys. Until then a request naming two
   * rows of one booking is refused by the old slot key (rule only), so the
   * manager does not send one before the api lands.
   */
  path_source_item: string[];
  uid_out_of_service?: string;
  /**
   * Which units this step moves, on a serialized product: a canonical
   * `UnitSet` of exactly `quantity` numbers. Absent on a bulk product.
   *
   * Each rung names the units it moves and a rewind names the units it
   * rewinds, so a booking's unit sets are a fold of its actions
   * (`applyCustodyActions`) with nothing inferred. Once a product's roster is
   * seeded, the api refuses a serialized row's action WITHOUT units, except an
   * `unprep` of an untracked prepped count, which drains a count no unit was
   * ever named for (`api-cloudrun/.claude/plans/serial-tracking.md` D1).
   *
   * ⚠️ **Release order:** this schema is a `z.object`, so an api older than
   * this field STRIPS `units` silently. The api release that reads it must be
   * live in prod before the manager sends it.
   */
  units?: number[];
  /**
   * A REFUNDED sale return (stock campaign decision 6, api-cloudrun#513): the
   * credit note the customer was refunded on. Only on a return (`held_to_ended`) of a SALE
   * booking — anything else is refused (`applyCustodyActions`).
   *
   * Absent is the common case, the no-refund return: the units come back at a
   * $0 basis and the zero is the decision. Present, the `sale_return` restores
   * the sold units' exact basis, newest sale first, read off the booking's
   * journal, and names the credit note in its `sources[]`. Its undo
   * (`sale_return_undo`) relieves exactly what it restored.
   *
   * ⚠️ **Release order:** like `units`, an api older than this field STRIPS it
   * silently, which books the return as no-refund. The api release that reads
   * it must be live in prod before the manager sends it.
   */
  uid_credit_note?: string;
  /**
   * Where a prep (`committed_to_staged`) puts the units: a STAGING location in the
   * booking's store (api-cloudrun#1302 ruling 3). Only on a prep — anything else is refused.
   *
   * Absent is the common case: the units go to the store's default staging
   * location (`store.default_location`). The api refuses a location that is not
   * `staging`, not active, or not in the store the units come from.
   *
   * ⚠️ **Release order:** like `units`, an api older than this field STRIPS it
   * silently, which preps to the store default instead. The api release that
   * reads it must be live in prod before the manager sends it.
   */
  uid_location?: string;
  /**
   * Whose units a mark takes (ruling 324), on a bulk product with hired units:
   * each hire row and how many, the rest CFS's; `[]` is all CFS's. One record
   * opens per owner, and each hire's booking moves with the order's. Only on a
   * mark. The api refuses a mark that needs the answer and has none.
   */
  hires?: HireShareType[];
  /**
   * The operator's locations for this step (one-allocator Phase D, owner
   * 2026-12-18), the twin of `InboundBookingAction.allocations`: each location
   * once, their quantities summing to `quantity`, and either none names units
   * or each does, together exactly `units`. Only on a step whose slot's
   * `wire_extras` holds `allocations` (prep, check-out, return, and a mark on
   * returned units). Which end they name is derived (`allocationsEnd`,
   * `utils/custody-chain.ts`): a prep's, a check-out's and a mark's are the
   * SOURCES (on a prep, `uid_location` stays the destination: the two name
   * different ends, as `MovementAllocationInput` is direction-agnostic); a
   * return's is the LANDING. A named source short of its quantity is refused;
   * one holding another booking's staged units releases them, as any step does.
   *
   * ⚠️ **Release order:** this schema is a stripping `z.object`, so an api older
   * than this field DROPS it silently and places the step itself. The api
   * release that reads it must be live in prod before the manager sends it.
   */
  allocations?: MovementAllocationInputType[];
  /**
   * The physical instant THIS step happened, when it differs from the rest of
   * the request: a missed trip's check-out on one day and its return on another
   * (backdated-custody ruling 3). Absent takes the request's `date`, and absent
   * there too is now. The api bounds it exactly as it bounds the request's
   * `date` ({@link UpdateBookingInputType.date}): never later than now, never a
   * date that replays the booking's journal negative, never inside Xero's live
   * lock date for a step that posts.
   *
   * ⚠️ **Release order:** this schema is a stripping `z.object`, so an api older
   * than this field DROPS it silently and records the step at the request's
   * date, or at now. The api release that reads it must be live in prod before
   * the manager sends it.
   */
  date?: string;
}

/** Zod schema for {@link BookingActionType}. */
export const BookingAction: z.ZodType<BookingActionType> = z.object({
  transition: OutboundTransitionIdEnum,
  quantity: z.int().min(1),
  path_source_item: z.array(ItemUid).min(1),
  uid_out_of_service: OutOfServiceId.optional(),
  units: UnitSet.optional(),
  uid_credit_note: FirestoreId.optional(),
  uid_location: FirestoreId.optional(),
  hires: HireShares.optional(),
  allocations: z.array(MovementAllocationInput).min(1).optional(),
  date: chicagoInstant().optional(),
}).superRefine((a, ctx) => {
  if (a.allocations === undefined) return;
  const issue = allowsWireExtra(a.transition, "allocations")
    ? allocationsIssue(a.quantity, a.units, a.allocations)
    : `"${a.transition}" takes no allocations: an undo puts units back where its journal says, and a step off the customer touches no location`;
  if (issue !== null) ctx.addIssue({ code: "custom", path: ["allocations"], message: issue });
}).superRefine((a, ctx) => {
  if (a.hires === undefined) return;
  const issue = allowsWireExtra(a.transition, "hires")
    ? hireSharesIssue(a.hires, a.quantity, a.units)
    : "only a lost, damaged, cleaning or maintenance mark says whose units it takes";
  if (issue !== null) ctx.addIssue({ code: "custom", path: ["hires"], message: issue });
}).refine((a) => a.units === undefined || a.units.length === a.quantity, {
  message: "an action that names units names exactly `quantity` of them",
  path: ["units"],
}).refine((a) => a.uid_credit_note === undefined || allowsWireExtra(a.transition, "uid_credit_note"), {
  message: "only a return (held_to_ended, a sale's return) is refunded against a credit note",
  path: ["uid_credit_note"],
}).refine((a) => a.uid_location === undefined || allowsWireExtra(a.transition, "uid_location"), {
  message: "only a prep (committed_to_staged) names a destination location",
  path: ["uid_location"],
});

/** What is wrong with an outbound step's allocations, or `null`: the quantity sum, a location named twice, the units. */
function allocationsIssue(quantity: number, units: number[] | undefined, allocations: readonly MovementAllocationInputType[]): string | null {
  if (allocations.reduce((n, l) => n + l.quantity, 0) !== quantity) return "quantity must equal the sum of per-location allocation quantities";
  const twice = duplicateAllocation(allocations);
  if (twice !== null) return `location ${twice} is named twice`;
  return allocationUnitsIssue(units, allocations);
}

/** Whether the outbound step `id` takes the wire field `extra` (its slot's `wire_extras`). */
function allowsWireExtra(id: OutboundTransitionId, extra: TransitionWireExtra): boolean {
  return transitionSlot("outbound", id).wire_extras.includes(extra);
}

/**
 * Where two actions in one list would write the same movement id. Shared by the
 * wire refine and by `applyCustodyActions`, so the two cannot disagree.
 *
 * Keyed `{slot}|{row path}`: since ruling 65a a movement's id is minted under
 * its ROW's sub-session (`{rowSub}|{type}|{booking}`, the inbound
 * `purchase-item|{path}` precedent), so two rows of one booking take the same
 * step in one save without colliding, and one row taking it twice still does.
 * The SLOT, not the transition, because a slot is what an id carries: two
 * transitions may write one movement type. The inbound refine
 * (`InboundBookingActions`) keys the same way, off the arm's `slot_key`: there
 * too a transition is not its slot (`staged_to_damaged` and its undo are both a
 * `receive_flag`; core#159).
 *
 * The slot is read off the RENTAL arm: a sale's arms are a subset whose
 * movements are distinct per transition, so the rental reading is the stricter one.
 */
export function duplicateCustodySlots(
  actions: readonly Pick<BookingActionType, "transition" | "path_source_item">[],
): string[] {
  const seen = new Set<string>();
  const dup: string[] = [];
  for (const a of actions) {
    if (!isLadderTransitionId("outbound", a.transition)) continue;
    const movement = custodyMovementSlot(a.transition, "rental") ?? custodyMovementSlot(a.transition, "sale");
    if (movement === null) continue;
    const slot = `${movement}|${a.path_source_item.join("/")}`;
    if (seen.has(slot)) dup.push(slot);
    seen.add(slot);
  }
  return dup;
}

/**
 * An ordered list of actions on ONE booking. Undos come first, as the delta
 * form has always applied them; two actions that would write one movement id
 * are refused (make them two saves).
 */
export const BookingActions: z.ZodType<BookingActionType[]> = z.array(BookingAction).min(1).superRefine(
  (actions, ctx) => {
    for (const slot of duplicateCustodySlots(actions)) {
      ctx.addIssue({
        code: "custom",
        message: `two actions would write the same "${slot.split(/[:|]/)[0]}" movement for one row; make them two separate saves`,
      });
    }
    let seenForward = false;
    actions.forEach((a, i) => {
      if (!isLadderTransitionId("outbound", a.transition)) return;
      if (transitionSlot("outbound", a.transition).direction === "forward") seenForward = true;
      else if (seenForward && isLossUndo(a.transition)) {
        ctx.addIssue({
          code: "custom",
          path: [i],
          message: `"${a.transition}" undoes a loss mark and must come before every forward action`,
        });
      }
    });
  },
);

/**
 * The out-of-service-mark undos — every undo OUT OF `lost`, `damaged`,
 * `cleaning` or `maintenance` — which the lever applies before anything else in
 * a save: an undo returns units to wherever THAT mark took them from, a fact
 * about the record rather than the breakdown, so the ladder steps must read the
 * breakdown the undos leave.
 *
 * The slot's `must_precede_forward` (`CUSTODY_TRANSITIONS`), so the P2b steps
 * joined without an edit here; the name predates them.
 * `tests/custody-transitions.test.ts` pins the flag to "an undo out of an
 * out-of-service stage".
 */
export function isLossUndo(id: OutboundTransitionId): boolean {
  return transitionSlot("outbound", id).must_precede_forward;
}

const OUT_OF_SERVICE_FROM: ReadonlySet<CustodyStage> = new Set(OUT_OF_SERVICE_KEYS);

/**
 * One booking's actions in a bulk write — the action-shaped twin of
 * `BookingUpdate`. `status` is derived by the server, never sent.
 */
export interface BookingActionsInputType {
  uid: string;
  version: number;
  actions: BookingActionType[];
}

/** Zod schema for {@link BookingActionsInputType}. */
export const BookingActionsInput: z.ZodType<BookingActionsInputType> = z.object({
  uid: BookingId,
  version: z.int().min(0),
  actions: BookingActions,
}).superRefine((input, ctx) => {
  // Each row is on THIS booking (ruling 65a): its leg is the id's leg and its
  // row uid the id's item — the movement refine's check, made at the door so a
  // stray row is a 400 naming the action rather than a movement the write
  // refuses. The api's fulfillment read is the stronger check (kit ancestry).
  input.actions.forEach((a, i) => {
    const issue = rowOffBookingIssue(a.path_source_item, input.uid);
    if (issue !== null) ctx.addIssue({ code: "custom", path: ["actions", i, "path_source_item"], message: issue });
  });
});
