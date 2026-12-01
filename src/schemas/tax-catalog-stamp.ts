/**
 * TaxCatalogStamp document schema — Firestore singleton: settings/tax-catalog
 *
 * **The version of the tax catalog** (`taxes-codes` + `taxes-rates` +
 * `taxes-classes`), bumped by every catalog writer in the SAME transaction as
 * its catalog change (api-cloudrun#1580). It carries no catalog data — it is
 * the one document a pricer reads to learn whether the catalog it holds in
 * memory is still the catalog in Firestore.
 *
 * Why a document and not a cache TTL: an API process caches the catalog, and
 * nothing can broadcast an edit to every running instance. A pricing
 * transaction therefore reads this document alongside its first read and, on
 * a mismatch, prices with a freshly loaded catalog. Because the stamp is read
 * inside the transaction, a concurrent catalog write conflicts with it: the
 * save either commits wholly before the edit or retries and sees it.
 *
 * ⚠️ **Compare versions by INEQUALITY, never `>`.** `settings` mirrors prod →
 * dev, so dev's stamp can be set to a LOWER number than dev's own writes had
 * reached; any change is a change.
 *
 * ⚠️ **A catalog edit that bypasses the writers does not move the stamp**, so
 * no cache sees it until the process recycles. Edit the catalog only through
 * the API writers.
 *
 * An ABSENT document is a valid state — no catalog write has happened since the
 * stamp shipped — and reads as "no version", never as an error.
 *
 * The doc id is fixed at `tax-catalog`, so its `uid` is `"tax-catalog"` — a
 * documented exception to the auto-id rule, like `settings/billing`.
 */
import { z } from "zod";
import { ActorRef, type ActorRefType, type FirestoreTimestampType, TimestampFields } from "./common.ts";

/** The tax catalog version singleton (`settings/tax-catalog`). */
export interface TaxCatalogStamp {
  uid: "tax-catalog";
  /** Moves on every catalog write. Compare by inequality — see the module doc. */
  version: number;
  created_by: ActorRefType;
  updated_by: ActorRefType;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/** Zod schema for TaxCatalogStamp. */
export const TaxCatalogStampSchema: z.ZodType<TaxCatalogStamp> = z.strictObject({
  uid: z.literal("tax-catalog"),
  version: z.int().min(1),
  created_by: ActorRef,
  updated_by: ActorRef,
  ...TimestampFields,
}).meta({
  title: "Tax Catalog Stamp",
  collection: "settings",
  displayDefaults: {
    columns: ["updated_at"],
    filters: {},
    sort: { column: "updated_at", direction: "desc" },
  },
});
