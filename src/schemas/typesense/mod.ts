/**
 * Typesense collection schemas for CFS.
 *
 * These are configuration objects (not Zod schemas) describing
 * the shape of each Typesense collection for the Collections API.
 */
export type {
  GroupByAxis,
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
  BookingsInboundDocument,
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
export { bookingsInbound } from "./bookings-inbound.ts";
export { BOOKINGS_UNIFIED_SOURCES, bookingsUnified } from "./bookings-unified.ts";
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
  PULSE_COLLECTION,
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
import { bookingsInbound } from "./bookings-inbound.ts";
import { BOOKINGS_UNIFIED_SOURCES } from "./bookings-unified.ts";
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
  bookingsInbound,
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
  | "bookings-inbound"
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
 */
export const SEARCH_PERMISSION_BY_ALIAS: Partial<Record<TypesenseAlias, Permission>> = {
  "bookings": "bookings.search",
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
  "bookings-inbound": "receipts.search",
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
 * Derived, never restated: each ladder's permission is the one its live index
 * maps to in {@link SEARCH_PERMISSION_BY_ALIAS}. Built in W1 beside the live
 * map; api-cloudrun's scoped-key provisioning reads it once W2 rolls the
 * merged alias (`bookingsUnified`).
 */
export const BOOKINGS_LADDER_SEARCH_FILTERS: readonly BookingsLadderSearchFilter[] = BOOKINGS_UNIFIED_SOURCES.map(
  ({ ladder, config }) => {
    const permission = SEARCH_PERMISSION_BY_ALIAS[config.alias as TypesenseAlias];
    if (permission === undefined) throw new Error(`no search permission for "${config.alias}"`);
    return { ladder, permission, filter_by: `ladder:=${ladder}` };
  },
);
