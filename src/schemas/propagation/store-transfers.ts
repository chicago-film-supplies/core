/**
 * Store-transfer propagation rules — create-store-transfer.
 *
 * **A transfer is ONE movement now, not a document pair.** It used to be written
 * as a `transfer_decrease` leg out of the source and a `transfer_increase` leg
 * into the destination, sharing a number and pointing at each other, purely
 * because a single row could not say "out of A, into B". A line's
 * `location: {from, to}` says exactly that, so the pair, the shared number, the
 * back-references and the `create-store-transfer:transfer-to-transactions` rule
 * that described them all collapse into one document with one rule per target.
 *
 * There is no `update-store-transfer` either. Editing a transfer is a reversal
 * plus a new transfer, like any other movement — so the four-pass
 * reverse-old-out / reverse-old-in / apply-new-out / apply-new-in dance that
 * `update-store-transfer:transactions-to-locations` existed to describe (#284,
 * #172) has nothing left to describe.
 *
 * **A transfer deliberately has NO stock rule, and that is the point.**
 * Its lines net to exactly zero on `quantity_held` — the same units leave and
 * arrive — and the summary embeds `quantity_held` and `type` and nothing about
 * placement, so a transfer cannot change any availability answer. Rebuilding the
 * summary would be pure write amplification on the hottest doc in the system.
 * What a transfer *does* change (which shelf the units sit on) lives on
 * `inventory-ledgers` and `locations`, which is where the manager reads it.
 *
 * It also has no `cost` object at all, which is what makes #286 — a costed
 * transfer corrupting the basis — structurally impossible rather than gated by
 * a `hasCosts(type)` check that could be got wrong.
 *
 * Traced from: api-cloudrun/src/services/storeTransfers.ts
 */
import type {
  CollectionRule,
  EnforcementRef,
  PropagationModule,
  TransactionDefinition,
} from "./types.ts";

// ── What checks these rules ─────────────────────────────────────────

/**
 * "Net to ZERO by construction" is checked as construction, not as a number:
 * every transfer line carries BOTH endpoints, so the fold's `+to −from` sums to
 * zero for any quantity. The tests pin the two ways that could stop being true.
 */
const TRANSFER_NETS_TO_ZERO: EnforcementRef = {
  kind: "test",
  ref:
    "core/tests/movements.test.ts::a transfer leaves the basis exactly where it was (#286 defect 1)",
  clause:
    "the `neither creates nor destroys` half — a transfer leaves the basis exactly where it was (#286 defect 1) and a full-quantity transfer through `held = 0` preserves it (defect 2); upstream, a line that moves rather than enters or leaves ownership contributes nothing to the held delta",
  gates: true,
};

const TRANSFER_LINES_ARE_WHOLE: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/transactions/createStoreTransfer.test.ts::creates ONE transfer movement carrying both endpoints",
  clause:
    "the `every line carries both endpoints` half — since the explicit-lines input (2026-09-27) each `StoreTransferLineInput` names its own `from` and `to`, so an imbalance between the two sides is unrepresentable rather than refused, and the writer emits one movement line per input line, both endpoints set",
  gates: true,
};

const TRANSFER_NON_NEGATIVE: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/unit/movementApplier.test.ts::assertLedgerNonNegative rejects an oversell at every level",
  clause:
    "the `assertLedgerNonNegative still runs` half — the assertion rejects an oversell at every level, so a transfer drawing more than a source shelf holds is refused",
  gates: true,
};

/**
 * The same-location degenerate case — the one the two-document shape needed an
 * absorb-between-legs dance for — is asserted on both sides of the fold.
 */
const TRANSFER_SAME_LOCATION_COMPOSES: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/unit/movementApplier.test.ts::two lines on one location compose into ONE staged write (#287)",
  clause:
    "the `ONE staging pass, same location composes to net zero` half — two lines on one location compose into ONE staged write (#287), and in the ledger fold two lines naming the same location sum rather than collide, in `core/tests/movements.test.ts::two lines naming the same location sum rather than collide (#287)`",
  gates: true,
};

const createStoreTransferRules: CollectionRule[] = [
  {
    id: "create-store-transfer:transaction-to-ledger",
    source: "transactions",
    target: "inventory-ledgers",
    mode: "co-write",
    invariant:
      "quantity_held and quantity_in_service net to ZERO by construction — every line carries both endpoints, so a transfer moves stock and can neither create nor destroy it. Only store_breakdown actually moves. assertLedgerNonNegative still runs: a transfer taking more than a source location holds is rejected, because a shelf cannot go to −4 units.",
    enforced_by: [
      TRANSFER_NETS_TO_ZERO,
      TRANSFER_LINES_ARE_WHOLE,
      TRANSFER_NON_NEGATIVE,
    ],
    transaction: "create-store-transfer",
    fields: [
      {
        source: ["lines"],
        target: ["quantity_held"],
        transform:
          "net zero — each line subtracts at `from` and adds the same quantity at `to`",
      },
      {
        source: ["lines", "location"],
        target: ["store_breakdown", "locations", "quantity"],
        transform:
          "− at the source location, + at the destination. Each location's owning store, name and default flag are read from the locations/stores documents, so a transfer cannot claim a store that does not own the shelf (#307).",
      },
      {
        source: [],
        target: ["query_by_uid_location"],
        transform: "rebuilt from the post-transfer store_breakdown",
      },
    ],
  },
  {
    id: "create-store-transfer:transaction-to-locations",
    source: "transactions",
    target: "locations",
    mode: "co-write",
    invariant:
      "Both endpoints of every line rewrite their location document's per-product quantity in ONE staging pass. A transfer whose two ends are the SAME location composes to a net zero on that document instead of the second leg overwriting the first — which is what needed the absorb-between-legs dance when the two ends were two documents.",
    enforced_by: [TRANSFER_SAME_LOCATION_COMPOSES],
    transaction: "create-store-transfer",
    fields: [
      {
        source: ["lines", "location"],
        target: ["products", "quantity"],
        transform:
          "−quantity at the line's `from` location, +quantity at its `to`",
      },
      {
        source: ["uid_product"],
        target: ["query_by_products"],
        transform: "adds the product uid if missing",
      },
    ],
  },
  {
    id: "create-store-transfer:transaction-to-bookings",
    source: "transactions",
    target: "bookings",
    mode: "co-write",
    invariant:
      "A RESTAGE — a transfer line naming `uid_booking` (api-cloudrun#1302 ruling 9) — moves that booking's prepped units between two staging locations, and the booking's `stores` is where its staged units live (ruling 7), so the same commit moves the booking's staged CLAIMS from the source to the destination. Since api-cloudrun#1553 a claim names its row (`stores[].locations[].path_source_item`, D2) and the restage names the row whose claims move (`path_source_item`); the moved claims are RE-DERIVED from `stagedClaims` (`@cfs/core/utils/journal`) over the booking's stored claims plus this movement, never edited by hand. Refused unless both ends are staging and the row holds at least that many claimed at the source; a line with no booking moves no booking.",
    enforced_by: [{
      kind: "test",
      ref:
        "api-cloudrun/tests/integration/transactions/restageTransfer.test.ts::a restage moves the booking's staged entry with its units",
      clause:
        "the booking's staging entry at the source falls by the line's quantity and the destination's rises by it, in the transfer's own commit",
      gates: true,
    }],
    transaction: "create-store-transfer",
    fields: [
      {
        source: ["lines", "location"],
        target: ["stores", "locations", "quantity"],
        transform: "the row's claims re-derived by `stagedClaims`: −quantity at the line's `from` staging location, +quantity at its `to`, both on the named row",
      },
      {
        source: [],
        target: ["query_by_uid_location"],
        transform: "rebuilt from the post-restage stores",
      },
    ],
  },
  {
    id: "create-store-transfer:transaction-to-bookings-inbound",
    source: "transactions",
    target: "bookings-inbound",
    mode: "co-write",
    invariant:
      "An INBOUND restage — a transfer line naming `uid_booking_inbound` (api-cloudrun#1553, staging-per-row D8) — moves a purchase row's RECEIVED units between two staging locations as one `receipt_transfer` (custody null, the inbound ladder's twin of a restaging `transfer`, naming its purchase in `sources[]` and the row in `path_source_item`). The inbound booking's `stores` holds its received units as claims per row exactly as an outbound booking holds its prepped ones, so the same commit moves that row's claims from the source to the destination, re-derived by `stagedClaims(\"inbound\", …)`. A twin rule rather than a second target on `create-store-transfer:transaction-to-bookings`, because a rule names one collection. Refused unless both ends are staging and the row holds at least that many claimed at the source.",
    enforced_by: [{
      kind: "test",
      ref: "api-cloudrun/tests/integration/bookings/stagingPerRow.test.ts::inbound: an inbound restage names its row",
      clause:
        "a line naming uid_booking_inbound writes one receipt_transfer on the inbound ladder and moves the named purchase row's claims from the source staging location to the destination in the transfer's own commit",
      gates: true,
    }],
    transaction: "create-store-transfer",
    fields: [
      {
        source: ["lines", "location"],
        target: ["stores", "locations", "quantity"],
        transform: "the row's claims re-derived by `stagedClaims`: −quantity at the line's `from` staging location, +quantity at its `to`",
      },
      {
        source: [],
        target: ["query_by_uid_location"],
        transform: "rebuilt from the post-restage stores",
      },
    ],
  },
];

const createStoreTransferTransaction: TransactionDefinition = {
  id: "create-store-transfer",
  description:
    "Moves stock between stores/locations as a single `transfer` movement whose lines pair each source location with a destination, applying them to the ledger (net zero on quantity_held) and rewriting the affected location documents. Deliberately touches neither `stock` (a transfer changes no availability answer) nor the cost basis (it has no cost object to mis-gate).",
  steps: [
    "create-store-transfer:transaction-to-ledger",
    "create-store-transfer:transaction-to-locations",
    "create-store-transfer:transaction-to-out-of-service",
    "create-store-transfer:transaction-to-bookings",
    "create-store-transfer:transaction-to-bookings-inbound",
    "units:transactions-to-roster",
  ],
};

// ── flagged units ───────────────────────────────────────────────────
//
// A transfer is THE one movement that changes a unit's location (owner,
// 2026-09-27). A line naming an out-of-service record moves that record's
// FLAGGED units: the server writes them as a `transfer {r → r}` sourced to the
// record, so the flag travels with the unit, and re-derives the record's
// `stores[]` in the same commit.

const TRANSFER_CARRIES_FLAG: EnforcementRef = {
  kind: "test",
  ref: "api-cloudrun/tests/integration/transactions/createStoreTransfer.test.ts::a line naming a record moves its flagged units WITH the flag",
  clause:
    "a `transfer {r → r}` sourced to the record moves the per-location `quantity_out_of_service` with the units, leaves the ledger's out-of-service total unchanged, and re-derives the record's `stores[]`",
  gates: true,
};

const FLAG_NEVER_STRANDED: EnforcementRef = {
  kind: "test",
  ref: "api-cloudrun/tests/integration/transactions/createStoreTransfer.test.ts::moving flagged units as in-service units is refused",
  clause:
    "`assertLedgerNonNegative` refuses any movement leaving a location with more flagged units than units, so flagged units move only on a line that names their record",
  gates: true,
};

const createStoreTransferOosRule: CollectionRule = {
  id: "create-store-transfer:transaction-to-out-of-service",
  source: "transactions",
  target: "out-of-service",
  mode: "co-write",
  invariant:
    "A record whose flagged units a transfer moved has its `stores[]` re-derived from its journal in the same commit, and its `version` bumped. Fires only when a line names a record.",
  enforced_by: [TRANSFER_CARRIES_FLAG, FLAG_NEVER_STRANDED],
  transaction: "create-store-transfer",
  fields: [
    {
      source: ["lines", "location"],
      target: ["stores"],
      transform: "re-derived from where the record's flagged units now stand",
    },
  ],
};

// ── Module ──────────────────────────────────────────────────────────
/** Everything `propagation/store-transfers.ts` contributes to the propagation catalog. */
export const storeTransfers: PropagationModule = {
  rules: [
    ...createStoreTransferRules,
    createStoreTransferOosRule,
  ],
  transactions: [
    createStoreTransferTransaction,
  ],
};
