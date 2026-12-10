/**
 * **`Sided`: the one shape for a fact the two sides may answer differently**
 * (custody-unification P1, billing ruling 280).
 *
 * A per-side table written as a bare `Record<Side, …>` states each side's value
 * and nothing about whether the two are MEANT to differ, so a change to one side
 * lands silently while the other keeps its old answer. A `Sided` table is keyed
 * by CELL, and every cell is one of three shapes:
 *
 * | shape | meaning |
 * |---|---|
 * | `{ same }` | both sides answer the same; one value, so it cannot drift |
 * | `{ receivable, payable, kind, reason }` | the sides answer differently, and why |
 * | `{ only, value, kind, reason }` | one side answers and the other has nothing, and why |
 *
 * Every difference carries a {@link SideDifferenceKind}. A `gap` is a difference
 * nobody chose (a route not built yet, a unification scheduled for a later
 * window), so it must name what removes it, and `tests/sided.test.ts` holds one
 * baseline over every one-sided and gap key, which may only SHRINK.
 *
 * ⚠️ Named apart from `SidedCollection` (`schemas/side.ts`), which is a
 * collection-name type and has nothing to do with this helper.
 *
 * 🔴 **A bare `Record<Side, …>` or `Record<BookingLadderType, …>` outside this
 * module is ratcheted** at an exact count that only falls (`tests/sided.test.ts`).
 * A per-side value goes in a `Sided` table; a consumer that wants the old
 * per-side shape derives it with {@link sidedView}.
 *
 * Cells are LITERAL data (the `SIDE_CONTRACTS` rule: JSR's declaration emitter
 * drops a non-literal member, and a schema module cannot import `utils/`).
 *
 * @module
 */
import type { Side } from "./side.ts";

/**
 * Why the sides differ:
 *
 * - `business` — the business is different (a supplier owes CFS no bad debt);
 * - `xero_forced` — Xero treats ACCREC and ACCPAY differently and CFS follows it;
 * - `gap` — nobody chose it: a route not built, a unification not landed yet.
 *   A gap always names what removes it.
 */
export type SideDifferenceKind = "business" | "xero_forced" | "gap";

/** A chosen difference. It names what removes it only when a ruling schedules that. */
export interface ChosenSideDifference {
  /** `business` or `xero_forced`. */
  kind: "business" | "xero_forced";
  /** Why the sides differ, as a domain fact. */
  reason: string;
  /** The ruling or slice that unifies it, when one is scheduled. */
  removed_by?: string;
}

/** A difference nobody chose. It must name what removes it. */
export interface SideGap {
  /** Always `gap`. */
  kind: "gap";
  /** Why the sides differ today. */
  reason: string;
  /** The ruling or slice that removes it. */
  removed_by: string;
}

/** Why two sides differ: a chosen difference or a gap. */
export type SideDifference = ChosenSideDifference | SideGap;

/** Both sides answer the same. */
export interface SidedSame<T> {
  /** The one value both sides read. */
  same: T;
}

/** The sides answer differently. */
export type SidedDiffer<T> = SideDifference & {
  /** The receivable side's value. */
  receivable: T;
  /** The payable side's value. */
  payable: T;
};

/** One side answers and the other has nothing. */
export type SidedOnly<T> = SideDifference & {
  /** The side that answers. */
  only: Side;
  /** Its value. */
  value: T;
};

/** One cell of a {@link Sided} table. */
export type SidedCell<T> = SidedSame<T> | SidedDiffer<T> | SidedOnly<T>;

/** A table of cells keyed by `K`. Use `Partial<…>` where the key space is a product most of whose members are absent. */
export type Sided<K extends string, T> = Readonly<Record<K, SidedCell<T>>>;

/**
 * A per-side view DERIVED from a {@link Sided} table by {@link sidedView}: the
 * shape older consumers read (`ACTION_GAPS[side]`). Never hand-written; the
 * ratchet counts it.
 */
export type SidedView<T> = Readonly<Record<Side, T>>;

/** Is `cell` a difference (differ or only), rather than `same`? */
export function isSideDifference<T>(cell: SidedCell<T>): cell is SidedDiffer<T> | SidedOnly<T> {
  return !("same" in cell);
}

/** `cell`'s value on `side`, or `undefined` when only the other side answers. */
export function sidedValue<T>(cell: SidedCell<T>, side: Side): T | undefined {
  if ("same" in cell) return cell.same;
  if ("only" in cell) return cell.only === side ? cell.value : undefined;
  return cell[side];
}

/**
 * The per-side view of `table`: for each side, every key that side answers, in
 * the table's key order.
 */
export function sidedView<K extends string, T>(table: Readonly<Partial<Record<K, SidedCell<T>>>>): SidedView<Partial<Record<K, T>>> {
  const receivable: Partial<Record<K, T>> = {};
  const payable: Partial<Record<K, T>> = {};
  const view = { receivable, payable };
  for (const key in table) {
    const cell = table[key];
    if (cell === undefined) continue;
    for (const side of ["receivable", "payable"] as const) {
      const value = sidedValue(cell, side);
      if (value !== undefined) view[side][key] = value;
    }
  }
  return view;
}

/** One one-sided or gap key of a {@link Sided} table, for the shrink baseline. */
export interface SidedBaselineKey {
  /** The cell's key. */
  key: string;
  /** Its difference kind. */
  kind: SideDifferenceKind;
  /** `only` for a one-sided cell, `differ` for a gap whose both sides answer. */
  shape: "only" | "differ";
}

/**
 * The keys of `table` the shrink baseline holds: every one-sided cell and every
 * gap. A `differ` cell of a chosen kind is a contract, not a baseline entry.
 */
export function sidedBaselineKeys<T>(table: Readonly<Partial<Record<string, SidedCell<T>>>>): SidedBaselineKey[] {
  const out: SidedBaselineKey[] = [];
  for (const [key, cell] of Object.entries(table)) {
    if (cell === undefined || !isSideDifference(cell)) continue;
    if ("only" in cell) out.push({ key, kind: cell.kind, shape: "only" });
    else if (cell.kind === "gap") out.push({ key, kind: cell.kind, shape: "differ" });
  }
  return out;
}

// ── kept_separate ────────────────────────────────────────────────────

/**
 * The ids of {@link KEPT_SEPARATE}. Explicit tuple type rather than `as const`
 * alone: core#43 is JSR's npm `.d.ts` emit truncating an inferred tuple.
 */
export const KEPT_SEPARATE_IDS: readonly [
  "availability_sum_vs_min",
  "cause_carrying_movement_types",
  "no_charge",
  "finalize_transaction_shape",
  "ap_aging_and_statements",
  "open_out_of_service_liveness",
  "linked_bill_never_voided",
  "collection_leg_derived",
  "custody_edit_commit_shape",
  "cancel_unlinks_voided_billing",
  "billing_reprices_on_head_change",
  "billing_without_initiator_divider",
  "kit_header_books_nothing",
  "void_credit_refold_shape",
] = [
  "availability_sum_vs_min",
  "cause_carrying_movement_types",
  "no_charge",
  "finalize_transaction_shape",
  "ap_aging_and_statements",
  "open_out_of_service_liveness",
  "linked_bill_never_voided",
  "collection_leg_derived",
  "custody_edit_commit_shape",
  "cancel_unlinks_voided_billing",
  "billing_reprices_on_head_change",
  "billing_without_initiator_divider",
  "kit_header_books_nothing",
  "void_credit_refold_shape",
];
/** One {@link KEPT_SEPARATE_IDS} member. */
export type KeptSeparateId = typeof KEPT_SEPARATE_IDS[number];

/**
 * **Every decision not to unify the two sides, with its reason** — the one
 * registry the custody and billing specs share
 * (`api-cloudrun/.claude/plans/custody-unification-RECORD.md` § *`kept_separate`*). These are differences that live
 * in BEHAVIOUR rather than in one table cell, so nothing else would record them.
 * A new entry is a decision; `tests/sided.test.ts` holds the id list to a
 * baseline that only shrinks.
 */
export const KEPT_SEPARATE: Readonly<Record<KeptSeparateId, SideDifference>> = {
  availability_sum_vs_min: {
    kind: "business",
    reason:
      "Availability sums demand over a window and takes the minimum of supply over it (ruling 232). " +
      "Both are conservative: a claimed unit is gone if it is claimed at any moment, a supplied unit counts only if present at every moment.",
  },
  cause_carrying_movement_types: {
    kind: "business",
    reason:
      "`purchase` vs `sale_return`, and the other cause-carrying movement types, stay distinct because their money cause " +
      "and counterparty differ (ruling 222). The merged types are the ones that state only a physical fact.",
  },
  no_charge: {
    kind: "business",
    reason: "No-charge is receivable-only: CFS does not price a supplier's line (ruling 229).",
  },
  finalize_transaction_shape: {
    kind: "business",
    reason:
      "Purchase finalize is a read-write transaction and order finalize is lock-free, behind one finalize hook (ruling 231).",
    removed_by: "ruling 295 (O11): unified or re-declared",
  },
  ap_aging_and_statements: {
    kind: "gap",
    reason: "Aging and statements exist for receivables only; payables have neither (ruling 295, O11).",
    removed_by: "ruling 295 (O11): unified or re-declared",
  },
  open_out_of_service_liveness: {
    kind: "business",
    reason:
      "An open out-of-service stage is live custody on the inbound ladder and not on the outbound one. A unit a customer lost is in " +
      "nobody's hands, so an order's `lost` holds the booking open without being live (ruling 212); a subrented unit marked lost, " +
      "damaged, cleaning or maintenance still supplies and is still owed to its supplier, so the hire's stage is live for the keep " +
      "and the cancel refusal (ruling 293). Outbound damaged, cleaning and maintenance close instead: the unit is back in CFS's hands.",
  },
  linked_bill_never_voided: {
    kind: "business",
    reason:
      "A billing document a purchase or order edit leaves billing nothing is voided, except a bill linked to the supplier's own document " +
      "in Xero (billing rulings 263, 298): CFS did not write it, so it keeps its lines and an operator settles it. Every invoice is CFS's own.",
  },
  collection_leg_derived: {
    kind: "business",
    reason:
      "A billing pair keeps its collection leg while its own rows still rent, on both sides. Only an invoice then derives the customer's return " +
      "flag from the leg (billing ruling 284): a supplier's leg carries no customer flag.",
  },
  custody_edit_commit_shape: {
    kind: "gap",
    reason:
      "A receipt edit stages its inbound bookings and the stock claim in the transaction that writes the receipt; a fulfillment edit " +
      "commits the fulfillment and converges the order's bookings afterwards (`updateOrder`, then `recomputeOrderBookings` as the net), " +
      "so the two disagree for that window.",
    removed_by: "api-cloudrun#1605",
  },
  cancel_unlinks_voided_billing: {
    kind: "gap",
    reason:
      "An initiator cancel that voids its last billing document unlinks both sides on an invoice (the order and invoice link arrays " +
      "drop, so the Xero void echo cannot re-link it, api-cloudrun#1154) and keeps the link on a voided bill.",
    removed_by: "api-cloudrun#1597 (twin-module-collapse 4c/4d): one cancel link rule",
  },
  billing_reprices_on_head_change: {
    kind: "business",
    reason:
      "An initiator edit re-prices an invoice when its counterparty, `tax_exempt` or `uid_store` moves, because tax resolves from them; " +
      "a bill is tax-exempt, so only its rows or pairs moving re-price it.",
  },
  billing_without_initiator_divider: {
    kind: "business",
    reason:
      "An invoice that does not carry its order's divider (one written before dividers) still takes the order's pairs through the " +
      "pair-only sync; a bill is always built under its purchase's divider, so a bill without one is not the purchase's and is left alone.",
  },
  kit_header_books_nothing: {
    kind: "business",
    reason:
      "A purchase kit header (`isKitHeaderLine`: a `stock_method: \"none\"` parent, `ledger_account: null`) receives nothing (ruling 4), " +
      "so it books no inbound booking and an edit never keeps its row (`computePurchaseEditDelta`). An order's kit parent is a product " +
      "CFS sends out, so it books and its row can be handled (`computeOrderEditDelta`).",
  },
  void_credit_refold_shape: {
    kind: "gap",
    reason:
      "A void refolds the credits its retracted allocations drew on. An invoice void reads the notes and refolds them inside its " +
      "transaction (`readVoidJournal`); a bill void reads the journal and the supplier credits outside it, refolds them there, and " +
      "inside only re-checks each `version` (`commitBillVoid`). Both re-plan on a replay and write only when the plan moves.",
    removed_by: "api-cloudrun#1606: the bill void reads and refolds inside its transaction",
  },
};
