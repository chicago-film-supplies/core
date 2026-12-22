/**
 * Domain-event archetype — order/product/invoice/organization lifecycle
 * events, item-path invariant violations, location cascades, stock
 * recalcs, and per-aggregate webhook receive failures (handled as
 * domain-level outcomes since they're about whether a domain doc was
 * created/updated successfully).
 *
 * **PII posture**: none at the archetype level. The aggregate uids
 * (order/invoice/product/organization) are opaque Firestore ids.
 * Organization names CAN appear in passthrough fields but are not
 * tagged — domain ops legitimately log them for traceability and the
 * value is low for an attacker.
 */

import { z } from "zod";
import { baseLogFields, type LogLevelType } from "./base.ts";

/** Msg literals this archetype absorbs. */
export const DOMAIN_EVENT_MSGS = [
  "afterOrderWrite_order_not_found",
  // `readStoreDestination` found NO default store, so an order carrying
  // `uid_store: null` fell back to the customer's own address rather than the
  // store's. ⚠️ Emitted at `warn` rather than thrown deliberately: in prod a
  // refusal would take out every customer-pickup order, so the fallback stands
  // and the condition is reported instead. It used to be entirely silent, which
  // is why api-cloudrun#586 sat unnoticed in dev — a harness clobber was
  // invisible until someone read an affected order. `{ store_uid }` names the
  // store that was ASKED for, absent when the lookup was "whichever is default".
  "store_destination_no_default",
  // The order fan-out's change guard declined a write that touched only
  // excluded fields (api-cloudrun#407). Sibling of the product one below, and
  // the same `debug` level: it is a development aid, suppressed in prod by
  // `LOG_LEVEL=info`. `{ order_uid, reason }`.
  "after_order_write_no_changes",
  "after_product_write_no_changes",
  "after_product_write_not_found",
  "after_product_write_skip_create",
  "update_order_no_changes",
  "order_invoice_count_high",
  "invoice_created",
  "invoice_updated",
  "organization_check_failed",
  "organization_no_xero_id",
  // A rename's Xero contact push was REFUSED because the ContactID is held by
  // more than one organization (api-cloudrun#702 — six prod pairs share one).
  // `xeroContactUpdateName` is keyed on ContactID with no uniqueness check, so
  // pushing would relabel the OTHER organization's live receivable with a name
  // nobody chose for it. ⚠️ The CFS-side rename still lands — refusing that too
  // would leave an operator unable to correct a name at all. The repair is a
  // merge or a distinguishing rename, which is a decision about a live ledger.
  // `{ organization_uid, xero_id, holder_uids }`. Emitted from
  // `api-cloudrun/src/services/organizations.ts` in api-cloudrun.
  "organization_xero_id_shared",
  // A re-parent collided with a sibling and MERGED the moved node into it
  // (api-cloudrun#1153): every reference repointed, and the loser either deleted
  // or — when its money had to stay under its own Xero contact — KEPT as a
  // tombstone naming the survivor in `merged_to` (api-cloudrun#978). The loser's
  // Xero contact is renamed `Merged #N · …` and archived, best-effort, so this
  // record is where both contact ids are kept. `{ organization_uid (the
  // survivor), loser_uid, survivor_xero_id, loser_xero_id, repointed_counts,
  // quote_repushes, moved_children, resumed, tombstoned, loser_xero_contact }`.
  // Emitted from `api-cloudrun/src/services/organizationMerge.ts`.
  "organization_merged",
  // An operator merged one contact into another: every reference moved to the
  // survivor and the removed record was deleted, so this record is what says
  // where it went. Uids and counts only, never a name or an address.
  // `{ uid_contact (the survivor), uid_contact_removed, moved_counts, resumed }`.
  // Emitted from `api-cloudrun/src/services/contactMerge.ts`.
  "contact_merged",
  // The same for one saved destination merged into another.
  // `{ uid_destination (the survivor), uid_destination_removed, moved_counts }`.
  // Emitted from api-cloudrun/src/services/destinationMerge.ts (written with this).
  "destination_merged",
  "item_path_invariant_failed",
  // An `order.invoices[]` entry disagreed with the invoice document and was
  // converged. `source:"writer"` = a CFS service write repaired a ref a
  // *change*-gated fan-out would have skipped; `source:"backstop"` = the
  // eventarc reconciler repaired one, which in steady state means something
  // wrote `invoice.status` outside a CFS service (a `scripts/repair-*.ts`) or
  // `createSettlement` crashed between its invoice CAS and its order fan-out.
  // Steady-state `backstop` volume IS the bug report — alerted on in
  // `infra/observability/vmalert/rules-vlogs.yml`. `{ order_uid, invoice_uid,
  // source, status_from, status_to, number_changed }`. Emitted from
  // `api-cloudrun/src/lib/orderInvoiceMirror.ts`'s two callers in api-cloudrun
  // (`services/orderInvoiceMirror.ts`, `services/invoices.ts`). api#453.
  "order_invoice_mirror_repaired",
  // A discovery mirror on an initiator (one-document-model ruling 32, 6e-0a)
  // disagreed with the document that names it and was converged:
  // `order.credit_notes[]`, `purchase.bills[]` or `purchase.credits[]`, the
  // twins of `order_invoice_mirror_repaired`. `source:"backstop"` = the eventarc
  // reconciler repaired one a writer missed or a script wrote raw, which in
  // steady state IS the bug report; `source:"repair"` = the repair script. A
  // writer's own post-commit converge is NOT logged here (adding the entry is
  // its normal path); its propagation record reports it. `{ mirror, uid_initiator, uid_source,
  // source, status_from, status_to, number_changed, added }`. Emitted from
  // `api-cloudrun/src/services/docRefMirrors.ts`.
  "document_ref_mirror_repaired",
  // A denorm cascade resolved its target ids OUTSIDE its transaction (so the
  // collection leaves `contended_ranges` — api-cloudrun#423) and then re-scanned
  // after committing to repair anything that scan could not have seen. Emitted
  // once per converge pass that found a straggler; SILENT when it found none,
  // which is the steady state. `still_appearing` non-empty escalates to `warn`
  // and means ids kept arriving through the repair — the source is being written
  // continuously and another round would not converge either.
  // `{ tx_name, source_doc_id, repaired_counts, written_counts, still_appearing }`.
  // Emitted from `api-cloudrun/src/lib/cascadeScan.ts` in api-cloudrun.
  "cascade_converged",
  "location_cascade_skip",
  // A resync repointed a uid-drifted location doc. A drift signal, logged and
  // not thrown. `{ location_id, uid_product, reason, expected_decrement }`; the
  // one live emitter is `api-cloudrun/src/services/resyncLocationQuantities.ts`,
  // which sends `reason: "resync_repoint"`, `expected_decrement: 0`, and
  // `uid_product: "resync_all"` on a whole-catalog resync. (The name records an
  // older emitter that reversed a transaction's previous version out of a
  // location doc. That path no longer logs this msg.)
  "location_reversal_skip",
  // A location doc's `products[].quantity` went negative after a reversal —
  // only possible if its stored base was already drifted. Detector for the drift
  // `resyncLocationQuantities` repairs; does not throw. `{ location_id,
  // uid_product, quantity }`. Emitted from `api-cloudrun/src/lib/movementApplier.ts`
  // (`warnOnNegativeLocationQuantities`).
  "location_quantity_negative",
  "stock_recalc_item_added",
  "stock_recalc_item_modified",
  "stock_recalc_item_removed",
  "stock_recalc_items",
  "stock_recalc_status_changed",
  // A product is oversold at some instant — `worstStockAvailability` over the
  // rebuilt `stock/{P}` projection reports `quantity_available < 0`. This is the
  // **operator advisory** half of the oversell policy (api-cloudrun#510 P4): the
  // operator, order and CRMS paths deliberately never refuse a claim (#424 —
  // shortage is the intended signal, and a refusal on the CRMS webhook is a 400
  // to something that retries forever), so this is what records the fact instead
  // of blocking it.
  //
  // Emitted **post-commit from the rebuild**, not from a pre-write gate, and that
  // is a cost decision worth keeping: the rebuild already holds the projection,
  // so the check is arithmetic on a document in hand — zero extra reads — while a
  // pre-write gate would add two queries per product to every order write (~61
  // products on the largest live order, on a request already measured at ~5.5 s —
  // api-cloudrun#508). Post-commit is also the more accurate of the two, since it
  // sees the state that actually landed.
  //
  // `{ product_uid, quantity_held, quantity_booked, quantity_out_of_service,
  // quantity_available, since, reason }`, at `warn`. `since` is the ISO instant
  // the worst point opens, or null when open-ended entries alone carry it.
  // Emitted from `api-cloudrun/src/services/stockSummaryRebuild.ts` in api-cloudrun.
  "stock_oversold",
  // An invoice's `replacement` lines bill more units of a lost/damaged
  // `out-of-service` record than it holds — what this invoice bills plus what
  // every other non-void invoice already bills exceeds the record's billable
  // units. **ADVISORY, not a refusal** (api-cloudrun#1147, decision 11 of the
  // order-edit custody plan): the invoice saves, the response carries the same
  // warning, and this line is the durable trail. `{ invoice_uid,
  // uid_out_of_service, billing_here, billed_elsewhere, quantity }`, at `warn`,
  // one line per over-billed record. Emitted from
  // `api-cloudrun/src/lib/replacementBilling.ts`.
  "oos_overbilled",
  // A booking write asked to take more units off the shelves than they hold,
  // and the server moved what they hold instead of refusing (api-cloudrun
  // `clampToShelves`). **ADVISORY**: the response carries `shelf_shortfalls`
  // and the operator is told; this line is the durable trail. One line per
  // request, at `warn`: `{ uid_orders, shelf_shortfalls: [{ uid, uid_product,
  // requested, moved }] }`. A product whose ledger holds 0 is usually a count
  // that was never received, not stock that is gone.
  "checkout_shelf_shortfall",
  // A BACKDATED custody step left the product's shelf history short: at
  // `as_of` the record holds `shortfall` fewer in-service units on shelves than
  // the steps need (`firstShelfShortfall`, `@cfs/core/utils/journal`).
  // **ADVISORY** (backdated-custody ruling 1): today's count is fine, so the
  // write lands and the response carries `history_shortfalls`; this line is the
  // durable trail of a missing earlier fact (a purchase, receipt or return).
  // One line per product, after commit, at `warn`: `{ uid_product, as_of,
  // shortfall }` plus the lever's document, `uid_fulfillment` on the outbound
  // lever and `uid_purchase` on the inbound one (a receipt's uid is its
  // purchase's). Emitted from api-cloudrun's custody lever.
  "custody_history_shortfall",
  // A booking PUT on an operator route sent an absolute breakdown whose delta
  // `decomposeCustodyDelta` (`@cfs/core/utils/custody`) could not pair into
  // custody rules — a change the journal records nothing for. **SHADOW, not a
  // refusal** (custody-actions plan P2): the write still lands, and this line
  // settles by measurement whether any live path sends one before the api starts
  // refusing them. `{ route, uid_booking, order_uid, booking_type, prev, next,
  // residue }`, at `warn`, where `prev`/`next` are the five fulfillment keys and
  // `residue` is the falls and rises no rule paired. Emitted from api-cloudrun's
  // booking lever.
  "custody_delta_unmatched",
  // A substitution already stored on a fulfillment whose custody the order's
  // booking reconcile could NOT move (stock campaign decision 1): X holds units
  // past prepped, or tracked prepped units, so X keeps its custody and Y
  // reserves fresh. The picker's own write refuses such a substitution, so this
  // fires only for one stored before that refusal or raced past it. `{ uid_order,
  // uid_booking, reason }`, at `warn`, where `reason` is core
  // `substitutionCapacity`'s refusal. Emitted from api-cloudrun's order writers.
  "substitution_custody_kept",
  // Fulfillment picker accepted a quantity edit on a `custom-*` line
  // item. Custom uids regenerate on the next CRMS opportunity sync, so
  // the override is lossy — this is the explicit warning trail. Emitted
  // from `api-cloudrun/src/services/fulfillmentEdits.ts` in api-cloudrun.
  "fulfillment_custom_item_qty_override",
  // 🔴 The order → fulfillment sync REFUSED to compute an items patch because it
  // was not handed the order's full booking set, and the freeze predicate is
  // fed from those bookings. Fail-closed: the stored `items` are left exactly as
  // they are rather than rewritten unfrozen.
  //
  // ⚠️ **The two failure directions are not symmetric, which is why this is a
  // `warn` and not an error.** Leaving the projection stale is recoverable — the
  // divergence audit finds it and
  // `api-cloudrun/scripts/repair-fulfillment-projection.ts` re-derives it.
  // Rewriting a picked row destroys a warehouse worker's count, which nothing
  // recovers. So the sync declines and says so. See api-cloudrun#880.
  //
  // `{ order_uid }`. Emitted from `api-cloudrun/src/lib/orderFulfillmentSync.ts`
  // in api-cloudrun. A caller that legitimately has no bookings — a `draft` or
  // `canceled` order — passes `bookingsComplete: true` with an empty map and
  // does NOT reach this.
  "fulfillment_sync_items_skipped_no_bookings",
  // An order edit was refused on one or more fulfillment rows because custody
  // had moved — `hasCustodyHistory` from `@cfs/core/utils/bookings`
  // is true, so the quantity is a physical fact about where the goods are
  // rather than a plan the order may restate.
  //
  // ⭐ **This is the answer to "why didn't my order change reach the picker",
  // and without it that question has no trail at all.** The refusal is correct
  // and silent by construction: the patch simply omits those rows, so nothing
  // else in the record distinguishes "custody held it" from "nothing changed".
  //
  // `{ order_uid, frozen_row_count }`, at `info` — a routine, expected outcome
  // on any order a warehouse has started, not a degradation. Emitted from
  // `api-cloudrun/src/services/orders.ts` in api-cloudrun.
  "fulfillment_sync_frozen_rows",
  // One recurrence threw while the nightly sweep advanced its horizon
  // (api-cloudrun#549 D6-B). `materializeHorizonAll` absorbs the throw and
  // carries on — correct, because `recurrence-horizon-nightly` retries the
  // WHOLE sweep (`retry_count = 3`) and a 5xx would redo every recurrence that
  // had just succeeded. The retry unit and the failure unit are different sizes.
  //
  // ⚠️ **The swallow was SILENT until this arm existed**: `services/recurrences.ts`
  // imported no logger at all, the handler returns 200 unconditionally, and the
  // only trace was an `errors` count in a response body nothing reads. So
  // `retry_count = 3` is dead config for this failure mode and a recurrence could
  // stop advancing EVERY NIGHT, FOREVER, with nothing errored, logged or alerted.
  // The alert (`RecurrenceHorizonFailed`) groups by `recurrence_uid`, because
  // "one failed once" and "the same one has failed for a month" are the same
  // count and completely different incidents.
  //
  // `{ recurrence_uid, error_name, error_message, error_stack }`, at `error`.
  // Emitted from `api-cloudrun/src/services/recurrences.ts` in api-cloudrun.
  "recurrence_horizon_failed",
  // A document PRICED on a `(jurisdiction × item type)` tax cell whose REVIEW
  // window had run out — the engine fell forward to the most recent version at
  // or before the document's instant and said so (`UnreviewedTaxWarning` in
  // `@cfs/core/utils/taxes`). api-cloudrun#618.
  //
  // ⚠️ **An unreviewed rate is not a known-wrong one** (owner): what lapsed is
  // the confirmation, not the number, and most renewals change nothing. This is
  // a prompt to look, which is why it is a `warn` and why nothing is blocked.
  //
  // ⚠️ **This replaced `tax_expired_skipped`, and the rename is the design
  // change.** That record meant "a write was REFUSED and ACKed", because the
  // engine used to throw. The throw was an outage: a document resolves the
  // catalog at its own instant, and for an ORDER that instant is the earliest
  // DELIVERY START — a future date — so a finite `applied_to` refused every
  // booking past it rather than scheduling a review. Nothing is refused now.
  //
  // `warn`, not `error`: the document priced, the money is what an open-ended
  // window would have produced, and the remedy is an operator confirming a rate
  // that is probably unchanged. `tax_expiry_check` (integration archetype) is the standing-condition
  // record `TaxExpired` escalates on; this one names the DOCUMENT that used the
  // stale rate, which is what makes the blast radius answerable after the fact.
  //
  // One record per CELL, not per line — core dedupes, because a 61-line order
  // resolving one lapsed cell would otherwise bury the surface it is reported
  // on. `{ order_uid | invoice_uid | product_uid | crms_id, operation,
  // jurisdiction, item_type, tax_uid, tax_name, rate, expired_at, as_of }`.
  "tax_priced_on_unreviewed_rate",

  // An order→invoice sync would have moved an ISSUED, Xero-linked invoice to an
  // organization with a different Xero ContactID, and did not (api-cloudrun#890,
  // G14). Owner ruling 2026-09-15: whether Xero accepts a contact change on an
  // AUTHORISED invoice could not be settled by a read, so the invoice keeps its
  // organization and moving it is a deliberate operator act. Drafts and unlinked
  // invoices follow; a same-uid snapshot update (same ContactID) still flows.
  //
  // `info`, not `warn`: the sync did what the ruling says. The record exists so
  // the kept organization is findable rather than silent.
  //
  // `{ operation, invoice_uid, invoice_number, order_uid, kept_organization_uid,
  // order_organization_uid }`.
  "invoice_sync_organization_kept",

  // A document was written whose destination DIVIDERS and destination PAIRS
  // could not be joined — `assignDestinationPairUids` (`@cfs/core/utils/orders`)
  // left a divider with no pair, or a pair no divider names.
  //
  // Under the pair-uid model `destinations[i].uid` IS the divider's uid, so an
  // unjoined row is a row nothing can address: no line reaches that pair
  // through `item.path`, and no divider names it. The write still lands during
  // the expand window (the pair is given a minted uid so the array stays
  // well-formed), which is exactly why it has to say so — the alternative is a
  // document that looks complete and prices a section at a jurisdiction nobody
  // stated.
  //
  // ⚠️ **This is the FIRST instrument that has ever looked at that join.**
  // `uid_delivery` is client-authored on all four write surfaces and the only
  // server-side minting writes the PAIR's endpoint, never the divider's — so a
  // request could set the two to different values, at create or update, on
  // either document, with no error. Measured 2026-08-25: 0 of 2,981 stored
  // documents are unjoined, the single exception being invoice #2241 (1
  // divider, 2 pairs), which is a known pre-existing defect.
  //
  // `warn`, not `error`: nothing here can decide what the operator meant, and
  // refusing the write is Phase 4's job — once the corpus is backfilled the
  // biconditional becomes a `validateBeforeWrite` invariant and this record
  // becomes the thing that should already have gone quiet.
  //
  // `{ collection, doc_uid, operation, orphan_pairs, orphan_dividers }`.
  "destination_pair_unjoined",
  // A short close cut units a buy line's landed cost was spread over, so part
  // of it can never reach the cost basis through a receipt (api-cloudrun#1227,
  // ruling 6). The close proceeds and the remainder is DERIVED
  // (`strandedLandedCents`, `@cfs/core/utils/purchases`), never stored; this
  // record is how it gets noticed until depreciation re-bases it
  // (api-cloudrun#1388). `warn`. `{ uid_purchase, uid_product, stranded_cents }`.
  "purchase_landed_cost_stranded",
] as const;

/** Discriminated msg union for Domain-archetype log records. */
export type DomainEventMsg = (typeof DOMAIN_EVENT_MSGS)[number];

/** Structured log entry for any domain-aggregate lifecycle event. */
export interface DomainEventLogRecord {
  level: LogLevelType;
  msg: DomainEventMsg;
  ts: string;
  /**
   * The order a record is about. The `uid_{descriptor}` spelling is the
   * convergence target for every log reference (the same rule the stored
   * schemas follow); `user_id`, `request_id` and `trace_id` are the documented
   * exceptions.
   */
  uid_order?: string;
  /**
   * @deprecated Use {@link uid_order}. Still declared so the alert bridge can
   * read both spellings while emitters move; removed (with the bridge) 90 days
   * after the api release that renames the last emitter.
   */
  order_uid?: string;
  invoice_uid?: string;
  /** The product a record is about. `location_*` and `stock_*` msgs carry it. */
  uid_product?: string;
  /**
   * @deprecated Use {@link uid_product}. Still declared for the alert bridge
   * (`StockPhysicallyOversold` keys on it); removed with {@link order_uid}.
   */
  product_uid?: string;
  organization_uid?: string;
  /** `contact_merged` — the contact that remains. */
  uid_contact?: string;
  /** `contact_merged` — the contact that was merged away and deleted. */
  uid_contact_removed?: string;
  /** `destination_merged` — the destination that remains. */
  uid_destination?: string;
  /** `destination_merged` — the destination that was merged away and deleted. */
  uid_destination_removed?: string;
  /** `contact_merged`, `destination_merged` — documents written, by collection. */
  moved_counts?: Record<string, number>;
  /** `contact_merged` — this request finished a merge an earlier one started. */
  resumed?: boolean;
  /**
   * The recurrence a record is about. Declared rather than left to the index
   * signature below: it is CALLER-supplied, and the #22 ruling is that a
   * caller-supplied field earns a declaration whatever `[key: string]: unknown`
   * would tolerate. ⚠️ The declaration buys type-safety and discoverability on
   * this name only — `recurrence_uidd` still compiles, because the index
   * signature admits any name. Deleting that signature is the real fix and is
   * not this field's to make.
   */
  recurrence_uid?: string;
  document_path?: string;
  request_id?: string;
  method?: string;
  path?: string;
  route?: string;
  user_id?: string;
  trace_id?: string;
  span_id?: string;
  /**
   * `order_invoice_mirror_repaired` — the `order.invoices[]` status the mirror
   * converged FROM and TO. ⚠️ **Nullable, not merely optional**: the emitter
   * writes `converged.status_changed?.from ?? null`, so a repair that changed
   * the number but not the status carries an explicit `null` rather than an
   * absent key.
   */
  status_from?: string | null;
  status_to?: string | null;
  /**
   * `stock_oversold` — the PEAK-instant figures, not a window's. A negative
   * `quantity_available` here is a physical impossibility (more units out at one
   * instant than exist), which is why the alert is keyed on it and not on the
   * far larger set a window-based comparison would flag.
   */
  quantity_held?: number;
  quantity_available?: number;
  /**
   * `document_ref_mirror_repaired` — which discovery mirror moved: the
   * initiator collection and its object-array field.
   */
  mirror?: "orders.credit_notes" | "purchases.bills" | "purchases.credits";
  /** `document_ref_mirror_repaired` — the initiator (order or purchase) whose mirror moved. */
  uid_initiator?: string;
  /** `document_ref_mirror_repaired` — the credit note, bill or supplier credit the entry mirrors. */
  uid_source?: string;
  /** `purchase_landed_cost_stranded` — the purchase whose line was closed. */
  uid_purchase?: string;
  /** `purchase_landed_cost_stranded` — the landed cents no receipt can now price. */
  stranded_cents?: number;
  /** `custody_history_shortfall` — the fulfillment whose outbound lever wrote the steps. */
  uid_fulfillment?: string;
  /** `custody_history_shortfall` — the first instant the request left short. */
  as_of?: string;
  /** `custody_history_shortfall` — the most units short at any instant from `as_of` on. */
  shortfall?: number;
  [key: string]: unknown;
}

/** Zod schema for {@link DomainEventLogRecord}. */
export const DomainEventLogRecordSchema: z.ZodType<DomainEventLogRecord> = z.object({
  ...baseLogFields,
  msg: z.enum(DOMAIN_EVENT_MSGS),
  uid_order: z.string().optional(),
  /** @deprecated Use `uid_order`. */
  order_uid: z.string().optional(),
  invoice_uid: z.string().optional(),
  uid_product: z.string().optional(),
  /** @deprecated Use `uid_product`. */
  product_uid: z.string().optional(),
  organization_uid: z.string().optional(),
  uid_contact: z.string().optional(),
  uid_contact_removed: z.string().optional(),
  moved_counts: z.record(z.string(), z.number()).optional(),
  resumed: z.boolean().optional(),
  store_uid: z.string().optional(),
  recurrence_uid: z.string().optional(),
  document_path: z.string().optional(),
  status_from: z.string().nullable().optional(),
  status_to: z.string().nullable().optional(),
  quantity_held: z.int().optional(),
  quantity_available: z.int().optional(),
  mirror: z.enum(["orders.credit_notes", "purchases.bills", "purchases.credits"]).optional(),
  uid_initiator: z.string().optional(),
  uid_source: z.string().optional(),
  uid_purchase: z.string().optional(),
  stranded_cents: z.int().optional(),
  uid_fulfillment: z.string().optional(),
  as_of: z.string().optional(),
  shortfall: z.int().optional(),
}).passthrough().meta({ title: "DomainEventLogRecord" });
