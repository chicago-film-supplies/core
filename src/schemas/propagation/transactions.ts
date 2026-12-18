/**
 * Movement propagation rules — create-transaction + reverse-transaction.
 *
 * A movement is an **event**, so the two transactions here are the only two that
 * exist: you append one, or you append the one that negates it. There is no
 * `update-transaction` definition any more — the old one described a three-branch
 * reverse-then-reapply that undid a document's ledger and location contribution
 * and wrote a new one in its place, and that whole shape is gone. What survives of
 * `PUT /transactions/{uid}` writes `reference` on the movement document and
 * nothing else, which propagates nowhere and therefore has nothing to describe.
 *
 * Two rules were deleted rather than repaired:
 *
 *  - `update-transaction:names-to-locations` declared
 *    `{source: ["stores","locations","name"], target: ["name"]}` — a
 *    client-sent location name writing the `locations` document's own name. That
 *    is the bin-rename path an inventory write should never have had; a movement
 *    references a location by uid and touches only its `products[]`.
 *  - `update-transaction:transaction-to-{ledger,locations}` described the
 *    reverse-then-reapply. `reverse-transaction` below replaces it, and the
 *    difference is the point: a reversal is not a corrective pass that has to
 *    mirror the forward pass by hand (that mirroring is what #284 was), it is a
 *    movement whose lines are the original's swapped, applied forward through the
 *    same fold.
 *
 * Traced from: api-cloudrun/src/services/transactions.ts
 */
import type {
  CollectionRule,
  EnforcementRef,
  PropagationModule,
  TransactionDefinition,
} from "./types.ts";
import { STOCK_STEPS } from "./stock.ts";
import { DECREASE_UNPREP_STEPS } from "./decrease-unprep.ts";
import { PUT_AWAY_RIDER_STEPS } from "./put-away-rider.ts";

// ── What checks these rules ─────────────────────────────────────────
//
// The applier is one function, so both transactions and both edges are checked
// by the same three things. ⚠️ `audit-location-defaults.ts` looks like it owns
// the locations edge and does NOT: it never reads `transactions` at all, though
// its own header and `lib/locationIntegrity.ts` both claim it does. It is
// deliberately not cited here.

/**
 * The fold's own suite, and it covers the ledger invariant clause for clause —
 * including the two that read as design notes rather than behaviours (a
 * transfer cannot touch the basis; in_service and out_of_service partition
 * held). The cost clause rests on a 200k-draw sweep against exact rational
 * arithmetic, with a fail-closed companion that sweeps the average-then-multiply
 * form and asserts it DISAGREES.
 */
const MOVEMENT_FOLD: EnforcementRef = {
  kind: "test",
  ref: "core/tests/movements.test.ts",
  clause:
    "the whole ledger fold — conservation with no cross-line term, the weighted-average share removed on a cost-bearing decrease (`costOfUnits` over 200k random draws + its fail-closed companion), a transfer leaving the basis exactly where it was (#286), the store/location identity stamped from the documents rather than the movement (#307), and `in_service`/`out_of_service` partitioning `held`",
  gates: true,
};

/** The reversal's own identity, asserted on the negation itself. */
const REVERSAL_IS_THE_NEGATION: EnforcementRef = {
  kind: "test",
  ref:
    "core/tests/movements.test.ts::negateLines swaps both sides and is its own inverse",
  clause:
    "the `lines ARE the original's, swapped` half — `negateLines` swaps both sides and is its own inverse, and a reversal exactly cancels the original's held delta. This is what makes `applied FORWARD through the same fold` true rather than aspirational.",
  gates: true,
};

const MOVEMENT_LOCATION_STAGING: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/unit/movementApplier.test.ts::the location document's product row moves by the line's signed quantity",
  clause:
    "the locations edge, across four named tests in that file — the anchored one asserts the product row moving by the line's signed quantity; `staging never rewrites a location's name, type or default`, `a movement referencing an unknown location throws rather than creating one` and `two lines on one location compose into ONE staged write (#287)` carry the rest. Runs in `deno task test` (pre-push), not the hermetic CI gate.",
  gates: true,
};

const REVERSAL_LOCATIONS: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/transactions/reversalLocations.test.ts::reversal restores the location documents (#284)",
  clause:
    "the reversal's locations clause end-to-end — every touched shelf returns to its prior count, stock may be pulled back OUT of a deactivated bin, stock may never be placed INTO one, and a uid-drifted location doc is repointed rather than wedged shut",
  gates: true,
};

/**
 * ⚠️ GATES ONLY UNDER `--strict` — `failed = strict && findings.length > 0`, so
 * the default run exits 0 while printing, against a standing baseline of 39
 * prod / 36 dev ledgers that have never reconciled.
 */
const LEDGER_REPLAY: EnforcementRef = {
  kind: "audit",
  ref:
    "api-cloudrun/scripts/audit-ledger-replay.ts::const failed = strict && findings.length > 0",
  clause:
    "the corpus half of `the ledger is a fold over the journal` — replays every product's movements through `applyMovementToLedger` into an empty ledger and diffs against what is stored. Exits non-zero ONLY with `--strict`; the default run exits 0 against a standing baseline of 39 prod / 36 dev non-reconciling ledgers.",
  gates: false,
};

const LEDGER_NON_NEGATIVE: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/unit/movementApplier.test.ts::assertLedgerNonNegative rejects an oversell at every level",
  clause:
    "the `assertLedgerNonNegative` half — the assertion rejects an oversell at all four levels (held, in-service, per-store, per-location). ⚠️ Two of those four arms were unasserted until 2026-08-18 while this clause already claimed them; the test now covers each.",
  gates: true,
};

/**
 * The two transactions that share the edges below.
 *
 * ⚠️ **Enumerated, not `string`.** Both factories mint their rule id as a
 * template literal over this union, so TypeScript expands it to the four
 * concrete ids and checks each against `RuleId` — a third caller without its two
 * ids declared in `propagation/ids.ts` stops compiling. `create-store-transfer` is
 * deliberately absent: it declares its own two edges in `store-transfers.ts`,
 * because a rule id is owned by the file that declares it.
 */
type MovementTransactionId = "create-transaction" | "reverse-transaction" | "reclass-stock" | "reverse-stock-reclass";

/** The ledger edge, shared by the forward and the reversing transaction. */
function ledgerRule(
  transactionId: MovementTransactionId,
  invariant: string,
  enforced_by: EnforcementRef[],
): CollectionRule {
  return {
    // A template literal, not `+` — concatenation widens to `string` and the id
    // stops being checked against `RuleId`.
    id: `${transactionId}:transaction-to-ledger`,
    source: "transactions",
    target: "inventory-ledgers",
    mode: "co-write",
    invariant,
    enforced_by,
    transaction: transactionId,
    fields: [
      {
        source: ["lines"],
        target: ["quantity_held"],
        transform:
          "Σ per line of (location.to ? +quantity : 0) + (location.from ? −quantity : 0) — conservation is structural, so a half-move is inexpressible",
      },
      {
        source: ["lines"],
        target: ["quantity_in_service"],
        transform: "units whose place is a locations doc or a booking",
      },
      {
        source: ["lines"],
        target: ["quantity_out_of_service"],
        transform: "units whose place is an out-of-service record",
      },
      {
        source: ["lines"],
        target: ["out_of_service_breakdown"],
        transform: "keyed by the OOS record's reason, supplied by the caller",
      },
      {
        source: ["cost", "amount_cents"],
        target: ["total_cost_basis_cents"],
        transform:
          "an increase adds the supplied acquisition cost; a cost-bearing decrease removes the weighted-average share captured BEFORE the quantity moves, in integer cents. A type whose contract forbids cost never touches the basis — which is why a transfer cannot corrupt it (#286)",
      },
      {
        source: ["cost", "amount_cents"],
        target: ["average_unit_cost"],
        transform:
          "total_cost_basis_cents ÷ quantity_held, rounded half-up once, at the end — a 4dp RATE, not cents",
      },
      {
        source: ["lines", "location"],
        target: ["store_breakdown", "locations", "quantity"],
        transform:
          "± per line endpoint. The owning store, its name and its default flag are READ from the locations/stores documents, never from the movement — so ledger and location cannot disagree (#307)",
      },
      {
        source: ["lines", "location"],
        target: ["store_breakdown", "locations", "quantity_staged"],
        transform:
          "± per STAGED line endpoint (`shelfEndpoints`): custody entering/leaving the ladder's staging stage on either ladder (R1b), or a restage, at any location role; moved only on a location already carrying the key (absent = unknown until the seed). Equals Σ staged claims at the location (shelf-free-count D4)",
      },
      {
        source: [],
        target: ["query_by_uid_store"],
        transform: "rebuilt from the resulting store_breakdown",
      },
      {
        source: [],
        target: ["query_by_uid_location"],
        transform: "rebuilt from the resulting store_breakdown",
      },
    ],
  };
}

/** The locations edge, shared by the forward and the reversing transaction. */
function locationsRule(
  transactionId: MovementTransactionId,
  invariant: string,
  enforced_by: EnforcementRef[],
): CollectionRule {
  return {
    id: `${transactionId}:transaction-to-locations`,
    source: "transactions",
    target: "locations",
    mode: "co-write",
    invariant,
    enforced_by,
    transaction: transactionId,
    fields: [
      { source: ["uid_product"], target: ["products", "uid"] },
      {
        source: [],
        target: ["products", "name"],
        transform: "product name looked up from the product doc",
      },
      {
        source: ["lines", "location"],
        target: ["products", "quantity"],
        transform:
          "+quantity at the line's `to` location, −quantity at its `from`",
      },
      {
        source: ["uid_product"],
        target: ["query_by_products"],
        transform: "adds the product uid if missing",
      },
    ],
  };
}

const createTransactionRules: CollectionRule[] = [
  ledgerRule(
    "create-transaction",
    "Every movement immediately folds onto the ledger: quantity from its lines, cost from its cost object. The ledger is the source of truth for current stock levels, and it is a fold over the journal rather than a separately-maintained total.",
    [MOVEMENT_FOLD, LEDGER_NON_NEGATIVE, LEDGER_REPLAY],
  ),
  locationsRule(
    "create-transaction",
    "Locations track which products sit on which shelf. A movement writes ONLY products[]/query_by_products/updated_at — never name, active, default, uid_location_type or the capacities, which belong to createLocation/updateLocation. A movement cannot create a location either: it references one by uid, and a missing one is a 404.",
    [MOVEMENT_LOCATION_STAGING],
  ),
];

const createTransactionTransaction: TransactionDefinition = {
  id: "create-transaction",
  description:
    "Appends a movement to the journal, folds its lines onto the inventory ledger and the location documents, and rebuilds the product's `stock/{P}` projection when quantity_held actually moved. The document id is the derived {uuid_session}|{type}|{subject}, so a retried create resolves to the same document instead of appending a second event. Rebuilds `stock/{P}` via {@link STOCK_STEPS} — fires on: A movement that moves quantity_held — a pure placement move leaves quantity_held untouched and SKIPS the rebuild.",
  steps: [
    "create-transaction:transaction-to-ledger",
    "create-transaction:transaction-to-locations",
    ...STOCK_STEPS,
    // A step that takes units another booking holds releases them (one-allocator Phase C):
    // an order's prepped units un-prepped in place, a purchase's received ones put away in place.
    ...DECREASE_UNPREP_STEPS,
    ...PUT_AWAY_RIDER_STEPS,
    "units:transactions-to-roster",
    "units:transactions-to-units",
  ],
};

// ── Reverse transaction ─────────────────────────────────────────

const reverseTransactionRules: CollectionRule[] = [
  ledgerRule(
    "reverse-transaction",
    "A reversal restores the ledger exactly, because its lines ARE the original's with `from` and `to` swapped and its cost is the basis the applier actually moved (not the number the operator typed). It is applied FORWARD through the same fold — there is no reversing code path to keep in step with the forward one.",
    [REVERSAL_IS_THE_NEGATION, MOVEMENT_FOLD, LEDGER_REPLAY],
  ),
  locationsRule(
    "reverse-transaction",
    "The negated lines put the units back on the shelves they came from. An outbound side may name a deactivated bin: pulling stock out of a dead or mis-stored location is exactly the corrective action, so only an INBOUND side into an inactive location is rejected.",
    [REVERSAL_LOCATIONS, MOVEMENT_LOCATION_STAGING],
  ),
];

const reverseTransactionTransaction: TransactionDefinition = {
  id: "reverse-transaction",
  description:
    "Negates a movement by appending a new one whose lines are the original's, swapped. The original document is never touched — that is the difference between a journal and an editable ledger. Nothing about the effect is client-supplied, so a reversal cannot silently disagree with what it reverses; the caller supplies only a session, a reference and an optional date. Rebuilds `stock/{P}` via {@link STOCK_STEPS} — fires on: A reversal that moves quantity_held — reversing a pure placement move leaves quantity_held untouched and SKIPS the rebuild.",
  steps: [
    "reverse-transaction:transaction-to-ledger",
    "reverse-transaction:transaction-to-locations",
    ...STOCK_STEPS,
    // A step that takes units another booking holds releases them (one-allocator Phase C):
    // an order's prepped units un-prepped in place, a purchase's received ones put away in place.
    ...DECREASE_UNPREP_STEPS,
    ...PUT_AWAY_RIDER_STEPS,
    "units:transactions-to-roster",
    "units:transactions-to-units",
  ],
};

// ── Reclass between a product and its twin ──────────────────────

const reclassStockRules: CollectionRule[] = [
  ledgerRule(
    "reclass-stock",
    "A reclass moves units between a retail product and its rental twin, so it folds onto TWO ledgers in one Firestore transaction — a `reclass_out` on the source and a `reclass_in` on the target. 🔴 The target's cost is NOT the caller's number: the decrease relieves the weighted-average share of the source's basis captured before its quantity moved, and the increase is stamped with exactly what that relief was. A pair whose two amounts were typed independently would leave both ledgers internally consistent, disagreeing with each other, and undetectable (api-cloudrun#1068).",
    [MOVEMENT_FOLD, LEDGER_NON_NEGATIVE, LEDGER_REPLAY],
  ),
  locationsRule(
    "reclass-stock",
    "Both halves stage placements: the units leave a shelf under the source product and land on a shelf under the target product. The two products' `products[]` entries on the same location document are independent rows, so a reclass within one bin is two edits to one document rather than a net-zero no-op.",
    [MOVEMENT_LOCATION_STAGING],
  ),
];

const reclassStockTransaction: TransactionDefinition = {
  id: "reclass-stock",
  description:
    "Moves units between two products (a retail product and its rental twin, or two retail items), as a PAIR of movements written in one Firestore transaction: a `reclass_out` off the source and a `reclass_in` onto the target, each naming the other — and the other's product — in `sources[]`. The caller supplies a quantity and NEVER an amount. 🔴 Neither type is a member of the manual-transaction vocabulary, so one half cannot be keyed alone. Each half posts its own $0 adjustment document to Xero on its own product's account — the asset line carrying the tracked item, offset to 2510 — so the pair nets 2510 to zero and the value moves with the units (`xeroPostingFor`; api-cloudrun#1068). A fleet half at $0 basis posts nothing. Rebuilds `stock/{P}` for BOTH products via {@link STOCK_STEPS} — fires on: every reclass, since both halves move quantity_held by construction.",
  steps: [
    "reclass-stock:transaction-to-ledger",
    "reclass-stock:transaction-to-locations",
    ...STOCK_STEPS,
    // A step that takes units another booking holds releases them (one-allocator Phase C):
    // an order's prepped units un-prepped in place, a purchase's received ones put away in place.
    ...DECREASE_UNPREP_STEPS,
    ...PUT_AWAY_RIDER_STEPS,
  ],
};

// ── Reversing a reclass pair ────────────────────────────────────

const reverseStockReclassRules: CollectionRule[] = [
  ledgerRule(
    "reverse-stock-reclass",
    "A reclass is reversed as a PAIR or not at all: both halves' reversals fold in one Firestore transaction, the `reclass_in`'s FIRST. Each is an ordinary reversal — the original's lines swapped — so the target's ledger gives up exactly the basis it was stamped with and the source's gets back exactly what it relieved, at the ORIGINAL cost and never the current average (owner, 2026-10-20). The `reclass_in` is the half that can be refused: a target that no longer holds the units fails the non-negative check, and one that no longer holds their basis fails the basis-underflow check, so the pair writes nothing. Reversing ONE half alone would return the units and basis to one product while the other still holds them (core#130 row 8).",
    [REVERSAL_IS_THE_NEGATION, MOVEMENT_FOLD, LEDGER_NON_NEGATIVE, LEDGER_REPLAY],
  ),
  locationsRule(
    "reverse-stock-reclass",
    "Both negated halves put the units back where the reclass took them from: off the target's shelf, back onto the source's. Only an INBOUND side into an inactive location is refused, as for any reversal.",
    [REVERSAL_LOCATIONS, MOVEMENT_LOCATION_STAGING],
  ),
];

const reverseStockReclassTransaction: TransactionDefinition = {
  id: "reverse-stock-reclass",
  description:
    "Undoes a twin reclass from either half, by appending the reversal of BOTH halves in one Firestore transaction — the `reclass_in` on the target first, then the `reclass_out` on the source. Each reversal's id derives from its original, so a replay is idempotent and a half already reversed on its own refuses the pair. The two Xero mirrors take their forwards' accounts at the forwards' amounts, so 2510 nets to zero exactly; each half enqueues its own bill push. Rebuilds `stock/{P}` for BOTH products via {@link STOCK_STEPS} — fires on: every pair reversal, since both halves move quantity_held by construction.",
  steps: [
    "reverse-stock-reclass:transaction-to-ledger",
    "reverse-stock-reclass:transaction-to-locations",
    ...STOCK_STEPS,
    // A step that takes units another booking holds releases them (one-allocator Phase C):
    // an order's prepped units un-prepped in place, a purchase's received ones put away in place.
    ...DECREASE_UNPREP_STEPS,
    ...PUT_AWAY_RIDER_STEPS,
  ],
};

// ── Module ──────────────────────────────────────────────────────────
/** Everything `propagation/transactions.ts` contributes to the propagation catalog. */
export const transactions: PropagationModule = {
  rules: [
    ...createTransactionRules,
    ...reverseTransactionRules,
    ...reclassStockRules,
    ...reverseStockReclassRules,
  ],
  transactions: [
    createTransactionTransaction,
    reverseTransactionTransaction,
    reclassStockTransaction,
    reverseStockReclassTransaction,
  ],
};
