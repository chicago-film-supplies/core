/**
 * Product propagation rules — create-product and update-product transactions.
 *
 * Traced from: api-cloudrun/src/services/products.ts
 */
import type {
  CollectionRule,
  EnforcementRef,
  PropagationModule,
  TransactionDefinition,
} from "./types.ts";

// ── What checks these rules ─────────────────────────────────────────
//
// `audit-component-graph.ts` names these four rules in its own header and says
// which clause of each it can decide, so the pointers below are its statement
// rather than a re-derivation of it.

/** Properties 1 + 2 — the two readings of the same relationship. */
const COMPONENT_RECIPROCITY: EnforcementRef = {
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-component-graph.ts",
  clause:
    "properties 1 + 2 — `P.components ∋ C ⟺ C.component_of ∋ P`, and the flat `query_by_components` / `query_by_component_of` arrays equalling their entry sets. The two are deliberately separate: they are the same relationship read as entries and as the uid array the cascade's own fan-out query uses, so neither can certify the other. Exit 0 clean / 1 defects / 2 INCONCLUSIVE.",
  gates: true,
};

/** Properties 3 + 4 + 5 — the unconditional half of the catalog cascade. */
const COMPONENT_CATALOG_CASCADE: EnforcementRef = {
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-component-graph.ts",
  clause:
    "properties 3 + 4 + 5 — every entry's catalog fields (`name`, `active`, `type`, `stock_method`, `crms_id`) equal `products/{uid}`'s, `alternates[].name` likewise, and a component `path` anchors at `path[0]` with every segment resolving. The path property is asserted DIRECTLY rather than by recomputing and comparing — the fixed-point hole that let `audit-item-paths.ts` certify 79 wrong items.",
  gates: true,
};

/**
 * ⚠️ **This describes `update-product:price-to-components`, NOT
 * `component-entry-to-parents`.** That rule's business half turned out to have
 * no override to detect at all — its nested rows are DERIVED — so it replaces
 * unconditionally and the undecidability below never applies to it
 * (api-cloudrun#861). The clause is retained because the audit's authored-side
 * arm and the `price-to-components` cascade both still turn on it.
 *
 * ⚠️ The BUSINESS-field half of the AUTHORED direction is undecidable
 * from a snapshot, and the audit says so rather than guessing. A parent that
 * deliberately prices its bundled component differently is indistinguishable, in
 * stored data, from one whose cascade was missed — both read as "parent value ≠
 * component's own value". Separating them needs the pre-update value, which no
 * SNAPSHOT retains — but the WRITE PATH does. That is the whole basis of
 * `update-product:price-to-components`: `afterProductWrite` is handed both the
 * old and the new document, so it can ask "does this entry still carry the value
 * the product is moving AWAY from?" — a question no later reader of stored data
 * can reconstruct. So the audit reports those divergences as INFORMATIONAL and
 * never fails on them, and this pointer claims only the catalog clause.
 */
const COMPONENT_ENTRY_CATALOG_ONLY: EnforcementRef = {
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-component-graph.ts",
  clause:
    "the CATALOG clause only. The override-aware business fields (`price`, `quantity`, `inclusion_type`, `zero_priced`, `description`) are reported INFORMATIONAL and never fail the run — no snapshot property separates a deliberate override from a missed cascade, and asserting equality would report every legitimate override as a defect (`audit-booking-prices.ts` was the cautionary case, measuring its own claim violated ~38% of the time — that script has since been DELETED along with the booking money fields it verified, api-cloudrun `4635c019`, so the lesson is recorded here rather than pointed at).",
  gates: true,
};

/**
 * The price cascade is verified on the WRITER path, because it cannot be
 * verified on the corpus — see {@link COMPONENT_ENTRY_CATALOG_ONLY}. The test
 * carries all three verdicts, and the third is the one that decides whether the
 * normalization works: an entry that OMITS `replacement_cents` while the product
 * holds `null` must read as "still carries the old value" and be refreshed. A
 * fixture whose entry has the key present passes either way.
 */
const COMPONENT_PRICE_CASCADE_TESTED: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/eventarc/afterProductWrite.test.ts::price change refreshes a non-overridden component entry and leaves an override alone",
  clause:
    "the writer path — a product price change refreshes entries still carrying the pre-update value, leaves a diverging (overridden) entry alone, and treats an ABSENT nullable key as equal to a stored `null`. Runs in `deno task test` (pre-push), not the hermetic CI gate.",
  gates: true,
};

/**
 * ⚠️ **The audit cannot verify this rule, and adding the cascade does NOT make
 * it able to.** The snapshot property is the same one
 * {@link COMPONENT_ENTRY_CATALOG_ONLY} records as undecidable: a diverging entry
 * is either a deliberate override or a missed cascade. So the price stance stays
 * INFORMATIONAL, and this pointer exists to say that the audit is NOT a check on
 * this rule — not to claim it as one.
 */
const COMPONENT_PRICE_CASCADE_UNAUDITABLE: EnforcementRef = {
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-component-graph.ts",
  clause:
    "NOTHING of this rule. `price` is a BUSINESS field there, reported under `business_field_divergence` and never failing the run, because no snapshot separates an override from a missed cascade. Recorded so the next reader does not mistake the audit's coverage of the CATALOG fields for coverage of this one.",
  gates: false,
};

const COMPONENT_RECIPROCITY_TESTED: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/products/updateProductPropagation.test.ts::PUT components add/remove maintains component_of back-refs incl. the webshop mirror",
  clause:
    "the writer path — adding and removing components maintains `component_of` back-refs on the affected products, including the webshop mirror. Runs in `deno task test` (pre-push), not the hermetic CI gate.",
  gates: true,
};

/**
 * ⚠️ COUNT ONLY. `audit-denorm-counts.ts` compares `tag.count` to
 * `tag.products.length` — a denorm against its own sibling array. **It never
 * reads `products`**, so a tag whose `products[]` names a product that no
 * longer references it passes cleanly. The membership half is the pointer
 * below, and that one cannot fail.
 */
const DENORM_COUNT: EnforcementRef = {
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-denorm-counts.ts",
  clause:
    "the `count display` half ONLY — stored `count` equals the length of the doc's own membership array. It reads neither `products` nor any product's tag list, so it says nothing about whether the membership itself is right.",
  gates: true,
};

/**
 * `audit-data-integrity.ts` checks membership in both directions — its sections
 * 2, 4 and 5: tracking-category→product stale entries, product→tag orphan refs,
 * tag→product stale entries.
 *
 * ⚠️ **It USED to end on a bare `Deno.exit()`** — exit 0 unconditionally, however
 * many issues it had just printed — and this entry carried `gates: false` for
 * that reason. api-cloudrun fixed it on 2026-08-12 (`0 clean / 1 error / 2
 * drift`, with the reasoning at the call site) and nothing propagated the change
 * back here, so the catalog under-claimed a live gate for six days. Corrected
 * 2026-08-18 while converting the ref to an anchor.
 */
const DENORM_MEMBERSHIP: EnforcementRef = {
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-data-integrity.ts::── 4. Products → Tags",
  clause:
    "the `track which products reference them` half — orphan and stale entries in both directions, and it exits 2 on any finding.",
  gates: true,
};

/**
 * The Xero-membership half is the one that fails silently: Xero accepts a line
 * whose `TrackingOptionID` is unknown, returns 200, and DISCARDS the element, so
 * the line reports as untracked revenue with nothing recording it. Shape
 * validation cannot see that — a dead uuid is a well-formed uuid — which is why
 * this audit checks MEMBERSHIP against the live tenant.
 */
const XERO_TRACKING_MEMBERSHIP: EnforcementRef = {
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-xero-tracking-options.ts",
  clause:
    "six independent assertions over the registration — `option_dead` (not a live Xero option), `option_null` (active product with none), `denorm_stale` (option ≠ its own category's), `orphan_option` (no category link, so the true value is unrecoverable), `category_option_dead`, and a three-way `count_drift` (`count` vs `products{}` size vs the real back-refs). Exit 0 / 1 / 2 INCONCLUSIVE — a quota-refused run cannot be mistaken for a passing one.",
  gates: true,
};

/** The replacement-registration clause, asserted where it was broken. */
const REPLACEMENT_REGISTRATION: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/products/products.test.ts::POST - creates a rental product with stock and replacement",
  clause:
    "the auto-minted-replacement clause specifically — the replacement doc carries the SAME `uid_tracking_category`, `tracking_category_name` and `xero_tracking_option_id` as the Replacements category, is present in that category's `products{}` under its own uid and name, and is counted. It also asserts NEGATIVELY against the hardcoded dead option uuid that produced the 8 broken prod replacements.",
  gates: true,
};

const TAG_CASCADE_TESTED: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/products/updateProductPropagation.test.ts::PUT tags [T1,T2]→[T2,T3] updates tag docs, counts, and the webshop mirror",
  clause:
    "the writer path — a tag-list change `[T1,T2] → [T2,T3]` updates the tag documents, their counts, and the webshop mirror in one write",
  gates: true,
};

const TRACKING_CATEGORY_MOVE_TESTED: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/products/updateProductPropagation.test.ts::PUT uid_tracking_category moves both denorms, not just the Xero option",
  clause:
    "all three arms of the reverse denorm — a category move rewrites BOTH `tracking_category_name` and `xero_tracking_option_id` (not just the Xero option), a `null` clear performs the two different operations the nullable/optional split requires, and a product missing its registration self-heals on the next name write",
  gates: true,
};

const SUMMARY_BICONDITIONAL_TESTED: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/products/updateProductPropagation.test.ts::PUT stock_method bulk→none on a rental UNCOUNTS the ledger in place",
  clause:
    "both branches, in both directions, across that suite's ledger steps — the anchored one is a counted rental going `none` and keeping its ledger UNCOUNTED (`quantity_held: null`) with its projection and token; `PUT stock_method bulk→none on a NON-ledger type deletes the trio`, `PUT stock_method bulk→none is REFUSED while units sit on a shelf`, `PUT stock_method none→bulk on a rental creates an empty inventory ledger`, `PUT stock_method none→bulk seeds held = units out on rentals + units away`, `PUT type surcharge→rental with stock_method 'none' mints an UNCOUNTED trio` and `PUT type rental→sale carrying stock_method 'none' keeps the ledger, uncounted` carry the rest",
  gates: true,
};

const COUNT_BOUNDARY_TESTED: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/products/updateProductPropagation.test.ts::PUT stock_method none→bulk→none→bulk journals every count boundary",
  clause:
    "open, close and re-open on one product: each flip writes its boundary movements in the same transaction as the ledger, the ledger equals the fold of them, and a replay from the journal alone reproduces the stored ledger at every step",
  gates: true,
};

const LINKED_TWIN_TESTED: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/products/products.test.ts::PUT active on a rental writes its replacement twin",
  clause:
    "both directions of the `active` copy and the replacement's open rate reaching its rental's `replacement_cents`, each asserted on the twin document and on `rules_fired` after the PUT (`PUT base price on a replacement writes its rental's replacement_cents` is the price arm); the unlink and reuse arms are asserted in the same file's replacement-twin steps",
  gates: true,
};

const LINKED_TWIN_WEBSHOP_TESTED: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/products/products.test.ts::PUT active on a replacement writes its rental and the rental's webshop mirror",
  clause:
    "a replacement's `active` flip reaches its webshop-listed rental AND that rental's mirror in the same transaction — the edited product's own mirror is `update-product:to-webshop`'s, and the twin's was the hole",
  gates: true,
};

const LINKED_TWIN_MINT_REGISTRATION_TESTED: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/products/products.test.ts::PUT - a rental flipped none → bulk gets a twin, linked both ways, with a crms_id",
  clause:
    "a twin minted by an UPDATE carries the Replacements category's `uid_tracking_category`, is present in that category's `products{}` under its own uid and name, and the PUT reports this rule — the update-time half of `REPLACEMENT_REGISTRATION`",
  gates: true,
};

const WEBSHOP_MIRROR_TESTED: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/products/products.test.ts::PUT - creates webshop-product when webshop.available set to true",
  clause:
    "the twin's lifecycle and one field, across three steps — the anchored one creates the mirror on `webshop.available: true`; `PUT - deletes webshop-product when webshop.available set to false` and `PUT - updates webshop description` carry the rest. A name change reaches the mirrors of RELATED products too (`updateProductPropagation.test.ts::PUT name change cascades into the webshop mirror of related products`). Which fields are public-safe is the schema's business, not this test's.",
  gates: true,
};

/**
 * The public-safe SUBSET is a schema fact: `WebshopProductSchema` is a
 * strictObject, so a field it does not name cannot be written to the twin at
 * all.
 */
const WEBSHOP_SHAPE_IS_THE_SUBSET: EnforcementRef = {
  kind: "construction",
  ref: "core/src/schemas/webshop-product.ts::export const WebshopProductSchema",
  clause:
    "the `public-safe subset` half — the strictObject names the publishable fields, so anything outside it is a rejected write rather than a leak",
  gates: true,
};

// ── create-product ───────────────────────────────────────────────

const createProductRules: CollectionRule[] = [
  {
    id: "create-product:product-to-tags",
    source: "products",
    target: "tags",
    mode: "co-write",
    invariant:
      "Tags track which products reference them for reverse lookup and count display",
    enforced_by: [DENORM_COUNT, DENORM_MEMBERSHIP],
    transaction: "create-product",
    fields: [
      { source: ["uid"], target: ["products", "uid"] },
      { source: ["name"], target: ["products", "name"] },
      { source: [], target: ["count"], transform: "FieldValue.increment(1)" },
    ],
  },
  {
    id: "create-product:product-to-tracking-categories",
    source: "products",
    target: "tracking-categories",
    mode: "co-write",
    invariant:
      "Tracking categories track which products are assigned for Xero reporting. The registration covers the auto-minted replacement product too: a rental product mints `Replacement: {name}` in the same transaction, and that doc gets the SAME three tracking fields — so it must be registered in `products{}` and counted alongside its parent. For as long as it wasn't, `createReplacementDoc` hardcoded one dead option uuid and omitted the category link entirely, so every minted replacement was born with an id resolving to nothing in Xero (8 in prod) and the Replacements category's `count` under-reported by the same number.",
    enforced_by: [
      REPLACEMENT_REGISTRATION,
      XERO_TRACKING_MEMBERSHIP,
      DENORM_COUNT,
    ],
    transaction: "create-product",
    fields: [
      { source: ["uid"], target: ["products", "uid"] },
      { source: ["name"], target: ["products", "name"] },
      { source: [], target: ["count"], transform: "FieldValue.increment(1)" },
      {
        source: ["uid_linked_replacement"],
        target: ["products"],
        transform:
          "the minted replacement is registered + counted in its own category, and carries uid_tracking_category + tracking_category_name + xero_tracking_option_id read from that category doc",
      },
    ],
  },
  {
    id: "create-product:product-to-components",
    source: "products",
    target: "products",
    mode: "co-write",
    invariant:
      "Component products maintain a full back-reference entry in their component_of array and query_by_component_of for lookups",
    enforced_by: [COMPONENT_RECIPROCITY, COMPONENT_RECIPROCITY_TESTED],
    transaction: "create-product",
    fields: [
      // ⚠️ These five were one mapping whose `source` held a LIST of siblings
      // rather than a path, so it resolved against nothing. Split one per
      // contributing field — they all land in the same `component_of` entry,
      // which several mappings sharing a target expresses fine (#568).
      {
        source: ["uid"],
        target: ["component_of"],
        transform: "part of the ProductComponent entry, with its path",
      },
      {
        source: ["name"],
        target: ["component_of"],
        transform: "part of the ProductComponent entry",
      },
      {
        source: ["type"],
        target: ["component_of"],
        transform: "part of the ProductComponent entry",
      },
      {
        source: ["stock_method"],
        target: ["component_of"],
        transform: "part of the ProductComponent entry",
      },
      {
        source: ["price"],
        target: ["component_of"],
        transform: "part of the ProductComponent entry",
      },
      {
        source: ["uid"],
        target: ["query_by_component_of"],
        transform: "appends parent uid to query_by_component_of array",
      },
    ],
  },
  {
    id: "create-product:product-to-ledger",
    source: "products",
    target: "inventory-ledgers",
    mode: "co-write",
    // "bulk/serialized" named only `stock_method` and was therefore a FOURTH
    // spelling of a predicate that already has one. Since uncounted-ledger
    // phase 3 that predicate is `productHasLedger`
    // (`api-cloudrun/src/lib/productStock.ts`): `type ∈ {rental, sale}`, and
    // stock_method decides only whether the ledger is counted
    // (`productCountsStock`).
    //
    // That file's header exists specifically to record that `services/products.ts`
    // once carried three inconsistent spellings of this and that "adding a fourth
    // answer is how the drift in #310 recurs". This string was the fourth answer,
    // published to /docs.
    invariant:
      "A product needs an inventory ledger from day one exactly when it is a 'rental' or a 'sale' (the `productHasLedger` predicate), whatever its stock_method. A service product never has one. A rental or sale with stock_method 'none' gets an UNCOUNTED ledger — `quantity_held: null`, no shelves, no basis, unbounded availability — so its lines still book, and an opening balance on it is refused.",
    transaction: "create-product",
    enforced_by: [
      {
        kind: "audit",
        ref: "api-cloudrun/scripts/audit-stock.ts::product_without_ledger",
        clause:
          "the whole predicate against the corpus — it imports productHasLedger itself and reports both directions separately (`product_without_ledger` and `ledger_without_stock_product`), so this covers the invariant rather than a clause of it (exit 1 on any violation)",
        gates: true,
      },
      {
        kind: "test",
        ref: "api-cloudrun/tests/unit/productStock.test.ts",
        clause:
          "the predicate's own truth table, including the type half that the old wording dropped",
        gates: true,
      },
    ],
    fields: [
      { source: ["uid"], target: ["uid"] },
      { source: ["type"], target: ["type"] },
      { source: ["stock_method"], target: ["stock_method"] },
    ],
  },
  {
    id: "create-product:product-to-webshop",
    source: "products",
    target: "webshop-products",
    mode: "co-write",
    invariant:
      "Webshop products are a public-safe subset of the product catalog for the online store",
    enforced_by: [WEBSHOP_SHAPE_IS_THE_SUBSET, WEBSHOP_MIRROR_TESTED],
    transaction: "create-product",
    fields: [
      { source: ["uid"], target: ["uid"] },
      { source: ["name"], target: ["name"] },
      { source: ["description"], target: ["description"] },
      { source: ["type"], target: ["type"] },
      { source: ["stock_method"], target: ["stock_method"] },
      { source: ["active"], target: ["active"] },
      {
        source: ["price"],
        target: ["price"],
        transform: "strips revenue_ledger_account field",
      },
      { source: ["tags"], target: ["tags"], transform: "copies tag refs" },
      {
        source: ["components"],
        target: ["components"],
        transform: "strips crms fields from component entries",
      },
      {
        source: ["component_of"],
        target: ["component_of"],
        transform: "strips crms fields from component_of entries",
      },
      { source: ["query_by_components"], target: ["query_by_components"] },
      { source: ["query_by_component_of"], target: ["query_by_component_of"] },
      { source: ["alternates"], target: ["alternates"] },
      { source: ["query_by_alternates"], target: ["query_by_alternates"] },
      { source: ["shipping"], target: ["shipping"] },
      { source: ["webshop"], target: ["webshop"] },
    ],
  },
];

// No movement, unit or purchase edge, by ruling (api-cloudrun#1269, owner,
// 2026-10-09). `createProduct` used to author an opening movement, its units
// and an open purchase in the create's own transaction. It now writes only the
// product and its stock scaffolding; the manager follows the create with the
// routes that already author those documents (`POST /transactions`,
// `POST /purchases`), whose own transactions declare their edges.

const createProductTransaction: TransactionDefinition = {
  id: "create-product",
  description:
    "Creates a product with tag/category cross-refs, optional inventory ledger, webshop fan-out, and a cowritten default thread. CRMS + Xero sync runs post-transaction.",
  steps: [
    "create-product:product-to-tags",
    "create-product:product-to-tracking-categories",
    "create-product:product-to-components",
    "create-product:product-to-ledger",
    "stock:seed-ledger-to-stock",
    "create-product:product-to-webshop",
    "cowrite-thread:products-to-thread",
    "cowrite-thread:thread-to-products",
    // A product created `serialized` gets an EMPTY roster: its units are minted
    // afterwards (`POST /products/{uid}/units`) and placed by the movement that
    // names them, so the create writes no `units` document. The interval still
    // opens with a movement: one lineless `enroll` of 0.
    "units:product-to-roster",
    "units:product-to-enroll-movement",
  ],
};

// ── update-product ───────────────────────────────────────────────

const updateProductRules: CollectionRule[] = [
  {
    id: "update-product:catalog-to-components",
    source: "products",
    target: "products",
    mode: "co-write",
    invariant:
      "Product catalog field changes (name, active, type, stock_method, crms_id) cascade unconditionally to matching entries in other products' components/component_of arrays, looked up via BOTH reverse indexes (query_by_components and query_by_component_of) with array-contains",
    enforced_by: [COMPONENT_CATALOG_CASCADE],
    transaction: "update-product",
    fields: [
      {
        source: ["name"],
        target: ["component_of", "name"],
        transform:
          "updates name in matching entries of parent products' component_of array",
      },
      {
        source: ["name"],
        target: ["components", "name"],
        transform:
          "updates name in matching entries of child products' components array",
      },
      { source: ["active"], target: ["component_of", "active"] },
      { source: ["active"], target: ["components", "active"] },
      { source: ["type"], target: ["component_of", "type"] },
      { source: ["type"], target: ["components", "type"] },
      { source: ["stock_method"], target: ["component_of", "stock_method"] },
      { source: ["stock_method"], target: ["components", "stock_method"] },
      { source: ["crms_id"], target: ["component_of", "crms_id"] },
      { source: ["crms_id"], target: ["components", "crms_id"] },
      {
        source: ["name"],
        target: ["alternates", "name"],
        transform: "updates name in alternate products",
      },
    ],
  },
  {
    id: "update-product:components-to-components",
    source: "products",
    target: "products",
    mode: "co-write",
    invariant:
      "When a product's direct components are added or removed, component_of and query_by_component_of are maintained on affected component products",
    enforced_by: [COMPONENT_RECIPROCITY, COMPONENT_RECIPROCITY_TESTED],
    transaction: "update-product",
    fields: [
      {
        source: [],
        target: ["component_of"],
        transform:
          "components removed → remove parent entry from component's component_of array",
      },
      {
        source: [],
        target: ["component_of"],
        transform:
          "components added → add full ProductComponent entry to component's component_of array with path",
      },
      {
        source: [],
        target: ["query_by_component_of"],
        transform:
          "components removed → remove parent uid; components added → append parent uid",
      },
    ],
  },
  {
    id: "update-product:component-entry-to-parents",
    source: "products",
    target: "products",
    mode: "fan-out",
    invariant:
      "When a product's OWN components array changes, every parent that flattens it re-derives that subtree. 🔴 The rows are DERIVED, not authored — a parent cannot author a nested entry, because `updateProduct` builds everything below depth 1 from the child's stored array and DISCARDS whatever nested entries the client sent (api-cloudrun#863) — so the replace is UNCONDITIONAL and no override detection applies. ⚠️ This is the opposite direction from `update-product:price-to-components`, whose source is the product's own top-level price.",
    enforced_by: [COMPONENT_ENTRY_CATALOG_ONLY],
    trigger:
      "onUpdate:products — post-commit fan-out over the TARGETS' query_by_components reverse index, never this product's own forward array",
    fields: [
      {
        source: ["components", "name"],
        target: ["components", "name"],
        transform: "catalog field — always update",
      },
      {
        source: ["components", "active"],
        target: ["components", "active"],
        transform: "catalog field — always update",
      },
      {
        source: ["components", "type"],
        target: ["components", "type"],
        transform: "catalog field — always update",
      },
      {
        source: ["components", "stock_method"],
        target: ["components", "stock_method"],
        transform: "catalog field — always update",
      },
      {
        source: ["components", "crms_id"],
        target: ["components", "crms_id"],
        transform: "catalog field — always update",
      },
      {
        source: ["components", "price"],
        target: ["components", "price"],
        transform:
          "re-derived with the subtree — a nested row is DERIVED, so there is no override to preserve",
      },
      {
        source: ["components", "quantity"],
        target: ["components", "quantity"],
        transform:
          "re-derived with the subtree — a nested row is DERIVED, so there is no override to preserve",
      },
      {
        source: ["components", "inclusion_type"],
        target: ["components", "inclusion_type"],
        transform:
          "re-derived with the subtree — a nested row is DERIVED, so there is no override to preserve",
      },
      {
        source: ["components", "zero_priced"],
        target: ["components", "zero_priced"],
        transform:
          "re-derived with the subtree — a nested row is DERIVED, so there is no override to preserve",
      },
      {
        source: ["components", "description"],
        target: ["components", "description"],
        transform:
          "re-derived with the subtree — a nested row is DERIVED, so there is no override to preserve",
      },
    ],
  },
  {
    id: "update-product:name-to-locations",
    source: "products",
    target: "locations",
    mode: "co-write",
    invariant: "Location product lists show product names — must stay current",
    transaction: "update-product",
    enforced_by: [{
      kind: "audit",
      ref: "api-cloudrun/scripts/audit-denorm-freshness.ts",
      clause:
        "row `locations←products` — the NAME clause only; this rule copies no other field",
      gates: true,
    }],
    fields: [
      { source: ["name"], target: ["products", "name"] },
    ],
  },
  {
    id: "update-product:name-to-tags",
    source: "products",
    target: "tags",
    mode: "co-write",
    invariant: "Tags display product names in their product list",
    transaction: "update-product",
    enforced_by: [{
      kind: "audit",
      ref: "api-cloudrun/scripts/audit-denorm-freshness.ts",
      clause:
        "row `tags←products` — every tags.products[].name vs products/{uid}.name",
      gates: true,
    }],
    fields: [
      { source: ["name"], target: ["products", "name"] },
    ],
  },
  {
    id: "update-product:name-to-tracking-categories",
    source: "products",
    target: "tracking-categories",
    mode: "co-write",
    invariant: "Tracking categories display product names",
    transaction: "update-product",
    enforced_by: [{
      kind: "audit",
      ref: "api-cloudrun/scripts/audit-denorm-freshness.ts",
      clause:
        "row `tracking-categories←products` — the products{} record is keyed by uid, so each entry is compared by key",
      gates: true,
    }],
    fields: [
      { source: ["name"], target: ["products", "name"] },
    ],
  },
  {
    id: "update-product:name-to-out-of-service",
    source: "products",
    target: "out-of-service",
    mode: "co-write",
    invariant:
      "An ACTIVE out-of-service record shows its product's current name. A terminal record (complete or canceled) keeps the name it had when it closed, so the cascade selects active records only and re-checks the status at the write, because the scan runs outside the transaction and a record may close in between.",
    transaction: "update-product",
    enforced_by: [{
      kind: "audit",
      ref: "api-cloudrun/scripts/audit-denorm-freshness.ts",
      clause:
        "row `out-of-service←products` — the NAME clause, active records only; terminal records are counted and never fail",
      gates: true,
    }],
    fields: [
      { source: ["name"], target: ["product", "name"] },
    ],
  },
  {
    id: "update-product:to-webshop",
    source: "products",
    target: "webshop-products",
    mode: "co-write",
    invariant:
      'Public-facing product fields propagate to the webshop mirror on update. ⚠️ NOT `price` — it is never mirrored on an update path; the only writers that refresh `webshop-products.price` are a TAX edit (`update-tax:to-webshop-products`) and a full re-create when `webshop.available` flips false→true. `query_by_components` and `query_by_component_of` are likewise never mirrored, while `query_by_tags` IS mirrored and was not declared. Said "ALL public-facing fields" until 2026-08-17, which was false in three directions at once.',
    enforced_by: [WEBSHOP_SHAPE_IS_THE_SUBSET, WEBSHOP_MIRROR_TESTED],
    transaction: "update-product",
    // ⚠️ **The mappings below were measured against every `webshop-products`
    // write in `updateProduct` on 2026-08-18, and three came off** (core#55
    // item 3). `price` never moves on this path — the price block sets flags and
    // touches no webshop doc — and `query_by_components` /
    // `query_by_component_of` have no webshop writer at all. `query_by_tags` was
    // the opposite error and is added: it is maintained on both the add and the
    // remove branch of the tags cascade, beside the `tags` array it mirrors.
    //
    // ⭐ The invariant above was corrected on 2026-08-17 and this array was not,
    // which is the same defect as `update-product:type-change` directly below —
    // there, the array was corrected and the prose was not. **A rule describes
    // itself twice, and correcting one description is not correcting the rule.**
    fields: [
      { source: ["name"], target: ["name"] },
      { source: ["active"], target: ["active"] },
      { source: ["tags"], target: ["tags"] },
      { source: ["query_by_tags"], target: ["query_by_tags"] },
      {
        source: ["components"],
        target: ["components"],
        transform:
          "strips crms fields from component entries. Written onto the RELATED product's mirror (the parent's `components`, the child's `component_of`), not the primary's — the primary's arrays are normalized by the flush hook and the mirror follows them.",
      },
      {
        source: ["component_of"],
        target: ["component_of"],
        transform: "strips crms fields from component_of entries",
      },
      { source: ["alternates"], target: ["alternates"] },
      { source: ["query_by_alternates"], target: ["query_by_alternates"] },
      {
        source: ["webshop"],
        target: ["webshop"],
        transform: "`webshop.description` only on this path",
      },
    ],
  },
  {
    id: "update-product:to-linked-twin",
    source: "products",
    target: "products",
    mode: "co-write",
    invariant:
      "A counted rental and its replacement twin (`uid_linked_replacement` on the rental, `uid_linked_rental` on the replacement) are written together inside `update-product`. `active` is copied in BOTH directions — a rental's flip reaches its twin and a replacement's flip reaches its rental — and a replacement's own open rate (its flat formula's one key) is the rental's `price.replacement_cents`. A write that stops the rental counting (the stock_method or type unlink arm) deactivates the twin and drops the rental's link fields; one that makes it a counted rental again reuses the twin found by `uid_linked_rental` (renamed, repriced, `active` following the rental) or mints one. ⚠️ The pair is keyed by each side's OWN link field, so a one-way link (api-cloudrun#1374) lets this cascade write a twin that does not point back. ⚠️ Superseding a product forces `active: false` through this same edge.",
    enforced_by: [LINKED_TWIN_TESTED],
    transaction: "update-product",
    fields: [
      { source: ["active"], target: ["active"], transform: "rental → its replacement, and replacement → its rental" },
      {
        source: ["price", "rates", "amount_cents"],
        target: ["price", "replacement_cents"],
        transform: "a replacement's own OPEN rate (its flat formula's one key) onto its rental",
      },
      {
        source: ["stock_method"],
        target: ["active"],
        transform:
          "an unlink arm (the product stops being a counted rental, by stock_method or by type) sets the twin's `active: false` and unsets the rental's `uid_linked_replacement` / `crms_linked_replacement_id` / `crms_linked_replacement_rate_id`",
      },
      {
        source: ["type"],
        target: ["active"],
        transform: "the type branch's unlink arm, same write as the stock_method one",
      },
      {
        source: ["name"],
        target: ["name"],
        transform:
          "the reuse arm (the product becomes a counted rental and a twin already names it) renames the twin `Replacement: <name>`; the mint arm stages a new twin through `mintReplacementTwin`",
      },
      {
        source: ["price", "replacement_cents"],
        target: ["price", "rates", "amount_cents"],
        transform:
          "a rental's own replacement price onto its twin's open rate (closing the old row and opening a new one when it changed) — on an ordinary price edit, and when the reuse arm reprices a twin it re-links",
      },
    ],
  },
  {
    id: "update-product:linked-twin-to-tracking-categories",
    source: "products",
    target: "tracking-categories",
    mode: "co-write",
    invariant:
      "When `update-product` MINTS a replacement twin (the product becomes a counted rental and no twin names it), the twin is registered in the Replacements category exactly as `create-product:product-to-tracking-categories` registers one minted at create time: present in `products{}` and counted, and carrying that category's three tracking fields. A twin REUSED by the same arm is already registered and writes nothing here. When the Replacements category is absent the mint degrades to an unclassified twin (and warns), and this rule is not reported.",
    enforced_by: [
      LINKED_TWIN_MINT_REGISTRATION_TESTED,
      XERO_TRACKING_MEMBERSHIP,
      DENORM_COUNT,
    ],
    transaction: "update-product",
    fields: [
      {
        source: ["uid_linked_replacement"],
        target: ["products"],
        transform:
          "the minted twin is registered under its own uid and name in the Replacements category, and carries uid_tracking_category + tracking_category_name + xero_tracking_option_id read from that category doc",
      },
      { source: [], target: ["count"], transform: "FieldValue.increment(1)" },
    ],
  },
  {
    id: "update-product:linked-twin-to-webshop",
    source: "products",
    target: "webshop-products",
    mode: "co-write",
    invariant:
      "When `update-product:to-linked-twin` copies `active` onto a twin that is webshop-listed (`webshop.available === true`), the TWIN's mirror takes the same `active` in the same transaction. The edited product's own mirror is `update-product:to-webshop`'s; this is the other end of the pair. No replacement is webshop-listed today, so in practice it is a replacement's flip reaching its rental's mirror.",
    enforced_by: [LINKED_TWIN_WEBSHOP_TESTED],
    transaction: "update-product",
    fields: [
      { source: ["active"], target: ["active"], transform: "written onto the TWIN's mirror, only when the twin is webshop-listed" },
    ],
  },
  {
    id: "update-product:tags-to-tags",
    source: "products",
    target: "tags",
    mode: "co-write",
    invariant:
      "When a product's tag list changes, old tags lose the product ref and new tags gain it",
    enforced_by: [TAG_CASCADE_TESTED, DENORM_COUNT, DENORM_MEMBERSHIP],
    transaction: "update-product",
    fields: [
      {
        source: [],
        target: ["products"],
        transform: "tags removed → remove product ref, decrement count",
      },
      {
        source: [],
        target: ["products"],
        transform: "tags added → add product ref, increment count",
      },
    ],
  },
  {
    id: "update-product:tracking-category-change",
    source: "products",
    target: "tracking-categories",
    mode: "co-write",
    invariant:
      "When a product's tracking category changes, old category loses the ref and new one gains it — AND the product's two denorms of that category (`tracking_category_name`, `xero_tracking_option_id`) are rewritten from the target doc in the same transaction. The reverse denorm is the half that was missing: for as long as it was absent a category move left the old name and the old Xero option id on the product, and the stale option is what ships to Xero on the next push. Clearing the category (`uid_tracking_category: null`) sets `xero_tracking_option_id: null` and unsets `tracking_category_name` — nullable vs optional differ in the storage schema, so the clear path is two different operations, not one.",
    enforced_by: [
      TRACKING_CATEGORY_MOVE_TESTED,
      DENORM_COUNT,
      DENORM_MEMBERSHIP,
    ],
    transaction: "update-product",
    fields: [
      {
        source: [],
        target: ["products"],
        transform: "old tracking category → remove product, decrement count",
      },
      {
        source: [],
        target: ["products"],
        transform: "new tracking category → add product, increment count",
      },
      {
        source: ["uid_tracking_category"],
        target: [],
        transform:
          "reverse denorm → product.tracking_category_name = category.name",
      },
      {
        source: ["uid_tracking_category"],
        target: [],
        transform:
          "reverse denorm → product.xero_tracking_option_id = category.xero_tracking_option_id (null when the category has no option yet, or when the category is cleared)",
      },
    ],
  },
  {
    id: "update-product:tracking-category-to-components",
    source: "products",
    target: "products",
    mode: "fan-out",
    invariant:
      "A `components` / `component_of` entry mirrors its component product's `uid_tracking_category`, so a kit component line built from the entry on the client starts with the category the server stamps (line-tracking-uid, owner 2026-10-28). Unconditional, as `update-product:tax-class-to-components` is: a parent cannot author its component's category, so there is no override to preserve. It seeds LINES and never rewrites one — an order or invoice line's own `uid_tracking_category` is operator-settable and no rule moves it when a product is re-categorized.",
    trigger:
      "a product write that moves `uid_tracking_category` — post-commit fan-out over the TARGETS' reverse indexes (query_by_components / query_by_component_of); a parent write stamps its own entries from the component products",
    fields: [
      { source: ["uid_tracking_category"], target: ["components", "uid_tracking_category"] },
      { source: ["uid_tracking_category"], target: ["component_of", "uid_tracking_category"] },
    ],
  },
  {
    id: "update-product:stock-method-change",
    source: "products",
    target: "inventory-ledgers",
    mode: "co-write",
    invariant:
      "Every rental/sale has an inventory ledger, `stock/{P}` projection and `stock-locks/{P}` token whatever its stock_method; stock_method decides only whether the ledger is COUNTED. Changing a rental/sale to 'none' UNCOUNTS its ledger in place — `quantity_held` and `quantity_in_service` become null, and the shelves, the basis and the out-of-service breakdown go (the open records state it) — and is refused while units sit on a shelf or carry basis (write them off first). Changing it away from 'none' COUNTS the ledger, seeding `quantity_held` from the units owned off any shelf (out on live rentals plus away on open records) with the shelves empty, so the shelf identity holds at once. Both flips are the fold of their boundary movements (`update-product:stock-method-to-count-movement`), so the ledger is exactly what a replay of its journal reproduces. A product with no ledger type keeps no trio. The projection and the token exist if and only if the ledger does — see `stock:seed-ledger-to-stock`. Until uncounted-ledger phase 3 a change to 'none' DELETED all three, which left the product's lines unbookable.",
    enforced_by: [SUMMARY_BICONDITIONAL_TESTED],
    transaction: "update-product",
    fields: [
      {
        source: ["stock_method"],
        target: [],
        transform:
          "uncount the ledger (quantity_held: null) if 'none'; count it (quantity_held = units owned off-shelf) if 'bulk'/'serialized'; delete it for a type with no ledger",
      },
      {
        source: ["stock_method"],
        target: [],
        transform:
          "stock/{uid} + stock-locks/{uid} rebuilt, seeded or deleted in lockstep with the ledger. The TOKEN leg is the one with teeth: stageStockClaim PATCHES it and update does not upsert, so a ledger left without one fails every claim against that product.",
      },
    ],
  },
  {
    id: "update-product:stock-method-to-count-movement",
    source: "products",
    target: "transactions",
    mode: "co-write",
    invariant:
      "A flip between COUNTED and UNCOUNTED is journaled, in the same transaction as the ledger it moves (api-cloudrun#1254). Uncounted → counted writes `count_open` movements: one carrying a line per live rental booking with units out (service null), and one per out-of-service reason carrying a line per open record with units away (service {null → reason}, the records in `sources[]`); a product owning nothing off-shelf writes ONE lineless `count_open` of quantity 0, so the boundary is still in the journal. Counted → uncounted writes ONE lineless `count_close`. The ledger written is the fold of those movements onto the stored ledger — never a second computation beside them — which is what lets a replay read its starting state off the journal (`replayStartsUncounted`) instead of a `counted_from` marker. A ledger CREATED by the change (from a type with no ledger) is born in its state and writes no boundary.",
    enforced_by: [COUNT_BOUNDARY_TESTED],
    transaction: "update-product",
    fields: [
      {
        source: ["stock_method"],
        target: [],
        transform:
          "count_open movements (uncounted → counted) or one count_close (counted → uncounted), numbered from counters/transactions reserved outside the transaction",
      },
    ],
  },
  {
    id: "update-product:type-change",
    source: "products",
    target: "inventory-ledgers",
    mode: "co-write",
    // ⚠️ **Stated as the PREDICATE, not as a list of type names, and that is a
    // correction rather than a rewording (2026-08-17).** This string used to read
    // "changing type to service/surcharge/replacement deletes… changing to
    // rental/sale creates", which enumerated FIVE of the six members of
    // `PRODUCT_TYPES` — `transaction_fee` appeared in neither branch, so the
    // prose was silent about a type the enum has carried all along. It is about
    // to stop being silent and start being wrong: api-cloudrun#401 makes
    // `transaction_fee` a live product type.
    //
    // ⭐ Adding the sixth name to one of the two lists is the defect, not the
    // fix. `create-product:product-to-ledger` in this same file already records
    // why — `productHasLedger` is the ONE predicate, and that rule's comment
    // says in terms that "adding a fourth answer is how the drift in #310
    // recurs". An enumeration re-opens on every new member; a predicate does not.
    // Type names below are illustration, never the rule. (core#55's class.)
    invariant:
      "A product has an inventory ledger exactly when `productHasLedger` says so — type is 'rental' or 'sale', whatever its stock_method; `productCountsStock` (stock_method not 'none') decides only whether that ledger is COUNTED. A type change that makes `productHasLedger` FALSE deletes the ledger, the `stock/{P}` projection and the `stock-locks/{P}` token together (service, surcharge, replacement and transaction_fee all fail it, whatever their stock_method); a change that makes it TRUE creates the ledger, uncounted when stock_method is 'none'. Read the predicate, not the type names: a new member of PRODUCT_TYPES is governed the day it is added, with no edit here. When the predicate holds on BOTH sides the summary is (re)built rather than deleted — a rental→sale flip keeps its ledger, so deleting its summary would leave a permanent hole now that there is no mint-on-read to backfill it. ⚠️ **The projection carries NO `type`**, so nothing about it follows the product's — `StockSchema`'s own header says so, and a projection carrying one is a `validateBeforeWrite` rejection rather than a drift. This sentence claimed the opposite until 2026-08-18: the `fields[]` mapping below was corrected on 2026-08-17 and the prose describing it was not (core#55 item 2).",
    enforced_by: [SUMMARY_BICONDITIONAL_TESTED],
    transaction: "update-product",
    fields: [
      // ⚠️ **No "public twin" and no `type` half — both were declared here long
      // after they stopped existing (corrected 2026-08-17, core#55).**
      // `public-stock-summaries` collapsed into `stock/{P}` and the
      // `stock-summary-to-public` edge was deleted outright — `propagation/stock.ts`
      // says so. And `StockSchema` is a `z.strictObject` whose header
      // reads "**No `type`.**", so a projection carrying one is a
      // `validateBeforeWrite` REJECTION, not a drift: the old
      // `{ source: ["type"], target: ["type"] }` mapping declared a write the
      // schema cannot accept. `update-product:stock-method-change` directly above
      // was rewritten for the collapsed model in the same pass; this rule was not.
      {
        source: ["type"],
        target: [],
        transform:
          "delete the ledger, the `stock/{P}` projection and the `stock-locks/{P}` token for a type with no ledger (service/surcharge/replacement/transaction_fee)",
      },
      {
        source: ["type"],
        target: [],
        transform:
          "create all three when entering rental/sale from a type with no ledger — uncounted when stock_method is 'none'",
      },
    ],
  },
];

// ── update-product post-commit price cascade ─────────────────────

/**
 * ⚠️ **`mode: "fan-out"`, no `transaction`, and NOT a step of `update-product` —
 * all three deliberate.** `PROPAGATION_MODES` defines `co-write` as "written
 * atomically in same transaction", and this cascade is not: it runs post-commit
 * in `afterProductWrite`, off the Eventarc trigger, exactly like
 * `update-product:product-to-draft-orders`. Declaring it a step would add one to
 * `rules_expected` on EVERY `update-product` record — including the large
 * majority of PUTs that move no price at all — for work that transaction never
 * performs.
 *
 * `update-product:catalog-to-components` looks like the precedent for the other
 * choice and is not: it genuinely HAS an in-transaction half (the `name`
 * cascade), so being a step is honest for it. Its post-commit half emitting a
 * SECOND record under the same id is already why an `active`-only PUT
 * over-claims. Do not copy that shape here.
 */
const updateProductPriceRules: CollectionRule[] = [
  {
    id: "update-product:price-to-components",
    source: "products",
    target: "products",
    mode: "fan-out",
    invariant:
      "A product's OWN price change refreshes the denormalized copies of that price in other products' components/component_of entries — but ONLY where the entry still carries the pre-update value. An entry a parent deliberately re-priced is left alone, and so is one that cannot be decided: 'overridden' and 'cannot tell' collapse to the same branch, because a stale denorm is cheaper than an overwritten operator edit. ⚠️ The source is the product's OWN top-level price, NOT an entry it authored — `update-product:component-entry-to-parents` is the opposite direction and a different rule. ⚠️ Detection is DELTA-based and converges forward only: an entry stranded by an earlier missed edit never matches the pre-update value again and reads as an override permanently.",
    enforced_by: [
      COMPONENT_PRICE_CASCADE_TESTED,
      COMPONENT_PRICE_CASCADE_UNAUDITABLE,
    ],
    trigger:
      "onUpdate:products — post-commit CAS fan-out over the TARGETS' reverse indexes (query_by_components / query_by_component_of), never the source's forward arrays",
    fields: [
      {
        source: ["price", "rates"],
        target: ["components", "price", "rates"],
        transform:
          "written only where the entry still carries the product's PRE-update value; absent and null are normalized equal before the compare",
      },
      { source: ["price", "uid_price_formula"], target: ["components", "price", "uid_price_formula"] },
      { source: ["price", "replacement_cents"], target: ["components", "price", "replacement_cents"] },
      { source: ["price", "revenue_ledger_account"], target: ["components", "price", "revenue_ledger_account"] },
      { source: ["price", "discountable"], target: ["components", "price", "discountable"] },
      { source: ["price", "rates"], target: ["component_of", "price", "rates"] },
      { source: ["price", "uid_price_formula"], target: ["component_of", "price", "uid_price_formula"] },
      { source: ["price", "replacement_cents"], target: ["component_of", "price", "replacement_cents"] },
      { source: ["price", "revenue_ledger_account"], target: ["component_of", "price", "revenue_ledger_account"] },
      { source: ["price", "discountable"], target: ["component_of", "price", "discountable"] },
    ],
  },
  {
    id: "update-product:price-to-webshop-components",
    source: "products",
    target: "webshop-products",
    mode: "fan-out",
    invariant:
      "The webshop mirror of a refreshed component entry follows it, under a SECOND compare-and-set on a different document. Declared separately because a rule has exactly one target and the mirror is a different collection — the catalog cascade writes this same mirror under a rule declaring target products only, which is a declaration gap this rule deliberately does not copy. revenue_ledger_account and base_percent are absent by CONSTRUCTION: the mirror is built by a key-by-key whitelist, not by deletion of unwanted keys.",
    enforced_by: [COMPONENT_PRICE_CASCADE_TESTED],
    trigger:
      "onUpdate:products — post-commit, follows update-product:price-to-components on those products carrying a webshop mirror",
    fields: [
      {
        source: ["price", "rates"],
        target: ["components", "price", "rates"],
        transform:
          "mirrors the refreshed entry price; internal keys never reach the webshop shape",
      },
      { source: ["price", "uid_price_formula"], target: ["components", "price", "uid_price_formula"] },
      { source: ["price", "replacement_cents"], target: ["components", "price", "replacement_cents"] },
      { source: ["price", "discountable"], target: ["components", "price", "discountable"] },
      { source: ["price", "rates"], target: ["component_of", "price", "rates"] },
      { source: ["price", "uid_price_formula"], target: ["component_of", "price", "uid_price_formula"] },
      { source: ["price", "replacement_cents"], target: ["component_of", "price", "replacement_cents"] },
      { source: ["price", "discountable"], target: ["component_of", "price", "discountable"] },
    ],
  },
];

// ── update-product fan-out to orders ─────────────────────────────

const updateProductOrderRules: CollectionRule[] = [
  {
    id: "update-product:product-to-draft-orders",
    source: "products",
    target: "orders",
    mode: "fan-out",
    invariant:
      "Draft orders stay current with the product catalog — once quoted/reserved the embedded snapshot is locked in",
    trigger: "onUpdate:products",
    fields: [
      {
        source: ["type"],
        target: ["items", "type"],
        transform:
          "patch matching items where status = draft and item.uid matches product uid",
      },
      { source: ["stock_method"], target: ["items", "stock_method"] },
      {
        source: ["price", "rates"],
        target: ["items", "price", "rates"],
        transform: "the rows in force at the order's pricing date, snapshotted (D4)",
      },
      {
        source: ["price", "replacement_cents"],
        target: ["items", "price", "replacement_cents"],
      },
      { source: ["name"], target: ["items", "name"] },
    ],
  },
];

const updateProductTransaction: TransactionDefinition = {
  id: "update-product",
  description:
    "Updates a product with cascading name changes to components/alternates/locations/tags/tracking-categories, tag/category cross-ref diffs, and webshop fan-out. A `stock_method` change to or from `serialized` is a CHAIN rather than one transaction (serial-tracking D9): it can touch hundreds of unit documents, so each step is idempotent and an interrupted chain is finished by re-sending the same PUT. That is also why a PUT naming `serialized` on a product that is already `serialized` but has no roster yet is not a no-op: it runs the seed.",
  steps: [
    "update-product:catalog-to-components",
    "update-product:components-to-components",
    "update-product:name-to-locations",
    "update-product:name-to-tags",
    "update-product:name-to-tracking-categories",
    "update-product:name-to-out-of-service",
    "update-product:to-webshop",
    // Listing a product builds its webshop document from nothing, photos included.
    "files:image-to-webshop",
    "update-product:to-linked-twin",
    "update-product:linked-twin-to-webshop",
    "update-product:linked-twin-to-tracking-categories",
    "update-product:tags-to-tags",
    "update-product:tracking-category-change",
    "update-product:stock-method-change",
    "update-product:stock-method-to-count-movement",
    "update-product:type-change",
    "units:product-to-roster",
    "units:product-to-units",
    "units:product-to-bookings",
    "units:product-to-out-of-service",
    "units:product-to-enroll-movement",
  ],
};

// ── Module ──────────────────────────────────────────────────────────
/** Everything `propagation/products.ts` contributes to the propagation catalog. */
export const products: PropagationModule = {
  rules: [
    ...createProductRules,
    ...updateProductRules,
    ...updateProductPriceRules,
    ...updateProductOrderRules,
  ],
  transactions: [
    createProductTransaction,
    updateProductTransaction,
  ],
};
