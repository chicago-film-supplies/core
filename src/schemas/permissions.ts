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

  // Saved org statements (`statement-documents`) — the `quotes.*` set verb for
  // verb, because the two collections are the same thing one level up: a
  // rendered customer document, saved by an explicit operator action, addressed
  // by `{parent uid}:v{N}`, soft-deleted and restorable.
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
  "dateHelpers.read",
  "destinations.read",
  "destinations.search",
  // ⚠️ **The FIRST write verb on this collection, and it is narrow on purpose.**
  // A destination is created only as a side effect of an order write
  // (`findOrCreateDestination` is a global address-book dedupe), so there is no
  // `destinations.create` and no `destinations.delete` — the merge verb is an
  // operator SCRIPT, not a route. This one covers the re-parent: hanging a unit
  // under a property, or returning it to the root.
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
  // (ruling 158). `update` covers edit, void and the Xero push, as
  // `invoices.update` does.
  "bills.create",
  "bills.read",
  "bills.update",
  "bills.delete",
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
  "users.assignRoles",

  "roles.read",
  "roles.edit",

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
] as const;

/** Union type of every permission string in the catalog. */
export type Permission = typeof PERMISSIONS[number];

/** HTTP methods accepted by the runtime route manifest. */
export type RouteMethod = "get" | "post" | "put" | "delete" | "patch";

/** A single entry in the runtime route manifest — one per protected route. */
export interface RouteManifestEntry {
  method: RouteMethod;
  path: string;
  permission: Permission;
  operationId?: string;
}

/** Runtime route manifest — emitted by api-cloudrun at GET /permissions/manifest. */
export interface RouteManifest {
  version: string;
  permissions: readonly Permission[];
  routes: RouteManifestEntry[];
}
