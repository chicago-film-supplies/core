/**
 * Billing out-of-service units — what an `out-of-service` record has been
 * billed, what is left to bill, and the lines a replacement invoice is seeded
 * with. A lost or damaged unit bills as a `replacement` line, offered by
 * default; a cleaning or maintenance one bills as a `service` line, on request
 * ({@link OOS_BILLING_POLICY}).
 *
 * ## Billed is DERIVED, never stored on the record
 *
 * An invoice line bills records by naming them with a share each
 * (`InvoiceDocLineItemType.out_of_service`, valid on `type: "replacement"` and
 * `type: "service"`; read through {@link outOfServiceEntries}). What
 * a record has been billed is the sum of its shares across every invoice that
 * is not `void`:
 *
 * ```
 * billed(record)   = Σ entry.quantity  over every line's out_of_service entry naming record.uid,
 *                                      on invoices whose status !== "void"
 * unbilled(record) = record.quantity − billed(record)
 * ```
 *
 * A line may bill several records (W4R, owner ruling 16): two records of one
 * replacement twin under one parent merge into one line, and each still bills
 * its own share. {@link mergeOutOfServiceEntries}, {@link fitOutOfServiceEntries}
 * and {@link splitOutOfServiceEntries} are the one author of a line's entries
 * when lines merge, change quantity or split.
 *
 * So there is no marker to release when an invoice is voided or a line is
 * deleted — the sum simply stops counting it.
 *
 * ## One module, two askers
 *
 * The manager calls {@link seedReplacementLines} to OFFER the lines; the API
 * calls {@link overbilledOutOfService} to WARN of an over-bill — an advisory
 * `overbilled_out_of_service` in the response and an `oos_overbilled` log line,
 * never a refusal (api-cloudrun#1147: the invoice is what is billed, and the
 * operator may bill past the record). Both read the same sum, so the offer and
 * the warning cannot disagree. `computeDocumentDiffs` reads it too, for a
 * record's `invoiced` figure.
 *
 * ⚠️ **The sum is only as complete as the invoices passed in.** A caller must
 * pass EVERY invoice whose `query_by_out_of_service` names the records in
 * question (one `array-contains-any` query per ≤30 uids). A partial list
 * under-counts: the offer re-offers units already billed, and the warning
 * misses a double bill.
 *
 * @module
 */
import { parseBookingId } from "./booking-id.ts";
import { formatUnitRanges, serialAt } from "./units.ts";
import { type CatalogRateLike, catalogRateSnapshot } from "./price-formulas.ts";
import {
  billsOutOfService,
  type OOSReasonType,
  type OutOfServiceEntryType,
  outOfServiceEntries,
  type OutOfServiceLinkCarrier,
} from "../schemas/common.ts";
import { CUSTODY_RULES, OOS_BREAKDOWN_KEYS, oosBucketUnits, OUT_OF_SERVICE_KEYS, type OOSUnitsType, type UnitType } from "../schemas/mod.ts";

/**
 * Whether a unit marked into `reason` off `held` may be billed to the customer:
 * the `billable` flag of that MARK row in `CUSTODY_RULES`. The one source both
 * billing constants below derive from, so the custody table, the offer and the
 * document diff cannot disagree about which reasons are charged.
 */
function markIsBillable(reason: OOSReasonType): boolean {
  const mark = CUSTODY_RULES.find((r) => r.direction === "forward" && r.from === "held" && r.to === reason);
  if (!mark) throw new Error(`no custody rule marks units off out into "${reason}"`);
  return mark.billable;
}

/**
 * The `out-of-service` reasons a customer is billed for by default — `lost`
 * and `damaged` today, read off `CUSTODY_RULES[*].billable` (stock campaign P1).
 */
export const BILLABLE_OOS_REASONS: readonly OOSReasonType[] = OUT_OF_SERVICE_KEYS.filter(markIsBillable);

/** How one out-of-service reason is billed. */
export interface OosBillingPolicy {
  /** The invoice line `type` that bills a record of this reason. */
  line_type: "replacement" | "service";
  /**
   * `default` — the manager offers the line unasked (a lost or damaged unit is
   * always charged). `on_request` — nothing is offered or flagged until an
   * operator asks, because most cleaning and maintenance is not billed.
   */
  offer: "default" | "on_request";
}

/**
 * The billing policy per `out-of-service` reason — total, so a fifth reason is
 * a compile error here rather than a record nobody can bill.
 *
 * ⚠️ **The pairing is the API's to enforce, not the schema's**: the invoice
 * line refine sees a line's `type` but never its record's `reason`.
 * {@link BILLABLE_OOS_REASONS} stays the DEFAULT-offered set — the offer's
 * query and the document diff's "fulfilled but not invoiced" flag read it, and
 * widening it would flag every cleaning record as unbilled.
 */
export const OOS_BILLING_POLICY: Record<OOSReasonType, OosBillingPolicy> = {
  lost: { line_type: "replacement", offer: offerFor("lost") },
  damaged: { line_type: "replacement", offer: offerFor("damaged") },
  cleaning: { line_type: "service", offer: offerFor("cleaning") },
  maintenance: { line_type: "service", offer: offerFor("maintenance") },
};

/** A billable mark is offered unasked; anything else only on request. */
function offerFor(reason: OOSReasonType): OosBillingPolicy["offer"] {
  return markIsBillable(reason) ? "default" : "on_request";
}

/** The invoice line `type` that bills a record of this reason. */
export function oosLineTypeFor(reason: OOSReasonType): "replacement" | "service" {
  return OOS_BILLING_POLICY[reason].line_type;
}

/** The fields of an `out-of-service` record the billing arithmetic reads. */
export interface ReplacementSourceRecord {
  uid: string;
  uid_product: string;
  reason: string;
  status: string;
  quantity: number;
  query_by_sources: readonly string[];
  /** The order row the record was raised from (ruling 65a D8), or `null` when it names none. */
  path_source_item: readonly string[] | null;
  /** The units the record names, or `null` when it names none (a bulk product, a historic loss). */
  units: OOSUnitsType | null;
  /** `start` is when the units went out of service — the instant whose serials a line names. */
  dates: { start: string | null };
}

/** The fields of a unit the seed reads: the serial it carried when the record opened. */
export type ReplacementSourceUnit = Pick<UnitType, "number" | "serial_history">;

/** The fields of an invoice the billed sum reads. */
export interface ReplacementBillingInvoice {
  uid: string;
  status: string;
  items: ReadonlyArray<{ type: string } & OutOfServiceLinkCarrier>;
}

/** The fields of an order the seed reads. */
export interface ReplacementSourceOrder {
  uid: string;
  items: ReadonlyArray<{
    uid: string;
    type: string;
    path: readonly string[];
    price?: { replacement_cents?: number | null } | null;
  }>;
}

/** The fields of a product the seed reads — the rental and its replacement twin. */
export interface ReplacementSourceProduct {
  uid: string;
  name: string;
  uid_linked_replacement?: string;
  /** A replacement twin is on a flat formula: its one open rate is its unit price. */
  price?: { rates?: readonly CatalogRateLike[] } | null;
  /** The twin's description opens its line's — never the rental's. */
  description?: string | null;
}

/** One replacement line to offer, before it is placed on an invoice. */
export interface ReplacementLineSeed {
  /** The record this line bills — both its provenance and its double-bill key. */
  uid_out_of_service: string;
  /** The rental product that was lost or damaged. */
  uid_rental_product: string;
  /**
   * The replacement twin to bill (`Product.uid_linked_replacement`), or `null`
   * when the rental has none — a legacy product. The line is still offered, as
   * a custom `replacement` line carrying {@link name}, so it is never silently
   * dropped; {@link warning} says why.
   */
  uid_product: string | null;
  name: string;
  /** Units still to bill: the record's quantity less what non-void invoices bill. */
  quantity: number;
  /**
   * Per-unit value in integer cents — the line's flat rate: the order line's
   * quoted `price.replacement_cents` (what the customer was told), falling back
   * to the twin's open rate, else `0`.
   */
  base_cents: number;
  /**
   * The destination pair (leg) the unit went out on, read off the record's
   * booking source — the section of the invoice the line belongs under. `null`
   * for a record attached to the order with no booking.
   */
  uid_pair: string | null;
  reason: string;
  /** Every unit the record names, ascending; `[]` when it names none. */
  units: number[];
  /**
   * The line's description: the replacement TWIN's own description (never the
   * rental's), then on a second line each unit with the serial it carried when
   * it went out of service, where one was recorded —
   * `"Otto Two Wire Surveillance Kit\nUnits 1017 (S/N 902ZAE5968), 1042"`. With
   * no serial to name, the units are ranges (`"Units 1017–1019"`); with no
   * units, the twin's description alone. Only when both are empty does it fall
   * back to the reason (`"Lost"`), so the line is never blank.
   *
   * The reason is otherwise left off: the line sits under a "Lost"/"Damaged"
   * group since beta.588/589, and a line built from scratch here used to drop
   * the product's description that every ordinary product line carries
   * (invoice 2462, 2026-10-20). Owner, 2026-10-08: a replacement line names the
   * serial of what it bills for.
   */
  description: string;
  warning: string | null;
}

/**
 * Units billed per record, over every non-void invoice passed in.
 *
 * @param invoices - Every invoice that could bill the records in question — see
 *   the module docs for why the list must be complete.
 * @param excludeInvoiceUid - An invoice to leave out of the sum: the one being
 *   rewritten, whose NEW lines the caller adds itself.
 */
export function billedOutOfService(
  invoices: readonly ReplacementBillingInvoice[],
  excludeInvoiceUid?: string,
): Map<string, number> {
  const billed = new Map<string, number>();
  for (const invoice of invoices) {
    if (invoice.status === "void" || invoice.uid === excludeInvoiceUid) continue;
    for (const item of invoice.items) {
      for (const entry of outOfServiceEntries(item)) {
        billed.set(entry.uid, (billed.get(entry.uid) ?? 0) + entry.quantity);
      }
    }
  }
  return billed;
}

/** Is this record a lost/damaged unit a customer can be billed for? */
export function isBillableOutOfService(record: Pick<ReplacementSourceRecord, "reason" | "status">): boolean {
  return (BILLABLE_OOS_REASONS as readonly string[]).includes(record.reason) && record.status !== "canceled";
}

/** Is this record a cleaning/maintenance unit an operator can ask to bill? */
export function isOnRequestBillableOutOfService(
  record: Pick<ReplacementSourceRecord, "reason" | "status">,
): boolean {
  const policy = (OOS_BILLING_POLICY as Record<string, OosBillingPolicy | undefined>)[record.reason];
  return policy?.offer === "on_request" && record.status !== "canceled";
}

/**
 * Every record whose lines would bill more than it holds, given the lines an
 * invoice is about to carry. The API's over-bill advisory: an empty result
 * means nothing to warn about. It never refuses a write (api-cloudrun#1147).
 *
 * @param lines - The invoice's lines as they will be written.
 * @param records - Every record those lines name.
 * @param otherInvoices - Every OTHER invoice naming those records (complete).
 */
export function overbilledOutOfService(
  lines: ReadonlyArray<OutOfServiceLinkCarrier>,
  records: readonly Pick<ReplacementSourceRecord, "uid" | "quantity">[],
  otherInvoices: readonly ReplacementBillingInvoice[],
  invoiceUid?: string,
): Array<{ uid_out_of_service: string; quantity: number; billed_elsewhere: number; billing_here: number }> {
  const billed = billedOutOfService(otherInvoices, invoiceUid);
  const here = new Map<string, number>();
  for (const line of lines) {
    for (const entry of outOfServiceEntries(line)) {
      here.set(entry.uid, (here.get(entry.uid) ?? 0) + entry.quantity);
    }
  }
  const byUid = new Map(records.map((r) => [r.uid, r]));
  const out: Array<{ uid_out_of_service: string; quantity: number; billed_elsewhere: number; billing_here: number }> =
    [];
  for (const [uid, billing_here] of here) {
    const quantity = byUid.get(uid)?.quantity ?? 0;
    const billed_elsewhere = billed.get(uid) ?? 0;
    if (billed_elsewhere + billing_here > quantity) {
      out.push({ uid_out_of_service: uid, quantity, billed_elsewhere, billing_here });
    }
  }
  return out;
}

/**
 * The leg a record's unit went out on, and the replacement value the order
 * quoted for its line — both read off the ROW the record names
 * (`path_source_item`, ruling 65a D8) when its booking source is on this order.
 * Two rows of one booking may quote different replacement values, and only the
 * record's row says which one the customer was told for these units.
 *
 * A record on this order's booking that names no row still has its LEG (the
 * booking id carries it) and quotes nothing: the twin's rate stands, rather
 * than one of the booking's rows chosen for it. `uid_pair` is `null` for a
 * record attached to the order with no booking.
 */
function bookingSourceOf(
  order: ReplacementSourceOrder,
  record: Pick<ReplacementSourceRecord, "query_by_sources" | "path_source_item">,
): { uid_pair: string | null; quoted: number | null } {
  const parsed = record.query_by_sources
    .filter((source) => source.startsWith("bookings:"))
    .map((source) => parseBookingId(source.slice("bookings:".length)))
    .find((p) => p !== null && p.orderUid === order.uid);
  if (parsed === undefined || parsed === null) return { uid_pair: null, quoted: null };
  const row = record.path_source_item;
  if (row === null) return { uid_pair: parsed.destUid, quoted: null };
  const rel = row.join("/");
  const line = order.items.find((i) => i.path.join("/") === rel);
  const cents = line?.price?.replacement_cents;
  return { uid_pair: row[0], quoted: typeof cents === "number" && cents > 0 ? cents : null };
}

/** Title-cased reason: "Lost" / "Damaged". */
function reasonLabel(reason: string): string {
  return reason.length === 0 ? reason : reason[0].toUpperCase() + reason.slice(1);
}

/** Every unit a record names, in any bucket, ascending. */
function recordUnits(units: OOSUnitsType | null): number[] {
  if (units === null) return [];
  return OOS_BREAKDOWN_KEYS.flatMap((k) => oosBucketUnits(units, k)).sort((a, b) => a - b);
}

/** See {@link ReplacementLineSeed.description}. */
function replacementDescription(
  record: Pick<ReplacementSourceRecord, "reason" | "dates">,
  numbers: readonly number[],
  units: ReadonlyMap<number, ReplacementSourceUnit>,
  productDescription: string,
): string {
  const detail = unitDetail(record, numbers, units);
  const parts = [productDescription, detail].filter((part) => part.length > 0);
  return parts.length > 0 ? parts.join("\n") : reasonLabel(record.reason);
}

/** The units a record names, with the serial each carried at its start: `"Units 1017 (S/N …), 1042"`. */
function unitDetail(
  record: Pick<ReplacementSourceRecord, "dates">,
  numbers: readonly number[],
  units: ReadonlyMap<number, ReplacementSourceUnit>,
): string {
  if (numbers.length === 0) return "";
  const noun = numbers.length === 1 ? "Unit" : "Units";
  const serials = numbers.map((n) => {
    const unit = units.get(n);
    return unit ? serialAt(unit, record.dates.start) : null;
  });
  if (serials.every((s) => s === null)) return `${noun} ${formatUnitRanges(numbers)}`;
  return `${noun} ${numbers.map((n, i) => serials[i] === null ? `${n}` : `${n} (S/N ${serials[i]})`).join(", ")}`;
}

/**
 * The replacement lines to offer for one order: one per billable record sourced
 * from it with units left to bill.
 *
 * Pure — the caller supplies the records (`query_by_sources` contains
 * `orders:<uid>`), every invoice naming them, and the products (each record's
 * rental plus its linked twin). A product missing from `products` is treated
 * as having no twin.
 *
 * `units` is every unit the records name, keyed by number — the serials a
 * line's description prints. A number missing from it prints without a serial,
 * so a caller that cannot read `units` still gets the numbers.
 */
export function seedReplacementLines(
  order: ReplacementSourceOrder,
  records: readonly ReplacementSourceRecord[],
  invoices: readonly ReplacementBillingInvoice[],
  products: ReadonlyMap<string, ReplacementSourceProduct>,
  units: ReadonlyMap<number, ReplacementSourceUnit>,
): ReplacementLineSeed[] {
  const billed = billedOutOfService(invoices);
  const orderKey = `orders:${order.uid}`;
  const seeds: ReplacementLineSeed[] = [];

  for (const record of records) {
    if (!isBillableOutOfService(record) || !record.query_by_sources.includes(orderKey)) continue;
    const quantity = record.quantity - (billed.get(record.uid) ?? 0);
    if (quantity <= 0) continue;

    const { uid_pair, quoted } = bookingSourceOf(order, record);

    const rental = products.get(record.uid_product);
    const twinUid = rental?.uid_linked_replacement ?? null;
    const twin = twinUid ? products.get(twinUid) : undefined;
    const twinCents = catalogRateSnapshot(twin?.price?.rates ?? [], null)[0]?.amount_cents;
    const base_cents = quoted ?? (typeof twinCents === "number" ? twinCents : 0);
    const rentalName = rental?.name ?? record.uid_product;
    const numbers = recordUnits(record.units);

    seeds.push({
      uid_out_of_service: record.uid,
      uid_rental_product: record.uid_product,
      uid_product: twin ? twin.uid : null,
      name: twin ? twin.name : `Replacement: ${rentalName}`,
      quantity,
      base_cents,
      uid_pair,
      reason: record.reason,
      units: numbers,
      description: replacementDescription(record, numbers, units, twin?.description ?? ""),
      warning: twin ? null : `${rentalName} has no linked replacement product; billed as a custom line`,
    });
  }
  return seeds;
}

/** The reason → charge-product map (`BillingSettings.oos_charge_products`). */
export interface OnRequestChargeProducts {
  cleaning: string | null;
  maintenance: string | null;
}

/** One cleaning/maintenance service line to offer, before it is placed on an invoice. */
export interface OnRequestLineSeed {
  /** The record this line bills — both its provenance and its double-bill key. */
  uid_out_of_service: string;
  /** The `service` product that bills this reason (`settings/billing`). */
  uid_product: string;
  /** That product's name — "Cleaning" or "Maintenance". */
  name: string;
  /** The unit that was cleaned or maintained, for the line's description. */
  rental_name: string;
  /** Units still to bill: the record's quantity less what non-void invoices bill. */
  quantity: number;
  /** Always `0`: the product is `$0` and the operator prices the line. */
  base_cents: 0;
  /** The leg the unit went out on; `null` for a record with no booking. */
  uid_pair: string | null;
  reason: string;
}

/**
 * The cleaning/maintenance service lines to offer for one order: one per
 * on-request record sourced from it with units left to bill, whose reason has a
 * resolvable charge product.
 *
 * ⚠️ **A reason whose product is unset (`null`), or set to a product missing
 * from `products`, yields NO seed** — the action hides rather than failing an
 * invoice (api-cloudrun#1163). That differs from {@link seedReplacementLines},
 * which offers a custom line when a twin is missing: a lost unit is always
 * owed, a cleaning charge is only ever offered.
 *
 * Pure — same inputs as {@link seedReplacementLines} plus the settings map. The
 * caller supplies the charge products and each record's rental in `products`.
 */
export function seedOnRequestLines(
  order: ReplacementSourceOrder,
  records: readonly ReplacementSourceRecord[],
  invoices: readonly ReplacementBillingInvoice[],
  charge: OnRequestChargeProducts,
  products: ReadonlyMap<string, ReplacementSourceProduct>,
): OnRequestLineSeed[] {
  const billed = billedOutOfService(invoices);
  const orderKey = `orders:${order.uid}`;
  const seeds: OnRequestLineSeed[] = [];

  for (const record of records) {
    if (!isOnRequestBillableOutOfService(record) || !record.query_by_sources.includes(orderKey)) continue;
    const productUid = record.reason === "cleaning"
      ? charge.cleaning
      : record.reason === "maintenance"
      ? charge.maintenance
      : null;
    const product = productUid ? products.get(productUid) : undefined;
    if (!productUid || !product) continue;

    const quantity = record.quantity - (billed.get(record.uid) ?? 0);
    if (quantity <= 0) continue;

    seeds.push({
      uid_out_of_service: record.uid,
      uid_product: productUid,
      name: product.name,
      rental_name: products.get(record.uid_product)?.name ?? record.uid_product,
      quantity,
      base_cents: 0,
      uid_pair: bookingSourceOf(order, record).uid_pair,
      reason: record.reason,
    });
  }
  return seeds;
}

export { billsOutOfService, outOfServiceEntries };

/**
 * Two lines' entries as ONE line's: shares of a record named on both are
 * summed, records keep the order they first appear in (`a` then `b`). The
 * merge-on-add of a replacement line onto a line of the same twin under the
 * same parent (W4R, ruling 16). The result sums to the two lines' quantities.
 */
export function mergeOutOfServiceEntries(
  a: readonly OutOfServiceEntryType[],
  b: readonly OutOfServiceEntryType[],
): OutOfServiceEntryType[] {
  const out: OutOfServiceEntryType[] = [];
  const at = new Map<string, number>();
  for (const entry of [...a, ...b]) {
    const i = at.get(entry.uid);
    if (i === undefined) {
      at.set(entry.uid, out.length);
      out.push({ uid: entry.uid, quantity: entry.quantity });
    } else out[i] = { uid: entry.uid, quantity: out[i].quantity + entry.quantity };
  }
  return out;
}

/**
 * The same entries re-shared over a new line `quantity`, so their shares sum
 * to it: in order, each entry keeps the smaller of its share and what is left;
 * any excess lands on the LAST entry. No entry is ever dropped — a line a close
 * cut to 0, or a partial bill's row, keeps naming its records at 0 (an entry's
 * share may be 0, `OutOfServiceEntry`).
 *
 * Deterministic and idempotent: an unchanged quantity returns equal entries.
 * The caller owns which units a re-share should favour when that matters; this
 * is the rule a writer applies when nobody chose (a close, a partial bill's
 * projection, a substitution's offset).
 *
 * @throws on an empty list, which no line stores (`OutOfServiceList` is `.min(1)`).
 */
export function fitOutOfServiceEntries(
  entries: readonly OutOfServiceEntryType[],
  quantity: number,
): OutOfServiceEntryType[] {
  if (entries.length === 0) throw new Error("fitOutOfServiceEntries: a line names at least one record");
  let left = Math.max(0, quantity);
  const out = entries.map((entry) => {
    const share = Math.min(entry.quantity, left);
    left -= share;
    return { uid: entry.uid, quantity: share };
  });
  out[out.length - 1] = { uid: out[out.length - 1].uid, quantity: out[out.length - 1].quantity + left };
  return out;
}

/**
 * A split of a line into the `moved` units that go to a new row and the rest
 * that stay, with the entries divided to match: the moved side takes entries
 * FIRST-come, as {@link fitOutOfServiceEntries} does. A record whose share on a
 * side is 0 is left off that side, unless it is the side's only record (a side
 * always names one, since `OutOfServiceList` is `.min(1)`).
 *
 * @throws when `moved` is not strictly between 0 and the entries' total.
 */
export function splitOutOfServiceEntries(
  entries: readonly OutOfServiceEntryType[],
  moved: number,
): { moved: OutOfServiceEntryType[]; kept: OutOfServiceEntryType[] } {
  const total = entries.reduce((s, e) => s + e.quantity, 0);
  if (!(moved > 0 && moved < total)) {
    throw new Error(`splitOutOfServiceEntries: moved ${moved} must be between 0 and ${total}, exclusive`);
  }
  const take = fitOutOfServiceEntries(entries, moved);
  const rest = entries.map((e, i) => ({ uid: e.uid, quantity: e.quantity - take[i].quantity }));
  const nonZero = (side: OutOfServiceEntryType[]) => {
    const kept = side.filter((e) => e.quantity > 0);
    return kept.length > 0 ? kept : [side[0]];
  };
  return { moved: nonZero(take), kept: nonZero(rest) };
}
