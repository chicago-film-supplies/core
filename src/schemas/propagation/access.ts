/**
 * Access propagation: an organization's `contacts[].roles` rows are the
 * record of who holds which role where, and the linked user's
 * `organization_roles` / `role_history` / `query_by_roles` are a COPY of them.
 *
 * Traced from: api-cloudrun/src/lib/accessWriter.ts (`stageAccessChange`).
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
 * Also here: the three role transactions the feed records under their own ids
 * (`update-role`, `delete-role`, `assign-user-roles`). Each runs as a guarded or
 * compare-and-set write rather than a Firestore transaction, deliberately
 * (`api-cloudrun/src/routes/roleAdmin.ts`), and propagates nothing a rule
 * describes, hence `steps: []`.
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

// ── Role transactions the feed records ─────────────────────────────

const updateRoleTransaction: TransactionDefinition = {
  id: "update-role",
  description:
    "Edits a role's description or permissions, as one compare-and-set write with the feed entry beside it. Propagates nothing: a holder's permissions are resolved from the role at read time.",
  steps: [],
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
  rules: accessRules,
  transactions: [updateRoleTransaction, deleteRoleTransaction, assignUserRolesTransaction],
};
