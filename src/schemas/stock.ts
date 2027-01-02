/**
 * The two stock documents — Firestore collections: `stock`, `stock-locks`.
 *
 * They replace `stock-summaries` + `public-stock-summaries` (the internal doc and
 * its sanitized twin) with **one** projection, and add the serialization token
 * that gives the oversell gate something to compare-and-set against. The plan doc
 * this used to cite is deleted, as a landed plan should be; the reasoning that had
 * to survive it is here, the availability model and engine are the `cfs-availability`
 * skill's, and the api-cloudrun writer, token and gate are that repo's
 * `stock-availability` skill's.
 *
 * ## Why one collection now, when there were two
 *
 * The twin existed because {@link Stock}'s predecessor carried a booking's uid,
 * number and full breakdown, none of which an anonymous reader may see — so a
 * second document held the same intervals with the identifying fields stripped,
 * and its audit grew an invariant asserting the two agreed byte-for-byte.
 * (That audit, `audit-stock-summaries.ts`, is deleted with the pair;
 * `scripts/audit-stock.ts` is the one that checks this document.)
 *
 * Pre-reducing removes the reason for the split rather than automating it: an
 * entry is now `{ start, end, quantity, kind }` and there is nothing left to
 * strip, so one document serves the operator UI and the public storefront, under
 * one security rule (`allow read: if true`), with one writer and half the writes.
 * That is affordable **because the projection has exactly one writer** — the
 * rebuild — so changing its shape is a rewrite of one function, not a fan-out.
 *
 * ⚠️ **`kind` is the one thing a reader learns beyond the number, and it is
 * deliberate.** The operator UI's stock panel breaks its count into Booked and
 * Out Of Service, so the distinction has to survive pre-reduction or that feature
 * dies with the twin. What it discloses to an anonymous reader is
 * "unavailable because booked" vs "unavailable because out of service" —
 * materially less than the old internal doc (no uid, no booking number, no order,
 * no OOS reason, no breakdown), and in particular **not correlatable**: a
 * booking's doc id is `orderUid:productUid:destUid`, so a uid-keyed entry would
 * have let an outsider join across products and read *"someone booked these 12
 * items for these dates"*. An anonymous interval cannot. If that trade is ever
 * revisited, the alternative is not "add the twin back" — it is to drop `kind`
 * and have the operator UI count from `bookings` / `out-of-service` directly,
 * which it already reads for the per-section lists.
 *
 * ## The bounds carry no `_fs` twin, on purpose
 *
 * Every *source* datetime is stored twice — the canonical Chicago-offset ISO
 * string and a `_fs` Firestore `Timestamp` — because Firestore orders and
 * range-filters on the `Timestamp`, and `bookings`/`out-of-service` are queried
 * that way. **Nothing queries an array member**, so inside `unavailable[]` the
 * twin buys nothing and costs a second thing to keep in step. One bound per side,
 * in the schema-enforced canonical form.
 *
 * **Null means open-ended** (`start: null` = −∞, `end: null` = +∞) — one rule for
 * bookings and OOS alike, and load-bearing rather than a formality: a pending
 * *sale* booking carries no end date because a sold unit does not come back, so
 * it must keep consuming stock in every window after its sale date until the
 * booking completes and an operator's `sale` transaction drops `quantity_held`.
 * Collapsing a null end to a point would hand those units back as available the
 * day after the sale — a live oversell.
 *
 * ## What is deliberately absent
 *
 * - **No `version`.** Nothing does optimistic concurrency against availability.
 *   The CAS loop that guards a claim is entirely server-side (a precondition
 *   failure is re-read and retried before the client hears anything), and the
 *   public gate's staleness signal is its 409 carrying the real number, so a
 *   client-supplied token would have nothing to do.
 * - **No `type`.** Its predecessor denormed `inventory-ledgers/{P}.type`, and the
 *   only consumer that ever read it was the audit invariant checking it still
 *   matched the ledger — a field whose sole reader is the check that the field is
 *   fresh. Dropping it makes `type_stale` unrepresentable instead of policed.
 */
import { z } from "zod";
import { FirestoreId } from "./_uid.ts";
import { chicagoInstant } from "./_datetime.ts";
import { FirestoreTimestamp, type FirestoreTimestampType } from "./common.ts";

/** What made an interval unavailable. The only non-quantitative fact a reader gets. */
export const STOCK_UNAVAILABLE_KINDS = ["booking", "oos"] as const;
/** Union of {@link STOCK_UNAVAILABLE_KINDS}. */
export type StockUnavailableKindType = typeof STOCK_UNAVAILABLE_KINDS[number];
/** Zod enum for {@link StockUnavailableKindType}. */
export const StockUnavailableKindEnum: z.ZodType<StockUnavailableKindType> = z.enum(
  STOCK_UNAVAILABLE_KINDS,
);

/**
 * One pre-reduced, anonymous unavailable interval.
 *
 * `quantity` is what the source **still consumes**, already folded — a booking
 * contributes `heldByBooking` (which excludes a sale's `out` units, since the
 * sale movement already dropped `quantity_held`), an OOS record contributes its
 * full `quantity` until terminal. An entry that consumes nothing is not written
 * at all: it would affect no answer while disclosing that something exists.
 */
export interface StockUnavailableEntry {
  start: string | null;
  end: string | null;
  quantity: number;
  kind: StockUnavailableKindType;
}

/**
 * What added time-bounded SUPPLY. Each kind is drawn as its own row by the
 * operator panel.
 *
 * - `subrent` — a live subrent line, over its hire window.
 * - `inbound` — the unreceived remainder of a live BUY line, from its pair's
 *   `delivery_start` (its expected arrival, C8) on (api-cloudrun#1228). Open-ended: an overdue delivery
 *   keeps counting until it is received or short-closed (owner, 2026-10-27),
 *   and the operator panel marks it overdue. The public hard gate does not
 *   count it, so a late delivery cannot oversell a web customer — see
 *   `computeStockAvailability`'s `supplyKinds`.
 */
export const STOCK_SUPPLY_KINDS = ["subrent", "inbound"] as const;
/** Union of {@link STOCK_SUPPLY_KINDS}. */
export type StockSupplyKindType = typeof STOCK_SUPPLY_KINDS[number];
/** Zod enum for {@link StockSupplyKindType}. */
export const StockSupplyKindEnum: z.ZodType<StockSupplyKindType> = z.enum(STOCK_SUPPLY_KINDS);

/**
 * One pre-reduced, anonymous SUPPLY interval: units that will be in CFS's
 * hands over `[start, end]` and are not in `quantity_held` yet, or not as
 * owned stock. A live subrent's line counts from the moment the purchase exists
 * (owner, 2026-10-24), not from receipt. A buy line's inbound counts its
 * unreceived remainder: a receipt moves units out of this entry and into
 * `quantity_held`, so `held + inbound` does not change.
 *
 * Anonymous for the reason {@link StockUnavailableEntry} is: no purchase uid,
 * no supplier. A SEPARATE array, never a third `STOCK_UNAVAILABLE_KINDS`
 * member, because the fold SUMS every unavailable entry overlapping a window
 * and must take the MINIMUM of supply over it — the two are opposite
 * reductions.
 *
 * `quantity` is what the line still supplies: `quantity − returned` on a
 * subrent, `quantity − received` on a buy, each its row's custody (C8).
 *
 * ⚠️ **`end` is per KIND.** An `inbound` entry is `[delivery_start, +∞)`, so its
 * `end` is always `null` and the schema refuses a bound. A `subrent` entry
 * carries its hire's due-back date — or `null` on a STANDING subrent (a hire
 * with no end, `PurchaseItemDates.end: null`, api-cloudrun#1392 folded into
 * api-cloudrun#1407 D8), read as +∞ like a sale booking's. The engine adds no
 * `end + 1ms` candidate for a null end.
 */
export interface StockSupplyEntry {
  start: string;
  end: string | null;
  quantity: number;
  kind: StockSupplyKindType;
}

/**
 * Window-independent availability inputs for one product. Doc id == `uid` ==
 * `uid_product` == the product's / inventory-ledger's Firestore id.
 *
 * The window enters only as an overlap filter, so **any** window is derivable
 * from this one document by `computeStockAvailability`
 * (`@cfs/core/utils/stock`) — on the server, in the browser against an
 * `onSnapshot`, or over a plain JSON fixture, with no round-trip and no document
 * minted per question asked.
 */
export interface Stock {
  uid: string;
  uid_product: string;
  /**
   * A copy of `inventory-ledgers/{P}.quantity_held` — units in CFS's CUSTODY,
   * rented-in units included (see {@link quantity_rented_in}) — **`null` when the product is
   * uncounted**, which availability reads as unbounded: `quantity_available` is
   * `null`, while `quantity_booked` and `quantity_out_of_service` are still
   * computed, because for an uncounted product they are the whole point (the
   * Booked tab, per-day demand). See `InventoryLedger.quantity_held`.
   */
  quantity_held: number | null;
  /**
   * A copy of `inventory-ledgers/{P}.quantity_rented_in` — the part of
   * {@link quantity_held} that is rented in, so a reader can take OWNED units
   * (`held − rented_in`) without a second document. Required since beta B: every
   * projection was rebuilt by `api-cloudrun/scripts/backfill-purchase-kind.ts` (since deleted)
   * on 2026-10-24.
   */
  quantity_rented_in: number;
  unavailable: StockUnavailableEntry[];
  /**
   * Time-bounded supply — see {@link StockSupplyEntry}. `[]` when nothing is
   * hired in or inbound. Required on the same terms as {@link quantity_rented_in}.
   */
  supply: StockSupplyEntry[];
  /**
   * The value of `stock-locks/{P}.seq` this projection was built from — a
   * **watchdog** field, not a client token and not a concurrency guard.
   *
   * It buys one thing: a freshness check that costs **two point reads** (this
   * against the token's `seq`) instead of re-reading every booking and OOS record
   * for the product and re-folding them. That is what makes a frequent check
   * affordable, so the expensive recompute-and-diff can stay on a slow cadence.
   *
   * ⚠️ **It proves the projection SAW every claim, never that it folded them
   * correctly.** An equal `seq` says no claim has landed since the rebuild read
   * its sources; it says nothing about arithmetic, so it does not replace the
   * recompute — it decides how often the recompute has to run.
   *
   * Since P4 the token also moves on a **supply** change, so an equal `seq` now
   * covers `quantity_held` as well as `unavailable[]` — see {@link StockLock.seq}
   * for why that widening was a correctness fix rather than tidiness.
   */
  claim_seq: number;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/**
 * The per-product serialization token — one document per product, whose *only*
 * content is a counter, and whose only writers are claim writers.
 *
 * ## Why the token is a separate document from {@link Stock}
 *
 * A claim has to be serializable per product: read the sources, decide, write —
 * and refuse if anyone claimed the same product in between. Firestore's only
 * write preconditions are `exists` and `lastUpdateTime`; there is no
 * field-value precondition. So the thing being preconditioned on must be a
 * document that **nothing else writes**:
 *
 * - Preconditioning on `stock/{P}` itself fails, because the rebuild writes it
 *   constantly — every claim would lose to a projection refresh that changed
 *   nothing it cared about.
 * - Reading-then-writing one document inside a transaction is the hot-doc
 *   read-modify-write pathology, measured at **60–87 s per contender** against
 *   **1.3–1.5 s** for the compare-and-set form.
 *
 * Hence: read outside, write under `lastUpdateTime`. A loser is told so in
 * ~266 ms and retries against fresh state, rather than blocking to a deadline.
 *
 * ## What a forgotten bump costs, and why that is the cheap failure
 *
 * A writer that claims stock without bumping `seq` loses serialization under an
 * exact race — i.e. a possible oversell, which is what **every** write does
 * today. It fails soft and self-corrects on the next claim. Contrast the shape
 * this design rejected (the projection holding claims as a delta), where the
 * symmetric slip is a claim that is never *released*: stock consumed forever,
 * repairable only by a rebuild. Under a query-rebuilt projection the absence of
 * a row IS the release, and an absence cannot be forgotten.
 */
export interface StockLock {
  uid: string;
  uid_product: string;
  /**
   * Monotonically increasing count of **changes to any input of an availability
   * answer** for this product. Only its *movement* is meaningful — nothing reads
   * the value as a quantity.
   *
   * ⚠️ **"Claim" here means demand AND supply, and that is wider than it first
   * shipped.** P3 bumped this for the demand side only — a booking or an
   * out-of-service record, the things that populate {@link Stock.unavailable}.
   * P4 added the supply side: a movement that changes
   * `inventory-ledgers/{P}.quantity_held` bumps it too.
   *
   * The reason is the gate's arithmetic, not symmetry.
   * `available = (quantity_held − quantity_rented_in) − booked(w) − oos(w) + supply(w)`,
   * where `supply(w)` is the least supply over the window, reads `quantity_held`,
   * `quantity_rented_in` and `supply[]` as inputs, and this counter exists so that
   * *"everything I read is still true"* is one precondition. Leaving supply out makes that promise false in the one
   * direction that oversells: a write-off or a loss landing between a claimer's
   * read and its write **lowers** `quantity_held` invisibly, so the claimer
   * commits against stock that no longer exists. (An increase is conservative —
   * it only refuses more than necessary — so the exposure is one-sided, which is
   * exactly why it is easy to miss.)
   *
   * A booking-mediated supply change was already covered, and that is what made
   * the gap look closed: a sale check-out drops `quantity_held` *and* moves the
   * booking, and the booking write bumps this. The uncovered decreases are the
   * ones with no booking — a write-off, a loss, a damage transaction, and any
   * reversal of one.
   *
   * The field is still named `seq` (and its mirror {@link Stock.claim_seq}) after
   * the narrower meaning: a rename is a schema change plus a migration of every
   * document in both environments, for no behavioural gain. Read the name as
   * historical and this docstring as the contract.
   */
  seq: number;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

const StockUnavailableEntrySchema: z.ZodType<StockUnavailableEntry> = z.strictObject({
  start: chicagoInstant().meta({ column: true, label: "Start" }).nullable(),
  end: chicagoInstant().meta({ column: true, label: "End" }).nullable(),
  // `.min(1)` restates the reducers' own rule — an entry that consumes nothing is
  // never emitted — so it cannot fire on anything `unavailableFromBooking` /
  // `unavailableFromOOS` produced. It is here for a hand-built entry, which is
  // the only way a zero could arrive, and which is exactly what should be
  // refused rather than stored as a disclosure that affects no answer.
  quantity: z.int().min(1).meta({ column: true, label: "Quantity" }),
  kind: StockUnavailableKindEnum.meta({ column: true, label: "Kind" }),
});

const StockSupplyEntrySchema: z.ZodType<StockSupplyEntry> = z.strictObject({
  start: chicagoInstant().meta({ column: true, label: "Start" }),
  end: chicagoInstant().meta({ column: true, label: "End" }).nullable(),
  // An entry that supplies nothing is never written, as on `unavailable[]`.
  quantity: z.int().min(1).meta({ column: true, label: "Quantity" }),
  kind: StockSupplyKindEnum.meta({ column: true, label: "Kind" }),
}).superRefine((e, ctx) => {
  // An inbound delivery counts until it is received or short-closed, so it has
  // no bound. A hire's bound is its due-back date, or none on a standing
  // subrent (D8) — so a subrent may be either.
  if (e.kind === "inbound" && e.end !== null) {
    ctx.addIssue({ code: "custom", path: ["end"], message: "an inbound supply interval is open-ended" });
  } else if (e.end !== null && Date.parse(e.end) < Date.parse(e.start)) {
    ctx.addIssue({ code: "custom", path: ["end"], message: "a supply interval ends at or after it starts" });
  }
});

/** Zod schema for {@link Stock}. */
export const StockSchema: z.ZodType<Stock> = z.strictObject({
  uid: FirestoreId,
  uid_product: FirestoreId,
  // Mirrors `inventory-ledgers/{P}.quantity_held` exactly (`z.number().min(0)`),
  // deliberately NOT tightened to `z.int()`. This is a copy of the ledger's
  // number, and a projection stricter than its source refuses to store a value
  // the source permits — which fails the rebuild rather than the write that
  // created the situation. Nullable for the same reason: the ledger's `null`
  // (uncounted) has to survive the copy.
  quantity_held: z.number().min(0).meta({ column: true, label: "Quantity Held" }).nullable(),
  quantity_rented_in: z.int().min(0).meta({ column: true, label: "Rented In" }),
  unavailable: z.array(StockUnavailableEntrySchema).meta({ label: "Unavailable" }),
  supply: z.array(StockSupplyEntrySchema).meta({ label: "Supply" }),
  claim_seq: z.int().min(0).meta({ column: true, label: "Claim Seq" }),
  created_at: FirestoreTimestamp.meta({ column: true, label: "Created" }),
  updated_at: FirestoreTimestamp.meta({ column: true, label: "Updated" }),
}).meta({
  title: "Stock",
  collection: "stock",
  displayDefaults: {
    columns: ["quantity_held", "unavailable.kind", "unavailable.quantity", "claim_seq"],
    filters: {},
    sort: { column: null, direction: "desc" },
  },
});

/** Zod schema for {@link StockLock}. */
export const StockLockSchema: z.ZodType<StockLock> = z.strictObject({
  uid: FirestoreId,
  uid_product: FirestoreId,
  seq: z.int().min(0).meta({ column: true, label: "Seq" }),
  created_at: FirestoreTimestamp.meta({ column: true, label: "Created" }),
  updated_at: FirestoreTimestamp.meta({ column: true, label: "Updated" }),
}).meta({
  title: "Stock Lock",
  collection: "stock-locks",
  displayDefaults: {
    columns: ["seq", "updated_at"],
    filters: {},
    sort: { column: null, direction: "desc" },
  },
});
