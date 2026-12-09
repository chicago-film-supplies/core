/**
 * **Movement kind codes and money facts** (custody unification ruling 222; W1
 * step C5, W2 step C12, `api-cloudrun/.claude/plans/custody-unification-RECORD.md`).
 *
 * ## Kind codes
 *
 * {@link MOVEMENT_KIND_CODES} is the APPEND-ONLY table of the codes a movement
 * id carries (`{session}|{code}|{subject}`). Each code is a type string as it
 * stood when frozen, so no stored id changed when W2 merged types: a merged
 * movement keeps its id and its code, and only its `type` field was rewritten.
 * Writers build ids from the code, never from `type`. `parseMovementId`
 * validates against this table, never `MOVEMENT_TYPES`, or every merged-away
 * code would read `null` and break ruling 99's record-cause detection (a
 * record whose id names `receive_flag` was received damaged).
 *
 * A code is therefore finer than a type: `stage` is `prep` or `put_away_undo`,
 * `flag` is `flag` or `receive_flag`. What the code still says that the type
 * cannot — the ladder its booking is on ({@link movementKindLadder}) and which
 * forward it walks back ({@link MOVEMENT_KIND_UNDOES}) — is read off the id.
 *
 * ## Money facts
 *
 * {@link MOVEMENT_KINDS} states, per code, what the movement means for money:
 * whose units it moves (`ownership`), where its cost comes from
 * (`basis_source`), which document carries its money to the ledger
 * (`posting_document`) and, for a self-posting decrease, what it is written
 * down against (`decrease_offset`). Since W2 every movement STORES the four,
 * because a merged type (`stage`, `rented_in`, …) can no longer say them;
 * {@link movementMoneyFacts} is what a writer stamps and
 * {@link checkMovementMoneyFacts} what the movement schema refines them
 * against.
 *
 * ⚠️ **The Xero mapping is an adapter, not the model** (ruling 283).
 * `posting_document` and `decrease_offset` are names, never account numbers,
 * exactly as `XERO_OFFSET_ACCOUNTS` names its accounts. `xeroPostingFor` reads
 * them.
 *
 * This module imports nothing from `schemas/transaction.ts` but types, so the movement
 * schema can read it without an import cycle.
 *
 * @module
 */
import type { DocSourceType } from "./common.ts";
import type { BookingLadderType, MovementTypeType } from "./transaction.ts";

// ── Kind codes ───────────────────────────────────────────────────────

/**
 * **Every movement kind code, append-only.** Order is the order each code was
 * frozen; a new code is appended, and no code is ever removed or renamed,
 * because a stored movement id carries it. `tests/movement-kinds.test.ts` pins
 * the table as a prefix of itself against a committed literal.
 *
 * Explicit tuple type: JSR's npm declaration emit truncates an inferred tuple
 * (core#43).
 */
export const MOVEMENT_KIND_CODES: readonly [
  "prep",
  "check_out",
  "check_in",
  "mark_damaged",
  "mark_lost",
  "unprep",
  "check_out_undo",
  "check_in_undo",
  "mark_lost_undo",
  "mark_damaged_undo",
  "mark_cleaning",
  "mark_cleaning_undo",
  "mark_maintenance",
  "mark_maintenance_undo",
  "rebook_out",
  "rebook_in",
  "row_move_out",
  "row_move_in",
  "sale",
  "sale_return",
  "sale_undo",
  "sale_return_undo",
  "sale_lost",
  "sale_lost_undo",
  "sale_damaged",
  "sale_damaged_undo",
  "opening_balance",
  "purchase",
  "find",
  "make",
  "adjustment_increase",
  "adjustment_decrease",
  "trade_in",
  "write_off",
  "reclass_out",
  "reclass_in",
  "subrent_in",
  "subrent_out",
  "return_to_supplier",
  "purchase_undo",
  "subrent_in_undo",
  "subrent_out_undo",
  "return_to_supplier_undo",
  "put_away",
  "put_away_undo",
  "subrent_rebook_out",
  "subrent_rebook_in",
  "receive_flag",
  "receipt_row_move_out",
  "receipt_row_move_in",
  "receipt_transfer",
  "transfer",
  "return_to_service",
  "flag",
  "send_away",
  "count_open",
  "count_close",
  "enroll",
  "unenroll",
  "mark_unrecovered",
  "mark_unrecovered_undo",
  "subrent_lost",
  "subrent_lost_undo",
  "subrent_damaged",
  "subrent_damaged_undo",
  "subrent_cleaning",
  "subrent_cleaning_undo",
  "subrent_maintenance",
  "subrent_maintenance_undo",
  "subrent_reclassify",
  "back_in_service",
  "back_in_service_undo",
  "receipt_back_in_service",
  "receipt_back_in_service_undo",
  "purchase_return",
  "purchase_return_undo",
  "return_write_down",
  "return_write_down_undo",
  "return_cost_difference",
  "return_cost_difference_undo",
  "return_leftover",
  "return_leftover_undo",
] = [
  "prep",
  "check_out",
  "check_in",
  "mark_damaged",
  "mark_lost",
  "unprep",
  "check_out_undo",
  "check_in_undo",
  "mark_lost_undo",
  "mark_damaged_undo",
  "mark_cleaning",
  "mark_cleaning_undo",
  "mark_maintenance",
  "mark_maintenance_undo",
  "rebook_out",
  "rebook_in",
  "row_move_out",
  "row_move_in",
  "sale",
  "sale_return",
  "sale_undo",
  "sale_return_undo",
  "sale_lost",
  "sale_lost_undo",
  "sale_damaged",
  "sale_damaged_undo",
  "opening_balance",
  "purchase",
  "find",
  "make",
  "adjustment_increase",
  "adjustment_decrease",
  "trade_in",
  "write_off",
  "reclass_out",
  "reclass_in",
  "subrent_in",
  "subrent_out",
  "return_to_supplier",
  "purchase_undo",
  "subrent_in_undo",
  "subrent_out_undo",
  "return_to_supplier_undo",
  "put_away",
  "put_away_undo",
  "subrent_rebook_out",
  "subrent_rebook_in",
  "receive_flag",
  "receipt_row_move_out",
  "receipt_row_move_in",
  "receipt_transfer",
  "transfer",
  "return_to_service",
  "flag",
  "send_away",
  "count_open",
  "count_close",
  "enroll",
  "unenroll",
  // ── appended at the W2 cutover (rulings 212, 226, 287, 309): never reorder above this line ──
  "mark_unrecovered",
  "mark_unrecovered_undo",
  "subrent_lost",
  "subrent_lost_undo",
  "subrent_damaged",
  "subrent_damaged_undo",
  "subrent_cleaning",
  "subrent_cleaning_undo",
  "subrent_maintenance",
  "subrent_maintenance_undo",
  "subrent_reclassify",
  // ── appended at C18 (rulings 212, 325, 330) ──
  "back_in_service",
  "back_in_service_undo",
  "receipt_back_in_service",
  "receipt_back_in_service_undo",
  // ── appended at C19 (rulings 227, 248, 282, 338): a Buy returned to its vendor ──
  "purchase_return",
  "purchase_return_undo",
  "return_write_down",
  "return_write_down_undo",
  "return_cost_difference",
  "return_cost_difference_undo",
  // ── appended at C20 (ruling 350) ──
  "return_leftover",
  "return_leftover_undo",
];

/** One {@link MOVEMENT_KIND_CODES} member: the type segment of a movement id. */
export type MovementKindCode = typeof MOVEMENT_KIND_CODES[number];

/** Whether `s` is a {@link MovementKindCode}. */
export function isMovementKindCode(s: string): s is MovementKindCode {
  return (MOVEMENT_KIND_CODES as readonly string[]).includes(s);
}

/**
 * **What each code's movement walks back**, frozen with the codes: the undo
 * codes and the forward each says never happened, as the W1 movement types
 * declared them. Append-only, as the codes are. A movement's undo-ness is a
 * fact of its CODE, read off its id, because W2's merges put a forward and an
 * undo under one type (`stage` is `prep` and `put_away_undo`).
 * `isReversing` (`utils/movements.ts`) reads it.
 */
export const MOVEMENT_KIND_UNDOES: Readonly<Partial<Record<MovementKindCode, MovementKindCode>>> = {
  unprep: "prep",
  check_out_undo: "check_out",
  check_in_undo: "check_in",
  mark_lost_undo: "mark_lost",
  mark_damaged_undo: "mark_damaged",
  mark_cleaning_undo: "mark_cleaning",
  mark_maintenance_undo: "mark_maintenance",
  sale_undo: "sale",
  sale_return_undo: "sale_return",
  sale_lost_undo: "sale_lost",
  sale_damaged_undo: "sale_damaged",
  purchase_undo: "purchase",
  subrent_in_undo: "subrent_in",
  subrent_out_undo: "subrent_out",
  return_to_supplier_undo: "return_to_supplier",
  put_away_undo: "put_away",
  mark_unrecovered_undo: "mark_unrecovered",
  subrent_lost_undo: "subrent_lost",
  subrent_damaged_undo: "subrent_damaged",
  subrent_cleaning_undo: "subrent_cleaning",
  subrent_maintenance_undo: "subrent_maintenance",
  back_in_service_undo: "back_in_service",
  receipt_back_in_service_undo: "receipt_back_in_service",
  purchase_return_undo: "purchase_return",
  return_write_down_undo: "return_write_down",
  return_cost_difference_undo: "return_cost_difference",
  return_leftover_undo: "return_leftover",
};

/**
 * The forward codes whose booking is on the INBOUND ladder, frozen with the
 * codes. An undo code is on its forward's ladder. Every other code that names
 * a booking names an outbound one.
 */
const INBOUND_KIND_CODES: ReadonlySet<MovementKindCode> = new Set<MovementKindCode>([
  "purchase",
  "subrent_in",
  "subrent_out",
  "return_to_supplier",
  "put_away",
  "subrent_rebook_out",
  "subrent_rebook_in",
  "receive_flag",
  "receipt_row_move_out",
  "receipt_row_move_in",
  "receipt_transfer",
  "subrent_lost",
  "subrent_damaged",
  "subrent_cleaning",
  "subrent_maintenance",
  "subrent_reclassify",
  "receipt_back_in_service",
  "purchase_return",
  "return_write_down",
  "return_cost_difference",
  "return_leftover",
]);

/**
 * **The ladder a movement of `code` names its booking on**, when it names one.
 * The movement stores it as `ladder` (ruling 222); the schema checks the
 * stored value against this. Whether the movement names a booking at all is
 * its type's contract.
 */
export function movementKindLadder(code: MovementKindCode): BookingLadderType {
  const forward = MOVEMENT_KIND_UNDOES[code] ?? code;
  return INBOUND_KIND_CODES.has(forward) ? "inbound" : "outbound";
}

/**
 * The kind code a movement id carries, or `null` for any id not of the shape
 * `{session}|{code}|{subject}` with a known code. `parseMovementId`
 * (`utils/movements.ts`) is the full parser; this is the piece the schema
 * needs.
 */
export function movementKindCodeOf(id: string): MovementKindCode | null {
  const parts = id.split("|");
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) return null;
  return isMovementKindCode(parts[1]) ? parts[1] : null;
}

// ── The money-fact vocabularies ──────────────────────────────────────

/**
 * Whose units a movement moves across CFS's custody boundary: `owned` (CFS's
 * own stock; ownership and basis move), `rented` (a supplier's; custody and
 * `quantity_rented_in` move, ownership does not), `none` (no line crosses the
 * boundary). The ledger fold reads it to move `quantity_rented_in` (ruling 222).
 */
export const MOVEMENT_OWNERSHIPS: readonly ["owned", "rented", "none"] = ["owned", "rented", "none"];
/** One {@link MOVEMENT_OWNERSHIPS} member. */
export type MovementOwnership = typeof MOVEMENT_OWNERSHIPS[number];

/**
 * Where a movement's `cost.amount_cents` comes from:
 *
 * - `weighted_average` — the ledger's average share of the units removed (`costOfUnits`);
 * - `stated` — the writer states it and the fold adds it;
 * - `line_partition` — a part of the purchase line's money over its received units;
 * - `consume_forwards` — exactly what this booking's earlier forwards moved, newest first
 *   (`consumeNewestFirst`); the fold relieves it exactly (`reversalReliefCents`);
 * - `zero` — the zero is the decision (a return with no refund);
 * - `forbidden` — the movement carries no cost.
 */
export const BASIS_SOURCES: readonly [
  "weighted_average",
  "stated",
  "line_partition",
  "consume_forwards",
  "zero",
  "forbidden",
] = ["weighted_average", "stated", "line_partition", "consume_forwards", "zero", "forbidden"];
/** One {@link BASIS_SOURCES} member. */
export type BasisSource = typeof BASIS_SOURCES[number];

/**
 * Which document carries a movement's money to the ledger:
 *
 * - `movement_adjustment` — the movement's own adjustment document;
 * - `parent_payable` — the purchase's bill or supplier credit, never the movement;
 * - `parent_receivable` — the order's invoice (COGS) or the credit note a return names;
 * - `none` — nothing posts.
 */
export const POSTING_DOCUMENTS: readonly [
  "movement_adjustment",
  "parent_payable",
  "parent_receivable",
  "none",
] = ["movement_adjustment", "parent_payable", "parent_receivable", "none"];
/** One {@link POSTING_DOCUMENTS} member. */
export type PostingDocument = typeof POSTING_DOCUMENTS[number];

/**
 * What a self-posting DECREASE is written down against:
 *
 * - `inventory_shrink` — expensed (COGS: Inventory Shrink);
 * - `adjustment_clearing` — netted through the adjustment clearing account (a reclass);
 * - `manual_if_capitalised` — the unit is capitalised (the fleet), so a person posts the
 *   disposal: CFS has no depreciation model to clear it with.
 */
export const DECREASE_OFFSETS: readonly ["inventory_shrink", "adjustment_clearing", "manual_if_capitalised"] = [
  "inventory_shrink",
  "adjustment_clearing",
  "manual_if_capitalised",
];
/** One {@link DECREASE_OFFSETS} member. */
export type DecreaseOffset = typeof DECREASE_OFFSETS[number];

/** The stock-holding product types a cost-bearing movement can name. */
export type StockProductType = "sale" | "rental";

/** The four money facts every movement stores (ruling 222). */
export interface MovementMoneyFacts {
  ownership: MovementOwnership;
  basis_source: BasisSource;
  posting_document: PostingDocument;
  /** `null` unless the movement is a self-posting decrease. */
  decrease_offset: DecreaseOffset | null;
}

// ── The table ────────────────────────────────────────────────────────

/** One kind code's entry in {@link MOVEMENT_KINDS}. */
export interface MovementKind {
  /**
   * The `type` a movement of this code carries: the old→new map of ruling 222
   * (`prep` → `stage`, `subrent_in` → `rented_in`, …). Equal to the code where
   * the type kept its name.
   */
  type: MovementTypeType;
  ownership: MovementOwnership;
  /** The basis source with no credit note named; see {@link credit_note}. */
  basis_source: BasisSource;
  /** The posting document with no credit note named; see {@link credit_note}. */
  posting_document: PostingDocument;
  /** Per stock-holding product type: `null` for anything but a self-posting decrease. */
  decrease_offset: { sale: DecreaseOffset | null; rental: DecreaseOffset | null };
  /**
   * The facts that change when the movement names a credit note in `sources[]`
   * (a REFUNDED return), or `null` where naming one changes nothing.
   */
  credit_note: { basis_source: BasisSource; posting_document: PostingDocument } | null;
  /** Why, on a row a reader would otherwise misread. */
  why?: string;
}

const NO_OFFSET = { sale: null, rental: null } as const;
const EXPENSED = { sale: "inventory_shrink", rental: "manual_if_capitalised" } as const;

/** Custody or placement only: no owned unit crosses the boundary, nothing posts. */
const PLACE = (type: MovementTypeType, why?: string): MovementKind => ({
  type,
  ownership: "none",
  basis_source: "forbidden",
  posting_document: "none",
  decrease_offset: NO_OFFSET,
  credit_note: null,
  ...(why === undefined ? {} : { why }),
});
/** A supplier's units cross the boundary; the money is a job cost on the purchase's bill. */
const RENTED = (type: MovementTypeType): MovementKind => ({
  type,
  ownership: "rented",
  basis_source: "forbidden",
  posting_document: "none",
  decrease_offset: NO_OFFSET,
  credit_note: null,
});
/** An owned increase whose cost the writer states, posted on its own adjustment document. */
const STATED_INCREASE = (type: MovementTypeType, why?: string): MovementKind => ({
  type,
  ownership: "owned",
  basis_source: "stated",
  posting_document: "movement_adjustment",
  decrease_offset: NO_OFFSET,
  credit_note: null,
  ...(why === undefined ? {} : { why }),
});
/** An owned decrease at the average, posted on its own adjustment document. */
const AVERAGE_DECREASE = (
  type: MovementTypeType,
  decrease_offset: MovementKind["decrease_offset"],
  why?: string,
): MovementKind => ({
  type,
  ownership: "owned",
  basis_source: "weighted_average",
  posting_document: "movement_adjustment",
  decrease_offset,
  credit_note: null,
  ...(why === undefined ? {} : { why }),
});

/** A returned Buy's Xero posting (ruling 282): it moves no unit, and the fold leaves the ledger alone. */
const RETURN_POSTING = (type: MovementTypeType, why: string): MovementKind => ({
  type,
  ownership: "none",
  basis_source: "stated",
  posting_document: "movement_adjustment",
  decrease_offset: EXPENSED,
  credit_note: null,
  why,
});

/**
 * **Every kind code's type and money facts.** A total record over
 * {@link MOVEMENT_KIND_CODES}; literal data (the `SIDE_CONTRACTS` rule).
 * Transition arms reach their facts through their movement
 * (`MOVEMENT_KINDS[arm.movement]`) rather than copying them.
 */
export const MOVEMENT_KINDS: Readonly<Record<MovementKindCode, MovementKind>> = {
  // ── the outbound chain and its rewinds ──
  prep: PLACE("stage"),
  unprep: PLACE("unstage"),
  check_out: PLACE("check_out"),
  check_out_undo: PLACE("check_out_undo"),
  check_in: PLACE("check_in"),
  check_in_undo: PLACE("check_in_undo"),
  mark_damaged: PLACE("mark_damaged"),
  mark_damaged_undo: PLACE("mark_damaged_undo"),
  mark_lost: PLACE("mark_lost", "a lost unit is still owned: it leaves the shelf for its out-of-service record"),
  mark_lost_undo: PLACE("mark_lost_undo"),
  mark_cleaning: PLACE("mark_cleaning"),
  mark_cleaning_undo: PLACE("mark_cleaning_undo"),
  mark_maintenance: PLACE("mark_maintenance"),
  mark_maintenance_undo: PLACE("mark_maintenance_undo"),
  rebook_out: PLACE("rebook_out"),
  rebook_in: PLACE("rebook_in"),
  row_move_out: PLACE("row_move_out"),
  row_move_in: PLACE("row_move_in"),
  // ── a sale ──
  sale: {
    type: "sale",
    ownership: "owned",
    basis_source: "weighted_average",
    posting_document: "parent_receivable",
    decrease_offset: NO_OFFSET,
    credit_note: null,
    why: "the caller's number is revenue; the basis relieved is the average share, and it posts as COGS on the invoice",
  },
  sale_undo: {
    type: "sale_undo",
    ownership: "owned",
    basis_source: "consume_forwards",
    posting_document: "parent_receivable",
    decrease_offset: NO_OFFSET,
    credit_note: null,
    why: "restores exactly what the booking's sales removed, newest first",
  },
  sale_return: {
    type: "sale_return",
    ownership: "owned",
    basis_source: "zero",
    posting_document: "movement_adjustment",
    decrease_offset: NO_OFFSET,
    credit_note: { basis_source: "consume_forwards", posting_document: "parent_receivable" },
    why:
      "a no-refund return restores $0 and posts its own $0 adjustment; a refunded one names its credit note, restores the " +
      "basis its units left with (`refundedReturnBasisCents`) and posts on that credit note",
  },
  sale_return_undo: {
    type: "sale_return_undo",
    ownership: "owned",
    basis_source: "consume_forwards",
    posting_document: "movement_adjustment",
    decrease_offset: NO_OFFSET,
    credit_note: { basis_source: "consume_forwards", posting_document: "parent_receivable" },
    why:
      "relieves exactly what the returns restored ($0 for a no-refund return); it posts where its return posted. Its " +
      "natural direction is the return's increase, so its write-down mirrors the return's clearing entry, not a shrink",
  },
  sale_lost: PLACE("sale_lost", "a sold unit is the customer's: its loss moves no owned unit and no cost"),
  sale_lost_undo: PLACE("sale_lost_undo"),
  sale_damaged: PLACE("sale_damaged", "a sold unit is the customer's: its damage moves no owned unit and no cost"),
  sale_damaged_undo: PLACE("sale_damaged_undo"),
  // ── stock events with no booking ──
  opening_balance: {
    type: "opening_balance",
    ownership: "owned",
    basis_source: "stated",
    posting_document: "none",
    decrease_offset: NO_OFFSET,
    credit_note: null,
    why: "CRMS seeding that the history import replaces outright, so it never posts",
  },
  find: STATED_INCREASE("find"),
  make: STATED_INCREASE("make"),
  adjustment_increase: STATED_INCREASE("adjustment_increase"),
  adjustment_decrease: AVERAGE_DECREASE("adjustment_decrease", EXPENSED),
  trade_in: AVERAGE_DECREASE("trade_in", EXPENSED, "a decrease on its contract (shelf to outside), so it takes the disposal row"),
  write_off: AVERAGE_DECREASE("write_off", EXPENSED),
  reclass_out: AVERAGE_DECREASE(
    "reclass_out",
    { sale: "adjustment_clearing", rental: "adjustment_clearing" },
    "value moves with the units to the other product, so the pair nets clearing to zero; a fleet half posts too",
  ),
  reclass_in: STATED_INCREASE("reclass_in", "the paired writer states what its `reclass_out` relieved"),
  // ── a purchase ──
  purchase: {
    type: "purchase",
    ownership: "owned",
    basis_source: "line_partition",
    posting_document: "parent_payable",
    decrease_offset: NO_OFFSET,
    credit_note: null,
    why: "the received units' part of the purchase line's money; the purchase's own bill carries it, never the movement",
  },
  purchase_undo: {
    type: "purchase_undo",
    ownership: "owned",
    basis_source: "consume_forwards",
    posting_document: "parent_payable",
    decrease_offset: NO_OFFSET,
    credit_note: null,
    why: "relieves exactly what the booking's receipts added, newest first",
  },
  // ── a subrent: custody without ownership ──
  subrent_in: RENTED("rented_in"),
  subrent_out_undo: RENTED("rented_in"),
  return_to_supplier_undo: RENTED("rented_in"),
  subrent_out: RENTED("rented_out"),
  return_to_supplier: RENTED("rented_out"),
  subrent_in_undo: RENTED("rented_out"),
  // ── the inbound chain ──
  put_away: PLACE("unstage"),
  put_away_undo: PLACE("stage"),
  subrent_rebook_out: PLACE("rebook_out"),
  subrent_rebook_in: PLACE("rebook_in"),
  receive_flag: PLACE("flag"),
  receipt_row_move_out: PLACE("row_move_out"),
  receipt_row_move_in: PLACE("row_move_in"),
  receipt_transfer: PLACE("transfer"),
  // ── placement and records ──
  transfer: PLACE("transfer"),
  return_to_service: PLACE("return_to_service"),
  flag: PLACE("flag"),
  send_away: PLACE("send_away"),
  // ── count and roster boundaries ──
  count_open: {
    type: "count_open",
    ownership: "owned",
    basis_source: "forbidden",
    posting_document: "none",
    decrease_offset: NO_OFFSET,
    credit_note: null,
    why: "brings units CFS already owns into the count at no basis; it states no cost and posts nothing",
  },
  count_close: PLACE(
    "count_close",
    "lineless: the fold drops the count absolutely by type, so no line crosses the boundary",
  ),
  enroll: PLACE("enroll"),
  unenroll: PLACE("unenroll"),
  // ── W2 (rulings 212, 226): custody only ──
  mark_unrecovered: PLACE(
    "mark_unrecovered",
    "an open loss is closed: the unit is already at its record, and an owned unit's write-off is its own movement",
  ),
  mark_unrecovered_undo: PLACE("mark_unrecovered_undo"),
  subrent_lost: PLACE("subrent_lost", "the hire's half of a mark: the outbound mark moved the unit, and a supplier's unit carries no basis"),
  subrent_lost_undo: PLACE("subrent_lost_undo"),
  subrent_damaged: PLACE("subrent_damaged", "the hire's half of a mark: the outbound mark moved the unit, and a supplier's unit carries no basis"),
  subrent_damaged_undo: PLACE("subrent_damaged_undo"),
  subrent_cleaning: PLACE("subrent_cleaning", "the hire's half of a mark: the outbound mark moved the unit, and a supplier's unit carries no basis"),
  subrent_cleaning_undo: PLACE("subrent_cleaning_undo"),
  subrent_maintenance: PLACE(
    "subrent_maintenance",
    "the hire's half of a mark: the outbound mark moved the unit, and a supplier's unit carries no basis",
  ),
  subrent_maintenance_undo: PLACE("subrent_maintenance_undo"),
  subrent_reclassify: PLACE("subrent_reclassify", "the hire's half of a reclassification; it moves no unit and no cost"),
  // ── C18 (rulings 212, 325, 330): the booking's half of a record returned to service ──
  back_in_service: PLACE("back_in_service", "the record's return_to_service (or cleared flag) moved the unit; this moves the order's booking"),
  back_in_service_undo: PLACE("back_in_service_undo"),
  receipt_back_in_service: PLACE("back_in_service", "the record's return_to_service (or cleared flag) moved the unit; this moves the purchase's booking"),
  receipt_back_in_service_undo: PLACE("back_in_service_undo"),
  // ── C19 (rulings 227, 246, 248, 282, 338): a Buy returned to its vendor ──
  purchase_return: {
    type: "purchase_return",
    ownership: "owned",
    basis_source: "consume_forwards",
    posting_document: "none",
    decrease_offset: NO_OFFSET,
    credit_note: null,
    why:
      "relieves what the row's receipts of those units added, newest first; the average when that exceeds the basis left " +
      "(ruling 338), and all the basis left when no owned unit remains (ruling 350). It posts nothing itself: what Xero owes depends on billing, which moves after the return, so each " +
      "posting is its own return_write_down, return_cost_difference or return_leftover (ruling 282)",
  },
  purchase_return_undo: {
    type: "purchase_return_undo",
    ownership: "owned",
    basis_source: "consume_forwards",
    posting_document: "none",
    decrease_offset: NO_OFFSET,
    credit_note: null,
    why: "restores exactly what the row's returns relieved, newest first",
  },
  return_write_down: RETURN_POSTING("return_write_down", "returned units the supplier billed and has not credited: their basis is a loss"),
  return_write_down_undo: RETURN_POSTING("return_write_down_undo", "the supplier credited them, or the return was undone"),
  return_cost_difference: RETURN_POSTING(
    "return_cost_difference",
    "ruling 338: what the supplier takes back beyond the basis the return could relieve, taken off cost of sales",
  ),
  return_cost_difference_undo: RETURN_POSTING("return_cost_difference_undo", "the credit was voided, or the return was undone"),
  return_leftover: RETURN_POSTING(
    "return_leftover",
    "ruling 350: the value left in stock, beyond the units' own cost, when the last owned unit goes back; expensed to cost of sales",
  ),
  return_leftover_undo: RETURN_POSTING("return_leftover_undo", "the units were written down instead, or the return was undone"),
};

// ── Derivation and the refine ────────────────────────────────────────

/** Whether a movement names a credit note: a REFUNDED return. */
function namesCreditNote(sources: readonly DocSourceType[]): boolean {
  return sources.some((s) => s.collection === "credit-notes");
}

/**
 * **The money facts a writer stamps on a movement**: its kind's entry,
 * resolved by the movement's own `sources[]` (a credit note) and its product's
 * type (the decrease offset).
 */
export function movementMoneyFacts(
  code: MovementKindCode,
  productType: StockProductType,
  sources: readonly DocSourceType[],
): MovementMoneyFacts {
  const kind = MOVEMENT_KINDS[code];
  const resolved = kind.credit_note !== null && namesCreditNote(sources) ? kind.credit_note : kind;
  return {
    ownership: kind.ownership,
    basis_source: resolved.basis_source,
    posting_document: resolved.posting_document,
    decrease_offset: kind.decrease_offset[productType],
  };
}

/** One problem {@link checkMovementMoneyFacts} finds: the fact it is on, and why. */
export interface MovementMoneyFactIssue {
  path: keyof MovementMoneyFacts;
  message: string;
}

/**
 * **The refine for stored money facts**: the problems with `facts` on a
 * movement of kind `code` naming `sources`, or `[]`. The product type is not on
 * the movement, so `decrease_offset` is checked to be one the kind allows on
 * SOME stock product.
 *
 * The movement schema runs it beside its own contract pins (`basis_source` is
 * `forbidden` exactly when the type's contract forbids a cost, and so on),
 * which read the TYPE; this reads the CODE, which is finer.
 */
export function checkMovementMoneyFacts(
  code: MovementKindCode,
  facts: MovementMoneyFacts,
  sources: readonly DocSourceType[],
): MovementMoneyFactIssue[] {
  const issues: MovementMoneyFactIssue[] = [];
  const kind = MOVEMENT_KINDS[code];
  const refunded = kind.credit_note !== null && namesCreditNote(sources);
  const want = kind.credit_note !== null && refunded ? kind.credit_note : kind;
  if (facts.ownership !== kind.ownership) {
    issues.push({ path: "ownership", message: `"${code}" moves ${kind.ownership} units, not ${facts.ownership}` });
  }
  if (facts.basis_source !== want.basis_source) {
    issues.push({
      path: "basis_source",
      message: `"${code}"${refunded ? " naming a credit note" : ""} takes basis_source "${want.basis_source}"`,
    });
  }
  if (facts.posting_document !== want.posting_document) {
    issues.push({
      path: "posting_document",
      message: `"${code}"${refunded ? " naming a credit note" : ""} posts on "${want.posting_document}"`,
    });
  }
  if (facts.decrease_offset !== kind.decrease_offset.sale && facts.decrease_offset !== kind.decrease_offset.rental) {
    issues.push({
      path: "decrease_offset",
      message: `"${code}" may not take decrease_offset ${JSON.stringify(facts.decrease_offset)}`,
    });
  }
  return issues;
}
