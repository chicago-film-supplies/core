/**
 * The C1 baseline (`tests/fixtures/custody-baseline.json`): today's custody
 * answers per (ladder, line type, stored key), frozen on 2026-11-30 before
 * custody unification W1 (`api-cloudrun/.claude/plans/custody-unification.md`,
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
 */
import type { BookingLadderType, CustodyStage } from "../../src/schemas/mod.ts";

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
