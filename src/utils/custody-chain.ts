/**
 * **One custody chain** (api-cloudrun's one-allocator plan, Phase A):
 * every custody step is planned by ONE pure function over ONE picture of a
 * product's units, forwards and backwards.
 *
 * ```ts
 * import { buildHoldings, planStep } from "@cfs/core/utils/custody-chain";
 * ```
 *
 * - **{@link Holdings}** — at each location, units are FREE, a staged CLAIM of
 *   a booking row (either ladder), or flagged to a record. It is STATE read
 *   from stored documents (the ledger, the claims, the plan entries), never a
 *   declaration, and `free` is derived from its parts so the planner knows
 *   WHOSE every non-free unit is (decision A1).
 * - **{@link planStep}** — what one step takes, where it lands, and the steps
 *   it causes. Taking units another booking holds IS that booking's release
 *   step, planned in the same result (A2): an order's in-place `unprep`, a
 *   purchase's in-place `put_away`. An undo is the inverse of the journal
 *   lines it names (A3).
 *
 * 🔴 **There is no step table** (A4, owner 2026-12-16: reduce the places rules
 * are declared). Which units a step takes, where they land and which step
 * releases another booking's units are DERIVED from `CUSTODY_TRANSITIONS`,
 * `CUSTODY_LADDERS` and `MOVEMENT_CONTRACTS` ({@link releaseTransitionFor}). A step whose behaviour does not derive gets a
 * field on the table that already describes it, never a table here.
 *
 * Counts move through the ledger fold (`applyMovementToLedger`) and claims
 * through the claims fold (`startStagedClaims` → `stepStagedClaims` →
 * `finishStagedClaims`), so there is no second arithmetic and
 * {@link planStep} returns NEW holdings without mutating its input (owner
 * ruling 4).
 *
 * Its own module rather than `utils/allocation.ts`, because the import chain
 * `utils/journal.ts` → `utils/movements.ts` → `utils/allocation.ts` would cycle.
 *
 * ⚠️ **Phase A, first slice.** Serialized products (the roster mode) are not
 * planned yet: a step naming units throws {@link CustodyChainError}.
 *
 * @module
 */
import type {
  BookingLadderType,
  BookingTypeType,
  CustodyStage,
  CustodyTransitionId,
  DocSourceType,
  InventoryLedger,
  LadderTransition,
  MovementKindCode,
  MovementLineType,
  MovementTypeType,
  OOSReasonType,
  PlaceKindType,
  StoreBreakdownLocation,
} from "../schemas/mod.ts";
import {
  BOOKING_LADDERS,
  CUSTODY_LADDERS,
  CUSTODY_TRANSITION_IDS,
  CUSTODY_TRANSITIONS,
  isLadderTransition,
  locationRole,
  MOVEMENT_CONTRACTS,
  MOVEMENT_KINDS,
} from "../schemas/mod.ts";
import { compareShelves, placeShelf } from "./allocation.ts";
import {
  finishStagedClaims,
  type StagedClaim,
  type StagedClaimStepMovement,
  startStagedClaims,
  stepStagedClaims,
} from "./journal.ts";
import { applyMovementToLedger, type LocationPlacement, tracksStaged } from "./movements.ts";

// ── The release step, derived ───────────────────────────────────────

/**
 * **The step that releases another booking's staged claim where it stands**,
 * per ladder: the one transition out of the ladder's staging stage whose `to`
 * stage stands at a CFS location (`building_place` includes `locations`) and
 * is in service (no out-of-service `reason`). Read BEFORE any undo rule and
 * IGNORING `direction` — the outbound release, `unprep`, is an undo arm.
 *
 * Outbound `staged → committed` (an un-prep); inbound `staged → held` (a
 * put-away). `tests/custody-chain.test.ts` pins that literal, as
 * `tests/custody-stage-table.test.ts` pins the stage helpers: a count of one
 * would pass while a table edit swapped which transition qualifies.
 *
 * @throws Error when a ladder has none, or several.
 */
export function releaseTransitionFor(ladder: BookingLadderType): CustodyTransitionId {
  const staging = CUSTODY_LADDERS[ladder].staging;
  const hits = CUSTODY_TRANSITION_IDS.filter((id) => {
    const t = CUSTODY_TRANSITIONS[id];
    if (t.from !== staging || !isLadderTransition(t[ladder])) return false;
    const to = CUSTODY_LADDERS[ladder].stages[t.to];
    return to.building_place.includes("locations") && to.reason === null;
  });
  if (hits.length !== 1) throw new Error(`${ladder}: ${hits.length} release transitions out of "${staging}", expected one`);
  return hits[0];
}

/** The ladder's release slot. */
function releaseSlot(ladder: BookingLadderType): LadderTransition {
  const slot = CUSTODY_TRANSITIONS[releaseTransitionFor(ladder)][ladder];
  if (!isLadderTransition(slot)) throw new Error(`${ladder} release has no slot`);
  return slot;
}

/**
 * The movement a release writes on `ladder`. The same for both line types on
 * both ladders (`unprep`, `put_away`), so the planner needs no line type for
 * another booking's claim; `tests/custody-chain.test.ts` holds it to that.
 */
export function releaseMovement(ladder: BookingLadderType): MovementKindCode {
  const { rental, sale } = releaseSlot(ladder).arms;
  const code = rental?.movement ?? sale?.movement;
  if (code === undefined || (rental !== null && sale !== null && rental.movement !== sale.movement)) {
    throw new Error(`${ladder}: the release step writes a different movement per line type`);
  }
  return code;
}

// ── Holdings ────────────────────────────────────────────────────────

/** One staged claim, with the ladder it stands on. */
export interface HoldingsClaim extends StagedClaim {
  ladder: BookingLadderType;
}

/** A booking's PLAN entry (`path_source_item: null`): where its pickers are pointed, never a claim. */
export interface HoldingsPlanEntry {
  uid_booking: string;
  uid_location: string;
  quantity: number;
}

/**
 * **One product's units, read from stored documents** (decision A1). Plain
 * data, so a caller can hold, log or compare it.
 */
export interface Holdings {
  /** The product's ledger. Counted and seeded ({@link buildHoldings} refuses anything else). */
  ledger: InventoryLedger;
  /** Every staged claim of the product, both ladders. */
  claims: HoldingsClaim[];
  /** Every booking's plan entries. */
  plans: HoldingsPlanEntry[];
  /** `uid_store` → `store.default_location` (the store's default staging and arrival location), or `null`. */
  arrival: Record<string, string | null>;
  /** `uid_location` → its placement, for a step landing on a location the ledger does not list yet. */
  placements: Record<string, LocationPlacement>;
  /**
   * Bookings whose claims are taken FIRST when a step reaches other bookings'
   * claims, in order: the request's own bookings, then purchases oldest first.
   * Unlisted bookings follow, by ascending (booking, row) key.
   */
  booking_order: string[];
}

/** What {@link buildHoldings} reads. */
export interface HoldingsInput {
  ledger: InventoryLedger;
  /** The stored claims of both ladders, as the caller extracted them from `booking.stores`, each with its ladder. */
  claims: readonly HoldingsClaim[];
  plans?: readonly HoldingsPlanEntry[];
  arrival?: Readonly<Record<string, string | null>>;
  placements?: Readonly<Record<string, LocationPlacement>>;
  booking_order?: readonly string[];
}

/** A holdings picture that cannot be built or a step that cannot be planned. */
export class CustodyChainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CustodyChainError";
  }
}

/**
 * Build {@link Holdings}, or `null` when the ledger is uncounted or unseeded
 * (`tracksStaged`): its staged units are unknown, which is no answer, never 0.
 *
 * Asserts, per location, that Σ claims (both ladders) equals the ledger's
 * `quantity_staged` — invariant 10 of shelf-free-count's audits, checked where
 * it is relied on.
 *
 * @throws CustodyChainError when the claims and the ledger disagree.
 */
export function buildHoldings(input: HoldingsInput): Holdings | null {
  const { ledger } = input;
  if (!tracksStaged(ledger)) return null;
  const claims: HoldingsClaim[] = input.claims
    .filter((c) => c.quantity > 0)
    .map((c) => ({ ...c, path_source_item: [...c.path_source_item] }));
  const staged = new Map<string, number>();
  for (const c of claims) staged.set(c.uid_location, (staged.get(c.uid_location) ?? 0) + c.quantity);
  for (const loc of ledgerLocations(ledger)) {
    const want = loc.quantity_staged ?? 0;
    const have = staged.get(loc.uid_location) ?? 0;
    staged.delete(loc.uid_location);
    if (want !== have) {
      throw new CustodyChainError(
        `${ledger.uid_product} at ${loc.uid_location}: the ledger stages ${want}, the claims ${have}`,
      );
    }
  }
  for (const [uid, have] of staged) {
    throw new CustodyChainError(`${ledger.uid_product}: ${have} claimed at ${uid}, which the ledger does not list`);
  }
  return {
    ledger,
    claims,
    plans: (input.plans ?? []).filter((p) => p.quantity > 0).map((p) => ({ ...p })),
    arrival: { ...input.arrival },
    placements: { ...input.placements },
    booking_order: [...(input.booking_order ?? [])],
  };
}

/** The ledger's locations, store by store, with their store. */
function ledgerLocations(ledger: InventoryLedger): Array<StoreBreakdownLocation & { uid_store: string; store_default: boolean }> {
  return ledger.store_breakdown.flatMap((s) =>
    s.locations.map((l) => ({ ...l, uid_store: s.uid_store, store_default: s.default }))
  );
}

/**
 * Free units at a location: `quantity − quantity_out_of_service − Σ claims`,
 * the same number as `freeBreakdown` there, read from the parts. `0` for a
 * location the ledger does not list.
 */
export function freeAt(h: Holdings, uidLocation: string): number {
  const loc = ledgerLocations(h.ledger).find((l) => l.uid_location === uidLocation);
  if (loc === undefined) return 0;
  const claimed = h.claims.filter((c) => c.uid_location === uidLocation).reduce((n, c) => n + c.quantity, 0);
  return Math.max(0, loc.quantity - (loc.quantity_out_of_service ?? 0) - claimed);
}

// ── Steps ───────────────────────────────────────────────────────────

/** A custody step on one booking row. */
export interface CustodyStepRequest {
  kind: "custody";
  ladder: BookingLadderType;
  transition: CustodyTransitionId;
  line_type: BookingTypeType;
  uid_booking: string;
  path_source_item: string[];
  quantity: number;
  /** The store the units come from or land in (the booking's store). */
  uid_store: string;
  /**
   * The location the operator named: a prep's destination (any role; a shelf
   * is an in-place prep there, S4), a receipt's landing, an arrival's landing.
   */
  uid_location?: string | null;
  /**
   * The units are prepped where they stand (a prep whose check-out follows in
   * the same row, ruling 6).
   */
  in_place?: boolean;
  /**
   * For an undo-direction step: the row's forward movements into the stage it
   * leaves, NEWEST FIRST, by their lines. An undo returns units to where those
   * lines took them from; absent or exhausted, to {@link placeShelf}.
   */
  journal?: ReadonlyArray<{ lines: readonly MovementLineType[] }>;
  /** Named units. Not planned yet (roster mode). */
  units?: number[];
}

/** A non-custody movement that takes units off one store's shelves (a decrease). */
export interface MovementStepRequest {
  kind: "movement";
  code: MovementKindCode;
  quantity: number;
  uid_store: string;
  /** The location the operator named, drawn first. */
  uid_location?: string | null;
}

/** One step to plan. */
export type CustodyChainStepRequest = CustodyStepRequest | MovementStepRequest;

/** One movement a plan asks the writer to scaffold, and nothing it already knows. */
export interface CustodyChainStep {
  code: MovementKindCode;
  /** The ladder of the booking it names, or `null` for a movement naming none. */
  ladder: BookingLadderType | null;
  uid_booking: string | null;
  path_source_item: string[] | null;
  quantity: number;
  lines: MovementLineType[];
  custody: { from: CustodyStage; to: CustodyStage } | null;
  /** A step of ANOTHER booking this plan caused (a release); the writer rewrites that booking and warns. */
  release: boolean;
}

/** What {@link planStep} returns. */
export interface CustodyStepPlan {
  /** The releases it caused, in the order taken, then the step's own movement last. */
  steps: CustodyChainStep[];
  /** Units the step asked for that nothing could supply. */
  shortage: number;
  /** The holdings after every step, folded. The input is not mutated. */
  holdings: Holdings;
}

/** One place units are taken from, in tier order; `claim` names whose they are when not free. */
interface Source {
  uid_location: string;
  quantity: number;
  claim: HoldingsClaim | null;
}

const at = (uid: string): DocSourceType => ({ collection: "locations", uid });
const rowKey = (p: readonly string[]): string => p.join("/");
const claimKey = (c: { uid_booking: string; path_source_item: readonly string[] }): string =>
  `${c.uid_booking}|${rowKey(c.path_source_item)}`;

/** The slot a custody request names, or a refusal. */
function slotOf(req: CustodyStepRequest): LadderTransition {
  const slot = CUSTODY_TRANSITIONS[req.transition][req.ladder];
  if (!isLadderTransition(slot)) throw new CustodyChainError(`${req.ladder} has no step ${req.transition}`);
  return slot;
}

function codeOf(req: CustodyStepRequest): MovementKindCode {
  const arm = slotOf(req).arms[req.line_type];
  if (arm === null) throw new CustodyChainError(`a ${req.line_type} line may not take ${req.ladder} ${req.transition}`);
  return arm.movement;
}

/**
 * The place kinds of a custody step's two ends on ITS ladder, or `null` for a
 * lineless step: each end is the first place the ladder's stage stands in
 * (`CUSTODY_LADDERS[l].stages[s].building_place`) that the movement's
 * contract allows on that side. `custodyPlaces` answers per TYPE from one
 * stage → place table, which is the outbound ladder's (an inbound `held` is a
 * CFS shelf, not a customer), so the ladder's own table is read here.
 */
function placesOf(req: CustodyStepRequest): { from: PlaceKindType; to: PlaceKindType } | null {
  const { from, to } = CUSTODY_TRANSITIONS[req.transition];
  const places = MOVEMENT_CONTRACTS[MOVEMENT_KINDS[codeOf(req)].type].places;
  if (places === null) return null;
  const stages = CUSTODY_LADDERS[req.ladder].stages;
  const pick = (stage: CustodyStage, allowed: readonly PlaceKindType[]): PlaceKindType => {
    const kind = stages[stage].building_place.find((k) => allowed.includes(k));
    if (kind === undefined) {
      throw new CustodyChainError(`${req.ladder} ${req.transition}: "${codeOf(req)}" allows no place "${stage}" stands in`);
    }
    return kind;
  };
  return { from: pick(from, places.from), to: pick(to, places.to) };
}

/** Locations in draw order: the named one, the given firsts, then the default store first, then {@link compareShelves}. */
function drawOrder(h: Holdings, uidStore: string, first: readonly string[]): string[] {
  const all = ledgerLocations(h.ledger);
  const ordered = [...all].sort((a, b) =>
    Number(b.uid_store === uidStore) - Number(a.uid_store === uidStore) ||
    Number(b.store_default) - Number(a.store_default) ||
    compareShelves(a, b)
  ).map((l) => l.uid_location);
  return [...new Set([...first, ...ordered])];
}

/**
 * Whether a ladder's staged units are SUPPLY (received, promised to no one)
 * rather than demand: its committed initiator creates supply. Read off the
 * ladder table so the take order names no ladder.
 */
const stagesSupply = (ladder: BookingLadderType): boolean =>
  CUSTODY_LADDERS[ladder].initiator_statuses.committed.creates === "supply";

/**
 * Other bookings' claims in take order: `booking_order` first, then SUPPLY
 * claims (received units) before demand ones (another order's prepped units:
 * today the rider runs before the decrease rule), then by (booking, row) key.
 */
function othersInOrder(h: Holdings, except: (c: HoldingsClaim) => boolean): HoldingsClaim[] {
  const rank = (c: HoldingsClaim) => {
    const i = h.booking_order.indexOf(c.uid_booking);
    return i === -1 ? h.booking_order.length : i;
  };
  return h.claims.filter((c) => !except(c)).sort((a, b) =>
    rank(a) - rank(b) ||
    Number(stagesSupply(b.ladder)) - Number(stagesSupply(a.ladder)) ||
    (claimKey(a) < claimKey(b) ? -1 : claimKey(a) > claimKey(b) ? 1 : 0)
  );
}

/**
 * Whether units at `stage` were put there by an ARRIVAL: some forward step on
 * the ladder lands units INTO it on a location from somewhere that is not a
 * location (a check-in, a damaged return). Such units stand on the store's
 * arrival location, so a step taking them off tries there first: drawing from
 * a shelf would take some other unit, a transfer nobody asked for. Derived
 * from the transition table and the ladder's places, never a stage name.
 */
function landsByArrival(ladder: BookingLadderType, stage: CustodyStage): boolean {
  const stages = CUSTODY_LADDERS[ladder].stages;
  return CUSTODY_TRANSITION_IDS.some((id) => {
    const t = CUSTODY_TRANSITIONS[id];
    const slot = t[ladder];
    return t.to === stage && isLadderTransition(slot) && slot.direction === "forward" &&
      stages[t.to].building_place.includes("locations") && !stages[t.from].building_place.includes("locations");
  });
}

/**
 * The places a step takes units from, in order, before any is consumed. A
 * location's FREE units appear once; a claim once per claim. Exported only
 * through {@link stepCapacity} and {@link planStep}.
 */
function sourcesFor(h: Holdings, req: CustodyChainStepRequest): Source[] | null {
  const free = (uid: string): Source[] => {
    const q = freeAt(h, uid);
    return q > 0 ? [{ uid_location: uid, quantity: q, claim: null }] : [];
  };
  const claimSources = (cs: readonly HoldingsClaim[]): Source[] =>
    cs.map((c) => ({ uid_location: c.uid_location, quantity: c.quantity, claim: c }));

  if (req.kind === "movement") {
    const places = MOVEMENT_CONTRACTS[MOVEMENT_KINDS[req.code].type].places;
    if (places === null || !places.from.includes("locations")) return null;
    const order = drawOrder(h, req.uid_store, req.uid_location ? [req.uid_location] : []);
    const others = othersInOrder(h, () => false);
    return [...order.flatMap(free), ...claimSources(others)];
  }

  const places = placesOf(req);
  if (places === null || places.from !== "locations") return null;
  const { from } = CUSTODY_TRANSITIONS[req.transition];
  const staging = CUSTODY_LADDERS[req.ladder].staging;
  const mine = (c: HoldingsClaim) => c.ladder === req.ladder && c.uid_booking === req.uid_booking;
  const myRow = (c: HoldingsClaim) => mine(c) && rowKey(c.path_source_item) === rowKey(req.path_source_item);
  const isStaging = (uid: string) => {
    const loc = ledgerLocations(h.ledger).find((l) => l.uid_location === uid);
    return loc !== undefined && locationRole(loc) === "staging";
  };

  if (from === staging) {
    // Leaving its own staging stage: the row's own claims (shelf claims before
    // staging ones), then the booking's other rows, then other bookings'.
    const own = h.claims.filter(myRow).sort((a, b) => Number(isStaging(a.uid_location)) - Number(isStaging(b.uid_location)));
    const otherRows = h.claims.filter((c) => mine(c) && !myRow(c))
      .sort((a, b) => rowKey(a.path_source_item).localeCompare(rowKey(b.path_source_item)));
    return [...claimSources(own), ...claimSources(otherRows), ...claimSources(othersInOrder(h, mine))];
  }

  // A prep (or any step off the plan): the named location, the booking's plan
  // entries, free across the store, then other bookings' claims.
  const firsts: string[] = [];
  if (landsByArrival(req.ladder, from)) {
    const arrival = h.arrival[req.uid_store];
    if (arrival) firsts.push(arrival);
  }
  if (req.uid_location) firsts.unshift(req.uid_location);
  const planLocs = h.plans.filter((p) => p.uid_booking === req.uid_booking).map((p) => p.uid_location);
  const order = drawOrder(h, req.uid_store, [...firsts, ...planLocs]);
  return [...order.flatMap(free), ...claimSources(othersInOrder(h, mine))];
}

/**
 * **How many units a step could take** from the holdings — the clamp's
 * number and an offer's `max` (decision A7), so the menu, the clamp and the
 * plan cannot disagree. `null` when the step takes nothing off a location
 * (an arrival, a mark off a booking, a lineless step): holdings do not bound it.
 */
export function stepCapacity(h: Holdings, req: CustodyChainStepRequest): number | null {
  const sources = sourcesFor(h, req);
  if (sources === null) return null;
  return sources.reduce((n, s) => n + s.quantity, 0);
}

/** Where a step's units land, as `[uid_location, quantity]` per source, or the endpoint kind when not a location. */
function landingFor(
  h: Holdings,
  req: CustodyStepRequest,
  taken: readonly Source[],
): Array<{ from: string | null; to: string; quantity: number }> {
  const { from: fromStage, to: toStage } = CUSTODY_TRANSITIONS[req.transition];
  const slot = slotOf(req);
  const quantity = req.quantity;
  const toStore = req.uid_store;

  // An undo returns units to where the row's own forward lines took them from.
  if (slot.direction === "undo") {
    const sites: Array<{ uid: string; quantity: number }> = [];
    for (const m of req.journal ?? []) {
      for (const l of m.lines) {
        const src = l.location.from;
        if (src?.collection !== "locations" || src.uid === l.location.to?.uid) continue;
        sites.push({ uid: src.uid, quantity: l.quantity });
      }
    }
    return spread(taken, quantity, sites, () => placeShelf(h.ledger.store_breakdown, toStore));
  }

  // A step out of staging into a location in service (a put-away): a claim
  // already on a storage shelf stays (S2); a staged one goes to placeShelf.
  if (fromStage === CUSTODY_LADDERS[req.ladder].staging) {
    const shelf = placeShelf(h.ledger.store_breakdown, toStore);
    return taken.map((s) => {
      const loc = ledgerLocations(h.ledger).find((l) => l.uid_location === s.uid_location);
      const onShelf = loc !== undefined && locationRole(loc) !== "staging";
      if (!onShelf && shelf === null) {
        throw new CustodyChainError(`no storage shelf in ${toStore} to put ${s.quantity} unit(s) on`);
      }
      return { from: s.uid_location, to: onShelf ? s.uid_location : shelf!, quantity: s.quantity };
    });
  }

  // A prep: in place, at the named location, or the store's default staging location.
  if (toStage === CUSTODY_LADDERS[req.ladder].staging && taken.length > 0) {
    const named = req.uid_location ?? null;
    const arrival = h.arrival[toStore] ?? null;
    const arrivalIsStaging = arrival !== null &&
      ledgerOrPlacementRole(h, arrival) === "staging";
    const dest = req.in_place ? null : named ?? (arrivalIsStaging ? arrival : null);
    return taken.map((s) => ({ from: s.uid_location, to: dest ?? s.uid_location, quantity: s.quantity }));
  }

  // An arrival (a receipt, a check-in, a damaged return): the named location, else the store's.
  const dest = req.uid_location ?? h.arrival[toStore] ?? null;
  if (dest === null) throw new CustodyChainError(`store ${toStore} has no default location to land ${quantity} unit(s) on`);
  return [{ from: null, to: dest, quantity }];
}

function ledgerOrPlacementRole(h: Holdings, uid: string): "staging" | "storage" {
  const loc = ledgerLocations(h.ledger).find((l) => l.uid_location === uid);
  if (loc) return locationRole(loc);
  const p = h.placements[uid];
  return p ? locationRole(p) : "storage";
}

/** Pair taken sources (or a bare quantity) with destination sites, filling each in order, then the fallback. */
function spread(
  taken: readonly Source[],
  quantity: number,
  sites: ReadonlyArray<{ uid: string; quantity: number }>,
  fallback: () => string | null,
): Array<{ from: string | null; to: string; quantity: number }> {
  const queue = sites.map((s) => ({ ...s }));
  const out: Array<{ from: string | null; to: string; quantity: number }> = [];
  const pieces = taken.length > 0 ? taken.map((s) => ({ from: s.uid_location as string | null, quantity: s.quantity })) : [{ from: null, quantity }];
  for (const p of pieces) {
    let left = p.quantity;
    while (left > 0) {
      const site = queue.find((s) => s.quantity > 0);
      if (site === undefined) {
        const to = fallback();
        if (to === null) throw new CustodyChainError(`no location to return ${left} unit(s) to`);
        out.push({ from: p.from, to, quantity: left });
        break;
      }
      const q = Math.min(left, site.quantity);
      site.quantity -= q;
      left -= q;
      out.push({ from: p.from, to: site.uid, quantity: q });
    }
  }
  return out;
}

/** Consume `quantity` from the sources in order. */
function take(sources: readonly Source[], quantity: number): { taken: Source[]; shortage: number } {
  const taken: Source[] = [];
  let left = quantity;
  for (const s of sources) {
    if (left <= 0) break;
    const q = Math.min(left, s.quantity);
    if (q > 0) taken.push({ ...s, quantity: q });
    left -= q;
  }
  return { taken, shortage: left };
}

/** Merge lines with the same two ends. */
function mergeLines(lines: MovementLineType[]): MovementLineType[] {
  const out: MovementLineType[] = [];
  for (const l of lines) {
    const found = out.find((o) =>
      o.location.from?.collection === l.location.from?.collection && o.location.from?.uid === l.location.from?.uid &&
      o.location.to?.collection === l.location.to?.collection && o.location.to?.uid === l.location.to?.uid
    );
    if (found) found.quantity += l.quantity;
    else out.push({ quantity: l.quantity, location: { from: l.location.from, to: l.location.to } });
  }
  return out;
}

/** An endpoint for a place kind that is not a location. */
function endpoint(kind: PlaceKindType, uidBooking: string): DocSourceType | null {
  if (kind === "bookings") return { collection: "bookings", uid: uidBooking };
  if (kind === "outside") return null;
  throw new CustodyChainError(`a "${kind}" endpoint needs its record; not planned yet`);
}

/**
 * **Plan one step** over `holdings` (decisions A2–A4). Pure and synchronous:
 * no Firestore, no clock, no platform. Returns the releases the step caused,
 * then its own movement, the units nothing could supply, and the NEW holdings.
 *
 * - Taking another booking's claim emits that booking's release
 *   ({@link releaseTransitionFor}) in place, `L → L`, before the step's own
 *   movement.
 * - A step that takes nothing off a location (an arrival, a lineless step)
 *   takes nothing from the holdings.
 *
 * @throws CustodyChainError on a step the ladder does not have, a line type
 *   that may not take it, named units (not planned yet), or nowhere to land.
 */
export function planStep(holdings: Holdings, req: CustodyChainStepRequest): CustodyStepPlan {
  if (req.kind === "custody" && (req.units?.length ?? 0) > 0) {
    throw new CustodyChainError("named units (the roster mode) are not planned yet");
  }
  const sources = sourcesFor(holdings, req);
  const { taken, shortage } = sources === null ? { taken: [], shortage: 0 } : take(sources, req.quantity);
  const steps: CustodyChainStep[] = [];

  for (const s of taken) {
    if (s.claim === null) continue;
    const c = s.claim;
    if (req.kind === "custody" && c.ladder === req.ladder && c.uid_booking === req.uid_booking) continue;
    const id = releaseTransitionFor(c.ladder);
    const { from, to } = CUSTODY_TRANSITIONS[id];
    steps.push({
      code: releaseMovement(c.ladder),
      ladder: c.ladder,
      uid_booking: c.uid_booking,
      path_source_item: [...c.path_source_item],
      quantity: s.quantity,
      lines: [{ quantity: s.quantity, location: { from: at(s.uid_location), to: at(s.uid_location) } }],
      custody: { from, to },
      release: true,
    });
  }

  if (req.kind === "movement") {
    const places = MOVEMENT_CONTRACTS[MOVEMENT_KINDS[req.code].type].places;
    const lines = places === null ? [] : mergeLines(taken.map((s) => ({
      quantity: s.quantity,
      location: { from: at(s.uid_location), to: null },
    })));
    const moved = taken.reduce((n, s) => n + s.quantity, 0);
    steps.push({ code: req.code, ladder: null, uid_booking: null, path_source_item: null, quantity: moved, lines, custody: null, release: false });
  } else {
    const places = placesOf(req);
    const { from, to } = CUSTODY_TRANSITIONS[req.transition];
    let lines: MovementLineType[] = [];
    let moved = req.quantity - shortage;
    if (places !== null) {
      // The step's own units stand on ITS claims after a release, so the own
      // movement draws from the same locations it took.
      const own = sources === null ? [] : taken;
      const legs = places.to === "locations"
        ? landingFor(holdings, req, own)
        : own.map((s) => ({ from: s.uid_location, to: null as string | null, quantity: s.quantity }));
      lines = mergeLines(legs.map((l) => ({
        quantity: l.quantity,
        location: {
          from: l.from !== null ? at(l.from) : endpoint(places.from, req.uid_booking),
          to: l.to !== null ? at(l.to) : endpoint(places.to, req.uid_booking),
        },
      })));
      moved = lines.reduce((n, l) => n + l.quantity, 0);
    }
    steps.push({
      code: codeOf(req),
      ladder: req.ladder,
      uid_booking: req.uid_booking,
      path_source_item: [...req.path_source_item],
      quantity: moved,
      lines,
      custody: { from, to },
      release: false,
    });
  }

  return { steps, shortage, holdings: applySteps(holdings, steps) };
}

/** The service axis a custody step's movement carries, from its slot. */
function serviceOf(step: CustodyChainStep): { from: OOSReasonType | null; to: OOSReasonType | null } | null {
  if (step.custody === null || step.ladder === null) return null;
  const id = CUSTODY_TRANSITION_IDS.find((t) =>
    CUSTODY_TRANSITIONS[t].from === step.custody!.from && CUSTODY_TRANSITIONS[t].to === step.custody!.to
  );
  if (id === undefined) return null;
  const slot = CUSTODY_TRANSITIONS[id][step.ladder];
  if (!isLadderTransition(slot) || slot.service === null) return null;
  const axis = (s: "none" | OOSReasonType) => (s === "none" ? null : s);
  return { from: axis(slot.service.from), to: axis(slot.service.to) };
}

/**
 * Fold planned steps into holdings: counts through `applyMovementToLedger`,
 * claims through the claims fold. A new object; nothing the caller holds is
 * touched.
 */
function applySteps(h: Holdings, steps: readonly CustodyChainStep[]): Holdings {
  const placements = new Map<string, LocationPlacement>(Object.entries(h.placements));
  for (const l of ledgerLocations(h.ledger)) {
    if (placements.has(l.uid_location)) continue;
    const store = h.ledger.store_breakdown.find((s) => s.uid_store === l.uid_store)!;
    placements.set(l.uid_location, {
      uid_store: l.uid_store,
      store_name: store.name,
      store_default: store.default,
      name: l.name,
      default: l.default,
      max: l.max,
      ...(l.role !== undefined ? { role: l.role } : {}),
    });
  }
  let ledger = h.ledger;
  const states = new Map(BOOKING_LADDERS.map((l) => [l, startStagedClaims(h.claims.filter((c) => c.ladder === l))]));
  steps.forEach((step, i) => {
    if (step.lines.length === 0) return;
    const type: MovementTypeType = MOVEMENT_KINDS[step.code].type;
    const uid = `plan|${i}|${step.code}`;
    const folded = applyMovementToLedger(ledger, {
      uid,
      type,
      ownership: MOVEMENT_KINDS[step.code].ownership,
      quantity: step.quantity,
      lines: step.lines,
      cost: null,
      custody: step.custody,
      reverses: null,
      service: serviceOf(step),
      ladder: step.ladder,
      uid_booking: step.uid_booking,
    }, placements, ledger.updated_at);
    ledger = folded.ledger;
    if (step.ladder === null) return;
    const m: StagedClaimStepMovement = {
      uid,
      type,
      ladder: step.ladder,
      uid_booking: step.uid_booking,
      uuid_session: "plan",
      custody: step.custody,
      path_source_item: step.path_source_item,
      lines: step.lines,
    };
    stepStagedClaims(step.ladder, states.get(step.ladder)!, m);
  });
  const claims: HoldingsClaim[] = [...states].flatMap(([ladder, state]) =>
    finishStagedClaims(state).claims.map((c) => ({ ...c, ladder }))
  );
  return { ...h, ledger, claims, plans: h.plans.map((p) => ({ ...p })) };
}
