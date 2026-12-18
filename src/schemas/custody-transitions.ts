/**
 * **`CUSTODY_TRANSITIONS`: one rule table for both custody ladders, keyed by
 * stage transition** (custody unification rulings 221 and 236; W1 step C4,
 * `api-cloudrun/.claude/plans/custody-unification-RECORD.md`).
 *
 * Each entry is one move between two stages of the shared vocabulary
 * (`CUSTODY_STAGES`, `schemas/custody-ladders.ts`): `committed → staged` is
 * "Prep" on an order's booking and "Receive" on a purchase's. The entry holds
 * one slot per ladder, and each slot is either that ladder's arms or a declared
 * `{ not_applicable, removed_by? }`. So a twin IS a row: a change to one ladder's
 * step is made beside the other's, and a step only one ladder takes says why.
 *
 * Within a slot, one arm per stock-holding line type (`rental`, `sale`) names
 * the movement it writes; `null` is a line type that may not take the step. The
 * behaviour each step carries is stated as fields on the slot
 * (`direction`, `wire_allowed`, `shelf_bound`, `must_precede_forward`, `flag_bound`,
 * `unnamed_units_allowed`, `wire_extras`, `partial_remainder`, `draws_through`)
 * or the arm (`slot_key`), so a lever reads them rather than branching on an id.
 *
 * ## The wire speaks transition ids (W2 C11)
 *
 * Both levers take a transition id in `transition` (`BookingAction`,
 * `InboundBookingAction`), typed to the ladder's own ids
 * ({@link OUTBOUND_TRANSITION_IDS}, {@link INBOUND_TRANSITION_IDS}), so one id
 * names "Prep" on an order's booking and "Receive" on a purchase's and the route
 * says which. The per-ladder rule tables this replaced (`CUSTODY_RULES`,
 * `INBOUND_CUSTODY_RULES`) are deleted with no alias (rulings 221, 255); the
 * old id → transition id map survives only as a literal in
 * `tests/custody-transitions.test.ts`, which the api and manager wires are
 * rewritten from.
 *
 * ⚠️ **The stages are the stored keys** (one vocabulary since W2 C10). Rulings
 * 212 and 226 make every loss and damage two steps on both ladders: a MARK into
 * the open stage (`held → lost`, `held → damaged`), then an ending into its
 * terminal twin (`lost → lost_unrecovered`; inbound `damaged → damaged_settled`).
 * An inbound mark is sent from the receipt for a unit on CFS's shelf (ruling
 * 322), or is the hire's half of an outbound mark on a subrented unit (ruling
 * 226), co-written by the outbound lever ({@link hireTransitionFor}).
 *
 * A leaf module with TYPE-ONLY imports (but the stage vocabulary, itself a
 * leaf), as `schemas/custody-ladders.ts` is, so
 * the ladder table can hold {@link MOVEMENT_TWINS} as a value without a cycle.
 * Entries are literal data (the `SIDE_CONTRACTS` rule).
 *
 * @module
 */
import { OFF_CHAIN_STAGES } from "./_breakdown.ts";
import type { CustodyStage, LadderSectionId } from "./custody-ladders.ts";
import type { OOSReasonType } from "./common.ts";
import type { KeptSeparateId } from "./sided.ts";
import type { BookingLadderType } from "./transaction.ts";
import type { MovementKindCode } from "./movement-kinds.ts";
import type { EnforcementRef } from "./propagation/types.ts";

// ── Ids ──────────────────────────────────────────────────────────────

/**
 * Every transition id: `{from}_to_{to}` over the stage vocabulary, a neutral
 * name neither ladder owns. `tests/custody-transitions.test.ts` asserts each id
 * spells its own `from` and `to`. **The tuple's order is the menu order**
 * `custodyOffers` (`utils/custody-offers.ts`) lists forward steps and undos in:
 * the order the retired outbound rule table listed its rules in, pinned by
 * `tests/custody-offers.test.ts`. Explicit tuple type rather than `as const`
 * alone: core#43 is JSR's npm `.d.ts` emit truncating an inferred tuple.
 */
export const CUSTODY_TRANSITION_IDS: readonly [
  "committed_to_staged",
  "staged_to_committed",
  "staged_to_held",
  "held_to_staged",
  "held_to_ended",
  "ended_to_held",
  "held_to_lost",
  "lost_to_held",
  "held_to_damaged",
  "damaged_to_held",
  "ended_to_lost",
  "lost_to_ended",
  "ended_to_damaged",
  "damaged_to_ended",
  "held_to_cleaning",
  "cleaning_to_held",
  "ended_to_cleaning",
  "cleaning_to_ended",
  "held_to_maintenance",
  "maintenance_to_held",
  "ended_to_maintenance",
  "maintenance_to_ended",
  "damaged_to_cleaning",
  "damaged_to_maintenance",
  "cleaning_to_damaged",
  "cleaning_to_maintenance",
  "maintenance_to_damaged",
  "maintenance_to_cleaning",
  "staged_to_damaged",
  "damaged_to_staged",
  "damaged_to_damaged_settled",
  "damaged_settled_to_damaged",
  "lost_to_lost_unrecovered",
  "lost_unrecovered_to_lost",
] = [
  "committed_to_staged",
  "staged_to_committed",
  "staged_to_held",
  "held_to_staged",
  "held_to_ended",
  "ended_to_held",
  "held_to_lost",
  "lost_to_held",
  "held_to_damaged",
  "damaged_to_held",
  "ended_to_lost",
  "lost_to_ended",
  "ended_to_damaged",
  "damaged_to_ended",
  "held_to_cleaning",
  "cleaning_to_held",
  "ended_to_cleaning",
  "cleaning_to_ended",
  "held_to_maintenance",
  "maintenance_to_held",
  "ended_to_maintenance",
  "maintenance_to_ended",
  "damaged_to_cleaning",
  "damaged_to_maintenance",
  "cleaning_to_damaged",
  "cleaning_to_maintenance",
  "maintenance_to_damaged",
  "maintenance_to_cleaning",
  "staged_to_damaged",
  "damaged_to_staged",
  "damaged_to_damaged_settled",
  "damaged_settled_to_damaged",
  "lost_to_lost_unrecovered",
  "lost_unrecovered_to_lost",
];
/** One transition id. */
export type CustodyTransitionId = typeof CUSTODY_TRANSITION_IDS[number];

/**
 * The transitions an ORDER's booking takes: every id whose `outbound` slot is
 * a {@link LadderTransition}, in table order. The outbound lever's wire enum.
 * Written out rather than derived, so the wire type is a literal union JSR can
 * emit; `tests/custody-transitions.test.ts` asserts it equals the table's
 * outbound slots in both directions.
 */
export const OUTBOUND_TRANSITION_IDS: readonly [
  "committed_to_staged",
  "staged_to_committed",
  "staged_to_held",
  "held_to_staged",
  "held_to_ended",
  "ended_to_held",
  "held_to_lost",
  "lost_to_held",
  "held_to_damaged",
  "damaged_to_held",
  "ended_to_lost",
  "lost_to_ended",
  "ended_to_damaged",
  "damaged_to_ended",
  "held_to_cleaning",
  "cleaning_to_held",
  "ended_to_cleaning",
  "cleaning_to_ended",
  "held_to_maintenance",
  "maintenance_to_held",
  "ended_to_maintenance",
  "maintenance_to_ended",
  "damaged_to_cleaning",
  "damaged_to_maintenance",
  "cleaning_to_damaged",
  "cleaning_to_maintenance",
  "maintenance_to_damaged",
  "maintenance_to_cleaning",
  "lost_to_lost_unrecovered",
  "lost_unrecovered_to_lost",
] = [
  "committed_to_staged",
  "staged_to_committed",
  "staged_to_held",
  "held_to_staged",
  "held_to_ended",
  "ended_to_held",
  "held_to_lost",
  "lost_to_held",
  "held_to_damaged",
  "damaged_to_held",
  "ended_to_lost",
  "lost_to_ended",
  "ended_to_damaged",
  "damaged_to_ended",
  "held_to_cleaning",
  "cleaning_to_held",
  "ended_to_cleaning",
  "cleaning_to_ended",
  "held_to_maintenance",
  "maintenance_to_held",
  "ended_to_maintenance",
  "maintenance_to_ended",
  "damaged_to_cleaning",
  "damaged_to_maintenance",
  "cleaning_to_damaged",
  "cleaning_to_maintenance",
  "maintenance_to_damaged",
  "maintenance_to_cleaning",
  "lost_to_lost_unrecovered",
  "lost_unrecovered_to_lost",
];
/** A transition an order's booking takes. */
export type OutboundTransitionId = typeof OUTBOUND_TRANSITION_IDS[number];

/**
 * The transitions a PURCHASE's booking takes: every id whose `inbound` slot is
 * a {@link LadderTransition}, in table order. The inbound lever's wire enum;
 * pinned to the table as {@link OUTBOUND_TRANSITION_IDS} is.
 */
export const INBOUND_TRANSITION_IDS: readonly [
  "committed_to_staged",
  "staged_to_committed",
  "staged_to_held",
  "held_to_staged",
  "held_to_ended",
  "ended_to_held",
  "held_to_lost",
  "lost_to_held",
  "held_to_damaged",
  "damaged_to_held",
  "held_to_cleaning",
  "cleaning_to_held",
  "ended_to_cleaning",
  "cleaning_to_ended",
  "held_to_maintenance",
  "maintenance_to_held",
  "ended_to_maintenance",
  "maintenance_to_ended",
  "damaged_to_cleaning",
  "damaged_to_maintenance",
  "cleaning_to_damaged",
  "cleaning_to_maintenance",
  "maintenance_to_damaged",
  "maintenance_to_cleaning",
  "staged_to_damaged",
  "damaged_to_staged",
  "damaged_to_damaged_settled",
  "damaged_settled_to_damaged",
  "lost_to_lost_unrecovered",
  "lost_unrecovered_to_lost",
] = [
  "committed_to_staged",
  "staged_to_committed",
  "staged_to_held",
  "held_to_staged",
  "held_to_ended",
  "ended_to_held",
  "held_to_lost",
  "lost_to_held",
  "held_to_damaged",
  "damaged_to_held",
  "held_to_cleaning",
  "cleaning_to_held",
  "ended_to_cleaning",
  "cleaning_to_ended",
  "held_to_maintenance",
  "maintenance_to_held",
  "ended_to_maintenance",
  "maintenance_to_ended",
  "damaged_to_cleaning",
  "damaged_to_maintenance",
  "cleaning_to_damaged",
  "cleaning_to_maintenance",
  "maintenance_to_damaged",
  "maintenance_to_cleaning",
  "staged_to_damaged",
  "damaged_to_staged",
  "damaged_to_damaged_settled",
  "damaged_settled_to_damaged",
  "lost_to_lost_unrecovered",
  "lost_unrecovered_to_lost",
];
/** A transition a purchase's booking takes. */
export type InboundTransitionId = typeof INBOUND_TRANSITION_IDS[number];

/** The transition ids a booking on ladder `L` takes. */
export type LadderTransitionId<L extends BookingLadderType> = L extends "outbound" ? OutboundTransitionId
  : InboundTransitionId;

// ── Shapes ───────────────────────────────────────────────────────────

/** One side of a step's service axis: in service (`none`) or an out-of-service reason. */
export type TransitionServiceAxis = "none" | OOSReasonType;

/**
 * A wire field a refine restricts to named rules. A field no refine restricts
 * (an outbound `uid_out_of_service`) is not listed.
 *
 * - `uid_location` — where a prep puts the units (`BookingAction`);
 * - `uid_credit_note` — the refund a sale return names (`BookingAction`; the
 *   lever then refuses it on any arm but `sale_return`);
 * - `uid_out_of_service` — the record an inbound undo acts on, or the one a Buy's returned unit is on (`InboundBookingAction`);
 * - `serial_number` — a serial captured on a unit (`InboundBookingAction`);
 * - `hires` — whose units a mark takes (`BookingAction`, ruling 324);
 * - `allocations` — the operator's locations (`BookingAction`,
 *   `InboundBookingAction`; one-allocator Phase D, owner 2026-12-18): the
 *   forward steps that take units off a location or land them on one, never an
 *   undo (it reads its journal). Which end they name is derived
 *   (`allocationsEnd`, `utils/custody-chain.ts`).
 */
export type TransitionWireExtra = "uid_location" | "uid_credit_note" | "uid_out_of_service" | "serial_number" | "hires" | "allocations";

/** What one line type does under one step on one ladder. */
export interface TransitionArm {
  /**
   * The KIND CODE of the movement the step writes on the booking: its id
   * segment. Its `type` is `MOVEMENT_KINDS[movement].type` (ruling 222), so a
   * `prep` arm writes a `stage`.
   */
  movement: MovementKindCode;
  /**
   * The movement-id slot it occupies in one save: the kind code, or
   * `{code}:{reason}` where one press may write the code once per reason, each
   * id its reason's own: a flag into or out of cleaning or maintenance
   * (`custodyMovementSlot`), and a return to supplier or its undo (ruling 326:
   * one press sends back a hire's damaged, cleaning and maintenance units; a Buy's return of an
   * arrived-damaged unit, beside its return of stocked ones). Two actions on one row in one
   * save may not share a slot.
   */
  slot_key: string;
}

/** Declared absence: the step does not exist on this ladder, and why. */
export interface TransitionNotApplicable {
  /** Why the ladder takes no such step, as a domain fact. */
  not_applicable: string;
  /** The ruling or slice that adds it, when one is scheduled. */
  removed_by?: string;
}

/** One ladder's slot on one transition: the rule a booking on that ladder follows. */
export interface LadderTransition {
  /**
   * `undo` says the reverse step never happened on this ladder. The reverse
   * transition (`{to}_to_{from}`) always exists and is the inverse, so no
   * inverse field is stored. Per slot, not per transition: `cleaning → ended` is
   * a flag cleared on an order's booking and a unit sent back on a hire's
   * (ruling 326).
   */
  direction: "forward" | "undo";
  /** The operator-facing verb on this ladder. */
  label: string;
  /** The menu group: one of the ladder's `CUSTODY_LADDERS[l].sections` (rulings 236, 252). */
  section: LadderSectionId;
  /** Per stock-holding line type: the arm, or `null` where that type may not take the step. */
  arms: { rental: TransitionArm | null; sale: TransitionArm | null };
  /** The movement's service axis (a flag or a settle), or `null`. */
  service: { from: TransitionServiceAxis; to: TransitionServiceAxis } | null;
  /** Whether the out-of-service record the step opens may be billed to the customer. */
  billable: boolean;
  /**
   * Whether an operator may send it on the lever's wire. `false` is a step made
   * elsewhere: a reclassification, on its record's PUT (the api's
   * `reclassifyOnBooking`; ruling 321, both ladders).
   */
  wire_allowed: boolean;
  /**
   * The step acts on units standing on a CFS shelf, so its offer is capped at
   * the in-service units there (`custodyOffers` given holdings: the step's
   * `stepCapacity`, or `inServiceUnits` for a mark whose movement carries no
   * lines; neither bounds an uncounted product, which has no shelf): a hire's
   * `held` also counts units out with a customer, which are marked on that order
   * (ruling 322) and cannot be sent back.
   */
  shelf_bound: boolean;
  /** Applied before every forward step in a save: a loss-mark undo (`isLossUndo`). */
  must_precede_forward: boolean;
  /**
   * The outbound applier's unflagged-returned allowance: a new flag on a
   * returned unit `consumes` it, a unit landing on `ended` with no flag
   * `restores` it.
   */
  flag_bound: "consumes" | "restores" | null;
  /** May omit `units` on a unit-tracked booking, for the source stage's untracked count (an `unprep`). */
  unnamed_units_allowed: boolean;
  /** The wire fields a refine allows on this step only. */
  wire_extras: readonly TransitionWireExtra[];
  /**
   * A partial undo re-applies its kept remainder through this transition, in its
   * own segment (the api's `applyInSegments` for `damaged_to_staged`).
   */
  partial_remainder: CustodyTransitionId | null;
  /**
   * An OFFER of this step also takes units not yet at its `from`, applying this
   * transition to them first, in the same request: an outbound check-out preps
   * reserved units on the way (`expandCustodyOffer`, `custodyOfferSources`).
   * A composite step is two rows and this pointer, never a third
   * row. `null` takes only units already at `from`.
   */
  draws_through: CustodyTransitionId | null;
  /** One sentence for a reader, and for the generated rung table. */
  description: string;
  /** What enforces the slot, in the propagation catalog's terms. */
  enforced_by: EnforcementRef[];
}

/** One stage transition: its two stages and one slot per ladder. */
export interface CustodyTransition {
  /** The stage units leave. */
  from: CustodyStage;
  /** The stage units reach. */
  to: CustodyStage;
  /** An order's booking. */
  outbound: LadderTransition | TransitionNotApplicable;
  /** A purchase's booking. */
  inbound: LadderTransition | TransitionNotApplicable;
}

/** Is `slot` a ladder's arms rather than a declared absence? */
export function isLadderTransition(
  slot: LadderTransition | TransitionNotApplicable,
): slot is LadderTransition {
  return !("not_applicable" in slot);
}

/** The inverse of `id`: the reverse transition. Total; the table test proves every reverse exists. */
export function inverseTransition(id: CustodyTransitionId): CustodyTransitionId {
  const { from, to } = CUSTODY_TRANSITIONS[id];
  const reverse = CUSTODY_TRANSITION_IDS.find((t) => CUSTODY_TRANSITIONS[t].from === to && CUSTODY_TRANSITIONS[t].to === from);
  if (reverse === undefined) throw new Error(`custody transition ${id} has no reverse`);
  return reverse;
}

/**
 * Ladder `ladder`'s slot on `id`: the rule a booking on that ladder follows.
 * Total over {@link LadderTransitionId}; `tests/custody-transitions.test.ts`
 * proves every listed id has a slot.
 */
export function transitionSlot<L extends BookingLadderType>(ladder: L, id: LadderTransitionId<L>): LadderTransition {
  const slot = CUSTODY_TRANSITIONS[id][ladder];
  if (!isLadderTransition(slot)) throw new Error(`custody transition ${id} has no ${ladder} slot`);
  return slot;
}

/**
 * Whether `id` names a step on `ladder`: the guard a caller holding a bare id
 * (an undo found by its stages) uses before {@link transitionSlot}.
 */
export function isLadderTransitionId<L extends BookingLadderType>(
  ladder: L,
  id: CustodyTransitionId,
): id is LadderTransitionId<L> {
  return isLadderTransition(CUSTODY_TRANSITIONS[id][ladder]);
}

/**
 * **The hire's half of an outbound step on a subrented unit** (ruling 226), or
 * `null` where the hire does not move. An out-of-service step between the
 * customer (or the shelf a return put the unit on) and a reason is the hire's
 * step between `held` and that reason: until it is sent back a unit is `held`
 * on its hire wherever the customer's booking has it, so a mark AFTER the
 * return moves the hire too. "Not recovered", a reclassification and their
 * undos are the same step on both ladders. A chain step moves no hire.
 */
export function hireTransitionFor(id: OutboundTransitionId): InboundTransitionId | null {
  const atHire = (stage: CustodyStage): CustodyStage => HIRE_STAGE[stage] ?? stage;
  const { from, to } = CUSTODY_TRANSITIONS[id];
  if (!OUT_OF_SERVICE_ENDS.has(from) && !OUT_OF_SERVICE_ENDS.has(to)) return null;
  const hire = INBOUND_TRANSITION_IDS.find((t) =>
    CUSTODY_TRANSITIONS[t].from === atHire(from) && CUSTODY_TRANSITIONS[t].to === atHire(to)
  );
  if (hire === undefined) throw new Error(`outbound ${id} moves a hire, but no inbound step does`);
  return hire;
}

/** Where a unit stands on its hire when the customer's booking has it elsewhere: returned to CFS, it is still held. */
const HIRE_STAGE: Readonly<Partial<Record<CustodyStage, CustodyStage>>> = { ended: "held" };

const OUT_OF_SERVICE_ENDS: ReadonlySet<CustodyStage> = new Set(OFF_CHAIN_STAGES);

/**
 * **The steps of a Return to Supplier press** (ruling 326): every inbound step
 * that sends a unit on CFS's shelf back, one per stage it may stand at. A lost
 * unit is on no shelf, so its settle is not one. `tests/custody-transitions.test.ts`
 * pins the list to that definition.
 */
export const RETURN_TO_SUPPLIER_TRANSITIONS: readonly [
  "held_to_ended",
  "cleaning_to_ended",
  "maintenance_to_ended",
  "damaged_to_damaged_settled",
] = ["held_to_ended", "cleaning_to_ended", "maintenance_to_ended", "damaged_to_damaged_settled"];

// ── Building blocks (literal data; never functions in an entry) ─────

const TEST: EnforcementRef = {
  kind: "test",
  ref: "core/tests/custody-transitions.test.ts::custody transitions - every slot's movement carries its custody pair in places of the right kind",
  clause: "the slot's movement carries the transition's custody pair in places its ladder allows",
  gates: true,
};

const arm = (movement: MovementKindCode, slot_key: string = movement): TransitionArm => ({ movement, slot_key });
const both = (movement: MovementKindCode): { rental: TransitionArm; sale: TransitionArm } => ({
  rental: arm(movement),
  sale: arm(movement),
});
const rentalOnly = (a: TransitionArm): { rental: TransitionArm; sale: null } => ({ rental: a, sale: null });

/** The behaviour fields a slot states, before its own. */
type SlotDefaults = Pick<
  LadderTransition,
  | "service"
  | "billable"
  | "wire_allowed"
  | "shelf_bound"
  | "must_precede_forward"
  | "flag_bound"
  | "unnamed_units_allowed"
  | "wire_extras"
  | "partial_remainder"
  | "draws_through"
  | "enforced_by"
>;

/** Outbound behaviour defaults: an operator step with no flag, unit or wire special. */
const OUT: SlotDefaults = {
  service: null,
  billable: false,
  wire_allowed: true,
  shelf_bound: false,
  must_precede_forward: false,
  flag_bound: null,
  unnamed_units_allowed: false,
  wire_extras: [],
  partial_remainder: null,
  draws_through: null,
  enforced_by: [TEST],
};

/** Inbound behaviour defaults: the outbound ones. */
const IN = OUT;

const NO_INBOUND_AFTER_END: TransitionNotApplicable = {
  not_applicable:
    "An inbound `ended` unit is back with its supplier, so nothing found after it is CFS's to record on the hire. A unit " +
    "found lost or damaged after its CUSTOMER returned it is still `held` on the hire, and the mark moves the hire from there " +
    "(`hireTransitionFor`).",
};
const NO_OUTBOUND_RECEIVED_DAMAGED: TransitionNotApplicable = {
  not_applicable:
    "A unit staged for an order is CFS's own and is found damaged on the SHELF: a shelf out-of-service record (gap G1, " +
    "ruling 225), never a booking event. The flag is a decrease of the location's free units, so it takes free units " +
    "first and un-preps only the excess (`planDecreaseUnpreps`, shelf-free-count R5).",
};
const NO_OUTBOUND_DAMAGED_SETTLE: TransitionNotApplicable = {
  not_applicable:
    "A unit a customer damaged is back in CFS's hands, so the order's booking closes at `damaged` and its record carries the " +
    "rest; no outbound step reaches `damaged_settled` (ruling 307).",
};

// ── The table ────────────────────────────────────────────────────────

/**
 * **The one rule table** (ruling 221). Order is display order; nothing reads
 * position as meaning.
 */
export const CUSTODY_TRANSITIONS: Readonly<Record<CustodyTransitionId, CustodyTransition>> = {
  // ── the chain ──
  committed_to_staged: {
    from: "committed",
    to: "staged",
    outbound: {
      ...OUT,
      direction: "forward",
      label: "Prep",
      section: "prep",
      arms: both("prep"),
      wire_extras: ["uid_location", "allocations"],
      description: "Move reserved units off their shelf to a staging location (the store's default staging location unless the operator picks another).",
    },
    inbound: {
      ...IN,
      direction: "forward",
      label: "Receive",
      section: "receive",
      arms: { rental: arm("subrent_in"), sale: arm("purchase") },
      wire_extras: ["serial_number", "allocations"],
      description: "Units arrive from the supplier into CFS staging. A Buy's units become CFS's here and carry their cost.",
    },
  },
  staged_to_committed: {
    from: "staged",
    to: "committed",
    outbound: {
      ...OUT,
      direction: "undo",
      label: "Unprep",
      section: "prep",
      arms: both("unprep"),
      unnamed_units_allowed: true,
      description: "Put prepped units back as merely reserved: they return from staging to the shelf they were prepped from.",
    },
    inbound: {
      ...IN,
      direction: "undo",
      label: "Undo receipt",
      section: "receive",
      arms: { rental: arm("subrent_in_undo"), sale: arm("purchase_undo") },
      description: "A receipt that never happened: the units leave staging and are owed by the supplier again.",
    },
  },
  staged_to_held: {
    from: "staged",
    to: "held",
    outbound: {
      ...OUT,
      direction: "forward",
      label: "Check out",
      section: "checkout",
      arms: { rental: arm("check_out"), sale: arm("sale") },
      // The offer preps still-reserved units on the way (`expandCustodyOffer`).
      draws_through: "committed_to_staged",
      description: "Send prepped units to the customer. A sale's units leave CFS ownership here.",
      wire_extras: ["allocations"],
    },
    inbound: {
      ...IN,
      direction: "forward",
      label: "Put away",
      section: "put_away",
      arms: both("put_away"),
      description: "Received units move from staging onto a storage shelf, ready to go out.",
      wire_extras: ["allocations"],
    },
  },
  held_to_staged: {
    from: "held",
    to: "staged",
    outbound: {
      ...OUT,
      direction: "undo",
      label: "Undo check-out",
      section: "checkout",
      arms: { rental: arm("check_out_undo"), sale: arm("sale_undo") },
      description: "A check-out that never happened: the units go back to the shelf they left.",
    },
    inbound: {
      ...IN,
      direction: "undo",
      label: "Undo put-away",
      section: "put_away",
      arms: both("put_away_undo"),
      description: "A put-away that never happened: the units go back to the staging location they left.",
    },
  },
  held_to_ended: {
    from: "held",
    to: "ended",
    outbound: {
      ...OUT,
      direction: "forward",
      label: "Check in",
      section: "return",
      arms: { rental: arm("check_in"), sale: arm("sale_return") },
      flag_bound: "restores",
      wire_extras: ["uid_credit_note", "allocations"],
      description: "Units come back from the customer onto the store's arrival location.",
    },
    inbound: {
      ...IN,
      direction: "forward",
      label: "Send back",
      section: "send_back",
      arms: { rental: arm("subrent_out"), sale: arm("purchase_return") },
      shelf_bound: true,
      wire_extras: ["uid_out_of_service", "allocations"],
      description:
        "Units go back to the supplier off a CFS shelf. A Buy's leave CFS ownership, with or without a supplier credit (ruling 227); its offer is capped at the shelf because its `held` never falls when the stock sells.",
    },
  },
  ended_to_held: {
    from: "ended",
    to: "held",
    outbound: {
      ...OUT,
      direction: "undo",
      label: "Undo check-in",
      section: "return",
      arms: { rental: arm("check_in_undo"), sale: arm("sale_return_undo") },
      description: "A return that never happened: the units are back at the customer.",
    },
    inbound: {
      ...IN,
      direction: "undo",
      label: "Undo send-back",
      section: "send_back",
      arms: { rental: arm("subrent_out_undo"), sale: arm("purchase_return_undo") },
      wire_extras: ["uid_out_of_service"],
      description: "A send-back that never happened: the units are on the shelf they left.",
    },
  },
  // ── out of service at the holder ──
  held_to_lost: {
    from: "held",
    to: "lost",
    outbound: {
      ...OUT,
      direction: "forward",
      label: "Mark lost",
      section: "return",
      arms: { rental: arm("mark_lost"), sale: arm("sale_lost") },
      billable: true,
      wire_extras: ["hires"],
      description: "Units the customer had are lost. They move to this event's out-of-service record.",
    },
    inbound: {
      ...IN,
      direction: "forward",
      label: "Mark lost",
      section: "send_back",
      arms: rentalOnly(arm("subrent_lost")),
      shelf_bound: true,
      description:
        "A subrented unit is lost: the hire moves held → lost and stays open, still owed to the supplier. Sent from the receipt for a unit on CFS's shelf (ruling 322), or co-written with the outbound mark on a unit a customer had (ruling 226).",
      wire_extras: ["allocations"],
    },
  },
  lost_to_held: {
    from: "lost",
    to: "held",
    outbound: {
      ...OUT,
      direction: "undo",
      label: "Undo lost",
      section: "return",
      arms: { rental: arm("mark_lost_undo"), sale: arm("sale_lost_undo") },
      must_precede_forward: true,
      description:
        "The loss never happened. NOT a unit that was lost and turned up: that is return_to_service on the record, which moves the booking itself (ruling 212).",
    },
    inbound: {
      ...IN,
      direction: "undo",
      label: "Undo lost",
      section: "send_back",
      arms: rentalOnly(arm("subrent_lost_undo")),
      must_precede_forward: true,
      wire_extras: ["uid_out_of_service"],
      description: "The loss never happened: the hire's unit is stocked again. A lost unit that turns up is return_to_service on the record, which moves the booking itself (ruling 212).",
    },
  },
  held_to_damaged: {
    from: "held",
    to: "damaged",
    outbound: {
      ...OUT,
      direction: "forward",
      label: "Mark damaged",
      section: "return",
      arms: { rental: arm("mark_damaged"), sale: arm("sale_damaged") },
      billable: true,
      wire_extras: ["hires"],
      description: "Units come back broken: a return onto the arrival location, flagged damaged by its custody.",
    },
    inbound: {
      ...IN,
      direction: "forward",
      label: "Mark damaged",
      section: "send_back",
      arms: rentalOnly(arm("subrent_damaged")),
      shelf_bound: true,
      description:
        "A subrented unit is damaged: the hire moves held → damaged and stays open, still owed to the supplier. Sent from the receipt for a unit on CFS's shelf (ruling 322), or co-written with the outbound mark on a unit a customer had (ruling 226).",
      wire_extras: ["allocations"],
    },
  },
  damaged_to_held: {
    from: "damaged",
    to: "held",
    outbound: {
      ...OUT,
      direction: "undo",
      label: "Undo damaged",
      section: "return",
      arms: { rental: arm("mark_damaged_undo"), sale: arm("sale_damaged_undo") },
      must_precede_forward: true,
      description: "The damage never happened: the units are back at the customer.",
    },
    inbound: {
      ...IN,
      direction: "undo",
      label: "Undo damaged",
      section: "send_back",
      arms: rentalOnly(arm("subrent_damaged_undo")),
      must_precede_forward: true,
      wire_extras: ["uid_out_of_service"],
      description: "The damage never happened: the hire's unit is stocked again.",
    },
  },
  held_to_cleaning: {
    from: "held",
    to: "cleaning",
    outbound: {
      ...OUT,
      direction: "forward",
      label: "Mark cleaning",
      section: "return",
      arms: rentalOnly(arm("mark_cleaning")),
      wire_extras: ["hires"],
      description: "Units come back needing cleaning: a return onto the arrival location, flagged cleaning by its custody.",
    },
    inbound: {
      ...IN,
      direction: "forward",
      label: "Mark cleaning",
      section: "send_back",
      arms: rentalOnly(arm("subrent_cleaning")),
      shelf_bound: true,
      description:
        "A subrented unit needs cleaning: the hire moves held → cleaning and stays open. Sent from the receipt for a unit on CFS's shelf (ruling 322), or co-written with the outbound mark on a unit a customer had (ruling 226).",
      wire_extras: ["allocations"],
    },
  },
  cleaning_to_held: {
    from: "cleaning",
    to: "held",
    outbound: {
      ...OUT,
      direction: "undo",
      label: "Undo cleaning",
      section: "return",
      arms: rentalOnly(arm("mark_cleaning_undo")),
      must_precede_forward: true,
      description: "The cleaning never happened: the units are back at the customer.",
    },
    inbound: {
      ...IN,
      direction: "undo",
      label: "Undo cleaning",
      section: "send_back",
      arms: rentalOnly(arm("subrent_cleaning_undo")),
      must_precede_forward: true,
      wire_extras: ["uid_out_of_service"],
      description: "The cleaning never happened: the hire's unit is stocked again.",
    },
  },
  held_to_maintenance: {
    from: "held",
    to: "maintenance",
    outbound: {
      ...OUT,
      direction: "forward",
      label: "Mark maintenance",
      section: "return",
      arms: rentalOnly(arm("mark_maintenance")),
      wire_extras: ["hires"],
      description: "Units come back needing maintenance: a return onto the arrival location, flagged maintenance by its custody.",
    },
    inbound: {
      ...IN,
      direction: "forward",
      label: "Mark maintenance",
      section: "send_back",
      arms: rentalOnly(arm("subrent_maintenance")),
      shelf_bound: true,
      description:
        "A subrented unit needs maintenance: the hire moves held → maintenance and stays open. Sent from the receipt for a unit on CFS's shelf (ruling 322), or co-written with the outbound mark on a unit a customer had (ruling 226).",
      wire_extras: ["allocations"],
    },
  },
  maintenance_to_held: {
    from: "maintenance",
    to: "held",
    outbound: {
      ...OUT,
      direction: "undo",
      label: "Undo maintenance",
      section: "return",
      arms: rentalOnly(arm("mark_maintenance_undo")),
      must_precede_forward: true,
      description: "The maintenance never happened: the units are back at the customer.",
    },
    inbound: {
      ...IN,
      direction: "undo",
      label: "Undo maintenance",
      section: "send_back",
      arms: rentalOnly(arm("subrent_maintenance_undo")),
      must_precede_forward: true,
      wire_extras: ["uid_out_of_service"],
      description: "The maintenance never happened: the hire's unit is stocked again.",
    },
  },
  // ── out of service found after the return ──
  ended_to_lost: {
    from: "ended",
    to: "lost",
    outbound: {
      ...OUT,
      direction: "forward",
      label: "Mark lost after return",
      section: "return",
      arms: rentalOnly(arm("mark_lost")),
      billable: true,
      wire_extras: ["hires", "allocations"],
      description: "A returned unit cannot be found: it leaves the shelf the return put it on.",
    },
    inbound: NO_INBOUND_AFTER_END,
  },
  lost_to_ended: {
    from: "lost",
    to: "ended",
    outbound: {
      ...OUT,
      direction: "undo",
      label: "Undo lost after return",
      section: "return",
      arms: rentalOnly(arm("mark_lost_undo")),
      must_precede_forward: true,
      flag_bound: "restores",
      description: "The shelf loss never happened: the unit goes back on the shelf it left.",
    },
    inbound: NO_INBOUND_AFTER_END,
  },
  ended_to_damaged: {
    from: "ended",
    to: "damaged",
    outbound: {
      ...OUT,
      direction: "forward",
      label: "Flag damaged",
      section: "return",
      arms: rentalOnly(arm("flag")),
      service: { from: "none", to: "damaged" },
      billable: true,
      flag_bound: "consumes",
      wire_extras: ["hires", "allocations"],
      description: "A returned unit is found broken. Flagged where it stands; it never leaves the shelf.",
    },
    inbound: NO_INBOUND_AFTER_END,
  },
  damaged_to_ended: {
    from: "damaged",
    to: "ended",
    outbound: {
      ...OUT,
      direction: "undo",
      label: "Clear damaged flag",
      section: "return",
      arms: rentalOnly(arm("flag")),
      service: { from: "damaged", to: "none" },
      must_precede_forward: true,
      flag_bound: "restores",
      description: "The shelf damage never happened: a clearing flag, and the unit stays where it is.",
    },
    inbound: NO_INBOUND_AFTER_END,
  },
  ended_to_cleaning: {
    from: "ended",
    to: "cleaning",
    outbound: {
      ...OUT,
      direction: "forward",
      label: "Flag cleaning",
      section: "return",
      arms: rentalOnly(arm("flag", "flag:cleaning")),
      service: { from: "none", to: "cleaning" },
      flag_bound: "consumes",
      wire_extras: ["hires", "allocations"],
      description: "A returned unit is found needing cleaning. Flagged where it stands; it never leaves the shelf.",
    },
    inbound: {
      ...IN,
      direction: "undo",
      label: "Undo return to supplier",
      section: "send_back",
      arms: rentalOnly(arm("return_to_supplier_undo", "return_to_supplier_undo:cleaning")),
      service: { from: "none", to: "cleaning" },
      wire_extras: ["uid_out_of_service"],
      description: "The return never happened: the unit is back on CFS's shelf in cleaning, and its record is open again.",
    },
  },
  cleaning_to_ended: {
    from: "cleaning",
    to: "ended",
    outbound: {
      ...OUT,
      direction: "undo",
      label: "Clear cleaning flag",
      section: "return",
      arms: rentalOnly(arm("flag", "flag:cleaning")),
      service: { from: "cleaning", to: "none" },
      must_precede_forward: true,
      flag_bound: "restores",
      description: "The shelf cleaning flag never happened: a clearing flag, and the unit stays where it is.",
    },
    inbound: {
      ...IN,
      direction: "forward",
      label: "Return to supplier",
      section: "send_back",
      arms: rentalOnly(arm("return_to_supplier", "return_to_supplier:cleaning")),
      service: { from: "cleaning", to: "none" },
      description:
        "A hired unit in cleaning goes back to its supplier as it is: the hire reads Sent back and its record closes as returned to supplier, with no charge expected (ruling 326).",
    },
  },
  ended_to_maintenance: {
    from: "ended",
    to: "maintenance",
    outbound: {
      ...OUT,
      direction: "forward",
      label: "Flag maintenance",
      section: "return",
      arms: rentalOnly(arm("flag", "flag:maintenance")),
      service: { from: "none", to: "maintenance" },
      flag_bound: "consumes",
      wire_extras: ["hires", "allocations"],
      description: "A returned unit is found needing maintenance. Flagged where it stands; it never leaves the shelf.",
    },
    inbound: {
      ...IN,
      direction: "undo",
      label: "Undo return to supplier",
      section: "send_back",
      arms: rentalOnly(arm("return_to_supplier_undo", "return_to_supplier_undo:maintenance")),
      service: { from: "none", to: "maintenance" },
      wire_extras: ["uid_out_of_service"],
      description: "The return never happened: the unit is back on CFS's shelf in maintenance, and its record is open again.",
    },
  },
  maintenance_to_ended: {
    from: "maintenance",
    to: "ended",
    outbound: {
      ...OUT,
      direction: "undo",
      label: "Clear maintenance flag",
      section: "return",
      arms: rentalOnly(arm("flag", "flag:maintenance")),
      service: { from: "maintenance", to: "none" },
      must_precede_forward: true,
      flag_bound: "restores",
      description: "The shelf maintenance flag never happened: a clearing flag, and the unit stays where it is.",
    },
    inbound: {
      ...IN,
      direction: "forward",
      label: "Return to supplier",
      section: "send_back",
      arms: rentalOnly(arm("return_to_supplier", "return_to_supplier:maintenance")),
      service: { from: "maintenance", to: "none" },
      description:
        "A hired unit in maintenance goes back to its supplier as it is: the hire reads Sent back and its record closes as returned to supplier, with no charge expected (ruling 326).",
    },
  },
  // ── a record reclassified among the three flag reasons (gap G3) ──
  // Made on the out-of-service record's PUT, never on the booking lever.
  damaged_to_cleaning: {
    from: "damaged",
    to: "cleaning",
    outbound: {
      ...OUT,
      direction: "forward",
      label: "Reclassify as cleaning",
      section: "service",
      arms: rentalOnly(arm("flag", "flag:cleaning")),
      service: { from: "damaged", to: "cleaning" },
      wire_allowed: false,
      description: "A damaged record is reclassified to cleaning: the booking moves damaged → cleaning in the same write.",
    },
    inbound: {
      ...IN,
      direction: "forward",
      label: "Reclassify as cleaning",
      section: "settle",
      arms: rentalOnly(arm("subrent_reclassify")),
      wire_allowed: false,
      description: "The hire's half of a record reclassified from damaged to cleaning, made on the record's PUT beside the order's booking.",
    },
  },
  damaged_to_maintenance: {
    from: "damaged",
    to: "maintenance",
    outbound: {
      ...OUT,
      direction: "forward",
      label: "Reclassify as maintenance",
      section: "service",
      arms: rentalOnly(arm("flag", "flag:maintenance")),
      service: { from: "damaged", to: "maintenance" },
      wire_allowed: false,
      description: "A damaged record is reclassified to maintenance: the booking moves damaged → maintenance in the same write.",
    },
    inbound: {
      ...IN,
      direction: "forward",
      label: "Reclassify as maintenance",
      section: "settle",
      arms: rentalOnly(arm("subrent_reclassify")),
      wire_allowed: false,
      description: "The hire's half of a record reclassified from damaged to maintenance, made on the record's PUT beside the order's booking.",
    },
  },
  cleaning_to_damaged: {
    from: "cleaning",
    to: "damaged",
    outbound: {
      ...OUT,
      direction: "forward",
      label: "Reclassify as damaged",
      section: "service",
      arms: rentalOnly(arm("flag", "flag:cleaning")),
      service: { from: "cleaning", to: "damaged" },
      // As the damaged rows: a record reclassified TO damaged may be billed.
      billable: true,
      wire_allowed: false,
      description: "A cleaning record is reclassified to damaged: the booking moves cleaning → damaged in the same write.",
    },
    inbound: {
      ...IN,
      direction: "forward",
      label: "Reclassify as damaged",
      section: "settle",
      arms: rentalOnly(arm("subrent_reclassify")),
      wire_allowed: false,
      description: "The hire's half of a record reclassified from cleaning to damaged, made on the record's PUT beside the order's booking.",
    },
  },
  cleaning_to_maintenance: {
    from: "cleaning",
    to: "maintenance",
    outbound: {
      ...OUT,
      direction: "forward",
      label: "Reclassify as maintenance",
      section: "service",
      arms: rentalOnly(arm("flag", "flag:cleaning")),
      service: { from: "cleaning", to: "maintenance" },
      wire_allowed: false,
      description: "A cleaning record is reclassified to maintenance: the booking moves cleaning → maintenance in the same write.",
    },
    inbound: {
      ...IN,
      direction: "forward",
      label: "Reclassify as maintenance",
      section: "settle",
      arms: rentalOnly(arm("subrent_reclassify")),
      wire_allowed: false,
      description: "The hire's half of a record reclassified from cleaning to maintenance, made on the record's PUT beside the order's booking.",
    },
  },
  maintenance_to_damaged: {
    from: "maintenance",
    to: "damaged",
    outbound: {
      ...OUT,
      direction: "forward",
      label: "Reclassify as damaged",
      section: "service",
      arms: rentalOnly(arm("flag", "flag:maintenance")),
      service: { from: "maintenance", to: "damaged" },
      // As the damaged rows: a record reclassified TO damaged may be billed.
      billable: true,
      wire_allowed: false,
      description: "A maintenance record is reclassified to damaged: the booking moves maintenance → damaged in the same write.",
    },
    inbound: {
      ...IN,
      direction: "forward",
      label: "Reclassify as damaged",
      section: "settle",
      arms: rentalOnly(arm("subrent_reclassify")),
      wire_allowed: false,
      description: "The hire's half of a record reclassified from maintenance to damaged, made on the record's PUT beside the order's booking.",
    },
  },
  maintenance_to_cleaning: {
    from: "maintenance",
    to: "cleaning",
    outbound: {
      ...OUT,
      direction: "forward",
      label: "Reclassify as cleaning",
      section: "service",
      // The slot is the first of `FLAG_SLOT_REASONS` (cleaning, maintenance) the step touches.
      arms: rentalOnly(arm("flag", "flag:cleaning")),
      service: { from: "maintenance", to: "cleaning" },
      wire_allowed: false,
      description: "A maintenance record is reclassified to cleaning: the booking moves maintenance → cleaning in the same write.",
    },
    inbound: {
      ...IN,
      direction: "forward",
      label: "Reclassify as cleaning",
      section: "settle",
      arms: rentalOnly(arm("subrent_reclassify")),
      wire_allowed: false,
      description: "The hire's half of a record reclassified from maintenance to cleaning, made on the record's PUT beside the order's booking.",
    },
  },
  // ── inbound only ──
  staged_to_damaged: {
    from: "staged",
    to: "damaged",
    outbound: NO_OUTBOUND_RECEIVED_DAMAGED,
    inbound: {
      ...IN,
      direction: "forward",
      label: "Received damaged",
      section: "receive",
      arms: both("receive_flag"),
      service: { from: "none", to: "damaged" },
      description: "A received unit is found damaged: flagged where it stands in staging.",
    },
  },
  damaged_to_staged: {
    from: "damaged",
    to: "staged",
    outbound: NO_OUTBOUND_RECEIVED_DAMAGED,
    inbound: {
      ...IN,
      direction: "undo",
      label: "Undo received damaged",
      section: "receive",
      arms: both("receive_flag"),
      service: { from: "damaged", to: "none" },
      wire_extras: ["uid_out_of_service"],
      partial_remainder: "staged_to_damaged",
      description: "The damage on receipt never happened: a clearing flag, and the unit stays where it is.",
    },
  },
  // ── an open stage ended (rulings 212, 226): the counterparty's part is finished ──
  damaged_to_damaged_settled: {
    from: "damaged",
    to: "damaged_settled",
    outbound: NO_OUTBOUND_DAMAGED_SETTLE,
    inbound: {
      ...IN,
      direction: "forward",
      label: "Settle damaged",
      section: "settle",
      arms: {
        rental: arm("return_to_supplier", "return_to_supplier:damaged"),
        sale: arm("purchase_return", "purchase_return:damaged"),
      },
      service: { from: "damaged", to: "none" },
      description:
        "A Buy unit that arrived damaged goes back to its vendor (ruling 248). A damaged rented unit is settled with the supplier and leaves CFS custody: not getting it back and returning it are one action (ruling 326). An exchange take-back marks the unit damaged first, as its own action (ruling 83).",
    },
  },
  damaged_settled_to_damaged: {
    from: "damaged_settled",
    to: "damaged",
    outbound: NO_OUTBOUND_DAMAGED_SETTLE,
    inbound: {
      ...IN,
      direction: "undo",
      label: "Undo settle",
      section: "settle",
      arms: {
        rental: arm("return_to_supplier_undo", "return_to_supplier_undo:damaged"),
        sale: arm("purchase_return_undo", "purchase_return_undo:damaged"),
      },
      service: { from: "none", to: "damaged" },
      wire_extras: ["uid_out_of_service"],
      description: "The settle never happened: the damaged unit is back at its record, still owed to the supplier.",
    },
  },
  lost_to_lost_unrecovered: {
    from: "lost",
    to: "lost_unrecovered",
    outbound: {
      ...OUT,
      direction: "forward",
      label: "Mark not recovered",
      section: "return",
      arms: both("mark_unrecovered"),
      description:
        "A lost unit is not coming back to this order: the booking closes. An owned unit's write-off is its own movement on the record (ruling 212).",
    },
    inbound: {
      ...IN,
      direction: "forward",
      label: "Settle lost",
      section: "settle",
      arms: rentalOnly(arm("return_to_supplier", "return_to_supplier:lost")),
      service: { from: "lost", to: "none" },
      description:
        "A lost rented unit is not coming back: it is settled with the supplier and leaves CFS custody. Sent from the order, the receipt or the record as one action, closing the customer's side in the same save (rulings 212, 320).",
    },
  },
  lost_unrecovered_to_lost: {
    from: "lost_unrecovered",
    to: "lost",
    outbound: {
      ...OUT,
      direction: "undo",
      label: "Undo not recovered",
      section: "return",
      arms: both("mark_unrecovered_undo"),
      description: "The unit is still being looked for: the booking holds it lost and open again.",
    },
    inbound: {
      ...IN,
      direction: "undo",
      label: "Undo settle",
      section: "settle",
      arms: rentalOnly(arm("return_to_supplier_undo", "return_to_supplier_undo:lost")),
      service: { from: "none", to: "lost" },
      wire_extras: ["uid_out_of_service"],
      description: "The settle never happened: the unit is back at its out-of-service record, still owed to the supplier.",
    },
  },
};

// ── Movement twins (ruling 221: a total record over the kind codes) ─

/**
 * One movement type's counterpart on the other ladder.
 *
 * - `{ twin }` — the other ladder writes this code for the same physical fact.
 *   Since W2 each pair is one type (ruling 222, `MOVEMENT_KINDS[code].type`).
 * - `{ one_ladder }` — only one ladder writes it, on purpose: the cause or the
 *   counterparty differs (a `KEPT_SEPARATE` id). Which ladder is the code's
 *   (`movementKindLadder`), never restated here.
 * - `{ no_ladder }` — not a booking movement at all (its type's contract
 *   forbids a booking).
 */
export type MovementTwin =
  | { twin: MovementKindCode; why: string }
  | { one_ladder: KeptSeparateId }
  | { no_ladder: string };

const CAUSE: MovementTwin = { one_ladder: "cause_carrying_movement_types" };
const NO_LADDER = (why: string): MovementTwin => ({ no_ladder: why });
const NO_STOCK_EVENT: MovementTwin = NO_LADDER("ownership and cost change with no order or purchase involved");
const NO_RECORD_EVENT: MovementTwin = NO_LADDER(
  "the event belongs to an out-of-service record or the shelf, never to a booking; a booking it touches is named in `sources[]`",
);

/**
 * **Every movement kind code's twin, or the reason it has none.** Keyed over
 * the frozen kind codes (`MOVEMENT_KIND_CODES`, `schemas/movement-kinds.ts`),
 * the W1 type strings, so the re-key in C5 moved no value. Each twin pair
 * shares one type (`MOVEMENT_KINDS[code].type`). `tests/custody-transitions.test.ts`
 * asserts each pair is symmetric and crosses ladders, and each class agrees with
 * the code's ladder.
 */
export const MOVEMENT_TWINS: Readonly<Record<MovementKindCode, MovementTwin>> = {
  // ── twins: one physical fact, written under two names ──
  prep: { twin: "put_away_undo", why: "both move units onto a staging location from a storage shelf (W2 `stage`)" },
  put_away_undo: { twin: "prep", why: "both move units onto a staging location from a storage shelf (W2 `stage`)" },
  unprep: { twin: "put_away", why: "both move units off a staging location onto a storage shelf (W2 `unstage`)" },
  put_away: { twin: "unprep", why: "both move units off a staging location onto a storage shelf (W2 `unstage`)" },
  rebook_out: { twin: "subrent_rebook_out", why: "units that stay put leave one booking for another" },
  subrent_rebook_out: { twin: "rebook_out", why: "units that stay put leave one booking for another" },
  rebook_in: { twin: "subrent_rebook_in", why: "units that stay put join a booking from another" },
  subrent_rebook_in: { twin: "rebook_in", why: "units that stay put join a booking from another" },
  row_move_out: { twin: "receipt_row_move_out", why: "a row's custody leaves it for another row of the same booking" },
  receipt_row_move_out: { twin: "row_move_out", why: "a row's custody leaves it for another row of the same booking" },
  row_move_in: { twin: "receipt_row_move_in", why: "a row's custody joins it from another row of the same booking" },
  receipt_row_move_in: { twin: "row_move_in", why: "a row's custody joins it from another row of the same booking" },
  transfer: { twin: "receipt_transfer", why: "one row's staged units move between staging locations (a restage)" },
  receipt_transfer: { twin: "transfer", why: "one row's staged units move between staging locations (a restage)" },
  flag: { twin: "receive_flag", why: "a unit is flagged out of service where it stands, without moving" },
  receive_flag: { twin: "flag", why: "a unit is flagged out of service where it stands, without moving" },
  back_in_service: { twin: "receipt_back_in_service", why: "one out-of-service unit is back in service on its record: the booking's half" },
  receipt_back_in_service: { twin: "back_in_service", why: "one out-of-service unit is back in service on its record: the booking's half" },
  back_in_service_undo: { twin: "receipt_back_in_service_undo", why: "one out-of-service unit is back in service on its record: the booking's half, taken back" },
  receipt_back_in_service_undo: { twin: "back_in_service_undo", why: "one out-of-service unit is back in service on its record: the booking's half, taken back" },
  // ── outbound only: the customer is the counterparty ──
  check_out: CAUSE,
  check_out_undo: CAUSE,
  check_in: CAUSE,
  check_in_undo: CAUSE,
  mark_lost: CAUSE,
  mark_lost_undo: CAUSE,
  mark_damaged: CAUSE,
  mark_damaged_undo: CAUSE,
  mark_cleaning: CAUSE,
  mark_cleaning_undo: CAUSE,
  mark_maintenance: CAUSE,
  mark_maintenance_undo: CAUSE,
  sale: CAUSE,
  sale_undo: CAUSE,
  sale_return: CAUSE,
  sale_return_undo: CAUSE,
  sale_lost: CAUSE,
  sale_lost_undo: CAUSE,
  sale_damaged: CAUSE,
  sale_damaged_undo: CAUSE,
  // W2 (ruling 212): an open loss closed. Its inbound counterpart is the supplier settle (`return_to_supplier`).
  mark_unrecovered: CAUSE,
  mark_unrecovered_undo: CAUSE,
  // ── inbound only: the supplier is the counterparty ──
  purchase: CAUSE,
  purchase_undo: CAUSE,
  subrent_in: CAUSE,
  subrent_in_undo: CAUSE,
  subrent_out: CAUSE,
  subrent_out_undo: CAUSE,
  return_to_supplier: CAUSE,
  return_to_supplier_undo: CAUSE,
  // W2 (ruling 226): the hire's half of a mark on a subrented unit. Whether these merge with the
  // sale_* custody-only marks into one W2 type is C12's call (ruling 222).
  subrent_lost: CAUSE,
  subrent_lost_undo: CAUSE,
  subrent_damaged: CAUSE,
  subrent_damaged_undo: CAUSE,
  subrent_cleaning: CAUSE,
  subrent_cleaning_undo: CAUSE,
  subrent_maintenance: CAUSE,
  subrent_maintenance_undo: CAUSE,
  subrent_reclassify: CAUSE,
  // C19: a Buy returned to its vendor, and what it posts.
  purchase_return: CAUSE,
  purchase_return_undo: CAUSE,
  return_write_down: CAUSE,
  return_write_down_undo: CAUSE,
  return_cost_difference: CAUSE,
  return_cost_difference_undo: CAUSE,
  return_leftover: CAUSE,
  return_leftover_undo: CAUSE,
  // ── no ladder: stock events with no booking ──
  opening_balance: NO_STOCK_EVENT,
  find: NO_STOCK_EVENT,
  make: NO_STOCK_EVENT,
  adjustment_increase: NO_STOCK_EVENT,
  adjustment_decrease: NO_STOCK_EVENT,
  trade_in: NO_STOCK_EVENT,
  write_off: NO_RECORD_EVENT,
  return_to_service: NO_RECORD_EVENT,
  send_away: NO_RECORD_EVENT,
  reclass_out: NO_LADDER("a unit moves between two products' ledgers; no booking is its subject"),
  reclass_in: NO_LADDER("a unit moves between two products' ledgers; no booking is its subject"),
  count_open: NO_LADDER("a stock count; no booking is its subject"),
  count_close: NO_LADDER("a stock count; no booking is its subject"),
  enroll: NO_LADDER("a serialized unit joins a product's roster; a booking it names is a place, never its subject"),
  unenroll: NO_LADDER("a serialized unit leaves a product's roster; a booking it names is a place, never its subject"),
};
