/**
 * Store document schema — Firestore collection: stores
 */
import { z } from "zod";
import { FirestoreId } from "./_uid.ts";
import { checkNameKey, NameKey, UniqueNameInput } from "./_name-key.ts";
import { JurisdictionEnum, type JurisdictionType, type FirestoreTimestampType, TimestampFields, UidNameRef, type UidNameRefType } from "./common.ts";

/** A store document in Firestore. */
export interface Store {
  uid: string;
  name: string;
  /** `foldName(name)`, which the uniqueness guard looks up by equality. */
  name_key: string;
  default: boolean;
  /**
   * The store's one default location — and, since 2026-09-27, where EVERY
   * arrival lands: a check-in, a damaged return, a unit back from a vendor, a
   * lost unit found. Counting and identifying out-of-service returns happens
   * before anything is shelved, so units arrive on one known location and a
   * store transfer (`POST /store-transfers`, the one route that moves units)
   * shelves them, flagged units included.
   *
   * Read from THIS document, never from a ledger's per-location `default` flag,
   * which is re-stamped only when that ledger is next touched. `null` means an
   * arrival at this store is refused, not placed somewhere invented.
   */
  default_location: UidNameRefType | null;
  /**
   * The `destinations/{uid}` this store sells FROM — its origin for sourcing.
   *
   * Illinois **origin sourcing**: where CFS is not registered to collect in the
   * destination's jurisdiction, the sale is deemed to occur at the selling
   * location, so a Naperville delivery is taxed at this store's jurisdiction.
   * That is a rule, not a fallback — merging it with the out-of-state case
   * (which is **nexus**, a genuinely different legal reason) untaxes every
   * non-Chicago Illinois delivery.
   *
   * ⚠️ **A bare `uid_x`, deliberately NOT a `UidNameRef` like its sibling
   * `default_location`.** A `Destination` has no `name` field to denormalize;
   * `address.full` is the closest thing and it both exceeds the 100-char cap
   * and is `pii: "mask"`.
   *
   * ⚠️ **Not the same fact as `booking.uid_store`**, which records *which
   * store's stock filled this line*, per line, from `storeAllocation`. Origin
   * sourcing is a property of the DOCUMENT.
   *
   * 🔴 **REQUIRED and non-nullable since one-document-model 7a** (owner,
   * 2026-11-12). It is also where a PURCHASE's goods arrive: a purchase pair at
   * the store names this destination, as an order's in-store leg does
   * (api-cloudrun `substituteStoreEndpoints`), and every inbound booking must
   * name a place. A store with no address of its own is not a state CFS has —
   * both prod stores set one (CSR, deactivated, names its old 5660 W Taylor).
   */
  uid_destination: string;
  /**
   * **The ORIGIN** — the jurisdiction this store collects as, and the bottom of
   * `deriveJurisdiction`'s case 3 (origin sourcing). A Naperville delivery from
   * this store is taxed at THIS value.
   *
   * ⚠️ **Asserted, never derived — this is the one jurisdiction in the corpus
   * that must not come from an address.** Every other jurisdiction is a pure
   * function of `(address, origin)` resolved at read time, but making the ORIGIN
   * itself derive means an edited city or a bad geocode on our own warehouse
   * silently re-rates every non-collecting Illinois delivery. It is a property
   * of the selling business, not of a street.
   *
   * ⚠️ **It lives on the STORE, not on the store's `destinations/{uid}`.** It
   * did until api-cloudrun#591: `Destination.jurisdiction` held it, blank on 458
   * of 459 documents, where it read as "the tax jurisdiction of this address"
   * and was in fact "this address happens to be a selling location". A
   * destination is a long-lived reference reused across orders and years, so a
   * jurisdiction stamped on one goes wrong PROSPECTIVELY the day CFS registers
   * somewhere new — while a store's own jurisdiction is exactly the thing that
   * should be stated by hand.
   *
   * 🔴 **REQUIRED and non-nullable as of 2026-08-21**, and it used to say the
   * opposite: *"`null`/absent means this store has no declared origin, which is
   * a real answer and a reportable gap."* It is not an answer.
   * `requireOriginJurisdiction` (api-cloudrun `lib/destinations.ts`) THROWS on a
   * store that cannot resolve one, and that throw sits on the pricing path of
   * every order and invoice write assigned to the store — so "no origin" is an
   * outage for that store, not a gap someone reports. Making the field required
   * is what turns the throw into an unrepresentable state, which that function's
   * own docblock named as owed.
   *
   * **Required, not merely non-optional**: a stored `null` throws exactly like
   * an absent field, so `.nullable()` would have kept the defect representable
   * under a different spelling.
   *
   * Safe to tighten because the corpus was already clean — measured 2026-08-21,
   * **2 stores in prod and 2 in dev, all four carrying `"chicago"`** — so no
   * document migration was needed. ⚠️ That measurement is the precondition, not
   * a footnote: `StoreSchema` is a `z.strictObject`, so one store missing the
   * key would fail every parse the moment this landed (api-cloudrun#443's
   * shape). Re-measure before tightening any other field this way.
   */
  jurisdiction: JurisdictionType;
  crms_store_id: number;
  version: number;
  active: boolean;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/** Zod schema for Store. */
export const StoreSchema: z.ZodType<Store> = z.strictObject({
  uid: FirestoreId,
  name: z.string().min(1).max(100).meta({ column: true, label: "Name" }),
  name_key: NameKey,
  // Required (no `.default()`) because the Typesense config declares them so
  // and a `.default()` never materializes on a write — see the note in
  // `product.ts`. `active` carries `initial` so the create form still seeds
  // `true`.
  default: z.boolean().meta({ column: true, label: "Default" }),
  default_location: UidNameRef.nullable().meta({ label: "Default Location" }),
  // No `column: true` — `display-columns.test.ts` bans a heading ending in
  // "Uid", and there is no name to show in its place (see the docblock).
  uid_destination: FirestoreId,
  jurisdiction: JurisdictionEnum.meta({
    column: true,
    label: "Jurisdiction",
  }),
  crms_store_id: z.int(),
  version: z.int().min(0).default(0),
  active: z.boolean().meta({ initial: true, column: true, label: "Active" }),
  ...TimestampFields,
}).superRefine(checkNameKey).meta({
  title: "Store",
  collection: "stores",
  displayDefaults: {
    columns: ["name", "active", "default"],
    filters: { active: [true] },
    sort: { column: "name", direction: "asc" },
  },
});

/** Input type for creating a store. */
export interface CreateStoreInputType {
  uid: string;
  name: string;
  crms_store_id: number;
  default?: boolean;
  /**
   * ⚠️ **Required on the INPUT, and that is the half that makes the stored
   * field's requirement reachable.** Tightening `Store.jurisdiction` without
   * this leaves `createStore` unable to construct a valid document at all — the
   * API could no longer create a store, and only a script could repair one.
   */
  jurisdiction: JurisdictionType;
  /** The store's own `destinations/{uid}`. Required for the reason `jurisdiction` is: the stored field is. */
  uid_destination: string;
}
/** Input schema for creating a store. */
export const CreateStoreInput: z.ZodType<CreateStoreInputType> = z.object({
  uid: FirestoreId,
  name: UniqueNameInput,
  crms_store_id: z.int(),
  default: z.boolean().optional(),
  jurisdiction: JurisdictionEnum,
  uid_destination: FirestoreId,
});

/** Input type for updating a store. */
export interface UpdateStoreInputType {
  uid: string;
  name?: string;
  crms_store_id?: number;
  default?: boolean;
  active?: boolean;
  /**
   * Optional here and required on create, which is the ordinary patch shape —
   * but note it is **not nullable** on either. There is no way to un-declare a
   * store's origin, deliberately: the only reason to clear it would be to reach
   * the state the required field exists to forbid.
   */
  jurisdiction?: JurisdictionType;
  /** Optional, never nullable: a store's address can be repointed, not removed. */
  uid_destination?: string;
  version: number;
}
/** Input schema for updating a store. */
export const UpdateStoreInput: z.ZodType<UpdateStoreInputType> = z.object({
  uid: FirestoreId,
  name: UniqueNameInput.optional(),
  crms_store_id: z.int().optional(),
  default: z.boolean().optional(),
  active: z.boolean().optional(),
  jurisdiction: JurisdictionEnum.optional(),
  uid_destination: FirestoreId.optional(),
  version: z.int().min(0),
});
