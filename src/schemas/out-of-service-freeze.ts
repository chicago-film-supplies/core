/**
 * **The out-of-service field-class freeze table** — which fields of an
 * out-of-service record an edit may still change, and when. The record's twin of
 * `INVOICE_FIELD_FREEZE` (`schemas/invoice.ts`), `INITIATOR_FIELD_FREEZE`
 * (`schemas/initiator-freeze.ts`) and `CUSTODY_FIELD_FREEZE`
 * (`schemas/custody-freeze.ts`).
 *
 * A fourth table rather than a custody row because a record has its own closed
 * statuses and its own way back: it has no side, and it reopens when units leave
 * a resolved bucket.
 *
 * Read it only through `oosFieldIsFrozen` and `oosEditRefusal`
 * (`@cfs/core/utils/out-of-service`).
 *
 * @module
 */
import type { FreezeEnforcement } from "./initiator-freeze.ts";
import type { OutOfService } from "./out-of-service.ts";

/**
 * The classes an out-of-service record's editable fields fall into.
 *
 * Explicit tuple type rather than `as const` alone: core#43 is JSR's npm
 * `.d.ts` emit truncating an inferred tuple.
 */
export const OOS_FIELD_CLASSES: readonly [
  "breakdown",
  "reason",
  "status",
  "supplier",
  "dates",
  "destination",
] = ["breakdown", "reason", "status", "supplier", "dates", "destination"];

/** One of {@link OOS_FIELD_CLASSES}. */
export type OOSFieldClass = typeof OOS_FIELD_CLASSES[number];

/** When an out-of-service field class freezes, what a writer then does, and what it covers. */
export type OOSFieldFreezeContract = FreezeEnforcement & {
  /**
   * `"closed"` — on a `complete` or `canceled` record (`TERMINAL_OOS_STATUSES`),
   * unless the same write reopens it (`oosEditReopens`). Judged at what the write
   * leaves, as an initiator's freeze is, so one save may reopen and edit.
   */
  frozen_when: "closed";
  /** The record keys in the class. */
  members: readonly [keyof OutOfService, ...(keyof OutOfService)[]];
};

/** The one api check that refuses every class. */
const OOS_EDIT_REFUSERS: readonly [string, ...string[]] = ["api-cloudrun/src/services/outOfService.ts::oosEditRefusal("];

/**
 * **The one freeze table for out-of-service records.** A closed record's
 * movements are in the ledger, so nothing on it changes until it is reopened
 * (supplier, dates and destination: owner, 2026-12-11).
 *
 * Its owner (`hire`) is not a class: an owner change moves only open units, and a
 * closed record has none (`planOwnerChange`).
 */
export const OOS_FIELD_FREEZE: Readonly<Record<OOSFieldClass, OOSFieldFreezeContract>> = {
  breakdown: { frozen_when: "closed", enforced: "refuse", enforced_by: OOS_EDIT_REFUSERS, members: ["breakdown", "units"] },
  reason: { frozen_when: "closed", enforced: "refuse", enforced_by: OOS_EDIT_REFUSERS, members: ["reason"] },
  status: { frozen_when: "closed", enforced: "refuse", enforced_by: OOS_EDIT_REFUSERS, members: ["status"] },
  supplier: { frozen_when: "closed", enforced: "refuse", enforced_by: OOS_EDIT_REFUSERS, members: ["supplier"] },
  dates: { frozen_when: "closed", enforced: "refuse", enforced_by: OOS_EDIT_REFUSERS, members: ["dates"] },
  destination: { frozen_when: "closed", enforced: "refuse", enforced_by: OOS_EDIT_REFUSERS, members: ["destination"] },
};
