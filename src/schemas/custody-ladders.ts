/**
 * **`CUSTODY_LADDERS`: one table holding both custody ladders** (custody
 * unification rulings 219, 220, 224, 236; W1 step C3,
 * `api-cloudrun/.claude/plans/custody-unification-RECORD.md`).
 *
 * Both ladders, the outbound one (an order's bookings) and the inbound one (a
 * purchase's), are described here in ONE shape over ONE
 * stage vocabulary ({@link CUSTODY_STAGES}). Labels, places and ownership are
 * per ladder, so no stage name claims a place: `held` is a customer's hands on
 * the outbound ladder and a CFS shelf on the inbound one.
 *
 * ## What is derived from it
 *
 * Ownership ({@link stageOwned}), closure ({@link stageCloses}), live custody
 * ({@link stageLive}) and history ({@link stageIsHistory}) are DERIVED here, and
 * `tests/custody-ladders.test.ts` pins each equal to the pre-W2 answers on
 * every reachable cell, reading C1's frozen fixture (`rental` / `sale`) through
 * the retired-key map in `tests/helpers/custody-baseline.ts` (the table's own
 * `key_map` left core at W2 C10). Both ladders book the same two line types,
 * `rental` and `sale` (`BOOKING_TYPES`); a service books nothing (W2 C13).
 *
 * Both ladders' bookings are ONE collection, `bookings` (ruling 233): a
 * booking's `ladder` says which, and {@link CustodyLadder.source_collection}
 * ties it to the document it books.
 *
 * ⚠️ **The W2 meaning, since C10 step 5.** Ruling 212 opened `lost` on both
 * ladders and made `lost_unrecovered` its terminal twin; ruling 226 split
 * inbound `damaged` into the open claim and the terminal `damaged_settled`
 * (ruling 307). An open out-of-service stage is live inbound and not outbound,
 * stated per stage as `live` (`KEPT_SEPARATE.open_out_of_service_liveness`).
 * The four C1 cells those rulings changed are declared, with their rulings, in
 * `tests/helpers/custody-ruled.ts`; the ruling 237 literal
 * (`tests/custody-stage-table.test.ts`) is the oracle for every cell.
 *
 * ## What it does not hold
 *
 * The rule arms are `CUSTODY_TRANSITIONS` (`schemas/custody-transitions.ts`),
 * the only rule table since W2 C11. The status derivations over
 * {@link LadderStatusTraits}, {@link InitiatorStatusTraits} and
 * {@link INITIATOR_DERIVATION} are `deriveLadderStatus` /
 * `deriveInitiatorStatus` (`utils/custody-status.ts`). Since W2 C10 a booking's
 * stored breakdown keys ARE this table's stage names.
 *
 * 🔴 **A leaf module with TYPE-ONLY imports** (except the `Sided` registry and
 * the movement twins, themselves leaves): the status traits would otherwise cycle with
 * `schemas/order.ts`. Entries are literal tags, never functions (the
 * `SIDE_CONTRACTS` rule).
 *
 * @module
 */
import {
  CUSTODY_STAGES,
  type ChainStage,
  type CustodyStage,
  INBOUND_STAGE_LABELS,
  LADDER_CHAIN,
  type OffChainStage,
  OUTBOUND_STAGE_LABELS,
  PLAN_STAGES,
} from "./_breakdown.ts";
import type { BookingLadderFields, BookingSourceCollection, BookingTypeType } from "./_booking-types.ts";
import type { BookingStatusType } from "./booking.ts";
import type { OOSReasonType } from "./common.ts";
import type { Side } from "./side.ts";
import { KEPT_SEPARATE, type KeptSeparateId, type Sided, type SideDifference } from "./sided.ts";
import { MOVEMENT_TWINS, type MovementTwin } from "./custody-transitions.ts";
import type { BookingLadderType, PlaceKindType } from "./transaction.ts";
import type { MovementKindCode } from "./movement-kinds.ts";

// ── The stage vocabulary (ruling 220) ────────────────────────────────

// The stage vocabulary lives in the leaf module `_breakdown.ts`: the stored
// breakdown keys ARE the stages (W2 step C10), and a value import from here
// back into that module would be a cycle.
export {
  type ChainStage,
  CUSTODY_STAGES,
  type CustodyStage,
  CustodyStageEnum,
  INBOUND_STAGE_LABELS,
  LADDER_CHAIN,
  OFF_CHAIN_STAGES,
  type OffChainStage,
  OUTBOUND_STAGE_LABELS,
  PLAN_STAGES,
} from "./_breakdown.ts";

// ── Statuses (ruling 228; derived in C6) ─────────────────────────────

/** An initiator's status on either side (C6's `deriveInitiatorStatus`). */
export const INITIATOR_STATUSES: readonly ["draft", "quoted", "committed", "active", "complete", "canceled"] = [
  "draft",
  "quoted",
  "committed",
  "active",
  "complete",
  "canceled",
];
/** One {@link INITIATOR_STATUSES} member. */
export type InitiatorStatus = typeof INITIATOR_STATUSES[number];

/** A ladder status's traits. */
export interface LadderStatusTraits {
  /** The operator-facing label on this ladder. */
  label: string;
}

/**
 * An initiator status's traits (ruling 228). The purchase's live only here;
 * the order's `ORDER_STATUS_TRAITS` carries more and DERIVES these four from
 * the outbound row (`schemas/order.ts`), so the two cannot disagree.
 */
export interface InitiatorStatusTraits {
  /** The operator-facing label on this side. */
  label: string;
  /** An operator sets it; otherwise it is read off the bookings. */
  authored: boolean;
  /** What a booking at this status puts into availability: demand (outbound), supply (inbound), or nothing. */
  creates: "demand" | "supply" | null;
  /** Where a booking's unstarted units sit; `null` books no plan (custody stays). */
  plan_stage: "quoted" | "committed" | null;
  /** The status a fresh booking takes; `null` writes none. */
  booking_status: BookingStatusType | null;
}

// ── Sections (ruling 252) ────────────────────────────────────────────

/**
 * **The custody page's WORK sections, on both ladders**: each owns one forward
 * chain step an operator sends (`committed → staged`, `staged → held`,
 * `held → ended`), and draws one column pair on the page. A card's next action
 * is one of these.
 *
 * ⚠️ The section ids are per LADDER (Prep vs Receive), unlike the stages: a
 * section names the operator's task, and the two ladders' tasks differ in kind
 * (prep a delivery vs receive a delivery). The step they own is the same.
 */
export const CUSTODY_WORK_SECTIONS: readonly ["prep", "checkout", "return", "receive", "put_away", "send_back"] = [
  "prep",
  "checkout",
  "return",
  "receive",
  "put_away",
  "send_back",
];
/** One {@link CUSTODY_WORK_SECTIONS} member. */
export type CustodyWorkSection = typeof CUSTODY_WORK_SECTIONS[number];

/** The out-of-service sections: they own only off-chain steps and draw no columns. */
export const CUSTODY_SERVICE_SECTIONS: readonly ["service", "settle"] = ["service", "settle"];
/** One {@link CUSTODY_SERVICE_SECTIONS} member. */
export type CustodyServiceSection = typeof CUSTODY_SERVICE_SECTIONS[number];

/** A section a ladder lists (`CustodyLadder.sections`) and a transition arm names. */
export type LadderSectionId = CustodyWorkSection | CustodyServiceSection;

/**
 * **Every section a custody page can stand at, on both ladders** (ruling 252;
 * it replaced the outbound-only `FULFILLMENT_STAGES`): the page's two ends,
 * `quoted` (before any work) and `complete` (nothing left), around every
 * ladder's sections.
 *
 * Closed both ways: a ladder's `sections`, its `section_labels` and every
 * transition arm's `section` are typed off it, so an unknown section does not
 * compile, and `tests/custody-sections.test.ts` fails on a member no ladder
 * uses or two ladders share.
 */
export const CUSTODY_SECTIONS: readonly [
  "quoted",
  "prep",
  "checkout",
  "return",
  "receive",
  "put_away",
  "send_back",
  "service",
  "settle",
  "complete",
] = ["quoted", "prep", "checkout", "return", "receive", "put_away", "send_back", "service", "settle", "complete"];
/** One {@link CUSTODY_SECTIONS} member. */
export type CustodySection = typeof CUSTODY_SECTIONS[number];

const _sectionParity: _Both<CustodySection, "quoted" | "complete" | LadderSectionId> = true;
void _sectionParity;

// ── The per-ladder shape ─────────────────────────────────────────────

/** One stage's entry on one ladder (ruling 219: per stage name). */
export interface StageEntry {
  /** The operator-facing label on this ladder. */
  label: string;
  /**
   * **The kinds of place a unit at this stage can be in on this ladder** — a
   * subset of `PLACE_KINDS`, and the ONE statement of it: the movement contract
   * check, `custodyPlaces` and the custody chain all read it through
   * `placeKindsForCustodyKey` (`schemas/transaction.ts`). It replaced two
   * per-ladder tables that said the same thing a second and third time.
   *
   * Location is a total function: every unit is in exactly one kind of place,
   * read off its stage and ladder. Where a stage names two, the movement's
   * contract picks one: an outbound `held` is a `bookings` place for a rental
   * and `outside` for a sale (a sold unit left ownership and is nowhere); an
   * inbound `held` is a CFS shelf, a unit out on an order's booking, or one
   * flagged on a record.
   *
   * 🔴 **`damaged` is a STATE and `lost` is a PLACE, and they are not symmetric
   * however much the two keys look alike.** A damaged (cleaning, maintenance)
   * unit is ON A SHELF: physically present and merely not available, which is
   * what lets an operator write a broken unit off from the shelf. A lost unit
   * is off the shelves and at its out-of-service record, pending a resolution.
   * So `quantity_out_of_service` cannot be read off a movement ENDPOINT alone:
   * a damaged unit never touches an `out-of-service` place
   * (`deriveServiceQuantities`, `utils/movements.ts`).
   */
  building_place: readonly PlaceKindType[];
  /**
   * Off-chain stages only: whether units here are terminal. `null` on a chain
   * stage, whose closure is ordinal ({@link LineTypeEntry.ends_at}).
   */
  closes: boolean | null;
  /**
   * Off-chain stages only: whether units here are LIVE custody, which an edit
   * must keep and a cancel must refuse over. `null` on a chain stage, whose
   * liveness is ordinal (strictly past the plan, before `ends_at`). The ladders
   * differ on the open stages (`KEPT_SEPARATE.open_out_of_service_liveness`):
   * an outbound `lost` unit is in nobody's hands (ruling 212), while a
   * subrented unit marked lost, damaged, cleaning or maintenance still supplies
   * and is still owed (ruling 293).
   */
  live: boolean | null;
  /** The out-of-service reason this stage records, or `null`. */
  reason: OOSReasonType | null;
  /** Whether a unit here has been settled with the supplier (inbound only). */
  supplier_settles: boolean;
  /**
   * Off-chain stages only: the chain stage its units come off, whose ownership
   * they keep unless {@link LineTypeEntry.owns_override} says otherwise. `null`
   * on a chain stage.
   */
  origin: ChainStage | null;
  /**
   * Where units here go when their out-of-service record returns them to
   * service (rulings 212, 325, 330), the default first; `[]` where that does
   * not move the booking. A found unit is `ended` on its order (the customer's
   * part is over) and `held` on its hire (CFS has it again); every other
   * outbound reason already closed the booking, which stays. An inbound
   * `damaged` unit that was RECEIVED damaged goes back to `staged`, where the
   * receipt put it. Written as a `back_in_service` movement, never a step.
   */
  back_in_service: readonly ChainStage[];
  /**
   * Off-chain stages only: whether a unit here is, or may yet be, gone for good,
   * so its initiator cannot be canceled (rulings 212, 347): lost or damaged, open
   * or ended. A unit only in cleaning or maintenance came back. `null` on a
   * chain stage, whose answer is ordinal ({@link stageBlocksCancel}).
   */
  gone: boolean | null;
}

/** One ownership edge (ruling 224): crossing `from → to` sets whether CFS owns the units. */
export interface OwnershipEdge {
  /** The chain stage before the edge. */
  from: ChainStage;
  /** The chain stage after it: every chain stage at or past it takes {@link owns}. */
  to: ChainStage;
  /** Whether CFS owns the units past the edge. */
  owns: boolean;
}

/** One line type's entry on one ladder (ruling 219: per line type). */
export interface LineTypeEntry {
  /** The operator-facing label on this ladder (Buy, Subrent, …). */
  label: string;
  /** The chain stage at and past which a unit is terminal for this line type. */
  ends_at: ChainStage;
  /** Whether CFS owns the units before any edge. */
  owns_initially: boolean;
  /** The ownership edges, in chain order (ruling 224). */
  transfers_at: readonly OwnershipEdge[];
  /** Off-chain stages whose ownership today differs from their origin's (ruling 224: inbound Buy owns `damaged`, not `lost`). */
  owns_override: Readonly<Partial<Record<OffChainStage, boolean>>>;
}

/** One ladder. */
export interface CustodyLadder {
  /** The side whose documents book on this ladder (tested as a bijection). */
  side: Side;
  /**
   * The collection whose documents book on this ladder: a booking's
   * `source.collection` (ruling 233). One collection holds both ladders'
   * bookings, so this is what ties a booking's `ladder` to the document it names.
   */
  source_collection: BookingSourceCollection;
  /**
   * The fields a booking on this ladder states that the other ladder's does not
   * (W2 C13): an order's booking copies its order's `subject` and
   * `organization`, reports a `shortage`, and may carry CRMS ids; a purchase's
   * states none of them. `checkBookingLadder` reads this cell.
   */
  booking_fields: BookingLadderFields;
  /** Every stage, total over {@link CUSTODY_STAGES}. */
  stages: Readonly<Record<CustodyStage, StageEntry>>;
  /** Every line type, total over {@link BookingTypeType}: both ladders book the same two. */
  line_types: Readonly<Record<BookingTypeType, LineTypeEntry>>;
  /** The rules' menu groups, in order (ruling 236 names the rule field `section`). */
  sections: readonly LadderSectionId[];
  /**
   * Each section's operator-facing name, as the custody page heads its column
   * pair (Prep / Receive). Total over {@link sections}; the page's two ends,
   * `quoted` and `complete`, are named by `sectionLabel`
   * (`utils/custody-sections.ts`).
   */
  section_labels: Readonly<Partial<Record<LadderSectionId, string>>>;
  /** The stage a staging location holds. */
  staging: CustodyStage;
  /**
   * Whether the unit roster names this ladder's bookings. An outbound booking's
   * units are `prepped` or `out` on it; a received unit is on a shelf, at a
   * record, or out on an OUTBOUND booking, so the roster never names an
   * inbound one. Read by `foldRosterUnits` (`utils/units.ts`), so a movement
   * on a ladder the roster does not name only checks its units are on it.
   */
  roster_names_bookings: boolean;
  /** The booking statuses' traits on this ladder. */
  statuses: Readonly<Record<BookingStatusType, LadderStatusTraits>>;
  /** The initiator statuses' traits on this ladder's side. */
  initiator_statuses: Readonly<Record<InitiatorStatus, InitiatorStatusTraits>>;
}

/** The table's shape: one entry per ladder, plus the cross-ladder sections. */
export interface CustodyLadders {
  /** An order's ladder. */
  outbound: CustodyLadder;
  /** A purchase's ladder. */
  inbound: CustodyLadder;
  /**
   * Every movement type's counterpart on the other ladder, or why it has none
   * (`MOVEMENT_TWINS`, `schemas/custody-transitions.ts`; ruling 221).
   */
  twins: Readonly<Record<MovementKindCode, MovementTwin>>;
  /** Every decision not to unify the sides, with its reason (`KEPT_SEPARATE`, `schemas/sided.ts`). */
  kept_separate: Readonly<Record<KeptSeparateId, SideDifference>>;
  /** How each side's initiator status reads an empty or kept-only booking set ({@link INITIATOR_DERIVATION}). */
  initiator_derivation: Sided<InitiatorDerivationCase, InitiatorDerivationRule>;
}

// ── How an initiator status reads its bookings (ruling 228) ──────────

/**
 * The two booking sets on which an initiator status cannot be read off custody
 * phases the usual way:
 *
 * - `books_nothing` — the initiator has no booking at all;
 * - `kept_alone` — every booking it has is KEPT (`quantity_ordered: 0`).
 */
export type InitiatorDerivationCase = "books_nothing" | "kept_alone";

/**
 * What a derived (non-standing) initiator status reads on a case:
 *
 * - `stands` — the stored status stands: there is no work to read a phase off;
 * - `complete` — the initiator is complete;
 * - `counts` — the bookings are read like any others.
 */
export type InitiatorDerivationRule = "stands" | "complete" | "counts";

/**
 * **How an initiator status reads an empty or kept-only booking set**, as
 * table cells rather than a branch in `deriveInitiatorStatus`
 * (`@cfs/core/utils/custody-status`). Both sides answer the same since the W2
 * cutover (ruling 228):
 *
 * - `books_nothing` → `complete`: ruling 61's auto-complete is the shared rule.
 *   An initiator whose committed plan books nothing (fees and surcharges; AP
 *   Charges) has no custody to wait on.
 * - `kept_alone` → `stands`: kept bookings never complete an initiator on
 *   their own (api-cloudrun#1147). A kept booking is custody the operator took
 *   OUT of the plan, so it says nothing about the plan's phase.
 *
 * Until W2 the order kept its stored status on both cases and the purchase
 * completed on the first and counted kept bookings on the second; those were
 * declared gaps. A new difference here is a `Sided` cell with its reason.
 */
export const INITIATOR_DERIVATION: Sided<InitiatorDerivationCase, InitiatorDerivationRule> = {
  books_nothing: { same: "complete" },
  kept_alone: { same: "stands" },
};

// ── Which initiator statuses an operator writes (ruling 228) ─────────

/**
 * The statuses an operator sets directly, on either side: the initiator
 * statuses whose trait is `authored` on both ladders. `active` and `complete`
 * are read off the bookings ({@link INITIATOR_COMPUTED_STATUSES}) and never
 * accepted from a manual write. Pinned against the traits in
 * `tests/custody-status.test.ts`.
 */
export const INITIATOR_USER_STATUSES: readonly ["draft", "quoted", "committed", "canceled"] = [
  "draft",
  "quoted",
  "committed",
  "canceled",
];
/** One {@link INITIATOR_USER_STATUSES} member. */
export type InitiatorUserStatus = typeof INITIATOR_USER_STATUSES[number];

/**
 * The statuses an initiator may be CREATED in, on either side: the plan
 * statuses (stock campaign gap G5; ruling 228 gives a purchase `draft` and an
 * RFQ's `quoted`). `canceled` is authored but never a create.
 */
export const INITIATOR_CREATE_STATUSES: readonly ["draft", "quoted", "committed"] = ["draft", "quoted", "committed"];
/** One {@link INITIATOR_CREATE_STATUSES} member. */
export type InitiatorCreateStatus = typeof INITIATOR_CREATE_STATUSES[number];

/** The statuses read off the bookings, never written by an operator: the statuses that are not `authored`. */
export const INITIATOR_COMPUTED_STATUSES: readonly ["active", "complete"] = ["active", "complete"];
/** One {@link INITIATOR_COMPUTED_STATUSES} member. */
export type InitiatorComputedStatus = typeof INITIATOR_COMPUTED_STATUSES[number];

/**
 * The statuses an operator can move an initiator to from `current`, on either
 * side: the user-settable set minus the current status.
 *
 * From a computed status only ONE manual move exists: `active → canceled`
 * (stock campaign decision 13, owner 2026-10-08). It is legal as a
 * TRANSITION; whether this initiator may take it is its cancel refusal's
 * question (`cancelRefusal`), which refuses while any
 * booking still holds live custody. `complete` has none: a complete initiator
 * reopens through an edit, never a status write.
 */
export function initiatorStatusTransitions(current: InitiatorStatus): InitiatorUserStatus[] {
  if (current === "active") return ["canceled"];
  if ((INITIATOR_COMPUTED_STATUSES as readonly string[]).includes(current)) return [];
  return INITIATOR_USER_STATUSES.filter((s) => s !== current);
}

/**
 * Server-side gate for an initiator status write, on either side.
 * `source: "manual"` accepts only {@link initiatorStatusTransitions};
 * `source: "propagation"` trusts the booking write path that sets `active` or
 * `complete`.
 */
export function isValidInitiatorStatusTransition(
  prev: InitiatorStatus,
  next: InitiatorStatus,
  source: "manual" | "propagation",
): boolean {
  if (prev === next) return true;
  if (source === "propagation") return true;
  return (initiatorStatusTransitions(prev) as readonly string[]).includes(next);
}

// ── The table ────────────────────────────────────────────────────────

/** Shared off-chain entries. */
const OOS = {
  lost: { reason: "lost", origin: "held" },
  damaged: { reason: "damaged" },
  cleaning: { reason: "cleaning", origin: "held" },
  maintenance: { reason: "maintenance", origin: "held" },
  lost_unrecovered: { reason: "lost", origin: "held" },
  damaged_settled: { reason: "damaged" },
} as const;

/** A line that leaves CFS ownership at the hand-off and re-enters it only on a return (`ownsKey`'s non-collection arm). */
const SOLD_OUTBOUND: Omit<LineTypeEntry, "label"> = {
  ends_at: "held",
  owns_initially: true,
  transfers_at: [
    { from: "staged", to: "held", owns: false },
    { from: "held", to: "ended", owns: true },
  ],
  owns_override: {},
};

/**
 * **The one table** (ruling 219). Values are literal tags; the predicates
 * below derive from them.
 */
export const CUSTODY_LADDERS: CustodyLadders = {
  outbound: {
    side: "receivable",
    source_collection: "orders",
    booking_fields: { required: ["shortage", "subject", "organization"], optional: ["crms_id", "crms_product_id"] },
    stages: {
      quoted: { gone: null, back_in_service: [], label: OUTBOUND_STAGE_LABELS.quoted, building_place: ["locations"], closes: null, live: null, reason: null, supplier_settles: false, origin: null },
      committed: { gone: null, back_in_service: [], label: OUTBOUND_STAGE_LABELS.committed, building_place: ["locations"], closes: null, live: null, reason: null, supplier_settles: false, origin: null },
      transit_to_holder: { gone: null, back_in_service: [], label: OUTBOUND_STAGE_LABELS.transit_to_holder, building_place: ["bookings", "outside"], closes: null, live: null, reason: null, supplier_settles: false, origin: null },
      staged: { gone: null, back_in_service: [], label: OUTBOUND_STAGE_LABELS.staged, building_place: ["locations"], closes: null, live: null, reason: null, supplier_settles: false, origin: null },
      held: { gone: null, back_in_service: [], label: OUTBOUND_STAGE_LABELS.held, building_place: ["bookings", "outside"], closes: null, live: null, reason: null, supplier_settles: false, origin: null },
      transit_to_owner: { gone: null, back_in_service: [], label: OUTBOUND_STAGE_LABELS.transit_to_owner, building_place: ["bookings", "outside"], closes: null, live: null, reason: null, supplier_settles: false, origin: null },
      ended: { gone: null, back_in_service: [], label: OUTBOUND_STAGE_LABELS.ended, building_place: ["locations"], closes: null, live: null, reason: null, supplier_settles: false, origin: null },
      // Ruling 212: a lost unit may still turn up, so `lost` holds its booking OPEN. It is
      // not live custody, because nobody holds it. `lost_unrecovered` is the end.
      lost: { gone: true, back_in_service: ["ended"], label: OUTBOUND_STAGE_LABELS.lost, building_place: ["out-of-service"], closes: false, live: false, supplier_settles: false, ...OOS.lost },
      // A damaged, dirty or worn unit is back in CFS's hands: the booking closes while its record stays open.
      damaged: { gone: true, back_in_service: [], label: OUTBOUND_STAGE_LABELS.damaged, building_place: ["locations"], closes: true, live: false, supplier_settles: false, reason: "damaged", origin: "held" },
      cleaning: { gone: false, back_in_service: [], label: OUTBOUND_STAGE_LABELS.cleaning, building_place: ["locations"], closes: true, live: false, supplier_settles: false, ...OOS.cleaning },
      maintenance: { gone: false, back_in_service: [], label: OUTBOUND_STAGE_LABELS.maintenance, building_place: ["locations"], closes: true, live: false, supplier_settles: false, ...OOS.maintenance },
      lost_unrecovered: {
        gone: true,
        back_in_service: [],
        label: OUTBOUND_STAGE_LABELS.lost_unrecovered,
        building_place: ["out-of-service", "outside"],
        closes: true,
        live: false,
        supplier_settles: false,
        ...OOS.lost_unrecovered,
      },
      // Ruling 307: in the shared vocabulary, reached by no outbound step.
      damaged_settled: {
        gone: true,
        back_in_service: [],
        label: OUTBOUND_STAGE_LABELS.damaged_settled,
        building_place: ["outside"],
        closes: true,
        live: false,
        supplier_settles: false,
        ...OOS.damaged_settled,
        origin: "held",
      },
    },
    line_types: {
      rental: { label: "Rental", ends_at: "ended", owns_initially: true, transfers_at: [], owns_override: {} },
      sale: { label: "Sale", ...SOLD_OUTBOUND },
    },
    sections: ["prep", "checkout", "return", "service"],
    section_labels: { prep: "Prep", checkout: "Check Out", return: "Return", service: "Service" },
    staging: "staged",
    roster_names_bookings: true,
    statuses: {
      quoted: { label: "Quoted" },
      committed: { label: "Reserved" },
      part_staged: { label: "Part-prepped" },
      staged: { label: "Prepped" },
      active: { label: "Active" },
      complete: { label: "Complete" },
    },
    initiator_statuses: {
      draft: { label: "Draft", authored: true, creates: null, plan_stage: null, booking_status: null },
      quoted: { label: "Quoted", authored: true, creates: "demand", plan_stage: "quoted", booking_status: "quoted" },
      committed: { label: "Reserved", authored: true, creates: "demand", plan_stage: "committed", booking_status: "committed" },
      active: { label: "Active", authored: false, creates: "demand", plan_stage: "committed", booking_status: "active" },
      complete: { label: "Complete", authored: false, creates: "demand", plan_stage: "committed", booking_status: "complete" },
      canceled: { label: "Canceled", authored: true, creates: null, plan_stage: null, booking_status: null },
    },
  },
  inbound: {
    side: "payable",
    source_collection: "purchases",
    booking_fields: { required: [], optional: [] },
    stages: {
      quoted: { gone: null, back_in_service: [], label: INBOUND_STAGE_LABELS.quoted, building_place: ["outside"], closes: null, live: null, reason: null, supplier_settles: false, origin: null },
      committed: { gone: null, back_in_service: [], label: INBOUND_STAGE_LABELS.committed, building_place: ["outside"], closes: null, live: null, reason: null, supplier_settles: false, origin: null },
      transit_to_holder: { gone: null, back_in_service: [], label: INBOUND_STAGE_LABELS.transit_to_holder, building_place: ["outside"], closes: null, live: null, reason: null, supplier_settles: false, origin: null },
      staged: { gone: null, back_in_service: [], label: INBOUND_STAGE_LABELS.staged, building_place: ["locations"], closes: null, live: null, reason: null, supplier_settles: false, origin: null },
      held: {
        gone: null,
        back_in_service: [],
        label: INBOUND_STAGE_LABELS.held,
        // A stocked unit may go out on an outbound booking or be flagged on a record.
        building_place: ["locations", "bookings", "out-of-service"],
        closes: null,
        live: null,
        reason: null,
        supplier_settles: false,
        origin: null,
      },
      transit_to_owner: { gone: null, back_in_service: [], label: INBOUND_STAGE_LABELS.transit_to_owner, building_place: ["outside"], closes: null, live: null, reason: null, supplier_settles: false, origin: null },
      ended: { gone: null, back_in_service: [], label: INBOUND_STAGE_LABELS.ended, building_place: ["outside"], closes: null, live: null, reason: null, supplier_settles: false, origin: null },
      // Rulings 212, 226, 293: every out-of-service stage is OPEN on this ladder, and live
      // custody (the unit still supplies and is still owed), until its supplier is settled.
      lost: { gone: true, back_in_service: ["held"], label: INBOUND_STAGE_LABELS.lost, building_place: ["out-of-service"], closes: false, live: true, supplier_settles: false, ...OOS.lost },
      // A unit received broken (a vendor claim, ruling 225) or a subrented unit marked
      // damaged. Its settle moves it to `damaged_settled` (ruling 226).
      damaged: {
        gone: true,
        back_in_service: ["held", "staged"],
        label: INBOUND_STAGE_LABELS.damaged,
        building_place: ["locations"],
        closes: false,
        live: true,
        supplier_settles: false,
        reason: "damaged",
        origin: "staged",
      },
      cleaning: { gone: false, back_in_service: ["held"], label: INBOUND_STAGE_LABELS.cleaning, building_place: ["locations"], closes: false, live: true, supplier_settles: false, ...OOS.cleaning },
      maintenance: { gone: false, back_in_service: ["held"], label: INBOUND_STAGE_LABELS.maintenance, building_place: ["locations"], closes: false, live: true, supplier_settles: false, ...OOS.maintenance },
      lost_unrecovered: {
        gone: true,
        back_in_service: [],
        label: INBOUND_STAGE_LABELS.lost_unrecovered,
        building_place: ["outside"],
        closes: true,
        live: false,
        supplier_settles: true,
        ...OOS.lost_unrecovered,
      },
      damaged_settled: {
        gone: true,
        back_in_service: [],
        label: INBOUND_STAGE_LABELS.damaged_settled,
        building_place: ["outside"],
        closes: true,
        live: false,
        supplier_settles: true,
        ...OOS.damaged_settled,
        origin: "staged",
      },
    },
    line_types: {
      sale: {
        label: "Buy",
        ends_at: "held",
        owns_initially: false,
        // Out again at `held → ended`: a Buy returned to its vendor (ruling 227).
        transfers_at: [
          { from: "committed", to: "staged", owns: true },
          { from: "held", to: "ended", owns: false },
        ],
        // A settled unit has left with its supplier. A Buy's settle is its return to the
        // vendor (ruling 248), so neither settled stage is owned.
        owns_override: { lost_unrecovered: false, damaged_settled: false },
      },
      rental: { label: "Subrent", ends_at: "ended", owns_initially: false, transfers_at: [], owns_override: {} },
    },
    sections: ["receive", "put_away", "send_back", "settle"],
    section_labels: { receive: "Receive", put_away: "Put Away", send_back: "Send Back", settle: "Settle" },
    staging: "staged",
    roster_names_bookings: false,
    statuses: {
      quoted: { label: "Draft" },
      committed: { label: "Ordered" },
      part_staged: { label: "Part-received" },
      staged: { label: "Received" },
      active: { label: "Active" },
      complete: { label: "Complete" },
    },
    initiator_statuses: {
      draft: { label: "Draft", authored: true, creates: null, plan_stage: null, booking_status: null },
      quoted: { label: "Quoted", authored: true, creates: null, plan_stage: "quoted", booking_status: "quoted" },
      committed: { label: "Ordered", authored: true, creates: "supply", plan_stage: "committed", booking_status: "committed" },
      active: { label: "Active", authored: false, creates: "supply", plan_stage: "committed", booking_status: "active" },
      complete: { label: "Complete", authored: false, creates: "supply", plan_stage: "committed", booking_status: "complete" },
      canceled: { label: "Canceled", authored: true, creates: null, plan_stage: null, booking_status: null },
    },
  },
  twins: MOVEMENT_TWINS,
  kept_separate: KEPT_SEPARATE,
  initiator_derivation: INITIATOR_DERIVATION,
};

// Compile-time guards: the vocabulary is the chain plus the off-chain stages, both ways.
type _Both<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _stageParity: [
  _Both<ChainStage | OffChainStage, CustodyStage>,
  _Both<Extract<ChainStage, OffChainStage>, never>,
  _Both<typeof PLAN_STAGES[number], Extract<ChainStage, "quoted" | "committed">>,
] = [true, true, true];
void _stageParity;

// ── Derived predicates ───────────────────────────────────────────────

function lineEntry<L extends BookingLadderType>(ladder: L, type: BookingTypeType): LineTypeEntry {
  return CUSTODY_LADDERS[ladder].line_types[type];
}

/** A chain stage's position, or -1 for an off-chain stage. */
export function chainIndex(stage: CustodyStage): number {
  return (LADDER_CHAIN as readonly string[]).indexOf(stage);
}

/** Is `stage` on the chain? */
export function isChainStage(stage: CustodyStage): stage is ChainStage {
  return chainIndex(stage) >= 0;
}

/**
 * **Whether CFS owns units at `stage`** (ruling 224): on the chain, the
 * initial ownership with each edge applied whose `to` the stage has reached;
 * off it, the origin stage's ownership unless the line type overrides it.
 */
export function stageOwned<L extends BookingLadderType>(ladder: L, type: BookingTypeType, stage: CustodyStage): boolean {
  const entry = lineEntry(ladder, type);
  if (!isChainStage(stage)) {
    const override = entry.owns_override[stage];
    if (override !== undefined) return override;
    const origin = CUSTODY_LADDERS[ladder].stages[stage].origin;
    if (origin === null) throw new Error(`${ladder} off-chain stage ${stage} names no origin`);
    return stageOwned(ladder, type, origin);
  }
  let owns = entry.owns_initially;
  for (const edge of entry.transfers_at) if (chainIndex(stage) >= chainIndex(edge.to)) owns = edge.owns;
  return owns;
}

/**
 * **Whether units at `stage` are terminal** — a booking whose units all sit in
 * terminal stages is closed. Ordinal on the chain (at or past the line type's
 * `ends_at`); the stage's own `closes` off it.
 */
export function stageCloses<L extends BookingLadderType>(ladder: L, type: BookingTypeType, stage: CustodyStage): boolean {
  if (isChainStage(stage)) return chainIndex(stage) >= chainIndex(lineEntry(ladder, type).ends_at);
  const closes = CUSTODY_LADDERS[ladder].stages[stage].closes;
  if (closes === null) throw new Error(`${ladder} off-chain stage ${stage} states no closure`);
  return closes;
}

/**
 * **May a unit at `stage` still stop its initiator being canceled?** Both
 * ladders, one rule (stock campaign decision 13; rulings 212, 347):
 *
 * - it is live custody: somebody holds it, and it must be returned or undone;
 * - it is lost or damaged, open or ended ({@link StageEntry.gone});
 * - it reached the line's end without coming back: sold, or stocked.
 *
 * A unit back at `ended` (returned undamaged, or sent back) never does.
 */
export function stageBlocksCancel(ladder: BookingLadderType, type: BookingTypeType, stage: CustodyStage): boolean {
  if (stageLive(ladder, type, stage)) return true;
  if (!isChainStage(stage)) return CUSTODY_LADDERS[ladder].stages[stage].gone === true;
  return stageCloses(ladder, type, stage) && chainIndex(stage) < LADDER_CHAIN.length - 1;
}

/**
 * **Whether units at `stage` are live custody** — moving, or in a holder's
 * hands, and not yet at an end: strictly past the plan and before the line
 * type's `ends_at`. Off it, the stage's own `live`.
 */
export function stageLive<L extends BookingLadderType>(ladder: L, type: BookingTypeType, stage: CustodyStage): boolean {
  if (!isChainStage(stage)) {
    const live = CUSTODY_LADDERS[ladder].stages[stage].live;
    if (live === null) throw new Error(`${ladder} off-chain stage ${stage} states no liveness`);
    return live;
  }
  return chainIndex(stage) > chainIndex("committed") && chainIndex(stage) < chainIndex(lineEntry(ladder, type).ends_at);
}

/** **Whether units at `stage` are custody history** — anything past the plan. */
export function stageIsHistory(stage: CustodyStage): boolean {
  return !(PLAN_STAGES as readonly string[]).includes(stage);
}

/**
 * **Units of a breakdown that are past the plan** ({@link stageIsHistory}): units
 * already back, lost or damaged included, because they were handled. The floor
 * under a custody row's quantity is not this but `rowUnitsIn`
 * (`@cfs/core/utils/field-freeze`): on the inbound ladder a unit in transit is
 * past the plan and not yet in.
 */
export function unitsPastPlan(stages: Readonly<Partial<Record<CustodyStage, number>>>): number {
  let n = 0;
  for (const stage of CUSTODY_STAGES) if (stageIsHistory(stage)) n += stages[stage] ?? 0;
  return n;
}
