/**
 * Feed entry — Firestore collection: `feed-entries`.
 *
 * ONE entry per ACTION, written in the same write as the change it records:
 * what was done, by whom, about which records. A job then adds, per document
 * written, what changed ({@link FeedRecordingType}). It replaces the per-document `activities` rows (`./activity.ts`),
 * which stay untouched until the manager's feed moves over (plan
 * `api-cloudrun/.claude/plans/one-activity-feed.md`, Phase 4).
 *
 * ## It is a record, never a trigger
 *
 * Nothing reads an entry to decide what to do. An entry is a `create` of a
 * freshly minted id, so writing one reads nothing and adds nothing to the
 * transaction's lock set; a writer that read a sequence number or a "last entry"
 * document to write one would turn every action into a hot-doc race.
 *
 * ## No stored names, and no stored access decision
 *
 * - `actor` carries no name, as an `ActorRef` carries none: a stored staff name
 *   is what customers must never see. It is not an `ActorRef` because it also
 *   states the actor's kind and contact. Whether the actor was staff is DERIVED as of
 *   `at` from the actor's `role_history` and the role's immutable `staff` flag,
 *   so someone who leaves CFS stays staff on what they did as staff.
 * - Who may read an entry is worked out when it is INDEXED, by
 *   `entryAccessibleTo` (`@cfs/core/utils/feed`). Storing it would freeze an
 *   access decision into a record that outlives it.
 *
 * ## Kept for good
 *
 * No expiry (owner, 2026-12-30). Entries hold customers' old names, emails and
 * phones, so erasing a person must reach the entries about their contact.
 *
 * @module
 */
import { z } from "zod";
import { FirestoreTimestamp, type FirestoreTimestampType } from "./common.ts";
import { AnyUid, FirestoreId } from "./_uid.ts";
import { chicagoInstant } from "./_datetime.ts";
import type { Permission } from "./permissions.ts";
import {
  ACTIVITY_READ_PERMISSION_BY_COLLECTION,
  ActivityChange,
  type ActivityChangeType,
  type ActorKind,
  ActorKindEnum,
} from "./activity.ts";
import type { CollectionName } from "./mod.ts";

/**
 * Collections an entry's `about` can name.
 *
 * ⚠️ **A closed list, and deliberately not `CollectionName`**, for the reasons
 * `ACTIVITY_SUBJECT_COLLECTIONS` (`./activity.ts`) gives: the registry carries
 * collections that can never be a subject, and a closed list is the only form
 * that validates at runtime. It is that list, plus the collections whose
 * documents name nobody (`locations`, `stores`, `destinations`, `units`, `users`,
 * `roles` …), where the feed is the only record of who changed them.
 */
export const FEED_SUBJECT_COLLECTIONS: readonly [
  "cards",
  "chart-of-accounts",
  "comments",
  "contacts",
  "credit-notes",
  "department-types",
  "destinations",
  "files",
  "fulfillments",
  "holiday-definitions",
  "invoices",
  "lists",
  "location-types",
  "locations",
  "name-synonyms",
  "orders",
  "organizations",
  "out-of-service",
  "price-formulas",
  "products",
  "purchase-bills",
  "purchase-credits",
  "purchase-receipts",
  "purchases",
  "recurrences",
  "roles",
  "settings",
  "settlements",
  "stores",
  "suppliers",
  "tags",
  "taxes-classes",
  "taxes-codes",
  "taxes-rates",
  "template-components",
  "templates",
  "templates-versions",
  "threads",
  "tracking-categories",
  "transactions",
  "units",
  "users",
] = [
  "cards",
  "chart-of-accounts",
  "comments",
  "contacts",
  "credit-notes",
  "department-types",
  "destinations",
  "files",
  "fulfillments",
  "holiday-definitions",
  "invoices",
  "lists",
  "location-types",
  "locations",
  "name-synonyms",
  "orders",
  "organizations",
  "out-of-service",
  "price-formulas",
  "products",
  "purchase-bills",
  "purchase-credits",
  "purchase-receipts",
  "purchases",
  "recurrences",
  "roles",
  "settings",
  "settlements",
  "stores",
  "suppliers",
  "tags",
  "taxes-classes",
  "taxes-codes",
  "taxes-rates",
  "template-components",
  "templates",
  "templates-versions",
  "threads",
  "tracking-categories",
  "transactions",
  "units",
  "users",
];
/** A collection a feed entry can be about. */
export type FeedSubjectCollection = typeof FEED_SUBJECT_COLLECTIONS[number];
/** Zod schema for {@link FeedSubjectCollection}. */
export const FeedSubjectCollectionEnum: z.ZodType<FeedSubjectCollection> = z.enum(FEED_SUBJECT_COLLECTIONS);

/**
 * The permission that reads each subject collection's documents.
 *
 * `entryAccessibleTo` puts it into every value of an entry's `accessible_to`,
 * so staff holding `orders.read` but not `invoices.read` do not match an entry
 * about an invoice. Not derivable from the collection name (`./activity.ts`
 * records the two it gets wrong), so it is a map, total by type. A file has no
 * permission of its own: it is read under the record it hangs from.
 */
export const FEED_READ_PERMISSION_BY_COLLECTION: Readonly<
  Record<Exclude<FeedSubjectCollection, "files">, Permission>
> = {
  ...ACTIVITY_READ_PERMISSION_BY_COLLECTION,
  "destinations": "destinations.read",
  "location-types": "locationTypes.read",
  "locations": "locations.read",
  "name-synonyms": "nameSynonyms.read",
  "price-formulas": "priceFormulas.read",
  "roles": "roles.read",
  "stores": "stores.read",
  // A draft and its published versions share the family's permission.
  "templates-versions": "templates.read",
  "units": "units.read",
  "users": "users.read",
  // `manager/firestore.rules` opens the settings to whoever may bill from them.
  // `settings.read` is machine-only, so stamped here it would reach nobody.
  "settings": "invoices.update",
};

/**
 * Every feed action id.
 *
 * 🔴 **An action id IS the transaction id of the write that records it**, where
 * one exists, so the feed and the propagation record join on one string and a
 * change has one name. A change made inside another transaction takes THAT
 * transaction's id: role rows changed in an organization save are
 * `update-organization` entries, never a separate action.
 *
 * `repair-records` is the one id with no transaction: it names every write a
 * repair script makes ({@link FEED_REPAIR_ACTION}).
 *
 * `tests/feed.test.ts` asserts this tuple equals {@link FEED_ACTIONS}' keys in
 * both directions, and that every other id is a declared transaction. Written out
 * rather than `as const`, which JSR's declaration emit gets wrong (core#43).
 */
export const FEED_ACTION_IDS: readonly [
  "create-organization",
  "update-organization",
  "reparent-organization",
  "merge-organization",
  "create-contact",
  "update-contact",
  "merge-contact",
  "create-user",
  "register-user",
  "update-user",
  "delete-user",
  "complete-registration",
  "claim-contact",
  "create-role",
  "update-role",
  "rename-role",
  "delete-role",
  "assign-user-roles",
  "clear-factors",
  "create-order",
  "update-order",
  "reopen-order",
  "extend-rental",
  "undo-extend-rental",
  "finalize-order",
  "resync-order-tax",
  "recompute-order-bookings",
  "reconcile-order-from-invoices",
  "update-booking",
  "bulk-fulfillment-bookings",
  "cross-order-bookings",
  "update-fulfillment-items",
  "update-fulfillment-destinations",
  "create-fulfillment-exchange",
  "reset-fulfillment",
  "reconcile-fulfillment-cards",
  "create-purchase",
  "update-purchase",
  "extend-subrent",
  "undo-extend-subrent",
  "finalize-purchase",
  "reconcile-purchase-from-bills",
  "update-inbound-booking",
  "cross-receipt-bookings",
  "update-receipt-items",
  "update-receipt-destinations",
  "create-receipt-exchange",
  "reset-receipt",
  "create-invoice",
  "update-invoice",
  "resync-invoice",
  "create-purchase-bill",
  "update-purchase-bill",
  "resync-purchase-bill",
  "void-invoice",
  "void-invoice-from-xero",
  "void-invoice-from-cancel",
  "void-invoice-from-edit",
  "create-settlement",
  "reverse-settlement",
  "close-invoice",
  "sync-xero-settlement",
  "create-credit-note",
  "import-credit-note-from-xero",
  "create-purchase-credit",
  "void-purchase-credit",
  "allocate-credit-note",
  "void-credit-note",
  "void-credit-note-from-xero",
  "record-credit-note-refund",
  "reverse-credit-note-refund",
  "sync-xero-credit-note-refunds",
  "create-product",
  "update-product",
  "create-units",
  "update-unit",
  "create-transaction",
  "update-transaction",
  "reverse-transaction",
  "reclass-stock",
  "reverse-stock-reclass",
  "create-store-transfer",
  "create-out-of-service-record",
  "update-out-of-service-record",
  "reclassify-out-of-service-record",
  "create-location",
  "update-location",
  "set-location-product-default",
  "create-location-type",
  "update-location-type",
  "create-store",
  "update-store",
  "create-destination",
  "reparent-destination",
  "merge-destination",
  "create-supplier",
  "update-supplier",
  "create-card",
  "update-card",
  "update-card-scope-following",
  "update-card-scope-all",
  "delete-card",
  "delete-card-scope-this",
  "delete-card-scope-following",
  "delete-card-scope-all",
  "create-recurrence",
  "update-recurrence",
  "delete-recurrence",
  "materialize-horizon",
  "create-list",
  "update-list",
  "delete-list",
  "update-thread",
  "create-comment",
  "update-comment",
  "delete-comment",
  "react-to-comment",
  "create-template",
  "manage-draft",
  "publish-template",
  "create-tax-code",
  "update-tax-code",
  "create-tax-rate",
  "update-tax-rate",
  "create-tax-class",
  "update-tax-class",
  "create-price-formula",
  "update-price-formula",
  "update-pricing-settings",
  "update-billing-settings",
  "update-file-settings",
  "create-holiday-definition",
  "update-holiday-definition",
  "delete-holiday-definition",
  "regenerate-holiday-dates",
  "create-department-type",
  "update-department-type",
  "create-tag",
  "update-tag",
  "delete-tag",
  "create-tracking-category",
  "update-tracking-category",
  "create-name-synonym",
  "update-name-synonym",
  "delete-name-synonym",
  "update-chart-of-accounts",
  "sync-chart-of-accounts",
  "create-file",
  "share-file",
  "unshare-file",
  "move-file",
  "delete-file",
  "restore-file",
  "request-file-purge",
  "update-image",
  "reorder-images",
  "copy-image",
  "repair-records",
] = [
  "create-organization",
  "update-organization",
  "reparent-organization",
  "merge-organization",
  "create-contact",
  "update-contact",
  "merge-contact",
  "create-user",
  "register-user",
  "update-user",
  "delete-user",
  "complete-registration",
  "claim-contact",
  "create-role",
  "update-role",
  "rename-role",
  "delete-role",
  "assign-user-roles",
  "clear-factors",
  "create-order",
  "update-order",
  "reopen-order",
  "extend-rental",
  "undo-extend-rental",
  "finalize-order",
  "resync-order-tax",
  "recompute-order-bookings",
  "reconcile-order-from-invoices",
  "update-booking",
  "bulk-fulfillment-bookings",
  "cross-order-bookings",
  "update-fulfillment-items",
  "update-fulfillment-destinations",
  "create-fulfillment-exchange",
  "reset-fulfillment",
  "reconcile-fulfillment-cards",
  "create-purchase",
  "update-purchase",
  "extend-subrent",
  "undo-extend-subrent",
  "finalize-purchase",
  "reconcile-purchase-from-bills",
  "update-inbound-booking",
  "cross-receipt-bookings",
  "update-receipt-items",
  "update-receipt-destinations",
  "create-receipt-exchange",
  "reset-receipt",
  "create-invoice",
  "update-invoice",
  "resync-invoice",
  "create-purchase-bill",
  "update-purchase-bill",
  "resync-purchase-bill",
  "void-invoice",
  "void-invoice-from-xero",
  "void-invoice-from-cancel",
  "void-invoice-from-edit",
  "create-settlement",
  "reverse-settlement",
  "close-invoice",
  "sync-xero-settlement",
  "create-credit-note",
  "import-credit-note-from-xero",
  "create-purchase-credit",
  "void-purchase-credit",
  "allocate-credit-note",
  "void-credit-note",
  "void-credit-note-from-xero",
  "record-credit-note-refund",
  "reverse-credit-note-refund",
  "sync-xero-credit-note-refunds",
  "create-product",
  "update-product",
  "create-units",
  "update-unit",
  "create-transaction",
  "update-transaction",
  "reverse-transaction",
  "reclass-stock",
  "reverse-stock-reclass",
  "create-store-transfer",
  "create-out-of-service-record",
  "update-out-of-service-record",
  "reclassify-out-of-service-record",
  "create-location",
  "update-location",
  "set-location-product-default",
  "create-location-type",
  "update-location-type",
  "create-store",
  "update-store",
  "create-destination",
  "reparent-destination",
  "merge-destination",
  "create-supplier",
  "update-supplier",
  "create-card",
  "update-card",
  "update-card-scope-following",
  "update-card-scope-all",
  "delete-card",
  "delete-card-scope-this",
  "delete-card-scope-following",
  "delete-card-scope-all",
  "create-recurrence",
  "update-recurrence",
  "delete-recurrence",
  "materialize-horizon",
  "create-list",
  "update-list",
  "delete-list",
  "update-thread",
  "create-comment",
  "update-comment",
  "delete-comment",
  "react-to-comment",
  "create-template",
  "manage-draft",
  "publish-template",
  "create-tax-code",
  "update-tax-code",
  "create-tax-rate",
  "update-tax-rate",
  "create-tax-class",
  "update-tax-class",
  "create-price-formula",
  "update-price-formula",
  "update-pricing-settings",
  "update-billing-settings",
  "update-file-settings",
  "create-holiday-definition",
  "update-holiday-definition",
  "delete-holiday-definition",
  "regenerate-holiday-dates",
  "create-department-type",
  "update-department-type",
  "create-tag",
  "update-tag",
  "delete-tag",
  "create-tracking-category",
  "update-tracking-category",
  "create-name-synonym",
  "update-name-synonym",
  "delete-name-synonym",
  "update-chart-of-accounts",
  "sync-chart-of-accounts",
  "create-file",
  "share-file",
  "unshare-file",
  "move-file",
  "delete-file",
  "restore-file",
  "request-file-purge",
  "update-image",
  "reorder-images",
  "copy-image",
  "repair-records",
];

/** One feed action id. */
export type FeedAction = typeof FEED_ACTION_IDS[number];
/** Zod schema for {@link FeedAction}. */
export const FeedActionEnum: z.ZodType<FeedAction> = z.enum(FEED_ACTION_IDS);

/** The action a repair script's writes are recorded under: it corrected a value somebody could see. */
export const FEED_REPAIR_ACTION = "repair-records" as const;

/** One row of {@link FEED_ACTIONS}. */
export interface FeedActionDefinition {
  /** Plain past-tense wording, for the headline: "changed an organization". */
  wording: string;
  /**
   * The collection of the entry's MAIN record, whose read permission the
   * headline needs ({@link feedSubjectOf}).
   *
   * - **A list** where one action runs on several: a settlement writer serves
   *   invoices and supplier bills under one id, and a bill's readers are not an
   *   invoice's. The one the entry is about decides.
   * - **`null`** where any record can be the main one: a file, which hangs from a
   *   record of any kind, and a repair. The first `about` decides.
   */
  subject: FeedSubjectCollection | readonly FeedSubjectCollection[] | null;
}

const BILLING_SUBJECTS: readonly FeedSubjectCollection[] = ["invoices", "purchase-bills"];
const CREDIT_SUBJECTS: readonly FeedSubjectCollection[] = ["credit-notes", "purchase-credits"];
// A draft's own saves write its version alone, which does not say which kind of family it is.
const TEMPLATE_SUBJECTS: readonly FeedSubjectCollection[] = ["templates", "template-components", "templates-versions"];

/**
 * Every action, keyed by id. `Readonly<Record<FeedAction, …>>` makes an id with
 * no row a type error; the both-ways test makes a row with no id one. There is
 * no per-action read permission: it is read from the subject collection
 * ({@link FEED_READ_PERMISSION_BY_COLLECTION}).
 */
export const FEED_ACTIONS: Readonly<Record<FeedAction, FeedActionDefinition>> = {
  // Organizations, people and access
  "create-organization": { wording: "created an organization", subject: "organizations" },
  "update-organization": { wording: "changed an organization", subject: "organizations" },
  "reparent-organization": { wording: "moved an organization", subject: "organizations" },
  "merge-organization": { wording: "merged two organizations", subject: "organizations" },
  "create-contact": { wording: "created a contact", subject: "contacts" },
  "update-contact": { wording: "changed a contact", subject: "contacts" },
  "merge-contact": { wording: "merged two contacts", subject: "contacts" },
  "create-user": { wording: "created a login", subject: "users" },
  "register-user": { wording: "registered a login", subject: "users" },
  "update-user": { wording: "changed a login", subject: "users" },
  "delete-user": { wording: "deleted a login", subject: "users" },
  "complete-registration": { wording: "registered and linked a login", subject: "users" },
  // ⚠️ An action whose noun is not its subject, deliberately: the entry
  // records a LOGIN's grants opening, and the subject sets the read permission.
  // `contacts.read` would show a login's access to everyone who reads contacts.
  "claim-contact": { wording: "linked a login to a contact", subject: "users" },
  "create-role": { wording: "created a role", subject: "roles" },
  "update-role": { wording: "changed a role", subject: "roles" },
  "rename-role": { wording: "renamed a role", subject: "roles" },
  "delete-role": { wording: "deleted a role", subject: "roles" },
  "assign-user-roles": { wording: "changed someone's roles", subject: "users" },
  "clear-factors": { wording: "cleared someone's sign-in factors", subject: "users" },
  // Orders and fulfillments
  "create-order": { wording: "created an order", subject: "orders" },
  "update-order": { wording: "changed an order", subject: "orders" },
  "reopen-order": { wording: "reopened an order", subject: "orders" },
  "extend-rental": { wording: "extended a rental", subject: "orders" },
  "undo-extend-rental": { wording: "undid a rental extension", subject: "orders" },
  "finalize-order": { wording: "updated an order's progress", subject: "orders" },
  "resync-order-tax": { wording: "updated an order's taxes", subject: "orders" },
  "recompute-order-bookings": { wording: "recalculated an order's bookings", subject: "orders" },
  "reconcile-order-from-invoices": { wording: "brought an order's fulfillment in line with its invoices", subject: "orders" },
  "update-booking": { wording: "moved gear on a fulfillment", subject: "fulfillments" },
  "bulk-fulfillment-bookings": { wording: "moved gear on a fulfillment", subject: "fulfillments" },
  "cross-order-bookings": { wording: "moved gear on several fulfillments", subject: "fulfillments" },
  "update-fulfillment-items": { wording: "changed a fulfillment's items", subject: "fulfillments" },
  "update-fulfillment-destinations": { wording: "changed a fulfillment's destinations", subject: "fulfillments" },
  "create-fulfillment-exchange": { wording: "exchanged gear on a fulfillment", subject: "fulfillments" },
  "reset-fulfillment": { wording: "reset a fulfillment to its order", subject: "fulfillments" },
  "reconcile-fulfillment-cards": { wording: "updated a fulfillment's cards", subject: "fulfillments" },
  // Purchases and receipts
  "create-purchase": { wording: "created a purchase", subject: "purchases" },
  "update-purchase": { wording: "changed a purchase", subject: "purchases" },
  "extend-subrent": { wording: "extended a subrent", subject: "purchases" },
  "undo-extend-subrent": { wording: "undid a subrent extension", subject: "purchases" },
  "finalize-purchase": { wording: "updated a purchase's progress", subject: "purchases" },
  "reconcile-purchase-from-bills": { wording: "brought a purchase's receipt in line with its bills", subject: "purchases" },
  "update-inbound-booking": { wording: "moved gear on a receipt", subject: "purchase-receipts" },
  "cross-receipt-bookings": { wording: "moved gear on several receipts", subject: "purchase-receipts" },
  "update-receipt-items": { wording: "changed a receipt's items", subject: "purchase-receipts" },
  "update-receipt-destinations": { wording: "changed a receipt's destinations", subject: "purchase-receipts" },
  "create-receipt-exchange": { wording: "exchanged gear on a receipt", subject: "purchase-receipts" },
  "reset-receipt": { wording: "reset a receipt to its purchase", subject: "purchase-receipts" },
  // Billing
  "create-invoice": { wording: "created an invoice", subject: "invoices" },
  "update-invoice": { wording: "changed an invoice", subject: "invoices" },
  "resync-invoice": { wording: "updated an invoice from its orders", subject: "invoices" },
  "create-purchase-bill": { wording: "created a supplier bill", subject: "purchase-bills" },
  "update-purchase-bill": { wording: "changed a supplier bill", subject: "purchase-bills" },
  "resync-purchase-bill": { wording: "updated a supplier bill from its purchases", subject: "purchase-bills" },
  "void-invoice": { wording: "voided an invoice or bill", subject: BILLING_SUBJECTS },
  "void-invoice-from-xero": { wording: "voided an invoice or bill in Xero", subject: BILLING_SUBJECTS },
  "void-invoice-from-cancel": { wording: "voided an invoice or bill by canceling what it billed", subject: BILLING_SUBJECTS },
  "void-invoice-from-edit": { wording: "voided an invoice or bill that no longer billed anything", subject: BILLING_SUBJECTS },
  "create-settlement": { wording: "recorded a payment", subject: BILLING_SUBJECTS },
  "reverse-settlement": { wording: "reversed a payment or credit", subject: BILLING_SUBJECTS },
  "close-invoice": { wording: "marked an invoice or bill paid", subject: BILLING_SUBJECTS },
  "sync-xero-settlement": { wording: "updated payments from Xero", subject: BILLING_SUBJECTS },
  "create-credit-note": { wording: "created a credit note", subject: "credit-notes" },
  "import-credit-note-from-xero": { wording: "added a credit note made in Xero", subject: "credit-notes" },
  "create-purchase-credit": { wording: "created a supplier credit", subject: "purchase-credits" },
  "void-purchase-credit": { wording: "voided a supplier credit", subject: "purchase-credits" },
  "allocate-credit-note": { wording: "applied a credit", subject: CREDIT_SUBJECTS },
  "void-credit-note": { wording: "voided a credit", subject: CREDIT_SUBJECTS },
  "void-credit-note-from-xero": { wording: "voided a credit in Xero", subject: CREDIT_SUBJECTS },
  "record-credit-note-refund": { wording: "recorded a refund of a credit", subject: CREDIT_SUBJECTS },
  "reverse-credit-note-refund": { wording: "reversed a refund of a credit", subject: CREDIT_SUBJECTS },
  "sync-xero-credit-note-refunds": { wording: "updated a credit's refunds from Xero", subject: CREDIT_SUBJECTS },
  // Products and stock
  "create-product": { wording: "created a product", subject: "products" },
  "update-product": { wording: "changed a product", subject: "products" },
  "create-units": { wording: "added numbered units", subject: "units" },
  "update-unit": { wording: "changed a numbered unit", subject: "units" },
  "create-transaction": { wording: "recorded a stock movement", subject: "transactions" },
  "update-transaction": { wording: "changed a stock movement", subject: "transactions" },
  "reverse-transaction": { wording: "reversed a stock movement", subject: "transactions" },
  "reclass-stock": { wording: "moved stock between two products", subject: "transactions" },
  "reverse-stock-reclass": { wording: "undid a move of stock between two products", subject: "transactions" },
  "create-store-transfer": { wording: "moved stock between locations", subject: "transactions" },
  "create-out-of-service-record": { wording: "took units out of service", subject: "out-of-service" },
  "update-out-of-service-record": { wording: "changed an out-of-service record", subject: "out-of-service" },
  "reclassify-out-of-service-record": { wording: "changed why units are out of service", subject: "out-of-service" },
  // Places and people CFS buys from
  "create-location": { wording: "created a location", subject: "locations" },
  "update-location": { wording: "changed a location", subject: "locations" },
  "set-location-product-default": { wording: "changed where a product is kept", subject: "locations" },
  "create-location-type": { wording: "created a location type", subject: "location-types" },
  "update-location-type": { wording: "changed a location type", subject: "location-types" },
  "create-store": { wording: "created a store", subject: "stores" },
  "update-store": { wording: "changed a store", subject: "stores" },
  "create-destination": { wording: "added a destination", subject: "destinations" },
  "reparent-destination": { wording: "moved a destination", subject: "destinations" },
  "merge-destination": { wording: "merged two destinations", subject: "destinations" },
  "create-supplier": { wording: "created a supplier", subject: "suppliers" },
  "update-supplier": { wording: "changed a supplier", subject: "suppliers" },
  // Cards and comments
  "create-card": { wording: "created a card", subject: "cards" },
  "update-card": { wording: "changed a card", subject: "cards" },
  "update-card-scope-following": { wording: "changed this card and the ones after it", subject: "cards" },
  "update-card-scope-all": { wording: "changed every card in a series", subject: "cards" },
  "delete-card": { wording: "deleted a card", subject: "cards" },
  "delete-card-scope-this": { wording: "deleted one card of a series", subject: "cards" },
  "delete-card-scope-following": { wording: "deleted this card and the ones after it", subject: "cards" },
  "delete-card-scope-all": { wording: "deleted every card in a series", subject: "cards" },
  "create-recurrence": { wording: "created a repeating card", subject: "recurrences" },
  "update-recurrence": { wording: "changed a repeating card", subject: "recurrences" },
  "delete-recurrence": { wording: "deleted a repeating card", subject: "recurrences" },
  "materialize-horizon": { wording: "added the next cards of a series", subject: "recurrences" },
  "create-list": { wording: "created a list", subject: "lists" },
  "update-list": { wording: "changed a list", subject: "lists" },
  "delete-list": { wording: "deleted a list", subject: "lists" },
  "update-thread": { wording: "changed a thread", subject: "threads" },
  "create-comment": { wording: "commented", subject: "comments" },
  "update-comment": { wording: "changed a comment", subject: "comments" },
  "delete-comment": { wording: "deleted a comment", subject: "comments" },
  "react-to-comment": { wording: "reacted to a comment", subject: "comments" },
  // Templates
  "create-template": { wording: "created a template", subject: TEMPLATE_SUBJECTS },
  "manage-draft": { wording: "changed a template draft", subject: TEMPLATE_SUBJECTS },
  "publish-template": { wording: "published a template", subject: TEMPLATE_SUBJECTS },
  // Taxes, pricing, settings and reference lists
  "create-tax-code": { wording: "created a tax", subject: "taxes-codes" },
  "update-tax-code": { wording: "changed a tax", subject: "taxes-codes" },
  "create-tax-rate": { wording: "set a new tax rate", subject: "taxes-rates" },
  "update-tax-rate": { wording: "changed a tax rate's dates", subject: "taxes-rates" },
  "create-tax-class": { wording: "created a tax class", subject: "taxes-classes" },
  "update-tax-class": { wording: "changed a tax class", subject: "taxes-classes" },
  "create-price-formula": { wording: "created a price formula", subject: "price-formulas" },
  "update-price-formula": { wording: "changed a price formula", subject: "price-formulas" },
  "update-pricing-settings": { wording: "changed the pricing settings", subject: "settings" },
  "update-billing-settings": { wording: "changed the billing settings", subject: "settings" },
  "update-file-settings": { wording: "changed the file settings", subject: "settings" },
  "create-holiday-definition": { wording: "created a holiday", subject: "holiday-definitions" },
  "update-holiday-definition": { wording: "changed a holiday", subject: "holiday-definitions" },
  "delete-holiday-definition": { wording: "deleted a holiday", subject: "holiday-definitions" },
  "regenerate-holiday-dates": { wording: "recalculated a holiday's dates", subject: "holiday-definitions" },
  "create-department-type": { wording: "created a department type", subject: "department-types" },
  "update-department-type": { wording: "changed a department type", subject: "department-types" },
  "create-tag": { wording: "created a tag", subject: "tags" },
  "update-tag": { wording: "changed a tag", subject: "tags" },
  "delete-tag": { wording: "deleted a tag", subject: "tags" },
  "create-tracking-category": { wording: "created a tracking category", subject: "tracking-categories" },
  "update-tracking-category": { wording: "changed a tracking category", subject: "tracking-categories" },
  "create-name-synonym": { wording: "created a name synonym", subject: "name-synonyms" },
  "update-name-synonym": { wording: "changed a name synonym", subject: "name-synonyms" },
  "delete-name-synonym": { wording: "deleted a name synonym", subject: "name-synonyms" },
  "update-chart-of-accounts": { wording: "changed an account", subject: "chart-of-accounts" },
  "sync-chart-of-accounts": { wording: "updated the accounts from Xero", subject: "chart-of-accounts" },
  // Files
  "create-file": { wording: "added a file", subject: null },
  "share-file": { wording: "shared a file with the customer", subject: null },
  "unshare-file": { wording: "stopped sharing a file with the customer", subject: null },
  "move-file": { wording: "moved a file", subject: null },
  "delete-file": { wording: "deleted a file", subject: null },
  "restore-file": { wording: "restored a file", subject: null },
  "request-file-purge": { wording: "deleted a file permanently", subject: null },
  "update-image": { wording: "changed a photo", subject: null },
  "reorder-images": { wording: "reordered a product's photos", subject: "products" },
  "copy-image": { wording: "copied a photo from another product", subject: "products" },
  // Corrections by a script
  "repair-records": { wording: "corrected records", subject: null },
};

/** Who did it. No name: see this module's header. */
export interface FeedActorType {
  kind: ActorKind;
  /** The user answerable for it: a person, or a bot. */
  uid: string;
  /** The contact the user's login is linked to, when there is one. */
  uid_contact: string | null;
  /** The connected app that acted for the user, as on `ActorRef.client`. */
  client?: { client_id: string; name: string };
}

/** Zod schema for {@link FeedActorType}. */
export const FeedActor: z.ZodType<FeedActorType> = z.strictObject({
  kind: ActorKindEnum.meta({ column: true, label: "Actor Kind" }),
  uid: FirestoreId,
  uid_contact: FirestoreId.nullable(),
  client: z.strictObject({
    client_id: z.string().min(1),
    // The app's own label for itself: not a person's name.
    name: z.string().min(1).max(255).meta({ pii: "none" }),
  }).optional(),
});

/** One record an entry is about. */
export interface FeedAboutType {
  collection: FeedSubjectCollection;
  uid: string;
}

/** Zod schema for {@link FeedAboutType}. */
export const FeedAbout: z.ZodType<FeedAboutType> = z.strictObject({
  collection: FeedSubjectCollectionEnum,
  uid: AnyUid,
});

const FEED_PART_OPERATIONS = ["created", "updated", "deleted", "written"] as const;
/**
 * What the write did to one document. Past tense, as `ActivityOperation`.
 * `written` is a `set` on a document the write did not read first, so there is
 * no before value and no way to tell an insert from an overwrite.
 */
export type FeedPartOperation = typeof FEED_PART_OPERATIONS[number];
/** Zod schema for {@link FeedPartOperation}. */
export const FeedPartOperationEnum: z.ZodType<FeedPartOperation> = z.enum(FEED_PART_OPERATIONS);

/** One document the action wrote, and what changed in it. */
export interface FeedPartType {
  /** Any registered collection: a part can be a booking or a stock projection, which are never subjects. */
  collection: CollectionName;
  uid: string;
  operation: FeedPartOperation;
  changes: ActivityChangeType[];
}

/**
 * A collection name, checked by shape only. `CollectionName` is derived from
 * the registry this module is part of, so a runtime check against it would be
 * circular; `api-cloudrun`'s writer passes the name it wrote to.
 */
const FeedPartCollection: z.ZodType<CollectionName> = z.custom<CollectionName>(
  (v) => typeof v === "string" && /^[a-z][a-z-]*$/.test(v),
  { message: "Must be a collection name" },
);

/** Zod schema for {@link FeedPartType}. */
export const FeedPart: z.ZodType<FeedPartType> = z.strictObject({
  collection: FeedPartCollection,
  uid: AnyUid,
  operation: FeedPartOperationEnum,
  changes: z.array(ActivityChange).max(50),
});

/** The most parts one entry stores; the rest are counted in `parts_omitted`. */
export const FEED_MAX_PARTS = 50;

/** The most documents an entry waiting to be recorded lists; the rest are counted in `documents_omitted`. */
export const FEED_MAX_DOCUMENTS = 500;

/** One document the action wrote, by address. Its changes are not known yet. */
export interface FeedDocumentType {
  /** Any registered collection, as {@link FeedPartType.collection}. */
  collection: CollectionName;
  uid: string;
}

/** Zod schema for {@link FeedDocumentType}. */
export const FeedDocument: z.ZodType<FeedDocumentType> = z.strictObject({
  collection: FeedPartCollection,
  uid: AnyUid,
});

const FEED_FAILURE_REASONS = ["too_late", "never_ran", "unreadable"] as const;
/**
 * Why an entry's changes were not recorded. Never an error's text, which can
 * hold customer data; the ids beside it find the logs.
 *
 * - `too_late`: the job ran after the hour Firestore keeps exact past times for.
 * - `never_ran`: no job ran within it, and the sweep closed the entry.
 * - `unreadable`: the past could be read, and what it held could not be recorded.
 */
export type FeedFailureReason = typeof FEED_FAILURE_REASONS[number];
/** Zod schema for {@link FeedFailureReason}. */
export const FeedFailureReasonEnum: z.ZodType<FeedFailureReason> = z.enum(FEED_FAILURE_REASONS);

/**
 * Whether the entry's changes have been recorded.
 *
 * The save writes who did what, and which documents it wrote (`pending`). A job
 * then reads those documents as they were just before and at the commit, and
 * writes `parts` (`recorded`). An entry whose changes cannot be recorded says so
 * (`failed`) and never looks complete.
 */
export type FeedRecordingType =
  | {
    status: "pending";
    /** What the write wrote, main records first. Subcollections are left out: all of them are bookkeeping. */
    documents: FeedDocumentType[];
    documents_omitted: number;
  }
  | { status: "recorded"; recorded_at: FirestoreTimestampType }
  | {
    status: "failed";
    documents: FeedDocumentType[];
    documents_omitted: number;
    reason: FeedFailureReason;
    /** The failed run's trace, or `null` when no job ran. The save's `request_id` is on the entry. */
    trace_id: string | null;
    committed_at: FirestoreTimestampType;
    failed_at: FirestoreTimestampType;
  };

/** Zod schema for {@link FeedRecordingType}. */
export const FeedRecording: z.ZodType<FeedRecordingType> = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("pending"),
    documents: z.array(FeedDocument).max(FEED_MAX_DOCUMENTS),
    documents_omitted: z.int().min(0),
  }),
  z.strictObject({
    status: z.literal("recorded"),
    recorded_at: FirestoreTimestamp,
  }),
  z.strictObject({
    status: z.literal("failed"),
    documents: z.array(FeedDocument).max(FEED_MAX_DOCUMENTS),
    documents_omitted: z.int().min(0),
    reason: FeedFailureReasonEnum,
    trace_id: z.string().max(200).nullable(),
    committed_at: FirestoreTimestamp,
    failed_at: FirestoreTimestamp,
  }),
]);

/** One action, as recorded. */
export interface FeedEntry {
  uid: string;
  action: FeedAction;
  at: string;
  at_fs: FirestoreTimestampType;
  actor: FeedActorType;
  uid_parent_entry: string | null;
  about: FeedAboutType[];
  query_by_about: string[];
  parts: FeedPartType[];
  parts_omitted: number;
  recording: FeedRecordingType;
  request_id: string | null;
  created_at: FirestoreTimestampType;
}

/** The `query_by_about` mirror: `<collection>:<uid>` of each `about` entry, in order. */
export function feedAboutKeys(about: readonly FeedAboutType[]): string[] {
  return about.map((a) => `${a.collection}:${a.uid}`);
}

/**
 * The collection of the entry's main record, or `null` when `about` names none
 * its action can be about, which {@link FeedEntrySchema} refuses.
 */
export function feedSubjectOf(
  entry: Pick<FeedEntry, "action" | "about">,
): Exclude<FeedSubjectCollection, "files"> | null {
  const { subject } = FEED_ACTIONS[entry.action];
  const main = subject === null
    ? entry.about.at(0)
    : entry.about.find((a) => typeof subject === "string" ? a.collection === subject : subject.includes(a.collection));
  return main === undefined || main.collection === "files" ? null : main.collection;
}

/** Zod schema for the full feed entry Firestore document. */
export const FeedEntrySchema: z.ZodType<FeedEntry> = z.strictObject({
  uid: FirestoreId,
  action: FeedActionEnum.meta({ column: true, label: "Action" }),
  // The `at` / `at_fs` pairing, for the reason `Activity.at` gives: a
  // Chicago-offset string sorts wrong across the autumn fall-back hour.
  at: chicagoInstant().meta({ serverSortVia: "at_fs", column: true, label: "When" }),
  at_fs: FirestoreTimestamp,
  actor: FeedActor,
  // Work continuing in a later write (a merge's next step, a finalize) points
  // at the first entry, and shows under it.
  uid_parent_entry: FirestoreId.nullable(),
  about: z.array(FeedAbout).min(1).max(100),
  query_by_about: z.array(z.string()).max(100),
  parts: z.array(FeedPart).max(FEED_MAX_PARTS),
  // Parts past the cap, so a truncated entry says so: the 1 MiB document limit
  // is a hard write failure, not a truncation.
  parts_omitted: z.int().min(0),
  recording: FeedRecording,
  request_id: z.string().max(200).nullable(),
  created_at: FirestoreTimestamp.meta({ column: true, label: "Recorded" }),
}).superRefine((entry, ctx) => {
  if (feedSubjectOf(entry) === null) {
    ctx.addIssue({
      code: "custom",
      path: ["about"],
      message: "about must name the action's main record, whose read permission the entry takes. " +
        "For a file, that is the record it hangs from, first",
    });
  }
  if (feedAboutKeys(entry.about).join(" ") !== entry.query_by_about.join(" ")) {
    ctx.addIssue({
      code: "custom",
      path: ["query_by_about"],
      message: "query_by_about must be <collection>:<uid> of each about entry, in order",
    });
  }
}).meta({
  title: "FeedEntry",
  collection: "feed-entries",
  displayDefaults: {
    columns: ["at", "actor.kind", "action", "created_at"],
    filters: { "actor.kind": [], action: [] },
    sort: { column: "at", direction: "desc" },
  },
});
