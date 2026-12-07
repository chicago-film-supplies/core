/**
 * **What an initiator's edit or cancel does to a billing document as a whole** —
 * one rule per question, for an invoice and a bill (billing rulings 261, 263,
 * 264, 268, 298, 300). The rows and pairs are the scoped sync's
 * (`syncScopedDestinations`, `./invoices.ts`); this module answers the rest:
 *
 * - {@link mergeBillingHead} — which document fields follow the initiator.
 * - {@link emptiedBilling} — a sync left it billing nothing.
 * - {@link cancelOnBilling} — its initiator was canceled.
 * - {@link resyncRefusal} — may an operator discard its overrides.
 *
 * Pure. A void is the writer's: it keeps the document's lines and totals as the
 * record of what was voided.
 *
 * ```ts
 * import { cancelOnBilling, emptiedBilling, mergeBillingHead } from "@cfs/core/utils/billing-sync";
 * ```
 *
 * @module
 */
import { INVOICE_FIELD_FREEZE, type InvoiceStatusType, type Side } from "../schemas/mod.ts";
import { ACTION_SIDES, billingHoldsLines } from "./document-actions.ts";
import {
  billingIsLive,
  invoiceIsFrozen,
  type InvoiceItem,
  type InvoiceSettledTotals,
  removeOrderScopedItems,
} from "./invoices.ts";
import { mergeSharedFields, sameSharedValue, type SharedField } from "./shared-fields.ts";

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
 * @param fields - The side's shared document fields (`orderInvoiceSharedFields().doc`, `purchaseBillSharedDocFields()`)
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

/** Void the document, or keep it as it stands and report it: Xero ignores an empty `LineItems`, so it is never stored empty. */
export type EmptiedBilling = "void" | "keep";

/**
 * **What happens to a billing document a sync leaves billing nothing**, or `null`
 * when it still bills something (or billed nothing before). It is VOIDED; a bill
 * LINKED to the supplier's own document in Xero is kept, because CFS voids no
 * document it did not write (298; `KEPT_SEPARATE.linked_bill_never_voided`).
 *
 * A line the warehouse handled does not go with its initiator line (ruling 341),
 * so a document billing one is not empty.
 */
export function emptiedBilling(
  side: Side,
  billing: object & { items: readonly { type: string }[] },
  synced: readonly { type: string }[],
): EmptiedBilling | null {
  if (!billingHoldsLines(billing.items) || billingHoldsLines(synced)) return null;
  return ACTION_SIDES[side].authorship(billing) === "linked" ? "keep" : "void";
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
  | { outcome: EmptiedBilling }
  /** It bills others too: the initiator's rows and pairs come off, and the writer re-prices the rest. */
  | { outcome: "strip"; items: R[]; destinations: P[] };

/**
 * **What an initiator's cancel does to one of its billing documents**, on both
 * sides: its rows come off a document that bills others too, and a document that
 * bills nothing else is voided. A settled or void document is left alone, and so
 * is a LINKED bill, which states what the supplier charged.
 *
 * @param billed - Every initiator the document bills (`query_by_orders`, `query_by_purchases`)
 */
export function cancelOnBilling<B extends CancelableBilling>(
  side: Side,
  billing: B,
  uidInitiator: string,
  billed: readonly string[],
): CancelOnBilling<B["items"][number], B["destinations"][number]> {
  if (!billingIsLive(billing) || invoiceIsFrozen(billing)) return { outcome: "skip" };
  if (!billing.items.some((row) => row.path[0] === uidInitiator)) return { outcome: "skip" };
  if (ACTION_SIDES[side].authorship(billing) === "linked") return { outcome: "keep" };
  if (billed.every((uid) => uid === uidInitiator)) return { outcome: "void" };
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
