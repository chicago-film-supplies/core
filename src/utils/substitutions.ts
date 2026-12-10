/**
 * "Is this row explained by a substitution?" — the ONE predicate, asked from
 * several directions by two repos.
 *
 * ## Why this is one module and not a helper per caller
 *
 * A substitution makes a document diverge from its order deliberately, and
 * every guard over that document has to be relaxed by *exactly* the amount the
 * substitution licenses — no more, no less. There are six askers today:
 *
 * | asked by | of what | direction |
 * |---|---|---|
 * | `api-cloudrun/src/services/fulfillmentEdits.ts` — the omission guard | a STORED row the submission drops | is it at or below some entry's X? |
 * | `api-cloudrun/src/services/fulfillmentEdits.ts` — the counterpart guard | a SUBMITTED row with no order line | is it strictly below some substitution's own path? |
 * | `api-cloudrun/scripts/audit-fulfillment-diff.ts` | an ORDER line with no fulfillment row | is it at or below some entry's X? |
 * | {@link syncOrderToInvoiceSelective} | an ORDER line the invoice does not carry | is it at or below some entry's X? |
 * | {@link computeOrderInvoiceCoverage} | an order line with no invoice line | is it at or below some entry's X? |
 *
 * Four of the five are the same question, and the wire boundary, the audit and
 * the projection **must** answer it identically — an audit stricter than the
 * guard reports correct data as a finding, and one that is looser certifies
 * what the guard would have refused. Sharing the predicate is what makes "the
 * audit checks what the server enforces" a fact rather than an intention.
 *
 * ⚠️ **It lives in `core` because the callers are in two repos.** It was
 * `api-cloudrun/src/lib/substitutedSubtree.ts` while all three askers were
 * server-side; the invoice sync (`utils/invoices.ts`) is the caller that made
 * that home wrong. The booking-projection half stayed behind — it reads
 * `price.total_cents` and belongs to the order→booking projection, not to the
 * predicate.
 *
 * ## 🔴 The asymmetry is the whole design, so do not "simplify" it to one call
 *
 * A substitution row Y carries two paths and they live in **different
 * documents**:
 *
 * - **a `substituted_for` entry's `path`** is X's path in the ORDER — the row Y
 *   replaces, **as the order carries it NOW**. It is what licenses the *absence* of X (and
 *   of X's whole component subtree) from the downstream document.
 *   🔴 This read *"locked at substitution time, never re-derived"* until
 *   api-cloudrun#897, and that was wrong rather than a policy since changed. A
 *   path is only as stable as the dividers above it, so an admin reparenting X on
 *   the order left the anchor naming a path nothing resolved — X stopped being
 *   at-or-below it, {@link isRemovedBySubstitution} went false, and both syncs
 *   re-projected the product the operator had substituted away. **The two syncs
 *   re-point it and write the new value back**, because they are the only callers
 *   holding both revisions of the order; every reader below sees one order and
 *   could not resolve a locked value at all.
 * - **`path`** is Y's own path in that downstream document. It is what licenses
 *   the *presence* of Y's components, which exist on no order line at all.
 *
 * So a removal is explained from the X side and an addition from the Y side,
 * and swapping them silently admits the class of write these guards exist to
 * refuse. {@link SubstitutionAnchor} keeps both, named, rather than letting a
 * call site pick the wrong array.
 *
 * ## Paths compare ELEMENT-WISE, never as joined strings
 *
 * ⚠️ A joined key is right for equality and **wrong for prefix**. With any
 * separator, `["a","b"]` joins to a string prefix of `["a","bc"]`'s join, so a
 * `startsWith` test reports a kit component as a descendant of an unrelated
 * sibling. The segments are uids and the arrays are ≤ a handful deep, so the
 * loop below is both cheaper and correct.
 *
 * ⚠️ **Both surfaces must feed this the SAME path space.** A fulfillment row
 * and its order counterpart share one path space, so the fulfillment callers
 * pass stored paths straight in. An invoice line's stored path is prefixed with
 * its ORDER DIVIDER's uid and an order line's is not, so the invoice callers
 * strip that prefix first — an entry's `path` is an ORDER path on both
 * surfaces, and comparing it against a divider-scoped path matches nothing and
 * reports every substitution as unexplained.
 *
 * @module
 */

import { exchangedForKey, isLineItemType, type OOSReasonType } from "../schemas/common.ts";
import { ownsKey } from "../schemas/custody.ts";

/**
 * A substitution row, reduced to what the predicates need.
 *
 * One anchor per (substitute row, replaced X). A row merged from two different
 * X's is two anchors sharing one `path`.
 */
export interface SubstitutionAnchor {
  /** Y's own path, in the document that carries the row. */
  readonly path: readonly string[];
  /** X's ORDER path — the row Y replaces. Re-pointed by the syncs when X moves. */
  readonly substitutedFor: readonly string[];
  /**
   * Units of Y that stand in for X, read from the root row's `substituted_for`
   * entry (manager#414). It may be a MERGE into a row the order also carries.
   *
   * ⚠️ An anchor is spent once the order no longer carries X (owner,
   * 2026-09-16). Y being on the order says nothing about a merge, which is
   * always into a Y the order had.
   */
  readonly quantity: number;
}

/** One `substituted_for` entry, as a row carries it. */
export interface MaybeSubstitutedForEntry {
  readonly path: readonly string[];
  readonly quantity: number;
}

/** The shape every caller already has; deliberately narrower than a line item. */
export interface MaybeSubstitution {
  readonly path: readonly string[];
  readonly substituted_for?: readonly MaybeSubstitutedForEntry[] | undefined;
  /** The row's own quantity — read by {@link SubstitutionResync.orderEquivalent}. */
  readonly quantity?: number | undefined;
}

/**
 * True when `ancestor` is `path` itself or a proper prefix of it.
 *
 * Element-wise on purpose — see the module docstring.
 *
 * @param path - The row's path
 * @param ancestor - The candidate ancestor path
 * @returns Whether `ancestor` is `path` or a proper prefix of it
 */
export function isAtOrBelow(
  path: readonly string[],
  ancestor: readonly string[],
): boolean {
  if (ancestor.length > path.length) return false;
  for (let i = 0; i < ancestor.length; i++) {
    if (path[i] !== ancestor[i]) return false;
  }
  return true;
}

/**
 * True when `ancestor` is a PROPER prefix of `path` — the row itself excluded.
 *
 * @param path - The row's path
 * @param ancestor - The candidate strict ancestor path
 * @returns Whether `path` sits strictly below `ancestor`
 */
export function isStrictlyBelow(
  path: readonly string[],
  ancestor: readonly string[],
): boolean {
  return path.length > ancestor.length && isAtOrBelow(path, ancestor);
}

/**
 * Reduce a row set to its substitution anchors.
 *
 * ⭐ **`substituted_for` is stamped on EVERY row of Y's subtree (D1), so the
 * anchor is the subtree's ROOT for that X** — the row no strict ancestor in the
 * set also names that X for. A component's entry records how many of ITS units
 * stand in (the D2 invariant, {@link standInUnits}); it anchors nothing.
 *
 * 🔴 **An EMPTY path on either side is refused, and it is the sharp case.**
 * `[]` is a prefix of every path, so an anchor holding one turns
 * {@link isRemovedBySubstitution} and {@link isInSubstitutedSubtree} into
 * `true` for the entire document — every guard relaxed at once, every audit
 * certifying its whole corpus as explained. The failure is silent and it is in
 * the permissive direction, which is why this refuses rather than warns.
 *
 * ⚠️ **It is reachable, not theoretical.** The field is `.optional()` on both
 * surfaces with no `.min(1)`, and `getInitialValues` materializes an optional
 * array as `[]` — so any line seeded from the schema carries an empty one.
 * Measured: a `getInitialValues(InvoiceDocLineItem)` fixture made a
 * substitution "explain" the removal of a row sharing no path segment with it.
 * The wire guard in `api-cloudrun/src/services/fulfillmentEdits.ts` happens to
 * reject an entry with an empty path on submission (it resolves to no order
 * item), but the audits and projections read STORED rows and had no such
 * backstop.
 *
 * ⭐ Refusing here rather than in the schema is deliberate: `.min(1)` would make
 * a form seed fail to parse, and the defect is not that `[]` can be written —
 * it is that `[]` must not LICENSE anything.
 *
 * @param rows - The rows to scan
 * @returns One anchor per (subtree root, X), with a non-empty path on both sides
 */
export function collectSubstitutionAnchors(
  rows: readonly MaybeSubstitution[],
): SubstitutionAnchor[] {
  const anchors: SubstitutionAnchor[] = [];
  /** Every (row path, X path) an entry names — to tell a subtree root from a component. */
  const named = new Set<string>();
  for (const row of rows) {
    for (const entry of row.substituted_for ?? []) named.add(joinKey(row.path) + "\x1e" + joinKey(entry.path));
  }
  for (const row of rows) {
    if (row.path.length === 0) continue;
    for (const entry of row.substituted_for ?? []) {
      if (entry.path.length === 0) continue;
      let underRoot = false;
      for (let depth = row.path.length - 1; depth > 0 && !underRoot; depth--) {
        underRoot = named.has(joinKey(row.path.slice(0, depth)) + "\x1e" + joinKey(entry.path));
      }
      if (underRoot) continue;
      anchors.push({ path: row.path, substitutedFor: entry.path, quantity: entry.quantity });
    }
  }
  return anchors;
}

/**
 * **The rows each substitute KIT root binds** — one rule for both sides
 * (api-cloudrun#1475, #1597). A root is a row whose `substituted_for` anchors a
 * substitution ({@link collectSubstitutionAnchors}); it binds the line rows
 * strictly below it. A substituted kit's component carries a share of its
 * root's entries, which a credit row cannot carry without the root above it, so
 * a credit copies the root WITH what it binds and never a component alone.
 *
 * Side-neutral: the caller passes its own LINE rows (what counts as a line
 * differs per side) and reads `substituted_for` through `entriesOf` (a payable
 * row may lack the key).
 *
 * @param lines - The document's line rows, dividers already removed
 * @param entriesOf - A row's `substituted_for` entries
 * @returns Each root's key (`path.join("/")`) to the rows it binds, in `lines`
 *   order; a root that binds nothing maps to `[]`. A row that is no root is absent.
 */
export function substituteKitRoots<R extends { readonly path: readonly string[] }>(
  lines: readonly R[],
  entriesOf: (row: R) => readonly MaybeSubstitutedForEntry[] | undefined,
): Map<string, R[]> {
  const withEntries: MaybeSubstitution[] = [];
  for (const r of lines) {
    const entries = entriesOf(r) ?? [];
    if (entries.length > 0) withEntries.push({ path: r.path, substituted_for: entries });
  }
  const roots = new Set(collectSubstitutionAnchors(withEntries).map((a) => a.path.join("/")));
  const bound = new Map<string, R[]>();
  for (const r of withEntries) {
    const key = r.path.join("/");
    if (roots.has(key)) bound.set(key, lines.filter((x) => isStrictlyBelow(x.path, r.path)));
  }
  return bound;
}

/** Element-wise join for set keys; `\x1f` never occurs in a uid. */
function joinKey(path: readonly string[]): string {
  return path.join("\x1f");
}

/**
 * How many of a row's own units stand in for a substitution rather than for
 * the order line at its own path — Σ of its `substituted_for` quantities whose
 * X is one of `liveX` (the D2 invariant: the rest is the order's quantity at
 * the row's path).
 *
 * A spent entry (its X not in `liveX`) stands in for nothing, so its units
 * count at the row's own path again. A row with no `substituted_for` returns 0.
 *
 * @param row - The downstream row
 * @param liveX - Keys (`path.join("/")`) of the X paths whose anchors are live
 * @returns Units of the row that stand in for a live substitution
 */
export function standInUnits(row: MaybeSubstitution, liveX: ReadonlySet<string>): number {
  let units = 0;
  for (const entry of row.substituted_for ?? []) {
    if (entry.path.length > 0 && liveX.has(entry.path.join("/"))) units += entry.quantity;
  }
  return units;
}

/**
 * The `substituted_for` entries that units `(from, to]` of a row carry, when the
 * row's stand-in units are its FIRST units, entry by entry in stored order — the
 * order the billing fold reads them in (`billedByPath`, `collectSubstitutionAnchors`).
 *
 * A credit that copies a bill row (one-document-model 6d, ruling 23) takes the
 * slice of the units it credits, so its own fold subtracts from each X exactly
 * the stand-in units it takes back. An entry the slice does not reach is
 * dropped, because a stored entry's quantity is positive; past the last entry
 * the units are the row's own and carry none.
 *
 * Pass only the LIVE entries: a spent entry stands in for nothing, so the fold
 * gives the live ones the first units.
 *
 * ⚠️ Not `splitOutOfServiceEntries`' rule. That list must sum to the row's
 * quantity and keeps a 0 share; this one sums to at most the row's quantity and
 * never stores a 0.
 *
 * @throws {RangeError} when `from` or `to` is not an integer, or `to < from`
 */
export function sliceSubstitutedFor<E extends { quantity: number }>(
  entries: readonly E[],
  from: number,
  to: number,
): E[] {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from) {
    throw new RangeError(`sliceSubstitutedFor: (${from}, ${to}] is not a unit range`);
  }
  const out: E[] = [];
  let start = 0;
  for (const entry of entries) {
    const end = start + entry.quantity;
    const quantity = Math.min(end, to) - Math.max(start, from);
    if (quantity > 0) out.push({ ...entry, quantity });
    start = end;
  }
  return out;
}

/**
 * Is the ABSENCE of the row at `orderPath` explained by one of these anchors?
 *
 * Answers for X itself (`substitutedFor` equals the path) and for every one of
 * X's components (`substitutedFor` is a proper prefix). That second case is the
 * one that matters: substituting a kit removes a whole subtree, and only the
 * parent is named by any stored field.
 *
 * @param orderPath - The order line's path
 * @param anchors - The downstream document's substitution anchors
 * @returns Whether some anchor explains the row's absence
 */
export function isRemovedBySubstitution(
  orderPath: readonly string[],
  anchors: readonly SubstitutionAnchor[],
): boolean {
  return anchors.some((a) => isAtOrBelow(orderPath, a.substitutedFor));
}

/**
 * Is the PRESENCE of the row at `path` explained as part of a substituted
 * subtree — i.e. is it a component of some Y?
 *
 * ⚠️ **Strictly below, so Y itself is NOT in its own subtree.** Y is validated
 * by the substitution branch (in-place path, live `Product.alternates[]`
 * membership); admitting it here as well would let a row license itself.
 *
 * @param path - The row's path in the downstream document
 * @param anchors - The downstream document's substitution anchors
 * @returns Whether the row is a component of some substitution
 */
export function isInSubstitutedSubtree(
  path: readonly string[],
  anchors: readonly SubstitutionAnchor[],
): boolean {
  return anchors.some((a) => isStrictlyBelow(path, a.path));
}

/**
 * Is the row at `path` part of a substitution's own subtree — Y ITSELF, or one
 * of Y's components?
 *
 * 🔴 **The INCLUSIVE twin of {@link isInSubstitutedSubtree}, and the difference
 * is not a detail.** The strict form exists so a submitted row cannot license
 * itself: `api-cloudrun`'s counterpart guard validates Y on its own merits
 * (in-place path, live `Product.alternates[]` membership) and must not let Y
 * wave itself through as "part of a substituted subtree". A downstream
 * PROJECTION is asking the opposite question — *which rows do I keep?* — and
 * the answer there is Y and its components together, because dropping Y is
 * precisely the bug.
 *
 * ⚠️ Reach for this only where the anchor set has already been VALIDATED. On a
 * wire boundary, use {@link isInSubstitutedSubtree} and check Y separately.
 *
 * @param path - The row's path in the downstream document
 * @param anchors - The downstream document's substitution anchors
 * @returns Whether the row is a substitution's own row or one of its components
 */
export function isSubstitutionRow(
  path: readonly string[],
  anchors: readonly SubstitutionAnchor[],
): boolean {
  return anchors.some((a) => isAtOrBelow(path, a.path));
}

/**
 * The anchor whose subtree `path` falls in, or `undefined`.
 *
 * The caller needs the anchor itself and not merely a boolean, because deriving
 * a component's unauthorable fields means reading the REPLACEMENT product —
 * which is addressed by the anchor's own `path.at(-1)`.
 *
 * @param path - The row's path in the downstream document
 * @param anchors - The downstream document's substitution anchors
 * @returns The nearest enclosing anchor, or `undefined`
 */
export function findSubtreeAnchor(
  path: readonly string[],
  anchors: readonly SubstitutionAnchor[],
): SubstitutionAnchor | undefined {
  // Deepest-first: nested kits mean a row can sit under two anchors, and the
  // one that owns it is the nearer. Sorting by length is enough — an ancestor
  // of a path is strictly shorter than it.
  let best: SubstitutionAnchor | undefined;
  for (const a of anchors) {
    if (!isStrictlyBelow(path, a.path)) continue;
    if (best === undefined || a.path.length > best.path.length) best = a;
  }
  return best;
}

/** An order row, reduced to what {@link substitutionCredit} reads. */
export interface CreditableRow {
  readonly type: string;
  readonly path?: readonly string[] | undefined;
  readonly quantity?: number | undefined;
}

/**
 * Units of each order line that substitutes stand in for: what substitutes name
 * it directly, plus its kit parent's credit scaled by the ORDER's own component
 * ratio (`credit × component quantity ÷ kit quantity`, rounded half-up once per
 * level — never the catalog, D1/D2).
 *
 * The one walk the billing fold (`billedByPath`), `computeDocumentDiffs`'s D2 quantity check and
 * the invoice sync (`syncOrderToInvoiceSelective`) read. A path under a credited kit is present even at 0.
 *
 * A path named directly that the order does not carry (a dangling anchor) keeps
 * its direct credit; the walk only reaches paths the order has.
 *
 * @param orderItems - The order's items, dividers included (skipped)
 * @param direct - Order path key → units substitutes name it for directly
 */
export function substitutionCredit(
  orderItems: readonly CreditableRow[],
  direct: ReadonlyMap<string, number>,
): Map<string, number> {
  // Paths are depth-first contiguous, so a parent's credit is final before its children.
  const credit = new Map<string, number>();
  const quantityAt = new Map<string, number>();
  for (const item of orderItems) {
    if (!isLineItemType(item.type)) continue;
    const path = item.path ?? [];
    const k = path.join("/");
    const quantity = item.quantity ?? 0;
    quantityAt.set(k, quantity);
    const parent = path.slice(0, -1).join("/");
    const parentCredit = credit.get(parent) ?? 0;
    const parentQuantity = quantityAt.get(parent) ?? 0;
    const inherited = parentCredit > 0 && parentQuantity > 0
      ? Math.floor((2 * parentCredit * quantity + parentQuantity) / (2 * parentQuantity))
      : 0;
    const own = (direct.get(k) ?? 0) + inherited;
    if (own === 0 && !(parentCredit > 0)) continue;
    credit.set(k, own);
  }
  for (const [k, units] of direct) {
    if (!quantityAt.has(k)) credit.set(k, units);
  }
  return credit;
}

/**
 * The LIVE anchors: those whose X the order still carries. An anchor whose X
 * the order no longer has is spent (owner, 2026-09-16) and offsets nothing.
 *
 * @param orderItems - The order's rows (dividers included; only `path` is read)
 * @param anchors - The downstream document's substitution anchors
 */
export function liveSubstitutionAnchors(
  orderItems: readonly Pick<CreditableRow, "path">[],
  anchors: readonly SubstitutionAnchor[],
): SubstitutionAnchor[] {
  const orderKeys = new Set(orderItems.map((it) => (it.path ?? []).join("/")));
  return anchors.filter((a) => orderKeys.has(a.substitutedFor.join("/")));
}

/**
 * Units substitutes name each X for directly, keyed by X's path — the `direct`
 * input of {@link substitutionCredit}. Anchors sharing one X sum.
 *
 * @param anchors - Usually {@link liveSubstitutionAnchors}' result
 */
export function directSubstitutionCredit(anchors: readonly SubstitutionAnchor[]): Map<string, number> {
  const direct = new Map<string, number>();
  for (const a of anchors) {
    const x = a.substitutedFor.join("/");
    direct.set(x, (direct.get(x) ?? 0) + a.quantity);
  }
  return direct;
}


/** @see {@link substitutionResync} */
export interface SubstitutionResync {
  /** The `entry` anchors live against the PREVIOUS order (it carries their X). */
  readonly anchorsPrev: readonly SubstitutionAnchor[];
  /** {@link anchorsPrev}, each X re-pointed to the NEXT order, kept only where it still carries X. */
  readonly anchorsNext: readonly SubstitutionAnchor[];
  /**
   * A stored row's ORDER-EQUIVALENT quantity — its quantity with the previous
   * order's D2 offset removed: `quantity − standing-in units + credit`.
   *
   * @param path - The row's path, in the ORDER's path space
   * @param row - The stored row
   */
  orderEquivalent(path: readonly string[], row: MaybeSubstitution): number;
  /**
   * Re-apply the D2 offset under the NEXT order to a row's order-equivalent
   * quantity: `− credit + Σ live entries`. Entries are re-pointed at X's next
   * path; one whose X the next order lacks is dropped WITH its units (owner,
   * 2026-09-16); one already spent against the previous order is dropped and its
   * units stay (they were never removed).
   *
   * @param path - The row's path on the next order, in the ORDER's path space
   * @param entries - The row's stored `substituted_for`
   * @param orderEquivalent - The row's order-equivalent quantity after any merge
   * @returns `substituted` is true when an entry or a credit touched the row —
   *   the rows a caller drops once `quantity` reaches 0
   */
  reoffset(
    path: readonly string[],
    entries: readonly MaybeSubstitutedForEntry[] | undefined,
    orderEquivalent: number,
  ): { quantity: number; substituted_for: MaybeSubstitutedForEntry[] | undefined; substituted: boolean };
}

/**
 * The D2 offset of a downstream document's `substituted_for` entries across one
 * order edit — the half an order → downstream sync needs (manager#414).
 *
 * A sync compares and merges ORDER-EQUIVALENT quantities, then re-offsets what it
 * emits, so a merged Y and a partially substituted X follow order quantity edits
 * instead of reading as an override. One implementation for the invoice sync
 * (`syncOrderToInvoiceSelective`) and api-cloudrun's fulfillment sync, which
 * must answer identically.
 *
 * @param rows - The downstream rows, paths in the ORDER's path space
 * @param prevOrderItems - The order before the edit
 * @param nextOrderItems - The order after it (the same array for a one-order read)
 * @param toPath - Where a previous-order line path sits on the next order, if it moved
 */
export function substitutionResync(
  rows: readonly MaybeSubstitution[],
  prevOrderItems: readonly CreditableRow[],
  nextOrderItems: readonly CreditableRow[],
  toPath: (path: readonly string[]) => readonly string[] | undefined = () => undefined,
): SubstitutionResync {
  const nextKeys = new Set(nextOrderItems.map((it) => (it.path ?? []).join("/")));
  const xNext = (x: readonly string[]): readonly string[] => toPath(x) ?? x;

  const anchorsPrev = liveSubstitutionAnchors(
    prevOrderItems,
    collectSubstitutionAnchors(rows.map((r) => ({ path: r.path, substituted_for: r.substituted_for }))),
  );
  const anchorsNext = liveSubstitutionAnchors(
    nextOrderItems,
    anchorsPrev.map((a) => ({ ...a, substitutedFor: [...xNext(a.substitutedFor)] })),
  );

  const offsets = (anchors: readonly SubstitutionAnchor[], orderItems: readonly CreditableRow[]) => {
    const direct = directSubstitutionCredit(anchors);
    return { credit: substitutionCredit(orderItems, direct), liveX: new Set(direct.keys()) };
  };
  const prev = offsets(anchorsPrev, prevOrderItems);
  const next = offsets(anchorsNext, nextOrderItems);

  return {
    anchorsPrev,
    anchorsNext,
    orderEquivalent: (path, row) =>
      (row.quantity ?? 0) - standInUnits(row, prev.liveX) + (prev.credit.get(path.join("/")) ?? 0),
    reoffset: (path, entries, orderEquivalent) => {
      const credit = next.credit.get(path.join("/")) ?? 0;
      let quantity = orderEquivalent - credit;
      const kept: MaybeSubstitutedForEntry[] = [];
      for (const entry of entries ?? []) {
        if (!prev.liveX.has(entry.path.join("/"))) continue;
        const now = xNext(entry.path);
        if (!nextKeys.has(now.join("/"))) continue;
        kept.push({ ...entry, path: [...now] });
        quantity += entry.quantity;
      }
      return {
        quantity,
        substituted_for: kept.length > 0 ? kept : undefined,
        substituted: credit > 0 || (entries?.length ?? 0) > 0,
      };
    },
  };
}

/** One `exchanged_for` entry, as an exchange line carries it. */
export interface ExchangeEntry {
  readonly path: readonly string[];
  readonly quantity: number;
  readonly reason: OOSReasonType;
}

/** A row as the exchange readers see it: its path and its `exchanged_for` entries. */
export interface ExchangeRow {
  readonly path: readonly string[];
  readonly exchanged_for?: readonly ExchangeEntry[];
}

/** The join key of a path — `\u0000` cannot occur in a uid. */
function pathKey(p: readonly string[]): string {
  return p.join("\u0000");
}

/**
 * The paths a document carries, keyed by {@link pathKey}. The ONE answer to
 * "does this path still exist here", shared by {@link repointExchangedFor} and
 * {@link unresolvedExchangedFor} so the two cannot disagree about a pointer.
 */
function presentPaths(rows: ReadonlyArray<{ readonly path: readonly string[] }>): Set<string> {
  return new Set(rows.filter((r) => r.path.length > 0).map((r) => pathKey(r.path)));
}

/** One `exchanged_for` entry naming a row its own document does not carry. */
export interface UnresolvedExchangeEntry {
  /** The exchange line — the row carrying the entry. */
  path: string[];
  entry: ExchangeEntry;
}

/**
 * The `exchanged_for` entries of ONE document that name a row that document does
 * not carry (manager#537).
 *
 * `checkExchangedFor` deliberately does not require the named row to exist
 * (api-cloudrun#1114): sales may remove the damaged line from the order while
 * the unit is still out, the picker may substitute it away. That is a
 * difference to SURFACE, and this is the surfacing half — a self-consistency
 * check over one document's rows, not a comparison of two documents, so it is
 * not part of `computeDocumentDiffs`.
 *
 * @param rows - One document's items
 * @returns Every dangling entry, in document order
 */
export function unresolvedExchangedFor(
  rows: ReadonlyArray<ExchangeRow>,
): UnresolvedExchangeEntry[] {
  const present = presentPaths(rows);
  const out: UnresolvedExchangeEntry[] = [];
  for (const row of rows) {
    for (const entry of row.exchanged_for ?? []) {
      if (!present.has(pathKey(entry.path))) out.push({ path: [...row.path], entry });
    }
  }
  return out;
}

/**
 * A path correspondence across one rebuild — the `toPath` half of
 * `RebuildPathMap` (`@cfs/core/utils/item-pairing`), which is all this needs.
 */
export interface PathForwardMap {
  toPath(fromPath: readonly string[] | undefined): readonly string[] | undefined;
}

/**
 * Re-point an exchange row's `exchanged_for` entries at the rows a document
 * carries NOW (api-cloudrun#1114).
 *
 * `exchanged_for` names the damaged row X by PATH, and a path is only as stable as
 * the dividers above it — exactly the defect `substituted_for` had until
 * api-cloudrun#897 (see the module docstring). So a rebuild that can move X
 * carries each entry forward: if the entry does not name a row of `rows` and a
 * `maps` entry takes it to a path that does, it is re-pointed there. That is
 * IDENTITY, not a decision — the same row, at its new position.
 *
 * 🔴 **Everything else is kept VERBATIM, and that is the rule, not a gap.** An
 * entry naming a row the document no longer carries is a DIFFERENCE between the
 * order and its projections — sales removed the damaged line, the picker
 * substituted it away — and a difference is surfaced for an operator to
 * realign, never resolved by a write. This deliberately does NOT follow X onto a
 * substitution stand-in: which physical unit broke is the operator's fact, not
 * something to infer from which row replaced which.
 *
 * Two entries landing on one row with one reason are MERGED by summing their
 * quantities, because `ExchangedForList` is unique by (path, reason). The
 * reason is carried verbatim: it is why the units come back, not where.
 *
 * @param entries - The row's `exchanged_for`, as stored or as sent
 * @param rows - The document's rows as they stand after the rebuild
 * @param maps - Path correspondences to try, in order
 * @returns The entries, re-pointed where a map carries them onto a row
 */
export function repointExchangedFor(
  entries: readonly ExchangeEntry[],
  rows: ReadonlyArray<{ readonly path: readonly string[] }>,
  maps: readonly PathForwardMap[] = [],
): Array<{ path: string[]; quantity: number; reason: OOSReasonType }> {
  const key = pathKey;
  const present = presentPaths(rows);

  const merged = new Map<string, { path: string[]; quantity: number; reason: OOSReasonType }>();
  for (const entry of entries) {
    let path: readonly string[] = entry.path;
    if (!present.has(key(path))) {
      for (const m of maps) {
        const to = m.toPath(path);
        if (to !== undefined && present.has(key(to))) {
          path = to;
          break;
        }
      }
    }
    const k = exchangedForKey({ path, reason: entry.reason });
    const hit = merged.get(k);
    if (hit) hit.quantity += entry.quantity;
    else merged.set(k, { path: [...path], quantity: entry.quantity, reason: entry.reason });
  }
  return [...merged.values()];
}

/** One row a write over-claims: the exchanges now take back more than it holds. */
export interface OverclaimedRow {
  /** The row every entry names. */
  path: string[];
  /** The row's own quantity. */
  quantity: number;
  /** Σ `exchanged_for[].quantity` naming it, over every row of the document, after the write. */
  claimed: number;
}

/**
 * The rows THIS write pushes past their quantity by what exchanges take back from
 * them (api-cloudrun#1116, owner 2026-09-26: the cap is checked at AUTHORING).
 *
 * 🔴 **Deliberately NOT a stored refinement.** A warehouse-staged exchange lives on
 * the fulfillment alone, so a sales edit that lowers X on the order would make
 * the merged fulfillment over-claim and fail its write — refused because of a
 * document the sender never saw, the trap api-cloudrun#1114 ruled out for
 * existence. So a row is reported only when its claimed total GREW in this
 * write and now exceeds its quantity; a row the write merely shrank is a
 * difference to surface, not refuse, and the checkout rider's `min(…, out)`
 * still bounds what physically moves.
 *
 * A row the document does not carry is skipped: that entry dangles, which
 * `checkExchangedFor` already allows.
 *
 * Pure, shared by the API's writers and the manager's pre-submit check.
 *
 * @param prev - The document's rows before the write (`[]` for a new document)
 * @param next - The document's rows as they will be stored
 */
/**
 * Σ `exchanged_for[].quantity` claimed against each row path, over every row of
 * ONE document — the claims {@link overclaimedExchanges} compares, exposed so
 * the manager's exchange offer reads the same sum (it kept `claimedOn`). Keyed
 * by an internal path key; read one path with {@link exchangeClaimedOn}.
 */
export function exchangeClaimsByPath(rows: ReadonlyArray<Omit<ExchangeRow, "path">>): Map<string, number> {
  const out = new Map<string, number>();
  for (const row of rows) {
    for (const e of row.exchanged_for ?? []) out.set(pathKey(e.path), (out.get(pathKey(e.path)) ?? 0) + e.quantity);
  }
  return out;
}

/** Σ `exchanged_for[].quantity` claimed against `path` across the document's rows. */
export function exchangeClaimedOn(rows: ReadonlyArray<Omit<ExchangeRow, "path">>, path: readonly string[]): number {
  return exchangeClaimsByPath(rows).get(pathKey(path)) ?? 0;
}

export function overclaimedExchanges(
  prev: ReadonlyArray<ExchangeRow>,
  next: ReadonlyArray<ExchangeRow & { readonly quantity?: number | null }>,
): OverclaimedRow[] {
  const key = pathKey;
  const before = exchangeClaimsByPath(prev);
  const after = exchangeClaimsByPath(next);
  const result: OverclaimedRow[] = [];
  for (const row of next) {
    const k = key(row.path);
    const claimed = after.get(k);
    if (claimed === undefined || row.quantity == null) continue;
    if (claimed > row.quantity && claimed > (before.get(k) ?? 0)) {
      result.push({ path: [...row.path], quantity: row.quantity, claimed });
    }
  }
  return result;
}

/** Where an exchange of a line's out units would be staged, or why none can be. */
export type ExchangeEligibility =
  | { ok: true; /** The ORIGINAL leg the exchange is staged against. */ uid_pair: string; /** Units out now. */ out: number }
  | { ok: false; message: string };

/**
 * Whether a line's booking can be EXCHANGED — a unit on set swapped for another
 * — and against which leg: the api's staging refusals, which the manager's
 * exchange offer did not all check (gap G11 (f)).
 *
 * - Only a line that comes BACK (`ownsKey(type, "held")`): a sale's out units
 *   are the customer's, so there is nothing to take back.
 * - Only units that are out.
 * - Staged against the ORIGINAL leg: an exchange leg's own parent (flat
 *   chaining, api-cloudrun#1116).
 * - Only a leg with a return trip (`collection !== null`): the replaced units
 *   come back on it (api-cloudrun#1154).
 */
export function exchangeEligibility(args: {
  booking: { type: string; breakdown: { held: number } };
  /** The leg the line sits on. */
  leg: { uid: string; exchange: { uid_pair: string } | null };
  /** Every pair on the document, to resolve an exchange leg's parent. */
  pairs: ReadonlyArray<{ uid: string; exchange: { uid_pair: string } | null; collection: unknown | null }>;
}): ExchangeEligibility {
  const { booking, leg, pairs } = args;
  if (!ownsKey(booking.type, "held")) {
    return { ok: false, message: `A ${booking.type} line's units are the customer's once out, so there is nothing to exchange.` };
  }
  if (booking.breakdown.held <= 0) return { ok: false, message: "No units are out on this line to exchange." };
  const root = leg.exchange === null ? leg.uid : leg.exchange.uid_pair;
  const parent = pairs.find((p) => p.uid === root);
  if (!parent || parent.exchange !== null) {
    return { ok: false, message: `The leg an exchange is staged against (${root}) is not an original leg of this document.` };
  }
  if (parent.collection === null) {
    return { ok: false, message: "This leg collects nothing — only a leg with a return trip can stage an exchange." };
  }
  return { ok: true, uid_pair: root, out: booking.breakdown.held };
}
