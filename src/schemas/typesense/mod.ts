/**
 * Typesense collection schemas for CFS.
 *
 * These are configuration objects (not Zod schemas) describing
 * the shape of each Typesense collection for the Collections API.
 */
export type {
  GroupByAxis,
  SharedSynonymSet,
  TypesenseCollectionConfig,
  TypesenseDisplayDefaults,
  TypesenseField,
  TypesenseFieldType,
  TypesenseMultiWaySynonym,
  TypesenseOneWaySynonym,
  TypesenseSchema,
  TypesenseSynonym,
} from "./types.ts";

export {
  GroupByAxisSchema,
  isStrippedAtIndexTime,
  PERSON_NAMES_SYNONYM_SET,
  QUERY_BY_PREFIX,
  TypesenseFieldTypeEnum,
  TypesenseFieldSchema,
  TypesenseSchemaSchema,
  TypesenseDisplayDefaultsSchema,
  TypesenseCollectionConfigSchema,
  TypesenseMultiWaySynonymSchema,
  TypesenseOneWaySynonymSchema,
  TypesenseSynonymSchema,
  typesenseAddressFields,
  toWireSchema,
  toHashSchema,
} from "./types.ts";

export type {
  TypesenseAddressFields,
  BookingDocument,
  ChartOfAccountsDocument,
  CommentDocument,
  ContactDocument,
  DestinationDocument,
  FulfillmentDocument,
  InvoiceDocument,
  CreditNoteDocument,
  LocationDocument,
  OrderDocument,
  OrganizationDocument,
  OutOfServiceDocument,
  ProductDocument,
  ProductDocumentComponent,
  PurchaseBillDocument,
  PurchaseCreditDocument,
  PurchaseDocument,
  PurchaseReceiptDocument,
  StoreDocument,
  SupplierDocument,
  TagDocument,
  TemplateComponentDocument,
  TemplateDocument,
  TrackingCategoryDocument,
  UserDocument,
  WebshopProductDocument,
  WebshopProductDocumentComponent,
  TypesenseDocument,
  TypesenseDocumentMap,
} from "./documents.ts";

export { bookings } from "./bookings.ts";
export { cards } from "./cards.ts";
export { chartOfAccounts } from "./chart-of-accounts.ts";
export { comments } from "./comments.ts";
export { contacts } from "./contacts.ts";
export { destinations } from "./destinations.ts";
export { invoices } from "./invoices.ts";
export { creditNotes } from "./credit-notes.ts";
export { locations } from "./locations.ts";
export { orders } from "./orders.ts";
export { fulfillments } from "./fulfillments.ts";
export { organizations } from "./organizations.ts";
export { outOfService } from "./out-of-service.ts";
export { products } from "./products.ts";
export { purchases } from "./purchases.ts";
export { purchaseReceipts } from "./purchase-receipts.ts";
export { purchaseBills } from "./purchase-bills.ts";
export { purchaseCredits } from "./purchase-credits.ts";
export { stores } from "./stores.ts";
export { suppliers } from "./suppliers.ts";
export { tags } from "./tags.ts";
export { trackingCategories } from "./tracking-categories.ts";
export { templates } from "./templates.ts";
export { templateComponents } from "./template-components.ts";
export { threads } from "./threads.ts";
export { users } from "./users.ts";
export { webshopProducts } from "./webshop-products.ts";

// The sync pulse — one door for minting, parsing and counting a pulse doc id,
// so the writer (which holds a Firestore collection) and the manager (which
// holds a Typesense alias) cannot key it differently. See `pulse.ts`.
export {
  ALERTS_PULSE_DOC_ID,
  ALERTS_PULSE_KEY,
  PULSE_COLLECTION,
  PULSE_COLLECTION_NEXT,
  PULSE_TOKEN_FIELD,
  pulseCollectionForAlias,
  pulseCollectionOf,
  pulseDocId,
  pulseDocIdForDocument,
  pulseShardIds,
  pulseShardsFor,
} from "./pulse.ts";

import type { Permission } from "../permissions.ts";
import type { TypesenseCollectionConfig } from "./types.ts";
import { bookings } from "./bookings.ts";
import type { BookingLadderType } from "../transaction.ts";
import { cards } from "./cards.ts";
import { chartOfAccounts } from "./chart-of-accounts.ts";
import { comments } from "./comments.ts";
import { contacts } from "./contacts.ts";
import { destinations } from "./destinations.ts";
import { invoices } from "./invoices.ts";
import { creditNotes } from "./credit-notes.ts";
import { locations } from "./locations.ts";
import { orders } from "./orders.ts";
import { fulfillments } from "./fulfillments.ts";
import { organizations } from "./organizations.ts";
import { outOfService } from "./out-of-service.ts";
import { products } from "./products.ts";
import { purchases } from "./purchases.ts";
import { purchaseReceipts } from "./purchase-receipts.ts";
import { purchaseBills } from "./purchase-bills.ts";
import { purchaseCredits } from "./purchase-credits.ts";
import { stores } from "./stores.ts";
import { suppliers } from "./suppliers.ts";
import { tags } from "./tags.ts";
import { trackingCategories } from "./tracking-categories.ts";
import { templates } from "./templates.ts";
import { templateComponents } from "./template-components.ts";
import { threads } from "./threads.ts";
import { users } from "./users.ts";
import { webshopProducts } from "./webshop-products.ts";

const allSchemas: TypesenseCollectionConfig[] = [
  bookings,
  cards,
  chartOfAccounts,
  comments,
  contacts,
  destinations,
  invoices,
  creditNotes,
  locations,
  orders,
  fulfillments,
  organizations,
  outOfService,
  products,
  purchases,
  purchaseBills,
  purchaseCredits,
  purchaseReceipts,
  stores,
  suppliers,
  tags,
  templates,
  templateComponents,
  threads,
  trackingCategories,
  users,
  webshopProducts,
];

/** Union of all Typesense collection alias names. */
export type TypesenseAlias =
  | "bookings"
  | "cards"
  | "chart-of-accounts"
  | "comments"
  | "contacts"
  | "destinations"
  | "invoices"
  | "credit-notes"
  | "locations"
  | "orders"
  | "fulfillments"
  | "organizations"
  | "out-of-service"
  | "products"
  | "purchases"
  | "purchase-bills"
  | "purchase-credits"
  | "purchase-receipts"
  | "stores"
  | "suppliers"
  | "tags"
  | "templates"
  | "template-components"
  | "threads"
  | "tracking-categories"
  | "users"
  | "webshop-products";

/** All Typesense collection configs keyed by alias. */
export const typesenseSchemas: Record<TypesenseAlias, TypesenseCollectionConfig> =
  Object.fromEntries(allSchemas.map((s) => [s.alias, s])) as Record<TypesenseAlias, TypesenseCollectionConfig>;

/** Firestore collection names that are actively synced to Typesense (enabled !== false). */
export const typesenseEnabledCollections: Set<string> = new Set(
  allSchemas
    // No `!== ""` clause: `firestoreCollection` is a `CollectionName`, so an
    // empty mapping is unrepresentable rather than filtered. The compiler
    // flagged the old clause as a comparison with no overlap the moment that
    // type landed, which is the tightening paying for itself immediately.
    .filter((s) => s.enabled !== false)
    .map((s) => s.firestoreCollection),
);

/**
 * Look up the default sorting field for a Typesense collection. Returns
 * `null` when the alias is unknown or the config does not declare one.
 */
export function getDefaultSortingField(alias: string): string | null {
  const config = typesenseSchemas[alias as TypesenseAlias];
  return config?.schema.default_sorting_field ?? null;
}

/**
 * Default sort direction for a Typesense collection's default sorting field.
 * Numeric types (`int32`, `int64`, `float`) sort descending (recent/large
 * first); everything else sorts ascending. Returns `null` when the collection
 * has no default sorting field.
 */
export function getDefaultSortDirection(alias: string): "asc" | "desc" | null {
  const config = typesenseSchemas[alias as TypesenseAlias];
  const sortField = config?.schema.default_sorting_field;
  if (!sortField) return null;
  const field = config.schema.fields.find((f) => f.name === sortField);
  if (!field) return null;
  if (field.type === "int32" || field.type === "int64" || field.type === "float") {
    return "desc";
  }
  return "asc";
}

/**
 * Resolve a Firestore collection name (singular or plural) to its Typesense
 * alias. Returns `null` when no matching Typesense collection exists.
 */
export function getSearchAlias(collection: string): string | null {
  const direct = typesenseSchemas[collection as TypesenseAlias];
  if (direct) return direct.alias;
  const match = allSchemas.find((s) => s.firestoreCollection === collection);
  return match?.alias ?? null;
}

/**
 * Maps each Typesense alias to its `.search` RBAC permission.
 *
 * Used by the drift-guard test (every enabled alias must map to a cataloged
 * permission) and by the api-cloudrun scoped-key minter (resolve which parent
 * key to derive a user's scoped key from per granted `.search` permission).
 *
 * ⚠️ **Every alias is mapped, `enabled: false` included.** An earlier
 * docblock claimed disabled aliases were omitted and named `bookings` as one;
 * `bookings` has been enabled for some time, `threads` is the only disabled
 * config, and it is mapped like the rest. (No count here on purpose — count the
 * keys against `allSchemas` rather than trusting a number in prose.) A `Partial` record
 * that happens to be total is fine; a comment asserting a gap that does not
 * exist is what sends the next reader looking for a fallback path.
 *
 * 🔴 **Except `bookings`, which is deliberately NOT here.** It holds both
 * ladders (W2 C13, ruling 233), so no single permission may read it whole: a
 * key minted from an entry here would be UNFILTERED and show a
 * `bookings.search` holder every purchase's bookings. Its permissions, each
 * with the `filter_by` its key must embed, are {@link BOOKINGS_LADDER_SEARCH_FILTERS}.
 */
export const SEARCH_PERMISSION_BY_ALIAS: Partial<Record<TypesenseAlias, Permission>> = {
  "cards": "cards.search",
  "chart-of-accounts": "chartOfAccounts.search",
  "comments": "comments.search",
  "contacts": "contacts.search",
  "destinations": "destinations.search",
  "invoices": "invoices.search",
  "credit-notes": "creditNotes.search",
  "locations": "locations.search",
  "orders": "orders.search",
  "fulfillments": "fulfillment.search",
  "organizations": "organizations.search",
  "out-of-service": "outOfService.search",
  "products": "products.search",
  // One verb per supplier-side ROLE (one-document-model 6e-0d1, ruling 48), as
  // each receivable role has its own: a bill or credit carries money the
  // purchase's readers need not hold (ruling 158).
  "purchases": "purchases.search",
  "purchase-bills": "bills.search",
  "purchase-credits": "supplierCredits.search",
  // A purchase's custody documents share ONE verb, as their reads share
  // `receipts.read` (one-document-model 7a, C13) — the twin of the outbound
  // pair's `fulfillment.search` / `bookings.search`, folded into one because
  // the supplier side has one custody role.
  "purchase-receipts": "receipts.search",
  "stores": "stores.search",
  "suppliers": "suppliers.search",
  "tags": "tags.search",
  "templates": "templates.search",
  // Components route through the template system — reuse templates.search rather
  // than minting a new RBAC verb (components are not a separate permission scope).
  "template-components": "templates.search",
  "threads": "threads.search",
  "tracking-categories": "trackingCategories.search",
  "users": "users.search",
  "webshop-products": "webshopProducts.search",
};

/**
 * The ROW-SCOPED indexes: every row carries `accessible_to` (encoded only by
 * `encodeAccessibleTo`, `utils/access.ts`), and a customer searches them ONLY
 * through the API's server route, which adds the caller's
 * `filter_by: accessible_to:=[…]` and names {@link CUSTOMER_SEARCH_FIELDS} as
 * `include_fields`. Every other index is WHOLE: anyone holding its `.search`
 * permission sees every row.
 *
 * 🔴 **One index, two paths.** These aliases keep their staff entries in
 * {@link SEARCH_PERMISSION_BY_ALIAS} — staff search them through a browser key
 * as before. What keeps that safe is that a whole-index `.search` permission of
 * a row-scoped alias is STAFF-ONLY: `RoleSchema` refuses one on a role with
 * `staff: false` (`checkRole`, `role.ts`), and no `.search` is in
 * `ORGANIZATION_PERMISSIONS`, so `@organization` cannot be put on one.
 *
 * Plan: `api-cloudrun/.claude/plans/customer-access-scoping.md`, *Row-scoped search*.
 */
export const ROW_SCOPED_ALIASES: readonly ["orders", "invoices", "fulfillments"] = [
  "orders",
  "invoices",
  "fulfillments",
] as const satisfies readonly TypesenseAlias[];

/** One of {@link ROW_SCOPED_ALIASES}. */
export type RowScopedAlias = typeof ROW_SCOPED_ALIASES[number];

/**
 * The whole-index `.search` permissions of the {@link ROW_SCOPED_ALIASES} —
 * staff-only, which `RoleSchema`'s refine enforces. Derived from
 * {@link SEARCH_PERMISSION_BY_ALIAS}, so the two cannot name different verbs.
 */
export const ROW_SCOPED_SEARCH_PERMISSIONS: readonly Permission[] = ROW_SCOPED_ALIASES.map((alias) => {
  const permission = SEARCH_PERMISSION_BY_ALIAS[alias];
  if (permission === undefined) throw new Error(`row-scoped alias "${alias}" has no .search permission`);
  return permission;
});

/**
 * **What a CUSTOMER's search returns, per row-scoped alias** — passed verbatim
 * as `include_fields` by the API's customer search route. An ALLOWLIST, not a
 * list of exclusions: staff columns are joined at index time (a staff name, a
 * contact's `alternate_names`, derived warehouse state), so a new staff column
 * must not reach customers by default.
 *
 * 🔴 **Leaves only, never a parent object.** `include_fields` on `destinations`
 * returns every child, `alternate_names` included, so a parent would leak what
 * an exact-name check passes. `tests/typesenseFieldCoverage.test.ts` refuses an
 * entry that is not a declared non-object field of its alias, or that is or
 * sits above a staff-only field.
 *
 * ⚠️ **`accessible_to` is never listed**: results must not reveal who else can
 * read a record.
 */
export const CUSTOMER_SEARCH_FIELDS: Readonly<Record<RowScopedAlias, readonly string[]>> = {
  orders: [
    "uid",
    "number",
    "status",
    "subject",
    "reference",
    "counterparty.uid",
    "counterparty.name",
    "dates.delivery_start_fs",
    "dates.delivery_end_fs",
    "dates.collection_start_fs",
    "dates.collection_end_fs",
    "deliveries",
    "pickups",
    "totals.total_cents",
    "created_at",
    "updated_at",
  ],
  invoices: [
    "uid",
    "number",
    "status",
    "number_orders",
    "subject",
    "reference",
    "counterparty.uid",
    "counterparty.name",
    "totals.total_cents",
    "totals.amount_due_cents",
    "date_fs",
    "due_date_fs",
    "created_at",
    "updated_at",
  ],
  fulfillments: [
    "uid",
    "number",
    "status",
    "subject",
    "reference",
    "counterparty.uid",
    "counterparty.name",
    "dates.delivery_start_fs",
    "dates.delivery_end_fs",
    "dates.collection_start_fs",
    "dates.collection_end_fs",
    "deliveries",
    "pickups",
    "created_at",
    "updated_at",
  ],
};

/**
 * Fields of the row-scoped indexes a customer may NEVER receive: staff names,
 * joined contact data customers cannot otherwise read, derived warehouse state,
 * and the access field itself. Checked against {@link CUSTOMER_SEARCH_FIELDS}
 * (an entry may not be one, nor sit above one).
 *
 * The two actor names are no longer indexed. They stay listed so that adding one
 * back cannot reach a customer.
 */
export const CUSTOMER_HIDDEN_SEARCH_FIELDS: readonly string[] = [
  "created_by.name",
  "updated_by.name",
  "destinations.delivery.contact.alternate_names",
  "destinations.collection.contact.alternate_names",
  "has_conflicts",
  "destinations.pick_bucket",
  "accessible_to",
];

/** One ladder's slice of the one bookings index, as a scoped search key sees it. */
export interface BookingsLadderSearchFilter {
  ladder: BookingLadderType;
  /** The `.search` permission whose scoped key embeds {@link filter_by}. */
  permission: Permission;
  /** The `filter_by` the key embeds, so a holder sees only this ladder's rows. */
  filter_by: string;
}

/**
 * **Which `.search` permission sees which ladder of the one bookings index**
 * (custody-unification ruling 239 as revised by 290). The scoped key minted
 * for each permission embeds its `filter_by`: `bookings.search` sees the
 * outbound rows and `receipts.search` the inbound ones, exactly the rows each
 * sees today across two indexes.
 *
 * The ONLY source of the `bookings` alias's permissions: it is absent from
 * {@link SEARCH_PERMISSION_BY_ALIAS} on purpose. `receipts.search` is the same
 * verb the purchase's receipts are searched with (`purchase-receipts`): the
 * supplier side has one custody role.
 */
export const BOOKINGS_LADDER_SEARCH_FILTERS: readonly BookingsLadderSearchFilter[] = [
  { ladder: "outbound", permission: "bookings.search", filter_by: "ladder:=outbound" },
  { ladder: "inbound", permission: "receipts.search", filter_by: "ladder:=inbound" },
];
