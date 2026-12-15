import type { TypesenseCollectionConfig } from "./types.ts";
import { PERSON_NAMES_SYNONYM_SET, typesenseAddressFields } from "./types.ts";

/** Typesense collection config for invoices. */
export const invoices: TypesenseCollectionConfig = {
  alias: "invoices",
  version: 15,
  firestoreCollection: "invoices",
  collectionName: "invoices_v15",
  schema: {
    name: "invoices_v15",
    enable_nested_fields: true,
    fields: [
      { name: "uid", type: "string", sort: true, facet: false },
      // Row-scoped access (`ROW_SCOPED_ALIASES`, `typesense/mod.ts`): who may read this row,
      // made only by `encodeAccessibleTo` (`utils/access.ts`) when indexing.
      // Required, and `[]` means hidden — the indexer writes that rather than
      // omit the field. Never returned to a customer (`CUSTOMER_SEARCH_FIELDS`).
      { name: "accessible_to", type: "string[]", facet: false, index: true },
      { name: "number", type: "int64", sort: true, index: true, facet: false },
      { name: "number_str", type: "string", index: true, sort: false, facet: false, optional: true },
      { name: "status", type: "string", facet: true },
      { name: "number_orders", type: "int64[]", optional: true },
      { name: "number_orders_str", type: "string[]", index: true, sort: false, facet: false, optional: true },
      { name: "subject", type: "string", stem: true, sort: true, optional: true },
      { name: "reference", type: "string", stem: true, sort: true, optional: true },
      { name: "counterparty", type: "object" },
      { name: "counterparty.uid", type: "string", facet: false, optional: true },
      { name: "counterparty.name", type: "string", sort: true, stem: true, facet: false },
      { name: "counterparty.crms_id", type: "int64", optional: true },
      { name: "counterparty.crms_id_str", type: "string", index: true, sort: false, facet: false, optional: true },
      // NOT optional since api-cloudrun#489, matching the orders config: every
      // stored snapshot carries a profile, so an absent value here would mean
      // an indexing bug rather than a document mid-backfill — and Typesense
      // refusing the document is the honest report of that.
      { name: "counterparty.xero_id", type: "string", optional: true },
      ...typesenseAddressFields("counterparty.billing_address"),
      // Per-destination dates, snapshotted from each source order onto the
      // invoice's destination pairs (same `OrderDocDates` shape as orders, so
      // the `_fs` Timestamp companions already exist in Firestore). Only the
      // filterable epoch-ms arrays are projected — they back the date-range
      // filter on /invoices ("any destination delivering in the window").
      { name: "destinations", type: "object[]", optional: true },
      // Who each leg was addressed to, so an invoice is found by the person on site.
      // The parent objects are declared because the operator search rule needs the
      // contact COLUMN to cover these fields, and an undeclared parent is no column.
      { name: "destinations.delivery", type: "object[]", optional: true },
      { name: "destinations.delivery.contact", type: "object[]", optional: true },
      { name: "destinations.delivery.contact.uid", type: "string[]", facet: false, optional: true },
      { name: "destinations.delivery.contact.first_name", type: "string[]", stem: true, facet: false, optional: true },
      { name: "destinations.delivery.contact.middle_name", type: "string[]", stem: true, facet: false, optional: true },
      { name: "destinations.delivery.contact.last_name", type: "string[]", stem: true, facet: false, optional: true },
      { name: "destinations.delivery.contact.pronunciation", type: "string[]", stem: true, facet: false, optional: true },
      { name: "destinations.delivery.contact.name", type: "string[]", stem: true, facet: false, optional: true },
      // COMPOSED at index time from the live contact. Stored nowhere on this document.
      { name: "destinations.delivery.contact.alternate_names", type: "string[]", stem: true, facet: false, optional: true },
      { name: "destinations.collection", type: "object[]", optional: true },
      { name: "destinations.collection.contact", type: "object[]", optional: true },
      { name: "destinations.collection.contact.uid", type: "string[]", facet: false, optional: true },
      { name: "destinations.collection.contact.first_name", type: "string[]", stem: true, facet: false, optional: true },
      { name: "destinations.collection.contact.middle_name", type: "string[]", stem: true, facet: false, optional: true },
      { name: "destinations.collection.contact.last_name", type: "string[]", stem: true, facet: false, optional: true },
      { name: "destinations.collection.contact.pronunciation", type: "string[]", stem: true, facet: false, optional: true },
      { name: "destinations.collection.contact.name", type: "string[]", stem: true, facet: false, optional: true },
      // COMPOSED at index time from the live contact. Stored nowhere on this document.
      { name: "destinations.collection.contact.alternate_names", type: "string[]", stem: true, facet: false, optional: true },
      { name: "destinations.dates", type: "object[]", optional: true },
      { name: "destinations.dates.delivery_start_fs", type: "int64[]", index: true, facet: false, optional: true },
      { name: "destinations.dates.delivery_end_fs", type: "int64[]", index: true, facet: false, optional: true },
      { name: "destinations.dates.collection_start_fs", type: "int64[]", index: true, facet: false, optional: true },
      { name: "destinations.dates.collection_end_fs", type: "int64[]", index: true, facet: false, optional: true },
      { name: "items", type: "object[]", optional: true },
      { name: "items.uid", type: "string[]", facet: false, optional: true },
      { name: "items.name", type: "string[]", stem: true, optional: true },
      { name: "items.quantity", type: "int32[]", optional: true },
      { name: "items.type", type: "string[]", facet: true, optional: true },
      { name: "totals", type: "object", optional: true },
      { name: "totals.total_cents", type: "int64", sort: true, optional: true, money: true },
      { name: "totals.total_cents_str", type: "string", index: true, sort: false, facet: false, optional: true },
      { name: "totals.amount_paid_cents", type: "int64", sort: true, optional: true, money: true },
      { name: "totals.amount_paid_cents_str", type: "string", index: true, sort: false, facet: false, optional: true },
      // v9: the credit half of settlement. `_str` companions are auto-derived by
      // api-cloudrun's `lib/typesenseTranslate.ts`, so only the float is declared.
      { name: "totals.amount_credited_cents", type: "int64", sort: true, optional: true, money: true },
      { name: "totals.amount_credited_cents_str", type: "string", index: true, sort: false, facet: false, optional: true },
      // The void bucket (api-cloudrun#436). A voided invoice's value is annulled
      // rather than collected or written off, and it needs its own column for
      // the same reason `amount_credited_cents` does: "billed T / voided T /
      // due 0" is a different fact from "billed T / credited T / due 0", and
      // collapsing them is what made the void class invisible in the first place.
      { name: "totals.amount_void_cents", type: "int64", sort: true, optional: true, money: true },
      { name: "totals.amount_void_cents_str", type: "string", index: true, sort: false, facet: false, optional: true },
      { name: "totals.amount_due_cents", type: "int64", sort: true, optional: true, money: true },
      { name: "totals.amount_due_cents_str", type: "string", index: true, sort: false, facet: false, optional: true },
      { name: "crms_id", type: "int64", sort: true, index: true, facet: false, optional: true },
      { name: "crms_id_str", type: "string", index: true, sort: false, facet: false, optional: true },
      { name: "crms_opportunity_ids", type: "int64[]", optional: true },
      { name: "xero_id", type: "string", optional: true },
      { name: "created_by", type: "object", optional: true },
      { name: "created_by.uid", type: "string", facet: true, optional: true },
      { name: "created_by.name", type: "string", sort: true, stem: true, facet: true, optional: true },
      { name: "updated_by", type: "object", optional: true },
      { name: "updated_by.uid", type: "string", facet: true, optional: true },
      { name: "updated_by.name", type: "string", sort: true, stem: true, facet: true, optional: true },
      { name: "date_fs", type: "int64", sort: true, index: true, facet: false },
      { name: "due_date_fs", type: "int64", sort: true, index: true, facet: false, optional: true },
      { name: "created_at", type: "int64", sort: true, index: true, facet: false, optional: true },
      { name: "updated_at", type: "int64", sort: true, index: true, facet: false, optional: true },
    ],
    default_sorting_field: "number",
  },
  synonyms: [],
  synonym_sets: [PERSON_NAMES_SYNONYM_SET],
  pulseShards: 1,
  displayDefaults: {
    columns: ["number", "counterparty.name", "reference", "subject", "status"],
    filters: { status: [] },
  },
};
