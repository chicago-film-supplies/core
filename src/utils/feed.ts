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
  FEED_ACTIONS,
  FEED_READ_PERMISSION_BY_COLLECTION,
  type FeedEntry,
  isOrganizationPermission,
  type OrganizationPermission,
} from "../schemas/mod.ts";
import type { AccessibleTo } from "./access.ts";

/**
 * The readers of one entry:
 *
 * - the MAIN record's read permission, held globally (`organizations.read@*`);
 * - the same permission held AT each organization node the entry is about —
 *   that node itself, never its ancestors — when the permission is one that
 *   can be held at a node at all;
 * - each contact the entry is about, as themselves (Own).
 *
 * The permission is part of every value, so staff holding only `orders.read`
 * do not match an entry about an invoice. An entry whose permission cannot be
 * held at a node reaches node holders only through Own.
 */
export function entryAccessibleTo(entry: Pick<FeedEntry, "action" | "about">): AccessibleTo {
  const permission = FEED_READ_PERMISSION_BY_COLLECTION[FEED_ACTIONS[entry.action].subject];
  const nodes = [...new Set(entry.about.filter((a) => a.collection === "organizations").map((a) => a.uid))];
  const contacts = [...new Set(entry.about.filter((a) => a.collection === "contacts").map((a) => a.uid))];
  const scoped: Partial<Record<OrganizationPermission, readonly string[]>> =
    isOrganizationPermission(permission) && nodes.length > 0 ? { [permission]: nodes } : {};
  return { global: [permission], nodes: scoped, contacts };
}
