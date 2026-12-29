/**
 * The order/invoice line builders — the one answer to *"given catalog product P
 * at quantity N, which line items does it produce, at what quantities?"*
 *
 * ```ts
 * import { buildOrderLineFromProduct, buildOrderComponentLines } from "@cfs/core/utils/order-lines";
 *
 * const line = buildOrderLineFromProduct(productDoc, { quantity: 2, chargeDays: 5, uidOrder });
 * const kids = buildOrderComponentLines(productDoc, { quantity: 2, chargeDays: 5, uidOrder });
 * ```
 *
 * Pure and db-free — the input is a Typesense `ProductDocument` the caller
 * already holds, and the output is a plain array. It lives here for the same
 * reason `@cfs/core/utils/stock` does: it is shared verbatim so two
 * consumers **cannot disagree**. There are three — the manager's staging
 * popover, the manager's order/invoice stores, and the public webapp's order
 * drafts — across two repos. A second copy of the component expansion is a
 * second answer to "what does this kit bring", and the drafts a customer creates
 * would then disagree with the operator's view of the same order.
 *
 * ## What these builders do NOT do: price
 *
 * The returned lines carry `subtotal`/`subtotal_discounted`/`total` of `0`, and
 * an empty `price.taxes`: tax is resolved from the line's `uid_tax_class`
 * (stamped from the hit) when the document is priced — `priceDocument` — never
 * copied from the catalog (api-cloudrun#993). Pricing is not folded in here
 * because the custom-line builders receive the *line's* tax set rather than the
 * tax catalog `calculateItemPrice` needs, so a single signature cannot express
 * both.
 *
 * ## The catalog `path` convention is the INVERSE of the doc-item one
 *
 * A `product.components[]` row's `path` **excludes** itself and starts at the
 * root product: a direct child of product `A` has `path: ["A"]`, a grandchild
 * has `path: ["A", "child"]`. A doc-item `path` **includes** itself, so its
 * parent is `path.at(-2)`. {@link buildOrderComponentLines} is the seam where one
 * becomes the other, and it derives every doc path from the **resolved parent**
 * rather than concatenating the catalog chain — the same "one author, parent-
 * derived" rule `computeItemPaths` follows, and for the same reason: a catalog
 * row whose chain contradicts its position must not be able to write a path.
 *
 * @module
 */
import type {
  COARevenueType,
  ComponentTypeType,
  DocLineItemTypeType,
  InvoiceDocLineItemType,
  OrderDocLineItemType,
  PriceFormulaRef,
  ProductTypeType,
  RateType,
  StockMethodType,
} from "../schemas/mod.ts";
import type { ProductDocument, ProductDocumentComponent } from "../schemas/typesense/mod.ts";
import { DEFAULT_REVENUE_ACCOUNTS, isDividerItemType } from "../schemas/mod.ts";
import { getItemSubtreeRange } from "./orders.ts";
import {
  type CatalogRateLike,
  catalogRateSnapshot,
  type PricingFormula,
  type PricingFormulas,
  priceFormulaRefOf,
  type RateSnapshot,
} from "./price-formulas.ts";

// ── Typesense enum narrowing ─────────────────────────────────────
//
// A Typesense document projects every enum as a bare `string`, so the two
// enum-typed fields read off a `ProductDocument` below (`type`, `stock_method`)
// need narrowing. The narrowings are FIELD-LEVEL on purpose:
// each builder used to end in one `as OrderDocLineItemType`, which also absorbed
// every other field and would have swallowed any future schema drift silently.
//
// Soundness of the two `type` narrowings is asserted at compile time rather than
// asserted in prose — `PRODUCT_TYPES` and `DOC_LINE_ITEM_TYPES` are two
// hand-written lists of the same six names, and `COMPONENT_TYPES` is a subset, so
// a new product type the line vocabulary lacks becomes a compile error instead of
// a cast that quietly lies. Same pattern as `_itemTypeParity` / `_lineParity` in
// `schemas/common.ts`. The load-bearing condition is that the two sides are
// declared independently: a `T extends keyof typeof TABLE` guard over a table
// already annotated `Record<T, …>` reads `T extends T` and cannot fail, which is
// why three of those were deleted rather than kept as reassurance.
type _ProductTypesAreLineTypes = ProductTypeType extends DocLineItemTypeType ? true : never;
const _productTypeParity: _ProductTypesAreLineTypes = true;
void _productTypeParity;

type _ComponentTypesAreLineTypes = ComponentTypeType extends DocLineItemTypeType ? true : never;
const _componentTypeParity: _ComponentTypesAreLineTypes = true;
void _componentTypeParity;

// ── A line's catalog facts: ONE author (api-cloudrun#1286) ───────

/**
 * The catalog fields a line's facts are read from — satisfied by a Firestore
 * `Product`, a Typesense `ProductDocument`, and a `components[]` row of either
 * (which mirrors its component product's price).
 */
export interface CatalogLineSource {
  readonly type?: string;
  readonly stock_method?: string;
  readonly price?: {
    /** The revenue account — a bare `number` on a Typesense hit, `COARevenueEnum`-written by the product writer. */
    readonly revenue_ledger_account?: number | null;
    /** `null` exactly on a percent-of-total fee product. */
    readonly uid_price_formula?: string | null;
    /** Dated rows on a stored product; a search hit's OPEN rows, undated. */
    readonly rates?: readonly CatalogRateLike[];
    readonly base_percent?: number | null;
    readonly replacement_cents?: number | null;
  } | null;
}

/**
 * What a builder needs to snapshot a line's price (D4, Q13): every formula its
 * products name, and the line's pricing date — order → earliest delivery
 * start, invoice → `invoice.date`. `asOf: null` takes the catalog's open rows
 * ({@link catalogRateSnapshot}).
 */
export interface LinePriceSnapshotContext {
  formulas: PricingFormulas;
  asOf: string | null;
}

/** What a parent's `components[]` row says about the SLOT a component line fills. */
export interface CatalogSlot {
  readonly zero_priced?: boolean;
  /** The per-parent ratio the slot expands at — see {@link quantityPerParentForSlot}. */
  readonly quantity?: number;
}

/**
 * Every catalog-derived fact of a product line, decided together.
 *
 * VALUES only, never a key set: each builder decides which keys it writes,
 * because a writer's price key set is a claim about the documents it already
 * stored (api-cloudrun's `linePriceKeySets`).
 */
export interface LineCatalogFacts {
  type: DocLineItemTypeType;
  stock_method: StockMethodType;
  zero_priced: boolean | null;
  /** The account the catalog posts this product's revenue to (`ReceivableLedgerAccount`). */
  ledger_account: COARevenueType;
  price: {
    /** `null` exactly on a percent-of-total fee product. */
    price_formula: PriceFormulaRef | null;
    /** The snapshot the line will own; every amount `0` on a flagged component. */
    rates: RateSnapshot[];
    base_percent: number | null;
    replacement_cents: number | null;
  };
}

/**
 * A line's `zero_priced`, from the slot it fills: `null` for a line that fills
 * no slot (top-level), else whether the parent includes it at no charge.
 *
 * ⚠️ **`=== true`, never `?? null`.** A component must state a boolean — core's
 * own `zero_priced_unstated` refuses `null` on one — and a catalog row that says
 * nothing means *billed separately*, which is how the price was always read
 * (`zero_priced ? 0 : price`). This builder used to write `?? null`, so a line
 * expanded from such a row was refused by the rule beside it
 * (api-cloudrun#1287).
 */
export function zeroPricedForSlot(slot: CatalogSlot | null): boolean | null {
  return slot === null ? null : slot.zero_priced === true;
}

/**
 * A line's `quantity_per_parent`, from the slot it fills (core#131): `null` for a
 * line that fills no slot (top-level), else the ratio the slot expands at,
 * rounded to 4 dp.
 *
 * `?? 1` because that is what {@link componentQuantities} expands a row that
 * states no quantity at, and the stamp must be the ratio the line was actually
 * built from — otherwise a freshly expanded line would read as hand-edited.
 *
 * ⭐ **A SNAPSHOT, like `zero_priced` (owner, 2026-10-12).** It is read off the
 * catalog only when a row is first built; after that the stored stamp is carried
 * by row, and a hand edit changes `quantity`, never this.
 */
export function quantityPerParentForSlot(slot: CatalogSlot | null): number | null {
  return slot === null ? null : roundRatio(slot.quantity ?? 1);
}

/** A kit ratio quantized to the 4 dp it is stored at (`AuthoredComponentSchema.quantity`). */
function roundRatio(ratio: number): number {
  return Math.round(ratio * 10_000) / 10_000;
}

/**
 * The ONE author of a product line's catalog facts — type, stock method,
 * `zero_priced` and the catalog half of the price — decided together, so no
 * writer can produce a pair this function would not (api-cloudrun#1286). The
 * failure it closes: five writers each re-derived a SUBSET (the flag without
 * the price, the price without the flag, the formula from the type), and every
 * subset could write a flag/price pair nothing else would.
 *
 * - **`zeroPriced` is an input, not derived here.** Its source differs by
 *   writer: a builder takes {@link zeroPricedForSlot} of the catalog row, while
 *   api-cloudrun's order writer carries the STORED flag by row and derives only
 *   for a new row — a SNAPSHOT (owner, 2026-10-12). Whatever it is, the price
 *   follows it here: flagged → every rate `0`.
 * - **The formula is the catalog's** (`uid_price_formula`), never the type's.
 *   Two prod rentals are deliberately on Fixed (Combo Hangers); a type-derived
 *   formula would bill them per day.
 * - **The rates are the catalog's in force at `ctx.asOf`** ({@link catalogRateSnapshot}).
 * - **A percent-of-total fee** carries its unit in `base_percent` and no formula
 *   or rates ({@link checkLinePrice}); every other product states
 *   `base_percent: null`.
 *
 * @throws when the catalog names a formula `ctx.formulas` does not carry, or
 *   names neither a formula nor a percentage.
 */
export function deriveLineCatalogFacts(
  product: CatalogLineSource,
  zeroPriced: boolean | null,
  ctx: LinePriceSnapshotContext,
): LineCatalogFacts {
  return {
    ...deriveLineCatalogShape(product, zeroPriced),
    ledger_account: catalogLedgerAccount(product),
    price: deriveLineCatalogPrice(product, zeroPriced, ctx),
  };
}

/**
 * The account a product line starts at: its catalog price's. A catalog entry that
 * states none is refused by name, never defaulted (ruling 205).
 */
function catalogLedgerAccount(product: CatalogLineSource): COARevenueType {
  const account = product.price?.revenue_ledger_account;
  if (account == null) throw new Error("A catalog entry has no price.revenue_ledger_account, so its line has no account to post to");
  // A Typesense hit projects the enum as a bare number; the product writer
  // writes it from `COARevenueEnum`, so the field-level narrowing is sound.
  return account as COARevenueType;
}

/**
 * The catalog facts of a line that carries NO price — type, stock method and
 * `zero_priced`. A fulfillment row reads these and needs no formula or account.
 */
export function deriveLineCatalogShape(
  product: CatalogLineSource,
  zeroPriced: boolean | null,
): Omit<LineCatalogFacts, "price" | "ledger_account"> {
  return {
    type: product.type as DocLineItemTypeType,
    stock_method: product.stock_method as StockMethodType,
    zero_priced: zeroPriced,
  };
}

/** The catalog half of a line's price — see {@link deriveLineCatalogFacts}. */
function deriveLineCatalogPrice(
  product: CatalogLineSource,
  zeroPriced: boolean | null,
  ctx: LinePriceSnapshotContext,
): LineCatalogFacts["price"] {
  // A stored catalog states exactly one ({@link checkCatalogPrice}); on a stray
  // pair the formula wins, as the retired `formula` field always decided.
  const isPercent = product.price?.uid_price_formula == null && product.price?.base_percent != null;
  let price_formula: PriceFormulaRef | null = null;
  let rates: RateSnapshot[] = [];
  if (!isPercent) {
    const uid = product.price?.uid_price_formula;
    const formula = uid ? ctx.formulas.get(uid) : undefined;
    if (!formula) {
      throw new Error(uid ? `Price formula ${uid} is not loaded` : "The catalog price names no formula");
    }
    price_formula = priceFormulaRefOf(formula);
    rates = catalogRateSnapshot(product.price?.rates ?? [], ctx.asOf)
      .map((r) => zeroPriced === true ? { ...r, amount_cents: 0 } : r);
  }
  return {
    price_formula,
    rates,
    base_percent: isPercent ? (product.price?.base_percent ?? null) : null,
    replacement_cents: product.price?.replacement_cents ?? null,
  };
}

/**
 * The `components[]` row of `parent` that describes its DIRECT child `uid` — the
 * slot a component line of `uid` under a `parent` line fills.
 *
 * ⚠️ **Direct rows only.** `components[]` is the materialized WHOLE descendant
 * tree, so the same uid can also appear as a grandchild under another child;
 * "the first row with this uid" (the lookup this replaces) can read that row's
 * flag for the wrong slot.
 */
export function catalogSlotOf<C extends { readonly uid?: string; readonly path?: readonly string[] | null }>(
  parent: { readonly components?: readonly C[] | null } | undefined,
  uid: string,
): C | undefined {
  return parent?.components?.find((c) => c.uid === uid && isDirectComponent(c));
}

/**
 * The catalog row of `product` for component `uid` sitting under `ancestors`
 * (the component uids strictly between `product` and it, outermost first) —
 * resolved BY PATH.
 *
 * ⚠️ **Not "the first row with this uid"** (the lookup this replaces,
 * api-cloudrun#1287). A kit may list one product under two parents, charged
 * under one and included free under the other, and a uid-only match hands the
 * second slot the first slot's flag. A catalog path EXCLUDES self and starts at
 * the root, so the row at `[product, ...ancestors]` is the one; a direct child
 * is matched through {@link isDirectComponent}, which also covers the one
 * malformed direct-child shape {@link resolveParentUid} hardens against.
 */
export function catalogComponentAt<C extends { readonly uid?: string; readonly path?: readonly string[] | null }>(
  product: { readonly uid: string; readonly components?: readonly C[] | null },
  ancestors: readonly string[],
  uid: string,
): C | undefined {
  if (ancestors.length === 0) return catalogSlotOf(product, uid);
  const want = [product.uid, ...ancestors];
  return product.components?.find((c) => {
    const path = c.path ?? [];
    return c.uid === uid && path.length === want.length && path.every((seg, i) => seg === want[i]);
  });
}

/**
 * Shared options for building order line items from a Typesense
 * `ProductDocument` — used by the staging popover, the substitute flow, and any
 * "add product to an order" surface.
 *
 * There is deliberately no `initial` option. All three consumers used to pass
 * `getInitialValues(OrderItem)`, and the three seeds could drift; worse, the
 * spread quietly supplied fields the builder did not own — every expanded
 * component claimed `stock_method: "bulk"` regardless of the component's real
 * value, and every line carried `order_number: 0` for a number only the server
 * can allocate. Each builder now writes every field it emits.
 */
export interface OrderLineBuildOptions extends LinePriceSnapshotContext {
  quantity: number;
  /**
   * Component ancestors of the item being built (parent product uids only,
   * structural destination/group uids stripped). Used by the substitute flow to
   * keep a sub-component nested inside its parent kit. Defaults to `[]` for a
   * top-level addition.
   */
  inheritedAncestry?: string[];
  /**
   * Stamped as `uid_order`; `null` when absent. Every order-line key is stated
   * (ruling 204), so an order line built without one says `null`; an invoice
   * projection drops the order-only keys by name.
   *
   * This replaced a `provenance: { field, value }` pair whose only caller ever
   * passed `field: "uid_order"`. The generalization cost more than it bought: a
   * computed key widens the object literal, which is what forced the
   * whole-object cast this module used to end every builder with.
   */
  uidOrder?: string;
  /** Stamped as `order_number`; `null` when absent (the server allocates a new order's number). */
  orderNumber?: number;
  /**
   * The class a line whose product carries no `uid_tax_class` is stamped with —
   * the active class defaulting its `type`, the same fallback the API's
   * `stampLineTaxClasses` takes. A search hit or component row indexed before
   * the field existed has no class of its own, and a stored line must carry one
   * (api-cloudrun#993). `validateTaxSetup`'s `missing_type_default` keeps every
   * type resolvable; a caller whose catalog cannot resolve one should throw
   * rather than invent a class.
   */
  taxClassForType: (type: DocLineItemTypeType) => string;
  /**
   * The quantity an operator typed for an `optional` component, or `undefined`
   * / `0` when they raised none. A raised optional is emitted at exactly that
   * number — ABSOLUTE, not scaled by its parent — and its own mandatory/default
   * children scale off it as usual. Without this option (or when it answers
   * `undefined`/`0` for every row) the walk is byte-identical to before: an
   * unraised optional, and its whole subtree, is still dropped.
   */
  raisedQuantity?: (component: ProductDocumentComponent) => number | undefined;
}

/**
 * Build a top-level order line item from a `ProductDocument`.
 *
 * `path` carries the component ancestry only — the item's own uid and the
 * structural destination/group prefix are appended by `computeItemPaths`, which
 * is the sole author of a stored `path`.
 */
export function buildOrderLineFromProduct(
  doc: ProductDocument,
  opts: OrderLineBuildOptions,
): OrderDocLineItemType {
  // A top-level line fills no slot, so its flag is `null` and its price is the
  // catalog's — see `deriveLineCatalogFacts`.
  const facts = deriveLineCatalogFacts(doc, zeroPricedForSlot(null), opts);
  const type = facts.type;
  return {
    uid: doc.uid,
    type,
    name: doc.name,
    description: doc.description || "",
    quantity: opts.quantity,
    stock_method: facts.stock_method,
    crms_id: doc.crms_id ?? null,
    order_number: opts.orderNumber ?? null,
    uid_order: opts.uidOrder ?? null,
    path: [...(opts.inheritedAncestry ?? [])],
    // A top-level line is not a component of anything, and the server writes
    // both as an explicit `null` — so the optimistic row matches the echo.
    inclusion_type: null,
    zero_priced: facts.zero_priced,
    quantity_per_parent: quantityPerParentForSlot(null),
    // The class the product is taxed as, so the optimistic reprice resolves
    // what the server will stamp; a hit indexed before the field takes its
    // type's default, which is the server's fallback too.
    uid_tax_class: doc.uid_tax_class || opts.taxClassForType(type),
    // Where the line posts — the product's, so the optimistic row matches the
    // server stamp (`LedgerPostingCore`).
    ledger_account: facts.ledger_account,
    uid_tracking_category: doc.uid_tracking_category ?? null,
    uid_tax_class_override: null,
    exchanged_for: [],
    price: {
      price_formula: facts.price.price_formula,
      rates: facts.price.rates,
      // Metered by `priceDocument` from the line's pair (ruling 8).
      counts: [],
      base_percent: facts.price.base_percent,
      replacement_cents: facts.price.replacement_cents,
      stated_cents: null,
      discount: null,
      subtotal_cents: 0,
      subtotal_discounted_cents: 0,
      // Empty: the line's tax is its class's, resolved at pricing (api-cloudrun#993).
      taxes: [],
      total_cents: 0,
    },
  };
}

/**
 * Options for a one-off "custom" line with no product catalog entry behind it —
 * the orders/invoices "Add Custom Item" flow.
 *
 * `taxes` is the line's own resolved tax set (already carrying name/rate/type),
 * not the tax catalog: a custom line has no product to read tax references off,
 * so the caller resolves them.
 */
export interface CustomLineBuildOptions {
  type: DocLineItemTypeType;
  name?: string;
  quantity?: number;
  /**
   * The formula the operator picked — the caller's default is Five-day week
   * for a rental and Fixed otherwise. A custom line has no catalog to read one
   * from.
   */
  formula: PricingFormula;
  /** The rate per segment key; a key not given starts at `0`. */
  rates?: readonly RateSnapshot[];
  taxes: ReadonlyArray<{ uid: string; name: string; rate: number; type: RateType }>;
  /**
   * The line's tax class. A custom line has no product to snapshot one from, so
   * the caller passes the class it will be taxed as — the type's default unless
   * the operator picked another (api-cloudrun#993).
   */
  uid_tax_class: string;
  /** @see {@link OrderLineBuildOptions.uidOrder} */
  uidOrder?: string;
  /** @see {@link OrderLineBuildOptions.orderNumber} */
  orderNumber?: number;
}

/**
 * Build a custom (no-product) order line item.
 *
 * Stamps the `"custom-"` uid prefix, which is part of the data contract rather
 * than a UI hint: api-cloudrun's `buildOrderLineItem` branches on it to skip the
 * product lookup and accept the line's own payload.
 */
export function buildCustomOrderLine(opts: CustomLineBuildOptions): OrderDocLineItemType {
  const isRental = opts.type === "rental";
  return {
    uid: "custom-" + crypto.randomUUID(),
    name: opts.name ?? "Custom Item",
    description: "",
    type: opts.type,
    quantity: opts.quantity ?? 1,
    stock_method: "none",
    crms_id: null,
    order_number: opts.orderNumber ?? null,
    uid_order: opts.uidOrder ?? null,
    path: [],
    inclusion_type: null,
    zero_priced: null,
    quantity_per_parent: null,
    uid_tax_class: opts.uid_tax_class,
    ledger_account: DEFAULT_REVENUE_ACCOUNTS[opts.type],
    uid_tracking_category: null,
    uid_tax_class_override: null,
    exchanged_for: [],
    price: {
      price_formula: priceFormulaRefOf(opts.formula),
      rates: customRates(opts.formula, opts.rates),
      counts: [],
      base_percent: null,
      replacement_cents: isRental ? 0 : null,
      stated_cents: null,
      discount: null,
      subtotal_cents: 0,
      subtotal_discounted_cents: 0,
      // Already complete `PriceModifier`s — the caller resolved them — so unlike
      // the catalog path these need no narrowing.
      taxes: opts.taxes.map((t) => ({ ...t, amount_cents: 0 })),
      total_cents: 0,
    },
  };
}

/**
 * Build a custom (no-product) invoice line item.
 *
 * An invoice line is a strictly smaller shape than an order line: no
 * `stock_method`, no `crms_id`, no `uid_order`, no `inclusion_type`, and no
 * `price.replacement_cents` — an invoice does not track replacement value. It DOES
 * carry `zero_priced` (stated `null`: a custom line is never a kit component), since
 * the key is required on every stored line. This used to claim it "strips order-only fields" while the
 * `initial` spread put `stock_method: "bulk"`, `order_number: 0` and
 * `uid_order: ""` straight back in; constructing the object outright is what
 * makes the docblock true.
 */
export function buildCustomInvoiceLine(
  opts: Omit<CustomLineBuildOptions, "uidOrder" | "orderNumber">,
): InvoiceDocLineItemType {
  return {
    uid: "custom-" + crypto.randomUUID(),
    name: opts.name ?? "Custom Item",
    description: "",
    type: opts.type,
    quantity: opts.quantity ?? 1,
    path: [],
    zero_priced: null,
    quantity_per_parent: null,
    uid_tax_class: opts.uid_tax_class,
    uid_tax_class_override: null,
    ledger_account: DEFAULT_REVENUE_ACCOUNTS[opts.type],
    uid_tracking_category: null,
    crms_id: null,
    substituted_for: [],
    out_of_service: [],
    path_source_item: null,
    units_from: null,
    exchanged_for: [],
    price: {
      price_formula: priceFormulaRefOf(opts.formula),
      rates: customRates(opts.formula, opts.rates),
      counts: [],
      base_percent: null,
      stated_cents: null,
      discount: null,
      subtotal_cents: 0,
      subtotal_discounted_cents: 0,
      taxes: opts.taxes.map((t) => ({ ...t, amount_cents: 0 })),
      total_cents: 0,
    },
  };
}

/** One rate per segment key of `formula`: the given amount, else `0`. */
function customRates(formula: PricingFormula, given: readonly RateSnapshot[] = []): RateSnapshot[] {
  return formula.segments.map((seg) => ({
    rate_key: seg.rate_key,
    amount_cents: given.find((r) => r.rate_key === seg.rate_key)?.amount_cents ?? 0,
  }));
}

/** The price keys a type change rewrites. An invoice line has no `replacement_cents`. */
export interface RetypablePrice {
  price_formula: PriceFormulaRef | null;
  rates: RateSnapshot[];
  counts: unknown[];
  replacement_cents?: number | null;
  taxes: unknown[];
}

/**
 * A custom line after its TYPE changes — the one rule both manager stores'
 * `setItemType` apply (api-cloudrun#1286, core#178). It returns the whole line,
 * so a caller cannot move the price and forget the account: a custom line is
 * always added as a rental and then retyped, and one that kept its account
 * would post a sale to Rental Income.
 *
 * - **Account:** moves to the new type's {@link DEFAULT_REVENUE_ACCOUNTS} entry
 *   only while the line still holds its OLD type's. Any other account was
 *   picked by an operator and stays.
 * - **Price:** the formula follows the new type — `formula` is the caller's
 *   default for it (Five-day week for a rental, Fixed otherwise), exactly as
 *   {@link buildCustomOrderLine} is defaulted. The rates move onto the new
 *   formula's keys: a key both formulas name keeps its amount, a new key takes
 *   the line's first amount, so a one-key line keeps its price. `counts` are
 *   cleared for the pricer to re-meter. `replacement_cents` is restated ONLY
 *   where the key is present (an invoice line has none): `0` for a rental,
 *   `null` otherwise. `taxes` is cleared — the reprice re-derives them from the
 *   class.
 */
export function retypedLine<
  L extends { type: DocLineItemTypeType; ledger_account: COARevenueType; price: RetypablePrice },
>(line: L, type: DocLineItemTypeType, formula: PricingFormula): L {
  const onDefault = line.ledger_account === DEFAULT_REVENUE_ACCOUNTS[line.type];
  return {
    ...line,
    type,
    ledger_account: onDefault ? DEFAULT_REVENUE_ACCOUNTS[type] : line.ledger_account,
    price: retypedPrice(line.price, type, formula),
  };
}

/** {@link retypedLine}'s price half. */
function retypedPrice<P extends RetypablePrice>(price: P, type: DocLineItemTypeType, formula: PricingFormula): P {
  const first = price.rates[0]?.amount_cents ?? 0;
  return {
    ...price,
    price_formula: priceFormulaRefOf(formula),
    rates: formula.segments.map((seg) => ({
      rate_key: seg.rate_key,
      amount_cents: price.rates.find((r) => r.rate_key === seg.rate_key)?.amount_cents ?? first,
    })),
    counts: [],
    ...("replacement_cents" in price ? { replacement_cents: type === "rental" ? 0 : null } : {}),
    taxes: [],
  };
}

/**
 * A component row's direct parent, as a uid.
 *
 * `path.length <= 1` means a direct child of the root product, so the parent IS
 * the root — matching api-cloudrun's own definition
 * (`directComponents = components.filter((c) => c.path.length === 1)`). Reading
 * `path.at(-1)` for that case instead assumes `path[0]` is the root, and one
 * live prod row breaks that assumption: product `F4uPA273BUHa0Qf5ZLVr` carries a
 * **mandatory** component whose `path` is its own uid, so it bucketed under
 * itself, `emit` never reached it, and 206 order lines for that product shipped
 * without the power supply the catalog says is mandatory. The data is repaired,
 * but the two notions of "direct child" disagreeing is what let one bad row go
 * silent — so there is now one notion.
 */
function resolveParentUid(comp: ProductDocumentComponent, rootUid: string): string {
  const path = comp.path ?? [];
  return isDirectComponent(comp) ? rootUid : path[path.length - 1]!;
}

/**
 * Is this catalog `components[]` row a DIRECT child of the product that carries
 * the array? The one definition of "direct child" (manager#639 item 3), shared
 * by {@link resolveParentUid}, the manager's relationship table and api-cloudrun's
 * component services.
 *
 * `path.length <= 1`, not `=== 1`: the `<=` is what the
 * {@link resolveParentUid} hardening above depends on, and a row with no path at
 * all has no other parent to name.
 */
export function isDirectComponent(comp: { readonly path?: readonly string[] | null }): boolean {
  return (comp.path ?? []).length <= 1;
}

/**
 * The fields of a catalog component row the quantity walk reads — satisfied by
 * both the Firestore `ProductComponent` and the Typesense
 * `ProductDocumentComponent`.
 */
export interface ComponentRowForWalk {
  uid?: string;
  type?: string;
  path?: string[];
  quantity?: number;
  inclusion_type?: string;
  zero_priced?: boolean;
}

/** One component the walk reached: the row, its resolved quantity, and its self-inclusive doc path. */
export interface ComponentQuantity<C extends ComponentRowForWalk> {
  component: C;
  quantity: number;
  /** `[...rootDocPath, ...ancestors, uid]` — derived from the resolved parent, never copied from the catalog chain. */
  path: string[];
}

/**
 * Which `mandatory`/`default` components a product at `quantity` carries, and
 * how many of each — the ONE quantity rule, shared by the order-line expander
 * ({@link buildOrderComponentLines}) and the manager's component fan-out on a
 * movement (api-cloudrun#388, manager#271), so an order line and a movement
 * proposal never disagree about how many sides come with three tents.
 *
 * Depth-first, each parent's direct children `zero_priced` first; quantities
 * recurse per level as {@link componentQuantityAt}`(comp.quantity, parentEffective)` (owner,
 * 2026-10-09: a movement proposal rounds up like an order line, and the
 * operator edits it). An `optional` row is not walked, and neither is its
 * subtree — see {@link buildOrderComponentLines} for why that drop is right —
 * unless `raisedQuantity` names a positive number for it, in which case it is
 * emitted at exactly that number and its own children walk off it.
 *
 * @throws Error when a reached component row carries no `uid` or no `type`.
 */
export function componentQuantities<C extends ComponentRowForWalk>(
  rootUid: string,
  components: readonly C[],
  quantity: number,
  rootDocPath: readonly string[] = [rootUid],
  raisedQuantity?: (component: C) => number | undefined,
): ComponentQuantity<C>[] {
  // A raised optional is the one `optional` row the walk reaches; `> 0` makes
  // `undefined` and `0` mean "not raised", so they cannot be told apart from
  // no callback at all.
  const raised = (c: C): number => (c.inclusion_type === "optional" ? (raisedQuantity?.(c) ?? 0) : 0);
  const included = components.filter(
    (c) => c.inclusion_type === "mandatory" || c.inclusion_type === "default" || raised(c) > 0,
  );
  if (!included.length) return [];

  const childrenByParent = new Map<string, C[]>();
  for (const comp of included) {
    if (!comp.uid) throw new Error(`Product ${rootUid} has a component with no uid`);
    if (!comp.type) throw new Error(`Product ${rootUid} component ${comp.uid} has no type`);
    const parentUid = resolveParentUid(comp, rootUid);
    let bucket = childrenByParent.get(parentUid);
    if (!bucket) {
      bucket = [];
      childrenByParent.set(parentUid, bucket);
    }
    bucket.push(comp);
  }
  // Zero-priced first, within each parent's direct-children block. Stable, so
  // position across blocks is preserved — the same rule
  // `sortComponentsZeroPricedFirst` applies to the catalog array itself.
  for (const bucket of childrenByParent.values()) {
    bucket.sort((a, b) => (a.zero_priced === true ? 0 : 1) - (b.zero_priced === true ? 0 : 1));
  }

  const out: ComponentQuantity<C>[] = [];
  const emit = (parentUid: string, parentEffective: number, parentDocPath: string[]): void => {
    for (const comp of childrenByParent.get(parentUid) ?? []) {
      const qty = raised(comp) > 0 ? raised(comp) : componentQuantityAt(comp.quantity ?? 1, parentEffective);
      const path = [...parentDocPath, comp.uid!];
      out.push({ component: comp, quantity: qty, path });
      emit(comp.uid!, qty, path);
    }
  };
  emit(rootUid, quantity, [...rootDocPath]);
  return out;
}

/**
 * Build the mandatory/default sub-component lines for a parent
 * `ProductDocument`, scaling each component's quantity off the parent quantity.
 *
 * Walks the catalog tree depth-first (parent → its descendants → next sibling)
 * and stable-sorts each parent's direct-children block `zero_priced === true`
 * first. `computeItemPaths` re-linearizes downstream anyway, but emitting
 * depth-first up front keeps the array readable when inspected raw.
 *
 * Quantities recurse with a per-level effective quantity —
 * `ceil(comp.quantity × parentEffective)` — because a fractional catalog ratio
 * compounds with depth. 34 of prod's 165 component rows carry a fractional
 * quantity and 6 of those sit below a direct child, so scaling a whole subtree
 * by one root-level ratio gives a different (wrong) answer. All 34 are
 * `inclusion_type: "default"` and no fractional component is `mandatory`, so the
 * result is always a valid integer.
 *
 * **One drop IS intentional, and the distinction matters** — it holds for an
 * *unraised* `optional`; `opts.raisedQuantity` is how an operator raises one. A `mandatory` or
 * `default` row whose parent is `optional` is NOT emitted: the walk starts at the
 * root and only descends through rows that survived the filter, so an unselected
 * parent takes its subtree with it. Prod has 3 such rows — a generator's
 * fuel-tank cap and hose under an optional extension tank, and a hand truck under
 * an optional folding chair — and staging them unasked would put a fuel-tank cap
 * on every generator order.
 *
 * **Nothing is lost, and that is a property of the data rather than a hope.**
 * `product.components[]` is a *materialized* denorm of the whole descendant tree
 * (`buildComponentEntries` prepends the new parent to every row of the child
 * product's own array), so a subtree sitting behind an optional parent is still
 * reachable — through that parent's OWN `components`. Adding "Extension Fuel
 * Tank" as its own line expands its own array, which carries the cap and hose at
 * `path: [tankUid]`. Verified end to end: all **5** prod orders containing the
 * optional tank carry **both** of its mandatory children, 0 missing. Optional
 * parents do reach orders — 72 nested prod lines across 13 distinct optional
 * pairs — so this path is exercised, not theoretical.
 *
 * So do **not** "fix" this by hoisting an unreachable row to the root. The
 * hardening in {@link resolveParentUid} is about a row whose `path` is
 * *malformed*; this is a row whose parent is *deselected*, and its subtree has
 * another way in. Pinned by a test, because the two look identical from inside
 * the walk.
 *
 * @throws Error when a component row carries no `uid` or no `type` — neither is
 *   buildable, and dropping it silently is the failure mode this module exists
 *   to prevent. Prod: 0 such rows across all 165.
 */
export function buildOrderComponentLines(
  doc: ProductDocument,
  opts: OrderLineBuildOptions,
): OrderDocLineItemType[] {
  return componentQuantities(
    doc.uid,
    doc.components ?? [],
    opts.quantity,
    [...(opts.inheritedAncestry ?? []), doc.uid],
    opts.raisedQuantity,
  ).map(({ component: comp, quantity, path }) => {
    // The row is both the slot (its `zero_priced`) and the product (it mirrors
    // the component product's type, stock method and price).
    const facts = deriveLineCatalogFacts(comp, zeroPricedForSlot(comp), opts);
    const type = facts.type;
    return {
      uid: comp.uid!,
      type,
      name: comp.name ?? "",
      description: comp.description ?? "",
      quantity,
      // Read off the component row. The `initial` spread this replaced said
      // `"bulk"` for every component regardless — so a no-stock component
      // rendered availability it does not have until the server echo landed.
      stock_method: facts.stock_method,
      order_number: opts.orderNumber ?? null,
      uid_order: opts.uidOrder ?? null,
      crms_id: null,
      path,
      inclusion_type: comp.inclusion_type as OrderDocLineItemType["inclusion_type"],
      zero_priced: facts.zero_priced,
      // The ratio this line was just expanded at, relative to its DIRECT parent
      // — `componentQuantityAt(quantity_per_parent, parent.quantity)` reproduces
      // `quantity` until someone edits it (core#131).
      quantity_per_parent: quantityPerParentForSlot(comp),
      uid_tax_class: comp.uid_tax_class || opts.taxClassForType(type),
      // The row mirrors its component product's account and tracking category
      // (`update-product:tracking-category-to-components`), so the optimistic
      // line matches the server stamp. An entry stamped before the mirror
      // existed states none and reads `null` until the save returns.
      ledger_account: facts.ledger_account,
      uid_tracking_category: comp.uid_tracking_category ?? null,
      uid_tax_class_override: null,
      exchanged_for: [],
      price: {
        // Every key stated (ruling 204): a component line is never a percent
        // fee nor a stated line.
        price_formula: facts.price.price_formula,
        rates: facts.price.rates,
        counts: [],
        base_percent: null,
        replacement_cents: facts.price.replacement_cents,
        stated_cents: null,
        discount: null,
        subtotal_cents: 0,
        subtotal_discounted_cents: 0,
        taxes: [],
        total_cents: 0,
      },
    };
  });
}

// ── Kit ratios: expand, rescale, cut (core#131) ──────────────────

/** Fixed-point scale of a kit ratio — 4 dp, the bound `AuthoredComponentSchema.quantity` enforces. */
const RATIO_SCALE = 10_000n;

/**
 * How many of a component go with `parentQty` of its DIRECT parent:
 * `ceil(ratio × parentQty)`, exactly.
 *
 * The ONE quantity rule — {@link componentQuantities} expands through it, a kit
 * rescale reads it, and a stamped line's override is read off the document as
 * `quantity !== componentQuantityAt(quantity_per_parent, parent.quantity)`.
 *
 * ⚠️ **Integer arithmetic at a 1e4 scale, not `Math.ceil(ratio × parentQty)`.**
 * The float product of a 4 dp ratio and an integer lands a hair ABOVE the
 * integer it should equal often enough to matter — `0.07 × 100` is
 * `7.000000000000001`, so the float form ceils it to 8. The ratio is quantized
 * once to 4 dp (where it is stored), and nothing after that rounds until the
 * single ceil — the closure rule `cfs-money` states for money, applied to a
 * count.
 *
 * @throws RangeError when `ratio` is negative or not finite, or `parentQty` is
 *   not a non-negative integer — neither has a meaning a count can take.
 */
export function componentQuantityAt(ratio: number, parentQty: number): number {
  if (!Number.isFinite(ratio) || ratio < 0) throw new RangeError(`kit ratio must be a finite number ≥ 0, got ${ratio}`);
  if (!Number.isInteger(parentQty) || parentQty < 0) {
    throw new RangeError(`parent quantity must be an integer ≥ 0, got ${parentQty}`);
  }
  const num = BigInt(Math.round(ratio * Number(RATIO_SCALE))) * BigInt(parentQty);
  return Number((num + RATIO_SCALE - 1n) / RATIO_SCALE);
}

/** `ceil(num / den)` over non-negative bigints. */
function ceilDiv(num: bigint, den: bigint): bigint {
  return (num + den - 1n) / den;
}

/** The fields of a document line a kit cut or rescale reads — every grain's item satisfies it. */
export interface KitLineLike {
  readonly uid: string;
  readonly type: string;
  readonly path: string[];
  readonly quantity?: number | null;
  readonly quantity_per_parent?: number | null;
}

/**
 * How many units of each line move when the kit at `items[kitIndex]` is cut to
 * `k` of its `n` (= `quantity`) — the fulfillment "move 2 of 5 kits" split.
 * Returns a map from item INDEX to moved count, for the kit and every line of its
 * subtree (`getItemSubtreeRange`), and never null. The kit itself moves `k`.
 *
 * Per level, each line's parent moved `k'` of its `n'`:
 *
 * - **Parent moved in full (`k' === n'`)** → the line moves its whole `quantity`.
 *   Without this a hand-edited line above its ratio would leave units behind.
 * - **The line still matches its stamp** (`quantity ===
 *   componentQuantityAt(r, n')`) → `min(quantity, componentQuantityAt(r, k'))`.
 *   A shared container goes with the FIRST move, so the remainder may be short a
 *   case; that is expected — the operator adds one (owner, 2026-10-10). The
 *   splitter does not try to keep both sides whole.
 * - **Anything else moves proportionally**, `ceil(quantity × k' ÷ n')` — one rule
 *   for a hand edit, a re-parented line, a line built under an older catalog, a
 *   raised optional (`r = 0`) and a pre-stamp line (`r` null or absent) (owner,
 *   2026-10-11).
 *
 * A sub-kit's own moved count is its children's `k'`, so the rule cascades. The
 * cap at what a component's BOOKING can actually move stays with the caller —
 * this answers for the document, not for custody.
 *
 * @throws RangeError when `items[kitIndex]` is a divider, or `k` is not an
 *   integer in `[0, n]`.
 * @throws Error when a subtree line's parent row is missing — a path
 *   `computeItemPaths` could not have written.
 */
export function kitCutQuantities<T extends KitLineLike>(items: T[], kitIndex: number, k: number): Map<number, number> {
  const kit = items[kitIndex];
  if (!kit || isDividerItemType(kit.type)) throw new RangeError(`items[${kitIndex}] is not a line item`);
  const n = kit.quantity ?? 0;
  if (!Number.isInteger(k) || k < 0 || k > n) throw new RangeError(`cut must be an integer in [0, ${n}], got ${k}`);

  const out = new Map<number, number>();
  // Keyed by the row's own path: a parent ROW is the one whose path is the
  // child's minus self (cfs-items), never "a row with the parent's uid".
  const byPath = new Map<string, { n: number; moved: number }>();
  const { startIndex, endIndex } = getItemSubtreeRange(items, kitIndex);
  for (let i = startIndex; i <= endIndex; i++) {
    const item = items[i];
    const q = item.quantity ?? 0;
    let moved: number;
    if (i === kitIndex) {
      moved = k;
    } else {
      const parent = byPath.get(item.path.slice(0, -1).join("\u0000"));
      if (!parent) throw new Error(`items[${i}] (${item.uid}) has no parent row inside the kit's subtree`);
      const r = item.quantity_per_parent;
      if (parent.moved === parent.n) {
        moved = q;
      } else if (r != null && q === componentQuantityAt(r, parent.n)) {
        moved = Math.min(q, componentQuantityAt(r, parent.moved));
      } else {
        moved = Number(ceilDiv(BigInt(q) * BigInt(parent.moved), BigInt(parent.n)));
      }
    }
    byPath.set(item.path.join("\u0000"), { n: q, moved });
    out.set(i, moved);
  }
  return out;
}

/**
 * Set `items[index]` to `newQty` and rescale its component subtree per level —
 * the one answer shared by merge-on-add and a direct quantity edit on the order,
 * invoice and fulfillment items tables (moved from the manager, manager#639 item 4).
 * Returns a new array; nothing is mutated. Sets quantity only — pricing is the
 * caller's document reprice.
 *
 * **Stamped ratio with override, applied per level** (core#131 Phase 3): a
 * component still at {@link componentQuantityAt}`(quantity_per_parent, parentOld)`
 * follows its parent to `componentQuantityAt(quantity_per_parent, parentNew)`;
 * anything else is a hand edit and keeps its number, and so does its subtree,
 * because its own quantity did not move. The ratio is relative to the DIRECT
 * parent, as {@link buildOrderComponentLines} stamps it.
 *
 * ⚠️ **A line with no stamp (`null` or absent) keeps its number.** That is every
 * component line written before the stamp, and there is no catalog fallback
 * (owner, 2026-10-10): the document is the whole input, so the answer cannot
 * change under a catalog edit made after the line was written, and there is
 * nothing to await.
 */
export function rescaleKitSubtree<T extends KitLineLike>(items: T[], index: number, newQty: number): T[] {
  const out = [...items];
  const { startIndex, endIndex } = getItemSubtreeRange(items, index);
  const oldQty = new Map<string, number>();
  const nextQty = new Map<string, number>();

  for (let i = startIndex; i <= endIndex; i++) {
    const item = items[i];
    const key = item.path.join("\u0000");
    const before = item.quantity ?? 0;
    oldQty.set(key, before);

    let after = before;
    if (i === index) {
      after = newQty;
    } else {
      const parentKey = item.path.slice(0, -1).join("\u0000");
      const parentOld = oldQty.get(parentKey);
      const parentNew = nextQty.get(parentKey);
      const r = item.quantity_per_parent;
      if (parentOld !== undefined && parentNew !== undefined && parentOld !== parentNew && r != null) {
        if (before === componentQuantityAt(r, parentOld)) after = componentQuantityAt(r, parentNew);
      }
    }

    nextQty.set(key, after);
    if (after !== before) out[i] = { ...item, quantity: after };
  }
  return out;
}
