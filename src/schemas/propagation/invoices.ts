/**
 * Invoice propagation rules — bidirectional invoice↔order cross-references.
 *
 * 1. create-invoice: co-writes invoice summary (uid, number, status) to each
 *    referenced order's `invoices` array and `query_by_invoices`. It no longer
 *    writes the order's `status`: a referenced `draft` order is reserved
 *    through update-order BEFORE this transaction (api-cloudrun#1151), so the
 *    raise runs the booking reconcile and the fulfillment sync like any edit.
 *
 * 2. update-invoice: CONVERGES each order's `invoices` array entry on the
 *    invoice document — on every invoice write, not only when the status moved.
 *    The cash-settlement writers declare their own transactions in
 *    `./settlements.ts`; they used to borrow this one.
 *
 * 3. update-order → invoices: when an order's items, destinations, subject,
 *    reference, or organization change, unsettled invoices (no unreversed
 *    settlement)
 *    referencing the order via query_by_orders are updated — items and
 *    destinations scoped by order are selectively synced (respecting
 *    invoice-side overrides); scalar fields co-write only if the invoice
 *    value still matches the prev order value (else the invoice-side edit
 *    is treated as an override and kept). When an order is canceled, its
 *    scoped items, destinations, and uid are removed from unpaid invoices.
 *
 * Traced from: api-cloudrun/src/services/invoices.ts, orders.ts
 */
import type {
  CollectionRule,
  EnforcementRef,
  PropagationModule,
  TransactionDefinition,
} from "./types.ts";

// ── What checks these rules ─────────────────────────────────────────

/**
 * The forward half of the cross-reference, asserted on a real create: the
 * order's `invoices[]` entry and its `query_by_invoices` array both appear.
 */
const INVOICE_BACKREF_CREATED: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/invoices/invoices.test.ts::POST /invoices - creates a draft invoice",
  clause:
    "3 of the entry's 4 fields — `invoices.length`, `invoices[0].uid`, `invoices[0].status` and the whole `query_by_invoices` array. `invoices[0].number` is not asserted. Runs in `deno task test` (pre-push), not the hermetic CI gate.",
  gates: true,
};

/**
 * The mirror merge itself, as a pure function over typed inputs.
 *
 * Deliberately a **unit** test on `convergeInvoiceRefs` rather than an
 * integration assertion on one writer's happy path — mirroring how the reverse
 * (order→invoice) direction enforces on pure functions in
 * `core/tests/invoices.test.ts`. An integration pointer certifies the path it
 * drives and nothing else, which is exactly how EIGHT writers came to share one
 * pointer that admitted in its own `clause` that it covered a single transition
 * (api-cloudrun#453). "Has a pointer" and "is enforced" are different
 * predicates, and only the first is checked mechanically.
 */
const MIRROR_CONVERGES: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/unit/orderInvoiceMirror.test.ts::convergeInvoiceRefs: returns the INPUT ARRAY IDENTITY when the mirror agrees",
  clause:
    "the merge, writer-independently — the named entry is rewritten when (and only when) it disagrees, the INPUT ARRAY IDENTITY comes back when it agrees (the no-write contract every caller gates on), no ref is added or removed, and `number` converges without reporting a status change. Hermetic, in `deno task gate`. Says nothing about whether any given writer calls it — that is what `MIRROR_HAS_ONE_AUTHOR` is for.",
  gates: true,
};

/**
 * That every writer routes through the one merge, rather than spelling it again.
 *
 * ⚠️ A **location** ratchet, and on its own that is not enough: Ratchet G pinned
 * the money `_str` renderer to exactly one file, stayed green, and that one file
 * was wrong — every money mirror in both environments rendered 100× until
 * 2026-08-08. A single source of truth guarantees ONE implementation, never a
 * correct one. It is listed here only ALONGSIDE `MIRROR_CONVERGES`.
 */
const MIRROR_HAS_ONE_AUTHOR: EnforcementRef = {
  kind: "test",
  ref: "api-cloudrun/tests/unit/orderInvoiceMirrorCoverage.test.ts",
  clause:
    "the one-author clause — no second copy of the mirror merge in `src/`, every `src/` file writing the `invoices:` key onto an order is catalogued, and every `scripts/` file writing `invoices/` is catalogued with the note that its mirror converges via the backstop. Structural only: says nothing about what the merge produces.",
  gates: true,
};

const INVOICE_BACKREF_STATUS_FOLLOWS: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/invoices/invoices.test.ts::POST payment - paid status propagates to order invoices[]",
  clause:
    "one writer end-to-end — settling an issued invoice flips it to `paid` AND the order's `invoices[0].status` follows in the same request. The settlement path specifically; the other seven writers are covered by `MIRROR_CONVERGES` + `MIRROR_HAS_ONE_AUTHOR` rather than by this.",
  gates: true,
};

/**
 * That the mirror converges when it has ALREADY drifted — the property no
 * change-gated writer can have, and the one whose absence made api-cloudrun#453
 * permanent rather than transient.
 */
const MIRROR_CONVERGES_WHEN_STALE: EnforcementRef = {
  kind: "test",
  ref: "api-cloudrun/tests/integration/invoices/orderInvoiceMirror.test.ts",
  clause:
    "the convergence clause end-to-end — a stale mirror is repaired by an invoice write that does NOT move status; an invoice write that changes nothing writes no order document; and the post-crash state of `createSettlement` (invoice CAS'd to `paid`, mirror left at `issued`) converges. Runs in `deno task test` (pre-push), not the hermetic CI gate.",
  gates: true,
};

/**
 * The selective-sync semantics are pure functions in `@cfs/core/utils/invoices`,
 * and they are where the override policy actually lives — so the tests over them
 * are the real enforcement, not an approximation of it.
 */
const SELECTIVE_SYNC_SEMANTICS: EnforcementRef = {
  kind: "test",
  ref: "core/tests/invoices.test.ts::syncOrderToInvoiceSelective",
  clause:
    "the override policy, per helper. The automatic per-save sync is PER FIELD: `syncOrderToInvoiceSelective` and `syncOrderDestinationsSelective` merge each shared field of a matched row or pair, taking the order's new value unless the invoice's differs from the order's PREVIOUS one, with derived fields never compared and recomputed afterwards. The field set is read off the two schemas (`orderInvoiceSharedFields`), so there is no list here to drift — and no whole-row or whole-pair freeze: one differing field no longer freezes its siblings. Membership is ONE row rule for lines, groups and destination dividers (core#126): a row on both orders that the invoice lacks was DECLINED and stays out unless a new order line beneath it re-opens it; a row new on the order is projected, unless the invoice already bills that product there as a substitute with no units of its own, which then follows the new line (core#139); a row on the previous order only goes unless overridden; a row on neither order is the invoice's own. In `syncOrderDestinationScope` a pair follows its destination divider and decides no membership of its own (an overridden pair still keeps a destination the order deleted). The operator's hard resync is a DIFFERENT policy and keeps its own: `syncOrderItems` rebuilds a scope from the order, discarding overrides and dropping removed lines, preserving only the invoice-only fields named by `INVOICE_ONLY_ITEM_FIELDS`, less a substitution claim on a line it restored — RE-DERIVE that set from the list rather than counting it here, which this clause got wrong three times. Does NOT cover the FREEZE predicate that decides which invoices are eligible.",
  gates: true,
};

const ORDER_SCOPED_REMOVAL: EnforcementRef = {
  kind: "test",
  ref: "core/tests/invoices.test.ts::removeOrderScopedItems",
  clause:
    "the scoped-removal half — `removeOrderScopedItems` drops one order divider's whole subtree and keeps the other's. Says nothing about `query_by_orders` or the totals recompute that follow it.",
  gates: true,
};

/** The refuse arm of a cancel's or an emptying edit's invoice void (api-cloudrun#1594 item 2). */
const INVOICE_VOID_REFUSED: EnforcementRef = {
  kind: "test",
  ref: "core/tests/document-actions.test.ts::api-cloudrun#1594 item 2 (receivable): the twin — an order's cancel and an emptying edit refuse where the invoice's void would strand a credit note",
  clause:
    "an invoice whose void would strand a live credit note (`voidStrandsCreditRefusal`, the operator's own rule) refuses the cancel or the edit instead. Does NOT cover the api mapping it to 400 `ACTION_REFUSED`, nor the completeness of the credits it reads.",
  gates: true,
};

// ── create-invoice ──────────────────────────────────────────────────

const createInvoiceRules: CollectionRule[] = [
  {
    id: "create-invoice:invoice-to-orders",
    source: "invoices",
    target: "orders",
    mode: "co-write",
    invariant:
      "Orders carry a denormalized array of their invoices so the UI can show invoice status without a collection-group query. A draft order referenced by a new invoice is first reserved through update-order, before the invoice transaction runs, so its bookings, stock claim and fulfillment status follow from the order writer (api-cloudrun#1151); a draft order seen inside the invoice transaction is a 409.",
    enforced_by: [INVOICE_BACKREF_CREATED],
    transaction: "create-invoice",
    fields: [
      { source: ["uid"], target: ["invoices", "uid"] },
      { source: ["number"], target: ["invoices", "number"] },
      { source: ["status"], target: ["invoices", "status"] },
      {
        source: ["uid"],
        target: ["query_by_invoices"],
        transform: "append invoice uid to array",
      },
    ],
  },
];

const createInvoiceTransaction: TransactionDefinition = {
  id: "create-invoice",
  description:
    "Creates an invoice, co-writes invoice summary to each referenced order, and cowrites a default thread.",
  steps: [
    "create-invoice:invoice-to-orders",
    "cowrite-thread:invoices-to-thread",
    "cowrite-thread:thread-to-invoices",
  ],
};

// ── update-invoice (status → orders) ────────────────────────────────

const updateInvoiceOrderRules: CollectionRule[] = [
  {
    id: "update-invoice:status-to-orders",
    source: "invoices",
    target: "orders",
    mode: "co-write",
    side: "receivable",
    invariant:
      "Every order's `invoices[]` entry CONVERGES on the invoice document — each writer rewrites the entry whenever it disagrees, not merely when the invoice's own status moved, and an eventarc reconciler repairs whatever was written outside a CFS service. This is a convergence guarantee, NOT an atomic one: `createSettlement` splits its invoice CAS from its order fan-out across two commits by design, so there is a real window in which the two disagree. Stating it as atomic (as this rule did until api-cloudrun#453) asserts an impossibility and hides the seam the backstop exists to close.",
    enforced_by: [
      MIRROR_CONVERGES,
      MIRROR_CONVERGES_WHEN_STALE,
      MIRROR_HAS_ONE_AUTHOR,
      INVOICE_BACKREF_STATUS_FOLLOWS,
    ],
    trigger:
      "any invoice write — targets orders referenced in query_by_orders. Deliberately NOT gated on the status having changed: a change-gate means a mirror that has already drifted can never be repaired, however many times the invoice is settled, resynced or webhook-updated, which is why all 86 stale prod refs survived a week of ordinary traffic.",
    fields: [
      {
        source: ["status"],
        target: ["invoices", "status"],
        transform:
          "convergeInvoiceRefs — find the entry in orders.invoices[] by uid and rewrite it IF it disagrees; the input array's identity is returned when it agrees, so no order document is written. `uid` is the match key and is never rewritten.",
      },
      {
        source: ["number"],
        target: ["invoices", "number"],
        transform:
          "converged by the same merge. Free: `invoiceSig` inside `xeroQuoteContentHash` reads `uid:status` only, so a number repair cannot move the Xero quote hash — which is what makes it safe to fold api-cloudrun#451's drift class in here rather than needing its own pass.",
      },
      {
        source: [],
        target: ["version"],
        transform:
          "HELD, deliberately. A version bump's only job is to 409 a concurrent editor, and there is no edit to defend: `updateOrder` cloneDeeps a fresh in-transaction read and transaction.sets it without ever assigning `invoices`, so a stale client physically cannot revert a mirror repair.",
      },
    ],
  },
];

const updateInvoiceTransaction: TransactionDefinition = {
  id: "update-invoice",
  description:
    "Updates an invoice's own fields and converges the invoices[] mirror on every referenced order. Fired by `updateInvoice` and by the CRMS void webhook. The settlement writers used to borrow this id and now declare their own — see `propagation/settlements.ts` for why that matters to the drift check.",
  steps: [
    "update-invoice:status-to-orders",
    "update-invoice:rows-to-credit-notes",
    // ⚠️ Conditional: only when some file's customer scope came out different.
    // Declared once in `./files.ts`.
    "files:root-to-scope",
  ],
};

// ── update-order → invoices ────────────────────────────────────────

const updateOrderInvoiceRules: CollectionRule[] = [
  {
    id: "update-order:items-to-invoices",
    source: "orders",
    target: "invoices",
    mode: "co-write",
    invariant:
      "Unpaid invoices stay in sync with their source orders — items and destinations scoped by order are selectively synced (respecting invoice-side overrides); scalar fields (subject, reference, organization) co-write only while the invoice value still matches the prev order value. An invoice this sync leaves alone (settled, or holding a row for a live credit) is not rearranged, but a row whose line MOVED names the line's new path (`path_source_item`, `pointRowsAtMovedLines`), so it still reads as billed; no row, money or Xero field changes (api-cloudrun#1638).",
    enforced_by: [SELECTIVE_SYNC_SEMANTICS, INVOICE_VOID_REFUSED],
    trigger:
      "items, destinations, subject, reference, or organization change on order — targets invoices where query_by_orders contains order uid AND the invoice has no unreversed settlement (an active CREDIT freezes it too: re-syncing items under a credit re-bakes the drift the credit exists to separate)",
    fields: [
      {
        source: ["uid"],
        target: ["items", "uid"],
        transform:
          "match order divider by uid (= source order id) to scope item removal/rebuild",
      },
      {
        source: ["items"],
        target: ["items"],
        transform:
          "selective sync: compare prev order items to current invoice items by path — update only non-overridden items, add new items, remove deleted non-overridden items the warehouse never handled (a handled one keeps its billing, custody ruling 341; an invoice left billing nothing is voided, `void-invoice-from-edit`, and where that void would strand a live credit note the edit refuses, 400 `ACTION_REFUSED`). Every invoice-only line field in `INVOICE_ONLY_ITEM_FIELDS` (`core/src/utils/invoices.ts`) is preserved; that list is the authority, so this clause names none of them by count. ⚠️ `substituted_for` is unlike the rest: it is a DIVERGENCE RECORD rather than a value, this sync authors it as well as preserving it, and it is RE-POINTED at X's current order path on every run (api-cloudrun#897) rather than carried forward untouched. `ledger_account` and `uid_tracking_category` are SHARED fields (`LedgerPostingCore`, `propagate: true`): an invoice line follows its order line on both, and an operator override on the invoice survives an order edit by the ordinary three-way merge — this reversed manager#309, under which the invoice owned them after projection. ⚠️ The account no longer moves Xero's tax treatment (api-cloudrun#596 deleted `isTaxableCoa`); it is purely an `AccountCode`.",
      },
      {
        source: ["items"],
        target: ["totals"],
        transform: "recalculate totals server-side after item sync",
      },
      {
        source: ["destinations"],
        target: ["destinations"],
        transform:
          "selective sync within uid_order scope: match pairs by pair.uid (the destination divider's uid — NOT the endpoint uids, which move when an address is corrected: api-cloudrun#663) — merge each matched pair PER FIELD. Leaves pairs from other orders untouched. A pair is one row with its destination divider (`pair.uid` is the last segment of the divider's path) and FOLLOWS it (core#126): `syncOrderDestinationScope` keeps exactly the pairs whose divider the item sync kept — a destination the invoice declined stays out with its pair, a new order line under it re-opens both, a new order destination arrives as both (tagged with uid_order), and a destination the order deleted goes with its pair unless either half is overridden or an invoice row still hangs beneath it — so the two halves can never be split (api-cloudrun#664). An invoice with no order divider has no divider to follow and uses the pair-only `syncOrderDestinationsSelective`. Both halves run the same per-field test, so `jurisdiction` is an ordinary shared field: editing it on the invoice IS an override and now KEEPS a pair the order deleted — the reverse of the pre-v0.270.0 rule, where it was invoice-owned, skipped by the comparison, and the pair was dropped. After the merge, deriveProjectionCollection(merged, stored, the invoice's rows under that pair; billing ruling 284) KEEPS the stored collection leg, flag, collection dates and windows while the invoice's own lines still hold a rental the order dropped, and otherwise makes a null leg carry a null flag and no collection dates (api-cloudrun#1154).",
      },
      {
        source: ["destinations"],
        target: ["query_by_destinations"],
        transform: "deriveEndpointMirrors over the invoice's own pairs, never a copy",
      },
      {
        source: ["destinations"],
        target: ["query_by_contacts"],
        transform: "deriveEndpointMirrors over the invoice's own pairs, never a copy",
      },
      {
        source: ["subject"],
        target: ["subject"],
        transform:
          "scalar co-write: overwrite only if invoice.subject deep-equals the prev order.subject; mismatch is treated as an invoice-side override and kept",
      },
      {
        source: ["reference"],
        target: ["reference"],
        transform: "scalar co-write: same override policy as subject",
      },
      {
        source: ["counterparty"],
        target: ["counterparty"],
        transform:
          "object co-write on (uid, name, xero_id, billing_address): overwrite only if the compared shape matches the prev order.organization snapshot; the invoice's own tax axes (tax_exempt, jurisdiction_claim) are preserved (invoice-owned)",
      },
    ],
  },
  {
    id: "update-order:status-to-invoices",
    source: "orders",
    target: "invoices",
    mode: "co-write",
    invariant:
      "When an order is canceled, each unsettled invoice referencing it takes one of two arms. If the invoice bills OTHER orders too, it drops this order's scoped items, destinations, uid (query_by_orders) and number (number_orders) and re-prices. If this was its LAST order, it is VOIDED instead (transaction `void-invoice-from-cancel`) — its lines and totals stay as the record of what was voided, and it stays linked to the order, as a voided bill stays linked to its purchase — so a cancel never leaves an issued, lineless $0 invoice holding its number (api-cloudrun#1154). Where an operator's void of that invoice would be refused for a live credit note it would strand (`voidStrandsCreditRefusal`, api-cloudrun#1594 item 2), the whole cancel refuses (400 `ACTION_REFUSED`) instead. On the strip arm the order's own invoices[] / query_by_invoices drop the invoice too (G1, api-cloudrun#453); on the void arm the order's entry turns `void` in the same transaction, so a canceled order never names a live invoice.",
    enforced_by: [ORDER_SCOPED_REMOVAL, INVOICE_VOID_REFUSED],
    trigger:
      "status change to canceled — targets invoices where query_by_orders contains order uid AND the invoice has no unreversed settlement (payment or credit)",
    fields: [
      {
        source: ["uid"],
        target: ["query_by_orders"],
        transform: "remove order uid from query_by_orders array — the multi-order arm only; the last-link arm voids and stays linked",
      },
      {
        source: ["uid"],
        target: ["items"],
        transform: "remove order divider and all items under its path scope — the multi-order arm only; the last-link arm voids and stays linked",
      },
      {
        source: ["uid"],
        target: ["destinations"],
        transform:
          "remove destination pairs scoped to this order (uid_order match) — the multi-order arm only",
      },
      {
        source: ["destinations"],
        target: ["query_by_destinations"],
        transform: "deriveEndpointMirrors over the invoice's own pairs, the multi-order arm only",
      },
      {
        source: ["destinations"],
        target: ["query_by_contacts"],
        transform: "deriveEndpointMirrors over the invoice's own pairs, the multi-order arm only",
      },
      {
        source: [],
        target: ["totals"],
        transform: "recalculate totals after scoped removal — the multi-order arm only; the last-link arm voids and keeps them",
      },
    ],
  },
];

// ── Module ──────────────────────────────────────────────────────────
/** Everything `propagation/invoices.ts` contributes to the propagation catalog. */
export const invoices: PropagationModule = {
  rules: [
    ...createInvoiceRules,
    ...updateInvoiceOrderRules,
    ...updateOrderInvoiceRules,
  ],
  transactions: [
    createInvoiceTransaction,
    updateInvoiceTransaction,
  ],
};
