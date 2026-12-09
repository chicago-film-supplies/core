/**
 * **A Buy returned to its vendor: what it costs, and what it posts** (custody
 * unification rulings 227, 245–247, 282, 296, 338, 350;
 * `api-cloudrun/.claude/plans/custody-unification-RECORD.md`).
 *
 * A return is `held → ended` (or an arrived-damaged unit's `damaged →
 * damaged_settled`) on a Buy's inbound booking, kind code `purchase_return`.
 * Three questions, each answered here from the ROW's journal (the movements
 * naming it in `path_source_item`), so nothing is stored twice:
 *
 * - **What a step costs** — {@link purchaseReliefCents} (a return or a receipt
 *   undone), {@link returnRestoreCents} (a return undone), {@link receiptCostCents}
 *   (a receipt). A return and a `purchase_undo` draw on ONE newest-first
 *   consumption of the row's receipts (ruling 246).
 * - **What Xero owes** — {@link planReturnPostings}. Billing moves after the
 *   return, so the answer is a TARGET compared with what is already posted, and
 *   each difference is its own movement. Run it after any write that moves the
 *   row's billed or returned units; run twice, it answers nothing.
 * - **What is left to bill** — `accountBilling` reads the returned units (ruling
 *   296), never this module.
 *
 * ```ts
 * import { planReturnPostings, purchaseReliefCents } from "@cfs/core/utils/buy-returns";
 * ```
 *
 * @module
 */
import { type Movement, type MovementTypeType, type PurchaseSaleItem, RETURN_POSTING_DIRECTIONS } from "../schemas/mod.ts";
import type { InitiatorLineCustody } from "./journal.ts";
import { lineUnitsCents, statedLine } from "./price-formulas.ts";
import { type ConsumableForward, consumeNewestFirst, type PriorUndo } from "./movements.ts";
import { purchaseLineReceiptTargetCents } from "./purchases.ts";

/** A movement as this module reads it. Pass ONE row's, in the order they were applied, oldest first. */
export type BuyRowMovement = Pick<Movement, "uid" | "type" | "quantity" | "cost" | "reverses" | "sources">;

/** One return on the row, net of its undos. */
interface RowReturn {
  uid: string;
  quantity: number;
  /** Its units since undone. */
  undone: number;
  /** What its units' own receipts added, in cents. */
  exact: number;
  /** What the ledger relieved for it, in cents: less than {@link exact} under ruling 338, more under 350. */
  relieved: number;
  /** The receipts it took units from, in the order it took them. */
  took: PriorUndo[];
}

/** A row's receipts and returns, folded. */
interface RowFold {
  receipts: ConsumableForward<null>[];
  /** Receipt units already gone back. */
  taken: PriorUndo[];
  returns: RowReturn[];
}

const magnitude = (m: BuyRowMovement): number => Math.abs(m.cost?.amount_cents ?? 0);
const sumCents = (shares: readonly { amount_cents: number }[]): number => shares.reduce((n, s) => n + s.amount_cents, 0);
const asForwards = (returns: readonly RowReturn[]): ConsumableForward<null>[] =>
  returns.map((r) => ({ id: r.uid, quantity: r.quantity, amount_cents: r.relieved, origin: null }));
const undoneOf = (returns: readonly RowReturn[]): PriorUndo[] => returns.map((r) => ({ original: r.uid, quantity: r.undone }));

/** Give `quantity` units a return took back to their receipts, last taken first. */
function release(taken: PriorUndo[], took: PriorUndo[], quantity: number): void {
  let left = quantity;
  while (left > 0 && took.length > 0) {
    const last = took[took.length - 1];
    const n = Math.min(last.quantity, left);
    taken.push({ original: last.original, quantity: -n });
    left -= n;
    if (n === last.quantity) took.pop();
    else took[took.length - 1] = { original: last.original, quantity: last.quantity - n };
  }
}

function foldRow(row: readonly BuyRowMovement[]): RowFold {
  const fold: RowFold = { receipts: [], taken: [], returns: [] };
  const take = (quantity: number) => {
    const shares = consumeNewestFirst(fold.receipts, fold.taken, quantity);
    const took = shares.map((s) => ({ original: s.original, quantity: s.quantity }));
    fold.taken.push(...took);
    return { took, cents: sumCents(shares) };
  };
  for (const m of row) {
    if (m.type === "purchase") {
      if (m.reverses === null) fold.receipts.push({ id: m.uid, quantity: m.quantity, amount_cents: magnitude(m), origin: null });
      else fold.taken.push({ original: m.reverses, quantity: m.quantity });
    } else if (m.type === "purchase_undo") {
      take(m.quantity);
    } else if (m.type === "purchase_return") {
      const { took, cents } = take(m.quantity);
      fold.returns.push({ uid: m.uid, quantity: m.quantity, undone: 0, exact: cents, relieved: magnitude(m), took });
    } else if (m.type === "purchase_return_undo") {
      for (const share of consumeNewestFirst(asForwards(fold.returns), undoneOf(fold.returns), m.quantity)) {
        const back = fold.returns.find((r) => r.uid === share.original)!;
        back.undone += share.quantity;
        release(fold.taken, back.took, share.quantity);
      }
    }
  }
  return fold;
}

// ── What a step costs ────────────────────────────────────────────────

/**
 * The exact basis, in cents, `quantity` of the row's received units carry,
 * newest receipt first: what a `purchase_return` or a `purchase_undo` of them
 * takes off stock. A MAGNITUDE; the movement states it negative.
 *
 * Units an earlier return or undo already took are spoken for, and a return
 * since undone gives them back. The ledger fold may relieve less for a RETURN
 * (ruling 338), or more for one that takes the last owned unit (350), and what it
 * applied is what the movement stores.
 *
 * @throws RangeError when the row's receipts hold fewer units than that
 */
export function purchaseReliefCents(row: readonly BuyRowMovement[], quantity: number): number {
  const { receipts, taken } = foldRow(row);
  return sumCents(consumeNewestFirst(receipts, taken, quantity));
}

/**
 * The basis, in cents, undoing `quantity` returned units restores: exactly what
 * the row's returns relieved for them, newest first.
 *
 * @throws RangeError when fewer units than that are still returned
 */
export function returnRestoreCents(row: readonly BuyRowMovement[], quantity: number): number {
  const { returns } = foldRow(row);
  return sumCents(consumeNewestFirst(asForwards(returns), undoneOf(returns), quantity));
}

/**
 * The cost, in cents, of receiving `quantity` more units on a Buy row: the
 * line's cumulative target at the new count, less what its receipts already
 * hold. A return is not a receipt walked back (ruling 245: returned units still
 * count as received), so it changes neither side of that subtraction.
 *
 * @param received - Units the row has received, returned ones included (`custodyBySourceItem`)
 * @throws RangeError past the line's quantity (`purchaseLineReceiptTargetCents`)
 */
export function receiptCostCents(
  line: Pick<PurchaseSaleItem, "amount_cents" | "quantity" | "landed_costs" | "price">,
  row: readonly BuyRowMovement[],
  received: number,
  quantity: number,
): number {
  const held = row.reduce(
    (sum, m) => sum + (m.type === "purchase" || m.type === "purchase_undo" ? m.cost?.amount_cents ?? 0 : 0),
    0,
  );
  return purchaseLineReceiptTargetCents(line, received + quantity) - held;
}

// ── What Xero owes ───────────────────────────────────────────────────

/** The types {@link planReturnPostings} writes. */
export type ReturnPostingType =
  | "return_write_down"
  | "return_write_down_undo"
  | "return_cost_difference"
  | "return_cost_difference_undo"
  | "return_leftover"
  | "return_leftover_undo";

/** One posting to write for a return. */
export interface ReturnPosting {
  /** Its kind code, which is its type. */
  type: ReturnPostingType;
  /** The return it posts for: named in the movement's `sources[]` as `transactions:<uid>`, which is how the next plan finds it. */
  uid_return: string;
  /** Units it covers. Always > 0. */
  quantity: number;
  /** `cost.amount_cents`, signed: positive debits the asset account, negative credits it. */
  amount_cents: number;
}

/** What {@link planReturnPostings} reads beside the row's journal. */
export interface ReturnPostingState {
  /** What the purchase line asks for now; `0` once it is removed. */
  ordered: number;
  /** The row's custody (`custodyBySourceItem`): its received units, returned ones included. */
  custody: Pick<InitiatorLineCustody, "received">;
  /**
   * Units its ISSUED bills bill, net of its live credits. A draft has not
   * reached Xero, so it counts for nothing here.
   */
  billed: number;
}

/** `amount`'s share over units `(from, to]` of `quantity`, so the parts of one amount sum to it (ruling 39). */
function share(amount: number, quantity: number, from: number, to: number): number {
  return lineUnitsCents(statedLine(amount, quantity), from, to);
}

/**
 * **The Xero postings a Buy row's returns owe now** (rulings 282, 296, 338, 350), or
 * `[]` when what is posted is right.
 *
 * A returned unit is WRITTEN DOWN while its supplier has billed it and not
 * credited it: CFS is out the money and the unit. Units CFS never paid for
 * absorb the returns first (296), so the write-down covers what is billed past
 * the units CFS keeps or is still owed. A credit, a voided credit, a bill linked
 * later and an undone return each move that count, and the plan answers the
 * change.
 *
 * A returned unit that is NOT written down went back at its own cost. Where that
 * is more than the ledger could relieve (338), the DIFFERENCE comes off cost of
 * sales: at once on a unit never billed, when the credit lands on a billed one,
 * never while it is written down. Where the ledger relieved MORE, because the
 * return took the last owned unit, that LEFTOVER goes to cost of sales on the same
 * terms (350): a write-down already expenses all of what was relieved.
 *
 * Each posting names its return and reverses to exactly the cents posted.
 *
 * @param row - The row's movements, oldest first, its earlier postings included
 */
export function planReturnPostings(row: readonly BuyRowMovement[], state: ReturnPostingState): ReturnPosting[] {
  const returns = foldRow(row).returns.map((r) => ({ ...r, net: r.quantity - r.undone }));
  const returned = returns.reduce((n, r) => n + r.net, 0);
  const kept = Math.max(state.ordered, state.custody.received) - returned;
  const target = Math.min(returned, Math.max(0, state.billed - kept));

  /** What is posted for a return under a pair of types, netted. */
  const posted = (uid: string, forward: ReturnPostingType, undo: ReturnPostingType) => {
    const sum = { units: 0, cents: 0 };
    for (const m of row) {
      if (m.type !== forward && m.type !== undo) continue;
      if (!m.sources.some((s) => s.collection === "transactions" && s.uid === uid)) continue;
      sum.units += m.type === forward ? m.quantity : -m.quantity;
      sum.cents += m.cost?.amount_cents ?? 0;
    }
    return sum;
  };

  // Where the written-down units sit: what is posted stays put, a rise lands on
  // the oldest return with room and a fall comes off the newest.
  const down = returns.map((r) => Math.min(r.net, posted(r.uid, "return_write_down", "return_write_down_undo").units));
  let move = target - down.reduce((n, d) => n + d, 0);
  for (let i = 0; i < returns.length && move > 0; i++) {
    const n = Math.min(returns[i].net - down[i], move);
    down[i] += n;
    move -= n;
  }
  for (let i = returns.length - 1; i >= 0 && move < 0; i--) {
    const n = Math.min(down[i], -move);
    down[i] -= n;
    move += n;
  }

  const plan: ReturnPosting[] = [];
  const converge = (uid: string, forward: ReturnPostingType, undo: ReturnPostingType, units: number, cents: number) => {
    const now = posted(uid, forward, undo);
    if (units === now.units) return;
    const type = units > now.units ? forward : undo;
    const amount = Math.max(0, (cents - now.cents) * direction(type));
    plan.push({ type, uid_return: uid, quantity: Math.abs(units - now.units), amount_cents: amount * direction(type) });
  };
  returns.forEach((r, i) => {
    // Undone units are the return's first; its written-down units follow, then the rest.
    const splits = r.undone + down[i];
    converge(
      r.uid,
      "return_write_down",
      "return_write_down_undo",
      down[i],
      share(r.relieved, r.quantity, r.undone, splits) * direction("return_write_down"),
    );
    const gap = r.exact - r.relieved;
    if (gap === 0) return;
    const [forward, undo] = gap > 0
      ? ["return_cost_difference", "return_cost_difference_undo"] as const
      : ["return_leftover", "return_leftover_undo"] as const;
    converge(r.uid, forward, undo, r.net - down[i], share(Math.abs(gap), r.quantity, splits, r.quantity) * direction(forward));
  });
  return plan;
}

/** Which way `type` moves the asset account. */
function direction(type: ReturnPostingType): 1 | -1 {
  const way = RETURN_POSTING_DIRECTIONS[type satisfies MovementTypeType];
  if (way === undefined) throw new Error(`${type} posts no direction`);
  return way;
}
