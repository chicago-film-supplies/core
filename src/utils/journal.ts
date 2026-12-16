/**
 * The movement journal, folded: the orders a fold may use, and the custody
 * replay as projections over it (stock campaign P1, api-cloudrun#1240).
 *
 * ```ts
 * import { foldJournal, journalOrder, custodyByBooking } from "@cfs/core/utils/journal";
 * ```
 *
 * ## Two orders, because two questions
 *
 * Three folds each ordered the journal their own way: the custody replay
 * grouped by `date` instant with no tiebreak; the ledger replay sorted `date_fs`
 * then `number`; and the unit replay sorted `created_at` then `number`. They
 * answer two different questions, so they need exactly two orders:
 *
 * - **What happened, in what order** — {@link journalOrder}: the movement's own
 *   `date` instant, then its `number`. Custody folds use it. A rebook pair is
 *   numbered `rebook_out` first precisely so that a fold takes it first.
 * - **What a writer applied, in what order** — {@link replayOrder}: what a
 *   replay must use to reproduce a stored ledger or roster, since basis and
 *   roster state depend on the order movements were applied, not the order
 *   they happened (api-cloudrun#1255). {@link recordOrder} is its live-writer
 *   half.
 *
 * ## The replay identity, and why it covers exactly the history keys
 *
 * `calculateBookingBreakdown` carries every custody-history key forward
 * verbatim and re-derives only the plan keys, so the order path never
 * ORIGINATES a unit in a history key; only the fulfillment ladder does, and it
 * writes a movement for every step. Hence
 *
 *     net[k] = Σ(movements with custody.to === k) − Σ(movements with custody.from === k)
 *     net[k] === booking.breakdown[k]        for k in CUSTODY_HISTORY_KEYS
 *
 * The plan keys move with an order's status, a planning act with no event, so
 * they are deliberately outside the identity. **The stored breakdown wins on
 * disagreement**: a divergence is a bug report about the journal, never a
 * licence to rewrite the booking.
 *
 * ## Two ladders, and a movement's stored `ladder` says which (7a, C10; W2)
 *
 * An outbound booking (an order's) and an inbound one (a purchase's) sit in
 * one collection, `bookings` (W2 C13), keyed by one stage vocabulary whose
 * stages mean a different place on each ladder. So a custody pair cannot be
 * folded until its LADDER is known, and the ladder is the movement's own
 * stored `ladder` — never the key, never the booking id (one id grammar on
 * both), and since W2 never the type (`stage` runs on both).
 *
 * Every custody projection therefore takes the ladder it folds and SKIPS every
 * movement of the other one: {@link custodyByBooking}, {@link custodyByGrain},
 * {@link orphanedCustody}, {@link unitsByBooking} and {@link replayCustody}.
 * A caller wanting both runs two projections in one {@link foldJournal} pass.
 * The inbound identity is the outbound one over `CUSTODY_HISTORY_KEYS`, judged
 * by {@link classifyInboundReplay}.
 *
 * Lifted from api-cloudrun's custodyReplay module (`replayCustody`,
 * `classifyReplay`; deleted there in stock campaign P3), unchanged in behaviour. How the audit judges each verdict
 * (the cutover instant, `booking.created_at`) stays in the audit.
 *
 * @module
 */
import {
  CUSTODY_LADDERS,
  type BookingBreakdown,
  type BookingLadderType,
  type BookingTypeType,
  CUSTODY_HISTORY_KEYS,
  type DocSourceType,
  INBOUND_RECEIVED_KEYS,
  INBOUND_RETURNED_KEYS,
  type Movement,
  OUTBOUND_RECEIVED_KEYS,
  OUTBOUND_RETURNED_KEYS,
  type MovementCustodyType,
  type MovementKindCode,
  type MovementTypeType,
  ownsKey,
} from "../schemas/mod.ts";
import type { FirestoreTimestampType, FirestoreTimestampValue } from "../schemas/common.ts";
import { breakdownQuantity } from "./bookings.ts";
import { parseBookingId } from "./booking-id.ts";
import { shelfFreeDelta } from "./movements.ts";
import { foldRosterUnits, RosterFoldError, type RosterMovement, type RosterUnits } from "./units.ts";

// ── The one order ────────────────────────────────────────────────────

/** The fields {@link journalOrder} reads. */
export interface JournalOrdered {
  /** The movement's Chicago-offset instant. */
  date: string;
  /** Its document number: the tiebreak inside one instant. */
  number: number;
}

/**
 * The journal's order: `Date.parse(date)` ascending, then `number`.
 *
 * Instants are compared parsed, never as strings: Chicago-offset text does not
 * sort as time across a DST change. Within one instant the number decides,
 * which is what puts a rebook pair's `rebook_out` before its `rebook_in` and a
 * reconstructed ladder's legs in the order they happened.
 */
export function journalOrder(a: JournalOrdered, b: JournalOrdered): number {
  return Date.parse(a.date) - Date.parse(b.date) || a.number - b.number;
}

// ── The writer's order ───────────────────────────────────────────────

/**
 * The last `--write` run of the 2026-10 journal rebuild (api-cloudrun#1088).
 *
 * Measured on prod 2026-10-09. The rebuild wrote three times on 2026-10-03 —
 * 04:03:58.152Z (22,012 movements sharing that `created_at`), 06:09:44.184Z (43)
 * and 15:20:59.228Z (12) — and each run re-derived EVERY ledger by folding the
 * whole journal in business-date order. The first movement any live writer
 * recorded is 16:11:30.695Z. So a movement whose `created_at` is at or before
 * this instant reached its ledger through a business-order fold, and one after
 * it through the live writer, which applies movements as they arrive.
 *
 * ⚠️ Prod's instant. Dev's rebuild ran at 2026-10-02T20:32:30.134Z and dev also
 * holds prod rows mirrored in, so a dev replay under this cut is approximate —
 * dev is ephemeral and never the reference.
 */
export const REBUILD_AT_MS: number = Date.parse("2026-10-03T15:20:59.228Z");

/** The fields {@link recordOrder} and {@link replayOrder} read. */
export interface RecordOrdered {
  /** When the movement was recorded. A write sentinel is refused, never ordered. */
  created_at: FirestoreTimestampType;
  /** Its document number: the tiebreak inside one `created_at`. */
  number: number;
}

function createdMs(m: RecordOrdered): number {
  const c = m.created_at;
  if (typeof (c as FirestoreTimestampValue).toMillis !== "function") {
    throw new Error(
      `movement #${m.number}: created_at is not a stored Timestamp, so it has no order — ` +
        `a write sentinel reached a replay`,
    );
  }
  return (c as FirestoreTimestampValue).toMillis();
}

/**
 * Record order: `created_at`, then `number` — the order the live ledger writer
 * applied movements in (`commitLedgerMovements` folds a batch as it arrives).
 *
 * A backdated movement is recorded late, so it applies late: it moves basis
 * from the moment it is recorded, not from its business date.
 */
export function recordOrder(a: RecordOrdered, b: RecordOrdered): number {
  return createdMs(a) - createdMs(b) || a.number - b.number;
}

/** The fields {@link replayOrder} reads. */
export interface ReplayOrdered extends JournalOrdered, RecordOrdered {}

/**
 * The order the writers actually applied the journal in, which is what a replay
 * must use to reproduce a stored ledger or roster.
 *
 * Two eras, split at {@link REBUILD_AT_MS}:
 *
 * - **At or before it**, {@link journalOrder}: the rebuild folded the whole
 *   journal by business date. Record order is wrong here — the rebuild CARRIED
 *   older movements with their original `created_at`, so they would replay
 *   ahead of the supply that preceded them on the shelf and relieve $0
 *   (`costOfUnits` returns 0 when held is 0 or less).
 * - **After it**, {@link recordOrder}: the live writer applied on arrival.
 *   Business order is wrong here — a backdated purchase would move basis for
 *   every movement between its date and its recording.
 *
 * Every earlier-era movement precedes every later one.
 *
 * ⚠️ Inside the earlier era this approximates the rebuild rather than
 * reproducing it: the rebuild broke a same-instant tie by an internal rank and
 * a carried movement kept its old `number`, neither of which is stored.
 */
export function replayOrder(a: ReplayOrdered, b: ReplayOrdered): number {
  const aRebuilt = createdMs(a) <= REBUILD_AT_MS;
  const bRebuilt = createdMs(b) <= REBUILD_AT_MS;
  if (aRebuilt !== bRebuilt) return aRebuilt ? -1 : 1;
  return aRebuilt ? journalOrder(a, b) : recordOrder(a, b);
}

// ── The two ladders ──────────────────────────────────────────────────

/**
 * A custody-history key of one ladder: what that ladder's replay identity
 * covers. The plan keys are not members — they move with the source document's
 * status, a planning act with no event.
 */
// `L` keeps the per-ladder call sites typed; both ladders share one vocabulary since W2 C10.
export type LadderHistoryKeyType<L extends BookingLadderType> = typeof CUSTODY_HISTORY_KEYS[number];

/** Net units per custody-history key of one ladder, all keys stated. */
export type LadderNet<L extends BookingLadderType> = Record<LadderHistoryKeyType<L>, number>;

/** Net units per OUTBOUND custody-history key (`CUSTODY_HISTORY_KEYS`). */
export type CustodyNet = LadderNet<"outbound">;

/** Net units per INBOUND custody-history key (`CUSTODY_HISTORY_KEYS`). */
export type InboundCustodyNet = LadderNet<"inbound">;

/** The custody-history stages, as a set: one vocabulary for both ladders since W2 C10. */
const HISTORY_SET: ReadonlySet<string> = new Set(CUSTODY_HISTORY_KEYS);

/**
 * One ladder's custody-history keys, in ladder order. Both ladders share the
 * stage vocabulary since W2 C10, so `ladder` no longer selects anything; it is
 * kept so a call site still states which ladder it reads.
 */
export function ladderHistoryKeys<L extends BookingLadderType>(_ladder: L): readonly LadderHistoryKeyType<L>[] {
  return CUSTODY_HISTORY_KEYS;
}

function emptyNet<L extends BookingLadderType>(_ladder: L): LadderNet<L> {
  const net: Record<string, number> = {};
  for (const k of CUSTODY_HISTORY_KEYS) net[k] = 0;
  return net as LadderNet<L>;
}

/**
 * Add one custody pair to a net. A plan stage contributes nothing on its end.
 * The caller has already established the pair IS of the net's ladder.
 */
function addCustody(
  net: Record<string, number>,
  m: { custody: MovementCustodyType | null; quantity: number },
): void {
  if (!m.custody) return;
  const history = HISTORY_SET;
  if (m.custody.to !== null && history.has(m.custody.to)) net[m.custody.to] += m.quantity;
  if (m.custody.from !== null && history.has(m.custody.from)) net[m.custody.from] -= m.quantity;
}

// ── The fold ─────────────────────────────────────────────────────────

/** A movement as the projections read it. */
export interface JournalMovement extends JournalOrdered {
  uid: string;
  type: MovementTypeType;
  /**
   * The LADDER its custody is on: the one way a fold learns it. A key cannot
   * say (five spellings are shared), a booking id cannot (one grammar, two
   * collections), and since W2 a type cannot (`stage` runs on both).
   */
  ladder: BookingLadderType | null;
  uid_booking: string | null;
  /** On either ladder; which one is the stored `ladder`, never the keys'. */
  custody: MovementCustodyType | null;
  quantity: number;
  /** The units it names, on a serialized product. */
  units: ReadonlyArray<{ number: number }>;
}

/**
 * One thing a journal fold accumulates. `M` is the movement shape it reads:
 * {@link JournalMovement} by default, wider for a projection that needs more of
 * the movement (as {@link unitOutSpells} does).
 */
export interface JournalProjection<S, M extends JournalMovement = JournalMovement> {
  init(): S;
  step(state: S, movement: M): void;
}

/** The states a list of projections produce, in the same order. */
export type ProjectionStates<P extends readonly JournalProjection<unknown, never>[]> = {
  // deno-lint-ignore no-explicit-any
  [K in keyof P]: P[K] extends JournalProjection<infer S, any> ? S : never;
};

/**
 * Fold `movements` once, in {@link journalOrder}, through every projection,
 * and return each projection's state. The input is not mutated or assumed
 * sorted.
 */
export function foldJournal<
  M extends JournalMovement,
  P extends readonly JournalProjection<unknown, M>[],
>(
  movements: readonly M[],
  projections: P,
): ProjectionStates<P> {
  const ordered = [...movements].sort(journalOrder);
  const states = projections.map((p) => p.init());
  for (const m of ordered) projections.forEach((p, i) => p.step(states[i], m));
  return states as ProjectionStates<P>;
}

/** Whether a movement carries custody for a booking on `ladder`. */
function onLadder(m: JournalMovement, ladder: BookingLadderType): m is JournalMovement & { uid_booking: string } {
  return m.uid_booking !== null && m.custody !== null && m.ladder === ladder;
}

/** Net custody per booking id on one ladder — the replay of every booking of it at once. */
export function custodyByBooking<L extends BookingLadderType>(
  ladder: L,
): JournalProjection<Map<string, LadderNet<L>>> {
  return {
    init: () => new Map(),
    step(state, m) {
      if (!onLadder(m, ladder)) return;
      const net = state.get(m.uid_booking) ?? emptyNet(ladder);
      addCustody(net, m);
      state.set(m.uid_booking, net);
    },
  };
}

/**
 * Net custody per GRAIN of one ladder — `(source, product, leg)`, every
 * component signature pooled. A grain carry or a re-key moves custody between
 * the bookings of one grain, so a booking can diverge while its grain
 * conserves. The ladder is part of the grain's identity: an inbound and an
 * outbound grain are never pooled, because each projection folds one ladder.
 */
export function custodyByGrain<L extends BookingLadderType>(
  ladder: L,
): JournalProjection<Map<string, LadderNet<L>>> {
  return {
    init: () => new Map(),
    step(state, m) {
      if (!onLadder(m, ladder)) return;
      const p = parseBookingId(m.uid_booking);
      const grain = p === null ? m.uid_booking : `${p.orderUid}:${p.itemUid}:${p.destUid}`;
      const net = state.get(grain) ?? emptyNet(ladder);
      addCustody(net, m);
      state.set(grain, net);
    },
  };
}

/**
 * Net custody on one ladder's movements whose booking no longer exists: per
 * booking id, the net its movements leave. A grain carry or a deleted plan-only
 * booking nets to zero or below; a positive bucket is custody nothing holds any
 * more.
 *
 * @param existing the booking ids on THIS ladder — an outbound movement is
 *   never judged against an inbound booking, nor the reverse.
 */
export function orphanedCustody<L extends BookingLadderType>(
  ladder: L,
  existing: ReadonlySet<string>,
): JournalProjection<Map<string, LadderNet<L>>> {
  return {
    init: () => new Map(),
    step(state, m) {
      if (!onLadder(m, ladder) || existing.has(m.uid_booking)) return;
      const net = state.get(m.uid_booking) ?? emptyNet(ladder);
      addCustody(net, m);
      state.set(m.uid_booking, net);
    },
  };
}

// ── Per ROW: custody attributed to the document row a movement names ──

/** A movement as {@link custodyNetBySourceItem} reads it. */
export interface SourceItemMovement {
  /** The LADDER its custody is on (see `JournalMovement.ladder`). */
  ladder: BookingLadderType | null;
  path_source_item?: readonly string[] | null;
  custody: MovementCustodyType | null;
  quantity: number;
}

/**
 * **Each source row's net custody on one ladder, from the journal** (rulings
 * 65 and 65a): the net of every movement of that ladder naming the row in
 * `path_source_item`, per history key, keyed by the path joined with `/`.
 *
 * The per-booking replay's rule ({@link custodyByBooking}), applied per row: a
 * movement adds its quantity to its custody `to` key and takes it from its
 * `from` key, plan keys contributing nothing. A `reverses` reversal carries its
 * original's pair swapped and a typed undo the mirrored pair, so both net out
 * with no sign of their own, and a row-move pair (`row_move_out` /
 * `row_move_in`, ruling 65a as amended) takes `n` off the old path and puts it
 * on the new one — an order-independent sum, so a path a later row re-occupies
 * is harmless. A movement of another ladder, or with no row or no custody, is
 * skipped.
 *
 * 🔴 **The LADDER is a parameter, never inferred from the keys.** Five keys are
 * spelled on both ladders (`lost`, `damaged`, …), so a fold that took every
 * movement with a row folded an outbound `lost` as inbound the moment outbound
 * movements started naming rows. It filters on the movement's stored `ladder`,
 * the one way a fold learns a ladder.
 *
 * ⚠️ **Pass ONE source document's movements.** A path is a row identity within
 * one document only (`cfs-items`); the caller scopes the read by
 * `query_by_sources array-contains {purchases|orders}:{uid}`.
 */
export function custodyNetBySourceItem<L extends BookingLadderType>(
  ladder: L,
  movements: readonly SourceItemMovement[],
): Map<string, LadderNet<L>> {
  const nets = new Map<string, LadderNet<L>>();
  for (const m of movements) {
    if (!m.path_source_item || !m.custody || m.ladder !== ladder) continue;
    const key = m.path_source_item.join("/");
    const net = nets.get(key) ?? emptyNet(ladder);
    addCustody(net, m);
    nets.set(key, net);
  }
  return nets;
}

/**
 * One initiator line's custody, read off its row's net: how many units have
 * custody past the plan, and how many are back. On the payable side (a
 * purchase row) `received` is what arrived and `returned` what is no longer
 * owed; on the receivable side (an order row) `received` is what custody moved
 * for and `returned` what is physically back.
 */
export interface InitiatorLineCustody {
  /** Σ the ladder's received keys: `INBOUND_RECEIVED_KEYS` or `OUTBOUND_RECEIVED_KEYS`. */
  received: number;
  /** Σ the ladder's returned keys: `INBOUND_RETURNED_KEYS` or `OUTBOUND_RETURNED_KEYS` (`lost` excluded outbound). */
  returned: number;
}

/** No custody at all: a line nothing has moved for. */
export const NO_LINE_CUSTODY: InitiatorLineCustody = Object.freeze({ received: 0, returned: 0 });

/** Each ladder's read-out key sets — the one table {@link lineCustodyOfNet} reads. */
const READ_OUT_KEYS: Readonly<Record<BookingLadderType, { received: readonly string[]; returned: readonly string[] }>> = {
  inbound: { received: INBOUND_RECEIVED_KEYS, returned: INBOUND_RETURNED_KEYS },
  outbound: { received: OUTBOUND_RECEIVED_KEYS, returned: OUTBOUND_RETURNED_KEYS },
};

/** One row's net custody (or a booking's breakdown) read as {@link InitiatorLineCustody}. */
export function lineCustodyOfNet<L extends BookingLadderType>(
  ladder: L,
  net: Readonly<Partial<Record<string, number>>>,
): InitiatorLineCustody {
  const keys = READ_OUT_KEYS[ladder];
  const sum = (ks: readonly string[]) => ks.reduce((n, k) => n + (net[k] ?? 0), 0);
  return { received: sum(keys.received), returned: sum(keys.returned) };
}

/**
 * **Each source row's custody on one ladder, read out** — {@link custodyNetBySourceItem}
 * then {@link lineCustodyOfNet}, keyed by the path joined with `/`. The ONE
 * builder over both ladders (the ruling-65a window, D5): the payable side reads
 * it for a purchase's rows, the receivable side for an order's.
 *
 * ⚠️ **Pass ONE source document's movements** — see {@link custodyNetBySourceItem}.
 */
export function custodyBySourceItem(
  ladder: BookingLadderType,
  movements: readonly SourceItemMovement[],
): Map<string, InitiatorLineCustody> {
  return new Map(
    [...custodyNetBySourceItem(ladder, movements)].map(([key, net]) => [key, lineCustodyOfNet(ladder, net)]),
  );
}

/** One row's custody from a {@link custodyBySourceItem} map — none when no movement names it. */
export function lineCustodyAt(
  custody: ReadonlyMap<string, InitiatorLineCustody>,
  path: readonly string[],
): InitiatorLineCustody {
  return custody.get(path.join("/")) ?? NO_LINE_CUSTODY;
}

/** One row's share of a booking-level quantity, from {@link apportionToRows}. */
export interface RowShare {
  path: string[];
  quantity: number;
}

/**
 * Split a booking-level `quantity` of one custody key across the booking's
 * ROWS by what each row holds at that key (ruling 65a, D4): rows in the order
 * given, each taking up to its own `held`, and any remainder — custody no row's
 * history accounts for — on `ownerPath`, the row the fulfillment page shows the
 * booking's custody on (`chooseBookingOwner`). Rows with a zero share are
 * dropped; the shares always sum to `quantity`.
 *
 * The giving half of a grain carry, a repoint or an order-revert release moves
 * each row's OWN live custody this way, so a two-row booking writes one
 * movement per row whose quantities sum to the booking's.
 *
 * @param rows - the booking's rows, each with its live per-row custody at the
 *   key (`custodyNetBySourceItem(...).get(path)[key]`, floored at 0 here)
 */
export function apportionToRows(
  quantity: number,
  rows: readonly { path: readonly string[]; held: number }[],
  ownerPath: readonly string[],
): RowShare[] {
  if (!Number.isInteger(quantity) || quantity < 0) throw new Error(`apportionToRows: ${quantity} is not a whole count`);
  const shares = new Map<string, RowShare>();
  let left = quantity;
  for (const row of rows) {
    if (left === 0) break;
    const take = Math.min(left, Math.max(0, row.held));
    if (take === 0) continue;
    const key = row.path.join("/");
    const share = shares.get(key) ?? { path: [...row.path], quantity: 0 };
    share.quantity += take;
    shares.set(key, share);
    left -= take;
  }
  if (left > 0) {
    const key = ownerPath.join("/");
    const share = shares.get(key) ?? { path: [...ownerPath], quantity: 0 };
    share.quantity += left;
    shares.set(key, share);
  }
  return [...shares.values()];
}

/**
 * The row-move pair's two kind CODES on each ladder (ruling 65a as amended,
 * D7). Since W2 both ladders' halves are the types `row_move_out` /
 * `row_move_in` (ruling 222); the inbound codes stay distinct because a code is
 * frozen in every stored id.
 */
export const ROW_MOVE_CODES: Readonly<Record<BookingLadderType, { out: MovementKindCode; in: MovementKindCode }>> = {
  outbound: { out: "row_move_out", in: "row_move_in" },
  inbound: { out: "receipt_row_move_out", in: "receipt_row_move_in" },
};

/** One half of a row-move pair: a movement the writer stamps on the row's booking. */
export interface RowMoveHalf {
  /** Its kind code, which the writer builds the id from; its type is `MOVEMENT_KINDS[code].type`. */
  code: MovementKindCode;
  /** The custody key k the row holds, on the half's one side. */
  custody: MovementCustodyType;
  quantity: number;
  /** The OLD path on the out half, the NEW path on the in half. */
  path_source_item: string[];
}

/**
 * **The row-move pairs a write posts** (ruling 65a as amended, owner
 * 2026-11-28, D7): for each row whose path moves INSIDE its booking grain, and
 * each custody key `k` of `ladder` it holds `n > 0` units of, an out half
 * `{k → null}` naming the old path and an in half `{null → k}` naming the new
 * one, quantity `n`. Outs first, so the out half takes the lower number. The
 * ONE author for both ladders: the order and fulfillment writers pass
 * `"outbound"`, the purchase writer `"inbound"`.
 *
 * Every half belongs on the moved row's own (unchanged) booking under the row's
 * sub-session; the caller stamps both. A move between two paths of DIFFERENT
 * grains is not a row move (a removal plus an add): the caller filters it out
 * first, as `assertMovesKeepTheirGrain` refuses it on the purchase side. A row
 * holding nothing writes nothing, and so does a no-op move (`from` = `to`).
 *
 * @param nets - each row's net custody BEFORE the write
 *   ({@link custodyNetBySourceItem} over the document's movements)
 */
export function rowMovePairs<L extends BookingLadderType>(
  ladder: L,
  moves: readonly { from: readonly string[]; to: readonly string[] }[],
  nets: ReadonlyMap<string, LadderNet<L>>,
): RowMoveHalf[] {
  const codes = ROW_MOVE_CODES[ladder];
  const outs: RowMoveHalf[] = [];
  const ins: RowMoveHalf[] = [];
  for (const { from, to } of moves) {
    if (from.join("/") === to.join("/")) continue;
    const net = nets.get(from.join("/"));
    if (net === undefined) continue;
    for (const k of ladderHistoryKeys(ladder)) {
      const n = net[k];
      if (!(n > 0)) continue;
      outs.push({ code: codes.out, custody: { from: k, to: null }, quantity: n, path_source_item: [...from] });
      ins.push({ code: codes.in, custody: { from: null, to: k }, quantity: n, path_source_item: [...to] });
    }
  }
  return [...outs, ...ins];
}

// ── Staged claims, per row (api-cloudrun#1553, staging-per-row D3) ──


/** The rebook pair — the halves that may never carry the staging key, on either ladder (ruling 222). */
const REBOOK_TYPES: readonly MovementTypeType[] = ["rebook_out", "rebook_in"];

/**
 * One staged CLAIM: `quantity` units pulled for (arrived for) one ROW of one
 * booking, sitting at one staging location. The stored form is a booking
 * location entry whose `path_source_item` is that row (staging-per-row D2).
 */
export interface StagedClaim {
  uid_booking: string;
  path_source_item: string[];
  uid_location: string;
  quantity: number;
}

/** A movement as {@link stepStagedClaims} reads it — no order fields, so a writer can step movements it is staging. */
export interface StagedClaimStepMovement {
  uid: string;
  type: MovementTypeType;
  /** The ladder its booking is on (see `JournalMovement.ladder`). */
  ladder: BookingLadderType | null;
  uid_booking: string | null;
  /** Pairs a row-move's halves: they share the write's stored session. */
  uuid_session: string;
  custody: MovementCustodyType | null;
  path_source_item?: readonly string[] | null;
  lines: ReadonlyArray<{ quantity: number; location: { from: DocSourceType | null; to: DocSourceType | null } }>;
}

/** A movement as {@link stagedClaims} reads it: the step fields plus {@link replayOrder}'s. */
export interface StagedClaimMovement extends StagedClaimStepMovement, ReplayOrdered {}

/**
 * Units a movement drew out of the staging key at a location beyond the claims
 * there — clamped to zero rather than refused, because a check-out or a
 * put-away may legitimately take units no lined movement ever claimed (a
 * historical lineless prep's units, until shelf-free-count's backfill places
 * them). The audit reports each one.
 */
export interface StagedClaimClamp {
  movement: string;
  uid_booking: string;
  path_source_item: string[];
  uid_location: string;
  quantity: number;
}

/** Units one row's draw took from ANOTHER row's claim at the same location (ruling 2's `staged_from_other_rows`). */
export interface StagedCrossRowDraw {
  movement: string;
  uid_booking: string;
  /** The row the movement acts for. */
  path_source_item: string[];
  /** The row whose claim shrank. */
  from_path_source_item: string[];
  uid_location: string;
  quantity: number;
}

/** What {@link stagedClaims} (or {@link finishStagedClaims}) returns. */
export interface StagedClaimsResult {
  /** Every live claim, sorted by booking, then row, then location. */
  claims: StagedClaim[];
  clamped: StagedClaimClamp[];
  crossRow: StagedCrossRowDraw[];
  /** Movements that move staged units but name no row, so attribute to none. */
  unrowed: string[];
}

/**
 * A journal the claims fold cannot accept: a rebook half carrying the staging
 * key (only a COMPLETE order is carried or repointed, so prod holds none and a
 * new one must fail loudly), or a row-move in half with no out half before it.
 * The audit catches it per booking, as it catches a `RosterFoldError`.
 */
export class StagedClaimsError extends Error {
  /** The movement the fold refused. */
  readonly movement: string;
  constructor(message: string, movement: string) {
    super(message);
    this.name = "StagedClaimsError";
    this.movement = movement;
  }
}

/** The running state of a claims fold. Opaque: build it with {@link startStagedClaims}. */
export interface StagedClaimsState {
  /** booking → location → row key → claim. */
  readonly byBooking: Map<string, Map<string, Map<string, StagedClaim>>>;
  /** `session|booking` → the claims each out half lifted, in out-half order. */
  readonly pending: Map<string, StagedClaim[][]>;
  readonly clamped: StagedClaimClamp[];
  readonly crossRow: StagedCrossRowDraw[];
  readonly unrowed: string[];
}

const rowKey = (path: readonly string[]): string => path.join("/");

function claimsAt(state: StagedClaimsState, booking: string, location: string): Map<string, StagedClaim> {
  let byLoc = state.byBooking.get(booking);
  if (!byLoc) state.byBooking.set(booking, byLoc = new Map());
  let byRow = byLoc.get(location);
  if (!byRow) byLoc.set(location, byRow = new Map());
  return byRow;
}

function addClaim(state: StagedClaimsState, booking: string, path: readonly string[], location: string, q: number): void {
  if (q <= 0) return;
  const at = claimsAt(state, booking, location);
  const found = at.get(rowKey(path));
  if (found) found.quantity += q;
  else at.set(rowKey(path), { uid_booking: booking, path_source_item: [...path], uid_location: location, quantity: q });
}

/**
 * Seed a claims fold with stored claims — a booking's `stores` entries whose
 * `path_source_item` is an array — or nothing, to fold a whole journal.
 */
export function startStagedClaims(seed: readonly StagedClaim[] = []): StagedClaimsState {
  const state: StagedClaimsState = { byBooking: new Map(), pending: new Map(), clamped: [], crossRow: [], unrowed: [] };
  for (const c of seed) addClaim(state, c.uid_booking, c.path_source_item, c.uid_location, c.quantity);
  return state;
}

/**
 * Take up to `quantity` claimed units at one location for one row: that row's
 * own claim first, then — only where `crossRow` — the OTHER rows' claims of the
 * same booking at that location, in ascending row-key order. The ONE
 * attribution the fold and a writer share, so a stored claim and its
 * re-derivation cannot disagree about whose units a draw took (ruling 2).
 *
 * Within one location this is the only order that is replayable: the movement
 * names the location and the acting row, never whose units it took, so a draw
 * beyond the acting row's claim takes another row's claim before anything
 * unclaimed. Which LOCATION a check-out draws from (own claims, then shelves,
 * then other rows' locations) is the writer's choice and is visible in the
 * lines.
 *
 * Returns what was taken per row (the acting row's included) and the remainder
 * no claim covered.
 */
export function drawStagedClaims(
  state: StagedClaimsState,
  booking: string,
  path: readonly string[],
  location: string,
  quantity: number,
  crossRow: boolean,
): { taken: { path_source_item: string[]; quantity: number }[]; remainder: number } {
  const at = state.byBooking.get(booking)?.get(location);
  const taken: { path_source_item: string[]; quantity: number }[] = [];
  let left = quantity;
  if (!at) return { taken, remainder: left };
  const own = rowKey(path);
  const order = [own, ...(crossRow ? [...at.keys()].filter((k) => k !== own).sort() : [])];
  for (const key of order) {
    if (left <= 0) break;
    const claim = at.get(key);
    if (!claim) continue;
    const take = Math.min(left, claim.quantity);
    claim.quantity -= take;
    if (claim.quantity === 0) at.delete(key);
    taken.push({ path_source_item: [...claim.path_source_item], quantity: take });
    left -= take;
  }
  return { taken, remainder: left };
}

/** One un-prep {@link planDecreaseUnpreps} asks a decrease to write in its own save. */
export interface DecreaseUnprep {
  uid_booking: string;
  path_source_item: string[];
  uid_location: string;
  quantity: number;
  /**
   * Whether the claim is the ACTING booking's own. Only an un-prep of another
   * booking's claim is warned as `prepped_elsewhere`.
   */
  own: boolean;
}

/** What {@link planDecreaseUnpreps} returns. */
export interface DecreaseUnprepPlan {
  /** The un-preps, in the order the claims were taken. Empty when free covers the decrease. */
  unpreps: DecreaseUnprep[];
  /** Units un-prepped from OTHER bookings' claims: the `prepped_elsewhere` warning's quantity. */
  elsewhere: number;
  /**
   * Units the decrease asks for beyond free AND every claim at the location —
   * more than the location holds in service. The ledger's non-negative check
   * refuses that; the planner reports it rather than inventing claims.
   */
  beyond: number;
}

/**
 * **The one decrease rule** (shelf-free-count R5 + R8 + E2). Every decrease of
 * units at a location — a send-back, a Buy return, a mark, a flag, a
 * `send_away`, a `write_off`, an `adjustment_decrease`, a transfer out — takes
 * the location's FREE units first and un-preps only the EXCESS, which the
 * writer writes in the SAME save (the other booking's row drops back to its
 * plan stage) and warns as `prepped_elsewhere`.
 *
 * - `quantity` — the decrease at `uid_location`;
 * - `free` — that location's free units BEFORE it (`quantity −
 *   quantity_out_of_service − quantity_staged`);
 * - `claims` — the staged claims of the demand ladder (any booking); only those
 *   at `uid_location` are read;
 * - `acting` — the booking and row the decrease is FOR, when it is for one.
 *
 * Claim order: the acting row first, then every other claim by ascending
 * (booking, row) key — deterministic, and the acting booking's other rows are
 * still its OWN (`own: true`), never another order's. Pure: nothing is mutated.
 */
export function planDecreaseUnpreps(
  { quantity, free, claims, uid_location, acting = null }: {
    quantity: number;
    free: number;
    claims: readonly StagedClaim[];
    uid_location: string;
    acting?: { uid_booking: string; path_source_item: readonly string[] } | null;
  },
): DecreaseUnprepPlan {
  let excess = Math.max(0, quantity - Math.max(0, free));
  const unpreps: DecreaseUnprep[] = [];
  let elsewhere = 0;
  if (excess === 0) return { unpreps, elsewhere, beyond: 0 };
  const key = (c: { uid_booking: string; path_source_item: readonly string[] }) => `${c.uid_booking}|${rowKey(c.path_source_item)}`;
  const actingKey = acting === null ? null : key(acting);
  const here = claims
    .filter((c) => c.uid_location === uid_location && c.quantity > 0)
    .sort((a, b) => {
      const ka = key(a);
      const kb = key(b);
      if (ka === actingKey) return kb === actingKey ? 0 : -1;
      if (kb === actingKey) return 1;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
  for (const c of here) {
    if (excess <= 0) break;
    const take = Math.min(excess, c.quantity);
    const own = acting !== null && c.uid_booking === acting.uid_booking;
    unpreps.push({ uid_booking: c.uid_booking, path_source_item: [...c.path_source_item], uid_location, quantity: take, own });
    if (!own) elsewhere += take;
    excess -= take;
  }
  return { unpreps, elsewhere, beyond: excess };
}

/** Whether a line endpoint stands at a location — of ANY role (shelf-free-count S5). */
function atLocation(place: DocSourceType | null): place is DocSourceType {
  return place !== null && place.collection === "locations";
}

/**
 * Fold ONE movement into a claims state (staging-per-row D3). The caller
 * supplies the order: {@link stagedClaims} sorts a stored journal by
 * {@link replayOrder}; a writer steps the movements it is about to commit in
 * the order it numbers them.
 *
 * Only movements of `ladder` (their stored `ladder`) naming a booking count:
 *
 * - **into the staging key** — a line whose `to` is a location, on a movement
 *   whose custody lands in the staging key: + its quantity on the movement's
 *   row at that location.
 * - **out of the staging key** — a line whose `from` is a location, on a
 *   movement whose custody leaves the staging key: the row's claim there,
 *   then other rows' ({@link drawStagedClaims}); what no claim covers is
 *   clamped to zero and reported.
 * - **a restage** (a `transfer` on either ladder; custody null): the row's OWN claim moves from `from` to `to`, never another row's.
 *
 * 🔴 **A claim stands at ANY location role** (shelf-free-count, owner
 * 2026-12-15: "prepped units always have a location, staging or a shelf"; S5
 * for the inbound ladder). The fold used to count only lines touching a
 * STAGING location, so an in-place prep (`L → L` at a shelf), a check-out undo
 * onto a shelf or a receipt straight onto a shelf staged units the claims
 * could not see. Staging was only ever a proxy for "prepped". The location's
 * role still decides WHERE a writer preps or puts away, which is the writer's
 * business and not the fold's — so the fold takes no role lookup at all.
 * - **a row-move pair** (`row_move_out` / `row_move_in`, custody on the staging key): the
 *   i-th out half of a (session, booking) lifts ALL of its old row's claims, and
 *   the i-th in half lands them on its new row — positional, because the halves
 *   carry no sites. `rowMovePairs` emits outs then ins in move order, and the
 *   writer numbers them in that order (`tests/staged-claims.test.ts` pins a
 *   swap).
 * - **a rebook half carrying the staging key** throws {@link StagedClaimsError}.
 *
 * A movement that would move claims but names no row is recorded in
 * `unrowed` and skipped.
 */
export function stepStagedClaims(
  ladder: BookingLadderType,
  state: StagedClaimsState,
  m: StagedClaimStepMovement,
): void {
  if (m.uid_booking === null || m.ladder !== ladder) return;
  const booking = m.uid_booking;
  const key = CUSTODY_LADDERS[ladder].staging;
  const path = m.path_source_item ?? null;

  if (REBOOK_TYPES.includes(m.type) && (m.custody?.from === key || m.custody?.to === key)) {
    throw new StagedClaimsError(
      `"${m.type}" carries "${key}" units, which a rebook cannot carry: only a complete order is carried or repointed`,
      m.uid,
    );
  }

  if (m.type === "row_move_out" || m.type === "row_move_in") {
    const isOut = m.type === "row_move_out";
    if ((isOut ? m.custody?.from : m.custody?.to) !== key) return;
    if (path === null) {
      state.unrowed.push(m.uid);
      return;
    }
    const queueKey = `${m.uuid_session}|${booking}`;
    const queue = state.pending.get(queueKey) ?? [];
    if (isOut) {
      const lifted: StagedClaim[] = [];
      for (const at of state.byBooking.get(booking)?.values() ?? []) {
        const claim = at.get(rowKey(path));
        if (!claim) continue;
        at.delete(rowKey(path));
        lifted.push(claim);
      }
      queue.push(lifted);
      state.pending.set(queueKey, queue);
      return;
    }
    const lifted = queue.shift();
    if (lifted === undefined) {
      throw new StagedClaimsError(`"${m.type}" on ${booking} has no "row_move_out" before it in its session`, m.uid);
    }
    if (queue.length === 0) state.pending.delete(queueKey);
    for (const c of lifted) addClaim(state, booking, path, c.uid_location, c.quantity);
    return;
  }

  const restage = m.type === "transfer" && m.custody === null;
  const into = restage || m.custody?.to === key;
  const outOf = restage || m.custody?.from === key;
  if (!into && !outOf) return;
  const touches = m.lines.some((l) => (outOf && atLocation(l.location.from)) || (into && atLocation(l.location.to)));
  if (!touches) return;
  if (path === null) {
    state.unrowed.push(m.uid);
    return;
  }
  for (const line of m.lines) {
    let moving = line.quantity;
    if (outOf && atLocation(line.location.from)) {
      const from = line.location.from.uid;
      const drawn = drawStagedClaims(state, booking, path, from, line.quantity, !restage);
      for (const t of drawn.taken) {
        if (rowKey(t.path_source_item) === rowKey(path)) continue;
        state.crossRow.push({
          movement: m.uid,
          uid_booking: booking,
          path_source_item: [...path],
          from_path_source_item: t.path_source_item,
          uid_location: from,
          quantity: t.quantity,
        });
      }
      if (drawn.remainder > 0) {
        state.clamped.push({
          movement: m.uid,
          uid_booking: booking,
          path_source_item: [...path],
          uid_location: from,
          quantity: drawn.remainder,
        });
      }
      // A restage moves only what the row held at its source.
      if (restage) moving = line.quantity - drawn.remainder;
    }
    if (into && atLocation(line.location.to)) addClaim(state, booking, path, line.location.to.uid, moving);
  }
}

/**
 * The claims a fold leaves, sorted by booking, then row, then location.
 * Throws {@link StagedClaimsError} when a row-move out half never met its in
 * half — its claims would otherwise vanish.
 */
export function finishStagedClaims(state: StagedClaimsState): StagedClaimsResult {
  for (const [queueKey, queue] of state.pending) {
    if (queue.length > 0) {
      throw new StagedClaimsError(`a row-move out half in ${queueKey} has no in half`, queueKey);
    }
  }
  const claims: StagedClaim[] = [];
  for (const byLoc of state.byBooking.values()) {
    for (const byRow of byLoc.values()) {
      for (const c of byRow.values()) if (c.quantity > 0) claims.push({ ...c, path_source_item: [...c.path_source_item] });
    }
  }
  claims.sort((a, b) =>
    a.uid_booking.localeCompare(b.uid_booking) ||
    rowKey(a.path_source_item).localeCompare(rowKey(b.path_source_item)) ||
    a.uid_location.localeCompare(b.uid_location)
  );
  return { claims, clamped: [...state.clamped], crossRow: [...state.crossRow], unrowed: [...state.unrowed] };
}

/**
 * **Every booking's staged claims on one ladder, re-derived from the journal**
 * (api-cloudrun#1553, staging-per-row D3): {@link stepStagedClaims} over
 * `movements` in {@link replayOrder}, from `seed` (empty for a whole journal).
 * The input is not mutated or assumed sorted, so a shuffled journal gives the
 * same answer. Every claim-bearing movement postdates `REBUILD_AT_MS`, where
 * replay order is record order.
 *
 * Writers never edit a claim by hand: they re-derive it this way, and
 * `api-cloudrun/scripts/audit-staged-claims.ts` re-derives every booking's
 * and diffs it against `stores`. A claim stands at any location role, so no
 * role lookup is taken (shelf-free-count S5; see {@link stepStagedClaims}).
 */
export function stagedClaims(
  ladder: BookingLadderType,
  movements: readonly StagedClaimMovement[],
  seed: readonly StagedClaim[] = [],
): StagedClaimsResult {
  const state = startStagedClaims(seed);
  for (const m of [...movements].sort(replayOrder)) stepStagedClaims(ladder, state, m);
  return finishStagedClaims(state);
}

/** Each booking's named units per history key of one ladder, as the journal leaves them. */
export type UnitSetsByKey<L extends BookingLadderType = "outbound"> = Partial<
  Record<LadderHistoryKeyType<L>, Set<number>>
>;

/**
 * Which units each booking of one ladder holds per history key, folded over
 * the WHOLE journal from empty sets. A unit leaves `custody.from`'s set and
 * joins `custody.to`'s.
 *
 * ⚠️ **There is no era cut, and none should come back** (api-cloudrun#1253). A
 * roster interval is journaled (`enroll` / `unenroll`), and numbers are never
 * reused, so a movement naming unit N can only mean that one unit, in whichever
 * interval it was written. An earlier `since` cut the fold by business `date`,
 * which disagreed with the unit replay's `created_at` cut and was then left with
 * nothing to cut at all. If a caller ever needs one interval, derive it from that
 * interval's `enroll`, never from a date.
 */
export function unitsByBooking<L extends BookingLadderType>(
  ladder: L,
): JournalProjection<Map<string, UnitSetsByKey<L>>> {
  const history = HISTORY_SET;
  return {
    init: () => new Map(),
    step(state, m) {
      if (!onLadder(m, ladder) || m.units.length === 0) return;
      const sets: Partial<Record<string, Set<number>>> = state.get(m.uid_booking) ?? {};
      const { from, to } = m.custody!;
      for (const { number: n } of m.units) {
        if (from !== null && history.has(from)) sets[from]?.delete(n);
        if (to !== null && history.has(to)) (sets[to] ??= new Set()).add(n);
      }
      state.set(m.uid_booking, sets as UnitSetsByKey<L>);
    },
  };
}

// ── Unit time out ────────────────────────────────────────────────────

/** A movement as {@link unitOutSpells} reads it: the journal fields plus the roster fold's. */
export type UnitJournalMovement = JournalMovement & RosterMovement;

/** One spell a unit spent OUT on one booking. */
export interface UnitOutSpell {
  uid_booking: string;
  /** The `date` of the movement that put it out there. */
  start: string;
  /** The `date` of the movement that took it off that booking; `null` while it is still out. */
  end: string | null;
}

/** A movement the roster fold refused, and why. */
export interface UnitOutFinding {
  uid_movement: string;
  message: string;
  unit: number | null;
}

/** {@link unitOutSpells}' state. */
export interface UnitOutSpells {
  /** Per unit number, its spells out, in journal order. */
  spells: Map<number, UnitOutSpell[]>;
  /** The roster as the fold leaves it. */
  roster: RosterUnits;
  /**
   * Movements the fold refused. Each is skipped — the roster is left as it was
   * — so every spell after a finding on the same unit is approximate, and a
   * caller reporting spells must report these beside them.
   */
  findings: UnitOutFinding[];
}

/**
 * When each unit was physically OUT on a booking — the unit activity report's
 * "days out" (`api-cloudrun/.claude/plans/serialized-subrent.md` § 8).
 *
 * 🔴 **It runs the ROSTER FOLD, not a line rule of its own.** A rule reading
 * lines `to: bookings/B` would miscount three cases `foldRosterUnits` already
 * handles: a lineless `rebook_out`/`rebook_in` pair moves an out unit between
 * bookings with no line at all; an `enroll`'s in-place line `to: bookings/B`
 * seeds a unit `unattributed_out`, which is out on no RECORDED booking and so
 * opens no spell here; and a lineless customer-side step changes nothing. A
 * spell opens when a movement leaves a unit `out` on B and it was not before,
 * and closes when one leaves it anywhere else.
 *
 * ⚠️ **Feed it every movement of the product, not one unit's.** The fold checks
 * every unit a movement names against where the roster has it, so a movement
 * naming units 3001 and 3002, folded without 3002's earlier history, is a
 * finding. A movement names one product's units only, so the union of
 * `query_by_unit_number` over all of a product's units is complete.
 *
 * Folded in {@link journalOrder} by {@link foldJournal} — a business-date
 * question. The live roster was applied in record order, so a backdated
 * movement can be a finding here while the stored roster is fine; that is what
 * `findings` is for.
 */
export function unitOutSpells(): JournalProjection<UnitOutSpells, UnitJournalMovement> {
  return {
    init: () => ({ spells: new Map(), roster: {}, findings: [] }),
    step(state, m) {
      if (m.units.length === 0) return;
      let next: RosterUnits;
      try {
        next = foldRosterUnits(state.roster, m);
      } catch (e) {
        if (!(e instanceof RosterFoldError)) throw e;
        state.findings.push({ uid_movement: m.uid, message: e.message, unit: e.unit });
        return;
      }
      for (const { number: n } of m.units) {
        const before = state.roster[String(n)];
        const after = next[String(n)];
        const was = before?.state === "out" ? before.uid_booking : null;
        const now = after?.state === "out" ? after.uid_booking : null;
        if (was === now) continue;
        const spells = state.spells.get(n) ?? [];
        if (was !== null) {
          const open = spells.findLast((s) => s.uid_booking === was && s.end === null);
          if (open !== undefined) open.end = m.date;
        }
        if (now !== null) spells.push({ uid_booking: now, start: m.date, end: null });
        state.spells.set(n, spells);
      }
      state.roster = next;
    },
  };
}

// ── The shelf history ────────────────────────────────────────────────

/**
 * A movement as {@link firstShelfShortfall} reads it: its instant and what it
 * does to the FREE count. `ladder` and `uid_booking` say whether its units are
 * prepped (`shelfEndpoints`, `utils/movements.ts`).
 */
export type ShelfHistoryStep = Pick<Movement, "date" | "type" | "lines" | "custody" | "service" | "ladder" | "uid_booking">;

/**
 * Where a backdated request first makes the product's shelf history short,
 * or `null` when it does not.
 *
 * The count at an instant `t` is today's minus everything dated after `t`
 * (owner, backdated-custody ruling 2): `shelfFree − Σ shelfFreeDelta(m), date > t`
 * — the FREE count (shelf-free-count R1, R1b), so units staged for other
 * bookings are never counted as takeable at any instant.
 * Walking BACK from today needs only the movements dated on or after the
 * request's earliest step, never the whole history, so it does not depend on
 * older history being complete.
 *
 * - `onShelf` — today's FREE units BEFORE the request (`shelfFree`,
 *   `utils/movements.ts`). `null` (uncounted, or prepped units unknown)
 *   answers `null`.
 * - `recorded` — the product's stored movements dated on or after the
 *   request's earliest step. Older ones are ignored, so passing more is safe.
 * - `added` — the steps the request adds, at their resolved dates.
 *
 * **It judges only what the request adds**, as the api's
 * `stepTurnsJournalNegative` judges a booking's journal: an instant counts
 * when the request takes it below zero, or further below than it already was.
 * A product whose history is already short can still be written to, and the
 * part that was already short is not this request's.
 *
 * Every movement at one instant is one step: the shelf is judged after all of
 * them (`journalOrder` breaks a tie by number, which a request's own steps do
 * not have yet). `as_of` is the first instant the request leaves short;
 * `shortfall` is the most units short at any instant from then on, which is
 * the quantity a missing purchase, receipt or return dated before `as_of`
 * would have to supply.
 *
 * A count boundary (`count_open` / `count_close`) among `recorded` ends the
 * walk: before it the product was uncounted, so nothing earlier is judged.
 *
 * ⚠️ **Product grain, not per location** (owner, backdated-custody plan
 * § Decisions): a transfer after the step would make a per-location history
 * short when nothing is wrong. And 🔴 **counts only**: cost stays in recorded
 * order, and this must never become a cost walk.
 */
export function firstShelfShortfall(
  onShelf: number | null,
  recorded: readonly ShelfHistoryStep[],
  added: readonly ShelfHistoryStep[],
): { as_of: string; shortfall: number } | null {
  if (onShelf === null || added.length === 0) return null;
  const ms = (m: ShelfHistoryStep) => Date.parse(m.date);
  const earliest = Math.min(...added.map(ms));
  let boundary = -Infinity;
  for (const m of recorded) {
    if ((m.type === "count_open" || m.type === "count_close") && ms(m) > boundary) boundary = ms(m);
  }

  // Each instant from the earliest step on, with the deltas dated at it.
  const instants = new Map<number, { date: string; recorded: number; added: number }>();
  const at = (m: ShelfHistoryStep) => {
    const t = ms(m);
    let slot = instants.get(t);
    if (slot === undefined) instants.set(t, slot = { date: m.date, recorded: 0, added: 0 });
    return slot;
  };
  for (const m of recorded) {
    if (ms(m) < earliest) continue;
    // A close is the walk's floor (`boundary`), never stepped across.
    at(m).recorded += shelfFreeDelta(m) ?? 0;
  }
  for (const m of added) at(m).added += shelfFreeDelta(m) ?? 0;

  // Back from today: `without` is the stored history at each instant, after
  // every movement dated at it; `with` adds the request's steps dated up to it.
  const ordered = [...instants.entries()].sort(([a], [b]) => b - a);
  let addedAfter = 0;
  let without = onShelf;
  const judged: { date: string; excess: number }[] = [];
  const addedTotal = ordered.reduce((sum, [, s]) => sum + s.added, 0);
  for (const [t, slot] of ordered) {
    if (t < boundary) break;
    const withRequest = without + addedTotal - addedAfter;
    const excess = Math.max(0, -withRequest) - Math.max(0, -without);
    judged.push({ date: slot.date, excess });
    addedAfter += slot.added;
    without -= slot.recorded;
  }
  judged.reverse();
  const first = judged.findIndex((j) => j.excess > 0);
  if (first === -1) return null;
  return {
    as_of: judged[first].date,
    shortfall: Math.max(...judged.slice(first).map((j) => j.excess)),
  };
}

/**
 * **The warning threshold** (shelf-free-count R6): the LOWEST free count from
 * `since` to today, and the first instant it holds, or `null` when it cannot be
 * known.
 *
 * Today's free count is `free` (`shelfFree`). Walking back, the count at an
 * instant `t` is `free − Σ shelfFreeDelta(m), date > t`, judged after every
 * movement dated at `t` — the same walk {@link firstShelfShortfall} makes, so a
 * backdated step at `since` taking `low` units is never short and one taking
 * `low + 1` is (`tests/shelf-history.test.ts` holds each against the other).
 * The instants are `since` itself and every movement dated after it; `as_of` is
 * `since` when the low already holds there.
 *
 * - `later` — the product's movements dated after `since`; older ones are
 *   skipped, so passing more is safe.
 * - A `count_close` among them answers `null`, as `shelfFreeAsOf` does: the
 *   count before it cannot be derived. A `count_open` among them starts the
 *   window at the open (before it the product was uncounted), as
 *   {@link firstShelfShortfall}'s boundary does.
 *
 * Counts only: 🔴 never a cost walk.
 */
export function shelfFreeLowSince(
  { free, later, since }: { free: number | null; later: readonly ShelfHistoryStep[]; since: string },
): { low: number; as_of: string } | null {
  if (free === null) return null;
  const sinceMs = Date.parse(since);
  const ms = (m: ShelfHistoryStep) => Date.parse(m.date);
  const after = later.filter((m) => ms(m) > sinceMs);
  if (after.some((m) => m.type === "count_close")) return null;
  let openMs = -Infinity;
  for (const m of after) if (m.type === "count_open" && ms(m) > openMs) openMs = ms(m);

  // Each instant after `since`, with the free delta dated at it.
  const deltas = new Map<number, { date: string; delta: number }>();
  for (const m of after) {
    const slot = deltas.get(ms(m)) ?? { date: m.date, delta: 0 };
    slot.delta += shelfFreeDelta(m) ?? 0;
    deltas.set(ms(m), slot);
  }
  // Back from today: `count` is the free count after every movement at `t`.
  const states: { t: number; date: string; count: number }[] = [];
  let count = free;
  for (const [t, slot] of [...deltas.entries()].sort(([a], [b]) => b - a)) {
    states.push({ t, date: slot.date, count });
    count -= slot.delta;
  }
  states.push({ t: sinceMs, date: since, count });
  let best: { low: number; as_of: string } | null = null;
  // Oldest first, so a tie keeps the EARLIEST instant.
  for (const s of states.reverse()) {
    if (s.t < openMs) continue;
    if (best === null || s.count < best.low) best = { low: s.count, as_of: s.date };
  }
  return best;
}

// ── The custody replay, judged ───────────────────────────────────────

/**
 * One event's custody transition and when it happened: the parts of a movement
 * the replay reads. The replay is handed ONE booking's events, so they are all
 * on that booking's ladder, and the caller names it.
 */
export interface CustodyEvent {
  custody: MovementCustodyType | null;
  quantity: number;
  date: string;
}

/** How a booking's events compare with its stored breakdown. */
export type ReplayVerdict =
  | "ok"
  | "no_events"
  | "substitution_seeded"
  | "partial_history"
  | "sale_untracked_loss"
  | "diverged";

/** Per-key disagreement, present only for the keys that differ. */
export type ReplayDeltas = Record<string, { stored: number; replayed: number }>;

/**
 * Net units the events place in each custody-history key of `ladder`. A
 * `reverses` reversal carries its custody swapped and nets itself out; a
 * planning key on one end contributes only through the other.
 *
 * ⚠️ **Pass one booking's events**, which are on one ladder by construction.
 * The replay cannot check it — a shared spelling (`lost`, `damaged`) folds into
 * whichever ladder is named — so a caller holding a mixed journal partitions it
 * by its stored `ladder` first, as the projections do.
 */
export function replayCustody<L extends BookingLadderType>(
  events: readonly CustodyEvent[],
  ladder: L,
): LadderNet<L> {
  const net = emptyNet(ladder);
  for (const e of events) addCustody(net, e);
  return net;
}

/**
 * Whether some prefix of the log, in time order, drives a key negative — a log
 * missing events from its front. Events sharing one instant fold as ONE step
 * first, so no within-instant order can fake a negative.
 *
 * ⭐ **Exported as the lower bound on a BACKDATED custody step** (ruling 76):
 * the replay identity is a sum and order-free, so this is its one
 * order-dependent check, and the api refuses a step whose `date` makes the
 * booking's journal plus the new step fail it — a step dated before the step
 * that filled its source bucket. Pass the booking's events WITH the new one.
 */
export function firstNegativePrefix(events: readonly CustodyEvent[], ladder: BookingLadderType): boolean {
  const byInstant = new Map<number, CustodyEvent[]>();
  for (const e of events) {
    const t = Date.parse(e.date);
    const group = byInstant.get(t) ?? [];
    group.push(e);
    byInstant.set(t, group);
  }
  const running: CustodyEvent[] = [];
  for (const t of [...byInstant.keys()].sort((a, b) => a - b)) {
    running.push(...byInstant.get(t)!);
    const net: Record<string, number> = replayCustody(running, ladder);
    if (CUSTODY_HISTORY_KEYS.some((k) => net[k] < 0)) return true;
  }
  return false;
}

/**
 * A sale's pre-decision-5 untracked loss: the booking moved N units
 * `held → lost/damaged` and the writer emitted neither leg, so the log is short
 * on the loss keys by N and long on `held` by the same N, and nothing else
 * disagrees. Paired, so a sale whose `held` is wrong by any other amount still
 * diverges. Since decision 5 a sale's loss writes `sale_lost`/`sale_damaged`, so
 * a new instance is a finding.
 */
function isUntrackedSaleLoss(deltas: ReplayDeltas): boolean {
  if (Object.keys(deltas).some((k) => k !== "held" && k !== "lost" && k !== "damaged")) return false;
  const short = (["lost", "damaged"] as const).reduce(
    (n, k) => n + (deltas[k] ? deltas[k].stored - deltas[k].replayed : 0),
    0,
  );
  const long = deltas.held ? deltas.held.replayed - deltas.held.stored : 0;
  return short > 0 && short === long;
}

/**
 * Judge one booking's events against its stored breakdown.
 *
 * - `no_events` — no events, real stored keys, and the booking's product IS on
 *   its order: fulfilled before the writers existed.
 * - `substitution_seeded` — no events, and the product is NOT on its order: a
 *   substitution seeded it from another booking's custody.
 * - `partial_history` — some prefix of the log goes negative: events missing
 *   from its front, the cutover boundary.
 * - `sale_untracked_loss` — {@link isUntrackedSaleLoss}.
 *
 * A service or surcharge line books nothing (W2 C13), so no booking reaches
 * here that holds no stock.
 *
 * @param orderProducts every product uid on the booking's order, REQUIRED: an
 *   empty set is not a stand-in for an unresolved order, since it would read
 *   every `no_events` booking as a substitution (api-cloudrun#887).
 */
export function classifyReplay(
  booking: { type: BookingTypeType; breakdown: BookingBreakdown; uid_product: string },
  events: readonly CustodyEvent[],
  orderProducts: ReadonlySet<string>,
): { verdict: ReplayVerdict; deltas: ReplayDeltas } {
  const net = replayCustody(events, "outbound");
  const deltas: ReplayDeltas = {};
  for (const key of CUSTODY_HISTORY_KEYS) {
    const stored = breakdownQuantity(booking.breakdown, key);
    if (net[key] !== stored) deltas[key] = { stored, replayed: net[key] };
  }
  if (Object.keys(deltas).length === 0) return { verdict: "ok", deltas };
  if (events.length === 0) {
    return { verdict: orderProducts.has(booking.uid_product) ? "no_events" : "substitution_seeded", deltas };
  }
  if (firstNegativePrefix(events, "outbound")) return { verdict: "partial_history", deltas };
  if (!ownsKey(booking.type, "held") && isUntrackedSaleLoss(deltas)) return { verdict: "sale_untracked_loss", deltas };
  return { verdict: "diverged", deltas };
}

/**
 * How an INBOUND booking's events compare with its stored breakdown: the four
 * verdicts an inbound booking can hold. The outbound-only ones have no inbound
 * meaning — every inbound type is `sale | rental` (no service arm), a
 * substitution never seeds an inbound booking, and an inbound loss has always
 * been a movement (`return_to_supplier`, 0b).
 */
export type InboundReplayVerdict = Extract<ReplayVerdict, "ok" | "no_events" | "partial_history" | "diverged">;

/**
 * Judge one INBOUND booking's events against its stored breakdown — the
 * outbound identity over `CUSTODY_HISTORY_KEYS` (7a, C10).
 *
 * - `no_events` — no events and real stored keys: custody the journal never
 *   recorded. Before the inbound cutover that is a booking the backfill (C12)
 *   did not reach; after it, a writer that bypassed the lever.
 * - `partial_history` — some prefix of the log, by time, goes negative.
 * - `diverged` — anything else that disagrees.
 *
 * ⚠️ **A backfilled booking reads `ok` by construction**, because the backfill
 * mints the booking from the buckets and then writes the movements that reach
 * it. `ok` there verifies nothing (0b ruling 4); only a booking minted after
 * the cutover is evidence about the writers. That judgement is the caller's:
 * the cutover instant is per project and lives in api-cloudrun.
 *
 * @param events this booking's events, all on the inbound ladder
 */
export function classifyInboundReplay(
  booking: { breakdown: BookingBreakdown },
  events: readonly CustodyEvent[],
): { verdict: InboundReplayVerdict; deltas: ReplayDeltas } {
  const net = replayCustody(events, "inbound");
  const deltas: ReplayDeltas = {};
  for (const key of CUSTODY_HISTORY_KEYS) {
    if (net[key] !== booking.breakdown[key]) deltas[key] = { stored: booking.breakdown[key], replayed: net[key] };
  }
  if (Object.keys(deltas).length === 0) return { verdict: "ok", deltas };
  if (events.length === 0) return { verdict: "no_events", deltas };
  if (firstNegativePrefix(events, "inbound")) return { verdict: "partial_history", deltas };
  return { verdict: "diverged", deltas };
}
