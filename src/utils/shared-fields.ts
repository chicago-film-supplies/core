/**
 * Which fields does a downstream document SHARE with its order, and how does each
 * one propagate?
 *
 * The order → invoice / fulfillment sync is moving to one per-field rule
 * (api-cloudrun#890, api-cloudrun#989):
 *
 * ```
 * downstream' = isEqual(downstream, prevOrder) ? nextOrder : downstream
 * ```
 *
 * followed by re-running the derivations on the downstream document. Applying that
 * rule needs to know, for every field, which of four structural cases it is in.
 * This module answers that from the two Zod schemas, so there is no hand-maintained
 * field list to drift (see the plan's "Is a hand-maintained field list a
 * mistake?").
 *
 * | kind | what it is | how the merge treats it |
 * |---|---|---|
 * | `propagated` | a value both documents carry with the same meaning | the three-way rule |
 * | `derived` | written by a derivation (`priceDocument`, `canonicalChargeWindows`, the `_fs` mirrors) | skipped, then recomputed |
 * | `homonym` | same key, different meaning (`status`, `xero_id`, …) | skipped |
 * | `atom` | a snapshot of another document (an object carrying its own `uid`) | the three-way rule, on the WHOLE object |
 *
 * Plus two structural containers the merge descends rather than compares:
 *
 * - **rows** — an array whose element carries a `uid` (`items[]`, `destinations[]`).
 *   Rows are matched by identity first. `uid` and `path` inside a row are its
 *   IDENTITY, not values, so they are not reported.
 * - **value objects** — an object with no `uid` (`dates`, `price`, `discount`).
 *   Recursed into, leaf by leaf.
 *
 * A key present on only one schema is not reported at all. "Not in the order
 * schema" IS the definition of downstream-only.
 *
 * ## Where the kinds come from
 *
 * Every kind but `atom` and the containers is DECLARED on the schema field:
 * `.meta({ propagate: true })` for an ordinary shared value,
 * `.meta({ derived: true })` for one a derivation writes, and
 * `.meta({ propagate: false })` for a homonym. `atom` and the containers are read
 * from the shape. **A tag on EITHER schema counts**, so one tag on the order's
 * declaration covers every downstream grain that spreads it — which is why the
 * whole corpus needs ~25 tags rather than one per pair.
 *
 * ## It fails closed, in two ways
 *
 * - A node type the walker does not recognise is reported in `unhandled` rather
 *   than guessed at.
 * - A shared VALUE with no `propagate` declaration is reported in `undeclared`
 *   rather than assumed to propagate.
 *
 * Callers assert both are empty and throw otherwise.
 *
 * ⭐ **`propagate` used to DEFAULT to true, and inverting it is core#116.** An
 * untagged new homonym read `propagated`, so the merge copied the order's value
 * over the downstream document's — silently, on a billing document. The old guard
 * was the output snapshot in `tests/shared-fields.test.ts` alone, and two things
 * were wrong with resting on it: the cheapest way to green a red snapshot is to
 * paste the line the diff hands you, already carrying the wrong kind; and meta
 * keys are untyped (there is no `z.GlobalMeta` augmentation in this package), so
 * `propgate: false` was a silent no-op that classified `propagated` — the exact
 * defect, from one keystroke. Both now land in `undeclared`.
 *
 * ⚠️ **The snapshot is still needed and still the arm that catches more.** An
 * untagged key is now a throw, but a key whose declared kind CHANGED is declared
 * either way, so only the snapshot moves. Do not delete it as redundant.
 *
 * @module
 */
import type { z } from "zod";
import {
  FulfillmentSchema,
  hasCollectionLine,
  OrderSchema,
  PurchaseReceiptSchema,
  PurchaseSchema,
  timestampInstant,
} from "../schemas/mod.ts";
import { readMetaThroughWrappers } from "../schemas/zod-walk.ts";

/** How one shared field propagates — see the module docs. */
export type SharedFieldKind = "propagated" | "derived" | "homonym" | "atom";

/** One shared field. */
export interface SharedField {
  /** Dotted path with `[]` crossing a row array: `items[].price.discount.rate`. */
  path: string;
  kind: SharedFieldKind;
  /**
   * Set on a field declared `.meta({ shared: "value" })`: an array or object
   * merged as ONE value. Lists the keys inside it that a derivation writes
   * (`.meta({ derived: true })` one level down), which the merge ignores when it
   * compares. A shared value whose element declares a `derived` key is the case.
   */
  derived_keys?: readonly string[];
  /**
   * Set on an `atom`: the keys BOTH schemas declare on the snapshot, sorted. A
   * key only one side can hold is not a difference — the order's organization
   * carries `crms_id` and `tax_exempt`, the fulfillment's carries `uid` and
   * `path` alone, and comparing the two whole read every fulfillment as
   * overridden. The merge does not need it (its callers project to the
   * downstream shape first); a comparator over raw documents does.
   */
  keys?: readonly string[];
  /**
   * Set on a field declared `.meta({ shared_group: "<name>" })`: the field is
   * one MEMBER of a group of sibling leaves the merge decides as ONE unit —
   * every member follows the source, or (when the downstream overrode any of
   * them) every member is kept. The payable flat line's `{quantity,
   * amount_cents}` is the case: its amount is a stated TOTAL with no rate to
   * re-derive from, so a quantity that followed beside an amount that stayed
   * would change the implied unit price silently (one-document-model Phase 3).
   *
   * A member may be a whole value (`shared: "value"`), compared as one value:
   * a payable replacement line's `out_of_service` list sits in `stated_total`
   * too, because its shares sum to the line's quantity and must move with it
   * (W4R, 2026-11-10).
   */
  group?: string;
}

/** Result of {@link classifySharedFields}. */
export interface SharedFieldClassification {
  /** Every shared field, in schema declaration order (source schema's order). */
  fields: SharedField[];
  /**
   * Row arrays, which the merge matches by identity and then descends into.
   * Reported so a caller can assert it knows how to match each one.
   */
  rows: string[];
  /** Nodes the walker refused to interpret. MUST be empty for the rest to be sound. */
  unhandled: Array<{ path: string; type: string }>;
  /**
   * Shared VALUES carrying no `propagate` declaration. MUST be empty: an
   * undeclared key is a decision nobody has made, and the merge would make it by
   * copying the source's value over the downstream document's. See the module docs.
   */
  undeclared: string[];
}

/** The meta key that marks a field as written by a derivation. */
export const DERIVED_META_KEY = "derived";
/**
 * The meta key that declares how a shared field propagates — `true` for an
 * ordinary shared value, `false` for a homonym.
 *
 * 🔴 **There is no third state.** An absent tag is neither, so the field is
 * reported in `undeclared` and {@link schemaPairFields} throws, for all five schema
 * pairs (order → invoice, order → fulfillment, purchase → bill, purchase →
 * receipt, file → linked copy).
 */
export const PROPAGATE_META_KEY = "propagate";
/**
 * The meta key that marks a value merged whole: `.meta({ shared: "value" })`.
 *
 * For a uid-less object array, which is neither a row array (no identity to match
 * rows by) nor an array of scalars. `charge_windows` is the case: its windows have
 * no identity apart from their position, so the array is taken or kept as a unit.
 */
export const SHARED_META_KEY = "shared";
/**
 * The meta key that puts a shared scalar — or a `shared: "value"` field — in a
 * merge GROUP: `.meta({ propagate: true, shared_group: "stated_total" })`. Every
 * member of a group sits in the same row; see {@link SharedField.group}.
 */
export const SHARED_GROUP_META_KEY = "shared_group";

/** Keys that identify a row rather than describing it. */
const ROW_IDENTITY_KEYS: ReadonlySet<string> = new Set(["uid", "path"]);

interface Def {
  type: string;
  innerType?: z.ZodType;
  element?: z.ZodType;
  shape?: Record<string, z.ZodType>;
  options?: z.ZodType[];
  in?: z.ZodType;
}
const defOf = (node: z.ZodType): Def => (node as { _zod: { def: Def } })._zod.def;

/** Wrappers that do not change a node's shape. Matches `zod-walk.ts`. */
const WRAPPERS: ReadonlySet<string> = new Set([
  "optional",
  "default",
  "nullable",
  "prefault",
  "catch",
  "readonly",
  "nonoptional",
]);

/** Scalar node types — compared as values. */
const SCALARS: ReadonlySet<string> = new Set([
  "string",
  "number",
  "int",
  "boolean",
  "enum",
  "literal",
  "template_literal",
  "custom",
  "unknown",
  "any",
  "null",
  "date",
  "bigint",
]);

/**
 * What a node IS once wrappers are stripped. A union of objects merges its
 * members' shapes (a key present on any member counts), because the items array
 * is a union over line and divider types and the merge works per key.
 *
 * A `pipe` is a scalar here: every pipe in core is a transform over a string
 * (`chicagoInstant()` and friends), and its input side is what is stored.
 */
type Resolved =
  | { kind: "scalar" }
  | { kind: "object"; shape: Map<string, z.ZodType[]> }
  | { kind: "array"; element: z.ZodType[] }
  | { kind: "unhandled"; type: string };

function resolve(nodes: readonly z.ZodType[]): Resolved {
  const flat: z.ZodType[] = [];
  const stack = [...nodes];
  while (stack.length) {
    const n = stack.pop()!;
    const def = defOf(n);
    if (WRAPPERS.has(def.type) && def.innerType) stack.push(def.innerType);
    else if (def.type === "union" && def.options) stack.push(...def.options);
    else flat.push(n);
  }

  const types = new Set(flat.map((n) => defOf(n).type));
  // `null` inside a union is how `nullable` is sometimes spelled; it adds no shape.
  types.delete("null");
  const members = flat.filter((n) => defOf(n).type !== "null");

  if (types.size === 0) return { kind: "scalar" };
  if ([...types].every((t) => SCALARS.has(t) || t === "pipe")) return { kind: "scalar" };
  if (types.size === 1 && types.has("object")) {
    const shape = new Map<string, z.ZodType[]>();
    for (const m of members) {
      for (const [k, v] of Object.entries(defOf(m).shape ?? {})) {
        const list = shape.get(k) ?? [];
        list.push(v);
        shape.set(k, list);
      }
    }
    return { kind: "object", shape };
  }
  if (types.size === 1 && types.has("array")) {
    return { kind: "array", element: members.map((m) => defOf(m).element!).filter(Boolean) };
  }
  return { kind: "unhandled", type: [...types].sort().join("|") };
}

/** The `derived` keys of the element (or object) inside a `shared: "value"` node. */
function derivedKeysOf(aNodes: readonly z.ZodType[], bNodes: readonly z.ZodType[]): string[] {
  const keys = new Set<string>();
  for (const nodes of [aNodes, bNodes]) {
    let r = resolve(nodes);
    if (r.kind === "array") r = resolve(r.element);
    if (r.kind !== "object") continue;
    for (const [key, children] of r.shape) {
      if (metaOf(children, DERIVED_META_KEY) === true) keys.add(key);
    }
  }
  return [...keys].sort();
}

const metaOf = (nodes: readonly z.ZodType[], key: string): unknown => {
  for (const n of nodes) {
    const v = readMetaThroughWrappers<unknown>(n, key);
    if (v !== undefined) return v;
  }
  return undefined;
};

/**
 * Classify every field `source` (the order) shares with `downstream` (an invoice
 * or a fulfillment). See the module docs for the kinds.
 *
 * Pure and deterministic, and cheap enough to call per sync, but callers should
 * compute it once per schema pair.
 */
export function classifySharedFields(
  source: z.ZodType,
  downstream: z.ZodType,
): SharedFieldClassification {
  const fields: SharedField[] = [];
  const rows: string[] = [];
  const unhandled: Array<{ path: string; type: string }> = [];
  const undeclared: string[] = [];

  const join = (base: string, key: string) => (base ? `${base}.${key}` : key);

  /** Walk two object shapes at one path. `inRow` drops the row identity keys. */
  function walkObject(
    a: Map<string, z.ZodType[]>,
    b: Map<string, z.ZodType[]>,
    base: string,
    inRow: boolean,
  ): void {
    for (const [key, aNodes] of a) {
      const bNodes = b.get(key);
      if (!bNodes) continue;
      if (inRow && ROW_IDENTITY_KEYS.has(key)) continue;
      walkField([...aNodes], [...bNodes], join(base, key));
    }
  }

  function walkField(aNodes: z.ZodType[], bNodes: z.ZodType[], path: string): void {
    const both = [...aNodes, ...bNodes];
    // A HOMONYM declared on EITHER schema wins over a `propagate: true` on the
    // other: the downstream grain is the only one that can say its value is its
    // own (the fulfillment's `uid_store` against the order's, custody ruling
    // 241). First-found would let the source's tag silently overrule it.
    const propagate = both.some((n) => readMetaThroughWrappers<unknown>(n, PROPAGATE_META_KEY) === false)
      ? false
      : metaOf(both, PROPAGATE_META_KEY);
    if (propagate === false) {
      fields.push({ path, kind: "homonym" });
      return;
    }
    // A value this walker is about to classify `propagated` or `atom` needs an
    // explicit `propagate: true`. Read from BOTH schemas, so one tag on the
    // source declaration covers every downstream grain that spreads it.
    const declared = propagate === true;
    if (metaOf(both, DERIVED_META_KEY) === true) {
      fields.push({ path, kind: "derived" });
      return;
    }
    if (metaOf(both, SHARED_META_KEY) === "value") {
      const group = metaOf(both, SHARED_GROUP_META_KEY);
      fields.push({
        path,
        kind: "propagated",
        derived_keys: derivedKeysOf(aNodes, bNodes),
        ...(typeof group === "string" ? { group } : {}),
      });
      return;
    }

    const ra = resolve(aNodes);
    const rb = resolve(bNodes);
    if (ra.kind === "unhandled" || rb.kind === "unhandled") {
      unhandled.push({ path, type: ra.kind === "unhandled" ? ra.type : (rb as { type: string }).type });
      return;
    }
    if (ra.kind === "scalar" && rb.kind === "scalar") {
      const group = metaOf(both, SHARED_GROUP_META_KEY);
      if (!declared) undeclared.push(path);
      else if (typeof group === "string") fields.push({ path, kind: "propagated", group });
      else fields.push({ path, kind: "propagated" });
      return;
    }
    if (ra.kind === "object" && rb.kind === "object") {
      // A snapshot of another document is taken whole: leaf by leaf would build
      // a chimera — another org's uid beside this org's tax axes.
      if (ra.shape.has("uid") && rb.shape.has("uid")) {
        if (!declared) undeclared.push(path);
        else fields.push({ path, kind: "atom", keys: [...ra.shape.keys()].filter((k) => rb.shape.has(k)).sort() });
        return;
      }
      walkObject(ra.shape, rb.shape, path, false);
      return;
    }
    if (ra.kind === "array" && rb.kind === "array") {
      const ea = resolve(ra.element);
      const eb = resolve(rb.element);
      if (ea.kind === "object" && eb.kind === "object" && ea.shape.has("uid") && eb.shape.has("uid")) {
        rows.push(`${path}[]`);
        walkObject(ea.shape, eb.shape, `${path}[]`, true);
        return;
      }
      if (ea.kind === "scalar" && eb.kind === "scalar") {
        // An array of scalars (`path`, a tag list) is one value.
        if (!declared) undeclared.push(path);
        else fields.push({ path, kind: "propagated" });
        return;
      }
      unhandled.push({ path: `${path}[]`, type: `array of ${ea.kind}/${eb.kind}` });
      return;
    }
    unhandled.push({ path, type: `${ra.kind} vs ${rb.kind}` });
  }

  const ra = resolve([source]);
  const rb = resolve([downstream]);
  if (ra.kind !== "object" || rb.kind !== "object") {
    unhandled.push({ path: "", type: `${ra.kind} vs ${rb.kind}` });
  } else {
    walkObject(ra.shape, rb.shape, "", false);
  }
  return { fields, rows, unhandled, undeclared };
}

/**
 * The fields of one row (or of the document itself), relative to it.
 *
 * `fieldsUnder(c, "items[]")` gives `name`, `price.rates`, … — the unit
 * {@link mergeSharedFields} merges one matched row with. `fieldsUnder(c, "")`
 * gives the document-level fields and excludes everything inside a row, because
 * rows are matched by identity before their fields are merged.
 */
export function fieldsUnder(c: SharedFieldClassification, row: string): SharedField[] {
  if (row === "") {
    return c.fields.filter((f) => !f.path.includes("[]"));
  }
  const prefix = `${row}.`;
  return c.fields
    .filter((f) => f.path.startsWith(prefix) && !f.path.slice(prefix.length).includes("[]"))
    .map((f) => ({ ...f, path: f.path.slice(prefix.length) }));
}

// ── The three-way merge ─────────────────────────────────────────────────────

/** Result of {@link mergeSharedFields}. */
export interface SharedFieldMerge<T> {
  /** The downstream value with every propagating field resolved. */
  merged: T;
  /**
   * Fields where the downstream value differed from the PREVIOUS source value, so
   * it was kept. These are the overrides the manager shows as a diff. Sorted.
   */
  overridden: string[];
}

/**
 * **The ONE comparison rule** (ruling 204 F4.5): a key-sorted deep copy with
 * `null`/`undefined`/absent collapsed to absent, so two values compare equal iff
 * they say the same thing. The three-way merge, the line-edit diff and the
 * destination-pair diff (`@cfs/core/utils/invoices` re-exports it) all read it;
 * there were three copies.
 *
 * - *Key order*: one side is often a stored document (Firestore returns map keys
 *   sorted) and the other freshly built, so a raw `JSON.stringify` can report
 *   two identical values as different.
 * - *Nullish*: on a line row absence is unrepresentable after ruling 204 (every
 *   key is stated) except the derived `price.taxes_base`, so the collapse is
 *   inert there; it stays load-bearing for the destination pair, where every
 *   field means the same thing absent as `null`, and reading one as an edit
 *   would freeze the whole pair as overridden.
 *
 * - *Timestamps*: one instant arrives in several forms — a firebase-admin
 *   `Timestamp` (own keys `_seconds`/`_nanoseconds`), a client-SDK `Timestamp`
 *   (`seconds`/`nanoseconds`), a cloned map — so `Object.keys` alone would read
 *   one instant as two values. Each reduces to its instant through
 *   `timestampInstant`, the test the `FirestoreTimestamp` schema itself uses.
 *   ⚠️ This compares INSTANTS; it does not certify the FORM. A raw map is never
 *   a legal stored value (the `cfs-datetime` skill), and finding one is the
 *   datetime audit's job and api-cloudrun#1146's, not this comparison's.
 */
export function canonicalizePayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizePayload);
  if (value === null || value === undefined) return null;
  if (typeof value !== "object") return value;
  const instant = timestampInstant(value);
  if (instant !== null) return instant;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (v === null || v === undefined) continue;
    out[key] = canonicalizePayload(v);
  }
  return out;
}

/** Do two values state the same thing? See {@link canonicalizePayload}. */
export function sameSharedValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonicalizePayload(a)) === JSON.stringify(canonicalizePayload(b));
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** `value` (an object, or an array of them) with `keys` dropped at its first level. */
function withoutKeys(value: unknown, keys: readonly string[]): unknown {
  const strip = (v: unknown) => {
    if (!isPlainObject(v)) return v;
    const out = { ...v };
    for (const k of keys) delete out[k];
    return out;
  };
  return Array.isArray(value) ? value.map(strip) : strip(value);
}

/**
 * Apply the three-way rule to every propagating field of ONE matched row or
 * document:
 *
 * ```
 * merged.F = sameSharedValue(downstream.F, prev.F) ? next.F : downstream.F
 * ```
 *
 * 🔴 **All three arguments must already be in the DOWNSTREAM document's shape.**
 * Project the order's previous and next row first (`projectOrderItemToInvoiceItem`,
 * `toInvoiceDestinationPair`). Comparing an order-shaped row against an
 * invoice-shaped one is how every paired line once read as out of sync on
 * `stock_method` alone (core#52): a key one shape carries and the other never can
 * is not an override.
 *
 * What it does NOT touch, by construction:
 * - `derived` fields — left as `downstream` has them. The caller re-runs the
 *   derivation afterwards (`priceDocument`, the day count), which is what stops an
 *   invoice's own tax context reading as an override (G2).
 * - `homonym` fields, and every key the classification does not name (the
 *   downstream document's own fields: `xero_id`, `quantity_ordered`, …).
 *
 * `atom` fields (another document's snapshot) are taken or kept WHOLE.
 *
 * ⚠️ **A null parent collapses its children into one unit.** If a value object
 * (`price.discount`) is `null` or absent on any of the three sides, its fields
 * cannot be merged one by one — there is nothing to write a `rate` into — so the
 * rule runs once on the whole object instead. An operator who removed a discount
 * the order still has keeps `null`; an order that removes one reaches an
 * unedited row.
 *
 * Pure: returns a new value, never mutates its arguments.
 */
export function mergeSharedFields<T>(
  fields: readonly SharedField[],
  prev: T,
  next: T,
  downstream: T,
): SharedFieldMerge<T> {
  const merged = copyPlain(downstream) as Record<string, unknown>;
  const overridden = new Set<string>();
  const done = new Set<string>();

  const at = (root: unknown, segs: readonly string[]): unknown => {
    let v: unknown = root;
    for (const s of segs) {
      if (!isPlainObject(v)) return undefined;
      v = v[s];
    }
    return v;
  };

  // A GROUP is decided before the per-field loop, as one unit: it follows
  // only when the downstream holds the previous source value on EVERY member.
  const groups = new Map<string, SharedField[]>();
  for (const field of fields) {
    if (field.group === undefined || field.kind !== "propagated") continue;
    const list = groups.get(field.group) ?? [];
    list.push(field);
    groups.set(field.group, list);
  }
  for (const members of groups.values()) {
    const segsOf = (f: SharedField) => f.path.split(".");
    const held = members.every((f) => sameSharedValue(at(downstream, segsOf(f)), at(prev, segsOf(f))));
    for (const f of members) {
      done.add(f.path);
      if (!held) {
        // Report only the members that actually differ — the diff names those.
        if (!sameSharedValue(at(downstream, segsOf(f)), at(prev, segsOf(f)))) overridden.add(f.path);
        continue;
      }
      const segs = segsOf(f);
      const n = at(next, segs);
      if (sameSharedValue(at(downstream, segs), n)) continue;
      const parent = segs.slice(0, -1).reduce<Record<string, unknown> | undefined>(
        (o, s) => (isPlainObject(o) ? o[s] as Record<string, unknown> : undefined),
        merged,
      );
      if (!isPlainObject(parent)) continue;
      const key = segs[segs.length - 1];
      if (n === undefined) delete parent[key];
      else parent[key] = copyPlain(n);
    }
  }

  for (const field of fields) {
    if (field.kind === "derived" || field.kind === "homonym") continue;
    const segs = field.path.split(".");

    // Collapse to the shallowest ancestor that is not an object on some side.
    let unit = segs.length;
    for (let i = 1; i < segs.length; i++) {
      const parent = segs.slice(0, i);
      if (
        !isPlainObject(at(prev, parent)) || !isPlainObject(at(next, parent)) ||
        !isPlainObject(at(downstream, parent))
      ) {
        unit = i;
        break;
      }
    }
    const unitSegs = segs.slice(0, unit);
    const unitPath = unitSegs.join(".");
    if (done.has(unitPath)) continue;
    done.add(unitPath);

    const d = at(downstream, unitSegs);
    // A whole value compares without the keys a derivation writes inside it, so
    // an invoice whose holiday recount differs is not an override.
    const same = (x: unknown, y: unknown) =>
      unit === segs.length && field.derived_keys?.length
        ? sameSharedValue(withoutKeys(x, field.derived_keys), withoutKeys(y, field.derived_keys))
        : sameSharedValue(x, y);
    if (!same(d, at(prev, unitSegs))) {
      overridden.add(unitPath);
      continue;
    }
    const n = at(next, unitSegs);
    // Already says the same thing: keep the downstream's own spelling. Writing
    // `null` over an absent key changes nothing it states and widens the stored
    // key set — which, on an invoice line, is what re-pushes it to Xero.
    if (same(d, n)) continue;
    // The parent exists on all three sides (that is what the collapse ensured),
    // so it exists on `merged`, which is a copy of `downstream`.
    const parent = unitSegs.slice(0, -1).reduce<Record<string, unknown>>(
      (o, s) => o[s] as Record<string, unknown>,
      merged,
    );
    const key = unitSegs[unitSegs.length - 1];
    if (n === undefined) delete parent[key];
    else parent[key] = copyPlain(n);
  }

  return { merged: merged as T, overridden: [...overridden].sort() };
}

// ── A merged pair's window, and its derived fields ──────────────────────────

/**
 * What a pair's window IS: the four possession boundaries and the charge windows.
 * Everything else on `dates` is derived from these.
 */
const PAIR_WINDOW_KEYS = [
  "delivery_start",
  "delivery_end",
  "collection_start",
  "collection_end",
  "charge_windows",
] as const;

/** The instants whose `_fs` Timestamp mirror a merge must carry from the right side. */
const PAIR_FS_BOUNDARIES = [
  "delivery_start",
  "delivery_end",
  "collection_start",
  "collection_end",
] as const;

type DateRecord = Record<string, unknown>;
const isDateRecord = (v: unknown): v is DateRecord => v !== null && typeof v === "object" && !Array.isArray(v);

/** Compare two `charge_windows` values by their bounds; `days` is derived. */
const sameWindowKey = (key: string, a: unknown, b: unknown): boolean =>
  key === "charge_windows"
    ? sameSharedValue(withoutKeys(a, ["days"]), withoutKeys(b, ["days"]))
    : sameSharedValue(a, b);

const sameInstantValue = (a: unknown, b: unknown): boolean =>
  typeof a === "string" && typeof b === "string" && Date.parse(a) === Date.parse(b);

/** A dates record's windows. */
function storedWindows(d: DateRecord): { start: unknown; end: unknown }[] | null {
  return Array.isArray(d.charge_windows) ? d.charge_windows as { start: unknown; end: unknown }[] : null;
}

/**
 * The follow rule, applied against the MERGED previous possession: when the
 * merge kept the downstream's windows but took a moved possession from the
 * source, a downstream whose one window equalled its own possession follows it.
 *
 * Without this an invoice or fulfillment that reset its window to possession
 * keeps the old window after the order moves possession, which no manager or
 * API edit on the downstream itself would produce (`applyDateEdit`'s rule).
 * Mutates `merged`, which the caller has already copied; the recount follows.
 */
function followPossession(merged: DateRecord, downstream: DateRecord): void {
  const kept = storedWindows(downstream);
  if (kept === null || kept.length !== 1) return;
  if (!sameWindowKey("charge_windows", storedWindows(merged), kept)) return;
  if (!sameInstantValue(kept[0].start, downstream.delivery_start)) return;
  if (!sameInstantValue(kept[0].end, downstream.collection_start)) return;
  const moved = !sameInstantValue(merged.delivery_start, downstream.delivery_start) ||
    !sameInstantValue(merged.collection_start, downstream.collection_start);
  if (!moved || typeof merged.delivery_start !== "string" || typeof merged.collection_start !== "string") return;
  merged.charge_windows = [{ start: merged.delivery_start, end: merged.collection_start }];
}

/**
 * Resolve the `dates` object to STORE for a pair whose fields have just been
 * merged, and recompute the derived fields the merge deliberately left alone.
 *
 * {@link mergeSharedFields} runs per `dates` field and skips the `derived` ones —
 * the `_fs` Timestamp mirrors and the day counts — so it leaves them as the
 * downstream document had them. That is correct when the merged window came
 * wholly from one side and internally inconsistent when it did not, which is
 * exactly what an operator editing one endpoint in the pair editor produces.
 * Four cases:
 *
 * First the follow rule: a downstream whose single window equalled its own
 * possession follows a possession the merge took from the source (see
 * `followPossession`). Then:
 *
 * - **window unchanged from the downstream's** → nothing to recompute;
 * - **window equal to the source's** → take the source's `dates` whole, whose
 *   derived fields were computed from exactly that window;
 * - **a mix** → recount through `canonicalize`, then each `_fs` from whichever
 *   side holds the same instant (`null` when neither does, for the writer to stamp);
 * - **invalid** → keep the downstream's WHOLE `dates`.
 *
 * 🔴 **A mixed window can be invalid** — the downstream moved delivery later
 * while the source moved collection earlier — and an invalid window is NEVER
 * written. The downstream keeps its own `dates` and the pair diff shows it.
 *
 * ⭐ **One implementation for the invoice and the fulfillment.** Two copies of a
 * pairing rule in one domain is precisely what api-cloudrun#593 was; the arms
 * differ only in the pair TYPE, and this is generic in it.
 *
 * @param merged - the pair's `dates` as {@link mergeSharedFields} left it
 * @param source - the new order pair's `dates`
 * @param downstream - the stored document's `dates`
 * @param holidays - Chicago `YYYY-MM-DD` days, for the day-count recompute
 * @param canonicalize - `canonicalChargeWindows` from `utils/dates`, injected so
 *   this module stays free of the date helpers' import graph. It throws on a
 *   window it cannot count.
 * @returns the `dates` to store, or `null` meaning "keep the downstream's whole"
 */
export function resolveMergedPairDates<D>(
  merged: D,
  source: D,
  downstream: D,
  holidays: readonly string[],
  canonicalize: (dates: D, holidays: readonly string[]) => D,
): D | null {
  const n = source as unknown;
  const s = downstream as unknown;
  if (!isDateRecord(merged)) return merged;
  const m: DateRecord = { ...merged };
  if (isDateRecord(s)) followPossession(m, s);

  const windowOf = (other: unknown) =>
    isDateRecord(other) && PAIR_WINDOW_KEYS.every((k) => sameWindowKey(k, m[k], other[k]));
  if (windowOf(s)) return m as D;
  if (windowOf(n)) return source;

  let dates: DateRecord;
  try {
    dates = { ...(canonicalize({ ...m } as D, holidays) as DateRecord) };
  } catch {
    return null;
  }
  for (const b of PAIR_FS_BOUNDARIES) {
    const fsKey = `${b}_fs`;
    if (!(fsKey in dates) && !(isDateRecord(s) && fsKey in s)) continue;
    const from = isDateRecord(s) && sameSharedValue(dates[b], s[b])
      ? s
      : isDateRecord(n) && sameSharedValue(dates[b], n[b])
      ? n
      : null;
    dates[fsKey] = (from ? from[fsKey] : null) ?? null;
  }
  return dates as D;
}

// ── The collection leg on a projection (api-cloudrun#1154) ──────────────────

/** A projection pair as far as {@link deriveProjectionCollection} reads it. */
export interface ProjectionCollectionPair {
  collection: unknown;
  customer_collecting: boolean;
  customer_returning: boolean | null;
  /**
   * `object`, not `Record<string, unknown>`: a hand-written interface such as
   * `OrderDocDatesType` carries no index signature, so the Record bound refused
   * the very pair types this function exists for.
   */
  dates: object & { charge_windows?: unknown };
}

/** The collection-leg date keys a pair keeps or drops together with its leg. */
const COLLECTION_DATE_KEYS = [
  "collection_start",
  "collection_start_fs",
  "collection_end",
  "collection_end_fs",
  "days_active",
] as const;

/**
 * **Settle a projection pair's collection leg after the three-way merge** — the
 * fulfillment's or invoice's answer to what the order's
 * `normalizeCollectionLegs` (`@cfs/core/utils/orders`) decides on the order.
 *
 * {@link mergeSharedFields} merges `collection` WHOLE but the flag and the dates
 * per FIELD, so on its own it can leave a projection holding a `null` leg with a
 * `true` flag (an invoice that overrode it) or a leg the order dropped over
 * lines that still need one. This runs between the merge and
 * {@link resolveMergedPairDates}:
 *
 * 1. **KEEP** — the merge nulled the leg (or the windows) but the projection's
 *    OWN items still hold a rental: a fulfillment row still out on custody at
 *    `quantity_ordered: 0`, an invoice line the order dropped. The projection
 *    keeps its stored leg, flag, collection dates and windows. The same shape as
 *    the fulfillment's custody keep, and for the same reason: the projection
 *    records what HAPPENED / what is BILLED, and a sales edit to the quote does
 *    not unmake it. No marker is written; the difference from the order shows in
 *    the diff surface (`computeDocumentDiffs`) for an operator to resolve, and
 *    the next sync after the rental leaves the projection lets the `null` through.
 * 2. **DERIVE** — a `null` leg has a `null` flag and no collection dates; a
 *    placed leg with a `null` flag takes `customer_collecting`'s value (the
 *    re-seed rule). Neither decides an operator question: both only make the
 *    pair agree with the leg the merge already chose.
 *
 * Nothing here INVENTS a leg. A projection that needs one and has none stored is
 * left as the merge produced it, and its own write validation says so.
 *
 * Pure: returns `merged` unchanged when there is nothing to settle.
 *
 * @param merged - the pair after {@link mergeSharedFields}
 * @param stored - the projection's pair as stored, `undefined` for a new pair
 * @param projectionItems - the projection's OWN items after the sync
 */
export function deriveProjectionCollection<P extends ProjectionCollectionPair>(
  merged: P,
  stored: P | undefined,
  projectionItems: ReadonlyArray<unknown>,
): P {
  let next = keepProjectionCollection(merged, stored, projectionItems);
  if (next.collection === null) {
    const dates: Record<string, unknown> = { ...next.dates };
    let datesMoved = false;
    for (const key of COLLECTION_DATE_KEYS) {
      if (key in dates && dates[key] != null) {
        dates[key] = null;
        datesMoved = true;
      }
    }
    if (next.customer_returning !== null || datesMoved) {
      next = { ...next, customer_returning: null, dates: dates as P["dates"] };
    }
  } else if (next.customer_returning === null) {
    next = { ...next, customer_returning: next.customer_collecting };
  }
  return next;
}

/**
 * {@link deriveProjectionCollection}'s KEEP alone: the leg, its dates and its
 * windows stay while the projection's own items need them. The whole rule on the
 * payable side, whose pairs carry no customer flag to derive
 * (`KEPT_SEPARATE.collection_leg_derived`).
 */
export function keepProjectionCollection<P extends Pick<ProjectionCollectionPair, "collection" | "dates"> & { customer_returning?: boolean | null }>(
  merged: P,
  stored: P | undefined,
  projectionItems: ReadonlyArray<unknown>,
): P {
  let next = merged;
  if (hasCollectionLine(projectionItems) && stored) {
    if (next.collection === null && stored.collection !== null) {
      const dates: Record<string, unknown> = { ...next.dates };
      const storedDates = stored.dates as Record<string, unknown>;
      for (const key of COLLECTION_DATE_KEYS) {
        if (key in storedDates) dates[key] = storedDates[key];
      }
      next = {
        ...next,
        collection: stored.collection,
        ...("customer_returning" in stored ? { customer_returning: stored.customer_returning } : {}),
        dates: dates as P["dates"],
      };
    }
    if (next.dates.charge_windows == null && stored.dates.charge_windows != null) {
      next = { ...next, dates: { ...next.dates, charge_windows: stored.dates.charge_windows } };
    }
  }
  return next;
}

// ── Schema pairs: one classifier, memoised per pair (api-cloudrun#1597 4b) ───

/**
 * The fields two schemas share, split by the unit the merge runs on. Read from
 * the two schemas by {@link classifySharedFields}, so there is no field list to
 * drift. Every schema pair (order → invoice, order → fulfillment, purchase →
 * bill, purchase → receipt) has this shape and is built by {@link schemaPairFields}.
 */
export interface SchemaPairFields {
  /** One `items[]` row, paths relative to the row. */
  line: readonly SharedField[];
  /** One `destinations[]` pair, paths relative to the pair. */
  pair: readonly SharedField[];
  /** The document itself: every path that crosses an array is excluded. */
  doc: readonly SharedField[];
}

const schemaPairMemo = new WeakMap<z.ZodType, WeakMap<z.ZodType, SchemaPairFields>>();

/**
 * **The ONE author of a schema pair's shared fields**, classified once per
 * process per `(source, downstream)` instance pair.
 *
 * There used to be four, and they had drifted: the purchase → bill doc fields
 * were filtered by an `items[]` / `destinations[]` prefix rather than by
 * {@link fieldsUnder}, and were re-classified on every call. The two filters
 * agree only while no other array is shared; `fieldsUnder(c, "")` is the rule,
 * because a shared array that is not a row would otherwise reach the doc-level
 * merge as a single opaque value.
 *
 * @param label the pair as it reads in an error, e.g. `"order → invoice"`.
 * @throws Error when the classification reports a node it could not interpret,
 *   or a shared value nobody declared — the merge would otherwise skip or copy
 *   it silently.
 */
export function schemaPairFields(label: string, source: z.ZodType, downstream: z.ZodType): SchemaPairFields {
  let bySource = schemaPairMemo.get(source);
  const hit = bySource?.get(downstream);
  if (hit) return hit;
  const c = classifySharedFields(source, downstream);
  if (c.unhandled.length > 0) {
    throw new Error(`${label} shared fields unclassified: ${JSON.stringify(c.unhandled)}`);
  }
  if (c.undeclared.length > 0) {
    throw new Error(
      `${label} shared fields undeclared — tag each with .meta({ propagate: true }) ` +
        `or .meta({ propagate: false }) if it is a homonym: ${c.undeclared.join(", ")}`,
    );
  }
  const fields: SchemaPairFields = {
    line: fieldsUnder(c, "items[]"),
    pair: fieldsUnder(c, "destinations[]"),
    doc: fieldsUnder(c, ""),
  };
  if (!bySource) {
    bySource = new WeakMap();
    schemaPairMemo.set(source, bySource);
  }
  bySource.set(downstream, fields);
  return fields;
}

// ── The order → fulfillment schema pair (api-cloudrun#989) ──────────────────

/**
 * The fields an order shares with its fulfillment ({@link schemaPairFields}).
 *
 * The invoice sibling is `orderInvoiceSharedFields` in `utils/invoices.ts`.
 * This one lives here rather than in a `utils/fulfillments.ts` sibling because
 * that module is the template-helper namespace for `it.fulfillments` — every
 * export in it becomes a helper a template can call, and a schema-pair
 * classifier is a write-path concern with no document to render.
 *
 * ⭐ **Simpler than the invoice pair, and the schema is why.**
 * `Fulfillment.destinations` is `z.array(DocDestination)` — the ORDER's own pair
 * schema — so all three arguments to {@link mergeSharedFields} are already in
 * the downstream shape and there is no `toInvoiceDestinationPair` analogue to
 * write, and no `uid_order` to key on. Pairs match on `pair.uid` alone.
 *
 * ⚠️ **`number` and `status` classify as `homonym` and the merge therefore skips
 * them, which is correct and is NOT the whole story.** On a fulfillment both are
 * genuine copies of the order's — the uid IS the order's uid, the number IS the
 * order's number, and `FulfillmentSchema` reuses `ORDER_STATUSES` for exactly
 * that reason. They stay on the caller's unconditional-copy list; the tag says
 * "not a propagated VALUE", not "leave it stale".
 *
 * @throws Error as {@link schemaPairFields} does.
 */
export function orderFulfillmentSharedFields(): SchemaPairFields {
  return schemaPairFields("order → fulfillment", OrderSchema, FulfillmentSchema);
}

// ── The purchase → receipt schema pair (7a C9) ──────────────────────────────

/**
 * The fields a purchase shares with its receipt (`purchase-receipts`), over
 * {@link schemaPairFields} — the payable twin of
 * {@link orderFulfillmentSharedFields}, and the same shape for the same reason.
 *
 * As on the fulfillment, `PurchaseReceipt.destinations` is the purchase's own
 * pair schema, so the three arguments to {@link mergeSharedFields} are already in
 * the receipt's shape and pairs match on `pair.uid` alone.
 *
 * ⚠️ **`quantity` keeps the purchase's `stated_total` group, and on this pair the
 * group has ONE member.** The receipt carries no `amount_cents` or
 * `out_of_service`, so the group decides the physical quantity alone, which is
 * exactly the per-field rule: an untouched row follows the purchase, a row the
 * receiver edited keeps its count.
 *
 * ⚠️ **`number`, `status` and `reference` are homonyms here and the merge skips
 * them**: the purchase tags them `propagate: false` for its bills, and a tag on
 * either schema decides. On a receipt they are copies of the purchase's, so the
 * writer sets them unconditionally, as it does a fulfillment's `number` and
 * `status`.
 *
 * @throws Error as {@link schemaPairFields} does.
 */
export function purchaseReceiptSharedFields(): SchemaPairFields {
  return schemaPairFields("purchase → receipt", PurchaseSchema, PurchaseReceiptSchema);
}

/**
 * Deep copy that keeps class instances (a Firestore `Timestamp`) by reference.
 *
 * ⚠️ Not `structuredClone`: it drops the prototype, so a `Timestamp` becomes a
 * plain `{ _seconds, _nanoseconds }` map and is written back to Firestore as one.
 * Only plain objects and arrays are copied; everything else is shared, which is
 * safe because nothing here mutates a leaf.
 */
function copyPlain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copyPlain);
  if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = copyPlain(v);
    return out;
  }
  return value;
}
