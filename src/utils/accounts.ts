/**
 * Which chart-of-accounts accounts a line, a product or a cost rule may post to.
 *
 * ```ts
 * import { accountRefusal, initialSides } from "@cfs/core/utils/accounts";
 * ```
 *
 * Each account states its own `receivable` / `payable`, set by an operator, and
 * {@link accountRefusal} is the one predicate that reads them (core#177). The
 * API refuses with it and manager's pickers filter with it.
 *
 * ⚠️ **Ask it only about an account that is NEW to the document.** A line keeps
 * an account that was switched off after it was written, so deciding what is
 * new is the caller's job, and so is skipping what Xero or a derivation chose
 * (an import, a bad-debt note's 6900).
 *
 * @module
 */
import {
  COA_ASSET_CODES,
  COA_EXPENSED_ASSET_CODES,
  type ChartOfAccounts,
  type DocLineItemTypeType,
  type PostingClass,
  type PostingRole,
  SHARED_LINE_TYPES,
  type Side,
  SIDE_CONTRACTS,
  type SidedCell,
  sidedValue,
} from "../schemas/mod.ts";

/** What will hold the account: a line of one type, or a product's cost rule (`Product.cogs[]`, payable). */
export type AccountUse = DocLineItemTypeType | "cost_rule";

/**
 * The fields {@link accountRefusal} reads. The last three are required on a stored
 * account; they stay optional here because a reader's document is cast, not
 * parsed, and one that lacks them must be refused rather than read as ordinary.
 */
export type AccountForUse =
  & Pick<ChartOfAccounts, "code" | "name" | "type" | "status">
  & Partial<Pick<ChartOfAccounts, "system_account" | "receivable" | "payable">>;

/** The two settings, as a new account starts with them. */
export type AccountSides = Pick<ChartOfAccounts, "receivable" | "payable">;

/** The accounts a Buy may post to. Still a fixed list: which asset a unit lands on is a posting rule, not a setting. */
const BUY_CODES: readonly number[] = [...COA_ASSET_CODES, ...COA_EXPENSED_ASSET_CODES];

/** How the two sides differ here. Every other difference is read off `SIDE_CONTRACTS[side].posting_class`. */
const ACCOUNT_SIDES: {
  documents: SidedCell<string>;
  takes_inventory: SidedCell<boolean>;
} = {
  /** The documents a side is made of, in the words an operator sees. */
  documents: {
    receivable: "orders, invoices and credit notes",
    payable: "purchases, bills and supplier credits",
    kind: "business",
    reason: "each side has its own documents",
  },
  /** Whether a line of this side may post to an `Inventory` account. */
  takes_inventory: {
    receivable: false,
    payable: true,
    kind: "business",
    reason: "buying stock adds to inventory; a sale posts to revenue, and Xero relieves inventory from the item",
  },
};

const labelOf = (account: Pick<AccountForUse, "code" | "name">): string => `${account.code} ${account.name}`;

/** The posting class of one use. A type only one side carries (a surcharge) has no row, so its flag alone decides. */
function postingClassOf(side: Side, use: AccountUse, role: PostingRole): PostingClass {
  if (use === "cost_rule") return "cost";
  const shared = SHARED_LINE_TYPES.find((type) => type === use);
  return shared === undefined ? "any" : SIDE_CONTRACTS[side].posting_class[role][shared];
}

/**
 * Why an account can never be used on a side, **whatever its settings say**, or
 * `null`. The write that switches a setting ON asks this, so a setting that
 * could not work is refused where it is made:
 *
 * - a `Bank` account takes payments, not lines;
 * - a Xero system account is posted to by Xero itself (and one whose
 *   `system_account` is absent has not been read from Xero yet, so nothing says
 *   it is ordinary);
 * - an `Inventory` account is payable only.
 */
export function accountSideBar(
  account: Pick<AccountForUse, "code" | "name" | "type" | "system_account">,
  side: Side,
): string | null {
  if (account.type === "Bank") return `${labelOf(account)} is a bank account, so no line can post to it`;
  if (account.system_account === undefined) return `${labelOf(account)} has not been synced from Xero yet`;
  if (account.system_account !== null) return `${labelOf(account)} is a Xero system account, so no line can post to it`;
  if (account.type === "Inventory" && sidedValue(ACCOUNT_SIDES.takes_inventory, side) !== true) {
    return `${labelOf(account)} is an inventory account, so only purchases and bills can use it`;
  }
  return null;
}

/**
 * Why this use may not take this account, in words a 400 can show an operator,
 * or `null` when it may.
 *
 * In order: the account is Active; {@link accountSideBar}; the side's setting is
 * on (**absent refuses**); then the posting rules that stay in code, read off
 * `SIDE_CONTRACTS[side].posting_class`: a Buy posts to the asset or de minimis
 * accounts, a Subrent and a cost rule to a `Direct Costs` account, and an
 * `Inventory` account only to a product line. Everything else is the setting alone.
 *
 * @param role The document's posting role. A product or a cost rule has none, so it takes the default.
 */
export function accountRefusal(
  account: AccountForUse,
  side: Side,
  use: AccountUse,
  role: PostingRole = "initiator",
): string | null {
  if (account.status !== "Active") return `${labelOf(account)} is archived in Xero`;
  const bar = accountSideBar(account, side);
  if (bar !== null) return bar;
  if (account[side] !== true) return `${labelOf(account)} is not switched on for ${sidedValue(ACCOUNT_SIDES.documents, side)}`;

  const cls = postingClassOf(side, use, role);
  if (cls === "asset_or_expensed" && !BUY_CODES.includes(account.code)) {
    return `a purchased item posts to one of ${BUY_CODES.join(", ")}, not ${labelOf(account)}`;
  }
  if (cls === "cost" && account.type !== "Direct Costs") {
    return `a ${use === "cost_rule" ? "cost rule" : "subrent"} posts to a Direct Costs account, not ${labelOf(account)}`;
  }
  if (account.type === "Inventory" && use !== "sale" && use !== "rental") {
    return `${labelOf(account)} is an inventory account, so only a product line can use it`;
  }
  return null;
}

/**
 * The settings a newly synced account starts with: on for both sides in the
 * pass-through and PSA range (2800–2999), off for both anywhere else (owner,
 * 2026-12-28). An operator changes them afterwards; the sync never does.
 */
export function initialSides(code: number): AccountSides {
  const on = code >= 2800 && code <= 2999;
  return { receivable: on, payable: on };
}
