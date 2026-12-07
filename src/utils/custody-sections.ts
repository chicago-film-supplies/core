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
 * over the section vocabulary `CUSTODY_SECTIONS` (ruling 252). It replaced the
 * outbound-only `utils/fulfillment-stage.ts` (deleted at W2 C10), and is pinned
 * by hand-written expectations on both ladders (`tests/custody-sections.test.ts`).
 *
 * It speaks STAGES (`committed`, `staged`, `held`, …), which since W2 C10 are
 * also the stored breakdown keys, so a caller holding a stored breakdown reads
 * its stages directly (ruling 220).
 */
import {
  type BookingLadderType,
  type ChainStage,
  chainIndex,
  CUSTODY_LADDERS,
  CUSTODY_STAGES,
  CUSTODY_TRANSITION_IDS,
  CUSTODY_TRANSITIONS,
  CUSTODY_WORK_SECTIONS,
  type CustodySection,
  type CustodyStage,
  type CustodyTransitionId,
  type CustodyWorkSection,
  type InitiatorStatus,
  isChainStage,
  isLadderTransition,
  type BookingTypeType,
  stageCloses,
} from "../schemas/mod.ts";
import type { StageCounts } from "./custody-status.ts";

/** One work section: a column pair on the custody page. */
export interface WorkSection {
  /** The ladder's section name (`prep`, `receive`, …). */
  readonly section: CustodyWorkSection;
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
 * one work section, or with nothing left to do (`complete`).
 */
export type LadderSection = CustodySection;

/** Is `section` a work section (one the operator sends a forward step from)? */
export function isWorkSection(section: string): section is CustodyWorkSection {
  return (CUSTODY_WORK_SECTIONS as readonly string[]).includes(section);
}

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
      if (!isChainStage(t.from) || !isChainStage(t.to)) return false;
      const slot = t[ladder];
      return isLadderTransition(slot) && slot.direction === "forward" && slot.section === section && slot.wire_allowed;
    });
    if (transition === undefined) continue;
    // A section owning a sendable forward chain step IS a work section; the
    // vocabulary must say so, or a card could not name it.
    if (!isWorkSection(section)) throw new Error(`${ladder} section ${section} owns a forward step but is not in CUSTODY_WORK_SECTIONS`);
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
  const labels: Readonly<Partial<Record<string, string>>> = CUSTODY_LADDERS[ladder].section_labels;
  const label = labels[section];
  if (label === undefined) throw new Error(`no ${ladder} section ${section}`);
  return label;
}

/** Every section a page can stand at, in order: `quoted`, the work sections, `complete`. */
export function pageSections(ladder: BookingLadderType): readonly LadderSection[] {
  return [SECTION_QUOTED, ...workSections(ladder).map((s) => s.section), SECTION_COMPLETE];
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
  type: BookingTypeType,
  section: LadderSection,
  half: SectionSide,
): CustodyStage[] {
  const stages = CUSTODY_STAGES;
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
  readonly type: BookingTypeType;
  readonly breakdown: StageCounts;
}

/** Units a booking holds on one side of a section. */
export function unitsOnSide<L extends BookingLadderType>(
  ladder: L,
  booking: SectionBooking<L>,
  section: LadderSection,
  half: SectionSide,
): number {
  const stages: StageCounts = booking.breakdown;
  return stagesOnSide(ladder, booking.type, section, half).reduce((n, s) => n + (stages[s] ?? 0), 0);
}

/**
 * **May an operator send a forward work step at this initiator status?** Only
 * while its plan is committed and the work is open: `committed` or `active`.
 * A draft, a quote or an RFQ is planned work, not ordered work, so nothing is
 * prepped or received against it; a canceled initiator has none; a complete one
 * has nothing left, and reopens to `active` through an edit. Undos, returns and
 * losses are never gated by this. One rule for both ladders (ruling 228); it
 * replaced the outbound-only `canPrepCheckout`.
 */
export function forwardWorkOpen(status: InitiatorStatus): boolean {
  return WORK_OPEN_STATUSES.has(status);
}

/**
 * A SET of initiator statuses, not a stage comparison: `committed` here is the
 * initiator status, which only shares its spelling with the stage. It cannot be
 * read off `initiator_statuses[s].plan_stage`, which is `committed` for
 * `complete` too.
 */
const WORK_OPEN_STATUSES: ReadonlySet<InitiatorStatus> = new Set<InitiatorStatus>(["committed", "active"]);

/**
 * **The section a set of bookings stands at**: the first work section, in chain
 * order, where some booking holds open units AT its `from` (the stage itself,
 * or an open off-chain stage whose origin it is, as {@link stagesOnSide} places
 * it); else `quoted` while any unit is still quoted; else `complete`.
 *
 * An open outbound `lost` (ruling 212) therefore holds a leg at Return, and an
 * inbound one at Send Back: the same side {@link stagesOnSide} draws it on.
 */
export function sectionForBookings<L extends BookingLadderType>(
  ladder: L,
  bookings: ReadonlyArray<SectionBooking<L>>,
): LadderSection {
  for (const work of workSections(ladder)) {
    const at = chainIndex(work.from);
    const holds = (b: SectionBooking<L>) =>
      CUSTODY_STAGES.some((s) => (b.breakdown[s] ?? 0) > 0 && !stageCloses(ladder, b.type, s) && chainPlace(ladder, s) === at);
    if (bookings.some(holds)) return work.section;
  }
  const read = bookings.map((b) => ({ type: b.type, stages: b.breakdown }));
  if (read.some((b) => (b.stages.quoted ?? 0) > 0)) return SECTION_QUOTED;
  return SECTION_COMPLETE;
}

