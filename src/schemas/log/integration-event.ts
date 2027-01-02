/**
 * External-integration archetype — file storage (R2), DMARC ingest,
 * Eventarc dispatch, Trello sync, devReplica mirror,
 * generic sync orchestration, geocoding via Mapbox, and other small
 * pipelines that don't warrant a per-service archetype.
 *
 * **PII posture**: `geocoding_failed` historically passed Mapbox payload
 * fragments that can contain street addresses — handled by Tier 2
 * (`billing_address` denylist key) when the field is named that way, and
 * by Tier 3 free-text scrub for `error_message`. No PII tags at the
 * schema level today.
 */

import { z } from "zod";
import { baseLogFields, type LogLevelType } from "./base.ts";

/** Msg literals this archetype absorbs. */
export const INTEGRATION_EVENT_MSGS = [
  // RETIRED with Uploadcare (api-cloudrun#1643): nothing emits these. They stay
  // until the last stored record ages out; api-cloudrun's `logRecordCoverage`
  // holds the `droppableAfter` date.
  "uploadcare_file_not_found",
  "uploadcare_orphan_batch_failed",
  "uploadcare_orphan_cleanup_failed",
  "uploadcare_orphan_sweep_completed",
  // The R2 file store. `file_link_minted` and `file_deleted` carry who asked;
  // no record carries a signature.
  "file_store_put_failed",
  "file_store_delete_failed",
  "file_not_found",
  "file_link_minted",
  "file_link_refused",
  "file_deleted",
  // A deleted file the purge task can never remove. The task answers 200, since a
  // retry would meet the same record, so this line is what the alert reads.
  "file_purge_failed",
  // Deleted files the purge task lost. Emitted on EVERY run, clean ones included:
  // the alert reads `overdue` as a state. The `_failed` twin is the sweep itself.
  "deleted_file_sweep",
  "deleted_file_sweep_failed",
  // Product photos. `doc_id` is the original's file.
  //
  // `image_processing_failed` is a photo the image service will never process, with
  // its refusal code in `reason`. `image_publish_failed` is a master that is gone for
  // good. Both tasks answer 200, since a retry would fail the same way.
  // `image_takedown_failed` is a takedown given up on: the photo is still PUBLIC.
  "image_processed",
  "image_processing_failed",
  "image_publish_failed",
  "image_takedown_failed",
  // Photos whose processing task was lost (`stuck`). Emitted on EVERY run, zeros
  // included: the alert reads it as a state. The `_failed` twin is the sweep itself.
  "image_sweep",
  "image_sweep_failed",
  "dmarc_report_ingest_failed",
  "dmarc_report_processor_run",
  "eventarc_duplicate_event",
  "eventarc_processed",
  // The activity feed's capture branch (manager's `/activity`).
  // A PAIR, and both halves are needed for
  // the same reason the org-tree watch above emits two: the feed is silent when
  // it decides not to write, so "captured nothing today" and "the branch never
  // ran" are indistinguishable from `activity_captured` alone.
  //
  // `activity_captured` carries `activity_id` (the deterministic row id) beside
  // `collection` + `doc_id`, so a row in the manager can be traced back to the
  // Eventarc delivery that minted it. `activity_skipped` carries `reason` — the
  // short token `captureActivity` returns (`no_actor_on_document`,
  // `no_meaningful_change`, `no_correlation_key`, `event_asserts_no_state`),
  // which is what makes the two capture filters countable instead of inferred.
  //
  // ⚠️ **`collection_not_in_feed` is deliberately NOT emitted** — the route
  // gates on `isFeedCollection` before calling capture at all, and that skip is
  // already countable off `eventarc_processed`'s own `collection` field. An arm
  // for it would add ~1,300 records/day that say only "bookings is not in the
  // feed", which has been true since the filter was written.
  //
  // Both emit at `debug`, so prod (`LOG_LEVEL=info`) drops them: the pair is a
  // dev-and-incident instrument, and unconditional `info` here would undo
  // exactly the volume decision `eventarc_processed`'s threshold above made.
  "activity_captured",
  "activity_skipped",
  // The new feed (`feed-entries`). `feed_entry_not_written` is a save that landed
  // with no entry, at `error`: the save is never refused for it, so this line is
  // the only sign. `feed_entry_failed` is an entry closed with its changes
  // unrecorded. Both carry ids and a `reason`, never an error's text.
  "feed_entry_not_written",
  "feed_entry_failed",
  // The entries still waiting past their hour (`stuck`) and those closed as failed
  // in the last day (`failed`), and how many the run recovered (`repaired`).
  // Emitted on EVERY run, zeros included: the alert reads it as a state.
  "feed_entry_sweep",
  "feed_entry_sweep_failed",
  "trello_locked",
  "trello_newer_update_detected",
  "trello_no_new_updates",
  "trello_queue_error",
  "mirror_deleted",
  "mirror_failed",
  "mirror_set",
  "mirror_set_failed_terminal",
  "mirror_set_queue_failed",
  "mirror_skipped_stale",
  "dns_record_check",
  "dns_record_check_resolve_failed",
  "location_integrity_check",
  "location_integrity_check_failed",
  // The nightly net under api-cloudrun#723: a stock-bearing order line whose
  // booking does not exist, so its units read as available. One emission per
  // finding and SILENT when clean, so any occurrence is real — which is why the
  // `_failed` twin is not optional. A detect-only sweep whose read throws is
  // otherwise indistinguishable from a clean run, and "nobody would know either
  // way" is the defect it exists to remove, not a smaller version of it.
  // Reuses `invariant` / `doc_id` / `detail` from the location-integrity block
  // rather than minting order-shaped fields: the alert groups on exactly those
  // three, so a new detector needs no new rule.
  "order_projection_check",
  "order_projection_check_failed",
  // The org-tree invariant watch (api-cloudrun#803). `auditTree`'s arms over
  // the whole `organizations` corpus, on a schedule instead of when a person
  // happens to type the script — arm 9 (`shared xero_id`) went red twice and
  // was found by hand both times, the second standing FOUR DAYS while every
  // CFS-side Xero rename push for that department was silently refused.
  //
  // Two emissions per run, and both are needed:
  //   - one record per finding, carrying `invariant` (the ARM NAME) + `doc_id`
  //     + `detail`, so the alert says WHICH invariant broke and on which node.
  //     A bare count cannot distinguish `9 — shared xero_id` from a schema
  //     refusal, and those want completely different remediation.
  //   - one summary per run carrying `checked`, emitted on EVERY run including
  //     clean ones — because `checked: 0` and a clean corpus read identically
  //     otherwise, and because an absence rule needs a heartbeat to miss.
  //
  // Reuses `invariant` / `doc_id` / `detail` and the scheduled-watch counters
  // rather than minting organization-shaped fields, for the reason the
  // order-projection block above gives: the alert groups on exactly those, so
  // a new detector needs no new rule. ⚠️ In particular there is deliberately
  // no `organization_uid` — #803's own text asks for one, and a rule grouping
  // on a field its arm does not declare fails `alertRuleContract`.
  "organization_tree_check",
  "organization_tree_check_failed",
  // The product component-graph watch (api-cloudrun#657). The organization-tree
  // shape exactly, for the same reasons: one record per DEFECT finding carrying
  // `invariant` (the audit bucket) + `doc_id` + `detail`, and one summary per
  // run carrying `checked`, emitted on every run so `checked: 0` and silence are
  // both visible. No new fields — the alert groups on the reused ones.
  "component_graph_check",
  "component_graph_check_failed",
  // The denorm-freshness watch (api-cloudrun#818): does every copied name,
  // address and contact still match its source? The component-graph shape, with
  // `invariant` the detector ROW, so one alert covers one row. No new fields.
  "denorm_freshness_check",
  "denorm_freshness_check_failed",
  // The access-copy watch (api-cloudrun's daily access-copy sweep, the
  // customer-access plan). The organization-tree shape exactly: one `warn` per
  // finding carrying `invariant` (copy wider than rows, copy narrower than
  // rows, row names a dead role, row names a tombstoned node) + `doc_id` +
  // `detail`, one summary per run carrying `checked`, and `_failed` at `error`
  // only when the sweep itself fails. It is the only detector for a writer that
  // bypasses `stageAccessChange`.
  "access_copy_check",
  "access_copy_check_failed",
  // The backstop under the DEFERRED stock rebuild (api-cloudrun#358). The
  // rebuild's enqueue is post-commit and therefore not transactional with Firestore,
  // so a crash or an exhausted retry budget leaves a summary stale with nothing
  // scheduled to fix it. Steady state is `repaired: 0` — a non-zero count is a bug
  // report about a writer, not routine maintenance, which is why the emission
  // escalates to `warn` on any repair at all rather than reporting volume at info.
  "stock_summary_sweep",
  // The 15-minute state record under the settlement projection
  // (api-cloudrun#546). Emitted on EVERY run including clean ones, because the
  // question the alert asks is "is the projection still a fold of its journal",
  // and a rule that counted complaint-events could not tell a clean run from a
  // run that never happened.
  //
  // Steady state is `drifted: 0`. Non-zero is a bug report about a WRITER — a
  // journal row whose projection never landed — and it does not self-heal:
  // `syncXeroSettlement` skips its projection write when no delta moved, which
  // is exactly the case for a row already in the journal. 120 prod invoices sat
  // that way undetected until 2026-08-20.
  "settlement_totals_sweep",
  // The daily state record under the `bookings` projection (api-cloudrun#920,
  // stock campaign P3). Bookings are built inside `updateOrder`'s transaction and
  // NOT by the order-write fan-out, so any write that bypasses `updateOrder`
  // leaves them stale with nothing to notice. Two oracles on one run, kept
  // apart for the reason `settlement_totals_sweep`'s are — their remedies differ:
  //   - `drifted`: bookings a no-op recompute of their order would change on a
  //     PLAN field (quantity, dates, status, breakdown, leg), plus the ones it
  //     would create or delete. The remedy is a recompute.
  //   - `unreproduced`: bookings the movement journal does not reproduce, and
  //     orphaned movements leaving custody nothing holds. The stored breakdown
  //     wins, so the remedy is never a recompute: it is a bug report about a
  //     writer that skipped the journal.
  // `failed` counts orders whose recompute threw. Emitted on EVERY run including
  // clean ones, so the alert reads STATE. Report only: nothing is repaired.
  "booking_drift_sweep",
  // The state check over Illinois' published tax rates (api-cloudrun#600).
  // Emitted on EVERY run including clean ones, for the reason the two sweeps
  // above are: an alert that counted complaints could not tell a matching
  // corpus from a job that stopped running, and this one guards a rate CFS
  // bills against.
  //
  // ⚠️ Its subject is an EXTERNAL publication, not CFS's own data, which makes
  // the failure mode different from a sweep's: the source is a fixed-width file
  // with no published byte offsets and no versioning, so a layout change looks
  // exactly like "no rate moved". `divergent: 0` is only meaningful beside
  // `checked: 4` — a run that parsed nothing must report `checked: 0` and be
  // alerted on, never reported clean.
  //
  // Steady state is `divergent: 0, pending: 0`. Non-zero `divergent` means CFS
  // is billing a rate Illinois does not publish; non-zero `pending` means a
  // change is dated and not yet applied, which is the case that gives an
  // operator lead time instead of a back-dated repair.
  "il_tax_rate_check",
  // The daily state record over the tax catalog's own expiry (api-cloudrun#618).
  // Emitted on EVERY run including clean ones, for the reason the sweeps above
  // are: a rule counting complaints cannot tell a healthy catalog from a job
  // that stopped running.
  //
  // ⚠️ **It is the COMPLEMENT of `il_tax_rate_check`, not a duplicate.** That
  // one diffs CFS's rates against Illinois' published file and covers 29.9% of
  // the tax CFS collects with zero human input. It cannot reach Chicago Rental
  // Tax — 70.1% of all tax ever collected — because the 15% is the City of
  // Chicago lease transaction tax and is published in no machine-readable form.
  // Detection cannot reach the 70%; an expiry can, at the cost of two operator
  // review sessions a year.
  //
  // Steady state is `expired: 0`. Non-zero `expired` is BOTH a money-path defect
  // and an order-taking outage — the pricing engine refuses an expired cell
  // rather than billing it at zero — so it alerts at critical.
  // `expiring_soon` is the lead-time signal and alerts at warning.
  // `{ checked, expiring_soon, expired, sample }`.
  "tax_expiry_check",
  "sync_collection_completed",
  "sync_collection_skipped",
  "sync_started",
  // `{ error_message }` — the `cache-geocodes` write failed. The geocode itself
  // already succeeded and is returned, so this never fails a request; it is here
  // because a persistently failing cache write turns every geocode into a live
  // Mapbox call.
  "geocode_cache_write_failed",
  // `{ query, poi_query, mapbox_id }` — the address arms missed and the
  // POI-by-name fallback answered. `query` is the address as asked, `poi_query`
  // the venue-name form. Info, not a warning: it is the fallback working.
  "geocode_poi_fallback",
  // Two emitters, distinguishable by `reason`, and two records for one event is
  // intended — the library one names the MECHANISM, the caller one names the
  // BUSINESS CONTEXT.
  //
  //  - `lib/geocode.ts`: `{ reason: "no_place_agreement", rejected_arms,
  //    queried_city, feature_city }` (api-cloudrun#675). Emitted ONCE, at the
  //    terminal throw, and only when an arm answered and was REFUSED for
  //    disagreeing with the query about where it is — never per arm, because a
  //    refusal a later arm rescued is not a failure, and never on a plain miss.
  //    ⚠️ Postcodes are deliberately absent: `CacheGeocodesSchema` tags
  //    city/region/country `pii: "none"` and leaves postcode under the
  //    object-level `mask`, and this record mirrors that.
  //  - the callers (`services/orders.ts`; `services/webhooks/opportunity.ts` was
  //    the other, and is deleted):
  //    `{ error_message, crms_id? }` and NO `reason` — the full address is in
  //    `error_message`. Each then writes `address_coordinates = null`, which is
  //    the whole reason a refusal can end at the same throw as a miss without
  //    any caller changing.
  "geocoding_failed",
  "user_name_cascade_batch",
  "customer_linking_failed",
  // Operational alerts (`GET /alerts`, `api-cloudrun/.claude/plans/alerts-in-manager.md`).
  // `alert_fetch_failed` is Alertmanager unreachable or answering badly — the
  // route then 503s rather than serving an empty list. The two dismissal
  // records carry who through the request context's `user_id`, never a name.
  // A refused webhook has no record of its own: the request summary already
  // carries its 401.
  "alert_fetch_failed",
  "alert_dismissed",
  "alert_dismiss_undone",
] as const;

/** Discriminated msg union for Integration-archetype log records. */
export type IntegrationEventMsg = (typeof INTEGRATION_EVENT_MSGS)[number];

/** Structured log entry for any external-integration event. */
export interface IntegrationEventLogRecord {
  level: LogLevelType;
  msg: IntegrationEventMsg;
  ts: string;
  service?: string;
  document_path?: string;
  request_id?: string;
  method?: string;
  path?: string;
  route?: string;
  user_id?: string;
  trace_id?: string;
  span_id?: string;
  /** `geocode_poi_fallback`: the address an operator typed. Masked. */
  query?: string;
  /** `geocode_poi_fallback`: the place name searched for instead. Masked. */
  poi_query?: string;
  /**
   * Convergence lag in milliseconds — **source commit → cascade complete**.
   *
   * Emitted by `eventarc_processed` only (api-cloudrun `routes/eventarc.ts`),
   * as `Date.now() - Date.parse(ce-time)`. It is the only convergence latency
   * this system records, and it is what campaign Tier 2 #22 exists to collect:
   * without it, *"how stale may a denorm legitimately be before it is a bug?"*
   * has no answer and every async repair's SLA is a guess.
   *
   * ⚠️ **Not handler duration.** `msg:"request"` already carries that for the
   * same events and it answers a different question. ⚠️ **Absent rather than
   * zero** when `ce-time` is missing or unparseable — a zero would sit in the
   * distribution as a real, impossibly-fast convergence.
   *
   * ⚠️ **DECLARED HERE ON PURPOSE, rather than riding `.passthrough()`.** The
   * first cut of #22 leaned on the index signature below. Openness on this
   * record is meant for what the LOGGER merges from AsyncLocalStorage; a
   * caller-supplied field earns a declaration — the same argument §6b of the
   * propagation campaign made about `PropagationContext`, where 46 call sites
   * satisfied a "required" field through an index signature rather than because
   * of it.
   *
   * ⚠️ **Be precise about what this buys, because it is less than it looks.**
   * Measured, not assumed: `lag_ms: "5"` is a compile error (TS2322) and the
   * Zod arm rejects a negative — but **`lag_msec: 5` still compiles**, because
   * `[key: string]: unknown` below admits any name. So this declaration gives
   * type-safety and discoverability on the RIGHT name, and **no protection
   * against a misspelling**. The only fix for that is deleting the index
   * signature, which ~100 message types currently depend on — including this
   * record's own `collection`, `doc_id` and `operation`. Worth doing; not worth
   * smuggling into a two-week measurement.
   *
   * ✅ **Kept, and the measurement it was time-boxed for is taken**
   * (api-cloudrun#573, closed 2026-08-22). Prod, 7 days: p50 329 ms, p95
   * 1,131 ms, p99 1,912 ms, worst 23,279 ms, and 0.41% of records over three
   * seconds. `eventarc_processed` now emits at `info` only at or above 3,000 ms
   * (`LAG_INFO_THRESHOLD_MS`, api-cloudrun `api-cloudrun/src/routes/eventarc.ts`) and at
   * `debug` below it, so the field's volume no longer tracks workload — which
   * is what made keeping it cheap enough to stop arguing about.
   */
  lag_ms?: number;
  // ── Scheduled-watch counters ─────────────────────────────────────
  // `il_tax_rate_check`, `tax_expiry_check`, `settlement_totals_sweep`,
  // `stock_summary_sweep`, `organization_tree_check`, `component_graph_check`, `denorm_freshness_check`,
  // `booking_drift_sweep`. Each emits on EVERY run
  // including clean ones, so
  // these are the state an alert reads — not an event count.
  /** Cells / rows / ledgers examined this run. A `checked: 0` run is a finding. */
  checked?: number;
  /**
   * `il_tax_rate_check` — cells whose published rate disagrees with the catalog.
   * `booking_drift_sweep` — orders and purchases whose status, roll-up, custody
   * document's status or cards are not what their bookings say.
   */
  divergent?: number;
  /** `il_tax_rate_check` — cells whose change has not taken effect yet. */
  pending?: number;
  /** `tax_expiry_check` — cells past their review window / approaching it. */
  expired?: number;
  expiring_soon?: number;
  /**
   * `settlement_totals_sweep` — invoices whose stored projection disagrees.
   * `booking_drift_sweep` — bookings a recompute of their order would change.
   */
  drifted?: number;
  /**
   * `settlement_totals_sweep` — invoices the fold could not reproduce.
   * `booking_drift_sweep` — bookings (and orphaned ids) the movement journal does not reproduce.
   */
  unreproduced?: number;
  /** `settlement_totals_sweep` — carried #575 pins that no longer reproduce. */
  pins_stale?: number;
  /**
   * `settlement_totals_sweep` — retractions whose `amount_cents` no longer
   * equals the CURRENT amount of the row in `reverses`, i.e. a settlement was
   * REWRITTEN under its reverser (api-cloudrun#834). An oracle independent of
   * `drifted`, which compares the projection against the journal and is
   * therefore blind whenever both are wrong the same way. Carried scars are
   * pinned by exact figures, so the steady state is 0.
   */
  journal_scars?: number;
  /**
   * `settlement_totals_sweep` — invoices whose fold puts `amount_paid_cents`,
   * `amount_credited_cents` or `amount_void_cents` below zero. Each is a sum of
   * non-negative rows less its own retractions, so a negative one means a
   * retraction without a matching target. ⚠️ `amount_due_cents` is deliberately
   * NOT in this count: an over-credited invoice must stay negative.
   */
  negative_buckets?: number;
  /**
   * `stock_summary_sweep` — projections repaired / that failed to repair.
   * `booking_drift_sweep` — `failed` is orders whose recompute threw.
   */
  repaired?: number;
  failed?: number;
  /** `deleted_file_sweep` — files still stored past the day they were due to go. */
  overdue?: number;

  // ── DNS drift watch (`dns_record_check{,_resolve_failed}`) ────────
  /** The watched record's key, name and RR type. */
  record?: string;
  name?: string;
  kind?: string;
  /** Hash of what resolved, and of what was expected. */
  hash?: string;
  expected_hash?: string;
  /**
   * ⚠️ **The STRING `"true"` / `"false"`, not a boolean, and deliberately so.**
   * VictoriaLogs has no first-class boolean for log fields, so the
   * `DnsRecordDrift` rule's `filter drift:"true"` needs unambiguous semantics.
   * Typing this `boolean` would be the obvious-looking change that silently
   * empties that alert.
   */
  drift?: "true" | "false";

  // ── Location integrity watch (`location_integrity_check`) ─────────
  /** Which invariant the scan violated, on which document, and how. */
  invariant?: string;
  doc_id?: string;
  detail?: string;

  // ── File store (`file_*`) ─────────────────────────────────────────
  /** The object's key in the bucket. */
  file_key?: string;

  // ── Uploadcare orphan sweep (`uploadcare_orphan_sweep_completed`) ─
  /** Which corpus partition the run scanned (`prod`, `dev`, …). */
  partition?: string;
  files_scanned?: number;
  orphans_found?: number;
  deleted?: number;
  /** Orphans excluding the CI golden set — what the spike alert keys on. */
  orphans_excluding_golden?: number;
  /** Set when the anomaly breaker downgraded the run to report-only. */
  abort_reason?: string;
  /** Duplicate-filename displacement within the document-PDF set. */
  displacement_files?: number;
  displacement_groups?: number;
  displacement_group_names?: string[];

  // ── Shared across several integration msgs ────────────────────────
  /**
   * The LOGICAL Firestore collection. ⚠️ Not a Typesense physical index name —
   * that is `typesense_collection` on the typesense arm, and conflating the two
   * put 28 build names like `orders_v24_2ed14c9e` into this field until
   * 2026-08-24.
   *
   * ⚠️ **Still `string` rather than the plural-only subset of `CollectionName`,
   * which is what the campaign wants.** The narrowing needs a RUNTIME list for
   * the Zod side, and `core/tests/log-imports.test.ts` forbids a value import of
   * the schema barrel from `log/` — so the choice is a second hand-maintained
   * list (the drift this campaign exists to kill) or a design decision that
   * belongs with the rest of Phase 1. Measured helper: the corpus carries ZERO
   * singular collection values over 90 days in both envs, so the plural subset
   * does fit the data.
   */
  collection?: string;
  /** Why a best-effort step gave up — a short enum-ish token, not a message. */
  reason?: string;
  /**
   * `activity_captured` — the `activities` row id the capture wrote.
   *
   * Declared rather than left to the index signature below, per the `lag_ms`
   * argument: a caller-supplied field earns a declaration. ⚠️ Note what that
   * does and does not buy — `activity_id: 5` is a compile error, but
   * `activity_uid: "…"` still compiles, because `[key: string]: unknown`
   * admits any name. Discoverability and type-safety on the right name; no
   * protection against a misspelling.
   *
   * It is the DETERMINISTIC id (`hash48(collection|doc|actor|correlation)`), so
   * repeat deliveries of one Eventarc event log the same value — which is how a
   * redelivery is told from a second genuine edit.
   */
  activity_id?: string;
  /** `feed_entry_failed` — the entry. */
  uid_feed_entry?: string;
  /** `feed_entry_not_written` — the action that was not recorded. */
  feed_action?: string;
  /** `image_processed` — how long the image service took. */
  duration_ms?: number;
  /**
   * `feed_entry_sweep` — entries whose changes are still unrecorded an hour after the save.
   * `image_sweep` — photos asked to be processed that have no result.
   */
  stuck?: number;
  /** `dmarc_report_ingest_failed` — the Gmail message the report arrived on. */
  message_id?: string;

  // ── Operational alerts (`alert_*`) ────────────────────────────────
  /** Alertmanager's fingerprint of the alert dismissed. */
  fingerprint?: string;
  /** The alert's rule name. */
  alertname?: string;
  /** When the dismissal ends (Chicago offset form). */
  dismissed_until?: string;
  /** The Alertmanager silence that is the dismissal. */
  uuid_silence?: string;
  [key: string]: unknown;
}

/** Zod schema for {@link IntegrationEventLogRecord}. */
export const IntegrationEventLogRecordSchema: z.ZodType<IntegrationEventLogRecord> = z.object({
  ...baseLogFields,
  msg: z.enum(INTEGRATION_EVENT_MSGS),
  service: z.string().optional(),
  document_path: z.string().optional(),
  query: z.string().meta({ pii: "mask" }).optional(),
  poi_query: z.string().meta({ pii: "mask" }).optional(),
  // See the field's docstring on the interface: declared rather than passed
  // through, so a misspelling fails instead of silently collecting nothing.
  lag_ms: z.number().nonnegative().optional(),
  checked: z.int().optional(),
  divergent: z.int().optional(),
  pending: z.int().optional(),
  expired: z.int().optional(),
  expiring_soon: z.int().optional(),
  drifted: z.int().optional(),
  unreproduced: z.int().optional(),
  pins_stale: z.int().optional(),
  journal_scars: z.int().optional(),
  negative_buckets: z.int().optional(),
  repaired: z.int().optional(),
  failed: z.int().optional(),
  overdue: z.int().optional(),
  record: z.string().optional(),
  name: z.string().optional(),
  kind: z.string().optional(),
  hash: z.string().optional(),
  expected_hash: z.string().optional(),
  drift: z.enum(["true", "false"]).optional(),
  invariant: z.string().optional(),
  doc_id: z.string().optional(),
  detail: z.string().optional(),
  partition: z.string().optional(),
  files_scanned: z.int().optional(),
  orphans_found: z.int().optional(),
  deleted: z.int().optional(),
  orphans_excluding_golden: z.int().optional(),
  file_key: z.string().optional(),
  abort_reason: z.string().optional(),
  displacement_files: z.int().optional(),
  displacement_groups: z.int().optional(),
  displacement_group_names: z.array(z.string()).optional(),
  collection: z.string().optional(),
  reason: z.string().optional(),
  activity_id: z.string().optional(),
  uid_feed_entry: z.string().optional(),
  feed_action: z.string().optional(),
  stuck: z.int().optional(),
  message_id: z.string().optional(),
  fingerprint: z.string().optional(),
  alertname: z.string().optional(),
  dismissed_until: z.string().optional(),
  uuid_silence: z.string().optional(),
}).passthrough().meta({ title: "IntegrationEventLogRecord" });
