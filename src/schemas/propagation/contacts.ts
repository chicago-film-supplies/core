/**
 * Contact propagation rules — create, update and merge transactions.
 *
 * Traced from: api-cloudrun/src/services/contacts.ts and
 * api-cloudrun/src/services/contactMerge.ts
 */
import type {
  CollectionRule,
  EnforcementRef,
  FieldMapping,
  PropagationModule,
  TransactionDefinition,
} from "./types.ts";
import type { RuleId } from "./ids.ts";

// ── What checks these rules ─────────────────────────────────────────
//
// The three NAME/PHONE cascades already carry their pointers inline (they are
// rows in `audit-denorm-freshness.ts`, two of them measured VACUOUS). What
// follows covers the membership and linking rules, which have no corpus
// detector at all — only the writer path.

const CONTACT_ORG_BACKREF: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/contacts/contacts.test.ts::PUT - removing an org strips the contact back-ref",
  clause:
    "the org-list diff, all three shapes, across four steps — the anchored one removes; `PUT - adding an org pushes the contact back-ref`, `PUT - swapping orgs in one call removes old + adds new back-refs` and `PUT - adding a nonexistent org returns 404` carry the rest. No corpus detector covers the resulting membership. Runs in `deno task test` (pre-push), not the hermetic CI gate.",
  gates: true,
};

const CONTACT_ORG_BACKREF_AT_CREATE: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/contacts/contacts.test.ts::POST - creates a contact with organization cross-reference",
  clause:
    "the same membership at CREATE — a contact created with an organization cross-reference appears on the org side too",
  gates: true,
};

/**
 * The fulfillment and invoice copies of the destination contact snapshot.
 *
 * ⚠️ **These were missing until 2026-10-12, and the gap was invisible to the
 * operator as anything but a false diff.** The cascade patched the ORDER's
 * endpoint snapshot only, so a phone added after the contact was placed on a
 * leg reached the order and stranded the fulfillment (and any invoice) on the
 * old snapshot. The order→fulfillment sync's three-way rule then read the
 * stale copy as an operator override — it is not equal to the order's
 * PREVIOUS value — and kept it on every later edit, so order #1068 showed
 * "Differs from Order" with identical addresses.
 *
 * The snapshot is a denorm of `contacts/{uid}`, not an operator decision: the
 * operator's choice is WHICH contact (`contact.uid`), and the cascade touches
 * only endpoints whose `contact.uid` is the edited contact. So the write is
 * unconditional on a matching endpoint, like `update-org:name-to-fulfillments`.
 */
const contactToProjectionTest = (field: "name" | "phone"): EnforcementRef => ({
  kind: "test",
  ref:
    `api-cloudrun/tests/integration/contacts/contacts.test.ts::PUT - propagates ${field} change to the fulfillment and active invoices`,
  clause:
    `the ${field} change reaching the fulfillment and an unsettled invoice of a live order, on THAT write, and NOT reaching a paid invoice. The corpus half is beside it.`,
  gates: true,
});

const contactToProjectionCorpus = (rule: string): EnforcementRef => ({
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-denorm-freshness.ts",
  clause:
    `row \`${rule}\` — each destination contact snapshot compared against contacts/{uid}, scoped by the rule's own predicate`,
  gates: true,
});

const CONTACT_NAME_TO_USER: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/contacts/contacts.test.ts::PUT - propagates name change to the linked user",
  clause:
    "the rename reaching the linked user's `name`. Writer-path only.",
  gates: true,
};

// ── create-contact ───────────────────────────────────────────────

const createContactRules: CollectionRule[] = [
  {
    id: "create-contact:contact-to-orgs",
    source: "contacts",
    target: "organizations",
    mode: "co-write",
    invariant:
      "Organizations maintain a list of contacts for bidirectional navigation",
    enforced_by: [CONTACT_ORG_BACKREF_AT_CREATE],
    transaction: "create-contact",
    fields: [
      { source: ["uid"], target: ["contacts", "uid"] },
      { source: ["first_name"], target: ["contacts", "first_name"] },
      { source: ["middle_name"], target: ["contacts", "middle_name"] },
      { source: ["last_name"], target: ["contacts", "last_name"] },
      { source: ["pronunciation"], target: ["contacts", "pronunciation"] },
      { source: ["uid"], target: ["query_by_contacts"] },
    ],
  },
];

const createContactTransaction: TransactionDefinition = {
  id: "create-contact",
  description:
    "Creates a contact with bidirectional organization cross-references and a cowritten default thread. It never links a login: a login links to a contact only through create-user, update-user, complete-registration or claim-contact, so creating a contact can never repoint someone's account. An email already on another contact is refused.",
  steps: [
    "create-contact:contact-to-orgs",
    "cowrite-thread:contacts-to-thread",
    "cowrite-thread:thread-to-contacts",
  ],
};

// ── update-contact ───────────────────────────────────────────────

/**
 * The destination-contact field lists, shared by the order, fulfillment and
 * invoice targets — all three embed the same `DocDestinationContact` on both
 * legs, so a fourth copy of these lists is exactly the drift to avoid.
 */
const DESTINATION_CONTACT_NAME_FIELDS: FieldMapping[] = (["delivery", "collection"] as const)
  .flatMap((leg) =>
    (["first_name", "middle_name", "last_name", "pronunciation"] as const).map((f) => ({
      source: [f],
      target: ["destinations", leg, "contact", f],
    }))
  );

const DESTINATION_CONTACT_PHONE_FIELDS: FieldMapping[] = (["delivery", "collection"] as const)
  .map((leg) => ({
    source: ["phones"],
    target: ["destinations", leg, "contact", "phones"],
  }));

/** Where the two invoice cascades stop, and why. */
const INVOICE_CONTACT_SCOPE =
  " It stops at an order that is `complete`, so an unpaid invoice of one keeps the contact it has: the contact is who was on site for a finished job (owner, 2026-12-12). An invoice `invoiceIsFrozen` answers for is never rewritten.";

const updateContactRules: CollectionRule[] = [
  {
    id: "update-contact:name-to-orgs",
    source: "contacts",
    target: "organizations",
    mode: "fan-out",
    invariant: "Organizations display contact names in their contacts list",
    transaction: "update-contact",
    enforced_by: [{
      kind: "audit",
      ref: "api-cloudrun/scripts/audit-denorm-freshness.ts",
      clause:
        "row `organizations←contacts` — all four name parts AND the derived `name`, compared against contacts/{uid} rather than against the ref's own fields",
      gates: true,
    }],
    fields: [
      { source: ["first_name"], target: ["contacts", "first_name"] },
      { source: ["middle_name"], target: ["contacts", "middle_name"] },
      { source: ["last_name"], target: ["contacts", "last_name"] },
      { source: ["pronunciation"], target: ["contacts", "pronunciation"] },
    ],
  },
  {
    id: "update-contact:name-to-orders",
    source: "contacts",
    target: "orders",
    mode: "fan-out",
    invariant:
      "Active orders embed delivery/collection contact names in destinations",
    transaction: "update-contact",
    trigger: "name change — targets active orders (not canceled/complete)",
    enforced_by: [{
      kind: "audit",
      ref: "api-cloudrun/scripts/audit-denorm-freshness.ts",
      clause:
        "row `orders←contacts`. VACUOUS TODAY: all 1,974 stored destination legs carry contact:null in both envs (re-measured 2026-08-16), so this compares nothing — the cascade is real but has never had a target. The reason is that every stored order is CRMS-authored and CRMS states no destination contact; `createOrder` reads one straight off the request, so the population is live the moment the manager mints an order",
      gates: false,
    }],
    fields: DESTINATION_CONTACT_NAME_FIELDS,
  },
  {
    id: "update-contact:phones-to-orders",
    source: "contacts",
    target: "orders",
    mode: "fan-out",
    invariant:
      "Active orders embed delivery/collection contact phones for logistics",
    transaction: "update-contact",
    trigger: "phones change — targets active orders",
    enforced_by: [{
      kind: "audit",
      ref: "api-cloudrun/scripts/audit-denorm-freshness.ts",
      clause:
        "row `orders←contacts` (phones). VACUOUS TODAY for the same reason as the name row above",
      gates: false,
    }],
    fields: DESTINATION_CONTACT_PHONE_FIELDS,
  },
  {
    id: "update-contact:name-to-fulfillments",
    source: "contacts",
    target: "fulfillments",
    mode: "fan-out",
    invariant:
      "A fulfillment's delivery/collection contact snapshot carries the contact's current name — the operator chooses WHICH contact, never a stale copy of it",
    transaction: "update-contact",
    trigger:
      "name change — one fulfillment per order the order cascade rewrote (already non-terminal), keyed by the order's uid; only endpoints whose contact.uid is the edited contact",
    enforced_by: [
      contactToProjectionTest("name"),
      contactToProjectionCorpus("update-contact:name-to-fulfillments"),
    ],
    fields: DESTINATION_CONTACT_NAME_FIELDS,
  },
  {
    id: "update-contact:phones-to-fulfillments",
    source: "contacts",
    target: "fulfillments",
    mode: "fan-out",
    invariant:
      "A fulfillment's delivery/collection contact snapshot carries the contact's current phones for logistics",
    transaction: "update-contact",
    trigger: "phones change — same scope as the name rule",
    enforced_by: [
      contactToProjectionTest("phone"),
      contactToProjectionCorpus("update-contact:phones-to-fulfillments"),
    ],
    fields: DESTINATION_CONTACT_PHONE_FIELDS,
  },
  {
    id: "update-contact:name-to-invoices",
    source: "contacts",
    target: "invoices",
    mode: "fan-out",
    invariant:
      "An active invoice's delivery/collection contact snapshot carries the contact's current name." + INVOICE_CONTACT_SCOPE,
    transaction: "update-contact",
    trigger:
      "name change — active invoices (not paid/void) of the orders the order cascade rewrote; only endpoints whose contact.uid is the edited contact",
    enforced_by: [
      contactToProjectionTest("name"),
      contactToProjectionCorpus("update-contact:name-to-invoices"),
    ],
    fields: DESTINATION_CONTACT_NAME_FIELDS,
  },
  {
    id: "update-contact:phones-to-invoices",
    source: "contacts",
    target: "invoices",
    mode: "fan-out",
    invariant:
      "An active invoice's delivery/collection contact snapshot carries the contact's current phones." + INVOICE_CONTACT_SCOPE,
    transaction: "update-contact",
    trigger: "phones change — same scope as the name rule",
    enforced_by: [
      contactToProjectionTest("phone"),
      contactToProjectionCorpus("update-contact:phones-to-invoices"),
    ],
    fields: DESTINATION_CONTACT_PHONE_FIELDS,
  },
  {
    id: "update-contact:orgs-change",
    source: "contacts",
    target: "organizations",
    mode: "co-write",
    invariant:
      "When a contact's org list changes, added/removed orgs update their contact back-references",
    enforced_by: [CONTACT_ORG_BACKREF],
    transaction: "update-contact",
    fields: [
      {
        source: [],
        target: ["contacts"],
        transform:
          "orgs added → add contact ref {uid, first_name, middle_name, last_name, pronunciation, roles: []}",
      },
      {
        source: [],
        target: ["contacts"],
        transform: "orgs removed → remove contact ref",
      },
      {
        source: [],
        target: ["query_by_contacts"],
        transform: "orgs added → add contact uid",
      },
      {
        source: [],
        target: ["query_by_contacts"],
        transform: "orgs removed → remove contact uid",
      },
    ],
  },
  {
    id: "update-contact:name-to-user",
    source: "contacts",
    target: "users",
    mode: "fan-out",
    invariant: "A contact's name stays in sync with its linked user's name",
    enforced_by: [CONTACT_NAME_TO_USER],
    transaction: "update-contact",
    trigger:
      "first_name/middle_name/last_name/pronunciation change on a contact with uid_user set",
    fields: [
      { source: ["first_name"], target: ["first_name"] },
      { source: ["middle_name"], target: ["middle_name"] },
      { source: ["last_name"], target: ["last_name"] },
      { source: ["pronunciation"], target: ["pronunciation"] },
    ],
  },
];

const updateContactTransaction: TransactionDefinition = {
  id: "update-contact",
  description:
    "Updates a contact with name cascades to organizations, linked user, and the destination contact snapshots of active orders and their fulfillments and unsettled invoices; the same phone cascade; and bidirectional org membership maintenance. Adding an email already on another contact is refused.",
  steps: [
    "update-contact:name-to-orgs",
    "update-contact:name-to-orders",
    "update-contact:phones-to-orders",
    "update-contact:name-to-fulfillments",
    "update-contact:phones-to-fulfillments",
    "update-contact:name-to-invoices",
    "update-contact:phones-to-invoices",
    "update-contact:orgs-change",
    "update-contact:name-to-user",
    // ⚠️ Conditional — only when a removed node's row held roles. Declared once
    // in `./access.ts`.
    "access:rows-to-users",
  ],
};

// ── merge-contact ───────────────────────────────────────────────────
//
// Two records of one person. The operator picks the SURVIVOR; every reference to
// the REMOVED contact moves to it, and then the removed record is deleted.

const MERGE_CONTACT_TEST =
  "api-cloudrun/tests/integration/contacts/contactMerge.test.ts";

const MERGE_CONTACT_ENFORCEMENT: EnforcementRef[] = [
  {
    kind: "test",
    ref: MERGE_CONTACT_TEST + "::everything that named the removed contact names the survivor",
    clause:
      "a live order, a finished order, a paid invoice, a card and an organization role all name the survivor, the combined record holds both records' details, and the removed contact and its thread are gone.",
    gates: true,
  },
  {
    kind: "test",
    ref: MERGE_CONTACT_TEST + "::interrupted after any step, then re-sent, reaches the same end state",
    clause: "a merge stopped after each step and sent again finishes, with the same documents as an uninterrupted one.",
    gates: true,
  },
  {
    kind: "audit",
    ref: "api-cloudrun/scripts/audit-contact-references.ts",
    clause: "no stored document names a contact that does not exist, over every collection that can name one.",
    gates: true,
  },
];

/** The one invariant every contact-merge rule shares; each rule appends only its own. */
const MERGE_CONTACT_INVARIANT =
  "A contact merge moves every reference from the REMOVED contact to the SURVIVOR an operator chose, then deletes the removed record. A document still in play also takes the survivor's current name and phones; a finished one changes the uid and its mirror only, so it still says who was on site. The exception is `initiated_by`, on the four documents that carry it: its uid and name move together, finished or not. A merge that stops part-way is resumed by sending it again.";

/** Who initiated a document, on the four that say so. The uid and the name move together, finished or not. */
const INITIATOR_FIELDS: FieldMapping[] = [
  { source: ["uid"], target: ["initiated_by", "uid"] },
  { source: ["name"], target: ["initiated_by", "name"], transform: "with the uid, only where the removed contact initiated it" },
];

/**
 * The documents that name a contact on a destination pair. Each is written in one
 * transaction with the order or purchase its pair came from, so the next edit of
 * that order or purchase does not read the new contact as an override.
 */
function destinationContactRule(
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
  finished: string,
  initiated = false,
): CollectionRule {
  return {
    id,
    source: "contacts",
    target,
    mode: "fan-out",
    invariant: MERGE_CONTACT_INVARIANT +
      ` Finished here means ${finished}. Written in one transaction with the order or purchase the pair came from.`,
    enforced_by: MERGE_CONTACT_ENFORCEMENT,
    transaction: "merge-contact",
    fields: [
      ...(["delivery", "collection"] as const).map((leg) => ({
        source: ["uid"],
        target: ["destinations", leg, "contact", "uid"],
      })),
      ...DESTINATION_CONTACT_NAME_FIELDS,
      ...DESTINATION_CONTACT_PHONE_FIELDS,
      ...(initiated ? INITIATOR_FIELDS : []),
      { source: ["uid"], target: ["query_by_contacts"] },
    ],
  };
}

const BILLING_FINISHED =
  "frozen (`invoiceIsFrozen`: paid, part-paid, credited, closed or void), or billing an initiator that is itself finished";
const CREDIT_FINISHED = "`applied` or `void`, or crediting an initiator that is itself finished";
const INITIATOR_FINISHED = "`complete` or `canceled`";

const mergeContactRules: CollectionRule[] = [
  {
    id: "merge-contact:record-to-survivor",
    source: "contacts",
    target: "contacts",
    mode: "co-write",
    invariant: MERGE_CONTACT_INVARIANT +
      " The survivor is combined FIRST (`combineContacts`, `@cfs/core/utils/contact-merge`): it keeps its name, `crms_id` and primary email and phone, gains what the other record adds, and records the removed uid in `merged_from`, which is what marks the merge as started and what finds the removed contact's history afterwards.",
    enforced_by: MERGE_CONTACT_ENFORCEMENT,
    transaction: "merge-contact",
    fields: [
      { source: ["emails"], target: ["emails"], transform: "union, the survivor's first" },
      { source: ["phones"], target: ["phones"], transform: "union, the survivor's first" },
      { source: ["alternate_names"], target: ["alternate_names"], transform: "union, the survivor's first, without its own name" },
      { source: ["organizations"], target: ["organizations"], transform: "union by uid" },
      { source: ["query_by_organizations"], target: ["query_by_organizations"], transform: "union" },
      { source: ["uid_user"], target: ["uid_user"], transform: "whichever record has one" },
      { source: ["uid"], target: ["merged_from"], transform: "survivor ∪ removed ∪ removed.merged_from" },
    ],
  },
  {
    id: "merge-contact:removed-to-organizations",
    source: "contacts",
    target: "organizations",
    mode: "fan-out",
    invariant: MERGE_CONTACT_INVARIANT +
      " An organization naming either record ends with ONE entry, the survivor's, holding the roles of both (`combineOrganizationContacts`).",
    enforced_by: MERGE_CONTACT_ENFORCEMENT,
    transaction: "merge-contact",
    fields: [
      { source: ["uid"], target: ["contacts", "uid"] },
      { source: ["first_name"], target: ["contacts", "first_name"] },
      { source: ["middle_name"], target: ["contacts", "middle_name"] },
      { source: ["last_name"], target: ["contacts", "last_name"] },
      { source: ["pronunciation"], target: ["contacts", "pronunciation"] },
      { source: ["uid"], target: ["query_by_contacts"] },
      // Declared 2026-12-15: the union was described in the invariant alone.
      { source: [], target: ["contacts", "roles"], transform: "union of both records' rows (combineOrganizationContacts)" },
    ],
  },
  destinationContactRule("merge-contact:removed-to-orders", "orders", INITIATOR_FINISHED, true),
  destinationContactRule("merge-contact:removed-to-fulfillments", "fulfillments", "its order is", true),
  destinationContactRule("merge-contact:removed-to-invoices", "invoices", BILLING_FINISHED),
  destinationContactRule("merge-contact:removed-to-credit-notes", "credit-notes", CREDIT_FINISHED),
  destinationContactRule("merge-contact:removed-to-purchases", "purchases", INITIATOR_FINISHED, true),
  destinationContactRule("merge-contact:removed-to-purchase-receipts", "purchase-receipts", "its purchase is", true),
  destinationContactRule("merge-contact:removed-to-purchase-bills", "purchase-bills", BILLING_FINISHED),
  destinationContactRule("merge-contact:removed-to-purchase-credits", "purchase-credits", CREDIT_FINISHED),
  {
    id: "merge-contact:removed-to-cards",
    source: "contacts",
    target: "cards",
    mode: "fan-out",
    invariant: MERGE_CONTACT_INVARIANT + " Finished here means `complete` or `canceled`.",
    enforced_by: MERGE_CONTACT_ENFORCEMENT,
    transaction: "merge-contact",
    fields: [
      { source: ["uid"], target: ["destination", "contact", "uid"] },
      { source: ["first_name"], target: ["destination", "contact", "first_name"] },
      { source: ["middle_name"], target: ["destination", "contact", "middle_name"] },
      { source: ["last_name"], target: ["destination", "contact", "last_name"] },
      { source: ["pronunciation"], target: ["destination", "contact", "pronunciation"] },
      { source: ["phones"], target: ["destination", "contact", "phones"] },
    ],
  },
  {
    id: "merge-contact:removed-to-recurrences",
    source: "contacts",
    target: "recurrences",
    mode: "fan-out",
    invariant: MERGE_CONTACT_INVARIANT +
      " Finished here means `archived`. The cards a recurrence already made are moved as cards.",
    enforced_by: MERGE_CONTACT_ENFORCEMENT,
    transaction: "merge-contact",
    fields: [
      { source: ["uid"], target: ["prototype", "destination", "contact", "uid"] },
      { source: ["first_name"], target: ["prototype", "destination", "contact", "first_name"] },
      { source: ["middle_name"], target: ["prototype", "destination", "contact", "middle_name"] },
      { source: ["last_name"], target: ["prototype", "destination", "contact", "last_name"] },
      { source: ["pronunciation"], target: ["prototype", "destination", "contact", "pronunciation"] },
      { source: ["phones"], target: ["prototype", "destination", "contact", "phones"] },
    ],
  },
  {
    id: "merge-contact:removed-to-users",
    source: "contacts",
    target: "users",
    mode: "fan-out",
    invariant: MERGE_CONTACT_INVARIANT +
      " The link alone moves: the account keeps its own name. Two records linked to two different accounts are refused before anything is written.",
    enforced_by: MERGE_CONTACT_ENFORCEMENT,
    transaction: "merge-contact",
    fields: [{ source: ["uid"], target: ["uid_contact"] }],
  },
  {
    id: "merge-contact:removed-to-invites",
    source: "contacts",
    target: "invites",
    mode: "fan-out",
    invariant: MERGE_CONTACT_INVARIANT +
      " An invite names the contact its login will link to, so it follows the merge as a linked login does; a used invite is moved too, since its uid is inert either way.",
    enforced_by: MERGE_CONTACT_ENFORCEMENT,
    transaction: "merge-contact",
    fields: [{ source: ["uid"], target: ["uid_contact"] }],
  },
  {
    id: "merge-contact:order-hash-to-files",
    source: "orders",
    target: "files",
    mode: "fan-out",
    invariant:
      "A contact's uid is inside an order's `documentSourceHash` and prints nowhere, so moving it must not flag a saved quote as out of date. A quote that matched its order before the move takes the hash of the order with only the uid moved, in the order's own transaction. One that did not match is left alone, and one whose order also took a different name or phones stays out of date, correctly. A packing list is rendered again on read, so none is restamped.",
    enforced_by: [{
      kind: "test",
      ref: MERGE_CONTACT_TEST + "::a saved PDF that was current stays current",
      clause:
        "a paid invoice's and a finished order's saved PDF still match their document after the merge, and a PDF that was already out of date still is.",
      gates: true,
    }],
    transaction: "merge-contact",
    fields: [{
      source: ["destinations"],
      target: ["recipe", "source_hash"],
      transform: "documentSourceHash of the order with the contact uid moved; a `quote` recipe only",
    }],
  },
  {
    id: "merge-contact:invoice-hash-to-files",
    source: "invoices",
    target: "files",
    mode: "fan-out",
    invariant:
      "The same rule for an invoice's saved PDFs: one that matched its invoice before the move takes the hash of the invoice with only the uid moved, in the transaction that moves it. One that did not match is left alone, and one whose invoice also took a different name or phones stays out of date, correctly.",
    enforced_by: [{
      kind: "test",
      ref: MERGE_CONTACT_TEST + "::a saved PDF that was current stays current",
      clause:
        "a paid invoice's and a finished order's saved PDF still match their document after the merge, and a PDF that was already out of date still is.",
      gates: true,
    }],
    transaction: "merge-contact",
    fields: [{
      source: ["destinations"],
      target: ["recipe", "source_hash"],
      transform: "documentSourceHash of the invoice with the contact uid moved; an `invoice` recipe only",
    }],
  },
  {
    id: "merge-contact:delete-removed",
    source: "contacts",
    target: "contacts",
    mode: "fan-out",
    invariant: MERGE_CONTACT_INVARIANT +
      " The removed contact and its default thread are deleted in ONE transaction that first queries every place a contact can be named and finds none, so a reference created in between makes the transaction run again. Anything left is a 409 `MERGE_INCOMPLETE`. There is no tombstone: a contact carries no money and no Xero record.",
    enforced_by: MERGE_CONTACT_ENFORCEMENT,
    transaction: "merge-contact",
    fields: [{ source: ["uid"], target: ["uid"], transform: "deleted once nothing references it" }],
  },
];

const mergeContactTransaction: TransactionDefinition = {
  id: "merge-contact",
  description:
    "Merges one contact into another an operator chose (`POST /contacts/{uid}/merge`): combines the two records onto the survivor, moves every reference and the comments to it, and deletes the removed record once nothing names it. Every step but the first and last is conditional.",
  steps: [
    "merge-contact:record-to-survivor",
    "merge-contact:removed-to-organizations",
    "merge-contact:removed-to-orders",
    "merge-contact:removed-to-fulfillments",
    "merge-contact:removed-to-invoices",
    "merge-contact:removed-to-credit-notes",
    "merge-contact:removed-to-purchases",
    "merge-contact:removed-to-purchase-receipts",
    "merge-contact:removed-to-purchase-bills",
    "merge-contact:removed-to-purchase-credits",
    "merge-contact:removed-to-cards",
    "merge-contact:removed-to-recurrences",
    "merge-contact:removed-to-users",
    "merge-contact:removed-to-invites",
    "merge-contact:order-hash-to-files",
    "merge-contact:invoice-hash-to-files",
    "merge-contact:thread-comments-to-survivor",
    "merge-contact:delete-removed",
    // ⚠️ Conditional — in the organizations step, for the survivor and the
    // removed contact, and in the users step for the moved user. Declared once
    // in `./access.ts`.
    "access:rows-to-users",
    // ⚠️ Conditional: only when some file's customer scope came out different.
    // Declared once in `./files.ts`.
    "files:root-to-scope",
  ],
};

// ── Module ──────────────────────────────────────────────────────────
/** Everything `propagation/contacts.ts` contributes to the propagation catalog. */
export const contacts: PropagationModule = {
  rules: [
    ...createContactRules,
    ...updateContactRules,
    ...mergeContactRules,
  ],
  transactions: [
    createContactTransaction,
    updateContactTransaction,
    mergeContactTransaction,
  ],
};
