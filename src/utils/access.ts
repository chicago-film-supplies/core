/**
 * Row-scoped access: who may read ONE document, and what ONE reader holds.
 *
 * Two structured sides, the same shape:
 *
 * - {@link AccessibleTo} — the DOCUMENT side: which permissions read it, held
 *   globally or at which nodes, and which contacts read it as themselves (Own).
 * - {@link ReaderScope} — the CALLER side: the permissions they hold globally,
 *   the ones they hold at each node, and the contact they are.
 *
 * Code works on the structures; strings exist only at the Typesense boundary,
 * and only {@link encodeAccessibleTo} and {@link encodeReaderScope} make them —
 * so the stored `accessible_to` value and the filter that matches it cannot be
 * spelled differently. {@link canAccess} is the in-memory twin, for a read by id
 * and for tests: for every pair, `canAccess(a, s)` is true exactly when the two
 * encodings share a value (`tests/access.test.ts` sweeps that).
 *
 * Values, one separator (`PERMISSION_SCOPE_SEPARATOR`, shared with the role
 * suffix `orders.read@organization`):
 *
 * | value | means |
 * |---|---|
 * | `orders.read@*` | anyone holding `orders.read` globally |
 * | `orders.read@<node uid>` | anyone holding `orders.read@organization` at that node |
 * | `contact@<contact uid>` | that person, as themselves |
 *
 * 🔴 **The document's OWN node only, never its ancestors.** A grant is written
 * onto each chosen node, so a role at the company that was not ticked for a
 * project must not reach that project through the company.
 *
 * 🔴 **Empty means hidden.** An `AccessibleTo` with nothing in it encodes to
 * `[]`, which matches no one; an indexer that cannot work access out writes
 * that rather than omit the field (fail closed). An empty {@link ReaderScope}
 * encodes to `[]` too, and a caller must then return nothing rather than send
 * Typesense an empty `:=[]` filter.
 *
 * Plan: `api-cloudrun/.claude/plans/customer-access-scoping.md`, *Row-scoped search*.
 *
 * @module
 */

import {
  isOrganizationPermission,
  type OrganizationPermission,
  type Permission,
  PERMISSION_SCOPE_SEPARATOR,
} from "../schemas/mod.ts";

/** The node part of a value meaning "held globally". */
export const ANY_NODE = "*";

/** The prefix of a value naming one person: `contact@<uid>`. Not a permission, so it never collides with one. */
export const CONTACT_ACCESS = "contact";

/** The DOCUMENT side: who may read this one document. */
export interface AccessibleTo {
  /** Permissions whose GLOBAL holder may read it (`orders.read` → `orders.read@*`). */
  global: readonly Permission[];
  /**
   * Permissions whose holder AT a node may read it, and the nodes — in practice
   * exactly the document's own node.
   */
  nodes: Partial<Record<OrganizationPermission, readonly string[]>>;
  /** Contacts who may read it as themselves (Own). */
  contacts: readonly string[];
}

/** The CALLER side: what one reader holds. */
export interface ReaderScope {
  /** Bare permissions the reader holds (from `users.roles`). */
  global: readonly Permission[];
  /** `@organization` permissions the reader holds, and the nodes they hold each at. */
  nodes: Partial<Record<OrganizationPermission, readonly string[]>>;
  /** The contact the reader's login is linked to, or `null`. */
  contact: string | null;
}

/** Nothing: matches no document, reads nothing. */
export const EMPTY_ACCESS: AccessibleTo = { global: [], nodes: {}, contacts: [] };

function part(kind: string, uid: string): string {
  if (uid.length === 0 || uid.includes(PERMISSION_SCOPE_SEPARATOR) || uid.includes("`") || uid.includes(",")) {
    throw new Error(
      `access value for ${kind}: ${JSON.stringify(uid)} is not a uid — it is empty or carries a separator, ` +
        "and would encode to a value another reader could match",
    );
  }
  return `${kind}${PERMISSION_SCOPE_SEPARATOR}${uid}`;
}

function nodeEntries(
  nodes: Partial<Record<OrganizationPermission, readonly string[]>>,
): [OrganizationPermission, readonly string[]][] {
  const entries: [OrganizationPermission, readonly string[]][] = [];
  for (const [permission, uids] of Object.entries(nodes)) {
    if (!isOrganizationPermission(permission)) {
      throw new Error(`access: "${permission}" cannot be held at a node (not in ORGANIZATION_PERMISSIONS)`);
    }
    if (uids) entries.push([permission, uids]);
  }
  return entries;
}

function encode(global: readonly Permission[], nodes: AccessibleTo["nodes"], contacts: readonly string[]): string[] {
  const values = new Set<string>();
  for (const permission of global) values.add(`${permission}${PERMISSION_SCOPE_SEPARATOR}${ANY_NODE}`);
  for (const [permission, uids] of nodeEntries(nodes)) {
    for (const uid of uids) values.add(part(permission, uid));
  }
  for (const uid of contacts) values.add(part(CONTACT_ACCESS, uid));
  return [...values].sort();
}

/** The document's `accessible_to` values, sorted and de-duplicated. `[]` when nobody may read it. */
export function encodeAccessibleTo(access: AccessibleTo): string[] {
  return encode(access.global, access.nodes, access.contacts);
}

/**
 * The values a reader's filter matches against `accessible_to`. `[]` means the
 * reader can see nothing: return no results, never an empty filter.
 */
export function encodeReaderScope(scope: ReaderScope): string[] {
  return encode(scope.global, scope.nodes, scope.contact === null ? [] : [scope.contact]);
}

/** May this reader read this document? The in-memory twin of matching the two encodings. */
export function canAccess(access: AccessibleTo, scope: ReaderScope): boolean {
  if (access.global.some((permission) => scope.global.includes(permission))) return true;
  for (const [permission, uids] of nodeEntries(access.nodes)) {
    const held = scope.nodes[permission];
    if (held && uids.some((uid) => held.includes(uid))) return true;
  }
  return scope.contact !== null && access.contacts.includes(scope.contact);
}
