/**
 * **The custody page's section model, on either ladder** (custody unification
 * ruling 216, W1 step M1b): which work sections a ladder has, which stages sit
 * on each side of one, and which section a set of bookings is at.
 *
 * The fulfillment page draws one column pair per WORK section — Prep, Check Out,
 * Return on an order; Receive, Put Away, Send Back on a purchase. A work section
 * is a ladder section that owns a forward CHAIN step the operator sends
 * (`committed → staged`, `staged → held`, `held → ended`); the out-of-service
 * sections (`service`, `settle`) own only off-chain steps and draw no columns.
 *
 * Everything here is DERIVED from `CUSTODY_LADDERS` and `CUSTODY_TRANSITIONS`,
 * and pinned equal to the outbound-only model it generalises
 * (`utils/fulfillment-stage.ts`: `bucketsForBookingSide`,
 * `getStageForBookings`, `FULFILLMENT_STAGE_LABELS`) through the ladder's
 * `key_map` on every outbound line type (`tests/custody-sections.test.ts`).
 *
 * It speaks STAGES (`committed`, `staged`, `held`, …), never today's stored
 * keys, so the W2 rewrite of the stored keys changes nothing here; a caller
 * holding a stored breakdown reads it through `storedStages`.
 */
import {
  type BookingLadderType,
  type ChainStage,
  chainIndex,
  CUSTODY_LADDERS,
  CUSTODY_STAGES,
  CUSTODY_TRANSITION_IDS,
  CUSTODY_TRANSITIONS,
  type CustodyStage,
  type CustodyTransitionId,
  isChainStage,
  isLadderTransition,
  type LadderLineType,
  stageCloses,
} from "../schemas/mod.ts";
import { type LadderBreakdown, type StageCounts, storedStages } from "./custody-status.ts";

/** One work section: a column pair on the custody page. */
export interface WorkSection {
  /** The ladder's section name (`prep`, `receive`, …). */
  readonly section: string;
  /** The forward chain step the section is for. */
  readonly transition: CustodyTransitionId;
  /** The stage its step takes units FROM: the pending side ends here. */
  readonly from: ChainStage;
  /** The stage its step puts units INTO. */
  readonly to: ChainStage;
  /** The operator-facing name. */
  readonly label: string;
}

/**
 * Where a set of bookings stands on the page: before any work (`quoted`), at
 * one work section, or with nothing left to do (`complete`). On the outbound
 * ladder the values equal `FulfillmentStage`.
 */
export type LadderSection = string;

/** Which side of a section a stage is on: still to do (`source`), or past it (`target`). */
export type SectionSide = "source" | "target";

/** The page's two ends, which are not ladder sections. */
export const SECTION_QUOTED = "quoted" as const;
/** The page's end with nothing left to do. */
export const SECTION_COMPLETE = "complete" as const;

/**
 * **A ladder's work sections, in chain order.** Each is the one section whose
 * slot on a forward chain transition the operator may send (`wire_allowed`).
 */
export function workSections(ladder: BookingLadderType): readonly WorkSection[] {
  const ladderEntry = CUSTODY_LADDERS[ladder];
  const out: WorkSection[] = [];
  for (const section of ladderEntry.sections) {
    const transition = CUSTODY_TRANSITION_IDS.find((id) => {
      const t = CUSTODY_TRANSITIONS[id];
      if (t.direction !== "forward" || !isChainStage(t.from) || !isChainStage(t.to)) return false;
      const slot = t[ladder];
      return isLadderTransition<string>(slot) && slot.section === section && slot.wire_allowed;
    });
    if (transition === undefined) continue;
    const t = CUSTODY_TRANSITIONS[transition];
    out.push({
      section,
      transition,
      from: t.from as ChainStage,
      to: t.to as ChainStage,
      label: sectionLabel(ladder, section),
    });
  }
  return out.sort((a, b) => chainIndex(a.from) - chainIndex(b.from));
}

/** A section's operator-facing name, the page's two ends included. */
export function sectionLabel(ladder: BookingLadderType, section: LadderSection): string {
  if (section === SECTION_QUOTED) return CUSTODY_LADDERS[ladder].stages.quoted.label;
  if (section === SECTION_COMPLETE) return "Complete";
  const label = CUSTODY_LADDERS[ladder].section_labels[section];
  if (label === undefined) throw new Error(`no ${ladder} section ${section}`);
  return label;
}

/** Every section a page can stand at, in order: `quoted`, the work sections, `complete`. */
export function pageSections(ladder: BookingLadderType): readonly LadderSection[] {
  return [SECTION_QUOTED, ...workSections(ladder).map((s) => s.section), SECTION_COMPLETE];
}

/**
 * **The stages a line type can hold units in on a ladder**, in stage order:
 * the image of its `key_map`. A stage no stored key maps to (an outbound
 * transit stage in W1) holds nothing and draws no cell.
 */
export function ladderStages<L extends BookingLadderType>(ladder: L, type: LadderLineType<L>): readonly CustodyStage[] {
  const maps: Readonly<Record<string, Readonly<Record<string, CustodyStage>>>> = CUSTODY_LADDERS[ladder].key_map;
  const map = maps[type];
  if (map === undefined) throw new Error(`no ${ladder} key map for line type ${type}`);
  const held = new Set(Object.values(map));
  return CUSTODY_STAGES.filter((s) => held.has(s));
}

/** A stage's place on the chain: its own, or for an off-chain stage its origin's. */
function chainPlace(ladder: BookingLadderType, stage: CustodyStage): number {
  if (isChainStage(stage)) return chainIndex(stage);
  const origin = CUSTODY_LADDERS[ladder].stages[stage].origin;
  if (origin === null) throw new Error(`${ladder} off-chain stage ${stage} names no origin`);
  return chainIndex(origin);
}

/**
 * **The stages on one side of a section for a line type**, in stage order.
 *
 * - A stage that CLOSES for the line type (`stageCloses`) is always past every
 *   section: a sale's `held` is delivery, not a unit to bring back.
 * - Otherwise a work section's pending side is every stage at or before its
 *   `from`, and its past side every stage after it (an off-chain stage sits at
 *   its origin).
 * - `quoted`'s pending side is the plan's first stage alone, and `complete` has
 *   none; both ends' past side is the closing stages alone.
 */
export function stagesOnSide<L extends BookingLadderType>(
  ladder: L,
  type: LadderLineType<L>,
  section: LadderSection,
  half: SectionSide,
): CustodyStage[] {
  const stages = ladderStages(ladder, type);
  const closes = (s: CustodyStage) => stageCloses(ladder, type, s);
  if (section === SECTION_QUOTED || section === SECTION_COMPLETE) {
    if (half === "target") return stages.filter(closes);
    // The plan's first stage: the only one at the head of the chain.
    return section === SECTION_QUOTED ? stages.filter((s) => !closes(s) && chainPlace(ladder, s) <= 0) : [];
  }
  const work = workSections(ladder).find((w) => w.section === section);
  if (work === undefined) throw new Error(`${ladder} section ${section} is not a work section`);
  const pending = (s: CustodyStage) => !closes(s) && chainPlace(ladder, s) <= chainIndex(work.from);
  return stages.filter((s) => (half === "source" ? pending(s) : !pending(s)));
}

/** A booking as the section model reads it: its line type and stored breakdown. */
export interface SectionBooking<L extends BookingLadderType> {
  readonly type: LadderLineType<L>;
  readonly breakdown: LadderBreakdown<L>;
}

/** Units a booking holds on one side of a section. */
export function unitsOnSide<L extends BookingLadderType>(
  ladder: L,
  booking: SectionBooking<L>,
  section: LadderSection,
  half: SectionSide,
): number {
  const stages: StageCounts = storedStages(ladder, booking.type, booking.breakdown);
  return stagesOnSide(ladder, booking.type, section, half).reduce((n, s) => n + (stages[s] ?? 0), 0);
}

/**
 * **The section a set of bookings stands at**: the first work section, in chain
 * order, whose `from` stage still holds open units on some booking; else
 * `quoted` while any unit is still quoted; else `complete`.
 */
export function sectionForBookings<L extends BookingLadderType>(
  ladder: L,
  bookings: ReadonlyArray<SectionBooking<L>>,
): LadderSection {
  const read = bookings.map((b) => ({ type: b.type, stages: storedStages(ladder, b.type, b.breakdown) }));
  for (const work of workSections(ladder)) {
    if (read.some((b) => (b.stages[work.from] ?? 0) > 0 && !stageCloses(ladder, b.type, work.from))) return work.section;
  }
  if (read.some((b) => (b.stages.quoted ?? 0) > 0)) return SECTION_QUOTED;
  return SECTION_COMPLETE;
}

/**
 * The stored key a stage is held under for a line type today: the inverse of
 * its `key_map`, which is one-to-one. `null` where no stored key maps to it.
 * Gone at W2, when the stored keys ARE the stages.
 */
export function storedKeyOf<L extends BookingLadderType>(
  ladder: L,
  type: LadderLineType<L>,
  stage: CustodyStage,
): string | null {
  const maps: Readonly<Record<string, Readonly<Record<string, CustodyStage>>>> = CUSTODY_LADDERS[ladder].key_map;
  const map = maps[type];
  if (map === undefined) throw new Error(`no ${ladder} key map for line type ${type}`);
  return Object.entries(map).find(([, s]) => s === stage)?.[0] ?? null;
}
