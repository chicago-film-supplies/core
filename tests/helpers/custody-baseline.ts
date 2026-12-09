/**
 * The C1 baseline (`tests/fixtures/custody-baseline.json`): today's custody
 * answers per (ladder, line type, stored key), frozen on 2026-11-30 before
 * custody unification W1 (`api-cloudrun/.claude/plans/custody-unification-RECORD.md`,
 * step C1), and its readers' one translation into stages.
 *
 * The fixture is a frozen literal. It still speaks the RETIRED stored keys
 * (`reserved`, `prepped`, … ; inbound `ordered`, `received`, …) and the
 * statuses of the day, and it is never regenerated: the functions it was
 * captured from were deleted at W2 C10, so nothing could regenerate it. The
 * W1 pins read it through {@link RETIRED_KEY_STAGE}, the hand-written
 * old→stage map that used to be `CUSTODY_LADDERS.*.key_map` (its literal
 * moved to the api's W2 rewrite, A11). Every line type of a ladder shared one
 * map, so it is keyed by ladder alone.
 *
 * The one thing that is NOT a rename: inbound `lost` was today's SETTLED loss,
 * so it maps to `lost_unrecovered`, while inbound `lost` (open) is a stage no
 * stored key reached before W2.
 *
 * The fixture also speaks the RETIRED wire rule ids (`offers[].rule`, the
 * `steps` keys); read them through {@link RETIRED_RULE_TRANSITION}.
 */
import type {
  BookingLadderType,
  CustodyStage,
  InboundTransitionId,
  OutboundTransitionId,
} from "../../src/schemas/mod.ts";

/**
 * Every pre-W2 wire rule id and the transition id that replaced it, per ladder
 * (W2 C11). Hand-written on purpose: the rule tables it was derived from are
 * deleted, so this is the record. The fixture's `offers[].rule` and its `steps`
 * keys speak these ids, so its readers translate through it; the api's and the
 * manager's wire rewrites (plan steps A7, M5) are built from it. Rule ids
 * were disjoint across the two ladders, so `(ladder, transition)` and the old
 * id identify each other.
 */
export const RETIRED_RULE_TRANSITION: {
  readonly outbound: Readonly<Record<string, OutboundTransitionId>>;
  readonly inbound: Readonly<Record<string, InboundTransitionId>>;
} = {
  outbound: {
    prep: "committed_to_staged",
    unprep: "staged_to_committed",
    check_out: "staged_to_held",
    check_out_undo: "held_to_staged",
    check_in: "held_to_ended",
    check_in_undo: "ended_to_held",
    mark_lost: "held_to_lost",
    mark_lost_undo: "lost_to_held",
    mark_damaged: "held_to_damaged",
    mark_damaged_undo: "damaged_to_held",
    mark_cleaning: "held_to_cleaning",
    mark_cleaning_undo: "cleaning_to_held",
    mark_maintenance: "held_to_maintenance",
    mark_maintenance_undo: "maintenance_to_held",
    mark_lost_returned: "ended_to_lost",
    mark_lost_returned_undo: "lost_to_ended",
    flag_damaged_returned: "ended_to_damaged",
    flag_damaged_returned_undo: "damaged_to_ended",
    flag_cleaning_returned: "ended_to_cleaning",
    flag_cleaning_returned_undo: "cleaning_to_ended",
    flag_maintenance_returned: "ended_to_maintenance",
    flag_maintenance_returned_undo: "maintenance_to_ended",
    reclassify_damaged_to_cleaning: "damaged_to_cleaning",
    reclassify_damaged_to_maintenance: "damaged_to_maintenance",
    reclassify_cleaning_to_damaged: "cleaning_to_damaged",
    reclassify_cleaning_to_maintenance: "cleaning_to_maintenance",
    reclassify_maintenance_to_damaged: "maintenance_to_damaged",
    reclassify_maintenance_to_cleaning: "maintenance_to_cleaning",
  },
  inbound: {
    receive: "committed_to_staged",
    receive_undo: "staged_to_committed",
    put_away: "staged_to_held",
    put_away_undo: "held_to_staged",
    send_back: "held_to_ended",
    send_back_undo: "ended_to_held",
    // Rulings 212, 226 (C10 step 5): a settle ENDS an open stage now. The retired settles
    // went straight from stocked; `settle_damaged`'s take-back is the settle drawing through
    // the mark (`draws_through: "held_to_damaged"`), and `settle_lost` is made only in the
    // record's return_to_supplier commit, after the loss moved the hire to `lost`.
    settle_damaged: "damaged_to_damaged_settled",
    settle_damaged_undo: "damaged_settled_to_damaged",
    receive_damaged: "staged_to_damaged",
    receive_damaged_undo: "damaged_to_staged",
    settle_lost: "lost_to_lost_unrecovered",
    settle_lost_undo: "lost_unrecovered_to_lost",
  },
};

/** The transition a retired rule id became on `ladder`; throws on an id the ladder never had. */
export function transitionOfRetired<L extends BookingLadderType>(
  ladder: L,
  rule: string,
): L extends "outbound" ? OutboundTransitionId : InboundTransitionId;
export function transitionOfRetired(ladder: BookingLadderType, rule: string): OutboundTransitionId | InboundTransitionId {
  const id = RETIRED_RULE_TRANSITION[ladder][rule];
  if (id === undefined) throw new Error(`${ladder} had no rule ${rule}`);
  return id;
}

/** The retired rule id a transition replaced on `ladder` — how a fixture `steps` key is found. */
export function retiredRuleOf(ladder: BookingLadderType, transition: string): string {
  const hit = Object.entries(RETIRED_RULE_TRANSITION[ladder]).find(([, id]) => id === transition);
  if (hit === undefined) throw new Error(`${ladder} ${transition} replaced no rule`);
  return hit[0];
}

/** One step's result: the keys that moved and the movements written, or `null` when refused. */
export interface StepResult {
  moved: Record<string, number>;
  movements: string[];
}

export interface OutboundCell {
  owns: boolean | null;
  closed: boolean;
  live: number;
  history: boolean;
  status: string;
  offers: { rule: string; max: number; natural: boolean }[];
  steps: Record<string, StepResult | null>;
}

export interface InboundCell {
  owns: boolean | null;
  terminal: boolean | null;
  live_key: boolean | null;
  closed: boolean;
  live: number;
  status: string;
  steps: Record<string, StepResult | null>;
}

export interface CustodyBaseline {
  outbound: Record<string, Record<string, OutboundCell>>;
  inbound: Record<string, Record<string, InboundCell>>;
}

/** The retired stored keys, each to the stage it became at W2 (the custody skill's glossary table). */
export const RETIRED_KEY_STAGE: Readonly<Record<BookingLadderType, Readonly<Record<string, CustodyStage>>>> = {
  outbound: {
    quoted: "quoted",
    reserved: "committed",
    prepped: "staged",
    out: "held",
    returned: "ended",
    lost: "lost",
    damaged: "damaged",
    cleaning: "cleaning",
    maintenance: "maintenance",
  },
  inbound: {
    quoted: "quoted",
    ordered: "committed",
    transit_inbound: "transit_to_holder",
    received: "staged",
    stocked: "held",
    transit_outbound: "transit_to_owner",
    sent_back: "ended",
    lost: "lost_unrecovered",
    damaged: "damaged",
  },
};

/** A retired stored key as its stage; throws on a key the ladder never stored. */
export function stageOfRetired(ladder: BookingLadderType, key: string): CustodyStage {
  const stage = RETIRED_KEY_STAGE[ladder][key];
  if (stage === undefined) throw new Error(`${ladder} never stored a key "${key}"`);
  return stage;
}

/** The retired key a stage was stored as, to find its fixture cell; `undefined` for a stage no key reached. */
export function retiredKeyOf(ladder: BookingLadderType, stage: CustodyStage): string | undefined {
  return Object.entries(RETIRED_KEY_STAGE[ladder]).find(([, s]) => s === stage)?.[0];
}

/** A C1 shape name (one key at 2 units, or `a+b` at 1 each) as stage counts. */
export function shapeStages(ladder: BookingLadderType, shape: string): Partial<Record<CustodyStage, number>> {
  const keys = shape.split("+");
  return Object.fromEntries(keys.map((k) => [stageOfRetired(ladder, k), keys.length === 1 ? 2 : 1]));
}

/** The single stored key of a one-key shape, as its stage; `null` for a mixed shape. */
export function singleStage(ladder: BookingLadderType, shape: string): CustodyStage | null {
  return shape.includes("+") ? null : stageOfRetired(ladder, shape);
}

/** A recorded step's `moved`, re-keyed to stages. */
export function movedStages(ladder: BookingLadderType, moved: Record<string, number>): Partial<Record<CustodyStage, number>> {
  return Object.fromEntries(Object.entries(moved).map(([k, d]) => [stageOfRetired(ladder, k), d]));
}

/** The frozen fixture, as stored. */
export function loadCustodyBaseline(): CustodyBaseline {
  return JSON.parse(Deno.readTextFileSync(new URL("../fixtures/custody-baseline.json", import.meta.url)));
}
