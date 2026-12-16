/**
 * User propagation rules — create, update, and delete transactions.
 *
 * Traced from: api-cloudrun/src/services/users.ts
 */
import type {
  CollectionRule,
  EnforcementRef,
  PropagationModule,
  TransactionDefinition,
} from "./types.ts";

// ── What checks these rules ─────────────────────────────────────────

/**
 * The ActorRef fan-out is the one rule here with a corpus detector, and it is
 * the campaign's model for what a detector should look like: two INDEPENDENT
 * assertions rather than one fixed point, and a target set DERIVED from the
 * schema registry rather than listed — so it covers the two ActorRefs the
 * rule's own wording misses (`templates-versions.commit_meta.author` and
 * `.written_by`). Until this campaign the rule had no production call site at
 * all while being published at `/docs` as a guarantee.
 */
const ACTOR_REF_NAMES: EnforcementRef = {
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-actor-ref-names.ts",
  clause:
    "both assertions — `name_stale` (an ActorRef whose uid names a real user carries a different name) and, checked first, `source_stale` (`users/{uid}.name` disagreeing with `deriveName(parts)`, which no cascade would fix and which makes every name_stale count untrustworthy). Actor uids naming no user (`crms-bot`, historical emails) are counted, not failed.",
  gates: true,
};

const USERS_TEST = "api-cloudrun/tests/integration/users/users.test.ts";
const AUTH_TEST = "api-cloudrun/tests/integration/auth/auth.test.ts";

/**
 * Retargeted 2026-12-16 (customer access, Accounts): it named the register
 * test, and register no longer links anything — the password and the link
 * moved to `complete-registration`. Create is where staff and invites link.
 */
const USER_LINKED_TO_CONTACT_AT_CREATE: EnforcementRef = {
  kind: "test",
  ref: `${USERS_TEST}::create links the one unlinked contact holding the email, and not one of two`,
  clause:
    "staff create with no contact named — exactly one unlinked contact holding the email links on both sides, two such contacts link neither. `create uses the invite's contact over an email match` carries the invite arm. Runs in `deno task test` (pre-push), not the hermetic CI gate.",
  gates: true,
};

const USER_RELINKED_BY_STAFF: EnforcementRef = {
  kind: "test",
  ref: `${USERS_TEST}::staff replace A to B moves both sides and the copy`,
  clause:
    "one save unlinks contact A (its uid_user cleared, the user's node windows at A's rows closed) and links B (both sides set, the copy built from B's rows)",
  gates: true,
};

const USER_LINKED_AT_COMPLETE_REGISTRATION: EnforcementRef = {
  kind: "test",
  ref: `${AUTH_TEST}::complete-registration links the one unlinked contact holding the verified email`,
  clause:
    "the emailed link's token sets the first password, verifies the email and links the one unlinked contact holding it on both sides; several such contacts link none and are listed for the pick",
  gates: true,
};

const CONTACT_CLAIMED_BY_PICK: EnforcementRef = {
  kind: "test",
  ref: `${AUTH_TEST}::claim-contact links the picked contact holding the verified email`,
  clause:
    "the pick links only a contact holding the caller's verified email with no login; a contact with another login is refused",
  gates: true,
};

/**
 * The link's two shared rules, stated once for every transaction that links.
 * The link is two-sided (`users.uid_contact` is the authority,
 * `contacts.uid_user` the back-reference) and never replaces another login's.
 */
const LINK_INVARIANT =
  "The link is written on both sides in one transaction (users.uid_contact, contacts.uid_user) and never to a contact that already has another login";

// ── create-user ───────────────────────────────────────────────────

const createUserRules: CollectionRule[] = [
  {
    id: "create-user:store-credentials",
    source: "users",
    target: "user-credentials",
    mode: "co-write",
    invariant:
      "A password hash is stored under the user's uid and never on the user document",
    transaction: "create-user",
    fields: [
      { source: ["uid"], target: ["uid"] },
    ],
  },
  {
    id: "create-user:link-to-contact",
    source: "users",
    target: "contacts",
    mode: "co-write",
    invariant:
      `${LINK_INVARIANT}. The contact is chosen as: the one named explicitly, else the invite's, else the ONE unlinked contact holding the user's email; with several matches or none the user is created unlinked and staff pick.`,
    enforced_by: [USER_LINKED_TO_CONTACT_AT_CREATE],
    transaction: "create-user",
    fields: [
      { source: ["uid"], target: ["uid_user"] },
    ],
  },
];

const createUserTransaction: TransactionDefinition = {
  id: "create-user",
  description:
    "Creates a user and their password, and links them on both sides to a contact without a login — the one named, else the invite's, else the one unlinked contact holding the email — building the user's node roles from that contact's rows.",
  steps: [
    "create-user:store-credentials",
    // ⚠️ Conditional — only when a contact is chosen.
    "create-user:link-to-contact",
    // ⚠️ Conditional — only when the link moved access. Declared once in
    // `./access.ts`.
    "access:rows-to-users",
  ],
};

// ── update-user ───────────────────────────────────────────────────

const updateUserRules: CollectionRule[] = [
  {
    id: "update-user:name-to-contact",
    source: "users",
    target: "contacts",
    mode: "fan-out",
    invariant: "A user's name stays in sync with its linked contact's name",
    transaction: "update-user",
    trigger:
      "first_name/middle_name/last_name/pronunciation change on a user with uid_contact set",
    fields: [
      { source: ["first_name"], target: ["first_name"] },
      { source: ["middle_name"], target: ["middle_name"] },
      { source: ["last_name"], target: ["last_name"] },
      { source: ["pronunciation"], target: ["pronunciation"] },
    ],
  },
  {
    id: "update-user:name-to-actor-refs",
    source: "users",
    target: "*",
    mode: "fan-out",
    // The wording used to enumerate created_by/updated_by/deleted_by, which was
    // NARROWER than the code it describes. `api-cloudrun/src/lib/actorRefPaths.ts`
    // discovers targets by walking the schema registry for nodes IDENTICAL to
    // `ActorRef` — node identity, not a name pattern — so a new ActorRef-shaped
    // field is cascaded the day it is added, under any name, with no edit here.
    // Three names in the invariant invited the reader to assume the opposite,
    // and to "complete" the list by hand when a fourth appeared. core#46.
    invariant:
      "A user's display name stays in sync with EVERY ActorRef-shaped field on every document, whatever it is called — the target set is derived by walking the schema registry for nodes identical to ActorRef, not from a list of field names — so activity feeds, threads, and comments never render a stale name",
    enforced_by: [ACTOR_REF_NAMES],
    transaction: "update-user",
    trigger:
      "first_name/middle_name/last_name/pronunciation change on a user — rewrite actor.name wherever actor.uid matches, at every discovered ActorRef path",
    fields: [
      // Illustrative, NOT exhaustive: these are the ActorRef nodes present at the
      // time of writing. The two entries below them are the genuine exceptions —
      // shapes the registry walk cannot reach on its own.
      //
      // ⚠️ **`source: []` is the declared spelling of "computed", and it is the
      // honest one here.** Every entry carried
      // `["first_name","middle_name","last_name","pronunciation"]` — a LIST of
      // four siblings in a slot that means a PATH, so it resolved against
      // nothing (#568). The value is not copied from any one of them; it is
      // COMPOSED from all four by the formula below, which is what `source: []`
      // plus a transform already exists to say. The four field names are not
      // lost: `trigger` above names them, and so does the formula.
      {
        source: [],
        target: ["created_by", "name"],
        transform:
          'ActorRef.name — [first_name, middle_name, last_name].filter(Boolean).join(" ") with " (pronunciation)" appended when pronunciation is set. One example of the derived set, not a declaration of it',
      },
      {
        source: [],
        target: ["updated_by", "name"],
        transform: "same formula as created_by.name",
      },
      {
        source: [],
        target: ["deleted_by", "name"],
        transform:
          "same formula as created_by.name; only where deleted_by is non-null",
      },
      {
        source: [],
        target: ["pdf_versions", "created_by", "name"],
        transform:
          "invoices-only — rewrite the name on matching pdf_versions[].created_by entries",
      },
      {
        source: [],
        target: ["reactions", "name"],
        transform:
          "comments-only — rewrite the name on every reactions[emoji][uid] entry where uid matches the renamed user",
      },
    ],
  },
  {
    id: "update-user:link-to-contact",
    source: "users",
    target: "contacts",
    mode: "co-write",
    invariant:
      `${LINK_INVARIANT}. Staff may move a login from contact A to contact B in one save: A's back-reference is cleared and the user's node windows from A's rows close, then B is linked. Only this transaction may replace an existing link.`,
    enforced_by: [USER_RELINKED_BY_STAFF],
    transaction: "update-user",
    trigger: "uid_contact changes on a user (operator only; never self-service)",
    fields: [
      { source: ["uid"], target: ["uid_user"] },
      { source: [], target: ["uid_user"], transform: "clear — on the contact the login moved away from" },
    ],
  },
];

const updateUserTransaction: TransactionDefinition = {
  id: "update-user",
  description:
    "Updates a user with name cascade to a linked contact (if any) and fan-out to ActorRef names on every doc carrying created_by/updated_by/deleted_by. A changed uid_contact moves the link on both sides and rebuilds the user's node roles from the new contact's rows.",
  steps: [
    "update-user:name-to-contact",
    "update-user:name-to-actor-refs",
    // ⚠️ Conditional — only when uid_contact changes.
    "update-user:link-to-contact",
    // ⚠️ Conditional — only when the link moved access. Declared once in
    // `./access.ts`.
    "access:rows-to-users",
  ],
};

// ── delete-user ───────────────────────────────────────────────────

const deleteUserRules: CollectionRule[] = [
  {
    id: "delete-user:unlink-contact",
    source: "users",
    target: "contacts",
    mode: "co-write",
    invariant: "Soft-deleting a user clears the contact back-reference",
    transaction: "delete-user",
    fields: [
      { source: [], target: ["uid_user"], transform: "clear" },
    ],
  },
  {
    id: "delete-user:delete-credentials",
    source: "users",
    target: "user-credentials",
    mode: "co-write",
    invariant: "A deleted user keeps no password",
    transaction: "delete-user",
    fields: [
      { source: ["uid"], target: ["uid"], transform: "deleted" },
    ],
  },
  {
    id: "delete-user:clear-org-roles",
    source: "users",
    target: "organizations",
    mode: "co-write",
    invariant:
      "Deleting a user clears the linked contact's roles at every node it is affiliated with; the affiliations stay. The user's windows close in the same write, so the rows and the copy agree.",
    enforced_by: [{
      kind: "test",
      ref: "api-cloudrun/tests/integration/access/accessWriter.test.ts::deleting a user clears the linked contact's roles at every node",
      clause: "the linked contact's row at each node is left with no roles, and the node's query_by_roles drops what only that row held",
      gates: true,
    }],
    transaction: "delete-user",
    fields: [
      { source: [], target: ["contacts", "roles"], transform: "clear the linked contact's row at each node" },
      { source: [], target: ["query_by_roles"], transform: "every role on the node's remaining rows" },
    ],
  },
];

const deleteUserTransaction: TransactionDefinition = {
  id: "delete-user",
  description:
    "Soft-deletes a user, deletes their password and clears the linked contact's uid_user back-reference.",
  steps: [
    "delete-user:unlink-contact",
    "delete-user:delete-credentials",
    // ⚠️ Conditional — only when the linked contact held a role at some node.
    "delete-user:clear-org-roles",
  ],
};

// ── complete-registration ─────────────────────────────────────────

const completeRegistrationRules: CollectionRule[] = [
  {
    id: "complete-registration:store-credentials",
    source: "users",
    target: "user-credentials",
    mode: "co-write",
    invariant:
      "The first password is set from the emailed link, never at registration, and stored under the user's uid, never on the user document",
    transaction: "complete-registration",
    fields: [
      { source: ["uid"], target: ["uid"] },
    ],
  },
  {
    id: "complete-registration:link-to-contact",
    source: "users",
    target: "contacts",
    mode: "co-write",
    invariant:
      `${LINK_INVARIANT}. It links only after the email is verified, and only when exactly ONE unlinked contact holds it; several are offered for the pick (claim-contact), none links nothing.`,
    enforced_by: [USER_LINKED_AT_COMPLETE_REGISTRATION],
    transaction: "complete-registration",
    fields: [
      { source: ["uid"], target: ["uid_user"] },
    ],
  },
];

const completeRegistrationTransaction: TransactionDefinition = {
  id: "complete-registration",
  description:
    "Spends the emailed registration token: sets the first password, marks the email verified, and links the login to the one unlinked contact holding that email, building the user's node roles from its rows.",
  steps: [
    "complete-registration:store-credentials",
    // ⚠️ Conditional — only when exactly one unlinked contact holds the email.
    "complete-registration:link-to-contact",
    // ⚠️ Conditional — only when the link moved access. Declared once in
    // `./access.ts`.
    "access:rows-to-users",
  ],
};

// ── claim-contact ─────────────────────────────────────────────────

const claimContactRules: CollectionRule[] = [
  {
    id: "claim-contact:link-to-contact",
    source: "users",
    target: "contacts",
    mode: "co-write",
    invariant:
      `${LINK_INVARIANT}. The picked contact must hold the caller's verified email; naming its uid proves nothing.`,
    enforced_by: [CONTACT_CLAIMED_BY_PICK],
    transaction: "claim-contact",
    fields: [
      { source: ["uid"], target: ["uid_user"] },
    ],
  },
];

const claimContactTransaction: TransactionDefinition = {
  id: "claim-contact",
  description:
    "Links a verified, unlinked login to the contact it picked from those holding its email, building the user's node roles from that contact's rows.",
  steps: [
    "claim-contact:link-to-contact",
    // ⚠️ Conditional — only when the link moved access. Declared once in
    // `./access.ts`.
    "access:rows-to-users",
  ],
};

// ── Module ──────────────────────────────────────────────────────────
/** Everything `propagation/users.ts` contributes to the propagation catalog. */
export const users: PropagationModule = {
  rules: [
    ...createUserRules,
    ...updateUserRules,
    ...deleteUserRules,
    ...completeRegistrationRules,
    ...claimContactRules,
  ],
  transactions: [
    createUserTransaction,
    updateUserTransaction,
    deleteUserTransaction,
    completeRegistrationTransaction,
    claimContactTransaction,
  ],
};
