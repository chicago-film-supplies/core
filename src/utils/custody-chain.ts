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
 * **Roster mode** (a serialized product): a step that names units takes
 * exactly those, from where the roster has them — a prepped unit's holder from
 * the roster, a received unit's from its booking's `units.staged`
 * ({@link HoldingsStagedUnits}) — and every line carries its units.
 *
 * **Uncounted mode** (`quantity_held: null`, api-cloudrun one-allocator Phase
 * E6): a product with no shelves still has holdings, so every writer plans on
 * the chain whether its product is counted or not. Nothing is placed and
 * nothing released: {@link planStep} answers lineless or refuses (see
 * `planUncounted`), and {@link stepCapacity} / {@link inServiceUnits} answer
 * `null`, which bounds nothing.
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
  MovementAllocationInputType,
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
  placeKindsForCustodyKey,
  stageIsHistory,
} from "../schemas/mod.ts";
import { compareShelves, placeShelf } from "./allocation.ts";
import { custodyPlaces } from "./custody.ts";
import {
  finishStagedClaims,
  type StagedClaim,
  type StagedClaimStepMovement,
  startStagedClaims,
  stepStagedClaims,
} from "./journal.ts";
import { applyMovementToLedger, endpointServiceReason, type LocationPlacement, tracksStaged } from "./movements.ts";
import { foldRosterUnits, type RosterUnits } from "./units.ts";

// ── The release step, derived ───────────────────────────────────────

/**
 * **The step that releases another booking's staged claim where it stands**,
 * per ladder: the one transition out of the ladder's staging stage whose `to`
 * stage stands at a CFS location (`placeKindsForCustodyKey` includes `locations`) and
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
    return placeKindsForCustodyKey(ladder, t.to).includes("locations") && CUSTODY_LADDERS[ladder].stages[t.to].reason === null;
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
 * An out-of-service record's FLAGGED units at one location: on the shelf, out
 * of service, and that record's. The caller derives them from the journal
 * (api-cloudrun's `flaggedShelves`), never from the record's `stores[]`.
 */
export interface HoldingsFlag {
  uid_record: string;
  uid_location: string;
  quantity: number;
}

/**
 * Roster mode: one booking's STAGED units on a ladder whose staged units the
 * roster does not name (`roster_names_bookings: false` — a received unit
 * stands `shelf` as far as the roster knows), from `booking.units.staged`.
 */
export interface HoldingsStagedUnits {
  ladder: BookingLadderType;
  uid_booking: string;
  units: number[];
}

/**
 * **One product's units, read from stored documents** (decision A1). Plain
 * data, so a caller can hold, log or compare it.
 */
export interface Holdings {
  /**
   * The product's ledger: counted and seeded, or UNCOUNTED (no shelves, so no
   * claims or flags, and its steps read no plan entries). {@link buildHoldings}
   * refuses a counted ledger that is not seeded.
   */
  ledger: InventoryLedger;
  /** Every staged claim of the product, both ladders. */
  claims: HoldingsClaim[];
  /** Every booking's plan entries. */
  plans: HoldingsPlanEntry[];
  /**
   * The flagged sites of the records a step may touch, in each record's
   * journal order. Not necessarily every record: Σ per location is at most the
   * ledger's `quantity_out_of_service` there.
   */
  flagged: HoldingsFlag[];
  /** Roster mode: the serialized product's roster, or `null` for a counted product. */
  roster: RosterUnits | null;
  /** Roster mode: staged units the roster does not name ({@link HoldingsStagedUnits}). */
  staged_units: HoldingsStagedUnits[];
  /** `uid_store` → `store.default_location` (the store's default staging and arrival location), or `null`. */
  arrival: Record<string, string | null>;
  /**
   * `uid_location` → its placement as the caller read it from the location and
   * store documents. It WINS over the ledger's copy, which is re-stamped only
   * when a movement touches the location (so a location re-roled since can read
   * stale there), and it stands for a location the ledger does not list yet.
   * The fold (`applyMovementToLedger`) reads it the same way.
   */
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
  flagged?: readonly HoldingsFlag[];
  roster?: RosterUnits | null;
  staged_units?: readonly HoldingsStagedUnits[];
  arrival?: Readonly<Record<string, string | null>>;
  placements?: Readonly<Record<string, LocationPlacement>>;
  booking_order?: readonly string[];
}

/** A location the operator named that cannot supply what was asked of it. */
export interface NamedShortage {
  uid_location: string;
  requested: number;
  available: number;
}

/** A holdings picture that cannot be built or a step that cannot be planned. */
export class CustodyChainError extends Error {
  /** Set when the refusal is a named location's shortage, so a caller can carry it in its own error. */
  readonly shortage: NamedShortage | null;
  constructor(message: string, shortage: NamedShortage | null = null) {
    super(message);
    this.name = "CustodyChainError";
    this.shortage = shortage;
  }
}

/**
 * Build {@link Holdings}, or `null` when a COUNTED ledger is unseeded
 * (`tracksStaged`): its staged units are unknown, which is no answer, never 0.
 * An UNCOUNTED ledger (`quantity_held: null`) has holdings with no shelves: it
 * lists no location, so any claim or flag supplied for it is refused below.
 *
 * Asserts, per location, that Σ claims (both ladders) equals the ledger's
 * `quantity_staged` — invariant 10 of shelf-free-count's audits, checked where
 * it is relied on.
 *
 * @throws CustodyChainError when the claims and the ledger disagree.
 */
export function buildHoldings(input: HoldingsInput): Holdings | null {
  const { ledger } = input;
  if (!isUncounted(ledger) && !tracksStaged(ledger)) return null;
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
  const flagged = (input.flagged ?? []).filter((f) => f.quantity > 0).map((f) => ({ ...f }));
  for (const loc of ledgerLocations(ledger)) {
    const have = flagged.filter((f) => f.uid_location === loc.uid_location).reduce((n, f) => n + f.quantity, 0);
    if (have > (loc.quantity_out_of_service ?? 0)) {
      throw new CustodyChainError(
        `${ledger.uid_product} at ${loc.uid_location}: the records flag ${have}, the ledger ${loc.quantity_out_of_service ?? 0}`,
      );
    }
  }
  const listed = new Set(ledgerLocations(ledger).map((l) => l.uid_location));
  for (const f of flagged) {
    if (!listed.has(f.uid_location)) {
      throw new CustodyChainError(`${ledger.uid_product}: record ${f.uid_record} flags units at ${f.uid_location}, which the ledger does not list`);
    }
  }
  return {
    ledger,
    claims,
    plans: (input.plans ?? []).filter((p) => p.quantity > 0).map((p) => ({ ...p })),
    flagged,
    roster: input.roster ? { ...input.roster } : null,
    staged_units: (input.staged_units ?? []).map((s) => ({ ...s, units: [...s.units] })),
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

/** Whether a ledger is UNCOUNTED: no count and no shelves (uncounted mode). */
function isUncounted(ledger: Pick<InventoryLedger, "quantity_held">): boolean {
  return ledger.quantity_held === null;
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
   * A step off the plan draws it first.
   */
  uid_location?: string | null;
  /**
   * The units are prepped where they stand (a prep whose check-out follows in
   * the same row, ruling 6).
   */
  in_place?: boolean;
  /**
   * The out-of-service record the step's units leave or join. Required when
   * either end of the step is the record (a loss), or when the step leaves an
   * out-of-service stage at a location: it takes that record's
   * {@link HoldingsFlag flagged} units and no others.
   */
  uid_record?: string | null;
  /**
   * For an undo-direction step: the row's forward movements into the stage it
   * leaves, NEWEST FIRST, by their lines. An undo takes units back from where
   * those lines put them and returns them to where the lines took them from;
   * absent or exhausted, it takes as any step does and lands on
   * {@link placeShelf}.
   */
  journal?: ReadonlyArray<{ lines: readonly MovementLineType[] }>;
  /**
   * Named units (roster mode): exactly `quantity` of them. The step takes these
   * and no others, from where the roster has them; nothing is chosen for the
   * operator.
   */
  units?: number[];
  /**
   * The operator's locations (one-allocator Phase D, owner 2026-12-18). Which
   * end they name is DERIVED ({@link allocationsEnd}), never passed. See
   * {@link MovementStepRequest.allocations}.
   */
  allocations?: readonly MovementAllocationInputType[];
}

/**
 * A non-custody movement: a decrease off the shelves, an increase onto them, a
 * flag, a store transfer, a restage, or a unit leaving or rejoining an
 * out-of-service record. What it takes and where it lands are DERIVED from its
 * contract's places (`MOVEMENT_CONTRACTS`) and its service axis, never from its
 * type name:
 *
 * - **whose units**: a step whose units are out of service where they leave
 *   (`service.from` set, at a location) takes the named record's
 *   {@link HoldingsFlag flagged} units and no others; a restage takes its row's
 *   own claims; anything else takes free units, then other bookings' claims by
 *   their release step (the one decrease rule).
 * - **location → location**: a step that CHANGES the units' service state (a
 *   flag on, off, or a reason edit) leaves them where they stand; one that does
 *   not (a transfer, a restage) moves them from `uid_location` to
 *   `uid_location_to`, and takes only what stands at `uid_location`.
 * - **onto a location from elsewhere**: the named location; units coming back
 *   from a record or a booking land on the store's default staging location
 *   when none is named, and units from outside CFS only where one is named
 *   (an increase with no journal: an opening balance, a find, a purchase).
 */
export interface MovementStepRequest {
  kind: "movement";
  code: MovementKindCode;
  quantity: number;
  /** The store the units come from or land in. */
  uid_store: string;
  /**
   * The location the operator named: a decrease's first draw, a transfer's
   * SOURCE (its only one), an increase's landing.
   */
  uid_location?: string | null;
  /** A transfer's or restage's destination. */
  uid_location_to?: string | null;
  /** The movement's service axis, as it will be stored; absent or `null` for one that carries none. */
  service?: { from: OOSReasonType | null; to: OOSReasonType | null } | null;
  /** The out-of-service record the units leave or join, or whose flagged units the step takes. */
  uid_record?: string | null;
  /**
   * Which of the contract's places each end stands at, where the contract
   * allows two (`write_off` leaves a shelf or a record). Defaults: the only
   * place; else a location for an end that is in service, which is the only
   * place an in-service unit can be. An out-of-service end of a two-place
   * contract must be named: a record's units may be flagged on a shelf or away.
   */
  from?: PlaceKindType;
  to?: PlaceKindType;
  /** A restage: the booking row whose staged claim moves (a `transfer` naming a booking). */
  restage?: { ladder: BookingLadderType; uid_booking: string; path_source_item: string[] } | null;
  /** Named units (roster mode): exactly `quantity` of them, taken from where the roster has them. */
  units?: number[];
  /**
   * The operator's locations (one-allocator Phase D, owner 2026-12-18), each
   * named once, their quantities summing to the step's. Which end they name is
   * DERIVED ({@link allocationsEnd}):
   *
   * - **sources**: each location supplies exactly its quantity through the
   *   step's ordinary tiers restricted to that location (its own claims, a
   *   record's flags, free units, then other bookings' claims by their release:
   *   one rule everywhere, owner ruling 3). A location short of its quantity is
   *   refused ({@link CustodyChainError.shortage}); nothing tops up elsewhere.
   * - **landing**: the units land on them in order, replacing the placement
   *   rule. An allocation naming units lands exactly those.
   *
   * It may not be combined with a `uid_location` naming the same end; on a
   * prep they name different ends (the source shelves, and the destination).
   */
  allocations?: readonly MovementAllocationInputType[];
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
  /** The out-of-service record its units leave or join, or `null`. */
  uid_record: string | null;
  quantity: number;
  lines: MovementLineType[];
  /** The units it moves (roster mode), each on the line that moves it; `[]` for a counted product. */
  units: number[];
  custody: { from: CustodyStage; to: CustodyStage } | null;
  /** The service axis the movement carries (a custody step's from its slot), or `null`. */
  service: { from: OOSReasonType | null; to: OOSReasonType | null } | null;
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

/**
 * One place units are taken from, in tier order. At most one of `claim`,
 * `plan` and `flag` says whose they are; none means free units.
 */
interface Source {
  uid_location: string;
  quantity: number;
  claim: HoldingsClaim | null;
  /** The taking booking's own plan entry these free units are drawn through. */
  plan: HoldingsPlanEntry | null;
  flag: HoldingsFlag | null;
  /** Roster mode: the units this source is, exactly `quantity` of them; `[]` otherwise. */
  units: number[];
}

/** One line of a planned movement, by location uid (`null`: the end is not a location). */
interface Leg {
  from: string | null;
  to: string | null;
  quantity: number;
  units: number[];
}

const at = (uid: string): DocSourceType => ({ collection: "locations", uid });
const rowKey = (p: readonly string[]): string => p.join("/");
const claimKey = (c: { uid_booking: string; path_source_item: readonly string[] }): string =>
  `${c.uid_booking}|${rowKey(c.path_source_item)}`;
const sumOf = (xs: ReadonlyArray<{ quantity: number }>): number => xs.reduce((n, x) => n + x.quantity, 0);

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

/** The place kinds of a custody step's two ends on its ladder, or `null` for a lineless step. */
function placesOf(req: CustodyStepRequest): { from: PlaceKindType; to: PlaceKindType } | null {
  const { from, to } = CUSTODY_TRANSITIONS[req.transition];
  return custodyPlaces(req.ladder, MOVEMENT_KINDS[codeOf(req)].type, { from, to });
}

/** A step's name in a refusal. */
const stepName = (req: CustodyChainStepRequest): string =>
  req.kind === "custody" ? `${req.ladder} ${req.transition}` : `a "${req.code}" movement`;

/** The record a step names, or a refusal. */
function recordOf(req: CustodyChainStepRequest): string {
  if (!req.uid_record) throw new CustodyChainError(`${stepName(req)} needs its out-of-service record`);
  return req.uid_record;
}

/** Whether a claim is one booking row's own. */
const isRowClaim = (c: HoldingsClaim, ladder: BookingLadderType, uidBooking: string, path: readonly string[]): boolean =>
  c.ladder === ladder && c.uid_booking === uidBooking && rowKey(c.path_source_item) === rowKey(path);

/** Units taken off locations as legs not yet landed. */
const piecesOf = (taken: readonly Source[]): Leg[] =>
  taken.map((s) => ({ from: s.uid_location, to: null, quantity: s.quantity, units: s.units }));

/** Legs that stay where they stand, `L → L`. */
const inPlace = (ps: readonly Leg[]): Leg[] => ps.map((p) => ({ ...p, to: p.from }));

/**
 * A record's flagged units, as sources: the only units a step out of service
 * takes off a location. In the record's journal order, the named location
 * first; `keep` narrows them (a transfer takes only its source's).
 */
function recordSources(h: Holdings, record: string, named: string | null, keep: (uid: string) => boolean = () => true): Source[] {
  return h.flagged.filter((f) => f.uid_record === record && keep(f.uid_location))
    .sort((a, b) => Number(b.uid_location === named) - Number(a.uid_location === named))
    .map((f) => ({ uid_location: f.uid_location, quantity: f.quantity, claim: null, plan: null, flag: f, units: [] }));
}

/**
 * Where units arriving at a location from off one land: the named location,
 * else the store's default staging location — unless `namedOnly` (stock from
 * outside CFS with no journal, which lands only where the operator says).
 */
function arrivalLanding(h: Holdings, req: CustodyChainStepRequest, namedOnly: boolean): string {
  const dest = req.uid_location ?? (namedOnly ? null : h.arrival[req.uid_store] ?? null);
  if (dest !== null) return dest;
  throw new CustodyChainError(
    namedOnly
      ? `${stepName(req)} adds stock, so it names the location its ${req.quantity} unit(s) land on`
      : `store ${req.uid_store} has no default location to land ${req.quantity} unit(s) on; set one on the store's locations first`,
  );
}

/**
 * The place each end of a movement step stands at, from its contract
 * (`MOVEMENT_CONTRACTS[type].places`), or `null` for a movement that places
 * nothing. See {@link MovementStepRequest.from} for the defaults.
 */
function movementEnds(req: MovementStepRequest): { from: PlaceKindType; to: PlaceKindType } | null {
  const type = MOVEMENT_KINDS[req.code].type;
  const places = MOVEMENT_CONTRACTS[type].places;
  if (places === null) return null;
  const pick = (end: "from" | "to", options: readonly PlaceKindType[]): PlaceKindType => {
    const named = req[end];
    if (named !== undefined) {
      if (!options.includes(named)) throw new CustodyChainError(`a "${type}" movement's ${end} end is ${options.join(" or ")}, not ${named}`);
      return named;
    }
    if (options.length === 1) return options[0];
    if ((req.service?.[end] ?? null) === null && options.includes("locations")) return "locations";
    throw new CustodyChainError(`a "${type}" movement's ${end} end may be ${options.join(" or ")}: name it`);
  };
  return { from: pick("from", places.from), to: pick("to", places.to) };
}

/**
 * Whether a location → location movement MOVES its units (a transfer, a
 * restage) rather than changing their state where they stand (a flag on, off,
 * or a reason edit): it keeps their service state.
 */
function movesBetween(req: MovementStepRequest, ends: { from: PlaceKindType; to: PlaceKindType }): boolean {
  return ends.from === "locations" && ends.to === "locations" &&
    (req.service?.from ?? null) === (req.service?.to ?? null);
}

/** Whether a movement's units are out of service where they leave a location: a record's flagged units. */
function leavesFlagged(req: MovementStepRequest, ends: { from: PlaceKindType; to: PlaceKindType }): boolean {
  return ends.from === "locations" && (req.service?.from ?? null) !== null;
}

/** A transfer's source, or a refusal. */
function sourceOf(req: MovementStepRequest): string {
  if (!req.uid_location) throw new CustodyChainError(`a "${req.code}" movement between locations names its source location`);
  return req.uid_location;
}

/**
 * Whether a step takes a claim ITSELF rather than by its booking's release: a
 * custody step off its own staging stage takes its own booking's claims, and a
 * restage its row's. Every other claim a step takes is released first.
 */
function consumesClaim(req: CustodyChainStepRequest, c: HoldingsClaim): boolean {
  if (req.kind === "movement") return restagedRow(req, c);
  return CUSTODY_TRANSITIONS[req.transition].from === CUSTODY_LADDERS[req.ladder].staging &&
    c.ladder === req.ladder && c.uid_booking === req.uid_booking;
}

/** Whether a claim is the restaged row's own. */
const restagedRow = (req: MovementStepRequest, c: HoldingsClaim): boolean =>
  req.restage != null && isRowClaim(c, req.restage.ladder, req.restage.uid_booking, req.restage.path_source_item);

/** Whether units at `stage` on `ladder` are out of service (a flag's reason, or a loss). */
const outOfService = (ladder: BookingLadderType, stage: CustodyStage): boolean =>
  CUSTODY_LADDERS[ladder].stages[stage].reason !== null;

/** A location's role: the caller's placement first (read fresh), then the ledger's copy, else storage. */
function roleAt(h: Holdings, uid: string): "staging" | "storage" {
  const p = h.placements[uid];
  if (p) return locationRole(p);
  const loc = ledgerLocations(h.ledger).find((l) => l.uid_location === uid);
  return loc ? locationRole(loc) : "storage";
}

/**
 * Locations in draw order: the given firsts, then store by store — the default
 * store, then the others by name — and within a store {@link compareShelves}
 * ranked on each location's FREE units, the base a draw takes from
 * (`allocateBookingToStores` over `freeBreakdown`, as today's pickers rank).
 */
function drawOrder(h: Holdings, first: readonly string[]): string[] {
  const stores = [...h.ledger.store_breakdown].sort((a, b) =>
    Number(b.default) - Number(a.default) || a.name.localeCompare(b.name)
  );
  const ordered = stores.flatMap((s) =>
    s.locations.map((l) => ({ ...l, quantity: freeAt(h, l.uid_location) })).sort(compareShelves).map((l) => l.uid_location)
  );
  return [...new Set([...first, ...ordered])];
}

/** The store a location stands in, or `null` for one the ledger does not list. */
function storeOf(h: Holdings, uidLocation: string): string | null {
  return h.ledger.store_breakdown.find((s) => s.locations.some((l) => l.uid_location === uidLocation))?.uid_store ??
    h.placements[uidLocation]?.uid_store ?? null;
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
  const atLocation = (s: CustodyStage) => placeKindsForCustodyKey(ladder, s).includes("locations");
  return CUSTODY_TRANSITION_IDS.some((id) => {
    const t = CUSTODY_TRANSITIONS[id];
    const slot = t[ladder];
    return t.to === stage && isLadderTransition(slot) && slot.direction === "forward" && atLocation(t.to) && !atLocation(t.from);
  });
}

/**
 * **Which end a step's operator allocations name** (owner 2026-12-18, ruling
 * 2), derived from the step's places as {@link landingFor} reads them:
 *
 * - `"landing"`: units arrive on a location from off one (a receive, a return,
 *   an increase), or a custody step is its ladder's release step (a put-away,
 *   an un-prep), whose landing the chain would otherwise choose;
 * - `"sources"`: any other step that takes units off a location (a prep, a
 *   check-out, a send-back, a mark, a decrease, a transfer);
 * - `null`: the step places nothing (a lineless step), so it takes none.
 */
export function allocationsEnd(req: CustodyChainStepRequest): "sources" | "landing" | null {
  if (req.kind === "movement") {
    const ends = movementEnds(req);
    if (ends === null) return null;
    if (ends.from !== "locations") return ends.to === "locations" ? "landing" : null;
    return "sources";
  }
  const places = placesOf(req);
  if (places === null) return null;
  if (places.from !== "locations") return places.to === "locations" ? "landing" : null;
  return places.to === "locations" && req.transition === releaseTransitionFor(req.ladder) ? "landing" : "sources";
}

/** The request's allocations checked against its end, or `null` when it names none. */
function namedAllocations(req: CustodyChainStepRequest): { end: "sources" | "landing"; list: readonly MovementAllocationInputType[] } | null {
  const list = req.allocations;
  if (list === undefined || list.length === 0) return null;
  const end = allocationsEnd(req);
  if (end === null) throw new CustodyChainError(`${stepName(req)} places no units, so it takes no allocations`);
  const seen = new Set<string>();
  for (const a of list) {
    if (seen.has(a.uid_location)) throw new CustodyChainError(`${stepName(req)} names location ${a.uid_location} twice`);
    seen.add(a.uid_location);
  }
  if (sumOf(list) !== req.quantity) {
    throw new CustodyChainError(`${stepName(req)} allocates ${sumOf(list)} unit(s) for a step of ${req.quantity}`);
  }
  // A prep's `uid_location` is its destination, the other end from its sources.
  const sameEnd = req.kind === "movement" ? req.uid_location != null : end === "landing" && req.uid_location != null;
  if (sameEnd) throw new CustodyChainError(`${stepName(req)} names its locations twice: by uid_location and by allocations`);
  return { end, list };
}

/** The location the roster has a unit standing on, or `null` for one on no location. */
function rosterSite(h: Holdings, n: number): string | null {
  const e = h.roster?.[String(n)];
  return e !== undefined && "uid_location" in e ? e.uid_location : null;
}

/**
 * The sources of a step whose allocations name them: each location's ordinary
 * tiers alone, exactly its quantity, or a refusal naming the location.
 */
function namedSources(h: Holdings, req: CustodyChainStepRequest, list: readonly MovementAllocationInputType[], exact: boolean): Source[] {
  return list.flatMap((a) => {
    const units = a.units ?? req.units?.filter((n) => rosterSite(h, n) === a.uid_location);
    if (req.units?.length && units?.length !== a.quantity) {
      throw new CustodyChainError(`${stepName(req)}: ${units?.length ?? 0} of its named unit(s) stand at ${a.uid_location}, which is allocated ${a.quantity}`);
    }
    const narrowed = { allocations: undefined, quantity: a.quantity, units: units?.length ? units : undefined };
    // A movement's source is its allocation (a transfer takes only what stands there).
    const one: CustodyChainStepRequest = req.kind === "movement"
      ? { ...req, ...narrowed, uid_location: a.uid_location }
      : { ...req, ...narrowed };
    const here = (sourcesFor(h, one) ?? []).filter((s) => s.uid_location === a.uid_location);
    if (!exact) return here;
    const { taken, shortage } = take(here, a.quantity);
    if (shortage > 0) {
      const available = a.quantity - shortage;
      throw new CustodyChainError(
        `${stepName(req)}: ${a.quantity} unit(s) allocated at ${a.uid_location}, ${available} there to take`,
        { uid_location: a.uid_location, requested: a.quantity, available },
      );
    }
    return taken;
  });
}

/** Legs landed on the operator's allocations, in order; one naming units lands exactly those. */
function landOn(pieces: readonly Leg[], list: readonly MovementAllocationInputType[]): Leg[] {
  if (list.every((a) => a.units !== undefined)) {
    return pieces.flatMap((p) =>
      list.flatMap((a) => {
        const units = p.units.filter((n) => a.units!.includes(n));
        return units.length > 0 ? [{ from: p.from, to: a.uid_location, quantity: units.length, units }] : [];
      })
    );
  }
  return spread(pieces, list.map((a) => ({ uid: a.uid_location, quantity: a.quantity })), () => null);
}

/**
 * The places a step takes units from, in tier order, before any is consumed;
 * `null` when the step takes nothing off a location. Tiers never overlap: a
 * location's free units are handed out once across every tier.
 *
 * - **Off its own staging stage**: the row's own claims (shelf before
 *   staging), then the booking's other rows' — never another booking's.
 * - **Off an out-of-service stage at a location**: the named record's flagged
 *   units, and nothing else.
 * - **Anything else** (a prep, a step off the customer's return, a send-back,
 *   a decrease): an undo's journal sites, the named location, the arrival
 *   location for a stage an arrival lands on, the booking's PLAN entries
 *   (each capped at its quantity), free units by {@link drawOrder}, then other
 *   bookings' claims ({@link othersInOrder}).
 */
function tierSources(h: Holdings, req: CustodyChainStepRequest): Source[] | null {
  const left = new Map<string, number>();
  const free = (uid: string, cap = Infinity, plan: HoldingsPlanEntry | null = null): Source[] => {
    const have = left.get(uid) ?? freeAt(h, uid);
    const q = Math.min(have, cap);
    if (q <= 0) return [];
    left.set(uid, have - q);
    return [{ uid_location: uid, quantity: q, claim: null, plan, flag: null, units: [] }];
  };
  const claimSources = (cs: readonly HoldingsClaim[]): Source[] =>
    cs.map((c) => ({ uid_location: c.uid_location, quantity: c.quantity, claim: c, plan: null, flag: null, units: [] }));

  if (req.kind === "movement") {
    const ends = movementEnds(req);
    if (ends === null || ends.from !== "locations") return null;
    const moves = movesBetween(req, ends);
    if (req.restage && !moves) throw new CustodyChainError(`a restage moves units between two locations, and "${req.code}" does not`);
    const source = moves ? sourceOf(req) : null;
    // A transfer takes only what stands at its source.
    const atSource = (uid: string) => source === null || uid === source;
    const flagRecord = leavesFlagged(req, ends) ? recordOf(req) : null;
    if ((req.units?.length ?? 0) > 0) {
      const sources = unitSources(h, req.units ?? [], req.quantity, flagRecord);
      for (const s of sources) {
        if (!atSource(s.uid_location)) throw new CustodyChainError(`units ${s.units.join(", ")} stand at ${s.uid_location}, not at the transfer's source ${source}`);
        if (req.restage && (s.claim === null || !restagedRow(req, s.claim))) {
          throw new CustodyChainError(`units ${s.units.join(", ")} are not staged for the restaged row`);
        }
      }
      return sources;
    }
    if (req.restage) return claimSources(h.claims.filter((c) => restagedRow(req, c) && atSource(c.uid_location)));
    if (flagRecord !== null) return recordSources(h, flagRecord, req.uid_location ?? null, atSource);
    const order = source !== null ? [source] : drawOrder(h, req.uid_location ? [req.uid_location] : []);
    return [...order.flatMap((uid) => free(uid)), ...claimSources(othersInOrder(h, (c) => !atSource(c.uid_location)))];
  }

  const places = placesOf(req);
  if (places === null || places.from !== "locations") return null;
  if ((req.units?.length ?? 0) > 0) {
    const leaving = outOfService(req.ladder, CUSTODY_TRANSITIONS[req.transition].from);
    return unitSources(h, req.units ?? [], req.quantity, leaving ? recordOf(req) : null);
  }
  const { from } = CUSTODY_TRANSITIONS[req.transition];
  const mine = (c: HoldingsClaim) => c.ladder === req.ladder && c.uid_booking === req.uid_booking;
  const myRow = (c: HoldingsClaim) => isRowClaim(c, req.ladder, req.uid_booking, req.path_source_item);

  if (from === CUSTODY_LADDERS[req.ladder].staging) {
    const own = h.claims.filter(myRow).sort((a, b) =>
      Number(roleAt(h, a.uid_location) === "staging") - Number(roleAt(h, b.uid_location) === "staging")
    );
    const otherRows = h.claims.filter((c) => mine(c) && !myRow(c))
      .sort((a, b) => rowKey(a.path_source_item).localeCompare(rowKey(b.path_source_item)));
    // Never another booking's: the row leaves its staging stage, so it can move
    // only units its own booking holds there. Ruling 6 reaches a check-out
    // through its prep, which takes another order's units by that order's
    // un-prep; a check-out taking them itself would leave `staged` with units
    // it never had (the 2026-12-17 sweep: the ledger's staged count went negative).
    return [...claimSources(own), ...claimSources(otherRows)];
  }

  if (outOfService(req.ladder, from)) return recordSources(h, recordOf(req), req.uid_location ?? null);

  const firsts: Source[] = [];
  if (slotOf(req).direction === "undo") {
    for (const site of journalSites(req, "to")) firsts.push(...free(site.uid, site.quantity));
  }
  if (req.uid_location) firsts.push(...free(req.uid_location));
  if (landsByArrival(req.ladder, from)) {
    const arrival = h.arrival[req.uid_store];
    if (arrival) firsts.push(...free(arrival));
  }
  const plans = h.plans.filter((p) => p.uid_booking === req.uid_booking).flatMap((p) => free(p.uid_location, p.quantity, p));
  const rest = drawOrder(h, []).flatMap((uid) => free(uid));
  // Claims last, the booking's own included (its own un-prep, the request's
  // booking first by `booking_order`): only a step off the staging stage
  // consumes its own claims directly. Never this row's own claims for a step
  // INTO the staging stage (a prep, a put-away undo): releasing them would put
  // them back where the step takes them to, so the plan would move units in a
  // circle and report them as staged (found wiring `custodyOffers`' max,
  // 2026-12-17: a prep offered its row's own prepped units).
  const intoStaging = CUSTODY_TRANSITIONS[req.transition].to === CUSTODY_LADDERS[req.ladder].staging;
  return [...firsts, ...plans, ...rest, ...claimSources(othersInOrder(h, (c) => intoStaging && myRow(c)))];
}

/**
 * {@link tierSources}, or, when the operator's allocations name the sources,
 * those locations' tiers alone: exactly each quantity when `exact` (a plan),
 * everything they could supply otherwise (a capacity).
 */
function sourcesFor(h: Holdings, req: CustodyChainStepRequest, exact = false): Source[] | null {
  const named = namedAllocations(req);
  if (named?.end === "sources") return namedSources(h, req, named.list, exact);
  return tierSources(h, { ...req, allocations: undefined });
}

/** The ladder whose staged units the roster names (`prepped`). */
function rosterLadder(): BookingLadderType {
  const named = BOOKING_LADDERS.filter((l) => CUSTODY_LADDERS[l].roster_names_bookings);
  if (named.length !== 1) throw new Error(`${named.length} ladders name their bookings on the roster, expected one`);
  return named[0];
}

/**
 * Roster mode: the named units, each where the roster has it, grouped by
 * location and by whose they are. A prepped unit is its row's claim (the
 * roster names the row); a shelf unit a booking lists in `units.staged` is
 * that booking's claim there; a flagged unit is its record's, takeable only
 * by a step leaving that record's stage; any other shelf unit is free.
 *
 * `record` is the out-of-service record whose flagged units the step takes, or
 * `null` for a step taking units that are in service.
 *
 * @throws CustodyChainError for a unit on no shelf, a flag the step does not
 *   leave, or a roster the claims or flagged sites do not back.
 */
function unitSources(h: Holdings, units: readonly number[], quantity: number, record: string | null): Source[] {
  if (h.roster === null) throw new CustodyChainError("named units need the product's roster");
  if (units.length !== quantity) throw new CustodyChainError(`${units.length} unit(s) named for a step of ${quantity}`);
  const leaving = record !== null;
  const out: Source[] = [];
  const add = (uid: string, n: number, claim: HoldingsClaim | null, flag: HoldingsFlag | null) => {
    const found = out.find((s) => s.uid_location === uid && s.claim === claim && s.flag === flag);
    if (found) {
      found.quantity += 1;
      found.units.push(n);
    } else out.push({ uid_location: uid, quantity: 1, claim, plan: null, flag, units: [n] });
  };
  const claimAt = (ladder: BookingLadderType, uidBooking: string, uid: string, path: readonly string[] | null, n: number) => {
    const c = h.claims.find((c) =>
      c.ladder === ladder && c.uid_booking === uidBooking && c.uid_location === uid &&
      (path === null || rowKey(c.path_source_item) === rowKey(path))
    );
    if (c === undefined) throw new CustodyChainError(`unit ${n}: the roster has it staged for ${uidBooking} at ${uid}, which no claim backs`);
    return c;
  };
  for (const n of units) {
    // A switch on the ROSTER state (a unit vocabulary, not a custody stage).
    const e = h.roster[String(n)];
    switch (e?.state) {
      case "prepped":
        if (leaving) throw new CustodyChainError(`unit ${n} is prepped, not out of service`);
        add(e.uid_location, n, claimAt(rosterLadder(), e.uid_booking, e.uid_location, e.path_source_item, n), null);
        break;
      case "shelf": {
        if (e.flag !== null) {
          if (!leaving || e.uid_out_of_service !== record) {
            throw new CustodyChainError(`unit ${n} is flagged ${e.flag} by ${e.uid_out_of_service}`);
          }
          const flag = h.flagged.find((f) => f.uid_record === e.uid_out_of_service && f.uid_location === e.uid_location);
          if (flag === undefined) throw new CustodyChainError(`unit ${n}: its record flags nothing at ${e.uid_location}`);
          add(e.uid_location, n, null, flag);
          break;
        }
        if (leaving) throw new CustodyChainError(`unit ${n} is not out of service`);
        const holder = h.staged_units.find((s) => s.units.includes(n));
        add(e.uid_location, n, holder ? claimAt(holder.ladder, holder.uid_booking, e.uid_location, null, n) : null, null);
        break;
      }
      default:
        throw new CustodyChainError(`unit ${n} is not on a shelf (${e === undefined ? "not on the roster" : e.state})`);
    }
  }
  for (const s of out) {
    const cap = s.claim !== null ? s.claim.quantity : s.flag !== null ? s.flag.quantity : freeAt(h, s.uid_location);
    if (s.quantity > cap) throw new CustodyChainError(`units ${s.units.join(", ")} at ${s.uid_location}: the holdings back only ${cap}`);
  }
  return out;
}

/**
 * Units IN SERVICE on the product's locations: free units plus every staged
 * claim, both ladders, the base any decrease off the shelves draws from (it
 * takes free units, then releases claims). `null` for an uncounted product:
 * UNBOUNDED, as an uncounted product's `quantity_available` is (`utils/stock.ts`). A `shelf_bound` step whose own
 * movement carries no lines (a mark on a hire, ruling 322) is bounded by it:
 * {@link stepCapacity} has no locations to read for it.
 */
export function inServiceUnits(h: Holdings): number | null {
  if (isUncounted(h.ledger)) return null;
  return ledgerLocations(h.ledger).reduce((n, l) => n + freeAt(h, l.uid_location), 0) + sumOf(h.claims);
}

/**
 * **How many units a step could take** from the holdings — the clamp's
 * number and an offer's `max` (decision A7), so the menu, the clamp and the
 * plan cannot disagree. `null` when the step takes nothing off a location
 * (an arrival, a mark off a booking, a lineless step), and on an uncounted
 * product, which has no count: holdings do not bound it.
 */
export function stepCapacity(h: Holdings, req: CustodyChainStepRequest): number | null {
  if (isUncounted(h.ledger)) return null;
  const sources = sourcesFor(h, req);
  return sources === null ? null : sumOf(sources);
}

/**
 * An undo's journal sites at one end of its lines, summed per location, the
 * location in the newest movement first (the journal is newest first). A line
 * that moved nothing (`L → L`) is no site. `"from"` is where the units go back
 * to; `"to"` is where they stand now.
 */
function journalSites(req: CustodyStepRequest, end: "from" | "to"): Array<{ uid: string; quantity: number }> {
  const net = new Map<string, number>();
  for (const m of req.journal ?? []) {
    for (const l of m.lines) {
      const place = l.location[end];
      if (place?.collection !== "locations") continue;
      if (l.location.from?.collection === "locations" && l.location.from.uid === l.location.to?.uid) continue;
      net.set(place.uid, (net.get(place.uid) ?? 0) + l.quantity);
    }
  }
  return [...net].map(([uid, quantity]) => ({ uid, quantity }));
}

/**
 * Where a custody step's units land, one leg per piece taken (or one bare
 * piece for a step that takes nothing off a location):
 *
 * - **leaving an out-of-service stage between locations** (a flag cleared or
 *   reclassified, either direction): in place;
 * - **an undo**: back to the journal lines' sources, then {@link placeShelf};
 *   an own un-prep leaves a claim already on a storage shelf where it stands;
 * - **an arrival** (from off-location): the named location, else the store's
 *   default staging location;
 * - **a prep** (into the staging stage off the plan): in place, the named
 *   location, or the store's default staging location;
 * - **the forward release step** (a put-away): a claim on a storage shelf
 *   stays (S2), a staged one goes to {@link placeShelf};
 * - **anything else between locations** (a flag, a receive flag): in place.
 */
function landingFor(
  h: Holdings,
  req: CustodyStepRequest,
  places: { from: PlaceKindType; to: PlaceKindType },
  taken: readonly Source[],
): Leg[] {
  const { from: fromStage, to: toStage } = CUSTODY_TRANSITIONS[req.transition];
  const ladder = CUSTODY_LADDERS[req.ladder];
  const store = req.uid_store;
  const pieces: Leg[] = places.from === "locations"
    ? piecesOf(taken)
    : [{ from: null, to: null, quantity: req.quantity, units: [...(req.units ?? [])] }];
  /** {@link placeShelf} in the store a piece stands in: units are put away where they are. */
  const shelf = (p: Leg) => placeShelf(h.ledger.store_breakdown, (p.from !== null ? storeOf(h, p.from) : null) ?? store);
  const named = namedAllocations(req);
  if (named?.end === "landing") return landOn(pieces, named.list);

  if (places.from === "locations" && outOfService(req.ladder, fromStage)) return inPlace(pieces);

  if (slotOf(req).direction === "undo") {
    const stays = (p: Leg) => fromStage === ladder.staging && p.from !== null && roleAt(h, p.from) !== "staging";
    // Units going back to the PLAN are free again, so they return to a storage
    // location, never to staging.
    const toPlan = !stageIsHistory(toStage);
    const sites = journalSites(req, "from").filter((s) => !toPlan || roleAt(h, s.uid) !== "staging");
    return [...inPlace(pieces.filter(stays)), ...spread(pieces.filter((p) => !stays(p)), sites, shelf)];
  }

  if (places.from !== "locations") return [{ ...pieces[0], to: arrivalLanding(h, req, false) }];

  if (toStage === ladder.staging && !stageIsHistory(fromStage)) {
    const arrival = h.arrival[store] ?? null;
    const arrivalIsStaging = arrival !== null && roleAt(h, arrival) === "staging";
    const dest = req.in_place ? null : req.uid_location ?? (arrivalIsStaging ? arrival : null);
    return pieces.map((p) => ({ ...p, to: dest ?? p.from }));
  }

  if (req.transition === releaseTransitionFor(req.ladder)) {
    return pieces.map((p) => {
      if (roleAt(h, p.from!) !== "staging") return { ...p, to: p.from };
      const target = shelf(p);
      if (target === null) throw new CustodyChainError(`no storage shelf in the store of ${p.from} to put ${p.quantity} unit(s) on`);
      return { ...p, to: target };
    });
  }

  return inPlace(pieces);
}

/** Pair pieces with destination sites, filling each site in order, then the piece's fallback. */
function spread(
  pieces: readonly Leg[],
  sites: ReadonlyArray<{ uid: string; quantity: number }>,
  fallback: (p: Leg) => string | null,
): Leg[] {
  const queue = sites.map((s) => ({ ...s }));
  const out: Leg[] = [];
  for (const p of pieces) {
    let left = p.quantity;
    while (left > 0) {
      const site = queue.find((s) => s.quantity > 0);
      if (site === undefined) {
        const to = fallback(p);
        if (to === null) throw new CustodyChainError(`no location to return ${left} unit(s) to`);
        out.push({ from: p.from, to, quantity: left, units: p.units.slice(p.quantity - left) });
        break;
      }
      const q = Math.min(left, site.quantity);
      const done = p.quantity - left;
      site.quantity -= q;
      left -= q;
      out.push({ from: p.from, to: site.uid, quantity: q, units: p.units.slice(done, done + q) });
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
    if (q > 0) taken.push({ ...s, quantity: q, units: s.units.slice(0, q) });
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
    if (found) {
      found.quantity += l.quantity;
      if (l.units?.length) found.units = [...(found.units ?? []), ...l.units].sort((a, b) => a - b);
    } else {
      out.push({
        quantity: l.quantity,
        location: { from: l.location.from, to: l.location.to },
        ...(l.units?.length ? { units: [...l.units].sort((a, b) => a - b) } : {}),
      });
    }
  }
  return out;
}

/** An endpoint for a place kind that is not a location. */
function endpoint(kind: PlaceKindType, req: CustodyChainStepRequest): DocSourceType | null {
  if (kind === "bookings" && req.kind === "custody") return { collection: "bookings", uid: req.uid_booking };
  if (kind === "out-of-service") return { collection: "out-of-service", uid: req.kind === "custody" ? recordOf(req) : recordOf(req) };
  if (kind === "outside") return null;
  throw new CustodyChainError(`a "${kind}" endpoint cannot stand for a ${req.kind === "custody" ? req.transition : req.code} step's end`);
}

/**
 * Where a movement step's units land, one leg per piece taken (or one bare
 * piece for a step that takes nothing off a location). See
 * {@link MovementStepRequest} for the rules.
 */
function movementLegs(
  h: Holdings,
  req: MovementStepRequest,
  ends: { from: PlaceKindType; to: PlaceKindType },
  taken: readonly Source[],
): Leg[] {
  if (ends.from === "locations") {
    const pieces = piecesOf(taken);
    if (ends.to !== "locations") return pieces;
    if (!movesBetween(req, ends)) return inPlace(pieces);
    const dest = req.uid_location_to;
    if (!dest) throw new CustodyChainError(`a "${req.code}" movement between locations names its destination`);
    return pieces.map((p) => ({ ...p, to: dest }));
  }
  const piece: Leg = { from: null, to: null, quantity: req.quantity, units: [...(req.units ?? [])] };
  if (ends.to !== "locations") return [piece];
  const named = namedAllocations(req);
  if (named?.end === "landing") return landOn([piece], named.list);
  // Units coming back to CFS (from a record or a booking) are an arrival;
  // units from outside CFS with no journal land only where the operator says.
  return [{ ...piece, to: arrivalLanding(h, req, ends.from === "outside") }];
}

/**
 * The plan entries after a step: units leaving the plan for custody (from a
 * plan stage to a history one) come off the booking's plan entries, first the
 * entries they were drawn through, then the rest in order. A plan entry is a
 * pointer the api re-derives from `quantity − staged`; this keeps a second
 * step in the same request from drawing the same pointer twice.
 */
function plansAfter(h: Holdings, req: CustodyStepRequest, taken: readonly Source[], moved: number): HoldingsPlanEntry[] {
  const plans = h.plans.map((p) => ({ ...p }));
  const { from, to } = CUSTODY_TRANSITIONS[req.transition];
  if (stageIsHistory(from) || !stageIsHistory(to)) return plans;
  let left = moved;
  for (const s of taken) {
    if (s.plan === null) continue;
    const i = h.plans.indexOf(s.plan);
    const q = Math.min(left, s.quantity, plans[i].quantity);
    plans[i].quantity -= q;
    left -= q;
  }
  for (const p of plans) {
    if (left <= 0) break;
    if (p.uid_booking !== req.uid_booking) continue;
    const q = Math.min(left, p.quantity);
    p.quantity -= q;
    left -= q;
  }
  return plans.filter((p) => p.quantity > 0);
}

/**
 * **Plan one step** over `holdings` (decisions A2–A4). Pure and synchronous:
 * no Firestore, no clock, no platform. Returns the releases the step caused,
 * then its own movement, the units nothing could supply, and the NEW holdings.
 *
 * - Taking another booking's claim emits that booking's release
 *   ({@link releaseTransitionFor}) in place, `L → L`, before the step's own
 *   movement.
 * - A step that takes nothing off a location (an arrival, a loss off the
 *   customer, a lineless step) takes nothing from the holdings.
 * - On an UNCOUNTED product the step is lineless or refused (`planUncounted`).
 *
 * @throws CustodyChainError on a step the ladder does not have, a line type
 *   that may not take it, named units the holdings do not back, a missing
 *   record, nowhere to land, or a step an uncounted product cannot take.
 */
export function planStep(holdings: Holdings, req: CustodyChainStepRequest): CustodyStepPlan {
  if (isUncounted(holdings.ledger)) return planUncounted(holdings, req);
  const sources = sourcesFor(holdings, req, true);
  const { taken, shortage } = sources === null ? { taken: [], shortage: 0 } : take(sources, req.quantity);
  const steps: CustodyChainStep[] = [];

  // A step off its own staging stage consumes its own claims, as a restage
  // consumes its row's; any other step takes a claim, its own booking's too,
  // by that booking's release step.
  for (const s of taken) {
    if (s.claim === null) continue;
    const c = s.claim;
    if (consumesClaim(req, c)) continue;
    const id = releaseTransitionFor(c.ladder);
    const { from, to } = CUSTODY_TRANSITIONS[id];
    steps.push({
      code: releaseMovement(c.ladder),
      ladder: c.ladder,
      uid_booking: c.uid_booking,
      path_source_item: [...c.path_source_item],
      uid_record: null,
      quantity: s.quantity,
      lines: [{
        quantity: s.quantity,
        location: { from: at(s.uid_location), to: at(s.uid_location) },
        ...(s.units.length > 0 ? { units: [...s.units].sort((a, b) => a - b) } : {}),
      }],
      units: [...s.units].sort((a, b) => a - b),
      custody: { from, to },
      service: slotService(c.ladder, id),
      release: true,
    });
  }

  if (req.kind === "movement") {
    const ends = movementEnds(req);
    const legs = ends === null ? [] : movementLegs(holdings, req, ends, taken);
    const lines = linesOf(legs, ends, req);
    const units = ends?.from === "locations" ? taken.flatMap((s) => s.units) : [...(req.units ?? [])];
    steps.push({
      code: req.code,
      ladder: req.restage?.ladder ?? null,
      uid_booking: req.restage?.uid_booking ?? null,
      path_source_item: req.restage ? [...req.restage.path_source_item] : null,
      uid_record: req.uid_record ?? null,
      quantity: ends === null ? req.quantity : sumOf(lines),
      lines,
      units: units.sort((a, b) => a - b),
      custody: null,
      service: req.service ?? null,
      release: false,
    });
    return { steps, shortage, holdings: applySteps(holdings, steps, holdings.plans) };
  }

  const places = placesOf(req);
  const { from, to } = CUSTODY_TRANSITIONS[req.transition];
  let legs: Leg[] = [];
  if (places !== null) {
    legs = places.to === "locations"
      ? landingFor(holdings, req, places, taken)
      : places.from === "locations"
      ? piecesOf(taken)
      : [{ from: null, to: null, quantity: req.quantity, units: [...(req.units ?? [])] }];
  }
  const lines = linesOf(legs, places, req);
  const moved = places === null ? req.quantity : sumOf(lines);
  steps.push({
    code: codeOf(req),
    ladder: req.ladder,
    uid_booking: req.uid_booking,
    path_source_item: [...req.path_source_item],
    uid_record: req.uid_record ?? null,
    quantity: moved,
    lines,
    units: [...(req.units ?? [])].sort((a, b) => a - b),
    custody: { from, to },
    service: slotService(req.ladder, req.transition),
    release: false,
  });
  return { steps, shortage, holdings: applySteps(holdings, steps, plansAfter(holdings, req, taken, moved)) };
}

/**
 * **A step on an UNCOUNTED product** (uncounted mode): it has no shelves, so
 * the step's own movement carries NO lines and releases nothing, or it is
 * refused. Derived from `MOVEMENT_CONTRACTS[type]` and the step's service
 * axis, never from a list of codes:
 *
 * - its contract says `uncounted: "refused"` (a receipt, an adjustment, a
 *   transfer, a reclass, a send-away): refused;
 * - it names `allocations`: refused, as a named location short of its
 *   quantity always is (owner ruling 3) — the product has no location;
 * - it names `units`: refused, as on a counted product without a roster — an
 *   uncounted product is never serialized;
 * - a MOVEMENT taking IN-SERVICE units off a location (`from` at a location
 *   with no `service.from`: a flag or write-off off the shelf): refused. Its
 *   contract's `lineless` is the RECORD-side form — a relabel, or a
 *   resolution of units already out of service, which leave no shelf. A
 *   custody step's units are its booking's, so the contract decides it alone;
 * - anything else: lineless. An undo is lineless too, the inverse of a
 *   lineless forward step (A3).
 *
 * `uid_location` names a target, not a supply, and is ignored here.
 *
 * @throws CustodyChainError on a refusal.
 */
function planUncounted(h: Holdings, req: CustodyChainStepRequest): CustodyStepPlan {
  const code = req.kind === "custody" ? codeOf(req) : req.code;
  const refuse = (why: string): never => {
    throw new CustodyChainError(`${h.ledger.uid_product} is not counted, so ${why}`);
  };
  if (MOVEMENT_CONTRACTS[MOVEMENT_KINDS[code].type].uncounted === "refused") refuse(`${stepName(req)} has no shelf to use`);
  if ((req.allocations?.length ?? 0) > 0) refuse(`${stepName(req)} has no location for its allocations to name`);
  if ((req.units?.length ?? 0) > 0) refuse(`${stepName(req)} names units, and only a serialized product has them`);
  if (req.kind === "movement" && movementEnds(req)?.from === "locations" && (req.service?.from ?? null) === null) {
    refuse(`${stepName(req)} has no shelf to take units from`);
  }
  const units: number[] = [];
  const step: CustodyChainStep = req.kind === "custody"
    ? {
      code,
      ladder: req.ladder,
      uid_booking: req.uid_booking,
      path_source_item: [...req.path_source_item],
      uid_record: req.uid_record ?? null,
      quantity: req.quantity,
      lines: [],
      units,
      custody: { from: CUSTODY_TRANSITIONS[req.transition].from, to: CUSTODY_TRANSITIONS[req.transition].to },
      service: slotService(req.ladder, req.transition),
      release: false,
    }
    : {
      code,
      ladder: req.restage?.ladder ?? null,
      uid_booking: req.restage?.uid_booking ?? null,
      path_source_item: req.restage ? [...req.restage.path_source_item] : null,
      uid_record: req.uid_record ?? null,
      quantity: req.quantity,
      lines: [],
      units,
      custody: null,
      service: req.service ?? null,
      release: false,
    };
  return { steps: [step], shortage: 0, holdings: { ...h } };
}

/** A plan's legs as movement lines, a non-location end by its place kind, lines with the same two ends merged. */
function linesOf(
  legs: readonly Leg[],
  places: { from: PlaceKindType; to: PlaceKindType } | null,
  req: CustodyChainStepRequest,
): MovementLineType[] {
  return mergeLines(legs.map((l) => ({
    quantity: l.quantity,
    location: {
      from: l.from !== null ? at(l.from) : endpoint(places!.from, req),
      to: l.to !== null ? at(l.to) : endpoint(places!.to, req),
    },
    ...(l.units.length > 0 ? { units: l.units } : {}),
  })));
}

/** The service axis a custody step's movement carries, from its slot. */
function slotService(ladder: BookingLadderType, id: CustodyTransitionId): { from: OOSReasonType | null; to: OOSReasonType | null } | null {
  const slot = CUSTODY_TRANSITIONS[id][ladder];
  if (!isLadderTransition(slot) || slot.service === null) return null;
  const axis = (s: "none" | OOSReasonType) => (s === "none" ? null : s);
  return { from: axis(slot.service.from), to: axis(slot.service.to) };
}

/**
 * Fold planned steps into holdings: counts through `applyMovementToLedger`,
 * claims through the claims fold, a record's flagged sites by the same
 * endpoint rule the ledger fold reads (`endpointServiceReason`). A new object;
 * nothing the caller holds is touched.
 */
function applySteps(h: Holdings, steps: readonly CustodyChainStep[], plans: HoldingsPlanEntry[]): Holdings {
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
  let roster = h.roster;
  const stagedUnits = h.staged_units.map((s) => ({ ...s, units: [...s.units] }));
  const flagged = h.flagged.map((f) => ({ ...f }));
  const states = new Map(BOOKING_LADDERS.map((l) => [l, startStagedClaims(h.claims.filter((c) => c.ladder === l))]));
  steps.forEach((step, i) => {
    if (step.lines.length === 0) return;
    const type: MovementTypeType = MOVEMENT_KINDS[step.code].type;
    const uid = `plan|${i}|${step.code}`;
    const service = step.service;
    const folded = applyMovementToLedger(ledger, {
      uid,
      type,
      ownership: MOVEMENT_KINDS[step.code].ownership,
      quantity: step.quantity,
      lines: step.lines,
      cost: null,
      custody: step.custody,
      reverses: null,
      service,
      ladder: step.ladder,
      uid_booking: step.uid_booking,
    }, placements, ledger.updated_at);
    ledger = folded.ledger;
    if (roster !== null && step.units.length > 0) {
      roster = foldRosterUnits(roster, {
        uid,
        type,
        ladder: step.ladder,
        uid_booking: step.uid_booking,
        custody: step.custody,
        service,
        lines: step.lines,
        units: step.units.map((n) => ({ uid_unit: `unit-${n}`, number: n, serial_number: null })),
        sources: step.uid_record === null ? [] : [{ collection: "out-of-service", uid: step.uid_record }],
        path_source_item: step.path_source_item ?? undefined,
      });
      if (step.ladder !== null && step.uid_booking !== null && step.custody !== null && !CUSTODY_LADDERS[step.ladder].roster_names_bookings) {
        stageUnitSets(stagedUnits, step.ladder, step.uid_booking, step.custody, step.units);
      }
    }
    if (step.uid_record !== null) {
      const record = step.uid_record;
      const axis = { custody: step.custody, service };
      for (const l of step.lines) {
        for (const [end, sign] of [["from", -1], ["to", 1]] as const) {
          const place = l.location[end];
          if (place?.collection !== "locations" || endpointServiceReason(axis, end, "locations", null) === null) continue;
          const site = flagged.find((f) => f.uid_record === record && f.uid_location === place.uid);
          if (site) site.quantity += sign * l.quantity;
          else flagged.push({ uid_record: record, uid_location: place.uid, quantity: sign * l.quantity });
        }
      }
    }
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
  return {
    ...h,
    ledger,
    claims,
    plans,
    flagged: flagged.filter((f) => f.quantity > 0),
    roster,
    staged_units: stagedUnits.filter((s) => s.units.length > 0),
  };
}

/** A booking's staged units after a step: in when it lands in the ladder's staging stage, out when it leaves it. */
function stageUnitSets(
  sets: HoldingsStagedUnits[],
  ladder: BookingLadderType,
  uidBooking: string,
  custody: { from: CustodyStage; to: CustodyStage },
  units: readonly number[],
): void {
  const staging = CUSTODY_LADDERS[ladder].staging;
  let set = sets.find((s) => s.ladder === ladder && s.uid_booking === uidBooking);
  if (set === undefined) {
    set = { ladder, uid_booking: uidBooking, units: [] };
    sets.push(set);
  }
  if (custody.from === staging) set.units = set.units.filter((n) => !units.includes(n));
  if (custody.to === staging) set.units = [...set.units, ...units].sort((a, b) => a - b);
}
