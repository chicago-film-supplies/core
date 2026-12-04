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
  "service_booking_vs_charge",
  "buy_removed_after_put_away",
  "finalize_transaction_shape",
  "ap_aging_and_statements",
  "lever_write_contract",
  "diff_credit_entries",
  "open_out_of_service_liveness",
] = [
  "availability_sum_vs_min",
  "cause_carrying_movement_types",
  "no_charge",
  "service_booking_vs_charge",
  "buy_removed_after_put_away",
  "finalize_transaction_shape",
  "ap_aging_and_statements",
  "lever_write_contract",
  "diff_credit_entries",
  "open_out_of_service_liveness",
];
/** One {@link KEPT_SEPARATE_IDS} member. */
export type KeptSeparateId = typeof KEPT_SEPARATE_IDS[number];

/**
 * **Every decision not to unify the two sides, with its reason** — the one
 * registry the custody and billing specs share
 * (`api-cloudrun/.claude/plans/custody-unification.md` § *`kept_separate`*). These are differences that live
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
  service_booking_vs_charge: {
    kind: "gap",
    reason: "A receivable service line books; a payable Charge does not (ruling 228).",
    removed_by: "the service-fulfillment design: services need fulfilling, and that domain is not designed yet",
  },
  buy_removed_after_put_away: {
    kind: "business",
    reason:
      "A Buy line removed after put-away is guarded by a Buy-only edit prompt over its held units, not kept as a row (ruling 288): " +
      "receivable rows follow live custody, while a Buy's held units are CFS's own stock.",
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
  lever_write_contract: {
    kind: "gap",
    reason:
      "The outbound lever commits per chunk and reports a chunk failure; the inbound lever writes one request whole so a receipt lands whole (rulings 231, 295).",
    removed_by: "ruling 295 (O11): `runCustodyLever` keeps a single-purchase request in one chunk, or states why it no longer needs to",
  },
  diff_credit_entries: {
    kind: "gap",
    reason:
      "`computeDocumentDiffs` files credit entries for credit notes only: `creditKeys` / `fileCredits` read receivable sources, so a supplier credit produces no `credits` entry (ruling 295, O11).",
    removed_by: "ruling 295 (O11): route `creditKeys` / `fileCredits` through `DIFF_SIDES[side].credits`",
  },
  open_out_of_service_liveness: {
    kind: "business",
    reason:
      "An open out-of-service stage is live custody on the inbound ladder and not on the outbound one. A unit a customer lost is in " +
      "nobody's hands, so an order's `lost` holds the booking open without being live (ruling 212); a subrented unit marked lost, " +
      "damaged, cleaning or maintenance still supplies and is still owed to its supplier, so the hire's stage is live for the keep " +
      "and the cancel refusal (ruling 293). Outbound damaged, cleaning and maintenance close instead: the unit is back in CFS's hands.",
  },
};
