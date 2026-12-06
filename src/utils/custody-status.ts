/**
 * **One status derivation for both ladders and both sides** (custody
 * unification rulings 223 and 228, billing ruling 270).
 *
 * - {@link deriveLadderStatus} — a booking's status on either ladder, read off
 *   its stages: `quoted`, `committed`, `part_staged`, `staged`, `active`,
 *   `complete`.
 * - {@link deriveInitiatorStatus} — an order's or a purchase's status, read off
 *   its bookings where the stored status does not stand: `draft`, `quoted`,
 *   `committed`, `active`, `complete`, `canceled`. It is billing ruling 270's
 *   pure post-sync step.
 * - {@link purchaseLineCoversAt} — whether a purchase line counts for coverage,
 *   read off the initiator traits (ruling 292).
 *
 * Every answer comes from `CUSTODY_LADDERS` (`schemas/custody-ladders.ts`):
 * closure and history from its stage predicates, which statuses stand from
 * each status's `plan_stage`, and the empty and kept-only booking sets from its
 * {@link INITIATOR_DERIVATION} cells. Nothing here compares a side or a ladder.
 *
 * A booking is read as stored: since the W2 cutover its `breakdown` keys ARE
 * the stages. The per-document derivations this replaced (`deriveCustodyStatus`,
 * `deriveInboundBookingStatus`, `deriveOrderStatus`, `derivePurchaseStatus`,
 * `purchaseLineCovers`) are deleted; `tests/custody-status.test.ts` pins these
 * by hand-written literal tables, never against another function.
 *
 * @module
 */
import {
  type CustodyStage,
  type BookingLadderType,
  CUSTODY_LADDERS,
  CUSTODY_STAGES,
  INITIATOR_DERIVATION,
  type InitiatorStatus,
  type BookingTypeType,
  type BookingStatusType,
  type PurchaseItem,
  sidedValue,
  stageCloses,
  stageIsHistory,
  stageLive,
} from "../schemas/mod.ts";

/** A booking's units per stage, in the stage vocabulary. An absent stage holds none. */
export type StageCounts = Readonly<Partial<Record<CustodyStage, number>>>;

/** A booking as the status derivations read it: its line type and its units per stage, as stored. */
export interface LadderBooking<L extends BookingLadderType> {
  /** The booking's line type on ladder `L`. */
  readonly type: BookingTypeType;
  /** Its units per stage: the stored `breakdown`, whose keys are the stages. */
  readonly breakdown: StageCounts;
}

/** A booking as {@link deriveInitiatorStatus} reads it: plus what its initiator asks for. */
export interface InitiatorBooking<L extends BookingLadderType> extends LadderBooking<L> {
  /**
   * What the initiator asks for. `0` is a KEPT booking: an edit left it in
   * place only because units moved on it (api-cloudrun#1147). Optional because
   * the outbound `Booking` declares it so; an absent value is not kept, as in
   * `isKeptBooking`.
   */
  readonly quantity_ordered?: number;
}

/**
 * **Units a booking holds in LIVE custody, on either ladder**: the sum over the
 * stages `stageLive` marks live for its line type — past the plan and before the
 * line type's end. `liveCustody` (`utils/bookings.ts`) and `inboundLiveCustody`
 * (`utils/bookings-inbound.ts`) are this on one ladder each. The edit keep reads it, so a row follows live
 * custody the same way on both projections (ruling 229).
 */
export function ladderLiveCustody<L extends BookingLadderType>(
  ladder: L,
  b: { readonly type: BookingTypeType; readonly breakdown: StageCounts | undefined },
): number {
  const stages = b.breakdown ?? {};
  let n = 0;
  for (const stage of CUSTODY_STAGES) {
    const units = stages[stage] ?? 0;
    if (units !== 0 && stageLive(ladder, b.type, stage)) n += units;
  }
  return n;
}

function unitsWhere(stages: StageCounts, keep: (stage: CustodyStage) => boolean): number {
  let n = 0;
  for (const stage of CUSTODY_STAGES) {
    const units = stages[stage] ?? 0;
    if (units > 0 && keep(stage)) n += units;
  }
  return n;
}

/** Every unit sits in a stage that closes for the booking's line type. A booking holding nothing is closed. */
function isClosed<L extends BookingLadderType>(ladder: L, b: LadderBooking<L>): boolean {
  return unitsWhere(b.breakdown, (s) => !stageCloses(ladder, b.type, s)) === 0;
}

/** Units in custody history past the ladder's staging stage: handed over, back, or out of service. */
function pastStaging<L extends BookingLadderType>(ladder: L, b: LadderBooking<L>): number {
  const staging = CUSTODY_LADDERS[ladder].staging;
  return unitsWhere(b.breakdown, (s) => stageIsHistory(s) && s !== staging);
}

/**
 * **A booking's status on either ladder, read off its stages** (ruling 223).
 * TOTAL: every stage mix reads one status, first row that holds.
 *
 * | stages | status |
 * |---|---|
 * | no unit in a stage that is still work (`stageCloses`) | `complete` |
 * | any unit in history past the ladder's `staging` stage | `active` |
 * | every unit at `staging` | `staged` |
 * | some unit at `staging` | `part_staged` |
 * | some unit `committed` | `committed` |
 * | otherwise (only `quoted` is left) | `quoted` |
 *
 * ⚠️ **"Every unit" is the stage SUM, not a stored `quantity`.** The derivation
 * this replaced compared the staged count with `booking.quantity`, which is
 * documented as Σ breakdown but not refined to it; the two agreed on every
 * pinned cell.
 */
export function deriveLadderStatus<L extends BookingLadderType>(ladder: L, booking: LadderBooking<L>): BookingStatusType {
  if (isClosed(ladder, booking)) return "complete";
  if (pastStaging(ladder, booking) > 0) return "active";
  const staging = CUSTODY_LADDERS[ladder].staging;
  const staged = unitsWhere(booking.breakdown, (s) => s === staging);
  if (staged > 0) return staged === unitsWhere(booking.breakdown, () => true) ? "staged" : "part_staged";
  if (unitsWhere(booking.breakdown, (s) => s === "committed") > 0) return "committed";
  return "quoted";
}

/**
 * **Does a stored initiator status stand against its bookings?** A status that
 * books no committed plan — `draft`, `quoted`, `canceled` — is the operator's
 * and stands; a status whose bookings hold committed work (`committed`,
 * `active`, `complete`) is read off them, because custody moves it.
 */
export function initiatorStatusStands(ladder: BookingLadderType, status: InitiatorStatus): boolean {
  return CUSTODY_LADDERS[ladder].initiator_statuses[status].plan_stage !== "committed";
}

/**
 * **Is an initiator at this status OPEN** — committed work its bookings still
 * hold, which a close can end and a receipt can be due against? Read off the
 * traits: the statuses that do not stand ({@link initiatorStatusStands}:
 * `committed`, `active`, `complete`) less the one whose bookings are all
 * closed. So `committed` and `active`, on both ladders.
 *
 * ⚠️ Before the W2 cutover a purchase's `active` meant this whole set (it was
 * live from creation), and two readers compared against that literal: a W2
 * purchase is `committed` until a unit passes staging, so the literal dropped
 * every purchase that had received nothing (custody unification, owner
 * decision 1, 2026-12-06).
 */
export function initiatorIsOpen(ladder: BookingLadderType, status: InitiatorStatus): boolean {
  return !initiatorStatusStands(ladder, status) && status !== "complete";
}

/**
 * **An initiator's status, read off its bookings** (ruling 228, billing ruling
 * 270), on the side that books on `ladder`.
 *
 * | stored, bookings | status |
 * |---|---|
 * | a status that stands ({@link initiatorStatusStands}) | the stored status |
 * | no booking | per `INITIATOR_DERIVATION.books_nothing` |
 * | only kept bookings | per `INITIATOR_DERIVATION.kept_alone` |
 * | every booking closed | `complete` |
 * | any unit past staging | `active` |
 * | otherwise | `committed` |
 *
 * So a complete initiator REOPENS when an edit raises a line, and an active one
 * whose units were all undone reads `committed`. Both sides read the two
 * table cells the same (ruling 228): an initiator that books nothing is
 * `complete`, and one of only kept bookings keeps its stored status.
 */
export function deriveInitiatorStatus<L extends BookingLadderType>(
  ladder: L,
  stored: InitiatorStatus,
  bookings: ReadonlyArray<InitiatorBooking<L>>,
): InitiatorStatus {
  if (initiatorStatusStands(ladder, stored)) return stored;
  const side = CUSTODY_LADDERS[ladder].side;
  const onCase = (rule: "books_nothing" | "kept_alone"): InitiatorStatus | null => {
    const value = sidedValue(INITIATOR_DERIVATION[rule], side);
    if (value === "stands") return stored;
    if (value === "complete") return "complete";
    if (value === "counts") return null;
    throw new Error(`INITIATOR_DERIVATION.${rule} states no rule for ${side}`);
  };
  if (bookings.length === 0) {
    const answer = onCase("books_nothing");
    if (answer !== null) return answer;
  } else if (bookings.every((b) => b.quantity_ordered === 0)) {
    const answer = onCase("kept_alone");
    if (answer !== null) return answer;
  }
  if (bookings.every((b) => isClosed(ladder, b))) return "complete";
  if (bookings.some((b) => pastStaging(ladder, b) > 0)) return "active";
  return "committed";
}

/**
 * **Does this purchase line COUNT for coverage** at purchase status `status`?
 * Read off the initiator traits (ruling 292): a line counts while its
 * purchase creates supply, so a draft, a quoted (RFQ) or a canceled purchase
 * neither commits cost nor bills. A Buy line (`sale`) never counts.
 *
 * Purchases gained `draft` and `quoted` at the W2 cutover; before it this
 * read a `canceled` literal (`purchaseLineCovers`, deleted).
 */
export function purchaseLineCoversAt(status: InitiatorStatus, item: Pick<PurchaseItem, "type">): boolean {
  return CUSTODY_LADDERS.inbound.initiator_statuses[status].creates !== null && item.type !== "sale";
}
