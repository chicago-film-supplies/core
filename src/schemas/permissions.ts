/**
 * RBAC permission catalog.
 *
 * The canonical list of permission strings that roles can grant and API routes
 * can require. Role documents in Firestore reference these strings; the API
 * uses the `Permission` union to type-check route-level declarations so that
 * a permission string that isn't in this list fails the build.
 */

/** The full catalog of permissions. Adding a new route? Add its permission here first. */
export const PERMISSIONS = [
  "orders.create",
  "orders.read",
  "orders.update",
  "orders.delete",
  "orders.search",
  "orders.checkout",
  "orders.return",

  "products.create",
  "products.read",
  "products.update",
  "products.delete",
  "products.search",

  "webshopProducts.read",
  "webshopProducts.search",

  "contacts.create",
  "contacts.read",
  "contacts.update",
  "contacts.delete",
  "contacts.search",

  "organizations.create",
  "organizations.read",
  "organizations.update",
  "organizations.delete",
  "organizations.search",

  "transactions.create",
  "transactions.read",
  "transactions.update",
  "transactions.delete",

  "invoices.create",
  "invoices.read",
  "invoices.update",
  "invoices.delete",
  // Voiding alone: asked of a person on the void route, as `creditNotes.void` is,
  // and held by the work that voids without editing (a cancelled order, a void
  // made in Xero).
  "invoices.void",
  "invoices.search",

  // The settlements journal is append-only, so there is no `update` or `delete`
  // verb to grant — a correction is a `settlements.reverse`, which appends.
  "settlements.create",
  "settlements.read",
  "settlements.reverse",

  // A credit note IS editable while `draft`; `void` is its own verb because
  // voiding one that carries an unreversed allocation must be refused, and that
  // is a different authority from editing a draft.
  "creditNotes.create",
  "creditNotes.read",
  "creditNotes.update",
  "creditNotes.void",
  "creditNotes.search",

  "quotes.create",
  "quotes.read",
  "quotes.update",
  "quotes.delete",

  // Saved org statements — the `quotes.*` set verb for
  // verb, because the two are the same thing one level up: a
  // rendered customer document, saved by an explicit operator action, addressed
  // by its number under its root, soft-deleted and restorable.
  //
  // ⚠️ **Its own resource rather than `reports.readFinancial`, and rather than
  // `organizations.*`.** Producing a statement is `reports.readFinancial` and
  // that stays true — but a SAVED statement is an artifact somebody issued, so
  // deleting one is a different authority from running the report, and
  // `organizations.update` (renaming an org) must not carry it either.
  "statements.create",
  "statements.read",
  "statements.update",
  "statements.delete",

  "locations.create",
  "locations.read",
  "locations.update",
  "locations.delete",
  "locations.search",

  "locationTypes.create",
  "locationTypes.read",
  "locationTypes.update",
  "locationTypes.delete",

  // ⚠️ `.delete` routes nowhere, deliberately — deactivation is a `PUT` setting
  // `active: false`. It matches `locationTypes.delete`, which exists and routes
  // nowhere for the same reason, and it is what makes
  // the Firestore rule expressible without minting a permission later.
  "departmentTypes.create",
  "departmentTypes.read",
  "departmentTypes.update",
  "departmentTypes.delete",

  // Unlike `departmentTypes.delete`, `.delete` has a route: nothing points at a
  // synonym group. Whoever reads contacts needs `.read`, or the contact page
  // cannot say which names also find this person.
  "nameSynonyms.create",
  "nameSynonyms.read",
  "nameSynonyms.update",
  "nameSynonyms.delete",

  "stores.create",
  "stores.read",
  "stores.update",
  "stores.delete",
  "stores.search",

  // The tax catalog (api-cloudrun#993) — `taxes-codes` × `taxes-rates` ×
  // `taxes-classes`. No `.delete` verb on any of them: a code or class is
  // deactivated, a rate is closed by adding its successor. They replaced the
  // legacy `taxes.*`, retired with the `taxes` collection.
  "taxCodes.create",
  "taxCodes.read",
  "taxCodes.update",
  "taxRates.create",
  "taxRates.read",
  "taxRates.update",
  "taxClasses.create",
  "taxClasses.read",
  "taxClasses.update",

  // The price-formula catalog (purchases-as-documents D1). No `.delete`, like
  // the tax catalog: a formula is retired (`active: false`, superseded), never
  // removed, because lines name it in their snapshot.
  "priceFormulas.create",
  "priceFormulas.read",
  "priceFormulas.update",

  "suppliers.create",
  "suppliers.read",
  "suppliers.update",
  // Mints a permission that routes nowhere, matching `locationTypes.delete` —
  // deactivation is a PUT setting `active: false`. It exists so
  // `manager/firestore.rules` has a name to gate on.
  "suppliers.delete",
  "suppliers.search",

  "tags.create",
  "tags.read",
  "tags.update",
  "tags.delete",
  "tags.search",

  "trackingCategories.create",
  "trackingCategories.read",
  "trackingCategories.update",
  "trackingCategories.delete",
  "trackingCategories.search",

  "holidays.create",
  "holidays.read",
  "holidays.update",
  "holidays.delete",

  // Writes `settings/billing`. The read grant in `manager/firestore.rules`
  // reuses `invoices.update` — only invoice editors consume it — so there is
  // no `billingSettings.read`.
  "billingSettings.update",

  "templates.create",
  "templates.read",
  "templates.search",
  "templates.propose",
  "templates.release",
  "templates.merge",
  "templates.rollback",
  "templates.blessGolden",
  "templates.archive",

  "lists.create",
  "lists.read",
  "lists.update",
  "lists.delete",

  "cards.create",
  "cards.read",
  "cards.update",
  "cards.delete",
  "cards.search",

  "recurrences.create",
  "recurrences.read",
  "recurrences.update",
  "recurrences.delete",

  "bookings.read",
  "bookings.search",
  "bookings.update",
  "chartOfAccounts.read",
  "chartOfAccounts.search",
  "chartOfAccounts.update",
  "dateHelpers.read",
  "destinations.read",
  "destinations.search",
  // ⚠️ **The FIRST write verb on this collection, and it is narrow on purpose.**
  // A destination is created only as a side effect of an order write
  // (`findOrCreateDestination` is a global address-book dedupe), so there is no
  // `destinations.create`. `destinations.delete` is machine-only (below): a merge
  // removes the destination nothing names any more, and nobody deletes one by
  // hand. This one covers the merge and the re-parent: hanging a unit under a
  // property, or returning it to the root.
  "destinations.update",
  "ledgers.read",
  "fulfillment.read",
  "fulfillment.search",
  "fulfillment.update",
  "fulfillment.reset",
  "outOfService.create",
  "outOfService.read",
  "outOfService.update",
  "outOfService.delete",
  "outOfService.search",
  // The supplier side's four ROLE namespaces (one-document-model 6e-0d1,
  // rulings 48, 159, 165): each copies its receivable twin's verbs, the
  // unrouted ones included — `purchases.` ↔ `orders.`, `bills.` ↔ `invoices.`,
  // `supplierCredits.` ↔ `creditNotes.`, `receipts.` ↔ `fulfillment.`. A
  // namespace keeps the ROLE's name, not the collection's (`purchase-bills`,
  // `purchase-credits`, `purchase-receipts`), as `fulfillment.` does.
  //
  // The initiator: a purchase order (api-cloudrun#1210). `orders.checkout` /
  // `orders.return` are not copied — the inbound custody motion is
  // `receipts.update`.
  "purchases.create",
  "purchases.read",
  "purchases.search",
  "purchases.update",
  "purchases.delete",
  // `purchases.receive` and `purchases.bill` were retired in 6e-0d1: `receive`
  // became `receipts.update`, `bill` became `bills.*` / `supplierCredits.*`.
  // The billing role: a supplier bill. Its own grant, not `purchases.read`:
  // a bill carries money, and the warehouse reads purchases without it
  // (ruling 158). `update` covers the edit and the Xero push, as
  // `invoices.update` does; voiding is `bills.void`.
  "bills.create",
  "bills.read",
  "bills.update",
  "bills.delete",
  // As `invoices.void`.
  "bills.void",
  "bills.search",
  // The credit role: a supplier credit.
  "supplierCredits.create",
  "supplierCredits.read",
  "supplierCredits.update",
  "supplierCredits.void",
  "supplierCredits.search",
  // The custody role: a purchase's receipt (`purchase-receipts`) and its
  // inbound bookings (the `bookings` with `ladder: "inbound"`, ruling 233). The
  // receipt carries no price, so the warehouse reads what arrived as it reads
  // a fulfillment. `update` moves custody on the inbound lever; `search` backs
  // the Typesense lists, which render empty without it, as `fulfillment.read`
  // without `fulfillment.search` did.
  "receipts.read",
  "receipts.search",
  "receipts.update",
  "receipts.reset",
  "stockSummaries.read",
  "typesenseSync.read",

  // Serialized-unit ADMIN (api-cloudrun serial-tracking, owner 2026-10-03):
  // minting numbers, recording and remapping serials, retiring a number. Moving a
  // unit is NOT one of these — custody stays `fulfillment.update`, and an
  // ownership movement stays `transactions.create`, with the units riding along.
  // `units.read` also gates the per-product roster (`unit-rosters`), which is
  // the same question asked across units.
  "units.create",
  "units.read",
  "units.update",
  // Switching a unit's service line on or off, and recording what its provider
  // confirms (serialized-subrent § 7). Separate from `units.update` because it
  // is a billing fact, not unit admin: whoever calls the provider records it.
  "units.activate",

  "users.read",
  "users.update",
  "users.delete",
  "users.invite",
  "users.search",
  // Removes another person's passkeys and authenticator app, and ends
  // everything they are signed in with. Its own verb: `users.update` changes a
  // name, and this takes away what proves who somebody is.
  "users.clearFactors",
  // `users.assignRoles` was retired in the customer-access plan's Phase 2b:
  // it became `roleGrants.create` / `roleGrants.delete`.

  // Role DEFINITIONS: staff-only, and never held at a node.
  "roles.create",
  "roles.read",
  "roles.update",
  "roles.delete",
  // `roles.edit` was retired with `users.assignRoles` above: it became
  // `roles.create` / `roles.update` / `roles.delete`.

  // Role GRANTS: giving a role to a person, globally (`users.roles`) or at an
  // organization node (`organizations.contacts[].roles`). Their own noun, not
  // `roles.*`: a grant changes who holds a role, never what the role means.
  // No `roleGrants.update` — a grant has nothing to edit. `create` and `delete`
  // are separate because an admin may remove what they could not grant.
  "roleGrants.read",
  "roleGrants.create",
  "roleGrants.delete",

  "threads.create",
  "threads.read",
  "threads.update",
  "threads.search",

  "comments.create",
  "comments.read",
  "comments.update",
  "comments.delete",
  "comments.moderate",
  "comments.search",
  "comments.react",

  // The `files` records: every stored file, uploaded or generated. They open that
  // one collection. A route also asks for the permission of the record the file
  // hangs from (`filePermissions`, `utils/files.ts`), so holding `files.create`
  // attaches nothing to a purchase its holder may not edit. The bytes in R2 are
  // `fileStorage.push`, which only a machine holds.
  "files.create",
  "files.read",
  "files.update",
  "files.delete",
  // Removes a file already deleted, now instead of at the end of its days to be
  // restored. Nothing brings it back, so it is its own verb.
  "files.purge",

  "uploads.sign",

  // The activity feed. ONE permission, and it gates the PAGE, not the rows:
  // each row carries its source document's own `read_permission`, so a user
  // holding `orders.read` but not `invoices.read` sees order activity and no
  // invoice activity. A single flat grant would leak invoice contents through
  // the feed, because a Firestore rules read grant is whole-document — rules
  // cannot project (api-cloudrun#698).
  "activities.read",

  // Reporting (api-cloudrun#712). TWO permissions, and the split is the same
  // argument `activities.read` makes one line up: a report is an AGGREGATE, and
  // an aggregate cannot carry its sources' per-document read grants the way an
  // activity row does. So the axis has to be declared here rather than derived.
  //
  // - `reports.read` gates the reporting SURFACE and any report whose measures
  //   are quantities — utilization, units out, document counts.
  // - `reports.readFinancial` gates money. It is required IN ADDITION for any
  //   report carrying cents, which today is both of them: AR aging and the org
  //   statement are receivables documents end to end.
  //
  // ⚠️ `readFinancial` is a VERB PHRASE, not an adjective — no permission in
  // this catalog is an adjective, and `reports.financial` would be the first.
  //
  // ⚠️ Adding members here CANNOT break a stored role document: `Role.permissions`
  // is `z.array(z.string())` (`schemas/role.ts`), so a role listing a subset — or
  // a string not in this catalog — still parses. Verified 2026-09-07 against
  // `api-cloudrun/src/lib/permissionCache.ts`, which is the only reader that
  // parses the document. api-cloudrun#443's outage was a role-schema SHAPE
  // change under `z.strictObject`, which is a different thing; do not read it as
  // meaning the catalog must be seeded before a route may require a member. What
  // IS true is that nobody holds a new permission until a role document lists
  // it, so the route 403s until then — a seeding task, not an outage.
  "reports.read",
  "reports.readFinancial",

  // Operational alerts, read from Alertmanager (`schemas/alert.ts`). THREE
  // permissions, split by AUDIENCE rather than by alert, because an alert
  // carries no per-document read grant to inherit:
  //
  // - `alerts.read` shows the bell, the page, and `audience: stock` alerts.
  // - `alerts.readSystem` shows every other alert — including one whose rule
  //   forgot its audience label, which is why the default lands here. Checked
  //   inside the `GET /alerts` handler, never as a route's permission.
  // - `alerts.update` dismisses and undoes (an Alertmanager silence).
  "alerts.read",
  "alerts.readSystem",
  "alerts.update",

  // Reading the Xero ledger itself, through the `/mcp/xero` tools. Its own
  // resource because it reaches what CFS never stores (bank lines, payroll,
  // every contact), so no CFS read permission stands in for it.
  "xero.read",

  "admin.reindex",
  "admin.validate",
  "admin.sync",
  "admin.previewRole",

  // ── Machine-only: {@link MACHINE_PERMISSIONS} ──
  //
  // What the system does for itself, held by bots and by a request's own server
  // work, never by a person (api-cloudrun#1408).
  //
  // Each is ONE act on ONE kind of document, or on one outside system. A role is
  // the bundle; a permission never is. What each opens, deletes included, is the
  // API's table (`api-cloudrun/src/lib/accessMap.ts`).
  //
  // `projections.update`, `orders.reprice`, `syncState.update` and
  // `templates.syncComments` were retired for breaking that rule: a machine now
  // holds the document's own permission (`orders.update`, `comments.update`), or
  // `xeroSync.update` for the bookkeeping.
  "activities.create",
  // A booking whose line went away, on either ladder. Nobody deletes one by hand.
  "bookings.delete",
  "cacheGeocodes.update",
  "counters.allocate",
  // A merged destination nothing names any more.
  "destinations.delete",
  // The save's half of an entry, on every route and job that writes.
  "feedEntries.create",
  // The Feed bot's half: reading an entry back and filling in what changed.
  "feedEntries.update",
  "ledgers.update",
  // An order's own `orders/task-leases` subcollection, which `orders.update` does
  // not open.
  "orderDocuments.update",
  "settings.read",
  "stock.update",
  "templates.publish",
  // The thread of a card or role that was deleted, or of a contact or
  // organization merged away.
  "threads.delete",
  "typesenseSync.update",
  "webhooks.update",
  "webshopProducts.update",
  // What was last sent to Xero: the `xero-sync` record under each document, and
  // which files Xero holds on which bills (`xero-attachments`).
  "xeroSync.update",
  // Signing a person in; reading the Xero and Gmail tokens; replacing them.
  // After these, one per outside system, checked in that system's own client.
  "credentials.signIn",
  "credentials.use",
  "credentials.refresh",
  "calendar.push",
  // The dev project's database, which prod's documents are copied into.
  "devReplica.push",
  "email.send",
  "fileStorage.push",
  // The service that cuts out and trims a photo.
  "imageProcessing.push",
  "mail.process",
  // The PUBLIC copies of product photos: publishing one, and taking it down.
  "mediaStorage.push",
  "xero.push",
] as const;

/** Union type of every permission string in the catalog. */
export type Permission = typeof PERMISSIONS[number];

/** HTTP methods accepted by the runtime route manifest. */
export type RouteMethod = "get" | "post" | "put" | "delete" | "patch";

/** A single entry in the runtime route manifest — one per protected route. */
export interface RouteManifestEntry {
  method: RouteMethod;
  path: string;
  /** What the person must hold: every one of these. */
  needs: readonly Permission[];
  /** The named work the system does because of the request. The person need not hold what it uses. */
  server: readonly string[];
  operationId?: string;
}

/** Runtime route manifest — emitted by api-cloudrun at GET /permissions/manifest. */
export interface RouteManifest {
  version: string;
  permissions: readonly Permission[];
  routes: RouteManifestEntry[];
}

// ─── Where a permission applies: the `@organization` suffix ──────────────────
//
// A role's `permissions` is `string[]`, and each entry is either a BARE
// permission (`orders.read`: it applies everywhere) or a SUFFIXED one
// (`orders.read@organization`: it applies only at the organization nodes where
// the role is assigned). The role names the KIND of place; the assignment names
// the node. Decided 2026-12-14 (`api-cloudrun/.claude/plans/customer-access-scoping.md`,
// decision 24), replacing `scopes` on the role.
//
// 🔴 **Every reader of `role.permissions` goes through {@link parseRolePermission}.**
// A reader that compares strings itself either drops a suffixed entry as
// "unknown" (an alert) or — worse — treats `orders.read@organization` as if it
// were `orders.read`, which opens every customer's documents.

/**
 * The separator between a permission and where it applies — in a role's
 * `permissions` (`orders.read@organization`) and in a Typesense `accessible_to`
 * value (`orders.read@<node uid>`, `contact@<uid>`, `utils/access.ts`).
 *
 * `@` rather than core's usual `:` (`<collection>:<uid>`) on
 * purpose: ONE separator serves both the role string and the index value, so
 * the two cannot be spelled differently.
 */
export const PERMISSION_SCOPE_SEPARATOR = "@";

/** The one scope a role permission may name today. */
export const ORGANIZATION_SCOPE = "organization";

/**
 * The permissions that do something when held AT an organization node, and so
 * the only ones that may take the `@organization` suffix.
 *
 * ⚠️ A suffix on any other permission does nothing — no rule or route reads it
 * at a node — so {@link parseRolePermission} refuses it rather than let the
 * role editor offer a grant that grants nothing. Adding one here is a promise
 * that `manager/firestore.rules` and the API's scope resolver both honour it.
 *
 * ⚠️ **`as const` on a tuple is the core#43 construct**, so the type is
 * written out (`deno task check:declarations`).
 */
export const ORGANIZATION_PERMISSIONS: readonly [
  "orders.read",
  "fulfillment.read",
  "invoices.read",
  "users.invite",
  "roleGrants.read",
  "roleGrants.create",
  "roleGrants.delete",
] = [
  "orders.read",
  "fulfillment.read",
  "invoices.read",
  "users.invite",
  "roleGrants.read",
  "roleGrants.create",
  "roleGrants.delete",
] as const satisfies readonly Permission[];

/** A permission that may be held at an organization node. @see {@link ORGANIZATION_PERMISSIONS} */
export type OrganizationPermission = typeof ORGANIZATION_PERMISSIONS[number];

/** A permission held only at the nodes where its role is assigned: `orders.read@organization`. */
export type OrganizationScopedPermission = `${OrganizationPermission}@organization`;

/** Any string a role's `permissions` may legitimately carry. */
export type RolePermission = Permission | OrganizationScopedPermission;

/**
 * One parsed entry of a role's `permissions`.
 *
 * - `global` — a bare permission; it counts in `users.roles` (everywhere).
 * - `organization` — a suffixed one; it counts only on an organization row
 *   (`contacts[].roles`), at that node.
 *
 * 🔴 **The two never mix.** An `organization` entry never satisfies a check for
 * the bare permission, and a bare entry held at a node is NOT a node grant
 * (each place reads only its own half).
 */
export type ParsedRolePermission =
  | { scope: "global"; permission: Permission }
  | { scope: "organization"; permission: OrganizationPermission };

/**
 * The permissions only a machine may hold: a bot's role, or the server work a
 * request declares (api-cloudrun#1408).
 *
 * 🔴 **A person never receives one, whatever their roles say.** The API drops
 * them when it resolves a person's permissions, and that drop is the guarantee.
 * The role editor also refuses them, so nobody saves a grant that does nothing.
 * ⚠️ That refusal is the editor's, not `roleIssues`': `RoleSchema` reads stored
 * roles too, and a bot's stored role must hold these.
 *
 * ⚠️ Written out for the same reason as {@link ORGANIZATION_PERMISSIONS}
 * (core#43). The two lists never overlap.
 */
export const MACHINE_PERMISSIONS: readonly [
  "activities.create",
  "bookings.delete",
  "cacheGeocodes.update",
  "counters.allocate",
  "destinations.delete",
  "feedEntries.create",
  "feedEntries.update",
  "ledgers.update",
  "orderDocuments.update",
  "settings.read",
  "stock.update",
  "templates.publish",
  "threads.delete",
  "typesenseSync.update",
  "webhooks.update",
  "webshopProducts.update",
  "xeroSync.update",
  "credentials.signIn",
  "credentials.use",
  "credentials.refresh",
  "calendar.push",
  "devReplica.push",
  "email.send",
  "fileStorage.push",
  "imageProcessing.push",
  "mail.process",
  "mediaStorage.push",
  "xero.push",
] = [
  "activities.create",
  "bookings.delete",
  "cacheGeocodes.update",
  "counters.allocate",
  "destinations.delete",
  "feedEntries.create",
  "feedEntries.update",
  "ledgers.update",
  "orderDocuments.update",
  "settings.read",
  "stock.update",
  "templates.publish",
  "threads.delete",
  "typesenseSync.update",
  "webhooks.update",
  "webshopProducts.update",
  "xeroSync.update",
  "credentials.signIn",
  "credentials.use",
  "credentials.refresh",
  "calendar.push",
  "devReplica.push",
  "email.send",
  "fileStorage.push",
  "imageProcessing.push",
  "mail.process",
  "mediaStorage.push",
  "xero.push",
] as const satisfies readonly Permission[];

/** A permission only a machine may hold. @see {@link MACHINE_PERMISSIONS} */
export type MachinePermission = typeof MACHINE_PERMISSIONS[number];

const PERMISSION_SET: ReadonlySet<string> = new Set(PERMISSIONS);
const MACHINE_PERMISSION_SET: ReadonlySet<string> = new Set(MACHINE_PERMISSIONS);
const ORGANIZATION_PERMISSION_SET: ReadonlySet<string> = new Set(ORGANIZATION_PERMISSIONS);

/** Is `value` a cataloged permission? */
export function isPermission(value: string): value is Permission {
  return PERMISSION_SET.has(value);
}

/** Is `value` a permission only a machine may hold? */
export function isMachinePermission(value: string): value is MachinePermission {
  return MACHINE_PERMISSION_SET.has(value);
}

/** Is `value` a permission that may be held at an organization node? */
export function isOrganizationPermission(value: string): value is OrganizationPermission {
  return ORGANIZATION_PERMISSION_SET.has(value);
}

/**
 * Parse one entry of a role's `permissions` — the ONE reader of the suffix.
 *
 * Returns `null` for anything it cannot place: an uncataloged permission, a
 * suffix on a permission not in {@link ORGANIZATION_PERMISSIONS}, an unknown
 * scope, more than one separator, or an empty part. A caller REFUSES on `null`
 * (a grant check, the role editor's input) or reports it (permission
 * resolution) — it never guesses, and never falls back to the bare half.
 */
export function parseRolePermission(value: string): ParsedRolePermission | null {
  const at = value.indexOf(PERMISSION_SCOPE_SEPARATOR);
  if (at === -1) return isPermission(value) ? { scope: "global", permission: value } : null;
  const permission = value.slice(0, at);
  const scope = value.slice(at + 1);
  if (scope !== ORGANIZATION_SCOPE) return null;
  return isOrganizationPermission(permission) ? { scope: "organization", permission } : null;
}

/**
 * The one ENCODER of the suffix: `orders.read` → `orders.read@organization`.
 * The inverse of {@link parseRolePermission}'s `organization` arm.
 */
export function organizationScopedPermission<P extends OrganizationPermission>(
  permission: P,
): `${P}@organization` {
  return `${permission}${PERMISSION_SCOPE_SEPARATOR}${ORGANIZATION_SCOPE}` as `${P}@organization`;
}

/** Encode a parsed entry back to the string a role stores. Round-trips {@link parseRolePermission}. */
export function formatRolePermission(parsed: ParsedRolePermission): RolePermission {
  return parsed.scope === "global" ? parsed.permission : organizationScopedPermission(parsed.permission);
}
