/**
 * Recurrence propagation rules.
 *
 * A `recurrences/{uid}` document is a prototype-card + RRULE + horizon
 * configuration. The nightly materializer + scope-aware card edits fan out
 * between the recurrence and its materialized instance cards. This module
 * enumerates every inter-collection propagation the api-cloudrun services
 * must log on top of the existing `delete-card` cascade (thread + comments
 * of each deleted card — that's handled by `propagation/cards.ts` already).
 *
 * Each materialized card carries:
 * - `recurrence_parent_uid` → pointer to `recurrences/{uid}`
 * - `recurrence_index` → 0-based ordinal within the rule's sequence
 * - `recurrence_overrides: string[]` → field keys the user pinned on this
 *   instance (via `PATCH /cards/{uid}?recurrence_scope=this`). Prototype
 *   fan-out writes skip pinned fields.
 *
 * Recurrence-side deletes (`exception_dates`) + card-side overrides are the
 * two exception mechanisms that keep user edits stable across re-runs of
 * the materializer.
 */
import type {
  CollectionRule,
  EnforcementRef,
  PropagationModule,
  TransactionDefinition,
} from "./types.ts";

// ── What checks these rules ─────────────────────────────────────────
//
// One suite, one named test per rule, each asserting the CARD or the RECURRENCE
// on the other side of the fan-out. No corpus detector exists for any of them:
// a materializer that silently stopped writing, or a prototype fan-out that
// reached zero siblings, would be caught only by these tests.
//
// Two rules in this file are deliberately left UNLINKED because nothing
// exercises them: `update-recurrence:rematerialize-future` (the rule/date change
// path) and the `delete-card-scope-all` pair.

const RECURRENCE_CREATE_MATERIALIZES: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/recurrences/recurrences.test.ts::Recurrences: create materializes horizon of cards",
  clause:
    "the synchronous first horizon — a create materializes instance cards bounded by `horizon_days`. Runs in `deno task test` (pre-push), not the hermetic CI gate.",
  gates: true,
};

const HORIZON_MATERIALIZER: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/recurrences/recurrences.test.ts::materializeHorizonForRecurrence advances horizon_through and writes new cards",
  clause:
    "both halves of the nightly path — `materializeHorizonForRecurrence` fills the gap below a rewound horizon (it asserts `previous_horizon_through` and a non-zero `cards_created`; the recurrence's NEW `horizon_through` value is not asserted), and the `POST /tasks/materialize-horizon` sweep covers every active recurrence in the sibling test `POST /tasks/materialize-horizon — sweeps active recurrences (materializeHorizonAll)`. The Cloud Scheduler wiring that invokes it is infrastructure, not covered here.",
  gates: true,
};

const PROTOTYPE_FANOUT: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/recurrences/recurrences.test.ts::Recurrences: update fans prototype changes to siblings, skipping overrides",
  clause:
    "the fan-out AND its exception — prototype changes reach every existing instance card, skipping fields listed in that card's `recurrence_overrides[]`. A version bump on the parent bumps the instance cards and a stale version 409s, in the sibling test `Recurrence version — create sets 1, update bumps instance cards, stale 409`.",
  gates: true,
};

const RECURRENCE_DELETE_CASCADE: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/recurrences/recurrences.test.ts::Recurrences: delete cascades every instance card",
  clause:
    "the cascade and its two guards — every instance card is deleted; sibling tests cover a batched large horizon (`Recurrences: delete batches a large-horizon cascade (cards + threads + comments gone)`), the fail-closed 403 CARD_LOCKED on a locked instance (`Recurrences: delete fails closed (403 CARD_LOCKED) when an instance card is locked`), and re-deleting 404ing rather than half-running (`Recurrences: re-deleting an already-deleted recurrence 404s (retry-idempotent)`)",
  gates: true,
};

const SCOPE_FOLLOWING_PATCH: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/recurrences/recurrences.test.ts::Cards PATCH scope=following cascades status to later siblings only",
  clause:
    "the date-bounded fan-out ONLY — a scope=following PATCH reaches later siblings and not earlier ones. The invariant's second sentence (a sibling's own `recurrence_overrides` blocks the field) is carried by the three refs beside this one, which exercise the SAME writer: `api-cloudrun/src/services/seriesPatch.ts::buildSeriesPatch` is shared by both scopes and is where the skip lives. ⚠️ This clause read \"UNENFORCED\" until api-cloudrun#549 D5, and it was accurate — the only override-blocking assertion in the suite sat on the PROTOTYPE fan-out (`Recurrences: update fans prototype changes to siblings, skipping overrides`), a different writer entirely.",
  gates: true,
};

const SCOPE_ALL_PATCH: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/recurrences/recurrences.test.ts::Cards PATCH scope=all back-propagates to prototype + cascades siblings",
  clause:
    "both steps of scope=all in one test — the patch back-propagates to the parent recurrence's prototype AND cascades to every sibling. The api-cloudrun#549 D5 properties are carried by the refs beside this one.",
  gates: true,
};

/**
 * The api-cloudrun#549 D5 property, and the only one of the three that CANNOT be
 * an integration test: the clobber it prevents requires a concurrent writer, so a
 * single-threaded outcome assertion passes identically before and after the fix.
 * It asserts the SHAPE of the write instead.
 */
const SERIES_PATCH_SHAPE: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/unit/recurrenceDurability.test.ts::a series patch writes only the fields it means to change",
  clause:
    "that a series fan-out writes a CHANGE SET and not a document — the patch carries the changed fields plus `updated_by`/`updated_at`/`version` and nothing else, no excluded field (`position`, `uid_list`, `recurrence_overrides`, `uid`, …) can appear in it under any patchable field, `version` is a `FieldValue` sentinel rather than a number read off a stale snapshot, a pinned field is skipped, an unchanged value is not a change, and `date_fs` moves with `dates` and never alone. ⚠️ The expected key set is built from the writer's declared intent (`SERIES_PATCH_FIELDS` + `SERIES_PATCH_STAMPS`), NOT from re-running the builder — a guard whose only oracle is the thing it guards can only ever agree with it. Verified red against five planted violations.",
  gates: true,
};

const SERIES_OVERRIDE_PIN: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/recurrences/recurrences.test.ts::Cards PATCH scope=all skips a sibling that pins the field, and keeps its pin",
  clause:
    "the per-sibling override skip AND that the pin SURVIVES the fan-out — a card pinning `subject` in its own `recurrence_overrides[]` keeps its value, every unpinned sibling takes the edit, the prototype still takes it, and the pin is still there afterwards. The survival half is the one api-cloudrun#549 D5 is about: the pin is the only thing that would refuse the NEXT fan-out, so clobbering it re-opens every future series patch on that card.",
  gates: true,
};

const SERIES_NOOP_PATCH: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/recurrences/recurrences.test.ts::Cards PATCH scope=all writes nothing when no card's value would change",
  clause:
    "that a re-sent patch writes nothing — no card's `version` moves, the recurrence's does not either, and the response reports `siblings_updated: 0` with the target's version unchanged. Before D5 the fan-out rewrote every card in the series on every request regardless of value.",
  gates: true,
};

const SCOPE_THIS_DELETE: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/recurrences/recurrences.test.ts::Cards DELETE scope=this appends card.date to parent.exception_dates",
  clause:
    "the exception-date append — deleting one card appends its Chicago calendar day to the parent's `exception_dates[]`, which is what stops `update-recurrence:rematerialize-future` resurrecting it",
  gates: true,
};

const SCOPE_FOLLOWING_DELETE: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/recurrences/recurrences.test.ts::Cards DELETE scope=following truncates parent.active_until",
  clause:
    "the truncation and the teardown — `active_until` is cut to the day before the deleted card's start, and each deleted sibling's thread + comments go with it in the sibling test `Cards DELETE scope=following tears down deleted siblings' threads + comments`",
  gates: true,
};

// ── create-recurrence ───────────────────────────────────────────────

const createRecurrenceRules: CollectionRule[] = [
  {
    id: "create-recurrence:fan-out-cards",
    source: "recurrences",
    target: "cards",
    mode: "fan-out",
    invariant:
      "Creating a recurrence synchronously materializes the first horizon of instance cards (bounded by `horizon_days`, default 60) so the Dashboard surfaces upcoming instances immediately. Each card copies the prototype's fields + the rule-expanded `dates.start` (RRULE day at 9am Chicago) + the resolved `recurrence_parent_uid` + `recurrence_index`.",
    enforced_by: [RECURRENCE_CREATE_MATERIALIZES],
    transaction: "create-recurrence",
    fields: [
      { source: ["uid"], target: ["recurrence_parent_uid"] },
      {
        source: [],
        target: ["recurrence_index"],
        transform: "0-based index within the rule's expanded sequence",
      },
      {
        source: [],
        target: ["dates", "start"],
        transform:
          "RRULE-expanded calendar day, materialized at 09:00 America/Chicago",
      },
      { source: ["uid_list"], target: ["uid_list"] },
      { source: ["prototype", "subject"], target: ["subject"] },
      { source: ["prototype", "body"], target: ["body"] },
      { source: ["prototype", "body_text"], target: ["body_text"] },
      { source: ["prototype", "status"], target: ["status"] },
      { source: ["prototype", "destination"], target: ["destination"] },
      { source: ["prototype", "sources"], target: ["sources"] },
      { source: ["prototype", "sources"], target: ["query_by_sources"], transform: "`docRefKeys` of the stored `sources`" },
      { source: ["prototype", "uid_assignees"], target: ["uid_assignees"] },
      { source: ["prototype", "locked"], target: ["locked"] },
      {
        source: [],
        target: ["recurrence_overrides"],
        transform: "[] — fresh instance",
      },
    ],
  },
];

const createRecurrenceTransaction: TransactionDefinition = {
  id: "create-recurrence",
  description:
    "Creates a recurrence and synchronously materializes the first horizon of instance cards so the Dashboard lists upcoming occurrences without waiting for the nightly job.",
  steps: [
    "create-recurrence:fan-out-cards",
    // Shared steps, declared in `propagation/cards.ts`: every minted card gets its thread
    // cowritten by the same helper `create-card` uses. Declaring them here is
    // what makes the write visible to the catalog — the class §3c calls "every
    // co-write helper shared between two transactions is declared on one and
    // undeclared on the other".
    "cowrite-thread:cards-to-thread",
    "cowrite-thread:thread-to-cards",
  ],
};

// ── materialize-horizon (cron-driven) ───────────────────────────────

const materializeHorizonRules: CollectionRule[] = [
  {
    id: "materialize-horizon:fan-out-cards",
    source: "recurrences",
    target: "cards",
    mode: "fan-out",
    invariant:
      "The nightly materializer advances `recurrence.horizon_through` to `today + (horizon_days ?? 60)` for every `status == 'active'` recurrence, writing one card per RRULE-expanded date that is (a) past `horizon_through`, (b) on or before the new horizon, (c) not in `exception_dates`, and (d) does not already have a sibling card at that (parent, date) pair. Runs @ 02:00 America/Chicago via Cloud Scheduler → Cloud Tasks → `POST /tasks/materialize-horizon`.",
    enforced_by: [HORIZON_MATERIALIZER],
    transaction: "materialize-horizon",
    trigger: "cron:nightly-02:00-america-chicago",
    fields: [
      { source: ["uid"], target: ["recurrence_parent_uid"] },
      {
        source: [],
        target: ["recurrence_index"],
        transform: "continues the index sequence past the previous horizon",
      },
      {
        source: [],
        target: ["dates", "start"],
        transform:
          "RRULE-expanded calendar day within the new horizon slice, materialized at 09:00 America/Chicago",
      },
      {
        source: ["prototype"],
        target: [],
        transform:
          "prototype fields fanned identically to create-recurrence:fan-out-cards, `query_by_sources` derived included",
      },
    ],
  },
];

const materializeHorizonTransaction: TransactionDefinition = {
  id: "materialize-horizon",
  description:
    "Nightly job that extends every active recurrence's materialization window, writing any new cards needed to fill the rolling horizon. Idempotent — re-running the same day is a no-op when the horizon is already covered.",
  steps: [
    "materialize-horizon:fan-out-cards",
    // Shared steps, declared in `propagation/cards.ts`: every minted card gets its thread
    // cowritten by the same helper `create-card` uses. Declaring them here is
    // what makes the write visible to the catalog — the class §3c calls "every
    // co-write helper shared between two transactions is declared on one and
    // undeclared on the other".
    "cowrite-thread:cards-to-thread",
    "cowrite-thread:thread-to-cards",
  ],
};

// ── update-recurrence ───────────────────────────────────────────────

const updateRecurrenceRules: CollectionRule[] = [
  {
    id: "update-recurrence:fan-out-prototype",
    source: "recurrences",
    target: "cards",
    mode: "fan-out",
    invariant:
      "When a recurrence's `prototype.*` fields change, every existing instance card in the series receives the new values — except for fields listed in that card's `recurrence_overrides[]`, which are pinned by the user and must not be overwritten.",
    enforced_by: [PROTOTYPE_FANOUT],
    transaction: "update-recurrence",
    trigger: "onUpdate:recurrences",
    fields: [
      {
        source: ["prototype"],
        target: [],
        transform:
          "per-field update of cards where recurrence_parent_uid == recurrence.uid AND field ∉ card.recurrence_overrides",
      },
    ],
  },
  {
    id: "update-recurrence:rematerialize-future",
    source: "recurrences",
    target: "cards",
    mode: "fan-out",
    invariant:
      "When a recurrence's `rule` or `active_from` / `active_until` changes, future instance cards (Chicago calendar day of dates.start >= today) are deleted and re-materialized against the new rule. Past instances are preserved — history is not rewritten. Overridden cards are skipped to respect user edits.",
    transaction: "update-recurrence",
    trigger: "onUpdate:recurrences",
    fields: [
      {
        source: ["rule"],
        target: [],
        transform:
          "delete cards where Chicago calendar day of dates.start >= today AND recurrence_overrides is empty, then RRULE-expand the new rule across [today, horizon_through]",
      },
    ],
  },
];

const updateRecurrenceTransaction: TransactionDefinition = {
  id: "update-recurrence",
  description:
    "Applies prototype-field edits and/or rule changes to a recurrence, fanning the non-overridden updates out to instance cards. Rule changes re-materialize future instances, and the files of the cards they replace are deleted (the series' own files stay); prototype changes patch them in place.",
  steps: [
    "update-recurrence:fan-out-prototype",
    "update-recurrence:rematerialize-future",
    // Rematerialize MINTS cards as well as reaping them, so this transaction is
    // the one that needs both pairs.
    "cowrite-thread:cards-to-thread",
    "cowrite-thread:thread-to-cards",
    // Shared steps, declared in `propagation/cards.ts`: this path routes through
    // `cascadeDeleteCards`, which unlinks each card from its thread and deletes
    // the thread's comments. Declared on `delete-card` and — until 2026-08-17 —
    // undeclared on every other caller of that helper.
    "delete-card:cascade-thread",
    "delete-card:cascade-comments",
    // Declared in `propagation/files.ts`.
    "files:deleted-with-record",
  ],
};

// ── delete-recurrence ───────────────────────────────────────────────

const deleteRecurrenceRules: CollectionRule[] = [
  {
    id: "delete-recurrence:fan-out-cards",
    source: "recurrences",
    target: "cards",
    mode: "fan-out",
    invariant:
      "Deleting a recurrence cascades to every instance card in the series, tearing down each card's linked thread(s) + comments as part of the same delete. This rule describes only the recurrence → cards fan-out; the thread/comment teardown is modeled by `delete-card:cascade-thread` + `delete-card:cascade-comments` in propagation/cards.ts.",
    enforced_by: [RECURRENCE_DELETE_CASCADE],
    transaction: "delete-recurrence",
    trigger: "onDelete:recurrences",
    fields: [
      {
        source: ["uid"],
        target: ["recurrence_parent_uid"],
        transform:
          "delete all cards where recurrence_parent_uid == recurrence.uid",
      },
    ],
  },
];

const deleteRecurrenceTransaction: TransactionDefinition = {
  id: "delete-recurrence",
  description:
    "Deletes a recurrence and every instance card it produced, tearing down each card's thread + comments as part of the delete. The files of the series and of its cards are deleted too.",
  steps: [
    "delete-recurrence:fan-out-cards",
    // Shared steps, declared in `propagation/cards.ts`: this path routes through
    // `cascadeDeleteCards`, which unlinks each card from its thread and deletes
    // the thread's comments. Declared on `delete-card` and — until 2026-08-17 —
    // undeclared on every other caller of that helper.
    "delete-card:cascade-thread",
    "delete-card:cascade-comments",
    // Declared in `propagation/files.ts`.
    "files:deleted-with-record",
  ],
};

// ── update-card scope=following ─────────────────────────────────────

const updateCardScopeFollowingRules: CollectionRule[] = [
  {
    id: "update-card-scope-following:cascade-future-siblings",
    source: "cards",
    target: "cards",
    mode: "fan-out",
    invariant:
      "`PATCH /cards/{uid}?recurrence_scope=following` applies the edit to the target card plus every sibling card in the same series (recurrence_parent_uid matches) with `dates.start >= target.dates.start` (instant-level comparison). Siblings' own `recurrence_overrides` still block per-field updates. ⚠️ Each sibling receives a CHANGE SET, never a document: only fields whose value actually moves are written, so no other field on the sibling — `position`, `uid_list`, and above all its own `recurrence_overrides` — can be regressed by the fan-out, and `version` moves by a server-side increment rather than a read-modify-write off a snapshot read outside the transaction. Until api-cloudrun#549 D5 the writer set a whole stale clone, which reverted all of them; clobbering the override array was the self-propagating half, because the pin is the only thing that would have refused the NEXT fan-out too. The step fires only when at least one card is written — a no-op patch records `status: \"skipped\"`, not a cascade with a zero count.",
    enforced_by: [SCOPE_FOLLOWING_PATCH, SERIES_PATCH_SHAPE, SERIES_OVERRIDE_PIN, SERIES_NOOP_PATCH],
    transaction: "update-card-scope-following",
    fields: [
      {
        source: [],
        target: [],
        transform:
          "for each patched field: update siblings where recurrence_parent_uid == source.recurrence_parent_uid AND dates.start >= source.dates.start AND field ∉ sibling.recurrence_overrides",
      },
    ],
  },
];

const updateCardScopeFollowingTransaction: TransactionDefinition = {
  id: "update-card-scope-following",
  description:
    "Applies an instance-card edit to the edited card and every later sibling in the same recurrence series, respecting per-sibling field overrides.",
  steps: ["update-card-scope-following:cascade-future-siblings"],
};

// ── update-card scope=all ───────────────────────────────────────────

const updateCardScopeAllRules: CollectionRule[] = [
  {
    id: "update-card-scope-all:update-recurrence-prototype",
    source: "cards",
    target: "recurrences",
    mode: "derive",
    invariant:
      "`PATCH /cards/{uid}?recurrence_scope=all` back-propagates the patched fields to the parent recurrence's prototype so that future materializations and newly-created siblings inherit the edit. ⚠️ The write is a MERGE at dotted `prototype.<field>` keys, not a document write: prototype fields the patch does not name (`locked`) survive, and — because the parent is read outside any transaction — `horizon_through`, `active_until`, `exception_dates` and `rule` cannot be reverted to their read-time values by it. Reverting `exception_dates` would resurrect deleted occurrences, which is exactly the invariant `delete-card-scope-this:append-exception-date` exists to hold; the whole-document form did that until api-cloudrun#549 D5. The step fires only when a prototype field actually changes.",
    enforced_by: [SCOPE_ALL_PATCH, SERIES_NOOP_PATCH],
    transaction: "update-card-scope-all",
    fields: [
      {
        source: [],
        target: ["prototype"],
        transform:
          "merge patched fields into recurrences/{card.recurrence_parent_uid}.prototype",
      },
    ],
  },
  {
    id: "update-card-scope-all:cascade-siblings",
    source: "cards",
    target: "cards",
    mode: "fan-out",
    invariant:
      "After updating the parent prototype, every sibling card in the series (regardless of date) receives the patched fields — except where a sibling's `recurrence_overrides` pins that field. Same change-set write as `update-card-scope-following:cascade-future-siblings` (they share `api-cloudrun/src/services/seriesPatch.ts::buildSeriesPatch`), and the same consequences: no unnamed field is regressed, the pin survives the fan-out, `version` is a server-side increment, and a field already holding the requested value is not a write at all. The step fires only when at least one card is written.",
    enforced_by: [SCOPE_ALL_PATCH, SERIES_PATCH_SHAPE, SERIES_OVERRIDE_PIN, SERIES_NOOP_PATCH],
    transaction: "update-card-scope-all",
    fields: [
      {
        source: [],
        target: [],
        transform:
          "for each patched field: update siblings where recurrence_parent_uid matches AND field ∉ sibling.recurrence_overrides",
      },
    ],
  },
];

const updateCardScopeAllTransaction: TransactionDefinition = {
  id: "update-card-scope-all",
  description:
    "Applies an instance-card edit to every card in the recurrence series and back-propagates the change to the parent prototype so future instances inherit it.",
  steps: [
    "update-card-scope-all:update-recurrence-prototype",
    "update-card-scope-all:cascade-siblings",
  ],
};

// ── delete-card scope=this ──────────────────────────────────────────

const deleteCardScopeThisRules: CollectionRule[] = [
  {
    id: "delete-card-scope-this:append-exception-date",
    source: "cards",
    target: "recurrences",
    mode: "derive",
    invariant:
      "`DELETE /cards/{uid}?recurrence_scope=this` deletes the single card and appends the Chicago calendar day of its `dates.start` to the parent recurrence's `exception_dates[]` (YYYY-MM-DD strings) so that occurrence is never re-materialized. ⚠️ The resurrecting actor is `update-recurrence:rematerialize-future`, NOT the nightly materializer, which this clause named until api-cloudrun#549 measured it: `materializeHorizonForRecurrence` expands only `[horizon_through + 1, newHorizon]` and returns early when the horizon has not moved, so it can never re-expand a day it has already materialized. `updateRecurrence` can — a rule/bounds edit or an unpause sets `needRematerialize` and re-expands from TODAY against `after.exception_dates`, which is the read this append exists to feed. Naming the wrong actor mattered: it made the append look like a guard against a job that runs nightly rather than against an operator edit, and the write that produces it is ordered accordingly (api-cloudrun#549 D4).",
    enforced_by: [SCOPE_THIS_DELETE],
    transaction: "delete-card-scope-this",
    fields: [
      {
        source: ["dates", "start"],
        target: ["exception_dates"],
        transform:
          "append Chicago-tz YYYY-MM-DD of card.dates.start to recurrences/{card.recurrence_parent_uid}.exception_dates",
      },
    ],
  },
];

const deleteCardScopeThisTransaction: TransactionDefinition = {
  id: "delete-card-scope-this",
  description:
    "Deletes a single instance card from a recurrence series and records the date as an exception so future materializations skip it. The card's own thread + comments cascade fires via the existing delete-card rules.",
  steps: ["delete-card-scope-this:append-exception-date"],
};

// ── delete-card scope=following ─────────────────────────────────────

const deleteCardScopeFollowingRules: CollectionRule[] = [
  {
    id: "delete-card-scope-following:cascade-future-siblings",
    source: "cards",
    target: "cards",
    mode: "fan-out",
    invariant:
      "`DELETE /cards/{uid}?recurrence_scope=following` deletes the target card plus every sibling with `dates.start >= target.dates.start` (instant-level comparison). Each deleted card's thread + comments are torn down as part of the delete.",
    enforced_by: [SCOPE_FOLLOWING_DELETE],
    transaction: "delete-card-scope-following",
    fields: [
      {
        source: ["uid"],
        target: [],
        transform:
          "delete cards where recurrence_parent_uid == source.recurrence_parent_uid AND dates.start >= source.dates.start",
      },
    ],
  },
  {
    id: "delete-card-scope-following:truncate-recurrence",
    source: "cards",
    target: "recurrences",
    mode: "derive",
    invariant:
      "After deleting the tail of a series, the parent recurrence's `active_until` is truncated to the Chicago calendar day before the deleted card's dates.start so the nightly materializer cannot re-extend the series past that point.",
    enforced_by: [SCOPE_FOLLOWING_DELETE],
    transaction: "delete-card-scope-following",
    fields: [
      {
        source: ["dates", "start"],
        target: ["active_until"],
        transform:
          "set recurrences/{source.recurrence_parent_uid}.active_until = (Chicago-tz YYYY-MM-DD of source.dates.start) - 1 day",
      },
    ],
  },
];

const deleteCardScopeFollowingTransaction: TransactionDefinition = {
  id: "delete-card-scope-following",
  description:
    "Deletes an instance card and every later sibling in the series, then truncates the parent recurrence so no future materialization rebuilds the deleted tail. The deleted cards' files are deleted too.",
  steps: [
    "delete-card-scope-following:cascade-future-siblings",
    "delete-card-scope-following:truncate-recurrence",
    // Shared steps, declared in `propagation/cards.ts`: this path routes through
    // `cascadeDeleteCards`, which unlinks each card from its thread and deletes
    // the thread's comments. Declared on `delete-card` and — until 2026-08-17 —
    // undeclared on every other caller of that helper.
    "delete-card:cascade-thread",
    "delete-card:cascade-comments",
    // Declared in `propagation/files.ts`.
    "files:deleted-with-record",
  ],
};

// ── delete-card scope=all ───────────────────────────────────────────

const deleteCardScopeAllRules: CollectionRule[] = [
  {
    id: "delete-card-scope-all:cascade-siblings",
    source: "cards",
    target: "cards",
    mode: "fan-out",
    invariant:
      "`DELETE /cards/{uid}?recurrence_scope=all` deletes every instance card in the series. Each deleted card's thread + comments are torn down as part of the delete.",
    transaction: "delete-card-scope-all",
    fields: [
      {
        source: ["uid"],
        target: [],
        transform:
          "delete all cards where recurrence_parent_uid == source.recurrence_parent_uid",
      },
    ],
  },
  {
    id: "delete-card-scope-all:delete-recurrence",
    source: "cards",
    target: "recurrences",
    mode: "fan-out",
    invariant:
      "After deleting every sibling, the parent recurrence itself is deleted so the series is fully removed.",
    transaction: "delete-card-scope-all",
    fields: [
      {
        source: ["recurrence_parent_uid"],
        target: ["uid"],
        transform: "delete recurrences/{source.recurrence_parent_uid}",
      },
    ],
  },
];

const deleteCardScopeAllTransaction: TransactionDefinition = {
  id: "delete-card-scope-all",
  description:
    "Deletes every instance card in a recurrence series and the parent recurrence itself. Equivalent to deleting the recurrence, just initiated from an instance card.",
  steps: [
    "delete-card-scope-all:cascade-siblings",
    "delete-card-scope-all:delete-recurrence",
  ],
};
// ── Module ──────────────────────────────────────────────────────────
/** Everything `propagation/recurrences.ts` contributes to the propagation catalog. */
export const recurrences: PropagationModule = {
  rules: [
    ...createRecurrenceRules,
    ...materializeHorizonRules,
    ...updateRecurrenceRules,
    ...deleteRecurrenceRules,
    ...updateCardScopeFollowingRules,
    ...updateCardScopeAllRules,
    ...deleteCardScopeThisRules,
    ...deleteCardScopeFollowingRules,
    ...deleteCardScopeAllRules,
  ],
  transactions: [
    createRecurrenceTransaction,
    materializeHorizonTransaction,
    updateRecurrenceTransaction,
    deleteRecurrenceTransaction,
    updateCardScopeFollowingTransaction,
    updateCardScopeAllTransaction,
    deleteCardScopeThisTransaction,
    deleteCardScopeFollowingTransaction,
    deleteCardScopeAllTransaction,
  ],
};
