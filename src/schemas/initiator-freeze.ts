/**
 * **The initiator field-class freeze table** — which fields of an order or a
 * purchase an edit may still change, and when. The initiator's twin of
 * `INVOICE_FIELD_FREEZE` (`schemas/invoice.ts`); custody documents have
 * `CUSTODY_FIELD_FREEZE` (`schemas/custody-freeze.ts`).
 *
 * Read it only through `initiatorFieldIsFrozen` (`@cfs/core/utils/field-freeze`),
 * so the writers' refusals, the offers (`edit_items.frozen_classes`) and the
 * manager's locks are one answer.
 *
 * One table per role rather than one for all, because the roles read different
 * facts: billing reads settled money, an initiator its status and each line's
 * custody and billing, a custody document each row's stages, and an
 * out-of-service record (`schemas/out-of-service-freeze.ts`) its closed statuses.
 *
 * @module
 */
import type { Order, OrderDocLineItemType } from "./order.ts";
import type { Purchase, PurchaseItem } from "./purchase.ts";
import type { SharedLineType } from "./side.ts";

/**
 * The classes an initiator's editable fields fall into.
 *
 * Explicit tuple type rather than `as const` alone: core#43 is JSR's npm
 * `.d.ts` emit truncating an inferred tuple.
 */
export const INITIATOR_FIELD_CLASSES: readonly [
  "items",
  "unit_cost",
  "hire_start",
  "basis",
  "product",
  "grain",
  "line_days",
] = ["items", "unit_cost", "hire_start", "basis", "product", "grain", "line_days"];

/** One of {@link INITIATOR_FIELD_CLASSES}. */
export type InitiatorFieldClass = typeof INITIATOR_FIELD_CLASSES[number];

/** A side on which a class names no field, and why. The class is never frozen there. */
export interface FreezeNotApplicable {
  /** Why the side has no such field to freeze, as a domain fact. */
  not_applicable: string;
}

/**
 * What a writer does with a change to a frozen field, and where:
 *
 * - `"refuse"` — the write is a 400. `enforced_by` names every refusing call site
 *   as `<repo>/<path>::<anchor>`, the propagation catalog's form: the anchor is a
 *   literal that occurs in the file, never a line number. Each repo's suite
 *   resolves the refs it can see.
 * - `"keep"` — nothing is refused; the derivation reuses the stored value.
 */
export type FreezeEnforcement =
  | { enforced: "refuse"; enforced_by: readonly [string, ...string[]] }
  | { enforced: "keep" };

/** When an initiator field class freezes, what a writer then does, and what it covers. */
export type InitiatorFieldFreezeContract = FreezeEnforcement & {
  /** `"document"`: one answer per initiator. `"line"`: one per line, so a reader must state the line's facts. */
  scope: "document" | "line";
  /**
   * - `"canceled"` — on a canceled initiator.
   * - `"finished"` — on finished business, `{complete, canceled}` (`TERMINAL_ORDER_STATUSES`).
   * - `"units_in"` — once custody has moved units at the line.
   * - `"touched"` — once a billing document names the line or custody has moved
   *   units for it (`initiatorLineTouched`).
   */
  frozen_when: "canceled" | "finished" | "units_in" | "touched";
  /** The line types the class exists on; `null` is every type, and every document-scope class. */
  line_types: readonly SharedLineType[] | null;
  /**
   * The document and line keys in the class, per side, typed against the stored
   * shapes. DESCRIPTIVE: `price` sits in several classes, and the writers decide
   * each class over what the edit means, never by comparing these keys.
   */
  members: {
    receivable: readonly [keyof Order | keyof OrderDocLineItemType, ...(keyof Order | keyof OrderDocLineItemType)[]] | FreezeNotApplicable;
    payable: readonly [keyof Purchase | keyof PurchaseItem, ...(keyof Purchase | keyof PurchaseItem)[]] | FreezeNotApplicable;
  };
};

/**
 * **The one freeze table for orders and purchases.**
 *
 * ⚠️ `items` freezes on `canceled` ALONE. A `complete` initiator takes an edit,
 * which reopens it (`deriveInitiatorStatus`): finished business is not an edit lock.
 *
 * ⚠️ `basis` on an order is withheld by the offer (`change_basis`) but refused by
 * no order writer, so its `enforced_by` names the purchase writer only.
 */
export const INITIATOR_FIELD_FREEZE: Readonly<
  Record<InitiatorFieldClass, InitiatorFieldFreezeContract>
> = {
  items: {
    scope: "document",
    frozen_when: "canceled",
    enforced: "refuse",
    enforced_by: [
      'api-cloudrun/src/services/orders.ts::assertInitiatorEdit("receivable"',
      'api-cloudrun/src/services/purchases.ts::assertInitiatorEdit("payable"',
    ],
    line_types: null,
    members: { receivable: ["items", "destinations"], payable: ["items", "destinations"] },
  },
  unit_cost: {
    scope: "line",
    frozen_when: "units_in",
    enforced: "refuse",
    enforced_by: ["core/src/utils/line-edit.ts::unit_cost_locked"],
    line_types: ["sale"],
    members: {
      receivable: { not_applicable: "an order line has no unit cost; the cost of what it ships is the ledger's" },
      payable: ["price"],
    },
  },
  hire_start: {
    scope: "line",
    frozen_when: "units_in",
    enforced: "refuse",
    enforced_by: ["api-cloudrun/src/services/purchases.ts::assertHireStartsHold"],
    line_types: ["rental"],
    members: {
      receivable: { not_applicable: "an order's window moves by extension, and an edit leaves a handled row as it is (custody rulings 229, 323)" },
      payable: ["destinations"],
    },
  },
  basis: {
    scope: "line",
    frozen_when: "touched",
    enforced: "refuse",
    enforced_by: ["api-cloudrun/src/services/purchases.ts::assertBasisChange"],
    line_types: null,
    members: { receivable: ["price"], payable: ["price"] },
  },
  product: {
    scope: "line",
    frozen_when: "touched",
    enforced: "refuse",
    enforced_by: ["api-cloudrun/src/services/purchases.ts::has history, so its product cannot change"],
    line_types: ["sale", "rental"],
    members: {
      receivable: { not_applicable: "an order edit leaves a handled row as it is (custody rulings 229, 323, 334), so a new product is a removal and an add" },
      payable: ["uid"],
    },
  },
  grain: {
    scope: "line",
    frozen_when: "touched",
    enforced: "refuse",
    enforced_by: ["api-cloudrun/src/services/purchases.ts::assertMovesKeepTheirGrain("],
    line_types: null,
    members: {
      receivable: { not_applicable: "an order edit leaves a handled row where it is (custody rulings 229, 323, 334), so a line may move to another leg" },
      payable: ["path"],
    },
  },
  line_days: {
    scope: "document",
    frozen_when: "finished",
    enforced: "keep",
    line_types: null,
    members: {
      receivable: ["price"],
      payable: { not_applicable: "a purchase's time lines are priced by their bills, not by days it stores" },
    },
  },
};
