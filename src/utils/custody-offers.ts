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
 * | `must_precede_forward` (a loss-mark undo) | the undoable units, capped at `from` |
 * | `draws_through` | units at `from` plus units at the drawn-through step's `from` |
 * | otherwise | units at `from` |
 *
 * The NATURAL offer is the forward step along the chain off the first occupied
 * stage, from `committed` up, that does not close for the line type.
 *
 * ⚠️ **Undos differ by side today, and that is declared, not branched**
 * ({@link OFFER_RULES}): an outbound undo is offered per STAGE (the units at its
 * `from`), an inbound undo per JOURNAL MOVEMENT (the delivery it takes back), as
 * ruling 219 states. Whether the sides converge is not ruled.
 *
 * ⚠️ **Built, not switched.** `tests/custody-offers.test.ts` pins the outbound
 * arm equal to `custodyActionsFor` on every C1 baseline cell and context, and
 * the inbound arm against C1's inbound steps and the manager's undo rule. Rule
 * ids stay the wire vocabulary until W2 (ruling 255), so each offer carries
 * both its transition id and today's rule.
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
  type Sided,
  sidedValue,
  stageCloses,
  type TransitionArm,
} from "../schemas/mod.ts";
import { type LadderBreakdown, type StageCounts, storedStages } from "./custody-status.ts";

/** Where a side's undo offers come from. */
export type UndoGrain = "stage" | "movement";

/** The offer questions whose answer differs by side today. */
export type OfferRuleKey = "undo_grain";

/**
 * **How each side offers an undo**, declared rather than branched.
 */
export const OFFER_RULES: Sided<OfferRuleKey, UndoGrain> = {
  undo_grain: {
    kind: "gap",
    receivable: "stage",
    payable: "movement",
    reason: "The fulfillment row menu undoes by stage (the units at the undo's `from`, net of what records allow). The " +
      "receipt undoes each journal movement as it was recorded, so a delivery is taken back as it arrived and names " +
      "the row and units it moved. Ruling 219 states the inbound arm (the one offer function takes the journal because " +
      "the inbound undo is per movement); ruling 217 puts undos in the row and bulk menus of the one custody page; " +
      "ruling 75 makes a rewind the step's undo row, never a movement reversal.",
    removed_by: "unruled: whether the sides converge on one undo grain or keep this as a business difference. Goal 4 " +
      "and rulings 33 and 80 lean to one grain; decide with M1, the one custody page (rulings 216-217)",
  },
};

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
   * (`CustodyOfferContext.undoable`). Absent, every unit off the holder is read
   * as marked off it and undoable, and none off a return.
   */
  undoable?: Readonly<Partial<Record<string, number>>>;
}

/** One journal movement on this booking, as the movement-grain undo reads it. */
export interface OfferJournalMovement {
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
  /** A movement-grain undo: the movement it takes back. */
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
 * @param journal - The booking's movements, read only on a side whose undos are per movement ({@link OFFER_RULES})
 * @param ctx - What the booking alone does not say
 */
export function custodyOffers<L extends BookingLadderType>(
  ladder: L,
  booking: LadderOfferBooking<L>,
  journal: readonly OfferJournalMovement[],
  ctx: LadderOfferContext,
): LadderOffer[] {
  const stages = storedStages(ladder, booking.type, booking.breakdown);
  const undoGrain = sidedValue(OFFER_RULES.undo_grain, CUSTODY_LADDERS[ladder].side);
  const natural = naturalTransition(ladder, booking.type, stages);
  const unflagged = Math.min(ctx.unflaggedReturned ?? at(stages, "ended"), at(stages, "ended"));

  const maxFor = (id: CustodyTransitionId, slot: LadderTransition<string>): number => {
    const t = CUSTODY_TRANSITIONS[id];
    if (!slot.wire_allowed || slot.wire_pairing !== null) return 0;
    if (gatedByStaging(id) && !ctx.canStage) return 0;
    if (slot.flag_bound === "consumes") return unflagged;
    if (slot.must_precede_forward) {
      const fallback = t.to === "held" ? at(stages, t.from) : 0;
      return Math.min(ctx.undoable?.[slot.rule] ?? (ctx.undoable === undefined ? fallback : 0), at(stages, t.from));
    }
    const through = slot.draws_through === null ? 0 : at(stages, CUSTODY_TRANSITIONS[slot.draws_through].from);
    return at(stages, t.from) + through;
  };

  const offers: LadderOffer[] = [];
  for (const id of CUSTODY_TRANSITION_IDS) {
    const slot = slotOf(ladder, id);
    if (slot === null || armOf(slot, booking.type) === null) continue;
    const direction = CUSTODY_TRANSITIONS[id].direction;
    if (direction === "undo" && undoGrain !== "stage") continue;
    const max = maxFor(id, slot);
    if (max <= 0) continue;
    offers.push({ key: slot.rule, transition: id, rule: slot.rule, label: slot.label, section: slot.section, max, natural: id === natural, direction });
  }
  if (undoGrain === "movement") offers.push(...movementUndos(ladder, booking.type, journal));
  const rank = (o: LadderOffer) => (o.natural ? 0 : o.direction === "forward" ? 1 : 2);
  return offers.sort((x, y) => rank(x) - rank(y));
}

/**
 * The movement-grain undos: each journal movement whose custody step is a
 * forward step on this ladder, outside the `settle` section (a settle is its
 * out-of-service record's to undo), and naming its row, offered as the reverse
 * transition for the movement's own quantity. The lever refuses one the
 * booking can no longer cover.
 */
function movementUndos<L extends BookingLadderType>(
  ladder: L,
  type: LadderLineType<L>,
  journal: readonly OfferJournalMovement[],
): LadderOffer[] {
  const stageOf = (key: string): CustodyStage | undefined => {
    const maps: Readonly<Record<string, Readonly<Record<string, CustodyStage>>>> = CUSTODY_LADDERS[ladder].key_map;
    return maps[type]?.[key];
  };
  const out: LadderOffer[] = [];
  for (const m of journal) {
    if (m.custody === null || m.custody.from === null || m.custody.to === null) continue;
    if (m.path_source_item === null || m.path_source_item.length === 0 || m.quantity <= 0) continue;
    const from = stageOf(m.custody.from);
    const to = stageOf(m.custody.to);
    const id = CUSTODY_TRANSITION_IDS.find((t) => CUSTODY_TRANSITIONS[t].from === from && CUSTODY_TRANSITIONS[t].to === to);
    if (id === undefined || CUSTODY_TRANSITIONS[id].direction !== "forward") continue;
    const forward = slotOf(ladder, id);
    if (forward === null || forward.section === "settle") continue;
    const undoId = inverseTransition(id);
    const undo = slotOf(ladder, undoId);
    if (undo === null) continue;
    out.push({
      key: `${undo.rule}:${m.uid}`,
      transition: undoId,
      rule: undo.rule,
      label: undo.label,
      section: undo.section,
      max: m.quantity,
      natural: false,
      direction: "undo",
      movement: { uid: m.uid, units: m.units.map((u) => u.number), path_source_item: [...m.path_source_item] },
    });
  }
  return out;
}
