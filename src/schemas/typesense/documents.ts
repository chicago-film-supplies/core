/**
 * TypeScript interfaces for Typesense search result documents.
 *
 * These represent the shape of documents returned by Typesense search hits
 * for each collection. Every document includes an `id` field added by Typesense.
 */

// ── Shared ─────────────────────────────────────────────────────────

/** Shared actor reference across Typesense document types. The name is looked up, never indexed. */
export interface TypesenseActorRef {
  uid?: string;
}

/**
 * Shared address fields used across Typesense document types.
 *
 * Coordinates are stored as `[latitude, longitude]` geopoints.
 * The API translates Firestore `{latitude, longitude}` objects into this format.
 */
export interface TypesenseAddressFields {
  full?: string;
  name?: string;
  city?: string;
  region?: string;
  street?: string;
  street2?: string;
  postcode?: string;
  country_name?: string;
  mapbox_id?: string;
  address_coordinates?: [number, number];
  user_coordinates?: [number, number];
}

// ── Bookings ────────────────────────────────────────────────────────

/**
 * Typesense document type for bookings, both ladders (W2 C13). The fields an
 * inbound booking does not state (`organization`, `subject`, `shortage`, the
 * CRMS ids) are absent on its rows.
 */
export interface BookingDocument {
  id: string;
  uid: string;
  ladder: "outbound" | "inbound";
  /** The order or the purchase the booking books. */
  source: { collection: "orders" | "purchases"; uid: string };
  uid_product: string;
  number: number;
  number_str?: string;
  crms_id?: number;
  crms_id_str?: string;
  crms_product_id?: number;
  crms_product_id_str?: string;
  status: string;
  type: string;
  name: string;
  subject?: string;
  organization?: {
    uid?: string;
    name?: string;
    crms_id?: number;
    crms_id_str?: string;
  };
  breakdown: {
    quoted: number;
    committed: number;
    transit_to_holder: number;
    staged: number;
    held: number;
    transit_to_owner: number;
    ended: number;
    lost: number;
    damaged: number;
    cleaning: number;
    maintenance: number;
    lost_unrecovered: number;
    damaged_settled: number;
  };
  quantity: number;
  quantity_ordered: number;
  shortage?: number;
  dates: {
    start_fs?: number;
    end_fs?: number;
  };
  destinations?: {
    delivery?: {
      uid?: string;
      address?: TypesenseAddressFields;
    };
    collection?: {
      uid?: string;
      address?: TypesenseAddressFields;
    };
  };
  stores?: Array<{
    uid_store?: string;
    name?: string;
    quantity?: number;
  }>;
  uid_destination_delivery?: string;
  /** `null` on a booking that does not come back (a `sale`). */
  uid_destination_collection?: string | null;
  created_at?: number;
  updated_at: number;
}

// ── Chart of Accounts ───────────────────────────────────────────────

/** Typesense document type for chart of accounts. */
export interface ChartOfAccountsDocument {
  id: string;
  uid: string;
  name: string;
  code: number;
  code_str?: string;
  type: string;
  description?: string;
  created_by?: TypesenseActorRef;
  updated_by?: TypesenseActorRef;
  updated_at: number;
}

// ── Comments ────────────────────────────────────────────────────────

/** Typesense document type for comments. */
export interface CommentDocument {
  id: string;
  uid: string;
  uid_thread: string;
  sources: Array<{
    collection?: string;
    uid?: string;
  }>;
  body_text: string;
  created_by: TypesenseActorRef;
  updated_by?: TypesenseActorRef;
  deleted_by?: TypesenseActorRef;
  deleted_at?: number;
  created_at: number;
  updated_at?: number;
}

// ── Contacts ────────────────────────────────────────────────────────

/** Typesense document type for contacts. */
export interface ContactDocument {
  id: string;
  uid: string;
  name: string;
  first_name: string;
  middle_name?: string;
  last_name?: string;
  pronunciation?: string;
  crms_id?: number;
  crms_id_str?: string;
  /** `Contact.alternate_names`: the other names this person is found by. */
  alternate_names: string[];
  emails: string[];
  phones: string[];
  /** `phoneSearchForms` of every phone, for search. */
  phones_str?: string[];
  organizations?: Array<{
    uid?: string;
    name?: string;
  }>;
  created_by?: TypesenseActorRef;
  updated_by?: TypesenseActorRef;
  created_at?: number;
  updated_at: number;
}

// ── Destinations ────────────────────────────────────────────────────

/** Typesense document type for destinations. */
export interface DestinationDocument {
  id: string;
  uid: string;
  mapbox_ids: string[];
  address?: TypesenseAddressFields;
  /**
   * The self-inclusive property → unit chain. Indexed NATIVELY — there is no
   * flat uid mirror on this side; `filter_by: path.uid:=<property>` is what
   * answers "every unit of this property".
   */
  path?: Array<{
    uid?: string;
    name?: string;
  }>;
  /** The authoring-time jurisdiction SEED — stated on a property, absent on a unit. */
  jurisdiction?: string;
  contacts?: Array<{
    uid?: string;
    name?: string;
    first_name?: string;
    middle_name?: string;
    last_name?: string;
    pronunciation?: string;
  }>;
  created_at?: number;
  updated_at: number;
}

// ── Invoices ────────────────────────────────────────────────────────

/** Typesense document type for invoices. */
export interface InvoiceDocument {
  id: string;
  uid: string;
  /** Who may read this row — `encodeAccessibleTo` (`utils/access.ts`); `[]` is hidden. Never returned to a customer. */
  accessible_to: string[];
  number: number;
  number_str?: string;
  crms_id?: number;
  crms_id_str?: string;
  status: string;
  number_orders?: number[];
  number_orders_str?: string[];
  subject?: string;
  reference?: string;
  counterparty: {
    uid?: string;
    name: string;
    crms_id?: number;
    crms_id_str?: string;
    xero_id?: string;
    billing_address?: TypesenseAddressFields;
  };
  items?: Array<{
    uid?: string;
    name?: string;
    quantity?: number;
    type?: string;
  }>;
  /**
   * The charge windows of the destinations this invoice bills, carried so a
   * search hit can be filtered and sorted by date without a join.
   *
   * 🔴 **Declared in `schemas/typesense/invoices.ts` since the date-envelope
   * work and absent here until core#73's config→document arm found it** — all
   * eight fields, so nothing typed could reach the whole block. Unlike
   * `fulfillments` there is no flat top-level roll-up on this collection, which
   * is what made the omission total rather than partial.
   */
  destinations?: Array<{
    delivery?: {
      contact?: {
        uid?: string;
        name?: string;
        first_name?: string;
        middle_name?: string;
        last_name?: string;
        pronunciation?: string;
        /** Composed from the live contact at index time. */
        alternate_names?: string[];
      };
    };
    collection?: {
      contact?: {
        uid?: string;
        name?: string;
        first_name?: string;
        middle_name?: string;
        last_name?: string;
        pronunciation?: string;
        /** Composed from the live contact at index time. */
        alternate_names?: string[];
      };
    };
    dates?: {
      delivery_start_fs?: number;
      delivery_end_fs?: number;
      collection_start_fs?: number;
      collection_end_fs?: number;
    };
  }>;
  totals?: {
    total_cents?: number;
    total_cents_str?: string;
    amount_paid_cents?: number;
    amount_paid_cents_str?: string;
    amount_credited_cents?: number;
    amount_credited_cents_str?: string;
    amount_void_cents?: number;
    amount_void_cents_str?: string;
    amount_due_cents?: number;
    amount_due_cents_str?: string;
  };
  crms_opportunity_ids?: number[];
  xero_id?: string;
  created_by?: TypesenseActorRef;
  updated_by?: TypesenseActorRef;
  date_fs: number;
  due_date_fs?: number;
  created_at?: number;
  updated_at?: number;
}

// ── Credit notes ────────────────────────────────────────────────────

/** Typesense document type for credit notes. */
export interface CreditNoteDocument {
  id: string;
  uid: string;
  number: number;
  number_str?: string;
  status: string;
  reason: string;
  reference?: string;
  counterparty: {
    uid?: string;
    name: string;
    crms_id?: number;
    crms_id_str?: string;
    xero_id?: string;
    billing_address?: TypesenseAddressFields;
  };
  items?: Array<{
    uid?: string;
    name?: string;
    quantity?: number;
    type?: string;
    source_ledger_account?: number;
  }>;
  totals?: {
    total_cents?: number;
    total_cents_str?: string;
  };
  remaining_credit_cents?: number;
  remaining_credit_cents_str?: string;
  xero_id?: string;
  created_by?: TypesenseActorRef;
  updated_by?: TypesenseActorRef;
  date_fs: number;
  created_at?: number;
  updated_at?: number;
}

// ── Locations ───────────────────────────────────────────────────────

/** Typesense document type for locations. */
export interface LocationDocument {
  id: string;
  uid: string;
  name: string;
  uid_store: string;
  active: boolean;
  /** `storage | staging` (v6, api-cloudrun#1302 phase 5 — replaced `default`). */
  role: "storage" | "staging";
  uid_location_type?: string;
  products?: Array<{
    uid?: string;
    name?: string;
    quantity?: number;
    default?: boolean;
  }>;
  product_capacities?: Array<{
    uid?: string;
    max?: number;
    max_default?: number;
  }>;
  created_at: number;
  updated_at?: number;
}

// ── Orders ──────────────────────────────────────────────────────────

/** Typesense document type for orders. */
export interface OrderDocument {
  id: string;
  uid: string;
  /** Who may read this row — `encodeAccessibleTo` (`utils/access.ts`); `[]` is hidden. Never returned to a customer. */
  accessible_to: string[];
  number: number;
  number_str?: string;
  crms_id?: number;
  crms_id_str?: string;
  status: string;
  deliveries?: boolean;
  pickups?: boolean;
  subject?: string;
  reference?: string;
  crms_status?: string;
  invoices?: Array<{
    uid?: string;
    number?: number;
    status?: string;
  }>;
  /** 6e-0a (ruling 32): the credit-note twin of `invoices`. */
  credit_notes?: Array<{
    uid: string;
    number: number;
    status: string;
  }>;
  counterparty: {
    uid?: string;
    name: string;
    crms_id?: number;
    crms_id_str?: string;
    xero_id?: string;
    billing_address?: TypesenseAddressFields;
  };
  dates: {
    delivery_start_fs?: number;
    delivery_end_fs?: number;
    collection_start_fs?: number;
    collection_end_fs?: number;
    days_active?: number;
  };
  destinations: Array<{
    delivery?: {
      uid?: string;
      address?: TypesenseAddressFields;
      instructions?: string;
      contact?: {
        uid?: string;
        name?: string;
        first_name?: string;
        middle_name?: string;
        last_name?: string;
        pronunciation?: string;
        /** Composed from the live contact at index time. */
        alternate_names?: string[];
        phones?: string[];
      };
    };
    collection?: {
      uid?: string;
      address?: TypesenseAddressFields;
      instructions?: string;
      contact?: {
        uid?: string;
        name?: string;
        first_name?: string;
        middle_name?: string;
        last_name?: string;
        pronunciation?: string;
        /** Composed from the live contact at index time. */
        alternate_names?: string[];
        phones?: string[];
      };
    };
  }>;
  totals: {
    discount_amount_cents?: number;
    subtotal_cents?: number;
    subtotal_discounted_cents?: number;
    taxes?: Array<{ uid?: string; name?: string; rate?: number; type?: string; amount_cents?: number }>;
    transaction_fees?: Array<{ uid?: string; name?: string; rate?: number; type?: string; amount_cents?: number }>;
    total_cents?: number;
    total_cents_str?: string;
  };
  items?: Array<{
    uid?: string;
    name?: string;
    quantity?: number;
    type?: string;
    description?: string;
    stock_method?: string;
    inclusion_type?: string;
    zero_priced?: boolean;
    uid_order?: string;
    order_number?: number;
    path?: string[];
    price?: {
      price_formula?: { name?: string };
      rates?: Array<{ rate_key?: string; amount_cents?: number }>;
      replacement_cents?: number;
      subtotal_cents?: number;
      subtotal_discounted_cents?: number;
      total_cents?: number;
      discount?: { rate?: number; type?: string; amount_cents?: number };
      taxes?: Array<{ uid?: string; name?: string; rate?: number; type?: string; amount_cents?: number }>;
    };
  }>;
  created_at?: number;
  updated_at: number;
}

// ── Fulfillments ────────────────────────────────────────────────────

/**
 * Typesense document type for the sanitized fulfillment order view.
 *
 * Mirrors `OrderDocument` but strips pricing, totals, tax profile,
 * invoice refs, CRM/Xero ids, and financial line-item fields.
 */
export interface FulfillmentDocument {
  id: string;
  uid: string;
  /** Who may read this row — `encodeAccessibleTo` (`utils/access.ts`); `[]` is hidden. Never returned to a customer. */
  accessible_to: string[];
  number: number;
  number_str?: string;
  status: string;
  deliveries?: boolean;
  pickups?: boolean;
  /** A faceted conflict flag the config has always declared and this type did not (core#73). */
  has_conflicts?: boolean;
  subject?: string;
  reference?: string;
  /** The store the fulfillment ships from (custody ruling 241). */
  uid_store: string;
  /** The fulfillment's own date, as epoch ms. */
  date_fs: number;
  counterparty: {
    uid?: string;
    name: string;
  };
  dates: {
    delivery_start_fs?: number;
    delivery_end_fs?: number;
    collection_start_fs?: number;
    collection_end_fs?: number;
  };
  destinations: Array<{
    delivery?: {
      uid?: string;
      address?: TypesenseAddressFields;
      instructions?: string;
      contact?: {
        uid?: string;
        name?: string;
        first_name?: string;
        middle_name?: string;
        last_name?: string;
        pronunciation?: string;
        /** Composed from the live contact at index time. */
        alternate_names?: string[];
      };
    };
    collection?: {
      uid?: string;
      address?: TypesenseAddressFields;
      instructions?: string;
      contact?: {
        uid?: string;
        name?: string;
        first_name?: string;
        middle_name?: string;
        last_name?: string;
        pronunciation?: string;
        /** Composed from the live contact at index time. */
        alternate_names?: string[];
      };
    };
    /**
     * The PER-DESTINATION envelope, distinct from the flat top-level `dates`
     * above — which is `deriveOrderDateEnvelope`'s roll-up across destinations,
     * synthesized because Typesense cannot sort on a value inside an array.
     * Both are declared in the config; only the flat one was declared here (core#73).
     */
    dates?: {
      delivery_start_fs?: number;
      delivery_end_fs?: number;
      collection_start_fs?: number;
      collection_end_fs?: number;
      days_active?: number;
    };
    /** Derived at index time — see `DERIVED_FIELDS["fulfillments:destinations.pick_bucket"]`. */
    pick_bucket?: string;
  }>;
  items?: Array<{
    uid?: string;
    name?: string;
    quantity?: number;
    type?: string;
    description?: string;
    stock_method?: string;
    path?: string[];
    order_number?: number;
    uid_order?: string;
  }>;
  due_at_fs?: number;
  created_at?: number;
  updated_at: number;
}

// ── Out of Service ──────────────────────────────────────────────────

/** Typesense document type for out-of-service records. */
export interface OutOfServiceDocument {
  id: string;
  uid: string;
  uid_product: string;
  product: {
    uid: string;
    name: string;
  };
  number: number;
  number_str?: string;
  reason: string;
  status: string;
  quantity: number;
  breakdown: {
    flagged: number;
    away: number;
    written_off: number;
    returned_to_service: number;
    returned_to_supplier?: number;
  };
  uid_destination?: string;
  supplier?: {
    uid?: string;
    name?: string;
  };
  organization?: {
    uid?: string;
    name?: string;
  };
  dates: {
    start_fs?: number;
    end_fs?: number;
  };
  stores?: Array<{
    uid_store?: string;
    name?: string;
    quantity?: number;
  }>;
  canceled_at?: number;
  created_at?: number;
  updated_at: number;
}

// ── Organizations ───────────────────────────────────────────────────

/** Typesense document type for organizations. */
export interface OrganizationDocument {
  id: string;
  uid: string;
  /**
   * The COMPOSED label — `composeOrgName(path)`, derived at index time.
   *
   * ⚠️ **Not the stored scalar `name`.** A migrated node still carries the
   * operator's old delimited string there until its first rename, after which it
   * carries the node's OWN segment alone; neither is a label. This field is what
   * every search surface renders, and it is why a consumer never needs `path`
   * (whose `derived` flag is not indexed, so a hit cannot be re-composed).
   */
  name: string;
  description?: string;
  /**
   * 🔴 **Optional because `Organization.crms_id` is NULLABLE** — a minted root or
   * project has no CRMS counterpart and must not create one, and the config
   * declares it optional for exactly that reason. It read `number` here for as
   * long as the index has carried the tree — core#57's failure class, where the
   * config moved and the hand-written document type did not.
   */
  crms_id?: number;
  crms_id_str?: string;
  /**
   * `ORG_LEVELS[path.length - 1]`, DERIVED at index time — Typesense cannot facet
   * on an array's length, and there is no stored `level` (a stored one is the
   * copy that could disagree with `path`).
   *
   * A facet and a declared column, which together are what make a
   * `level:=department` filter legal through the manager's generic filter
   * surface rather than an undeclared one its rules refuse.
   */
  level?: string;
  /**
   * `path.at(-1).derived` — whether this node is an AUTO-MINTED placeholder
   * rather than something an operator named, DERIVED at index time.
   *
   * 🔴 **The one question a search hit could not answer before.** `name` is
   * `composeOrgName(path)`, which drops derived segments, so a minted
   * `(default)` project's label is character-for-character its root's; the two
   * are indistinguishable in every picker (api-cloudrun#791). Re-deriving it
   * client-side is not available — the config declares no `path.derived`, and
   * splitting the composed name on the delimiter is the detector
   * `core/src/utils/organizations.ts` explicitly forbids.
   *
   * ⚠️ **`undefined` means NOT INDEXED, never "not derived".** Absent on a
   * document written before `organizations_v15`, and `!undefined` is `true` —
   * so test presence, not truthiness, when the answer gates a write surface.
   * With `level` this makes both halves of `inheritsBillingAddress`
   * (`manager/src/utils/orgTree.ts`) answerable from a hit rather than only
   * from a Firestore row.
   */
  derived?: boolean;
  /**
   * `isOrgTombstone(source)`: whether this node was merged away and kept only
   * for the money it still carries (api-cloudrun#978). DERIVED at index time,
   * because Typesense cannot filter on whether `merged_to` exists.
   *
   * ⚠️ **`undefined` means NOT a tombstone**, unlike `derived` above. Every
   * reader asks `merged:!=true`, which matches a document that lacks the
   * field, and no tombstone can exist before the producer that stamps it. Pass
   * the hit straight to `isOrganizationDormant` / `isOrgTombstone`
   * (`@cfs/core/utils/organizations`), which read this shape.
   */
  merged?: boolean;
  /** `Organization.merged_to`: the live head's uid, present only on a tombstone. */
  merged_to?: string;
  xero_id?: string;
  jurisdiction_claim?: string;
  tax_exempt?: boolean;
  /** A person ordering for themselves (`Organization.individual`). */
  individual: boolean;
  emails?: string[];
  phones?: string[];
  /** `phoneSearchForms` of every phone, for search. */
  phones_str?: string[];
  billing_address: TypesenseAddressFields;
  contacts: Array<{
    uid?: string;
    first_name?: string;
    middle_name?: string;
    last_name?: string;
    pronunciation?: string;
    /** Composed from the live contact at index time. */
    alternate_names?: string[];
    roles?: string[];
  }>;
  created_by?: TypesenseActorRef;
  updated_by?: TypesenseActorRef;
  /**
   * `Organization.activity_at` as epoch-ms — the dormancy sort key
   * (api-cloudrun#979).
   */
  activity_at: number;
  created_at?: number;
  updated_at: number;
}

// ── Products ────────────────────────────────────────────────────────

/** Typesense document type for a product component entry. */
export interface ProductDocumentComponent {
  uid?: string;
  path?: string[];
  name?: string;
  quantity?: number;
  active?: boolean;
  type?: string;
  stock_method?: string;
  crms_id?: number;
  crms_accessory_id?: number;
  description?: string;
  inclusion_type?: string;
  zero_priced?: boolean;
  /** @see `ProductComponent.uid_tax_class`. */
  uid_tax_class?: string;
  /** @see `ProductComponent.uid_tracking_category`. */
  uid_tracking_category?: string;
  price?: {
    /** The formula — `null`/absent on a percent-of-total fee product. */
    uid_price_formula?: string | null;
    /** The OPEN row per rate key — the api translator indexes no closed or future row. */
    rates?: Array<{ rate_key: string; amount_cents: number }>;
    replacement_cents?: number;
    revenue_ledger_account?: number;
    discountable?: boolean;
  };
}

/** Typesense document type for products. */
export interface ProductDocument {
  id: string;
  uid: string;
  name: string;
  description?: string;
  tracking_category_name?: string;
  type: string;
  stock_method: string;
  active: boolean;
  component_only: boolean;
  eligible_delivery?: boolean;
  eligible_in_store_pickup?: boolean;
  eligible_shipping_ground?: boolean;
  eligible_shipping_air?: boolean;
  /** @see `Product.uid_tax_class`. */
  uid_tax_class?: string | null;
  price?: {
    /** The formula — `null`/absent on a percent-of-total fee product. */
    uid_price_formula?: string | null;
    /** The OPEN row per rate key — the api translator indexes no closed or future row. */
    rates?: Array<{ rate_key: string; amount_cents: number }>;
    /** The percent-of-total percentage at 4dp — a rate, not cents. */
    base_percent?: number | null;
    replacement_cents?: number;
    revenue_ledger_account?: number;
    discountable?: boolean;
  };
  webshop?: {
    available?: boolean;
    description?: string;
  };
  alternates?: Array<{
    uid?: string;
    name?: string;
  }>;
  crms_id?: number;
  crms_id_str?: string;
  uid_tracking_category?: string;
  uid_linked_replacement?: string;
  uid_linked_rental?: string;
  xero_id?: string;
  xero_tracking_option_id?: string;
  crms_rate_id?: number;
  crms_linked_rental_id?: number;
  crms_linked_replacement_id?: number;
  crms_linked_replacement_rate_id?: number;
  shipping?: {
    weight?: number;
    height?: number;
    width?: number;
    length?: number;
    air_hazardous?: boolean;
    air_un?: number;
  };
  tags?: Array<{
    uid?: string;
    name?: string;
  }>;
  components?: ProductDocumentComponent[];
  component_of?: ProductDocumentComponent[];
  crms_stock_level_ids?: number[];
  /**
   * 🔴 **This was `string[]` while the config declared `object[]` — core#57's
   * exact drift, found by the config→document arm in
   * `tests/typesenseFieldCoverage.test.ts` (core#73).** The config was retyped
   * from a flat uuid list to a nested object array (`schemas/typesense/products.ts`)
   * and this hand-written type did not move, so every consumer was typed one
   * level off. It survived because its population of readers is **zero** — the
   * same reason core#57 survived, recorded in that test's own docblock.
   *
   * Typesense flattens these to `images.uuid = [...]` etc.; `width`/`height` are
   * declared for a size ladder that reads a Firestore row and not a hit
   * (manager#263). Nothing reads them today.
   */
  images?: Array<{
    uuid?: string;
    uuid_cutout?: string;
    alt?: string;
    width?: number;
    height?: number;
  }>;
  created_by?: TypesenseActorRef;
  updated_by?: TypesenseActorRef;
  updated_at: number;
  created_at?: number;
}

// ── Stores ──────────────────────────────────────────────────────────

/** Typesense document type for stores. */
export interface StoreDocument {
  id: string;
  uid: string;
  name: string;
  default: boolean;
  active: boolean;
  default_location?: {
    uid?: string;
    name?: string;
  };
  crms_store_id: number;
  crms_store_id_str?: string;
  created_at: number;
  updated_at?: number;
}

// ── Tags ────────────────────────────────────────────────────────────

/** Typesense document type for tags. */
export interface TagDocument {
  id: string;
  uid: string;
  name: string;
  count: number;
  products?: Array<{
    uid?: string;
    name?: string;
  }>;
  created_by?: TypesenseActorRef;
  updated_by?: TypesenseActorRef;
  updated_at: number;
}

// ── Templates ───────────────────────────────────────────────────────

/** Typesense document type for templates. */
/**
 * ⚠️ **Rebuilt 2026-08-18 against the index config — it had drifted in BOTH
 * directions and described a superseded model** (core#57, found by the new
 * `typesense document parity` guard on its first clean run).
 *
 * It declared `uid_template`, `scope`, `version_str` and `source_filename`,
 * none of which the index has — so a consumer reading any of them type-checked
 * and got `undefined`. And it omitted `git_path`, `surfaces`, `uid_active` and
 * `version_count`, which the index does have — so those were unreachable
 * without a cast. All four phantoms are pre-git-canonical-rebuild concepts;
 * this interface was a mirror of the template model that rebuild replaced.
 *
 * **The config is the authority here**, and the guard now enforces that
 * relationship rather than leaving it to be noticed.
 */
export interface TemplateDocument {
  id: string;
  uid: string;
  git_path: string;
  name: string;
  collection_source: string;
  collection_target: string;
  surfaces: string[];
  uid_active?: string;
  version_count: number;
  version: number;
  created_at: number;
  updated_at: number;
}

// ── Template Components ─────────────────────────────────────────────

/** Typesense document type for template-component families. */
export interface TemplateComponentDocument {
  id: string;
  uid: string;
  git_path: string;
  name: string;
  uid_active?: string;
  version_count: number;
  version: number;
  created_at: number;
  updated_at: number;
}

// ── Tracking Categories ─────────────────────────────────────────────

/** Typesense document type for tracking categories. */
export interface TrackingCategoryDocument {
  id: string;
  uid: string;
  name: string;
  crms_product_group_name: string;
  count: number;
  crms_product_group_id?: number;
  crms_product_group_id_str?: string;
  crms_service_group_id?: number;
  crms_service_group_id_str?: string;
  xero_tracking_option_id?: string;
  products?: Array<{
    uid?: string;
    name?: string;
  }>;
  created_by?: TypesenseActorRef;
  updated_by?: TypesenseActorRef;
  updated_at: number;
}

// ── Webshop Products ────────────────────────────────────────────────

/** Typesense document type for a webshop product component entry. */
export interface WebshopProductDocumentComponent {
  uid?: string;
  path?: string[];
  name?: string;
  quantity?: number;
  active?: boolean;
  type?: string;
  stock_method?: string;
  description?: string;
  inclusion_type?: string;
  zero_priced?: boolean;
  price?: {
    /** The formula — `null`/absent on a percent-of-total fee product. */
    uid_price_formula?: string | null;
    /** The OPEN row per rate key — the api translator indexes no closed or future row. */
    rates?: Array<{ rate_key: string; amount_cents: number }>;
    replacement_cents?: number;
    discountable?: boolean;
  };
}

/** Typesense document type for webshop products. */
export interface WebshopProductDocument {
  id: string;
  uid: string;
  name: string;
  description?: string;
  type: string;
  stock_method?: string;
  active: boolean;
  component_only?: boolean;
  eligible_delivery?: boolean;
  eligible_in_store_pickup?: boolean;
  eligible_shipping_ground?: boolean;
  eligible_shipping_air?: boolean;
  price: {
    /** The formula — `null`/absent on a percent-of-total fee product. */
    uid_price_formula?: string | null;
    /** The OPEN row per rate key — the api translator indexes no closed or future row. */
    rates?: Array<{ rate_key: string; amount_cents: number }>;
    replacement_cents?: number;
    discountable?: boolean;
  };
  webshop: {
    available: boolean;
    description?: string;
  };
  alternates?: Array<{
    uid?: string;
    name?: string;
  }>;
  shipping?: {
    weight?: number;
    height?: number;
    width?: number;
    length?: number;
    air_hazardous?: boolean;
    air_un?: number;
  };
  tags?: Array<{
    uid?: string;
    name?: string;
  }>;
  components?: WebshopProductDocumentComponent[];
  component_of?: WebshopProductDocumentComponent[];
  updated_at?: number;
  created_at?: number;
}

// ── Users ───────────────────────────────────────────────────────────

/** Typesense document type for users. */
export interface UserDocument {
  id: string;
  uid: string;
  email: string;
  name: string;
  first_name: string;
  middle_name?: string;
  last_name?: string;
  pronunciation?: string;
  roles?: string[];
  kind?: string;
  email_verified: boolean;
  uid_contact?: string;
  deleted_at?: number;
  created_at?: number;
  updated_at: number;
}

// ── Union and map ───────────────────────────────────────────────────

/** Union of all Typesense document types. */
export type TypesenseDocument =
  | BookingDocument
  | ChartOfAccountsDocument
  | CommentDocument
  | ContactDocument
  | DestinationDocument
  | InvoiceDocument
  | CreditNoteDocument
  | LocationDocument
  | OrderDocument
  | FulfillmentDocument
  | OrganizationDocument
  | OutOfServiceDocument
  | ProductDocument
  | PurchaseDocument
  | PurchaseBillDocument
  | PurchaseCreditDocument
  | StoreDocument
  | TagDocument
  | TemplateDocument
  | TemplateComponentDocument
  | TrackingCategoryDocument
  | UserDocument
  | WebshopProductDocument;

/** Map from collection alias to its document type. */
// ── Cards ───────────────────────────────────────────────────────────

/**
 * Typesense document type for cards (core#60).
 *
 * ⚠️ **Mirrors the TRANSLATION, not the storage schema.** Three conventions the
 * `cards` config depends on and that a `Card`-shaped copy would get wrong:
 *
 * - **`date_fs` is an `int64`, and `dates.start` is not declared at all.**
 *   `translateObject` turns the stored Firestore Timestamp into epoch ms. The
 *   ISO string beside it is a Chicago-offset string, and range-filtering that is
 *   the lexicographic-date trap `date_fs` exists to avoid.
 * - **`address_coordinates` is a `[lat, lng]` tuple**, rewritten from Firestore's
 *   `{latitude, longitude}` by `GEOPOINT_KEYS` — hence {@link TypesenseAddressFields}
 *   rather than a hand-spelled pair.
 * - **`created_at` / `updated_at` are `int64`**, not the stored Timestamps.
 *
 * `sources` is required-but-possibly-empty while its nested members are optional:
 * Typesense cannot flatten nested facets out of an empty array, so a source-less
 * manual card would 400 on upsert if `sources.uid` were required. The interface
 * states that asymmetry rather than smoothing it.
 */
export interface CardDocument {
  id: string;
  uid: string;
  uid_list: string;
  status: string;
  position: number;
  subject: string;
  body_text?: string;
  date_fs?: number;
  /**
   * The WHOLE destination endpoint, as of 2026-09-19.
   *
   * ⚠️ **This used to be `Pick<…, "city" | "region" | "address_coordinates">`,
   * and the `Pick` was the bug rather than a narrowing.** `cards` was the only
   * config hand-rolling its address block instead of calling
   * `typesenseAddressFields`, so it declared three leaves of eleven — and an
   * undeclared leaf is DELETED at index time, not left unindexed. Both
   * geopoints, `destination.uid`, the instructions and the contact are all
   * reachable from `Card` and were simply never declared.
   */
  destination?: {
    uid?: string;
    address?: TypesenseAddressFields;
    instructions?: string;
    contact?: {
      uid?: string;
      name?: string;
      first_name?: string;
      middle_name?: string;
      last_name?: string;
      pronunciation?: string;
      /** Composed from the live contact at index time. */
      alternate_names?: string[];
      phones?: string[];
    };
  };
  /**
   * The card's own organization axis. `path` flattens to parallel `string[]`s
   * under Typesense's nested-array flattening, exactly as `orders` does it.
   */
  organization?: {
    uid?: string;
    path?: {
      uid?: string[];
      name?: string[];
    };
  };
  /** The denormalized fulfillment verb the card surface buttons off. */
  action?: {
    value?: string;
  };
  /** The stored `fulfillments` source payload — event cards only. */
  fulfillments?: {
    leg?: string;
    customer_collecting?: boolean;
    customer_returning?: boolean;
  };
  /** Derived at index time — see `DERIVED_FIELDS["cards:pick_bucket"]`. */
  pick_bucket?: string;
  sources: Array<{
    collection?: string;
    uid?: string;
  }>;
  uid_thread: string;
  uid_assignees?: string[];
  recurrence_parent_uid?: string;
  created_by: TypesenseActorRef;
  updated_by?: TypesenseActorRef;
  created_at: number;
  updated_at?: number;
}

// ── Threads ─────────────────────────────────────────────────────────

/**
 * Typesense document type for threads (core#60).
 *
 * ⚠️ **The `threads` config is `enabled: false`** — a reserved slot, since
 * thread-level search can pivot off comment hits. It is declared here anyway
 * because {@link TypesenseDocumentMap} is about **type reachability from
 * manager's typed search surface**, not about liveness: `enabled` defaults to on
 * and `bookings` is disabled *and* mapped. A map keyed on liveness would drop a
 * type the moment someone toggled a flag.
 */
export interface ThreadDocument {
  id: string;
  uid: string;
  sources: Array<{
    collection?: string;
    uid?: string;
  }>;
  title?: string;
  last_message_preview?: string;
  last_message_at?: number;
  comment_count: number;
  created_by: TypesenseActorRef;
  updated_by?: TypesenseActorRef;
  created_at: number;
  updated_at?: number;
}

// ── Suppliers ───────────────────────────────────────────────────────
/**
 * A supplier as indexed in Typesense.
 *
 * `xero_id` is optional here and `string | null` on the stored document: the
 * translate path omits a null rather than sending one, matching the
 * `optional: true` declaration in `typesense/suppliers.ts`.
 */
export interface SupplierDocument {
  id: string;
  uid: string;
  name: string;
  active: boolean;
  xero_id?: string;
  created_by?: TypesenseActorRef;
  updated_by?: TypesenseActorRef;
  updated_at: number;
}

// ── Purchases ───────────────────────────────────────────────────────

/**
 * A purchase as indexed in Typesense (api-cloudrun#1220). `reference` is
 * optional here and `string | null` on the stored document: the translate path
 * omits a null rather than sending one.
 */
export interface PurchaseDocument {
  id: string;
  uid: string;
  number: number;
  number_str?: string;
  status: string;
  counterparty: { uid?: string; name: string };
  /** The store the goods come to (v5, C8): a uid, labelled by the reader. */
  uid_store: string;
  subject?: string;
  reference?: string;
  /** Every item arm; `type` is the buy/subrent/usage/direct facet that replaced the document `kind` (api-cloudrun#1407). */
  items?: Array<{ type?: string; uid?: string; name?: string }>;
  /** 6e-0a (ruling 32): the bill mirror. */
  bills?: Array<{ uid: string; number: number; status: string }>;
  /** 6e-0a (ruling 32): the supplier-credit mirror. */
  credits?: Array<{ uid: string; number: number; status: string }>;
  total_cents?: number;
  total_cents_str?: string;
  /** v6 (one-document-model D5): the initiator's totals; the old pair above goes in v7. */
  totals?: { total_cents?: number; total_cents_str?: string };
  created_by?: TypesenseActorRef;
  updated_by?: TypesenseActorRef;
  date_fs: number;
  created_at?: number;
  updated_at?: number;
}

/** A purchase bill as indexed in Typesense. No `store`, no `status`. */
export interface PurchaseBillDocument {
  id: string;
  uid: string;
  number: number;
  number_str?: string;
  number_purchases: number[];
  status: string;
  counterparty: { uid?: string; name: string };
  origin: string;
  xero_document: string;
  xero_id?: string;
  subject?: string;
  reference?: string;
  items?: Array<{ type?: string; uid?: string; name?: string }>;
  totals?: {
    total_cents?: number;
    total_cents_str?: string;
    amount_paid_cents?: number;
    amount_paid_cents_str?: string;
    amount_credited_cents?: number;
    amount_credited_cents_str?: string;
    amount_void_cents?: number;
    amount_void_cents_str?: string;
    amount_due_cents?: number;
    amount_due_cents_str?: string;
  };
  created_by?: TypesenseActorRef;
  updated_by?: TypesenseActorRef;
  date_fs: number;
  due_date_fs?: number;
  created_at?: number;
  updated_at?: number;
}

/** A supplier credit as indexed in Typesense. `items` may be empty on the stored document. */
export interface PurchaseCreditDocument {
  id: string;
  uid: string;
  number: number;
  number_str?: string;
  counterparty: { uid?: string; name: string };
  origin: string;
  reason: string;
  status: string;
  xero_id?: string;
  reference?: string;
  items?: Array<{ type?: string; uid?: string; name?: string }>;
  totals?: { total_cents?: number; total_cents_str?: string };
  remaining_credit_cents?: number;
  remaining_credit_cents_str?: string;
  created_by?: TypesenseActorRef;
  updated_by?: TypesenseActorRef;
  date_fs: number;
  created_at?: number;
  updated_at?: number;
}

/** A purchase receipt as indexed in Typesense (one-document-model 7a): the fulfillment's twin, no price. */
export interface PurchaseReceiptDocument {
  id: string;
  uid: string;
  number: number;
  number_str?: string;
  status: string;
  counterparty: { uid?: string; name: string };
  subject?: string;
  reference?: string;
  /** The store the units come to (custody ruling 215). */
  uid_store: string;
  /** The receipt's own date, as epoch ms. */
  date_fs: number;
  destinations: Array<{
    delivery?: { uid?: string; address?: TypesenseAddressFields };
    collection?: { uid?: string; address?: TypesenseAddressFields };
    dates?: { delivery_start_fs?: number; collection_start_fs?: number; collection_end_fs?: number };
  }>;
  items?: Array<{ uid?: string; name?: string; type?: string; quantity?: number; path?: string }>;
  due_at_fs?: number;
  created_at?: number;
  updated_at: number;
}

export interface TypesenseDocumentMap {
  bookings: BookingDocument;
  cards: CardDocument;
  "chart-of-accounts": ChartOfAccountsDocument;
  comments: CommentDocument;
  contacts: ContactDocument;
  destinations: DestinationDocument;
  invoices: InvoiceDocument;
  "credit-notes": CreditNoteDocument;
  locations: LocationDocument;
  orders: OrderDocument;
  fulfillments: FulfillmentDocument;
  organizations: OrganizationDocument;
  "out-of-service": OutOfServiceDocument;
  products: ProductDocument;
  purchases: PurchaseDocument;
  "purchase-bills": PurchaseBillDocument;
  "purchase-credits": PurchaseCreditDocument;
  "purchase-receipts": PurchaseReceiptDocument;
  stores: StoreDocument;
  tags: TagDocument;
  suppliers: SupplierDocument;
  templates: TemplateDocument;
  "template-components": TemplateComponentDocument;
  threads: ThreadDocument;
  "tracking-categories": TrackingCategoryDocument;
  users: UserDocument;
  "webshop-products": WebshopProductDocument;
}
