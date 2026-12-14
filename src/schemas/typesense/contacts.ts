import type { TypesenseCollectionConfig } from "./types.ts";
import { PERSON_NAMES_SYNONYM_SET } from "./types.ts";

/** Typesense collection config for contacts. */
export const contacts: TypesenseCollectionConfig = {
  alias: "contacts",
  version: 9,
  firestoreCollection: "contacts",
  collectionName: "contacts_v9",
  schema: {
    name: "contacts_v9",
    enable_nested_fields: true,
    token_separators: ["(", ")", "-", "+", " "],
    fields: [
      { name: "uid", type: "string", sort: true, facet: false },
      { name: "name", type: "string", sort: true, stem: true, facet: false },
      { name: "first_name", type: "string", sort: true, stem: true, facet: false },
      { name: "middle_name", type: "string", stem: true, facet: false, optional: true },
      { name: "last_name", type: "string", sort: true, stem: true, facet: false, optional: true },
      { name: "pronunciation", type: "string", stem: true, facet: false, optional: true },
      // After the name fields, so a real name match outranks it.
      { name: "alternate_names", type: "string[]", stem: true, facet: false },
      { name: "crms_id", type: "int64", sort: true, index: true, facet: false, optional: true },
      { name: "crms_id_str", type: "string", index: true, sort: false, facet: false, optional: true },
      { name: "emails", type: "string[]", stem: true },
      { name: "phones", type: "string[]" },
      // DERIVED at index time (`phoneSearchForms`, `@cfs/core/utils/phone`): the full
      // digits, the national digits, the last seven and the last four. `phones`
      // holds E.164, which none of those but the first would match.
      { name: "phones_str", type: "string[]", index: true, sort: false, facet: false, optional: true },
      { name: "organizations", type: "object[]", optional: true },
      { name: "organizations.uid", type: "string[]", facet: false, optional: true },
      { name: "organizations.name", type: "string[]", stem: true, optional: true },
      { name: "created_by", type: "object", optional: true },
      { name: "created_by.uid", type: "string", facet: true, optional: true },
      { name: "created_by.name", type: "string", sort: true, stem: true, facet: true, optional: true },
      { name: "updated_by", type: "object", optional: true },
      { name: "updated_by.uid", type: "string", facet: true, optional: true },
      { name: "updated_by.name", type: "string", sort: true, stem: true, facet: true, optional: true },
      { name: "created_at", type: "int64", sort: true, index: true, facet: false, optional: true },
      { name: "updated_at", type: "int64", sort: true, index: true, facet: false },
    ],
    default_sorting_field: "name",
  },
  synonyms: [],
  synonym_sets: [PERSON_NAMES_SYNONYM_SET],
  pulseShards: 1,
  displayDefaults: {
    columns: ["name", "emails", "phones", "organizations.name"],
    filters: {},
  },
};
