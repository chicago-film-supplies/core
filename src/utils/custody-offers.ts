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
 * every unit marked off the holder and none off a return). A row move or a
 * rebook carries its units' history, so the step that put them there is
 * still the one offered, on the row and booking that hold them now (owner,
 * 2026-12-01: an undo reverses a mistake). Today's outbound menu undoes by
 * STAGE; this replaces it at M1. See `movementUndos`.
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
import { parseMovementId } from "./movements.ts";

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
  /** The row it acted for. Absent or empty: no row, so its step cannot be undone through the lever. */
  readonly path_source_item?: readonly string[] | null;
  /**
   * The booking it moved custody on. Absent, the booking being offered on. A
   * rebook crosses bookings, so its undo history is found only in a journal
   * that holds both halves: pass the document's journal with this set.
   */
  readonly uid_booking?: string | null;
  /**
   * Its product. A transfer pairs its halves by session AND product: one order
   * write (an extension over several grains, a grain carry) puts every grain's
   * pair in one session. Absent, halves pair by session alone.
   */
  readonly uid_product?: string;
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
  /** Its id: which of a document journal's movements are its own (`OfferJournalMovement.uid_booking`). */
  readonly uid?: string;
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
  offers.push(...movementUndos(ladder, booking, stages, journal, ctx));
  const rank = (o: LadderOffer) => (o.natural ? 0 : o.direction === "forward" ? 1 : 2);
  return offers.sort((x, y) => rank(x) - rank(y));
}

/** A forward movement an undo may take back: its slot's undo, and where it put its units. */
interface UndoOrigin {
  m: OfferJournalMovement;
  undoId: CustodyTransitionId;
  undo: LadderTransition<string>;
}

/** Units a cell holds, and the forward movement that put them there (`null`: units no recorded step explains). */
interface Holding {
  origin: UndoOrigin | null;
  /** At most this many units of the cell are this holding's. */
  qty: number;
  /** Journal position of the arrival: the newest holding is the highest. */
  seq: number;
  /** The row the units sit on now, as stored. */
  path: string[];
}

/**
 * The undos: each journal movement whose custody step is a forward step this
 * ladder's operator may send (`wire_allowed`, outside `settle`: a settle is its
 * out-of-service record's to undo), offered as the slot's undo (the reverse
 * transition, itself an undo) on the row and booking that hold its units NOW.
 *
 * 🔴 **A movement offers only the units it still accounts for, netted NEWEST
 * FIRST** (owner, 2026-11-30). An undo names no movement (ruling 75), so which
 * forward movement a later undo or a later step took units from is not
 * recorded; this reads it as the newest. Per (booking, row, stage) cell, the
 * units the row still holds there (its journal net) are handed to the cell's
 * holdings newest first, each taking at most its own quantity. So a movement
 * already undone, or whose units moved on, offers nothing, and one row's undos
 * never add up to more than the row holds. Three more budgets are consumed the
 * same way, all on THIS booking:
 *
 * - the booking's stored units at the stage, across every row (the breakdown
 *   wins where a journal is short);
 * - a loss-mark undo's records allowance per rule (`ctx.undoable`; absent,
 *   every unit marked off the holder and none off a return);
 * - on a serialized product, the movement's own UNITS still at the stage on the
 *   row, each unit claimed by the newest holding that put it there.
 *
 * ⭐ **Custody that a TRANSFER moved keeps its history** (owner, 2026-12-01: an
 * undo reverses a mistake, so the step that put the units there is still the
 * one to undo). A row move (`row_move_out` / `row_move_in`) and a rebook (a
 * grain carry, a complete-order repoint, a rental extension and its undo) are
 * written as an out half `{k → null}` and an in half `{null → k}` in one
 * session (paired per product: one write can carry several grains). The out
 * half takes the cell's OLDEST-held units (the newest stay, as
 * the netting reads it) and carries their forward movements in a pool keyed by
 * (session, product, stage); the in half draws on that pool in order, so the carried
 * movement's undo is offered on the row and booking that now hold the units.
 * An in half the pool cannot explain is held by no movement: it occupies units
 * and offers nothing. A rebook crosses bookings, so pass the DOCUMENT's
 * journal, each movement naming `uid_booking`, and the booking's `uid`.
 */
function movementUndos<L extends BookingLadderType>(
  ladder: L,
  booking: LadderOfferBooking<L>,
  stages: StageCounts,
  journal: readonly OfferJournalMovement[],
  ctx: LadderOfferContext,
): LadderOffer[] {
  const type = booking.type;
  const maps: Readonly<Record<string, Readonly<Record<string, CustodyStage>>>> = CUSTODY_LADDERS[ladder].key_map;
  const stageOf = (key: string | null): CustodyStage | undefined => (key === null ? undefined : maps[type]?.[key]);
  const ordered = [...journal].sort(journalOrder);
  const self = booking.uid ?? "";
  const bookingOf = (m: OfferJournalMovement): string => m.uid_booking ?? self;
  const rowOf = (m: OfferJournalMovement): string | null =>
    !m.path_source_item || m.path_source_item.length === 0 ? null : m.path_source_item.join("/");
  const cell = (b: string, row: string, stage: CustodyStage) => `${b}|${row}|${stage}`;
  /** The pool a transfer half pours into or draws from: its session and product, per stage. */
  const poolOf = (m: OfferJournalMovement, stage: CustodyStage): string =>
    `${parseMovementId(m.uid)?.uuidSession ?? m.uid}|${m.uid_product ?? ""}|${stage}`;

  /** The forward movement an undo would take back, or `null` when this step offers none. */
  const originOf = (m: OfferJournalMovement, id: CustodyTransitionId): UndoOrigin | null => {
    const forward = slotOf(ladder, id);
    if (forward === null || !forward.wire_allowed || forward.section === "settle") return null;
    const undoId = inverseTransition(id);
    const undo = slotOf(ladder, undoId);
    if (undo === null || CUSTODY_TRANSITIONS[undoId].direction !== "undo" || armOf(undo, type) === null) return null;
    return { m, undoId, undo };
  };

  const net = new Map<string, number>();
  const unitsAt = new Map<string, Set<number>>();
  const holdings = new Map<string, Holding[]>();
  /** Carried holdings waiting for their in half, per (session, stage). */
  const pool = new Map<string, Array<{ origin: UndoOrigin | null; qty: number; units: number[] }>>();

  const hold = (key: string, h: Holding) => holdings.set(key, [...(holdings.get(key) ?? []), h]);

  /** What each of a cell's holdings has now: its net handed out newest first. */
  const heldNow = (key: string): Array<{ h: Holding; has: number }> => {
    let left = Math.max(0, net.get(key) ?? 0);
    const list = holdings.get(key) ?? [];
    const out: Array<{ h: Holding; has: number }> = [];
    for (let i = list.length - 1; i >= 0; i--) {
      const has = Math.min(list[i].qty, left);
      left -= has;
      out.unshift({ h: list[i], has });
    }
    return out;
  };

  ordered.forEach((m, seq) => {
    const row = rowOf(m);
    if (row === null || m.custody === null || m.quantity <= 0) return;
    const b = bookingOf(m);
    const from = stageOf(m.custody.from);
    const to = stageOf(m.custody.to);
    if (from !== undefined) {
      const key = cell(b, row, from);
      if (to === undefined) {
        // An out half: its units leave the cell oldest-held first, taking their history into the pool.
        // A half that names no units (a row move off any key but `prepped`: a booking's unit
        // sets are not per row) still moves the units its holdings put here, so they travel too.
        let take = m.quantity;
        const carried = pool.get(poolOf(m, from)) ?? [];
        const named = new Set(m.units.map((u) => u.number));
        const here = unitsAt.get(key) ?? new Set<number>();
        for (const { h, has } of heldNow(key)) {
          if (take <= 0) break;
          const part = Math.min(has, take);
          if (part <= 0) continue;
          const own = (h.origin?.m.units ?? []).map((u) => u.number).filter((n) => here.has(n) && (named.size === 0 || named.has(n)));
          const units = own.sort((a, c) => a - c).slice(0, part);
          if (named.size === 0) for (const n of units) here.delete(n);
          h.qty -= part;
          take -= part;
          carried.push({ origin: h.origin, qty: part, units });
        }
        if (take > 0) carried.push({ origin: null, qty: take, units: [] });
        pool.set(poolOf(m, from), carried);
      }
      net.set(key, (net.get(key) ?? 0) - m.quantity);
      for (const u of m.units) unitsAt.get(key)?.delete(u.number);
    }
    if (to !== undefined) {
      const key = cell(b, row, to);
      if (from === undefined) {
        // An in half: it draws on its session's pool, in order.
        let left = m.quantity;
        const carried = pool.get(poolOf(m, to)) ?? [];
        const landing = unitsAt.get(key) ?? new Set<number>();
        while (left > 0 && carried.length > 0) {
          const head = carried[0];
          const part = Math.min(head.qty, left);
          hold(key, { origin: head.origin, qty: part, seq, path: [...m.path_source_item!] });
          // A half naming its units lands them below; one naming none lands what its out half carried.
          if (m.units.length === 0) for (const n of head.units.splice(0, part)) landing.add(n);
          head.qty -= part;
          left -= part;
          if (head.qty <= 0) carried.shift();
        }
        unitsAt.set(key, landing);
        if (left > 0) hold(key, { origin: null, qty: left, seq, path: [...m.path_source_item!] });
      } else {
        // A forward step holds the units it put here; one that offers no undo (a settle, a step made
        // elsewhere) still holds them, so an older step cannot claim them. An undo holds nothing: its
        // units go back to whichever holdings the netting hands them.
        const id = CUSTODY_TRANSITION_IDS.find((t) => CUSTODY_TRANSITIONS[t].from === from && CUSTODY_TRANSITIONS[t].to === to);
        if (id !== undefined && CUSTODY_TRANSITIONS[id].direction === "forward") {
          hold(key, { origin: originOf(m, id), qty: m.quantity, seq, path: [...m.path_source_item!] });
        }
      }
      net.set(key, (net.get(key) ?? 0) + m.quantity);
      const set = unitsAt.get(key) ?? new Set<number>();
      for (const u of m.units) set.add(u.number);
      unitsAt.set(key, set);
    }
  });

  // This booking's holdings, newest first, each consuming the budgets.
  const mine: Array<{ key: string; stage: CustodyStage; h: Holding }> = [];
  for (const [key, list] of holdings) {
    const [b, , stage] = key.split("|") as [string, string, CustodyStage];
    if (b !== self) continue;
    for (const h of list) mine.push({ key, stage, h });
  }
  mine.sort((x, y) => y.h.seq - x.h.seq);

  const rowLeft = new Map<string, number>();
  const stageLeft = new Map<CustodyStage, number>();
  const ruleLeft = new Map<string, number>();
  const claimed = new Set<string>();
  // One offer per (cell, movement): two transfers can bring one movement's units to one row.
  const shares = new Map<string, { origin: UndoOrigin; key: string; path: string[]; seq: number; max: number; units: number[] }>();
  for (const { key, stage, h } of mine) {
    const here = at(stages, stage);
    let max = Math.min(h.qty, Math.max(0, rowLeft.get(key) ?? net.get(key) ?? 0), stageLeft.get(stage) ?? here);
    const origin = h.origin;
    let ruleBudget = 0;
    if (origin !== null && origin.undo.must_precede_forward) {
      // A loss-mark undo's records allowance: absent records, every unit marked off the holder and none off a return.
      const fallback = CUSTODY_TRANSITIONS[origin.undoId].to === "held" ? here : 0;
      ruleBudget = ruleLeft.get(origin.undo.rule) ?? (ctx.undoable === undefined ? fallback : ctx.undoable[origin.undo.rule] ?? 0);
      max = Math.min(max, ruleBudget);
    }
    let units: number[] = [];
    if (origin !== null && origin.m.units.length > 0) {
      const there = unitsAt.get(key) ?? new Set<number>();
      const own = origin.m.units.map((u) => u.number).filter((n) => there.has(n) && !claimed.has(`${key}|${n}`)).sort((a, b) => a - b);
      max = Math.min(max, own.length);
      units = own.slice(0, Math.max(0, max));
      for (const n of units) claimed.add(`${key}|${n}`);
    }
    max = Math.max(0, max);
    rowLeft.set(key, Math.max(0, rowLeft.get(key) ?? net.get(key) ?? 0) - max);
    stageLeft.set(stage, (stageLeft.get(stage) ?? here) - max);
    if (origin === null) continue;
    if (origin.undo.must_precede_forward) ruleLeft.set(origin.undo.rule, ruleBudget - max);
    const id = `${key}|${origin.m.uid}`;
    const prior = shares.get(id);
    shares.set(id, {
      origin,
      key,
      path: h.path,
      seq: Math.min(prior?.seq ?? h.seq, h.seq),
      max: (prior?.max ?? 0) + max,
      units: [...(prior?.units ?? []), ...units].sort((a, b) => a - b),
    });
  }

  return [...shares.values()]
    .filter((s) => s.max > 0)
    .sort((x, y) => x.seq - y.seq)
    .map((s): LadderOffer => {
      // A movement whose units now sit on another row or booking is keyed by where they sit.
      const home = cell(bookingOf(s.origin.m), rowOf(s.origin.m)!, s.key.split("|")[2] as CustodyStage) === s.key;
      return {
        key: home ? `${s.origin.undo.rule}:${s.origin.m.uid}` : `${s.origin.undo.rule}:${s.origin.m.uid}@${s.path.join("/")}`,
        transition: s.origin.undoId,
        rule: s.origin.undo.rule,
        label: s.origin.undo.label,
        section: s.origin.undo.section,
        max: s.max,
        natural: false,
        direction: "undo",
        movement: { uid: s.origin.m.uid, units: s.units, path_source_item: s.path },
      };
    });
}
