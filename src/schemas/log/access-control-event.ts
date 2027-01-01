/**
 * Access-control archetype — role / RBAC / permission events and the
 * preview-role self-healing lifecycle. Touches user identity by uid.
 *
 * **PII posture**: `user_id` is `pii: "none"` per the inherited baseLogFields
 * policy (opaque internal id; retention-bounded; redactable on DSAR).
 * No other PII fields at this archetype level.
 */

import { z } from "zod";
import { baseLogFields, type LogLevelType } from "./base.ts";

/** Msg literals this archetype absorbs. */
export const ACCESS_CONTROL_EVENT_MSGS = [
  "rbac_registry_drift",
  "rbac_user_missing",
  "role_create_conflict",
  "role_created",
  "role_invalid_permission",
  // Somebody holds a role that has no document, so it grants them nothing
  // (`role_name`, `uid_user`).
  "role_missing",
  "role_permission_unknown",
  "role_schema_invalid",
  "role_deleted",
  "role_renamed",
  "role_rename_pointer_sweep_disagreed",
  "role_update_not_found",
  "role_updated",
  "permission_denied",
  // The access check in `report` mode: a database call the caller did not
  // declare. Recorded and allowed; in `enforce` the same call is refused and
  // logs `permission_denied` with `reason: "undeclared_access"`.
  "access_undeclared",
  "service_oidc_observed",
  "preview_role_self_healed",
  "preview_role_started",
  "preview_role_stopped",
  "preview_role_subset_violation",
  // One per PERSON whose node roles changed, emitted after the commit by the
  // writer that changed them (`stageAccessChange`, api-cloudrun). Uids and role
  // names only. ⚠️ The subject is `uid_user`, and `user_id` is the ACTOR — so a
  // DSAR erasure must match both (`api-cloudrun/scripts/dsar-redact-logs.ts`).
  "access_changed",
  // A login linked to a contact by proof (`complete-registration`,
  // `claim-contact`), and the refusals. Uids only: never the email or phone
  // that proved it. `proof` names the kind (`email`, `phone`); `reason` the refusal.
  "contact_claimed",
  "contact_claim_refused",
] as const;

/** Discriminated msg union for Access-Control-archetype log records. */
export type AccessControlEventMsg = (typeof ACCESS_CONTROL_EVENT_MSGS)[number];

/** Structured log entry for any RBAC / role / preview-role event. */
export interface AccessControlEventLogRecord {
  level: LogLevelType;
  msg: AccessControlEventMsg;
  ts: string;
  role_name?: string;
  permission?: string;
  /** `permission_denied`: why, when it was not a missing permission (`token_policy`, `token_scope`, `undeclared_access`). */
  reason?: string;
  /**
   * `permission_denied`: the refused caller is a bot, which cannot gain a
   * permission at runtime, so this is always a bug. The alert
   * `ServerCallerPermissionRefused` reads it. Never set for a person.
   */
  server_caller_unreachable?: boolean;
  /** `permission_denied`: the refused actor's kind (`user`, `integration`, `script`). */
  actor_kind?: string;
  /** The route, job or tool whose declaration did not cover the call: `POST /orders`, `db_orders_query`. */
  caller?: string;
  /**
   * What the call named: a Firestore collection, subcollections as
   * `orders/task-leases`; an outside system's permission; or, for a `start`, the
   * job's path.
   */
  collection?: string;
  /** What that call did to it. `start` is queueing a job. */
  access?: "read" | "write" | "delete" | "start";
  /** Role rename: the name being moved away from. */
  role_name_old?: string;
  /** Role rename: the name being moved to. */
  role_name_new?: string;
  /**
   * `role_permission_unknown` — the permission string a stored role names that
   * the catalog does not. ⚠️ Distinct from `permission` above, which is the
   * permission a request was CHECKED against; these are different facts and the
   * `RbacRolePermissionUnknown` alert groups by this one.
   */
  unknown_permission?: string;
  /**
   * `access_changed`: the transaction that changed the rows, spelled as the
   * propagation record spells it so the two join. A plain string, as every log
   * arm types it, not `TransactionId`.
   */
  transaction?: string;
  /** `access_changed`, `role_missing`: the person whose access it is — the SUBJECT, not the actor. */
  uid_user?: string;
  /** `access_changed`: that person's contact. `preview_role_started`: the contact previewed. */
  uid_contact?: string;
  /** `preview_role_started`: the organizations the role is previewed at. */
  uid_organizations?: string[];
  /** `access_changed`: grants opened, each `"<role>@<uid_organization>"`. */
  added?: string[];
  /** `access_changed`: grants closed, each `"<role>@<uid_organization>"`. */
  removed?: string[];
  /** `contact_claimed`: the kind of detail that proved the contact (`email`, `phone`) — never its value. */
  proof?: string;
  request_id?: string;
  method?: string;
  path?: string;
  route?: string;
  user_id?: string;
  trace_id?: string;
  span_id?: string;
  [key: string]: unknown;
}

/** Zod schema for {@link AccessControlEventLogRecord}. */
export const AccessControlEventLogRecordSchema: z.ZodType<AccessControlEventLogRecord> = z.object({
  ...baseLogFields,
  msg: z.enum(ACCESS_CONTROL_EVENT_MSGS),
  role_name: z.string().optional(),
  unknown_permission: z.string().optional(),
  role_name_old: z.string().optional(),
  role_name_new: z.string().optional(),
  permission: z.string().optional(),
  reason: z.string().optional(),
  server_caller_unreachable: z.boolean().optional(),
  actor_kind: z.string().optional(),
  caller: z.string().optional(),
  collection: z.string().optional(),
  access: z.enum(["read", "write", "delete", "start"]).optional(),
  transaction: z.string().optional(),
  uid_user: z.string().optional().meta({ pii: "none" }),
  uid_contact: z.string().optional().meta({ pii: "none" }),
  uid_organizations: z.array(z.string()).max(50).optional().meta({ pii: "none" }),
  // Strings, not `{ role, uid_organization }` objects: no archetype arm holds an
  // array of objects, and `@` is already the access separator (`accessible_to`).
  added: z.array(z.string()).max(50).optional().meta({ pii: "none" }),
  removed: z.array(z.string()).max(50).optional().meta({ pii: "none" }),
  proof: z.enum(["email", "phone"]).optional(),
}).passthrough().meta({ title: "AccessControlEventLogRecord" });
