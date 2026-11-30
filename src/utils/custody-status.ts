/**
 * **One status derivation for both ladders and both sides** (custody
 * unification rulings 223 and 228, billing ruling 270; W1 step C6,
 * `api-cloudrun/.claude/plans/custody-unification.md`).
 *
 * - {@link deriveLadderStatus} — a booking's status on either ladder, read off
 *   its stages: `quoted`, `committed`, `part_staged`, `staged`, `active`,
 *   `complete`.
 * - {@link deriveInitiatorStatus} — an order's or a purchase's status, read off
 *   its bookings where the stored status does not stand: `draft`, `quoted`,
 *   `committed`, `active`, `complete`, `canceled`. It is billing ruling 270's
 *   pure post-sync step.
 * - {@link purchaseLineCoversAt} — `purchaseLineCovers` read off the initiator
 *   traits instead of a `canceled` literal (ruling 292).
 *
 * Every answer comes from `CUSTODY_LADDERS` (`schemas/custody-ladders.ts`):
 * closure and history from its stage predicates, which statuses stand from
 * each status's `plan_stage`, and the two places the sides read a booking set
 * differently from its {@link INITIATOR_DERIVATION} cells. Nothing here
 * compares a side or a ladder.
 *
 * ⚠️ **Built, not switched.** The stored statuses, the booking breakdown keys
 * and every caller stay on `deriveCustodyStatus`, `deriveInboundBookingStatus`,
 * `deriveOrderStatus`, `derivePurchaseStatus` and `purchaseLineCovers` until
 * the W2 cutover, which rewrites the vocabulary. `tests/custody-status.test.ts`
 * pins these equal to them through a literal new→old status map on every
 * reachable cell. The map runs new→old because the new vocabulary is FINER on
 * three cells: an inbound booking gains `staged` and `part_staged` (today both
 * read `active`), and a purchase gains `committed` (today `active`).
 *
 * @module
 */
import {
  type BookingBreakdownKeyType,
  type BookingLadderType,
  CUSTODY_LADDERS,
  CUSTODY_STAGES,
  type CustodyStage,
  type InboundBreakdownKeyType,
  INITIATOR_DERIVATION,
  type InitiatorStatus,
  type LadderLineType,
  type LadderStatus,
  type PurchaseItem,
  sidedValue,
  stageCloses,
  stageIsHistory,
  stageLive,
} from "../schemas/mod.ts";

/** A booking's units per stage, in the stage vocabulary. An absent stage holds none. */
export type StageCounts = Readonly<Partial<Record<CustodyStage, number>>>;

/** A booking as the status derivations read it: its line type and its units per stage. */
export interface LadderBooking<L extends BookingLadderType> {
  /** The booking's line type on ladder `L`. */
  type: LadderLineType<L>;
  /** Its units per stage. */
  stages: StageCounts;
}

/** A booking as {@link deriveInitiatorStatus} reads it: plus whether it is KEPT. */
export interface InitiatorBooking<L extends BookingLadderType> extends LadderBooking<L> {
  /**
   * The initiator asks for none of it (`quantity_ordered: 0`): an edit left it
   * in place only because units moved on it (api-cloudrun#1147).
   */
  kept: boolean;
}

/** A stored breakdown key on ladder `L` today: the old side of the ladder's `key_map`. */
export type LadderBreakdownKey<L extends BookingLadderType> = L extends "outbound" ? BookingBreakdownKeyType
  : InboundBreakdownKeyType;

/** A stored breakdown on ladder `L`, as today's documents hold it. An absent key holds none. */
export type LadderBreakdown<L extends BookingLadderType> = Readonly<Partial<Record<LadderBreakdownKey<L>, number>>>;

/**
 * **A stored breakdown read as stage counts**, through the ladder's hand-written
 * old→new `key_map` (`CUSTODY_LADDERS[ladder].key_map[type]`). The ONE bridge
 * from today's keys to the stage vocabulary, so every W1 reader of the table
 * (availability, live custody, the edit keep) reads a booking the same way.
 * After the W2 rewrite the stored keys ARE the stages and this is deleted.
 *
 * No `> 0` filter: a negative bucket is carried through, as the key sums it
 * replaces carried it.
 */
export function storedStages<L extends BookingLadderType>(
  ladder: L,
  type: LadderLineType<L>,
  breakdown: LadderBreakdown<L> | undefined,
): StageCounts {
  const maps: Readonly<Record<string, Readonly<Record<string, CustodyStage>>>> = CUSTODY_LADDERS[ladder].key_map;
  const map = maps[type];
  if (map === undefined) throw new Error(`no ${ladder} key map for line type ${type}`);
  const held: Readonly<Partial<Record<string, number>>> = breakdown ?? {};
  const stages: Partial<Record<CustodyStage, number>> = {};
  for (const [key, stage] of Object.entries(map)) {
    const units = held[key] ?? 0;
    if (units !== 0) stages[stage] = (stages[stage] ?? 0) + units;
  }
  return stages;
}

/**
 * **Units a booking holds in LIVE custody, on either ladder**: the sum over the
 * stages `stageLive` marks live for its line type — past the plan and before the
 * line type's end. It is `liveCustody` (outbound: `prepped`, plus `out` while CFS
 * owns it) and `inboundLiveCustody` (inbound: every `isInboundLive` key) read off
 * the one table, pinned equal to both on every key and line type
 * (`tests/custody-edit.test.ts`). The edit keep reads it, so a row follows live
 * custody the same way on both projections (ruling 229).
 */
export function ladderLiveCustody<L extends BookingLadderType>(
  ladder: L,
  b: { readonly type: LadderLineType<L>; readonly breakdown: LadderBreakdown<L> | undefined },
): number {
  const stages = storedStages(ladder, b.type, b.breakdown);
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
  return unitsWhere(b.stages, (s) => !stageCloses(ladder, b.type, s)) === 0;
}

/** Units in custody history past the ladder's staging stage: handed over, back, or out of service. */
function pastStaging<L extends BookingLadderType>(ladder: L, b: LadderBooking<L>): number {
  const staging = CUSTODY_LADDERS[ladder].staging;
  return unitsWhere(b.stages, (s) => stageIsHistory(s) && s !== staging);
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
 * ⚠️ **"Every unit" is the stage SUM, not a stored `quantity`.** Today's
 * `deriveCustodyStatus` compares `prepped` with `booking.quantity`, which is
 * documented as Σ breakdown but not refined to it; the two agree on every
 * pinned cell.
 */
export function deriveLadderStatus<L extends BookingLadderType>(ladder: L, booking: LadderBooking<L>): LadderStatus {
  if (isClosed(ladder, booking)) return "complete";
  if (pastStaging(ladder, booking) > 0) return "active";
  const staging = CUSTODY_LADDERS[ladder].staging;
  const staged = unitsWhere(booking.stages, (s) => s === staging);
  if (staged > 0) return staged === unitsWhere(booking.stages, () => true) ? "staged" : "part_staged";
  if (unitsWhere(booking.stages, (s) => s === "committed") > 0) return "committed";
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
 * whose units were all undone reads `committed`. The two cells differ by side
 * today and are declared gaps that the W2 cutover removes.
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
  } else if (bookings.every((b) => b.kept)) {
    const answer = onCase("kept_alone");
    if (answer !== null) return answer;
  }
  if (bookings.every((b) => isClosed(ladder, b))) return "complete";
  if (bookings.some((b) => pastStaging(ladder, b) > 0)) return "active";
  return "committed";
}

/**
 * **Does this purchase line COUNT for coverage** at purchase status `status`?
 * `purchaseLineCovers` read off the initiator traits (ruling 292): a line
 * counts while its purchase creates supply, so a draft, a quoted (RFQ) or a
 * canceled purchase neither commits cost nor bills. A Buy line (`sale`) never
 * counts, as today.
 *
 * Built beside `purchaseLineCovers` (`utils/purchase-documents.ts`), which
 * takes today's stored status; callers switch at the W2 cutover, when
 * purchases gain `draft` and `quoted`.
 */
export function purchaseLineCoversAt(status: InitiatorStatus, item: Pick<PurchaseItem, "type">): boolean {
  return CUSTODY_LADDERS.inbound.initiator_statuses[status].creates !== null && item.type !== "sale";
}
