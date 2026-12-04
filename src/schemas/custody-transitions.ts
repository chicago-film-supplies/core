/**
 * **`CUSTODY_TRANSITIONS`: one rule table for both custody ladders, keyed by
 * stage transition** (custody unification rulings 221 and 236; W1 step C4,
 * `api-cloudrun/.claude/plans/custody-unification.md`).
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
 * (`wire_allowed`, `wire_pairing`, `must_precede_forward`, `flag_bound`,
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
 * The inbound marks are the hire's half of an outbound mark on a subrented unit
 * (ruling 226), so they are co-written by the outbound lever and never sent on
 * the inbound wire alone.
 *
 * A leaf module with TYPE-ONLY imports, as `schemas/custody-ladders.ts` is, so
 * the ladder table can hold {@link MOVEMENT_TWINS} as a value without a cycle.
 * Entries are literal data (the `SIDE_CONTRACTS` rule).
 *
 * @module
 */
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
  "held_to_maintenance",
  "maintenance_to_held",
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
  "held_to_maintenance",
  "maintenance_to_held",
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
 * (`allocations`, an outbound `uid_out_of_service`) is not listed.
 *
 * - `uid_location` — where a prep puts the units (`BookingAction`);
 * - `uid_credit_note` — the refund a sale return names (`BookingAction`; the
 *   lever then refuses it on any arm but `sale_return`);
 * - `uid_out_of_service` — the record an inbound undo consumes (`InboundBookingAction`);
 * - `serial_number` — a serial captured on a unit (`InboundBookingAction`).
 */
export type TransitionWireExtra = "uid_location" | "uid_credit_note" | "uid_out_of_service" | "serial_number";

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
   * `flag:{reason}` for a flag into or out of cleaning or maintenance, whose id
   * is its reason's own (`custodyMovementSlot`). Two actions on one row in one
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
   * elsewhere: an outbound reclassification on its record's PUT (the api's
   * `reclassifyOnBooking`), an inbound settle in the record's
   * `return_to_supplier` commit.
   */
  wire_allowed: boolean;
  /** A step that the wire accepts only in a request also carrying this one (ruling 83's take-back). */
  wire_pairing: CustodyTransitionId | null;
  /** Applied before every forward step in a save: an outbound loss-mark undo (`isLossUndo`). */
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
   * reserved units on the way (`expandCustodyOffer`, `custodyOfferSources`),
   * and an inbound exchange take-back marks stocked units damaged on the way to
   * settling them. A composite step is two rows and this pointer, never a third
   * row. `null` takes only units already at `from`.
   */
  draws_through: CustodyTransitionId | null;
  /** One sentence for a reader, and for the generated rung table. */
  description: string;
  /** What enforces the slot, in the propagation catalog's terms. */
  enforced_by: EnforcementRef[];
}

/** One stage transition: its two stages, its direction, and one slot per ladder. */
export interface CustodyTransition {
  /** The stage units leave. */
  from: CustodyStage;
  /** The stage units reach. */
  to: CustodyStage;
  /**
   * `undo` says the reverse step never happened. The reverse transition
   * (`{to}_to_{from}`) always exists and is the inverse, so no inverse field is
   * stored.
   */
  direction: "forward" | "undo";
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
  | "wire_pairing"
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
  wire_pairing: null,
  must_precede_forward: false,
  flag_bound: null,
  unnamed_units_allowed: false,
  wire_extras: [],
  partial_remainder: null,
  draws_through: null,
  enforced_by: [TEST],
};

/** Inbound behaviour defaults: nothing is billable, there is no flag allowance and no loss-undo ordering. */
const IN = OUT;

const NO_INBOUND_AFTER_END: TransitionNotApplicable = {
  not_applicable:
    "An inbound `ended` unit is back with its supplier, so nothing found after it is CFS's to record on the hire. A mark " +
    "co-writes the hire only while both ladders hold live custody (ruling 226), and an outbound unit flagged after its " +
    "return moves the hire from `held`.",
};
const NO_OUTBOUND_RECEIVED_DAMAGED: TransitionNotApplicable = {
  not_applicable:
    "A unit staged for an order is CFS's own and is found damaged on the SHELF: unprep plus a shelf out-of-service " +
    "record (gap G1, ruling 225), never a booking event.",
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
    direction: "forward",
    outbound: {
      ...OUT,
      label: "Prep",
      section: "prep",
      arms: both("prep"),
      wire_extras: ["uid_location"],
      description: "Move reserved units off their shelf to a staging location (the store's default staging location unless the operator picks another).",
    },
    inbound: {
      ...IN,
      label: "Receive",
      section: "receive",
      arms: { rental: arm("subrent_in"), sale: arm("purchase") },
      wire_extras: ["serial_number"],
      description: "Units arrive from the supplier into CFS staging. A Buy's units become CFS's here and carry their cost.",
    },
  },
  staged_to_committed: {
    from: "staged",
    to: "committed",
    direction: "undo",
    outbound: {
      ...OUT,
      label: "Unprep",
      section: "prep",
      arms: both("unprep"),
      unnamed_units_allowed: true,
      description: "Put prepped units back as merely reserved: they return from staging to the shelf they were prepped from.",
    },
    inbound: {
      ...IN,
      label: "Undo receipt",
      section: "receive",
      arms: { rental: arm("subrent_in_undo"), sale: arm("purchase_undo") },
      description: "A receipt that never happened: the units leave staging and are owed by the supplier again.",
    },
  },
  staged_to_held: {
    from: "staged",
    to: "held",
    direction: "forward",
    outbound: {
      ...OUT,
      label: "Check out",
      section: "checkout",
      arms: { rental: arm("check_out"), sale: arm("sale") },
      // The offer preps still-reserved units on the way (`expandCustodyOffer`).
      draws_through: "committed_to_staged",
      description: "Send prepped units to the customer. A sale's units leave CFS ownership here.",
    },
    inbound: {
      ...IN,
      label: "Put away",
      section: "put_away",
      arms: both("put_away"),
      description: "Received units move from staging onto a storage shelf, ready to go out.",
    },
  },
  held_to_staged: {
    from: "held",
    to: "staged",
    direction: "undo",
    outbound: {
      ...OUT,
      label: "Undo check-out",
      section: "checkout",
      arms: { rental: arm("check_out_undo"), sale: arm("sale_undo") },
      description: "A check-out that never happened: the units go back to the shelf they left.",
    },
    inbound: {
      ...IN,
      label: "Undo put-away",
      section: "put_away",
      arms: both("put_away_undo"),
      description: "A put-away that never happened: the units go back to the staging location they left.",
    },
  },
  held_to_ended: {
    from: "held",
    to: "ended",
    direction: "forward",
    outbound: {
      ...OUT,
      label: "Check in",
      section: "return",
      arms: { rental: arm("check_in"), sale: arm("sale_return") },
      flag_bound: "restores",
      wire_extras: ["uid_credit_note"],
      description: "Units come back from the customer onto the store's arrival location.",
    },
    inbound: {
      ...IN,
      label: "Send back",
      section: "send_back",
      arms: rentalOnly(arm("subrent_out")),
      description: "Rented units go back to the supplier off a CFS shelf.",
    },
  },
  ended_to_held: {
    from: "ended",
    to: "held",
    direction: "undo",
    outbound: {
      ...OUT,
      label: "Undo check-in",
      section: "return",
      arms: { rental: arm("check_in_undo"), sale: arm("sale_return_undo") },
      description: "A return that never happened: the units are back at the customer.",
    },
    inbound: {
      ...IN,
      label: "Undo send-back",
      section: "send_back",
      arms: rentalOnly(arm("subrent_out_undo")),
      description: "A send-back that never happened: the units are on the shelf they left.",
    },
  },
  // ── out of service at the holder ──
  held_to_lost: {
    from: "held",
    to: "lost",
    direction: "forward",
    outbound: {
      ...OUT,
      label: "Mark lost",
      section: "return",
      arms: { rental: arm("mark_lost"), sale: arm("sale_lost") },
      billable: true,
      description: "Units the customer had are lost. They move to this event's out-of-service record.",
    },
    inbound: {
      ...IN,
      label: "Mark lost",
      section: "settle",
      arms: rentalOnly(arm("subrent_lost")),
      wire_allowed: false,
      description: "A subrented unit a customer lost: the hire moves held → lost and stays open, still owed to the supplier. The hire's half of the outbound mark on a subrented unit (ruling 226), co-written by the outbound lever in the same commit.",
    },
  },
  lost_to_held: {
    from: "lost",
    to: "held",
    direction: "undo",
    outbound: {
      ...OUT,
      label: "Undo lost",
      section: "return",
      arms: { rental: arm("mark_lost_undo"), sale: arm("sale_lost_undo") },
      must_precede_forward: true,
      description:
        "The loss never happened. NOT a unit that was lost and turned up: that is return_to_service on the record, which moves the booking itself (ruling 212).",
    },
    inbound: {
      ...IN,
      label: "Undo lost",
      section: "settle",
      arms: rentalOnly(arm("subrent_lost_undo")),
      wire_allowed: false,
      description: "The loss never happened: the hire's unit is stocked again. A lost unit that turns up is return_to_service on the record, which moves the booking itself (ruling 212).",
    },
  },
  held_to_damaged: {
    from: "held",
    to: "damaged",
    direction: "forward",
    outbound: {
      ...OUT,
      label: "Mark damaged",
      section: "return",
      arms: { rental: arm("mark_damaged"), sale: arm("sale_damaged") },
      billable: true,
      description: "Units come back broken: a return onto the arrival location, flagged damaged by its custody.",
    },
    inbound: {
      ...IN,
      label: "Mark damaged",
      section: "settle",
      arms: rentalOnly(arm("subrent_damaged")),
      // On the wire only inside an exchange take-back, drawn by the settle (`damaged_to_damaged_settled`).
      wire_pairing: "committed_to_staged",
      description: "A subrented unit is damaged: the hire moves held → damaged and stays open, still owed to the supplier. The hire's half of the outbound mark on a subrented unit (ruling 226), co-written by the outbound lever in the same commit, or drawn by an exchange take-back.",
    },
  },
  damaged_to_held: {
    from: "damaged",
    to: "held",
    direction: "undo",
    outbound: {
      ...OUT,
      label: "Undo damaged",
      section: "return",
      arms: { rental: arm("mark_damaged_undo"), sale: arm("sale_damaged_undo") },
      must_precede_forward: true,
      description: "The damage never happened: the units are back at the customer.",
    },
    inbound: {
      ...IN,
      label: "Undo damaged",
      section: "settle",
      arms: rentalOnly(arm("subrent_damaged_undo")),
      wire_allowed: false,
      description: "The damage never happened: the hire's unit is stocked again.",
    },
  },
  held_to_cleaning: {
    from: "held",
    to: "cleaning",
    direction: "forward",
    outbound: {
      ...OUT,
      label: "Mark cleaning",
      section: "return",
      arms: rentalOnly(arm("mark_cleaning")),
      description: "Units come back needing cleaning: a return onto the arrival location, flagged cleaning by its custody.",
    },
    inbound: {
      ...IN,
      label: "Mark cleaning",
      section: "settle",
      arms: rentalOnly(arm("subrent_cleaning")),
      wire_allowed: false,
      description: "A subrented unit needs cleaning: the hire moves held → cleaning and stays open. The hire's half of the outbound mark on a subrented unit (ruling 226), co-written by the outbound lever in the same commit.",
    },
  },
  cleaning_to_held: {
    from: "cleaning",
    to: "held",
    direction: "undo",
    outbound: {
      ...OUT,
      label: "Undo cleaning",
      section: "return",
      arms: rentalOnly(arm("mark_cleaning_undo")),
      must_precede_forward: true,
      description: "The cleaning never happened: the units are back at the customer.",
    },
    inbound: {
      ...IN,
      label: "Undo cleaning",
      section: "settle",
      arms: rentalOnly(arm("subrent_cleaning_undo")),
      wire_allowed: false,
      description: "The cleaning never happened: the hire's unit is stocked again.",
    },
  },
  held_to_maintenance: {
    from: "held",
    to: "maintenance",
    direction: "forward",
    outbound: {
      ...OUT,
      label: "Mark maintenance",
      section: "return",
      arms: rentalOnly(arm("mark_maintenance")),
      description: "Units come back needing maintenance: a return onto the arrival location, flagged maintenance by its custody.",
    },
    inbound: {
      ...IN,
      label: "Mark maintenance",
      section: "settle",
      arms: rentalOnly(arm("subrent_maintenance")),
      wire_allowed: false,
      description: "A subrented unit needs maintenance: the hire moves held → maintenance and stays open. The hire's half of the outbound mark on a subrented unit (ruling 226), co-written by the outbound lever in the same commit.",
    },
  },
  maintenance_to_held: {
    from: "maintenance",
    to: "held",
    direction: "undo",
    outbound: {
      ...OUT,
      label: "Undo maintenance",
      section: "return",
      arms: rentalOnly(arm("mark_maintenance_undo")),
      must_precede_forward: true,
      description: "The maintenance never happened: the units are back at the customer.",
    },
    inbound: {
      ...IN,
      label: "Undo maintenance",
      section: "settle",
      arms: rentalOnly(arm("subrent_maintenance_undo")),
      wire_allowed: false,
      description: "The maintenance never happened: the hire's unit is stocked again.",
    },
  },
  // ── out of service found after the return ──
  ended_to_lost: {
    from: "ended",
    to: "lost",
    direction: "forward",
    outbound: {
      ...OUT,
      label: "Mark lost after return",
      section: "return",
      arms: rentalOnly(arm("mark_lost")),
      billable: true,
      description: "A returned unit cannot be found: it leaves the shelf the return put it on.",
    },
    inbound: NO_INBOUND_AFTER_END,
  },
  lost_to_ended: {
    from: "lost",
    to: "ended",
    direction: "undo",
    outbound: {
      ...OUT,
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
    direction: "forward",
    outbound: {
      ...OUT,
      label: "Flag damaged",
      section: "return",
      arms: rentalOnly(arm("flag")),
      service: { from: "none", to: "damaged" },
      billable: true,
      flag_bound: "consumes",
      description: "A returned unit is found broken. Flagged where it stands; it never leaves the shelf.",
    },
    inbound: NO_INBOUND_AFTER_END,
  },
  damaged_to_ended: {
    from: "damaged",
    to: "ended",
    direction: "undo",
    outbound: {
      ...OUT,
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
    direction: "forward",
    outbound: {
      ...OUT,
      label: "Flag cleaning",
      section: "return",
      arms: rentalOnly(arm("flag", "flag:cleaning")),
      service: { from: "none", to: "cleaning" },
      flag_bound: "consumes",
      description: "A returned unit is found needing cleaning. Flagged where it stands; it never leaves the shelf.",
    },
    inbound: NO_INBOUND_AFTER_END,
  },
  cleaning_to_ended: {
    from: "cleaning",
    to: "ended",
    direction: "undo",
    outbound: {
      ...OUT,
      label: "Clear cleaning flag",
      section: "return",
      arms: rentalOnly(arm("flag", "flag:cleaning")),
      service: { from: "cleaning", to: "none" },
      must_precede_forward: true,
      flag_bound: "restores",
      description: "The shelf cleaning flag never happened: a clearing flag, and the unit stays where it is.",
    },
    inbound: NO_INBOUND_AFTER_END,
  },
  ended_to_maintenance: {
    from: "ended",
    to: "maintenance",
    direction: "forward",
    outbound: {
      ...OUT,
      label: "Flag maintenance",
      section: "return",
      arms: rentalOnly(arm("flag", "flag:maintenance")),
      service: { from: "none", to: "maintenance" },
      flag_bound: "consumes",
      description: "A returned unit is found needing maintenance. Flagged where it stands; it never leaves the shelf.",
    },
    inbound: NO_INBOUND_AFTER_END,
  },
  maintenance_to_ended: {
    from: "maintenance",
    to: "ended",
    direction: "undo",
    outbound: {
      ...OUT,
      label: "Clear maintenance flag",
      section: "return",
      arms: rentalOnly(arm("flag", "flag:maintenance")),
      service: { from: "maintenance", to: "none" },
      must_precede_forward: true,
      flag_bound: "restores",
      description: "The shelf maintenance flag never happened: a clearing flag, and the unit stays where it is.",
    },
    inbound: NO_INBOUND_AFTER_END,
  },
  // ── a record reclassified among the three flag reasons (gap G3) ──
  // Made on the out-of-service record's PUT, never on the booking lever.
  damaged_to_cleaning: {
    from: "damaged",
    to: "cleaning",
    direction: "forward",
    outbound: {
      ...OUT,
      label: "Reclassify as cleaning",
      section: "service",
      arms: rentalOnly(arm("flag", "flag:cleaning")),
      service: { from: "damaged", to: "cleaning" },
      wire_allowed: false,
      description: "A damaged record is reclassified to cleaning: the booking moves damaged → cleaning in the same write.",
    },
    inbound: {
      ...IN,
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
    direction: "forward",
    outbound: {
      ...OUT,
      label: "Reclassify as maintenance",
      section: "service",
      arms: rentalOnly(arm("flag", "flag:maintenance")),
      service: { from: "damaged", to: "maintenance" },
      wire_allowed: false,
      description: "A damaged record is reclassified to maintenance: the booking moves damaged → maintenance in the same write.",
    },
    inbound: {
      ...IN,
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
    direction: "forward",
    outbound: {
      ...OUT,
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
    direction: "forward",
    outbound: {
      ...OUT,
      label: "Reclassify as maintenance",
      section: "service",
      arms: rentalOnly(arm("flag", "flag:cleaning")),
      service: { from: "cleaning", to: "maintenance" },
      wire_allowed: false,
      description: "A cleaning record is reclassified to maintenance: the booking moves cleaning → maintenance in the same write.",
    },
    inbound: {
      ...IN,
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
    direction: "forward",
    outbound: {
      ...OUT,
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
    direction: "forward",
    outbound: {
      ...OUT,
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
    direction: "forward",
    outbound: NO_OUTBOUND_RECEIVED_DAMAGED,
    inbound: {
      ...IN,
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
    direction: "undo",
    outbound: NO_OUTBOUND_RECEIVED_DAMAGED,
    inbound: {
      ...IN,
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
    direction: "forward",
    outbound: NO_OUTBOUND_DAMAGED_SETTLE,
    inbound: {
      ...IN,
      label: "Settle damaged",
      section: "settle",
      arms: rentalOnly(arm("return_to_supplier")),
      service: { from: "damaged", to: "none" },
      // On the wire only as an exchange take-back (ruling 83), which marks stocked units damaged on the way.
      wire_pairing: "committed_to_staged",
      draws_through: "held_to_damaged",
      description:
        "A damaged rented unit is settled with the supplier and leaves CFS custody. Otherwise made in the record's return_to_supplier commit.",
    },
  },
  damaged_settled_to_damaged: {
    from: "damaged_settled",
    to: "damaged",
    direction: "undo",
    outbound: NO_OUTBOUND_DAMAGED_SETTLE,
    inbound: {
      ...IN,
      label: "Undo settle",
      section: "settle",
      arms: rentalOnly(arm("return_to_supplier_undo")),
      service: { from: "none", to: "damaged" },
      wire_allowed: false,
      description: "The settle never happened: the damaged unit is back at its record, still owed to the supplier.",
    },
  },
  lost_to_lost_unrecovered: {
    from: "lost",
    to: "lost_unrecovered",
    direction: "forward",
    outbound: {
      ...OUT,
      label: "Mark not recovered",
      section: "return",
      arms: both("mark_unrecovered"),
      description:
        "A lost unit is not coming back to this order: the booking closes. An owned unit's write-off is its own movement on the record (ruling 212).",
    },
    inbound: {
      ...IN,
      label: "Settle lost",
      section: "settle",
      arms: rentalOnly(arm("return_to_supplier")),
      service: { from: "lost", to: "none" },
      wire_allowed: false,
      description:
        "A rented unit lost at a customer is settled with the supplier, in its record's return_to_supplier commit; it leaves CFS custody.",
    },
  },
  lost_unrecovered_to_lost: {
    from: "lost_unrecovered",
    to: "lost",
    direction: "undo",
    outbound: {
      ...OUT,
      label: "Undo not recovered",
      section: "return",
      arms: both("mark_unrecovered_undo"),
      description: "The unit is still being looked for: the booking holds it lost and open again.",
    },
    inbound: {
      ...IN,
      label: "Undo settle",
      section: "settle",
      arms: rentalOnly(arm("return_to_supplier_undo")),
      service: { from: "none", to: "lost" },
      wire_allowed: false,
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
