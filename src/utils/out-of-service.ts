/**
 * Out-of-service record helpers — the status rule and the breakdown sums.
 *
 * `deriveOOSStatus` used to live in api-cloudrun `src/services/outOfService.ts`
 * while the booking path wrote a literal `status: "active"` beside it. One rule,
 * one author: both writers and the manager's preview read this.
 *
 * @module
 */
import {
  OOS_BREAKDOWN_KEYS,
  OOS_BREAKDOWN_TERMINAL_KEYS,
  OOS_FIELD_CLASSES,
  OOS_FIELD_FREEZE,
  type OOSBreakdown,
  oosBucketQuantity,
  type OOSFieldClass,
  type OOSReasonType,
  type OOSStatusType,
  type OutOfService,
  sumOOSBuckets,
} from "../schemas/mod.ts";
import { TERMINAL_OOS_STATUSES } from "./stock.ts";

/**
 * A breakdown with every bucket at zero, `returned_to_supplier` included.
 *
 * It is a WRITER — the api seeds every new record from it — so stating the key
 * is what moves storage toward the required declaration (release order step 5).
 * It waited for prod manager to read the fifth bucket, which it now does.
 */
export function emptyOOSBreakdown(): OOSBreakdown {
  return { flagged: 0, away: 0, written_off: 0, returned_to_service: 0, returned_to_supplier: 0 };
}

/**
 * Units the breakdown places. Σ ≤ `quantity`: the shortfall is a record not yet
 * in effect (a future start), whose units are still in service on their shelf.
 */
export function sumOOSBreakdown(breakdown: OOSBreakdown): number {
  return sumOOSBuckets(breakdown);
}

/**
 * The record's status, derived — never client-set.
 *
 * - `canceled` once `canceled_at` is set;
 * - `complete` once every unit is RESOLVED — written off, back in service, or
 *   settled to its supplier (`OOS_BREAKDOWN_TERMINAL_KEYS`);
 * - `active` otherwise — including a record not yet in effect, whose units are
 *   in no bucket.
 *
 * The old `number` parameter is gone: it existed only to tell `draft` from
 * `planned`, and neither is a status any more.
 */
export function deriveOOSStatus(
  record: Pick<OutOfService, "quantity" | "breakdown" | "canceled_at">,
): OOSStatusType {
  if (record.canceled_at != null) return "canceled";
  const { breakdown, quantity } = record;
  if (quantity > 0 && sumOOSBuckets(breakdown, OOS_BREAKDOWN_TERMINAL_KEYS) === quantity) {
    return "complete";
  }
  return "active";
}

/**
 * Why a record may not be canceled, or `null` when it may — the api's refusal,
 * which the manager's Cancel Record button did not check (gap G11 (a)). A record
 * with units still flagged on a shelf or away at a vendor describes units that
 * are out of service now; canceling it would put them back into service with no
 * movement. Return them to service or write them off first.
 */
export function oosCancelRefusal(
  record: Pick<OutOfService, "quantity" | "breakdown" | "canceled_at">,
): string | null {
  if (deriveOOSStatus(record) === "canceled") return "This out-of-service record is already canceled.";
  const held = sumOOSBuckets(record.breakdown, ["flagged", "away"]);
  if (held > 0) {
    return `Cannot cancel: ${held} unit(s) are still out of service. Return them to service, write them off or return them to their supplier first.`;
  }
  return null;
}

// ── the freeze ───────────────────────────────────────────────────────

/** A stored record, as the freeze reads it. */
export type FreezableOOS = Pick<OutOfService, "number" | "status" | "reason" | "breakdown" | "dates" | "supplier" | "destination">;

/**
 * An edit of a record, as the freeze judges it: only what the request STATES.
 *
 * ⚠️ `breakdown` is the COMPLETE next breakdown. An omitted bucket reads as 0,
 * which would look like units leaving it. The writer's own changes are not part
 * of the edit: it clears `dates.end` when a record reopens.
 */
export interface OOSRecordEdit {
  status?: OOSStatusType;
  reason?: OOSReasonType;
  breakdown?: OOSBreakdown;
  /** Compared by `uid`: the writer rebuilds the snapshot. */
  supplier?: { uid: string } | null;
  dates?: { start?: string | null; end?: string | null };
  /** Compared by `uid`, once an address has been resolved to its destination. */
  destination?: { uid: string } | null;
}

/**
 * **Does this edit reopen a closed record?** It does when units leave a resolved
 * bucket (`OOS_BREAKDOWN_TERMINAL_KEYS`): found after a write-off, a supplier
 * settle that was a mistake, or a return to service undone (rulings 325, 330).
 * An edit that also cancels the record reopens nothing.
 */
export function oosEditReopens(record: Pick<OutOfService, "breakdown">, edit: Pick<OOSRecordEdit, "breakdown" | "status">): boolean {
  const { breakdown } = edit;
  return breakdown !== undefined && edit.status !== "canceled" &&
    OOS_BREAKDOWN_TERMINAL_KEYS.some((key) => oosBucketQuantity(breakdown, key) < oosBucketQuantity(record.breakdown, key));
}

/**
 * **May an operator still change this class of field on an out-of-service
 * record?** The accessor over `OOS_FIELD_FREEZE`; `true` means frozen. Pass
 * `edit` when judging a write that may reopen the record.
 */
export function oosFieldIsFrozen(
  record: Pick<OutOfService, "status" | "breakdown">,
  cls: OOSFieldClass,
  edit: Pick<OOSRecordEdit, "breakdown" | "status"> = {},
): boolean {
  switch (OOS_FIELD_FREEZE[cls].frozen_when) {
    case "closed":
      return TERMINAL_OOS_STATUSES.has(record.status) && !oosEditReopens(record, edit);
  }
}

/** Two instants are one, whatever offset each is written in. */
const sameInstant = (a: string | null, b: string | null): boolean => a === b || (a !== null && b !== null && Date.parse(a) === Date.parse(b));

/** Whether `edit` states a value for `cls` other than the stored one. */
function oosFieldChanges(record: FreezableOOS, cls: OOSFieldClass, edit: OOSRecordEdit): boolean {
  switch (cls) {
    case "breakdown": {
      const { breakdown } = edit;
      return breakdown !== undefined && OOS_BREAKDOWN_KEYS.some((k) => oosBucketQuantity(breakdown, k) !== oosBucketQuantity(record.breakdown, k));
    }
    case "reason":
      return edit.reason !== undefined && edit.reason !== record.reason;
    case "status":
      return edit.status !== undefined && edit.status !== record.status;
    case "supplier":
      return edit.supplier !== undefined && (edit.supplier?.uid ?? null) !== (record.supplier?.uid ?? null);
    case "dates":
      return (["start", "end"] as const).some((bound) => {
        const next = edit.dates?.[bound];
        return next !== undefined && !sameInstant(next, record.dates[bound] ?? null);
      });
    case "destination":
      return edit.destination !== undefined && (edit.destination?.uid ?? null) !== (record.destination?.uid ?? null);
  }
}

/**
 * **Why an edit of an out-of-service record is refused, or `null`**: it would
 * change a frozen class ({@link oosFieldIsFrozen}). Compared by VALUE, so an echoed
 * field is never refused. The move between buckets is judged separately
 * (`serviceBreakdownViolation`, `@cfs/core/utils/custody`).
 */
export function oosEditRefusal(record: FreezableOOS, edit: OOSRecordEdit): string | null {
  const frozen = OOS_FIELD_CLASSES.filter((cls) => oosFieldIsFrozen(record, cls, edit) && oosFieldChanges(record, cls, edit));
  if (frozen.length === 0) return null;
  return `Out-of-service record #${record.number} is ${record.status}, so its ${frozen.join(", ")} cannot change. ` +
    "To reopen it, bring back units that were written off, returned to their supplier or returned to service.";
}
