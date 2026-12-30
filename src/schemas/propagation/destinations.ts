/**
 * Destination propagation — the property → unit tree, and the ONE denorm a
 * re-parent has to carry with it.
 *
 * 🔴 **The tree lives on `destinations` and cascades into NO document
 * snapshot**, which is what makes it cheap where the organization tree is
 * expensive. api-cloudrun/src/services/destinationMerge.ts (written with this) follows the principle the whole destinations
 * campaign was decided on: *"snapshot on the DOCUMENT, derive on the MASTER"* —
 * rewriting a frozen address would erase, from completed history, the fact that
 * a delivery went to Stage 25 rather than to the campus gate. An order, an
 * invoice, a fulfillment and a booking all store an address SNAPSHOT plus a uid,
 * and a re-parent moves neither.
 *
 * Traced from: api-cloudrun/src/services/destinations.ts, api-cloudrun/src/services/destinationMerge.ts
 */
import type {
  CollectionRule,
  EnforcementRef,
  FieldMapping,
  PropagationModule,
  TransactionDefinition,
} from "./types.ts";
import type { RuleId } from "./ids.ts";

const DESTINATION_REPARENT: EnforcementRef = {
  kind: "test",
  ref: "api-cloudrun/tests/integration/destinations/reparent.test.ts",
  clause:
    "hanging a unit under a property writes `path`, `query_by_path` and `address.street2` from `computeDestinationNode` alone; returning it to the root removes line 2; a rename of the property reaches every unit's `path[0].name` AND `address.name`; and a second level under a unit is refused.",
  gates: true,
};

const reparentRule: CollectionRule = {
  id: "reparent-destination:tree-to-node",
  source: "destinations",
  target: "destinations",
  // `derive`, not `fan-out`: all three fields are COMPUTED onto the node itself
  // from its resolved parent, in the same write. Nothing is pushed anywhere.
  mode: "derive",
  invariant:
    "Hanging a destination under a property rewrites `path`, `query_by_path` and `address.street2` on THAT NODE, recomputed through `computeDestinationNode` rather than patched. ⚠️ **It fans out to nothing, and the bound is structural rather than lucky**: the tree is two levels, so a re-parented node has no descendants of its own to rewrite — `.max(2)` is what makes this rule one-to-one where the organization equivalent is a subtree walk. 🔴 **No SNAPSHOT moves.** Orders, invoices, fulfillments and bookings carry a frozen address plus a uid, and both keep saying what they said: the uid still names the same document, and the address still records where the truck actually went.",
  enforced_by: [DESTINATION_REPARENT],
  transaction: "reparent-destination",
  fields: [
    { source: ["path"], target: ["path"] },
    { source: ["path"], target: ["query_by_path"] },
    { source: ["path"], target: ["address", "street2"] },
  ],
};

const renameRule: CollectionRule = {
  id: "reparent-destination:place-name-to-units",
  source: "destinations",
  target: "destinations",
  mode: "fan-out",
  invariant:
    "A unit's `path[0].name` AND its `address.name` are both denorms of its PROPERTY's place name — the same value stored twice on purpose, which is what lets the schema check the denorm from ONE document instead of by a fan-out. So renaming a property rewrites both fields on every unit under it. ⚠️ **Bounded and small** (the largest property in the corpus has 12 members), but it is a real cascade and the audit's cross-document arm is what proves it landed: `api-cloudrun/scripts/audit-destination-tree.ts` compares each unit's `path[0].name` against its property's live `address.name`. ⚠️ A unit's own former `address.name` is frequently a TENANCY — six of the twelve Cinespace rows named a production rather than a place — and it is deliberately DROPPED here rather than preserved: it goes stale the moment the production wraps, and it survives on every document snapshot that recorded it. 🔴 **A property RENAME has no route, and that is a RULING, not a gap** (owner, 2026-09-22, api-cloudrun#1083): the only writer of this rule is the re-parent, seen from the node's side. Order entry fills an address from a Mapbox search and never reads a `destinations` record's name — a match returns the uid and writes nothing back — so a renamed record would surface only where the record itself is read (the `/fulfillment` by-destination rows and the tree), never on an order. A route earns its place only beside a change that makes the saved name win over Mapbox's on a match. Until then a rename is a one-off operator script that rewrites the property's `address.name` and every unit's `path[0].name` + `address.name` in one batch, verified by `api-cloudrun/scripts/audit-destination-tree.ts`.",
  enforced_by: [DESTINATION_REPARENT],
  transaction: "reparent-destination",
  fields: [
    { source: ["address", "name"], target: ["path"] },
    { source: ["address", "name"], target: ["address", "name"] },
  ],
};

const reparentTransaction: TransactionDefinition = {
  id: "reparent-destination",
  description:
    "Hangs a destination under a property, or returns it to the root. 🔴 **The only route that chooses a destination's place in the tree** — every other destination write is a side effect of an order (the address-book dedupe in `findOrCreateDestination`, which always mints a 1-level root) or a merge, which hangs the removed property's units under the survivor. A property node is created when a SECOND unit needs one and never in anticipation, which is why this verb exists rather than a create/update pair: the operator's action is 'this address is a stage of that lot', not 'make a property'.",
  steps: ["reparent-destination:tree-to-node", "reparent-destination:place-name-to-units"],
};

// ── merge-destination ───────────────────────────────────────────────
//
// Two records of one place. The operator picks the SURVIVOR; every reference to the
// REMOVED destination moves to it, and then the removed record is deleted.

const MERGE_DESTINATION_TEST =
  "api-cloudrun/tests/integration/destinations/destinationMerge.test.ts";

const MERGE_DESTINATION_ENFORCEMENT: EnforcementRef[] = [
  {
    kind: "test",
    ref: MERGE_DESTINATION_TEST + "::nothing names the removed destination, and no address snapshot moved",
    clause:
      "one document per kind of reference, on both sides, names the survivor; each keeps its address and its pair uid; and the removed destination is gone.",
    gates: true,
  },
  {
    kind: "test",
    ref: MERGE_DESTINATION_TEST + "::interrupted after any step, then re-sent, reaches the same end state",
    clause: "a merge stopped after each step and sent again finishes, with the same documents as an uninterrupted one.",
    gates: true,
  },
  {
    kind: "test",
    ref: "api-cloudrun/tests/unit/destinationReferenceCoverage.test.ts",
    clause: "every place core's schemas can store a destination reference is one the merge moves.",
    gates: true,
  },
];

/** The one invariant every destination-merge rule shares; each rule appends only its own. */
const MERGE_DESTINATION_INVARIANT =
  "A destination merge moves every reference from the REMOVED destination to the SURVIVOR an operator chose, then deletes the removed record. Only the uid moves: an address SNAPSHOT says where the truck went and stays as it is, on live and finished documents alike, and a destination pair's own uid never changes. A merge that stops part-way is resumed by sending it again.";

/**
 * The documents that name a destination on a pair. Each is written in one
 * transaction with the order or purchase its pair came from, so the next edit of
 * that order or purchase does not read the new uid as an override.
 */
function mergedPairRule(
  id: RuleId,
  target:
    | "orders"
    | "fulfillments"
    | "invoices"
    | "credit-notes"
    | "purchases"
    | "purchase-receipts"
    | "purchase-bills"
    | "purchase-credits",
): CollectionRule {
  return {
    id,
    source: "destinations",
    target,
    mode: "fan-out",
    invariant: MERGE_DESTINATION_INVARIANT + " Written in one transaction with the order or purchase the pair came from.",
    enforced_by: MERGE_DESTINATION_ENFORCEMENT,
    transaction: "merge-destination",
    fields: [
      ...(["delivery", "collection"] as const).map((leg) => ({
        source: ["uid"],
        target: ["destinations", leg, "uid"],
      })),
      { source: ["uid"], target: ["query_by_destinations"] },
    ],
  };
}

/** Any other document that names a destination: the uid alone moves. */
function mergedReferenceRule(
  id: RuleId,
  target: "bookings" | "out-of-service" | "stores" | "cards" | "recurrences",
  targets: string[][],
  note = "",
): CollectionRule {
  return {
    id,
    source: "destinations",
    target,
    mode: "fan-out",
    invariant: MERGE_DESTINATION_INVARIANT + note,
    enforced_by: MERGE_DESTINATION_ENFORCEMENT,
    transaction: "merge-destination",
    fields: targets.map((path): FieldMapping => ({ source: ["uid"], target: path })),
  };
}

const mergeDestinationRules: CollectionRule[] = [
  {
    id: "merge-destination:record-to-survivor",
    source: "destinations",
    target: "destinations",
    mode: "co-write",
    invariant: MERGE_DESTINATION_INVARIANT +
      " The survivor gains a value only where it has none, and never chooses between two: the two records can hold different coordinates, one of them wrong. Different postcodes are different places, so that pair is refused before anything is written, as is a pair stating two jurisdictions. `mapbox_ids` is a union, which is what makes the next order for the removed record's address find the survivor.",
    enforced_by: MERGE_DESTINATION_ENFORCEMENT,
    transaction: "merge-destination",
    fields: [
      { source: ["address", "address_coordinates"], target: ["address", "address_coordinates"], transform: "only if the survivor has none" },
      { source: ["address", "mapbox_id"], target: ["address", "mapbox_id"], transform: "with the coordinates it describes" },
      { source: ["address", "postcode"], target: ["address", "postcode"], transform: "only if the survivor has none" },
      { source: ["address", "name"], target: ["address", "name"], transform: "only if the survivor is a property with none" },
      { source: ["address", "name"], target: ["path"], transform: "`path[0].name`, with `address.name`" },
      { source: ["mapbox_ids"], target: ["mapbox_ids"], transform: "union, the survivor's first" },
      { source: ["contacts"], target: ["contacts"], transform: "union by uid, the survivor's first" },
      { source: ["jurisdiction"], target: ["jurisdiction"], transform: "only if the survivor is a property stating none" },
    ],
  },
  {
    id: "merge-destination:units-to-survivor",
    source: "destinations",
    target: "destinations",
    mode: "fan-out",
    invariant: MERGE_DESTINATION_INVARIANT +
      " A removed PROPERTY's units are hung under the survivor through `computeDestinationNode`, and the survivor's own units follow a place name it gained. A survivor that is itself a unit cannot take them, so that pair is refused.",
    enforced_by: MERGE_DESTINATION_ENFORCEMENT,
    transaction: "merge-destination",
    fields: [
      { source: ["path"], target: ["path"] },
      { source: ["path"], target: ["query_by_path"] },
      { source: ["address", "name"], target: ["address", "name"] },
    ],
  },
  mergedPairRule("merge-destination:removed-to-orders", "orders"),
  mergedPairRule("merge-destination:removed-to-fulfillments", "fulfillments"),
  mergedPairRule("merge-destination:removed-to-invoices", "invoices"),
  mergedPairRule("merge-destination:removed-to-credit-notes", "credit-notes"),
  mergedPairRule("merge-destination:removed-to-purchases", "purchases"),
  mergedPairRule("merge-destination:removed-to-purchase-receipts", "purchase-receipts"),
  mergedPairRule("merge-destination:removed-to-purchase-bills", "purchase-bills"),
  mergedPairRule("merge-destination:removed-to-purchase-credits", "purchase-credits"),
  mergedReferenceRule(
    "merge-destination:removed-to-bookings",
    "bookings",
    [
      ["destinations", "delivery", "uid"],
      ["destinations", "collection", "uid"],
      ["uid_destination_delivery"],
      ["uid_destination_collection"],
    ],
    " Both ladders. A booking's id carries its PAIR's uid, so it never moves.",
  ),
  mergedReferenceRule("merge-destination:removed-to-out-of-service", "out-of-service", [["destination", "uid"], ["uid_destination"]]),
  mergedReferenceRule("merge-destination:removed-to-stores", "stores", [["uid_destination"]]),
  mergedReferenceRule("merge-destination:removed-to-cards", "cards", [["destination", "uid"]]),
  mergedReferenceRule(
    "merge-destination:removed-to-recurrences",
    "recurrences",
    [["prototype", "destination", "uid"]],
    " The cards a recurrence already made are moved as cards.",
  ),
  {
    id: "merge-destination:order-hash-to-files",
    source: "orders",
    target: "files",
    mode: "fan-out",
    invariant:
      "A destination's uid is inside an order's `documentSourceHash` and prints nowhere, so moving it must not flag a saved quote as out of date. A quote that matched its order before the move takes the hash of the order with only the uid moved, in the order's own transaction. One that did not match is left alone. A packing list is rendered again on read, so none is restamped.",
    enforced_by: [{
      kind: "test",
      ref: MERGE_DESTINATION_TEST + "::a saved PDF that was current stays current",
      clause:
        "a saved quote and a saved invoice PDF still match their document after the merge, and one that was already out of date still is.",
      gates: true,
    }],
    transaction: "merge-destination",
    fields: [{
      source: ["destinations"],
      target: ["recipe", "source_hash"],
      transform: "documentSourceHash of the order with the destination uid moved; a `quote` recipe only",
    }],
  },
  {
    id: "merge-destination:invoice-hash-to-files",
    source: "invoices",
    target: "files",
    mode: "fan-out",
    invariant:
      "The same rule for an invoice's saved PDFs: one that matched its invoice before the move takes the hash of the invoice with only the uid moved, in the transaction that moves it. One that did not match is left alone.",
    enforced_by: [{
      kind: "test",
      ref: MERGE_DESTINATION_TEST + "::a saved PDF that was current stays current",
      clause:
        "a saved quote and a saved invoice PDF still match their document after the merge, and one that was already out of date still is.",
      gates: true,
    }],
    transaction: "merge-destination",
    fields: [{
      source: ["destinations"],
      target: ["recipe", "source_hash"],
      transform: "documentSourceHash of the invoice with the destination uid moved; an `invoice` recipe only",
    }],
  },
  {
    id: "merge-destination:delete-removed",
    source: "destinations",
    target: "destinations",
    mode: "fan-out",
    invariant: MERGE_DESTINATION_INVARIANT +
      " The removed destination is deleted in ONE transaction that first queries every place a destination can be named and finds none, so a reference created in between makes the transaction run again. Anything left is a 409 `MERGE_INCOMPLETE`. There is no tombstone.",
    enforced_by: MERGE_DESTINATION_ENFORCEMENT,
    transaction: "merge-destination",
    fields: [{ source: ["uid"], target: ["uid"], transform: "deleted once nothing references it" }],
  },
];

const mergeDestinationTransaction: TransactionDefinition = {
  id: "merge-destination",
  description:
    "Merges one saved destination into another an operator chose (`POST /destinations/{uid}/merge`): fills the survivor's gaps, moves every reference and the removed property's units to it, and deletes the removed record once nothing names it. Every step but the last is conditional.",
  steps: [
    "merge-destination:record-to-survivor",
    "merge-destination:units-to-survivor",
    "merge-destination:removed-to-orders",
    "merge-destination:removed-to-fulfillments",
    "merge-destination:removed-to-invoices",
    "merge-destination:removed-to-credit-notes",
    "merge-destination:removed-to-purchases",
    "merge-destination:removed-to-purchase-receipts",
    "merge-destination:removed-to-purchase-bills",
    "merge-destination:removed-to-purchase-credits",
    "merge-destination:removed-to-bookings",
    "merge-destination:removed-to-out-of-service",
    "merge-destination:removed-to-stores",
    "merge-destination:removed-to-cards",
    "merge-destination:removed-to-recurrences",
    "merge-destination:order-hash-to-files",
    "merge-destination:invoice-hash-to-files",
    "merge-destination:delete-removed",
  ],
};

/** Everything `propagation/destinations.ts` contributes to the catalog. */
export const destinations: PropagationModule = {
  rules: [reparentRule, renameRule, ...mergeDestinationRules],
  transactions: [reparentTransaction, mergeDestinationTransaction],
};
