/**
 * **The custody field-class freeze table** — which fields of a fulfillment or a
 * purchase receipt an edit may still change, and when. The custody role's twin of
 * `INVOICE_FIELD_FREEZE` (`schemas/invoice.ts`) and `INITIATOR_FIELD_FREEZE`
 * (`schemas/initiator-freeze.ts`).
 *
 * Read it only through `custodyFieldIsFrozen` (`@cfs/core/utils/field-freeze`).
 *
 * @module
 */
import type { FulfillmentItemType } from "./fulfillment.ts";
import type { FreezeEnforcement } from "./initiator-freeze.ts";
import type { PurchaseReceiptLineItemType } from "./purchase-receipt.ts";

/** A key on any arm of a row union, not only the keys every arm shares. */
type RowKey<T> = T extends unknown ? keyof T : never;

/**
 * The classes a custody document's editable fields fall into.
 *
 * Explicit tuple type rather than `as const` alone: core#43 is JSR's npm
 * `.d.ts` emit truncating an inferred tuple.
 */
export const CUSTODY_FIELD_CLASSES: readonly ["quantity"] = ["quantity"];

/** One of {@link CUSTODY_FIELD_CLASSES}. */
export type CustodyFieldClass = typeof CUSTODY_FIELD_CLASSES[number];

/** When a custody field class freezes, what a writer then does, and what it covers. */
export type CustodyFieldFreezeContract = FreezeEnforcement & {
  /** One answer per row. */
  scope: "line";
  /**
   * `"below_units_in"` — a LOWERING that would leave the row below the units it has
   * moved past the plan. A raise is always allowed, even on a row that already
   * holds more units than it states.
   */
  frozen_when: "below_units_in";
  /** The row keys in the class, per side, typed against the stored rows. */
  members: {
    receivable: readonly [RowKey<FulfillmentItemType>, ...RowKey<FulfillmentItemType>[]];
    payable: readonly [keyof PurchaseReceiptLineItemType, ...(keyof PurchaseReceiptLineItemType)[]];
  };
};

/** **The one freeze table for fulfillments and purchase receipts** (owner, 2026-12-11): the rule is the same on both sides. */
export const CUSTODY_FIELD_FREEZE: Readonly<
  Record<CustodyFieldClass, CustodyFieldFreezeContract>
> = {
  quantity: {
    scope: "line",
    frozen_when: "below_units_in",
    enforced: "refuse",
    enforced_by: [
      "api-cloudrun/src/services/fulfillmentEdits.ts::below_handled",
      "api-cloudrun/src/services/receiptEdits.ts::below_received",
    ],
    members: { receivable: ["quantity"], payable: ["quantity"] },
  },
};
