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
 * record of what was voided. Every arm that would void asks the operator's
 * credit rule first (`voidStrandsCreditRefusal`, api-cloudrun#1594 item 2), and
 * returns `{ outcome: "refuse" }` where an operator's void would be refused, so
 * no writer voids where an operator could not.
 *
 * ```ts
 * import { cancelOnBilling, emptiedBilling, mergeBillingHead } from "@cfs/core/utils/billing-sync";
 * ```
 *
 * @module
 */
import { INVOICE_FIELD_FREEZE, type InvoiceStatusType, type Side } from "../schemas/mod.ts";
import {
  ACTION_SIDES,
  billingHoldsLines,
  type BillingOfferDocuments,
  type CreditableContext,
  voidStrandsCreditRefusal,
} from "./document-actions.ts";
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
