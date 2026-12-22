/**
 * Role document schema — Firestore collection: roles
 *
 * Roles are composable bundles of permission strings. Each user document
 * carries a `roles` array of role names; the API resolves names to
 * permissions at session time and encodes them on the custom claims.
 */
import { z } from "zod";
import { type FirestoreTimestampType, TimestampFields } from "./common.ts";
import { RoleId, ThreadId } from "./_uid.ts";
import { parseRolePermission } from "./permissions.ts";
import { ROW_SCOPED_SEARCH_PERMISSIONS } from "./typesense/mod.ts";

/** A role document in Firestore. */
/**
 * The PUBLIC projection of a {@link Role} — what `GET /admin/roles` returns and
 * what the manager's roles table renders.
 *
 * ⚠️ **Deliberately its own type, not a re-export of `Role`.** It drops
 * `uid_thread` and both timestamps, which are storage concerns no client needs;
 * re-exporting `Role` would make widening the document a wire change.
 *
 * It exists because api-cloudrun's `RoleSummary` and manager's `RoleRow` were
 * declared separately and verified field-for-field identical (core#59) — two
 * copies of one wire contract, agreeing only by luck. `name` keeps its name:
 * that IS the wire field, and the `roles.name`-not-`uid` carve-out is declared
 * in `core/CLAUDE.md` § *UID property naming*.
 */
export interface RoleSummary {
  name: string;
  label: string;
  permissions: string[];
  description?: string;
  /** See {@link Role.staff}. */
  staff: boolean;
}

/** Zod schema for {@link RoleSummary}. */
export const RoleSummarySchema: z.ZodType<RoleSummary> = z.object({
  name: RoleId,
  label: z.string(),
  permissions: z.array(z.string()),
  description: z.string().optional(),
  staff: z.boolean(),
});

export interface Role {
  name: string;
  label: string;
  permissions: string[];
  description?: string;
  /**
   * Is a holder of this role STAFF — someone who works for CFS, on payroll or
   * freelance? A person is staff while they hold any role with `staff: true`,
   * so staff standing at any moment is read from `users.role_history`.
   *
   * 🔴 **It never changes after the role is created**, as a tax code's
   * `jurisdiction` does not: `role_history` records which roles a person held,
   * not what each role was, so a flipped flag would rewrite who was staff in
   * the past. A role that should change sides is a NEW role. {@link UpdateRoleInput}
   * cannot name it; the seed refuses to change it on a role that exists.
   *
   * Three invariants, all in {@link checkRole}: a staff role is GLOBAL-only (no
   * `@organization` permission), a whole-index `.search` permission of a
   * row-scoped alias is staff-only, and so is `users.search`.
   */
  staff: boolean;
  uid_thread?: string;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/**
 * The invariants a role states about ITSELF (customer-access-scoping S1).
 *
 * 1. **A staff role is global-only.** `staff: true` with any entry that parses
 *    as `scope: "organization"` is refused — so a customer admin, who grants
 *    only at nodes, can never hand out a staff role.
 * 2. **A whole-index `.search` permission of a row-scoped alias is staff-only**
 *    (`ROW_SCOPED_SEARCH_PERMISSIONS`, `typesense/mod.ts`). A browser key minted
 *    from one searches EVERY row of the index, so a customer role holding it
 *    would read every customer's documents.
 * 3. **`users.search` is staff-only.** The index holds every login's name and
 *    email. It is how staff screens turn an actor's uid into a name.
 *
 * ⚠️ **An entry `parseRolePermission` cannot place is NOT refused here.**
 * `resolveUserPermissions` reports it (`role_permission_unknown`) and the role
 * editor's input refuses it; refusing it in the STORED schema would put one
 * stale permission name a full-API outage away (api-cloudrun#443).
 */
export function roleIssues(role: Pick<Role, "staff" | "permissions">): { path: (string | number)[]; message: string }[] {
  const issues: { path: (string | number)[]; message: string }[] = [];
  role.permissions.forEach((entry, i) => {
    const parsed = parseRolePermission(entry);
    if (role.staff && parsed?.scope === "organization") {
      issues.push({
        path: ["permissions", i],
        message: `a staff role is global-only — "${entry}" applies at organization nodes`,
      });
    }
    if (!role.staff && parsed?.permission === "users.search") {
      issues.push({
        path: ["permissions", i],
        message: `"${entry}" searches every login, emails included, so only a staff role may hold it`,
      });
    }
    if (!role.staff && parsed?.scope === "global" && ROW_SCOPED_SEARCH_PERMISSIONS.includes(parsed.permission)) {
      issues.push({
        path: ["permissions", i],
        message: `"${entry}" searches every row of a row-scoped index, so only a staff role may hold it`,
      });
    }
  });
  return issues;
}

/** Refine adapter for {@link roleIssues}. */
function checkRole(role: Role, ctx: z.RefinementCtx): void {
  for (const issue of roleIssues(role)) ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
}

// The 64-char name cap keeps customClaims.roles[] under Firebase's 1000-byte
// token limit. Raising it forces a claim-size review.

/**
 * ⚠️ **A change to this schema is a FULL-API OUTAGE until every stored
 * `roles/{name}` document has been migrated** (api-cloudrun#443). Read this
 * before editing anything below.
 *
 * `permissionCache` (api-cloudrun `api-cloudrun/src/lib/permissionCache.ts`) parses each role
 * document on the way to resolving a session's permissions, and
 * `requirePermission` is mounted globally on the authenticated band. So a role
 * document this schema rejects resolves to **zero permissions** — for every
 * holder of that role, **including `admin`** — and every authenticated route
 * answers 403. The cache holds the failure for its 60s TTL, so the outage
 * survives a redeploy.
 *
 * Three properties make this sharper than it first looks:
 *
 * 1. **`z.strictObject` means even a purely ADDITIVE stored field does it.** A
 *    field written to `roles/{name}` before the schema knows about it is an
 *    unrecognized key, which is a parse failure, not a tolerated extra.
 * 2. **A rename or a tightening does it too**, so "just loosen the schema" is
 *    not the fix. Every schema in this package is `z.strictObject` (40 files);
 *    loosening this one would be inconsistent AND would not remove the class.
 * 3. **It presents as a permissions misconfiguration, not as an outage.** The
 *    symptom is 403 `PERMISSION_DENIED`, which reads as "this user's roles are
 *    wrong" and sends the operator to the role editor — which is itself behind
 *    the same 403.
 *
 * **So: migrate the stored role documents FIRST, in the same sitting as the
 * deploy that changes this file.** `api-cloudrun/scripts/seed-rbac.ts` (dry-run default,
 * `--write`) is the migrator; `api-cloudrun/scripts/audit-env-definitions.ts` diffs live
 * `roles/*.permissions` against `api-cloudrun/scripts/rbacRoles.ts` per environment.
 *
 * The api side no longer conflates *absent* with *unreadable*: a parse failure
 * throws and surfaces as **503 `ROLE_CONFIG_UNREADABLE`**, which is still
 * fail-closed (it grants nothing) but trips 5xx alerting and stops reading as a
 * user-level permissions problem. `RbacRoleSchemaInvalid` (severity `critical`,
 * `infra/observability/vmalert/rules-vlogs.yml`) fires on the log line.
 */
/** Zod schema for Role. */
export const RoleSchema: z.ZodType<Role> = z.strictObject({
  // The doc id, deliberately named `name` rather than `uid` — a declared
  // carve-out from the uid convention, because security rules can only `get()`
  // by path. `RoleId` is the ONE definition of this shape (core#59); it used to
  // be spelled here, in `session.ts`, and five more times across two repos.
  name: RoleId.meta({ pii: "none", column: true, label: "Name" }),
  label: z.string().min(1).max(128).meta({ pii: "none", column: true, label: "Label" }),
  permissions: z.array(z.string()).meta({ column: true, label: "Permissions" }),
  description: z.string().max(500).optional().meta({ column: true, label: "Description" }),
  staff: z.boolean().meta({ pii: "none", column: true, label: "Staff" }),
  uid_thread: ThreadId.optional(),
  ...TimestampFields,
}).superRefine(checkRole).meta({
  title: "Role",
  collection: "roles",
  // 🔴 This collection's document id is `name`, NOT `uid` — a declared carve-out
  // from the uid convention, because `manager/firestore.rules` can only `get()`
  // by path and never query, so the doc id must BE the claim string.
  //
  // Declaring it here is what makes the write-time drift guard able to see this
  // collection at all: `assertValidForWrite` compares `doc.uid` to `ref.id`, so
  // until now a `roles` document whose `name` disagreed with its id passed
  // SILENTLY. The rename route has to assert it by hand for exactly that reason.
  idField: "name",
  displayDefaults: {
    columns: ["name", "label", "staff", "description", "permissions"],
    filters: {},
    sort: { column: "name", direction: "asc" },
  },
});

// ── Input schemas ───────────────────────────────────────────────────

/** Payload for `POST /admin/roles`. */
export interface CreateRoleInputType {
  name: string;
  label: string;
  description?: string;
  /**
   * Each entry is parsed and refused by the API (`assertKnownPermissions`), not
   * here: the enforcement stays in the API.
   */
  permissions: string[];
  /** See {@link Role.staff}. Stated at creation and never changed. */
  staff: boolean;
}

/** Input schema for `POST /admin/roles`. */
export const CreateRoleInput: z.ZodType<CreateRoleInputType> = z.object({
  name: RoleId,
  label: z.string().min(1).max(128),
  description: z.string().max(500).optional(),
  permissions: z.array(z.string()),
  staff: z.boolean(),
});

/**
 * Payload for `PUT /admin/roles/{name}` — a full replacement of `label`,
 * `permissions` and `description`. Roles carry no `version`.
 *
 * ⚠️ **`staff` is absent, not refused-by-the-service.** A role's `staff` never
 * changes — a role that should change sides is a different role — so the input
 * cannot name it, and an object input strips it.
 */
export interface UpdateRoleInputType {
  label: string;
  description?: string;
  permissions: string[];
}

/** Input schema for `PUT /admin/roles/{name}`. */
export const UpdateRoleInput: z.ZodType<UpdateRoleInputType> = z.object({
  label: z.string().min(1).max(128),
  description: z.string().max(500).optional(),
  permissions: z.array(z.string()),
});
