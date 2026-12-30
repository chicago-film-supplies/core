/**
 * Which `@organization` permission reads one row of each customer-readable kind
 * of document, and who reads it as THEMSELVES (Own). The one table behind both
 * the search index's `accessible_to` and a file's `customer_scope`.
 *
 * INTERNAL — not an entrypoint in `deno.json`'s `exports` map. It sits in
 * `schemas/` because `FileSchema`'s refine reads it and `schemas/` cannot import
 * from `utils/`. `utils/access.ts` exports it to consumers.
 *
 * @module
 */
import type { OrganizationPermission } from "./permissions.ts";

/** Who reads a row as THEMSELVES (Own): nobody, the initiator, or the endpoint contacts too. */
export type OwnReaders = "none" | "initiator" | "initiator-and-endpoints";

/**
 * A kind of row a customer may read. The first three are the row-scoped search
 * indexes; a statement is not indexed, and exists only as a file.
 */
export type RowAccessKey = "orders" | "fulfillments" | "invoices" | "statements";

/** What reads one kind of row. */
export interface RowAccessContract {
  /** Held at the row's own node, or globally. */
  permission: OrganizationPermission;
  own: OwnReaders;
}

/** The contract of every {@link RowAccessKey}. */
export const ROW_ACCESS: Readonly<Record<RowAccessKey, RowAccessContract>> = {
  orders: { permission: "orders.read", own: "initiator" },
  // People named only for delivery or collection see the fulfillment, not the
  // order, so they do not see prices.
  fulfillments: { permission: "fulfillment.read", own: "initiator-and-endpoints" },
  // Own gives no invoices: one may cover several orders.
  invoices: { permission: "invoices.read", own: "none" },
  // A statement is a fold of invoices, so it is read as one.
  statements: { permission: "invoices.read", own: "none" },
};
