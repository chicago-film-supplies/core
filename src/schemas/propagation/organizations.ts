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

const ORG_NODE_TO_TREE: EnforcementRef = {
  kind: "test",
  ref: "api-cloudrun/tests/unit/organizationTreeCoverage.test.ts",
  clause:
    "that `computeOrganizationNode` is the ONE author of `path`/`query_by_path` — no writer in `src/` or `scripts/` builds either array by hand. The four one-document invariants are enforced by `OrganizationSchema`'s own refinement at every `validateBeforeWrite`, so they need no separate walker; this ratchet covers the authorship rule the schema cannot see. Hermetic, in `deno task gate`.",
  gates: true,
};

const ORG_MINT_DERIVED_PROJECT: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/organizations/organizations.test.ts::POST - a department naming an ORGANIZATION mints the derived (default) project between them",
  clause:
    "the mint on the first department, the REUSE on the second (asserted as a count of the parent's derived children, which is the only thing that separates reuse from a silent duplicate — invariant 6 would refuse neither), and that a department created under a PROJECT mints nothing. The minted node's `crms_id`/`xero_id` are asserted null against the mocked CRMS/Xero, which is what proves it did not recurse through the create path. ⚠️ No corpus detector: `scripts/audit-organization-tree.ts` arm 0 would catch a MALFORMED mint but cannot see a missing one, since a department that was never created leaves nothing behind. Runs in `deno task test` (pre-push), not the hermetic CI gate.",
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
    "arm 5 — `validateOrganizationTree` over every node, asserting `path.slice(0, -1)` equals the parent's own `path` on uid, name AND derived. It plants a violation of every arm on each invocation, so a walker that stopped reaching the corpus reddens rather than reporting clean.",
  gates: true,
};

const ORG_NAME_TO_DESCENDANTS: EnforcementRef[] = [
  ORG_NAME_TO_DESCENDANTS_TEST,
  ORG_NAME_TO_DESCENDANTS_CORPUS,
];

/** The third writer — a project removed into a root with no `(default)` (api-cloudrun#978). */
const ORG_MINT_ON_REMOVE: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/organizations/organizationMergeRoute.test.ts::route — a project removed with NO survivor mints the root's (default) and moves its departments",
  clause:
    "the REMOVAL arm: a project removed with no survivor mints exactly one `(default)` under a root that had none, with `xero_id` null, moves its departments under it and records itself in its `merged_from`; a second removal under the same root REUSES it (asserted as a count). A `(default)` refused as the removed node mints nothing.",
  gates: true,
};

const ORG_MINT_ON_REPARENT: EnforcementRef[] = [
  {
    kind: "test",
    ref:
      "api-cloudrun/tests/integration/organizations/organizations.test.ts::PUT - PROMOTING a project with typed departments keeps them departments (api-cloudrun#1153 case 1)",
    clause:
      "the RE-PARENT arm, case 1: a project promoted to a root keeps its typed departments at depth 3 under exactly one minted derived child, with `crms_id`/`xero_id` null.",
    gates: true,
  },
  {
    kind: "test",
    ref:
      "api-cloudrun/tests/integration/organizations/organizations.test.ts::PUT - a department moved to an ORGANIZATION reuses its derived project (api-cloudrun#1153 case 2)",
    clause:
      "the RE-PARENT arm, case 2: a typed department moved under a root reuses that root's existing `(default)` — asserted as a COUNT of derived children, the only thing that separates reuse from a silent duplicate — or mints one when there is none.",
    gates: true,
  },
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
      "A node's `path` is `[...its RESOLVED parent's path, itself]` — derived from the parent that EXISTS, never from a chain the client sent, so a chain that skips, misnames or over-claims an intermediate cannot survive a write. A create with no `uid_parent` is a root. ⚠️ **This rule covers THE NODE BEING CREATED and nothing else.** It once carried a second claim — that the API never mints an ancestor, the only inventor being a one-shot migration script — and both halves of that expired: the script was written, run and deleted, and the live create path now mints a derived `(default)` project when a department names a depth-1 parent. That mint is `create-org:mint-derived-project`, deliberately its OWN id rather than folded in here, because it writes a DIFFERENT document — an ancestor, which is neither this node nor a descendant — and because `path → path` below would otherwise mean two documents at once.",
    enforced_by: [ORG_NODE_TO_TREE],
    transaction: "create-organization",
    fields: [
      { source: ["path"], target: ["path"] },
      { source: ["path"], target: ["query_by_path"] },
      // ⚠️ The `uid → derived_from.source_uid` mapping that stood here is GONE
      // (api-cloudrun#1153). It described the MINTED ancestor, which this rule
      // does not write, and `create-org:mint-derived-project` already declares
      // it — so it said one fact twice, on the wrong rule.
    ],
  },
  {
    id: "create-org:mint-derived-project",
    source: "organizations",
    target: "organizations",
    mode: "co-write",
    invariant:
      "A DEPARTMENT may sit under an ORGANIZATION only through a project, and the server supplies that project level when nobody named one. It fires from THREE writers: a CREATE whose department names a depth-1 parent; a RE-PARENT (api-cloudrun#1153) — a typed department moved under a root, or a project promoted to a root while it holds typed departments, whose departments are rehung under one minted `(default)` below it; and a PROJECT REMOVED with \"no project\" (`POST /organizations/{uid}/merge` with no `survivor_uid`, api-cloudrun#978), which merges into its root's `(default)` and mints one first, in its own transaction under `merge-organization`, when there is none. Invariant 8 is a biconditional — a non-derived depth-3 node must name a `department-types` entry and nothing shallower may — so a department needs a project above it; requiring the operator to invent one first is two documents and two round trips through a blank form. So when `uid_department_type` is set and the resolved parent is at depth 1, this REUSES the parent's existing derived project or MINTS one: `name: \"(default)\"`, `derived: true`, `derived_from: { source_uid: <the new department>, reason: \"minted-project\" }`. `composeOrgName` drops a derived segment, so the label reads `Waterloo West Productions LLC / Grip` and no `(default)` reaches an invoice, a Xero contact or a picker. ⚠️ **REUSE-FIRST is load-bearing, not an optimisation**: invariant 6 scopes sibling-name uniqueness to NON-derived siblings, so a second `(default)` would not be refused — it would silently coexist. 🔴 **The mint must NOT recurse through the create path**: that POSTs a live CRMS member and creates a live Xero contact, and a derived ancestor carries `crms_id: null` / `xero_id: null` by construction. It is written as a plain document in the same transaction, the way the retired migration did, with its own co-written thread. ⚠️ **A promoted project mints WITHOUT the reuse read**: a `(default)` only ever sits at depth 2 under a root, so a node that has just become a root cannot already have one, and a subtree read there would overlap a concurrent create under the moved project.",
    enforced_by: [ORG_MINT_DERIVED_PROJECT, ...ORG_MINT_ON_REPARENT, ORG_MINT_ON_REMOVE],
    transaction: "create-organization",
    trigger:
      "a create carrying `uid_department_type` whose resolved parent is at depth 1; or a re-parent that would leave a typed department at depth 2 — the department itself moved under a root (reuse first), or its project promoted to a root (always a mint); or a project removed into a root that has no `(default)` yet (reuse first)",
    fields: [
      { source: ["path"], target: ["path"] },
      { source: ["path"], target: ["query_by_path"] },
      // `derived_from.reason` is the constant `"minted-project"`, not a value
      // carried from any source field, so it has no mapping.
      { source: ["uid"], target: ["derived_from", "source_uid"] },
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
    // ⚠️ Conditional — it fires only for a department naming a depth-1 parent.
    // `propagationCoverage` resolves a step from the `rules_fired` binding at the
    // call site and follows a `push`, so a conditional arm satisfies it exactly
    // as `create-org:org-to-contacts` already does.
    "create-org:mint-derived-project",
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
    // ⚠️ Conditional — only where the move would otherwise leave a typed
    // department at depth 2, and only on a MINT, never a reuse
    // (api-cloudrun#1153).
    "create-org:mint-derived-project",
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
  "Every node in a document's `counterparty.path` (root, project, department) carries `activity_at = max(node.created_at, the latest meaningful activity on any order or invoice in its subtree)`, where one document's candidate is `max(event time, the order's latest destinations[].dates.collection_end)`. Stamped from Eventarc (`/eventarc/firestore`) with before and after in hand, so scripts and every write path are covered from one place. 🔴 **Meaningful only**: a create, a `status` change, an `items`/`dates` change on an order, a settlement or totals change on an invoice — never a cascade patch, and never `updated_at` (bulk migrations stamp it). ⚠️ **A narrow per-node update, only when the candidate exceeds the stored value by more than a day** (or the key is absent through the expand third) — no `version` or `updated_at` bump, never through `updateOrganization`, so a stamp fires no rename, Xero or tax cascade, and duplicate or out-of-order at-least-once deliveries do nothing. Bookings are deliberately NOT a source: allocation recomputes patch other orders' bookings.";

const organizationActivityStampRules: CollectionRule[] = [
  {
    id: "stamp-org-activity:orders-to-organizations",
    source: "orders",
    target: "organizations",
    mode: "fan-out",
    invariant: ACTIVITY_STAMP_INVARIANT,
    enforced_by: [ORG_ACTIVITY_STAMP_UNIT, ORG_ACTIVITY_SHAPE],
    transaction: "organization-activity-stamp",
    trigger: "onWrite:orders",
    fields: [
      { source: ["created_at"], target: ["activity_at"] },
      { source: ["destinations", "dates", "collection_end"], target: ["activity_at"] },
    ],
  },
  {
    id: "stamp-org-activity:invoices-to-organizations",
    source: "invoices",
    target: "organizations",
    mode: "fan-out",
    invariant: ACTIVITY_STAMP_INVARIANT,
    enforced_by: [ORG_ACTIVITY_STAMP_UNIT, ORG_ACTIVITY_SHAPE],
    transaction: "organization-activity-stamp",
    trigger: "onWrite:invoices",
    fields: [
      { source: ["created_at"], target: ["activity_at"] },
    ],
  },
];

const organizationActivityStampTransaction: TransactionDefinition = {
  id: "organization-activity-stamp",
  description:
    "Stamps `activity_at` on every node of a written order's or invoice's organization chain (api-cloudrun#979). Its OWN transaction, never a borrowed `update-organization`: a stamp must not read as a rename. One of the two steps fires per event, keyed on the source collection.",
  steps: [
    "stamp-org-activity:orders-to-organizations",
    "stamp-org-activity:invoices-to-organizations",
  ],
};

const updateOrganizationTransaction: TransactionDefinition = {
  id: "update-organization",
  description:
    "Updates an organization with name/billing/tax cascades to its subtree's live orders, invoices and their order-derived children. A contact edge stores the organization's uid alone, so a rename has nothing to carry to it; a membership change co-writes both sides of the edge. A contact created with it is refused if its email is already on another contact. Xero sync post-transaction.",
  steps: [
    "update-org:name-to-orders",
    "update-org:billing-to-orders",
    "update-org:name-to-invoices",
    "update-org:billing-to-invoices",
    "update-org:name-to-bookings",
    "update-org:name-to-fulfillments",
    "update-org:name-to-cards",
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
// api-cloudrun#1153. A re-parent that would put a node beside a sibling it
// collides with — a department of the same type, or a project of the same
// case-folded name — MERGES it into that sibling instead of failing. The
// sibling already there SURVIVES (uid, `crms_id`, Xero contact); the moved node
// is the LOSER: every reference to it is repointed, and then it is deleted — or,
// when its money must stay under its own Xero contact, KEPT as a tombstone that
// names the survivor (api-cloudrun#978).

const MERGE_DIR = "api-cloudrun/tests/integration/organizations/";
const MERGE_COLLISIONS = MERGE_DIR + "organizationMergeCollisions.test.ts";
const MERGE_MONEY = MERGE_DIR + "organizationMergeMoney.test.ts";
const MERGE_ROUTE = MERGE_DIR + "organizationMergeRoute.test.ts";

const MERGE_ENFORCEMENT: EnforcementRef[] = [
  {
    kind: "test",
    ref: MERGE_COLLISIONS + "::a department collision under a (default) merges into the survivor",
    clause:
      "every reference to the loser repointed at the survivor, the loser and its thread deleted, its comments on the survivor's thread, `merged_from` set — for a collision under a `(default)` and under a named project.",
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
    ref: MERGE_ROUTE + "::route — an organization merge pairs projects by name and (default) with (default)",
    clause:
      "an ORGANIZATION merge: projects pair by case-folded name and `(default)` with `(default)`, each pair merging recursively (a paired department merged away), an unpaired project moved across, the unpaired `(default)` department moved under the survivor's `(default)`, and the loser root deleted. The preview names the same pairs first.",
    gates: true,
  },
  {
    kind: "test",
    ref: MERGE_ROUTE + "::route — a project with money removed into (default) is tombstoned; its orders stay billable",
    clause:
      "a project removed into its root's `(default)` while it holds an invoice under its own contact is tombstoned onto the minted `(default)`; the invoice and its order stay, the open order moves and freezes the ROOT's `xero_id`, since a `(default)` bills its root's contact.",
    gates: true,
  },
  {
    kind: "test",
    ref: MERGE_COLLISIONS + "::a planted reference leaves MERGE_INCOMPLETE and a re-send completes",
    clause:
      "the gated delete: the loser is deleted only when a claimed read of every referencing collection is empty, otherwise 409 `MERGE_INCOMPLETE`, and re-sending the PUT resumes.",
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
  "A merge moves the references from the LOSER to the SURVIVOR and then deletes the loser, or keeps it as a tombstone. The survivor is the node the move collided with, or the node an operator chose (`POST /organizations/{uid}/merge`), and it keeps its uid, `crms_id` and Xero contact. A root's `(default)` survivor has no contact of its own: its documents bill the ROOT's, so the money decision compares against the root's. 🔴 **Money STAYS when moving it would cross Xero contacts**: a loser whose invoices, credit notes or settlements sit under a DIFFERENT contact (one it does not share with the survivor, and does have) keeps them — with the orders that have an invoice, and those orders' bookings, fulfillment and cards — untouched, so the merge writes nothing to Xero, and the loser is kept as a tombstone whose `merged_to` names the live head. The survivor's money readers widen through `merged_from`. The write-time guard still refuses (409) a money document that arrives after the merge decided to move money. ⚠️ **Repoints are compare-and-set, never a blind replace**: only the organization block, `version` and `updated_at` are patched, under an `updateTime` precondition, so a concurrent edit to the same document is kept. A loser that is deleted is deleted only when nothing references it any more, so a merge that stops part-way is resumed by re-sending the same request.";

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
  {
    id: "merge-org:loser-to-settlements",
    source: "organizations",
    target: "settlements",
    mode: "fan-out",
    invariant: MERGE_INVARIANT +
      " A receivable settlement references its customer by uid alone, as `uid_counterparty` (ruling 136). It is repointed through the settlements writer, never by a second writer beside it, and only on rows whose refs are receivable: a supplier's uid is a different collection's.",
    enforced_by: MERGE_ENFORCEMENT,
    transaction: "merge-organization",
    fields: [{ source: ["uid"], target: ["uid_counterparty"], transform: "receivable rows only" }],
  },
  chainRepointRule("merge-org:loser-to-bookings", "bookings", "organization"),
  chainRepointRule("merge-org:loser-to-fulfillments", "fulfillments", "counterparty"),
  chainRepointRule("merge-org:loser-to-cards", "cards", "organization"),
  chainRepointRule("merge-org:loser-to-out-of-service", "out-of-service", "organization"),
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
    "Merges an organization node into another at the same level — the sibling a re-parent collided with, or the node an operator chose to remove it into (`POST /organizations/{uid}/merge`; a project removed with no survivor goes into its root's `(default)`, minted first when there is none): repoints the references that may move, moves its comments, records it in the survivor's `merged_from`, and then deletes the loser — or keeps it as a tombstone naming the survivor when its money must stay under its own Xero contact. A project merge pairs its departments by type; an organization merge pairs its projects by case-folded name and `(default)` with `(default)`. A pair merges (recursively, the whole tree pre-flighted before the first write), the rest move. Every step is conditional: a step with nothing to repoint does not fire, and the delete and tombstone steps are mutually exclusive, so a merge never fires them all.",
  steps: [
    "merge-org:loser-to-orders",
    "merge-org:loser-to-invoices",
    "merge-org:loser-to-credit-notes",
    "merge-org:loser-to-settlements",
    "merge-org:loser-to-bookings",
    "merge-org:loser-to-fulfillments",
    "merge-org:loser-to-cards",
    "merge-org:loser-to-out-of-service",
    "merge-org:loser-to-contacts",
    "merge-org:contacts-to-survivor",
    "merge-org:thread-comments-to-survivor",
    "merge-org:activity-to-survivor",
    "merge-org:merged-from-to-survivor",
    "merge-org:merged-to-to-tombstones",
    "merge-org:delete-loser",
    "merge-org:tombstone-loser",
    "merge-org:tombstone-parent",
    // ⚠️ Conditional — only a project removed with no survivor into a root that
    // had no `(default)` yet (api-cloudrun#978). The mint runs in its own
    // transaction just before the merge, and is logged on the merge's record.
    "create-org:mint-derived-project",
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
