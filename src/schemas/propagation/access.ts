/**
 * Access propagation: an organization's `contacts[].roles` rows are the
 * record of who holds which role where, and the linked user's
 * `organization_roles` / `role_history` / `query_by_roles` are a COPY of them.
 * A role's NAME is also a stored value, so renaming a role fans out.
 *
 * Traced from: api-cloudrun/src/lib/accessWriter.ts (`stageAccessChange`) and
 * api-cloudrun/src/services/roleRename.ts (`cascadeRoleRename`).
 *
 * ## One rule, many transactions
 *
 * `access:rows-to-users` is declared ONCE, with no `transaction`, and listed in
 * the `steps` of every transaction that can change a row: the `STOCK_STEPS`
 * model (`./stock.ts`). A rule whose only varying part is the transaction id is
 * one rule, not N.
 *
 * - **The copy is a function of the rows**, recomputed whole by
 *   `stageAccessChange` inside the writer's transaction, never patched by delta,
 *   so a writer cannot leave a copy wider than its rows.
 * - **`token_version` rises when a node window CLOSES, never when one OPENS**
 *   (owner, 2026-12-15). Node roles never enter the sign-in token: the rules read
 *   them from the user document on every request, so a grant takes effect on the
 *   next read, while raising `token_version` would refuse every read until the
 *   browser refreshed its token (manager#332).
 * - ⚠️ **Conditional in every transaction that lists it**: it fires only when the
 *   writer's diff for some person is non-empty. A save that changed nobody's
 *   access logs no access step.
 *
 * Also here: the four role transactions the feed records under their own ids
 * (`update-role`, `rename-role`, `delete-role`, `assign-user-roles`). Each runs
 * as guarded, compare-and-set or batched writes rather than a Firestore
 * transaction, deliberately (`api-cloudrun/src/routes/roleAdmin.ts`). Three
 * propagate nothing a rule describes, hence `steps: []`. `rename-role` rewrites
 * six collections, one rule each; its copy of the node roles is renamed in place
 * and `token_version` always rises, so `access:rows-to-users` is not one of them.
 *
 * Plan: `api-cloudrun/.claude/plans/customer-access-scoping.md`, *Phase 2: the
 * access writer*.
 */
import type { CollectionRule, EnforcementRef, PropagationModule, TransactionDefinition } from "./types.ts";

// ── What checks this rule ───────────────────────────────────────────

const ACCESS_WRITER_TEST = "api-cloudrun/tests/integration/access/accessWriter.test.ts";

/** The writer's own integration test: a grant, a removal, and the token rule. */
const ACCESS_COPY_FOLLOWS_ROWS: EnforcementRef = {
  kind: "test",
  ref: `${ACCESS_WRITER_TEST}::a node grant opens a window and the user's copy follows the rows`,
  clause: "a grant at a node opens a window on the linked user and copies the role, with no token_version raise",
  gates: true,
};

const ACCESS_REMOVAL_CLOSES: EnforcementRef = {
  kind: "test",
  ref: `${ACCESS_WRITER_TEST}::removing a node role closes its window and raises token_version`,
  clause: "a role removed from a row closes its window at the commit's time and raises token_version",
  gates: true,
};

/** The corpus detector: recomputes every user's copy from the rows with the writer's own function. */
const ACCESS_COPY_AUDIT: EnforcementRef = {
  kind: "audit",
  ref: "api-cloudrun/scripts/audit-access-copies.ts",
  clause: "every linked user's organization_roles equals the copy recomputed from the rows, corpus-wide",
  gates: true,
};

/** Shared by every transaction that lists the rule. */
const ACCESS_ENFORCEMENT: EnforcementRef[] = [ACCESS_COPY_FOLLOWS_ROWS, ACCESS_REMOVAL_CLOSES, ACCESS_COPY_AUDIT];

// ── The rule ────────────────────────────────────────────────────────

const accessRules: CollectionRule[] = [
  {
    id: "access:rows-to-users",
    source: "organizations",
    target: "users",
    mode: "co-write",
    invariant:
      "A linked user's node roles are a copy of the organization rows naming their contact: for each node, the roles on the row naming this contact. The copy is recomputed whole in the transaction that writes the rows, a node window opens or closes at the commit's time, and token_version rises only when one closes. An unlinked user holds no node roles: unlinking closes every node window, and linking builds the copy from the new contact's rows.",
    enforced_by: ACCESS_ENFORCEMENT,
    fields: [
      {
        source: ["contacts", "roles"],
        target: ["organization_roles"],
        transform: "grouped by role: the nodes where this contact's row holds it",
      },
      {
        source: ["contacts", "roles"],
        target: ["role_history"],
        transform: "computeRoleChange: windows opened and closed at now; global roles carried",
      },
      {
        source: ["contacts", "roles"],
        target: ["query_by_roles"],
        transform: "every role anywhere in role_history",
      },
      {
        source: [],
        target: ["token_version"],
        transform: "raised when a node window closes",
      },
    ],
  },
];

// ── Role rename ─────────────────────────────────────────────────────

const RENAME_ROLE_INVARIANT =
  "A role's name is its document id and is also stored as a value elsewhere, so a rename (`POST /admin/roles/{name}/rename`, a copy and a delete, since Firestore cannot rename) rewrites every carrier. The new role document is written first and the old one deleted last, so a run that stops part way leaves both names resolvable.";

/** One carrier's rule: the shared invariant, plus what is particular to it. */
function renameRoleRule(
  id: CollectionRule["id"],
  target: CollectionRule["target"],
  detail: string,
  clause: string,
  fields: CollectionRule["fields"],
): CollectionRule {
  return {
    id,
    source: "roles",
    target,
    mode: "fan-out",
    invariant: `${RENAME_ROLE_INVARIANT} ${detail}`,
    enforced_by: [{
      kind: "test",
      ref: "api-cloudrun/tests/integration/roleAdmin/roleAdmin.test.ts::POST /admin/roles/{name}/rename rewrites every carrier",
      clause,
      gates: true,
    }],
    transaction: "rename-role",
    fields,
  };
}

const renameRoleRules: CollectionRule[] = [
  renameRoleRule(
    "rename-role:name-to-users",
    "users",
    "A current or past holder is found through `query_by_roles`. Every window keeps its dates, and `token_version` always rises, so the browser refreshes its claims.",
    "a current and a past holder take the new name, and a holder's token_version rises",
    [
      { source: ["name"], target: ["roles"] },
      { source: ["name"], target: ["role_history", "role"] },
      { source: ["name"], target: ["organization_roles", "role"] },
      { source: ["name"], target: ["query_by_roles"] },
      { source: [], target: ["token_version"], transform: "raised on every rewritten user" },
    ],
  ),
  renameRoleRule(
    "rename-role:name-to-organizations",
    "organizations",
    "Every contact row holding the role at a node takes the new name, found through `query_by_roles`, and `version` rises as for any grant.",
    "the contact row and query_by_roles take the new name and version rises",
    [
      { source: ["name"], target: ["contacts", "roles"] },
      { source: ["name"], target: ["query_by_roles"] },
      { source: [], target: ["version"], transform: "incremented" },
    ],
  ),
  renameRoleRule(
    "rename-role:name-to-invites",
    "invites",
    "Every invite naming the role is rewritten, used or not.",
    "an invite naming the role takes the new name",
    [{ source: ["name"], target: ["roles"] }],
  ),
  renameRoleRule(
    "rename-role:name-to-sessions",
    "sessions",
    "A session previewing the role keeps its preview under the new name.",
    "a session previewing the role takes the new name",
    [{ source: ["name"], target: ["preview_role"] }],
  ),
  renameRoleRule(
    "rename-role:name-to-threads",
    "threads",
    "A thread sourced on the role is re-pointed, not orphaned. It is found through the role's `uid_thread` and through an `array-contains` query on `sources`.",
    "the role's thread names the new role and no longer the old",
    [
      { source: ["name"], target: ["sources", "uid"] },
      { source: ["name"], target: ["query_by_sources"], transform: "`docRefKeys` of the stored `sources`" },
      { source: [], target: ["version"], transform: "incremented" },
    ],
  ),
  renameRoleRule(
    "rename-role:name-to-comments",
    "comments",
    "A comment carries a copy of its thread's `sources`, so the comments of those threads are re-pointed with them.",
    "a comment in the role's thread names the new role",
    [
      { source: ["name"], target: ["sources", "uid"] },
      { source: ["name"], target: ["query_by_sources"], transform: "`docRefKeys` of the stored `sources`" },
    ],
  ),
];

// ── Role transactions the feed records ─────────────────────────────

const updateRoleTransaction: TransactionDefinition = {
  id: "update-role",
  description:
    "Edits a role's description or permissions, as one compare-and-set write with the feed entry beside it. Propagates nothing: a holder's permissions are resolved from the role at read time.",
  steps: [],
};

const renameRoleTransaction: TransactionDefinition = {
  id: "rename-role",
  description:
    "Renames a role nothing in git declares: creates the new role document, rewrites every carrier of the old name in batched writes, each conditioned on what was read, then deletes the old document. Every step is conditional on something holding the name.",
  steps: [
    "rename-role:name-to-users",
    "rename-role:name-to-organizations",
    "rename-role:name-to-invites",
    "rename-role:name-to-sessions",
    "rename-role:name-to-threads",
    "rename-role:name-to-comments",
  ],
};

const deleteRoleTransaction: TransactionDefinition = {
  id: "delete-role",
  description:
    "Deletes a role nobody holds, with the feed entry beside it. Propagates nothing: the guard refuses a role still held.",
  steps: [],
};

const assignUserRolesTransaction: TransactionDefinition = {
  id: "assign-user-roles",
  description:
    "Sets a user's GLOBAL roles (`PUT /admin/users/{uid}/roles`), opening and closing their windows and raising token_version on any change, with the feed entry beside it. Node roles are not set here: they follow the organization rows.",
  steps: [],
};

// ── Module ──────────────────────────────────────────────────────────
/** Everything `propagation/access.ts` contributes to the propagation catalog. */
export const access: PropagationModule = {
  rules: [...accessRules, ...renameRoleRules],
  transactions: [updateRoleTransaction, renameRoleTransaction, deleteRoleTransaction, assignUserRolesTransaction],
};
