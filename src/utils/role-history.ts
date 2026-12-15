/**
 * The ONE author of a user's role-history arithmetic: given what is stored and
 * what the roles should be NOW, the next `role_history`, `roles`,
 * `organization_roles` and `query_by_roles`.
 *
 * ```ts
 * import { computeRoleChange } from "@cfs/core/utils/role-history";
 * ```
 *
 * Every API writer of a user's roles calls it — creation, role assignment, the
 * role rename, deletion, the seed and the backfill — so `UserSchema`'s refine
 * (`roleHistoryIssues`, `schemas/user.ts`) proves one function's output rather
 * than six hand-written ones. `tests/role-history.test.ts` sweeps it against
 * that refine.
 *
 * Plan: `api-cloudrun/.claude/plans/customer-access-scoping.md`, S9.
 *
 * @module
 */
import type { OrganizationRoleEntryType, RoleWindowType, User } from "../schemas/mod.ts";
import { toChicagoInstant } from "./dates.ts";

/** The four role fields of a user, as one writer sets them together. */
export type UserRoleFields = Pick<User, "role_history" | "organization_roles" | "query_by_roles"> & {
  roles: string[];
};

/** What a person's roles should be after the change: the full next state, not a delta. */
export interface NextRoles {
  /** Global roles (`users.roles`). */
  roles: readonly string[];
  /** Node roles, one entry per role. An entry with no nodes is dropped. */
  organization_roles: readonly { role: string; uid_organizations: readonly string[] }[];
}

const key = (role: string, node: string | null): string => `${role}\u0000${node ?? ""}`;

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

/** Every role anywhere in a history, sorted: the `query_by_roles` mirror. */
export function rolesInHistory(history: readonly RoleWindowType[]): string[] {
  return unique(history.map((w) => w.role)).sort();
}

/**
 * Apply the next roles to a stored history at `now`.
 *
 * - A spell held before and still held is left alone.
 * - A spell no longer held is closed at `now` — or, if it opened at or after
 *   `now`, DROPPED, since a window may not end where it starts.
 * - A spell newly held opens at `now`.
 *
 * `history` absent means a user with no history yet (creation).
 */
export function computeRoleChange(
  history: readonly RoleWindowType[] | undefined,
  next: NextRoles,
  now: string,
): UserRoleFields {
  const at = toChicagoInstant(now);
  const roles = unique(next.roles);
  const organization_roles: OrganizationRoleEntryType[] = [];
  const seen = new Map<string, OrganizationRoleEntryType>();
  for (const entry of next.organization_roles) {
    const nodes = unique(entry.uid_organizations);
    if (nodes.length === 0) continue;
    const existing = seen.get(entry.role);
    if (existing) {
      existing.uid_organizations = unique([...existing.uid_organizations, ...nodes]);
      continue;
    }
    const fresh = { role: entry.role, uid_organizations: nodes };
    seen.set(entry.role, fresh);
    organization_roles.push(fresh);
  }

  const wanted = new Set<string>([
    ...roles.map((r) => key(r, null)),
    ...organization_roles.flatMap((e) => e.uid_organizations.map((n) => key(e.role, n))),
  ]);

  const out: RoleWindowType[] = [];
  const open = new Set<string>();
  for (const w of history ?? []) {
    if (w.end !== null) {
      out.push({ ...w });
      continue;
    }
    const k = key(w.role, w.uid_organization);
    if (wanted.has(k)) {
      out.push({ ...w });
      open.add(k);
    } else if (Date.parse(w.start) < Date.parse(at)) {
      out.push({ ...w, end: at });
    }
    // else: opened at or after `now` and already gone — a zero-length spell, dropped.
  }
  for (const r of roles) {
    if (!open.has(key(r, null))) out.push({ role: r, uid_organization: null, start: at, end: null });
  }
  for (const e of organization_roles) {
    for (const n of e.uid_organizations) {
      if (!open.has(key(e.role, n))) out.push({ role: e.role, uid_organization: n, start: at, end: null });
    }
  }

  return { roles, role_history: out, organization_roles, query_by_roles: rolesInHistory(out) };
}

/**
 * Rename a role everywhere in a user's role fields — the history included, so
 * one role keeps one name across its whole history.
 */
export function renameRoleInHistory(fields: UserRoleFields, from: string, to: string): UserRoleFields {
  const swap = (r: string) => (r === from ? to : r);
  const role_history = fields.role_history.map((w) => ({ ...w, role: swap(w.role) }));
  return {
    roles: unique(fields.roles.map(swap)),
    role_history,
    organization_roles: fields.organization_roles.map((e) => ({ ...e, role: swap(e.role) })),
    query_by_roles: rolesInHistory(role_history),
  };
}
