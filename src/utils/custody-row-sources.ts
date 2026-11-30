/**
 * **Why a custody projection's row exists — one classifier for both ladders**
 * (custody unification ruling 230; W1 step C8,
 * `api-cloudrun/.claude/plans/custody-unification.md`).
 *
 * The fulfillment (`fulfillmentRowSources`, `utils/fulfillment-items.ts`) and
 * the receipt (`receiptRowSources`, `utils/purchase-receipts.ts`) each answer
 * "why is this row here when the initiator has no line at its path?" with their
 * own union. {@link custodyRowSources} is the one answer, over one vocabulary,
 * {@link CUSTODY_ROW_SOURCES}:
 *
 * | source | the row is | how it is told |
 * |---|---|---|
 * | `initiator` | the initiator's own custody line | a booking initiator line is at its path |
 * | `substitution` | a stand-in Y, or one of its components | a `substituted_for` entry, or at/below an anchor |
 * | `exchange` | a unit of a projection-staged exchange | under an exchange pair the INITIATOR does not carry |
 * | `kept` | a line an edit removed while its units were live | `quantity_ordered: 0` |
 * | `custody_extra` | a line custody added that the initiator lacks | `quantity_ordered: null` (per {@link ROW_SOURCE_RULES}) |
 * | `billing_projected` | a billing-only line projected so it reaches custody | a positive `quantity_ordered` (per {@link ROW_SOURCE_RULES}) |
 * | `unexplained` | none of these — a finding | — |
 *
 * **Precedence is the table's order**, top first, on both ladders.
 *
 * Where the two ladders read a signature differently today, the answer is a
 * declared {@link ROW_SOURCE_RULES} cell with its reason, never a branch here.
 *
 * ⚠️ **Built, not switched.** Every caller stays on the two per-side
 * classifiers until the W2 cutover renames the vocabulary;
 * `tests/custody-row-sources.test.ts` pins this equal to both through a
 * literal old→new map.
 *
 * @module
 */
import {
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
export type RowSourceRuleKey = "substitution" | "unstated_signature" | "positive_signature";

/**
 * **How each side reads a row off its initiator**, where the sides differ:
 *
 * - `substitution` — whether a `substituted_for` licence exists at all;
 * - `unstated_signature` — what a `quantity_ordered: null` row is;
 * - `positive_signature` — what a positive `quantity_ordered` with no
 *   initiator line is.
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
  positive_signature: {
    kind: "business",
    receivable: "billing_projected",
    payable: "unexplained",
    reason: "An invoice-only line projects onto the fulfillment carrying a positive `quantity_ordered` " +
      "(api-cloudrun#1188). On the receipt a positive count with no purchase line is a purchase → receipt sync " +
      "that did not run, so a bill line projected there is told by its pointer to the bill line instead " +
      "(ruling 215); reading the fulfillment's signature would blind the receipt's bug detector.",
  },
};

/** A custody projection row as the classifier reads it. */
export interface CustodyRowSourceRow {
  readonly type: string;
  readonly path: readonly string[];
  readonly quantity_ordered?: number | null;
  readonly substituted_for?: readonly MaybeSubstitutedForEntry[] | undefined;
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
  const positive = rule("positive_signature") ?? "unexplained";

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
      : row.path[0] !== undefined && exchangeLegs.has(row.path[0])
      ? "exchange"
      : q === 0
      ? "kept"
      : q === null
      ? unstated
      : typeof q === "number" && q > 0
      ? positive
      : "unexplained";
    out.set(row, source);
  }
  return out;
}
