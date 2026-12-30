/**
 * The catalog's two id namespaces, as string-literal unions.
 *
 * These exist so that a rule id or a transaction id written anywhere — in a
 * `steps[]` array here, in a `rules_fired[]` array in api-cloudrun, in a call to
 * `logPropagation` — is checked by the compiler instead of by a regex.
 *
 * ## Why this is a hand-written union and not derived from the catalog
 *
 * It cannot be derived, and that is a property of the publish boundary rather
 * than a missed trick. JSR's `no-slow-types` requires every public export to
 * carry an explicit annotation, so `propagation/mod.ts` must declare
 * `export const rules: CollectionRule[]` — which erases every literal id at the
 * module boundary. The published declaration confirms it:
 * `_dist/src/schemas/propagation/mod.d.ts` emits exactly that line, and no
 * per-module `.d.ts` is emitted at all. Anything inferred from the arrays is
 * therefore `string` by the time a consumer sees it, whatever is done upstream.
 *
 * ## Why not an `as const` array with the union derived from it
 *
 * Because the array would then have to be exported to be usable in a public
 * type, and JSR's *syntactic* declaration emitter mis-emits `as const` arrays —
 * core#43 published `declare const ITEM_TYPES: readonly ["order"]` for a
 * nine-member array, and core#44 is still open on a second live instance. See
 * `propagation/types.ts`'s `EnforcementRef` docstring for the full account. A union type is
 * emitted verbatim and has no such failure mode.
 *
 * ## What keeps it honest
 *
 * ⚠️ **A declaration needs a population assertion beside it.** This file is a
 * list, and a list drifts — so `tests/propagation.test.ts` reads this file's own
 * source, extracts the quoted literals of each union, and asserts **set
 * equality** against the folded catalog. It fails in BOTH directions: a rule
 * declared with an id missing from here, and an id here that no rule declares.
 * The compile-time half (`CollectionRule.id: RuleId`) only covers the first.
 *
 * The comment headers name the file that OWNS each id — a rule id belongs to the
 * file that declares it, and the same prefix legitimately appears under two
 * files (`update-order:*` is declared in both `propagation/orders.ts` and
 * `propagation/invoices.ts`, `cowrite-thread:*` in both
 * `propagation/threads.ts` and `propagation/cards.ts`).
 */

/**
 * Every `TransactionDefinition.id` in the catalog.
 *
 * ⚠️ Disjoint from {@link RuleId} — verified, and asserted in
 * `tests/propagation.test.ts`. The two namespaces are told apart by their type
 * now, not by the shape of the call that consumes them.
 */
export type TransactionId =
  // orders.ts
  | "create-order"
  | "update-order"
  | "update-booking"
  | "bulk-checkout-order"
  | "bulk-return-order"
  | "bulk-fulfillment-bookings"
  | "cross-order-bookings"
  | "finalize-order"
  | "extend-rental"
  | "undo-extend-rental"
  | "reopen-order"
  // out-of-service.ts
  | "create-out-of-service-record"
  | "update-out-of-service-record"
  | "reclassify-out-of-service-record"
  // transactions.ts
  | "create-transaction"
  | "reverse-transaction"
  | "reclass-stock"
  | "reverse-stock-reclass"
  // purchases.ts
  | "create-purchase"
  | "update-purchase"
  | "extend-subrent"
  | "undo-extend-subrent"
  | "update-inbound-booking"
  | "create-receipt-exchange"
  | "update-receipt-items"
  | "update-receipt-destinations"
  | "reset-receipt"
  | "cross-receipt-bookings"
  | "reconcile-purchase-from-bills"
  | "finalize-purchase"
  | "create-purchase-bill"
  | "update-purchase-bill"
  | "resync-purchase-bill"
  | "create-purchase-credit"
  | "void-purchase-credit"
  // store-transfers.ts
  | "create-store-transfer"
  // units.ts
  | "create-units"
  | "update-unit"
  // products.ts
  | "create-product"
  | "update-product"
  // organizations.ts
  | "create-department-type"
  | "update-department-type"
  // name-synonyms.ts
  | "create-name-synonym"
  | "update-name-synonym"
  | "delete-name-synonym"
  // suppliers.ts
  | "create-supplier"
  | "update-supplier"
  // destinations.ts — the two routes an operator writes a destination with: its
  // place in the tree, and a merge. Every other write is a side effect of an order.
  | "reparent-destination"
  | "merge-destination"
  | "create-organization"
  | "update-organization"
  // 🔴 **A re-parent gets its OWN id, never a borrowed `update-organization`.**
  // It fires a different rule set — the subtree rewrite plus every name and
  // snapshot rule, once per descendant — so `rules_expected` genuinely differs.
  // Six writers borrowed `update-invoice`, which declares exactly one step, and
  // a borrowed transaction id turns the drift warning off SILENTLY.
  | "reparent-organization"
  // The Eventarc `activity_at` stamper (api-cloudrun#979) — its OWN id, never a
  // borrowed `update-organization`: a stamp must not read as a rename.
  | "organization-activity-stamp"
  // A re-parent that COLLIDES merges the moved node into the one already there
  // (api-cloudrun#1153) — its own id: it repoints every reference to the loser
  // and deletes it, which no other organization transaction does.
  | "merge-organization"
  // contacts.ts
  | "create-contact"
  | "update-contact"
  | "merge-contact"
  // users.ts
  | "create-user"
  | "update-user"
  | "delete-user"
  | "complete-registration"
  | "claim-contact"
  // access.ts — the role writers the feed records under their own ids. Each is a
  // compare-and-set or guarded write rather than a Firestore transaction, on purpose.
  | "update-role"
  | "rename-role"
  | "delete-role"
  | "assign-user-roles"
  // invoices.ts
  | "create-invoice"
  | "update-invoice"
  // settlements.ts
  | "create-settlement"
  | "reverse-settlement"
  | "close-invoice"
  | "sync-xero-settlement"
  | "void-invoice"
  | "void-invoice-from-xero"
  | "void-invoice-from-cancel"
  | "void-invoice-from-edit"
  // credit-notes.ts
  | "create-credit-note"
  | "allocate-credit-note"
  | "void-credit-note"
  | "void-credit-note-from-xero"
  | "record-credit-note-refund"
  | "sync-xero-credit-note-refunds"
  | "reverse-credit-note-refund"
  // fulfillments.ts
  | "update-fulfillment-items"
  | "update-fulfillment-destinations"
  | "create-fulfillment-exchange"
  | "reset-fulfillment"
  | "reconcile-fulfillment-cards"
  | "reconcile-order-from-invoices"
  // taxes.ts
  | "create-tax-code"
  | "update-tax-code"
  | "create-tax-rate"
  | "update-tax-rate"
  | "create-tax-class"
  | "update-tax-class"
  // price-formulas.ts
  | "create-price-formula"
  | "update-price-formula"
  // chart-of-accounts.ts
  | "update-chart-of-accounts"
  // reference-data.ts
  | "create-holiday-definition"
  | "update-holiday-definition"
  | "delete-holiday-definition"
  // locations.ts
  | "create-location"
  | "update-location"
  | "set-location-product-default"
  // threads.ts
  | "create-role"
  | "create-comment"
  | "delete-comment"
  // cards.ts
  | "create-card"
  | "delete-card"
  // templates.ts
  | "create-template"
  | "manage-draft"
  | "publish-template"
  // recurrences.ts
  | "create-recurrence"
  | "materialize-horizon"
  | "update-recurrence"
  | "delete-recurrence"
  | "update-card-scope-following"
  | "update-card-scope-all"
  | "delete-card-scope-this"
  | "delete-card-scope-following"
  | "delete-card-scope-all"
  // files.ts
  | "create-file"
  | "share-file"
  | "unshare-file"
  | "move-file"
  | "delete-file"
  | "restore-file"
  | "request-file-purge"
  | "purge-file";

/**
 * Every `CollectionRule.id` in the catalog.
 *
 * A rule id is NOT always prefixed with the transaction that fires it — many rules
 * are standalone single-rule cascades with no transaction at all
 * (`update-tax-class:*`, `holiday-*`, `generate-*-pdf:*`), and several prefixes are
 * deliberately shorter than the transaction name (`create-org:*` under
 * `create-organization`). Read the prefix as a namespace, never as a join key.
 */
export type RuleId =
  // orders.ts
  | "initiator:contact-to-orders"
  | "create-order:org-to-order"
  | "create-order:products-to-order-items"
  | "create-order:order-self-derive"
  | "create-order:order-to-bookings"
  | "create-order:ledger-to-bookings"
  | "create-order:fulfillment-to-cards"
  | "create-order:order-to-fulfillment"
  | "update-order:org-to-order"
  | "update-order:order-self-derive"
  | "update-order:order-to-bookings"
  | "update-order:grain-carry-to-bookings"
  | "update-order:bookings-to-order"
  | "custody-transfer:bookings-to-transactions"
  | "update-order:grain-carry-to-transactions"
  | "update-order:order-to-row-moves"
  | "update-order:row-moves-to-out-of-service"
  | "update-order:row-moves-to-bookings"
  | "custody-transfer:bookings-to-out-of-service"
  | "update-order:ledger-to-bookings"
  | "update-order:fulfillment-to-cards"
  | "update-order:order-to-fulfillment"
  | "finalize-order:order-to-bookings"
  | "update-booking:booking-to-self"
  | "update-booking:booking-to-out-of-service"
  | "update-booking:booking-to-transactions"
  | "update-booking:transactions-to-ledger"
  | "update-booking:transactions-to-locations"
  | "update-booking:booking-to-order"
  | "update-booking:booking-to-cards"
  | "extend-rental:rebook-to-bookings"
  | "extend-rental:bookings-to-transactions"
  | "undo-extend-rental:rebook-to-bookings"
  | "undo-extend-rental:bookings-to-transactions"
  // purchases.ts
  | "initiator:contact-to-purchases"
  | "extend-subrent:rebook-to-inbound-bookings"
  | "extend-subrent:inbound-bookings-to-transactions"
  | "undo-extend-subrent:rebook-to-inbound-bookings"
  | "undo-extend-subrent:inbound-bookings-to-transactions"
  | "update-purchase:purchase-to-bills"
  | "update-purchase:status-to-bills"
  | "update-purchase:purchase-to-row-moves"
  | "update-purchase:row-moves-to-out-of-service"
  | "update-purchase:row-moves-to-bookings"
  | "create-purchase-bill:bill-to-purchase"
  | "create-purchase-bill:bill-to-settlements"
  | "update-purchase-bill:status-to-purchases"
  | "update-purchase-bill:rows-to-purchase-credits"
  | "update-purchase:bill-rows-to-purchase-credits"
  | "resync-purchase-bill:rows-to-purchase-credits"
  | "update-purchase-credit:status-to-purchases"
  | "purchase-card:purchases-to-card"
  | "purchase-custody:purchase-to-receipt"
  | "purchase-custody:receipt-to-inbound-bookings"
  | "purchase-custody:inbound-bookings-to-purchase"
  | "update-inbound-booking:booking-to-transactions"
  | "update-inbound-booking:booking-to-out-of-service"
  | "create-receipt-exchange:leg-self"
  | "update-out-of-service-record:record-to-inbound-booking"
  // hire-custody.ts
  | "buy-return:purchases-to-postings"
  | "update-receipt-items:items-self"
  | "update-receipt-destinations:pairs-self"
  | "reset-receipt:rebuild-from-purchase"
  | "reconcile-purchase-from-bills:bills-to-receipts"
  | "put-away-rider:bookings-to-bookings"
  | "put-away-rider:bookings-to-transactions"
  // decrease-unprep.ts
  | "decrease-unprep:bookings-to-bookings"
  | "decrease-unprep:bookings-to-transactions"
  | "hire-custody:bookings-to-bookings"
  | "hire-custody:bookings-to-transactions"
  | "hire-custody:bookings-to-out-of-service"
  | "hire-custody:record-to-bookings"
  | "hire-custody:owner-to-bookings"
  // out-of-service.ts
  | "create-out-of-service-record:sources-to-record"
  | "create-out-of-service-record:products-to-record"
  | "create-out-of-service-record:record-to-transactions"
  | "create-out-of-service-record:transactions-to-ledger"
  | "update-out-of-service-record:record-to-transactions"
  | "update-out-of-service-record:record-to-record"
  | "update-out-of-service-record:transactions-to-ledger"
  | "reclassify-out-of-service-record:record-to-booking"
  | "reclassify-out-of-service-record:record-to-record"
  // transactions.ts
  | "create-transaction:transaction-to-ledger"
  | "create-transaction:transaction-to-locations"
  | "reverse-transaction:transaction-to-ledger"
  | "reverse-transaction:transaction-to-locations"
  | "reclass-stock:transaction-to-ledger"
  | "reclass-stock:transaction-to-locations"
  | "reverse-stock-reclass:transaction-to-ledger"
  | "reverse-stock-reclass:transaction-to-locations"
  // store-transfers.ts
  | "create-store-transfer:transaction-to-ledger"
  | "create-store-transfer:transaction-to-locations"
  | "create-store-transfer:transaction-to-out-of-service"
  | "create-store-transfer:transaction-to-bookings"
  // products.ts
  | "create-product:product-to-tags"
  | "create-product:product-to-tracking-categories"
  | "create-product:product-to-components"
  | "create-product:product-to-ledger"
  | "create-product:product-to-webshop"
  | "update-product:catalog-to-components"
  | "update-product:components-to-components"
  | "update-product:component-entry-to-parents"
  | "update-product:name-to-locations"
  | "update-product:name-to-tags"
  | "update-product:name-to-tracking-categories"
  | "update-product:name-to-out-of-service"
  | "update-product:to-webshop"
  | "update-product:to-linked-twin"
  | "update-product:linked-twin-to-webshop"
  | "update-product:linked-twin-to-tracking-categories"
  | "update-product:tags-to-tags"
  | "update-product:tracking-category-change"
  | "update-product:tracking-category-to-components"
  | "update-product:stock-method-change"
  | "update-product:stock-method-to-count-movement"
  | "update-product:type-change"
  | "update-product:price-to-components"
  | "update-product:price-to-webshop-components"
  | "update-product:product-to-draft-orders"
  // organizations.ts
  | "create-org:org-to-contacts"
  | "create-org:node-to-tree"
  | "create-org:mint-derived-project"
  | "merge-org:loser-to-orders"
  | "merge-org:loser-to-invoices"
  | "merge-org:loser-to-credit-notes"
  | "merge-org:loser-to-settlements"
  | "merge-org:loser-to-bookings"
  | "merge-org:loser-to-fulfillments"
  | "merge-org:loser-to-cards"
  | "merge-org:loser-to-out-of-service"
  | "merge-org:loser-to-contacts"
  | "merge-org:contacts-to-survivor"
  | "merge-org:activity-to-survivor"
  | "merge-org:merged-from-to-survivor"
  | "merge-org:delete-loser"
  | "merge-org:tombstone-loser"
  | "merge-org:merged-to-to-tombstones"
  | "merge-org:tombstone-parent"
  | "merge-org:thread-comments-to-survivor"
  | "update-department-type:name-to-departments"
  | "update-org:name-to-orders"
  | "update-org:billing-to-orders"
  | "update-org:name-to-invoices"
  | "update-org:name-to-bookings"
  | "update-org:name-to-fulfillments"
  | "update-org:name-to-cards"
  | "update-org:billing-to-invoices"
  | "update-org:tax-axes-to-orders"
  | "update-org:contacts-change"
  | "update-org:name-to-descendants"
  | "reparent-destination:tree-to-node"
  | "reparent-destination:place-name-to-units"
  | "merge-destination:record-to-survivor"
  | "merge-destination:units-to-survivor"
  | "merge-destination:removed-to-orders"
  | "merge-destination:removed-to-fulfillments"
  | "merge-destination:removed-to-invoices"
  | "merge-destination:removed-to-credit-notes"
  | "merge-destination:removed-to-purchases"
  | "merge-destination:removed-to-purchase-receipts"
  | "merge-destination:removed-to-purchase-bills"
  | "merge-destination:removed-to-purchase-credits"
  | "merge-destination:removed-to-bookings"
  | "merge-destination:removed-to-out-of-service"
  | "merge-destination:removed-to-stores"
  | "merge-destination:removed-to-cards"
  | "merge-destination:removed-to-recurrences"
  | "merge-destination:order-hash-to-files"
  | "merge-destination:invoice-hash-to-files"
  | "merge-destination:delete-removed"
  | "reparent-org:tree-to-descendants"
  | "reparent-org:activity-to-new-ancestors"
  | "stamp-org-activity:orders-to-organizations"
  | "stamp-org-activity:invoices-to-organizations"
  // contacts.ts
  | "create-contact:contact-to-orgs"
  | "update-contact:name-to-orgs"
  | "update-contact:name-to-orders"
  | "update-contact:phones-to-orders"
  | "update-contact:name-to-fulfillments"
  | "update-contact:phones-to-fulfillments"
  | "update-contact:name-to-invoices"
  | "update-contact:phones-to-invoices"
  | "update-contact:orgs-change"
  | "update-contact:name-to-user"
  | "merge-contact:record-to-survivor"
  | "merge-contact:removed-to-organizations"
  | "merge-contact:removed-to-orders"
  | "merge-contact:removed-to-fulfillments"
  | "merge-contact:removed-to-invoices"
  | "merge-contact:removed-to-credit-notes"
  | "merge-contact:removed-to-purchases"
  | "merge-contact:removed-to-purchase-receipts"
  | "merge-contact:removed-to-purchase-bills"
  | "merge-contact:removed-to-purchase-credits"
  | "merge-contact:removed-to-cards"
  | "merge-contact:removed-to-recurrences"
  | "merge-contact:removed-to-users"
  | "merge-contact:removed-to-invites"
  | "merge-contact:order-hash-to-files"
  | "merge-contact:invoice-hash-to-files"
  | "merge-contact:thread-comments-to-survivor"
  | "merge-contact:delete-removed"
  // users.ts
  | "create-user:store-credentials"
  | "create-user:link-to-contact"
  | "update-user:name-to-contact"
  | "update-user:link-to-contact"
  | "delete-user:unlink-contact"
  | "delete-user:delete-credentials"
  | "delete-user:clear-org-roles"
  | "complete-registration:store-credentials"
  | "complete-registration:link-to-contact"
  | "claim-contact:link-to-contact"
  // access.ts
  | "access:rows-to-users"
  | "rename-role:name-to-users"
  | "rename-role:name-to-organizations"
  | "rename-role:name-to-invites"
  | "rename-role:name-to-sessions"
  | "rename-role:name-to-threads"
  | "rename-role:name-to-comments"
  // invoices.ts
  | "create-invoice:invoice-to-orders"
  | "update-invoice:status-to-orders"
  | "update-invoice:rows-to-credit-notes"
  | "update-order:invoice-rows-to-credit-notes"
  | "update-order:items-to-invoices"
  | "update-order:status-to-invoices"
  // settlements.ts
  | "create-settlement:settlement-to-invoice"
  | "reverse-settlement:reverser-to-invoice"
  | "reverse-settlement:release-to-credit-note"
  | "close-invoice:closure-to-invoice"
  | "sync-xero-settlement:xero-to-settlements"
  | "sync-xero-settlement:settlements-to-invoice"
  | "void-invoice:reap-settlements"
  | "void-invoice:append-void-settlement"
  | "void-invoice-from-xero:reap-settlements"
  | "void-invoice-from-xero:append-void-settlement"
  | "void-invoice-from-cancel:reap-settlements"
  | "void-invoice-from-cancel:append-void-settlement"
  | "void-invoice-from-edit:reap-settlements"
  | "void-invoice-from-edit:append-void-settlement"
  // credit-notes.ts
  | "create-credit-note:number-from-counter"
  | "create-credit-note:posting-account"
  | "update-credit-note:note-to-orders"
  | "allocate-credit-note:note-to-settlements"
  | "allocate-credit-note:settlements-to-invoices"
  | "create-settlement:settlement-to-bill"
  | "reverse-settlement:reverser-to-bill"
  | "reverse-settlement:release-to-purchase-credit"
  | "close-invoice:closure-to-bill"
  | "sync-xero-settlement:xero-to-bill-settlements"
  | "sync-xero-settlement:settlements-to-bill"
  | "sync-xero-settlement:settlements-to-purchase-credit"
  | "sync-xero-settlement:settlements-to-credit-note"
  | "void-invoice:reap-bill-settlements"
  | "void-invoice:append-bill-void-settlement"
  | "void-invoice-from-xero:reap-bill-settlements"
  | "void-invoice-from-xero:append-bill-void-settlement"
  | "void-invoice-from-xero:settlements-to-purchase-credit"
  | "void-invoice-from-cancel:reap-bill-settlements"
  | "void-invoice-from-cancel:append-bill-void-settlement"
  | "void-invoice-from-edit:reap-bill-settlements"
  | "void-invoice-from-edit:append-bill-void-settlement"
  | "allocate-credit-note:purchase-credit-to-settlements"
  | "allocate-credit-note:settlements-to-bill"
  | "allocate-credit-note:settlements-to-purchase-credit"
  | "record-credit-note-refund:purchase-credit-refund-to-settlements"
  | "record-credit-note-refund:settlements-to-purchase-credit"
  | "sync-xero-credit-note-refunds:purchase-credit-xero-to-settlements"
  | "sync-xero-credit-note-refunds:settlements-to-purchase-credit"
  | "reverse-credit-note-refund:purchase-credit-reverser-to-settlements"
  | "reverse-credit-note-refund:settlements-to-purchase-credit"
  | "allocate-credit-note:remaining-credit"
  | "void-credit-note:status"
  | "void-credit-note-from-xero:void-to-settlements"
  | "void-credit-note-from-xero:settlements-to-invoices"
  | "void-credit-note-from-xero:settlements-to-credit-note"
  | "void-credit-note-from-xero:purchase-credit-void-to-settlements"
  | "void-credit-note-from-xero:settlements-to-bill"
  | "void-credit-note-from-xero:settlements-to-purchase-credit"
  | "record-credit-note-refund:refund-to-settlements"
  | "record-credit-note-refund:settlements-to-credit-note"
  | "sync-xero-credit-note-refunds:xero-to-settlements"
  | "sync-xero-credit-note-refunds:settlements-to-credit-note"
  | "reverse-credit-note-refund:reverser-to-settlements"
  | "reverse-credit-note-refund:settlements-to-credit-note"
  // fulfillments.ts
  | "update-fulfillment-items:items-self"
  | "update-fulfillment-items:fulfillment-to-cards"
  | "update-fulfillment-items:fulfillment-to-bookings"
  | "update-fulfillment-destinations:pairs-self"
  | "update-fulfillment-destinations:fulfillment-to-cards"
  | "create-fulfillment-exchange:leg-self"
  | "create-fulfillment-exchange:fulfillment-to-cards"
  | "reset-fulfillment:rebuild-from-order"
  | "reset-fulfillment:fulfillment-to-cards"
  | "reconcile-fulfillment-cards:fulfillment-to-cards"
  | "reconcile-order-from-invoices:invoices-to-fulfillments"
  | "reconcile-order-from-invoices:fulfillments-to-bookings"
  // taxes.ts
  | "create-tax-rate:recompute-live-orders"
  | "create-tax-rate:recompute-live-invoices"
  | "update-tax-class:name-to-products"
  | "update-tax-class:name-to-webshop-products"
  | "update-tax-class:codes-recompute-live-orders"
  | "update-tax-class:codes-recompute-live-invoices"
  | "update-product:tax-class-to-live-orders"
  | "update-product:tax-class-to-components"
  | "update-product:tax-class-to-webshop-components"
  // reference-data.ts
  | "update-tag:name-to-products"
  | "delete-tag:remove-from-products"
  | "update-tracking-category:name-to-products"
  | "update-location-type:capacities-to-locations"
  | "update-location:name-to-inventory-ledgers"
  | "update-location:placement-to-inventory-ledgers"
  | "update-location:name-to-bookings"
  | "update-location:name-to-out-of-service"
  | "update-location:name-to-transactions"
  | "update-location:default-name-to-store"
  | "holiday-definition:materialize-dates"
  | "holiday-dates:rematerialize-snapshot"
  | "holiday-change:recompute-draft-orders"
  | "holiday-change:recompute-draft-invoices"
  | "holiday-change:recompute-draft-purchases"
  | "holiday-change:recompute-draft-bills"
  // stores.ts
  | "create-store:unset-sibling-defaults"
  | "update-store:unset-sibling-defaults"
  | "update-store:deactivate-locations"
  // locations.ts
  | "create-location:default-location-to-store"
  | "update-location:set-default-to-store"
  | "set-location-product-default:clear-sibling-defaults"
  // threads.ts
  | "cowrite-thread:orders-to-thread"
  | "cowrite-thread:thread-to-orders"
  | "cowrite-thread:invoices-to-thread"
  | "cowrite-thread:thread-to-invoices"
  | "cowrite-thread:contacts-to-thread"
  | "cowrite-thread:thread-to-contacts"
  | "cowrite-thread:organizations-to-thread"
  | "cowrite-thread:thread-to-organizations"
  | "cowrite-thread:products-to-thread"
  | "cowrite-thread:thread-to-products"
  | "cowrite-thread:roles-to-thread"
  | "cowrite-thread:thread-to-roles"
  | "cowrite-thread:out-of-service-to-thread"
  | "cowrite-thread:thread-to-out-of-service"
  | "cowrite-thread:credit-notes-to-thread"
  | "cowrite-thread:thread-to-credit-notes"
  | "cowrite-thread:purchases-to-thread"
  | "cowrite-thread:thread-to-purchases"
  | "cowrite-thread:purchase-bills-to-thread"
  | "cowrite-thread:thread-to-purchase-bills"
  | "cowrite-thread:purchase-credits-to-thread"
  | "cowrite-thread:thread-to-purchase-credits"
  | "create-comment:thread-to-comment"
  | "create-comment:comment-to-thread"
  | "delete-comment:comment-to-thread"
  // cards.ts
  | "cowrite-thread:cards-to-thread"
  | "cowrite-thread:thread-to-cards"
  | "delete-card:cascade-thread"
  | "delete-card:cascade-comments"
  // templates.ts
  | "create-template:thread"
  | "create-template:thread-to-family"
  | "manage-draft:family-rollup"
  | "manage-draft:component-family-rollup"
  | "manage-draft:version-to-thread"
  | "manage-draft:thread-to-version"
  | "publish-template:seq"
  | "publish-template:version-flip"
  | "publish-template:family-rollup"
  | "publish-template:component-family-rollup"
  // recurrences.ts
  | "create-recurrence:fan-out-cards"
  | "materialize-horizon:fan-out-cards"
  | "update-recurrence:fan-out-prototype"
  | "update-recurrence:rematerialize-future"
  | "delete-recurrence:fan-out-cards"
  | "update-card-scope-following:cascade-future-siblings"
  | "update-card-scope-all:update-recurrence-prototype"
  | "update-card-scope-all:cascade-siblings"
  | "delete-card-scope-this:append-exception-date"
  | "delete-card-scope-following:cascade-future-siblings"
  | "delete-card-scope-following:truncate-recurrence"
  | "delete-card-scope-all:cascade-siblings"
  | "delete-card-scope-all:delete-recurrence"
  // stock.ts
  | "stock:ledger-to-stock"
  | "stock:bookings-to-stock"
  | "stock:oos-to-stock"
  | "stock:inbound-bookings-to-stock"
  | "stock:seed-ledger-to-stock"
  // units.ts
  | "units:transactions-to-roster"
  | "units:transactions-to-units"
  | "units:product-to-roster"
  | "units:product-to-units"
  | "units:product-to-bookings"
  | "units:product-to-out-of-service"
  | "units:product-to-enroll-movement"
  | "create-units:product-to-units"
  // files.ts
  | "files:root-to-scope"
  | "files:original-to-outputs"
  | "files:root-to-feed-permission"
  | "purge-file:delete-outputs";
