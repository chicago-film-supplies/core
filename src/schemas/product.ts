/**
 * Product document schema — Firestore collection: products
 */
import { z } from "zod";
import { extendChecked } from "./_extend.ts";
import { FirestoreId, ThreadId, XeroId } from "./_uid.ts";
import { checkDatedRates, type DatedRate, DatedRateInput, DatedRateSchema, datedRatesIssues } from "./price-formula.ts";
import { type COACodeType, PayableAccountCode, ReceivableAccountCode } from "./chart-of-accounts.ts";
import {
  ActorRef,
  type ActorRefType,
  ComponentTypeEnum,
  type ComponentTypeType,
  type FirestoreTimestampType,
  checkItemContract,
  InclusionTypeEnum,
  type InclusionTypeType,
  ProductTypeEnum,
  type ProductTypeType,
  StockMethodEnum,
  type StockMethodType,
  TimestampFields,
  UidNameRef,
  UidNameRefInput,
  type UidNameRefType,
  checkZeroPricedAmount,
  DEFAULT_REVENUE_ACCOUNTS,
} from "./common.ts";

/**
 * `price.revenue_ledger_account`, on a product, its component rows and both
 * inputs. A form seed starts on a rental's account, because a rental is the type
 * it starts on; a type change moves it.
 */
const RevenueLedgerAccount: z.ZodType<COACodeType> = ReceivableAccountCode.meta({ initial: DEFAULT_REVENUE_ACCOUNTS.rental });

// ── The cost model ───────────────────────────────────────────────────

/**
 * What triggers a cost-of-revenue rule. `sale` — a sale's inventory relief;
 * `activation` — a unit's service line being switched on (a hotspot's data
 * line): its charge windows (`UnitType.charge_windows`), billed by its provider
 * under a price formula. Later: `booking`, `depreciation`
 * (api-cloudrun#1388).
 */
export const COGS_TRIGGERS = ["sale", "activation"] as const;
/** One cost trigger. See {@link COGS_TRIGGERS}. */
export type CogsTriggerType = typeof COGS_TRIGGERS[number];
/** Zod schema for {@link CogsTriggerType}. */
export const CogsTriggerEnum: z.ZodType<CogsTriggerType> = z.enum(COGS_TRIGGERS);

/**
 * Whose units an activation entry prices: CFS's own (`cfs`, e.g. Verizon lines
 * on owned devices) or a supplier's (`supplier`, e.g. Vision's hotspots). The
 * manager defaults a span's entry by the unit's `unitOwnership`.
 */
export const COGS_OWNERSHIPS = ["cfs", "supplier"] as const;
/** One ownership. See {@link COGS_OWNERSHIPS}. */
export type CogsOwnershipType = typeof COGS_OWNERSHIPS[number];
/** Zod schema for {@link CogsOwnershipType}. */
export const CogsOwnershipEnum: z.ZodType<CogsOwnershipType> = z.enum(COGS_OWNERSHIPS);

/** A sale's inventory relief, at the ledger's average cost. */
export interface CogsSaleEntryType {
  trigger: "sale";
  formula: "average_cost";
  label: string;
  cost_ledger_account: COACodeType;
}

/**
 * A provider-billed service line: what a unit's charge windows cost, under the
 * formula `uid_price_formula` names, at the dated `rates` (purchases-as-documents
 * D4). It is the DEFAULT a supplier line takes when one is raised for the
 * product — the purchase line snapshots the formula and the rates in force, and
 * from then on owns them (Q13). Only activation entries carry a `uid`.
 */
export interface CogsActivationEntryType {
  trigger: "activation";
  /** `z.uuid()`. */
  uid: string;
  label: string;
  cost_ledger_account: COACodeType;
  /** Who bills the line — not always the unit's owner. A `{uid, name}` supplier snapshot. */
  provider: UidNameRefType;
  ownership: CogsOwnershipType;
  /** The `price-formulas/{uid}` the line is priced by — vendor-agnostic (D1). */
  uid_price_formula: string;
  /**
   * The formula's inputs, dated per `rate_key` (D4): Vision's `month` moves in
   * 2025-02 while its `week` does not. Every key the formula's segments name
   * must have a row in force — the writer checks that, since the formula is
   * another document.
   */
  rates: DatedRate[];
}

/**
 * One rule that prices a product's cost of revenue: its Direct Costs account,
 * what triggers it, and how its amount is reached
 * (`api-cloudrun/.claude/plans/serialized-subrent.md` § 7a). Shrink, write-offs
 * and every other movement-driven cost are EVENTS and stay on movements.
 */
export type CogsEntryType = CogsSaleEntryType | CogsActivationEntryType;

// `label` is operator-typed but names a cost rule, never a person: `none`.
const cogsSaleShape = {
  trigger: z.literal("sale"),
  formula: z.literal("average_cost").meta({ column: true, label: "Formula" }),
  label: z.string().min(1).max(100).meta({ pii: "none", column: true, label: "Label" }),
  cost_ledger_account: PayableAccountCode.meta({ column: true, label: "Account" }),
};
const cogsActivationShape = {
  trigger: z.literal("activation"),
  uid: z.uuid(),
  label: z.string().min(1).max(100).meta({ pii: "none", column: true, label: "Label" }),
  cost_ledger_account: PayableAccountCode.meta({ column: true, label: "Account" }),
  provider: UidNameRef.meta({ label: "Provider" }),
  ownership: CogsOwnershipEnum.meta({ column: true, label: "Ownership" }),
  uid_price_formula: FirestoreId,
};

/** Zod schema for {@link CogsEntryType}. A discriminated union on `trigger`, the house shape for a stored array member. */
export const CogsEntry: z.ZodType<CogsEntryType> = z.discriminatedUnion("trigger", [
  z.strictObject(cogsSaleShape),
  z.strictObject({ ...cogsActivationShape, rates: z.array(DatedRateSchema).min(1).superRefine(checkDatedRates) }),
]);

/** {@link CogsEntry} for an INPUT: unknown keys are stripped, not refused. */
export const CogsEntryInput: z.ZodType<CogsEntryType> = z.discriminatedUnion("trigger", [
  z.object(cogsSaleShape),
  z.object({
    ...cogsActivationShape,
    provider: UidNameRefInput,
    rates: z.array(DatedRateInput).min(1).superRefine(checkDatedRates),
  }),
]);

/**
 * A `cogs` array's own consistency: at most one `sale` entry (a sale relieves
 * inventory once), and activation entry uids unique (spans name them).
 */
function checkCogs(entries: CogsEntryType[], ctx: z.RefinementCtx): void {
  if (entries.filter((e) => e.trigger === "sale").length > 1) {
    ctx.addIssue({ code: "custom", path: [], message: "a product carries at most one sale cost entry" });
  }
  const seen = new Set<string>();
  entries.forEach((e, i) => {
    if (e.trigger !== "activation") return;
    if (seen.has(e.uid)) {
      ctx.addIssue({ code: "custom", path: [i, "uid"], message: `cost entry uid ${e.uid} is named twice` });
    }
    seen.add(e.uid);
  });
}

/** An alternate product reference. */
export interface ProductAlternate {
  uid: string;
  name: string;
}

/**
 * A product reference in `component_of` — the RECIPROCAL back-reference naming a
 * parent this product is a component of.
 *
 * Deliberately the reduced shape: the relationship attributes
 * (`inclusion_type`, `zero_priced`, `active`, `description`) describe how the
 * PARENT includes this product and are authored on the parent's own
 * `components` entry, which is the authoritative side. Prod agrees, and the
 * agreement is now total — across 149 `component_of` rows on 96 products,
 * **zero** carry any of the four, against 174/174 on `components`
 * (re-measured 2026-09-05). It was *"exactly one"* of 141 rows on 2026-07-29;
 * that outlier is gone, so this is a rule the corpus satisfies outright rather
 * than one it nearly satisfies.
 *
 * @see {@link AuthoredProductComponent} for the authored side.
 */
export interface ProductComponent {
  uid: string;
  path: string[];
  name: string;
  active?: boolean;
  type: ComponentTypeType;
  stock_method: StockMethodType;
  crms_id: number | null;
  crms_accessory_id?: number | null;
  description?: string;
  inclusion_type?: InclusionTypeType;
  quantity: number;
  zero_priced?: boolean;
  /**
   * The component PRODUCT's `uid_tax_class`, mirrored — so a line built from this
   * entry on the client (the manager's optimistic reprice) knows the class
   * without a catalog read. DERIVED by the writer from the component product,
   * never authored by the parent: a parent cannot re-class its component.
   * Replaced `price.taxes` on the twin (api-cloudrun#993; stamped in both envs
   * 2026-09-15). Optional because the component product itself may carry no
   * class — absent is that one state.
   */
  uid_tax_class?: string;
  /**
   * The component PRODUCT's `uid_tracking_category`, mirrored exactly as
   * {@link uid_tax_class} is — so a component line built from this entry on the
   * client starts with the category the server would stamp
   * (`update-product:tracking-category-to-components`). DERIVED by the writer,
   * never authored by the parent. Optional: absent when the component product
   * has no category. It only SEEDS the line — the line's own
   * `uid_tracking_category` stays operator-settable.
   */
  uid_tracking_category?: string;
  price: {
    /** The component product's formula — see {@link ProductPrice.uid_price_formula}. */
    uid_price_formula: string;
    /** The component product's dated rates, copied (or overridden by the parent). */
    rates: DatedRate[];
    /** Accepted only as `null`: a copied product price carries the key, and a component is never a percent fee. */
    base_percent?: null;
    replacement_cents?: number | null;
    /**
     * REQUIRED (ruling 205): the component product's account, copied with its
     * price, so a component line built from this entry states its account.
     * Census 2026-11-27: present on every stored component (prod 236, dev 253,
     * `test` 181). The webshop mirror's own component type omits it by design.
     */
    revenue_ledger_account: COACodeType;
    discountable: boolean;
  };
}

/**
 * A component product within a parent product — the entry in `components`.
 *
 * Identical to {@link ProductComponent} except that `inclusion_type` is
 * **required**, and that difference is the point. Both expanders
 * (`buildOrderComponentLines`, and the staged-add path) filter
 * `=== "mandatory" || === "default"`, so an `undefined` here is a silent fourth
 * bucket whose component is dropped from every order it should have joined.
 *
 * ⚠️ This said *"`buildOrderComponentLines` in manager"* until 2026-09-05, and
 * it is in **core** — `src/utils/order-lines.ts`. Instruction-grade text
 * pointing at the wrong repo: it sends a reader looking for the expander in a
 * consumer, which is exactly the place a second implementation would be added.
 *
 * The optionality it replaces existed to accommodate `component_of`, where the
 * field genuinely is not authored — and it leaked onto the authored side, where
 * it is a bug. Splitting the two is what lets this side be required. Prod
 * carries 0 undefined rows across 174 `components` entries on 68 products
 * (re-measured 2026-09-05; 165 on 63 when this was written), so this is
 * hardening with a zero-row backfill; writers with no answer pass
 * `"default"`, the reading manager's new-component form already takes. (The
 * other reader was `crmsProduct.ts`, DELETED 2026-09-05 when the outbound CRMS
 * half closed — it took the same default, so its removal narrows the evidence
 * for this sentence rather than contradicting it.)
 *
 * NOT expressed as `.default("default")`: `validateBeforeWrite` validates but
 * writes the RAW doc, so a schema default never materializes and the field would
 * still be written absent.
 */
export interface AuthoredProductComponent extends ProductComponent {
  inclusion_type: InclusionTypeType;
  /**
   * Whether this parent includes this component at no charge — REQUIRED on the
   * authored side, `core#100` / `manager#421` step 5.
   *
   * 🔴 **This is what makes the array-level refinement HOLD instead of decay.**
   * `buildOrderComponentLines` writes `zero_priced: comp.zero_priced ?? null`,
   * so a single catalog component authored without the flag puts a `null` on
   * every order line built from it — and `checkZeroPricedComponents` then
   * refuses those documents. Requiring it here makes the document-level
   * invariant true BY CONSTRUCTION rather than true until someone adds a
   * component.
   *
   * ⭐ **A zero-row backfill: 175 of 175 prod `components[]` entries state it**
   * (122 true, 53 false, across 68 products), re-measured in both projects
   * 2026-09-10. Exactly the shape `inclusion_type` above was tightened on.
   *
   * ⚠️ And the WRITER can supply it, which is why the input schema correctly
   * stays loose: `toAuthoredComponents` fills `?? false` the way it already
   * fills `inclusion_type` and `price_overridden`. Both manager authoring paths
   * send an explicit boolean already (`stores/products.ts`, `?? false` and a
   * literal `false`), so this does not need the manager to ship first.
   *
   * NOT expressed as `.default(false)`, for the reason stated above
   * `inclusion_type`: `validateBeforeWrite` writes the RAW doc, so a schema
   * default never materializes and the field would still be written absent.
   */
  zero_priced: boolean;
  price_overridden: ComponentPriceKeyType[];
}

/**
 * The price keys a parent may deliberately author on its own `components` entry,
 * overriding the component product's catalog price.
 *
 * ⚠️ **Plain literals, no spread** — core#43 is the standing case where JSR's
 * npm `.d.ts` emit TRUNCATED a spread inside an `as const`, and no core gate
 * could see it.
 */
export const COMPONENT_PRICE_KEYS = [
  "uid_price_formula",
  "rates",
  "replacement_cents",
  "revenue_ledger_account",
  "discountable",
] as const;

/** One key of a component entry's price. */
export type ComponentPriceKeyType = typeof COMPONENT_PRICE_KEYS[number];

/** Zod form of {@link COMPONENT_PRICE_KEYS}. */
export const ComponentPriceKeyEnum: z.ZodType<ComponentPriceKeyType> = z.enum(COMPONENT_PRICE_KEYS);

/** Pricing details for a product. */
export interface ProductPrice {
  /**
   * The `price-formulas/{uid}` a line of this product prices by
   * (purchases-as-documents D4) — `null` exactly on a percent-of-total fee
   * product, which prices from the document ({@link checkCatalogPrice}).
   */
  uid_price_formula: string | null;
  /**
   * The formula's inputs, dated per `rate_key` (D4): `[applied_from,
   * applied_to)`, ordered, no overlap, no gap, only the last open. A line
   * snapshots the rows in force on its pricing date and owns them from then on
   * (Q13). Empty exactly on a percent-of-total fee product.
   */
  rates: DatedRate[];
  /**
   * The percent-of-total percentage, at 4dp — present on exactly the fee
   * products that carry no formula, and absent everywhere else. Enforced by
   * {@link checkCatalogPrice}, the same biconditional the line price family
   * carries ({@link checkLinePrice}).
   */
  base_percent?: number | null;
  replacement_cents?: number | null;
  /**
   * Where this product's revenue posts in Xero. **Required as of Wave 5b.**
   *
   * **568 of 568 products in prod and dev carry the key** (measured 2026-08-23,
   * `orderBy` key-presence), and both writers supply it unconditionally:
   * `createProduct` passes the input through, and
   * the deleted `api-cloudrun/scripts/reconcile-crms-product-catalog.ts` derived one via
   * `getCoaRevenueFromCrmsId`, whose return type is non-nullable.
   *
   * 🔴 **The optionality was an erasure path, not just a loose type.**
   * `UpdateProductInput.price` is a WHOLE-OBJECT replacement — `updateProduct`
   * substitutes the price wholesale rather than merging — so an update that
   * omitted `revenue_ledger_account` silently dropped the stored value. Both inputs
   * require it as of this commit, which is what makes the document requirement
   * reachable rather than merely stated: tightening the document alone would
   * have turned that erasure into a 400 on a call that used to succeed.
   *
   * ⚠️ This is the TOP-LEVEL product price only. `ProductComponent.price` and
   * the two `WebshopProduct` mirrors keep `revenue_ledger_account` optional deliberately —
   * `updateProduct` explicitly `delete`s it from every webshop component copy,
   * because the public catalogue has no business carrying a ledger account.
   */
  revenue_ledger_account: COACodeType;
  discountable: boolean;
}

/**
 * **A catalog price is a formula with dated rates, or a percentage of the
 * document — exactly one** (D4; the catalog twin of {@link checkLinePrice}).
 * The rates' own ordering rules run here too ({@link checkDatedRates}). That
 * every key the formula names has a row in force is the WRITER's check: the
 * formula is another document.
 */
export function checkCatalogPrice(
  price: { uid_price_formula?: string | null; rates?: readonly DatedRate[]; base_percent?: number | null },
  ctx: z.RefinementCtx,
): void {
  const rates = price.rates ?? [];
  if (price.base_percent != null) {
    if (price.uid_price_formula != null) {
      ctx.addIssue({
        code: "custom",
        path: ["uid_price_formula"],
        message: "A percent-of-total price (base_percent) carries no uid_price_formula",
      });
    }
    if (rates.length > 0) {
      ctx.addIssue({ code: "custom", path: ["rates"], message: "A percent-of-total price (base_percent) carries no rates" });
    }
    return;
  }
  if (price.uid_price_formula == null) {
    ctx.addIssue({
      code: "custom",
      path: ["uid_price_formula"],
      message: "A product priced from itself names its uid_price_formula; only a percent-of-total fee states none",
    });
  }
  if (rates.length === 0) {
    ctx.addIssue({ code: "custom", path: ["rates"], message: "A formula-priced product carries at least one rate" });
  }
  checkDatedRatesAt(rates, ["rates"], ctx);
}

/** {@link checkDatedRates} with its issues re-rooted under `path`. */
function checkDatedRatesAt(rates: readonly DatedRate[], path: (string | number)[], ctx: z.RefinementCtx): void {
  for (const issue of datedRatesIssues(rates)) {
    ctx.addIssue({ code: "custom", path: [...path, ...issue.path], message: issue.message });
  }
}

/**
 * Shipping dimensions and hazard classification for a product.
 *
 * The four dimensions are nullable: `null` is "not measured yet", which `0`
 * could not express. See the storage schema for why the distinction is
 * load-bearing (core#51).
 */
export interface ProductShipping {
  weight: number | null;
  height: number | null;
  width: number | null;
  length: number | null;
  air_hazardous: boolean;
  air_un: number | null;
}

/** Webshop availability and description for a product. */
export interface ProductWebshop {
  available: boolean;
  description?: string | null;
}

/**
 * One product photo. Array order is display order and `images[0]` is the
 * primary image — there is deliberately no `sort` or `is_primary` field, so
 * there is only one thing to disagree with.
 *
 * Row identity is `uuid`, the original upload. It never changes (background
 * removal is additive: it fills `uuid_cutout` and leaves the original intact),
 * so it is the value `DELETE|PATCH /products/{uid}/images/{image_id}` carries.
 * That is why this array member has no `crypto.randomUUID()` `uid` — the
 * convention exists for members with no natural key, and this one has one.
 *
 * Display rule everywhere: `img.uuid_cutout ?? img.uuid`.
 */
export interface ProductImage {
  /** The original upload — immutable row identity, never deleted while the row lives. */
  uuid: string;
  /** The transparent-PNG cutout. `null` until background removal has run. */
  uuid_cutout: string | null;
  /** Alt text for SEO + WCAG. Per-image by nature ("front view" vs "rear I/O panel"). */
  alt: string | null;
  /** Intrinsic width in px, captured client-side at upload — prevents layout shift (CLS). */
  width: number | null;
  /** Intrinsic height in px. A cutout has the same dimensions as its original. */
  height: number | null;
}

/**
 * Derive `query_by_images` from `images` — each row's `uuid` followed by its
 * `uuid_cutout` when set, walking `images` in order.
 *
 * The single source of the denormalization, called by every writer. Defined here
 * rather than in `utils/products.ts` because the schema needs it and the import
 * direction is strictly utils → schemas; `@cfs/core/utils/products` re-exports
 * it, which is where writers should import from (same shape as `deriveName`).
 *
 * **Ordered, but not an ordering source.** The emitted array follows `images`
 * row order — it costs nothing (one pass either way) and a mirror that tracks
 * the display array is easier to eyeball in the console than an arbitrary one.
 * But `images` remains the sole authority on display order: this field exists
 * for Firestore `array-contains`, and the refinement below compares it as a
 * multiset, so a differently-ordered mirror holding the same uuids is still
 * valid. Nothing may read order back out of it.
 */
export function deriveProductImageUuids(
  images: readonly { uuid: string; uuid_cutout: string | null }[] | undefined,
): string[] {
  if (!images) return [];
  const uuids: string[] = [];
  for (const img of images) {
    uuids.push(img.uuid);
    if (img.uuid_cutout) uuids.push(img.uuid_cutout);
  }
  return uuids;
}

/** A product document in the products Firestore collection. */
export interface Product {
  uid: string;
  name: string;
  active: boolean;
  type: ProductTypeType;
  stock_method: StockMethodType;
  component_only: boolean;
  crms_id: number | null;
  crms_rate_id?: number | null;
  crms_stock_level_ids?: Record<string, number>;
  crms_linked_rental_id?: number | null;
  crms_linked_replacement_id?: number | null;
  crms_linked_replacement_rate_id?: number | null;
  /**
   * Required, and it was only ever optional by accident.
   *
   * `CreateProductInput.description` is `z.string()` — REQUIRED — so no product
   * has ever been creatable without one, and the corpus agrees: **568 of 568
   * carry the key in prod and dev (measured 2026-08-23, key-presence via
   * `orderBy`, not a value census — an empty string is a legitimate value here
   * and a null is not).** The `?` said a reader must branch on absence for a
   * case no writer can produce.
   *
   * Empty is meaningful and stays legal: there is no `.min(1)`.
   */
  description: string;
  eligible_delivery: boolean;
  eligible_in_store_pickup: boolean;
  eligible_shipping_ground: boolean;
  eligible_shipping_air: boolean;
  price: ProductPrice;
  shipping?: ProductShipping;
  alternates: ProductAlternate[];
  components: AuthoredProductComponent[];
  component_of: ProductComponent[];
  tags: UidNameRefType[];
  query_by_tags?: string[];
  query_by_components?: string[];
  query_by_component_of?: string[];
  query_by_alternates?: string[];
  tracking_category_name?: string;
  /**
   * ABSENT-ONLY — never stored `null` (owner, 2026-10-25; an exception to the
   * present-and-null stored-optionality ruling): no reader tells null from absent,
   * and `UpdateProductInput` refuses null, so a stored null could not round-trip.
   * `CreateProductInput` still accepts null and the writer drops it.
   */
  uid_linked_rental?: string;
  /** Absent-only, as {@link uid_linked_rental}. */
  uid_linked_replacement?: string;
  /**
   * The rules that price this product's cost of revenue (§ 7a of
   * `api-cloudrun/.claude/plans/serialized-subrent.md`). Read it through
   * `effectiveCogs` (`@cfs/core/utils/cogs`), which adds the type default — a
   * `sale` product with no `sale` entry relieves inventory to 5000.
   *
   * ⚠️ **PRESENT ONLY WHEN IT SAYS SOMETHING, and that is deliberate.** Stamping
   * the default onto every sale product would be a write to each, and every
   * product write fans out to a Xero item sync and a Typesense reindex. So the
   * default is derived, there is no backfill, and it must never gain a
   * `.default([])`. Absent-only: an update's `null` deletes the key rather than
   * storing `null`, which would be a second spelling of "unset".
   */
  cogs?: CogsEntryType[];
  /**
   * The product this one was folded into (a VC twin → its owned counterpart,
   * § 12 of the serialized-subrent plan). A TOMBSTONE, the org merge's
   * `merged_to` precedent: setting it deactivates the product, reports fold its
   * revenue into the successor through `productLineage`, and no billed document
   * is rewritten. Absent-only, as {@link cogs}, for the same no-fan-out reason;
   * "same type" and "chains resolve" read other documents, so they are
   * `validateSupersession`'s (`@cfs/core/utils/products`), not this schema's.
   */
  uid_superseded_by?: string;
  uid_tracking_category?: string | null;
  /**
   * The `taxes-classes` document this product is taxed as — one class, no union
   * (owner, 2026-09-13). Replaces `price.taxes` at contract; optional until the
   * backfill stamps every product. (api-cloudrun#993)
   */
  uid_tax_class?: string | null;
  /** Server-derived denorm of the class name — never on input; renamed by cascade. */
  tax_class_name?: string | null;
  webshop: ProductWebshop;
  images?: ProductImage[];
  /**
   * Flat mirror of every uuid in `images` — originals and cutouts — existing
   * solely to make Firestore `array-contains` possible. Carries no ordering
   * meaning: `images` is the authority on display order.
   */
  query_by_images?: string[];
  xero_id: string | null;
  /**
   * The Xero Item `Code` of the Item that `xero_id` points at — i.e. the
   * identifier we must send as a line's `ItemCode`. Kept alongside `xero_id`
   * (the Xero `ItemID`) because Xero's document validator resolves lines by
   * Code, not by ItemID, and the two are independent: an Item can be renamed
   * or re-coded without its ItemID changing.
   *
   * Historically the push paths emitted `crms_id` as the `ItemCode` on the
   * assumption `Code == crms_id`. That convention has three defect classes in
   * the live catalog (suffix-renamed codes, duplicated codes, and codes with
   * no Item), so it is not load-bearing. Populated by `xeroItemCreateUpdate`
   * from the Xero response. `null` when the product has never been pushed to
   * Xero — in which case no `ItemCode` may be emitted at all.
   */
  xero_code?: string | null;
  xero_tracking_option_id: string | null;
  uid_thread?: string;
  version: number;
  created_by: ActorRefType;
  updated_by: ActorRefType;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/**
 * ⚠️ **The `label` annotations below are DISPLAY-ONLY and were added for the
 * activity feed (api-cloudrun#851), which renders a component change as
 * "Six Bank Charger — Quantity 2 → 3".**
 *
 * None of them carries `column: true`, and that is deliberate: a `label` with no
 * `column` is a pure prefix in `collectDisplayColumns`, so this adds no column
 * to any manager table and changes no existing heading. `name` is left
 * unannotated for the same reason — it already carries `column: true`, and
 * labelling it would change its composed heading from "Components" to
 * "Components Name".
 *
 * Before this, the ONLY labelled leaf under a component was
 * `price.taxes[].rate`, so a component diff could say nothing but "Rate".
 * Measured 2026-09-05: 68 of 568 dev products carry a non-empty `components`.
 */
/** Decimal places a catalog component `quantity` (a per-parent ratio) may carry. */
export const COMPONENT_QUANTITY_DECIMALS = 4;
const COMPONENT_QUANTITY_SCALE = 10 ** COMPONENT_QUANTITY_DECIMALS;

/** Round a component quantity to {@link COMPONENT_QUANTITY_DECIMALS} — the writer's normalization. */
export function roundComponentQuantity(n: number): number {
  return Math.round(n * COMPONENT_QUANTITY_SCALE) / COMPONENT_QUANTITY_SCALE;
}

function isAtComponentQuantityScale(n: number): boolean {
  return roundComponentQuantity(n) === n;
}

/**
 * A component's price, less its `rates` (whose row schema differs between the
 * stored node and the input twin). A COPY of the component product's price (or
 * the parent's override of one of its keys, `price_overridden`). A component is
 * never a percent fee — `ComponentTypeEnum` excludes `transaction_fee` — so it
 * always names a formula and at least one rate.
 */
const componentPriceShape = {
  // Labelled so a component's formula change reaches the activity feed (the
  // api's element diff compares labelled leaves only).
  uid_price_formula: FirestoreId.meta({ label: "Price Formula" }),
  // Declared only so a product price COPIED in by spread is not refused by the
  // strictObject; a component is never a percent fee, so it is null or absent.
  base_percent: z.null().optional(),
  replacement_cents: z.int().nullable().optional().meta({ label: "Replacement" }),
  // Required (ruling 205): a component line states the account it posts to.
  revenue_ledger_account: RevenueLedgerAccount,
  discountable: z.boolean(),
};

const ComponentObject = z.strictObject({
  uid: FirestoreId,
  path: z.array(z.string()),
  // Links to the component's OWN product page, not the row's — `TableCell`
  // reads the uid off the entry the value came from.
  name: z.string().meta({ column: true, linkTo: "productDetail" }),
  active: z.boolean().optional().meta({ label: "Active" }),
  type: ComponentTypeEnum.meta({ label: "Type" }),
  stock_method: StockMethodEnum.meta({ label: "Stock Method" }),
  crms_id: z.int().nullable(),
  crms_accessory_id: z.int().nullable().optional(),
  description: z.string().optional().meta({ label: "Description" }),
  inclusion_type: InclusionTypeEnum.optional().meta({ label: "Inclusion" }),
  quantity: z.number().meta({ label: "Quantity" }),
  zero_priced: z.boolean().optional().meta({ label: "Zero Priced" }),
  // `.optional()`, not `.nullable()`: the writer omits the key when the component
  // product has no class, so absent is the one "unknown" state.
  uid_tax_class: FirestoreId.optional(),
  // Same shape and same reason as `uid_tax_class` one line up.
  uid_tracking_category: FirestoreId.optional(),
  price: z.strictObject({ ...componentPriceShape, rates: z.array(DatedRateSchema).min(1).meta({ label: "Rate" }) })
    .superRefine((price, ctx) => checkDatedRatesAt(price.rates, ["rates"], ctx)),
});

/**
 * {@link ComponentObject}'s price for the INPUT schemas: unknown keys stripped,
 * on the price and on each dated rate (`DatedRateInput`). Declared from the same
 * shape rather than by `.extend()`, which zod refuses on a refined object.
 */
const ComponentInputPrice = z.object({ ...componentPriceShape, rates: z.array(DatedRateInput).min(1).meta({ label: "Rate" }) })
  .superRefine((price, ctx) => checkDatedRatesAt(price.rates, ["rates"], ctx));

/**
 * Schema for a `component_of` back-reference. `inclusion_type` is optional here
 * because the parent authors it — see {@link ProductComponent}.
 *
 * A catalog component is a line item in waiting: `COMPONENT_TYPES` is a subset
 * of `DOC_LINE_ITEM_TYPES` (pinned by a compile-time assertion in `schemas/common.ts`),
 * and every component that survives expansion becomes an order line of the same
 * `type`. So it answers to the same contract, and the rental ⇒
 * `price.replacement_cents` rule is stated once rather than a third time here.
 */
export const ComponentSchema: z.ZodType<ProductComponent> = ComponentObject
  .superRefine(checkItemContract)
  // ⭐ The CATALOG grain of invariant (1), and the reason the rule is stated at
  // every grain rather than only where the money is. A component entry priced
  // above zero while flagged is inert *while the flag is set* — the order-line
  // writer reads `comp.zero_priced ? 0 : (…)` and never consults the price. The
  // hazard is the flag being CLEARED: `ProductRelationshipRow.tsx` `<Show>`-hides
  // the price input rather than zeroing it, so un-ticking the box turns a hidden
  // $30 into a live charge with the operator never having seen the number.
  // 65 prod entries across 37 products were repaired 2026-09-08 before this
  // landed; the corpus is emptied before the contract closes, always.
  .superRefine(checkZeroPricedAmount);

/**
 * {@link ComponentSchema} for the product INPUT schemas — the same node with
 * unknown keys STRIPPED rather than refused, on the entry and on its `price`.
 *
 * 🔴 **This is what lets a product the API wrote be PUT back** (api-cloudrun#879).
 * A stored `components` entry carries the writer-derived `price_overridden`, and
 * `ComponentSchema` is a `z.strictObject` shared with storage, so echoing a read
 * product 400'd on a key the client never authored. Stripping it is the rule
 * § *Document vs input schemas* already states; the writer re-derives it.
 *
 * ⚠️ Not declared optional here: that would name a server-derived field in the
 * wire contract. And not `z.object(ComponentObject.shape)`, which silently drops
 * both object-level refinements — `.strip()` keeps a node's checks, and the two
 * superRefines are re-applied below exactly as on `ComponentSchema`.
 */
const ComponentInputSchema: z.ZodType<ProductComponent> = extendChecked(ComponentObject, {
  // `price` has no `.meta()` of its own, so the re-declaration drops nothing.
  // Its dated rates take the stripping input twin too (`DatedRateInput`), so an
  // echoed row's extra keys strip at every depth.
  price: ComponentInputPrice,
}).strip()
  .superRefine(checkItemContract)
  .superRefine(checkZeroPricedAmount);

/**
 * Schema for an authored `components` entry — {@link ComponentSchema} with
 * `inclusion_type` required.
 *
 * **Storage only.** `CreateProductInput` / `UpdateProductInput` deliberately keep
 * the unauthored shape (their stripping twin of `ComponentSchema`), so a client may omit `inclusion_type` and the WRITER fills
 * `"default"` — the reading manager's new-component form already takes, as did
 * `crmsProduct.ts` before it was deleted on 2026-09-05 with the outbound CRMS
 * half. Requiring it at the boundary instead would 400 any client that
 * has not been rebuilt, and manager is pinned several betas back on purpose
 * (manager#265). Normalize at the writer, guard at storage: no undefined can
 * reach a stored document either way, which is what the expanders need.
 *
 * @see {@link AuthoredProductComponent}
 */
export const AuthoredComponentSchema: z.ZodType<AuthoredProductComponent> = extendChecked(
  ComponentObject,
  // ⚠️ The label is restated because `.extend` REPLACES the node, taking its
  // `.meta()` with it — `ComponentObject`'s `inclusion_type` label does not
  // survive into the authored variant, and the omission is silent: the field
  // simply stops being a labelled leaf and drops out of the activity feed's
  // change list with nothing red.
  //
  // `extendChecked` rather than a bare `.extend` so the (base, derived) pair is
  // captured and `tests/meta-preservation.test.ts` can prove the restatement is
  // complete — the same channel carries `pii`, where a silent drop is a leak.
  {
    inclusion_type: InclusionTypeEnum.meta({ label: "Inclusion" }),
    // Required on the authored side — see the interface for why, and why the
    // label has to be restated (`.extend` REPLACES the node and takes its
    // `.meta()` with it, silently).
    zero_priced: z.boolean().meta({ label: "Zero Priced" }),
    /**
     * The price keys this parent deliberately authored, overriding the
     * component product's own catalog price.
     *
     * 🔴 **Authored side ONLY, and that is the whole design.** A `component_of`
     * back-reference is a lookup aid carrying a pure COPY of the source
     * product's price — nobody prices a parent from a child — so it takes
     * neither this field nor any other relationship attribute (149 of 149 prod
     * rows agree). That asymmetry is what makes a `component_of` price
     * divergence unambiguously a MISSED CASCADE, and therefore auditable, while
     * a `components` divergence needs this field to be decidable at all.
     *
     * ⚠️ **DERIVED by the writer, never accepted from a client.**
     * `CreateProductInput` / `UpdateProductInput` STRIP it (their component node
     * is a stripping twin of `ComponentSchema`), so an echoed stored product
     * parses and the value it carried is discarded rather than refused
     * (api-cloudrun#879). The API computes it at parent-write time — the
     * one instant both the submitted entry and the component's catalog price are
     * in hand — as the set of keys where they differ.
     *
     * 🔴 **REQUIRED, which is the whole point — `[]` means "nothing
     * overridden" and absence is now unrepresentable.** A strict schema is the
     * cheapest defect detector available, and an optional field spends it:
     * while absence is legal, "no override" and "no writer has looked yet" are
     * the same stored value, so the audit arm this field exists to make GATING
     * cannot gate on an entry that merely predates it.
     *
     * ⚠️ It could not SHIP required, and the order is forced.
     * `ProductSchema` is a `z.strictObject`, so a required member of
     * `components[]` fails the parse of every stored product that has one — an
     * immediate full-API outage, the #443 class. Expand → backfill → contract,
     * and only the contract step is a choice; skipping it is how core#83's 77
     * `.nullable().optional()` fields accumulated. Completed 2026-09-05:
     * `api-cloudrun/scripts/backfill-component-price-overridden.ts` wrote 68 prod products,
     * and both envs measured 174 of 174 entries carrying the key before this
     * landed.
     *
     * ⚠️ **`.default([])` was NOT the shortcut.** `validateBeforeWrite` writes
     * the RAW document and discards `result.data`, so a schema default never
     * materializes into storage — the two encodings would have survived while
     * looking repaired, which is worse than an honest `.optional()`.
     *
     * The invariant it now buys: for a key NOT listed here, the entry's value
     * must equal the component product's, and a difference is a DEFECT rather
     * than an override.
     */
    price_overridden: z.array(ComponentPriceKeyEnum),
    /**
     * Units of this component per ONE parent — a ratio, so fractional by design
     * (0.5 = one per two parents, a packing ratio; 1.01 = one extra per run, the
     * fence-post rule on "Roll Up Fence"). `0` is an optional component.
     *
     * **Bounded on the authored side only: ≥ 0 and at most 4 decimals.** A ratio
     * is expanded as `ceil(ratio × parent quantity)`, and a ratio with more
     * decimals than the expander's integer scale cannot be applied exactly. The
     * input schemas keep the unbounded field (their stripping twin of `ComponentSchema`); the API writer
     * rounds to 4 decimals, so only a negative reaches this check (the same
     * normalize-at-the-writer, guard-at-storage split as `inclusion_type`).
     * Measured 2026-10-11: 180 of 180 entries in each env already conform.
     */
    quantity: z.number().min(0).refine(isAtComponentQuantityScale, {
      message: `quantity must have at most ${COMPONENT_QUANTITY_DECIMALS} decimal places`,
    }).meta({ label: "Quantity" }),
  },
).superRefine(checkItemContract);

/** Zod schema for a Product document. */
/**
 * A `replacement` product is the lost-item charge, so it is never counted:
 * its `stock_method` is always `none` (owner rule, api-cloudrun#1369). Held on
 * the document and on `CreateProductInput`, beside the rental
 * `replacement_cents` refine. `UpdateProductInput` is partial, so the update
 * path is held by `validateBeforeWrite` parsing the merged document.
 *
 * Landed against a clean corpus: 235 of 235 prod replacement products were
 * `none` on 2026-10-25, and the manager form stopped producing any other
 * method first (manager#685, released in 27.62.3) — the REFINE ordering.
 * The API's own replacement writer (the rental twin) already writes `none`.
 */
const isUncountedIfReplacement = (p: { type: ProductTypeType; stock_method: StockMethodType }): boolean =>
  p.type !== "replacement" || p.stock_method === "none";
const REPLACEMENT_STOCK_METHOD_ISSUE = {
  message: "a replacement product is never counted — stock_method must be none",
  path: ["stock_method"],
};

export const ProductSchema: z.ZodType<Product> = z.strictObject({
  uid: FirestoreId,
  name: z.string().min(1).max(200).meta({ column: true, label: "Name", linkTo: "productDetail" }),
  // `.meta({ initial })` rather than `.default()`, here and on the two
  // `eligible_*` booleans below: the Typesense config declares these required,
  // and a `.default()` never materializes on a write (`validateBeforeWrite`
  // persists the RAW doc), so a writer that omitted one produced a document
  // that could never index. Required forces the writer to be explicit; the
  // annotation keeps `getInitialValues` seeding the create form `true`, which
  // the type-derived zero (`false`) would not.
  active: z.boolean().meta({ initial: true, column: true, label: "Active" }),
  type: ProductTypeEnum.meta({ column: true, label: "Type" }),
  stock_method: StockMethodEnum.meta({ column: true, label: "Stock Method" }),
  component_only: z.boolean().meta({ column: true, label: "Component Only" }),
  // Every `crms_*` here is a Rails row id, so `z.int()` — the densest cluster of
  // the rule, and the one that names the trap. `crms_rate_id` and
  // `crms_linked_replacement_rate_id` contain "rate" and are **not rates**: a
  // sweep keyed on the name would 4dp them, and the same sweep run backwards
  // would integer-ize `Discount.rate` and `cost.unit_cost`, which are. The rule
  // is about what the field IS, and it is checked structurally by
  // `tests/typesenseFieldCoverage.test.ts` rather than by name.
  crms_id: z.int().nullable(),
  crms_rate_id: z.int().nullable().optional(),
  crms_stock_level_ids: z.record(z.string(), z.int()).optional(),
  crms_linked_rental_id: z.int().nullable().optional(),
  crms_linked_replacement_id: z.int().nullable().optional(),
  crms_linked_replacement_rate_id: z.int().nullable().optional(),
  description: z.string().meta({ column: true, label: "Description" }),
  eligible_delivery: z.boolean().meta({ initial: true, column: true, label: "Delivery Eligible" }),
  eligible_in_store_pickup: z.boolean().meta({ initial: true, column: true, label: "Pickup Eligible" }),
  eligible_shipping_ground: z.boolean().meta({ column: true, label: "Ground Eligible" }),
  eligible_shipping_air: z.boolean().meta({ column: true, label: "Air Eligible" }),
  price: z.strictObject({
    // Labelled so a formula change produces an activity row: the api's feed
    // admits labelled paths only, and this one carried none.
    uid_price_formula: FirestoreId.nullable().meta({ label: "Price Formula" }),
    rates: z.array(DatedRateSchema).meta({ label: "Price" }),
    // 🔴 **No `.meta({ column: true })`, deliberately** — and this is the one
    // field here where the reflex to add it is wrong. Every sibling in this
    // object is a column, so annotating looks like consistency. But a display
    // column has to render a UNIT, and `unit: "percent"` has no precedent in
    // this package: the only value `unitOfField` knows is `"usd"`, and
    // `"percent"` appears solely as a `unitMap` VALUE on the discriminated
    // `rate` family. An annotated `base_percent` would print a bare `4` beside
    // a `$X.XX` "Price" column — and `display-columns.ts`'s T14 enumerates only
    // `unitVia` columns, so nothing would catch it. The five line-family
    // declarations carry no meta either; this mirrors them exactly.
    base_percent: z.number().nullable().optional(),
    replacement_cents: z.int().nullable().optional().meta({ column: true, label: "Replacement Price" }),
    revenue_ledger_account: RevenueLedgerAccount,
    // `.meta({ initial })` rather than `.default(true)`, for the reason stated on
    // `active` above — and here the annotation is load-bearing rather than
    // tidy: the type-derived zero for a boolean is `false`, so dropping the
    // default without it would seed every new-product form NON-discountable
    // with nothing failing (core#95 batch 9).
    discountable: z.boolean().meta({ initial: true, column: true, label: "Discountable" }),
  }).superRefine(checkCatalogPrice),
  // The four dimensions are NULLABLE because `0` means two different things —
  // "weighs nothing" and "nobody has weighed it" — and the corpus is entirely
  // the second: 0 of 549 prod products carried a value > 0 when this was
  // measured (core#51, 2026-08-10). Once specs are populated, a remaining `0`
  // becomes permanently ambiguous and the information to disambiguate it is
  // gone, so the window for this change closes when data entry starts.
  //
  // Per-field, not a block-level `measured_at`: the four are populated
  // independently and `measured_at` cannot express "weighed but not measured
  // for size". The two are not exclusive — provenance can be added later.
  //
  // Safe for the search index: Typesense declares these `float, optional: true`
  // and ACCEPTS an explicit `null`, dropping the key rather than rejecting the
  // document — verified on dev Typesense 30.2, 2026-08-10, on both the
  // single-document and bulk-import paths. Neither the type nor the optionality
  // changes, so no reindex is forced.
  shipping: z.strictObject({
    weight: z.number().nullable().meta({ column: true, label: "Weight" }),
    height: z.number().nullable().meta({ column: true, label: "Height" }),
    width: z.number().nullable().meta({ column: true, label: "Width" }),
    length: z.number().nullable().meta({ column: true, label: "Length" }),
    air_hazardous: z.boolean().meta({ column: true, label: "Air Hazardous" }),
    air_un: z.number().nullable().meta({ column: true, label: "UN Number" }),
  }).optional(),
  alternates: z.array(UidNameRef).meta({ label: "Alternates" }),
  components: z.array(AuthoredComponentSchema).meta({ label: "Components" }),
  component_of: z.array(ComponentSchema).meta({ label: "Component Of" }),
  tags: z.array(UidNameRef).default([]).meta({ label: "Tags" }),
  query_by_tags: z.array(z.string()).optional(),
  query_by_components: z.array(z.string()).optional(),
  query_by_component_of: z.array(z.string()).optional(),
  query_by_alternates: z.array(z.string()).optional(),
  tracking_category_name: z.string().optional().meta({ column: true, label: "Tracking Category" }),
  // Absent-only (see the `Product` interface): the 8 prod nulls were unset
  // 2026-10-25 by api-cloudrun's backfill-unset-null-linked-products.
  // `seed: false`: the type-derived zero is `""`, which `FirestoreId` refuses, so
  // a form seeded from this schema (manager's create draft) must OMIT the key —
  // seeding `""` would 400 every product create.
  uid_linked_rental: FirestoreId.optional().meta({ seed: false }),
  uid_linked_replacement: FirestoreId.optional().meta({ seed: false }),
  // Absent-only — see the interface. `seed: false`: a create form must not seed `[]`.
  cogs: z.array(CogsEntry).superRefine(checkCogs).optional().meta({ seed: false, label: "Cost Rules" }),
  uid_superseded_by: FirestoreId.optional().meta({ seed: false }),
  uid_tracking_category: FirestoreId.nullable().optional(),
  uid_tax_class: FirestoreId.nullable().optional(),
  tax_class_name: z.string().nullable().optional().meta({ column: true, label: "Tax Class" }),
  webshop: z.strictObject({
    available: z.boolean().meta({ column: true, label: "Available" }),
    // Key present on 544 of 568 prod products, always `null`; the other 24 lack
    // it entirely (2026-08-23). So it is neither dead nor a clean tighten —
    // requiring it needs a 24-doc backfill first. CLAUDE.md § "Is a field dead?".
    description: z.string().nullable().optional().meta({ column: true, label: "Description" }),
  }).meta({ label: "Webshop" }),
  // Ordered display list; `images[0]` is the primary image. Every member field
  // is required-but-nullable on purpose: `validateBeforeWrite` writes the RAW
  // doc, so a schema `.default()` never materializes and a writer that omits a
  // field would persist it as absent. Making them required forces the writer to
  // be explicit. The annotation wraps the `.nullable()` (invoice.ts:315's form)
  // — a tag on the outside of a `.nullable()` has silently gone unseen here.
  // ⚠️ NOT DEAD, despite zero rows corpus-wide. 1 of 568 prod products carries
  // the KEY (as `[]`), and the feature behind it ships end to end:
  // `deriveQueryByImages` + the mirror refinement below, api-cloudrun's
  // `services/productImages.ts` and its POST/PATCH/DELETE
  // `/products/{uid}/images` routes, and manager's `ProductImages.tsx`.
  // Nobody has uploaded a product photo yet — that is all the count means.
  // Measured 2026-08-23; CLAUDE.md § "Is a field dead?".
  images: z.array(z.strictObject({
    uuid: z.string(),
    uuid_cutout: z.string().nullable(),
    alt: z.string().max(300).nullable(),
    width: z.number().int().positive().nullable(),
    height: z.number().int().positive().nullable(),
  })).optional(),
  // No `.default([])`, unlike its `query_by_*` siblings above. A default is
  // applied during parse, so it would turn "writer omitted the mirror" into
  // "writer sent an empty mirror" and the refinement below could no longer tell
  // an untouched legacy doc from a drifted write.
  // 0 of 568 prod products carry the KEY (2026-08-23) — one step deader-looking
  // than `images` above, and dead for the same non-reason. Read that note.
  query_by_images: z.array(z.string()).optional(),
  xero_id: XeroId.nullable(),
  // Optional (not `.nullable()`-required) so the ~531 existing product docs
  // validate unchanged before the backfill lands.
  xero_code: z.string().min(1).nullable().optional(),
  xero_tracking_option_id: XeroId.nullable(),
  uid_thread: ThreadId.optional(),
  version: z.int().min(0).default(0),
  created_by: ActorRef.meta({ column: true, label: "Created By" }),
  updated_by: ActorRef.meta({ column: true, label: "Updated By" }),
  ...TimestampFields,
}).refine(
  (p) => p.type !== "rental" || p.stock_method === "none" || p.price.replacement_cents != null,
  {
    message: "price.replacement_cents is required for rental products",
    path: ["price", "replacement_cents"],
  },
).refine(isUncountedIfReplacement, REPLACEMENT_STOCK_METHOD_ISSUE).refine(
  (p) => p.uid_superseded_by !== p.uid,
  { message: "a product cannot be superseded by itself", path: ["uid_superseded_by"] },
).refine(
  (p) => {
    // Skip only when BOTH are absent — that is the ~531 pre-images product
    // docs, which must keep validating unchanged. One side present without the
    // other is precisely the drift this exists to reject, so it is compared
    // (against `[]`), not waved through. `validateBeforeWrite` validates the
    // merged doc, so a legitimate patch always presents both.
    if (p.images === undefined && p.query_by_images === undefined) return true;
    // Multiset comparison, NOT element-wise: `query_by_images` is an
    // `array-contains` index and carries no ordering meaning — `images` is the
    // sole authority on display order. Requiring a specific order here would
    // reject a writer that emitted the same uuids in a different but equally
    // correct arrangement, and would quietly imply the mirror ordered something.
    // Length is compared too, so a duplicate cannot hide behind a matching set.
    const derived = deriveProductImageUuids(p.images).sort();
    const mirror = [...(p.query_by_images ?? [])].sort();
    return mirror.length === derived.length && derived.every((uuid, i) => mirror[i] === uuid);
  },
  {
    // `query_by_images` is a derived mirror, and a stale denorm has cost this
    // codebase before (142 prod ledger denorms went stale because a cascade
    // walked the forward array). This makes drift unrepresentable at the write
    // boundary rather than auditable after the fact.
    //
    // Known gap, by construction: `validateBeforeWrite` strips FieldValue
    // sentinels before parsing, so an `arrayUnion` write of `images` would slip
    // past this. Every writer must build the full array — do not reintroduce a
    // sentinel writer for `images` or `query_by_images`.
    message:
      "query_by_images must hold exactly the uuids in images — every image uuid plus every non-null cutout uuid, no more and no fewer. Order is not compared; images is the authority on display order",
    path: ["query_by_images"],
  },
).meta({
  title: "Product",
  collection: "products",
  displayDefaults: {
    columns: ["name", "type", "tracking_category_name", "tags.name", "components.name", "component_of.name", "alternates.name"],
    filters: { type: ["rental", "sale", "service"], active: [true] },
    sort: { column: "name", direction: "asc" },
  },
});

/** Input type for creating a product. */
export interface CreateProductInputType {
  uid: string;
  name: string;
  active: boolean;
  type: ProductTypeType;
  stock_method: StockMethodType;
  component_only: boolean;
  description: string;
  eligible_delivery: boolean;
  eligible_in_store_pickup: boolean;
  eligible_shipping_ground: boolean;
  eligible_shipping_air: boolean;
  price: {
    /** See {@link ProductPrice.uid_price_formula}. */
    uid_price_formula: string | null;
    /** See {@link ProductPrice.rates}. */
    rates: DatedRate[];
    base_percent?: number | null;
    replacement_cents?: number | null;
    /** Required — see {@link ProductPrice.revenue_ledger_account}. */
    revenue_ledger_account: COACodeType;
    discountable: boolean;
  };
  shipping?: {
    weight: number | null;
    height: number | null;
    width: number | null;
    length: number | null;
    air_hazardous: boolean;
    air_un: number | null;
  };
  alternates?: UidNameRefType[];
  components?: ProductComponent[];
  component_of?: ProductComponent[];
  tags?: UidNameRefType[];
  // NOTE: no `tracking_category_name`. It is a DERIVED denorm of the tracking
  // category's name, and `createProduct` reads it off the category doc it
  // already fetches. Accepting it from the client made it a free-text field
  // shadowing a derived one — a caller could name the category anything, and
  // whatever it sent was persisted unvalidated whenever `uid_tracking_category`
  // was absent. Removing it breaks nobody: the input object strips unknown keys
  // rather than rejecting them, so a client still sending it is simply ignored.
  uid_tracking_category?: string | null;
  /** The `taxes-classes` uid. `null` clears; absent leaves it alone. No `tax_class_name` — it is derived. */
  uid_tax_class?: string | null;
  uid_linked_rental?: string | null;
  uid_linked_replacement?: string | null;
  /** The product's cost rules; absent states none (the type default applies). See {@link Product.cogs}. */
  cogs?: CogsEntryType[];
  webshop: {
    available: boolean;
    description?: string | null;
  };
  /** Retired — see `retiredCreateKey`. Present is a 400. */
  transaction?: never;
  /** Retired — see `retiredCreateKey`. Present is a 400. */
  purchase?: never;
}

/**
 * A key `CreateProductInput` used to carry and no longer does, declared only so
 * a payload still carrying it is REFUSED rather than stripped (api-cloudrun#1269,
 * owner ruling 2 of 2026-10-09).
 *
 * `createProduct` authors no movement and no purchase: the manager creates the
 * product, then runs the existing routes — `POST /transactions` for stock the
 * shop already holds, `POST /purchases` for stock on order — each with its own
 * permission check and contracts. This input is a stripping `z.object`, so a
 * stale client (a manager tab loaded before the change) sending the old blocks
 * would get a 200 and a product with none of the stock it described. Refusing
 * the key turns that into a 400 naming it. Same shape as `retiredKey` in
 * `schemas/booking.ts`, including the OpenAPI meta its comment explains.
 */
function retiredCreateKey(key: "transaction" | "purchase") {
  const why = key === "transaction"
    ? "create the product, then POST /transactions for its opening stock"
    : "create the product, then POST /purchases";
  return z.never({ error: `"${key}" is retired: ${why}` })
    .meta({ type: "null", not: {}, description: `Retired: ${why}. Present is a 400.` })
    .optional();
}

/** Input schema for creating a product. */
export const CreateProductInput: z.ZodType<CreateProductInputType> = z.object({
  uid: FirestoreId,
  name: z.string().min(1).max(200),
  active: z.boolean(),
  type: ProductTypeEnum,
  stock_method: StockMethodEnum,
  component_only: z.boolean(),
  description: z.string(),
  eligible_delivery: z.boolean(),
  eligible_in_store_pickup: z.boolean(),
  eligible_shipping_ground: z.boolean(),
  eligible_shipping_air: z.boolean(),
  price: z.object({
    uid_price_formula: FirestoreId.nullable(),
    rates: z.array(DatedRateInput),
    // See `ProductSchema.price` for why this carries no `.meta()`.
    base_percent: z.number().nullable().optional(),
    replacement_cents: z.int().nullable().optional(),
    revenue_ledger_account: RevenueLedgerAccount,
    discountable: z.boolean(),
  }).superRefine(checkCatalogPrice),
  // Nullable to match storage — see `ProductSchema`. A client that has not
  // measured a dimension sends `null`, which is what makes "unmeasured"
  // enterable rather than collapsing to `0` (core#51).
  shipping: z.object({
    weight: z.number().nullable(),
    height: z.number().nullable(),
    width: z.number().nullable(),
    length: z.number().nullable(),
    air_hazardous: z.boolean(),
    air_un: z.number().nullable(),
  }).optional(),
  // 🔴 **`.optional()`, NOT `.default([])` — the WRITER authors these.**
  //
  // A `.default()` here is not inert the way a stored one is: the route
  // validator returns `result.data`, so it really did materialize into every
  // created product. That made it the de-facto author of four stored keys with
  // no writer naming them — and `CreateProductInputType` has always declared all
  // four `?`, so `z.ZodType<T>`'s one-directional check let the schema and the
  // interface disagree, and every reader in `createProduct` guarded with
  // `|| []` to satisfy the compiler.
  //
  // `createProduct` now states all four at its construction site, which is the
  // same split `UpdateProductInput` below already had. The wire contract is
  // unchanged — a client may still omit them — but the value has ONE author and
  // it is visible at the write.
  //
  // ⚠️ **Ordering, if this is ever revisited:** `ProductSchema` requires all four,
  // so the writer must state them BEFORE these defaults come off, never after.
  alternates: z.array(UidNameRefInput).optional(),
  components: z.array(ComponentInputSchema).optional(),
  component_of: z.array(ComponentInputSchema).optional(),
  tags: z.array(UidNameRefInput).optional(),
  uid_tracking_category: FirestoreId.nullable().optional(),
  uid_tax_class: FirestoreId.nullable().optional(),
  uid_linked_rental: FirestoreId.nullable().optional(),
  uid_linked_replacement: FirestoreId.nullable().optional(),
  cogs: z.array(CogsEntryInput).superRefine(checkCogs).optional(),
  webshop: z.object({
    available: z.boolean(),
    description: z.string().nullable().optional(),
  }),
  transaction: retiredCreateKey("transaction"),
  purchase: retiredCreateKey("purchase"),
}).refine(
  (p) => p.type !== "rental" || p.stock_method === "none" || p.price.replacement_cents != null,
  {
    message: "price.replacement_cents is required for rental products",
    path: ["price", "replacement_cents"],
  },
).refine(isUncountedIfReplacement, REPLACEMENT_STOCK_METHOD_ISSUE);

/** Input type for updating a product. */
export interface UpdateProductInputType {
  uid: string;
  name?: string;
  active?: boolean;
  type?: ProductTypeType;
  stock_method?: StockMethodType;
  component_only?: boolean;
  description?: string;
  eligible_delivery?: boolean;
  eligible_in_store_pickup?: boolean;
  eligible_shipping_ground?: boolean;
  eligible_shipping_air?: boolean;
  price?: {
    /** See {@link ProductPrice.uid_price_formula}. */
    uid_price_formula: string | null;
    /**
     * See {@link ProductPrice.rates}. Required — `price` is a WHOLE-OBJECT
     * replacement, so an omitted key would erase the stored rates.
     */
    rates: DatedRate[];
    base_percent?: number | null;
    replacement_cents?: number | null;
    /**
     * Required — `price` here is a WHOLE-OBJECT replacement, so an update
     * that omitted this erased the stored account. See
     * {@link ProductPrice.revenue_ledger_account}.
     */
    revenue_ledger_account: COACodeType;
    discountable: boolean;
  };
  shipping?: {
    weight: number | null;
    height: number | null;
    width: number | null;
    length: number | null;
    air_hazardous: boolean;
    air_un: number | null;
  };
  alternates?: UidNameRefType[];
  components?: ProductComponent[];
  component_of?: ProductComponent[];
  tags?: UidNameRefType[];
  /**
   * `null` clears the product's tracking category. It is nullable, not merely
   * optional, because "absent" already means "leave it alone" on a patch input —
   * without a null there is no wire value for un-assign at all, and the clear
   * half of the service's tracking branch is unreachable. Clearing also nulls
   * `xero_tracking_option_id` and unsets `tracking_category_name`.
   */
  uid_tracking_category?: string | null;
  /** The `taxes-classes` uid. `null` clears; absent leaves it alone. No `tax_class_name` — it is derived. */
  uid_tax_class?: string | null;
  uid_linked_rental?: string;
  uid_linked_replacement?: string;
  /**
   * The WHOLE cost-rule array (a replacement, never merged). `null` clears it —
   * the writer DELETES the key, since storage is absent-only — and absent
   * leaves it alone.
   */
  cogs?: CogsEntryType[] | null;
  /**
   * Fold this product into another. `null` clears the tombstone (the writer
   * deletes the key); absent leaves it alone. The writer deactivates the
   * product and runs `validateSupersession`.
   */
  uid_superseded_by?: string | null;
  webshop?: {
    available: boolean;
    description?: string | null;
  };
  version: number;
}

/** Input schema for updating a product. */
export const UpdateProductInput: z.ZodType<UpdateProductInputType> = z.object({
  uid: FirestoreId,
  name: z.string().min(1).max(200).optional(),
  active: z.boolean().optional(),
  type: ProductTypeEnum.optional(),
  stock_method: StockMethodEnum.optional(),
  component_only: z.boolean().optional(),
  description: z.string().optional(),
  eligible_delivery: z.boolean().optional(),
  eligible_in_store_pickup: z.boolean().optional(),
  eligible_shipping_ground: z.boolean().optional(),
  eligible_shipping_air: z.boolean().optional(),
  price: z.object({
    uid_price_formula: FirestoreId.nullable(),
    rates: z.array(DatedRateInput),
    // See `ProductSchema.price` for why this carries no `.meta()`.
    base_percent: z.number().nullable().optional(),
    replacement_cents: z.int().nullable().optional(),
    revenue_ledger_account: RevenueLedgerAccount,
    // No `taxes`: product-level tax refs were retired (api-cloudrun#993); the
    // class catalog (`uid_tax_class`) decides a line's tax.
    discountable: z.boolean(),
  }).superRefine(checkCatalogPrice).optional(),
  shipping: z.object({
    weight: z.number().nullable(),
    height: z.number().nullable(),
    width: z.number().nullable(),
    length: z.number().nullable(),
    air_hazardous: z.boolean(),
    air_un: z.number().nullable(),
  }).optional(),
  alternates: z.array(UidNameRefInput).optional(),
  components: z.array(ComponentInputSchema).optional(),
  component_of: z.array(ComponentInputSchema).optional(),
  tags: z.array(UidNameRefInput).optional(),
  uid_tracking_category: FirestoreId.nullable().optional(),
  uid_tax_class: FirestoreId.nullable().optional(),
  uid_linked_rental: FirestoreId.optional(),
  uid_linked_replacement: FirestoreId.optional(),
  cogs: z.array(CogsEntryInput).superRefine(checkCogs).nullable().optional(),
  uid_superseded_by: FirestoreId.nullable().optional(),
  webshop: z.object({
    available: z.boolean(),
    description: z.string().nullable().optional(),
  }).optional(),
  version: z.int().min(0),
}).refine((p) => p.uid_superseded_by !== p.uid, {
  message: "a product cannot be superseded by itself",
  path: ["uid_superseded_by"],
});
