/**
 * **What an initiator's edit or cancel does to a billing document as a whole** —
 * one rule per question, for an invoice and a bill (billing rulings 261, 263,
 * 264, 268, 298, 300). The rows and pairs are the scoped sync's
 * (`syncScopedDestinations`, `./invoices.ts`); this module answers the rest:
 *
 * - {@link syncInitiatorToBilling} — one document's rows, pairs and head after an edit.
 * - {@link mergeBillingHead} — which document fields follow the initiator.
 * - {@link emptiedBilling} — a sync left it billing nothing.
 * - {@link cancelOnBilling} — its initiator was canceled.
 * - {@link resyncRefusal} — may an operator discard its overrides.
 * - {@link initiatorTakesBillingProjection} — may a line only billing carries reach
 *   the initiator's custody document.
 *
 * Pure. A void is the writer's: it keeps the document's lines and totals as the
 * record of what was voided. Every arm that would void asks the operator's
 * credit rule first (`voidStrandsCreditRefusal`, api-cloudrun#1594 item 2), and
 * returns `{ outcome: "refuse" }` where an operator's void would be refused, so
 * no writer voids where an operator could not.
 *
 * ```ts
 * import { cancelOnBilling, emptiedBilling, syncInitiatorToBilling } from "@cfs/core/utils/billing-sync";
 * ```
 *
 * @module
 */
import {
  BOOKS_NOTHING_ORDER_STATUSES,
  type InitiatorStatus,
  INVOICE_FIELD_FREEZE,
  type Invoice,
  type InvoiceStatusType,
  type Order,
  type Purchase,
  type PurchaseBill,
  type Side,
  TERMINAL_ORDER_STATUSES,
} from "../schemas/mod.ts";
import {
  ACTION_SIDES,
  billingHoldsLines,
  type BillingOfferDocuments,
  type CreditableContext,
  voidStrandsCreditRefusal,
} from "./document-actions.ts";
import {
  billingIsLive,
  computeInvoiceItemPaths,
  computePurchaseDocumentItemPaths,
  invoiceIsFrozen,
  type InvoiceItem,
  type InvoiceSettledTotals,
  orderInvoiceSharedFields,
  type OrderInvoiceFieldSync,
  removeOrderScopedItems,
  syncOrderDestinationScope,
  syncOrderDestinationsSelective,
} from "./invoices.ts";
import { purchaseBillSharedFields, syncPurchaseDestinationScope } from "./purchase-documents.ts";
import { deriveProjectionCollection, mergeSharedFields, sameSharedValue, type SharedField } from "./shared-fields.ts";

// ── The document's own fields (261) ──────────────────────────────────

/** @see {@link mergeBillingHead} */
export interface BillingHeadMerge {
  /** The document keys to write, with their merged values. Empty when nothing follows. */
  head: Record<string, unknown>;
  /** The counterparty would have followed, and was kept: an issued document keeps the Xero contact it was sent under. */
  counterparty_kept: boolean;
}

/**
 * **The document fields a billing document takes from its initiator's edit** —
 * the three-way rule on the subject, the reference and the counterparty, with one
 * exception on both sides: a document Xero holds past draft KEEPS its
 * counterparty when following would change the Xero contact, so re-addressing
 * it stays an operator's act.
 *
 * @param fields - The side's shared document fields (`orderInvoiceSharedFields().doc`, `purchaseBillSharedFields().doc`)
 */
export function mergeBillingHead(
  side: Side,
  fields: readonly SharedField[],
  prev: object,
  next: object,
  billing: object & { status: string; xero_id: string | null },
): BillingHeadMerge {
  const followed = fields.filter((f) => f.kind === "propagated" || f.kind === "atom");
  const merged = mergeSharedFields<object>(followed, prev, next, billing).merged as Record<string, unknown>;
  const stored = billing as unknown as Record<string, unknown>;
  const head: Record<string, unknown> = {};
  for (const key of new Set(followed.map((f) => f.path.split(".")[0]))) {
    // A key the initiator no longer states is stored `null`: a write refuses `undefined`.
    if (!sameSharedValue(merged[key], stored[key])) head[key] = merged[key] ?? null;
  }
  const moved = INVOICE_FIELD_FREEZE.counterparty.members[side].filter((key) => key in head);
  const contact = ACTION_SIDES[side].counterparty;
  if (moved.length === 0 || billing.status === "draft" || !billing.xero_id || contact({ ...billing, ...head }) === contact(billing)) {
    return { head, counterparty_kept: false };
  }
  for (const key of moved) delete head[key];
  return { head, counterparty_kept: true };
}

// ── Left billing nothing (263, 298) ──────────────────────────────────

/**
 * Void the document, or keep it as it stands and report it: Xero ignores an
 * empty `LineItems`, so it is never stored empty. Or REFUSE the write: voiding
 * it would strand a credit, which an operator's void refuses too.
 */
export type EmptiedBilling =
  | { outcome: "void" | "keep" }
  | { outcome: "refuse"; refusal: string };

/**
 * **Does a sync leave this billing document billing nothing?** It held a line
 * before and holds none after. The one test {@link emptiedBilling} makes, for a
 * caller that must know before it has read the context a void needs.
 */
export function leavesBillingEmpty(
  billing: { items: readonly { type: string }[] },
  synced: readonly { type: string }[],
): boolean {
  return billingHoldsLines(billing.items) && !billingHoldsLines(synced);
}

/**
 * **What happens to a billing document a sync leaves billing nothing**, or `null`
 * when it still bills something (or billed nothing before,
 * {@link leavesBillingEmpty}). It is VOIDED; a bill LINKED to the supplier's own
 * document in Xero is kept, because CFS voids no document it did not write (298;
 * `KEPT_SEPARATE.linked_bill_never_voided`). A void that would strand a credit
 * is REFUSED, by the operator's rule (`voidStrandsCreditRefusal`): the edit
 * refuses, it does not skip.
 *
 * A line the warehouse handled does not go with its initiator line (ruling 341),
 * so a document billing one is not empty.
 *
 * @param ctx - Every credit naming the document and every initiator it bills,
 *   with the initiator's POST-write rows. `null` only where the caller read none
 *   because the document cannot be voided here (a LINKED bill); reaching the
 *   void arm with `null` THROWS, because a credit missed is a void wrongly allowed.
 */
export function emptiedBilling<S extends Side>(
  side: S,
  billing: BillingOfferDocuments[S],
  synced: readonly { type: string }[],
  ctx: CreditableContext<S> | null,
): EmptiedBilling | null {
  if (!leavesBillingEmpty(billing, synced)) return null;
  if (ACTION_SIDES[side].authorship(billing) === "linked") return { outcome: "keep" };
  if (ctx === null) {
    throw new Error(`emptiedBilling: ${ACTION_SIDES[side].nouns.billing} ${billing.uid} would be voided, and its void context was not read`);
  }
  const refusal = voidStrandsCreditRefusal(side, billing, ctx);
  return refusal === null ? { outcome: "void" } : { outcome: "refuse", refusal };
}

// ── One document after an initiator edit (261, 263) ─────────────────

/** The documents the billing sync reads and writes, per side. */
export interface BillingSyncDocuments {
  receivable: { initiator: Order; billing: Invoice; row: Invoice["items"][number]; pair: Invoice["destinations"][number] };
  payable: { initiator: Purchase; billing: PurchaseBill; row: PurchaseBill["items"][number]; pair: PurchaseBill["destinations"][number] };
}

/**
 * **What {@link syncInitiatorToBilling} needs to know about a SIDE** — every
 * per-side difference of the per-document loop, as a cell (ruling 84: per-side
 * data, one engine). Read only through {@link BILLING_SYNC_SIDES}.
 */
export interface BillingSyncSide<S extends Side> {
  /** The scope divider's `type`: the initiator's block is the rows under it. */
  scopeType: "order" | "purchase";
  /** The shared document fields (subject, reference, counterparty, …), read off the two schemas. */
  docFields(): readonly SharedField[];
  /** The scoped three-way sync of the block's rows and the document's pairs, parts followed. */
  syncScope(
    prev: BillingSyncDocuments[S]["initiator"],
    next: BillingSyncDocuments[S]["initiator"],
    scoped: readonly BillingSyncDocuments[S]["row"][],
    destinations: readonly BillingSyncDocuments[S]["pair"][],
    mode: OrderInvoiceFieldSync,
  ): { items: BillingSyncDocuments[S]["row"][]; destinations: BillingSyncDocuments[S]["pair"][] };
  /**
   * The pairs of a document with NO block for this initiator, or `null` when such
   * a document is not the initiator's (`KEPT_SEPARATE.billing_without_initiator_divider`).
   */
  withoutScope(
    prev: BillingSyncDocuments[S]["initiator"],
    next: BillingSyncDocuments[S]["initiator"],
    destinations: readonly BillingSyncDocuments[S]["pair"][],
    mode: OrderInvoiceFieldSync,
  ): BillingSyncDocuments[S]["pair"][] | null;
  /** The document's canonical paths, at its own divider levels. */
  itemPaths(rows: BillingSyncDocuments[S]["row"][]): BillingSyncDocuments[S]["row"][];
  /** Head keys whose move re-prices the document (`KEPT_SEPARATE.billing_reprices_on_head_change`). */
  pricingHeadKeys: readonly string[];
}

/**
 * The receivable side. An invoice without its order's divider (one written
 * before dividers) still takes the order's pairs, pair-only; each in-scope leg
 * is settled on no rows, since none hangs under it (billing ruling 266).
 */
const RECEIVABLE_BILLING_SYNC: BillingSyncSide<"receivable"> = {
  scopeType: "order",
  docFields: () => orderInvoiceSharedFields().doc,
  syncScope: (prev, next, scoped, destinations, mode) => {
    const scope = syncOrderDestinationScope(prev, next, [...scoped], [...destinations], next.uid, mode);
    return { items: scope.scopedItems, destinations: scope.destinations };
  },
  withoutScope: (prev, next, destinations, mode) => {
    // No order divider, so no date-extension section can hang under one.
    const synced = syncOrderDestinationsSelective(prev.destinations, next.destinations, [...destinations], next.uid, new Set(), mode);
    const stored = new Map(destinations.map((pair) => [pair.uid, pair] as const));
    return synced.destinations.map((pair) =>
      pair.uid_source === next.uid ? deriveProjectionCollection(pair, stored.get(pair.uid), []) : pair
    );
  },
  itemPaths: computeInvoiceItemPaths,
  // Tax resolves from these, so their move re-prices an invoice.
  pricingHeadKeys: ["counterparty", "tax_exempt", "uid_store"] satisfies readonly (keyof Invoice)[],
};

/** The payable side. A bill is tax-exempt, and always built under its purchase's divider. */
const PAYABLE_BILLING_SYNC: BillingSyncSide<"payable"> = {
  scopeType: "purchase",
  docFields: () => purchaseBillSharedFields().doc,
  syncScope: (prev, next, scoped, destinations, mode) => syncPurchaseDestinationScope(prev, next, scoped, destinations, mode),
  withoutScope: () => null,
  itemPaths: (rows) => computePurchaseDocumentItemPaths(rows),
  pricingHeadKeys: [],
};

/**
 * The two sides' billing-sync data. Both entries are defined here and call into
 * `./invoices.ts` and `./purchase-documents.ts` only when run: this module and
 * `./purchase-documents.ts` import each other, so an eager reference could read
 * an uninitialised binding at load.
 */
export const BILLING_SYNC_SIDES: { [S in Side]: BillingSyncSide<S> } = {
  receivable: RECEIVABLE_BILLING_SYNC,
  payable: PAYABLE_BILLING_SYNC,
};

/** {@link syncInitiatorToBilling}'s inputs. */
export interface BillingSyncArgs<S extends Side> {
  prev: BillingSyncDocuments[S]["initiator"];
  next: BillingSyncDocuments[S]["initiator"];
  /** The billing document, already found unfrozen and live by the caller. */
  billing: BillingSyncDocuments[S]["billing"];
  /** The merge context: holidays settle a merged window's day counts, `isHandled` keeps a handled line's billing (ruling 341). */
  mode: OrderInvoiceFieldSync;
}

/** {@link syncInitiatorToBilling}'s answer for one billing document. */
export interface BillingSync<S extends Side> {
  /** The document's rows after the sync, at canonical paths. Not yet re-priced. */
  rows: BillingSyncDocuments[S]["row"][];
  /** The document's pairs after the sync. */
  destinations: BillingSyncDocuments[S]["pair"][];
  /** The document keys that follow the initiator ({@link mergeBillingHead}). */
  head: Record<string, unknown>;
  /** The counterparty would have followed, and was kept. */
  counterparty_kept: boolean;
  /**
   * The rows bill nothing where the document billed something
   * ({@link leavesBillingEmpty}): the caller reads the void context and asks
   * {@link emptiedBilling}, and writes none of the rest.
   */
  leavesEmpty: boolean;
  /** The rows or the pairs state something new. */
  moved: boolean;
  /** The document must be re-priced: `moved`, or a head key tax resolves from moved. */
  reprices: boolean;
}

/**
 * **One billing document after its initiator's edit** — the per-document loop
 * both writers run: the order → invoice sync (api-cloudrun `stageOrderInvoiceSync`)
 * and the purchase → bill sync ({@link syncPurchaseToBills}). The initiator's
 * block (the rows under its scope divider) takes the scoped three-way sync, the
 * block goes back where its divider stands, every path is recomputed, and the
 * document's own fields follow by the same rule. Every per-side difference is a
 * cell of {@link BILLING_SYNC_SIDES}.
 *
 * Pure, and it decides nothing the caller has not read: freezing and liveness
 * are checked before it, and pricing, the void context, the cancel arm and the
 * write stay with the caller.
 *
 * @returns `null` when the document has no block for the initiator and its side
 *   leaves such a document alone.
 */
export function syncInitiatorToBilling<S extends Side>(side: S, args: BillingSyncArgs<S>): BillingSync<S> | null {
  const data: BillingSyncSide<S> = BILLING_SYNC_SIDES[side];
  const { prev, next, billing, mode } = args;
  const uid = next.uid;
  const items: BillingSyncDocuments[S]["row"][] = billing.items;
  const at = items.findIndex((row) => row.type === data.scopeType && row.uid === uid);
  let rows: BillingSyncDocuments[S]["row"][];
  let destinations: BillingSyncDocuments[S]["pair"][];
  if (at < 0) {
    const pairs = data.withoutScope(prev, next, billing.destinations, mode);
    if (pairs === null) return null;
    rows = items;
    destinations = pairs;
  } else {
    const divider = items[at];
    const inScope = (row: BillingSyncDocuments[S]["row"]) => row === divider || row.path[0] === uid;
    const scope = data.syncScope(prev, next, items.filter((row) => row !== divider && row.path[0] === uid), billing.destinations, mode);
    const rest = items.filter((row) => !inScope(row));
    const before = items.slice(0, at).filter((row) => !inScope(row)).length;
    rows = data.itemPaths([...rest.slice(0, before), divider, ...scope.items, ...rest.slice(before)]);
    destinations = scope.destinations;
  }
  const { head, counterparty_kept } = mergeBillingHead(side, data.docFields(), prev, next, billing);
  const moved = !sameSharedValue(rows, items) || !sameSharedValue(destinations, billing.destinations);
  return {
    rows,
    destinations,
    head,
    counterparty_kept,
    leavesEmpty: leavesBillingEmpty(billing, rows),
    moved,
    reprices: moved || data.pricingHeadKeys.some((key) => key in head),
  };
}

// ── The initiator is canceled (264) ──────────────────────────────────

/** A billing document as {@link cancelOnBilling} reads it. */
export interface CancelableBilling {
  status: InvoiceStatusType;
  totals: InvoiceSettledTotals;
  items: readonly InvoiceItem[];
  destinations: readonly { uid_source: string }[];
}

/** @see {@link cancelOnBilling} */
export type CancelOnBilling<R, P> =
  /** Not touched: settled or void, or it does not bill the initiator. */
  | { outcome: "skip" }
  /** It bills this initiator alone: voided, keeping its lines as the record. */
  | { outcome: "void" }
  /** A LINKED bill: left as it stands for an operator. */
  | { outcome: "keep" }
  /**
   * The void would strand a credit (`voidStrandsCreditRefusal`): the WHOLE
   * cancel refuses (owner, api-cloudrun#1594 item 2), as an operator's void would.
   */
  | { outcome: "refuse"; refusal: string }
  /** It bills others too: the initiator's rows and pairs come off, and the writer re-prices the rest. */
  | { outcome: "strip"; items: R[]; destinations: P[] };

/**
 * **What an initiator's cancel does to one of its billing documents**, on both
 * sides: its rows come off a document that bills others too, and a document that
 * bills nothing else is voided. A settled or void document is left alone, and so
 * is a LINKED bill, which states what the supplier charged. A void that would
 * strand a credit is REFUSED by the operator's rule (`voidStrandsCreditRefusal`),
 * and the caller refuses the whole cancel (400 `ACTION_REFUSED`).
 *
 * @param billed - Every initiator the document bills (`query_by_orders`, `query_by_purchases`)
 * @param ctx - Every credit naming the document and every initiator it bills.
 *   Read only on the void arm, so it must be COMPLETE for any document billing
 *   this initiator alone: a credit missed is a void wrongly allowed.
 */
export function cancelOnBilling<S extends Side, B extends CancelableBilling & BillingOfferDocuments[S]>(
  side: S,
  billing: B,
  uidInitiator: string,
  billed: readonly string[],
  ctx: CreditableContext<S>,
): CancelOnBilling<B["items"][number], B["destinations"][number]> {
  if (!billingIsLive(billing) || invoiceIsFrozen(billing)) return { outcome: "skip" };
  if (!billing.items.some((row) => row.path[0] === uidInitiator)) return { outcome: "skip" };
  if (ACTION_SIDES[side].authorship(billing) === "linked") return { outcome: "keep" };
  if (billed.every((uid) => uid === uidInitiator)) {
    const refusal = voidStrandsCreditRefusal(side, billing, ctx);
    return refusal === null ? { outcome: "void" } : { outcome: "refuse", refusal };
  }
  return {
    outcome: "strip",
    items: removeOrderScopedItems([...billing.items], uidInitiator),
    destinations: billing.destinations.filter((pair) => pair.uid_source !== uidInitiator),
  };
}

// ── Discarding the overrides (268, 300) ──────────────────────────────

/**
 * **Why an operator may not resync this billing document, or `null`** — one gate,
 * both sides. A settled or void document refuses. A WHOLE resync is draft-only:
 * on an issued partial document it would refill the lines it left out and bill a
 * sibling's units again. Chosen lines may be resynced until it settles.
 */
export function resyncRefusal(
  side: Side,
  billing: { status: InvoiceStatusType; totals: InvoiceSettledTotals },
  scope: "whole" | "lines",
): string | null {
  const noun = ACTION_SIDES[side].nouns.billing;
  if (!billingIsLive(billing)) return `the ${noun} is void`;
  if (invoiceIsFrozen(billing)) return `the ${noun} has a payment or ${ACTION_SIDES[side].nouns.credit} on it`;
  if (scope === "whole" && billing.status !== "draft") {
    return `only a draft ${noun} can be resynced whole; choose the lines to resync instead`;
  }
  return null;
}

// ── The way back: billing-only lines (custody ruling 215) ────────────

/**
 * **May a line only a billing document carries be projected onto this order's
 * fulfillment or this purchase's receipt?** One rule, both sides: not where the
 * initiator books nothing (`draft`, `canceled`), and not on finished business,
 * because a new open booking would reopen a `complete` one.
 */
export function initiatorTakesBillingProjection(initiator: { status: InitiatorStatus }): boolean {
  return !BOOKS_NOTHING_ORDER_STATUSES.includes(initiator.status) && !TERMINAL_ORDER_STATUSES.includes(initiator.status);
}
