/**
 * **One offer function for both ladders** (custody unification ruling 219; W1
 * step C8, `api-cloudrun/.claude/plans/custody-unification.md`).
 *
 * What may an operator do next on one booking? Today the outbound ladder
 * answers with `custodyActionsFor` (`utils/custody.ts`), and the inbound one
 * has no function: the manager's receipt forms send forward steps and
 * `undoActionFor` (`manager/src/utils/inboundActions.ts`) offers each journal
 * movement's undo. {@link custodyOffers} answers both from `CUSTODY_TRANSITIONS`
 * and the booking's stages, so a menu never restates the rule table.
 *
 * Every number comes off a slot field:
 *
 * | slot | the offer's `max` |
 * |---|---|
 * | `wire_allowed: false`, or `wire_pairing` set | not offered: the step is made elsewhere or only beside another |
 * | a forward step into staging or the holder (`gatedByStaging`) | `0` unless the context opens staging |
 * | `flag_bound: "consumes"` | the unflagged units at `from` |
 * | `draws_through` | units at `from` plus units at the drawn-through step's `from` |
 * | otherwise | units at `from` |
 *
 * The NATURAL offer is the forward step along the chain off the first occupied
 * stage, from `committed` up, that does not close for the line type.
 *
 * ## Undos are per JOURNAL MOVEMENT, on both ladders (owner, 2026-11-30)
 *
 * An undo takes back one recorded step: each forward movement on the booking
 * (outside `settle`, and not a step made elsewhere) offers its slot's undo,
 * naming the movement's row and units, so a delivery is taken back as it
 * arrived and a serialized unit is never picked twice (ruling 75: a rewind is
 * the step's typed undo row; ruling 219). Its `max` is the share of the units
 * its ROW still holds at the stage it moved them TO, handed out NEWEST FIRST
 * over the row's movements into that stage (a step already undone, or whose
 * units have moved on, offers nothing), capped at its own quantity, the
 * booking's stored units there and, for a loss-mark undo
 * (`must_precede_forward`), what the records allow (`ctx.undoable`; absent,
 * every unit marked off the holder and none off a return). Today's outbound
 * menu undoes by STAGE; this replaces it at M1. See `movementUndos`.
 *
 * ⚠️ **Built, not switched.** `tests/custody-offers.test.ts` pins the forward
 * offers equal to `custodyActionsFor` on every C1 baseline cell and over a
 * sweep, and each outbound stage-undo's capacity equal to the movement undo
 * of a movement large enough to hold it (alone on its row), and the netting
 * over multi-step journals against hand-worked literals. That second half is
 * what the first could not see: on a one-movement journal "the stage's units"
 * and "this movement's units" are the same number. Rule ids stay the wire vocabulary
 * until W2 (ruling 255), so each offer carries both its transition id and
 * today's rule.
 *
 * @module
 */
import {
  type BookingLadderType,
  chainIndex,
  CUSTODY_LADDERS,
  CUSTODY_STAGES,
  CUSTODY_TRANSITION_IDS,
  CUSTODY_TRANSITIONS,
  type CustodyStage,
  type CustodyTransitionId,
  inverseTransition,
  isChainStage,
  isLadderTransition,
  type LadderLineType,
  type LadderTransition,
  type MovementCustodyType,
  stageCloses,
  type TransitionArm,
} from "../schemas/mod.ts";
import { type LadderBreakdown, type StageCounts, storedStages } from "./custody-status.ts";
import { journalOrder, type JournalOrdered } from "./journal.ts";

/** What an offer list needs that the booking alone does not carry. */
export interface LadderOfferContext {
  /**
   * Whether forward steps into staging and onto the holder are open
   * (`canPrepCheckout` on a fulfillment). Returns and losses are never gated.
   */
  canStage: boolean;
  /** Returned units not yet flagged (`CustodyApplyContext.unflaggedReturned`); absent, every one at `ended`. */
  unflaggedReturned?: number;
  /**
   * How many units each loss-mark undo may take back, by today's wire rule id
   * (`CustodyOfferContext.undoable`), read off the booking's records. Absent,
   * every unit off the holder is read as marked off it and undoable, and none
   * off a return.
   */
  undoable?: Readonly<Partial<Record<string, number>>>;
}

/**
 * One journal movement on this booking, as the movement-grain undo reads it.
 * `date` and `number` order the journal ({@link journalOrder}), so a caller
 * may pass it in any order: an undo nets newest first.
 */
export interface OfferJournalMovement extends JournalOrdered {
  readonly uid: string;
  readonly custody: MovementCustodyType | null;
  readonly quantity: number;
  readonly units: ReadonlyArray<{ readonly number: number }>;
  readonly path_source_item: readonly string[] | null;
}

/** One action the UI may offer on a booking. */
export interface LadderOffer {
  /** What a menu de-duplicates on: the rule id, or `{rule}:{movement uid}` for a movement undo. */
  key: string;
  /** The stage transition. */
  transition: CustodyTransitionId;
  /** Today's wire rule id on this ladder (W1; ruling 221 retires it at W2). */
  rule: string;
  /** The operator-facing verb on this ladder. */
  label: string;
  /** The menu group. */
  section: string;
  /** The most units the offer can take right now. Always > 0. */
  max: number;
  /** The booking's natural next action. At most one offer carries it. */
  natural: boolean;
  direction: "forward" | "undo";
  /** An undo: the movement it takes back. */
  movement?: { uid: string; units: number[]; path_source_item: string[] };
}

/** A booking as {@link custodyOffers} reads it. */
export interface LadderOfferBooking<L extends BookingLadderType> {
  readonly type: LadderLineType<L>;
  readonly breakdown: LadderBreakdown<L>;
}

/** The ladder's slot on a transition, or `null` where it has none. */
function slotOf(ladder: BookingLadderType, id: CustodyTransitionId): LadderTransition<string> | null {
  const slot = CUSTODY_TRANSITIONS[id][ladder];
  return isLadderTransition<string>(slot) ? slot : null;
}

/** The arm a line type takes on a slot: today's arms are keyed `rental` / `sale`, the two stock-holding types. */
function armOf(slot: LadderTransition<string>, type: string): TransitionArm | null {
  if (type === "rental") return slot.arms.rental;
  if (type === "sale") return slot.arms.sale;
  return null;
}

/** A forward step onto staging or the holder: the steps a fulfillment's status gates (prep, check out). */
function gatedByStaging(id: CustodyTransitionId): boolean {
  const { from, to, direction } = CUSTODY_TRANSITIONS[id];
  return direction === "forward" && isChainStage(from) && isChainStage(to) && chainIndex(to) <= chainIndex("held");
}

const at = (stages: StageCounts, stage: CustodyStage): number => stages[stage] ?? 0;

/** The natural next step: forward along the chain off the first occupied, still-open chain stage from `committed` up. */
function naturalTransition<L extends BookingLadderType>(
  ladder: L,
  type: LadderLineType<L>,
  stages: StageCounts,
): CustodyTransitionId | null {
  for (const stage of CUSTODY_STAGES) {
    if (!isChainStage(stage) || chainIndex(stage) < chainIndex("committed")) continue;
    if (at(stages, stage) <= 0 || stageCloses(ladder, type, stage)) continue;
    const next = CUSTODY_TRANSITION_IDS.find((id) => {
      const t = CUSTODY_TRANSITIONS[id];
      return t.direction === "forward" && t.from === stage && isChainStage(t.to) && slotOf(ladder, id) !== null;
    });
    // An occupied open stage with no forward chain step (a transit stage) offers no natural.
    return next ?? null;
  }
  return null;
}

/**
 * Every action the UI may offer on this booking, natural next first, then
 * forward in table order, then undos.
 *
 * @param ladder - The booking's ladder
 * @param booking - Its line type and stored breakdown
 * @param journal - The booking's movements: each forward one offers its undo
 * @param ctx - What the booking alone does not say
 */
export function custodyOffers<L extends BookingLadderType>(
  ladder: L,
  booking: LadderOfferBooking<L>,
  journal: readonly OfferJournalMovement[],
  ctx: LadderOfferContext,
): LadderOffer[] {
  const stages = storedStages(ladder, booking.type, booking.breakdown);
  const natural = naturalTransition(ladder, booking.type, stages);
  const unflagged = Math.min(ctx.unflaggedReturned ?? at(stages, "ended"), at(stages, "ended"));

  const maxFor = (id: CustodyTransitionId, slot: LadderTransition<string>): number => {
    const t = CUSTODY_TRANSITIONS[id];
    if (!slot.wire_allowed || slot.wire_pairing !== null) return 0;
    if (gatedByStaging(id) && !ctx.canStage) return 0;
    if (slot.flag_bound === "consumes") return unflagged;
    const through = slot.draws_through === null ? 0 : at(stages, CUSTODY_TRANSITIONS[slot.draws_through].from);
    return at(stages, t.from) + through;
  };

  const offers: LadderOffer[] = [];
  for (const id of CUSTODY_TRANSITION_IDS) {
    if (CUSTODY_TRANSITIONS[id].direction !== "forward") continue;
    const slot = slotOf(ladder, id);
    if (slot === null || armOf(slot, booking.type) === null) continue;
    const max = maxFor(id, slot);
    if (max <= 0) continue;
    offers.push({ key: slot.rule, transition: id, rule: slot.rule, label: slot.label, section: slot.section, max, natural: id === natural, direction: "forward" });
  }
  offers.push(...movementUndos(ladder, booking.type, stages, journal, ctx));
  const rank = (o: LadderOffer) => (o.natural ? 0 : o.direction === "forward" ? 1 : 2);
  return offers.sort((x, y) => rank(x) - rank(y));
}

/**
 * The undos: each journal movement whose custody step is a forward step this
 * ladder's operator may send (`wire_allowed`, outside `settle`: a settle is its
 * out-of-service record's to undo), naming its row, offered as the slot's undo
 * (the reverse transition, itself an undo). Offers come back in journal order.
 *
 * 🔴 **A movement offers only the units it still accounts for, netted NEWEST
 * FIRST** (owner, 2026-11-30). An undo names no movement (ruling 75), so which
 * forward movement a later undo or a later step took units from is not
 * recorded; this reads it as the newest. Per (row, stage), the units the ROW
 * still holds at the stage (its journal net) are handed to the forward
 * movements INTO that stage newest first, each taking at most its own
 * quantity. So a movement already undone, or whose units moved on, offers
 * nothing, and one row's undos never add up to more than the row holds. Three
 * more budgets are consumed the same way:
 *
 * - the booking's stored units at the stage, across every row (the breakdown
 *   wins where a journal is short);
 * - a loss-mark undo's records allowance per rule (`ctx.undoable`; absent,
 *   every unit marked off the holder and none off a return);
 * - on a serialized product, the movement's own UNITS still at the stage on its
 *   row, each unit claimed by the newest movement that put it there.
 *
 * ⚠️ Units a row received by a row move or a rebook (`{null → k}`) have no
 * forward movement on the row, so nothing offers their undo here.
 */
function movementUndos<L extends BookingLadderType>(
  ladder: L,
  type: LadderLineType<L>,
  stages: StageCounts,
  journal: readonly OfferJournalMovement[],
  ctx: LadderOfferContext,
): LadderOffer[] {
  const maps: Readonly<Record<string, Readonly<Record<string, CustodyStage>>>> = CUSTODY_LADDERS[ladder].key_map;
  const stageOf = (key: string | null): CustodyStage | undefined => (key === null ? undefined : maps[type]?.[key]);
  const ordered = [...journal].sort(journalOrder);
  const rowOf = (m: OfferJournalMovement): string | null =>
    m.path_source_item === null || m.path_source_item.length === 0 ? null : m.path_source_item.join("/");

  // Each row's net units and named units per stage, folded in journal order.
  const net = new Map<string, number>();
  const unitsAt = new Map<string, Set<number>>();
  const cell = (row: string, stage: CustodyStage) => `${row}|${stage}`;
  for (const m of ordered) {
    const row = rowOf(m);
    if (row === null || m.custody === null) continue;
    const from = stageOf(m.custody.from);
    const to = stageOf(m.custody.to);
    if (from !== undefined) {
      net.set(cell(row, from), (net.get(cell(row, from)) ?? 0) - m.quantity);
      for (const u of m.units) unitsAt.get(cell(row, from))?.delete(u.number);
    }
    if (to !== undefined) {
      net.set(cell(row, to), (net.get(cell(row, to)) ?? 0) + m.quantity);
      const set = unitsAt.get(cell(row, to)) ?? new Set<number>();
      for (const u of m.units) set.add(u.number);
      unitsAt.set(cell(row, to), set);
    }
  }

  interface Candidate {
    m: OfferJournalMovement;
    row: string;
    at: CustodyStage;
    undoId: CustodyTransitionId;
    undo: LadderTransition<string>;
  }
  const candidates: Candidate[] = [];
  for (const m of ordered) {
    const row = rowOf(m);
    if (row === null || m.custody === null || m.quantity <= 0) continue;
    const from = stageOf(m.custody.from);
    const to = stageOf(m.custody.to);
    if (from === undefined || to === undefined) continue;
    const id = CUSTODY_TRANSITION_IDS.find((t) => CUSTODY_TRANSITIONS[t].from === from && CUSTODY_TRANSITIONS[t].to === to);
    if (id === undefined || CUSTODY_TRANSITIONS[id].direction !== "forward") continue;
    const forward = slotOf(ladder, id);
    if (forward === null || !forward.wire_allowed || forward.section === "settle") continue;
    const undoId = inverseTransition(id);
    const undo = slotOf(ladder, undoId);
    if (undo === null || CUSTODY_TRANSITIONS[undoId].direction !== "undo" || armOf(undo, type) === null) continue;
    candidates.push({ m, row, at: to, undoId, undo });
  }

  // The budgets, each consumed newest first.
  const rowLeft = new Map<string, number>();
  const stageLeft = new Map<CustodyStage, number>();
  const ruleLeft = new Map<string, number>();
  const claimed = new Set<string>();
  const shares = new Map<OfferJournalMovement, { max: number; units: number[] }>();
  for (const c of [...candidates].reverse()) {
    const key = cell(c.row, c.at);
    const here = at(stages, c.at);
    // A loss-mark undo's records allowance: absent records, every unit marked off the holder and none off a return.
    const fallback = CUSTODY_TRANSITIONS[c.undoId].to === "held" ? here : 0;
    const ruleBudget = ruleLeft.get(c.undo.rule) ?? (ctx.undoable === undefined ? fallback : ctx.undoable[c.undo.rule] ?? 0);
    let max = Math.min(c.m.quantity, Math.max(0, rowLeft.get(key) ?? net.get(key) ?? 0), stageLeft.get(c.at) ?? here);
    if (c.undo.must_precede_forward) max = Math.min(max, ruleBudget);
    let units: number[] = [];
    if (c.m.units.length > 0) {
      const there = unitsAt.get(key) ?? new Set<number>();
      const mine = c.m.units.map((u) => u.number).filter((n) => there.has(n) && !claimed.has(`${key}|${n}`)).sort((a, b) => a - b);
      max = Math.min(max, mine.length);
      units = mine.slice(0, Math.max(0, max));
      for (const n of units) claimed.add(`${key}|${n}`);
    }
    max = Math.max(0, max);
    rowLeft.set(key, Math.max(0, rowLeft.get(key) ?? net.get(key) ?? 0) - max);
    stageLeft.set(c.at, (stageLeft.get(c.at) ?? here) - max);
    if (c.undo.must_precede_forward) ruleLeft.set(c.undo.rule, ruleBudget - max);
    shares.set(c.m, { max, units });
  }

  const out: LadderOffer[] = [];
  for (const c of candidates) {
    const share = shares.get(c.m)!;
    if (share.max <= 0) continue;
    out.push({
      key: `${c.undo.rule}:${c.m.uid}`,
      transition: c.undoId,
      rule: c.undo.rule,
      label: c.undo.label,
      section: c.undo.section,
      max: share.max,
      natural: false,
      direction: "undo",
      movement: { uid: c.m.uid, units: share.units, path_source_item: [...c.m.path_source_item!] },
    });
  }
  return out;
}
