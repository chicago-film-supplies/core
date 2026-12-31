/**
 * User document schema — Firestore collection: users
 */
import { z } from "zod";
import { FirestoreId, RoleId } from "./_uid.ts";
import { chicagoInstant } from "./_datetime.ts";
import { type ActorKind, ActorKindEnum } from "./activity.ts";
import {
  Email,
  EmailAddressInput,
  FirestoreTimestamp,
  type FirestoreTimestampType,
  NameField,
  type NameParts,
  NamePartsFields,
  NamePartsFieldsInput,
  type NamePartsInput,
  NamePartsFieldsPartial,
  NewPassword,
  type PartialNameParts,
  TimestampFields,
} from "./common.ts";

// ── Preference sub-schemas ──────────────────────────────────────────

/** Sort configuration for a display preference (column + direction). */
export interface DisplaySort {
  column: string | null;
  direction: "asc" | "desc";
}

const DisplaySortSchema: z.ZodType<DisplaySort> = z.strictObject({
  column: z.string().nullable(),
  direction: z.enum(["asc", "desc"]),
});

/** User display preferences for a Firestore-backed collection view. */
export interface FirestoreDisplayPrefs {
  columns: string[];
  filters: Record<string, (string | boolean)[]>;
  sort: DisplaySort;
}

export const FirestoreDisplayPrefsSchema: z.ZodType<FirestoreDisplayPrefs> = z.strictObject({
  columns: z.array(z.string()),
  filters: z.record(z.string(), z.array(z.union([z.string(), z.boolean()]))),
  sort: DisplaySortSchema,
});

/**
 * User display preferences for a Typesense-backed collection view.
 *
 * `group` and `facet` were removed here alongside
 * {@linkcode TypesenseDisplayDefaults} — both were written on every save and
 * read by nothing. This object is **strict**, so a blob still carrying them
 * fails to parse; the write path does not validate (`updateUser` merges and
 * `transaction.set`s), so nothing breaks at runtime, but
 * `api-cloudrun/scripts/audit-schema-validation.ts --only=users` will report it. Both
 * environments held `{}` when this landed, so there was nothing to migrate.
 */
export interface TypesenseDisplayPrefs {
  columns: string[];
  filters: Record<string, (string | boolean)[]>;
  sort: DisplaySort;
}

export const TypesenseDisplayPrefsSchema: z.ZodType<TypesenseDisplayPrefs> = z.strictObject({
  columns: z.array(z.string()),
  filters: z.record(z.string(), z.array(z.union([z.string(), z.boolean()]))),
  sort: DisplaySortSchema,
});

// ── Role history ────────────────────────────────────────────────────

/**
 * One spell of one role held by one person, globally or at one organization
 * node. `end` is `null` while the spell is open.
 *
 * Precedent: `UnitSerialHistoryEntry` + `checkUnit` (`schemas/unit.ts`) — a
 * `*_history` of `start`/nullable-`end` spells beside a current-value mirror
 * proven by a document refine. Named `start`/`end` after `ChargeWindow`.
 */
export interface RoleWindowType {
  role: string;
  /** The node the role was held at, or `null` when it was held globally (`users.roles`). */
  uid_organization: string | null;
  start: string;
  end: string | null;
}

/** Zod schema for {@link RoleWindowType}. */
export const RoleWindow: z.ZodType<RoleWindowType> = z.strictObject({
  role: RoleId.meta({ pii: "none" }),
  uid_organization: FirestoreId.nullable().meta({ pii: "none" }),
  start: chicagoInstant(),
  end: chicagoInstant().nullable(),
});

/**
 * One role a person holds at organization nodes, and the nodes — the copy of
 * `organizations.contacts[].roles` the Firestore rules read. One entry per
 * role: the rules unroll this list, reading each entry's role document once.
 */
export interface OrganizationRoleEntryType {
  role: string;
  uid_organizations: string[];
}

/** Zod schema for {@link OrganizationRoleEntryType}. */
export const OrganizationRoleEntry: z.ZodType<OrganizationRoleEntryType> = z.strictObject({
  role: RoleId.meta({ pii: "none" }),
  uid_organizations: z.array(FirestoreId).min(1).meta({ pii: "none" }),
});

/**
 * The most distinct roles one person may hold at organization nodes.
 *
 * The Firestore rules read one role document per entry, and a request has 10
 * lookups in all: the user document, every global role and every node role.
 * Five node roles leave four for global roles.
 */
export const MAX_ORGANIZATION_ROLES = 5;

type RoleHistoryFields = Pick<User, "roles" | "role_history" | "organization_roles" | "query_by_roles">;

const windowKey = (w: RoleWindowType): string => `${w.role}\u0000${w.uid_organization ?? ""}`;

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((v) => right.has(v));
}

/**
 * The invariants tying a user's role history to its current mirrors. Pure, so
 * the role-history helper's sweep (`utils/role-history.ts`) asserts against the
 * same function the schema runs.
 *
 * 1. Per `(role, uid_organization)`: windows in `start` order, `end > start`
 *    where set, no overlap, at most one open and it is the last. Gaps are
 *    allowed. Compared with `Date.parse`, never as strings.
 * 2. The open GLOBAL windows' roles equal `roles` (absent reads as `[]`).
 * 3. The open NODE windows equal `organization_roles`, as `(role, node)` pairs;
 *    no role repeats across entries and no node repeats within one.
 * 4. `query_by_roles` is exactly the set of roles anywhere in the history — the
 *    mirror the role rename and the delete guard find holders by.
 */
export function roleHistoryIssues(user: RoleHistoryFields): { path: (string | number)[]; message: string }[] {
  const issues: { path: (string | number)[]; message: string }[] = [];
  const history = user.role_history;
  const byKey = new Map<string, number[]>();
  history.forEach((w, i) => {
    if (w.end !== null && Date.parse(w.end) <= Date.parse(w.start)) {
      issues.push({ path: ["role_history", i, "end"], message: "a role window ends after it starts" });
    }
    byKey.set(windowKey(w), [...(byKey.get(windowKey(w)) ?? []), i]);
  });
  for (const idx of byKey.values()) {
    for (let k = 1; k < idx.length; k++) {
      const prev = history[idx[k - 1]];
      const cur = history[idx[k]];
      if (Date.parse(cur.start) < Date.parse(prev.start)) {
        issues.push({
          path: ["role_history", idx[k], "start"],
          message: `"${cur.role}" windows are in start order`,
        });
      } else if (prev.end === null) {
        issues.push({
          path: ["role_history", idx[k - 1], "end"],
          message: `only the last "${prev.role}" window may be open`,
        });
      } else if (Date.parse(cur.start) < Date.parse(prev.end)) {
        issues.push({
          path: ["role_history", idx[k], "start"],
          message: `"${cur.role}" windows never overlap: each starts at or after the one before ends`,
        });
      }
    }
  }

  const open = history.filter((w) => w.end === null);
  const openGlobal = open.filter((w) => w.uid_organization === null).map((w) => w.role);
  const roles = user.roles ?? [];
  if (new Set(roles).size !== roles.length || !sameSet(roles, openGlobal)) {
    issues.push({
      path: ["roles"],
      message: `roles must be exactly the open global windows (${[...new Set(openGlobal)].sort().join(", ") || "none"})`,
    });
  }

  const pair = (role: string, node: string) => `${role}\u0000${node}`;
  const openNode = open.filter((w) => w.uid_organization !== null).map((w) => pair(w.role, w.uid_organization!));
  const copied: string[] = [];
  const seenRoles = new Set<string>();
  user.organization_roles.forEach((entry, i) => {
    if (seenRoles.has(entry.role)) {
      issues.push({ path: ["organization_roles", i, "role"], message: `"${entry.role}" appears in one entry only` });
    }
    seenRoles.add(entry.role);
    if (new Set(entry.uid_organizations).size !== entry.uid_organizations.length) {
      issues.push({ path: ["organization_roles", i, "uid_organizations"], message: "a node appears once per role" });
    }
    for (const node of entry.uid_organizations) copied.push(pair(entry.role, node));
  });
  if (!sameSet(copied, openNode)) {
    issues.push({ path: ["organization_roles"], message: "organization_roles must be exactly the open node windows" });
  }

  const held = history.map((w) => w.role);
  if (new Set(user.query_by_roles).size !== user.query_by_roles.length || !sameSet(user.query_by_roles, held)) {
    issues.push({ path: ["query_by_roles"], message: "query_by_roles must be exactly the roles in role_history" });
  }
  return issues;
}

/**
 * What a bot may not have. A bot is a `users` document so that every actor's uid
 * resolves to one, but it is nobody's customer login: it holds no role at an
 * organization node and is linked to no contact, either of which would give it a
 * customer's access.
 */
export function botUserIssues(
  user: Pick<User, "kind" | "organization_roles" | "uid_contact">,
): { path: (string | number)[]; message: string }[] {
  if (user.kind === "user") return [];
  const issues: { path: (string | number)[]; message: string }[] = [];
  if (user.organization_roles.length > 0) {
    issues.push({ path: ["organization_roles"], message: "a bot holds no role at an organization" });
  }
  if (user.uid_contact) {
    issues.push({ path: ["uid_contact"], message: "a bot is not linked to a contact" });
  }
  return issues;
}

/** Refine adapter for {@link roleHistoryIssues} and {@link botUserIssues}. */
function checkUser(user: User, ctx: z.RefinementCtx): void {
  for (const issue of [...roleHistoryIssues(user), ...botUserIssues(user)]) {
    ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
  }
}

/**
 * Full user document schema (Firestore document shape).
 */
export interface User extends NameParts {
  uid: string;
  email: string;
  name: string;
  email_verified: boolean;
  /**
   * A person, or a bot: a named integration or the actor scripts run as.
   * The server sets it, and no input schema names it.
   */
  kind: ActorKind;
  /**
   * The person's GitHub account, which is how a commit or comment made there is
   * credited to them. Absent when they have none on record.
   */
  github_login?: string;
  /**
   * Who a passkey says it belongs to: random bytes, base64url, made with the
   * person's first passkey and never changed. It is not the uid, because every
   * passkey shows it to whoever holds the device. Server-set, in no input.
   */
  webauthn_user_id?: string;
  /**
   * True for a login several people use. It gets no passkey, because a passkey is
   * one person's. Server-set, in no input.
   */
  shared?: boolean;
  uid_contact?: string | null;
  /** The CURRENT global roles — a mirror of the open global windows in {@link role_history}. */
  roles?: string[];
  /**
   * Every spell of every role this person has held, globally or at a node —
   * append-only, written only by the API through `computeRoleChange`
   * (`utils/role-history.ts`). It answers "was this person staff on this date".
   */
  role_history: RoleWindowType[];
  /** The CURRENT node roles — a mirror of the open node windows, read by the Firestore rules. */
  organization_roles: OrganizationRoleEntryType[];
  /**
   * Every role anywhere in {@link role_history}, past or open — the flat mirror
   * the role rename and the delete guard query with `array-contains`, which
   * cannot reach a field inside an array of objects.
   */
  query_by_roles: string[];
  token_version?: number;
  version: number;
  prefs_firestore: Record<string, FirestoreDisplayPrefs>;
  prefs_typesense: Record<string, TypesenseDisplayPrefs>;
  deleted_at?: FirestoreTimestampType | null;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/** GitHub's own rule for a username: up to 39 letters, digits and hyphens, not starting with a hyphen. */
const GITHUB_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

/** Zod schema for a full user Firestore document. */
export const UserSchema: z.ZodType<User> = z.strictObject({
  uid: FirestoreId,
  email: Email.meta({ column: true, label: "Email" }),
  ...NamePartsFields,
  name: NameField.meta({ column: true, label: "Name" }),
  // Required (no `.default(false)`): the Typesense config declares it so, and a
  // `.default()` never materializes on a write — see the note in `product.ts`.
  email_verified: z.boolean(),
  kind: ActorKindEnum.meta({ pii: "none", column: true, label: "Kind" }),
  github_login: z.string().regex(GITHUB_LOGIN, "Must be a GitHub username").optional().meta({ pii: "mask" }),
  // At most 64 bytes (WebAuthn), at least 16.
  webauthn_user_id: z.string().regex(/^[A-Za-z0-9_-]+$/, "Must be base64url").min(22).max(86).optional()
    .meta({ pii: "redact" }),
  shared: z.boolean().optional(),
  uid_contact: FirestoreId.nullable().optional(),
  // Role IDS, not free strings — retyped in core#59 so a schema-identity walk
  // can find every carrier of a role name. That walk is what lets the rename
  // cascade derive its site map instead of hand-listing queries.
  roles: z.array(RoleId).optional().meta({ column: true, label: "Roles" }),
  role_history: z.array(RoleWindow),
  organization_roles: z.array(OrganizationRoleEntry).max(MAX_ORGANIZATION_ROLES),
  query_by_roles: z.array(RoleId).meta({ pii: "none" }),
  token_version: z.int().min(0).optional(),
  version: z.int().min(0).default(0),
  prefs_firestore: z.record(z.string(), FirestoreDisplayPrefsSchema),
  prefs_typesense: z.record(z.string(), TypesenseDisplayPrefsSchema),
  deleted_at: FirestoreTimestamp.nullable().optional(),
  ...TimestampFields,
}).superRefine(checkUser).meta({
  title: "User",
  collection: "users",
  displayDefaults: {
    columns: ["email", "name", "roles"],
    filters: {},
    sort: { column: "name", direction: "asc" },
  },
});

// ── Input schemas ───────────────────────────────────────────────────

/** Payload for creating a user — used internally by the accept-invite flow. */
export interface CreateUserInputType extends NamePartsInput {
  email: string;
  password: string;
  roles?: string[];
  uid_contact?: string | null;
}

/** Input schema for creating a user (internal — not exposed as a public route). */
export const CreateUserInput: z.ZodType<CreateUserInputType> = z.object({
  email: EmailAddressInput,
  ...NamePartsFieldsInput,
  password: NewPassword,
  roles: z.array(z.string()).optional(),
  uid_contact: FirestoreId.nullable().optional(),
});

/** Payload for PUT /users/:uid — full-doc replace; server-managed fields excluded. */
export interface UpdateUserInputType extends PartialNameParts {
  email?: string;
  uid_contact?: string | null;
  version: number;
  prefs_firestore?: Record<string, FirestoreDisplayPrefs>;
  prefs_typesense?: Record<string, TypesenseDisplayPrefs>;
}

/** Input schema for updating a user. */
export const UpdateUserInput: z.ZodType<UpdateUserInputType> = z.object({
  email: EmailAddressInput.optional(),
  ...NamePartsFieldsPartial,
  uid_contact: FirestoreId.nullable().optional(),
  version: z.int().min(0),
  prefs_firestore: z.record(z.string(), FirestoreDisplayPrefsSchema).optional(),
  prefs_typesense: z.record(z.string(), TypesenseDisplayPrefsSchema).optional(),
});
