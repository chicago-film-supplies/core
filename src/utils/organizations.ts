/**
 * Organization helpers.
 *
 * @module
 */

import {
  type AddressType,
  type FirestoreTimestampType,
  type DocumentOrganizationSnapshotType,
  deriveName,
  foldName,
  type JurisdictionType,
  type NamePartsInput,
  ORG_LEVELS,
  orgPathLevelIssue,
  type OrgLevel,
  type OrgPathNodeType,
  type Organization,
  type OrganizationContactType,
  type OrganizationMark,
  SIDE_COLLECTIONS,
  SIDE_CONTRACTS,
  type SidedCollection,
  SIDES,
} from "../schemas/mod.ts";

/**
 * The default separator between composed name segments.
 *
 * ⚠️ **This is the ONLY place a delimiter exists, and it is never stored.** The
 * v1 corpus proves a parse is hopeless — four conventions in live use, unstable
 * segment ORDER, a double space before one slash (`Leading Edge Media  / Queen`),
 * commas inside segments (`Twentieth Television: Insight, UKOP`), and production
 * titles that will contain colons. **Nothing anywhere splits a string to recover
 * the hierarchy**; `path` is the structure and this is a rendering choice.
 */
export const ORG_NAME_DELIMITER = " / ";

/**
 * Marks a segment this function dropped or shortened to fit a length budget.
 *
 * ⚠️ **Present deliberately, at a cost of one character.** A silent drop makes a
 * genuine two-level `Netflix / Locations` and an elided
 * `Netflix / <project> / Locations` indistinguishable — and the composed name's
 * whole job at the Xero boundary is to let an operator identify WHICH
 * department's receivable they are looking at.
 */
const ELISION = "…";

/**
 * The level of a node: its own `path` entry's, the last one.
 *
 * ⚠️ **Never read a level from `path.length`.** A department may hang directly under an
 * organization, at the position a project also has.
 *
 * ⚠️ **THROWS when the last entry states no level, rather than returning `null`.** Every
 * parsed document has one, so a caller holding RAW Firestore data (an audit, a Typesense
 * translate) asks about `path` itself before asking this.
 */
export function orgLevel(node: Pick<Organization, "path">): OrgLevel {
  const level = node.path?.at(-1)?.level;
  if (level === undefined) {
    throw new Error(
      `an organization path states a level on every entry (${ORG_LEVELS.join(", ")}), and this one has ` +
        `${node.path?.length ? "none on its last" : "no entries"} — it did not come through OrganizationSchema. ` +
        `Check \`path\` before asking for a level.`,
    );
  }
  return level;
}

/** Is this node a ROOT — the top of its tree? */
export function isOrgRoot(node: Pick<Organization, "path">): boolean {
  return orgLevel(node) === "organization";
}

/**
 * Is this node a DEPARTMENT — the level that states neither a billing address nor a
 * tax axis and therefore inherits both? It hangs under a project, or directly under an
 * organization.
 */
export function isOrgDepartment(node: Pick<Organization, "path">): boolean {
  return orgLevel(node) === "department";
}

/** The root of this node's tree — `path[0].uid`. */
export function orgRootUid(node: Pick<Organization, "path">): string {
  return node.path[0].uid;
}

/**
 * This node's parent — `path.at(-2).uid`, or `null` when this node IS a root.
 * A department's parent is a project or an organization: ask {@link orgSlots} which.
 */
export function orgParentUid(node: Pick<Organization, "path">): string | null {
  const path = node.path;
  return path.length < 2 ? null : path[path.length - 2].uid;
}

/** This node's OWN name — one segment, not the composed label. */
export function orgOwnName(node: Pick<Organization, "path">): string {
  const path = node.path;
  return path[path.length - 1].name;
}

/** What {@link orgSlots} answers: the entry at each level, or `null`. */
export interface OrgSlots {
  organization: OrgPathNodeType | null;
  project: OrgPathNodeType | null;
  department: OrgPathNodeType | null;
}

/**
 * A path as the three slots an organization picker shows, each filled by the level its
 * entry states: a department directly under a customer leaves the project slot `null`.
 * An empty path (a draft) answers three `null`s.
 */
export function orgSlots(path: readonly OrgPathNodeType[]): OrgSlots {
  const at = (level: OrgLevel): OrgPathNodeType | null => path.find((entry) => entry.level === level) ?? null;
  return { organization: at("organization"), project: at("project"), department: at("department") };
}

/** What a walk over a list of tree rows reads from each one. */
export type OrgTreeRow = Pick<Organization, "uid" | "path" | "merged_to">;

/**
 * The direct children of `uid` among `rows`, in the order given.
 *
 * `live: true` leaves out tombstones ({@link isOrgTombstone}), which stay under
 * their old parent. It is required because both answers are in use: a list shows a
 * merged-away department, while a name check or a merge must not count it. ⚠️ A row
 * read without `merged_to` always passes as live.
 */
export function orgChildren<T extends OrgTreeRow>(
  rows: readonly T[],
  uid: string,
  { live }: { live: boolean },
): T[] {
  return rows.filter((row) => row.uid !== uid && orgParentUid(row) === uid && !(live && isOrgTombstone(row)));
}

/**
 * Every node below `uid` among `rows`, at any depth and never `uid` itself, in the
 * order given. `live` as in {@link orgChildren}: it judges each row alone, so a live
 * node under a tombstone is still returned.
 */
export function orgDescendants<T extends OrgTreeRow>(
  rows: readonly T[],
  uid: string,
  { live }: { live: boolean },
): T[] {
  return rows.filter((row) =>
    row.uid !== uid && row.path.some((entry) => entry.uid === uid) && !(live && isOrgTombstone(row))
  );
}

/**
 * The levels a node AT `level` may hang under: every level above it, and none for an
 * organization. So a department may hang under a customer.
 *
 * ⚠️ **Pass the level the node will HAVE, not the one it has now**: a customer moved
 * under another becomes a project. And this answers for the node alone. Whether what
 * hangs below it still fits is {@link rehangOrgPath}'s refusal, per descendant.
 */
export function orgParentLevels(level: OrgLevel): readonly OrgLevel[] {
  return ORG_LEVELS.slice(0, ORG_LEVELS.indexOf(level));
}

/**
 * Does this node INHERIT its billing address and both tax axes, rather than state
 * them? A department does, under a project or directly under a customer: the nodes on
 * which `OrganizationSchema` refuses a stated value (invariants 11 and 12).
 *
 * A DRAFT has no `path` yet, so naming a department type also answers `true`: only a
 * department may carry one (invariant 8). No node answers `false`.
 */
export function inheritsFromParent(
  node: Partial<Pick<Organization, "path" | "uid_department_type">> | null | undefined,
): boolean {
  if (!node) return false;
  if (node.uid_department_type != null) return true;
  const { path } = node;
  return path !== undefined && path.length > 0 && isOrgDepartment({ path });
}

/**
 * The uids a roll-up over `nodes` reads, sorted and unique.
 *
 * With `throughMerges`, every LIVE node also brings its `merged_from`, because money a
 * merge could not move still names the merged-away organization. 🔴 **Only a reader
 * that sums or lists money asks for that**: never one that scopes a write, a cascade or
 * a Xero allocation. A tombstone widens nothing, since the list it kept is history.
 */
export function orgScopeUids(
  nodes: readonly Pick<Organization, "uid" | "merged_from" | "merged_to">[],
  { throughMerges }: { throughMerges: boolean },
): string[] {
  const uids = new Set(nodes.map((node) => node.uid));
  if (throughMerges) {
    for (const node of nodes) {
      if (isOrgTombstone(node)) continue;
      for (const merged of node.merged_from ?? []) uids.add(merged);
    }
  }
  return [...uids].sort();
}

/**
 * A contact's row on an organization (`organizations.contacts[]`).
 *
 * The name is derived from the parts, and a blank part is stored as `null`: the row
 * requires the key and refuses `""`. `roles` has no default, because a rebuilt row that
 * left them out would end that person's access.
 */
export function organizationContactRow(
  contact: NamePartsInput & { uid: string },
  roles: readonly string[],
): OrganizationContactType {
  const parts = {
    first_name: contact.first_name,
    middle_name: contact.middle_name || null,
    last_name: contact.last_name || null,
    pronunciation: contact.pronunciation || null,
  };
  return { uid: contact.uid, ...parts, name: deriveName(parts), roles: [...roles] };
}

/**
 * Render an organization node's display name from its `path`.
 *
 * Pure, no I/O — shared verbatim by the manager, the templates renderer and
 * api-cloudrun's Xero boundary, so the label a customer sees on an invoice and
 * the label the operator sees in the picker cannot drift.
 *
 * **Non-empty for every stored path**: a path has at least one entry and every entry
 * has a name. Only an empty array (a draft) answers `""`.
 *
 * ## When it does not fit
 *
 * ⚠️ **`maxLength` is a PARAMETER, never a constant baked in here.** Xero's
 * 50-character contact-name cap lives beside the other Xero-shaped concerns in
 * `api-cloudrun/src/lib/`. Core owns the algorithm; api owns the boundary
 * constant. Putting Xero's number in a package the manager and the templates
 * renderer also consume is the same mistake the line-price rule refuses.
 *
 * The order is **elide the middle, then shorten the ROOT — never the tail**:
 *
 * 1. Join every entry's name.
 * 2. Over budget with something between the root and the leaf: replace it with `…`.
 * 3. Still over: shorten the ROOT, keeping the leaf whole. The leaf is the
 *    identity — it is what maps to a Xero contact and therefore to a receivable
 *    — so truncating the tail is precisely the wrong end. That is what
 *    `trimXeroName` does today, and it is why this function exists.
 *
 * `Netflix Productions, LLC / Saturn Return / Locations` is **exactly 50**, so
 * this is live behaviour rather than a theoretical branch.
 */
export function composeOrgName(
  path: readonly OrgPathNodeType[],
  options: { delimiter?: string; maxLength?: number } = {},
): string {
  const { delimiter = ORG_NAME_DELIMITER, maxLength } = options;
  const segments = path.map((n) => n.name);
  if (segments.length === 0) return "";

  const full = segments.join(delimiter);
  if (maxLength === undefined || full.length <= maxLength) return full;

  let head = segments[0];
  const tail = segments.length > 1 ? segments[segments.length - 1] : null;

  if (segments.length >= 3) {
    const elided = [head, ELISION, tail].join(delimiter);
    if (elided.length <= maxLength) return elided;
  }

  if (tail === null) return head.slice(0, Math.max(0, maxLength - ELISION.length)) + ELISION;

  const suffix = delimiter + tail;
  const budget = maxLength - suffix.length - ELISION.length;
  if (budget < 1) {
    // The leaf alone does not fit. Keep as much of it as the budget allows —
    // there is nothing more identifying to preserve.
    return tail.slice(0, Math.max(0, maxLength - ELISION.length)) + ELISION;
  }
  head = head.slice(0, budget) + ELISION;
  return head + suffix;
}

/** Why {@link OrganizationTreeError} refused a path. */
export type OrganizationTreeErrorReason =
  /** A level would not come after the one above it: a project under a project, anything under a department. */
  | "wrong_level"
  /** One organization would appear twice in the path: a node under itself. */
  | "repeated"
  /** The node to rehang is not below the one that moved. */
  | "not_below";

/**
 * A place in the tree that cannot exist, asked for by the request. Map it to a 400.
 *
 * A fault in stored data, such as a parent with no path, is a plain `Error` instead:
 * the person asking cannot correct it.
 */
export class OrganizationTreeError extends Error {
  readonly reason: OrganizationTreeErrorReason;
  constructor(message: string, reason: OrganizationTreeErrorReason) {
    super(message);
    this.name = "OrganizationTreeError";
    this.reason = reason;
  }
}

/**
 * The three stored fields that follow from a node's `path`, which every writer of a
 * `path` takes together. Refuses a path the tree cannot hold
 * ({@link OrganizationTreeError}), so none is stored half-built.
 */
export function organizationNodeFields(
  path: readonly OrgPathNodeType[],
): Pick<Organization, "path" | "query_by_path" | "name_key"> {
  const own = path.at(-1);
  if (own === undefined) throw new Error("an organization path cannot be empty — its last entry is the node itself");
  const uids = path.map((entry) => entry.uid);
  if (new Set(uids).size !== uids.length) {
    throw new OrganizationTreeError(
      `organization ${own.uid} would appear twice in its own path — a node cannot be its own ancestor`,
      "repeated",
    );
  }
  const wrongLevel = orgPathLevelIssue(path);
  if (wrongLevel !== null) {
    throw new OrganizationTreeError(
      `${wrongLevel.message} (${path.map((entry) => `${entry.name}: ${entry.level}`).join(" → ")}). ` +
        `A season is part of the PROJECT title, not a level of its own.`,
      "wrong_level",
    );
  }
  return { path: path.map((entry) => ({ ...entry })), query_by_path: uids, name_key: foldName(own.name) };
}

/**
 * `path` with `uid`'s entry renamed, wherever it sits. A new array even when nothing
 * changed, so compare with {@link sameOrgPath} to learn whether it did.
 */
export function renameInOrgPath(path: readonly OrgPathNodeType[], uid: string, name: string): OrgPathNodeType[] {
  return path.map((entry) => entry.uid === uid ? { ...entry, name } : { ...entry });
}

/**
 * The path of a node below `movedUid` once that node's own path is `movedPath`: the new
 * path, then everything that was below the moved node. Each entry below keeps its own
 * level, so a department stays a department wherever its parent goes, and only the moved
 * node's entry can change level: `movedPath` states the one it will have.
 *
 * Refuses ({@link OrganizationTreeError}) a node that is not below `movedUid`, and a
 * result the tree cannot hold. Run it over a whole subtree before writing any of it.
 */
export function rehangOrgPath(
  path: readonly OrgPathNodeType[],
  movedUid: string,
  movedPath: readonly OrgPathNodeType[],
): OrgPathNodeType[] {
  const index = path.findIndex((entry) => entry.uid === movedUid);
  if (index === -1) {
    throw new OrganizationTreeError(
      `organization ${path.at(-1)?.uid ?? "(no path)"} is not below ${movedUid} — its path does not contain it`,
      "not_below",
    );
  }
  return organizationNodeFields([...movedPath, ...path.slice(index + 1)]).path;
}

/** Are two paths the same, entry by entry: uid, name and level? Two absent paths are. */
export function sameOrgPath(
  a: readonly OrgPathNodeType[] | undefined,
  b: readonly OrgPathNodeType[] | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.length === b.length &&
    a.every((entry, i) => entry.uid === b[i].uid && entry.name === b[i].name && entry.level === b[i].level);
}

/**
 * **The ONE author of `path`, `query_by_path` and `name_key`.** No writer builds
 * any of them by hand — the same rule `computeItemPaths` carries for `items[].path`,
 * and for the same reason: a chain the client sends can skip, misname or
 * over-claim an intermediate, so the server derives it from the RESOLVED parent
 * or not at all.
 *
 * The caller states the node's level, because its parent does not give it: under an
 * organization a node may be a project or a department.
 *
 * Throws rather than returning a partial result, because every caller is a write
 * path and a silently-wrong `path` is a row identity that addresses the wrong
 * subtree.
 */
export function computeOrganizationNode(
  node: { uid: string; name: string; level: OrgLevel },
  parent: Pick<Organization, "uid" | "path"> | null,
): { path: OrgPathNodeType[]; query_by_path: string[]; name_key: string } {
  if (parent !== null && (parent.path === undefined || parent.path.length === 0)) {
    throw new Error(`organization ${parent.uid} has no path — it cannot be a parent until it is backfilled`);
  }
  return organizationNodeFields([
    ...(parent?.path ?? []),
    { uid: node.uid, name: node.name, level: node.level },
  ]);
}

/** What {@link siblingCollisions} reads from the node and from each sibling. */
export type OrgSiblingNode = OrgTreeRow & Partial<Pick<Organization, "uid_department_type" | "individual">>;

/** One sibling that already holds what a node would take. */
export interface SiblingCollision {
  /** The sibling's uid. */
  uid: string;
  /** What it holds: the name (by `foldName`), or the department type. */
  kind: "name" | "department_type";
}

/**
 * The siblings a node collides with (invariants 6 and 6b), names first. One sibling
 * may hold both, and then it is listed twice. Empty means the place is free.
 *
 * `node` may be one that does not exist yet, or not there yet: give it the path it
 * would have ({@link computeOrganizationNode}). `siblings` are the nodes it would sit
 * beside, and the caller picks them: the children of one parent, or every root. The node
 * itself and rows at another level are ignored.
 *
 * - ⚠️ **A project and a department under one customer never collide here**, though they
 *   are children of the same node: neither may become the other, so neither can merge into
 *   the other. What keeps their names apart is the writer's own rule, that no project is
 *   named like a department type, and no type like a project.
 * - ⚠️ **A TOMBSTONE takes no part, on either side** (api-cloudrun#978). It keeps its
 *   name under its old parent, so a live node may take that name again, and a parent
 *   rename still re-validates the tombstone itself.
 * - An INDIVIDUAL holds no name, on either side: two people may share one.
 * - A department's type is compared by uid, and ⚠️ only where the rows carry
 *   `uid_department_type`. Rows read without it collide by name alone.
 */
export function siblingCollisions(
  node: OrgSiblingNode,
  siblings: readonly OrgSiblingNode[],
): SiblingCollision[] {
  const own = node.path.at(-1);
  if (own === undefined || isOrgTombstone(node)) return [];
  const beside = siblings.filter((sib) =>
    sib.uid !== node.uid && sib.path?.at(-1)?.level === own.level && !isOrgTombstone(sib)
  );
  const collisions: SiblingCollision[] = [];
  if (!node.individual) {
    const key = foldName(own.name);
    for (const sib of beside) {
      if (sib.individual || foldName(orgOwnName(sib)) !== key) continue;
      collisions.push({ uid: sib.uid, kind: "name" });
    }
  }
  if (node.uid_department_type != null && own.level === "department") {
    for (const sib of beside) {
      if (sib.uid_department_type === node.uid_department_type) collisions.push({ uid: sib.uid, kind: "department_type" });
    }
  }
  return collisions;
}

/**
 * The THREE tree invariants that need MORE than one document — 5, 6 and 6b.
 *
 * 🔴 **The one-document invariants are NOT here, deliberately** — 1, 4, the
 * one-document half of 8, and 11 to 16 live on `OrganizationSchema` as a
 * `superRefine`, because they read one document and nothing else, and that
 * independence is what keeps this function honest. (7, the order of the levels, is
 * `OrgPath`'s own rule, and {@link organizationNodeFields} throws on it where `path`
 * is BUILT.)
 * Invariant 5 is a fixed-point check — *"my path is my parent's path plus me"* —
 * defined in terms of {@link computeOrganizationNode} and therefore only ever
 * able to agree with it. It is safe **because** properties that hold
 * independently of the walk stand beside it. A guard that can only consult its
 * own oracle is not a guard: that is exactly the shape that certified 79
 * provably-wrong item paths as clean, corpus-wide.
 *
 * Returns every violation rather than throwing on the first, so an audit reports
 * a whole document at once. An empty array means the node is well-formed.
 */
export function validateOrganizationTree(
  node: Pick<Organization, "uid" | "path" | "uid_department_type" | "merged_to" | "individual">,
  parent: Pick<Organization, "uid" | "path"> | null,
  siblings: readonly Pick<Organization, "uid" | "path" | "uid_department_type" | "merged_to" | "individual">[],
): string[] {
  const violations: string[] = [];
  const path = node.path;
  if (path === undefined || path.length === 0) return violations;

  // 5. `path.slice(0, -1)` equals the parent's `path`.
  const expectedAncestors = parent?.path ?? [];
  const actualAncestors = path.slice(0, -1);
  if (actualAncestors.length !== expectedAncestors.length) {
    violations.push(
      `path has ${actualAncestors.length} ancestor(s) but its parent ${parent?.uid ?? "(none — this is a root)"} has a path of ${expectedAncestors.length}`,
    );
  } else if (!sameOrgPath(actualAncestors, expectedAncestors)) {
    violations.push(`path.slice(0, -1) does not match the parent ${parent?.uid}'s own path — the subtree rewrite did not reach this node`);
  }

  // 6 and 6b. Who collides is {@link siblingCollisions}'s answer; the first of each
  // kind is reported.
  const collisions = siblingCollisions(node, siblings);
  const nameClash = collisions.find((c) => c.kind === "name");
  if (nameClash !== undefined) {
    violations.push(`a sibling (${nameClash.uid}) under the same parent is already named "${orgOwnName(node)}" (compared by foldName)`);
  }
  const typeClash = collisions.find((c) => c.kind === "department_type");
  if (typeClash !== undefined) {
    violations.push(`a sibling (${typeClash.uid}) under the same parent already uses department type ${node.uid_department_type}`);
  }

  return violations;
}

/**
 * The facts an ancestor contributes to a resolution — everything
 * {@link resolveBillingAddress} and {@link resolveTaxAxes} read off a node that
 * is not the leaf.
 */
export interface OrgAncestorFacts {
  billing_address: AddressType | null;
  jurisdiction_claim: JurisdictionType | null;
  tax_exempt: boolean;
}

/**
 * What an organization states, with an unstated value spelled out (`null`, or `false`
 * for the exemption) — one entry of an {@link OrgAncestors} map.
 *
 * 🔴 **For an organization that EXISTS.** One that was looked for and is gone is `null`
 * in the map, never these facts with nothing stated.
 */
export function toOrgAncestorFacts(
  org: Pick<Organization, "billing_address" | "jurisdiction_claim" | "tax_exempt">,
): OrgAncestorFacts {
  return {
    billing_address: org.billing_address ?? null,
    jurisdiction_claim: org.jurisdiction_claim ?? null,
    tax_exempt: org.tax_exempt ?? false,
  };
}

/**
 * Every uid in `node.path.slice(0, -1)`, and what each of them states.
 *
 * 🔴 **The KEY SET is the invariant, and it is DERIVABLE** — which is what lets
 * a resolution check its own argument instead of trusting the caller. A node's
 * required ancestors are exactly `path.slice(0, -1)`, and every function here
 * already holds `path`. There were five hand-rolled spellings of this read
 * across three repos, each with its own projection and its own answer to the
 * question below.
 *
 * **A uid maps to `null` when the caller LOOKED and the document is gone.** That
 * tombstone is the whole point of the type:
 *
 * - **missing key** ⇒ the caller never loaded it ⇒ {@link assertOrgAncestorsComplete}
 *   throws, naming the uids. A caller that forgets an ancestor gets a runtime
 *   failure at its own call site rather than a wrong snapshot in Firestore.
 * - **`null` value** ⇒ a dangling reference ⇒ swallowed, exactly as before. A
 *   deleted ancestor must not take down every order write in the subtree;
 *   `api-cloudrun/scripts/repair-dangling-organization-refs.ts` is where that
 *   finding belongs. ⚠️ The consequence is unchanged and deliberate: **a
 *   dangling reference to an exempt root reads as NOT exempt.**
 *
 * ⚠️ **The resolvers below treat the two identically — both state nothing.** The
 * distinction is enforced ABOVE them, in {@link buildOrganizationSnapshot},
 * because that is where a wrong answer becomes a stored document. A caller that
 * legitimately holds a partial map (`resolveSubtreeTaxAxes` in api-cloudrun,
 * whose map is built one straggler at a time) goes to a resolver directly and is
 * unaffected.
 *
 * `F` narrows to the facts a given resolver reads, so a caller need only project
 * what that walk consults; the un-narrowed form is what the builder requires.
 */
export type OrgAncestors<F = OrgAncestorFacts> = ReadonlyMap<string, F | null>;

/**
 * Refuse an `ancestors` map that is missing a node the chain names.
 *
 * ⭐ **A root asserts nothing** — its `path.slice(0, -1)` is empty, so that
 * case is correct by construction rather than by a caller remembering to
 * pass `new Map()`.
 */
export function assertOrgAncestorsComplete(
  node: Pick<Organization, "uid" | "path">,
  ancestors: ReadonlyMap<string, unknown>,
): void {
  const required = node.path.slice(0, -1).map((n) => n.uid);
  const missing = required.filter((uid) => !ancestors.has(uid));
  if (missing.length > 0) {
    throw new Error(
      `organization ${node.uid} has ${required.length} ancestor(s) in its path and ${missing.length} ` +
        `were not supplied: ${missing.join(", ")}. Read them (a tombstone \`null\` for one that no ` +
        `longer exists) before resolving — an absent key is a caller that did not look, which would ` +
        `silently freeze an un-inherited billing address or tax axis onto the document.`,
    );
  }
}

/**
 * Build the denormalized organization snapshot an order, invoice or credit note
 * embeds, with the billing address and the two tax axes **RESOLVED** up the
 * chain.
 *
 * 🔴 **The one builder, and the only one — there is no longer a function that
 * returns an UNRESOLVED snapshot.** A department states neither a billing
 * address nor a tax axis (`OrganizationSchema` invariants 11 and 12), so a builder
 * that froze the addressed node's own fields wrote `null` / `false` onto every
 * department document. That used to be a grep with an allowlist in
 * api-cloudrun's test suite; it is now unrepresentable.
 *
 * ⚠️ **This pins WHERE the snapshot is built, not WHAT it holds.** api-cloudrun's
 * writer-parity test is the value assertion beside it: two orders with the same
 * commercial facts, created through different paths, must produce byte-identical
 * `organization` blocks.
 *
 * `overrides` is spread LAST, so an explicit override still wins — the CRMS
 * webhooks pass `{ crms_id }` because the member id comes from the payload
 * rather than from the organization document.
 *
 * `|| null` rather than `?? null` on `crms_id` and `xero_id` is deliberate: a
 * `crms_id` of `0` is not a CRMS id.
 *
 * ⚠️ **The axes are written UNCONDITIONALLY, never omitted on absence.** `null` /
 * `false` is the real answer for a customer who asserts nothing, and omitting
 * would leave a reader unable to tell that apart from a snapshot no writer has
 * touched.
 *
 * The migration history this docblock used to narrate — the four-literal
 * unification, `tax_profile`'s retirement, the `name` removal, the `path`
 * addition and its pathless-documents post-mortem — is in the
 * `organization-tree` skill. Four of the six described fields this function does
 * not write.
 */
export function buildOrganizationSnapshot(
  org: Pick<
    Organization,
    | "uid"
    | "path"
    | "crms_id"
    | "jurisdiction_claim"
    | "tax_exempt"
    | "xero_id"
    | "billing_address"
  >,
  ancestors: OrgAncestors,
  overrides: Partial<DocumentOrganizationSnapshotType> = {},
): DocumentOrganizationSnapshotType {
  assertOrgAncestorsComplete(org, ancestors);
  const { address } = resolveBillingAddress(org, ancestors);
  const axes = resolveTaxAxes(org, ancestors);
  return {
    uid: org.uid,
    // ⭐ **The FROZEN chain, and the only thing this builder writes about who
    // the customer is.** The composed label was this same fact flattened to
    // text, which cannot be grouped on, joined on or parsed back — readers run
    // `composeOrgName(path)` instead. See
    // {@link DocumentOrganizationSnapshotType.path}.
    path: org.path,
    crms_id: org.crms_id || null,
    jurisdiction_claim: axes.jurisdiction_claim,
    tax_exempt: axes.tax_exempt,
    xero_id: org.xero_id || null,
    billing_address: address,
    ...overrides,
  };
}

/** What {@link resolveBillingAddress} answers. */
export interface ResolvedBillingAddress {
  /** The address to bill to — `null` when no node in the chain states one. */
  address: AddressType | null;
  /**
   * The uid of the node that STATED it, `null` when nothing did.
   *
   * ⭐ Returned so a caller can say WHERE the answer came from. The manager
   * renders it as *"Inherited from &lt;name&gt;"*, and the order page's
   * billing editor targets this node rather than the one the document names —
   * without it, an operator editing an inherited address would silently create
   * an override at the wrong level, which is the mistake the whole rule exists
   * to prevent.
   */
  uid_source: string | null;
}

/**
 * The billing address a document addressed to `node` should freeze.
 *
 * **The rule (api-cloudrun#777): an organization states a billing address, a
 * project may override it, a department inherits.** `null` on a node means
 * *"not set — ask my parent"*, so this walks the chain LEAF-FIRST and returns
 * the nearest node that states one.
 *
 * 🔴 **Nearest-first is what makes an override an override.** Root-first would
 * make the organization's address win over the project's, which inverts the
 * rule — and the corpus proves it matters: `20th Television` states its
 * Burbank corporate address while its production bills at Cinespace Chicago.
 *
 * ⚠️ **A missing or tombstoned ancestor states nothing rather than throwing** —
 * see {@link OrgAncestors} for why the walk swallows both and where the
 * difference IS enforced. A chain naming a node that no longer exists is a
 * dangling reference, and `repair-dangling-organization-refs.ts`'s finding
 * rather than this function's; an exception here would take down every order
 * write for the whole subtree instead of filing one report.
 *
 * ⚠️ **Reads `node.path`, never a re-fetched chain.** `path` is self-inclusive
 * and is the authority on ancestry (invariants 1 and 5), so the caller only has
 * to supply the ANCESTOR documents — at most two point-gets, and usually one,
 * because a department that inherits stops at its project.
 */
export function resolveBillingAddress(
  node: Pick<Organization, "uid" | "path" | "billing_address">,
  ancestors: OrgAncestors<Pick<OrgAncestorFacts, "billing_address">>,
): ResolvedBillingAddress {
  const path = node.path;
  for (let i = path.length - 1; i >= 0; i--) {
    const uid = path[i].uid;
    // The leaf is the node itself — reading it from `ancestors` would make the
    // caller supply the document it already holds, and a caller that forgot
    // would silently inherit past a node that states its own address.
    const stated = uid === node.uid ? node.billing_address : ancestors.get(uid)?.billing_address;
    if (stated != null) return { address: stated, uid_source: uid };
  }
  return { address: null, uid_source: null };
}

/** What {@link resolveTaxAxes} answers. */
export interface ResolvedTaxAxes {
  /** The nearest stated claim on the chain, `null` when no node states one. */
  jurisdiction_claim: JurisdictionType | null;
  /** The uid of the node that stated {@link jurisdiction_claim}, `null` when nothing did. */
  uid_claim_source: string | null;
  /** `true` when ANY node on the chain is exempt. */
  tax_exempt: boolean;
  /**
   * The uid of the TOPMOST exempt node, `null` when nothing is exempt.
   *
   * ⚠️ **Topmost, not nearest — the opposite of the claim, on purpose.** An
   * exemption cannot be removed from below, so the node that matters to a
   * caller is the highest one stating it: that is the only node where clearing
   * the flag could change the answer. A project stating `true` under an exempt
   * organization reports the ORGANIZATION, which is what lets the manager
   * render the project's own checkbox as locked rather than as an editable
   * control whose edit would change nothing.
   */
  uid_exempt_source: string | null;
}

/**
 * The two tax AXES a document addressed to `node` should freeze.
 *
 * **The rule mirrors {@link resolveBillingAddress} for the claim, and is sticky
 * for the exemption.** An organization states a `jurisdiction_claim`, a project
 * may override it, a department never states one — so the claim is the nearest
 * non-null value walking LEAF-FIRST. `tax_exempt` is `true` when ANY node on the
 * chain is `true`: exemption is a legal fact about the buyer, and the existing
 * document rule (`org.tax_exempt || doc.tax_exempt === true`) is already sticky
 * in exactly this direction, so a project may add one and never remove one.
 *
 * ⭐ **A department needs no special case**, under a project or directly under its
 * customer: `OrganizationSchema`'s invariant 12 makes both axes unstorable on it, so
 * the walk passes through by construction.
 *
 * ⚠️ **A missing or tombstoned ancestor states nothing rather than throwing**,
 * for the same reason as the billing walk ({@link OrgAncestors}). That does mean
 * a dangling reference to an exempt root reads as NOT exempt — a missing
 * ancestor is reported, not guessed.
 *
 * ⚠️ **Reads the leaf from `node`, never from `ancestors`**, and reads ancestry
 * from `node.path`, never a re-fetched chain.
 */
export function resolveTaxAxes(
  node: Pick<Organization, "uid" | "path" | "jurisdiction_claim" | "tax_exempt">,
  ancestors: OrgAncestors<Pick<OrgAncestorFacts, "jurisdiction_claim" | "tax_exempt">>,
): ResolvedTaxAxes {
  const path = node.path;
  let jurisdiction_claim: JurisdictionType | null = null;
  let uid_claim_source: string | null = null;
  let uid_exempt_source: string | null = null;
  for (let i = path.length - 1; i >= 0; i--) {
    const uid = path[i].uid;
    const stated = uid === node.uid ? node : ancestors.get(uid);
    // `== null` catches BOTH a tombstone (looked, gone) and an absent key. They
    // state nothing alike here; the distinction is the builder's — see
    // {@link OrgAncestors}.
    if (stated == null) continue;
    if (uid_claim_source === null && stated.jurisdiction_claim != null) {
      jurisdiction_claim = stated.jurisdiction_claim;
      uid_claim_source = uid;
    }
    // Overwritten on every exempt node, so the walk ends holding the topmost.
    if (stated.tax_exempt === true) uid_exempt_source = uid;
  }
  return { jurisdiction_claim, uid_claim_source, tax_exempt: uid_exempt_source !== null, uid_exempt_source };
}

/** One mark an edit would clear, and where a document would forbid it. */
export interface ClearedOrganizationMark {
  mark: OrganizationMark;
  /** The collections to look in: this side's initiators, billing documents and credits. */
  collections: readonly SidedCollection[];
}

/**
 * The marks an edit takes off an organization, each with the collections that must hold
 * no document naming it before the save may land. Empty when the edit clears none, so the
 * save reads nothing.
 *
 * The document at each uid in `orgScopeUids(nodes, { throughMerges: true })` counts, where
 * `nodes` are the organization and everything below it: a purchase naming a department
 * marks its company too, and a merge can leave documents on the merged-away organization.
 * ⚠️ The caller asks inside the save.
 *
 * A custody document is not listed: it exists only beside its initiator, which is.
 */
export function clearedOrganizationMarks(
  stored: Pick<Organization, OrganizationMark>,
  edit: Partial<Pick<Organization, OrganizationMark>>,
): ClearedOrganizationMark[] {
  return SIDES.flatMap((side) => {
    const mark = SIDE_CONTRACTS[side].organization_mark;
    if (!stored[mark] || edit[mark] !== false) return [];
    const { initiator, billing, credit } = SIDE_COLLECTIONS[side];
    return [{ mark, collections: [initiator, billing, credit] }];
  });
}

/**
 * How long a node may go without meaningful activity before it is DORMANT
 * (api-cloudrun#979) — the one definition search sorting, muted row rendering
 * and tests all read.
 *
 * ⚠️ **Dormant reorders and mutes; it never hides.** A last-year project back
 * for reshoots must stay findable and pickable on the spot.
 */
export const ORGANIZATION_DORMANT_AFTER_DAYS = 60;

const DAY_MS = 86_400_000;

/**
 * The epoch-ms instant before which a node's `activity_at` makes it dormant —
 * what the manager's Typesense `_eval(activity_at:>=<cutoff>)` sort compares
 * against, built once per search.
 */
export function organizationDormantCutoffMs(nowMs: number): number {
  return nowMs - ORGANIZATION_DORMANT_AFTER_DAYS * DAY_MS;
}

/**
 * A node's `activity_at` as epoch-ms, from either shape a reader holds: the
 * stored Firestore `Timestamp` or a Typesense hit's `int64`. `null` when absent
 * (a projection that did not select it) or unreadable — never guessed.
 */
export function organizationActivityMs(
  node: { activity_at?: FirestoreTimestampType | number | null },
): number | null {
  const v = node.activity_at;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (v && typeof (v as { toMillis?: unknown }).toMillis === "function") {
    return (v as { toMillis(): number }).toMillis();
  }
  if (v && typeof (v as { seconds?: unknown }).seconds === "number") {
    const t = v as { seconds: number; nanoseconds?: number };
    return t.seconds * 1000 + Math.floor((t.nanoseconds ?? 0) / 1e6);
  }
  return null;
}

/**
 * Whether a node is dormant at `nowMs`: it is a TOMBSTONE
 * ({@link isOrgTombstone}), or its last activity is strictly older than
 * {@link ORGANIZATION_DORMANT_AFTER_DAYS}. Exactly at the cutoff is still
 * active, matching the search sort's `>=`.
 *
 * ⚠️ **An UNREADABLE value is not dormant.** The key is required on the stored
 * document, but a reader can still hold a projection without it, and muting a
 * live customer on a missing value is the wrong direction to fail.
 *
 * ⚠️ **A tombstone is dormant whatever its `activity_at` says** (owner,
 * 2026-09-28). A tombstone keeps billing its invoiced orders, and the activity
 * stamper can keep its `activity_at` recent while it does. So the manager's
 * Typesense sort cannot rely on `activity_at` alone either: it needs
 * `_eval(activity_at:>=<cutoff> && merged:!=true)`. ⚠️ **Pass the merge field
 * the reader holds.** A caller that passes `activity_at` alone reads a
 * tombstone as live.
 */
export function isOrganizationDormant(
  node: { activity_at?: FirestoreTimestampType | number | null } & OrgTombstoneFacts,
  nowMs: number,
): boolean {
  if (isOrgTombstone(node)) return true;
  const ms = organizationActivityMs(node);
  return ms !== null && ms < organizationDormantCutoffMs(nowMs);
}

/**
 * The merge facts a reader may hold about a node, in either shape: the stored
 * document's `merged_to` or a Typesense hit's derived `merged` bool. Every
 * member is optional, so a projection that selected neither passes as live.
 */
export interface OrgTombstoneFacts {
  /** The stored document's head pointer — see `Organization.merged_to`. */
  merged_to?: string | null;
  /** The Typesense document's derived flag — `organizations:merged`. */
  merged?: boolean | null;
}

/**
 * Whether a node is a TOMBSTONE: merged away, kept only because it still
 * carries money under its own Xero contact (api-cloudrun#978). This is the one
 * definition. Every reader that must leave tombstones out of the LIVE tree asks
 * this: sibling uniqueness, the merge's survivor lookup, the gated delete's
 * child count, pickers choosing a write target, and the tree audit.
 *
 * ⚠️ **Narrower than {@link isOrganizationDormant}, and kept separate for that
 * reason.** Dormant is a SORTING and muting fact that a node's next order
 * reverses. A tombstone is refused as a write target and labelled "Merged into
 * {head}", and neither of those applies to a node that has only gone quiet.
 *
 * Accepts either shape ({@link OrgTombstoneFacts}), the same way
 * {@link organizationActivityMs} accepts a `Timestamp` or an `int64`.
 */
export function isOrgTombstone(node: OrgTombstoneFacts): boolean {
  if (node.merged === true) return true;
  return typeof node.merged_to === "string" && node.merged_to.length > 0;
}

/**
 * The CROSS-DOCUMENT merge-link invariants (api-cloudrun#978), for a node
 * together with the head its `merged_to` names, or `null` when the node is live
 * or its head could not be read.
 *
 * 1. a tombstone's head lists it: `n.merged_to = s ⇒ s.merged_from ∋ n`;
 * 2. the head is live: `s.merged_to` is absent. A merge re-points a head's
 *    tombstones before it tombstones or deletes that head, so every chain has
 *    exactly one hop;
 * 3. the head it names is the head it was given. This catches a caller that
 *    passed the wrong document, which would otherwise make 1 and 2 answer
 *    about some other node.
 *
 * ⚠️ **The converse (`s.merged_from ∋ n ⇒ n deleted, or n.merged_to = s`) is
 * NOT here.** Asking it needs every uid in `merged_from` resolved, including
 * the deleted ones, and an absent document is a legal answer there. That walk
 * belongs to the corpus audit (`api-cloudrun`'s `auditTree`), which holds the
 * whole collection. This function holds two documents.
 *
 * ⚠️ **Not wired into `validateBeforeWrite`**, for the same reason
 * {@link validateOrganizationTree} is not: a write-path check must not read a
 * second document. The merge primitive calls it on what it is about to write,
 * and the audit calls it on what is stored.
 *
 * Returns every violation. An empty array means the link is consistent. A live
 * node with a `null` head is trivially consistent.
 */
export function validateMergeLinks(
  node: Pick<Organization, "uid" | "merged_to">,
  head: Pick<Organization, "uid" | "merged_from" | "merged_to"> | null,
): string[] {
  const violations: string[] = [];
  if (!isOrgTombstone(node)) {
    if (head !== null) {
      violations.push(`organization ${node.uid} is live (no merged_to) but was checked against a head (${head.uid})`);
    }
    return violations;
  }
  if (head === null) {
    violations.push(`organization ${node.uid} is a tombstone of ${node.merged_to}, which does not exist`);
    return violations;
  }
  if (head.uid !== node.merged_to) {
    violations.push(`organization ${node.uid} names head ${node.merged_to} but was checked against ${head.uid}`);
    return violations;
  }
  if (!(head.merged_from ?? []).includes(node.uid)) {
    violations.push(`organization ${node.uid} names ${head.uid} as its head, but ${head.uid}.merged_from does not list it`);
  }
  if (isOrgTombstone(head)) {
    violations.push(
      `organization ${node.uid} names ${head.uid} as its head, but ${head.uid} is itself a tombstone of ${head.merged_to} — re-point it to the live head`,
    );
  }
  return violations;
}

// ─── Which nodes a role covers ────────────────────────────────────────────────
//
// `api-cloudrun/.claude/plans/customer-access-scoping.md`, *Which nodes a role covers*:
//
// - No project, or one: a role on the company covers the company, its project and
//   the departments. The screen shows no checkboxes.
// - More than one project: checkboxes — the company itself, then each project —
//   with Select all. A project includes its departments.
// - A department directly under the company belongs to the company itself.
// - Select all means the projects that exist NOW. A grant is written onto each
//   chosen node when it is made, so a project added later is in no one's grant.

/** What a person ticked when giving a role at one company tree. */
export interface RoleNodeChoice {
  /** The company itself and its direct departments (with at most one project, everything under it). */
  company: boolean;
  /** Projects ticked. Each brings its departments. */
  projects: readonly string[];
}

type TreeNode = Pick<Organization, "uid" | "path">;

/**
 * The projects of the tree rooted at `rootUid` among `nodes`, in the order given. The
 * checkboxes the role screen offers are these, and only when there are more than one.
 */
export function roleChoiceProjects<T extends TreeNode>(nodes: readonly T[], rootUid: string): T[] {
  return nodes.filter((n) => orgLevel(n) === "project" && orgRootUid(n) === rootUid);
}

/**
 * The nodes a role choice covers — the ONE function that turns what was ticked
 * into the node uids a grant is written on. Sorted, de-duplicated.
 *
 * `nodes` must be the WHOLE tree rooted at `rootUid` (other trees' nodes are
 * ignored). Returns `null` when the choice names something that is not a
 * selectable project of this tree — a department, the
 * root, another tree's node, a uid not present — so the caller refuses rather
 * than guess. An empty choice returns `[]`.
 */
export function roleChoiceNodes(
  nodes: readonly TreeNode[],
  rootUid: string,
  choice: RoleNodeChoice,
): string[] | null {
  const tree = nodes.filter((n) => n.path.length >= 1 && orgRootUid(n) === rootUid);
  if (!tree.some((n) => n.uid === rootUid && isOrgRoot(n))) return null;
  const projects = new Set(roleChoiceProjects(tree, rootUid).map((n) => n.uid));
  if (choice.projects.some((uid) => !projects.has(uid))) return null;

  const covered = new Set<string>();
  for (const n of tree) {
    const project = orgSlots(n.path).project?.uid ?? null;
    const ownedByCompany = project === null || !projects.has(project) || projects.size <= 1;
    if (choice.company && ownedByCompany) covered.add(n.uid);
    if (project !== null && choice.projects.includes(project)) covered.add(n.uid);
  }
  return [...covered].sort();
}
