/**
 * Pure booking-allocation math — which physical units a booking draws from which
 * store and location, netted against the units other overlapping bookings have
 * already claimed.
 *
 * ```ts
 * import { allocateBookingToStores } from "@cfs/core/utils/allocation";
 * ```
 *
 * Lives in core, next to `computeAvailability`, for the same reason that does:
 * the checkout UI has to render the allocation the server would pick so the
 * operator can adjust it, and a second implementation in the browser would be a
 * second answer. Has NO Firestore edge — pure functions over plain
 * store-breakdown arrays (#279).
 *
 * `prefetchReservingBookings` (the db-backed overlap read that feeds
 * `allocateBookingWithNetting`) stays in api-cloudrun `lib/stockSummary.ts`.
 *
 * Note this is a *different* question from availability. Availability asks "how
 * many units are free over this window?" and lives in `@cfs/core/utils/stock`;
 * allocation asks "which shelf do I pick them off?" and lives here. Allocation
 * still needs a date window — two bookings that don't overlap in time can share a
 * unit — which is why `prefetchReservingBookings` keeps its range predicates even
 * though the summary rebuild has shed all of its.
 */
import type {
  Booking,
  BookingStore,
  StoreBreakdownEntry,
  StoreBreakdownLocation,
} from "../schemas/mod.ts";
import { locationRole } from "../schemas/mod.ts";
import { bookingHoldsStock, intervalsOverlap } from "./stock.ts";

/** Booking breakdown shape — matches Booking["breakdown"] from schema. */
type BookingBreakdown = Booking["breakdown"];

// ── The query_by mirrors (staging-per-row D1) ─────────────────────

/** The `query_by_*` mirrors of a `stores` / `store_breakdown` array. */
export interface StoreQueryBy {
  query_by_uid_store: string[];
  query_by_uid_location: string[];
}

/**
 * The ONE derivation of `query_by_uid_store` / `query_by_uid_location` from a
 * stores array — the ledger's `store_breakdown`, a booking's `stores`, an
 * out-of-service record's `stores` (api-cloudrun#1553, D1; it replaced four
 * copies). Each id once, in first-seen order: a booking location may appear
 * once per row it holds claims for (`path_source_item`), and an
 * `array-contains` mirror means "is named", never "how often".
 */
export function storeQueryBy(
  stores: ReadonlyArray<{ uid_store: string; locations: ReadonlyArray<{ uid_location: string }> }>,
): StoreQueryBy {
  return {
    query_by_uid_store: [...new Set(stores.map((s) => s.uid_store))],
    query_by_uid_location: [...new Set(stores.flatMap((s) => s.locations.map((l) => l.uid_location)))],
  };
}

// The deterministic-id builder and the public-summary projection both lived
// here. Neither survives the interval model: the projection's doc id is now
// simply its product's uid (nothing to build), and there is no public projection
// left to build either — `stock/{P}`'s entries are pre-reduced and anonymous, so
// the twin that `toPublicStockSummary` used to produce was deleted outright
// rather than shared. One document, one security rule.

// ── Shelf ranking ────────────────────────────────────────────────

/**
 * Which tier a ledger location is drawn from, lowest first (api-cloudrun#1302
 * §2):
 *
 * - `0` — one of the product's default storage locations (`default`, on a
 *   storage location);
 * - `1` — any other storage location;
 * - `2` — a staging location. **A last resort, never excluded**: staging stock
 *   is real stock, and a pick that refused it would report a false shortage.
 *
 * A `default` flag on a STAGING location is a data error (a product default
 * must be storage) and ranks as staging, so the inbox can never be drawn first
 * again by way of a stale copy. Absent `role` means storage (`locationRole`).
 */
export function shelfTier(loc: Pick<StoreBreakdownLocation, "default" | "role">): 0 | 1 | 2 {
  if (locationRole(loc) === "staging") return 2;
  return loc.default ? 0 : 1;
}

/**
 * THE shelf order every allocator shares: {@link shelfTier}, then most units
 * first within a tier. A comparator for `Array.prototype.sort`, which is stable,
 * so equal shelves keep their stored order. The API's own pickers and the
 * manager's allocation editor sort with this rather than restating it.
 */
export function compareShelves(
  a: Pick<StoreBreakdownLocation, "default" | "role" | "quantity">,
  b: Pick<StoreBreakdownLocation, "default" | "role" | "quantity">,
): number {
  return shelfTier(a) - shelfTier(b) || b.quantity - a.quantity;
}

/**
 * **The storage shelf units are put away on**, in ONE store: the product's
 * default, else the shelf holding fewest of it, else the first as stored.
 * `null` when the product has no storage shelf there, and the operator names
 * one.
 *
 * The drawing order's twin ({@link compareShelves}) and not its reverse: both
 * rank by {@link shelfTier}, but a pick draws staged stock as a last resort
 * while a put-away EXCLUDES staging, which is where the units already are. And
 * the store is fixed: units are put away where they stand.
 *
 * @param stores - The product's ledger `store_breakdown`
 * @param uidStore - The store the units are in
 */
export function placeShelf(
  stores: ReadonlyArray<{
    readonly uid_store: string;
    readonly locations: ReadonlyArray<Pick<StoreBreakdownLocation, "uid_location" | "default" | "role" | "quantity">>;
  }>,
  uidStore: string,
): string | null {
  const shelves = stores
    .filter((s) => s.uid_store === uidStore)
    .flatMap((s) => s.locations)
    .filter((l) => locationRole(l) !== "staging");
  shelves.sort((a, b) => shelfTier(a) - shelfTier(b) || a.quantity - b.quantity);
  return shelves[0]?.uid_location ?? null;
}

// ── Booking store allocation ─────────────────────────────────────

/**
 * **The base every plan and every physical draw starts from** (shelf-free-count
 * R1): the store breakdown with each location's quantity reduced to its FREE
 * units, `quantity − quantity_out_of_service − quantity_staged` (clamped at
 * 0), and each store's total re-summed. Same shape in and out as the api's
 * `unflaggedBreakdown` (`api-cloudrun/src/lib/serviceFlag.ts`), which it
 * replaces: a flagged unit is broken, a prepped unit is promised to a booking,
 * and a received unit is not ready until it is put away (R1b), so none of them
 * may be planned or drawn.
 *
 * ⚠️ **The caller passes the result in**; {@link allocateBookingToStores} and
 * {@link allocateBookingWithNetting} take whatever base they are given, and
 * applying this twice would subtract twice. A PHYSICAL draw for a booking adds
 * that booking's OWN claims back (its prepped units are the ones it should
 * take); a plan never does, because a plan allocates only the unprepped rest.
 *
 * An absent `quantity_staged` subtracts nothing: the ledger is unseeded and
 * its staged units are unknown (`tracksStaged`, `utils/movements.ts`).
 * That window closes with the seed, and the field then becomes required (E3).
 */
export function freeBreakdown(storeBreakdown: readonly StoreBreakdownEntry[]): StoreBreakdownEntry[] {
  return storeBreakdown.map((store) => {
    const locations = store.locations.map((l) => ({
      ...l,
      quantity: Math.max(0, l.quantity - (l.quantity_out_of_service ?? 0) - (l.quantity_staged ?? 0)),
    }));
    return { ...store, locations, quantity: locations.reduce((sum, l) => sum + l.quantity, 0) };
  });
}

/**
 * Draws quantity from locations for booking allocation.
 * Returns shortage instead of throwing when insufficient inventory.
 */
function drawFromLocationsForBooking(
  locations: StoreBreakdownLocation[],
  quantityToDraw: number,
): { locations: StoreBreakdownLocation[]; shortage: number } {
  const allocatedLocations: StoreBreakdownLocation[] = [];
  let remaining = quantityToDraw;

  // A SHALLOW copy, because the only thing the copy is for is `.sort()` below —
  // this function never mutates an element, it builds fresh objects into
  // `allocatedLocations`. `structuredClone` was therefore doing deep work for a
  // shallow need, and it made the function platform-dependent: it throws
  // `DataCloneError: Proxy object could not be cloned` on a SolidJS store proxy,
  // which is exactly what the manager passes. Measured in prod 2026-09-07 — the
  // Stock Levels section of every product detail page failed to render, while
  // the same call from Deno (plain objects) was fine. `src/` is platform-free by
  // policy, so a shared util must not assume its caller's object representation.
  const locationsCopy: StoreBreakdownLocation[] = [...locations];

  locationsCopy.sort(compareShelves);

  for (const location of locationsCopy) {
    if (remaining <= 0) break;
    if (location.quantity <= 0) continue;

    const drawAmount = Math.min(location.quantity, remaining);

    allocatedLocations.push({
      uid_location: location.uid_location,
      name: location.name,
      quantity: drawAmount,
      default: location.default,
      max: location.max,
      ...(location.role !== undefined ? { role: location.role } : {}),
    });

    remaining -= drawAmount;
  }

  return {
    locations: allocatedLocations,
    shortage: remaining,
  };
}

/**
 * Allocates booking quantity across all available stores.
 * Follows priority: default store first, then others alphabetically.
 * Within each store, draws in {@link compareShelves} order: the product's
 * default storage locations, then other storage, then staging.
 *
 * @param ledgerStoreBreakdown - Store breakdown array from inventory ledger
 * @param bookingQuantity - Total quantity to allocate
 * @returns stores array, query_by_uid_store array, query_by_uid_location array, and shortage count
 */
export function allocateBookingToStores(
  ledgerStoreBreakdown: StoreBreakdownEntry[],
  bookingQuantity: number,
): { stores: BookingStore[]; query_by_uid_store: string[]; query_by_uid_location: string[]; shortage: number } {
  const stores: BookingStore[] = [];
  let remaining = bookingQuantity;

  const sortedStores = [...ledgerStoreBreakdown].sort((a, b) => {
    if (a.default && !b.default) return -1;
    if (!a.default && b.default) return 1;
    return a.name.localeCompare(b.name);
  });

  for (const storeData of sortedStores) {
    if (remaining <= 0) break;

    const result = drawFromLocationsForBooking(storeData.locations, remaining);

    if (result.locations.length > 0) {
      const storeQuantity = result.locations.reduce((sum, loc) => sum + loc.quantity, 0);

      // Project from the inventory-ledger StoreBreakdownEntry to the narrower
      // BookingStore shape: drop crms_stock_level_id (CRMS sync identifier,
      // irrelevant once allocated) and locations[].max (inventory capacity,
      // not a reservation property). BookingStoreSchema is strict.
      stores.push({
        uid_store: storeData.uid_store,
        name: storeData.name,
        default: storeData.default,
        quantity: storeQuantity,
        // No `default`: a booking's location entry no longer copies the shelf's
        // flag (api-cloudrun#1302 phase 5). The ledger is where it is read.
        // A PLAN entry (`path_source_item: null`, staging-per-row D2): an
        // allocator points pickers at shelves and never states a claim.
        locations: result.locations.map((loc) => ({
          uid_location: loc.uid_location,
          name: loc.name,
          quantity: loc.quantity,
          path_source_item: null,
        })),
      });

      remaining -= storeQuantity;
    }
  }

  return { stores, ...storeQueryBy(stores), shortage: remaining };
}

// ── Booking-aware (netted) allocation (#171) ─────────────────────

/** Per-location reserved quantity (uid_location → units already claimed). */
export type ReservedByLocation = Map<string, number>;

/**
 * Sum the shelf units claimed by a set of bookings, per location. Only bookings
 * that currently hold stock contribute — a returned/quoted booking reserves
 * nothing even if a stale `stores` array lingers.
 *
 * ⚠️ **This is the SHELF-side question, not `quantity_booked`.** This docstring
 * used to claim the gate was *"the same definition as `quantity_booked`"*. It is
 * not, and that sentence is why the two looked safe to merge: this result is
 * subtracted from `store_breakdown`, which a check-out DOES reduce, while
 * `quantity_booked` is subtracted from `quantity_held`, which a rental check-out
 * does NOT. Unifying them would make the allocator under-net for rentals and
 * point two pickers at one unit. See `utils/stock.ts`'s header for the table.
 *
 * The gate is {@link bookingHoldsStock}; the *amount* added is the booking's own
 * `stores[].locations[].quantity`, not the gate's value.
 */
export function buildReservedByLocation(
  bookings: ReadonlyArray<{ breakdown: BookingBreakdown; stores: BookingStore[] }>,
): ReservedByLocation {
  const reserved: ReservedByLocation = new Map();
  for (const b of bookings) {
    if (!bookingHoldsStock(b)) continue;
    for (const s of b.stores ?? []) {
      for (const l of s.locations ?? []) {
        reserved.set(l.uid_location, (reserved.get(l.uid_location) ?? 0) + l.quantity);
      }
    }
  }
  return reserved;
}

/** Fold a freshly-computed allocation into a running reserved map (in-batch netting). */
export function addAllocationToReserved(reserved: ReservedByLocation, stores: BookingStore[]): void {
  for (const s of stores) {
    for (const l of s.locations) {
      reserved.set(l.uid_location, (reserved.get(l.uid_location) ?? 0) + l.quantity);
    }
  }
}

/** Deep-copy store_breakdown with reserved quantities subtracted per location (clamped at 0). */
function netStoreBreakdown(
  storeBreakdown: StoreBreakdownEntry[],
  reserved: ReservedByLocation,
): StoreBreakdownEntry[] {
  return storeBreakdown.map((store) => {
    const locations = store.locations.map((loc) => ({
      ...loc,
      quantity: Math.max(0, loc.quantity - (reserved.get(loc.uid_location) ?? 0)),
    }));
    return { ...store, quantity: locations.reduce((s, l) => s + l.quantity, 0), locations };
  });
}

/**
 * Booking allocation that first nets out units already reserved by other open
 * bookings, so two overlapping bookings of a 5-stock product don't both point
 * pickers at the same physical unit (#171). When free stock runs out,
 * `shortage > 0` and the summary's `quantity_available` goes negative —
 * overbooking is allowed, it's just no longer silent. Falls back to the gross
 * allocation when `reserved` is empty.
 */
export function allocateBookingNetted(
  storeBreakdown: StoreBreakdownEntry[],
  quantity: number,
  reserved: ReservedByLocation,
): ReturnType<typeof allocateBookingToStores> {
  if (reserved.size === 0) return allocateBookingToStores(storeBreakdown, quantity);
  return allocateBookingToStores(netStoreBreakdown(storeBreakdown, reserved), quantity);
}

/** A stock-holding booking with its window, for in-memory overlap netting. */
export interface ReservingBooking {
  breakdown: BookingBreakdown;
  stores: BookingStore[];
  startMs: number | null;
  endMs: number | null;
}

/** A booking's `stores` with its staged CLAIMS dropped: the PLAN entries alone ({@link isStagedClaim}). */
function planEntries(stores: readonly BookingStore[]): BookingStore[] {
  const out: BookingStore[] = [];
  for (const store of stores) {
    const locations = (store.locations ?? []).filter((l) => !isStagedClaim(l));
    if (locations.length > 0) out.push({ ...store, locations, quantity: locations.reduce((n, l) => n + l.quantity, 0) });
  }
  return out;
}

/**
 * Allocate one booking's stores, netting against (a) pre-fetched bookings of the
 * same product that overlap this booking's window and (b) `inBatchReserved` —
 * allocations already made earlier in THIS transaction for the same product. The
 * allocation is folded back into `inBatchReserved` so the next booking for the
 * same product nets against it too. Pure (no I/O).
 *
 * Two kinds of claim, netted differently:
 *
 * - **A plan** — a reserving booking's PLAN entries (`stores` with its staged
 *   claims dropped, {@link isStagedClaim}) — nets only when its window overlaps
 *   this one, and not at all when this call has no window (`null` bound): two
 *   bookings that never coexist can share a unit.
 * - **Prepped units** are not netted here at all: they are a physical fact the
 *   BASE already excludes — the caller passes {@link freeBreakdown}, which
 *   subtracts every location's `quantity_staged`, window or not, a windowless
 *   sale's included (shelf-free-count). Netting a booking's claims here too
 *   would subtract them twice, which is why only plan entries are netted.
 */
export function allocateBookingWithNetting(
  storeBreakdown: StoreBreakdownEntry[],
  quantity: number,
  reserving: ReservingBooking[],
  windowStartMs: number | null,
  windowEndMs: number | null,
  inBatchReserved: ReservedByLocation,
): ReturnType<typeof allocateBookingToStores> {
  const combined: ReservedByLocation = new Map(inBatchReserved);
  const hasWindow = windowStartMs != null && windowEndMs != null;
  const overlapping = hasWindow
    ? reserving.filter((b) => intervalsOverlap(b.startMs, b.endMs, windowStartMs, windowEndMs))
    : [];
  const plans = overlapping.map((b) => ({ breakdown: b.breakdown, stores: planEntries(b.stores) }));
  for (const [loc, q] of buildReservedByLocation(plans)) {
    combined.set(loc, (combined.get(loc) ?? 0) + q);
  }
  const allocation = allocateBookingNetted(storeBreakdown, quantity, combined);
  addAllocationToReserved(inBatchReserved, allocation.stores);
  return allocation;
}

// ── The staged portion (api-cloudrun#1302 §4, ruling 7; per row since api-cloudrun#1553) ──

/**
 * Whether a booking location entry is a row's staged CLAIM (its
 * `path_source_item` is a path) rather than a PLAN entry (`null`) —
 * staging-per-row D2.
 */
export function isStagedClaim<L extends { path_source_item: readonly string[] | null }>(
  loc: L,
): loc is L & { path_source_item: string[] } {
  return loc.path_source_item !== null;
}

/**
 * A booking's **staged portion**: its staged CLAIMS, whatever row they are for
 * — every `stores` entry whose `path_source_item` is a row (staging-per-row D2).
 *
 * A claim names the location its row's prepped units stand on — a staging
 * location, or a shelf when prepped in place (shelf-free-count) — and
 * `booking.stores` is where those units now live (ruling 7). Unlike the plan
 * entries (`null`), which an allocator recomputes, a claim is a physical fact:
 * an order edit carries it verbatim (like `units`), and only
 * `quantity − staged` is re-allocated. It is also all that
 * `isAllocationAnchor` keeps for the prepped part of a booking. It is NOT
 * netted against another booking's plan: the ledger's `quantity_staged`
 * already takes it out of {@link freeBreakdown}.
 *
 * ⚠️ **No location role is consulted, and no cap is applied.** Before claims
 * named rows, a staged unit was GUESSED from the location's role and capped at
 * `breakdown.staged`, because plan entries and staged units shared one shape.
 * The claim is now stated, the schema bounds Σ claims by the staging key
 * (`checkStagedClaims`), and a plan entry at a staging location — free stock
 * in staging — is never staged. The hard cutover (owner, 2026-11-29) removed
 * the guess rather than keeping it as a legacy arm.
 *
 * Returns the staged stores (each `quantity` recomputed) and their total.
 */
export function stagedPortion(
  booking: Pick<Booking, "stores">,
): { stores: BookingStore[]; quantity: number } {
  const stores: BookingStore[] = [];
  for (const store of booking.stores ?? []) {
    const locations = (store.locations ?? []).filter((l) => isStagedClaim(l) && l.quantity > 0).map((l) => ({ ...l }));
    if (locations.length > 0) {
      stores.push({ ...store, quantity: locations.reduce((n, l) => n + l.quantity, 0), locations });
    }
  }
  return { stores, quantity: stores.reduce((n, s) => n + s.quantity, 0) };
}

/** The identity of a booking location entry: its location and its row state (staging-per-row D2). */
function locationEntryKey(loc: { uid_location: string; path_source_item: readonly string[] | null }): string {
  const path = loc.path_source_item;
  return `${loc.uid_location}|${path === null ? "null" : path.join("/")}`;
}

/**
 * Merge store allocations into one `stores` array, summing an entry named
 * twice — how a carried staged portion and a fresh allocation of the rest
 * become one booking's `stores`. An entry's identity is its (location,
 * `path_source_item`) pair (staging-per-row D2): two rows' claims at one
 * location stay two entries, and a claim never merges into a plan entry.
 * Store and entry order is first-seen, so the staged entries lead.
 * Zero-quantity entries and stores are dropped. Returns the `query_by_*`
 * arrays beside it ({@link storeQueryBy}).
 */
export function mergeBookingStores(
  ...allocations: ReadonlyArray<readonly BookingStore[]>
): { stores: BookingStore[]; query_by_uid_store: string[]; query_by_uid_location: string[] } {
  const byStore = new Map<string, BookingStore>();
  for (const list of allocations) {
    for (const store of list) {
      let into = byStore.get(store.uid_store);
      if (!into) {
        into = { ...store, quantity: 0, locations: [] };
        byStore.set(store.uid_store, into);
      }
      for (const loc of store.locations) {
        const key = locationEntryKey(loc);
        const found = into.locations.find((l) => locationEntryKey(l) === key);
        if (found) found.quantity += loc.quantity;
        else into.locations.push({ ...loc });
      }
    }
  }
  const stores: BookingStore[] = [];
  for (const store of byStore.values()) {
    const locations = store.locations.filter((l) => l.quantity > 0);
    if (locations.length === 0) continue;
    stores.push({ ...store, locations, quantity: locations.reduce((n, l) => n + l.quantity, 0) });
  }
  return { stores, ...storeQueryBy(stores) };
}
