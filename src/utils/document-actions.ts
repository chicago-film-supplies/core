/**
 * **The one action catalog, keyed by role** (one-document-model ruling 43; F15,
 * rulings 110–118) — ONE answer, for the manager and the API alike and for both
 * sides, to "what may an operator do to this initiator, this billing document,
 * or this credit?".
 *
 * Three offer functions, one per ROLE, each over both sides and each returning
 * only ids from `DOCUMENT_ACTION_IDS` whose `roles` include its role:
 *
 * - {@link initiatorActionsFor} — on an order or a purchase, and its lines;
 * - {@link billingActionsFor} — on an invoice or a bill;
 * - {@link creditActionsFor} — on a credit note or a supplier credit;
 *
 * and an `assert*` per function, throwing {@link DocumentActionRefusal}, that the
 * API runs on its OPERATOR routes, so a button cannot be offered that the server
 * refuses. It replaced `utils/invoice-actions.ts` and `utils/purchase-actions.ts`,
 * both deleted with F15.
 *
 * ## The side is DATA, never a branch
 *
 * Everything that differs between the sides is a row of {@link ACTION_SIDES} (the
 * `BILLING_FOLD` / `DIFF_SIDES` form), each with its reason, or an entry of
 * {@link ACTION_GAPS} / {@link SIDE_ONLY_ACTIONS}. `tests/billing-fold-coverage.test.ts`
 * holds all of `src/` to `SIDE_FREE_FILES`, so a `side ===` here fails the suite.
 *
 * ## Rules every caller keeps
 *
 * 1. 🔴 **Operator policy is not legality.** The `assert*` functions belong on
 *    operator routes only — never on the Xero webhook, the reap, void-from-cancel
 *    or a status derivation. Xero is the authority on the payments it reports.
 * 2. **Fail closed.** Every offer context is REQUIRED: an absent list used to read as
 *    "nothing billed" (and offered a removal) or "unknown" (and offered a remainder
 *    the server then refused). A status outside the vocabulary offers nothing.
 *    The one exception is {@link initiatorBillingAdvisory}, which reports rather
 *    than offers: its documents may be `null` (NOT READ), and a `null` answers
 *    "not computed" with a reason, never a figure.
 * 3. **An offer is a snapshot** of the documents it was handed; the server
 *    re-checks inside its transaction.
 *
 * ## Calling an `assert*` on a write path — what to hand it
 *
 * The `assert*` takes a per-action REQUEST carrying only what that action reads,
 * so no caller reads more than its transaction may:
 *
 * - 🔴 **`reverse_settlement` needs only the TARGET row and any row that NAMES
 *   it** — never the whole settlement list. A range read inside the reversal's
 *   transaction would block every concurrent appender, and a pre-read outside it
 *   would decide on a stale Xero id (the #358 hoist-data-not-ids prohibition).
 * - `close` and `add_payment` assert against the transaction's own snapshot of
 *   the document: the totals they test can change under any read outside it.
 *   `add_payment`'s cap is only as strong as that read — two concurrent payments
 *   can still overpay between them, and the fold keeps that visible.
 *
 * @module
 */
import {
  billingInCreditPool,
  creditIsLive,
  canOperatorTransition,
  CREDIT_NOTE_STATUS_CONTRACTS,
  type CreditNote,
  type CreditNoteStatusContract,
  DOCUMENT_ACTIONS,
  type DocumentActionId,
  type DocumentActionRole,
  INITIATOR_FIELD_CLASSES,
  INITIATOR_FIELD_FREEZE,
  type InitiatorFieldClass,
  type InitiatorStatus,
  INVOICE_FIELD_CLASSES,
  INVOICE_STATUS_CONTRACTS,
  type InvoiceFieldClass,
  type InvoiceStatusContract,
  type InvoiceStatusType,
  isKitHeaderLine,
  isLineItemType,
  itemContract,
  type Order,
  type PlaceablePair,
  type Purchase,
  type PurchaseBill,
  type PurchaseCredit,
  type Settlement,
  type SettlementContract,
  SETTLEMENT_CONTRACTS,
  SIDE_CONTRACTS,
  type Side,
  type SidedCell,
  sidedValue,
  type SidedView,
  SIDES,
  type SharedLineType,
  unplacedEndpoints,
} from "../schemas/mod.ts";
import {
  billingIsLive,
  invoiceFieldIsFrozen,
  invoiceHasMoneySettlement,
  invoiceIsFrozen,
  type InvoiceSettledTotals,
  invoiceStatusTracksXeroEdits,
  liveSettlements,
} from "./invoices.ts";
// TYPES only: `xero-sync.ts` imports this module's `ACTION_SIDES` as a value, and
// an `import type` emits no runtime edge back.
import type { BillingXeroSyncStatus } from "./xero-sync.ts";
import {
  type AccountedInitiator,
  type AccountingContext,
  accountBilling,
  addTime,
  billedByPath,
  BILLING_FOLD,
  type BillingFoldDocuments,
  type BillingFoldSide,
  billingNamesLine,
  buildOverbillingCredits,
  compareTime,
  countsTime,
  type CreditDividerRow,
  type InitiatorAccount,
  type KeyableCreditLine,
  type KeyedBillingRow,
  keyCreditLines,
  type LineAccount,
  type OverbillingCredits,
  remainingBilling,
  unitsCreditedBefore,
  scaleTime,
  type StrandedCreditLine,
  type TimeAmount,
} from "./quantityAccounting.ts";
import { initiatorFieldIsFrozen } from "./field-freeze.ts";
import { sliceSubstitutedFor, substituteKitRoots } from "./substitutions.ts";
import { type InitiatorLineCustody, NO_LINE_CUSTODY } from "./journal.ts";
import { billableInitiator, type RemainderInitiators } from "./billing-remainder.ts";

export { countsTime, type TimeAmount };

// ── refusal ──────────────────────────────────────────────────────────

/**
 * A refused document action. The API maps it to a 400 `ACTION_REFUSED` naming
 * `action` in its error middleware (`api-cloudrun/src/middleware/error.ts`), so a
 * route never builds one by hand.
 */
export class DocumentActionRefusal extends Error {
  /** The action that was refused. */
  readonly action: DocumentActionId;
  constructor(action: DocumentActionId, message: string) {
    super(message);
    this.name = "DocumentActionRefusal";
    this.action = action;
  }
}

// ── the side table ───────────────────────────────────────────────────

/** A billing document's authorship: CFS on the receivable side; `pushed` or `linked` on the payable. */
export type BillingAuthorship = "cfs" | "pushed" | "linked";

/**
 * **Everything that differs between the sides in the action catalog** — data,
 * never an `if side`, each entry a domain fact with its reason (ruling 51).
 */
export interface ActionSide {
  /** The operator-facing nouns, for refusal messages only. */
  nouns: Readonly<Record<DocumentActionRole | "counterparty", string>>;
  /** Who authored a billing document. A `linked` document's money is Xero's, so CFS neither voids nor pushes it once settled. */
  authorship(doc: object): BillingAuthorship;
  /**
   * Whether a billing document takes an operator payment or credit at all,
   * beside having money due. A payable card bill (`xero_document:
   * "bank_transaction"`) is born paid by its bank transaction: it has no Xero
   * ACCPAY to pay or allocate against, and an edit that leaves a balance on it
   * is a diff for the operator, not a payment to record, and its born-paid
   * row is undone by voiding the bill, never reversed alone.
   */
  takesSettlement(doc: object): boolean;
  /**
   * Does a tracking edit of this billing document reach Xero (billing ruling
   * 260)? On an ACCPAY or an ACCREC it does: a settled document takes a
   * tracking-only edit there (`INVOICE_FIELD_FREEZE.tracking`), sent Xero first.
   * A payable card bill (`xero_document: "bank_transaction"`) is a reconciled
   * SPEND, and Xero refuses any edit to one, so its tracking is saved in CFS
   * only and Xero keeps its own.
   */
  trackingReachesXero(doc: object): boolean;
  /**
   * Is a billing document issued only once every leg names its place?
   * `KEPT_SEPARATE.issue_requires_placed_legs` holds the reason.
   */
  issueNeedsPlacedLegs: boolean;
  /**
   * What an issued document is kept under when its initiator is re-addressed
   * (`mergeBillingHead`): the Xero CONTACT on the receivable side, whose snapshot
   * carries it, and the organization on the payable side, whose snapshot does not.
   * So a bill also stays put between two departments that share a contact.
   *
   * ⚠️ Not the credit rule, which reads {@link creditContacts}.
   */
  counterparty(doc: object): string | null;
  /**
   * The Xero contacts a credit and its target sit under. They must be one contact, on
   * both sides: two departments of a company that share it may use each other's credit.
   * An invoice and a credit note carry it; a bill and a supplier credit do not, so the
   * target's {@link AllocationContacts} state both.
   */
  creditContacts(credit: object, target: object): AllocationContacts;
}

/** The Xero contact of a credit and of the document it would be used on, `null` where the organization has none. */
export interface AllocationContacts {
  credit: string | null;
  billing: string | null;
}

const contactOn = (doc: object): string | null =>
  (doc as { counterparty?: { xero_id?: string | null } }).counterparty?.xero_id ?? null;


/** The two sides' action data. */
export const ACTION_SIDES: Readonly<Record<Side, ActionSide>> = {
  receivable: {
    nouns: { initiator: "order", billing: "invoice", credit: "credit note", counterparty: "organization" },
    authorship: () => "cfs",
    takesSettlement: () => true,
    trackingReachesXero: () => true,
    issueNeedsPlacedLegs: true,
    counterparty: contactOn,
    creditContacts: (credit, target) => ({ credit: contactOn(credit), billing: contactOn(target) }),
  },
  payable: {
    nouns: { initiator: "purchase", billing: "bill", credit: "supplier credit", counterparty: "supplier" },
    authorship: (doc) => (doc as { origin?: string }).origin === "linked" ? "linked" : "pushed",
    takesSettlement: (doc) => (doc as { xero_document?: string }).xero_document === "invoice",
    trackingReachesXero: (doc) => (doc as { xero_document?: string }).xero_document === "invoice",
    issueNeedsPlacedLegs: false,
    counterparty: (doc) => (doc as { counterparty?: { uid: string } }).counterparty?.uid ?? null,
    creditContacts: (_credit, target) =>
      (target as { xero_contacts?: AllocationContacts }).xero_contacts ?? { credit: null, billing: null },
  },
};

/** One action a side does not offer until its route exists (ruling 116). */
export interface ActionGap {
  /** Why it is not offered. */
  reason: string;
  /** The slice that removes the row. */
  removed_by: string;
}

/** One action a role offers on ONE side only, BY DESIGN — a contract entry, not a gap. */
export interface SideOnlyAction {
  action: DocumentActionId;
  role: DocumentActionRole;
  reason: string;
}

/** A cell key of {@link ACTION_OFFER_CELLS}: the role, then the action. */
export type ActionOfferKey = `${DocumentActionRole}:${DocumentActionId}`;

/**
 * **Every action one side offers and the other does not, keyed by ROLE and
 * action, and why** — the one table behind {@link ACTION_GAPS},
 * {@link SIDE_ONLY_ACTIONS} and {@link sideOffers} (custody P1, billing rulings
 * 279–280). Each cell is one-sided (`only`): the side named offers it.
 *
 * - `kind: "gap"` — the other side does not offer it YET, because no route
 *   performs it (ruling 116); it names the slice that removes it.
 * - any other kind — a contract difference; nothing removes it by building a
 *   route, unless a ruling names one in `removed_by`.
 *
 * `tests/sided.test.ts` holds every key to a baseline that only shrinks.
 */
export const ACTION_OFFER_CELLS: Readonly<Partial<Record<ActionOfferKey, SidedCell<true>>>> = {
  "initiator:create_service_charge_billing": {
    only: "receivable",
    value: true,
    kind: "business",
    reason: "it bills CFS's own on-request charge from `settings/billing`; a supplier states its own charges (ruling 111)",
  },
  "initiator:add_credit": {
    only: "payable",
    value: true,
    kind: "business",
    reason: "the PO credit entry (ruling 21) for a time line or an unpointed line: an extra offer on the payable initiator, not a missing one on the receivable",
    removed_by: "billing-role `add_credit` taking unpointed lines (ruling 112)",
  },
};

/** The action and role a cell key names. */
function offerKeyParts(key: string): { role: DocumentActionRole; action: DocumentActionId } {
  const at = key.indexOf(":");
  const role = key.slice(0, at);
  const action = key.slice(at + 1);
  if (!isDocumentActionRole(role) || !isDocumentActionId(action)) throw new Error(`malformed action offer key: ${key}`);
  return { role, action };
}

function isDocumentActionRole(v: string): v is DocumentActionRole {
  return v === "initiator" || v === "billing" || v === "credit";
}

function isDocumentActionId(v: string): v is DocumentActionId {
  return Object.hasOwn(DOCUMENT_ACTIONS, v);
}

/** The side that does NOT answer a one-sided cell. */
function otherSide(side: Side): Side {
  return SIDES[0] === side ? SIDES[1] : SIDES[0];
}

function actionGapsOf(): SidedView<Readonly<Partial<Record<DocumentActionId, ActionGap>>>> {
  const receivable: Partial<Record<DocumentActionId, ActionGap>> = {};
  const payable: Partial<Record<DocumentActionId, ActionGap>> = {};
  const view = { receivable, payable };
  for (const [key, cell] of Object.entries(ACTION_OFFER_CELLS)) {
    if (cell === undefined || !("only" in cell) || cell.kind !== "gap") continue;
    view[otherSide(cell.only)][offerKeyParts(key).action] = { reason: cell.reason, removed_by: cell.removed_by };
  }
  return view;
}

function sideOnlyActionsOf(): SidedView<readonly SideOnlyAction[]> {
  const receivable: SideOnlyAction[] = [];
  const payable: SideOnlyAction[] = [];
  const view = { receivable, payable };
  for (const [key, cell] of Object.entries(ACTION_OFFER_CELLS)) {
    if (cell === undefined || !("only" in cell) || cell.kind === "gap") continue;
    view[cell.only].push({ ...offerKeyParts(key), reason: cell.reason });
  }
  return view;
}

/**
 * **What each side does not offer YET, because no route performs it** (ruling
 * 116), per side — derived from the `gap` cells of {@link ACTION_OFFER_CELLS}.
 * An `assert*` refuses a gap by its reason.
 */
export const ACTION_GAPS: SidedView<Readonly<Partial<Record<DocumentActionId, ActionGap>>>> = actionGapsOf();

/**
 * **The actions a role offers on one side only, by design**, per side — derived
 * from the non-gap cells of {@link ACTION_OFFER_CELLS}.
 */
export const SIDE_ONLY_ACTIONS: SidedView<readonly SideOnlyAction[]> = sideOnlyActionsOf();

/**
 * Is `action` offered on `role` of `side`? Its `roles`, less any
 * {@link ACTION_OFFER_CELLS} cell for that role and action that this side does
 * not answer.
 */
export function sideOffers(side: Side, role: DocumentActionRole, action: DocumentActionId): boolean {
  if (!DOCUMENT_ACTIONS[action].roles.includes(role)) return false;
  const cell = ACTION_OFFER_CELLS[`${role}:${action}`];
  return cell === undefined || sidedValue(cell, side) !== undefined;
}

// ── offers ───────────────────────────────────────────────────────────

/**
 * One line a billing document may still be credited (F15 item 5) — one element,
 * both sides, keyed by the billing row's PATH (its row identity).
 */
export interface CreditableLine {
  /** The billing row's `path`: what a credit line names as `path_billing_item`. */
  path: string[];
  uid: string;
  /** Units the row bills. */
  billed: number;
  /** One billed unit's time: Σ the row's `counts`, exact; `1/1` on a flat line. */
  billed_time: TimeAmount;
  /** Unit-time still creditable: `billed × billed_time − Σ prior`, exact. */
  unit_time: TimeAmount;
  /**
   * Whole units ONE credit may take now: the rest of the current segment, capped
   * by `⌊unit_time ÷ billed_time⌋` and by the pool.
   */
  units: number;
  /**
   * Present when those units stand in for a substitution: the initiator path of
   * the X they stand in for. The row's other units are offered once these are
   * credited (one segment per credit).
   */
  stands_in_for?: string[];
}

/** One initiator line {@link DocumentActionOffer} `create_billing` may bill, and the most it may. */
export interface BillableLine {
  /** The initiator line's path. */
  path: string[];
  uid: string;
  /** Always > 0. A time line offers its ordered units: owed time is the writer's split. */
  max_quantity: number;
}

/**
 * One action the UI may offer. `key` is what a menu de-duplicates on: the action
 * id, `<id>:<path>` for a per-line action, or `reverse_settlement:<uid>`.
 */
export interface DocumentActionOffer {
  key: string;
  action: DocumentActionId;
  /** A per-line action: the initiator line, by its path. */
  path?: string[];
  /** `add_payment`, `allocate_credit`, `record_refund`: the most cents it may move. Always > 0. */
  max_cents?: number;
  /** `reverse_settlement`: the row it reverses. */
  uid_settlement?: string;
  /** `add_credit` on a billing document: every row with credit left. Never empty. */
  lines?: CreditableLine[];
  /** `create_billing`: every initiator line with something to bill (ruling 114). May be empty: an unexpected charge is billable too. */
  bill_lines?: BillableLine[];
  /** `edit_items` on a billing document: whether `line_money` is among `frozen_classes`. */
  money_frozen?: boolean;
  /**
   * `edit_items`: every frozen field class, in its table's order. On a billing
   * document, `INVOICE_FIELD_CLASSES`; on an initiator, the DOCUMENT-scope
   * `INITIATOR_FIELD_CLASSES` (a line-scope class is asked per line, through
   * `initiatorFieldIsFrozen`).
   */
  frozen_classes?: readonly (InvoiceFieldClass | InitiatorFieldClass)[];
}

const pathKey = (path: readonly string[]): string => path.join("/");
const ZERO: TimeAmount = { num: 0, den: 1 };

function statusContract(status: string): InvoiceStatusContract | undefined {
  return (INVOICE_STATUS_CONTRACTS as Record<string, InvoiceStatusContract | undefined>)[status];
}

function creditContract(status: string): CreditNoteStatusContract | undefined {
  return (CREDIT_NOTE_STATUS_CONTRACTS as Record<string, CreditNoteStatusContract | undefined>)[status];
}

/** "an invoice", "a bill". */
function a(noun: string): string {
  return /^[aeiou]/.test(noun) ? `an ${noun}` : `a ${noun}`;
}

/** A line's basis: its formula's, `flat` when it has none. */
function basisOf(item: { price?: unknown }): string {
  const formula = (item.price as { price_formula?: { basis?: string } | null } | undefined)?.price_formula;
  return formula?.basis ?? "flat";
}

/** Does a line of this type move custody on this side? Not a shared type (a surcharge, a fee) moves none. */
function movesCustody(side: Side, type: string): boolean {
  return (SIDE_CONTRACTS[side].custody as Record<string, string | undefined>)[type as SharedLineType] === "custody";
}

// ── the billing role ─────────────────────────────────────────────────

/** A billing row as the offers read it: a line or a divider of an invoice or a bill. */
export interface OfferRow {
  uid: string;
  type: string;
  path: readonly string[];
  quantity?: number;
  price?: { counts?: readonly { num: number; den: number }[] | null; price_formula?: { basis: string } | null };
  /** A substitute's entries. Initiator-relative. */
  substituted_for?: readonly { path: readonly string[]; quantity: number }[];
  /** Payable: `null` on a kit header (`isKitHeaderLine`). */
  ledger_account?: unknown;
}

/** What every billing document carries for the offers. */
export interface OfferBillingCore {
  uid: string;
  number: number;
  status: InvoiceStatusType;
  totals: InvoiceSettledTotals & { total_cents: number; amount_due_cents: number };
  /** Its rows, dividers included. */
  items: readonly OfferRow[];
  /** Its legs: an invoice is not issued while one names no place ({@link issueRefusal}). */
  destinations: readonly PlaceablePair[];
  xero_id: string | null;
}

/** A billing document, per side: a bill also says who authored it and which Xero document it is. */
export interface BillingOfferDocuments {
  receivable: OfferBillingCore;
  payable: OfferBillingCore & Pick<PurchaseBill, "origin" | "xero_document">;
}

/** A settlement row as `reverse_settlement` reads it. `origin` is who authored its Xero Payment. */
export type OfferSettlement = Pick<Settlement, "uid" | "type" | "reverses" | "xero_id" | "origin">;

/**
 * One initiator a billing document bills, with EVERY billing and credit document
 * of it — the stranded-credit rule's fold, and the payable credit pool.
 */
export interface OfferInitiatorDocuments<S extends Side> {
  /** Its uid and CURRENT rows. Substitution entries are live while it still carries their X. */
  initiator: { uid: string; items: readonly OfferRow[] };
  billing: readonly BillingFoldDocuments[S]["billing"][];
  credits: readonly BillingFoldDocuments[S]["credit"][];
}

/** What {@link billingActionsFor} needs that the document alone does not carry. Every key is required. */
export interface BillingOfferContext<S extends Side> {
  /** Every settlement row on the document, reversals included. */
  settlements: readonly OfferSettlement[];
  /** Every credit that names the document (`query_by_sources`), void ones included. */
  credits: readonly BillingFoldDocuments[S]["credit"][];
  /** Every initiator the document bills. */
  initiators: readonly OfferInitiatorDocuments<S>[];
  /** The document's Xero sync status (`billingXeroSyncStatus`, `utils/xero-sync.ts`). */
  xero_sync_status: BillingXeroSyncStatus;
}

/**
 * Is `row` reversible by an operator? `null` when it is, else why not — read
 * off the row's CONTRACT, never its type literal, so a payable row is refused
 * exactly as its receivable twin is (F15 item 4), and a refund on a credit
 * exactly as a payment on a billing document.
 *
 * `takesSettlement` is the settled document's {@link ActionSide.takesSettlement}:
 * `false` on a card bill, whose born-paid row is undone by voiding the bill.
 * A credit always takes its refund, so the credit role passes `true`.
 */
function reversalRefusal(
  row: OfferSettlement,
  rows: readonly OfferSettlement[],
  takesSettlement: boolean,
): string | null {
  const contract = (SETTLEMENT_CONTRACTS as Record<string, SettlementContract | undefined>)[row.type];
  if (!contract) return `settlement ${row.uid} has an unknown type "${row.type}"`;
  if (contract.reverses === "required") return `settlement ${row.uid} is itself a reversal`;
  if (rows.some((r) => r.reverses === row.uid)) return `settlement ${row.uid} is already reversed`;
  // A payment or refund Xero holds. CFS reverses one only where CFS AUTHORED
  // the Xero Payment (`origin: "pushed"`): the reversal deletes it in Xero
  // first. One Xero authored (`linked`, a payment someone made in Xero or a
  // bank-feed match) is Xero's fact, removed there and reaped by the webhook.
  // A row Xero has not linked yet is CFS's alone and reversible here.
  //
  // A born-paid card bill's payment is refused whoever authored it: its
  // `xero_id` is the SPEND's BankTransactionID (ruling 129), and it is undone
  // by voiding the bill (its SPEND deleted in Xero), never alone.
  //
  // A Xero-linked CREDIT allocation is not a Payment, and its reversal pushes
  // the allocation DELETE, step one of voiding a credit.
  if (contract.xero_object === "payment" && row.xero_id !== null) {
    if (!takesSettlement) return `settlement ${row.uid} is a card bill's payment; it is undone by voiding the bill`;
    if (row.origin !== "pushed") return `settlement ${row.uid} is a payment made in Xero; it is reversed in Xero, not here`;
  }
  // Un-voiding is a recovery with two acts, never one row's reversal.
  if (contract.sums_into === "amount_void_cents") return `settlement ${row.uid} is a void; it is undone by recovery, not by reversal`;
  return null;
}

/**
 * **Does this billing document hold a line Xero would post?** One rule, both
 * sides (one-document-model ruling 33; api-cloudrun#1536): a line row that is
 * not a payable kit header (`isKitHeaderLine`, `ledger_account: null`; an
 * invoice line carries no `ledger_account`, so no receivable row is excluded).
 * The api's `assertBillingHoldsLines` asks it of the document AS IT WILL BE
 * STORED; {@link issueRefusal} asks it of the stored one.
 */
export function billingHoldsLines(items: readonly { type: string }[]): boolean {
  return items.some((row) => isLineItemType(row.type) && !isKitHeaderLine(row));
}

/**
 * Why an operator may not issue this billing document, or `null` when it may —
 * one rule for an invoice and a bill: the status admits `issued`, and the
 * document holds a line ({@link billingHoldsLines}). A draft may be empty (a
 * dividers-only create, api-cloudrun#1536), but Xero keeps a document's
 * existing lines when an edit sends none, so an empty one is never issued.
 *
 * An invoice also names the place of every leg its goods use, which is what
 * `InvoiceSchema` refuses past draft (`unplacedEndpoints`): asked here at the
 * status it would MOVE to, since a draft reports no gap. Pass the rows and legs
 * as they will be stored, so one save may set the address and issue.
 */
export function issueRefusal(side: Side, doc: Pick<OfferBillingCore, "status" | "items" | "destinations">): string | null {
  const noun = ACTION_SIDES[side].nouns.billing;
  if (!canOperatorTransition(doc.status, "issued")) return `${a(doc.status)} ${noun} cannot be issued`;
  if (!billingHoldsLines(doc.items)) return `the ${noun} holds no lines: add a line before issuing it`;
  if (ACTION_SIDES[side].issueNeedsPlacedLegs) {
    const legs = [...new Set(unplacedEndpoints("issued", doc.destinations, doc.items).map((gap) => gap.side))];
    if (legs.length > 0) return `the ${noun} has no ${legs.join(" or ")} address on every destination: add it before issuing`;
  }
  return null;
}

/** Why `doc` may not be marked paid at $0, or `null` when it may — one rule for an invoice and a bill. */
export function closeRefusal(
  side: Side,
  doc: Pick<OfferBillingCore, "status" | "totals">,
): string | null {
  const noun = ACTION_SIDES[side].nouns.billing;
  if (!statusContract(doc.status)?.live_in_xero) return `${a(doc.status)} ${noun} cannot be closed`;
  if (doc.totals.total_cents !== 0) return `only ${a(noun)} totalling $0 can be closed; record a payment instead`;
  if (invoiceHasMoneySettlement(doc)) return `the ${noun} already has money settled against it`;
  if ((doc.totals.closure_count ?? 0) > 0) return `the ${noun} is already closed`;
  return null;
}

/**
 * **Why an operator may not void this billing document, or `null`** (F15 item 4;
 * ruling 117). One rule, both sides:
 *
 * 1. the status admits a void (`canOperatorTransition`);
 * 2. not a LINKED document (its money is Xero's: void it in Xero);
 * 3. no money settled against it (`invoiceHasMoneySettlement`, the freeze's own
 *    test: a bucket driven NEGATIVE still moved money), on the FOLDED totals (ruling 117 —
 *    a CFS-recorded payment Xero has not yet seen is still money the operator
 *    reverses first; release-on-void is how a payment silently disappeared);
 * 4–5. the CREDIT arms, {@link voidStrandsCreditRefusal}: no live credit would be
 *    stranded by the void.
 *
 * A void from Xero is never refused and never reads this.
 */
export function voidRefusal<S extends Side>(
  side: S,
  doc: BillingOfferDocuments[S],
  credits: readonly BillingFoldDocuments[S]["credit"][],
  initiators: readonly OfferInitiatorDocuments<S>[],
): string | null {
  const data = ACTION_SIDES[side];
  const noun = data.nouns.billing;
  if (!canOperatorTransition(doc.status, "void")) return `${a(doc.status)} ${noun} cannot be voided`;
  if (data.authorship(doc) === "linked") return `${noun} ${doc.number} is linked to a document in Xero; void it in Xero`;
  if (invoiceHasMoneySettlement(doc)) {
    return `${noun} ${doc.number} has payments or credits applied to it; remove them first`;
  }
  return voidStrandsCreditRefusal(side, doc, { credits, initiators });
}

/**
 * **Why voiding this billing document would strand a credit, or `null`** —
 * `voidRefusal`'s two credit arms, lifted out so every path that voids one
 * asks the same rule (api-cloudrun#1594 item 2; one-document-model ruling 33):
 * the operator's void ({@link voidRefusal}), an initiator's cancel
 * (`cancelOnBilling`) and an edit that leaves the document billing nothing
 * (`emptiedBilling`), on both sides. No writer voids where an operator could
 * not. (Not the private `voidCreditRefusal` below, which asks whether a CREDIT
 * may itself be voided.)
 *
 * 1. 🔴 **the POINTER arm**: no live credit has a line naming this document
 *    (`uid_billing`). The fold arm below cannot see one: `placeCredits` skips a
 *    credit line naming a billing document the fold is not reading, so a
 *    pointed credit of the voided document never showed and was stranded;
 * 2. the FOLD arm: voiding leaves no flat initiator line it names billed below
 *    zero by an unpointed reversing credit. A time line's billing is its metered
 *    time, which a void cannot strand a credit under. The initiator's rows are
 *    the ones that will be STORED: on an edit, its post-write rows.
 *
 * A void from Xero never reads this: Xero is the authority, and refusing its
 * void would leave CFS disagreeing with the ledger.
 */
export function voidStrandsCreditRefusal<S extends Side>(
  side: S,
  doc: BillingOfferDocuments[S],
  ctx: CreditableContext<S>,
): string | null {
  const data = ACTION_SIDES[side];
  const noun = data.nouns.billing;
  const { credits, initiators } = ctx;
  const pointed = credits.some((credit) =>
    creditIsLive(credit) &&
    (credit.items as readonly (KeyableCreditLine | CreditDividerRow)[]).some((line) =>
      (line as KeyableCreditLine).uid_billing === doc.uid
    )
  );
  if (pointed) {
    return `${noun} ${doc.number} has a live ${data.nouns.credit} raised from it; void the ${data.nouns.credit} first`;
  }
  const stranded = initiators.some((p) => {
    const initiator = p.initiator as AccountedInitiator;
    const others = p.billing.filter((b) => (b as { uid: string }).uid !== doc.uid);
    const named = billedByPath(side, initiator, [doc as unknown as BillingFoldDocuments[S]["billing"]], []);
    const after = billedByPath(side, initiator, others, p.credits);
    return p.initiator.items.some((item) =>
      isLineItemType(item.type) && basisOf(item) === "flat" &&
      billingNamesLine(named.byPath.get(pathKey(item.path))) &&
      (after.byPath.get(pathKey(item.path))?.quantity ?? 0) < 0
    );
  });
  if (stranded) {
    return `${noun} ${doc.number} cannot be voided: a ${data.nouns.credit} would be left with nothing billed under it; void the ${data.nouns.credit} first`;
  }
  return null;
}

/**
 * Why an operator may not ask for this billing document to be pushed to Xero, or
 * `null`. One refusal (F15 item 4): a status that tracks Xero edits, a sync
 * status Xero is behind on, and never a LINKED document once settled.
 *
 * An issued document Xero has not got reads `out_of_sync`, so it is offered on
 * both sides and the push CREATES it: the remedy for an issue Xero refused
 * (core#139; it supersedes billing ruling 279's note that an invoice is "pushed
 * by issuing it", which an already-issued one cannot be).
 */
export function pushRefusal<S extends Side>(side: S, doc: BillingOfferDocuments[S], status: BillingXeroSyncStatus): string | null {
  const noun = ACTION_SIDES[side].nouns.billing;
  if (!invoiceStatusTracksXeroEdits(doc.status)) return `${a(doc.status)} ${noun} is not pushed to Xero`;
  // A LINKED document's money is Xero's: once settled, CFS does not push it.
  if (ACTION_SIDES[side].authorship(doc) === "linked" && invoiceIsFrozen(doc)) {
    return `${noun} ${doc.number} is linked to a Xero document that has a payment or credit, so CFS does not push it`;
  }
  if (status !== "out_of_sync" && status !== "unknown") return `the ${noun} is ${status} with Xero; there is nothing to push`;
  return null;
}

/**
 * **The most money a billing document can take now**, as a payment or as credit:
 * what is due, where its status accepts payment and the side settles on it. The
 * one answer behind `add_payment`, `allocate_credit` and a credit's own
 * allocation; each keeps its own words for a `0`.
 */
function settlementRoom(side: Side, doc: { status: string; totals: { amount_due_cents: number } }): number {
  if (!statusContract(doc.status)?.accepts_payment || !ACTION_SIDES[side].takesSettlement(doc)) return 0;
  return Math.max(0, doc.totals.amount_due_cents);
}

/** The substitution entries of a row that are LIVE: the initiator still carries their X. */
function liveEntries(row: OfferRow, initiatorKeys: ReadonlySet<string> | undefined): { path: readonly string[]; quantity: number }[] {
  const entries = row.substituted_for ?? [];
  return initiatorKeys === undefined ? [] : entries.filter((e) => initiatorKeys.has(pathKey(e.path)));
}

/**
 * The billing document's line rows split into what a credit names on its own and
 * what a substitute KIT root binds: a substituted kit's components carry a share
 * of the root's entries, which a credit row cannot carry without its root above
 * it (api-cloudrun#1475), so a credit of such a kit copies the root WITH its
 * subtree and a component is never offered alone.
 *
 * A line priced FROM the total (a `transaction_fee`) is not offered: it bills no
 * units of its own, and no credit line can state one. It still counts as a row.
 */
function creditRows(items: readonly OfferRow[]): { offered: OfferRow[]; kits: Map<string, OfferRow[]> } {
  const rows = items.filter((r) => isLineItemType(r.type));
  const roots = substituteKitRoots(rows, (r) => r.substituted_for);
  const components = new Set(
    rows.filter((r) => (r.substituted_for?.length ?? 0) > 0 && !roots.has(pathKey(r.path))).map((r) => pathKey(r.path)),
  );
  const kits = new Map([...roots].filter(([, below]) => below.length > 0));
  const bound = new Set([...kits.values()].flat().map((r) => pathKey(r.path)));
  const offered = rows.filter((r) => {
    const k = pathKey(r.path);
    if (components.has(k) || bound.has(k) || itemContract(r.type)?.pricing !== "pre_tax") return false;
    return !isKitHeaderLine(r) || kits.has(k);
  });
  return { offered, kits };
}

/** What {@link creditableLines} reads besides the billing document. */
export interface CreditableContext<S extends Side> {
  /** Every credit naming the document; void ones are skipped. */
  credits: readonly BillingFoldDocuments[S]["credit"][];
  /** Every initiator the document bills: live substitution entries, and the pool. */
  initiators: readonly OfferInitiatorDocuments<S>[];
}

/**
 * **What each line of a billing document may still be credited** — ONE function,
 * both sides (ruling 43's second clause; F15 item 5).
 *
 * - **A unit-TIME budget**: `billed × billed_time − Σ prior`, exact, every prior
 *   credit line keyed to the row counted (a units credit by the row's time, a
 *   time credit by its own; ruling 106).
 * - **First-come units, one segment per credit**: a row's first units stand in
 *   for its live substitution entries, in stored order, then its own. Only a
 *   UNITS credit advances `c` (`unitsCreditedBefore`); a time credit takes time,
 *   never units (R3). A credit row's fold splits its money over its entries, so
 *   a credit spanning two segments could move a cent between two lines.
 * - **Time lines on both sides; $0 lines on both** (ruling 118): a $0 line
 *   credits no money, but a units credit of it un-bills units the fold counts.
 * - **A substitute kit's root** is offered for its whole subtree, a $0 header
 *   included; its components never alone ({@link creditRows}).
 * - **The pool**, both sides (billing ruling 279): never more units than issued
 *   billing still bills on the initiator line the row bills, so an unpointed credit
 *   counts too. A row that bills no initiator line (one the document added, an
 *   extension's, or any row of a document off its initiator's layout) has no pool,
 *   and nor does one whose initiator the context lacks.
 *
 * A document not live in Xero offers nothing.
 */
export function creditableLines<S extends Side>(
  side: S,
  billing: Pick<OfferBillingCore, "uid" | "status" | "items">,
  ctx: CreditableContext<S>,
): CreditableLine[] {
  if (!statusContract(billing.status)?.live_in_xero) return [];
  const { offered } = creditRows(billing.items);
  const allRows = billing.items.filter((r) => isLineItemType(r.type)) as unknown as { uid: string; path: string[]; quantity: number }[];
  const keyed = { uid: billing.uid, rows: allRows };
  const notes = ctx.credits as readonly { status: string; items: readonly (KeyableCreditLine | CreditDividerRow)[] }[];
  // One credit liveness rule on both sides (ruling 171): the contract's column.
  const live = notes.filter((n) => creditIsLive(n));
  const credited = new Map<string, TimeAmount>();
  for (const note of live) {
    for (const { line, row, time } of keyCreditLines(keyed, note.items).keyed) {
      const k = pathKey(row.path);
      credited.set(k, addTime(credited.get(k) ?? ZERO, scaleTime(time, line.quantity)));
    }
  }
  const folds = new Map<string, { keys: Set<string>; pool: (path: readonly string[]) => number }>();
  for (const p of ctx.initiators) {
    // The pool is ISSUED billing only (ruling 162): a draft counts as billed in
    // remaining-to-bill, never as something a credit draws on. A second fold, as
    // `voidRefusal` folds a filtered `billing`: one fold cannot give both answers.
    const pool = p.billing.filter((b) => billingInCreditPool(b));
    const fold = billedByPath(side, p.initiator as AccountedInitiator, pool, p.credits);
    folds.set(p.initiator.uid, {
      keys: new Set(p.initiator.items.map((i) => pathKey(i.path))),
      pool: (path) => {
        const billed = fold.compared.includes(billing.uid) ? fold.byPath.get(pathKey(path)) : undefined;
        return billed === undefined ? Infinity : Math.max(0, billed.quantity);
      },
    });
  }
  const out: CreditableLine[] = [];
  for (const line of offered) {
    const scope = folds.get(line.path[0]);
    const quantity = line.quantity ?? 0;
    const billedTime = countsTime(line.price?.counts ?? undefined);
    const unitTime = addTime(scaleTime(billedTime, quantity), scaleTime(credited.get(pathKey(line.path)) ?? ZERO, -1));
    // ⌊unit_time ÷ billed_time⌋, exact. A row billing no time has no time cap.
    const timeCap = billedTime.num > 0
      ? Math.floor((unitTime.num * billedTime.den) / (unitTime.den * billedTime.num))
      : quantity;
    const taken = unitsCreditedBefore(keyed, line, live);
    const entries = liveEntries(line, scope?.keys);
    const standIns = entries.reduce((n, e) => n + e.quantity, 0);
    const relative = line.path.slice(1);
    const pool = (path: readonly string[]) => scope?.pool(path) ?? Infinity;
    const base = { path: [...line.path], uid: line.uid, billed: quantity, billed_time: billedTime, unit_time: unitTime };
    const next = sliceSubstitutedFor(entries, Math.min(taken, standIns), standIns)[0];
    if (next !== undefined) {
      const units = Math.max(0, Math.min(next.quantity, timeCap, pool(next.path)));
      out.push({ ...base, units, stands_in_for: [...next.path] });
      continue;
    }
    const own = quantity - Math.max(taken, standIns);
    // The pool of the initiator line the row bills: its move pointer, or its own path.
    const source = (line as { path_source_item?: readonly string[] }).path_source_item ?? relative;
    const units = Math.max(0, Math.min(own, timeCap, pool(source)));
    out.push({ ...base, units });
  }
  return out;
}

/** A requested credit line, as {@link creditRefusal} reads it. */
export interface CappedCreditLine extends KeyableCreditLine {
  name: string;
  quantity: number;
  price?: { counts?: readonly { num: number; den: number }[] };
}

const timeLabel = (t: TimeAmount): string => t.den === 1 ? String(t.num) : `${t.num}/${t.den}`;

/**
 * **Why crediting `requested` from this billing document would exceed what it
 * billed, or `null`** — the server's half of {@link creditableLines}, both sides
 * (F15 item 5). Requests naming one row are SUMMED (the stricter rule):
 *
 * - arm A: the units named on one row may not exceed the units it billed;
 * - a units credit takes at most the row's offered `units` (segment, time and
 *   pool);
 * - arm B: every request's time on one row together fits its unit-time budget.
 *
 * A line naming no row of this document, or a row the offer does not list, is
 * refused by name.
 */
export function creditRefusal<S extends Side>(
  side: S,
  billing: Pick<OfferBillingCore, "uid" | "number" | "status" | "items">,
  ctx: CreditableContext<S>,
  requested: readonly CappedCreditLine[],
): string | null {
  const noun = ACTION_SIDES[side].nouns.billing;
  if (!statusContract(billing.status)?.live_in_xero) {
    return `${noun} ${billing.number} is ${billing.status}; a credit is raised only on an issued ${noun}`;
  }
  const rows = billing.items.filter((r) => isLineItemType(r.type)) as unknown as { uid: string; path: string[]; quantity: number; price?: OfferRow["price"] }[];
  const offered = new Map(creditableLines(side, billing, ctx).map((l) => [pathKey(l.path), l]));
  const { keyed, unmatched, unpointed } = keyCreditLines({ uid: billing.uid, rows: rows as KeyedBillingRow[] }, requested);
  for (const line of [...unmatched, ...unpointed]) {
    return `crediting ${line.quantity} of "${line.name}" exceeds what ${noun} ${billing.number} billed (0)`;
  }
  if (keyed.length < requested.length) {
    return `a credit line names another billing document than ${noun} ${billing.number}`;
  }
  const byRow = new Map<string, typeof keyed>();
  for (const k of keyed) byRow.set(pathKey(k.row.path), [...(byRow.get(pathKey(k.row.path)) ?? []), k]);
  for (const [k, lines] of byRow) {
    const row = lines[0].row;
    const name = lines[0].line.name;
    const units = lines.reduce((n, l) => n + l.line.quantity, 0);
    if (units > (row.quantity ?? 0)) return `crediting ${units} of "${name}" exceeds what ${noun} ${billing.number} billed (${row.quantity ?? 0})`;
    const offer = offered.get(k);
    if (offer === undefined) return `${noun} ${billing.number} has no line at ${k} a credit may name`;
    // Arm B first, in the row's own terms: the time every request spends on it.
    const consumed = lines.reduce((t, l) => addTime(t, scaleTime(l.time, l.line.quantity)), ZERO);
    if (compareTime(consumed, offer.unit_time) > 0) {
      const capacity = scaleTime(offer.billed_time, offer.billed);
      const already = addTime(capacity, scaleTime(offer.unit_time, -1));
      // A row billing one whole period per unit (a sale, a flat line) keeps the
      // plain unit wording; a time row names the periods it spends.
      return offer.billed_time.num === 1 && offer.billed_time.den === 1
        ? `crediting ${units} of "${name}" exceeds what ${noun} ${billing.number} billed (${offer.billed}) less what is already credited (${timeLabel(already)})`
        : `crediting ${lines.map((l) => `${l.line.quantity} × ${timeLabel(l.time)}`).join(" + ")} period(s) of "${name}" is ` +
          `${timeLabel(consumed)} unit-periods, and ${noun} ${billing.number} billed ${timeLabel(capacity)} ` +
          `(${offer.billed} × ${timeLabel(offer.billed_time)}) less ${timeLabel(already)} already credited`;
    }
    // Then the units a units credit may take: the current segment, the time and the pool.
    const wholeUnits = lines.filter((l) => l.kind === "units").reduce((n, l) => n + l.line.quantity, 0);
    if (wholeUnits > offer.units) {
      return offer.stands_in_for !== undefined
        ? `crediting ${wholeUnits} of "${name}" exceeds the ${offer.units} of its units that stand in for ${offer.stands_in_for.join("/")}; credit those first, and the rest in another credit`
        : `crediting ${wholeUnits} of "${name}" exceeds what ${noun} ${billing.number} has left to credit there (${offer.units} of ${offer.billed})`;
    }
  }
  return null;
}

/** A requested over-billing credit line, as {@link overbillingCreditRefusal} reads it. */
export interface OverbillingCreditRequest {
  /** The billing row it credits. */
  path: readonly string[];
  name: string;
  quantity: number;
  /** A credit of TIME on `quantity` units, not of units: carried by the request, never inferred from its counts. */
  time: boolean;
}

/**
 * **Why an over-billing credit asks for more than the over-billing, or `null`** —
 * both sides (core#139). `offer` is the initiator's over-billing
 * (`buildOverbillingCreditsFor`), rebuilt inside the create's transaction, so a
 * client cannot credit against an offer that has since moved. Requests naming one
 * row are SUMMED per kind, as {@link creditRefusal} sums them. Whether the document
 * bills that initiator at all is the caller's own check.
 */
export function overbillingCreditRefusal(
  side: Side,
  initiator: { number: number },
  billing: { uid: string; number: number },
  offer: OverbillingCredits,
  requested: readonly OverbillingCreditRequest[],
): string | null {
  const { nouns } = ACTION_SIDES[side];
  const of = `${nouns.initiator} ${initiator.number}`;
  if (offer.notes.length === 0) {
    const refused = offer.refused.length > 0 ? ` (${offer.refused.length} line(s) refused: ${offer.refused[0].reason})` : "";
    return `${of} has no over-billing left to credit${refused}`;
  }
  const keyOf = (path: readonly string[], time: boolean) => `${pathKey(path)}|${time ? "time" : "units"}`;
  const allowed = new Map<string, number>();
  for (const line of offer.notes.flatMap((n) => n.lines)) {
    if (line.uid_billing !== billing.uid) continue;
    const k = keyOf(line.path_billing_item, line.credited_counts !== undefined);
    allowed.set(k, (allowed.get(k) ?? 0) + line.quantity);
  }
  const asked = new Map<string, number>();
  for (const line of requested) {
    const k = keyOf(line.path, line.time);
    const quantity = (asked.get(k) ?? 0) + line.quantity;
    asked.set(k, quantity);
    const cap = allowed.get(k) ?? 0;
    if (quantity > cap) {
      return `crediting ${quantity}${line.time ? " (by time)" : ""} of "${line.name}" exceeds what ${of} was over-billed on ${nouns.billing} ${billing.number} (${cap})`;
    }
  }
  return null;
}

/**
 * Why a write may not remove, merge, re-home or cut these billing rows, or `null`
 * when `stranded` is empty: each has a live credit with no row left to follow, or
 * with fewer units left than it took (`repointCredits`). An operator's edit refuses with this; a sync skips the
 * document instead, as it skips a frozen one, and the diff shows the difference.
 */
export function creditedRowRefusal(side: Side, stranded: readonly StrandedCreditLine[]): string | null {
  if (stranded.length === 0) return null;
  const { credit, initiator } = ACTION_SIDES[side].nouns;
  const cut = stranded.find((s) => s.units_left !== null);
  if (cut !== undefined) {
    return `${a(credit)} already takes back more of "${cut.name}" than the ${cut.units_left} this would leave billed; void the ${credit} first`;
  }
  const names = [...new Set(stranded.map((s) => `"${s.name}"`))].join(", ");
  return `${a(credit)} was raised from ${names}, so that line cannot be removed, merged or moved to another ${initiator}; void the ${credit} first`;
}

/** One row a credit of `n` units of a billing row pre-fills: {@link creditParts}' element. */
export interface CreditPart {
  /** The billing row's path. */
  path: string[];
  uid: string;
  /** Units pre-filled for this row. */
  quantity: number;
  /**
   * `true` when the row is bound to the credited root: a substitute kit's
   * component, which the API refuses to credit on its own. `false` for an
   * ordinary kit's component, which is a suggestion the operator may change.
   */
  bound: boolean;
}

/**
 * **The rows a credit of `n` units of the billing row at `path` pre-fills** —
 * one function, both sides (F15 item 5): the row itself, then, when it is a KIT
 * (ordinary or substitute), every line row below it at the document's own ratio.
 * A row of `q` units under a root of `Q` takes `(⌊cq/Q⌉, ⌊(c + n)q/Q⌉]`, `c` the
 * root's units already credited, half-up, so credits that sum to the root's
 * quantity sum to each row's. A row the ratio gives no unit is left out.
 *
 * BINDING only below a substitute kit's root (the fold reads its entries off the
 * root); a SUGGESTION below an ordinary kit's.
 *
 * Quantities only: each part's money is the writer's (`priceCreditNote`,
 * `billLineCreditParts`).
 *
 * @returns `[]` when no line row sits at `path`, or `n` is not positive
 */
export function creditParts<S extends Side>(
  billing: Pick<OfferBillingCore, "uid" | "items">,
  path: readonly string[],
  n: number,
  credits: readonly BillingFoldDocuments[S]["credit"][],
): CreditPart[] {
  const rows = billing.items.filter((r) => isLineItemType(r.type));
  const root = rows.find((r) => pathKey(r.path) === pathKey(path));
  if (root === undefined || n <= 0) return [];
  const notes = credits as readonly { status: string; items: readonly (KeyableCreditLine | CreditDividerRow)[] }[];
  const keyedRows = rows as unknown as { uid: string; path: string[] }[];
  const c = unitsCreditedBefore({ uid: billing.uid, rows: keyedRows }, root, notes);
  const out: CreditPart[] = [{ path: [...root.path], uid: root.uid, quantity: n, bound: false }];
  const Q = root.quantity ?? 0;
  if (Q <= 0) return out;
  const bound = creditRows(billing.items).kits.has(pathKey(root.path));
  const at = (units: number, q: number) => Math.floor((2 * units * q + Q) / (2 * Q));
  for (const row of rows) {
    if (row.path.length <= root.path.length || !root.path.every((p, i) => row.path[i] === p)) continue;
    const quantity = at(c + n, row.quantity ?? 0) - at(c, row.quantity ?? 0);
    if (quantity > 0) out.push({ path: [...row.path], uid: row.uid, quantity, bound });
  }
  return out;
}

/**
 * **Every action an operator may take on this billing document** (F15 items 3–4).
 *
 * - `issue` — {@link issueRefusal}, on both sides: a pushed bill is born
 *   `draft` (one-document-model rulings 41, 160) and issued as an invoice is,
 *   with no branch; an empty draft is not offered it (api-cloudrun#1536).
 * - `void` — {@link voidRefusal}.
 * - `close` — {@link closeRefusal}.
 * - `add_payment` / `allocate_credit` — the document has room ({@link settlementRoom}):
 *   the status `accepts_payment`, something is due and the side settles on it (a
 *   card bill does not); `max_cents` is the amount due.
 * - `reverse_settlement` — one offer per reversible row ({@link reversalRefusal}); a
 *   $0 document is un-closed by reversing its closure row (ruling 115).
 * - `add_credit` — a status live in Xero with credit left on a line ({@link creditableLines}).
 * - `edit_items` — always; `frozen_classes` from `INVOICE_FIELD_FREEZE`, both sides.
 * - `edit_date` / `edit_counterparty` — while their field class is not frozen.
 * - `push_to_xero` — {@link pushRefusal}.
 *
 * Gaps ({@link ACTION_GAPS}) are never offered.
 */
export function billingActionsFor<S extends Side>(
  side: S,
  doc: BillingOfferDocuments[S],
  ctx: BillingOfferContext<S>,
): DocumentActionOffer[] {
  const contract = statusContract(doc.status);
  if (!contract) return [];
  const offers: DocumentActionOffer[] = [];
  const offer = (action: DocumentActionId, extra: Omit<DocumentActionOffer, "key" | "action"> = {}) => {
    if (sideOffers(side, "billing", action)) offers.push({ key: action, action, ...extra });
  };
  if (issueRefusal(side, doc) === null) offer("issue");
  if (voidRefusal(side, doc, ctx.credits, ctx.initiators) === null) offer("void");
  if (closeRefusal(side, doc) === null) offer("close");
  const room = settlementRoom(side, doc);
  if (room > 0) {
    offer("add_payment", { max_cents: room });
    offer("allocate_credit", { max_cents: room });
  }
  if (sideOffers(side, "billing", "reverse_settlement")) {
    for (const row of ctx.settlements) {
      if (reversalRefusal(row, ctx.settlements, ACTION_SIDES[side].takesSettlement(doc)) !== null) continue;
      offers.push({ key: `reverse_settlement:${row.uid}`, action: "reverse_settlement", uid_settlement: row.uid });
    }
  }
  const lines = creditableLines(side, doc, ctx).filter((l) => l.units > 0 || l.unit_time.num > 0);
  if (lines.length > 0) offer("add_credit", { lines });
  const frozen = INVOICE_FIELD_CLASSES.filter((cls) => invoiceFieldIsFrozen(side, doc, cls));
  offer("edit_items", { money_frozen: frozen.includes("line_money"), frozen_classes: frozen });
  if (!frozen.includes("date")) offer("edit_date");
  if (!frozen.includes("counterparty")) offer("edit_counterparty");
  if (pushRefusal(side, doc, ctx.xero_sync_status) === null) offer("push_to_xero");
  return offers;
}

/** What an operator route asks to do to a billing document: each request carries only what its action reads. */
export type BillingActionRequest<S extends Side> =
  | { action: "issue" | "close" }
  | { action: "add_payment" | "allocate_credit"; amount_cents: number }
  /** The target row and any row that names it — never the whole list (module doc). */
  | { action: "reverse_settlement"; uid_settlement: string; settlements: readonly OfferSettlement[] }
  | { action: "void"; credits: readonly BillingFoldDocuments[S]["credit"][]; initiators: readonly OfferInitiatorDocuments<S>[] }
  | { action: "push_to_xero"; xero_sync_status: BillingXeroSyncStatus }
  | ({ action: "add_credit"; lines: readonly CappedCreditLine[] } & CreditableContext<S>);

/**
 * Refuse a billing action the catalog does not offer, or one past its offer's
 * limit. Operator routes only. An EDIT is `assertBillingEdit`'s
 * (`utils/billing-freeze.ts`): it is judged by the fields it would change.
 */
export function assertBillingAction<S extends Side>(
  side: S,
  doc: BillingOfferDocuments[S],
  request: BillingActionRequest<S>,
): void {
  const { action } = request;
  const noun = ACTION_SIDES[side].nouns.billing;
  const refuse = (message: string): never => {
    throw new DocumentActionRefusal(action, message);
  };
  const why = (reason: string | null) => {
    if (reason !== null) refuse(reason);
  };
  const gap = ACTION_GAPS[side][action];
  if (gap !== undefined) refuse(`${action} is not available on ${a(noun)}: ${gap.reason}`);
  if (!statusContract(doc.status)) refuse(`${noun} status "${doc.status}" admits no action`);
  switch (request.action) {
    case "issue":
      return why(issueRefusal(side, doc));
    case "close":
      return why(closeRefusal(side, doc));
    case "add_payment": {
      if (request.amount_cents <= 0) refuse("a payment must be more than $0");
      const room = settlementRoom(side, doc);
      if (room === 0) {
        refuse(
          ACTION_SIDES[side].takesSettlement(doc)
            ? `${a(doc.status)} ${noun} with ${doc.totals.amount_due_cents} cents due does not accept a payment`
            : `a card ${noun} is born paid by its bank transaction and takes no payment`,
        );
      }
      if (request.amount_cents > room) refuse(`a payment of ${request.amount_cents} cents exceeds the amount due (${room} cents)`);
      return;
    }
    case "allocate_credit": {
      if (request.amount_cents <= 0) refuse("an allocation must be more than $0");
      const room = settlementRoom(side, doc);
      if (room === 0) refuse(`${noun} ${doc.number} has nothing due to allocate credit to`);
      if (request.amount_cents > room) refuse(`an allocation of ${request.amount_cents} cents exceeds the ${room} cents due`);
      return;
    }
    case "reverse_settlement": {
      const row = request.settlements.find((r) => r.uid === request.uid_settlement) ??
        refuse(`settlement ${request.uid_settlement} is not on this ${noun}`);
      return why(reversalRefusal(row, request.settlements, ACTION_SIDES[side].takesSettlement(doc)));
    }
    case "void":
      return why(voidRefusal(side, doc, request.credits, request.initiators));
    case "push_to_xero":
      return why(pushRefusal(side, doc, request.xero_sync_status));
    case "add_credit":
      return why(creditRefusal(side, doc, request, request.lines));
  }
}

// ── the credit role ──────────────────────────────────────────────────

/** A credit, per side, as the offers read it. */
export interface CreditOfferDocuments {
  receivable: Pick<CreditNote, "uid" | "status" | "remaining_credit_cents"> & { counterparty: { xero_id: string | null } };
  payable: Pick<PurchaseCredit, "uid" | "status" | "remaining_credit_cents">;
}

/** A billing document a credit might be allocated to, per side. */
export interface AllocationTargets {
  receivable: { status: InvoiceStatusType; totals: { amount_due_cents: number }; counterparty: { xero_id: string | null } };
  /** `xero_contacts` is read from the two organizations: neither stored document carries one. */
  payable: { status: InvoiceStatusType; totals: { amount_due_cents: number }; xero_contacts: AllocationContacts } & Pick<PurchaseBill, "xero_document">;
}

/**
 * A settlement row drawing on a credit, as the credit's offers read it: an
 * allocation or a refund, and their reversals. `xero_id` and `origin` decide
 * whether a refund is reversible here (`reverse_settlement`).
 */
export type OfferCreditRow = OfferSettlement;

/** What {@link creditActionsFor} needs that the credit alone does not carry. */
export interface CreditOfferContext<S extends Side> {
  /** Every settlement drawing on the credit — allocations, refunds and their reversals. Required: a credit voids only with none live. */
  allocations: readonly OfferCreditRow[];
  /** The billing document an allocation would go to. `null` ⇒ the credit-level offer, the pair checks run once one is chosen. */
  target: AllocationTargets[S] | null;
}

/** Live rows drawing on the credit: an allocation (it settles a billing document) or a refund (it settles the credit itself). */
function liveDraws(rows: readonly OfferCreditRow[]): { allocations: number; refunds: number } {
  let allocations = 0;
  let refunds = 0;
  for (const row of liveSettlements(rows)) {
    const contract = (SETTLEMENT_CONTRACTS as Record<string, SettlementContract | undefined>)[row.type];
    if (!contract?.draws_credit || contract.reverses === "required") continue;
    if (contract.settles === "credit") refunds++;
    else allocations++;
  }
  return { allocations, refunds };
}

function voidCreditRefusal(side: Side, credit: { status: string }, rows: readonly OfferCreditRow[]): string | null {
  const noun = ACTION_SIDES[side].nouns.credit;
  if (!creditContract(credit.status)?.voidable) return `${a(credit.status)} ${noun} cannot be voided`;
  const { allocations, refunds } = liveDraws(rows);
  if (allocations > 0) return `the ${noun} has ${allocations} live allocation(s); reverse them first`;
  // Xero refuses to void a credit that carries a payment, and a cash refund IS
  // one, so it is removed in Xero first (api-cloudrun#1207).
  if (refunds > 0) return `the ${noun} has ${refunds} live refund(s); remove them in Xero first`;
  return null;
}

function allocationRefusal<S extends Side>(side: S, credit: CreditOfferDocuments[S], target: AllocationTargets[S] | null): string | null {
  const data = ACTION_SIDES[side];
  const noun = data.nouns.credit;
  if (!creditContract(credit.status)?.accepts_allocation) return `${a(credit.status)} ${noun} cannot be allocated`;
  if (credit.remaining_credit_cents <= 0) return `the ${noun} has no credit left`;
  if (target === null) return null;
  const billing = data.nouns.billing;
  if (settlementRoom(side, target) === 0) {
    return statusContract(target.status)?.accepts_payment && data.takesSettlement(target)
      ? `the ${billing} has nothing due`
      : `${a(target.status)} ${billing} does not accept credit`;
  }
  const contacts = data.creditContacts(credit, target);
  if (contacts.credit === null || contacts.credit !== contacts.billing) return `the ${noun} and the ${billing} are not on the same counterparty`;
  return null;
}

function refundRefusal(side: Side, credit: { status: string; remaining_credit_cents: number }): string | null {
  const noun = ACTION_SIDES[side].nouns.credit;
  if (!creditContract(credit.status)?.accepts_allocation) return `${a(credit.status)} ${noun} cannot be refunded`;
  if (credit.remaining_credit_cents <= 0) return `the ${noun} has no credit left`;
  return null;
}

/**
 * **Every action an operator may take on this credit.**
 *
 * - `void_credit` — the status is voidable and no allocation or refund is live.
 * - `allocate_credit` — credit left; with a target, one that accepts credit,
 *   owes something and sits under the same Xero contact ({@link ActionSide.creditContacts}). `max_cents` is the remaining
 *   credit, capped by the target's due.
 * - `record_refund` — credit-level only (no target), credit left.
 * - `reverse_settlement` — one offer per reversible REFUND row
 *   ({@link reversalRefusal}, the billing role's rule). An allocation is
 *   reversed from the billing document it settles, so it is not offered here.
 */
export function creditActionsFor<S extends Side>(
  side: S,
  credit: CreditOfferDocuments[S],
  ctx: CreditOfferContext<S>,
): DocumentActionOffer[] {
  if (!creditContract(credit.status)) return [];
  const offers: DocumentActionOffer[] = [];
  const offer = (action: DocumentActionId, extra: Omit<DocumentActionOffer, "key" | "action"> = {}) => {
    if (sideOffers(side, "credit", action)) offers.push({ key: action, action, ...extra });
  };
  if (voidCreditRefusal(side, credit, ctx.allocations) === null) offer("void_credit");
  if (allocationRefusal(side, credit, ctx.target) === null) {
    const max = ctx.target === null
      ? credit.remaining_credit_cents
      : Math.min(credit.remaining_credit_cents, ctx.target.totals.amount_due_cents);
    offer("allocate_credit", { max_cents: max });
  }
  if (ctx.target === null && refundRefusal(side, credit) === null) offer("record_refund", { max_cents: credit.remaining_credit_cents });
  if (sideOffers(side, "credit", "reverse_settlement")) {
    for (const row of ctx.allocations) {
      if (!settlesCredit(row) || reversalRefusal(row, ctx.allocations, true) !== null) continue;
      offers.push({ key: `reverse_settlement:${row.uid}`, action: "reverse_settlement", uid_settlement: row.uid });
    }
  }
  return offers;
}

/** Does this row settle the credit itself (a refund or its reversal), rather than a billing document? */
function settlesCredit(row: OfferCreditRow): boolean {
  return (SETTLEMENT_CONTRACTS as Record<string, SettlementContract | undefined>)[row.type]?.settles === "credit";
}

/** What an operator route asks to do to a credit. */
export type CreditActionRequest<S extends Side> =
  | { action: "void_credit"; allocations: readonly OfferCreditRow[] }
  | { action: "allocate_credit"; amount_cents: number; target: AllocationTargets[S] | null }
  | { action: "record_refund"; amount_cents: number }
  /** A refund row and any row that names it — never the whole list (module doc). */
  | { action: "reverse_settlement"; uid_settlement: string; settlements: readonly OfferCreditRow[] };

/** Refuse a credit action the catalog does not offer, or one past its limit. Operator routes only. */
export function assertCreditAction<S extends Side>(side: S, credit: CreditOfferDocuments[S], request: CreditActionRequest<S>): void {
  const refuse = (message: string): never => {
    throw new DocumentActionRefusal(request.action, message);
  };
  const noun = ACTION_SIDES[side].nouns.credit;
  const gap = ACTION_GAPS[side][request.action];
  if (gap !== undefined) refuse(`${request.action} is not available on ${a(noun)}: ${gap.reason}`);
  switch (request.action) {
    case "void_credit": {
      const why = voidCreditRefusal(side, credit, request.allocations);
      if (why !== null) refuse(why);
      return;
    }
    case "record_refund": {
      if (request.amount_cents <= 0) refuse("a refund must be more than $0");
      const why = refundRefusal(side, credit);
      if (why !== null) refuse(why);
      if (request.amount_cents > credit.remaining_credit_cents) {
        refuse(`a refund of ${request.amount_cents} cents exceeds ${credit.remaining_credit_cents} cents of remaining credit`);
      }
      return;
    }
    case "reverse_settlement": {
      const row = request.settlements.find((r) => r.uid === request.uid_settlement) ??
        refuse(`settlement ${request.uid_settlement} is not on this ${noun}`);
      if (!settlesCredit(row)) refuse(`settlement ${row.uid} settles a billing document; reverse it from there`);
      const why = reversalRefusal(row, request.settlements, true);
      if (why !== null) refuse(why);
      return;
    }
    case "allocate_credit": {
      if (request.amount_cents <= 0) refuse("an allocation must be more than $0");
      const why = allocationRefusal(side, credit, request.target);
      if (why !== null) refuse(why);
      const max = request.target === null
        ? credit.remaining_credit_cents
        : Math.min(credit.remaining_credit_cents, request.target.totals.amount_due_cents);
      if (request.amount_cents > max) refuse(`an allocation of ${request.amount_cents} cents exceeds ${max} cents`);
      return;
    }
  }
}

// ── the initiator role ───────────────────────────────────────────────

/** An initiator, per side, as the offers read it. */
export interface InitiatorOfferDocuments {
  receivable: Pick<Order, "uid" | "number" | "status" | "items" | "destinations">;
  payable: Pick<Purchase, "uid" | "number" | "status" | "items" | "destinations">;
}

/**
 * One initiator line's custody, side-neutral: `received` is the units custody
 * has MOVED for the line (payable: arrived; receivable: past the plan,
 * `staged` included), `returned` the units no longer away (payable: no longer
 * owed to the supplier; receivable: physically back, `lost` excluded). Build
 * either side's map with `custodyBySourceItem(ladder, movements)`
 * (`utils/journal.ts`): `"inbound"` over a purchase's movements, `"outbound"`
 * over an order's (ruling 65a, D5).
 */
export type { InitiatorLineCustody };

/** What {@link initiatorActionsFor} needs that the initiator alone does not carry. Every key is required. */
export interface InitiatorOfferContext<S extends Side> {
  /** EVERY billing document linked to the initiator, live or not, never a page. */
  billing: readonly BillingFoldDocuments[S]["billing"][];
  /** EVERY credit against them. */
  credits: readonly BillingFoldDocuments[S]["credit"][];
  /** The formulas and holidays an extension is metered with (ruling 8). */
  accounting: AccountingContext;
  /** Each line's custody, by its path joined with "/". A line with no entry has moved nothing. */
  custody: ReadonlyMap<string, InitiatorLineCustody>;
  /** The instant the offer is made for, a Chicago instant: an open hire bills its time up to it. */
  now: string;
  /** Lost and damaged units not yet billed (`seedReplacementLines`). */
  replacement_units: number;
  /** Cleaning and maintenance units not yet billed (`seedOnRequestLines`); 0 where `settings/billing` leaves the reason unmapped. */
  on_request_units: number;
}

const NO_CUSTODY: InitiatorLineCustody = NO_LINE_CUSTODY;

/**
 * **Has anything happened to this line that makes it history as well as an
 * order?** Ruling 102: the account NAMES it (a live billing row, a substitute
 * standing in for it, a live credit that took something back), or, on a line
 * that moves custody, custody has moved units for it. A touched line is not
 * moved across bases. It MAY be removed or reduced (custody unification rulings
 * 229, 323): a handled row stays on the custody document and a billed one on its
 * bill, and the difference is surfaced.
 */
export function initiatorLineTouched(side: Side, line: Pick<LineAccount, "named" | "item">, custody: InitiatorLineCustody): boolean {
  return line.named || (movesCustody(side, line.item.type) && custody.received > 0);
}

/** A per-line offer's key: the action and the line's path, the row identity. */
export function lineActionKey(action: DocumentActionId, path: readonly string[]): string {
  return `${action}:${pathKey(path)}`;
}

/**
 * The initiator's billing account: what every offer here reads, never a re-fold.
 * Built over {@link billableInitiator} at `now`, the SAME clipped initiator the
 * remainder builder reads (6e-0d2), so `create_remaining_billing` cannot answer
 * "nothing to bill" for an open hire billed once while the builder bills its time.
 */
function initiatorAccount<S extends Side>(side: S, initiator: InitiatorOfferDocuments[S], ctx: InitiatorOfferContext<S>): InitiatorAccount {
  const billable = billableInitiator(side, initiator as RemainderInitiators[S], ctx.now);
  return accountBilling(side, billable as AccountedInitiator, ctx.billing, ctx.credits, ctx.accounting, ctx.custody);
}

/**
 * **The over-billing credits {@link initiatorActionsFor} offers**, over the SAME
 * account (`credit_overbilling` is offered exactly when `notes` is non-empty). The
 * payable over-billing supplier-credit create (one-document-model ruling 119)
 * rebuilds it inside its transaction and caps each line by it, so the server and
 * the menu's preview read one account rather than two built alike.
 */
export function buildOverbillingCreditsFor<S extends Side>(
  side: S,
  initiator: InitiatorOfferDocuments[S],
  ctx: InitiatorOfferContext<S>,
): OverbillingCredits {
  return buildOverbillingCredits(initiatorAccount(side, initiator, ctx));
}

/**
 * **Every action an operator may take on this initiator and its lines.** Per-line
 * offers follow the initiator-level ones, in line order.
 *
 * - `create_billing` — the initiator is not canceled; `bill_lines` names every
 *   line with something to bill (ruling 114): a flat line's units the account
 *   leaves (`remaining.units`), a TIME line its ordered units (what is left of its
 *   time is the one remainder builder's, `buildRemainder`).
 * - `create_remaining_billing` — the account finds a line the remainder would bill
 *   ({@link remainingBilling}). An over-billed line is not one: it is `credit_overbilling`'s.
 * - `create_replacement_billing` / `create_service_charge_billing` — their unit counts.
 * - `credit_overbilling` — `buildOverbillingCredits` offers at least one note.
 * - `add_credit` — (payable, until ruling 112) any billing document exists.
 * - `edit_items` — always; `frozen_classes` from `INITIATOR_FIELD_FREEZE`. `items`
 *   among them means no row may change ({@link assertInitiatorEdit} refuses it).
 * - per line: `remove_item`, on a kit header too (it takes its
 *   subtree); `change_basis` on an untouched line ({@link initiatorLineTouched})
 *   with a formula.
 */
export function initiatorActionsFor<S extends Side>(
  side: S,
  initiator: InitiatorOfferDocuments[S],
  ctx: InitiatorOfferContext<S>,
): DocumentActionOffer[] {
  const offers: DocumentActionOffer[] = [];
  const offer = (action: DocumentActionId, extra: Omit<DocumentActionOffer, "key" | "action"> = {}) => {
    if (sideOffers(side, "initiator", action)) offers.push({ key: action, action, ...extra });
  };
  const open = initiator.status !== "canceled";
  const account = initiatorAccount(side, initiator, ctx);
  const custodyOf = (path: readonly string[]) => ctx.custody.get(pathKey(path)) ?? NO_CUSTODY;
  const lines = account.lines.filter((l) => !isKitHeaderLine(l.item));

  if (open) {
    const bill_lines: BillableLine[] = [];
    for (const l of lines) {
      const max = basisOf(l.item) === "time" ? l.ordered : l.remaining.units;
      if (max > 0) bill_lines.push({ path: [...l.path], uid: l.item.uid, max_quantity: max });
    }
    offer("create_billing", { bill_lines });
    if (remainingBilling(account).bills) offer("create_remaining_billing");
    if (ctx.replacement_units > 0) offer("create_replacement_billing");
    if (ctx.on_request_units > 0) offer("create_service_charge_billing");
  }
  if (buildOverbillingCredits(account).notes.length > 0) offer("credit_overbilling");
  // A credit draws on issued billing only (ruling 162), so a purchase or order
  // billed only by drafts offers none: the server would refuse it.
  if (ctx.billing.some((b) => billingInCreditPool(b))) offer("add_credit");
  offer("edit_items", {
    frozen_classes: INITIATOR_FIELD_CLASSES.filter((cls) =>
      INITIATOR_FIELD_FREEZE[cls].scope === "document" && initiatorFieldIsFrozen(side, initiator, cls)
    ),
  });

  const line = (action: DocumentActionId, path: readonly string[]) => {
    if (sideOffers(side, "initiator", action)) offers.push({ key: lineActionKey(action, path), action, path: [...path] });
  };
  for (const l of lines) {
    line("remove_item", l.path);
    const hasFormula = Boolean((l.item.price as { price_formula?: unknown } | undefined)?.price_formula);
    const custody = custodyOf(l.path);
    const facts = { type: l.item.type, received: custody.received, touched: initiatorLineTouched(side, l, custody) };
    if (hasFormula && !initiatorFieldIsFrozen(side, initiator, "basis", facts)) line("change_basis", l.path);
  }
  // A kit header has no receipt or bill of its own; removing it takes its subtree.
  for (const header of account.lines.filter((l) => isKitHeaderLine(l.item))) line("remove_item", header.path);
  return offers;
}

// ── the initiator's billing advisory (ruling 210) ────────────────────

/**
 * What {@link initiatorBillingAdvisory} needs. Unlike the offer contexts (module
 * rule 2), the documents may be `null`, meaning **not read** — not yet loaded, or
 * not readable by this viewer (a viewer without `creditNotes.read`). That is the
 * `LossRecordView.billed` meaning (`utils/custody.ts`), never "looked, and it is
 * gone". A `null` makes the advisory answer `computed: false` with a reason, never
 * a figure: an advisory has no server behind it to refuse an over-answer.
 */
export interface InitiatorAdvisoryContext<S extends Side> {
  /** EVERY billing document linked to the initiator, live or not; `null` when not read. */
  billing: InitiatorOfferContext<S>["billing"] | null;
  /** EVERY credit against them; `null` when not read or not readable. */
  credits: InitiatorOfferContext<S>["credits"] | null;
  /** The formulas and holidays an extension is metered with; `null` while they load. */
  accounting: AccountingContext | null;
  /** Each line's custody, by its path joined with "/", on BOTH sides. A line with no entry has moved nothing. */
  custody: ReadonlyMap<string, InitiatorLineCustody>;
  /** The instant the advisory is made for, a Chicago instant: an open hire meters to it (`billableInitiator`). */
  now: string;
}

/** What the advisory reports. A line may carry more than one line code: each is its own fact. */
export type InitiatorAdvisoryCode =
  /** Custody has moved units for a line, and no live billing document exists. Not on a canceled initiator. */
  | "custody_unbilled"
  /** A canceled initiator still has a live billing document. */
  | "billing_on_canceled"
  /** A credit reverses a line the fold could not attribute to a billing row, so nothing netted it (`InitiatorAccount.credits_unkeyed`). */
  | "credits_unkeyed"
  /** A line with units that no live billing row or credit names. Never an exchange line (shown, never owed). */
  | "line_unbilled"
  /** A line billed beyond what it holds: units, or time a shortened window took back. */
  | "line_overbilled"
  /** A stated line whose billed money is not what its billed units cost (`LineAccount.disagrees` holds `"money"`). */
  | "stated_money_mismatch"
  /** A named line a remainder would still bill: units or owed time left. Never an exchange line. */
  | "line_billed_short"
  /** Rows the billing documents carry that the initiator does not. */
  | "billed_beyond_initiator";

/** Why the advisory did not answer. */
export type InitiatorAdvisoryUnansweredReason =
  /** The billing documents were not read. */
  | "billing_unread"
  /** The credits were not read, or this viewer may not read them. */
  | "credits_unread"
  /** The formulas and holidays have not loaded. */
  | "accounting_unread"
  /** A billing document does not match the initiator's structure, so no line could be compared. */
  | "unaligned"
  /** A live billing document is CRMS-authored (receivable data). */
  | "crms_blocked";

/** Each code's severity, fixed per code: the writer states it once, so both sides' menus fold it alike. */
export const INITIATOR_ADVISORY_SEVERITY: Readonly<Record<InitiatorAdvisoryCode, "warning" | "info">> = {
  custody_unbilled: "warning",
  billing_on_canceled: "warning",
  credits_unkeyed: "warning",
  line_unbilled: "warning",
  line_overbilled: "warning",
  stated_money_mismatch: "warning",
  line_billed_short: "info",
  billed_beyond_initiator: "info",
};

/** One advisory finding. */
export interface InitiatorAdvisoryFinding {
  code: InitiatorAdvisoryCode;
  /** Initiator-relative line paths; empty on a document-level code. */
  paths: string[][];
  /**
   * `billed_beyond_initiator`'s rows no leg could be named for, so they have no
   * initiator-relative path: each at its DOCUMENT path, scope divider first,
   * beside that document's uid. Empty otherwise.
   */
  rows: { document_uid: string; path: string[] }[];
  /** The documents the finding is about (`credits_unkeyed`, `billing_on_canceled`, `billed_beyond_initiator`). Empty otherwise. */
  documents: string[];
}

/** {@link initiatorBillingAdvisory}'s answer. */
export type InitiatorBillingAdvisory =
  | {
    computed: true;
    /** The highest severity among the findings; `null` when there are none. */
    severity: "warning" | "info" | null;
    findings: InitiatorAdvisoryFinding[];
    /**
     * Lines a remainder would bill, kit headers included: `create_remaining_billing`'s
     * own predicate over the same account, so the count and the offer cannot
     * disagree. `null` where no account was built (no live billing, accounting not loaded).
     */
    remaining_lines: number | null;
  }
  | { computed: false; reason: InitiatorAdvisoryUnansweredReason };

const remainingLines = (account: InitiatorAccount): number => account.lines.filter((l) => l.remaining.bills).length;

function advised(findings: InitiatorAdvisoryFinding[], remaining_lines: number | null): InitiatorBillingAdvisory {
  const severities = findings.map((f) => INITIATOR_ADVISORY_SEVERITY[f.code]);
  const severity = severities.includes("warning") ? "warning" : severities.includes("info") ? "info" : null;
  return { computed: true, severity, findings, remaining_lines };
}

const finding = (code: InitiatorAdvisoryCode, o: Partial<Omit<InitiatorAdvisoryFinding, "code">> = {}): InitiatorAdvisoryFinding =>
  ({ code, paths: o.paths ?? [], rows: o.rows ?? [], documents: o.documents ?? [] });

/**
 * **Is this initiator billed right?** — one answer for both sides' billing menus
 * (one-document-model ruling 210), read off the SAME account the offers read
 * ({@link initiatorActionsFor}: `billableInitiator` at `now`), so "N Lines Left"
 * and `create_remaining_billing` cannot disagree. It reports and offers nothing:
 * a remedy is an offer's.
 *
 * In order:
 * 1. billing not read → not computed;
 * 2. a canceled initiator: `billing_on_canceled` while a billing document is live, else clean;
 * 3. no live billing document (a draft is live, a void is not): `custody_unbilled`
 *    where custody moved a line whose type moves custody, else clean — answered
 *    without the credits, as before custody moves owing nothing is the normal state;
 * 4. credits or accounting not read → not computed: no count without what nets it;
 * 5. the account's refusal, split by reason (`unaligned` first, then `crms_blocked`);
 * 6. `credits_unkeyed`, then each non-kit-header line's codes, then `billed_beyond_initiator`.
 *
 * Field, substitution, move and out-of-service differences are not findings:
 * they stay on their rows (the document diff).
 */
export function initiatorBillingAdvisory<S extends Side>(
  side: S,
  initiator: InitiatorOfferDocuments[S],
  ctx: InitiatorAdvisoryContext<S>,
): InitiatorBillingAdvisory {
  if (ctx.billing === null) return { computed: false, reason: "billing_unread" };
  const fold: BillingFoldSide<BillingFoldDocuments[S]["billing"], BillingFoldDocuments[S]["credit"]> = BILLING_FOLD[side];
  const live = ctx.billing.filter((b) => billingIsLive(b));
  const accountOver = (credits: InitiatorOfferContext<S>["credits"], accounting: AccountingContext) =>
    initiatorAccount(side, initiator, { billing: ctx.billing!, credits, accounting, custody: ctx.custody, now: ctx.now, replacement_units: 0, on_request_units: 0 });

  if (initiator.status === "canceled") {
    return live.length > 0
      ? advised([finding("billing_on_canceled", { documents: live.map((b) => fold.billingHeader(b).uid) })], 0)
      : advised([], 0);
  }

  if (live.length === 0) {
    // With no live billing nothing nets, so an unread credit list cannot change the count.
    const remaining = ctx.accounting === null ? null : remainingLines(accountOver(ctx.credits ?? [], ctx.accounting));
    const moved = (initiator.items as readonly { type: string; path?: readonly string[] }[])
      .filter((it) => isLineItemType(it.type) && it.path !== undefined && movesCustody(side, it.type) && (ctx.custody.get(pathKey(it.path))?.received ?? 0) > 0)
      .map((it) => [...it.path!]);
    return advised(moved.length > 0 ? [finding("custody_unbilled", { paths: moved })] : [], remaining);
  }

  if (ctx.credits === null) return { computed: false, reason: "credits_unread" };
  if (ctx.accounting === null) return { computed: false, reason: "accounting_unread" };
  const account = accountOver(ctx.credits, ctx.accounting);
  if (account.unaligned.length > 0) return { computed: false, reason: "unaligned" };
  if (account.crms_blocked) return { computed: false, reason: "crms_blocked" };

  const findings: InitiatorAdvisoryFinding[] = [];
  if (account.credits_unkeyed.length > 0) findings.push(finding("credits_unkeyed", { documents: [...account.credits_unkeyed] }));
  const per = new Map<InitiatorAdvisoryCode, string[][]>();
  const add = (code: InitiatorAdvisoryCode, path: readonly string[]) => {
    if (!per.has(code)) per.set(code, []);
    per.get(code)!.push([...path]);
  };
  for (const l of account.lines) {
    if (isKitHeaderLine(l.item)) continue;
    const owed = l.kind !== "exchange";
    if (owed && !l.named && l.ordered > 0) add("line_unbilled", l.path);
    if (l.overbilled.units > 0 || l.overbilled.shortened.length > 0) add("line_overbilled", l.path);
    if (l.disagrees.has("money")) add("stated_money_mismatch", l.path);
    if (owed && l.named && l.remaining.bills) add("line_billed_short", l.path);
  }
  for (const code of ["line_unbilled", "line_overbilled", "stated_money_mismatch", "line_billed_short"] as const) {
    const paths = per.get(code);
    if (paths) findings.push(finding(code, { paths }));
  }
  // A placed line is at an initiator-relative path; a skipped row has none, so it
  // keeps its document's path beside the document's uid. The two never mix.
  const { lines, documentUids, skipped } = account.document_only;
  if (lines.length > 0 || skipped.length > 0) {
    const paths = lines.map((item) => [...(item.path ?? [])]);
    const documents = [...new Set([...paths.flatMap((p) => documentUids.get(pathKey(p)) ?? []), ...skipped.map((s) => s.documentUid)])];
    const rows = skipped.map((s) => ({ document_uid: s.documentUid, path: [...s.path] }));
    findings.push(finding("billed_beyond_initiator", { paths, rows, documents }));
  }
  return advised(findings, remainingLines(account));
}

/** What an operator route asks to do from an initiator. */
export type InitiatorActionRequest =
  | {
    action:
      | "create_billing"
      | "create_remaining_billing"
      | "create_replacement_billing"
      | "create_service_charge_billing"
      | "credit_overbilling"
      | "add_credit";
  }
  | { action: "remove_item" | "change_basis"; path: readonly string[] };

/** Refuse an initiator action the catalog does not offer. Operator routes only. */
export function assertInitiatorAction<S extends Side>(
  side: S,
  initiator: InitiatorOfferDocuments[S],
  ctx: InitiatorOfferContext<S>,
  request: InitiatorActionRequest,
): void {
  const k = "path" in request ? lineActionKey(request.action, request.path) : request.action;
  if (initiatorActionsFor(side, initiator, ctx).some((o) => o.key === k)) return;
  const noun = ACTION_SIDES[side].nouns.initiator;
  const gap = ACTION_GAPS[side][request.action];
  throw new DocumentActionRefusal(
    request.action,
    gap !== undefined
      ? `${request.action} is not available on ${a(noun)}: ${gap.reason}`
      : initiator.status === "canceled" && request.action.startsWith("create_")
      ? `${noun} ${initiator.number} is canceled and cannot be billed`
      : `"${request.action}" has nothing to do on ${noun} ${initiator.number} as it stands`,
  );
}

/** What an operator route asks to change on an initiator, judged on the initiator alone. */
export type InitiatorEditRequest = { action: "edit_items" };

/**
 * **Refuse an edit to a frozen field class of an order or a purchase**, by
 * `INITIATOR_FIELD_FREEZE`. Apart from {@link assertInitiatorAction} because a
 * frozen `edit_items` is still OFFERED (naming its frozen classes), so membership
 * in the offers cannot refuse it, and because it needs no offer context.
 *
 * Call it when the write changes an item or a destination, with the status the
 * write will LEAVE the initiator at, so one write may reopen and edit. Operator
 * routes only.
 */
export function assertInitiatorEdit(
  side: Side,
  initiator: { number: number; status: InitiatorStatus },
  request: InitiatorEditRequest,
): void {
  const { action } = request;
  const noun = ACTION_SIDES[side].nouns.initiator;
  const gap = ACTION_GAPS[side][action];
  if (gap !== undefined) throw new DocumentActionRefusal(action, `${action} is not available on ${a(noun)}: ${gap.reason}`);
  switch (action) {
    case "edit_items":
      if (initiatorFieldIsFrozen(side, initiator, "items")) {
        throw new DocumentActionRefusal(action, `${noun} ${initiator.number} is ${initiator.status}, so its items cannot change`);
      }
      return;
  }
}

// ── the remainder (ruling 101) ───────────────────────────────────────

// `remainingBilling` is the remainder's DECISION author, beside the account it
// reads (`utils/quantityAccounting.ts`), so the receivable row author can call it
// without an import cycle. Re-exported here: it is the catalog's
// `create_remaining_billing` answer on both sides.
export { remainingBilling, type RemainingBilling } from "./quantityAccounting.ts";
