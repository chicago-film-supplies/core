/**
 * Order propagation rules — create-order and update-order transactions.
 *
 * Traced from: api-cloudrun/src/services/orders.ts
 */
import type {
  CollectionRule,
  EnforcementRef,
  PropagationModule,
  TransactionDefinition,
} from "./types.ts";
import { STOCK_STEPS } from "./stock.ts";
import { HIRE_CUSTODY_STEPS } from "./hire-custody.ts";
import { PUT_AWAY_RIDER_STEPS } from "./put-away-rider.ts";
import { DECREASE_UNPREP_STEPS } from "./decrease-unprep.ts";
import { FULFILLMENT_TO_CARDS_FIELDS } from "./fulfillments.ts";

// ── What checks these rules ─────────────────────────────────────────
//
// Shared because create-order and update-order assert the same things about the
// same edges. Each was opened and read; where the enforcement covers less than
// the string claims, the `clause` says so rather than the pointer implying
// coverage it does not have.

/**
 * "Denormalized org snapshot" and "computed server-side to prevent client
 * tampering" are the same mechanism seen from two ends: the INPUT schema has no
 * channel for either. `CreateOrderInput`/`UpdateOrderInput` accept
 * `organization: { uid }` and nothing else, and carry no `totals`, `number`,
 * `query_by_*` or `bookings_breakdown` key at all — and they are `z.object()`,
 * so a client that sends one has it stripped before the service runs.
 */
const ORDER_INPUT_HAS_NO_CHANNEL: EnforcementRef = {
  kind: "construction",
  ref: "core/src/schemas/order.ts::export const CreateOrderInput",
  clause:
    "the `server-side, not client-supplied` half — `CreateOrderInput` (anchored) and its update twin `UpdateOrderInput` expose no key for any derived value, so tampering is unrepresentable rather than rejected",
  gates: true,
};

/**
 * ⚠️ PARTIAL, and the gap is worth naming: the test asserts `uid` and `name`
 * refresh when the reference changes, and nothing asserts `crms_id`, `xero_id`
 * or `billing_address`. No corpus detector covers any of them either —
 * `audit-denorm-freshness.ts` holds twelve embedded-name rows and an
 * organizations→orders row is not one of them, though the table is exactly the
 * shape that would hold it.
 */
const ORG_SNAPSHOT_REFRESH: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/orders/orders.test.ts::PUT - updates organization on order",
  clause:
    "2 of the snapshot's 5 fields — `counterparty.uid` and `.path` are re-read when the reference changes. `crms_id`, `xero_id` and `billing_address` are asserted nowhere, and no corpus detector covers their freshness. Runs in `deno task test` (pre-push), not in CI. ⚠️ The line number this ref carried until 2026-08-18 sat in an unrelated step's request payload (`PUT - destination-only edit rebuilds bookings at new UID`) and resolved cleanly the whole time.",
  gates: true,
};

const ORDER_TOTALS_MATH: EnforcementRef = {
  kind: "test",
  ref: "core/tests/price-document.test.ts::priceDocument: totals equal the legacy reprice + the audit oracle on 20k documents",
  clause:
    "the `totals` half — `priceDocument` sums stored line money after costing percent fees off `subtotal_discounted` + tax, swept over 20k generated documents against the audit oracle's independent re-derivation, over a `calculateItemSubtotal` verified against exact rational arithmetic on 300k random lines",
  gates: true,
};

/**
 * The order NUMBER half has its own suite, and it is the strong one: gap-free
 * and duplicate-free under overlapping creates, the counter read from the last
 * slot, no gap when a create throws after allocating, and a dry-run that
 * reports a number without advancing.
 */
const ORDER_NUMBER_COUNTER: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/orders/orders.test.ts::overlapping creates are gap-free and duplicate-free",
  clause:
    "the `order number` half only — allocation is gap-free and duplicate-free under overlapping creates, and exactly one number is burned per committed order. Says nothing about totals or the query arrays. Three sibling steps in the same `Order number sequence` test carry the read position, the throw-after-allocation case and the dry-run.",
  gates: true,
};

/**
 * The one-booking-per-(product, destination) cardinality is not policed; it is
 * unrepresentable. `bookings.uid` IS the composite `{order}:{item}:{dest}`,
 * `BookingId` is a template-literal type over that shape, and
 * `assertValidForWrite` rejects any write whose `uid` differs from its doc id —
 * so a second booking for the same triple is the SAME document.
 */
const BOOKING_ID_IS_THE_CARDINALITY: EnforcementRef = {
  kind: "construction",
  ref: "core/src/schemas/_uid.ts::export const BookingId",
  clause:
    "the `one booking per consolidated product per destination` half — the doc id is the triple, so a duplicate is an overwrite rather than a second row",
  gates: true,
};

const BOOKING_DIFF_TESTS: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/orders/orders.test.ts::PUT - canceling order deletes EVERY booking, incl. non-item-matched ones (#722)",
  clause:
    "the diff half, across four steps of `Orders CRUD` — the anchored one is cancel deleting EVERY booking including non-item-matched ones; `PUT - updates items and recalculates bookings`, `PUT - destination UID change deletes orphan bookings` and `PUT - destination-only edit rebuilds bookings at new UID` carry the rest",
  gates: true,
};

/**
 * The "and their stock projection zeroed" half, from the other side.
 *
 * ⚠️ Re-pointed at `audit-stock.ts` when the legacy pair was deleted, and the
 * CLAUSE changed with it rather than being translated. The old check was
 * `booking_stale_in_summary` — a summary still *naming* a booking that is no
 * longer live — and naming is exactly what the pre-reduced projection no longer
 * does: its entries are anonymous. The equivalent evidence is now the `extra`
 * side of the fold's multiset diff, which is what an un-zeroed orphan's leftover
 * interval shows up as.
 */
const ORPHAN_BOOKING_LEAVES_NO_STOCK_ENTRY: EnforcementRef = {
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-stock.ts::unavailable_stale",
  clause:
    "the `stock projection zeroed` half — invariant 4's `extra` side (`unavailable_stale`) fires on any `stock/{P}` carrying an interval the live bookings and OOS records do not account for, which is exactly what an un-zeroed orphan leaves behind",
  gates: true,
};

/**
 * ⚠️ NOT A GATE, and its own header says otherwise. `audit-unsourceable-bookings.ts`
 * opens with *"That makes this audit a gate, not a report"* and contains no
 * exit-code path at all — it prints its findings and returns 0. Measured on prod
 * 2026-07-28 before repair: 274 of 513 live bookings carried no allocated
 * location. So it is a diagnostic that reads as a guarantee.
 */
const BOOKING_ALLOCATION_DIAGNOSTIC: EnforcementRef = {
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-unsourceable-bookings.ts",
  clause:
    "reports bookings whose units cannot be traced to a shelf — but it has NO exit-code path, so it cannot fail, despite its own header calling itself a gate. Read the output; do not rely on the exit status.",
  gates: false,
};

/**
 * The fulfillment view's "stripped of …" clause is a schema fact, not a
 * behaviour: `FulfillmentSchema` is a strictObject with no `totals`,
 * `invoices`, `notes`, `crms_id` or `xero_id` key, and
 * `FULFILLMENT_LINE_ITEM_TYPES` omits `transaction_fee`, `replacement` and
 * `surcharge`, so a line of any of them fails the discriminated union. A leak
 * is a rejected write.
 */
const FULFILLMENT_SHAPE_STRIPS: EnforcementRef = {
  kind: "construction",
  ref: "core/src/schemas/fulfillment.ts::export const FulfillmentSchema",
  clause:
    "every `stripped` clause — the strictObject has no key for the financial fields and `FULFILLMENT_LINE_ITEM_TYPES` has no `transaction_fee`, `replacement` or `surcharge` member, so both the field strip and the item drop are write rejections",
  gates: true,
};

const FULFILLMENT_STRIP_ASSERTED: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/orders/orders.test.ts::POST - creates a quoted order with a rental item and generates bookings",
  clause:
    "the same strip, asserted positively on a real create — `totals`/`invoices`/`notes` absent from the projection and `price` absent from its line item. ⚠️ The line number this ref carried until 2026-08-18 sat in the PRECEDING step (`POST - creates a draft order with no items`), which asserts none of that.",
  gates: true,
};

/**
 * The card rebuild's semantics live in the reconciler, and its unit suite is
 * where they are actually decided — including every clause that reads as a
 * caveat: which statuses force onto the card and which do not, manual `blocked`
 * surviving a self-heal, and the sale/service exclusions on the end side.
 */
const EVENT_CARD_RECONCILE: EnforcementRef = {
  kind: "test",
  ref: "api-cloudrun/tests/unit/eventCardReconcile.test.ts",
  clause:
    "the rebuild's decision table — a reserved order emits start + end cards carrying `locked:['card']`; a draft order deletes all cards and their orphan threads; cards whose order lost every booking are deleted; stale status self-heals from bookings while a manual `blocked` survives it; a service line does not block end completion; and an unchanged upsert is SKIPPED rather than rewritten (#230). Runs in `deno task test` (pre-push), not the hermetic CI gate.",
  gates: true,
};

/** The preservation half, end-to-end against real Firestore. */
const EVENT_CARD_PRESERVED_ON_UPDATE: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/orders/orders.test.ts::PUT - non-items update preserves event cards + their deterministic threads (#227)",
  clause:
    "the `preserves user-editable fields` half at its hardest case — a subject-only PUT leaves the booking rebuild EMPTY, and the cards and their deterministic threads must survive it rather than being torn down (#227). Does not cover the per-field preservation of body/attachments/assignees individually.",
  gates: true,
};

const OOS_COWRITTEN_FROM_BOOKING: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/bookings/bookings.test.ts::returns 1 + loses 1 + damages 1 → cowrites two OOS records and auto-completes order",
  clause:
    "the CREATE branch — one PUT returning 1, losing 1 and damaging 1 cowrites TWO OOS records, one per mark. Does NOT cover the record a partial undo opens for its remainder.",
  gates: true,
};

/**
 * The journal's own detector, and the strongest thing pointed at in this file:
 * it folds each booking's events back through the same identity the writer
 * claims (`net[k] = Σ to − Σ from`) and diffs against the stored breakdown.
 * Independent by construction — the events are a different collection.
 */
const CUSTODY_REPLAY: EnforcementRef = {
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-custody-replay.ts",
  clause:
    "the `one movement per type per booking, idempotent under replay` half — every booking with a log is reproduced by folding it, over the five FULFILLMENT keys. `quoted`/`committed` are deliberately out of scope (they follow order status, not a physical event). Exits 1 on any divergence.",
  gates: true,
};

/**
 * ⚠️ GATES ONLY UNDER `--strict`. `audit-ledger-replay.ts` computes
 * `failed = strict && findings.length > 0`, so a default run exits 0 while
 * printing findings — deliberately, because it carries a standing baseline of
 * 39 prod / 36 dev ledgers that have never reconciled. A pointer at the default
 * invocation is a pointer at something that cannot fail.
 */
const LEDGER_REPLAY: EnforcementRef = {
  kind: "audit",
  ref:
    "api-cloudrun/scripts/audit-ledger-replay.ts::const failed = strict && findings.length > 0",
  clause:
    "the `ledger is a fold over the journal` half — replays every product's movements through `applyMovementToLedger` into an empty ledger and diffs. Exits non-zero ONLY with `--strict`; the default run exits 0 against a standing baseline of 39 prod / 36 dev non-reconciling ledgers.",
  gates: false,
};

/**
 * The applier's own unit suite covers this invariant almost clause for clause —
 * including the two that read as caveats rather than behaviours (the store is
 * read from the location; a negative row warns and does not throw).
 */
const MOVEMENT_APPLIER: EnforcementRef = {
  kind: "test",
  ref: "api-cloudrun/tests/unit/movementApplier.test.ts",
  clause:
    "the location-staging clauses — the product row moves by the line's signed quantity, staging never rewrites name/type/default, the store is READ from the location (#307), an unknown location throws rather than being created, stock may leave an inactive bin but never enter one, two lines on one location compose into ONE write, and a negative row warns without throwing. Runs in `deno task test` (pre-push), not the hermetic CI gate.",
  gates: true,
};

const LEDGER_NON_NEGATIVE: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/unit/movementApplier.test.ts::assertLedgerNonNegative rejects an oversell at every level",
  clause:
    "the `assertLedgerNonNegative` half ONLY — the assertion itself rejects a negative at all four levels (held, in-service, per-store, per-location). ⚠️ **`runs on the FINAL state` is NOT covered by it**: that an intermediate leg may dip without tripping the check is a property of the CALL SITE (`api-cloudrun/src/services/bookings.ts`, the loop over `ctx.ledgersTouched` after every `applyBookingUpdate` in the chunk), and no test asserts a sequence whose intermediate ledger goes negative.",
  gates: true,
};

const CARD_STATUS_MATH: EnforcementRef = {
  kind: "test",
  ref: "core/tests/cards.test.ts",
  clause:
    "the status + action arithmetic, exhaustively — both sides' thresholds, `blocked`/`canceled` preservation, and every exclusion the string names (sale-only destinations, service and surcharge lines) as its own case. Does NOT cover the sibling QUERY that feeds it, only the function applied to the siblings.",
  gates: true,
};

const ORDER_ROLLUP_FOLD: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/bookings/bookings.test.ts::returns 1 + loses 1 + damages 1 → cowrites two OOS records and auto-completes order",
  clause:
    "the roll-up + auto-complete half — the anchored step closes every quantity (return + loss + damage) and DOES auto-complete; the sibling step `returns 1 of 3 — order roll-up updated, no OOS, no auto-complete` is the partial return that does not. ⚠️ Both assert ABSOLUTE roll-up values read back off the order (`bookings_breakdown.held === 2`, `.ended === 1`, …), which is what makes them a check on the fold rather than on the delta this ref used to name — a delta-shaped assertion would have passed against either mechanism and told you nothing about which one ran. Covers neither the sibling-bookings READ that feeds the fold nor the `orderChanged` gate that decides whether the order is written at all. Runs in `deno task test` (pre-push), not the hermetic CI gate.",
  gates: true,
};

// ── create-order ─────────────────────────────────────────────────

const createOrderRules: CollectionRule[] = [
  // No `transaction`: declared once, listed by each transaction that states it.
  {
    id: "initiator:contact-to-orders",
    source: "contacts",
    target: "orders",
    mode: "embed",
    invariant:
      "`initiated_by` is the CONTACT who asked for the order, `{ uid, name }`, resolved from the contact when it is stated and refused when it names none. The name is as it was then: a rename does not reach it. It decides who reads the document as themselves, so its custody document copies it and cannot override it, and a contact merge moves it. `null` when nobody recorded it, which matches nobody.",
    fields: [
      { source: ["uid"], target: ["initiated_by", "uid"] },
      { source: ["name"], target: ["initiated_by", "name"] },
    ],
  },
  {
    id: "create-order:org-to-order",
    source: "organizations",
    target: "orders",
    mode: "embed",
    invariant:
      "Orders carry a denormalized org snapshot so the UI never needs a join to display org name/billing",
    enforced_by: [ORDER_INPUT_HAS_NO_CHANNEL, ORG_SNAPSHOT_REFRESH],
    transaction: "create-order",
    fields: [
      { source: ["uid"], target: ["counterparty", "uid"] },
      { source: ["path"], target: ["counterparty", "path"] },
      // The same source feeds two targets: `name` is the chain COMPOSED to
      // text, `path` is the chain itself. Both are frozen at write time by
      // `buildOrganizationSnapshot`.
      { source: ["path"], target: ["counterparty", "path"] },
      { source: ["crms_id"], target: ["counterparty", "crms_id"] },
      { source: ["xero_id"], target: ["counterparty", "xero_id"] },
      {
        source: ["billing_address"],
        target: ["counterparty", "billing_address"],
      },
    ],
  },
  {
    id: "create-order:products-to-order-items",
    source: "products",
    target: "orders",
    mode: "embed",
    invariant:
      "Line items inherit product type, stock_method, and default price from the product catalog",
    transaction: "create-order",
    fields: [
      { source: ["type"], target: ["items", "type"] },
      { source: ["stock_method"], target: ["items", "stock_method"] },
      {
        source: ["price", "rates"],
        target: ["items", "price", "rates"],
        transform: "fallback — used only when input omits price: the rows in force at the order's pricing date, snapshotted (D4)",
      },
      {
        source: ["price", "replacement_cents"],
        target: ["items", "price", "replacement_cents"],
        transform: "fallback — used only when input omits replacement",
      },
      {
        source: ["name"],
        target: ["items", "name"],
        transform: "fallback — input name takes precedence",
      },
    ],
  },
  {
    id: "create-order:order-self-derive",
    source: "orders",
    target: "orders",
    mode: "derive",
    invariant:
      "Totals, query arrays, and order number are computed server-side to prevent client tampering",
    enforced_by: [
      ORDER_INPUT_HAS_NO_CHANNEL,
      ORDER_TOTALS_MATH,
      ORDER_NUMBER_COUNTER,
    ],
    transaction: "create-order",
    fields: [
      {
        source: ["items"],
        target: ["totals"],
        transform:
          "priceDocument(items, ctx).totals → {subtotal, subtotal_discounted, discount_amount, taxes, transaction_fees, total}, a sum of stored line money. Percent fee lines are costed from subtotal_discounted + tax and store their amount. transaction_fee items excluded from bookings/stock.",
      },
      {
        source: ["items"],
        target: ["query_by_items"],
        transform: "consolidateItems(items) → product uids for search",
      },
      {
        source: ["destinations"],
        target: ["query_by_contacts"],
        transform:
          "flatten all contact uids from delivery/collection endpoints",
      },
      {
        source: ["destinations"],
        target: ["query_by_destinations"],
        transform: "deriveEndpointMirrors(destinations) — each destination uid an endpoint names, once",
      },
      {
        source: ["destinations"],
        target: ["query_by_dates"],
        transform:
          "buildQueryByDates(destinations) — deduped Chicago YYYY-MM-DD boundary days across every destination's delivery + collection",
      },
      {
        source: [],
        target: ["number"],
        transform: "atomic increment of counters/orders.count",
      },
      {
        source: ["destinations"],
        target: ["items"],
        transform:
          "items absent from the input → one destination divider per pair, the pair's uid as the divider's uid (an explicit [] is a 400) — every order is born with its leading divider (api-cloudrun#1154)",
      },
      {
        source: ["items"],
        target: ["destinations", "collection"],
        transform:
          "normalizeCollectionLegs(order, holidays), before validation: past draft with no rental → collection, customer_returning, the collection dates and charge_windows null; a rental on a null leg → re-seeded from delivery (customer_returning = customer_collecting, dates via applyDateEdit seed_collection)",
      },
      {
        source: ["destinations"],
        target: ["destinations"],
        transform:
          "per-destination dates: each ISO string gets a Firestore timestamp companion (*_fs); applyDateEdit → canonicalChargeWindows canonicalizes charge_windows and counts days_active; priceDocument meters each line's counts",
      },
      {
        source: [],
        target: ["bookings_breakdown"],
        transform:
          "sum of breakdowns across all freshly-built bookings — initial roll-up, maintained incrementally by update-booking thereafter. Sum of all values === sum of booking.quantity (invariant).",
      },
    ],
  },
  {
    id: "create-order:order-to-bookings",
    source: "orders",
    target: "bookings",
    mode: "co-write",
    invariant:
      "One booking per consolidated product per destination — tracks per-product stock lifecycle",
    enforced_by: [BOOKING_ID_IS_THE_CARDINALITY],
    transaction: "create-order",
    fields: [
      { source: [], target: ["ladder"], transform: "\"outbound\": an order books on the outbound ladder (W2 C13)" },
      { source: [], target: ["source", "collection"], transform: "\"orders\" (`CUSTODY_LADDERS.outbound.source_collection`)" },
      { source: ["uid"], target: ["source", "uid"] },
      { source: ["number"], target: ["number"] },
      { source: ["status"], target: ["status"] },
      { source: ["subject"], target: ["subject"] },
      { source: ["counterparty", "uid"], target: ["organization", "uid"] },
      { source: ["counterparty", "path"], target: ["organization", "path"] },
      {
        source: ["counterparty", "crms_id"],
        target: ["organization", "crms_id"],
      },
      {
        source: ["destinations", "delivery", "uid"],
        target: ["uid_destination_delivery"],
      },
      {
        source: ["destinations", "delivery", "uid"],
        target: ["destinations", "delivery", "uid"],
      },
      {
        source: ["destinations", "delivery", "address"],
        target: ["destinations", "delivery", "address"],
      },
      {
        source: ["destinations", "collection", "uid"],
        target: ["uid_destination_collection"],
        transform:
          "bookingCollectionFor(booking.type, pair): a rental takes the pair's collection address; any other type (a sale never comes back) gets null",
      },
      {
        source: ["destinations", "collection", "uid"],
        target: ["destinations", "collection", "uid"],
        transform: "bookingCollectionFor — null on a non-rental booking",
      },
      {
        source: ["destinations", "collection", "address"],
        target: ["destinations", "collection", "address"],
        transform: "bookingCollectionFor — null on a non-rental booking",
      },
      {
        source: ["destinations", "dates"],
        target: ["dates"],
        transform:
          "buildBookingDates(destination.dates) — per booking's own destination. delivery_start→start; end = bookingEndFor(booking.type, dates): rental and service (collection_end ?? collection_start), sale null",
      },
      {
        source: ["items", "uid"],
        target: ["uid_product"],
        transform: "consolidated item uid (the product uid)",
      },
      {
        source: ["items", "name"],
        target: ["name"],
        transform: "from consolidated item",
      },
      {
        source: ["items", "quantity"],
        target: ["quantity"],
        transform: "sum of duplicate line items via consolidateItems()",
      },
      {
        source: ["items", "type"],
        target: ["type"],
        transform: "from consolidated item",
      },
      {
        source: [],
        target: ["breakdown"],
        transform:
          "calculateBreakdown(status, type, quantity) — distributes quantity into status buckets (CUSTODY_STAGES)",
      },
    ],
  },
  {
    id: "create-order:ledger-to-bookings",
    source: "inventory-ledgers",
    target: "bookings",
    mode: "embed",
    invariant:
      "Bookings get store allocation from the inventory ledger to track where stock is drawn from",
    enforced_by: [BOOKING_ALLOCATION_DIAGNOSTIC],
    transaction: "create-order",
    fields: [
      {
        source: ["store_breakdown"],
        target: ["stores"],
        transform:
          "allocateBookingToStores() — draws quantity from default store first, then alphabetical. Writes PLAN entries (`path_source_item: null`, api-cloudrun#1553 D2); a new booking holds no staged claims.",
      },
      {
        source: ["store_breakdown"],
        target: ["query_by_uid_store"],
        transform: "allocated store uids for search",
      },
      {
        source: ["store_breakdown"],
        target: ["shortage"],
        transform: "remaining quantity that couldn't be allocated",
      },
    ],
  },
  {
    id: "create-order:fulfillment-to-cards",
    source: "fulfillments",
    target: "cards",
    mode: "co-write",
    invariant:
      "Schedule projection — one event card per destination pair per position (start/end), built from the fulfillment this transaction co-writes (a card describes what happens on the ground; the order is the quote). Drives the Dashboard's list/kanban/calendar/map views",
    enforced_by: [EVENT_CARD_RECONCILE],
    transaction: "create-order",
    fields: FULFILLMENT_TO_CARDS_FIELDS,
  },
  {
    id: "create-order:order-to-fulfillment",
    source: "orders",
    target: "fulfillments",
    mode: "co-write",
    invariant:
      // ⚠️ Not "tax profile" — that field was deleted in #596. Its successor,
      // `destinations[i].jurisdiction`, is CARRIED, because `destinations` is
      // copied whole (api-cloudrun#674).
      "Fulfillment clients see a sanitized order view — pricing, totals, invoices, CRM/Xero ids, the order's version, notes, and transaction_fee items are stripped; the destination `jurisdiction` is carried",
    enforced_by: [FULFILLMENT_SHAPE_STRIPS, FULFILLMENT_STRIP_ASSERTED],
    transaction: "create-order",
    fields: [
      { source: ["uid"], target: ["uid"] },
      { source: ["number"], target: ["number"] },
      { source: ["status"], target: ["status"] },
      { source: ["counterparty", "uid"], target: ["counterparty", "uid"] },
      { source: ["counterparty", "path"], target: ["counterparty", "path"] },
      {
        source: ["destinations"],
        target: ["destinations"],
        transform:
          "full DocDestination with per-destination dates + contacts retained",
      },
      {
        source: ["items"],
        target: ["items"],
        transform:
          "strips price, inclusion_type, zero_priced, crms_id; drops transaction_fee items entirely; " +
          "an exchange row's `exchanged_for` is carried verbatim (api-cloudrun#1114)",
      },
      { source: ["subject"], target: ["subject"] },
      { source: ["reference"], target: ["reference"] },
      { source: ["query_by_items"], target: ["query_by_items"] },
      { source: ["initiated_by"], target: ["initiated_by"], transform: "a copy, never overridden: it decides access" },
      { source: ["query_by_contacts"], target: ["query_by_contacts"] },
      {
        source: ["destinations"],
        target: ["query_by_destinations"],
        transform: "deriveEndpointMirrors over the fulfillment's own pairs, never a copy",
      },
      { source: ["query_by_dates"], target: ["query_by_dates"] },
      {
        source: [],
        target: ["due_at"],
        transform:
          "deriveNextEventDate(order) — the leg-appropriate start (from bookings_breakdown's custody) nearest across destinations; null on a complete/canceled order",
      },
      {
        source: [],
        target: ["due_at_fs"],
        transform: "the Timestamp companion of due_at, from the same winning destination",
      },
    ],
  },
];

const createOrderTransaction: TransactionDefinition = {
  id: "create-order",
  description:
    "Creates an order with bookings, the `stock/{P}` projection, event cards, and the sanitized fulfillment view in a single Firestore transaction. Skips bookings/cards for draft/canceled status. Cowrites default threads for the order and each event card (card threads carry two sources so they surface on both the card and its parent order's detail view). Rebuilds `stock/{P}` via {@link STOCK_STEPS} — fires on: Creating an order's bookings.",
  steps: [
    "create-order:org-to-order",
    "initiator:contact-to-orders",
    "create-order:products-to-order-items",
    "create-order:order-self-derive",
    "create-order:order-to-bookings",
    "create-order:ledger-to-bookings",
    ...STOCK_STEPS,
    "create-order:fulfillment-to-cards",
    "create-order:order-to-fulfillment",
    "cowrite-thread:orders-to-thread",
    "cowrite-thread:thread-to-orders",
    "cowrite-thread:cards-to-thread",
    "cowrite-thread:thread-to-cards",
  ],
};

// ── update-order ─────────────────────────────────────────────────

const updateOrderRules: CollectionRule[] = [
  {
    id: "update-order:org-to-order",
    source: "organizations",
    target: "orders",
    mode: "embed",
    invariant:
      "When the order's org reference changes, fetch fresh org data to keep the denormalized snapshot current",
    enforced_by: [ORDER_INPUT_HAS_NO_CHANNEL, ORG_SNAPSHOT_REFRESH],
    transaction: "update-order",
    fields: [
      { source: ["uid"], target: ["counterparty", "uid"] },
      { source: ["path"], target: ["counterparty", "path"] },
      // The same source feeds two targets: `name` is the chain COMPOSED to
      // text, `path` is the chain itself. Both are frozen at write time by
      // `buildOrganizationSnapshot`.
      { source: ["path"], target: ["counterparty", "path"] },
      { source: ["crms_id"], target: ["counterparty", "crms_id"] },
      { source: ["xero_id"], target: ["counterparty", "xero_id"] },
      {
        source: ["billing_address"],
        target: ["counterparty", "billing_address"],
      },
    ],
  },
  {
    id: "update-order:order-self-derive",
    source: "orders",
    target: "orders",
    mode: "derive",
    invariant:
      "Totals, query arrays, and date timestamps recomputed on every update",
    enforced_by: [ORDER_INPUT_HAS_NO_CHANNEL, ORDER_TOTALS_MATH],
    transaction: "update-order",
    fields: [
      {
        source: ["items"],
        target: ["totals"],
        transform:
          "priceDocument(items, ctx).totals → {subtotal, subtotal_discounted, discount_amount, taxes, transaction_fees, total}, a sum of stored line money",
      },
      {
        source: ["items"],
        target: ["query_by_items"],
        transform: "consolidateItems(items) → product uids",
      },
      {
        source: ["destinations"],
        target: ["query_by_contacts"],
        transform: "flatten contact uids",
      },
      {
        source: ["destinations"],
        target: ["query_by_destinations"],
        transform: "deriveEndpointMirrors(destinations) — each destination uid an endpoint names, once",
      },
      {
        source: ["destinations"],
        target: ["query_by_dates"],
        transform: "buildQueryByDates(destinations)",
      },
      {
        source: ["destinations"],
        target: ["destinations"],
        transform:
          "per-destination dates recanonicalized: Timestamp.fromDate() companions (*_fs) + canonicalChargeWindows recount",
      },
      {
        source: ["items"],
        target: ["destinations", "collection"],
        transform:
          "normalizeCollectionLegs(merged order, holidays), before validation — the same one author as create: every items edit and status change re-decides whether the order collects and bills days",
      },
    ],
  },
  {
    id: "update-order:order-to-bookings",
    source: "orders",
    target: "bookings",
    mode: "co-write",
    invariant:
      "Bookings are diffed — created, updated, or deleted based on item/status/date/destination changes. Each implied booking's breakdown is projected by `calculateBookingBreakdown`, which carries every custody key exactly as stored and re-derives ONLY the plan bucket of the order's status (`ORDER_STATUS_TRAITS[status].planBucket`): an order edit never moves custody. A raise on a COMPLETE order lands `committed` (the order reopens, decision 2); a draft or canceled order books no plan and keeps its custody (decision 10). An orphan booking (one whose {order,product,destination[,signature]} composite id the order no longer implies) is deleted only while it is a PLAN (quoted/committed), and its `stock/{P}` contribution goes with it. An orphan with any custody history is KEPT, rewritten from the stored booking by `keptBooking` (its history, plus `committed` for whatever its kept fulfillment rows hold beyond it; quantity = Σ breakdown, quantity_ordered: 0, status derived, rulings 234 and 323), so its units keep consuming stock until they come back (api-cloudrun#1147, ruling Q4). An order edit never changes a fulfillment row the warehouse has handled (`computeOrderEditDelta`, ruling 323): ordered 5, 3 out, line removed, the row stays 5 and the 2 not yet out stay reserved, so the order stays open until the row is lowered. The one delete of a booking with history is a repoint on a COMPLETE order, which moves the terminal history to the new id first (ruling Q3).",
    enforced_by: [
      BOOKING_ID_IS_THE_CARDINALITY,
      BOOKING_DIFF_TESTS,
      ORPHAN_BOOKING_LEAVES_NO_STOCK_ENTRY,
    ],
    transaction: "update-order",
    fields: [
      {
        source: [],
        target: ["units"],
        transform:
          "CARRIED FORWARD from the stored booking, never rebuilt — an order edit does not move a unit, and a literal Booking that omitted the field would drop which units are staged or held",
      },
      { source: [], target: ["ladder"], transform: "\"outbound\": an order books on the outbound ladder (W2 C13)" },
      { source: [], target: ["source", "collection"], transform: "\"orders\" (`CUSTODY_LADDERS.outbound.source_collection`)" },
      { source: ["uid"], target: ["source", "uid"] },
      { source: ["number"], target: ["number"] },
      { source: ["status"], target: ["status"] },
      { source: ["subject"], target: ["subject"] },
      { source: ["counterparty", "uid"], target: ["organization", "uid"] },
      { source: ["counterparty", "path"], target: ["organization", "path"] },
      {
        source: ["counterparty", "crms_id"],
        target: ["organization", "crms_id"],
      },
      {
        source: ["destinations", "delivery"],
        target: ["destinations", "delivery"],
        transform: "{uid, address}",
      },
      {
        source: ["destinations", "collection"],
        target: ["destinations", "collection"],
        transform: "bookingCollectionFor(booking.type, pair) → {uid, address}, or null on a non-rental booking",
      },
      {
        source: ["destinations", "collection", "uid"],
        target: ["uid_destination_collection"],
        transform: "bookingCollectionFor — null on a non-rental booking",
      },
      {
        source: ["destinations", "dates"],
        target: ["dates"],
        transform:
          "buildBookingDates(destination.dates) — per booking's own destination, same logic as create",
      },
      {
        source: ["items"],
        target: [],
        transform:
          "consolidated items → uid_product, name, quantity, type",
      },
      {
        source: [],
        target: ["breakdown"],
        transform:
          "calculateBreakdown(status, type, quantity) — preserves existing staged/held and every terminal-stage count",
      },
    ],
  },
  {
    id: "update-order:ledger-to-bookings",
    source: "inventory-ledgers",
    target: "bookings",
    mode: "embed",
    invariant: "Store allocation re-read from ledger on every booking update",
    enforced_by: [BOOKING_ALLOCATION_DIAGNOSTIC],
    transaction: "update-order",
    fields: [
      {
        source: ["store_breakdown"],
        target: ["stores"],
        transform:
          "allocateBookingToStores() — only for part_staged/staged/active status. Writes PLAN entries (`path_source_item: null`) for the unstaged rest; the staged CLAIMS carried are only those whose `path_source_item` is a row of THIS booking (api-cloudrun#1553 D3), re-derived by `stagedClaims` across a row move, repoint or leg move rather than copied from the stored booking, so a target never carries a claim off another booking's row.",
      },
      { source: ["store_breakdown"], target: ["query_by_uid_store"] },
      { source: ["store_breakdown"], target: ["shortage"] },
    ],
  },
  {
    id: "update-order:fulfillment-to-cards",
    source: "fulfillments",
    target: "cards",
    mode: "co-write",
    invariant:
      "Event cards are rebuilt on every update from the fulfillment AS IT WILL BE STORED — the order → fulfillment merge runs first, so a picker's override is what the card shows. Cards for removed pairs are deleted (a comment-bearing thread survives, re-sourced to the order); cards for existing pairs are upserted in place, preserving each card's user-editable fields (body, assignees) and its progress-derived status (see update-booking:booking-to-cards).",
    enforced_by: [EVENT_CARD_RECONCILE, EVENT_CARD_PRESERVED_ON_UPDATE],
    transaction: "update-order",
    fields: FULFILLMENT_TO_CARDS_FIELDS,
  },
  {
    id: "update-order:order-to-fulfillment",
    source: "orders",
    target: "fulfillments",
    mode: "co-write",
    invariant:
      // ⚠️ See the `create-order` twin above — `tax_profile` is gone (#596) and
      // its successor is carried rather than stripped.
      // ⚠️ It is no longer a MIRROR, and that word was load-bearing: since
      // api-cloudrun#989 an update is a per-field three-way merge, so a value
      // the fulfillment holds that differs from the order's PREVIOUS value is an
      // override and is kept. Row membership still follows the order,
      // except a row the warehouse has handled (rulings 323, 334).
      "Fulfillment view follows the order per field on every update — a field whose stored value differs from the order's previous value is an operator override and is kept; a row the warehouse has HANDLED (any unit staged or beyond, read per row from the journal before the merge) keeps its quantity and its place when its line is removed, reduced or moved to another leg, with `quantity_ordered` following the order (0 on a removal or a move) and no row added where a moved line went (rulings 323, 334); stripped of pricing, totals, invoices, CRM/Xero ids, the order's version, notes, and transaction_fee items; the destination `jurisdiction` is carried; `query_by_dates`/`query_by_contacts`/`query_by_destinations` are DERIVED from the fulfillment's own destinations rather than copied from the order",
    enforced_by: [FULFILLMENT_SHAPE_STRIPS, FULFILLMENT_STRIP_ASSERTED],
    transaction: "update-order",
    fields: [
      { source: ["uid"], target: ["uid"] },
      { source: ["number"], target: ["number"] },
      { source: ["status"], target: ["status"] },
      { source: ["counterparty", "uid"], target: ["counterparty", "uid"] },
      { source: ["counterparty", "path"], target: ["counterparty", "path"] },
      {
        source: ["destinations"],
        target: ["destinations"],
        transform:
          "full DocDestination with per-destination dates + contacts retained; after the per-field merge, deriveProjectionCollection(merged, stored, fulfillment items) KEEPS the stored collection leg, flag, collection dates and windows while the fulfillment's own items still hold a rental (a kept quantity_ordered: 0 row), and otherwise makes a null leg carry a null flag and no collection dates",
      },
      {
        source: ["items"],
        target: ["items"],
        transform:
          "strips price, inclusion_type, zero_priced, crms_id; drops transaction_fee items entirely; " +
          "an exchange row's `exchanged_for` merges three-way and WHOLE (a custody-frozen row keeps its stored value), " +
          "then follows a MOVED damaged row via `repointExchangedFor`; an entry naming a row the fulfillment no " +
          "longer carries is kept as a difference to surface, never dropped (api-cloudrun#1114)",
      },
      { source: ["subject"], target: ["subject"] },
      { source: ["reference"], target: ["reference"] },
      { source: ["query_by_items"], target: ["query_by_items"] },
      { source: ["initiated_by"], target: ["initiated_by"], transform: "a copy, never overridden: it decides access" },
      { source: ["query_by_contacts"], target: ["query_by_contacts"] },
      {
        source: ["destinations"],
        target: ["query_by_destinations"],
        transform: "deriveEndpointMirrors over the fulfillment's own pairs, never a copy",
      },
      { source: ["query_by_dates"], target: ["query_by_dates"] },
      {
        source: [],
        target: ["due_at"],
        transform:
          "deriveNextEventDate(order) — the leg-appropriate start (from bookings_breakdown's custody) nearest across destinations; null on a complete/canceled order",
      },
      {
        source: [],
        target: ["due_at_fs"],
        transform: "the Timestamp companion of due_at, from the same winning destination",
      },
    ],
  },
];

// ── the complete-order grain carry (api-cloudrun#1204) ──────────────
//
// Fired by `update-order`, and logged single-rule by `recomputeOrderBookings`,
// which runs the same reconcile (`reconcile-order-from-invoices` skips a complete
// order, so it never carries). A complete order whose
// custody still sits under a pre-#1145 3-segment booking id has that custody
// re-apportioned across every id the order implies, and the move is journaled.

const GRAIN_CARRY_TESTS = "api-cloudrun/tests/integration/orders/orderEditCustody.test.ts";

const GRAIN_CARRY_APPORTIONS: EnforcementRef = {
  kind: "test",
  ref: `${GRAIN_CARRY_TESTS}::a pending collision on a COMPLETE order is apportioned across every implied id (#1204)`,
  clause:
    "shape A (an orphan 3-segment id) and shape B (a still-implied 3-segment id beside a missing nested successor): each bucket is conserved across the grain, every implied booking sums to its quantity, no booking is kept, and the order's bookings_breakdown total is unchanged",
  gates: true,
};

const GRAIN_CARRY_JOURNAL: EnforcementRef = {
  kind: "test",
  ref: `${GRAIN_CARRY_TESTS}::the carry journals a rebook pair per row and bucket that replays every booking (#1204)`,
  clause:
    "per (row, bucket), a lineless rebook_out on each booking that fell and a rebook_in on each that rose, each naming its row and under that row's sub-session, netting to exactly the change in every booking's breakdown; a two-row booking writes one movement per row, summing to the grain's",
  gates: true,
};

const grainCarryRules: CollectionRule[] = [
  {
    id: "update-order:grain-carry-to-bookings",
    source: "orders",
    target: "bookings",
    mode: "co-write",
    invariant:
      "On a COMPLETE order, a booking grain (order, product, leg) in the LEGACY shape — a 3-segment booking holds custody while the order implies a 4-segment id in the grain, and either some implied id has no document or an un-implied booking that is not KEPT (quantity_ordered: 0) holds custody — whose pooled custody sums to exactly the implied ids' physical quantities has that custody re-apportioned across every implied id (`apportionBreakdown`: each bucket conserved, each booking summing to its quantity). A carried orphan is deleted, since its history moved. A grain that is not legacy, or does not balance, is left to the ordinary rules, so a modern edit of a complete order (removing a kit occurrence, adding a nested one) is unchanged. Refused (400) only on a unit-tracked booking. Never on a live order: an order edit does not move custody there (api-cloudrun#1147).",
    enforced_by: [GRAIN_CARRY_APPORTIONS],
    transaction: "update-order",
    fields: [
      {
        source: ["items", "quantity"],
        target: ["breakdown"],
        transform: "apportionBreakdown(Σ the grain's stored custody, the implied ids' physical quantities)",
      },
    ],
  },
  {
    id: "update-order:grain-carry-to-transactions",
    source: "bookings",
    target: "transactions",
    mode: "co-write",
    invariant:
      "What the carry moves is journaled as the rental extension's pair, per (row, bucket) (ruling 65a): a lineless `rebook_out` (custody {bucket → null}) on each booking whose bucket fell, naming the source ROW and moving that row's live custody (`custodyNetBySourceItem`), and a `rebook_in` ({null → bucket}) on each whose bucket rose, naming the target row. Each (row, bucket) has its own sub-session under the row's (a movement id is {rowSub}|{type}|{booking}), outs numbered before ins. No lines, no ledger effect. A bucket that does not net to zero across the grain is a thrown error, never journaled, since the carry creates no custody. A carry never carries PREPPED units — it runs only on a complete order — so it moves no staged claim, and `stagedClaims` refuses a rebook half that carries `staged` (api-cloudrun#1553 D3a).",
    enforced_by: [GRAIN_CARRY_JOURNAL],
    transaction: "update-order",
    fields: [
      { source: ["uid_product"], target: ["uid_product"] },
      { source: ["uid"], target: ["uid_booking"] },
      { source: ["breakdown"], target: ["quantity"], transform: "the bucket's change on that row of that booking" },
    ],
  },
];

// ── a row moving INSIDE its grain (ruling 65a as amended, owner 2026-11-28, D7) ──
//
// A regroup moves a row's path while its product, leg and kit ancestry, and
// so its booking, stay put. The movements naming the old path are FACTS and
// are never edited; the row's custody is re-attributed by a row-move pair.

const ROW_MOVE_PAIR: EnforcementRef = {
  kind: "assertion",
  ref: "api-cloudrun/src/services/orders.ts::updateOrder",
  clause:
    "the writer pairs the stored and next rows (`pairItemsAcrossRebuild`, never `movedRowMap`, which refuses a move onto a path that existed before), reads the order's movements as a claimed range only when the move set is non-empty, and before its first write posts, per moved row and per custody key it holds n > 0 of, a `row_move_out` {k → null} naming the old path and a `row_move_in` {null → k} naming the new one, on the row's unchanged booking under the row's sub-session; no stored movement is edited (`assertMovementPatch` refuses `path_source_item`)",
  gates: true,
};

/** A record naming a moved row follows it, asserted at the order writer (ruling 65a D8). */
const RECORD_FOLLOWS_ROW_MOVE: EnforcementRef = {
  kind: "assertion",
  ref: "api-cloudrun/src/services/orders.ts::updateOrder",
  clause:
    "in the commit that posts a row-move pair, every out-of-service record whose `path_source_item` is the moved row's OLD path (and whose cause booking is the row's booking) is re-pointed to the NEW path from the same old → new map; a record naming an unmoved row, or no row, is not written",
  gates: true,
};

/** A moved row's staged claims follow it, asserted at each writer that posts a pair (api-cloudrun#1553, D3a). */
const CLAIMS_FOLLOW_ROW_MOVE: EnforcementRef = {
  kind: "test",
  ref: "api-cloudrun/tests/integration/bookings/stagingPerRow.test.ts::a pure regroup keeps the moved row's claims and roster entries on its new path",
  clause:
    "in the commit that posts a row-move pair, through each of updateOrder, a fulfillment edit and an exchange create, the booking's claims and the roster's prepped entries for the moved row are re-keyed from the old path to the new one, and a booking whose rows moved is rewritten even when it holds no claims",
  gates: true,
};

/** The pairing contract the writers and the fold share — pure, in `@cfs/core/utils/journal`. */
const CLAIMS_PAIR_BY_POSITION: EnforcementRef = {
  kind: "test",
  ref: "core/tests/staged-claims.test.ts::stagedClaims: an equal-quantity row-move swap carries each row's claims to its new path",
  clause:
    "the i-th row-move out half of a (session, booking, staging key) pairs with its i-th in half, so a swap of two rows whose claims sit at different sites lands each set on the right row, on both ladders",
  gates: true,
};

const rowMoveRules: CollectionRule[] = [
  {
    id: "update-order:order-to-row-moves",
    source: "fulfillments",
    target: "transactions",
    mode: "co-write",
    invariant:
      "An order row that MOVES within its booking grain (a regroup: same product, leg and kit ancestry, so the same booking) takes its custody with it: in the commit that moves the row, per custody key k the row holds n > 0 units of (`custodyNetBySourceItem(\"outbound\", the order's movements)`), a lineless `row_move_out` (custody {k → null}, quantity n, `path_source_item` the OLD path) and `row_move_in` ({null → k}, n, the NEW path), on the row's booking, under the row's sub-session. No lines, cost, units or ledger effect: nothing moved physically. The booking replay nets each pair to zero; the per-row fold moves the units, order-independently, so a swap of two same-product rows is two pairs in one session and a path a later row re-occupies is harmless. A handled row whose line moves to another grain (another leg, another kit ancestry) stays where it stands at quantity_ordered 0, with no row added at the new position (ruling 334) and its custody on the kept booking: no pair. No stored movement is ever edited (`path_source_item` is a fact).",
    enforced_by: [ROW_MOVE_PAIR],
    trigger: "a fulfillment row holding custody changes path within its booking grain",
    fields: [
      { source: ["items", "path"], target: ["path_source_item"], transform: "the old path on row_move_out, the new path on row_move_in" },
      { source: [], target: ["quantity"], transform: "n, the units the row holds at key k (custodyNetBySourceItem)" },
    ],
  },
  {
    id: "update-order:row-moves-to-out-of-service",
    source: "fulfillments",
    target: "out-of-service",
    mode: "co-write",
    invariant:
      "An out-of-service record names the row it was raised from (`path_source_item`, ruling 65a D8), and may name the row someone was working on when they found its units (`found_during`, ruling 225): POINTERS that follow their row. When an order row moves within its booking grain, every record naming the OLD path in either (`query_by_found_during` finds the second) is re-pointed to the NEW one in the same commit, from the writer's old → new path map (`pairItemsAcrossRebuild`) — the map the row-move pair is posted from. A move that changes the grain leaves a handled row where it stands (ruling 334): the custody stays on the kept row, and so does the record, until a carry moves both (`custody-transfer:bookings-to-out-of-service`).",
    enforced_by: [RECORD_FOLLOWS_ROW_MOVE],
    trigger: "a fulfillment row a record names changes path within its booking grain",
    fields: [
      { source: ["items", "path"], target: ["found_during", "path_source_item"], transform: "the row's new path, where the record was found during its old one" },
      { source: ["items", "path"], target: ["path_source_item"], transform: "the row's new path, where the record named its old one" },
    ],
  },
  {
    id: "update-order:row-moves-to-bookings",
    source: "fulfillments",
    target: "bookings",
    mode: "co-write",
    invariant:
      "A booking's staged claims (`stores[].locations[]` entries whose `path_source_item` is a row) follow their row (api-cloudrun#1553, D3a): in the commit that posts a row-move pair, every claim naming the moved row's OLD path is re-keyed to the NEW one, at the same location and quantity, from the writer's old → new map — the map the pair is posted from. The out half moves ALL of the row's claims, so nothing chooses sites. The booking is rewritten (`updated_at`) for EVERY row the write moves, claims or not, so a lever action racing the move loses its compare-and-swap and re-reads (ruling 1). On a serialized product the pair carrying `staged` names the row's prepped units, and the roster's prepped entries are re-keyed by `foldRosterUnits`.",
    enforced_by: [CLAIMS_FOLLOW_ROW_MOVE, CLAIMS_PAIR_BY_POSITION],
    trigger: "a fulfillment row of a booking changes path within its booking grain",
    fields: [
      { source: ["items", "path"], target: ["stores", "locations", "path_source_item"], transform: "the row's new path, where a claim named its old one" },
      { source: [], target: ["updated_at"], transform: "stamped on every booking a row-move pair is posted on" },
    ],
  },
];

// ── custody moving between bookings, and the reopen (stock campaign P2) ──

const CUSTODY_GAPS_TESTS = "api-cloudrun/tests/integration/orders/custodyJournalGaps.test.ts";

const SUBSTITUTION_JOURNALED: EnforcementRef = {
  kind: "test",
  ref: `${CUSTODY_GAPS_TESTS}::G1b: a whole swap of PREPPED units releases X's in place and Y reserves fresh (S3)`,
  clause:
    "a whole swap of prepped units releases X's in place (an unprep on X), Y reserves fresh, and both bookings replay exactly; a swap after check-out is refused (G1a) and a partial swap journals X's release (G2)",
  gates: true,
};

const REOPEN_DERIVED: EnforcementRef = {
  kind: "test",
  ref: `${CUSTODY_GAPS_TESTS}::G3a: raising a COMPLETE rental's quantity reserves the raise and reopens`,
  clause:
    "a raise on a complete rental lands committed on a booking that keeps its stored custody, and the order reads active",
  gates: true,
};

/** A carried record follows its custody, asserted at the carry writer (ruling 65a D8, api-cloudrun#1313). */
const RECORD_FOLLOWS_CARRY: EnforcementRef = {
  kind: "assertion",
  ref: "api-cloudrun/src/lib/custodyTransferWrite.ts::carriedRecord",
  clause:
    "a record whose units a complete-order grain carry or repoint moves from booking X to Y is rewritten in the same write: `bookings:X` → `bookings:Y` in `sources[]` and `query_by_sources`, and `path_source_item` → the TARGET row of the per-(row, bucket) half that moved its units; the mark stays as provenance",
  gates: true,
};

const custodyTransferRules: CollectionRule[] = [
  {
    id: "custody-transfer:bookings-to-transactions",
    source: "bookings",
    target: "transactions",
    mode: "co-write",
    invariant:
      "Custody an order or receipt write moves is journaled. Between bookings it is decided by `planCustodyTransfer` (`@cfs/core/utils/custody`): a complete-order grain carry or repoint as a lineless `rebook_out` {bucket → null} on each booking that gives units and a `rebook_in` {null → bucket} on each that takes them; on a receipt, a substitution's received units as a receipt undone on X and a receipt on Y (ruling 337; a Buy's Y is received at X's price). An ORDER substitution moves no custody between bookings (shelf-free-count S3): X's prepped units on the substituted row are RELEASED where they stand, an `unprep` on X with an in-place `L → L` line at each claimed site (so X's claims drop through the claims fold and the units stay put as free stock), only as many as X can no longer hold on a partial swap, and Y reserves fresh. Journaled per ROW (ruling 65a): each movement names its row, the giving half the source row and the taking half the target row (the inbound rebook pair's precedent), and moves that row's live per-row custody, so a two-row booking writes one movement per (row, bucket). Each (kind, row, bucket) has its own sub-session under the row's, outs numbered first. A transfer that does not net to zero per custody bucket, moves anything but `staged` across products, or names tracked units is refused, never journaled. A carry or repoint runs only on a complete order, so neither carries PREPPED units or staged claims. A substitution that cannot be carried out (custody past prepped, or numbered units, which the operator names) is refused at the picker and, already stored, kept.",
    enforced_by: [SUBSTITUTION_JOURNALED],
    fields: [
      { source: ["uid_product"], target: ["uid_product"] },
      { source: ["uid"], target: ["uid_booking"] },
      { source: ["breakdown"], target: ["quantity"], transform: "the bucket's change on that row of that booking" },
    ],
  },
  {
    id: "custody-transfer:bookings-to-out-of-service",
    source: "bookings",
    target: "out-of-service",
    mode: "co-write",
    invariant:
      "A record follows the custody it describes (api-cloudrun#1313; ruling 65a D8). When a complete-order grain carry or repoint moves a record's units from booking X to Y, the same write rewrites the record: `bookings:X` → `bookings:Y` in `sources[]` and `query_by_sources`, and `path_source_item` to the target row of the per-(row, bucket) movement that took its units (`custody-transfer:bookings-to-transactions`). A record whose loss is already closed goes too: its units sit at `lost_unrecovered`, so the carry matches a record to every stage of its reason (`RECORD_STAGES`), never to the reason's own key alone. A subrent extension moves a hire's records the same way (ruling 343). The record's mark movement is provenance and is never rewritten, so a record's OWNER is the booking its sources name (`recordOwner`) and its row is the one it states. A substitution moves no custody between bookings and never carries a record.",
    enforced_by: [RECORD_FOLLOWS_CARRY],
    fields: [
      { source: ["uid"], target: ["sources", "uid"], transform: "`bookings:` entry X → Y" },
      { source: ["uid"], target: ["query_by_sources"], transform: "`bookings:X` → `bookings:Y`" },
      { source: [], target: ["path_source_item"], transform: "the target row of the half that moved the record's units" },
    ],
  },
  {
    id: "update-order:bookings-to-order",
    source: "bookings",
    target: "orders",
    mode: "co-write",
    invariant:
      "An order's status is `authored ⊕ derived` (`deriveInitiatorStatus` on the outbound ladder): draft, quoted and canceled are the operator's; otherwise it is the phase its bookings read after the write — complete when every booking is closed or the order books nothing, active when custody is past the prep shelf, else committed; kept bookings alone never move it (ruling 228). So an edit that raises a line on a complete order REOPENS it, and lowering the raise re-completes it.",
    enforced_by: [REOPEN_DERIVED],
    transaction: "update-order",
    fields: [
      { source: ["breakdown"], target: ["status"], transform: "deriveInitiatorStatus(\"outbound\", stored status, the bookings as written)" },
    ],
  },
];

const updateOrderTransaction: TransactionDefinition = {
  id: "update-order",
  description:
    "Updates an order, diffing items/status/dates to create/update/delete bookings, rebuild the `stock/{P}` projection, rebuild event cards, and refresh the fulfillment view. On a canceled order an items or destinations change is refused (400 `ACTION_REFUSED`, `INITIATOR_FIELD_FREEZE.items`), judged at the status the write leaves; a complete one takes it and reopens. Rebuilds `stock/{P}` via {@link STOCK_STEPS} — fires on: Adding, changing or removing an order's bookings — a removed booking is simply absent from the rebuilt array.",
  steps: [
    "update-order:org-to-order",
    // ⚠️ Conditional on an update: only when the edit states an initiator that differs.
    "initiator:contact-to-orders",
    "update-order:order-self-derive",
    "update-order:order-to-bookings",
    "update-order:grain-carry-to-bookings",
    "update-order:grain-carry-to-transactions",
    "custody-transfer:bookings-to-transactions",
    "custody-transfer:bookings-to-out-of-service",
    "update-order:order-to-row-moves",
    "update-order:row-moves-to-out-of-service",
    "update-order:row-moves-to-bookings",
    "update-order:bookings-to-order",
    "update-order:ledger-to-bookings",
    ...STOCK_STEPS,
    "update-order:fulfillment-to-cards",
    // Shared steps, declared in `propagation/cards.ts` and fired here: a minted event card
    // gets its thread cowritten by the same helper `create-card` uses. Measured
    // undeclared in prod 2026-08-17 (`update-order` wrote `threads`), and
    // `services/orders.ts` was already PUSHING both ids into `rules_fired`
    // against a definition that declared neither.
    "cowrite-thread:cards-to-thread",
    "cowrite-thread:thread-to-cards",
    "update-order:order-to-fulfillment",
    "update-order:items-to-invoices",
    "update-order:status-to-invoices",
    "update-order:invoice-rows-to-credit-notes",
    // ⚠️ Conditional: only when some file's customer scope came out different.
    // Declared once in `./files.ts`.
    "files:root-to-scope",
  ],
};

// ── update-booking ────────────────────────────────────────────────
//
// Single-booking PUT used by the fulfillment view to check items in/out and
// to record returned/lost/damaged quantities. Co-located here (not in its
// own file) because it lives entirely under the `order` aggregate root.

const updateBookingRules: CollectionRule[] = [
  {
    id: "update-booking:booking-to-self",
    source: "bookings",
    target: "bookings",
    mode: "co-write",
    // The completion identity here used to omit `held` (then `out`), and that is not a
    // rounding-off — it is the opposite answer for every non-rental booking. A
    // sold unit does not come back, so checkout IS its terminal state; requiring
    // it to be `returned` would make every sale booking uncloseable. The code's
    // own error message says "returned + lost + damaged + out", so the string was
    // in verbatim contradiction with the guard it described, at `/docs`.
    //
    // It also omitted the two guards that run on EVERY write rather than only at
    // completion — the breakdown sum and the monotonic lost/damaged floor. Those
    // are the ones an operator actually hits.
    //
    // `sale` semantics are load-bearing across stock.ts:264 (the reduced
    // quantity's `held unless sale` rule) and orders.ts:349; a reader who took
    // this string literally would have contradicted both.
    invariant:
      "Status and breakdown rewritten with an optimistic version bump. Three guards, and only the last is about completion: (1) breakdown must always sum to booking.quantity; (2) breakdown.lost and breakdown.damaged may never DECREASE through this endpoint — reduce the OOS record instead; (3) when status flips to 'complete', the terminal count must equal quantity, where terminal is returned + lost + damaged for a RENTAL and returned + lost + damaged + out for every non-rental type (sale, service, surcharge), because a sold unit does not come back and checkout is its terminal state.",
    transaction: "update-booking",
    enforced_by: [{
      kind: "assertion",
      ref:
        "api-cloudrun/src/services/bookings.ts::function applyBookingUpdate(",
      clause:
        "all three guards, at the single write path — ValidationError on each",
      gates: true,
    }],
    fields: [
      {
        source: [],
        target: ["units"],
        transform:
          "serialized only: each action's `units` leave its source bucket's set and join its target's (applyCustodyActions); null stays null on a booking that is not unit-tracked",
      },
      {
        source: [],
        target: ["status"],
        transform: "from input.status (defaults to current)",
      },
      {
        source: [],
        target: ["breakdown"],
        transform:
          "merge of input.breakdown over current; deltas must be ≥ 0 for lost/damaged",
      },
      {
        source: [],
        target: ["version"],
        transform: "version + 1 (optimistic concurrency)",
      },
    ],
  },
  {
    id: "update-booking:booking-to-out-of-service",
    source: "bookings",
    target: "out-of-service",
    mode: "co-write",
    invariant:
      "Each mark (lost, damaged, cleaning, maintenance) opens its OWN out-of-service record, whose uid and number are the mark movement's, with sources=[bookings, orders] and its default thread. An existing record for the same booking and reason is never grown: each is one event, with its own date, actor and undo. Undoing part of a mark cancels the record whole and opens a new one for the units still out, which inherits the consumed record's details and thread and names it in `split_from`.",
    enforced_by: [OOS_COWRITTEN_FROM_BOOKING],
    transaction: "update-booking",
    fields: [
      {
        source: ["units", "lost"],
        target: ["units", "away"],
        transform:
          "serialized only: a mark_lost's named units stand away at the record it opens",
      },
      {
        source: ["units", "damaged"],
        target: ["units", "flagged"],
        transform:
          "a mark_damaged / mark_cleaning / mark_maintenance's named units are flagged on the arrival shelf; same for cleaning and maintenance",
      },
      {
        source: [],
        target: ["sources"],
        transform:
          "[{collection:'bookings', uid: booking.uid, label: 'Booking #' + booking.number}, {collection:'orders', uid: booking.uid_order, label: 'Order #' + order.number}]",
      },
      {
        source: [],
        target: ["query_by_sources"],
        transform: "['bookings:' + booking.uid, 'orders:' + booking.uid_order]",
      },
      { source: ["uid_product"], target: ["uid_product"] },
      {
        source: [],
        target: ["reason"],
        transform: "the mark's",
      },
      {
        source: [],
        target: ["quantity"],
        transform:
          "the mark movement's",
      },
      {
        source: ["stores"],
        target: ["stores"],
        transform:
          "re-derived from the record's own journal (where its flagged units stand), never copied from booking.stores — a booking's stores hold plan entries and per-row staged claims (api-cloudrun#1553), neither of which is the record's",
      },
      {
        source: [],
        target: ["dates", "start"],
        transform: "now (chicagoInstant)",
      },
      {
        source: [],
        target: ["split_from"],
        transform: "a partial undo's remainder: [consumed.uid, ...consumed.split_from], of the record it inherits; [] on any other",
      },
    ],
  },
  {
    id: "update-booking:booking-to-transactions",
    source: "bookings",
    target: "transactions",
    mode: "co-write",
    invariant:
      "A breakdown change appends movement events. The picker sends an ABSOLUTE breakdown; `deriveCustodyTransitions` translates the delta into at most one movement PER TYPE per booking — `prep`, then `check_out` (rental) or `sale`, or `check_in` / `sale_return` / `mark_damaged` / `mark_lost` on the way back. Each event's document id is the derived `{uuid_session}|{type}|{booking uid}`, which is what makes the append idempotent under the client's retry: a replay resolves onto the same documents and is accepted when its content hash matches, rejected 409 when it does not. An un-prepped check-out is normalized as an implicit `prep` followed by a `check_out` so neither type occurs twice in one session. A sale's units lost or damaged in transit emit NOTHING — ownership dropped at the sale, so placing them at an out-of-service record would drive quantity_in_service negative. Only the fulfillment ladder emits: `orders`/`opportunity` writers project a breakdown from order STATUS, and quoted→committed→staged all sit at a locations doc, so nothing moves.",
    enforced_by: [CUSTODY_REPLAY],
    transaction: "update-booking",
    fields: [
      {
        source: ["units"],
        target: ["units"],
        transform:
          "serialized only: the units the action named, each with the serial its unit carries at the moment (a snapshot)",
      },
      {
        source: ["units"],
        target: ["lines", "units"],
        transform:
          "the same units, partitioned across the lines by where each one moved from or to",
      },
      {
        source: ["units"],
        target: ["query_by_unit_number"],
        transform:
          "units[].number, flat, in order",
      },
      { source: ["uid_product"], target: ["uid_product"] },
      { source: ["uid"], target: ["uid_booking"] },
      {
        source: ["breakdown"],
        target: ["custody"],
        transform: "{from, to} breakdown keys of the transition",
      },
      {
        source: ["breakdown"],
        target: ["quantity"],
        transform: "units the transition moved",
      },
      {
        source: ["stores"],
        target: ["lines"],
        transform:
          "planStep (`utils/custody-chain.ts`) over the product's holdings: the row's own claims, its plan entries, free units, then other bookings' claims by their release step (written as their own movements first); landed per the transition's `to` place. An undo takes the journal's sites first. The operator's `allocations`, where the step takes them, name one end (`allocationsEnd`): its sources, each location supplying exactly its quantity through the same tiers or refused, or its landing",
      },
      {
        source: [],
        target: ["number"],
        transform:
          "one contiguous allocateNumbers('transactions') range per chunk",
      },
      {
        source: [],
        target: ["sources"],
        transform:
          "[{collection:'orders', …}, {collection:'bookings', …}] plus the OOS record for a mark_lost/mark_damaged",
      },
    ],
  },
  {
    id: "update-booking:transactions-to-ledger",
    source: "transactions",
    target: "inventory-ledgers",
    mode: "co-write",
    invariant:
      "Each emitted movement is folded onto its product's ledger by the ONE applier, threading the ledger across rows so a second booking of the same product allocates against the shelf the first already drew from (which is why chunks are grouped by product). A rental check-out moves units locations→bookings and leaves `quantity_held` untouched; a `sale` is one-sided (locations→outside) and drops it, removing the weighted-average share of the basis rather than the operator's number; `mark_lost`/`mark_damaged` move bookings→out-of-service, which is what finally makes `quantity_out_of_service` and `out_of_service_breakdown` non-zero. The ledger is written only for products a movement actually moved. `assertLedgerNonNegative` runs on the FINAL state, so an intermediate leg may dip.",
    enforced_by: [LEDGER_REPLAY, LEDGER_NON_NEGATIVE],
    transaction: "update-booking",
    fields: [
      {
        source: ["lines"],
        target: ["quantity_held"],
        transform:
          "Σ (to ? +q : 0) + (from ? −q : 0) — conservation is structural",
      },
      {
        source: ["lines"],
        target: ["quantity_in_service"],
        transform: "quantity_held − quantity_out_of_service",
      },
      {
        source: ["lines"],
        target: ["quantity_out_of_service"],
        transform: "units at an out-of-service record",
      },
      {
        source: ["lines"],
        target: ["store_breakdown"],
        transform:
          "per-location quantity, with store name/default refreshed from the store document",
      },
      {
        source: ["lines", "location"],
        target: ["store_breakdown", "locations", "quantity_staged"],
        transform:
          "a prep, an unprep, a check-out of prepped units and their undos: ± per STAGED line endpoint (`shelfEndpoints`): custody entering/leaving the ladder's staging stage on either ladder (R1b), at any location role; moved only on a location already carrying the key (absent = unknown until the seed). Equals Σ staged claims at the location (shelf-free-count D4)",
      },
      {
        source: ["cost"],
        target: ["total_cost_basis_cents"],
        transform:
          "sale only: −costOfUnits(basis, held, units), computed in integer cents before the quantity moves",
      },
      {
        source: ["cost"],
        target: ["average_unit_cost"],
        transform:
          "total_cost_basis_cents ÷ quantity_held, rounded once — a 4dp RATE, not cents",
      },
    ],
  },
  {
    id: "update-booking:transactions-to-locations",
    source: "transactions",
    target: "locations",
    mode: "co-write",
    invariant:
      "The same fold stages the location documents, so a shelf count finally means units physically present rather than units owned — the defect that made `locations` overstate by whatever was out on jobs. Touches `products[].quantity`, `query_by_products` and `updated_at` only; name, active, default, type and capacities belong to createLocation/updateLocation. A line names only a location and its store is READ from the location document, so a cross-store placement is inexpressible rather than guarded (#307). A negative row is logged, never clamped and never thrown on — the authoritative guard is the ledger assertion, and throwing here would wedge future edits shut on exactly the drifted docs a resync must repair.",
    enforced_by: [MOVEMENT_APPLIER],
    transaction: "update-booking",
    fields: [
      {
        source: ["lines"],
        target: ["products"],
        transform:
          "quantity += (to ? +q : 0) + (from ? −q : 0) for the movement's product",
      },
      {
        source: ["uid_product"],
        target: ["query_by_products"],
        transform: "appended when the shelf has not held this product before",
      },
    ],
  },
  {
    id: "update-booking:booking-to-order",
    source: "bookings",
    target: "orders",
    // NOT `co-write`. That mode means "written atomically in same transaction",
    // and the order is no longer written in the transaction that writes the
    // booking — `finalizeOrderBookings` opens its own, after the chunks commit.
    // NOT `fan-out` either, despite the queue backstop: a fan-out is convergent
    // by definition, and the auto-complete below is NOT — `complete` is
    // terminal, which is exactly why finalize's sibling read is a
    // completeness-claimed `getComplete` rather than a hoisted one. `derive` is
    // the honest slot, and the same one the templates family-rollups use for
    // "recompute the parent's denormalized roll-up from its children".
    mode: "derive",
    invariant:
      "order.bookings_breakdown is RECOMPUTED as a fold over EVERY booking on the order — `sumBookingsBreakdown(bookings)` — never a delta. It runs in `finalizeOrderBookings`'s own transaction AFTER the booking write commits, over siblings read under a completeness-claimed `getComplete`; there is no per-PUT shortcut, because a single-booking PUT is `applyBookingUpdates` with one row. The same transaction may also flip order.status, to `deriveInitiatorStatus` over the committed bookings (ruling 228): a draft, quoted or canceled order keeps its status, and so does one holding only KEPT bookings; otherwise `complete` when it books nothing or every booking is closed (`isBookingClosed`, judged PER BOOKING), else `active` while any unit is past staging, else `committed`. It moves both ways. ⚠️ Closure is not an arithmetic test on the roll-up: `held` blocks it only for a `rental` booking, so a sale-only order completes while `bookings_breakdown.held > 0`. The order is written only when the recomputed roll-up or the status actually differs, so an idempotent replay costs no write and no version bump.",
    enforced_by: [ORDER_ROLLUP_FOLD],
    transaction: "update-booking",
    fields: [
      {
        source: ["breakdown"],
        target: ["bookings_breakdown"],
        transform: "fold over every booking on this order — sumBookingsBreakdown, never a delta",
      },
      {
        source: [],
        target: ["status"],
        transform:
          "complete iff bookings_breakdown.{quoted,committed,staged,held} === 0; else active iff bookings_breakdown.held > 0 and prev status === 'committed'",
      },
    ],
  },
  {
    id: "update-booking:booking-to-cards",
    source: "bookings",
    target: "cards",
    mode: "co-write",
    invariant:
      "Per-destination event card status follows pick progress. For each destination touched by a booking write, query sibling bookings for that destination per side (delivery for `:start` cards, collection for `:end` cards) and recompute status: start: pre_delivery=Σ(quoted+committed+staged); pre_delivery===0 → complete; held>0 → active; else planned. end: terminal=Σ terminalQuantity(breakdown) (BOOKING_BREAKDOWN_TERMINAL_KEYS: ended+damaged+cleaning+maintenance+lost_unrecovered; an open lost is not terminal); terminal===Σquantity → complete; (terminal>0 || still_out>0) → active; else planned. Manual `blocked` status is preserved (pick-progress writes never overwrite blocked unless the parent order itself transitions to canceled, which lives on update-order). `canceled` status is sourced exclusively from order.status. Sale-only destinations exclude their bookings from the end-side roll-up so the end card stays planned↔complete based on rental siblings only. Card writes bump version and validate via CardSchema; the lock value `status_auto` permits this server-internal write while still rejecting external PATCH attempts to change `status` to anything other than `blocked`.",
    enforced_by: [CARD_STATUS_MATH],
    transaction: "update-booking",
    fields: [
      {
        source: ["breakdown"],
        target: ["status"],
        transform:
          "computeCardStatusFromBookings(side, siblings, current) — see invariant",
      },
      {
        source: ["breakdown"],
        target: ["action"],
        transform:
          "computeCardActionFromBookings(side, siblings, current) — denormalized next fulfillment step for the card button: {source:'fulfillment', value:'prep'|'checkout'|'return'} or null on terminal/non-actionable status. start: reserved>0→prep; else prepped>0→checkout; else null. end (rentals only): out>0→return; else null.",
      },
      { source: [], target: ["version"], transform: "incremented" },
    ],
  },
];

const updateBookingTransaction: TransactionDefinition = {
  id: "update-booking",
  description:
    "Update a single booking's status or breakdown. Appends the movement events the breakdown change represents and folds them onto the product's inventory ledger and its location documents — the fulfillment ladder's half of the journal. Recalculates `stock/{P}` projections FROM the post-movement ledger; cowrites/grows OOS records for new lost/damaged deltas (which themselves recalculate the OOS-side of `stock/{P}` projections and cowrite a default thread); recomputes order.bookings_breakdown as a fold over the order's full booking set and auto-completes the parent order when every booking has closed; recomputes per-destination event card status from sibling bookings. Rebuilds `stock/{P}` via {@link STOCK_STEPS} — fires on: Every booking breakdown change.",
  steps: [
    "update-booking:booking-to-self",
    ...STOCK_STEPS,
    "update-booking:booking-to-out-of-service",
    "update-booking:booking-to-transactions",
    "update-booking:transactions-to-ledger",
    "update-booking:transactions-to-locations",
    "update-booking:booking-to-order",
    "update-order:order-to-fulfillment",
    "update-booking:booking-to-cards",
    // OOS cowrites pull these in when a new OOS record is created:
    "create-out-of-service-record:sources-to-record",
    "create-out-of-service-record:products-to-record",
    "cowrite-thread:out-of-service-to-thread",
    "cowrite-thread:thread-to-out-of-service",
    "units:transactions-to-roster",
    "units:transactions-to-units",
    // A hired unit: its hire moves with it, and the purchase is finalized.
    ...HIRE_CUSTODY_STEPS,
    ...PUT_AWAY_RIDER_STEPS,
    ...DECREASE_UNPREP_STEPS,
  ],
};

// ── bulk-checkout-order / bulk-return-order ───────────────────────
//
// Convenience wrappers over N update-booking calls inside one Firestore
// transaction. POST /orders/{uid}/checkout flips every committed/staged
// booking to active and moves quantities into breakdown.held. POST
// /orders/{uid}/return applies caller-supplied returned/lost/damaged
// deltas per booking.

const bulkCheckoutOrderTransaction: TransactionDefinition = {
  id: "bulk-checkout-order",
  description:
    "Flip every booking on an order from committed/staged to active and move quantities into breakdown.held in one Firestore transaction. Reuses update-booking rules per row, including the per-destination card status recompute.",
  steps: [
    "update-booking:booking-to-self",
    ...STOCK_STEPS,
    "update-booking:booking-to-transactions",
    "update-booking:transactions-to-ledger",
    "update-booking:transactions-to-locations",
    "update-booking:booking-to-order",
    "update-order:order-to-fulfillment",
    "update-booking:booking-to-cards",
    "units:transactions-to-roster",
    "units:transactions-to-units",
  ],
};

const bulkReturnOrderTransaction: TransactionDefinition = {
  id: "bulk-return-order",
  description:
    "Apply per-booking returned/lost/damaged deltas across the order in one Firestore transaction. Reuses update-booking rules per row, including OOS cowrite for any lost/damaged deltas and the per-destination card status recompute; final state may auto-complete the order.",
  steps: [
    "update-booking:booking-to-self",
    ...STOCK_STEPS,
    "update-booking:booking-to-out-of-service",
    "update-booking:booking-to-transactions",
    "update-booking:transactions-to-ledger",
    "update-booking:transactions-to-locations",
    "update-booking:booking-to-order",
    "update-order:order-to-fulfillment",
    "update-booking:booking-to-cards",
    "create-out-of-service-record:sources-to-record",
    "create-out-of-service-record:products-to-record",
    "cowrite-thread:out-of-service-to-thread",
    "cowrite-thread:thread-to-out-of-service",
    "units:transactions-to-roster",
    "units:transactions-to-units",
    // A hired unit: its hire moves with it, and the purchase is finalized.
    ...HIRE_CUSTODY_STEPS,
  ],
};

// ── bulk-fulfillment-bookings ────────────────────────────────────
//
// PUT /fulfillments/{uid}/bookings — picker UI applies N booking transitions
// in one Firestore transaction. Reuses update-booking rules per row but with
// deduped stock rebuild per product, single order roll-up fold +
// auto-complete check, and one OOS counter allocation pass.

const bulkFulfillmentBookingsTransaction: TransactionDefinition = {
  id: "bulk-fulfillment-bookings",
  description:
    "Apply N booking transitions for one order via the picker UI in one Firestore transaction. Reuses update-booking rules per row but with deduped stock rebuilds per product (one unified-overlays call carrying both booking-side and OOS-side overlays), a single order roll-up fold + auto-complete check, one OOS counter allocation pass, and one per-destination card status recompute pass.",
  steps: [
    "update-booking:booking-to-self",
    ...STOCK_STEPS,
    "update-booking:booking-to-out-of-service",
    "update-booking:booking-to-transactions",
    "update-booking:transactions-to-ledger",
    "update-booking:transactions-to-locations",
    "update-booking:booking-to-order",
    "update-order:order-to-fulfillment",
    "update-booking:booking-to-cards",
    "create-out-of-service-record:sources-to-record",
    "create-out-of-service-record:products-to-record",
    "cowrite-thread:out-of-service-to-thread",
    "cowrite-thread:thread-to-out-of-service",
    "units:transactions-to-roster",
    "units:transactions-to-units",
    // A hired unit: its hire moves with it, and the purchase is finalized.
    ...HIRE_CUSTODY_STEPS,
    ...PUT_AWAY_RIDER_STEPS,
    ...DECREASE_UNPREP_STEPS,
  ],
};

// ── cross-order-bookings ───────────────────────────────────────────
//
// PUT /fulfillments/bookings — the cross-order form of
// `bulk-fulfillment-bookings`. The picker's merged row spans several orders on
// one product, and the client sends each row's computed NEXT state exactly as
// the per-order route takes it, so the id is ACTION-AGNOSTIC: prep, check-out,
// return, lost, damaged and every revert run under it. It declares the same
// steps and no rule of its own; only the scope differs.
//
// 🔴 **Why one request and not N per-order ones (manager#527).** N parallel
// per-order requests on one product each take a read lock on
// `inventory-ledgers/{P}` and then write it — the mutual hot-doc upgrade
// deadlock, each blocking to the transaction deadline. One request packs every
// row of a product into ONE chunk, so there is nothing to collide with.
//
// It replaced `cross-order-return` (`POST /returns`) and `cross-order-checkout`
// (`POST /checkouts`), which were action-specific and had no callers left.
// ⚠️ Its own id rather than a borrowed `bulk-fulfillment-bookings`: a borrowed
// transaction id turns the drift check off silently.

const crossOrderBookingsTransaction: TransactionDefinition = {
  id: "cross-order-bookings",
  description:
    "Apply N booking transitions belonging to ANY number of orders in one operator session — the cross-order form of bulk-fulfillment-bookings, and action-agnostic because each row carries its computed next state. Rows are chunked by product, so every row of one product commits in ONE transaction rather than racing on its inventory ledger. Reuses update-booking rules per row, including OOS cowrite for lost/damaged deltas and the per-destination card status recompute; each distinct order touched is finalized and may auto-complete.",
  steps: [
    "update-booking:booking-to-self",
    ...STOCK_STEPS,
    "update-booking:booking-to-out-of-service",
    "update-booking:booking-to-transactions",
    "update-booking:transactions-to-ledger",
    "update-booking:transactions-to-locations",
    "update-booking:booking-to-order",
    "update-order:order-to-fulfillment",
    "update-booking:booking-to-cards",
    "create-out-of-service-record:sources-to-record",
    "create-out-of-service-record:products-to-record",
    "cowrite-thread:out-of-service-to-thread",
    "cowrite-thread:thread-to-out-of-service",
    "units:transactions-to-roster",
    "units:transactions-to-units",
    // A hired unit: its hire moves with it, and the purchase is finalized.
    ...HIRE_CUSTODY_STEPS,
    ...PUT_AWAY_RIDER_STEPS,
    ...DECREASE_UNPREP_STEPS,
  ],
};

// ── finalize-order ─────────────────────────────────────────────────
//
// The idempotent recompute that runs after a batch of booking writes: it
// re-derives the order's roll-up + status, mirrors the fulfillment view, and
// recomputes per-destination card status from the committed bookings. Callers
// that fold its rules into their OWN record pass `emitPropagationLog: false`
// (`bulk-*` do); the standalone caller is `POST /tasks/finalize-order`, the
// retry ladder that runs when the in-request finalize never got there.
//
// ⚠️ **It is declared because it is LOGGED, and it was logged undeclared.**
// `logTransactionPropagation` resolves an unknown id to `rules_expected: 0`
// (`tx?.steps.length ?? 0`), so the drift warn it exists to raise could never
// fire on this path — and the api's static guard could not see it, because the
// id reaches the logger through a variable (`options.transactionName ??
// "finalize-order"`) rather than as a literal. api-cloudrun#503.

const finalizeOrderRules: CollectionRule[] = [
  {
    id: "finalize-order:order-to-bookings",
    source: "orders",
    target: "bookings",
    mode: "co-write",
    invariant:
      "When finalize moves the order's status, every booking of the order that holds no units at all (its breakdown is all zero) is re-stamped with the status `deriveLadderStatus` reads, which is `complete`. Such a booking took the order's status when it was last reconciled and no custody step will ever rewrite it, so without this it stays `committed` on a complete order (api-cloudrun#1328). The one booking write finalize makes: a booking holding any unit is the lever's alone.",
    transaction: "finalize-order",
    trigger: "finalize changes order.status while a booking of the order holds no units",
    fields: [
      { source: ["status"], target: ["status"], transform: "deriveLadderStatus(\"outbound\", the zero breakdown)" },
    ],
  },
];

const finalizeOrderTransaction: TransactionDefinition = {
  id: "finalize-order",
  description:
    "Recompute an order from its committed bookings: roll-up + auto-complete status, the sanitized fulfillment mirror, and per-destination event card status. Re-stamps a booking holding no units when the order's status moves (api-cloudrun#1328) — fires on: that status move. Idempotent — re-running against unchanged bookings writes nothing. Runs in-request after a bulk booking write and again from the finalize Cloud Task, and under its own record after a movement, transfer, reclass or out-of-service writer un-prepped one of the order's bookings (one-allocator Phase C).",
  steps: [
    "update-booking:booking-to-order",
    "finalize-order:order-to-bookings",
    "update-order:order-to-fulfillment",
    "update-booking:booking-to-cards",
  ],
};

// ── extend-rental ─────────────────────────────────────────────────
//
// POST /orders/{uid}/extensions — the customer keeps some of a leg's units
// past its collection date. The units never move; only the BOOKING that holds
// them does, because a booking's window IS its leg's dates. So the write is an
// order edit (a new leg B, the kept quantity moved onto it) plus a custody
// re-attribution that an ordinary order edit deliberately never makes
// (api-cloudrun#1147: "an order edit never moves custody"). The operator action
// is what makes the move explicit.
//
// ⚠️ Its own id rather than a borrowed `update-order`: a borrowed transaction id
// turns the drift check off silently. It reuses the `update-order:*` rules the
// write fires, as `bulk-*` reuse `update-booking:*`.

const RENTAL_EXTENSION_TESTS =
  "api-cloudrun/tests/integration/orders/rentalExtension.test.ts";

const REBOOK_MOVES_CUSTODY_NOT_STOCK: EnforcementRef = {
  kind: "test",
  ref: `${RENTAL_EXTENSION_TESTS}::a partial kit extension moves custody, not stock`,
  clause:
    "A's booking falls by k and B's holds out: k, the fulfillment keeps no row at quantity_ordered: 0, and stock holds the physical count rather than double-holding it",
  gates: true,
};

const REBOOK_JOURNAL: EnforcementRef = {
  kind: "test",
  ref: `${RENTAL_EXTENSION_TESTS}::one session holds rebook_out on A and rebook_in on B`,
  clause:
    "one rebook_out on A's booking naming A's row and one rebook_in on B's naming B's row per moved row, in one session, rebook_out numbered first, rebook_in naming A in sources[]",
  gates: true,
};

const extendRentalRules: CollectionRule[] = [
  {
    id: "extend-rental:rebook-to-bookings",
    source: "orders",
    target: "bookings",
    mode: "co-write",
    invariant:
      "For each booking grain a moved row belongs to, A's booking gives up k units of `held` and leg B's booking (the same grain on the new leg, `buildBookingIdFromSignature`) is created holding `held: k`. The rebook is applied to the order's stored-booking view BEFORE the order-edit delta, the reconcile, the card gate and the fulfillment sync read it — so the edit keeps no `quantity_ordered: 0` row, B's booking carries its units forward rather than reserving fresh ones, and A at q−k to A's date plus B at k to B's date overlap to exactly q in the stock projection. k never exceeds A's live `held` at that grain, and each row gives ALL it holds: a line extends whole, and a destination's extension is every line under it (ruling 348). On a serialized product the operator names the units (`lines[].units`, each in A's `units.held`, or — up to A's untracked `held` count — a roster `unattributed_out` unit, as a check-in may name): they leave A's `units.held` and form B's, so the booking unit sets move with the counts.",
    enforced_by: [REBOOK_MOVES_CUSTODY_NOT_STOCK],
    transaction: "extend-rental",
    fields: [
      {
        source: ["items", "quantity"],
        target: ["breakdown", "held"],
        transform: "A: held − k; B: held = k (k summed over the moved rows of one grain; journaled per row, extend-rental:bookings-to-transactions)",
      },
      {
        source: ["destinations", "dates"],
        target: ["dates"],
        transform: "B's booking takes leg B's window: A's delivery, the extension's collection",
      },
    ],
  },
  {
    id: "extend-rental:bookings-to-transactions",
    source: "bookings",
    target: "transactions",
    mode: "co-write",
    invariant:
      "The re-attribution is journaled per moved ROW as a PAIR in one session (ruling 65a; the subrent extension is the twin): `rebook_out` on A's booking (custody {held → null}, `path_source_item` A's row) and `rebook_in` on B's (custody {null → held}, B's row, `sources[]` naming A exactly once), each under its row's sub-session. No lines and no ledger effect, since nothing moved physically. On a serialized product both halves name the units, and the roster is folded and written IN the order transaction with the same `foldRosterUnits` the ledger writer runs (a classified exception to serial-tracking D5): `rebook_in` re-points each unit from A to B. `rebook_out` takes the lower number, because every fold orders the journal by `date`, then `number` (`journalOrder`, `@cfs/core/utils/journal`). Ids are `{rowSub}|{type}|{booking}`, so the pair is idempotent under the order write's own retry.",
    enforced_by: [REBOOK_JOURNAL, CUSTODY_REPLAY],
    transaction: "extend-rental",
    fields: [
      { source: ["uid_product"], target: ["uid_product"] },
      { source: ["uid"], target: ["uid_booking"] },
      { source: ["breakdown", "held"], target: ["quantity"], transform: "k, the row's units re-attributed" },
      {
        source: [],
        target: ["sources"],
        transform: "[{orders}, {bookings: A}] on both halves",
      },
    ],
  },
];

const extendRentalTransaction: TransactionDefinition = {
  id: "extend-rental",
  description:
    "Extends part of a rental leg: mints leg B (A's delivery, a new collection), moves the chosen rows' quantities from A to B, reprices, and re-attributes the kept units' custody from A's bookings to B's with a `rebook_out`/`rebook_in` pair, all in the order write's one transaction. Otherwise runs the `update-order` cascade unchanged: bookings, `stock/{P}` via {@link STOCK_STEPS}, event cards, the fulfillment patch and the invoice three-way sync.",
  steps: [
    "update-order:order-self-derive",
    "extend-rental:rebook-to-bookings",
    "extend-rental:bookings-to-transactions",
    "units:transactions-to-roster",
    "update-order:order-to-bookings",
    "update-order:ledger-to-bookings",
    ...STOCK_STEPS,
    "update-order:fulfillment-to-cards",
    "cowrite-thread:cards-to-thread",
    "cowrite-thread:thread-to-cards",
    "update-order:order-to-fulfillment",
    "update-order:items-to-invoices",
    // ⚠️ Conditional: only when some file's customer scope came out different.
    // Declared once in `./files.ts`.
    "files:root-to-scope",
  ],
};

// ── undo-extend-rental ────────────────────────────────────────────
//
// POST /orders/{uid}/extensions/{uid_pair}/undo — a mistaken extension, taken
// back while leg B is still exactly what the extension made (no custody step on
// B's bookings, none added, removed or re-quantified, no invoice billing B). The
// inverse of extend-rental: B's rows merge back onto A, B is deleted, and B's
// custody is re-attributed to A's bookings with the reverse rebook pair. A plain
// order edit moving the rows back would never move the custody (api-cloudrun#1147).

const UNDO_TESTS = "api-cloudrun/tests/integration/orders/rentalExtensionUndo.test.ts";

const UNDO_ROUND_TRIP: EnforcementRef = {
  kind: "test",
  ref: `${UNDO_TESTS}::extend then undo restores the order, its bookings and stock`,
  clause:
    "after an extension and its undo, A's bookings hold the pre-extension out counts, B's bookings and pair are gone, stock holds the physical count, and the order's rows and prices equal the pre-extension order",
  gates: true,
};

const UNDO_JOURNAL: EnforcementRef = {
  kind: "test",
  ref: `${UNDO_TESTS}::the undo journals rebook_out on B and rebook_in on A`,
  clause:
    "one rebook_out on B's booking naming B's row and one rebook_in on A's naming A's row per row, in one session, rebook_out numbered first, rebook_in naming B in sources[]",
  gates: true,
};

const undoExtendRentalRules: CollectionRule[] = [
  {
    id: "undo-extend-rental:rebook-to-bookings",
    source: "orders",
    target: "bookings",
    mode: "co-write",
    invariant:
      "For each booking on leg B, its `held` (every unit it holds; nothing else may be non-zero) returns to leg A's booking at the same grain: A's booking gains it, or is re-created holding it when the extension had emptied and deleted it, and B's falls to zero and is deleted by the reconcile as plan-only. Applied to the stored-booking view BEFORE the delta, the reconcile, the card gate and the fulfillment sync read it, as for the extension. On a serialized product B's `units.held` joins A's, unattributed units included: they stay written down, on A now.",
    enforced_by: [UNDO_ROUND_TRIP],
    transaction: "undo-extend-rental",
    fields: [
      {
        source: ["items", "quantity"],
        target: ["breakdown", "held"],
        transform: "A: held + k; B: deleted (k = B's held at that grain)",
      },
    ],
  },
  {
    id: "undo-extend-rental:bookings-to-transactions",
    source: "bookings",
    target: "transactions",
    mode: "co-write",
    invariant:
      "The return is journaled as the reverse PAIR per row in one session (ruling 65a): `rebook_out` on B's booking (custody {held → null}, B's row) and `rebook_in` on A's (custody {null → held}, the row it merges back onto, `sources[]` naming B exactly once). No lines and no ledger effect. On a serialized product both halves name the units and the roster is folded in the order transaction, `rebook_in` re-pointing each unit from B to A. `rebook_out` takes the lower number.",
    enforced_by: [UNDO_JOURNAL, CUSTODY_REPLAY],
    transaction: "undo-extend-rental",
    fields: [
      { source: ["uid_product"], target: ["uid_product"] },
      { source: ["uid"], target: ["uid_booking"] },
      { source: ["breakdown", "held"], target: ["quantity"], transform: "k, the row's units returned to A" },
      { source: [], target: ["sources"], transform: "[{orders}, {bookings: the other leg's}] on both halves" },
    ],
  },
];

const undoExtendRentalTransaction: TransactionDefinition = {
  id: "undo-extend-rental",
  description:
    "Undoes a rental extension: merges leg B's rows back onto leg A (core `mergeLegBack`), deletes B, reprices, and re-attributes B's custody to A's bookings with the reverse `rebook_out`/`rebook_in` pair, in the order write's one transaction. Refused unless B is still exactly what the extension made. Otherwise runs the `update-order` cascade unchanged.",
  steps: [
    "update-order:order-self-derive",
    "undo-extend-rental:rebook-to-bookings",
    "undo-extend-rental:bookings-to-transactions",
    "units:transactions-to-roster",
    "update-order:order-to-bookings",
    "update-order:ledger-to-bookings",
    ...STOCK_STEPS,
    "update-order:fulfillment-to-cards",
    "cowrite-thread:cards-to-thread",
    "cowrite-thread:thread-to-cards",
    "update-order:order-to-fulfillment",
    "update-order:items-to-invoices",
    // ⚠️ Conditional: only when some file's customer scope came out different.
    // Declared once in `./files.ts`.
    "files:root-to-scope",
  ],
};

// ── reopen-order ──────────────────────────────────────────────────
//
// A complete or canceled order whose bookings read live again REOPENS (decision
// 2), and a reopen reprices (decision 3): a frozen order keeps its lines' stored
// days, a live one derives them from its windows. `updateOrder` reprices the
// reopens it makes itself, in its own transaction. Every other reopen is made by
// `finalizeOrderBookings` from the bookings as they stand (a picker raise, a lever
// undo), and finalize reprices nothing, so it runs this one afterwards
// (api-cloudrun#1605). Its own id rather than a borrowed one; it reuses the
// `update-order:*` rules its write fires, as `extend-rental` does.

const reopenOrderTransaction: TransactionDefinition = {
  id: "reopen-order",
  description:
    "Reprices an order that finalize reopened: refreshes its organization snapshot (a reopened order is live business again), re-derives its lines' days and totals through the order pricer, and syncs the invoices whose lines follow the order (the three-way sync, which skips a settled, paid or void invoice). Runs after finalize commits the status move — fires on: a finalize that moves the order from `complete` or `canceled` to a live status. A no-op when nothing moves.",
  steps: [
    "update-order:org-to-order",
    "update-order:order-self-derive",
    "update-order:items-to-invoices",
  ],
};

// ── Module ──────────────────────────────────────────────────────────
/** Everything `propagation/orders.ts` contributes to the propagation catalog. */
export const orders: PropagationModule = {
  rules: [
    ...createOrderRules,
    ...updateOrderRules,
    ...grainCarryRules,
    ...rowMoveRules,
    ...custodyTransferRules,
    ...updateBookingRules,
    ...finalizeOrderRules,
    ...extendRentalRules,
    ...undoExtendRentalRules,
  ],
  transactions: [
    createOrderTransaction,
    updateOrderTransaction,
    updateBookingTransaction,
    bulkCheckoutOrderTransaction,
    bulkReturnOrderTransaction,
    bulkFulfillmentBookingsTransaction,
    crossOrderBookingsTransaction,
    finalizeOrderTransaction,
    extendRentalTransaction,
    undoExtendRentalTransaction,
    reopenOrderTransaction,
  ],
};
