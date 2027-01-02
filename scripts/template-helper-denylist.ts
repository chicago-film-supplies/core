/**
 * Utils exports intentionally **not** surfaced in the template editor's helper
 * panel — structural / index / validation / sync machinery for app + API
 * writers, not for rendering a document.
 *
 * The utils carry no `@internal` JSDoc tag, so this is config rather than a tag
 * scan. `generate-template-helpers.ts` emits every export that is **not** listed
 * here, and `tests/template-helpers.test.ts` fails when a new export is neither
 * emitted nor denylisted — so adding a util forces a deliberate choice
 * (document it, or hide it here with a reason).
 *
 * **This is a UI catalogue, not a security boundary.** The API injects the whole
 * util module at render time; denylisting only keeps a helper out of the panel.
 * What actually stops a template misusing a write-path helper is the golden +
 * preview gate before merge.
 *
 * ## Cross-namespace union
 *
 * `utils/invoices.ts` re-exports 14 functions from `utils/orders.ts`, 6 of which
 * are order write-path machinery listed under `orders` below — they would
 * otherwise leak into `it.invoices`. The generator resolves each symbol's
 * **origin** module (via `deno doc`'s `location.filename`) and applies the
 * origin's denylist on top of the consuming namespace's, so those 6 are
 * suppressed under `it.invoices` too while the 8 genuinely render-useful
 * re-exports (`calculateItemSubtotal`, `isPriceableItem`, …) stay visible.
 * Filtering re-exports out wholesale would have dropped those 8 as well.
 *
 * @module
 */

/**
 * Denylisted exports per utils namespace. A namespace with no entry denylists
 * nothing. Only the injectable namespaces (see `TEMPLATE_COLLECTION_UTILS` and
 * `ALWAYS_ON_UTIL_NAMESPACES` in `src/schemas/template-context.ts`) are actually
 * reachable from a template, but the catalogue is generated for every
 * `./utils/*` entrypoint so a new collection needs no generator change.
 */
export const TEMPLATE_HELPER_DENYLIST: Record<string, string[]> = {
  // A staff screen's label for an actor's uid. The receipt is the only template
  // that prints who did something, and its session carries the name.
  actors: ["actorLabel"],
  // ⭐ **`composeOrgName` was promoted out of this list on 2026-09-01, and the
  // condition that governed it was written down in advance**: it became
  // render-useful the moment `DocumentOrganizationSnapshot` carried `path` AND
  // `organizations` joined an injection list. The first landed in
  // `10.0.0-beta.303`; the second is this change, adding `organizations` to
  // `ALWAYS_ON_UTIL_NAMESPACES` (`src/schemas/template-context.ts`). It is the
  // only way to render a customer name from a frozen chain, which is the
  // prerequisite for api-cloudrun#782.
  //
  // Everything else stays denied, and the namespace being injected is what makes
  // that a real choice rather than a formality — each of these would now work if
  // emitted:
  //
  //   - `buildOrganizationSnapshot` — write-path. It assembles the embedded
  //     `organization` block from a live `Organization` DOCUMENT, a shape no
  //     render context ever holds: a template sees `it.doc.organization`, which
  //     is this function's OUTPUT.
  //   - `computeOrganizationNode` is the ONE AUTHOR of `path` and
  //     `validateOrganizationTree` is its guard — both write-path, and a
  //     template calling either is a category error rather than a mistake.
  //   - `orgRootUid` / `orgParentUid` return document IDs, which a rendered
  //     document never prints.
  //   - `orgLevel` / `isOrgRoot` / `isOrgDepartment` / `orgOwnName` answer
  //     questions about a node's POSITION. A document names its customer; it
  //     does not report where that customer sits in CFS's internal tree. The
  //     two predicates are the one spelling of a depth comparison that was
  //     previously written out by hand in three repos — internal by the same
  //     argument as the function they wrap.
  //   - `assertOrgAncestorsComplete` refuses an ancestors map that cannot
  //     support a resolution. Write-path, and unreachable from a template for
  //     the same reason as the two resolvers below: a render context holds one
  //     frozen snapshot and cannot build the map it would assert over.
  //   - `resolveBillingAddress` walks the tree for the address a document
  //     should FREEZE (api-cloudrun#777: org states, project overrides,
  //     department inherits). Write-path for the same reason as
  //     `buildOrganizationSnapshot`, and doubly unreachable from a template: it
  //     takes an ANCESTORS map, which a render context cannot build because it
  //     holds one frozen snapshot and no way to read Firestore. A template that
  //     wants the billing address reads `it.doc.organization.billing_address` —
  //     already this function's output, resolved at write time.
  //   - `resolveTaxAxes` is its tax twin — the same ancestors map, frozen into
  //     `it.doc.organization.jurisdiction_claim` / `tax_exempt` at write time.
  // The destination tree, denylisted WHOLE — and unlike `organizations`, there
  // is no promotion condition to write down here, because the tree is
  // deliberately never cascaded into a document snapshot. Snapshot on the
  // DOCUMENT, derive on the MASTER (`api-cloudrun/src/services/destinationMerge.ts`): rewriting a
  // frozen address would erase, from completed history, the fact that a
  // delivery went to Stage 25 rather than to the campus gate. So a render
  // context holds `it.doc.destinations[i].delivery.address` — a frozen address
  // with `street2` ALREADY on it — and never a destination document with a
  // `path` to ask questions of.
  //
  //   - `computeDestinationNode` is the ONE AUTHOR of `path`, `query_by_path`
  //     and `street2`, and `applyDestinationStreet2` is how a writer applies it.
  //     A template calling either is a category error rather than a mistake.
  //   - `destinationLevel` / `isDestinationProperty` / `isDestinationUnit` /
  //     `destinationOwnName` answer questions about a node's POSITION in CFS's
  //     internal tree, which a customer-facing document does not report. The
  //     paperwork prints two address lines, unchanged.
  //   - `destinationPropertyUid` / `destinationParentUid` return document ids,
  //     which a rendered document never prints.
  //   - `resolveDestinationJurisdictionSeed` is an AUTHORING-time seed for the
  //     picker (api-cloudrun#591) — it prices nothing, so it renders nothing.
  // `cardPickBucket` is the `cards:pick_bucket` INDEX-TIME producer. It returns
  // a destination uid or a facet sentinel — a roll-up key, never printed text.
  cards: [
    // Which record a card's uploads go to and are listed from: a writer's and
    // a client's question, and no template prints a card's files.
    "cardFilesRecord",
    "cardPickBucket",
    // core#130 row 6: the PATCH gate's field locks and status options, as a
    // client asks them — edit affordances on a card, never printed text.
    "cardNextStatus",
    "cardStatusOptions",
    "isCardFieldLocked",
    "isCardStatusAuto",
    "isEventCard",
    // A subrent's return card: its kind predicate, and the projection rules
    // its purchase writers run — a WRITER decides a card's status and action.
    "computeCardActionFromPurchase",
    "computeCardStatusFromPurchase",
    "isPurchaseCard",
    "purchaseCardDue",
  ],
  // The one author of a booking's collection fields (api-cloudrun#1154) — a
  // WRITER decides them; a template reads `destinations.collection` off the
  // booking or order it renders.
  bookings: [
    "bookingCollectionFor",
    // A hold's end from a leg's dates (shelf-free-count F5): a writer and the
    // shelf tint derive it; a template reads `dates.end` off the booking.
    "bookingEndFor",
    // A kept booking's custody (ruling 234): a writer's reconcile decides it.
    "keptBooking",
    // Throws on a purchase's booking, and a render must never throw.
    "outboundBooking",
  ],
  destinations: [
    "applyDestinationStreet2",
    "computeDestinationNode",
    "destinationLevel",
    "destinationOwnName",
    "destinationParentUid",
    "destinationPropertyUid",
    "isDestinationProperty",
    "isDestinationUnit",
    "resolveDestinationJurisdictionSeed",
  ],
  organizations: [
    // Building, moving and checking a path, and reading a list of tree rows: what a
    // writer or the manager's tree does. A render context holds one frozen path.
    "inheritsFromParent",
    "orgChildren",
    "orgDescendants",
    // Which marks an edit takes off: the save's own check.
    "clearedOrganizationMarks",
    "organizationContactRow",
    "organizationNodeFields",
    "orgParentLevels",
    "orgScopeUids",
    "orgSlots",
    "rehangOrgPath",
    "renameInOrgPath",
    "sameOrgPath",
    "siblingCollisions",
    "toOrgAncestorFacts",
    // Which nodes a role grant covers: a write-path concern over a whole tree,
    // which no render context holds.
    "roleChoiceNodes",
    "roleChoiceProjects",
    "assertOrgAncestorsComplete",
    "buildOrganizationSnapshot",
    "computeOrganizationNode",
    "isOrgDepartment",
    "isOrgRoot",
    // Dormancy (api-cloudrun#979) is a picker/search concern: a render context
    // holds a frozen document snapshot, which carries no `activity_at`.
    "isOrganizationDormant",
    // The merge link (api-cloudrun#978): a snapshot carries no `merged_to`, and
    // the validator is a write-path and audit guard like the tree one below.
    "isOrgTombstone",
    "organizationActivityMs",
    "organizationDormantCutoffMs",
    "orgLevel",
    "orgOwnName",
    "orgParentUid",
    "orgRootUid",
    "resolveBillingAddress",
    "resolveTaxAxes",
    "validateMergeLinks",
    "validateOrganizationTree",
  ],
  // Stock primitives — the interval rules and the two consumption definitions.
  // Denylisted whole, for the same reason as `movements`:
  // every one takes a booking breakdown, an OOS record or a Firestore timestamp
  // pair off a stock document, and a render context holds none of those —
  // templates render orders, invoices and quotes. Pure dead surface in the
  // helper panel, and worse than dead for the two consumption functions, which
  // are only safe to use when you know which denominator you are subtracting
  // from (see `utils/stock.ts`'s header).
  stock: [
    "heldByBooking",
    "unitsClaimedOnShelves",
    "bookingHoldsStock",
    "oosConsumes",
    "boundMs",
    "intervalsOverlap",
    "windowMs",
    // The reducers and the fold: one takes a booking, one an OOS record, one an
    // inbound booking (and its count), one a `stock/{P}` document. Same reason
    // as the rest of the namespace.
    "unavailableFromBooking",
    "unavailableFromOOS",
    "supplyFromBooking",
    "supplyUnits",
    "computeStockAvailability",
    "peakStockConsumption",
    // The uncounted arm of the fold's arithmetic. Its inputs are a ledger's
    // `quantity_held` and a fold's consumption, neither of which a render
    // context holds.
    "availableFrom",
    // The availability predicates and the one reducer (custody unification
    // C7, ruling 232). Each takes a custody stage, a ladder or a booking's
    // stage counts, none of which a render context holds.
    "stageDemands",
    "stageClaimsShelf",
    "stageSupplies",
    "ladderAvailabilityEffect",
    "availabilityUnits",
    // C18: the hires behind a record, for the stock rebuild.
    "oosHires",
  ],
  // The movement-journal fold, denylisted whole — but ⚠️ **the reason is no
  // longer uniform, and the sentence that stood here is stale.** It read "a
  // render context holds neither an InventoryLedger nor a Movement", which was
  // true while templates rendered only orders, invoices and quotes. Since
  // api-cloudrun#700 a `movement-sessions`-sourced family renders a fold of the
  // journal, and `it.doc.items[].lines` IS a `MovementLineType[]` — so two of
  // the eight below now have a reachable argument:
  //
  //   - `heldDelta` / `movementHeldDelta` — REACHABLE, and denied only because
  //     no family calls them yet. Lift the entry in the change that adds the
  //     call, alongside the re-export in `utils/sessions.ts`.
  //   - the other six — still unreachable: each takes an `InventoryLedger` or a
  //     whole `Movement` document, and a session's items are neither.
  movements: [
    // core#130 row 8: the reversal refusal and the reclass pair planner gate a
    // WRITE; a rendered document reverses nothing.
    "standaloneReversalRefusal",
    "reclassPartnerUid",
    "reclassPairReversal",
    "applyMovementToLedger", // the ledger fold — write-path only
    "deriveServiceQuantities", // ledger derivation — write-path only
    "endpointServiceReason", // ledger derivation — write-path only
    "applyOutOfServiceReason", // ledger derivation — write-path only
    "negateLines", // reversal transform — write-path only
    "heldDelta", // conservation arithmetic over a line
    "movementHeldDelta", // ditto, over a movement
    // The shelf count a backdated write is judged against (backdated-custody
    // Phase B): a writer's warning over the product's journal and ledger, which
    // a render is not handed.
    "shelfEndpoints",
    // The free count (shelf-free-count): the same writer-and-cell question over
    // a ledger and its journal, which a render is not handed.
    "shelfFreeDelta",
    "shelfFree",
    "shelfFreeAsOf",
    "costOfUnits", // basis arithmetic — money math, not presentation
    // The movement id's author and parser (ruling 99): a write mints ids; a render reads none.
    "movementId",
    "parseMovementId",
    "allocationSide", // maps a type to the side an allocation lands on
    // The Xero posting table. A ledger-seam decision, not presentation: it
    // answers "which accounts does this movement post to, and does it post at
    // all" — a question no rendered document asks. Its account constants
    // (`XERO_ASSET_ACCOUNTS`, `XERO_OFFSET_ACCOUNTS`) are values rather than
    // functions, so the generator never sees them.
    "xeroPostingFor",
    "replayStartsUncounted", // a replay's starting state — audit-path only
  ],
  // Allocation answers "which shelf do I pick these off?" from a ledger's
  // store_breakdown. Same story: never in a render context.
  //
  // **A packing list is the tempting exception, and it is a trap.** A packing
  // list must show what WAS picked, not what WOULD be picked — the allocation is
  // stored data (a movement's `lines[]`, or `booking.stores[]` before the
  // journal), and recomputing it at render time answers a different question
  // against a ledger that has since moved. Two operators picking the same
  // product would get a document disagreeing with the shelf they actually
  // emptied. When that template lands it needs the movement or booking added as
  // a render **source**, not these functions un-denylisted.
  allocation: [
    "allocateBookingToStores", // needs a ledger store_breakdown
    "allocateBookingNetted", // ditto, plus a reserved map
    "allocateBookingWithNetting", // ditto, plus overlapping bookings
    "buildReservedByLocation", // netting building block
    "addAllocationToReserved", // netting building block
    "shelfTier", // ranks a ledger location for a pick
    "compareShelves", // ditto, as a sort comparator
    "placeShelf", // where a writer puts units away
    "stagedPortion", // a writer's carry-forward of a booking's staged claims
    "mergeBookingStores", // a writer's merge of carried + fresh allocations
    "storeQueryBy", // a writer's query_by mirror derivation
    "isStagedClaim", // a writer's read of an entry's claim / plan state
    "freeBreakdown", // the free base a plan or a draw starts from — needs a ledger store_breakdown
  ],
  // `bookings.uid` construction and DEcomposition — a template renders a
  // document that already carries its own `uid`; it never derives one and
  // never takes one apart. The first three take a `path`, which no render
  // context holds independent of the document it already belongs to;
  // `buildBookingIdFromSignature` takes an already-computed signature hash
  // instead, for the same reason. `parseBookingId` is the inverse and is
  // excluded for the mirror of it: every part it would recover — the order,
  // the item, the destination — is a field the rendered document already
  // states, so a template reaching for it would be re-deriving identity from
  // a string rather than reading it.
  "booking-id": [
    "componentAncestry",
    "componentSignatureHash",
    "buildBookingId",
    "buildBookingIdFromSignature",
    "parseBookingId",
    // A write-path validity check (ruling 65a D8): every refine that pairs a row
    // with a booking calls it. A rendered document is already valid.
    "rowOffBookingIssue",
  ],
  orders: [
    // core#130 row 3: collapse/indent keys for an editing table — divider uids,
    // never printed. A template draws from `documentRenderRows` instead.
    "itemDividers",
    // The divider ↔ pair join, derived at WRITE time and then stored as
    // `destinations[i].uid`. A render context reads that field directly; a
    // template re-deriving it would be recomputing an identity the document
    // already carries — the same trap as re-deriving `totals` at render time, on the
    // structural axis rather than the money one.
    "assignDestinationPairUids",
    // The mint side of the same join — a WRITER builds a destination pair and
    // its divider together; a template renders the pair the document already
    // carries.
    "buildDestinationPairWithDivider",
    // The one author of an order's collection legs (api-cloudrun#1154) — a WRITER
    // decides whether a pair collects anything; a template reads `collection`
    // (null = nothing to collect) off the document it renders.
    "normalizeCollectionLegs",
    "computeItemPaths", // canonical path computation — write-path only
    // The rental-extension WRITER's item move (api-cloudrun rental-extension
    // Phase 1.5). A template renders the legs the document already carries.
    "moveLinesToLeg",
    // Its inverse, the order half of undoing an extension (Phase 4).
    "mergeLegBack",
    // The totals AUDIT oracle (api-cloudrun#575): it re-derives totals from line
    // inputs to check stored ones. A template renders the stored totals.
    "rederiveDocumentTotalsForAudit",
    "validateItemPaths", // invariant assertion — write-path only
    "validateItemUniqueness", // invariant assertion — write-path only
    "validateItemParentage", // invariant assertion — write-path only
    "validateComponentUniqueness", // invariant assertion — write-path only
    "getStructuralUids", // path machinery
    "getParentProductUid", // path machinery
    "getItemSubtreeRange", // path machinery
    "getRemovalIndices", // editor delete machinery
    "deriveOrderDateEnvelope", // superseded by per-destination dates; not for rendering
    "deriveNextEventDate", // fulfillment-projection helper — a stored `due_at`, not a render input
    "buildQueryByDates", // Typesense projection helper
    "computeItemTaxAmountCents", // single-tax building block used by calculateItemTax — not a render helper
    // The transaction-fee pass of pricing (`priceDocument` stage 4, and the audit oracle).
    // Both need the DOCUMENT's subtotal_discounted as a basis, and both answer a
    // question the render context already has an answer to: the fee's amount is
    // stored on the line (`price.total_cents`) and rolled up in
    // `totals.transaction_fees`. Recomputing at render time would let a document
    // disagree with the doc it renders — the same trap as `allocation` above.
    "calculateTransactionFeeAmountCents", // fee arithmetic — totals pass only
    // A fee ROW's amount for the manager's row cells. A rendered document reads
    // its stored `totals.transaction_fees`; recomputing one line's share at
    // render time is the same self-disagreement trap.
    "transactionFeeBasisCents",
    "transactionFeeLineAmountCents",
    // The line-price author (api-cloudrun#570). All four are WRITE-path: they
    // decide how a stored `price` object is computed and assembled, and a
    // render context already holds the object they produce. Re-running one at
    // render time is the re-derived-totals trap at the line level — a
    // document disagreeing with itself — and `assembleLinePrice` in particular
    // would advertise a helper whose first argument is a half-built price a
    // template never has.
    "assembleLinePrice",
    // The declared half `assembleLinePrice` is handed — writer-side for the same
    // reason (api-cloudrun#984).
    "declaredOrderPrice",
    "declaredInvoicePrice",
    "computeLineMoney",
    "priceTransactionFeeLine",
    // The type-level predicate the three above branch on. A template that needs
    // to know a line is a fee reads `it.…type`, or the visible
    // `isTransactionFeeItem` / `isPreTaxItem` pair, which take the STORED shape
    // a render context actually holds.
    "isFromTotalItemType",
    "validatePathsAgainst", // path machinery, parameterised — write-path only
    // `isPreTaxItem` at the PricingItem surface — the guard the three pricing
    // entry points use so a writer can price an order-INPUT item. A template
    // renders stored items and has `isPreTaxItem` for them; this one exists for
    // the write path and would only invite a template to narrow the wrong shape.
    "isPreTaxPricingItem",
    // Same reason, same pairing, for the fee family (core#56). `isTransactionFeeItem`
    // is the one a template wants; this is its PricingItem twin, added so
    // `calculateTransactionFeeAmountCents` can accept an item a writer has not
    // built yet.
    "isTransactionFeePricingItem",
  ],
  invoices: [
    // one-document-model Phase 3: the payable path author, its validator and the
    // scoped initiator → billing sync — write-path; a template renders paths
    // already written.
    "computePurchaseDocumentItemPaths",
    "syncScopedDestinations",
    "validatePurchaseDocumentItemPaths",
    // The credit role's path author and its fixed-point check (ruling 107) — write-path only.
    "computeCreditNoteItemPaths",
    "validateCreditNoteItemPaths",
    // core#130 row 13: a pair's identity key — a join key, never printed.
    "invoicePairKey",
    // The invoice totals AUDIT oracle (api-cloudrun#575, #997 step 2): re-derives
    // totals from line inputs to check stored ones. A template renders stored
    // totals, and re-deriving them is how a document disagrees with itself.
    "rederiveInvoiceTotalsForAudit",
    // Composes the two denylisted `dates` primitives above and inherits their
    // hazard exactly: the row already carries `days_overdue` and `bucket`,
    // stamped against the run's as-of date.
    "agingOf",
    // Order → invoice projection plumbing (api-cloudrun#993): copies tax-lever
    // keys between two line objects, which a rendered document never does.
    "pickLineTaxFields",
    // ── Xero integration ──
    "flattenForXero", // Xero line projection — write-path only
    "getXeroUnitAmountFromCents", // bakes duration into a per-unit price for Xero
    // ── Payment / totals internals ──
    // `recomputePaymentTotals` sat here for months after the function was
    // deleted — a dead string nothing could see, because this file names its
    // targets as text. `tests/template-helpers.test.ts` now asserts every
    // entry resolves to a real export, so a rename breaks the build instead.
    "recomputeSettlementTotals", // settlement projection, both sides — a template reads STORED totals
    "creditRemainingFromJournal", // supplier-credit projection — a template reads the stored balance
    // ⚠️ **EDITABILITY predicates, not document facts.** `invoiceIsFrozen`
    // answers *"may an operator still change this invoice's organization or its
    // date?"* and `invoiceHasSettlement` is its money-only half. A rendered
    // invoice is a statement of what IS; whether a field is still editable is a
    // question about the operator UI and the write path, and putting it in a
    // template would invite a document that reads differently depending on
    // whether it had been paid yet. A template that wants to show a payment
    // reads the stored totals.
    "invoiceHasSettlement",
    "invoiceHasMoneySettlement",
    "invoiceIsFrozen",
    "invoiceFieldIsFrozen", // its per-class form over INVOICE_FIELD_FREEZE — same reason
    "billingFieldLock", // the editor's lock over the same table
    "xeroAcceptsOnSettled", // the edit push's question
    "billingIsLive", // the one billing liveness rule — a template reads the document's stored totals
    "billingOnAccount", // which documents a statement lists — its reader decides, not the render
    "billingIsOwed", // the aging population, same reason
    "settledCents", // a template reads the stored buckets
    "settlementTypesOf", // which types feed a bucket — the store's optimistic fold
    "purchaseBillIsLive", // the one bill liveness rule — a template reads a bill's stored totals
    "purchaseCreditIsLive", // its supplier-credit twin, same reason
    // Settlement liveness, for MATCHING rows (the reap, the edit push's held
    // settlements). A rendered invoice reads its stored totals.
    "liveSettlements",
    // ── Path + uniqueness machinery (invoice variants of the order ones above) ──
    "computeInvoiceItemPaths", // canonical path computation — write-path only
    "validateInvoiceItemPaths", // invariant assertion — write-path only
    "validateInvoiceItemUniqueness", // invariant assertion — write-path only
    // ── order → invoice sync machinery ──
    "getSharedFields", // field-intersection helper for override comparison
    "syncOrderToInvoiceSelective", // selective item sync
    "syncOrderItems", // whole-scope item sync
    "syncOrderDestinationsSelective", // selective destination sync
    "syncOrderDestinationScope", // one-row destination sync (write-path, api-cloudrun#664)
    "orderInvoiceSharedFields", // per-field sync field classification — write-path only
    "buildOrderScopedItems", // order → invoice projection (write-path)
    "removeOrderScopedItems", // items mutation (write-path)
    "removeOrderScopedDestinations", // destinations mutation (write-path)
    "resyncInvoiceLines", // operator-triggered resync (write-path)
    "resyncScopedLines", // its engine, both sides
    "canonicalizePayload", // pair-comparison normalization, shared with utils/documentDiff.ts — not rendering
    // Order → invoice projection. Exported for probes and audits
    // (api-cloudrun#481), NOT for rendering: it takes an ORDER line and an order
    // divider uid, and a template that has an order already has its items.
    "projectOrderItemToInvoiceItem",
    "adoptOrderDividerStructure", // re-hangs an invoice on the order's dividers (write-path)
    "invoiceScopeDividersMatch", // structural alignment predicate — audit + endpoint
    "invoiceAuthoredSubtrees", // that predicate's invoice-authored half (core#124) — sync + accounting
    "isInInvoiceAuthoredSubtree", // membership test over those roots — sync + accounting
    "orderLineClaims", // which rows bill an order line from elsewhere (core#125) — sync + accounting + diff
    "orderLineClaimIssues", // the write-time check on those pointers (core#125 D3) — api write path
    // The live substitution anchors of one invoice scope against its CURRENT
    // order — exported for `utils/quantityAccounting.ts`. Needs the order's
    // items beside the invoice's, which a render context never holds.
    "liveInvoiceAnchors",
  ],
  // The line builders, denylisted whole. Every one of them CONSTRUCTS a line
  // item from a Typesense `ProductDocument` — a write-path input a render context
  // never holds (`template-context.ts` has no `product`; templates render orders,
  // invoices and quotes, which already carry their `items[]`). A template
  // producing new line items would be authoring data, not rendering it.
  "order-edit-delta": [
    // The order-edit custody decision (api-cloudrun#1147): which rows an edit
    // must keep, from the journal. Write-path and prompt-path only; no
    // render context holds movements or a previous order.
    "computeOrderEditDelta",
    // Row → booking id, for a reader filing something per booking
    // (`computeDocumentDiffs`' out-of-service records). A booking id is a
    // write-path join key, not something a document renders.
    "bookingIdsByPath",
  ],
  // The purchase-edit custody decision, the twin of `order-edit-delta` above:
  // write-path and prompt-path only; no render context holds movements or a
  // previous purchase.
  "purchase-edit-delta": [
    "computePurchaseEditDelta",
  ],
  "order-lines": [
    "buildOrderLineFromProduct", // stages an order line from the catalog
    "buildCustomOrderLine", // mints a `custom-` order line
    "buildCustomInvoiceLine", // mints a `custom-` invoice line
    "buildOrderComponentLines", // expands a kit's component subtree
    "isDirectComponent", // catalog-editing predicate (product relationship table)
    "kitCutQuantities", // fulfillment kit-split machinery
    "rescaleKitSubtree", // rewrites quantities on an items edit
    "catalogComponentAt", // resolves a catalog row by path for a writer
    "catalogSlotOf", // resolves a parent's direct catalog row for a writer
    "deriveLineCatalogFacts", // a line's catalog facts, at build time
    "retypedLine", // rewrites a custom line's price and account on a type switch
    "zeroPricedForSlot", // a line's flag, at build time
    "quantityPerParentForSlot", // a line's kit ratio stamp, at build time
  ],
  products: [
    // core#130 row 9: the authoring normalizer — write-path, and no render
    // context holds a product.
    "normalizeAuthoredComponents",
    "sortComponentsZeroPricedFirst",
    // Supersession (serialized-subrent § 12): a report folds revenue under a
    // product's survivor, and the writer validates the link. Both take a
    // product lookup no render context holds — and a document keeps showing the
    // product it was written with, never its successor.
    "productLineage",
    "productSurvivor",
    "validateSupersession",
  ],
  // 🔴 **Denylisted WHOLE, and for a different reason from everything else in
  // this file.** Every other entry hides a helper that is real domain code
  // aimed at the wrong surface. `utils/citations.ts` is not domain code at all
  // — it is the doc-citation audit's rule set, tooling that no consumer's
  // runtime imports, and it sits under `utils/` only because that is where the
  // namespaced subpaths live (`CLAUDE.md` § Overview records the exception).
  //
  // The generator walks `./utils/*` mechanically and cannot know that, so
  // without this entry it emits `it.citations.classifyCitation` into the
  // template editor's helper panel — offering a document author a function
  // whose arguments are a repo checkout's directory listing.
  //
  // ⚠️ **A namespace-shaped rule would be better than this list, and there
  // isn't one.** The next tooling-only util will leak the same way; what
  // catches it is `tests/template-helpers.test.ts` failing on an export that is
  // neither emitted nor denylisted, which is what caught this one.
  // `utils/template-lint.ts` is the same case as `citations` one namespace over
  // — the fixture lint's rule set, run by CI and the API, reachable by no
  // template. Offering a document author `it.template-lint.lintFixtureSet`
  // would hand them a function whose argument is a repo checkout.
  //
  // ⚠️ This is the THIRD tooling-only util to need a hand-written entry here
  // (`citations`, `templates`' build half, now this), which is the point at
  // which the namespace-shaped rule the note below wishes for stops being
  // hypothetical. Tracked rather than built here.
  // ⚠️ **The FOURTH tooling-only util, and the count is the argument.** The note
  // above said the namespace-shaped rule "stops being hypothetical" at three;
  // `utils/fixture-pii.ts` is four, and each one has been caught only by a test
  // failing after the fact. It is the fixture masker's vocabularies and the
  // oracle that judges them — capture-time and CI tooling. Offering a document
  // author `it.fixture-pii.fakeForMask` would hand them a seeded PII generator.
  "fixture-pii": [
    "allocateOrganizationFakes",
    "categoryForField",
    "collectMaskedLeaves",
    "deriveMaskRouteProbes",
    "fakeForMask",
    "maskIdentity",
    "maskRouteProbes",
    "maskVerdict",
    "normalizeFieldPath",
    "organizationIdentities",
    "organizationIdentityConflicts",
  ],
  // The FIFTH tooling-only util: e2e fixture-state predicates, read by the seed
  // script and manager's e2e resolver (manager#342). A template renders one
  // document and has no business judging whether an order is a good fixture.
  "fixture-states": [
    "fixtureSettled",
  ],
  // Row-scoped access (`api-cloudrun/.claude/plans/customer-access-scoping.md`):
  // who may read a document is decided by the API and the rules, never by a
  // template rendering one, and offering it in the helper panel would invite a
  // second access check inside a render.
  access: [
    "accessibleToOf",
    "accessibleToValue",
    "canAccess",
    "encodeAccessibleTo",
    "encodeReaderScope",
    "isRowScoped",
  ],
  // Where a stored file hangs, who reaches it and when it goes: the write path's
  // and the file lists' questions. A template's own output IS a file, but the
  // document it renders is the record the file hangs from.
  files: [
    "computeFilePath",
    "copyDifferences",
    "customerMayReadFile",
    "fileCopySharedFields",
    "fileCustomerScope",
    "fileKindOf",
    "fileNodeKey",
    "fileParent",
    "filePermissions",
    "fileRoot",
    "fileScopeSource",
    "fileShareContext",
    "fileStatus",
    "isFileOutputKind",
    "isPublicFile",
    "isUploadedKind",
    "numberedFileUid",
    "parseNumberedFileUid",
    "rootAcceptsFile",
  ],
  // Product photos, for the manager and the webshop. No render context holds a
  // product or its files.
  images: [
    "imageNeedsReview",
    "imageUrl",
    "shownMaster",
    "webshopImages",
  ],
  // Who may read a feed entry is worked out when the API indexes it, for the
  // same reason as `access` above.
  feed: [
    "entryAccessibleTo",
  ],
  // A user's role history is written only by the API's role writers; a template
  // renders a document, never a person's access record.
  "role-history": [
    "computeRoleChange",
    "renameRoleInHistory",
    "rolesInHistory",
  ],
  // `bookingOccurrencesByBooking` derives WHICH ROW an aggregate booking's units
  // are counted under, from a fulfillment. No template needs it: a pick sheet
  // and a receipt both arrive with `owner_path` already stamped by their fold,
  // which is the entire point of the field. Offering it to a document author
  // would invite a second, per-render derivation of an ownership rule whose
  // whole value is that there is one.
  "pick-sheet-fold": [
    "bookingOccurrencesByBooking",
  ],
  "template-lint": [
    "lintFixture",
    "lintFixtureSet",
    "stringLeaves",
  ],
  citations: [
    "classifyCitation",
    "describesDeletion",
    "isHistoryDoc",
    "mainRepoFromGitFile",
    "narrowingSuspects",
    "paragraphAround",
    "preferOwnRepo",
    "resolveSpecifier",
  ],
  // `utils/templates.ts` is mostly build/CI machinery that happens to be pure —
  // path helpers, semver derivation, render-param validation — and only the
  // handful a template body could plausibly call is surfaced.
  templates: [
    // The golden-diff CI rollup. It takes an array of visual-diff verdicts for a
    // template family's fixtures, which is a fact about a release PR, not about
    // the document being rendered — no render context holds one, and a template
    // that could see its own CI status would be rendering the build rather than
    // the order. Shared between api-cloudrun and the manager editor (core#68);
    // neither consumer is a template.
    "aggregateGoldenVerdict",
    // Assembles the isolated Chromium document a PDF's header/footer frame is
    // rendered in. It is a fact about the RENDER PIPELINE, not about the
    // document — the three callers are api-cloudrun's Gotenberg convert, its
    // golden gate, and the templates preview harness. A template body is the
    // thing being wrapped; offering it the wrapper in the helper panel invites
    // a partial to inject a second copy of the page's stylesheet into itself,
    // which is exactly the double-injection the ordering comment on that
    // function exists to prevent.
    "injectPartDefaults",
  ],
  // `utils/documentDiff.ts` compares a document against its SIBLINGS — the order,
  // fulfillment and invoices — for the manager's detail views (manager#467). A
  // template renders one document and is handed no second side, so there is
  // nothing to call this with. Listed in UTIL_MODULES only so the drift guard
  // sees its exports.
  documentDiff: [
    "computeDocumentDiffs",
  ],
  // `utils/journal.ts` folds the MOVEMENT JOURNAL — the custody replay and its
  // projections (stock campaign P1). A template renders one document and is
  // handed no journal. Listed in UTIL_MODULES only so the drift guard sees its exports.
  journal: [
    // The staged-claims fold (api-cloudrun#1553, D3): a writer's and the
    // audit's re-derivation from MOVEMENTS, which a render is not handed. A
    // render reads the claims already stored on the booking's `stores`.
    "drawStagedClaims",
    "planDecreaseUnpreps", // the one decrease rule: a writer's un-preps over live claims
    "finishStagedClaims",
    "stagedClaims",
    "startStagedClaims",
    "stepStagedClaims",
    // Write-path halves of ruling 65a (D4, D7): a writer splits a booking's
    // quantity across its rows and posts row-move pairs; a render does neither.
    "apportionToRows",
    "classifyInboundReplay",
    "classifyReplay",
    "custodyByBooking",
    // Each source row's custody, on either ladder (ruling 65a, D5): it needs the
    // document's MOVEMENTS, which a render is not handed.
    "custodyBySourceItem",
    "custodyByGrain",
    "custodyNetBySourceItem",
    // The backdated-step bound (ruling 76): a writer's refusal, never a render.
    "firstNegativePrefix",
    // The shelf-history warning (backdated-custody ruling 1): a writer's, over
    // the product's movements, which a render is not handed.
    "firstShelfShortfall",
    "shelfFreeLowSince", // the warning threshold over the product's journal
    "foldJournal",
    "journalOrder",
    "ladderHistoryKeys",
    "lineCustodyAt",
    "lineCustodyOfNet",
    "orphanedCustody",
    "recordOrder",
    "replayCustody",
    "replayOrder",
    "rowMovePairs",
    "unitOutSpells",
    "unitsByBooking",
  ],
  // `utils/contentHash.ts` fingerprints a document — the API's content-addressed
  // task names and Xero push watermark, and the manager's "saved version is out
  // of date" flag (`documentSourceHash` / `isSourceHashStale`). A template
  // renders a document and has nothing to fingerprint. Listed in UTIL_MODULES
  // only so the drift guard sees its exports.
  contentHash: [
    "canonicalJson",
    "documentSourceCanonical",
    "documentSourceHash",
    "hash48",
    "isSourceHashStale",
  ],
  // `utils/xero-sync.ts` answers whether a billing document's (or an order's
  // quote's) Xero twin is current, from the document and its `xero-sync/state`
  // sidecar, and walks SCHEMAS for the tagged projection (one-document-model
  // F16). A template renders the document alone and holds no sidecar.
  "xero-sync": [
    "billingXeroProjectionHash",
    "billingXeroPushIsDue",
    "billingXeroSyncStatus",
    "collectXeroProjection",
    "settlementsHeldByXero",
    "shouldPushBillingToXero",
    "xeroProjection",
    "xeroProjectionHash",
    "xeroQuoteProjection",
    "xeroQuoteProjectionHash",
    "xeroLineRefs", // which account / tracking / item code a Xero line carries — write-path only
    "xeroTaggedPaths",
  ],
  // `utils/shared-fields.ts` classifies how each key an order shares with an
  // invoice or fulfillment propagates (api-cloudrun#890). It reads two Zod
  // SCHEMAS for the order → downstream sync; a template renders one document
  // and has no schema pair to classify.
  "shared-fields": [
    "classifySharedFields",
    "fieldsUnder",
    "mergeSharedFields",
    "orderFulfillmentSharedFields",
    "purchaseReceiptSharedFields",
    "resolveMergedPairDates",
    "sameSharedValue",
    "schemaPairFields",
  ],
  // `utils/quantityAccounting.ts` sums what an order's SIBLING invoices bill
  // (api-cloudrun#680). Every export needs the order and all of its linked
  // invoices at once; a template renders one document and holds neither half.
  // Listed in UTIL_MODULES only so the drift guard sees its exports.
  // `utils/billing-freeze.ts` judges what an EDIT of a settled document may change.
  // `utils/billing-sync.ts` decides what an initiator's edit or cancel does to a billing document.
  "billing-sync": ["cancelOnBilling", "emptiedBilling", "mergeBillingHead", "pointRowsAtMovedLines", "unitsBilledElsewhere", "resyncLinesRefusal", "initiatorTakesBillingProjection", "resyncRefusal", "syncInitiatorToBilling"],
  "billing-freeze": ["assertBillingEdit", "billingLineMoneyAgrees", "frozenBillingChanges", "frozenBillingMessage"],
  // `utils/billing-remainder.ts` builds what is LEFT to bill on every source of a
  // billing document from each source's account over all its sibling documents
  // (one-document-model 6e-0d2); a template renders one document and holds none
  // of that. Listed in UTIL_MODULES only so the drift guard sees its exports.
  "billing-remainder": [
    "billableInitiator",
    "buildRemainder",
    "buildRemainingInvoice",
    "clipOpenHires",
  ],
  quantityAccounting: [
    // The one per-line account (6e-0b2 F9): the fold over every billing and
    // credit document of an initiator, which no render context holds.
    "accountInitiator",
    "accountBilling",
    // The account's inputs: a custody document (a fulfillment or a receipt),
    // the order's out-of-service records and every invoice, none of which a
    // render context holds.
    "custodyRows",
    "orderOutOfServiceInputs",
    "purchaseOutOfServiceInputs",
    // The remainder and the over-billing offer assembled from that account.
    "buildOverbillingCredits",
    // The remainder's decision (ruling 101), read by both sides' row authors.
    "remainingBilling",
    // Ruling 42's acted floor, remainder and "is it named": each reads the fold
    // over every billing document of an initiator, which no render context holds.
    "actedBilledUnits",
    "billingNamesLine",
    // The one billing fold (one-document-model 6e-0b2 F1): an initiator and
    // EVERY billing and credit document on it, which no render context holds.
    // Its `document_only` is the input to a fulfillment projection
    // (api-cloudrun#1188), which a template never performs.
    "billedByPath",
    // The one credit keyer (ruling 84) and its credited-units view: they need
    // the invoice's CREDIT NOTES, which a render context holds even less often
    // than the sibling invoices, and their output feeds the credit cap and
    // the fold's sum, both denied here.
    "keyCreditLines",
    "creditLinePointer",
    "unitsCreditedBefore",
    "repointCredits", // moves a credit's row pointer — write path
    // Exact rational arithmetic over a credit budget's unit-time. A template
    // renders stored counts; it never computes a cap.
    "addTime",
    "compareTime",
    "countsTime",
    "scaleTime",
    "substitutionCredit",
  ],
  // `utils/replacements.ts` is the lost/damaged BILLING arithmetic: what an
  // out-of-service record has been billed across an order's sibling invoices,
  // and the lines a replacement invoice is seeded with. Every export needs the
  // OOS records and the sibling invoices at once; a template renders one
  // document and holds neither. Listed in UTIL_MODULES only so the drift guard
  // sees its exports.
  // The record's status rule and breakdown sums. A rendered record carries its
  // stored `status` already; deriving it again at render time answers nothing.
  // `utils/document-actions.ts` is the one action catalog (one-document-model
  // F15, ruling 43): which action an operator may take on an initiator, a billing
  // document or a credit, on both sides, and the route asserts that refuse the
  // rest. Every export answers a question about a WRITE — a rendered document has
  // no "next action" — exactly as `custody` below.
  "document-actions": [
    "assertBillingAction",
    "assertCreditAction",
    "assertInitiatorAction",
    "assertInitiatorEdit",
    "billingActionsFor",
    "billingHoldsLines",
    "closeRefusal",
    "creditActionsFor",
    "creditParts",
    "creditRefusal",
    "creditedRowRefusal",
    "overbillingCreditRefusal",
    "creditableLines",
    "initiatorActionsFor",
    // Ruling 210's billing advisory is not a write, but it reads every billing
    // document, every credit and each line's custody at once; a template renders
    // one document and holds none of them.
    "initiatorBillingAdvisory",
    "initiatorLineTouched",
    "issueRefusal",
    "lineActionKey",
    "pushRefusal",
    "sideOffers",
    "voidRefusal",
  ],
  // `utils/custody.ts` is the booking lever's ruleset (custody-actions plan):
  // which custody step is legal, what a list of actions does to a booking, and
  // what a record breakdown edit moves. Each export answers a question about a
  // WRITE — a template renders a document whose custody already moved, and
  // "which action may the operator take next" has no reader on paper.
  custody: [
    // core#130 row 12: an extension request's refusals — a write gate.
    "rebookProblems",
    // C18: a record's return to service moving its bookings — a write.
    "applyBackInService",
    "backInServiceStep",
    // C18: which stages an extension moves — a write.
    "extensionSplit",
    "applyCustodyActions",
    "canEditServiceBreakdown",
    "canonicalLossUndos",
    "custodyActionsFor",
    "custodyTransitionForMovement",
    "decomposeCustodyDelta",
    "expandCustodyOffer",
    "getCustodyRulesMarkdown",
    "serviceBreakdownViolation",
    "serviceBucketBounds",
    "serviceMovesFor",
  ],
  // The one status derivation (custody unification W1 C6): the status a writer stamps,
  // read off custody, and which purchase lines count for coverage. A template renders a
  // document whose status is already stored.
  "custody-status": [
    "deriveInitiatorStatus",
    "deriveLadderStatus",
    "initiatorIsOpen",
    "initiatorStatusStands",
    "ladderLiveCustody",
    "purchaseLineCoversAt",
  ],
  // The custody keep's shared core (custody unification W1 C8): which rows an
  // initiator edit leaves on a custody projection. A write-path decision; a
  // template renders the projection it already produced.
  "custody-edit": ["handledUnitsByRow", "computeCustodyEdit"],
  // Why a custody projection's row exists, on both ladders (custody unification W1 C8):
  // the write path's licence check and the drift audit. A template renders rows already kept.
  "custody-row-sources": ["custodyRowSources"],
  // The custody chain (one-allocator Phase A): which units a custody step takes, where they
  // land and the other bookings' steps it causes. A write-path planner; a template renders
  // custody that already moved.
  "custody-chain": ["allocationsEnd", "buildHoldings", "freeAt", "inServiceUnits", "planStep", "releaseMovement", "releaseTransitionFor", "stepCapacity"],
  // What an operator may do next on a booking, on both ladders (custody unification W1 C8):
  // a menu over the lever's rules. A template renders custody that already moved.
  // C18: what an operator may do next — a menu, never a render.
  "custody-offers": ["custodyOffers", "ownedMarkOffers"],
  // A custody document's legs on both ladders (custody unification M1b-2): the
  // walk the pick-sheet fold and the custody page share. A template renders the
  // fold's legs (`PickSheetDestination.due_at`), it never walks a document.
  "custody-legs": ["custodyLegs", "legDirection", "legDueAt"],
  // The custody page's section model on both ladders (custody unification M1b,
  // ruling 216): which column pairs a ladder draws and where a booking set
  // stands. A page's layout over live bookings; a template renders a document.
  "custody-sections": [
    "forwardWorkOpen",
    "isWorkSection",
    "pageSections",
    "sectionForBookings",
    "sectionLabel",
    "stagesOnSide",
    "unitsOnSide",
    "workSections",
  ],
  // The inbound ladder's write-path derivations (one-document-model 7a, C6–C7):
  // a purchase writer's projection, its finalize's status and the cancel
  // refusal. A template renders a purchase or receipt that already carries them.
  "bookings-inbound": [
    // C18: an owner change is a write.
    "planOwnerChange",
    // The inbound lever's pure half (W3): a write applies custody steps; a render never does.
    "applyInboundCustodyActions",
    "calculateInboundBreakdown",
    "inboundCustodyCounts",
    "inboundLiveCustody",
    "inboundReceived",
    "inboundReturned",
    // A record's cause, read off its id (ruling 99): the diff's question, not a render's.
    "isReceivedDamagedRecord",
    "isInboundBookingClosed",
    "sumInboundBreakdown",
  ],
  // A Buy's return (C19): what a step costs and posts is a write's question.
  "buy-returns": [
    "planReturnPostings",
    "purchaseReliefCents",
    "receiptCostCents",
    "returnRestoreCents",
  ],
  "out-of-service": [
    "deriveOOSStatus",
    "emptyOOSBreakdown",
    // The record's freeze: an edit's question, as `field-freeze` below.
    "oosEditRefusal",
    "oosEditReopens",
    "oosFieldIsFrozen",
    "sumOOSBreakdown",
  ],
  // Write-path rules (api-cloudrun#1210): the price of a receipt or bill item,
  // the per-item headroom, the status rule and its per-arm terms, and the pack
  // expansion that runs before an item is stored (api-cloudrun#1081), plus the
  // subrent return headroom and the three mirror authors a writer stamps
  // (api-cloudrun#1407). A template renders a purchase that has already been
  // written — its `total_cents` is the committed amount already summed.
  purchases: [
    "deriveQueryByItemTypes",
    "deriveQueryByOrders",
    "deriveQueryByProducts",
    "expandPurchaseItems",
    "purchaseItemProduct",
    // The payable line uid rule (W4K): what a writer keys a line by, and its refines.
    "payableInputUidIssue",
    "payableLineUid",
    "payableLineUidIssue",
    "remainingToBill",
    "remainingToReceive",
    "remainingToReturn",
    // The cost-attribution join (C15) for the margin fold, the tracking default and
    // the api's readers. A render shows a placed charge in its tree, under its row.
    "costedProductUid",
  ],
  // Purchase → bill machinery (purchases-as-documents D5–D7, one-document-model
  // Phase 3): the projector, the scope builder, the billed-count readers and the
  // purchase → bill sync. A template renders a bill whose lines already carry
  // their counts and money.
  "purchase-documents": [
    // A supplier credit's time default (6e-0b2 F5): it reads a line's ACCOUNT over
    // every bill of the purchase, which no render context holds. (The bill writer's
    // time split and extension sections became the one remainder builder, 6e-0d2.)
    "creditTimeCounts",
    "projectPurchaseLineForBill",
    "projectPurchaseLineToBillLine",
    "projectPurchaseRowForBill",
    "purchaseBillIsLive",
    "purchaseCreditIsLive",
    "purchaseDocumentScope",
    "payableScopedSync",
    "purchaseBillingFold",
    "purchaseInitiator",
    "billedPoolCreditMoney",
    "billLineCredited",
    "billLineCreditMoney",
    "purchaseLineKey",
    "purchaseBillSharedFields",
    "purchaseScopeDivider",
    // The W4K re-key author and its pointer rewrite: a migration's and a writer's.
    "rekeyPayableLines",
    "rekeyPayablePointer",
    "syncPurchaseToBills",
    "syncPurchaseDestinationScope",
    "resyncPurchaseBillLines",
  ],
  replacements: [
    "billedOutOfService",
    "isBillableOutOfService",
    "overbilledOutOfService",
    "seedReplacementLines",
    // W4R (one-document-model, ruling 16): merge/fit/split are the WRITE path's
    // one author of a line's entries (manager merge-on-add and split, the API's
    // close and projection); a template never edits a line. The two readers
    // exist for the pre-W4R spelling during the migration; once it has run a
    // template reads `line.out_of_service` directly, so they are not promoted.
    "billsOutOfService",
    "fitOutOfServiceEntries",
    "mergeOutOfServiceEntries",
    "outOfServiceEntries",
    "splitOutOfServiceEntries",
  ],
  // `utils/purchase-receipts.ts` derives the receipt's stored fields for the
  // purchase -> receipt sync. It needs the purchase AND the inbound bookings at
  // once; a template renders one document.
  "purchase-receipts": [
    "deriveReceiptDueAt",
    // The purchase -> receipt row projection: it BUILDS receipt rows from a
    // purchase, which a template is handed already written.
    "projectReceiptItems",
    "receiptDividerOf",
    "receiptLineOf",
    "receiptPathsPricedBy",
    "receiptQueryByUidStore",
  ],
  // `utils/fulfillment-items.ts` is WRITE-PATH machinery shared by the API and
  // the manager — it rebuilds a fulfillment's items array from a picker
  // submission, and decides which kit ancestors a kept row keeps. A template
  // renders a document that has already been written, so it has no submission
  // to rebuild from and nothing to call these with. It is
  // listed in UTIL_MODULES only so the drift guard sees its exports, exactly as
  // `citations` and `template-lint` are.
  "fulfillment-items": [
    "fulfillmentSourceOfComponent",
    "projectFulfillmentLine",
    "substitutionRootZeroPriced",
    "substitutionRootQuantityPerParent",
    "keepKitAncestors",
    "rebuildFulfillmentItems",
  ],
  // `utils/fulfillment-booking-rows.ts` is the order → bookings projection's
  // input for fulfillment rows the order lacks (api-cloudrun#1188): WRITE-PATH,
  // and it needs a fulfillment's stored rows beside the order's. A template
  // renders one document already written. Walked for drift only.
  "fulfillment-booking-rows": [
    "fulfillmentOnlyBookingRows",
    "withFulfillmentOnlyRows",
  ],
  // `utils/stored-only-rows.ts` is WRITE-PATH sync machinery shared by the
  // order → fulfillment and order → invoice syncs (core#124): where a surviving
  // stored row goes when the order is re-projected. A template renders one
  // document already written, with no second revision to place anything in.
  "stored-only-rows": [
    "interleaveStoredOnlyRows",
    "placeStoredOnlyRows",
  ],
  // `utils/tax-classes.ts` is CATALOG machinery (api-cloudrun#993): it validates
  // and resolves `taxes-codes` / `taxes-rates` / `taxes-classes`. No render context
  // holds that catalog — a document's taxes are already priced onto its lines —
  // so every export would be a helper with nothing to call it with, and
  // `taxClassMatrix` would print TODAY's rates beside a document billed at others.
  // `utils/price-document.ts` is the WRITE-PATH author of stored line money and
  // totals (api-cloudrun#997). A template renders stored totals, and recomputing
  // them at render time is how a document comes to disagree with the doc it
  // renders — so nothing here belongs in a render context.
  "price-document": [
    // core#130 row 5: an AUTHORING-time seed for a line not yet priced.
    "seedLineCounts",
    // The counts author (ruling 8) and its window half: they METER, which a
    // render must never do — a template prints the counts the line froze.
    "lineCounts",
    "meteredLineCounts",
    // Re-exported formula plumbing: a template has no formula map to pass.
    "formulaUidsOf",
    "priceFormulaRefOf",
    // The write-path guard for the charge-window pair invariant (core#113). It
    // answers "should this document be REFUSED", which is a question about a
    // write; by the time a template runs, the write has already been accepted.
    // A template that found a violation could do nothing with it but print one.
    "chargeWindowPairViolations",
    // The credit-note author (#997 D4). A credit note template renders its stored money.
    "priceCreditNote",
    // The one credit-of-a-billing-row pricer (F14 item 6): it prices a credit
    // at write time; a template renders what was stored.
    "billingRowCreditMoney",
    "priceDocument",
    // Its per-kind entry points (core#164): each assembles the context and calls
    // `priceDocument` once, so they are write-time pricers for the same reason.
    "priceOrderDocument",
    "priceInvoiceDocument",
    "pricePayableDocument",
    // Stage 2 for one line (#997 D11). Re-pricing a stored line at render time is
    // the disagreement above, one line at a time.
    "priceLine",
    // Stage 5 alone: totals as a sum of stored lines. A template already holds
    // the stored `totals` this would reproduce.
    "sumPricedLines",
    // Stage 5 for a purchase (D5), the same fold: a template holds the stored `totals`.
    "purchaseTotals",
    // A part's money, and the sync's part follow (D7, ruling 189): writer steps.
    // A render reads the stored line.
    "partOf",
    "isExactPart",
    "withPart",
    "followStatedPart",
    "followStatedParts",
    "adoptSourceUnits",
    "asPartOfSource",
    "requantifyPart",
  ],
  "tax-classes": [
    "deriveLineTaxClass",
    "lineTaxClass",
    "pricingTaxesOf",
    "resolveClassTaxes",
    "taxClassMatrix",
    "validateTaxSetup",
  ],
  // `deriveName` stays visible — joining name parts into a display string is
  // exactly what a rendered document does with a contact. Its inverse does not:
  // `splitFullName` PARSES free text into parts, which is a write-path concern
  // (the manager's three contact-create sites seed a draft with it, and the API
  // once did the same from a CRMS webhook payload). A render context already
  // holds the parts — `it.doc.destinations[].contact.first_name` and its
  // siblings — so a template calling this would be re-deriving, from a string
  // `deriveName` produced, the very fields it was produced from. Same trap as
  // re-deriving `totals` at render time: a document disagreeing with itself.
  // Write-path: the merge and its preview. A render holds no second contact.
  "contact-merge": [
    "combineContacts",
    "combineOrganizationContacts",
    "contactMergeRefusal",
    "phoneIdentity",
  ],
  // Comparison and write-path helpers. Alternates are printed on no document.
  "contact-name": [
    "foldPersonName",
    "splitFullName",
    "withoutOwnName",
  ],
  // Compares two records for a duplicate warning. A render holds one document.
  "duplicate-match": [
    "contactMatchReasons",
    "editDistance",
    "organizationNameMatch",
  ],
  // Write-path: it reads what an operator typed. A document holds the finished
  // number, and `formatPhone` beside it is what a template prints it with.
  // `phoneCountry` shows an operator what was read. The other two are the search
  // index's forms.
  phone: [
    "parsePhone",
    "phoneCountry",
    "phoneSearchForms",
    "phoneSearchQuery",
  ],
  // The substitution predicates, denylisted wholesale. They answer *"is this
  // row's absence or presence explained by a substitution?"* — a question about
  // reconciling two documents at WRITE time. A template renders one document
  // that has already been written and reconciled, so there is no second side to
  // compare against and nothing to call these with. Same reasoning as
  // `fulfillment-items` above: the module is walked so the drift guard sees its
  // exports, not because a template can use them.
  // `utils/item-pairing.ts` pairs one revision of an items array against another
  // by `(uid, k-th occurrence)`. Its pairing exports need TWO documents; a
  // template renders one. `closestAncestor` reads one document but is the
  // parent RESOLVER behind `computeItemPaths`, whose output a template already
  // reads as `path` — it has nothing to ask it. Walked for drift, unreachable
  // from a template — same reasoning as `substitutions` below.
  "item-pairing": [
    "closestAncestor",
    "mapPathsAcrossRebuild",
    "pairItemsAcrossRebuild",
    "pairItemsByUidOccurrence",
  ],
  // `utils/item-rules.ts` judges an items array a WRITER or an editor is about
  // to commit. A template renders a document that has already passed it, so
  // there is nothing left for it to report. Walked for drift only.
  "item-rules": [
    "itemArrayIssues",
  ],
  // `utils/field-freeze.ts` answers whether a field is still EDITABLE: the
  // initiator and custody twins of `invoiceFieldIsFrozen`, denied for its reason.
  "field-freeze": ["custodyFieldIsFrozen", "initiatorFieldIsFrozen", "rowUnitsIn"],
  // `utils/line-edit.ts` (one-document-model ruling 191) judges an operator's edit
  // to a stored line before it is written. A template renders a document whose
  // edits were all judged already, so nothing here belongs in a render context.
  "line-edit": [
    "applyLineEdit",
    "diffItems",
    "diffLine",
    "lineEditKeys",
    "lineEditSide",
  ],
  substitutions: [
    "collectSubstitutionAnchors",
    "findSubtreeAnchor",
    "isAtOrBelow",
    "isInSubstitutedSubtree",
    "isRemovedBySubstitution",
    "isStrictlyBelow",
    "isSubstitutionRow",
    // A write-path re-pointer (api-cloudrun#1114) — a template renders the
    // stored `exchanged_for`, never re-derives it.
    "repointExchangedFor",
    // The authoring cap on exchange claims (api-cloudrun#1116) — a writer's
    // refusal, not something a document renders.
    "overclaimedExchanges",
    // The manager's dangling-pointer warning (manager#537) — an operator
    // surface, not something a customer document renders.
    "unresolvedExchangedFor",
    "standInUnits",
    // A credit writer's slice of a bill row's stand-ins (one-document-model 6d).
    "sliceSubstitutedFor",
    // Which rows a credit copies with a substitute kit's root (api-cloudrun#1597
    // 4e) — a credit writer's and offer's rule, and it takes a callback.
    "substituteKitRoots",
    "substitutionCredit",
    "substitutionResync",
  ],
  // 🔴 **The two calendar-day primitives, hidden because a template that ages a
  // document RE-DATES it.** `addChicagoDays` and `chicagoDaysBetween` are what
  // the aging aggregator computes `days_overdue` and `bucket` FROM, once, against
  // the run's `as_of_invoice_date`. A template calling them would necessarily
  // pass the render instant instead — so a statement re-rendered a month later
  // would silently report different ages than the one that was sent, on a
  // document whose whole purpose is to be a record of what was sent.
  //
  // ⭐ Same contract `pick-sheet.ts` states for `PickSheet.leg`: derivation
  // supplies the default at BUILD time, the stamped value is the fact. And the
  // same reason `it.pick_sheets` carries no quantity helper — the row already
  // holds the number, so a second way to get it can only disagree.
  //
  // The charge-window WRITERS are denied for the same reason: a render reads the
  // stored `charge_windows[].days`, counted once when the window was written.
  // `canonicalChargeWindows` recounts against a holiday list the render does not
  // hold, and `applyDateEdit` is the date editor's rule set. The READERS —
  // `chargedDays`, `billableDays`, `chargeEnvelope`, `chargeWindowsOf` — read
  // stored values only and are emitted.
  //
  // `chicagoToday` is denied by the first argument above in its plainest form:
  // its default reads the clock, so a template calling it prints the RENDER
  // day, and a document re-rendered tomorrow would print a different one. A
  // document's dates are stamped at write time (`invoice.date`, `as_of_*`).
  dates: [
    "addChicagoDays",
    "applyDateEdit",
    "chargeWindowsAreFrozen",
    "canonicalChargeWindows",
    "chicagoDaysBetween",
    "chicagoToday",
  ],
  // Serialized units (api-cloudrun serial-tracking P2). A document PRINTS units —
  // `formatUnitRanges` / `toUnitRanges` stay emitted for the packing list,
  // invoice and "Serialized item details" (P5). The rest is input and write-path
  // machinery: parsing what an operator types, canonicalizing a picker's set,
  // the picker's suggestion, and the roster fold that only the ledger writer and
  // its audit run. `serialAt` reads a unit's whole serial history to name what
  // a replacement line bills (`seedReplacementLines`); a template holds no unit
  // document, and a printed unit's CURRENT serial is its `serial_number`.
  // `unitSupplier` / `unitOwnership` read a unit's open history entry, for the
  // api's refusing writers and the manager's pickers; a template holds no unit
  // document either. `sameSerial` / `serialHolder` are the uniqueness rule, asked
  // when a serial is typed.
  units: [
    "foldRosterSession", // the roster fold over one write, missed trips included — write-path only
    "foldRosterUnits",
    "normalizeUnitSet",
    "parseUnitRanges",
    "sameSerial",
    "serialAt",
    "serialHolder",
    "suggestUnits",
    "unitOwnership",
    "unitSupplier",
  ],
  // `utils/accounts.ts` decides which ledger account a line may be SAVED on. A
  // template renders a saved document and holds no chart of accounts.
  accounts: [
    "accountRefusal",
    "accountSideBar",
    "initialSides",
  ],
  // `utils/cogs.ts` reads CFS's COST of revenue — a product's cost rules and
  // its provider-billed activation entries. A customer document never shows
  // cost, and no render context holds a product.
  cogs: [
    "cogsActivationEntriesByProvider",
    "cogsActivationEntry",
    "effectiveCogs",
  ],
  // `utils/price-formulas.ts` is the engine that WRITES a line's money from its
  // formula, windows and dated rates (purchases-as-documents D1). A template
  // renders money already written, and a render context holds no formula.
  "price-formulas": [
    // Line-builder and pricer plumbing (ruling 8): a snapshot is taken at
    // write, and a render prints what the line stored.
    "catalogRateSnapshot",
    "combineTierCounts",
    "meanTierCounts",
    // A manager convenience for a NEW line (settings/pricing); a render prints a stored line.
    "defaultPriceFormulaFor",
    "formulaPeriods",
    "formulaUidsOf",
    "priceFormulaRefOf",
    "meterUnits",
    "priceFromFormula",
    // The one stated pricer (ruling 189): a render prints the stored money it wrote.
    "statedLineSubtotals",
    "rateInForce",
    "snapshotRates",
    "statedUnits",
    // How a Xero body states a line's money (6e-0b4 K7): the line kind and the
    // guarded stated gross. A render prints the stored money, not its kind.
    "lineKindOf",
    "statedOf",
    // The catalog rate EDIT (D4, core#146): a product editor's and the twin
    // mirror's writer rule. A render context holds no product.
    "openRateAmount",
    "ratesForFormula",
    "withOpenRateAmount",
    // The money a supplier time credit WRITES (api-cloudrun#1607): a writer's
    // rule, and a render prints the credit line's stored cents.
    "timeCreditMoney",
  ],
};
