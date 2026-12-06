/**
 * **Why a custody projection's row exists — one classifier for both ladders**
 * (custody unification ruling 230; W1 step C8,
 * `api-cloudrun/.claude/plans/custody-unification.md`).
 *
 Both custody documents ask "why is this row here when the initiator has no
 * line at its path?", and {@link custodyRowSources} is the ONE answer, over one
 * vocabulary, {@link CUSTODY_ROW_SOURCES}. The per-side classifiers it replaced
 * (`fulfillmentRowSources`, `receiptRowSources`) were deleted at the W2
 * cutover; their callers read this.
 *
 * | source | the row is | how it is told |
 * |---|---|---|
 * | `initiator` | the initiator's own custody line | a booking initiator line is at its path |
 * | `substitution` | a stand-in Y, or one of its components | a `substituted_for` entry, or at/below an anchor |
 * | `kept` | a line an edit removed once the warehouse had handled it | `quantity_ordered: 0` |
 * | `exchange` | a unit of a projection-staged exchange | under an exchange pair the INITIATOR does not carry |
 * | `custody_extra` | a line custody added that the initiator lacks | `quantity_ordered: null` (per {@link ROW_SOURCE_RULES}) |
 * | `billing_projected` | a billing-only line projected so it reaches custody | a positive `quantity_ordered` AND a non-empty `billing_lines` pointer |
 * | `unexplained` | none of these — a finding | — |
 *
 * **Precedence is the table's order**, top first, on both ladders. `kept` is
 * ahead of `exchange` (core#160): an exchange leg the initiator carried and
 * later removed is also "under a pair the initiator does not carry", while a
 * projection-staged exchange unit states `null`, so only a removal leaves a `0`.
 *
 Where the two ladders read a signature differently, the answer is a declared
 * {@link ROW_SOURCE_RULES} cell with its reason, never a branch here.
 *
 * ⭐ **A positive `quantity_ordered` reads the same on both ladders** (billing
 * rulings 267, 285): with a pointer it is `billing_projected`, without one it
 * is `unexplained` — a projection that did not run (the receipt) or one that
 * forgot its pointer (the fulfillment). It was a side cell while only the
 * fulfillment's signature existed, and reading the fulfillment's count alone
 * would have blinded the receipt's bug detector.
 *
 * @module
 */
import {
  type BillingLineRefType,
  type BookingLadderType,
  CUSTODY_LADDERS,
  isFulfillableItemType,
  isLineItemType,
  PURCHASE_PRODUCT_ITEM_TYPES,
  type Sided,
  sidedValue,
} from "../schemas/mod.ts";
import { collectSubstitutionAnchors, isSubstitutionRow, type MaybeSubstitutedForEntry } from "./substitutions.ts";

/**
 * The one row-source vocabulary (ruling 230). Explicit tuple type rather than
 * `as const` alone: core#43 is JSR's npm `.d.ts` emit truncating an inferred
 * tuple.
 */
export const CUSTODY_ROW_SOURCES: readonly [
  "initiator",
  "substitution",
  "exchange",
  "kept",
  "custody_extra",
  "billing_projected",
  "unexplained",
] = ["initiator", "substitution", "exchange", "kept", "custody_extra", "billing_projected", "unexplained"];

/** Why a custody projection's row exists. */
export type CustodyRowSource = typeof CUSTODY_ROW_SOURCES[number];

/** The rows the classifier reads whose answer differs by side today. */
export type RowSourceRuleKey = "substitution" | "unstated_signature";

/**
 * **How each side reads a row off its initiator**, where the sides differ:
 *
 * - `substitution` — whether a `substituted_for` licence exists at all;
 * - `unstated_signature` — what a `quantity_ordered: null` row is.
 *
 * Every other step of the classifier is the same on both sides.
 */
export const ROW_SOURCE_RULES: Sided<RowSourceRuleKey, CustodyRowSource> = {
  substitution: {
    kind: "gap",
    only: "receivable",
    value: "substitution",
    reason: "Nothing substitutes on a receipt today: its rows carry no `substituted_for`, so the licence has nothing to read.",
    removed_by: "ruling 215: substitution on the receipt (`substituted_for`), moving staged custody only",
  },
  unstated_signature: {
    kind: "gap",
    receivable: "unexplained",
    payable: "custody_extra",
    reason: "A receiver records a supplier's extra delivery as its own row (ruling 35); the fulfillment page has no way " +
      "to add an item not on the order yet, so a `null` there that no licence explains is a finding.",
    removed_by: "ruling 230: the fulfillment page's \"add an item not on the order\" (a release after W2)",
  },
};

/** A custody projection row as the classifier reads it. */
export interface CustodyRowSourceRow {
  readonly type: string;
  readonly path: readonly string[];
  readonly quantity_ordered?: number | null;
  readonly substituted_for?: readonly MaybeSubstitutedForEntry[] | undefined;
  /** The billing lines a projected row stands for (`BillingLineRefList`, `schemas/common.ts`). */
  readonly billing_lines?: readonly BillingLineRefType[];
}

/** The custody projection fields {@link custodyRowSources} reads. */
export interface CustodyRowSourceProjection<T extends CustodyRowSourceRow> {
  items: ReadonlyArray<T | { readonly type: string; readonly path: readonly string[] }>;
  destinations: ReadonlyArray<{ readonly uid: string; readonly exchange?: unknown }>;
}

/** The initiator fields {@link custodyRowSources} reads. */
export interface CustodyRowSourceInitiator {
  items: ReadonlyArray<{ readonly type: string; readonly path: readonly string[] }>;
  destinations: ReadonlyArray<{ readonly uid: string }>;
}

/** Each ladder's own vocabulary: which projection rows are lines, and which initiator lines move custody. */
interface RowSourceLadder {
  /** Is this projection row a LINE (dividers are placement, not provenance)? */
  isLine(type: string): boolean;
  /** Does an initiator line of this type carry custody on this ladder? */
  initiatorBooks(type: string): boolean;
}

const PURCHASE_CUSTODY_TYPES: ReadonlySet<string> = new Set(PURCHASE_PRODUCT_ITEM_TYPES);

/**
 * Per ladder, the line vocabulary. Not a side difference: each side names its
 * own document's types (a fulfillment carries `service` lines; a receipt only
 * `sale` and `rental`).
 */
const ROW_SOURCE_LADDERS: { readonly outbound: RowSourceLadder; readonly inbound: RowSourceLadder } = {
  outbound: { isLine: isLineItemType, initiatorBooks: isFulfillableItemType },
  inbound: { isLine: (type) => PURCHASE_CUSTODY_TYPES.has(type), initiatorBooks: (type) => PURCHASE_CUSTODY_TYPES.has(type) },
};

/** `path` as a map key. `\x1f` cannot occur in a uid, so this cannot collide. */
const pathKey = (path: readonly string[]): string => path.join("\x1f");

function isRow<T extends CustodyRowSourceRow>(
  row: T | { readonly type: string; readonly path: readonly string[] },
  ladder: RowSourceLadder,
): row is T {
  return ladder.isLine(row.type);
}

/**
 * Classify every LINE row of a stored custody projection on `ladder` by why it
 * exists.
 *
 * @param ladder - The projection's ladder: `outbound` for a fulfillment, `inbound` for a receipt
 * @param projection - The stored fulfillment or receipt
 * @param initiator - The order or purchase it projects
 * @returns Each line row, by object identity, mapped to its source
 */
export function custodyRowSources<T extends CustodyRowSourceRow>(
  ladder: BookingLadderType,
  projection: CustodyRowSourceProjection<T>,
  initiator: CustodyRowSourceInitiator,
): Map<T, CustodyRowSource> {
  const vocab = ROW_SOURCE_LADDERS[ladder];
  const side = CUSTODY_LADDERS[ladder].side;
  const rule = (key: RowSourceRuleKey): CustodyRowSource | undefined => sidedValue(ROW_SOURCE_RULES[key], side);
  const substitutes = rule("substitution") === "substitution";
  const unstated = rule("unstated_signature") ?? "unexplained";

  const initiatorPaths = new Set(initiator.items.filter((i) => vocab.initiatorBooks(i.type)).map((i) => pathKey(i.path)));
  const initiatorPairs = new Set(initiator.destinations.map((p) => p.uid));
  const exchangeLegs = new Set(
    projection.destinations.filter((p) => p.exchange != null && !initiatorPairs.has(p.uid)).map((p) => p.uid),
  );
  const lines = projection.items.filter((row): row is T => isRow<T>(row, vocab));
  const anchors = substitutes ? collectSubstitutionAnchors(lines) : [];

  const out = new Map<T, CustodyRowSource>();
  for (const row of lines) {
    const q = row.quantity_ordered;
    const source: CustodyRowSource = initiatorPaths.has(pathKey(row.path))
      ? "initiator"
      : substitutes && ((row.substituted_for?.length ?? 0) > 0 || isSubstitutionRow(row.path, anchors))
      ? "substitution"
      : q === 0
      ? "kept"
      : row.path[0] !== undefined && exchangeLegs.has(row.path[0])
      ? "exchange"
      : q === null
      ? unstated
      : typeof q === "number" && q > 0 && (row.billing_lines?.length ?? 0) > 0
      ? "billing_projected"
      : "unexplained";
    out.set(row, source);
  }
  return out;
}
