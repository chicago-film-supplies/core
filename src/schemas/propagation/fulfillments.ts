/**
 * Fulfillment propagation rules — picker-driven edits to fulfillments/{uid}.
 *
 * Picker writes (PUT /fulfillments/{uid}/items, POST /fulfillments/{uid}/reset)
 * write the fulfillment, its event cards, and the row-move pairs of any row
 * holding custody that changed path within its grain. An items write whose
 * substitution anchors or `(path, quantity)` set changed then, AFTER its
 * commit, runs `updateOrder`, which reconciles the bookings and `stock/{P}`
 * (api-cloudrun#882): a booking's `quantity` is the physical pick, so
 * availability answers from the shelf. A reset writes no booking. Neither
 * writes an inventory ledger.
 *
 * ⚠️ **The two routes are TWO transactions, and this module named only one
 * until api-cloudrun#674.** `POST /reset` borrowed `update-fulfillment-items`
 * — both the transaction id and the rule — and every clause of
 * `update-fulfillment-items:items-self` misdescribes it: reset is a whole-
 * document REPLACE sourced from `orders`, so `source: "fulfillments"` and
 * `mode: "co-write"` are both wrong, and it rewrites seven more fields than
 * that rule's four. **A borrowed transaction id turns the drift check off
 * silently**, because `rules_expected` is read off the transaction the record
 * claims to be.
 *
 * 🔴 **Reset is NOT covered by the last paragraph below either.** That
 * paragraph sends order-sourced projection writes to the order rules, and reset
 * IS an order-sourced projection write — but it is initiated on the
 * FULFILLMENT, by a picker, against a `fulfillment.reset` permission, and no
 * order write is in flight. `update-order:order-to-fulfillment` describes a
 * cascade OUT OF an order write and could not honestly claim it.
 *
 * Order-side projection writes to fulfillments (createOrder / updateOrder /
 * opportunity webhook) live under the order rules — see `update-order:order-to-fulfillment`.
 */
import type {
  CollectionRule,
  EnforcementRef,
  PropagationModule,
  TransactionDefinition,
} from "./types.ts";
import { STOCK_STEPS } from "./stock.ts";

/**
 * The positive half — items merged, `version` bumped, a stale version 409s.
 */
const PICKER_WRITE_ATOMIC: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/fulfillment/fulfillmentEdits.test.ts::PUT /items reduces qty + bumps version",
  clause:
    "the `items + version` half — the anchored step lands a quantity reduction and bumps `version`; the sibling step `PUT /items with stale version returns 409` rejects a stale one. The `query_by_*` recompute is not asserted.",
  gates: true,
};

/**
 * 🔴 **This ref asserted the OPPOSITE until the over-checkout change, and the
 * inversion is deliberate.** It named a step called *"picker writes do NOT
 * cascade to bookings/stock"*, which was right while a booking carried ONE
 * quantity: an over-send had nowhere to go, so the correct behaviour was to
 * leave the bookings alone. A booking now carries two numbers — `quantity` is
 * physical, `quantity_ordered` is what the order asked for — so a picker
 * quantity write MUST reach the bookings, or availability keeps answering from
 * the paperwork rather than the shelf.
 *
 * ⚠️ **Still measured on BOOKINGS ONLY.** The step reads neither `stock` nor
 * `inventory-ledgers`, so the ledger third of the claim remains unmeasured —
 * unchanged from before, and stated here so the gap is not re-discovered as a
 * regression.
 */
const PICKER_WRITE_CASCADES: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/fulfillment/fulfillmentEdits.test.ts::a picker quantity write cascades to bookings",
  clause:
    "the `cascade` half, for BOOKINGS ONLY — after a picker quantity write the picked product's booking carries the picker's number as `quantity` and the order's as `quantity_ordered`. The booking COUNT is deliberately not asserted equal: the same convergence also retires orphans an earlier non-cascading picker write left behind. Reads neither `stock` nor `inventory-ledgers`.",
  gates: true,
};

// ── The event-card projection, shared by every fulfillment writer ────

/**
 * The fields a fulfillment writes onto its event cards — one list, read by all
 * six `*:fulfillment-to-cards` rules so the six cannot drift.
 *
 * **Event cards are sourced from the FULFILLMENT (owner ruling 2026-09-21).**
 * A card describes what happens on the ground; the order is the quote. So every
 * writer of a fulfillment stages that fulfillment's cards in the SAME
 * transaction, from the document as it will be stored — never from the order.
 * A fulfillment shares its order's id, so the card id
 * (`{uid}:{pair uid}:{start|end}`) did not move.
 *
 * ⚠️ `items` decides which cards EXIST rather than a field on one, so it has no
 * mapping here: a section with no deliverable line emits no `:start` card and
 * one with no returnable line no `:end` card, so a leg the picker emptied loses
 * its card. And the booking gate reads the leg's bookings, not a field.
 */
export const FULFILLMENT_TO_CARDS_FIELDS: CollectionRule["fields"] = [
  {
    source: ["uid"],
    target: ["sources"],
    transform: "[{collection:'fulfillments', uid}] — the fulfillment shares its order's id",
  },
  { source: ["uid"], target: ["query_by_sources"], transform: "`docRefKeys` of the stored `sources`" },
  {
    source: ["status"],
    target: ["status"],
    transform:
      "quoted→draft with `status` added to `locked` (a quote's card is expected work, not queued work); draft/canceled delete every card; reserved/active/complete build cards whose status then rolls up from each LEG's bookings, preserving a manual blocked/canceled",
  },
  {
    source: ["number"],
    target: ["subject"],
    transform: "eventCardSubject(number, subject, action) → '#NUM - <Action> [Subject]'",
  },
  { source: ["subject"], target: ["subject"] },
  { source: ["counterparty", "uid"], target: ["organization", "uid"] },
  { source: ["counterparty", "path"], target: ["organization", "path"] },
  {
    source: ["destinations", "delivery"],
    target: ["destination"],
    transform: "the pair's delivery endpoint, for a :start card",
  },
  {
    source: ["destinations", "collection"],
    target: ["destination"],
    transform: "the pair's collection endpoint, for an :end card — a pair whose collection is null gets no :end card",
  },
  { source: ["destinations", "dates", "delivery_start"], target: ["dates", "start"] },
  { source: ["destinations", "dates", "delivery_end"], target: ["dates", "end"] },
  { source: ["destinations", "dates", "collection_start"], target: ["dates", "start"] },
  { source: ["destinations", "dates", "collection_end"], target: ["dates", "end"] },
  {
    source: ["destinations", "dates", "delivery_start_fs"],
    target: ["date_fs"],
    transform: "the :start card's sortable Timestamp twin of dates.start",
  },
  {
    source: ["destinations", "dates", "collection_start_fs"],
    target: ["date_fs"],
    transform: "the :end card's sortable Timestamp twin of dates.start",
  },
  {
    source: ["destinations", "customer_collecting"],
    target: ["fulfillments"],
    transform: "{leg:'start', customer_collecting} on a :start card; also picks its list (in-store vs field-service)",
  },
  {
    source: ["destinations", "customer_returning"],
    target: ["fulfillments"],
    transform: "{leg:'end', customer_returning} on an :end card; also picks its list",
  },
];

/**
 * The fulfillment writers' card half — the positive arm: an edit on the
 * fulfillment reaches the pair's cards.
 */
const FULFILLMENT_EDIT_REACHES_CARDS: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/fulfillment/fulfillmentDestinations.test.ts::the edit reaches the pair's event cards (api-cloudrun#1097)",
  clause:
    "a picked collection window lands on the `:end` card and the untouched delivery window stays on the `:start` card; sibling steps assert an endpoint override, a repointed delivery and a collect-flag edit reach the cards too.",
  gates: true,
};

// ── update-fulfillment-items ─────────────────────────────────────────

const updateFulfillmentItemsRules: CollectionRule[] = [
  {
    id: "update-fulfillment-items:items-self",
    source: "fulfillments",
    target: "fulfillments",
    mode: "co-write",
    invariant:
      "Picker writes mutate items + version + query_by_items on the same doc atomically. " +
      "A QUANTITY or SUBSTITUTION change then converges the order's bookings — " +
      "the picker's number is the booking's PHYSICAL `quantity`, with the order's " +
      "kept in `quantity_ordered` — because availability must reflect the shelf. " +
      "Still no cascade to inventory-ledgers: picker work does not change the " +
      "financial promise, only what is physically out.",
    enforced_by: [PICKER_WRITE_ATOMIC, PICKER_WRITE_CASCADES],
    transaction: "update-fulfillment-items",
    fields: [
      { source: ["items"], target: ["items"] },
      { source: ["version"], target: ["version"], transform: "incremented" },
      {
        source: [],
        target: ["query_by_items"],
        transform: "recomputed from merged items",
      },
    ],
  },
];

const updateFulfillmentItemsTransaction: TransactionDefinition = {
  id: "update-fulfillment-items",
  description:
    "Picker write to a fulfillment's items. Validates against the underlying order " +
    "and Product.alternates[], or as a line the order lacks (`custody_extra`, ruling 230), applies optimistic concurrency via version, and " +
    "writes the fulfillment and its event cards. A changed substitution anchor or (path, quantity) " +
    "set reconciles the order's bookings in the same transaction and claims their `stock-locks` " +
    "(api-cloudrun#1605; until then a post-commit updateOrder did it, api-cloudrun#882) — fires on: " +
    "that change. `stock/{P}` is rebuilt via {@link STOCK_STEPS} and finalize is enqueued after the " +
    "commit. A row it moves within its " +
    "booking grain re-attributes its custody with a row-move pair in the same commit " +
    "(ruling 65a, D7) — fires on: a row holding custody changing path within its grain.",
  steps: [
    "update-fulfillment-items:items-self",
    "update-fulfillment-items:fulfillment-to-cards",
    "update-fulfillment-items:fulfillment-to-bookings",
    // A stored substitution's prepped units move as a journaled transfer.
    "custody-transfer:bookings-to-transactions",
    "units:transactions-to-roster",
    ...STOCK_STEPS,
    "update-order:order-to-row-moves",
    "update-order:row-moves-to-out-of-service",
    "update-order:row-moves-to-bookings",
    // A card the edit makes newly derivable mints its thread in the same
    // transaction, exactly as the order writers do.
    "cowrite-thread:cards-to-thread",
    "cowrite-thread:thread-to-cards",
  ],
};

const DESTINATION_EDIT_CONVERGES_BOOKINGS: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/fulfillment/fulfillmentDestinations.test.ts::the edit converges the order's bookings onto the new window",
  clause:
    "a pair edit moves the order's bookings onto the edited window in the edit's own commit.",
  gates: true,
};

const EXCHANGE_LEG_BOOKS: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/fulfillment/fulfillmentExchanges.test.ts::an opted-in component goes out under Y on the exchange leg, with its own booking",
  clause: "an exchange leg's rows book under the exchange leg in the staging commit.",
  gates: true,
};

/**
 * The bookings follow a fulfillment edit IN the edit's transaction (api-cloudrun#1605).
 * Until then each writer committed, then drove an organization-echo `updateOrder`
 * (bumping the order's `version` as a bot on every picker save) or, after a lost
 * race, a recompute that staged no stock claim. Owned here, reused by the other two
 * edit transactions, as `reconcile-order-from-invoices:fulfillments-to-bookings` is
 * the same projection for its own writer.
 */
const fulfillmentEditBookingRules: CollectionRule[] = [
  {
    id: "update-fulfillment-items:fulfillment-to-bookings",
    source: "fulfillments",
    target: "bookings",
    mode: "derive",
    invariant:
      "A fulfillment edit reconciles the order's bookings against the fulfillment AS IT WILL BE STORED, in the same transaction: " +
      "the row's count is the booking's physical `quantity` and the order's stays `quantity_ordered`; a booking's window is its " +
      "EFFECTIVE pair's; a substitution moves no custody between bookings (X's prepped units on the substituted row are released in place, journaled; Y reserves fresh); a booking with custody " +
      "history is kept rather than deleted. The order document is not written: its status follows from the bookings through finalize.",
    enforced_by: [PICKER_WRITE_CASCADES, DESTINATION_EDIT_CONVERGES_BOOKINGS, EXCHANGE_LEG_BOOKS],
    transaction: "update-fulfillment-items",
    fields: [
      { source: ["items", "quantity"], target: ["quantity"] },
      {
        source: ["items"],
        target: ["quantity_ordered"],
        transform: "the order line's quantity; 0 on a kept row; `quantity_ordered ?? quantity` on a row the order lacks",
      },
      { source: ["destinations", "dates"], target: ["dates"], transform: "buildBookingDates(the effective pair's dates, type)" },
    ],
  },
];

const updateFulfillmentItemsCardRules: CollectionRule[] = [
  {
    id: "update-fulfillment-items:fulfillment-to-cards",
    source: "fulfillments",
    target: "cards",
    mode: "co-write",
    invariant:
      "A picker's item edit re-derives the fulfillment's event cards in the same transaction — a leg emptied of deliverable lines loses its card",
    enforced_by: [FULFILLMENT_EDIT_REACHES_CARDS],
    transaction: "update-fulfillment-items",
    fields: FULFILLMENT_TO_CARDS_FIELDS,
  },
];

// ── reset-fulfillment ────────────────────────────────────────────────

/**
 * Reset discards picker work and re-projects. The anchored step drives it
 * through the route and asserts the picker's substitution and quantity
 * override are gone and the order's own quantity is back.
 */
const RESET_REBUILDS: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/fulfillment/fulfillmentEdits.test.ts::POST /reset clears picker work and re-projects",
  clause:
    "the rebuild half — after a picker substitution and a quantity override, the reset leaves no `substituted_for` line and restores the order's quantity, with `version` strictly greater than before. It does not assert the other six replaced fields.",
  gates: true,
};

const resetFulfillmentRules: CollectionRule[] = [
  {
    id: "reset-fulfillment:rebuild-from-order",
    // 🔴 The SOURCE is `orders`, not `fulfillments`. Reset reads the order and
    // rebuilds the whole document from it (`buildFulfillment(order)`); the
    // existing fulfillment is read only to carry `created_at` forward and to
    // check the caller's `version`. Declaring `fulfillments` here — which is
    // what borrowing `update-fulfillment-items:items-self` did — describes a
    // co-write of a document against itself, and the four fields that rule
    // lists are the ones a PICKER edit touches.
    source: "orders",
    target: "fulfillments",
    // ⚠️ `embed`, NOT `co-write`, and the difference is the one the borrowed
    // rule got wrong. `co-write` means source and target are written in the
    // same transaction; reset only READS the order. The fulfillment takes a
    // snapshot of it and owns that snapshot until the next projection — which
    // is `embed`. Its sibling `create-order:order-to-fulfillment` is correctly
    // `co-write` because the order write is what triggers it.
    mode: "embed",
    invariant:
      "Reset rebuilds the fulfillment wholesale from its order, discarding every " +
      "picker-authored value. `created_at` is carried forward from the stored " +
      "fulfillment and `version` is bumped off it so a concurrent picker session " +
      "409s; everything else is re-derived through the same `buildFulfillment` " +
      "projection the order path uses. No cascade to bookings, `stock`, or " +
      "inventory-ledgers.",
    enforced_by: [RESET_REBUILDS],
    transaction: "reset-fulfillment",
    // ⚠️ More mappings than the borrowed rule's four. The list is
    // `buildFulfillment`'s projected literal plus the version bump — which is
    // why `query_by_*` are direct copies off the ORDER here rather than the
    // "recomputed from merged items" the picker-edit rule declares: only the
    // PUT path recomputes them.
    fields: [
      { source: ["uid"], target: ["uid"] },
      { source: ["number"], target: ["number"] },
      { source: ["status"], target: ["status"] },
      { source: ["counterparty", "uid"], target: ["counterparty", "uid"] },
      { source: ["counterparty", "path"], target: ["counterparty", "path"] },
      {
        source: ["destinations"],
        target: ["destinations"],
        transform: "full DocDestination with per-destination dates + contacts retained",
      },
      {
        source: ["items"],
        target: ["items"],
        transform:
          "strips price, inclusion_type, zero_priced, crms_id; drops transaction_fee items entirely; every picker quantity override and substitution is discarded",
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
      {
        source: [],
        target: ["version"],
        transform: "incremented off the STORED fulfillment, not the order",
      },
    ],
  },
];

const resetFulfillmentTransaction: TransactionDefinition = {
  id: "reset-fulfillment",
  description:
    "Discard every picker-authored value on a fulfillment and rebuild the document " +
    "from its order. Optimistic concurrency via version; writes the fulfillment " +
    "and its cards, and no booking.",
  steps: [
    "reset-fulfillment:rebuild-from-order",
    "reset-fulfillment:fulfillment-to-cards",
    // A card the edit makes newly derivable mints its thread in the same
    // transaction, exactly as the order writers do.
    "cowrite-thread:cards-to-thread",
    "cowrite-thread:thread-to-cards",
    // ⚠️ Conditional: only when some file's customer scope came out different.
    // Declared once in `./files.ts`.
    "files:root-to-scope",
  ],
};

// ── update-fulfillment-destinations ──────────────────────────────────

/**
 * The positive half — a pair field the operator states is stored, and the two
 * `query_by_*` arrays are re-derived from what was stored rather than copied.
 */
const PAIR_EDIT_STORES_AND_DERIVES: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/fulfillment/fulfillmentDestinations.test.ts::PUT /destinations stores the window and re-derives query_by_dates",
  clause:
    "the `destinations + version + query_by_dates` half — the anchored step moves a collection window, asserts the stored pair carries it with its `_fs` mirror and recomputed day counts, and asserts `query_by_dates` describes the STORED pair rather than the order's. `query_by_contacts` is asserted only when an endpoint moves, in a sibling step.",
  gates: true,
};

const updateFulfillmentDestinationsRules: CollectionRule[] = [
  {
    id: "update-fulfillment-destinations:pairs-self",
    source: "fulfillments",
    target: "fulfillments",
    mode: "co-write",
    invariant:
      "An operator's pair edit writes destinations + version + query_by_dates + " +
      "query_by_contacts + query_by_destinations on the same doc atomically. The editable fields are DERIVED " +
      "from the order → fulfillment shared-field classification — `propagated` and " +
      "`atom` are writable, `derived` (`dates.*_fs`, `days_active`) is " +
      "recomputed and never read from the request — so there is no list to drift. " +
      "Row MEMBERSHIP is not editable: a pair can be corrected, never added or removed.",
    enforced_by: [PAIR_EDIT_STORES_AND_DERIVES],
    transaction: "update-fulfillment-destinations",
    fields: [
      { source: ["destinations"], target: ["destinations"] },
      { source: ["version"], target: ["version"], transform: "incremented" },
      {
        source: [],
        target: ["query_by_dates"],
        transform: "recomputed from the merged destinations",
      },
      {
        source: [],
        target: ["query_by_contacts"],
        transform: "recomputed from the merged destinations",
      },
      {
        source: ["destinations"],
        target: ["query_by_destinations"],
        transform: "recomputed from the merged destinations",
      },
    ],
  },
];

const resetFulfillmentCardRules: CollectionRule[] = [
  {
    id: "reset-fulfillment:fulfillment-to-cards",
    source: "fulfillments",
    target: "cards",
    mode: "co-write",
    invariant:
      "A reset re-projects the fulfillment from its order, and its event cards follow the re-projection in the same transaction",
    enforced_by: [FULFILLMENT_EDIT_REACHES_CARDS],
    transaction: "reset-fulfillment",
    fields: FULFILLMENT_TO_CARDS_FIELDS,
  },
];

const updateFulfillmentDestinationsCardRules: CollectionRule[] = [
  {
    id: "update-fulfillment-destinations:fulfillment-to-cards",
    source: "fulfillments",
    target: "cards",
    mode: "co-write",
    invariant:
      "An operator's pair edit — a window, an endpoint, a collect flag — reaches that pair's event cards in the same transaction, not through the order echo (api-cloudrun#1097)",
    enforced_by: [FULFILLMENT_EDIT_REACHES_CARDS],
    transaction: "update-fulfillment-destinations",
    fields: FULFILLMENT_TO_CARDS_FIELDS,
  },
];

const updateFulfillmentDestinationsTransaction: TransactionDefinition = {
  id: "update-fulfillment-destinations",
  description:
    "An operator's edit to a fulfillment's destination pair fields — the window it " +
    "was actually picked for, and where it actually went. Optimistic concurrency via " +
    "version. Writes the fulfillment, its event cards, and the order's bookings: a booking's " +
    "window is built from the fulfillment's EFFECTIVE pair (api-cloudrun#989 item 4) by " +
    "`buildBookingDates`, which `reconcileOrderBookings` calls, so the reconcile runs in this " +
    "transaction (api-cloudrun#1605; until then a post-commit organization-echo `updateOrder` did " +
    "it, best-effort). Rebuilds `stock/{P}` via {@link STOCK_STEPS} — fires on: a pair edit that " +
    "moves a booking.\n\n" +
    "⚠️ Availability is ADVISORY here, by owner ruling: an edited window that oversells " +
    "is recorded by the rebuild's `stock_oversold` warning, not refused. Every operator " +
    "claim path in `api-cloudrun/src/lib/stockGate.ts` is advisory and only `public-booking` is hard; " +
    "a picker must be able to record where the gear physically is.",
  steps: [
    "update-fulfillment-destinations:pairs-self",
    "update-fulfillment-destinations:fulfillment-to-cards",
    "update-fulfillment-items:fulfillment-to-bookings",
    "custody-transfer:bookings-to-transactions",
    "units:transactions-to-roster",
    ...STOCK_STEPS,
    // A card the edit makes newly derivable mints its thread in the same
    // transaction, exactly as the order writers do.
    "cowrite-thread:cards-to-thread",
    "cowrite-thread:thread-to-cards",
    // ⚠️ Conditional: only when some file's customer scope came out different.
    // Declared once in `./files.ts`.
    "files:root-to-scope",
  ],
};

// ── create-fulfillment-exchange ──────────────────────────────────────

/**
 * The positive half — one call stages the leg, its divider and its rows, and a
 * second call against the same version is refused.
 *
 * 🔴 **Half an exchange is worse than no exchange**, which is why this is one route
 * rather than a `PUT /destinations` for the pair and a `PUT /items` for the
 * row: a pair with no row under it derives a trip card with nothing on it, and
 * a row under a pair that does not exist addresses nothing.
 */
const EXCHANGE_LEG_IS_ATOMIC: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/fulfillment/fulfillmentExchanges.test.ts::POST /exchanges stages the leg, its divider and its replacement row",
  clause:
    "the `destinations + items + version` half — the anchored step posts one exchange leg and asserts the stored fulfillment carries the pair (with its `exchange` block and the parent's endpoints), the destination divider keyed on the pair uid, and the replacement row under it carrying `exchanged_for`. The sibling step asserts a stale `version` is a 409.",
  gates: true,
};

const createFulfillmentExchangeRules: CollectionRule[] = [
  {
    id: "create-fulfillment-exchange:leg-self",
    source: "fulfillments",
    target: "fulfillments",
    mode: "co-write",
    invariant:
      "A warehouse-staged mid-rental exchange is ONE write: the exchange pair, its " +
      "destination divider and its exchange lines land together, with `version` " +
      "bumped and the `query_by_*` arrays re-derived from what is about to be " +
      "stored. 🔴 This is the ONE writer that adds a destination pair a fulfillment's " +
      "order does not have — `update-fulfillment-destinations` explicitly refuses " +
      "membership changes — and it is admissible only because an exchange leg is a " +
      "fact about what the warehouse DID, which the order never asked for. ⚠️ An exchange " +
      "may ALSO be authored on the order (sales staging it, api-cloudrun#1114); that one " +
      "reaches the fulfillment through `update-order`'s projection like any other leg, " +
      "and never through this route.",
    enforced_by: [EXCHANGE_LEG_IS_ATOMIC],
    transaction: "create-fulfillment-exchange",
    fields: [
      { source: ["destinations"], target: ["destinations"], transform: "the exchange pair appended" },
      { source: ["items"], target: ["items"], transform: "the leg's divider and exchange lines appended" },
      { source: ["version"], target: ["version"], transform: "incremented" },
      {
        source: [],
        target: ["query_by_dates"],
        transform: "recomputed from the merged destinations",
      },
      {
        source: [],
        target: ["query_by_contacts"],
        transform: "recomputed from the merged destinations",
      },
      {
        source: ["destinations"],
        target: ["query_by_destinations"],
        transform: "recomputed from the merged destinations",
      },
    ],
  },
];

const createFulfillmentExchangeCardRules: CollectionRule[] = [
  {
    id: "create-fulfillment-exchange:fulfillment-to-cards",
    source: "fulfillments",
    target: "cards",
    mode: "co-write",
    invariant:
      "The exchange's trip card is derived in the same transaction that stages the leg. " +
      "⚠️ A `:start` card ONLY — an exchange leg's units come back on the parent's " +
      "return trip, so `eventCardSlots` mints no `:end` for it and the parent's " +
      "`:end` rolls the leg's bookings in.",
    enforced_by: [EXCHANGE_LEG_IS_ATOMIC],
    transaction: "create-fulfillment-exchange",
    fields: FULFILLMENT_TO_CARDS_FIELDS,
  },
];

const createFulfillmentExchangeTransaction: TransactionDefinition = {
  id: "create-fulfillment-exchange",
  description:
    "Stage a mid-rental EXCHANGE on a fulfillment: a destination pair carrying " +
    "`exchange: { uid_pair, disposition }`, its divider, and the exchange line(s) " +
    "under it naming — through `exchanged_for` — the rows they go out against, each entry " +
    "with its `reason`. Chaining is FLAT: the pair always names the original leg, and " +
    "a later exchange may name a row on an earlier exchange leg of it (api-cloudrun#1116). " +
    "Optimistic concurrency via `version`; writes the fulfillment doc and its cards.\n\n" +
    "The exchange line's booking is reconciled in this transaction from the fulfillment as " +
    "it will be stored (api-cloudrun#1605; until then a post-commit organization-echo " +
    "`updateOrder` did it, best-effort), and `stock/{P}` is rebuilt via {@link STOCK_STEPS} — " +
    "fires on: an exchange that books a line.\n\n" +
    "⚠️ The unit taken back, X, is NOT touched here. For `disposition: \"same_trip\"` it " +
    "moves when the exchange's own trip is checked out (the rider in " +
    "`api-cloudrun/src/lib/exchangeCustody.ts`): `held → damaged`, `held → cleaning` or " +
    "`held → maintenance`, the entry's reason being its own breakdown key. For " +
    "`send_now` the operator records it at check-in, because the unit is still on set.\n\n" +
    "A row the exchange moves within its booking grain re-attributes its custody with a " +
    "row-move pair (ruling 65a, D7) — fires on: a row holding custody changing path within its grain.",
  steps: [
    "create-fulfillment-exchange:leg-self",
    "create-fulfillment-exchange:fulfillment-to-cards",
    "update-fulfillment-items:fulfillment-to-bookings",
    "custody-transfer:bookings-to-transactions",
    "units:transactions-to-roster",
    ...STOCK_STEPS,
    "update-order:order-to-row-moves",
    "update-order:row-moves-to-out-of-service",
    "update-order:row-moves-to-bookings",
    // A newly derivable trip card mints its thread in the same transaction.
    "cowrite-thread:cards-to-thread",
    "cowrite-thread:thread-to-cards",
    // ⚠️ Conditional: only when some file's customer scope came out different.
    // Declared once in `./files.ts`.
    "files:root-to-scope",
  ],
};

// ── reconcile-fulfillment-cards ──────────────────────────────────────

/**
 * The standalone form of the card half every fulfillment writer runs — for a
 * fulfillment whose cards were stranded by a write that did not reach them.
 */
const RECONCILE_REACHES_CARDS: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/fulfillment/reconcileFulfillmentCards.test.ts::a fulfillment with no cards gets them, and a second run writes nothing",
  clause:
    "a fulfillment whose cards were deleted out of band gets its `:start`/`:end` cards back from one call, and an immediate second call stages no card write.",
  gates: true,
};

const reconcileFulfillmentCardsRules: CollectionRule[] = [
  {
    id: "reconcile-fulfillment-cards:fulfillment-to-cards",
    source: "fulfillments",
    target: "cards",
    mode: "co-write",
    invariant:
      "A fulfillment's event cards can be re-derived from the fulfillment as stored, on demand, with no write to the fulfillment itself (api-cloudrun#1105 #2, #4)",
    enforced_by: [RECONCILE_REACHES_CARDS],
    transaction: "reconcile-fulfillment-cards",
    fields: FULFILLMENT_TO_CARDS_FIELDS,
  },
];

const reconcileFulfillmentCardsTransaction: TransactionDefinition = {
  id: "reconcile-fulfillment-cards",
  description:
    "Re-derive one fulfillment's event cards from the fulfillment as stored, and " +
    "write only the cards (and any thread a newly derivable card mints). The " +
    "fulfillment is read, never written. Called by the repair scripts that write " +
    "fulfillments outside the five card-staging writers, and by api-cloudrun's " +
    "card repair script for a fulfillment whose cards were stranded.",
  steps: [
    "reconcile-fulfillment-cards:fulfillment-to-cards",
    "cowrite-thread:cards-to-thread",
    "cowrite-thread:thread-to-cards",
  ],
};

// ── reconcile-order-from-invoices ────────────────────────────────────

const INVOICE_ONLY_PROJECTS: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/invoices/invoiceOnlyFulfillment.test.ts::the line is projected onto the fulfillment and books at the invoiced quantity",
  clause:
    "the projection half — an invoice-only line becomes a fulfillment row stating the invoiced number as both `quantity` and `quantity_ordered`. The removal half is the step `a line that leaves the invoice loses its row and its booking`.",
  gates: true,
};

const INVOICE_ONLY_KEEPS_PICKER: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/invoices/invoiceOnlyFulfillment.test.ts::a picker-lowered row keeps its number across an invoice edit; the booking follows the picker",
  clause:
    "the three-way rule — a picker-lowered row keeps its `quantity` across an invoice edit that moves `quantity_ordered`, and the booking carries the picker's number as the physical one.",
  gates: true,
};

const reconcileOrderFromInvoicesRules: CollectionRule[] = [
  {
    id: "reconcile-order-from-invoices:invoices-to-fulfillments",
    source: "invoices",
    target: "fulfillments",
    mode: "derive",
    invariant:
      "A stock line an invoice bills at a path its order lacks is projected onto the " +
      "order's fulfillment as a row at its order-relative path, so the warehouse can pick " +
      "it. Applied with the same three-way rule as an order row (a picker-lowered row " +
      "survives an invoice edit); a raised quantity on an order-sourced line is NOT " +
      "projected and stays a surfaced `quantity` diff. Reads non-void, aligned invoices.",
    enforced_by: [INVOICE_ONLY_PROJECTS, INVOICE_ONLY_KEEPS_PICKER],
    transaction: "reconcile-order-from-invoices",
    trigger: "an invoice that changes items or voids, enqueued post-commit per billed order",
    fields: [
      {
        source: ["items"],
        target: ["items"],
        transform:
          "billedByPath(\"receivable\", order, invoices, creditNotes).document_only — lines at paths the order lacks, quantity summed across invoices, at their order-relative path",
      },
    ],
  },
  {
    id: "reconcile-order-from-invoices:fulfillments-to-bookings",
    source: "fulfillments",
    target: "bookings",
    mode: "derive",
    invariant:
      "Bookings follow the fulfillment, including rows only the fulfillment carries " +
      "(a picker addition or an invoice-only row), at the row's ordered quantity with " +
      "the picker's number as the physical one. A kept row (`quantity_ordered: 0`) books " +
      "at its own quantity, with the booking's `quantity_ordered` staying 0: units not yet " +
      "out stay reserved until the fulfillment changes (ruling 323).",
    enforced_by: [INVOICE_ONLY_PROJECTS, INVOICE_ONLY_KEEPS_PICKER],
    transaction: "reconcile-order-from-invoices",
    fields: [
      {
        source: ["items"],
        target: ["quantity_ordered"],
        transform: "fulfillmentOnlyBookingRows — `quantity_ordered ?? quantity` of each row the order lacks; 0 on a kept row",
      },
      { source: ["items", "quantity"], target: ["quantity"] },
    ],
  },
];

const reconcileOrderFromInvoicesTransaction: TransactionDefinition = {
  id: "reconcile-order-from-invoices",
  description:
    "Project an order's invoice-only stock lines onto its fulfillment, reconcile the " +
    "bookings against the fulfillment's rows, and rebuild `stock/{P}`. Bumps no " +
    "`order.version`, reprices nothing and propagates to no invoice, so it causes no " +
    "loop and no Xero fan-out. Rebuilds `stock/{P}` via {@link STOCK_STEPS} — fires on: " +
    "a reconcile that changes a booking.",
  steps: [
    "reconcile-order-from-invoices:invoices-to-fulfillments",
    "reconcile-order-from-invoices:fulfillments-to-bookings",
    // A stored substitution's prepped units move as a journaled transfer.
    "custody-transfer:bookings-to-transactions",
    ...STOCK_STEPS,
  ],
};

// ── Module ──────────────────────────────────────────────────────────
/** Everything `propagation/fulfillments.ts` contributes to the propagation catalog. */
export const fulfillments: PropagationModule = {
  rules: [
    ...updateFulfillmentItemsRules,
    ...updateFulfillmentItemsCardRules,
    ...fulfillmentEditBookingRules,
    ...updateFulfillmentDestinationsRules,
    ...updateFulfillmentDestinationsCardRules,
    ...createFulfillmentExchangeRules,
    ...createFulfillmentExchangeCardRules,
    ...resetFulfillmentRules,
    ...resetFulfillmentCardRules,
    ...reconcileFulfillmentCardsRules,
    ...reconcileOrderFromInvoicesRules,
  ],
  transactions: [
    updateFulfillmentItemsTransaction,
    updateFulfillmentDestinationsTransaction,
    createFulfillmentExchangeTransaction,
    resetFulfillmentTransaction,
    reconcileFulfillmentCardsTransaction,
    reconcileOrderFromInvoicesTransaction,
  ],
};
