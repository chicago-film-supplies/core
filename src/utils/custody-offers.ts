/**
 * **One offer function for both ladders** (custody unification ruling 219; W1
 * step C8, `api-cloudrun/.claude/plans/custody-unification-RECORD.md`).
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
 * | `wire_allowed: false` | not offered: the step is made elsewhere |
 * | a forward step into staging or the holder (`gatedByStaging`) | `0` unless the context opens staging |
 * | `flag_bound: "consumes"` | the unflagged units at `from` |
 * | `draws_through` | units at `from` plus units at the drawn-through step's `from` |
 * | otherwise | units at `from` |
 *
 * 🔴 **Then the holdings bound it** (one-allocator decision A7): given
 * `ctx.holdings`, every offer whose step takes units off a location, forward
 * or undo, is capped at `stepCapacity` (`utils/custody-chain.ts`), the number
 * the clamp and the plan read, so the menu, the clamp and the plan cannot
 * disagree. A `draws_through` step's drawn-through units are PLANNED first
 * (`planStep`) and the step is capped on the holdings that plan leaves: a
 * check-out takes what its prep would stage, never the prep's capacity and its
 * own added together (both would count the booking's own claims). A
 * `shelf_bound` step whose movement carries no lines (a mark on a hire) reads
 * `inServiceUnits` instead, the base its record's flag draws from. An
 * uncounted product's holdings cap nothing (both answer `null`). A step
 * leaving an out-of-service stage is not capped here: its units are its
 * record's, which the menu does not name. This replaces the scalar
 * `shelfUnits`, which capped only a `shelf_bound` step (ruling 322: a hired
 * unit out with a customer cannot be sent back) and could not say whose the
 * units on the shelf were. Absent, no cap: the server re-checks.
 *
 * The NATURAL offer is the forward step along the chain off the first occupied
 * stage, from `committed` up, that does not close for the line type.
 *
 * ## Undos are per JOURNAL MOVEMENT, on both ladders (owner, 2026-11-30)
 *
 * An undo takes back one recorded step: each forward movement on the booking
 * (that is not a step made elsewhere) offers its slot's undo,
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
 * and "this movement's units" are the same number. The transition id is the wire
 * vocabulary since W2 C11 (ruling 255 kept rule ids beside it until then), so
 * each offer carries its transition id alone.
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
  type BookingTypeType,
  type LadderTransition,
  foundDuringKey,
  MOVEMENT_KIND_UNDOES,
  type OOSReasonType,
  OUT_OF_SERVICE_KEYS,
  type OutOfService,
  type MovementCustodyType,
  stageCloses,
  type TransitionArm,
} from "../schemas/mod.ts";
import type { StageCounts } from "./custody-status.ts";
import { type CustodyStepRequest, type Holdings, inServiceUnits, planStep, stepCapacity } from "./custody-chain.ts";
import { journalOrder, type JournalOrdered } from "./journal.ts";
import { parseMovementId } from "./movements.ts";
import { oosConsumes } from "./stock.ts";

/** What an offer list needs that the booking alone does not carry. */
export interface LadderOfferContext {
  /**
   * Whether forward steps into staging and onto the holder are open
   * (`forwardWorkOpen`, `utils/custody-sections.ts`). Returns and losses are never gated.
   */
  canStage: boolean;
  /**
   * The product's holdings and where this row stands in them: every offer
   * whose step takes units off a location is capped at `stepCapacity` (see the
   * module doc). Absent, no cap: the server re-checks.
   */
  holdings?: OfferHoldings;
  /** Returned units not yet flagged (`CustodyApplyContext.unflaggedReturned`); absent, every one at `ended`. */
  unflaggedReturned?: number;
  /**
   * How many units each loss-mark undo may take back, by its transition id
   * (`CustodyOfferContext.undoable`), read off the booking's records. Absent,
   * every unit off the holder is read as marked off it and undoable, and none
   * off a return.
   */
  undoable?: Readonly<Partial<Record<CustodyTransitionId, number>>>;
}

/** The holdings an offer list is capped by, and the row and store its steps would be planned for. */
export interface OfferHoldings {
  /** The product's holdings (`buildHoldings`, `utils/custody-chain.ts`). */
  holdings: Holdings;
  /** The row the menu is for. A step off the staging stage takes this row's claims first. */
  path_source_item: readonly string[];
  /** The booking's store. */
  uid_store: string;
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
  /**
   * What a menu de-duplicates on: the transition id, or
   * `{transition}:{movement uid}` for a movement undo (`@{row path}` appended
   * when the units now sit on another row).
   */
  key: string;
  /** The stage transition: the id the ladder's lever takes on the wire (W2 C11). */
  transition: CustodyTransitionId;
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
  readonly type: BookingTypeType;
  readonly breakdown: StageCounts;
}

/** The ladder's slot on a transition, or `null` where it has none. */
function slotOf(ladder: BookingLadderType, id: CustodyTransitionId): LadderTransition | null {
  const slot = CUSTODY_TRANSITIONS[id][ladder];
  return isLadderTransition(slot) ? slot : null;
}

/** The arm a line type takes on a slot: today's arms are keyed `rental` / `sale`, the two stock-holding types. */
function armOf(slot: LadderTransition, type: string): TransitionArm | null {
  if (type === "rental") return slot.arms.rental;
  if (type === "sale") return slot.arms.sale;
  return null;
}

/** A forward step onto staging or the holder: the steps a fulfillment's status gates (prep, check out). */
function gatedByStaging(id: CustodyTransitionId, slot: LadderTransition): boolean {
  const { from, to } = CUSTODY_TRANSITIONS[id];
  return slot.direction === "forward" && isChainStage(from) && isChainStage(to) && chainIndex(to) <= chainIndex("held");
}

const at = (stages: StageCounts, stage: CustodyStage): number => stages[stage] ?? 0;

/** The natural next step: forward along the chain off the first occupied, still-open chain stage from `committed` up. */
function naturalTransition<L extends BookingLadderType>(
  ladder: L,
  type: BookingTypeType,
  stages: StageCounts,
): CustodyTransitionId | null {
  for (const stage of CUSTODY_STAGES) {
    if (!isChainStage(stage) || chainIndex(stage) < chainIndex("committed")) continue;
    if (at(stages, stage) <= 0 || stageCloses(ladder, type, stage)) continue;
    const next = CUSTODY_TRANSITION_IDS.find((id) => {
      const t = CUSTODY_TRANSITIONS[id];
      return t.from === stage && isChainStage(t.to) && slotOf(ladder, id)?.direction === "forward";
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
  const stages = booking.breakdown ?? {};
  const natural = naturalTransition(ladder, booking.type, stages);
  const unflagged = Math.min(ctx.unflaggedReturned ?? at(stages, "ended"), at(stages, "ended"));

  const cap = holdingsCap(ladder, booking, ctx.holdings);

  const maxFor = (id: CustodyTransitionId, slot: LadderTransition): number => {
    const t = CUSTODY_TRANSITIONS[id];
    if (!slot.wire_allowed) return 0;
    if (gatedByStaging(id, slot) && !ctx.canStage) return 0;
    if (slot.flag_bound === "consumes") return cap.of(id, unflagged);
    if (slot.draws_through === null) return cap.of(id, at(stages, t.from));
    const through = at(stages, CUSTODY_TRANSITIONS[slot.draws_through].from);
    const drawn = cap.through(slot.draws_through, through);
    return cap.of(id, at(stages, t.from) + drawn.quantity, drawn.holdings);
  };

  const offers: LadderOffer[] = [];
  for (const id of CUSTODY_TRANSITION_IDS) {
    const slot = slotOf(ladder, id);
    if (slot === null || slot.direction !== "forward" || armOf(slot, booking.type) === null) continue;
    const max = maxFor(id, slot);
    if (max <= 0) continue;
    offers.push({ key: id, transition: id, label: slot.label, section: slot.section, max, natural: id === natural, direction: "forward" });
  }
  offers.push(...movementUndos(ladder, booking, stages, journal, ctx, cap));
  const rank = (o: LadderOffer) => (o.natural ? 0 : o.direction === "forward" ? 1 : 2);
  return offers.sort((x, y) => rank(x) - rank(y));
}

/**
 * How the holdings bound one booking's offers (decision A7). Without holdings
 * every cap is the identity.
 */
interface HoldingsCap {
  /** `n`, at most what the step could take off the holdings (on `row`, default the menu's). */
  of(id: CustodyTransitionId, n: number, holdings?: Holdings, row?: readonly string[]): number;
  /**
   * A drawn-through step planned for `n` units: how many it would move, and the
   * holdings it leaves for the step that draws through it.
   */
  through(id: CustodyTransitionId, n: number): { quantity: number; holdings?: Holdings };
}

function holdingsCap<L extends BookingLadderType>(
  ladder: L,
  booking: LadderOfferBooking<L>,
  oh: OfferHoldings | undefined,
): HoldingsCap {
  if (oh === undefined) return { of: (_id, n) => n, through: (_id, n) => ({ quantity: n }) };
  if (booking.uid === undefined) throw new Error("custodyOffers: holdings cap a booking's offers only when the booking names its uid");
  const uid = booking.uid;
  /** The step as the planner reads it, or `null` where the holdings do not bound it. */
  const request = (id: CustodyTransitionId, quantity: number, row: readonly string[]): CustodyStepRequest | null => {
    const slot = slotOf(ladder, id);
    if (slot === null || armOf(slot, booking.type) === null) return null;
    // Its units are its out-of-service record's, which the menu does not name.
    if (CUSTODY_LADDERS[ladder].stages[CUSTODY_TRANSITIONS[id].from].reason !== null) return null;
    return {
      kind: "custody",
      ladder,
      transition: id,
      line_type: booking.type,
      uid_booking: uid,
      path_source_item: [...row],
      quantity,
      uid_store: oh.uid_store,
    };
  };
  return {
    of(id, n, holdings = oh.holdings, row = oh.path_source_item) {
      const req = request(id, n, row);
      const c = req === null ? null : stepCapacity(holdings, req) ?? (slotOf(ladder, id)?.shelf_bound ? inServiceUnits(holdings) : null);
      return c === null ? n : Math.min(n, c);
    },
    through(id, n) {
      const req = request(id, n, oh.path_source_item);
      if (req === null || n <= 0) return { quantity: n };
      const plan = planStep(oh.holdings, req);
      return { quantity: n - plan.shortage, holdings: plan.holdings };
    },
  };
}

/** A forward movement an undo may take back: its slot's undo, and where it put its units. */
interface UndoOrigin {
  m: OfferJournalMovement;
  undoId: CustodyTransitionId;
  undo: LadderTransition;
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
 * ladder's operator may send (`wire_allowed`), offered as the slot's undo (the reverse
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
 * - a loss-mark undo's records allowance per transition (`ctx.undoable`; absent,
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
  cap: HoldingsCap,
): LadderOffer[] {
  const type = booking.type;
  const stageOf = (key: CustodyStage | null): CustodyStage | undefined => key ?? undefined;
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
    if (forward === null || !forward.wire_allowed) return null;
    const undoId = inverseTransition(id);
    const undo = slotOf(ladder, undoId);
    if (undo === null || undo.direction !== "undo" || armOf(undo, type) === null) return null;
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
        // A half that names no units (a row move off any key but `staged`: a booking's unit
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
        // A forward step holds the units it put here; one that offers no undo (a step made
        // elsewhere) still holds them, so an older step cannot claim them. An undo holds nothing: its
        // units go back to whichever holdings the netting hands them.
        const id = CUSTODY_TRANSITION_IDS.find((t) => CUSTODY_TRANSITIONS[t].from === from && CUSTODY_TRANSITIONS[t].to === to);
        // An undo CODE is an undo whatever its stages read: a return to service taken back (`ended → lost`,
        // ruling 330) spells a forward mark, and its units go back to the mark that put them there.
        const code = parseMovementId(m.uid)?.code;
        const walksBack = code !== undefined && MOVEMENT_KIND_UNDOES[code] !== undefined;
        if (id !== undefined && !walksBack && slotOf(ladder, id)?.direction === "forward") {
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
  const ruleLeft = new Map<CustodyTransitionId, number>();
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
      ruleBudget = ruleLeft.get(origin.undoId) ?? (ctx.undoable === undefined ? fallback : ctx.undoable[origin.undoId] ?? 0);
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
    if (origin.undo.must_precede_forward) ruleLeft.set(origin.undoId, ruleBudget - max);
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
    .map((s) => {
      const max = cap.of(s.origin.undoId, s.max, undefined, s.path);
      return { ...s, max, units: s.units.slice(0, max) };
    })
    .filter((s) => s.max > 0)
    .sort((x, y) => x.seq - y.seq)
    .map((s): LadderOffer => {
      // A movement whose units now sit on another row or booking is keyed by where they sit.
      const home = cell(bookingOf(s.origin.m), rowOf(s.origin.m)!, s.key.split("|")[2] as CustodyStage) === s.key;
      return {
        key: home ? `${s.origin.undoId}:${s.origin.m.uid}` : `${s.origin.undoId}:${s.origin.m.uid}@${s.path.join("/")}`,
        transition: s.origin.undoId,
        label: s.origin.undo.label,
        section: s.origin.undo.section,
        max: s.max,
        natural: false,
        direction: "undo",
        movement: { uid: s.origin.m.uid, units: s.units, path_source_item: s.path },
      };
    });
}

// ── marks on a bought line (ruling 322) ──────────────────────────────

/** One mark a receipt may offer on a line CFS owns. It opens a record; the booking does not move. */
export interface OwnedMarkOffer {
  /** What a menu de-duplicates on, as {@link LadderOffer.key}: the mark's transition id. */
  key: CustodyTransitionId;
  reason: OOSReasonType;
  label: string;
  section: string;
  /** The most units it can take right now. Always > 0. */
  max: number;
}

/**
 * **The marks a receipt offers on a bought line** (rulings 319, 322): lost,
 * damaged, cleaning and maintenance, as on a hired one. CFS owns the unit, so a
 * mark is no step of the booking (its inbound slot has no arm for the line
 * type) and {@link custodyOffers} cannot offer it: it is a standalone
 * out-of-service record naming the receipt in `found_during`, and a finished
 * purchase does not reopen.
 *
 * The cap is the LEAST of what the line received less what is already marked
 * from it and still open, and the in-service units on the shelf: unnumbered
 * units are pooled, so any of a product's receipts may mark them.
 *
 * `[]` on a hired line, whose marks are its booking's own steps.
 */
export function ownedMarkOffers(
  line: {
    type: BookingTypeType;
    uid_purchase: string;
    path: readonly string[];
    /** Units the row has received (`custodyBySourceItem`). */
    received: number;
  },
  records: ReadonlyArray<Pick<OutOfService, "status" | "quantity" | "breakdown" | "found_during">>,
  shelfUnits: number,
): OwnedMarkOffer[] {
  const row = line.path.join("/");
  const key = foundDuringKey({ source: { collection: "purchases", uid: line.uid_purchase }, path_source_item: [...line.path] });
  let open = 0;
  for (const r of records) {
    if (foundDuringKey(r.found_during) === key && r.found_during?.path_source_item.join("/") === row) open += oosConsumes(r);
  }
  const max = Math.min(line.received - open, shelfUnits);
  if (max <= 0) return [];
  return OUT_OF_SERVICE_KEYS.flatMap((reason): OwnedMarkOffer[] => {
    const id = CUSTODY_TRANSITION_IDS.find((t) => {
      const slot = slotOf("inbound", t);
      return CUSTODY_TRANSITIONS[t].to === reason && slot?.shelf_bound === true;
    });
    const slot = id === undefined ? null : slotOf("inbound", id);
    if (id === undefined || slot === null || armOf(slot, line.type) !== null) return [];
    return [{ key: id, reason, label: slot.label, section: slot.section, max }];
  });
}
