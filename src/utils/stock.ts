/**
 * Stock primitives — the interval rules, the two "how much does this consume"
 * definitions, and the reduce-and-fold pair that turns raw booking / OOS rows
 * into an availability answer. One place, so the availability engine, the shelf
 * allocator and the oversell gate cannot drift apart.
 *
 * Pure and db-free, like every `utils/*` module.
 *
 * ## The three layers, and why they are one module
 *
 * 1. **Primitives** — {@link heldByBooking}, {@link unitsClaimedOnShelves},
 *    {@link oosConsumes}, {@link boundMs}, {@link intervalsOverlap},
 *    {@link windowMs}. The rules that are easy to get subtly wrong.
 * 2. **Reducers** — {@link unavailableFromBooking}, {@link unavailableFromOOS}:
 *    one source document → the pre-reduced anonymous interval stored in
 *    `stock/{P}.unavailable[]`; and {@link supplyFromBooking}, an inbound
 *    booking → the SUPPLY interval stored in `stock/{P}.supply[]`.
 * 3. **The folds** — {@link computeStockAvailability}: that array + a window →
 *    the numbers. {@link peakStockConsumption}: that array alone → the instant
 *    at which most units are out at once, which is the window-free *"is this
 *    PHYSICALLY oversold?"* question the operator advisory signal asks.
 *
 * They sit together because **the projection writer and the oversell gate run
 * different halves of the same pipeline**. The rebuild runs (2) and stores the
 * result; a claim cannot use the stored result — it would be racing against the
 * projection's own freshness — so it reads the sources itself, runs (2) in
 * memory and then (3). Splitting the layers across modules would mean the
 * write path and the gate could come to disagree about what a booking consumes,
 * which is the exact failure this file exists to prevent.
 *
 * ## ⚠️ There are TWO consumption definitions, and they are not interchangeable
 *
 * This is the whole reason this module exists. The obvious refactor — "both
 * functions sum a booking's breakdown, so give them one implementation" — is
 * **wrong**, and the docstring that used to sit on the allocator's copy claimed
 * exactly that (*"the same definition as `quantity_booked`"*). It is deleted.
 *
 * They differ because they are subtracted from **different denominators**:
 *
 * | | {@link heldByBooking} | {@link unitsClaimedOnShelves} |
 * |---|---|---|
 * | subtracted from | `ledger.quantity_held` | `ledger.store_breakdown` |
 * | does a rental check-out move that number? | **no** — the units stay owned | **yes** — they leave the shelf |
 * | so `held` must… | still count (rental) | not be re-counted |
 * | asked by | `computeAvailability` | the allocator's netting |
 *
 * A rental check-out is `locations → bookings`: the units leave
 * `store_breakdown` and `locations/{id}.products[]` but stay owned, so
 * `quantity_held` is unchanged. That is why the identity is
 * `quantity_held === Σ store_breakdown + units out at live bookings` rather than
 * `quantity_held === Σ store_breakdown` — the two are equal only when nothing is
 * out on a job.
 *
 * So unifying these onto {@link heldByBooking} would make the allocator
 * **under-net for rentals** and point two pickers at the same physical unit;
 * unifying onto {@link unitsClaimedOnShelves} would make availability
 * double-subtract a sale's units. Both directions are bugs. Keep them separate,
 * keep them named, and keep this table.
 *
 * ⚠️ **Staged is a second exclusion on the SHELF base, not a third column**
 * (shelf-free-count D3). A location's `quantity_staged` (units at the `staged`
 * stage for a booking on EITHER ladder — prepped to go out, or received and not
 * yet put away (R1b) — at any location role) is subtracted beside
 * `quantity_out_of_service`: **free = `quantity − quantity_out_of_service −
 * quantity_staged`** (`shelfFree`, `utils/movements.ts`; `freeBreakdown`,
 * `utils/allocation.ts`). It answers "what may a draw take off this shelf",
 * which neither column above does: {@link heldByBooking} already counts those
 * units through the booking's `staged` key against `quantity_held`, and the
 * allocator's netting now nets PLAN entries only, so merging staged units into
 * either would subtract them twice.
 *
 * ## The `sale` / `rental` axis is ONE predicate now
 *
 * {@link heldByBooking} keyed on `type === "sale"` while `isBookingClosed`
 * (`utils/bookings.ts`) keyed on `type === "rental"`, so they disagreed about
 * `service`/`surcharge`. Both came to read `ownsKey` (`@cfs/core/schemas`),
 * which settles the split the way `isBookingClosed` had it: a service's `held`
 * units are not counted (stock campaign P1). Since custody unification C7 it is read off
 * `CUSTODY_LADDERS` instead, through {@link stageDemands}' closure clause (a
 * service, like a sale, ends at `held`) — the same set, pinned by
 * `tests/stock-predicates.test.ts`. No availability answer moved, because **0 of the 15
 * products behind prod's 439 `service` bookings carry an inventory ledger**
 * (measured 2026-08-13) — a ledger exists only for a `rental` or `sale` product,
 * so a service never reaches this function.
 *
 * ## What IS open: a sale can come back
 *
 * `sale` being terminal on `held` is the general rule, not an absolute one — a
 * sold item can be returned, for a refund or without one, and the transaction
 * system already models that (`sale_return`, alongside `check_in`). When it
 * happens the units re-enter `quantity_held` through that transaction and this
 * function needs no special case: a returned unit leaves `held` for `ended`,
 * and neither counts here.
 *
 * The gap is downstream, not here: **0 sale bookings in either environment have
 * `ended > 0`** (stored then as `returned`), i.e. the path has never been exercised end to end, and
 * fulfillment support for it is incomplete (api-cloudrun#513).
 */
import {
  type BookingLadderType,
  chainIndex,
  CUSTODY_LADDERS,
  CUSTODY_STAGES,
  type CustodyStage,
  type BookingTypeType,
  INBOUND_RECEIVED_KEYS,
  isCollectionLineType,
  recordBookingSources,
  OOS_BREAKDOWN_TERMINAL_KEYS,
  stageCloses,
  stageOwned,
  sumOOSBuckets,
} from "../schemas/mod.ts";
import type {
  BookingBreakdown,
  BookingStatusType,
  FirestoreTimestampType,
  FirestoreTimestampValue,
  OOSBreakdown,
  OOSBreakdownTerminalKeyType,
  OOSStatusType,
  Stock,
  StockSupplyEntry,
  StockSupplyKindType,
  StockUnavailableEntry,
} from "../schemas/mod.ts";
import { toChicagoEndOfDay, toChicagoInstant, toChicagoStartOfDay } from "./dates.ts";
import { sumBreakdownKeys } from "./bookings.ts";
import type { StageCounts } from "./custody-status.ts";

// ── The availability predicates (custody unification ruling 232, W1 step C7) ──
//
// Every count availability takes off a booking is ONE of these predicates over
// the stage vocabulary, DERIVED from `CUSTODY_LADDERS` (`schemas/custody-ladders.ts`)
// rather than spelled as a key list. `tests/stock-predicates.test.ts` pins each
// equal to today's key sets on every reachable cell, through the table's
// old→new key map. ⚠️ The table feeds the reducers through these predicates and
// nowhere else (ruling 232), so a W2 edit to the table (ruling 212 opening
// `lost`, ruling 226 splitting inbound `damaged`) reaches availability here,
// and the pins say which answer moved.
//
// | predicate | ladder | counts a stage when it is… |
// |---|---|---|
// | {@link stageDemands} | outbound | on the chain, `committed` or later, and not closed |
// | {@link stageClaimsShelf} | outbound | on the chain, `committed` or later, before `ended` (type-blind) |
// | {@link stageSupplies} | inbound | not closed and NOT owned |
// | {@link oosConsumes} | (a record) | an unresolved out-of-service unit |
//
// Demand is SUMMED over a window and supply takes its MINIMUM: a declared
// difference, `KEPT_SEPARATE.availability_sum_vs_min` (`schemas/sided.ts`).

/**
 * **Demand: does a unit at `stage` consume from `quantity_held`?** The
 * definition of `quantity_booked` ({@link heldByBooking}). Two clauses:
 *
 * - **On the chain, `committed` or later.** A `quoted` unit is promised to
 *   nobody. An out-of-service stage (`chainIndex` −1) is held out by the
 *   record's own interval ({@link oosConsumes}), so counting it here would
 *   subtract it twice (P2b ruling 5). ⚠️ In W1 every outbound off-chain stage
 *   also closes, so this half is redundant today; it becomes the only guard
 *   when ruling 212 opens outbound `lost` at W2.
 * - **Not closed** for the line type. This is where the `sale` / `rental` axis
 *   enters: a sale ends at `held` (its hand-off is the sale movement, which
 *   already dropped `quantity_held`), a rental at `ended`. Ownership is NOT a
 *   clause: on every outbound cell an owned open unit and an open unit are the
 *   same set (a planted flip of the sale's ownership edge moved no answer),
 *   so a clause for it would be one no test can make fail.
 */
export function stageDemands(type: BookingTypeType, stage: CustodyStage): boolean {
  return demandsAt("outbound", type, stage);
}

/** {@link stageDemands}, generic over the ladder so {@link availabilityUnits} needs no cast. */
function demandsAt<L extends BookingLadderType>(ladder: L, type: BookingTypeType, stage: CustodyStage): boolean {
  return chainIndex(stage) >= chainIndex("committed") && !stageCloses(ladder, type, stage);
}

/** {@link stageSupplies}, generic over the ladder so {@link availabilityUnits} needs no cast. */
function suppliesAt<L extends BookingLadderType>(ladder: L, type: BookingTypeType, stage: CustodyStage): boolean {
  return !stageCloses(ladder, type, stage) && !stageOwned(ladder, type, stage);
}

/**
 * **Shelf claim: is a unit at `stage` part of what a booking claims from
 * `store_breakdown`?** Type-blind on purpose ({@link unitsClaimedOnShelves}):
 * every chain stage from `committed` up to `ended`, a sale's `held` included
 * (an off-chain stage's `chainIndex` is −1, so none counts). Not derived from
 * closure, because closure is per line type and this question is not. See the
 * module header for why it must differ from {@link stageDemands}.
 */
export function stageClaimsShelf(stage: CustodyStage): boolean {
  return chainIndex(stage) >= chainIndex("committed") && chainIndex(stage) < chainIndex("ended");
}

/**
 * **Supply: does a unit at `stage` add to what a window can promise?** One
 * predicate for both inbound line types, because both arms fall out of the
 * same two facts:
 *
 * - **not closed** — a unit sent back, or settled with the supplier, supplies
 *   nothing more;
 * - **not owned** — an OWNED unit is already in the availability base
 *   (`quantity_owned`), so counting it as supply too would count it twice.
 *
 * So a **Buy** unit supplies only until CFS takes ownership at receipt (its
 * `committed → staged` edge): a receipt moves units from supply into the base
 * and leaves `owned + inbound` unchanged. A **Subrent** unit is never owned, so
 * it supplies at every stage before it closes, plan units included.
 *
 * ⚠️ **Ruling 293 needs no code here.** Subrent `cleaning`, `maintenance`,
 * open `damaged` and open `lost` state `closes: false`, so they supply because
 * the table says so.
 *
 * Liveness is not a stage question: only plan units of a status that `creates`
 * supply supply anything, which {@link supplyUnits} reads off the plan stage.
 */
export function stageSupplies(type: BookingTypeType, stage: CustodyStage): boolean {
  return suppliesAt("inbound", type, stage);
}

/** What a ladder's bookings put into availability: demand (outbound) or supply (inbound). */
export type AvailabilityEffect = "demand" | "supply";

/**
 * A ladder's availability effect, read off the table: the `creates` trait its
 * initiator statuses share (`tests/stock-predicates.test.ts` asserts they
 * agree on every status that creates anything).
 */
export function ladderAvailabilityEffect(ladder: BookingLadderType): AvailabilityEffect {
  const creates = CUSTODY_LADDERS[ladder].initiator_statuses.active.creates;
  if (creates === null) throw new Error(`the ${ladder} ladder's active status creates nothing`);
  return creates;
}

/**
 * **The one booking reducer's count** (ruling 232): the units of a booking on
 * `ladder` that availability counts, with the effect from
 * {@link ladderAvailabilityEffect} and the count from that effect's predicate —
 * {@link stageDemands} for demand, {@link stageSupplies} for supply.
 *
 * {@link heldByBooking} is its outbound arm; {@link supplyUnits} reads its
 * inbound arm, since W2 C14 the only source of supply.
 */
export function availabilityUnits<L extends BookingLadderType>(
  ladder: L,
  type: BookingTypeType,
  stages: StageCounts,
): number {
  const counts = ladderAvailabilityEffect(ladder) === "demand" ? demandsAt : suppliesAt;
  let n = 0;
  for (const stage of CUSTODY_STAGES) {
    const units = stages[stage] ?? 0;
    // No `> 0` filter: a sum over the counted stages, exactly as the key sums it replaced.
    if (units !== 0 && counts(ladder, type, stage)) n += units;
  }
  return n;
}

/** Just enough of a booking to answer either consumption question. */
export interface StockConsumingBooking {
  breakdown: BookingBreakdown;
  type: BookingTypeType;
}

/**
 * Units this booking still consumes from **`quantity_held`** — the definition of
 * `quantity_booked`, and deliberately narrower than `sumBookingBreakdown`.
 *
 * `committed` onward, short of the line type's close, so `held` counts only
 * **where CFS still owns it** — the outbound
 * arm of the one reducer, {@link availabilityUnits}, counting {@link stageDemands}.
 * For a sale the checkout is also the moment ownership ends: the movement drops
 * `quantity_held`, so counting the booking's `held` as well would subtract the
 * same units twice.
 *
 * Note this excludes a sale's `held` **only**, never the whole entry. A 5-unit sale
 * booking with 2 checked out must keep consuming for the other 3, or the
 * remainder is handed back as available and oversells — which is why the entry
 * stays in the summary rather than being filtered out of it.
 *
 * See the module header before making this agree with
 * {@link unitsClaimedOnShelves}. It should not.
 */
export function heldByBooking(b: StockConsumingBooking): number {
  // `cleaning`/`maintenance` are NOT held here, as `damaged` is not: the
  // out-of-service record's flag already holds those units out of stock, so
  // counting them again would subtract them twice (P2b ruling 5). That is
  // `stageDemands`' on-the-chain clause.
  return availabilityUnits("outbound", b.type, b.breakdown);
}

/**
 * Units this booking still claims from **`store_breakdown`** — the shelf-side
 * question, and type-blind on purpose.
 *
 * Every chain stage from `committed` up to `ended` ({@link stageClaimsShelf}).
 * It is used as a LIVENESS GATE by the allocator's
 * netting: a booking that holds nothing contributes no claim even if a stale
 * `stores` array lingers. The netting then subtracts the booking's whole
 * `stores[].locations[].quantity`, not this number — so this decides *whether*
 * a booking claims, not *how much*.
 *
 * ⚠️ **It includes `held` (then `out`), and that is not the same statement as
 * {@link heldByBooking}'s.** Read the module header for why the two must differ.
 * Whether including `held` is right *here* is a separate, open question: a
 * check-out removes the units from `store_breakdown`, so a booking whose units
 * have all left arguably claims nothing more. Measured 2026-08-13 across both
 * environments, no live booking over-claims against its shelves (0 of 21
 * candidates), which is consistent with `recomputeBookingAllocations` converging
 * `stores` against the live ledger on every write. Do not "fix" this without
 * re-measuring that — the convergence job may be what is holding it up.
 */
export function unitsClaimedOnShelves(b: { breakdown: BookingBreakdown }): number {
  // Type-blind: the breakdown is keyed by stage since W2 C10, and
  // `stageClaimsShelf` reads the stage alone.
  const stages = b.breakdown;
  let n = 0;
  for (const stage of CUSTODY_STAGES) {
    const units = stages[stage] ?? 0;
    if (units !== 0 && stageClaimsShelf(stage)) n += units;
  }
  return n;
}

/**
 * Units a booking still has to take OFF a shelf — `committed + staged`, the
 * demand a check-out will draw (stock campaign P1). The api's staged-units
 * sum, the unsourceable-bookings audit and the manager's shelf aggregation
 * (`onShelfDemand`) each spelled it by hand.
 */
export function checkoutUnits(b: { breakdown: BookingBreakdown }): number {
  return sumBreakdownKeys(b.breakdown ?? {}, CHECKOUT_KEYS);
}

/** The keys {@link checkoutUnits} reads. */
const CHECKOUT_KEYS: readonly CustodyStage[] = ["committed", "staged"];

/** One term of {@link availableSetsOf}: an availability answer, or `null` while it has not loaded. */
export type SetAvailabilityTerm = { quantity_available: number | null } | null;

/**
 * How many whole SETS a window can supply: the parent's own availability and
 * `floor(component available × sets ÷ quantity)` for each component, minimised —
 * moved from the manager's `availableSetsOf` (stock campaign P1).
 *
 * ⚠️ **`quantity ÷ sets` is the per-set ratio, applied as `× sets ÷ quantity` in
 * integers.** An order line's component carries its TOTAL quantity — 8 legs
 * under a kit of 2 — so dividing availability by 8 halved the answer for any
 * kit ordered more than once (core#136: this copy did exactly that until the
 * manager's corrected one replaced it). The ratio is read off the document
 * rather than the `quantity_per_parent` stamp, because a hand edit changes
 * `quantity` and it is the order's own quantity the answer has to cover. A
 * component asking for nothing (`quantity <= 0`) places no ceiling.
 *
 * `quantity_available: null` from the engine means UNBOUNDED, never 0, so an
 * uncounted term places no ceiling and drops out of the min rather than zeroing
 * it. A `none` parent passes `"unbounded"`: it is uncounted whether or not the
 * API has minted its ledger yet. A term that has not loaded (`null`) makes the
 * whole answer `null` — a partial min would read too high. With nothing bounded
 * at all the answer is `null`, which renders as no number.
 *
 * @param components - Each component's quantity on the document, the parent's
 *   `sets` (default 1), and its availability
 */
export function availableSetsOf(
  parent: SetAvailabilityTerm | "unbounded",
  components: ReadonlyArray<{ quantity: number; sets?: number; availability: SetAvailabilityTerm }>,
): number | null {
  let min = Infinity;
  if (parent !== "unbounded") {
    if (!parent) return null;
    if (parent.quantity_available !== null) min = parent.quantity_available;
  }
  for (const comp of components) {
    if (!comp.availability) return null;
    const available = comp.availability.quantity_available;
    if (available !== null && comp.quantity > 0) {
      min = Math.min(min, Math.floor((available * (comp.sets ?? 1)) / comp.quantity));
    }
  }
  return min === Infinity ? null : min;
}

/**
 * Does this booking hold any physical stock at all? The shelf-side liveness
 * predicate — `unitsClaimedOnShelves(b) > 0`.
 *
 * Deliberately the shelf definition rather than {@link heldByBooking}: every
 * current caller is asking "is this booking still physically live", which a
 * fully-checked-out sale still is until it completes.
 */
export function bookingHoldsStock(b: { breakdown: BookingBreakdown }): boolean {
  return unitsClaimedOnShelves(b) > 0;
}

/** OOS statuses that no longer hold units out of service. */
export const TERMINAL_OOS_STATUSES: ReadonlySet<string> = new Set(["complete", "canceled"]);

/**
 * Units an out-of-service record consumes — the units still OUT of service:
 * `quantity − Σ OOS_BREAKDOWN_TERMINAL_KEYS` (`written_off`,
 * `returned_to_service`, `returned_to_supplier`) until it reaches a terminal
 * status, then zero.
 *
 * ## ⭐ The resolution buckets are applied to the ledger the moment units enter them
 *
 * api-cloudrun#1094 step 6 (owner, 2026-09-23: *"write off is a state"*). A unit
 * moved into `written_off` posts its `write_off` movement in that same save, so it
 * has already left `quantity_held`; a unit moved into `returned_to_service` posts
 * its `return_to_service` movement (or, for a record that flags units in place,
 * was on its shelf all along), so it is back in service. Counting either here
 * would subtract it from availability a SECOND time. A unit moved into
 * `returned_to_supplier` posts its `return_to_supplier` in the same save too
 * (api-cloudrun#1360): it has left `quantity_held` AND `quantity_rented_in`, so
 * its supply and its consumption both fall and the window nets as before.
 *
 * 🔴 **This INVERTS the rule that stood here until then, so do not re-derive it
 * from the old warning.** It said *"never reduce this by
 * `breakdown.returned_to_service`"*, and it was right for its writer: the API
 * applied both buckets only when the record CLOSED, so until then every unit was
 * still held and the full quantity was the honest count. Subtracting under that
 * writer handed units back twice. The rule is not about the buckets; it is
 * **count exactly the units the ledger has not already accounted for** — and
 * which those are is decided by when the writer posts. Change one without the
 * other and the projection over- or under-sells.
 *
 * Throws on a record with no `breakdown` rather than defaulting it: a field mask
 * that forgot it would otherwise read as "nothing resolved" and consume the whole
 * record, silently.
 */
export function oosConsumes(o: {
  status: string;
  quantity: number;
  breakdown: Partial<Pick<OOSBreakdown, OOSBreakdownTerminalKeyType>>;
}): number {
  if (TERMINAL_OOS_STATUSES.has(o.status)) return 0;
  if (!o.breakdown) {
    throw new Error("oosConsumes: an out-of-service record read without its breakdown");
  }
  return Math.max(0, o.quantity - sumOOSBuckets(o.breakdown, OOS_BREAKDOWN_TERMINAL_KEYS));
}

/**
 * Resolve an interval bound to epoch millis, or `null` for open-ended.
 *
 * Prefers the `_fs` twin — that is the field Firestore itself orders by, so it
 * is the bound of record — and falls back to parsing the paired ISO string when
 * `_fs` isn't a real Timestamp (a plain-JSON fixture, a REST read, a write-time
 * `FieldValue` sentinel). `null` on both sides means genuinely open-ended.
 */
export function boundMs(
  fs: FirestoreTimestampType | null,
  iso: string | null,
): number | null {
  const maybe = fs as FirestoreTimestampValue | null;
  if (maybe && typeof maybe.toMillis === "function") return maybe.toMillis();
  if (iso) {
    const ms = Date.parse(iso);
    if (!Number.isNaN(ms)) return ms;
  }
  return null;
}

/**
 * Does `[startMs, endMs]` overlap `[windowStartMs, windowEndMs]`?
 *
 * A null bound is open-ended: `start === null` is −∞, `end === null` is +∞. That
 * single rule covers both an open-ended OOS record and — the load-bearing case —
 * a pending **sale** booking, which carries no end date because a sold unit does
 * not come back. It must keep consuming stock in every window after its sale
 * date until the booking completes and an operator's `sale` transaction drops
 * `quantity_held`. Collapsing a null end to a point (`end = start`) would hand
 * those units back as "available" the day after the sale — a live oversell.
 *
 * ⚠️ **A Firestore query CANNOT express this rule**, and that asymmetry has
 * already cost us. An inequality (`where("dates.end_fs", ">=", start)`) does not
 * match a null field, so a predicate written to mirror this function silently
 * drops every open-ended interval — measured 2026-08-13 as 80 prod / 73 dev
 * pending sale bookings invisible to the allocator's netting read
 * (api-cloudrun#512). A query needs an explicit `== null` arm; only in-memory
 * filtering can use this function directly.
 */
export function intervalsOverlap(
  startMs: number | null,
  endMs: number | null,
  windowStartMs: number,
  windowEndMs: number,
): boolean {
  return (startMs === null || startMs <= windowEndMs) &&
    (endMs === null || endMs >= windowStartMs);
}

// ── The window ───────────────────────────────────────────────────────────────

/** The window an availability question is asked about. Offset-carrying ISO strings. */
export interface AvailabilityWindow {
  start: string;
  end: string;
}

/**
 * Normalize a requested window to the Chicago wall-clock day span it means, as
 * epoch millis.
 *
 * **Availability is always Chicago wall clock, and this function owns that
 * rule.** The shop is in Chicago; a requester in California asking for "June 1 –
 * June 5" means Chicago `Jun 1 00:00:00.000` → `Jun 5 23:59:59.999`, no matter
 * where the browser is — so a `-08:00`, a `Z` and a `-06:00` spelling of the same
 * day must produce identical numbers. Callers pass offset-carrying ISO strings; a
 * bare `YYYY-MM-DD` is rejected upstream by the schema factories.
 *
 * It lives here rather than in the `utils/availability.ts` it started in
 * because both the summary engine and the pre-reduced fold below need it, and
 * this module is the one they can both reach — the reverse edge would have been
 * a cycle. ⚠️ That module no longer exists: `0205b0f` deleted the legacy pair
 * and folded what survived into this file, so there is no availability module
 * to look in and this is the only home for the rule.
 */
export function windowMs(window: AvailabilityWindow): { startMs: number; endMs: number } {
  return {
    startMs: Date.parse(toChicagoStartOfDay(window.start)),
    endMs: Date.parse(toChicagoEndOfDay(window.end)),
  };
}

// ── Source → pre-reduced entry (the reducers) ────────────────────────────────

/**
 * Just enough of a booking to reduce it to an unavailable interval. Structural
 * rather than `Pick<Booking, …>` so a caller can hand over a whole `Booking`, a
 * REST read, or a fixture — and so `dates` names only the two bounds that are
 * read, never the `_fs` twins (see {@link unavailableFromBooking}).
 */
export interface StockBookingSource extends StockConsumingBooking {
  status: BookingStatusType;
  dates: { start: string | null; end: string | null };
}

/** Just enough of an out-of-service record to reduce it to an unavailable interval. */
export interface StockOOSSource {
  status: OOSStatusType;
  quantity: number;
  breakdown: Partial<Pick<OOSBreakdown, OOSBreakdownTerminalKeyType>>;
  dates: { start: string | null; end: string | null };
  /**
   * The Subrent HIRES the record's units are owed back on ({@link oosHires}),
   * a record an ORDER caused included: a record has one owner (ruling 324), so
   * every unit on it is the hire's. `[]` for CFS's own units, a
   * received-damaged Buy unit included. Required, so a caller states which it
   * read.
   */
  hires: readonly StockSupplyBookingSource[];
}

/**
 * Reduce a booking to the interval it makes unavailable, or `null` when it makes
 * none.
 *
 * `null` covers **both** exits, and folding them into one function is the point:
 * a `complete` booking has left the live working set, and a live booking that
 * consumes nothing (a `quoted` one holds no units) contributes nothing to any
 * answer. Two separate rules — a liveness filter on the query and a
 * zero-quantity filter on the projection — is what the previous model had, and
 * they could disagree.
 *
 * ⚠️ **The liveness test must be shared with whatever reads the sources.** The
 * rebuild query filters on status, and an overlay call site passes the
 * *post-write* booking — which may be the very write that completed it. Without
 * one rule the two disagree: the query drops a freshly-completed booking while
 * the overlay adds it straight back. That is not cosmetic — a completed **sale**
 * booking carries `held === quantity`, so leaving it in would keep consuming stock
 * forever, against the very `sale` transaction that removed those units from
 * `quantity_held`.
 *
 * The bounds are copied from the ISO fields and the `_fs` twins are ignored, not
 * because they are unreliable but because they have no job here: `_fs` exists so
 * Firestore can order and range-filter the `bookings` collection, and nothing
 * range-filters an array member. A null bound is preserved, never coerced — for a
 * pending sale it is the whole point.
 */
export function unavailableFromBooking(b: StockBookingSource): StockUnavailableEntry | null {
  if (b.status === "complete") return null;
  const quantity = heldByBooking(b);
  if (quantity <= 0) return null;
  return { start: b.dates.start, end: b.dates.end, quantity, kind: "booking" };
}

/**
 * **The hires among a record's bookings** ({@link StockOOSSource.hires}): its
 * inbound bookings (`recordBookingSources`) on a Subrent line, whichever
 * document caused the record. The one author, so a reader cannot skip a record
 * that also names an order (ruling 327).
 *
 * @param bookings - The record's inbound bookings, by id; one absent is a caller
 *   that did not read it, and throws
 */
export function oosHires<B extends Pick<StockSupplyBookingSource, "type">>(
  record: { query_by_sources: readonly string[] },
  bookings: ReadonlyMap<string, B>,
): B[] {
  return recordBookingSources(record.query_by_sources).inbound.flatMap((id) => {
    const b = bookings.get(id);
    if (b === undefined) throw new Error(`oosHires: inbound booking ${id} was not read`);
    return isCollectionLineType(b.type) ? [b] : [];
  });
}

/**
 * Reduce an out-of-service record to the interval it makes unavailable, or `null`
 * when it makes none.
 *
 * The liveness rule is {@link oosConsumes}'s — terminal statuses hold zero — so
 * the status set is not restated here. See that function for which units a live
 * record claims, and why that answer is tied to when the writer posts.
 *
 * ## A record on a Subrent hire consumes only while that hire supplies
 *
 * Custody unification W2 C14 (the fifth predicate). A rented unit out of
 * service is still SUPPLY ({@link supplyFromBooking}: open `lost`, `damaged`,
 * `cleaning` and `maintenance` supply, ruling 293) and is consumed by its
 * record, so the two net to zero while the hire runs. Past the hire's end the
 * supply stops, and a record left open would subtract the unit a second time;
 * once the hire is all sent back or settled it supplies nothing and the record
 * claims nothing either. So with `hires` non-empty the record:
 *
 * - claims nothing once no hire still supplies ({@link supplyUnits});
 * - ends no later than the LATEST end among the hires that still supply (a
 *   `null` end is +∞, so a standing hire never clamps).
 */
export function unavailableFromOOS(o: StockOOSSource): StockUnavailableEntry | null {
  const quantity = oosConsumes(o);
  if (quantity <= 0) return null;
  if (o.hires.length === 0) return { start: o.dates.start, end: o.dates.end, quantity, kind: "oos" };
  const supplying = o.hires.filter((h) => supplyUnits(h) > 0);
  if (supplying.length === 0) return null;
  // The latest end among the supplying hires; `null` (+∞) as soon as one is standing.
  let hireEnd: string | null = null;
  let standing = false;
  for (const h of supplying) {
    if (h.dates.end === null) standing = true;
    else if (hireEnd === null || Date.parse(h.dates.end) > Date.parse(hireEnd)) hireEnd = h.dates.end;
  }
  if (standing || hireEnd === null) return { start: o.dates.start, end: o.dates.end, quantity, kind: "oos" };
  const end = o.dates.end === null || Date.parse(hireEnd) < Date.parse(o.dates.end) ? hireEnd : o.dates.end;
  return { start: o.dates.start, end, quantity, kind: "oos" };
}

/**
 * Just enough of an INBOUND booking to reduce it to the supply it adds. A
 * stored `Booking` is assignable as is; so is the api's projected read
 * (`type`, `breakdown`, `quantity_ordered`, `dates`).
 *
 * The window is the booking's own (`dates`), written from its pair when the
 * purchase books it: a Subrent's hire `delivery_start` → `collection_end`, a
 * Buy's expected arrival → `null`. A KEPT booking keeps its own dates once its
 * pair is gone, so it keeps supplying what it still holds (ruling 232).
 */
export interface StockSupplyBookingSource {
  type: BookingTypeType;
  breakdown: BookingBreakdown;
  /** What the purchase still orders: the ceiling on UNRECEIVED supply ({@link supplyUnits}, ruling 346). */
  quantity_ordered: number;
  dates: { start: string | null; end: string | null };
}

/** The stages a purchase's units sit in once received ({@link INBOUND_RECEIVED_KEYS}), as a set. */
const RECEIVED_STAGES: ReadonlySet<CustodyStage> = new Set(INBOUND_RECEIVED_KEYS);

/**
 * The inbound PLAN stages whose initiator status creates nothing, read off
 * `CUSTODY_LADDERS.inbound.initiator_statuses`: a `quoted` purchase is promised
 * by nobody, so its plan units supply nothing, as a `quoted` order's demand
 * nothing ({@link stageDemands}). Every status that plans at `committed`
 * (Ordered, Active, Complete) `creates: "supply"`.
 */
const INBOUND_DEAD_PLAN_STAGES: ReadonlySet<CustodyStage> = new Set(
  Object.values(CUSTODY_LADDERS.inbound.initiator_statuses).flatMap((t) =>
    t.plan_stage !== null && t.creates === null ? [t.plan_stage] : []
  ),
);

/**
 * **The units an inbound booking supplies** (rulings 232, 293, 306): the one
 * reducer's inbound count ({@link stageSupplies} per stage, as
 * {@link availabilityUnits}' inbound arm), over every stage but the plan stage
 * of a status that creates nothing. A per-stage filter, never a subtraction
 * after the sum, so a later change to {@link stageSupplies} cannot take those
 * units off twice.
 *
 * ⚠️ **Liveness is read off the booking, not the purchase.** The purchase
 * writer lays its plan units at its status's `plan_stage`, so a `quoted`
 * purchase's plan sits in `quoted` and a `draft` or `canceled` one has none.
 * That is what replaced `supplyFromPurchase`'s `status === "active"` filter
 * (deleted at W2 C14): an `Ordered` (`committed`) purchase now supplies, as the
 * table's `creates: "supply"` always said. Received custody supplies whatever
 * the status, which is what a kept Subrent needs.
 *
 * 🔴 **UNRECEIVED units supply only up to what the purchase still orders**
 * (ruling 346): `quantity_ordered` less everything received. An initiator edit
 * leaves a handled receipt row as it is (ruling 323), so its units not coming
 * stay `committed`. Buy 10, receive 8, cut to 6: the row stays 10 and the 2
 * not coming count for nothing. Received units are unaffected.
 */
export function supplyUnits(b: Pick<StockSupplyBookingSource, "type" | "breakdown" | "quantity_ordered">): number {
  let received = 0;
  let supplying = 0;
  let unreceived = 0;
  for (const stage of CUSTODY_STAGES) {
    const units = b.breakdown[stage] ?? 0;
    const counts = !INBOUND_DEAD_PLAN_STAGES.has(stage) && stageSupplies(b.type, stage);
    if (RECEIVED_STAGES.has(stage)) {
      received += units;
      if (counts) supplying += units;
    } else if (counts) {
      unreceived += units;
    }
  }
  return supplying + Math.min(unreceived, Math.max(0, b.quantity_ordered - received));
}

/**
 * Reduce an inbound booking to the supply interval it adds, or `null` when it
 * adds none — the twin of {@link unavailableFromBooking}, and the one filter
 * for both exits: a booking supplying nothing is dropped rather than stored as
 * a zero.
 *
 * | booking | entry |
 * |---|---|
 * | `rental` (Subrent) | `[dates.start, dates.end]` (`end: null` is +∞), kind `subrent` |
 * | `sale` (Buy) | `[dates.start, +∞)`, kind `inbound` |
 *
 * A booking with no `dates.start` supplies nothing: there is no date to promise
 * from, rather than one invented.
 *
 * On a SUBRENT, receipt does not enter: supply counts from the moment the
 * purchase plans it (owner, 2026-10-24), and a unit held, or open in `lost`,
 * `damaged`, `cleaning` or `maintenance`, still supplies until it is sent back
 * or settled (ruling 293). ⚠️ A unit not back by `dates.end` stops counting as
 * supply at `end` while it is still in CFS's custody (`quantity_rented_in`):
 * the conservative direction, and the return card shows it overdue.
 *
 * On a BUY, receipt is the whole point: a received unit is OWNED, leaves this
 * entry and enters `quantity_held`, so a partial receipt leaves `held + inbound`
 * unchanged. ⚠️ An OVERDUE delivery stays `[start, +∞)` until it is received or
 * short-closed (owner, 2026-10-27).
 */
export function supplyFromBooking(b: StockSupplyBookingSource): StockSupplyEntry | null {
  if (b.dates.start === null) return null;
  const quantity = supplyUnits(b);
  if (quantity <= 0) return null;
  return b.type === "rental"
    ? { start: b.dates.start, end: b.dates.end, quantity, kind: "subrent" }
    : { start: b.dates.start, end: null, quantity, kind: "inbound" };
}

/** Supply live at the instant `t` — Σ entries whose closed `[start, end]` contains it. */
function supplyAt(supply: readonly { startMs: number; endMs: number; quantity: number }[], t: number): number {
  let total = 0;
  for (const e of supply) if (e.startMs <= t && t <= e.endMs) total += e.quantity;
  return total;
}

/**
 * A null `end` is +∞, as on `unavailable[]`. ⚠️ `Date.parse(null)` is `NaN`,
 * and `NaN` compares false both ways, so passing a null end through would drop
 * the entry silently from every answer rather than fail.
 */
function supplyMs(supply: readonly StockSupplyEntry[]): { startMs: number; endMs: number; quantity: number }[] {
  return supply.map((e) => ({
    startMs: Date.parse(e.start),
    endMs: e.end === null ? Infinity : Date.parse(e.end),
    quantity: e.quantity,
  }));
}

/**
 * The supply a window can PROMISE: the minimum, over every instant of
 * `[startMs, endMs]`, of the supply live at that instant.
 *
 * ⚠️ **This is the inversion of how consumption is read, and both are
 * conservative.** Consumption SUBTRACTS, so the window sums every entry that
 * overlaps it (a unit claimed at any moment is unavailable for the span).
 * Supply ADDS, so the window takes the LEAST supply at any moment: a unit
 * present for only part of the span cannot be promised for all of it. Order
 * 1074 is the witness — 10 owned, 20 booked 10-19 → 10-24, 10 subrented
 * 10-18 → 10-25 reads 0; shorten the hire to end 10-22 and the window reads
 * −10, because for the last two days the 10 rented units are gone.
 *
 * Supply is piecewise constant and only FALLS just after an entry's end, so the
 * minimum over the window is attained at its start or at some `end + 1ms`
 * inside it (closed bounds). An open-ended entry never falls, so it adds no
 * candidate.
 */
function minSupplyOver(supply: readonly { startMs: number; endMs: number; quantity: number }[], startMs: number, endMs: number): number {
  let min = supplyAt(supply, startMs);
  for (const e of supply) {
    if (e.endMs === Infinity) continue;
    const t = e.endMs + 1;
    if (t > startMs && t <= endMs) min = Math.min(min, supplyAt(supply, t));
  }
  return min;
}

// ── The fold ────────────────────────────────────────────────────────────────

/**
 * Everything a consumer needs from one product over one window.
 *
 * ## An uncounted product: `quantity_held: null` ⟹ `quantity_available: null`
 *
 * `null` held is an uncounted ledger (`InventoryLedger.quantity_held`), and its
 * availability is **unbounded**, spelled `null` — never a number, and never 0.
 * `quantity_booked` and `quantity_out_of_service` are still computed in full:
 * for an uncounted product they are the tracker the ledger exists to be.
 *
 * ⚠️ **Every consumer has to choose what `null` means to it**, and the type forces
 * the choice: a gate passes it (nothing to oversell), a display renders
 * "Unlimited", a kit's available-sets `min` drops the term, a valuation sum
 * skips it. Coercing it to a number anywhere — `?? 0` refuses everything,
 * `?? Infinity` poisons a sum — is the defect this shape exists to prevent.
 */
export interface StockAvailability {
  /** Units in CFS's custody — rented-in units included. Not the base of availability; see `quantity_owned`. */
  quantity_held: number | null;
  /** `quantity_held − quantity_rented_in`: the units CFS owns, which availability starts from. `null` when uncounted. */
  quantity_owned: number | null;
  quantity_booked: number;
  quantity_out_of_service: number;
  /** Supply (subrents, inbound buys) the window can promise — the minimum over it. `0` with no supply. Only the kinds asked for; see {@link StockAvailabilityOptions}. */
  quantity_supplied: number;
  quantity_available: number | null;
}

/**
 * The projection fields every engine read REQUIRES — all four, so a caller
 * building its own inputs (the oversell gate does) fails to compile rather than
 * silently ignoring supply and firing `stock_oversold` on every subrented
 * product. A stored `stock/{P}` satisfies it as-is (both subrent keys required
 * since beta B); `supply` is `readonly` here so a caller may pass a frozen array.
 */
export type StockEngineInput = Pick<Stock, "quantity_held" | "unavailable"> & {
  supply: readonly StockSupplyEntry[];
  quantity_rented_in: number;
};

function ownedOf(stock: StockEngineInput): number | null {
  return stock.quantity_held === null ? null : stock.quantity_held - stock.quantity_rented_in;
}

/**
 * `held − consumed`, or `null` (unbounded) when `held` is — the one place the
 * uncounted arm of the availability arithmetic is written.
 */
export function availableFrom(held: number | null, consumed: number): number | null {
  return held === null ? null : held - consumed;
}

/** Optional knobs for {@link computeStockAvailability}. */
export interface StockAvailabilityOptions {
  /**
   * Count only these supply kinds; every kind when absent.
   *
   * Two callers need it. The public hard gate counts `subrent` alone, so a late
   * delivery cannot oversell a web customer (owner, 2026-10-27). And the
   * operator panel draws one row per kind by asking once per kind.
   *
   * ⚠️ **There is deliberately no per-kind result field.** Supply is a MINIMUM
   * over the window, and the minimum of a sum is not the sum of the minimums:
   * one row per kind does not add up to `quantity_supplied`. Ask the engine
   * again with `[kind]` instead.
   */
  supplyKinds?: readonly StockSupplyKindType[];
}

/**
 * Compute availability for one product over one window, from the pre-reduced
 * projection.
 *
 * ```
 * quantity_owned     = quantity_held − quantity_rented_in
 * quantity_available = quantity_owned − quantity_booked(w) − quantity_out_of_service(w) + quantity_supplied(w)
 * ```
 *
 * ⚠️ **The base is OWNED, not held.** A rented-in unit is in `quantity_held`
 * once received, and it is also in `supply` from the moment its purchase exists;
 * starting from held would count a received rented unit twice. Supply is the
 * MINIMUM over the window (see `minSupplyOver`), the opposite reduction to
 * consumption's sum. `options.supplyKinds` narrows which supply counts.
 *
 * Negative results are preserved, never clamped: an oversold product must stay
 * visibly oversold, and #424 makes that the intended shortage signal for
 * operators rather than an error state.
 *
 * An uncounted product (`quantity_held: null`) answers `quantity_available:
 * null` — unbounded — with booked and out-of-service still summed. See
 * {@link StockAvailability}.
 *
 * `quantity_in_service` is not returned — it is `quantity_held −
 * quantity_out_of_service`, and no current consumer asks for it.
 *
 * ⚠️ **This must not be decomposed into a per-day rollup.** With `held = 2`, a
 * booking on days 1–2 and another on days 4–5, the answer for window `[1, 5]` is
 * exactly **0** — no single unit is free for the whole span — while a
 * min-over-days curve says 1. Overstating availability oversells. Intervals give
 * the exact answer; a daily curve does not.
 */
export function computeStockAvailability(
  stock: StockEngineInput,
  window: AvailabilityWindow,
  options: StockAvailabilityOptions = {},
): StockAvailability {
  const { startMs, endMs } = windowMs(window);

  let quantity_booked = 0;
  let quantity_out_of_service = 0;

  for (const u of stock.unavailable) {
    const start = u.start === null ? null : Date.parse(u.start);
    const end = u.end === null ? null : Date.parse(u.end);
    if (!intervalsOverlap(start, end, startMs, endMs)) continue;
    if (u.kind === "booking") quantity_booked += u.quantity;
    else quantity_out_of_service += u.quantity;
  }

  const quantity_owned = ownedOf(stock);
  const supply = options.supplyKinds === undefined ? stock.supply : stock.supply.filter((e) => options.supplyKinds!.includes(e.kind));
  const quantity_supplied = minSupplyOver(supplyMs(supply), startMs, endMs);
  return {
    quantity_held: stock.quantity_held,
    quantity_owned,
    quantity_booked,
    quantity_out_of_service,
    quantity_supplied,
    quantity_available: availableFrom(quantity_owned, quantity_booked + quantity_out_of_service - quantity_supplied),
  };
}

// ── The peak instant ────────────────────────────────────────────────────────

/** {@link peakStockConsumption}'s answer: the numbers, plus where they occur. */
export interface PeakStockConsumption extends StockAvailability {
  /**
   * The instant the peak opens, as an offset-carrying Chicago ISO string — the
   * start of the entry that opens it, or the millisecond after a supply
   * interval's END when the peak opens because supply fell away — or `null`
   * when the peak is reached before any entry starts, i.e. it is carried by
   * open-ended (`start: null`) entries alone.
   *
   * `null` is therefore a real answer ("as far back as this projection goes"),
   * never "not found": {@link peakStockConsumption} always returns a point,
   * because an empty `unavailable[]` consumes zero everywhere.
   */
  since: string | null;
}

/**
 * The instant at which this product's units are most consumed **at once** — the
 * physical peak, across all time, with no window named.
 *
 * `quantity_available < 0` here means the product is oversold *physically*: at
 * one moment more units are claimed than exist. That is the operator advisory
 * signal (api-cloudrun#510 P4) — the operator, order and CRMS paths deliberately
 * never refuse a claim, so this is what records the fact.
 *
 * ⚠️ **This is NOT "the worst answer `computeStockAvailability` could give", and
 * the inequality runs the opposite way to the intuition.** A window's
 * consumption sums every entry *overlapping* it, so it can sum entries that never
 * coexist; an instant's sums only entries live *at* it. Every entry live at an
 * instant inside a window also overlaps that window, so:
 *
 * ```
 * peak consumption  ≤  any window's consumption that contains the peak
 * peak available    ≥  that window's available
 * ```
 *
 * The witness is the same fixture that forbids a per-day rollup: `held = 2`,
 * bookings on days 1–2 and 4–5. Window `[1, 5]` consumes **2** and reports 0
 * available — correct, because no single unit is free for the whole span — while
 * the peak consumes **1** and reports 1 available, also correct, because the
 * shop never holds more than one unit out at a time.
 *
 * So the two answer different questions and neither bounds the other usefully in
 * the direction one expects:
 *
 * | | question | a shortage means |
 * |---|---|---|
 * | {@link computeStockAvailability} | what can I **promise** over this span? | ordinary business — #424's advisory signal, seen on every busy product |
 * | {@link peakStockConsumption} | how many units are **out at once**? | a physical impossibility — the units do not exist |
 *
 * **Log the second, not the first.** A window shortage is routine and alerting on
 * it would be pure noise; a physical oversell is the *"a `committed` order for 100
 * units of a 2-unit product commits silently"* case, and it is rare.
 *
 * Evaluated at candidate points rather than by a sweep with epsilon handling,
 * because the bounds are closed (`[start, end]`, both inclusive) and an interval
 * with `end: null` never ends. The quantity maximised is `consumption(t) −
 * supply(t)`, which is piecewise constant and RISES only where consumption
 * rises (an unavailable entry's start) or supply falls (the millisecond after a
 * supply entry's end) — so a maximum is attained at one of those, or, when any
 * entry is open on the left, in the region before every real start, where
 * exactly the `start: null` entries are live and no supply is (a supply entry
 * always has a start). All three are candidates below.
 *
 * ⚠️ This used to say coverage "only ever rises at a start". That stays true of
 * consumption; with supply in the subtraction, the end of a hire is a rise too.
 *
 * O(n²) on purpose: `n` is one product's live entries (26 is the corpus max
 * across both environments), and the quadratic form is `intervalsOverlap` applied
 * directly at each candidate — no boundary arithmetic to get subtly wrong, and no
 * second definition of what "live at t" means.
 *
 * ## The peak is a CONSUMPTION maximum, so it survives an uncounted product
 *
 * The search maximises `booked + out_of_service − supplied`, which for a counted
 * product is the same instant as minimising `available` (`owned` is a constant). For an
 * uncounted one (`quantity_held: null`) there is no `available` to minimise, but
 * the busiest instant is still a real answer — it is the per-product demand peak
 * — so it is still returned, with `quantity_available: null`. A `null` is never
 * `< 0`, so the physical-oversell advisory cannot fire on an uncounted product,
 * which is correct: there is no count for the demand to exceed.
 *
 * On a TIE the earliest candidate wins (strict `>`), exactly as the strict `<`
 * on `available` did.
 */
export function peakStockConsumption(
  stock: StockEngineInput,
): PeakStockConsumption {
  const quantity_held = stock.quantity_held;
  const quantity_owned = ownedOf(stock);
  const supply = supplyMs(stock.supply);
  const entries = stock.unavailable.map((u) => ({
    startMs: u.start === null ? null : Date.parse(u.start),
    endMs: u.end === null ? null : Date.parse(u.end),
    quantity: u.quantity,
    kind: u.kind,
    startIso: u.start,
  }));

  // The candidates: every real start, plus the open-on-the-left region when any
  // entry has none. `-Infinity` stands in for that region; `intervalsOverlap`
  // treats it correctly (a null start is −∞ ≤ t, a null end is +∞ ≥ t, and a real
  // start is never ≤ −∞), so it needs no special case below.
  const candidates: { at: number; iso: string | null }[] = [];
  if (entries.some((e) => e.startMs === null)) candidates.push({ at: -Infinity, iso: null });
  for (const e of entries) if (e.startMs !== null) candidates.push({ at: e.startMs, iso: e.startIso });
  // Where supply falls away. The ISO is built in Chicago form, since there is no
  // entry whose own bound it could be. An open-ended (inbound) entry never
  // falls away, so it adds no candidate; `new Date(Infinity)` would throw.
  for (const e of supply) {
    if (e.endMs === Infinity) continue;
    const at = e.endMs + 1;
    candidates.push({ at, iso: toChicagoInstant(new Date(at).toISOString()) });
  }

  let peak: PeakStockConsumption = {
    quantity_held,
    quantity_owned,
    quantity_booked: 0,
    quantity_out_of_service: 0,
    quantity_supplied: 0,
    quantity_available: availableFrom(quantity_owned, 0),
    since: null,
  };
  let peakNet = 0;

  for (const c of candidates) {
    let quantity_booked = 0;
    let quantity_out_of_service = 0;
    for (const e of entries) {
      if (!intervalsOverlap(e.startMs, e.endMs, c.at, c.at)) continue;
      if (e.kind === "booking") quantity_booked += e.quantity;
      else quantity_out_of_service += e.quantity;
    }
    const quantity_supplied = c.at === -Infinity ? 0 : supplyAt(supply, c.at);
    const net = quantity_booked + quantity_out_of_service - quantity_supplied;
    if (net > peakNet) {
      peakNet = net;
      peak = {
        quantity_held,
        quantity_owned,
        quantity_booked,
        quantity_out_of_service,
        quantity_supplied,
        quantity_available: availableFrom(quantity_owned, net),
        since: c.iso,
      };
    }
  }

  return peak;
}
