/**
 * Payable line prices for fixtures (api-cloudrun `one-document-model` Phase 2).
 *
 * A flat payable line states its GROSS in `price.stated_cents` (required since
 * core beta B) and its net in `amount_cents`, and its `price` carries the money
 * `priceDocument`'s stated-total arm derives from them. Built here from the net
 * and the discount cents so a fixture cannot state money its own amount
 * disagrees with — the schema refuses that, and a hand-spelled set per fixture
 * is how one would.
 *
 * ⚠️ The money is computed by the rule, not by `priceStatedTotalLine`, so a
 * fixture built here can still catch a regression in the pricer.
 */
import {
  buildSupplierSnapshot,
  type DiscountType,
  type PriceFormulaRef,
  type PriceModifierType,
  type Purchase,
  type PurchaseBill,
  type PurchaseRentalItem,
  PurchaseRentalItemSchema,
  type PurchaseReplacementItem,
  PurchaseReplacementItemSchema,
  type PurchaseSaleItem,
  PurchaseSaleItemSchema,
  type PurchaseServiceItem,
  PurchaseServiceItemSchema,
  type SupplierSnapshotType,
  type TierCountType,
} from "../../src/schemas/mod.ts";
import { getTestDoc } from "../../src/schemas/testing.ts";
import { canonicalChargeWindows } from "../../src/utils/dates.ts";
import { priceFormulaRefOf } from "../../src/utils/price-formulas.ts";
import { VISION } from "./formulas.ts";
import { tsAt } from "./timestamp.ts";

/** A supplier snapshot of a top-level organization. */
export function supplierSnapshot({ uid, name }: { uid: string; name: string }): SupplierSnapshotType {
  return buildSupplierSnapshot({ uid, path: [{ uid, name, level: "organization" }] });
}

/** The Fixed formula snapshot every flat payable line carries. */
export const FIXED_REF: PriceFormulaRef = { uid: "FixedFormula00000000", name: "Fixed", basis: "flat" };

/**
 * A PURCHASE line price for a stated net of `amountCents`: every key stated
 * (ruling 204) — `stated_cents` `null` on a time line, `replacement_cents`
 * `null` unless a subrent test states one.
 */
export function payablePrice(
  amountCents: number,
  opts: { discount?: DiscountType | null; taxes?: PriceModifierType[]; formula?: PriceFormulaRef } = {},
) {
  const replacement_cents: number | null = null;
  return { ...payableDocPrice(amountCents, opts), replacement_cents };
}

/**
 * A BILL or CREDIT line price — {@link payablePrice} without `replacement_cents`,
 * which only a purchase line carries (the strict document arm refuses it).
 */
export function payableDocPrice(
  amountCents: number,
  opts: { discount?: DiscountType | null; taxes?: PriceModifierType[]; formula?: PriceFormulaRef } = {},
) {
  const discount = opts.discount ?? null;
  const taxes = opts.taxes ?? [];
  const formula = opts.formula ?? FIXED_REF;
  return {
    price_formula: formula,
    rates: [],
    discount,
    taxes,
    // The meter's own output (ruling 108): a flat line's one tier; a time line
    // states its own counts where it has any.
    counts: formula.basis === "time" ? ([] satisfies TierCountType[]) : [{ rate_key: "flat", num: 1, den: 1 }] satisfies TierCountType[],
    // A time line states no gross: `null`, never absent (ruling 204).
    stated_cents: formula.basis === "time" ? null : amountCents + (discount?.amount_cents ?? 0),
    subtotal_cents: amountCents + (discount?.amount_cents ?? 0),
    subtotal_discounted_cents: amountCents,
    total_cents: amountCents + taxes.reduce((sum, t) => sum + t.amount_cents, 0),
  };
}

/** The three keys {@link withPayableMoney} reads, which every payable arm states. */
interface PayableMoneyLine {
  amount_cents?: number | null;
  price?: { discount?: DiscountType | null; taxes?: PriceModifierType[]; price_formula?: PriceFormulaRef };
}

/**
 * A fixture line with its price money restated from its own `amount_cents` —
 * applied LAST in a builder, after the caller's overrides, so an override of
 * the amount or the discount cannot leave the money stale. A line with no
 * `price` is returned as it is (a test dropping the key on purpose).
 */
export function withPayableMoney<T extends PayableMoneyLine>(line: T): T {
  const l: PayableMoneyLine = line;
  if (!l.price) return line;
  const discount = l.price.discount ?? null;
  const taxes = l.price.taxes ?? [];
  const formula = l.price.price_formula ?? FIXED_REF;
  const money = payableDocPrice(l.amount_cents ?? 0, { discount, taxes, formula });
  // `Object.assign` types as `{} & T & {price}`, which is a T; a spread of a generic T is not.
  return Object.assign({}, line, {
    price: {
      ...l.price,
      stated_cents: money.stated_cents,
      subtotal_cents: money.subtotal_cents,
      subtotal_discounted_cents: money.subtotal_discounted_cents,
      total_cents: money.total_cents,
    },
  });
}

/** The store endpoint every default purchase pair names (one-document-model Phase 3). */
export const STORE_ENDPOINT = {
  uid: null,
  address: {
    city: "Chicago",
    country_name: "United States",
    full: "1234 W Store St, Chicago, Illinois 60612, United States",
    name: "CFS",
    postcode: "60612",
    region: "IL",
    street: "1234 W Store St",
  },
  instructions: null,
  contact: null,
};

/**
 * A purchase destination pair's `dates`, in the ORDER's shape (api-cloudrun#1469):
 * possession `delivery_start` → `collection_start`, each `*_end` following its
 * start, one charge window over possession and `days_active` counted (no
 * holidays) — what the API's `set_possession` + `reset_windows` writes. A `null`
 * end is a standing hire: no collection bound and no window. The `_fs` mirrors
 * are fixture timestamps from {@link tsAt}, so a schema parse sees a consistent pair.
 */
export function hireDates(window: { start: string; end: string | null } | null) {
  const start = window?.start ?? null;
  const end = window?.end ?? null;
  const at = (iso: string | null) => (iso === null ? null : tsAt(iso));
  const days_active: number | null = null;
  const dates = {
    delivery_start: start,
    delivery_start_fs: at(start),
    delivery_end: start,
    delivery_end_fs: at(start),
    collection_start: end,
    collection_start_fs: at(end),
    collection_end: end,
    collection_end_fs: at(end),
    days_active,
    charge_windows: start !== null && end !== null ? [{ start, end }] : null,
  };
  return canonicalChargeWindows(dates, []);
}

/**
 * A purchase destination pair at the store: `collection` is the store too when
 * the pair carries a hire window (a subrent goes back), else `null`.
 */
export function purchasePair(uid: string, window: { start: string; end: string | null } | null = null) {
  return {
    uid,
    dates: hireDates(window),
    delivery: STORE_ENDPOINT,
    collection: window ? STORE_ENDPOINT : null,
    exchange: null,
  };
}

/**
 * A TIME-shaped payable price (month and week rates under the Vision formula), for
 * the cases that keep the ruleset's time branches covered.
 */
export const TIME_PRICE = {
  ...payablePrice(0, { formula: priceFormulaRefOf(VISION) }),
  rates: [{ rate_key: "month", amount_cents: 15750 }, { rate_key: "week", amount_cents: 4500 }],
};

/**
 * A destination pair at the store for a RECEIVABLE document: {@link purchasePair}'s
 * twin, with the hire window stated the same way. `collection` is the store too
 * when there is a window.
 */
export function receivablePair(
  uid: string,
  window: { start: string; end: string | null } | null = null,
  over: Record<string, unknown> = {},
) {
  return { ...purchasePair(uid, window), ...over };
}

/** A destination divider row for a purchase (`path: [uid]`). */
export function purchaseDivider(uid: string, name = "Chicago") {
  return { uid, type: "destination" as const, name, path: [uid], description: "" };
}

/**
 * {@link purchaseDivider} as a bill or supplier credit carries it, at `path`
 * under its purchase divider: a billing destination divider states
 * `path_extension_for`, `null` off a date-extension section (ruling 204).
 */
export function billDivider(uid: string, path: string[], name = "Chicago") {
  return { ...purchaseDivider(uid, name), path, path_extension_for: null };
}

/**
 * A supplier credit's rows as its writer stores them: every LINE row states
 * `reverses_billing` (ruling 84, beta B), `true` unless the row already says
 * otherwise — the writer's R4 answer for a line placed on a purchase line — and
 * both back-pointers, `null` unless the row names a bill row (ruling 204 Q2).
 */
export function asCreditRows<R extends { type: string }>(rows: readonly R[]): R[] {
  return rows.map((r) =>
    r.type === "purchase" || r.type === "destination" || r.type === "group" || r.type === "billing"
      ? r
      : { uid_billing: null, path_billing_item: null, reverses_billing: true, ...r }
  );
}

// ── Purchase line fixtures ───────────────────────────────────────────

/** The purchase line arms {@link payableLine} builds, by type. */
interface PayableLineByType {
  sale: PurchaseSaleItem;
  rental: PurchaseRentalItem;
  service: PurchaseServiceItem;
  replacement: PurchaseReplacementItem;
}

/** The default pair a {@link payableLine} sits under when the caller names none. */
export const DEFAULT_PAYABLE_PAIR = "9a1b2c3d-0000-4000-8000-0000000000d1";

/**
 * What every arm's seed states: a flat price at zero (the stated gross and the
 * meter's `[flat 1/1]` are cross-field refines, which the structural seed cannot
 * derive), keyed by the arm's product.
 */
function seedBase(uid: string, pair: string, ledger_account: number) {
  return { uid, path: [pair, uid], ledger_account, amount_cents: 0, price: payablePrice(0) };
}

const SEED: { [K in keyof PayableLineByType]: { uid: string; build: (pair: string) => PayableLineByType[K] } } = {
  sale: {
    uid: "testprod000000000001",
    build: (pair) => getTestDoc(PurchaseSaleItemSchema, seedBase("testprod000000000001", pair, 1999)),
  },
  rental: {
    uid: "testprod000000000002",
    build: (pair) => getTestDoc(PurchaseRentalItemSchema, seedBase("testprod000000000002", pair, 5100)),
  },
  service: {
    uid: "custom-0b9e2f4a-0000-4000-8000-000000000003",
    build: (pair) => getTestDoc(PurchaseServiceItemSchema, seedBase("custom-0b9e2f4a-0000-4000-8000-000000000003", pair, 5300)),
  },
  replacement: {
    uid: "testprod000000000004",
    build: (pair) =>
      getTestDoc(PurchaseReplacementItemSchema, {
        ...seedBase("testprod000000000004", pair, 5300),
        out_of_service: [{ uid: "testoos0000000000001", quantity: 1 }],
      }),
  },
};

/**
 * ONE purchase line builder for every payable test (7a): a valid SEED for the
 * arm from its schema (`getTestDoc`, so a new required key reaches every
 * fixture with no edit here), the product keying rule (`uid` names the product
 * — or is `custom-` on a service — and `path` is `[pair, uid]`), then the
 * caller's overrides, then the money restated from the line's own amount
 * ({@link withPayableMoney}).
 *
 * ⚠️ **The overrides are NOT re-parsed**, on purpose: negative tests build a
 * line the schema must refuse. Only the seed is guaranteed valid.
 *
 * @param type - The arm
 * @param over - Field overrides; an override of `uid` re-keys `path` unless `path` is given too
 * @param pair - The destination divider the line sits under
 */
export function payableLine<K extends keyof PayableLineByType>(
  type: K,
  over: Partial<PayableLineByType[K]> = {},
  pair: string = DEFAULT_PAYABLE_PAIR,
): PayableLineByType[K] {
  const seed = SEED[type];
  const uid = typeof over.uid === "string" ? over.uid : seed.uid;
  const base = seed.build(pair);
  return withPayableMoney({ ...base, uid, path: [pair, uid], ...over });
}

/** The `getTestDoc` overrides a purchase needs: the cross-field rules the walker cannot derive (`tests/testing.test.ts`). */
export const PURCHASE_OVERRIDES: Pick<Purchase, "query_by_products" | "query_by_item_types" | "items"> = {
  query_by_products: ["AAAAAAAAAAAAAAAAAAAA"],
  query_by_item_types: ["sale"],
  items: [{
    uid: "00000000-0000-4000-8000-000000000000",
    type: "destination",
    name: "A",
    path: ["00000000-0000-4000-8000-000000000000"],
    description: "",
  }, {
    type: "sale",
    uid: "AAAAAAAAAAAAAAAAAAAA",
    path: ["00000000-0000-4000-8000-000000000000", "AAAAAAAAAAAAAAAAAAAA"],
    name: "A",
    description: "",
    zero_priced: null,
    uid_tax_class: "AAAAAAAAAAAAAAAAAAAA",
    quantity: 1,
    amount_cents: 0,
    // The stated-total money at amount 0 (one-document-model Phase 2).
    price: {
      price_formula: { uid: "AAAAAAAAAAAAAAAAAAAA", name: "A", basis: "flat" },
      rates: [],
      discount: null,
      taxes: [],
      // The flat meter's one tier (ruling 108), a cross-field refine.
      counts: [{ rate_key: "flat", num: 1, den: 1 }],
      stated_cents: 0,
      replacement_cents: null,
      subtotal_cents: 0,
      subtotal_discounted_cents: 0,
      total_cents: 0,
    },
    ledger_account: 1999,
    uid_tracking_category: null,
    landed_costs: [],
    // Every key stated (ruling 204): arrays replace wholesale, so the line is whole.
    quantity_per_parent: null,
    uid_tax_class_override: null,
  }],
};

/** The `getTestDoc` overrides a purchase bill needs: the cross-field rules the walker cannot derive (`tests/testing.test.ts`). */
export const PURCHASE_BILL_OVERRIDES: Pick<PurchaseBill, "query_by_purchases" | "number_purchases" | "items"> = {
  query_by_purchases: ["AAAAAAAAAAAAAAAAAAAA"],
  number_purchases: [1],
  items: [{
    uid: "AAAAAAAAAAAAAAAAAAAA",
    type: "purchase",
    name: "PO-1",
    path: ["AAAAAAAAAAAAAAAAAAAA"],
    description: "",
  }, {
    // Directly under the purchase divider: a bill's `destinations` has no
    // minimum, so the walker builds none, and a line needs no pair to sit here.
    type: "sale",
    uid: "AAAAAAAAAAAAAAAAAAAB",
    path: ["AAAAAAAAAAAAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAB"],
    name: "A",
    description: "",
    zero_priced: null,
    uid_tax_class: "AAAAAAAAAAAAAAAAAAAA",
    // A catalog line's uid IS its product's (W4K), so the product is the row uid.
    quantity: 1,
    amount_cents: 0,
    price: {
      price_formula: { uid: "AAAAAAAAAAAAAAAAAAAA", name: "A", basis: "flat" },
      rates: [],
      discount: null,
      taxes: [],
      counts: [{ rate_key: "flat", num: 1, den: 1 }],
      stated_cents: 0,
      subtotal_cents: 0,
      subtotal_discounted_cents: 0,
      total_cents: 0,
    },
    ledger_account: 1999,
    uid_tracking_category: null,
    // Every key stated (ruling 204): arrays replace wholesale, so the line is whole.
    quantity_per_parent: null,
    uid_tax_class_override: null,
    xero_line_id: null,
    path_source_item: null,
    units_from: null,
    substituted_for: [],
    exchanged_for: [],
  }],
};
