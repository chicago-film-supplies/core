/**
 * Who may read a feed entry.
 *
 * ```ts
 * import { entryAccessibleTo } from "@cfs/core/utils/feed";
 * ```
 *
 * Worked out when an entry is INDEXED, never stored on it: an access decision
 * frozen into a record outlives the access it describes. The model and the
 * encoding are `./access.ts`'s; this module only says which values an entry
 * carries.
 *
 * Plan: `api-cloudrun/.claude/plans/one-activity-feed.md`, *Who may see an entry*.
 *
 * @module
 */
import {
  FEED_READ_PERMISSION_BY_COLLECTION,
  type FeedEntry,
  type FeedPartType,
  feedSubjectOf,
  isOrganizationPermission,
  type OrganizationPermission,
  type Permission,
} from "../schemas/mod.ts";
import { type AccessibleTo, EMPTY_ACCESS } from "./access.ts";

/**
 * One place a grant is recorded in an entry's `parts`: a change at a matching
 * path on a part of that collection.
 */
export interface GrantChangeMatcher {
  collection: "organizations" | "users";
  path: RegExp;
}

/**
 * The change paths that record a GRANT moving — closed, and the only test of
 * whether an entry is an access change.
 *
 * - `organizations` · `contacts.<i>.roles` — a row's roles at that node; the
 *   part's `uid` IS the node whose grants moved.
 * - `users` · `organization_roles` — a login's copy of its node roles.
 * - `users` · `roles` — a login's global roles.
 *
 * 🔴 **The writers spell these paths by hand** (api-cloudrun's
 * `lib/feedEntry.ts`, its delete-user and role-assignment routes), so a writer
 * that spells one differently records an access change that grants
 * `roleGrants.read` to nobody. api-cloudrun pins its writers against this list.
 *
 * Decided from `parts`, never from `action`: an organization or contact action
 * is an access change only when it moved a grant.
 */
export const GRANT_CHANGE_MATCHERS: readonly GrantChangeMatcher[] = [
  { collection: "organizations", path: /^contacts\.\d+\.roles$/ },
  { collection: "users", path: /^organization_roles$/ },
  { collection: "users", path: /^roles$/ },
];

/** The parts of an entry that record a grant moving. */
function grantChangingParts(parts: readonly FeedPartType[]): FeedPartType[] {
  return parts.filter((part) =>
    part.changes.some((change) =>
      GRANT_CHANGE_MATCHERS.some((m) => m.collection === part.collection && m.path.test(change.path))
    )
  );
}

/**
 * The readers of one entry:
 *
 * - the MAIN record's read permission, held globally (`organizations.read@*`);
 * - the same permission held AT each organization node the entry is about —
 *   that node itself, never its ancestors — when the permission is one that
 *   can be held at a node at all;
 * - each contact the entry is about, as themselves (Own);
 * - for an ACCESS CHANGE (a part matching {@link GRANT_CHANGE_MATCHERS}):
 *   `roleGrants.read` held globally, and held at each node whose grants moved —
 *   the `uid` of each `organizations` part with a matching change.
 *
 * The moved nodes come from `parts`, not `about`: `about` is the entry's index
 * (what it is about, a merge's two sides included), and a grant moving is a
 * fact about what was written. So a writer records a moved node by writing
 * that node's `organizations` part.
 *
 * 🔴 **An entry whose changes are not recorded, or could not be, is for global
 * holders of the main record's permission alone**, whatever `about` holds. The
 * job adds who may read an entry when it records what changed, so until then
 * `about` is not the answer. An entry about none of its action's records reaches
 * nobody.
 *
 * The permission is part of every value, so staff holding only `orders.read`
 * do not match an entry about an invoice. An entry whose permission cannot be
 * held at a node reaches node holders only through Own and, for an access
 * change, `roleGrants.read`.
 */
export function entryAccessibleTo(
  entry: Pick<FeedEntry, "action" | "about" | "parts" | "recording">,
): AccessibleTo {
  const subject = feedSubjectOf(entry);
  if (subject === null) return EMPTY_ACCESS;
  const permission = FEED_READ_PERMISSION_BY_COLLECTION[subject];
  if (entry.recording.status !== "recorded") return { global: [permission], nodes: {}, contacts: [] };
  const nodes = [...new Set(entry.about.filter((a) => a.collection === "organizations").map((a) => a.uid))];
  const contacts = [...new Set(entry.about.filter((a) => a.collection === "contacts").map((a) => a.uid))];
  const scoped: Partial<Record<OrganizationPermission, readonly string[]>> =
    isOrganizationPermission(permission) && nodes.length > 0 ? { [permission]: nodes } : {};

  const granted = grantChangingParts(entry.parts);
  if (granted.length === 0) return { global: [permission], nodes: scoped, contacts };

  const moved = [...new Set(granted.filter((p) => p.collection === "organizations").map((p) => p.uid))];
  return {
    global: [...new Set<Permission>([permission, "roleGrants.read"])],
    nodes: moved.length > 0 ? { ...scoped, "roleGrants.read": moved } : scoped,
    contacts,
  };
}
