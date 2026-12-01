/**
 * **`CUSTODY_LADDERS`: one table holding both custody ladders** (custody
 * unification rulings 219, 220, 224, 236; W1 step C3,
 * `api-cloudrun/.claude/plans/custody-unification.md`).
 *
 * Both ladders, the outbound one (an order's `bookings`) and the inbound one (a
 * purchase's `bookings-inbound`), are described here in ONE shape over ONE
 * stage vocabulary ({@link CUSTODY_STAGES}). Labels, places and ownership are
 * per ladder, so no stage name claims a place: `held` is a customer's hands on
 * the outbound ladder and a CFS shelf on the inbound one.
 *
 * ## What is derived from it
 *
 * Ownership ({@link stageOwned}), closure ({@link stageCloses}), live custody
 * ({@link stageLive}) and history ({@link stageIsHistory}) are DERIVED here, and
 * `tests/custody-ladders.test.ts` pins each equal to today's answers through
 * the hand-written old→new key map ({@link CustodyLadder.key_map}) on every
 * reachable cell: C1's frozen fixture for `rental` / `sale`, and today's
 * predicates for the outbound `service` / `surcharge` types the fixture does
 * not cover.
 *
 * ⚠️ **W1 states TODAY's meaning, not W2's.** Ruling 237: closure, live custody
 * and history switch at the W2 cutover, where ruling 212 changes them anyway
 * (`lost` opens on both ladders; inbound `damaged` splits, ruling 226). So the
 * outbound `lost` stage still `closes` here, and the W2 cutover edits the
 * entry. Stages no stored key reaches until W2 (the outbound transit stages,
 * `lost_unrecovered` outbound, inbound `lost` / `cleaning` / `maintenance`)
 * carry their W2 meaning and are pinned by nothing until then.
 *
 * ## What it does not do yet
 *
 * Nothing reads it in W1 but the pins. The wire rule tables (`CUSTODY_RULES`,
 * `INBOUND_CUSTODY_RULES`), the stored keys and the status derivations stay as
 * they are until W2 or until their own W1 step (C4's `CUSTODY_TRANSITIONS`,
 * `schemas/custody-transitions.ts`, holds the rule arms beside them; C6's
 * `deriveLadderStatus` / `deriveInitiatorStatus`, `utils/custody-status.ts`,
 * the status derivations over {@link LadderStatusTraits},
 * {@link InitiatorStatusTraits} and {@link INITIATOR_DERIVATION}).
 *
 * 🔴 **A leaf module with TYPE-ONLY imports** (except the `Sided` registry and
 * the movement twins, themselves leaves): the status traits would otherwise cycle with
 * `schemas/order.ts`. Entries are literal tags, never functions (the
 * `SIDE_CONTRACTS` rule).
 *
 * @module
 */
import type { BookingBreakdownKeyType } from "./_breakdown.ts";
import type { InboundBookingTypeType, InboundBreakdownKeyType } from "./_inbound-breakdown.ts";
import type { ComponentTypeType, OOSReasonType } from "./common.ts";
import type { Side } from "./side.ts";
import { KEPT_SEPARATE, type KeptSeparateId, type Sided, type SideDifference } from "./sided.ts";
import { MOVEMENT_TWINS, type MovementTwin } from "./custody-transitions.ts";
import type { BookingLadderType, PlaceKindType } from "./transaction.ts";
import type { MovementKindCode } from "./movement-kinds.ts";

// ── The stage vocabulary (ruling 220) ────────────────────────────────

/**
 * The ladder chain, in order. A unit climbs it; {@link stageCloses} and
 * {@link stageLive} read positions on it. Explicit tuple type rather than
 * `as const` alone: core#43 is JSR's npm `.d.ts` emit truncating an inferred
 * tuple.
 */
export const LADDER_CHAIN: readonly [
  "quoted",
  "committed",
  "transit_to_holder",
  "staged",
  "held",
  "transit_to_owner",
  "ended",
] = ["quoted", "committed", "transit_to_holder", "staged", "held", "transit_to_owner", "ended"];
/** One {@link LADDER_CHAIN} stage. */
export type ChainStage = typeof LADDER_CHAIN[number];

/**
 * The out-of-service stages: off the chain, each reached from an
 * {@link StageEntry.origin} stage on it. `lost_unrecovered` is `lost`'s
 * terminal twin (ruling 212).
 */
export const OFF_CHAIN_STAGES: readonly ["lost", "damaged", "cleaning", "maintenance", "lost_unrecovered"] = [
  "lost",
  "damaged",
  "cleaning",
  "maintenance",
  "lost_unrecovered",
];
/** One {@link OFF_CHAIN_STAGES} stage. */
export type OffChainStage = typeof OFF_CHAIN_STAGES[number];

/**
 * **The twelve stored stage names, the same on both ladders** (ruling 220).
 * Ruling 226's settled-damaged stage joins at the W2 cutover, with the split it
 * names.
 */
export const CUSTODY_STAGES: readonly [
  "quoted",
  "committed",
  "transit_to_holder",
  "staged",
  "held",
  "transit_to_owner",
  "ended",
  "lost",
  "damaged",
  "cleaning",
  "maintenance",
  "lost_unrecovered",
] = [...LADDER_CHAIN, ...OFF_CHAIN_STAGES];
/** One stage name. */
export type CustodyStage = typeof CUSTODY_STAGES[number];

/** The PLAN stages: promised, nothing moved. Every other stage is history. */
export const PLAN_STAGES: readonly ["quoted", "committed"] = ["quoted", "committed"];

// ── Statuses (ruling 228; derived in C6) ─────────────────────────────

/** A booking's status on either ladder, read off its stages (C6's `deriveLadderStatus`). */
export const LADDER_STATUSES: readonly ["quoted", "committed", "part_staged", "staged", "active", "complete"] = [
  "quoted",
  "committed",
  "part_staged",
  "staged",
  "active",
  "complete",
];
/** One {@link LADDER_STATUSES} member. */
export type LadderStatus = typeof LADDER_STATUSES[number];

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
 * An initiator status's traits (ruling 228), the shared shape of
 * `ORDER_STATUS_TRAITS` and `PURCHASE_STATUS_TRAITS`. Pinned against the
 * status derivations at C6, not here.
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
  booking_status: LadderStatus | null;
}

// ── The per-ladder shape ─────────────────────────────────────────────

/** One stage's entry on one ladder (ruling 219: per stage name). */
export interface StageEntry {
  /** The operator-facing label on this ladder. */
  label: string;
  /**
   * The kinds of place a unit at this stage can be in on this ladder — a
   * subset of `PLACE_KINDS`, containing every kind today's per-key table
   * (`CUSTODY_PLACE_KINDS` / `INBOUND_CUSTODY_PLACE_KINDS`) gives the keys
   * that map here.
   */
  building_place: readonly PlaceKindType[];
  /**
   * Off-chain stages only: whether units here are terminal. `null` on a chain
   * stage, whose closure is ordinal ({@link LineTypeEntry.ends_at}).
   */
  closes: boolean | null;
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

/**
 * One ladder. `T` is its line types, `K` today's stored breakdown keys (the
 * old side of {@link key_map}).
 */
export interface CustodyLadder<T extends string, K extends string> {
  /** The side whose documents book on this ladder (tested as a bijection). */
  side: Side;
  /** Every stage, total over {@link CUSTODY_STAGES}. */
  stages: Readonly<Record<CustodyStage, StageEntry>>;
  /** Every line type, total over the ladder's types. */
  line_types: Readonly<Record<T, LineTypeEntry>>;
  /**
   * **The hand-written old→new key map, per line type** — today's stored
   * breakdown key to its stage. The W2 rewrite reuses it, so it is a literal,
   * never derived.
   */
  key_map: Readonly<Record<T, Readonly<Record<K, CustodyStage>>>>;
  /** The rules' menu groups, in order (ruling 236 names the rule field `section`). */
  sections: readonly string[];
  /**
   * Each section's operator-facing name, as the custody page heads its column
   * pair (Prep / Receive). Total over {@link sections}; the page's two ends,
   * `quoted` and `complete`, are named by `sectionLabel`
   * (`utils/custody-sections.ts`).
   */
  section_labels: Readonly<Record<string, string>>;
  /** The stage a staging location holds. */
  staging: CustodyStage;
  /** The booking statuses' traits on this ladder. */
  statuses: Readonly<Record<LadderStatus, LadderStatusTraits>>;
  /** The initiator statuses' traits on this ladder's side. */
  initiator_statuses: Readonly<Record<InitiatorStatus, InitiatorStatusTraits>>;
}

/** The outbound ladder's line types: an order booking's `type`. */
export type OutboundLineType = ComponentTypeType;
/** The inbound ladder's line types: a Buy (`sale`) or a Subrent (`rental`). */
export type InboundLineType = InboundBookingTypeType;

/** The table's shape: one entry per ladder, plus the cross-ladder sections. */
export interface CustodyLadders {
  /** An order's ladder. */
  outbound: CustodyLadder<OutboundLineType, BookingBreakdownKeyType>;
  /** A purchase's ladder. */
  inbound: CustodyLadder<InboundLineType, InboundBreakdownKeyType>;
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

// ── How an initiator status reads its bookings (ruling 228; C6) ──────

/**
 * The two booking sets on which the sides derive an initiator status
 * differently today:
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
 * **Today's side differences in reading an initiator's bookings**, as declared
 * gaps rather than a branch in `deriveInitiatorStatus`
 * (`@cfs/core/utils/custody-status`). Both are TODAY's meaning (ruling 237):
 * `deriveOrderStatus` keeps the stored status whenever no booking is one the
 * order asks for, while `derivePurchaseStatus` completes a purchase that books
 * nothing (ruling 61) and counts its kept bookings like any other.
 *
 * Ruling 228 unifies both at the W2 cutover: ruling 61's auto-complete becomes
 * the shared rule (`books_nothing` → `complete` on both sides), and kept
 * bookings never complete an initiator on their own (`kept_alone` → `stands`
 * on both sides). W2 edits these two cells to `same`, and the shrink baseline
 * in `tests/sided.test.ts` loses them.
 */
export const INITIATOR_DERIVATION: Sided<InitiatorDerivationCase, InitiatorDerivationRule> = {
  books_nothing: {
    kind: "gap",
    receivable: "stands",
    payable: "complete",
    reason:
      "An order that books nothing keeps its stored status (its `complete` can be operator-reached); " +
      "a purchase that books nothing is complete (ruling 61).",
    removed_by: "the W2 cutover (ruling 228: ruling 61's auto-complete becomes the shared rule)",
  },
  kept_alone: {
    kind: "gap",
    receivable: "stands",
    payable: "counts",
    reason:
      "Kept bookings alone never move an order's status (api-cloudrun#1147); " +
      "a purchase reads its kept inbound bookings like any other.",
    removed_by: "the W2 cutover (ruling 228: kept bookings never complete an initiator, on both sides)",
  },
};

// ── The table ────────────────────────────────────────────────────────

/** Shared off-chain entries. */
const OOS = {
  lost: { reason: "lost", origin: "held" },
  damaged: { reason: "damaged" },
  cleaning: { reason: "cleaning", origin: "held" },
  maintenance: { reason: "maintenance", origin: "held" },
  lost_unrecovered: { reason: "lost", origin: "held" },
} as const;

/** Every outbound line type shares one key map today: the stages are named the same for each. */
const OUTBOUND_KEYS: Readonly<Record<BookingBreakdownKeyType, CustodyStage>> = {
  quoted: "quoted",
  reserved: "committed",
  prepped: "staged",
  out: "held",
  returned: "ended",
  lost: "lost",
  damaged: "damaged",
  cleaning: "cleaning",
  maintenance: "maintenance",
};

/** Both inbound line types share one key map today. Today's inbound `lost` is settled, nowhere: ruling 212's `lost_unrecovered`. */
const INBOUND_KEYS: Readonly<Record<InboundBreakdownKeyType, CustodyStage>> = {
  quoted: "quoted",
  ordered: "committed",
  transit_inbound: "transit_to_holder",
  received: "staged",
  stocked: "held",
  transit_outbound: "transit_to_owner",
  sent_back: "ended",
  lost: "lost_unrecovered",
  damaged: "damaged",
};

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
    stages: {
      quoted: { label: "Quoted", building_place: ["locations"], closes: null, reason: null, supplier_settles: false, origin: null },
      committed: { label: "Reserved", building_place: ["locations"], closes: null, reason: null, supplier_settles: false, origin: null },
      transit_to_holder: { label: "Delivering", building_place: ["bookings", "outside"], closes: null, reason: null, supplier_settles: false, origin: null },
      staged: { label: "Prepped", building_place: ["locations"], closes: null, reason: null, supplier_settles: false, origin: null },
      held: { label: "Out", building_place: ["bookings", "outside"], closes: null, reason: null, supplier_settles: false, origin: null },
      transit_to_owner: { label: "Collecting", building_place: ["bookings", "outside"], closes: null, reason: null, supplier_settles: false, origin: null },
      ended: { label: "Returned", building_place: ["locations"], closes: null, reason: null, supplier_settles: false, origin: null },
      // W1: an outbound `lost` CLOSES its booking, as today. Ruling 212 opens it at W2.
      lost: { label: "Lost", building_place: ["out-of-service"], closes: true, supplier_settles: false, ...OOS.lost },
      damaged: { label: "Damaged", building_place: ["locations"], closes: true, supplier_settles: false, reason: "damaged", origin: "held" },
      cleaning: { label: "Cleaning", building_place: ["locations"], closes: true, supplier_settles: false, ...OOS.cleaning },
      maintenance: { label: "Maintenance", building_place: ["locations"], closes: true, supplier_settles: false, ...OOS.maintenance },
      lost_unrecovered: {
        label: "Lost, not recovered",
        building_place: ["out-of-service", "outside"],
        closes: true,
        supplier_settles: false,
        ...OOS.lost_unrecovered,
      },
    },
    line_types: {
      rental: { label: "Rental", ends_at: "ended", owns_initially: true, transfers_at: [], owns_override: {} },
      sale: { label: "Sale", ...SOLD_OUTBOUND },
      service: { label: "Service", ...SOLD_OUTBOUND },
      surcharge: { label: "Surcharge", ...SOLD_OUTBOUND },
    },
    key_map: { rental: OUTBOUND_KEYS, sale: OUTBOUND_KEYS, service: OUTBOUND_KEYS, surcharge: OUTBOUND_KEYS },
    sections: ["prep", "checkout", "return", "service"],
    section_labels: { prep: "Prep", checkout: "Check Out", return: "Return", service: "Service" },
    staging: "staged",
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
    stages: {
      quoted: { label: "Draft", building_place: ["outside"], closes: null, reason: null, supplier_settles: false, origin: null },
      committed: { label: "Ordered", building_place: ["outside"], closes: null, reason: null, supplier_settles: false, origin: null },
      transit_to_holder: { label: "Arriving", building_place: ["outside"], closes: null, reason: null, supplier_settles: false, origin: null },
      staged: { label: "Received", building_place: ["locations"], closes: null, reason: null, supplier_settles: false, origin: null },
      held: {
        label: "Stocked",
        // A stocked unit may go out on an outbound booking or be flagged on a record.
        building_place: ["locations", "bookings", "out-of-service"],
        closes: null,
        reason: null,
        supplier_settles: false,
        origin: null,
      },
      transit_to_owner: { label: "Leaving", building_place: ["outside"], closes: null, reason: null, supplier_settles: false, origin: null },
      ended: { label: "Sent back", building_place: ["outside"], closes: null, reason: null, supplier_settles: false, origin: null },
      // W2 stages on this ladder (rulings 212, 226): open, at the record or on the shelf.
      lost: { label: "Lost", building_place: ["out-of-service"], closes: false, supplier_settles: false, ...OOS.lost },
      // W1: today's inbound `damaged` — a Buy received broken (on a CFS shelf) or a
      // Subrent unit settled damaged (gone). Ruling 226 splits it at W2.
      damaged: {
        label: "Damaged",
        building_place: ["locations", "outside"],
        closes: true,
        supplier_settles: true,
        reason: "damaged",
        origin: "staged",
      },
      cleaning: { label: "Cleaning", building_place: ["locations"], closes: false, supplier_settles: false, ...OOS.cleaning },
      maintenance: { label: "Maintenance", building_place: ["locations"], closes: false, supplier_settles: false, ...OOS.maintenance },
      lost_unrecovered: {
        label: "Lost",
        building_place: ["outside"],
        closes: true,
        supplier_settles: true,
        ...OOS.lost_unrecovered,
      },
    },
    line_types: {
      sale: {
        label: "Buy",
        ends_at: "held",
        owns_initially: false,
        // Ruling 227's `held → ended` edge (a Buy returned to its vendor) is W2's: no Buy reaches `ended` today.
        transfers_at: [
          { from: "committed", to: "staged", owns: true },
          { from: "held", to: "ended", owns: false },
        ],
        // A Buy unit is never settled lost; today's set does not own it.
        owns_override: { lost_unrecovered: false },
      },
      rental: { label: "Subrent", ends_at: "ended", owns_initially: false, transfers_at: [], owns_override: {} },
    },
    key_map: { sale: INBOUND_KEYS, rental: INBOUND_KEYS },
    sections: ["receive", "put_away", "send_back", "settle"],
    section_labels: { receive: "Receive", put_away: "Put Away", send_back: "Send Back", settle: "Settle" },
    staging: "staged",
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

/** A ladder's line type. */
export type LadderLineType<L extends BookingLadderType> = L extends "outbound" ? OutboundLineType : InboundLineType;

function lineEntry<L extends BookingLadderType>(ladder: L, type: LadderLineType<L>): LineTypeEntry {
  const entries: Readonly<Record<string, LineTypeEntry>> = CUSTODY_LADDERS[ladder].line_types;
  const entry = entries[type];
  if (entry === undefined) throw new Error(`no ${ladder} line type ${type}`);
  return entry;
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
export function stageOwned<L extends BookingLadderType>(ladder: L, type: LadderLineType<L>, stage: CustodyStage): boolean {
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
export function stageCloses<L extends BookingLadderType>(ladder: L, type: LadderLineType<L>, stage: CustodyStage): boolean {
  if (isChainStage(stage)) return chainIndex(stage) >= chainIndex(lineEntry(ladder, type).ends_at);
  const closes = CUSTODY_LADDERS[ladder].stages[stage].closes;
  if (closes === null) throw new Error(`${ladder} off-chain stage ${stage} states no closure`);
  return closes;
}

/**
 * **Whether units at `stage` are live custody** — moving, or in a holder's
 * hands, and not yet at an end: strictly past the plan and before the line
 * type's `ends_at`. Off-chain stages are not live in W1.
 */
export function stageLive<L extends BookingLadderType>(ladder: L, type: LadderLineType<L>, stage: CustodyStage): boolean {
  if (!isChainStage(stage)) return false;
  return chainIndex(stage) > chainIndex("committed") && chainIndex(stage) < chainIndex(lineEntry(ladder, type).ends_at);
}

/** **Whether units at `stage` are custody history** — anything past the plan. */
export function stageIsHistory(stage: CustodyStage): boolean {
  return !(PLAN_STAGES as readonly string[]).includes(stage);
}
