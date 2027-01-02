/**
 * Organization propagation rules — create and update transactions.
 *
 * Traced from: api-cloudrun/src/services/organizations.ts
 */
import type { RuleId } from "./ids.ts";
import type {
  CollectionRule,
  EnforcementRef,
  PropagationModule,
  TransactionDefinition,
} from "./types.ts";

// ── What checks these rules ─────────────────────────────────────────
//
// Every rule in this file has a dedicated step in the org suite that asserts the
// TARGET document after the write, which is the difference that matters: a
// cascade reaching zero targets is indistinguishable from one with nothing to
// do unless something reads the other side.
//
// ⭐ **They now have a CORPUS detector too** (api-cloudrun#711).
// `audit-denorm-freshness.ts` carries six organization rows comparing each
// stored copy against `composeOrgName(path)` re-derived from the source, scoped
// to exactly what each cascade claims to maintain — the order and invoice rows
// import the cascade's own frozen-status predicates rather than restating them.
//
// ⚠️ **It found 63 stale denorms on prod the first time it ran**, all of them
// tree-migration residue: the migration rewrote `path` in place, so no rename
// fired, so nothing carried the new composed label to the copies. That is the
// exact failure this comment used to say nobody would notice — *"caught by
// nothing until someone reads a stale name on screen"* — and it went unnoticed
// for a day because the only thing that could have seen it did not exist.

const ORG_CONTACT_BACKREF: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/organizations/organizations.test.ts::PUT - adds a contact and cross-references it",
  clause:
    "the membership half in both directions, across four steps of `Organizations CRUD` — the anchored one adds a contact and cross-references it; `PUT - removes a contact and cleans cross-reference`, `PUT - creates a new contact inline via newContacts` and `POST - an unknown contact uid is created, not rejected (#364)` carry the rest. No corpus detector covers the back-reference. Runs in `deno task test` (pre-push), not the hermetic CI gate.",
  gates: true,
};


const ORG_NAME_TO_ORDERS_TEST: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/organizations/organizations.test.ts::PUT - propagates name change to active orders",
  clause:
    "the rename reaching an ACTIVE order's `counterparty.path`, on THAT write — the CHAIN, since api-cloudrun `d06095a3`; the label is composed from it. The corpus half is beside it.",
  gates: true,
};

/** The corpus half — api-cloudrun#711. */
const ORG_NAME_TO_ORDERS_CORPUS: EnforcementRef = {
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-denorm-freshness.ts",
  clause:
    "row `update-org:name-to-orders` — `orders.counterparty.path` against the organization's own chain, scoped to NON-TERMINAL orders by the cascade's own predicate (`ORG_CASCADE_FROZEN_ORDER_STATUSES`, imported rather than restated). ⚠️ It compared `{name, path}` for one commit and was NARROWED in the same commit that stopped the writer: a freshness check on a field nothing keeps fresh is noise by construction, and it would bury the `path` signal beside it. Drift on a terminal order is counted separately and never fails: prod carries 469 of those and they are the design.",
  gates: true,
};

const ORG_NAME_TO_ORDERS: EnforcementRef[] = [ORG_NAME_TO_ORDERS_TEST, ORG_NAME_TO_ORDERS_CORPUS];

const ORG_BILLING_TO_ORDERS_TEST: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/organizations/organizations.test.ts::PUT - propagates billing_address change to active orders",
  clause:
    "the billing-address change reaching an active order's embedded snapshot, on THAT write. The corpus half is beside it.",
  gates: true,
};

/** The corpus half — api-cloudrun#711. */
const ORG_BILLING_TO_ORDERS_CORPUS: EnforcementRef = {
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-denorm-freshness.ts",
  clause:
    "row `update-org:billing-to-orders` — `orders.counterparty.billing_address` against the organization's own, same non-terminal scope. Structural equality, so a key-order difference is not drift.",
  gates: true,
};

const ORG_BILLING_TO_ORDERS: EnforcementRef[] = [ORG_BILLING_TO_ORDERS_TEST, ORG_BILLING_TO_ORDERS_CORPUS];

const ORG_NAME_TO_INVOICES_TEST: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/organizations/organizations.test.ts::PUT - propagates name change to active invoices",
  clause:
    "the rename reaching an active invoice's `counterparty.path`, on THAT write. The corpus half is beside it.",
  gates: true,
};

/** The corpus half — api-cloudrun#711. */
const ORG_NAME_TO_INVOICES_CORPUS: EnforcementRef = {
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-denorm-freshness.ts",
  clause:
    "row `update-org:name-to-invoices` — same comparison, scoped to UNSETTLED invoices by `SETTLED_STATUSES`.",
  gates: true,
};

const ORG_NAME_TO_INVOICES: EnforcementRef[] = [ORG_NAME_TO_INVOICES_TEST, ORG_NAME_TO_INVOICES_CORPUS];

/** Lands on the API's branch before the pin bump that carries this rule. */
const ORG_NAME_TO_CREDIT_NOTES: EnforcementRef[] = [
  {
    kind: "test",
    ref:
      "api-cloudrun/tests/integration/organizations/organizations.test.ts::PUT - a rename reaches an open credit note, and not a spent or void one",
    clause:
      "after one rename, and after one move, an `issued` credit note carries the new chain and keeps its `billing_address`, `xero_id` and tax facts; an `applied` and a `void` one are not written; nothing is pushed to Xero for any of them.",
    gates: true,
  },
  {
    kind: "audit",
    ref: "api-cloudrun/scripts/audit-denorm-freshness.ts",
    clause:
      "row `update-org:name-to-credit-notes` — `credit-notes.counterparty.path` against the organization's own chain, scoped to open notes by the cascade's own predicate.",
    gates: true,
  },
];

/**
 * Which credits a rename reaches, on both sides: the one sentence both rules state.
 *
 * Neither side stores a `draft` (`checkCreditRole`), so the statuses that take an
 * allocation are `issued` alone (`tests/propagation.test.ts` derives that).
 */
const OPEN_CREDIT =
  "Open is a status that takes an allocation (`accepts_allocation`, `CREDIT_NOTE_STATUS_CONTRACTS`): `issued`, on both sides, partly used or not. An `applied` or `void` credit is finished and keeps its name.";

/**
 * The order-derived pair (api-cloudrun#711, api-cloudrun#717).
 *
 * ⚠️ **The detector's oracle is the parent ORDER, not the organization**, and
 * that is deliberately STRONGER than the rule it enforces. A booking is not a
 * billing document — it has no customer of its own and carries no money a name
 * could misattribute — so there is no point in time at which one disagreeing
 * with its own order was correct, and the check needs no status predicate.
 * Comparing against the live organization instead would flag every booking on a
 * terminal order whose customer has since been renamed (~879 of 1,000 prod
 * orders), which is the detector nobody keeps switched on.
 *
 * It also catches a SECOND writer this rule does not describe: an order
 * repointed to a different organization, which strands its bookings the same way
 * and is fixed in `updateOrder`'s booking-rebuild gate.
 */
const ORG_NAME_TO_ORDER_CHILDREN_CORPUS: EnforcementRef = {
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-denorm-freshness.ts",
  clause:
    "rows `bookings←orders` and `fulfillments←orders` — each order-derived `organization` snapshot against its own order's, unfiltered. 171 bookings + 28 fulfillments repaired 2026-08-29 after an earlier repair rewrote their orders and left them behind.",
  gates: true,
};

/**
 * An org rename reaching the event cards of its orders (api-cloudrun#1093).
 * Cards were rebuilt only when their order was next edited, so a rename left
 * `card.organization.path` stale until then.
 */
const ORG_NAME_TO_CARDS: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/organizations/organizations.test.ts::a rename reaches the event cards of its live orders (api-cloudrun#1093)",
  clause:
    "after a rename, every event card of a live order under the node carries the node's new chain in `organization.path`.",
  gates: true,
};

const ORG_BILLING_TO_INVOICES_TEST: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/organizations/organizations.test.ts::PUT - propagates billing_address change to active invoices",
  clause:
    "the billing-address change reaching an active invoice, on THAT write. The corpus half is beside it.",
  gates: true,
};

/** The corpus half — api-cloudrun#711. */
const ORG_BILLING_TO_INVOICES_CORPUS: EnforcementRef = {
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-denorm-freshness.ts",
  clause:
    "row `update-org:billing-to-invoices` — same comparison and scope as the name row.",
  gates: true,
};

const ORG_BILLING_TO_INVOICES: EnforcementRef[] = [ORG_BILLING_TO_INVOICES_TEST, ORG_BILLING_TO_INVOICES_CORPUS];

const ORG_TAX_AXES_TO_ORDERS: EnforcementRef = {
  kind: "test",
  ref: "api-cloudrun/tests/integration/organizations/organizations.test.ts",
  clause:
    "an org tax-AXES change (`jurisdiction_claim` / `tax_exempt`) RE-PRICING every non-terminal, un-invoiced order — not merely re-stamping the snapshot. Unlike its five siblings this cascade moves money, so the assertion is on `items[].price.taxes` and `totals`, not on a copied string. Its corpus detector is a DIFFERENT one from theirs and stays so: `api-cloudrun/scripts/audit-order-tax-snapshot.ts` walks both directions (snapshot vs live org, and stored taxes vs recomputed), which is a re-COMPUTATION rather than a string comparison.",
  gates: true,
};

/** Lands on the API's branch before the pin bump that carries these rules. */
const ORG_NAME_TO_PAYABLES_TEST: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/organizations/organizations.test.ts::PUT - a rename reaches an open purchase, its receipt, its bills and its return card together",
  clause:
    "after one rename, an open purchase, its receipt, its unsettled bill, its open supplier credit and its return card all carry the new chain, none reads as an override on the next purchase edit, and a finished purchase, a settled bill, a spent credit and a stock movement keep the old one.",
  gates: true,
};

/** The corpus half. */
const ORG_NAME_TO_PAYABLES_CORPUS: EnforcementRef = {
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-denorm-freshness.ts",
  clause:
    "one row per payable collection: `counterparty.path` against the organization's own chain, scoped to open documents by the cascade's own predicates.",
  gates: true,
};

const ORG_NAME_TO_PAYABLES: EnforcementRef[] = [ORG_NAME_TO_PAYABLES_TEST, ORG_NAME_TO_PAYABLES_CORPUS];

const ORG_NODE_TO_TREE: EnforcementRef = {
  kind: "test",
  ref: "api-cloudrun/tests/unit/organizationTreeCoverage.test.ts",
  clause:
    "that `computeOrganizationNode` is the ONE author of `path`/`query_by_path` — no writer in `src/` or `scripts/` builds either array by hand. The one-document invariants are enforced by `OrganizationSchema`'s own refinement at every `validateBeforeWrite`, so they need no separate walker; this ratchet covers the authorship rule the schema cannot see. Hermetic, in `deno task gate`.",
  gates: true,
};

const ORG_NAME_TO_DESCENDANTS_TEST: EnforcementRef = {
  kind: "test",
  ref: "api-cloudrun/tests/integration/organizations/organizations.test.ts",
  clause:
    "a node's own rename rewriting `path[i].name` on every descendant. ⚠️ The fan-out resolves its population with `where(\"query_by_path\", \"array-contains\", uid)` — a RANGE READ, so it must run OUTSIDE the transaction that writes those nodes, which is exactly the overlap `ContendedRangeError` refuses. Max measured descendant count is 11 (Netflix).",
  gates: true,
};

/**
 * The corpus half — `audit-organization-tree.ts` arm 5.
 *
 * ⚠️ **`path[i].name` needs no row in `audit-denorm-freshness.ts` and must not
 * get one.** Arm 5 already compares every node's `path.slice(0, -1)` to its
 * parent's own `path`, segment by segment including `name`, over the whole
 * corpus — so a stale ancestor segment is caught at the highest node carrying
 * it. A second implementation would be a second oracle for one fact.
 */
const ORG_NAME_TO_DESCENDANTS_CORPUS: EnforcementRef = {
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-organization-tree.ts",
  clause:
    "arm 5 — `validateOrganizationTree` over every node, asserting `path.slice(0, -1)` equals the parent's own `path` on uid, name AND level. It plants a violation of every arm on each invocation, so a walker that stopped reaching the corpus reddens rather than reporting clean.",
  gates: true,
};

const ORG_NAME_TO_DESCENDANTS: EnforcementRef[] = [
  ORG_NAME_TO_DESCENDANTS_TEST,
  ORG_NAME_TO_DESCENDANTS_CORPUS,
];

const ORG_REPARENT_TO_DESCENDANTS: EnforcementRef = {
  kind: "test",
  ref: "api-cloudrun/tests/integration/organizations/organizations.test.ts",
  clause:
    "a re-parent rewriting the whole subtree's `path` and `query_by_path`, with `path.slice(0, -1)` still equal to each node's parent's path afterwards. Paired with `api-cloudrun/scripts/audit-organization-tree.ts`, which re-asserts every invariant over both environments and exits non-zero on a violation — arm 5 is the corpus half of this rule, and it self-tests every arm on each invocation. The six older org rules now have their own detector too (api-cloudrun#711).",
  gates: true,
};

const ORG_ACTIVITY_STAMP_UNIT: EnforcementRef = {
  kind: "test",
  ref: "api-cloudrun/tests/unit/organizationActivity.test.ts",
  clause:
    "the stamper's decision half: a create stamps every node in `counterparty.path`; a cascade-only patch (org snapshot, user name, `xero_id`, PDF version) stamps nothing; a stale or same-day candidate writes nothing; a future `collection_end` wins over the event time. Says nothing about the corpus — the backfill's audit is added with the tightening beta.",
  gates: true,
};

const ORG_ACTIVITY_SHAPE: EnforcementRef = {
  kind: "zod",
  ref: "core/src/schemas/organization.ts::activity_at",
  clause:
    "the value's SHAPE only — a Timestamp or absent, never null. Nothing in one document can say whether it is the max over its subtree.",
  gates: true,
};

// ── create-organization ──────────────────────────────────────────

const createOrganizationRules: CollectionRule[] = [
  {
    id: "create-org:org-to-contacts",
    source: "organizations",
    target: "contacts",
    mode: "co-write",
    invariant:
      "Contacts maintain a list of orgs they belong to for bidirectional navigation",
    enforced_by: [ORG_CONTACT_BACKREF],
    transaction: "create-organization",
    fields: [
      { source: ["uid"], target: ["organizations", "uid"] },
      // ⭐ **The `["organizations","name"]` mapping is GONE, not repointed**
      // (api-cloudrun#782). The edge stores the addressed uid alone and the label
      // is composed from the organization wherever it is produced, so there is no
      // second field for this co-write to author. What remains is the membership
      // itself plus its flat `array-contains` mirror — which is the whole of what
      // this edge ever meant.
      { source: ["uid"], target: ["query_by_organizations"] },
    ],
  },
  {
    id: "create-org:node-to-tree",
    source: "organizations",
    target: "organizations",
    mode: "co-write",
    invariant:
      "A node's `path` is `[...its RESOLVED parent's path, itself]` — derived from the parent that EXISTS, never from a chain the client sent, so a chain that skips, misnames or over-claims an intermediate cannot survive a write. A create with no `uid_parent` is a root. The node's own LEVEL is the writer's to state, because its parent does not give it: under an organization it may be a project or a department, and a department may hang there with no project between. This rule covers the node being created and nothing else, and no create writes an ancestor.",
    enforced_by: [ORG_NODE_TO_TREE],
    transaction: "create-organization",
    fields: [
      { source: ["path"], target: ["path"] },
      { source: ["path"], target: ["query_by_path"] },
    ],
  },
];

const createOrganizationTransaction: TransactionDefinition = {
  id: "create-organization",
  description:
    "Creates an organization with bidirectional contact cross-references and a cowritten default thread. Xero sync runs pre/post-transaction. A contact created with it is refused if its email is already on another contact.",
  steps: [
    "create-org:org-to-contacts",
    "create-org:node-to-tree",
    "cowrite-thread:organizations-to-thread",
    "cowrite-thread:thread-to-organizations",
    // ⚠️ Conditional — only when the save changed someone's roles at a node
    // (`stageAccessChange`, api-cloudrun). Declared once in `./access.ts`.
    "access:rows-to-users",
  ],
};

// ── update-organization ──────────────────────────────────────────

const updateOrganizationRules: CollectionRule[] = [
  {
    id: "update-org:name-to-orders",
    source: "organizations",
    target: "orders",
    mode: "fan-out",
    // ⭐ **The CHAIN, not the composed label** — api-cloudrun `201773b2` +
    // `d06095a3`. The cascade used to move `organization.name` and leave
    // `organization.path` behind, which is what api-cloudrun#772 was: one block
    // carrying two policies. It now moves the chain alone, and every reader
    // composes `composeOrgName(path)` from it. The rule id keeps its name
    // because a propagation id is a stable key, not a description.
    invariant:
      "Active orders carry the customer's frozen org CHAIN, and every label is composed from it — so the chain must stay current",
    enforced_by: ORG_NAME_TO_ORDERS,
    transaction: "update-organization",
    trigger: "name or re-parent change — targets active orders (not complete/canceled)",
    fields: [
      { source: ["path"], target: ["counterparty", "path"] },
    ],
  },
  {
    id: "update-org:billing-to-orders",
    source: "organizations",
    target: "orders",
    mode: "fan-out",
    invariant:
      "Active orders carry the org billing address for quote/invoice generation",
    enforced_by: ORG_BILLING_TO_ORDERS,
    transaction: "update-organization",
    trigger: "billing_address change — targets active orders",
    fields: [
      {
        source: ["billing_address"],
        target: ["counterparty", "billing_address"],
      },
    ],
  },
  {
    id: "update-org:name-to-invoices",
    source: "organizations",
    target: "invoices",
    mode: "fan-out",
    // Same move as `update-org:name-to-orders` above, same commits.
    invariant: "Active invoices carry the customer's frozen org CHAIN, and display a label composed from it",
    enforced_by: ORG_NAME_TO_INVOICES,
    transaction: "update-organization",
    trigger: "name or re-parent change — targets active invoices (not paid/void)",
    fields: [
      { source: ["path"], target: ["counterparty", "path"] },
    ],
  },
  {
    id: "update-org:name-to-credit-notes",
    source: "organizations",
    target: "credit-notes",
    mode: "fan-out",
    invariant:
      `An open credit note names its customer by the organization's current chain, as an open supplier credit does (\`update-org:name-to-purchase-credits\`). ${OPEN_CREDIT} The chain alone moves: the note's billing address, tax facts and Xero contact stay as they were copied from its invoice, and so may its name differ from a settled invoice's. Nothing is pushed: Xero is sent the contact, which the rename reaches by its own push.`,
    enforced_by: ORG_NAME_TO_CREDIT_NOTES,
    transaction: "update-organization",
    trigger: "name or re-parent change — targets open credit notes (`issued`)",
    fields: [
      { source: ["path"], target: ["counterparty", "path"] },
    ],
  },
  {
    id: "update-org:name-to-bookings",
    source: "organizations",
    target: "bookings",
    mode: "fan-out",
    invariant: "A booking's organization snapshot follows its own order's",
    enforced_by: [ORG_NAME_TO_ORDER_CHILDREN_CORPUS],
    transaction: "update-organization",
    trigger:
      "name change — fans out over the orders the cascade rewrote, which is already scoped to non-terminal. A terminal order's snapshot is frozen, so its bookings stay in agreement and there is nothing to write.",
    fields: [
      // ⭐ **The CHAIN, and only the chain — `name` is gone from these blocks as of
      // api-cloudrun#782 (population A1).** What actually reaches a booking is
      // its own ORDER's snapshot, which this cascade has just rewritten; the
      // `organizations` source named here is that value one hop upstream.
      // Carrying the chain is what lets a reader call `composeOrgName` locally,
      // with no join, and it preserves the invariant above by construction —
      // the booking holds the order's chain, so it cannot disagree with it.
      // `name` is removed from this list at contract time.
      { source: ["path"], target: ["organization", "path"] },
    ],
  },
  {
    id: "update-org:name-to-fulfillments",
    source: "organizations",
    target: "fulfillments",
    mode: "fan-out",
    invariant: "A fulfillment's organization snapshot follows its own order's",
    enforced_by: [ORG_NAME_TO_ORDER_CHILDREN_CORPUS],
    transaction: "update-organization",
    trigger: "name change — one fulfillment per rewritten order, keyed by the order's uid",
    fields: [
      // The chain — see `update-org:name-to-bookings`.
      { source: ["path"], target: ["counterparty", "path"] },
    ],
  },
  {
    id: "update-org:name-to-cards",
    source: "organizations",
    target: "cards",
    mode: "fan-out",
    invariant:
      "An event card's organization snapshot follows its own fulfillment's (api-cloudrun#1093) — so a rename or re-parent no longer leaves card.organization.path stale until the order's next edit",
    enforced_by: [ORG_NAME_TO_CARDS],
    transaction: "update-organization",
    trigger: "name or re-parent change — every event card of every rewritten order, resolved outside any transaction",
    fields: [
      { source: ["uid"], target: ["organization", "uid"] },
      { source: ["path"], target: ["organization", "path"] },
    ],
  },
  {
    id: "update-org:billing-to-invoices",
    source: "organizations",
    target: "invoices",
    mode: "fan-out",
    invariant: "Active invoices carry the org billing address",
    enforced_by: ORG_BILLING_TO_INVOICES,
    transaction: "update-organization",
    trigger: "billing_address change — targets active invoices",
    fields: [
      {
        source: ["billing_address"],
        target: ["counterparty", "billing_address"],
      },
    ],
  },
  {
    id: "update-org:tax-axes-to-orders",
    source: "organizations",
    target: "orders",
    mode: "fan-out",
    invariant:
      "An order's stored line taxes are computed under its organization's RESOLVED tax axes — `resolveTaxAxes` over the addressed node's chain: the nearest `jurisdiction_claim` supplies the level-2 jurisdiction and `tax_exempt` (true if ANY node on the chain is) zeroes the result — unless a destination names its own. ⚠️ **The axes INHERIT down the tree, so the order a change reaches is not only the edited node's own**: a department states neither axis (`OrganizationSchema` invariant 12) and answers from its project or organization.",
    enforced_by: [ORG_TAX_AXES_TO_ORDERS],
    transaction: "update-organization",
    trigger:
      "a `jurisdiction_claim` or `tax_exempt` change, or a re-parent — targets the non-terminal, un-invoiced orders addressed to any node in the affected SUBTREE whose resolved axes actually moved. A descendant project stating its own claim shields its own subtree from a claim change above it; nothing shields an exemption, which is sticky. An invoiced order is skipped: its money is already committed downstream, and `POST /orders/{uid}/tax-resync` is the deliberate repair path for it.",
    fields: [
      {
        source: ["jurisdiction_claim"],
        target: ["counterparty", "jurisdiction_claim"],
      },
      { source: ["tax_exempt"], target: ["counterparty", "tax_exempt"] },
      // ⚠️ **One entry per AXIS, not one entry naming both.** `source` is a
      // dotted PATH — `["jurisdiction_claim", "tax_exempt"]` resolves as
      // `jurisdiction_claim.tax_exempt` and matches no field, which
      // `tests/propagation.test.ts` catches. The enum was one field and so
      // needed one entry; two axes need two, on each of the two targets.
      {
        source: ["jurisdiction_claim"],
        target: ["items", "price", "taxes"],
        transform:
          "priceDocument over `documentTaxContext({ organization, documentExempt, destinations, origin, catalog, at })` — a PURE function of (items, axes, destinations, origin, catalog, asOf), which is what makes it safe under `convergeCascade`'s idempotent-apply contract",
      },
      {
        source: ["tax_exempt"],
        target: ["items", "price", "taxes"],
        transform:
          "the same priceDocument call — the exemption axis zeroes what the jurisdiction axis resolves, so both move the same target and neither is sufficient alone",
      },
      {
        source: ["jurisdiction_claim"],
        target: ["totals"],
        transform: "priceDocument's totals, a sum of the re-priced lines",
      },
      {
        source: ["tax_exempt"],
        target: ["totals"],
        transform: "priceDocument's totals, a sum of the re-priced lines",
      },
    ],
  },
  {
    id: "update-org:contacts-change",
    source: "organizations",
    target: "contacts",
    mode: "co-write",
    invariant:
      "When an org's contact list changes, added/removed contacts update their org back-references",
    enforced_by: [ORG_CONTACT_BACKREF],
    transaction: "update-organization",
    fields: [
      {
        source: [],
        target: ["organizations"],
        // ⭐ **`{uid}`, not `{uid, name}`** (api-cloudrun#782, core `72a7820`).
        // The edge's `name` was DELETED from `ContactSchema`, which is a
        // `z.strictObject` — so this line did not merely describe a field that
        // had stopped being maintained, it described a write the schema now
        // REFUSES. The label is composed from the organization wherever it is
        // produced; the edge carries the addressed uid alone.
        transform: "contacts added → add org ref {uid}",
      },
      {
        source: [],
        target: ["organizations"],
        transform: "contacts removed → remove org ref",
      },
      {
        source: [],
        target: ["query_by_organizations"],
        transform: "contacts added → add org uid",
      },
      {
        source: [],
        target: ["query_by_organizations"],
        transform: "contacts removed → remove org uid",
      },
    ],
  },
];

/**
 * What every payable half of the rename says. A purchase, its receipt and its bills are
 * compared as a whole on `counterparty` (an atom), so a copy left behind reads as an
 * operator's override and stops following its purchase.
 */
const PAYABLE_RENAME_INVARIANT =
  "🔴 A purchase, its receipt, its return card and every unsettled bill in its `query_by_bills` take the new chain in ONE transaction per purchase, and purchases that share a bill go together: each is compared with the purchase whole, so one written apart reads as an override until the next commit, and for good if that fails. A document addressed to another organization is left alone. A finished document, a unit's history, an out-of-service record, a cost rule and a stock movement keep the name they were written with, and the uid finds them. No bill is re-pushed: Xero is sent the contact, which the rename reaches by its own push, and a bill's hash reads `counterparty.uid` alone.";

const payableNameRules: CollectionRule[] = [
  {
    id: "update-org:name-to-purchases",
    source: "organizations",
    target: "purchases",
    mode: "fan-out",
    invariant: `An open purchase names its supplier by the organization's current chain. ${PAYABLE_RENAME_INVARIANT}`,
    enforced_by: ORG_NAME_TO_PAYABLES,
    transaction: "update-organization",
    trigger: "name or re-parent change — targets open purchases (not complete/canceled), the scope `update-org:name-to-orders` has",
    fields: [{ source: ["path"], target: ["counterparty", "path"] }],
  },
  {
    id: "update-org:name-to-purchase-receipts",
    source: "organizations",
    target: "purchase-receipts",
    mode: "fan-out",
    invariant: "A receipt's supplier is its own purchase's, written with it.",
    enforced_by: ORG_NAME_TO_PAYABLES,
    transaction: "update-organization",
    trigger: "name or re-parent change — the one receipt of every rewritten purchase, by the purchase's uid",
    fields: [{ source: ["path"], target: ["counterparty", "path"] }],
  },
  {
    id: "update-org:name-to-purchase-bills",
    source: "organizations",
    target: "purchase-bills",
    mode: "fan-out",
    invariant:
      "An unsettled bill names its supplier by the organization's current chain, as an unsettled invoice does. One of an open purchase is written in that purchase's transaction; one whose purchases are all finished is written alone, and then differs from them as an unsettled invoice differs from a finished order.",
    enforced_by: ORG_NAME_TO_PAYABLES,
    transaction: "update-organization",
    trigger: "name or re-parent change — targets unsettled bills (`invoiceIsFrozen` is false)",
    fields: [{ source: ["path"], target: ["counterparty", "path"] }],
  },
  {
    id: "update-org:name-to-purchase-credits",
    source: "organizations",
    target: "purchase-credits",
    mode: "fan-out",
    invariant:
      `An open supplier credit names its supplier by the organization's current chain, as an open credit note does (\`update-org:name-to-credit-notes\`). ${OPEN_CREDIT} Nothing merges a credit from its purchase, so it is written alone.`,
    enforced_by: ORG_NAME_TO_PAYABLES,
    transaction: "update-organization",
    trigger: "name or re-parent change — targets open supplier credits (`issued`)",
    fields: [{ source: ["path"], target: ["counterparty", "path"] }],
  },
  {
    id: "update-org:name-to-return-cards",
    source: "organizations",
    target: "cards",
    mode: "fan-out",
    invariant: "A subrent's return card names the supplier its purchase names, written with it (`purchase-card:purchases-to-card`).",
    enforced_by: [ORG_NAME_TO_PAYABLES_TEST],
    transaction: "update-organization",
    trigger: "name or re-parent change — the return card of every rewritten purchase that has one",
    fields: [{ source: ["path"], target: ["purchases", "supplier", "path"] }],
  },
];

const nameToDescendantsRule: CollectionRule = {
  id: "update-org:name-to-descendants",
  source: "organizations",
  target: "organizations",
  mode: "fan-out",
  invariant:
    "Every descendant embeds this node's name in its own `path`, so a rename must rewrite `path[i].name` on all of them. ⚠️ It pushes each affected LEAF's Xero contact rename (one call per leaf — Xero renders an invoice's contact from the live contact record, so CFS never touches a Xero invoice to rename a customer), and only where the COMPOSED name actually changed.",
  enforced_by: ORG_NAME_TO_DESCENDANTS,
  transaction: "update-organization",
  fields: [
    { source: ["path"], target: ["path"] },
  ],
};

const reparentRules: CollectionRule[] = [
  {
    id: "reparent-org:tree-to-descendants",
    source: "organizations",
    target: "organizations",
    mode: "fan-out",
    invariant:
      "Re-parenting a node rewrites `path` and `query_by_path` on the node and its whole subtree, recomputed through `computeOrganizationNode` rather than patched. ⚠️ **An EDGE is still not rewritten — but a document SNAPSHOT now is** (api-cloudrun#767). `contacts.organizations[]` and `destinations.organizations[]` store the addressed node's uid alone, so a move has nothing to push at them. An order and an invoice store the CHAIN, and a move is precisely what replaces every ancestor above the node's own segment — so this transaction also fires `update-org:name-to-orders` / `-to-invoices` down the whole moved subtree. 🔴 **\"Frozen at write time\" survives and is what bounds it**: the freeze is a property of the DOCUMENT'S LIFECYCLE, not of the field, so the cascade is scoped to non-terminal orders and unsettled invoices and an ISSUED document is still never rewritten by a move.",
    enforced_by: [ORG_REPARENT_TO_DESCENDANTS],
    transaction: "reparent-organization",
    fields: [
      { source: ["path"], target: ["path"] },
      { source: ["path"], target: ["query_by_path"] },
    ],
  },
  {
    id: "reparent-org:activity-to-new-ancestors",
    source: "organizations",
    target: "organizations",
    mode: "fan-out",
    invariant:
      "A move carries the moved subtree's `activity_at` onto its NEW ancestors by the same max rule the stamper uses, so a project re-homed under a dormant root lifts that root. ⚠️ **Old ancestors are never lowered** — they keep a slightly high value, which only affects sort order, and lowering would need the whole remaining subtree re-read. Conditional: it writes only where the moved subtree's value is newer.",
    enforced_by: [ORG_REPARENT_TO_DESCENDANTS, ORG_ACTIVITY_SHAPE],
    transaction: "reparent-organization",
    fields: [
      { source: ["activity_at"], target: ["activity_at"] },
    ],
  },
];

const reparentOrganizationTransaction: TransactionDefinition = {
  id: "reparent-organization",
  description:
    "Moves an organization node to a new parent (or promotes it to a root), rewriting its subtree's `path`. Its OWN transaction rather than a borrowed `update-organization`: it fires the tree rewrite plus every name and snapshot rule once per descendant, so `rules_expected` genuinely differs — and a borrowed transaction id turns the drift warning off silently.",
  steps: [
    "reparent-org:tree-to-descendants",
    "update-org:name-to-descendants",
    "update-org:name-to-orders",
    "update-org:name-to-invoices",
    "update-org:name-to-credit-notes",
    // ⚠️ **Added because they now FIRE, not to widen the declaration**
    // (api-cloudrun#789). A booking and a fulfillment copy their order's chain,
    // and `syncOrderDerivedOrganization`'s invariant is that a child holding its
    // order's chain cannot disagree with it — so once a move rewrites an order's
    // chain, it must run. They shipped firing under this transaction while
    // declared only on `update-organization`; nothing checks fired-⊄-declared, so
    // this is the declaration catching up.
    "update-org:name-to-bookings",
    "update-org:name-to-fulfillments",
    "update-org:name-to-cards",
    "update-org:name-to-purchases",
    "update-org:name-to-purchase-receipts",
    "update-org:name-to-purchase-bills",
    "update-org:name-to-purchase-credits",
    "update-org:name-to-return-cards",
    // ⚠️ **Added for the same reason, one tier later** (api-cloudrun#801). A move
    // changes which ancestors a node has, so a node that INHERITS its billing
    // address resolves to a different one afterwards — and its live orders and
    // invoices froze the old answer. `updateOrganization` now re-resolves the
    // moved subtree whenever the moved node states no address of its own, which
    // fires both billing rules under this transaction.
    //
    // 🔴 **`rules_expected` is `steps.length` — a COUNT — and the standing drift
    // query is `rules_fired_count:<rules_expected`.** So an omission here does
    // not merely understate the docs, it LOWERS THE THRESHOLD the detector
    // compares against: six declared while eight fire means a later regression
    // where the billing arm stops firing reports 6 of 6 and reads healthy. This
    // declaration is the oracle for that failure.
    //
    // ⚠️ Nothing checks fired-⊄-declared — `deno task gate` is green with these
    // firing undeclared — so the omission is silent in both directions.
    "update-org:billing-to-orders",
    "update-org:billing-to-invoices",
    // ⚠️ **Added when the tax axes began to inherit.** A move changes which
    // ancestors answer `resolveTaxAxes` for the whole moved subtree, so its live
    // un-invoiced orders reprice exactly as a billing address re-resolves above.
    "update-org:tax-axes-to-orders",
    // ⚠️ Conditional — only where the moved subtree's `activity_at` is newer
    // than a new ancestor's (api-cloudrun#979).
    "reparent-org:activity-to-new-ancestors",
    // ⚠️ **Fired and undeclared until 2026-12-15** (api-cloudrun#789's class): a
    // move that changes the moved node's contact rows co-writes both sides of
    // the edge, exactly as `update-organization` does.
    "update-org:contacts-change",
    // ⚠️ Conditional — only when the save changed someone's roles at a node
    // (`stageAccessChange`, api-cloudrun). Declared once in `./access.ts`.
    "access:rows-to-users",
    // ⚠️ Conditional: only when some file's customer scope came out different.
    // Declared once in `./files.ts`.
    "files:root-to-scope",
  ],
};

// ── organization-activity-stamp ─────────────────────────────────────
//
// 🔴 **Published in the SAME beta api-cloudrun bumps to in the commit that adds
// the stamper.** `propagationCoverage` has no pending list, so a transaction
// declared ahead of its emitter reddens every consumer pin bump — `beta.428`'s
// early `sweep-organization-active` did exactly that and `beta.429` withdrew it.

const ACTIVITY_STAMP_INVARIANT =
  "Every node in a document's `counterparty.path` (root, project, department) carries `activity_at = max(node.created_at, the latest meaningful activity on any order, invoice, purchase or bill in its subtree)`, where one document's candidate is `max(event time, the order's or purchase's latest destinations[].dates.collection_end)`. Stamped from Eventarc (`/eventarc/firestore`) with before and after in hand, so scripts and every write path are covered from one place. 🔴 **Meaningful only**: a create, a `status` change, an `items`/`dates` change on an order or purchase, a settlement or totals change on an invoice or bill — never a cascade patch, and never `updated_at` (bulk migrations stamp it). ⚠️ **A narrow per-node update, only when the candidate exceeds the stored value by more than a day** (or the key is absent through the expand third) — no `version` or `updated_at` bump, never through `updateOrganization`, so a stamp fires no rename, Xero or tax cascade, and duplicate or out-of-order at-least-once deliveries do nothing. Bookings are deliberately NOT a source: allocation recomputes patch other orders' bookings.";

const MARK_STAMP_INVARIANT =
  " ⭐ **The same event sets the side's mark** (`SIDE_CONTRACTS[side].organization_mark`) on every node of the path that lacks it: an order or invoice sets `customer`, a purchase or bill sets `supplier`. It only ever sets one, whatever the day rule above says, and it is why a mark someone cleared a moment before the document landed comes back.";

const organizationActivityStampRules: CollectionRule[] = [
  {
    id: "stamp-org-activity:orders-to-organizations",
    source: "orders",
    target: "organizations",
    mode: "fan-out",
    invariant: ACTIVITY_STAMP_INVARIANT + MARK_STAMP_INVARIANT,
    enforced_by: [ORG_ACTIVITY_STAMP_UNIT, ORG_ACTIVITY_SHAPE],
    transaction: "organization-activity-stamp",
    trigger: "onWrite:orders",
    fields: [
      { source: ["created_at"], target: ["activity_at"] },
      { source: ["destinations", "dates", "collection_end"], target: ["activity_at"] },
      { source: [], target: ["customer"], transform: "true, where it is not already" },
    ],
  },
  {
    id: "stamp-org-activity:invoices-to-organizations",
    source: "invoices",
    target: "organizations",
    mode: "fan-out",
    invariant: ACTIVITY_STAMP_INVARIANT + MARK_STAMP_INVARIANT,
    enforced_by: [ORG_ACTIVITY_STAMP_UNIT, ORG_ACTIVITY_SHAPE],
    transaction: "organization-activity-stamp",
    trigger: "onWrite:invoices",
    fields: [
      { source: ["created_at"], target: ["activity_at"] },
      { source: [], target: ["customer"], transform: "true, where it is not already" },
    ],
  },
  {
    id: "stamp-org-activity:purchases-to-organizations",
    source: "purchases",
    target: "organizations",
    mode: "fan-out",
    invariant: ACTIVITY_STAMP_INVARIANT + MARK_STAMP_INVARIANT,
    enforced_by: [ORG_ACTIVITY_STAMP_UNIT, ORG_ACTIVITY_SHAPE],
    transaction: "organization-activity-stamp",
    trigger: "onWrite:purchases",
    fields: [
      { source: ["created_at"], target: ["activity_at"] },
      { source: ["destinations", "dates", "collection_end"], target: ["activity_at"] },
      { source: [], target: ["supplier"], transform: "true, where it is not already" },
    ],
  },
  {
    id: "stamp-org-activity:purchase-bills-to-organizations",
    source: "purchase-bills",
    target: "organizations",
    mode: "fan-out",
    invariant: ACTIVITY_STAMP_INVARIANT + MARK_STAMP_INVARIANT,
    enforced_by: [ORG_ACTIVITY_STAMP_UNIT, ORG_ACTIVITY_SHAPE],
    transaction: "organization-activity-stamp",
    trigger: "onWrite:purchase-bills",
    fields: [
      { source: ["created_at"], target: ["activity_at"] },
      { source: [], target: ["supplier"], transform: "true, where it is not already" },
    ],
  },
];

const organizationActivityStampTransaction: TransactionDefinition = {
  id: "organization-activity-stamp",
  description:
    "Stamps `activity_at`, and the mark of the document's side, on every node of a written order's, invoice's, purchase's or bill's organization chain (api-cloudrun#979). Its OWN transaction, never a borrowed `update-organization`: a stamp must not read as a rename. One step fires per event, keyed on the source collection.",
  steps: [
    "stamp-org-activity:orders-to-organizations",
    "stamp-org-activity:invoices-to-organizations",
    "stamp-org-activity:purchases-to-organizations",
    "stamp-org-activity:purchase-bills-to-organizations",
  ],
};

const updateOrganizationTransaction: TransactionDefinition = {
  id: "update-organization",
  description:
    "Updates an organization with name/billing/tax cascades to its subtree's live orders, invoices and their order-derived children, and its name to its open credit notes, purchases, receipts, bills and supplier credits. Taking a mark off (`customer`, `supplier`) is refused while a document of that side names the organization, asked inside this transaction (`clearedOrganizationMarks`). A contact edge stores the organization's uid alone, so a rename has nothing to carry to it; a membership change co-writes both sides of the edge. A contact created with it is refused if its email is already on another contact. Xero sync post-transaction.",
  steps: [
    "update-org:name-to-orders",
    "update-org:billing-to-orders",
    "update-org:name-to-invoices",
    "update-org:name-to-credit-notes",
    "update-org:billing-to-invoices",
    "update-org:name-to-bookings",
    "update-org:name-to-fulfillments",
    "update-org:name-to-cards",
    "update-org:name-to-purchases",
    "update-org:name-to-purchase-receipts",
    "update-org:name-to-purchase-bills",
    "update-org:name-to-purchase-credits",
    "update-org:name-to-return-cards",
    "update-org:tax-axes-to-orders",
    "update-org:contacts-change",
    "update-org:name-to-descendants",
    // ⚠️ Conditional — only when the save changed someone's roles at a node
    // (`stageAccessChange`, api-cloudrun). Declared once in `./access.ts`.
    "access:rows-to-users",
    // ⚠️ Conditional: only when some file's customer scope came out different.
    // Declared once in `./files.ts`.
    "files:root-to-scope",
  ],
};


// ── merge-organization ──────────────────────────────────────────────
//
// An operator merges one node into another (`POST /organizations/{uid}/merge`); a
// save never does. The one they keep SURVIVES (uid, `crms_id`, Xero contact); the
// other is the LOSER: every reference to it is repointed, and then it is deleted —
// or, when its money must stay under its own Xero contact, KEPT as a tombstone that
// names the survivor (api-cloudrun#978).

const MERGE_DIR = "api-cloudrun/tests/integration/organizations/";
const MERGE_COLLISIONS = MERGE_DIR + "organizationMergeCollisions.test.ts";
const MERGE_MONEY = MERGE_DIR + "organizationMergeMoney.test.ts";
const MERGE_ROUTE = MERGE_DIR + "organizationMergeRoute.test.ts";

const MERGE_ENFORCEMENT: EnforcementRef[] = [
  {
    kind: "test",
    ref: MERGE_COLLISIONS + "::a department merges into its sibling of the same type",
    clause:
      "every reference to the loser repointed at the survivor, the loser and its thread deleted, its comments on the survivor's thread, `merged_from` set — for two departments under one project, and for two directly under one organization.",
    gates: true,
  },
  {
    kind: "test",
    ref: MERGE_MONEY + "::the money guard refuses a merge across two Xero contacts",
    clause:
      "the write-time money guard: a money document arriving AFTER the merge decided to move money, across two Xero contacts, is refused with 409 and stays where it is.",
    gates: true,
  },
  {
    kind: "test",
    ref: MERGE_MONEY + "::money across two Xero contacts TOMBSTONES the loser; its money and invoiced orders stay",
    clause:
      "the decision: a loser whose money would cross Xero contacts is kept as a tombstone — its invoices, credit notes, settlements and the orders that have an invoice stay untouched (no Xero write), everything else moves, and `merged_to` names the survivor; a shared contact merges fully.",
    gates: true,
  },
  {
    kind: "test",
    ref: MERGE_MONEY + "::a head that merges away takes its tombstones with it; a tombstone is no merge partner",
    clause:
      "a head that merges away re-points its own tombstones to the new head BEFORE it is deleted, so a chain is always one hop; merging into or again out of a tombstone is refused.",
    gates: true,
  },
  {
    kind: "test",
    ref: MERGE_MONEY + "::a paired department with money is tombstoned, and so is its PROJECT",
    clause:
      "a project left holding only tombstone children becomes a tombstone itself instead of being deleted, so the children keep the path that addresses them.",
    gates: true,
  },
  {
    kind: "test",
    ref: MERGE_ROUTE + "::route — an organization merge pairs projects by name and direct departments by type",
    clause:
      "an ORGANIZATION merge: projects pair by folded name and the departments directly under each organization pair by type, each pair merging recursively (a paired department merged away), an unpaired project or direct department moved across, and the loser root deleted. The preview names the same pairs first, and who gains a role.",
    gates: true,
  },
  {
    kind: "test",
    ref: MERGE_ROUTE + "::route — a project with money removed into its organization is tombstoned; its orders stay billable",
    clause:
      "a project removed with no survivor merges into its organization. Holding an invoice under its own contact it is tombstoned there: the invoice and its order stay, and the open order moves and freezes the organization's `xero_id`. Its departments move up and keep their level, merging where the organization already has one of the type.",
    gates: true,
  },
  {
    kind: "test",
    ref: MERGE_COLLISIONS + "::a planted reference leaves MERGE_INCOMPLETE and a re-send completes",
    clause:
      "the gated delete: the loser is deleted only when a claimed read of every referencing collection is empty, otherwise 409 `MERGE_INCOMPLETE`, and re-sending the merge resumes it.",
    gates: true,
  },
  {
    kind: "test",
    ref: "api-cloudrun/tests/unit/organizationReferenceCoverage.test.ts",
    clause:
      "the census: every organization-reference shape in core's schemas is in the merge's repoint table or in an exemption with a reason, with planted references proving the walk reaches arrays and union arms.",
    gates: true,
  },
];

/**
 * The one invariant every merge rule shares, stated once (the
 * `ACTIVITY_STAMP_INVARIANT` pattern) — each rule appends only what is its own.
 */
const MERGE_INVARIANT =
  "A merge moves the references from the LOSER to the SURVIVOR and then deletes the loser, or keeps it as a tombstone. The survivor is the node an operator chose (`POST /organizations/{uid}/merge`), and it keeps its uid, `crms_id` and Xero contact. 🔴 **Money STAYS when moving it would cross Xero contacts**: a loser whose invoices, credit notes, bills, supplier credits or settlements sit under a DIFFERENT contact (one it does not share with the survivor, and does have) keeps them — with the orders that have an invoice and the purchases that have a bill or a credit, and those documents' bookings, fulfillment, receipt and cards — untouched, so the merge writes nothing to Xero, and the loser is kept as a tombstone whose `merged_to` names the live head. The survivor's money readers widen through `merged_from`. The write-time guard still refuses (409) a money document that arrives after the merge decided to move money. ⚠️ **Repoints are compare-and-set, never a blind replace**: only the organization block, `version` and `updated_at` are patched, under an `updateTime` precondition, so a concurrent edit to the same document is kept. A loser that is deleted is deleted only when nothing references it any more, so a merge that stops part-way is resumed by re-sending the same request.";

/** The four documents that carry the organization's CHAIN and nothing else of it. */
function chainRepointRule(
  id: RuleId,
  target: "bookings" | "fulfillments" | "cards" | "out-of-service",
  /** Where it carries the chain: a sided document names it `counterparty` (one-document-model ruling 50). */
  key: "counterparty" | "organization",
): CollectionRule {
  return {
    id,
    source: "organizations",
    target,
    mode: "fan-out",
    invariant: MERGE_INVARIANT + ` A ${target} document carries the chain alone, so it takes the survivor's uid and path.`,
    enforced_by: MERGE_ENFORCEMENT,
    transaction: "merge-organization",
    fields: [
      { source: ["uid"], target: [key, "uid"] },
      { source: ["path"], target: [key, "path"] },
    ],
  };
}

/** Lands on the API's branch before the pin bump that carries these rules. */
const MERGE_PAYABLES: EnforcementRef = {
  kind: "test",
  ref: MERGE_MONEY + "::a supplier's purchases, receipts, bills and credits move together, or stay with its Xero contact",
  clause:
    "both decisions on the payable side: across two Xero contacts a loser holding only an unpaid bill is tombstoned and keeps its purchase, receipt, bill and credit; under one contact all four move with the payable settlements, units, out-of-service records, cost rules and return card, and no bill reads as an override or is re-pushed.",
  gates: true,
};

/** Who the merge's payable documents were with: `uid` and the chain, and nothing of the customer's. */
function supplierRepointRule(
  id: RuleId,
  target: "purchases" | "purchase-receipts" | "purchase-bills" | "purchase-credits" | "cards" | "out-of-service" | "units" | "products",
  key: string[],
  note: string,
): CollectionRule {
  return {
    id,
    source: "organizations",
    target,
    mode: "fan-out",
    invariant: `${MERGE_INVARIANT} ${note}`,
    enforced_by: [...MERGE_ENFORCEMENT, MERGE_PAYABLES],
    transaction: "merge-organization",
    fields: [
      { source: ["uid"], target: [...key, "uid"] },
      { source: ["path"], target: [...key, "path"] },
    ],
  };
}

const TOGETHER =
  "A purchase, its receipt, its bills and its return card move in ONE transaction, with any purchase that shares a bill, because each is compared with the purchase whole.";

/** The three billing documents that carry the full resolved snapshot. */
function snapshotRepointRule(
  id: RuleId,
  target: "orders" | "invoices" | "credit-notes",
  /** What the document does with the survivor's billing address, where it does not just take it. */
  address: { transform: string; note: string } = { transform: "resolved up the chain", note: "" },
): CollectionRule {
  return {
    id,
    source: "organizations",
    target,
    mode: "fan-out",
    invariant: MERGE_INVARIANT +
      ` A ${target} document takes the survivor's RESOLVED snapshot (\`buildResolvedOrganizationSnapshot\`), the same one a new document would freeze.` +
      (target === "orders"
        ? " Its `version` is bumped on purpose: `orders.xero_id` is the Xero QUOTE, and the bump re-pushes it under the survivor's contact — against the ~1,000/day Xero cap, so the count is logged before the merge starts."
        : " An invoice or credit-note repoint reaches Xero when it changes the Xero projection (`shouldEnqueueInvoiceEditPush` enqueues on ANY change to it, not only a status transition), which is why a merge repoints one only across a shared or absent contact and otherwise leaves it on a tombstone.") +
      address.note,
    enforced_by: MERGE_ENFORCEMENT,
    transaction: "merge-organization",
    fields: [
      { source: ["uid"], target: ["counterparty", "uid"] },
      { source: ["path"], target: ["counterparty", "path"] },
      {
        source: ["billing_address"],
        target: ["counterparty", "billing_address"],
        transform: address.transform,
      },
    ],
  };
}

const mergeOrganizationRules: CollectionRule[] = [
  snapshotRepointRule("merge-org:loser-to-orders", "orders"),
  snapshotRepointRule("merge-org:loser-to-invoices", "invoices", {
    transform: "resolved up the chain; KEPT on a frozen invoice (`invoiceIsFrozen`)",
    note:
      " A FROZEN invoice (`invoiceIsFrozen`: paid, part-paid, credited or void) keeps its own `billing_address`, the address it was settled under, and takes only the survivor's link and path (owner, 2026-12-12).",
  }),
  snapshotRepointRule("merge-org:loser-to-credit-notes", "credit-notes"),
  supplierRepointRule("merge-org:loser-to-purchases", "purchases", ["counterparty"], TOGETHER),
  supplierRepointRule("merge-org:loser-to-purchase-receipts", "purchase-receipts", ["counterparty"], TOGETHER),
  supplierRepointRule(
    "merge-org:loser-to-purchase-bills",
    "purchase-bills",
    ["counterparty"],
    TOGETHER +
      " Every bill moves, a settled one included: a bill states no address to keep. 🔴 Its Xero hash reads `counterparty.uid`, so the same write re-records `pushed_hash` where the two were in step: the contact is the same one, and Xero has nothing to learn.",
  ),
  supplierRepointRule("merge-org:loser-to-purchase-credits", "purchase-credits", ["counterparty"], "A supplier credit is money, as a bill is."),
  {
    id: "merge-org:loser-to-settlements",
    source: "organizations",
    target: "settlements",
    mode: "fan-out",
    invariant: MERGE_INVARIANT +
      " A settlement references its customer or supplier by uid alone, as `uid_counterparty` (ruling 136). It is repointed through the settlements writer, never by a second writer beside it, on both sides' rows, each with the document it settles.",
    enforced_by: MERGE_ENFORCEMENT,
    transaction: "merge-organization",
    fields: [{ source: ["uid"], target: ["uid_counterparty"] }],
  },
  chainRepointRule("merge-org:loser-to-bookings", "bookings", "organization"),
  chainRepointRule("merge-org:loser-to-fulfillments", "fulfillments", "counterparty"),
  chainRepointRule("merge-org:loser-to-cards", "cards", "organization"),
  chainRepointRule("merge-org:loser-to-out-of-service", "out-of-service", "organization"),
  supplierRepointRule("merge-org:loser-to-return-cards", "cards", ["purchases", "supplier"], TOGETHER),
  supplierRepointRule(
    "merge-org:loser-to-out-of-service-supplier",
    "out-of-service",
    ["supplier"],
    "The `supplier` of an out-of-service record is a second reference beside its `organization`, and either may name the loser. One sourced to a purchase that stays with its money stays too.",
  ),
  supplierRepointRule(
    "merge-org:loser-to-units",
    "units",
    ["serial_history", "supplier"],
    "Every entry of a unit's history moves, closed ones included, because the OPEN entry says whose the unit is and is compared by uid with the purchase it goes back on. An entry of a purchase that stays with its money stays too.",
  ),
  supplierRepointRule(
    "merge-org:loser-to-product-cost-rules",
    "products",
    ["cogs", "provider"],
    "A cost rule is matched by its provider's uid, so one left on the loser would stop applying to the survivor's purchases.",
  ),
  {
    id: "merge-org:marks-to-survivor",
    source: "organizations",
    target: "organizations",
    mode: "co-write",
    invariant: MERGE_INVARIANT + " The survivor keeps either mark: it is a customer or a supplier if it or the loser was.",
    enforced_by: [MERGE_PAYABLES],
    transaction: "merge-organization",
    fields: [
      { source: ["customer"], target: ["customer"], transform: "survivor or loser" },
      { source: ["supplier"], target: ["supplier"], transform: "survivor or loser" },
    ],
  },
  {
    id: "merge-org:loser-to-contacts",
    source: "organizations",
    target: "contacts",
    mode: "fan-out",
    invariant: MERGE_INVARIANT +
      " The contact's back-reference moves to the survivor in the merge's own transaction per contact, beside the row move (`merge-org:contacts-to-survivor`), so both sides of the edge stay in step; a contact linked to both ends ends with one edge.",
    enforced_by: MERGE_ENFORCEMENT,
    transaction: "merge-organization",
    fields: [
      { source: ["uid"], target: ["organizations", "uid"] },
      { source: ["uid"], target: ["query_by_organizations"] },
    ],
  },
  {
    id: "merge-org:contacts-to-survivor",
    source: "organizations",
    target: "organizations",
    mode: "co-write",
    invariant: MERGE_INVARIANT +
      " Each contact row on the loser moves to the survivor, and a contact named on both ends keeps ONE row holding the roles of both — a role is a grant, so a merge never drops one. It runs in the merge's own transaction per contact, not through the contact writer, which would add the row with no roles.",
    enforced_by: MERGE_ENFORCEMENT,
    transaction: "merge-organization",
    fields: [
      { source: ["contacts", "uid"], target: ["contacts", "uid"] },
      { source: ["contacts", "first_name"], target: ["contacts", "first_name"] },
      { source: ["contacts", "middle_name"], target: ["contacts", "middle_name"] },
      { source: ["contacts", "last_name"], target: ["contacts", "last_name"] },
      { source: ["contacts", "pronunciation"], target: ["contacts", "pronunciation"] },
      { source: ["contacts", "roles"], target: ["contacts", "roles"], transform: "union per contact" },
      { source: ["query_by_contacts"], target: ["query_by_contacts"], transform: "union" },
      { source: ["query_by_roles"], target: ["query_by_roles"], transform: "every role on the survivor's rows" },
    ],
  },
  {
    id: "merge-org:activity-to-survivor",
    source: "organizations",
    target: "organizations",
    mode: "co-write",
    invariant: MERGE_INVARIANT +
      " The survivor's `activity_at` becomes the later of the two, by the stamper's max rule — the loser's documents are now the survivor's.",
    enforced_by: [...MERGE_ENFORCEMENT, ORG_ACTIVITY_SHAPE],
    transaction: "merge-organization",
    fields: [{ source: ["activity_at"], target: ["activity_at"], transform: "max(survivor, loser)" }],
  },
  {
    id: "merge-org:merged-from-to-survivor",
    source: "organizations",
    target: "organizations",
    mode: "co-write",
    invariant: MERGE_INVARIANT +
      " The survivor records the loser's uid in `merged_from`, carried transitively (`survivor ∪ loser ∪ loser.merged_from`). It is a record of the merge, never recomputed, and it is what keeps the loser's saved statements, activity and comment sources findable: they are history and keep the loser's uid.",
    enforced_by: MERGE_ENFORCEMENT,
    transaction: "merge-organization",
    fields: [{ source: ["uid"], target: ["merged_from"] }],
  },
  {
    id: "merge-org:delete-loser",
    source: "organizations",
    target: "organizations",
    mode: "fan-out",
    invariant: MERGE_INVARIANT +
      " The loser and its default thread are deleted in ONE transaction that first reads every referencing collection and finds it empty. Mutually exclusive with `merge-org:tombstone-loser` and `merge-org:tombstone-parent`: a merge either deletes its loser or keeps it.",
    enforced_by: MERGE_ENFORCEMENT,
    transaction: "merge-organization",
    fields: [{ source: ["uid"], target: ["uid"], transform: "deleted once nothing references it" }],
  },
  {
    id: "merge-org:tombstone-loser",
    source: "organizations",
    target: "organizations",
    mode: "co-write",
    invariant: MERGE_INVARIANT +
      " The loser's `merged_to` is written with the SURVIVOR's uid, after the survivor's `merged_from` already lists the loser, so `s.merged_from ∋ n` holds at every instant `n.merged_to = s` does. The loser keeps its path, its name and its Xero contact (renamed `Merged #N · …` and archived, best-effort), and is DORMANT and refused as a write target.",
    enforced_by: MERGE_ENFORCEMENT,
    transaction: "merge-organization",
    fields: [{ source: ["uid"], target: ["merged_to"], transform: "the survivor's uid" }],
  },
  {
    id: "merge-org:merged-to-to-tombstones",
    source: "organizations",
    target: "organizations",
    mode: "fan-out",
    invariant: MERGE_INVARIANT +
      " A tombstone names a LIVE head, so when a head merges away, every tombstone that named it is re-pointed to the new head BEFORE the head is deleted or tombstoned itself. Without it a chain of two hops, or a pointer at a deleted document, would exist.",
    enforced_by: MERGE_ENFORCEMENT,
    transaction: "merge-organization",
    fields: [{ source: ["uid"], target: ["merged_to"], transform: "the new head's uid" }],
  },
  {
    id: "merge-org:tombstone-parent",
    source: "organizations",
    target: "organizations",
    mode: "co-write",
    invariant: MERGE_INVARIANT +
      " A merged-away node whose remaining children are all tombstones becomes a tombstone itself rather than being deleted: deleting it would strand the children's `path`, which is what addresses their money. A project whose departments merged and left tombstones behind is the case.",
    enforced_by: MERGE_ENFORCEMENT,
    transaction: "merge-organization",
    fields: [{ source: ["uid"], target: ["merged_to"], transform: "the survivor's uid" }],
  },
];

const mergeOrganizationTransaction: TransactionDefinition = {
  id: "merge-organization",
  description:
    "Merges an organization node into another at its own level, the one an operator chose to remove it into (`POST /organizations/{uid}/merge`), except that a project removed with no survivor merges into the organization above it: repoints the references that may move, moves its comments, records it in the survivor's `merged_from`, and then deletes the loser — or keeps it as a tombstone naming the survivor when its money must stay under its own Xero contact. A project merge pairs its departments by type; an organization merge pairs its projects by case-folded name and the departments directly under each by type. A pair merges (recursively, the whole tree pre-flighted before the first write), the rest move. Every step is conditional: a step with nothing to repoint does not fire, and the delete and tombstone steps are mutually exclusive, so a merge never fires them all.",
  steps: [
    "merge-org:loser-to-orders",
    "merge-org:loser-to-invoices",
    "merge-org:loser-to-credit-notes",
    "merge-org:loser-to-purchases",
    "merge-org:loser-to-purchase-receipts",
    "merge-org:loser-to-purchase-bills",
    "merge-org:loser-to-purchase-credits",
    "merge-org:loser-to-settlements",
    "merge-org:loser-to-bookings",
    "merge-org:loser-to-fulfillments",
    "merge-org:loser-to-cards",
    "merge-org:loser-to-return-cards",
    "merge-org:loser-to-out-of-service",
    "merge-org:loser-to-out-of-service-supplier",
    "merge-org:loser-to-units",
    "merge-org:loser-to-product-cost-rules",
    "merge-org:marks-to-survivor",
    "merge-org:loser-to-contacts",
    "merge-org:contacts-to-survivor",
    "merge-org:thread-comments-to-survivor",
    "merge-org:activity-to-survivor",
    "merge-org:merged-from-to-survivor",
    "merge-org:merged-to-to-tombstones",
    "merge-org:delete-loser",
    "merge-org:tombstone-loser",
    "merge-org:tombstone-parent",
    // ⚠️ Conditional — only when the save changed someone's roles at a node
    // (`stageAccessChange`, api-cloudrun). Declared once in `./access.ts`.
    "access:rows-to-users",
    // ⚠️ Conditional: only when some file's customer scope came out different.
    // Declared once in `./files.ts`.
    "files:root-to-scope",
  ],
};

// ── Module ──────────────────────────────────────────────────────────
/** Everything `propagation/organizations.ts` contributes to the propagation catalog. */
export const organizations: PropagationModule = {
  rules: [
    ...createOrganizationRules,
    ...updateOrganizationRules,
    ...payableNameRules,
    nameToDescendantsRule,
    ...reparentRules,
    ...organizationActivityStampRules,
    ...mergeOrganizationRules,
  ],
  transactions: [
    createOrganizationTransaction,
    updateOrganizationTransaction,
    reparentOrganizationTransaction,
    organizationActivityStampTransaction,
    mergeOrganizationTransaction,
  ],
};
