/**
 * **Which frozen field classes an edit of a billing document would change** —
 * the one judge, for an invoice and a bill (billing rulings 280, 299). It reads
 * `INVOICE_FIELD_FREEZE` (`../schemas/invoice.ts`) through `invoiceFieldIsFrozen`, so
 * what a settled document refuses is the table's answer and never this module's:
 * on both sides its date and its line money, and on an invoice its counterparty
 * and its accounts too. {@link assertBillingEdit} is the refusal every writer throws.
 *
 * 🔴 **Compared by VALUE, never by key presence.** The manager sends whole
 * documents, so an unchanged date, counterparty or line rides beside the one
 * field that moved, and a presence test would refuse every echo.
 *
 * ```ts
 * import { assertBillingEdit, frozenBillingChanges } from "@cfs/core/utils/billing-freeze";
 * ```
 *
 * @module
 */
import {
  INVOICE_FIELD_CLASSES,
  INVOICE_FIELD_FREEZE,
  type InvoiceFieldClass,
  type InvoiceStatusType,
  type Side,
  SIDE_CONTRACTS,
} from "../schemas/mod.ts";
import { ACTION_SIDES, DocumentActionRefusal } from "./document-actions.ts";
import { type FreezableBillingDocuments, invoiceFieldIsFrozen } from "./invoices.ts";
import { pairItemsAcrossRebuild, type PathedItem } from "./item-pairing.ts";
import { sameSharedValue } from "./shared-fields.ts";

/** A stored billing document, as the judge reads it: the freeze's own facts and the rows. */
export type FreezableBilling<S extends Side> = FreezableBillingDocuments[S] & { items: readonly PathedItem[] };

/** A billing line's money surface. */
interface MoneyLine {
  quantity?: number;
  price: {
    rates?: readonly { rate_key: string; amount_cents: number }[] | null;
    base_percent?: number | null;
    subtotal_cents: number;
    subtotal_discounted_cents: number;
    total_cents: number;
    stated_cents?: number | null;
    discount?: { rate: number; type: string; amount_cents?: number } | null;
    taxes?: readonly { uid: string; type: string; rate: number; amount_cents: number }[] | null;
  };
}

/** A rate is 4dp: two equal at that precision are one rate. */
const rate4 = (rate: number | null | undefined): number | null => rate == null ? null : Math.round(rate * 10_000);

/**
 * Does a billing line's Xero body depend on whether its money is STATED or rated
 * (`SIDE_CONTRACTS.xero_line_money`)? An invoice line sends a unit amount and a
 * discount rate when rated and an exact split when stated, so switching one at the
 * same total still changes the settled document. A bill line is a split either way.
 */
const statedReachesXero = (side: Side): boolean => {
  const { rate, stated } = SIDE_CONTRACTS[side].xero_line_money.billing;
  return rate !== stated;
};

/** What a line charges, whole cents and 4dp rates, its two lists in a fixed order. */
function moneyOf(side: Side, { quantity, price }: MoneyLine) {
  const by = <T>(list: readonly T[] | null | undefined, k: (t: T) => string): T[] =>
    [...(list ?? [])].sort((a, b) => k(a) < k(b) ? -1 : k(a) > k(b) ? 1 : 0);
  return {
    quantity: quantity ?? 0,
    rates: by(price.rates, (r) => r.rate_key).map((r) => [r.rate_key, r.amount_cents]),
    base_percent: rate4(price.base_percent),
    stated: statedReachesXero(side) ? price.stated_cents ?? null : null,
    money: [price.subtotal_cents, price.subtotal_discounted_cents, price.total_cents],
    discount: price.discount == null ? null : [price.discount.type, rate4(price.discount.rate), price.discount.amount_cents ?? null],
    taxes: by(price.taxes, (t) => t.uid).map((t) => [t.uid, t.type, rate4(t.rate), t.amount_cents]),
  };
}

/**
 * **Do two item arrays charge exactly the same money?** Keyed by `path`, so a
 * reorder agrees and a move does not: a path is the row's identity, so a moved
 * line is one removed and one added. Any added or removed line disagrees.
 */
export function billingLineMoneyAgrees(side: Side, stored: readonly PathedItem[], next: readonly PathedItem[]): boolean {
  const priced = (rows: readonly PathedItem[]) =>
    new Map(rows.filter((r) => (r as Partial<MoneyLine>).price != null).map((r) => [(r.path ?? []).join("/"), moneyOf(side, r as unknown as MoneyLine)]));
  const a = priced(stored);
  const b = priced(next);
  return a.size === b.size && [...a].every(([k, money]) => b.has(k) && sameSharedValue(money, b.get(k)));
}

/** Two document-level values are one: a snapshot naming a `uid` is compared by it, anything else by value. */
function sameField(a: unknown, b: unknown): boolean {
  const uid = (v: unknown) => (v as { uid?: unknown } | null | undefined)?.uid;
  return uid(a) !== undefined && uid(b) !== undefined ? uid(a) === uid(b) : sameSharedValue(a, b);
}

/**
 * **The frozen classes `next` would change on `stored`**, in class order; empty
 * when the edit may be made. Only what `next` states is judged, so a caller may
 * pass an update input, or the document it would store.
 *
 * Lines are paired across the rebuild (`pairItemsAcrossRebuild`), so a moved row
 * is compared with the row it was. A NEW row changes no class but the money.
 * Pass rows already PRICED: their money is compared as stored.
 */
export function frozenBillingChanges<S extends Side>(
  side: S,
  stored: FreezableBilling<S>,
  next: { items?: readonly PathedItem[] },
): InvoiceFieldClass[] {
  const classes = INVOICE_FIELD_CLASSES.filter((cls) => invoiceFieldIsFrozen(side, stored, cls));
  if (classes.length === 0) return [];
  const pairs: [object, object][] = [];
  if (next.items !== undefined) {
    const { forward } = pairItemsAcrossRebuild(next.items, stored.items);
    for (const row of next.items) {
      const prior = "price" in row ? forward.get(row) : undefined;
      if (prior !== undefined) pairs.push([prior, row]);
    }
  }
  const valueOf = (o: object, k: string) => (o as Record<string, unknown>)[k];
  return classes.filter((cls) => {
    if (cls === "line_money") return next.items !== undefined && !billingLineMoneyAgrees(side, stored.items, next.items);
    return INVOICE_FIELD_FREEZE[cls].members[side].some((member) =>
      (valueOf(next, member) !== undefined && !sameField(valueOf(stored, member), valueOf(next, member))) ||
      pairs.some(([was, row]) => !sameSharedValue(valueOf(was, member), valueOf(row, member)))
    );
  });
}

/** What each class is called in {@link frozenBillingMessage}. */
const CLASS_NAMES: Readonly<Record<InvoiceFieldClass, (side: Side) => string>> = {
  counterparty: (side) => ACTION_SIDES[side].nouns.counterparty,
  date: () => "date",
  line_money: () => "line amounts",
  ledger_account: () => "accounts",
  tracking: () => "tracking categories",
  text: () => "text",
};

/** Why an edit changing `classes` is refused, for the operator. */
export function frozenBillingMessage(side: Side, doc: { status: InvoiceStatusType }, classes: readonly InvoiceFieldClass[]): string {
  const { nouns } = ACTION_SIDES[side];
  const names = classes.map((cls) => CLASS_NAMES[cls](side)).join(", ");
  return doc.status === "void"
    ? `the ${nouns.billing} is void, so its ${names} cannot change`
    : `the ${nouns.billing} has a payment or ${nouns.credit} on it, so its ${names} cannot change; ` +
      `take that off first, or void the ${nouns.billing} and make a new one`;
}

/**
 * **Refuse an edit that would change a frozen field class of an invoice or a
 * bill** ({@link frozenBillingChanges}). The billing twin of `assertInitiatorEdit`:
 * apart from `assertBillingAction` because it judges the edited document and not
 * an offer. Operator routes only; pass the document as it would be stored, priced.
 *
 * @throws DocumentActionRefusal naming every frozen class the edit changes.
 */
export function assertBillingEdit<S extends Side>(
  side: S,
  stored: FreezableBilling<S> & { number: number },
  next: { items?: readonly PathedItem[] },
): void {
  const classes = frozenBillingChanges(side, stored, next);
  if (classes.length === 0) return;
  throw new DocumentActionRefusal("edit_items", `${ACTION_SIDES[side].nouns.billing} ${stored.number}: ${frozenBillingMessage(side, stored, classes)}`);
}
