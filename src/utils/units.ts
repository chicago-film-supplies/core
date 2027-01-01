/**
 * Serialized units, applied: the range text operators type, the canonical
 * set every wire carries, the picker's suggestion, and the ONE fold that turns
 * movements into a product's roster.
 *
 * ```ts
 * import { formatUnitRanges, parseUnitRanges, suggestUnits } from "@cfs/core/utils/units";
 * ```
 *
 * Everything here is pure and platform-free. The manager's picker and the
 * api's validation read the same parser; the api's ledger writer and the
 * `audit-unit-replay` script run the same {@link foldRosterUnits}.
 *
 * @module
 */
import {
  CUSTODY_LADDERS,
  CUSTODY_TRANSITION_IDS,
  CUSTODY_TRANSITIONS,
  foldSerial,
  type CustodyStage,
  type DocSourceType,
  isChainStage,
  isCustomerCustodyStep,
  isLadderTransitionId,
  MAX_UNITS_PER_ROSTER,
  OFF_CHAIN_STAGES,
  type Movement,
  OOS_FLAG_REASONS,
  type OOSFlagReasonType,
  type SerialChangeReasonType,
  transitionSlot,
  type SupplierSnapshotType,
  type UnitRosterEntryType,
  type UnitType,
} from "../schemas/mod.ts";

// ── Canonical sets ───────────────────────────────────────────────────

/**
 * The one client-side canonicalizer: ascending, each number once.
 *
 * The wire REFUSES a set in any other order (`UnitSet`), so a client that
 * accumulates picks in click order runs them through this before sending.
 */
export function normalizeUnitSet(numbers: Iterable<number>): number[] {
  return [...new Set(numbers)].sort((a, b) => a - b);
}

/** One inclusive run of consecutive unit numbers. */
export interface UnitRange {
  start: number;
  end: number;
}

/** The fewest inclusive runs covering `numbers`, ascending. */
export function toUnitRanges(numbers: Iterable<number>): UnitRange[] {
  const ranges: UnitRange[] = [];
  for (const n of normalizeUnitSet(numbers)) {
    const last = ranges[ranges.length - 1];
    if (last !== undefined && n === last.end + 1) last.end = n;
    else ranges.push({ start: n, end: n });
  }
  return ranges;
}

/** Options for {@link formatUnitRanges}. */
export interface FormatUnitRangesOptions {
  /** Between two runs. Default `", "`. */
  separator?: string;
  /** Inside a run. Default an en dash, `"–"`. */
  dash?: string;
}

/**
 * Unit numbers as the fewest runs a reader can scan: `"1001–1040, 1045"`.
 * The form printed on packing lists and invoices, which customers read
 * (owner, 2026-09-21). An empty set is `""`.
 */
export function formatUnitRanges(numbers: Iterable<number>, opts: FormatUnitRangesOptions = {}): string {
  const separator = opts.separator ?? ", ";
  const dash = opts.dash ?? "–";
  return toUnitRanges(numbers)
    .map((r) => r.start === r.end ? String(r.start) : `${r.start}${dash}${r.end}`)
    .join(separator);
}

// ── Serials ──────────────────────────────────────────────────────────

/**
 * The reasons whose entry starts a new PHYSICAL unit on a number, so {@link serialAt}
 * never reads a serial across one.
 */
export const DEVICE_BOUNDARY_REASONS: ReadonlySet<SerialChangeReasonType> = new Set<SerialChangeReasonType>([
  "replaced",
  "subrented",
]);

/**
 * The serial of the physical unit that held a number at `instant` — or, with
 * `instant` `null`, of the one that holds it now. `null` when no serial was
 * ever recorded for that unit.
 *
 * 🔴 **Not "the history entry open at `instant`".** A number changes PHYSICAL
 * unit only at a `replaced` or `subrented` entry ({@link DEVICE_BOUNDARY_REASONS});
 * `initial` and `corrected` entries restate the serial of the unit already
 * there. So this finds the span of history between the boundary entries either
 * side of `instant` and returns that span's LATEST serial. A `subrented` entry
 * is a boundary because a supplier's device is never the CFS-era unit before
 * it, even under the same number. The open-entry reading is wrong both ways that matter: the
 * walkie's serials were pasted (`initial`) on 2026-10-07, after most of its
 * losses, so no entry is open at the loss; and a `corrected` entry after the
 * loss fixes a typo in the same radio's serial.
 *
 * A closed span still answers — a write-off closes the open entry, and the
 * written-off radio's serial is what an invoice for it names.
 */
export function serialAt(
  unit: Pick<UnitType, "serial_history">,
  instant: string | null,
): string | null {
  const at = instant === null ? Infinity : Date.parse(instant);
  const history = [...unit.serial_history].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  let from = 0;
  let to = history.length;
  for (let i = 0; i < history.length; i++) {
    if (!DEVICE_BOUNDARY_REASONS.has(history[i].reason)) continue;
    if (Date.parse(history[i].start) <= at) from = i;
    else {
      to = i;
      break;
    }
  }
  return history.slice(from, to).at(-1)?.serial_number ?? null;
}

/** Whether two serials are one serial: their `foldSerial`s are equal. */
export function sameSerial(a: string, b: string): boolean {
  return foldSerial(a) === foldSerial(b);
}

/**
 * The active unit that carries `serial` now, or `null`. `units` are ONE product's:
 * a serial is unique within a product, not across them. Pass `exceptNumber` for
 * the unit being edited, which may respell its own serial.
 */
export function serialHolder<U extends Pick<UnitType, "number" | "status" | "serial_number">>(
  units: Iterable<U>,
  serial: string,
  exceptNumber: number | null = null,
): U | null {
  for (const unit of units) {
    if (unit.status !== "active" || unit.serial_number === null || unit.number === exceptNumber) continue;
    if (sameSerial(unit.serial_number, serial)) return unit;
  }
  return null;
}

// ── Ownership ────────────────────────────────────────────────────────

/** Whose a unit is: CFS's, or the supplier it was subrented from. */
export type UnitOwnership = "cfs" | "supplier";

/**
 * The supplier a unit is subrented from: its OPEN history entry's `supplier`,
 * or `null` for a CFS-owned unit and for a number with no open entry (vacant or
 * retired — an active number always has exactly one, `checkUnit` rule 3).
 *
 * The one predicate the api's refusing writers, the manager's pickers and the
 * unit audit all read (`api-cloudrun/.claude/plans/serialized-subrent.md` § 2).
 * Never decide ownership from the entry's `reason`: a `corrected` entry on a
 * vendor unit keeps its supplier.
 */
export function unitSupplier(unit: Pick<UnitType, "serial_history">): SupplierSnapshotType | null {
  return unit.serial_history.find((e) => e.end === null)?.supplier ?? null; // `??` covers no open entry, not an absent key
}

/** `"supplier"` when {@link unitSupplier} names one, else `"cfs"`. */
export function unitOwnership(unit: Pick<UnitType, "serial_history">): UnitOwnership {
  return unitSupplier(unit) === null ? "cfs" : "supplier";
}

// ── Parsing ──────────────────────────────────────────────────────────

/** Why one piece of range text was refused. */
export type UnitRangeErrorKind =
  /** Not a number or a `start–end` run. Leading zeros and `0` count. */
  | "syntax"
  /** A run whose end is below its start: `1040–1001`. */
  | "reversed"
  /** A number named twice, by two pieces or within one. */
  | "overlap"
  /** More units than `max`. */
  | "too_many";

/** One refused piece of range text. */
export interface UnitRangeError {
  kind: UnitRangeErrorKind;
  /** The piece as typed (for `too_many`, the whole text). */
  token: string;
}

/** Options for {@link parseUnitRanges}. */
export interface ParseUnitRangesOptions {
  /** The most units the text may name. Default `MAX_UNITS_PER_ROSTER`. */
  max?: number;
}

/** The outcome of {@link parseUnitRanges}. */
export type ParseUnitRangesResult =
  | { ok: true; numbers: number[] }
  | { ok: false; errors: UnitRangeError[] };

const NUMBER = "[1-9][0-9]*";
const PIECE = new RegExp(`^(${NUMBER})(?:\\s*(?:-|–|—)\\s*(${NUMBER}))?$`);

/**
 * Parse what an operator types — `"1001-1040, 1045 1050–1052"` — into a
 * canonical set.
 *
 * Pieces are separated by commas, semicolons or whitespace; a run is
 * `start-end` with a hyphen, en dash or em dash, spaces allowed around it. A
 * piece that is not a number or a run, a reversed run, a number named twice,
 * and more than `max` units are each REFUSED, never repaired: the picker shows
 * the error beside the text rather than guessing what was meant. Every error is
 * reported, not just the first.
 */
export function parseUnitRanges(text: string, opts: ParseUnitRangesOptions = {}): ParseUnitRangesResult {
  const max = opts.max ?? MAX_UNITS_PER_ROSTER;
  // Normalize the spaces a run may carry so the run survives the split.
  const pieces = text.replace(/\s*([-–—])\s*/g, "$1").split(/[\s,;]+/).filter((p) => p.length > 0);
  const errors: UnitRangeError[] = [];
  const seen = new Set<number>();
  let total = 0;
  for (const token of pieces) {
    const m = PIECE.exec(token);
    if (m === null) {
      errors.push({ kind: "syntax", token });
      continue;
    }
    const start = Number(m[1]);
    const end = m[2] === undefined ? start : Number(m[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      errors.push({ kind: "syntax", token });
      continue;
    }
    if (end < start) {
      errors.push({ kind: "reversed", token });
      continue;
    }
    total += end - start + 1;
    if (total > max) {
      // Stop materializing: a typo like `1001-9999999` must not allocate millions.
      errors.push({ kind: "too_many", token: text });
      break;
    }
    let overlapped = false;
    for (let n = start; n <= end; n++) {
      if (seen.has(n)) overlapped = true;
      seen.add(n);
    }
    if (overlapped) errors.push({ kind: "overlap", token });
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, numbers: normalizeUnitSet(seen) };
}

// ── Suggestion ───────────────────────────────────────────────────────

/**
 * The units a picker pre-fills when `count` are needed from `available`, or
 * `null` when there are not enough.
 *
 * Ranges are the operator's main gesture (owner, 2026-09-21), so the
 * suggestion is the FEWEST runs: a single run long enough wins, the lowest such
 * run first. Failing that, the `k` longest runs for the smallest `k` that
 * covers `count` (longer first, then lower start), filled in ascending order and
 * trimmed at the high end. Deterministic for a given input, so two clients
 * suggest the same units.
 *
 * `available` is whatever the caller may offer — unflagged shelf units for a
 * prep — and need not be sorted.
 */
export function suggestUnits(available: Iterable<number>, count: number): number[] | null {
  if (count < 0 || !Number.isInteger(count)) return null;
  if (count === 0) return [];
  const runs = toUnitRanges(available);
  const size = (r: UnitRange) => r.end - r.start + 1;
  const total = runs.reduce((sum, r) => sum + size(r), 0);
  if (total < count) return null;

  const single = runs.find((r) => size(r) >= count);
  if (single !== undefined) return Array.from({ length: count }, (_, i) => single.start + i);

  const byLength = [...runs].sort((a, b) => size(b) - size(a) || a.start - b.start);
  const chosen: UnitRange[] = [];
  let covered = 0;
  for (const r of byLength) {
    if (covered >= count) break;
    chosen.push(r);
    covered += size(r);
  }
  chosen.sort((a, b) => a.start - b.start);
  const picked: number[] = [];
  // deno-lint-ignore cfs/no-datetime-text-order -- unit numbers
  for (const r of chosen) for (let n = r.start; n <= r.end; n++) picked.push(n);
  return picked.slice(0, count);
}

// ── The roster fold ──────────────────────────────────────────────────

/** A roster's `units` map: unit number (as a key) → where it is. */
export type RosterUnits = Record<string, UnitRosterEntryType>;

/** The movement fields the fold reads. */
export type RosterMovement = Pick<
  Movement,
  "uid" | "type" | "ladder" | "uid_booking" | "custody" | "service" | "lines" | "units" | "sources" | "path_source_item"
>;

/**
 * Whether the movement's custody is on a ladder whose bookings the roster
 * names (`CUSTODY_LADDERS[l].roster_names_bookings`: the outbound one) — the
 * only one the roster's `prepped` state names. Both ladders spell a staged
 * unit `staged` since W2 C10, and since W2 a type no longer says the ladder (a
 * `transfer` or a `rebook_in` runs on both), so the stored `ladder` decides. A
 * unit RECEIVED onto staging stands on a shelf as far as the roster knows.
 */
function onRosterLadder(m: RosterMovement): boolean {
  return m.ladder !== null && CUSTODY_LADDERS[m.ladder].roster_names_bookings;
}

/**
 * A prepped roster entry on `booking`, naming the movement's row
 * (api-cloudrun#1553, D4). A movement that preps units for no row is refused:
 * every booking-scoped movement names its row (`checkMovementContract`), so one
 * without is a writer bug, never a legacy shape.
 */
function preppedEntry(m: RosterMovement, booking: string, uid_location: string, n: number): UnitRosterEntryType {
  const path = m.path_source_item;
  if (path === undefined || path === null) {
    throw new RosterFoldError(`"${m.type}" preps unit ${n} for no row of ${booking} (path_source_item)`, n);
  }
  return { state: "prepped", uid_booking: booking, path_source_item: [...path], uid_location };
}

/**
 * Unflagged shelf units, ascending — optionally on one location. The manager
 * filtered the roster this way in three places (`recordActions`,
 * `OOSBreakdownEditor`, `unitPicks`).
 */
export function unflaggedShelfUnits(roster: RosterUnits, uid_location?: string): number[] {
  const out: number[] = [];
  for (const [key, e] of Object.entries(roster)) {
    if (e.state !== "shelf" || e.flag !== null) continue;
    if (uid_location !== undefined && e.uid_location !== uid_location) continue;
    out.push(Number(key));
  }
  return out.sort((a, b) => a - b);
}

/**
 * The roster units an UNTRACKED count in booking bucket `bucket` may be drawn
 * from — what a conversion left there physically with no number written down
 * — narrowed to where the movement will say they are, so a pick the picker
 * offers is one the roster fold accepts (gap G11 (g)). Moved from the
 * manager's `untrackedPool`, which offered another record's away units and any
 * shelf's flagged ones.
 *
 * | bucket | units |
 * |---|---|
 * | `committed`, `staged`, `ended` | unflagged on a shelf (`scope.location`, when given) |
 * | `held` | `unattributed_out` |
 * | `lost` | `away` at one of `scope.records` |
 * | `damaged`, `cleaning`, `maintenance` | flagged that reason, on one of `scope.records` (and `scope.location`) |
 *
 * Without `scope.records` the loss buckets offer nothing: a unit away or flagged
 * belongs to a record, and the fold refuses one the movement does not name.
 */
export function rosterUnitsForBucket(
  roster: RosterUnits,
  bucket: CustodyStage,
  scope: { records?: ReadonlySet<string>; location?: string } = {},
): number[] {
  const pick = (keep: (e: UnitRosterEntryType) => boolean) =>
    Object.entries(roster).filter(([, e]) => keep(e)).map(([k]) => Number(k)).sort((a, b) => a - b);
  const atLocation = (e: UnitRosterEntryType) =>
    scope.location === undefined || (e.state === "shelf" && e.uid_location === scope.location);
  switch (bucket) {
    case "committed":
    case "staged":
    case "ended":
      return unflaggedShelfUnits(roster, scope.location);
    case "held":
      return pick((e) => e.state === "unattributed_out");
    case "lost":
      return pick((e) => e.state === "away" && scope.records?.has(e.uid_out_of_service) === true);
    case "damaged":
    case "cleaning":
    case "maintenance":
      return pick((e) =>
        e.state === "shelf" && e.flag === bucket && e.uid_out_of_service !== null &&
        scope.records?.has(e.uid_out_of_service) === true && atLocation(e)
      );
    default:
      return [];
  }
}

/**
 * A movement that does not fit the roster it is folded into: a unit that is
 * not where the movement says it came from. On the write path that is a
 * refusal (map it to a 409 or 400); in `audit-unit-replay` it is a finding.
 */
export class RosterFoldError extends Error {
  /** The unit the movement could not move, when there is one. */
  readonly unit: number | null;
  constructor(message: string, unit: number | null = null) {
    super(message);
    this.name = "RosterFoldError";
    this.unit = unit;
  }
}

const FLAG_REASONS: ReadonlySet<string> = new Set(OOS_FLAG_REASONS);
/**
 * The buckets whose units are with NO booking on the roster: `ended` (back on a
 * shelf) and every off-chain stage (at a record, on a shelf, or gone). Not the
 * terminal keys: an outbound `lost` is OPEN since ruling 212, and its units are
 * still away at their record, never with the booking.
 */
const OFF_BOOKING_BUCKETS: ReadonlySet<string> = new Set<string>(["ended", ...OFF_CHAIN_STAGES]);

function asFlag(reason: string | null | undefined): OOSFlagReasonType | null {
  return reason != null && FLAG_REASONS.has(reason) ? reason as OOSFlagReasonType : null;
}

/**
 * The flag a unit carries on a shelf at one side of the movement. The
 * `service` axis says it where it is set; a movement older than that axis (or
 * one whose contract forbids it, `mark_damaged`) carries it on `custody`.
 */
function shelfFlag(m: RosterMovement, side: "from" | "to"): OOSFlagReasonType | null {
  return asFlag(m.service?.[side]) ?? (m.service === null ? asFlag(m.custody?.[side]) : null);
}

function describe(entry: UnitRosterEntryType | undefined): string {
  if (entry === undefined) return "not on the roster";
  switch (entry.state) {
    case "shelf":
      return entry.flag === null ? `on shelf ${entry.uid_location}` : `flagged ${entry.flag} on shelf ${entry.uid_location}`;
    case "prepped":
      return `prepped on ${entry.uid_booking}`;
    case "out":
      return `out on ${entry.uid_booking}`;
    case "away":
      return `away at ${entry.uid_out_of_service}`;
    case "unattributed_out":
      return "out on an unrecorded booking";
  }
}

/** Whether the roster holds a unit with a booking: prepped for one, or out on one (known or not). */
function isBookingBound(entry: UnitRosterEntryType | undefined): boolean {
  return entry?.state === "prepped" || entry?.state === "out" || entry?.state === "unattributed_out";
}

/** Refuse unless `entry` is where a line's `from` side says the unit was. */
function checkSource(m: RosterMovement, n: number, entry: UnitRosterEntryType | undefined, from: DocSourceType | null) {
  const refuse = () => {
    const where = from === null ? "outside CFS" : `${from.collection}/${from.uid}`;
    return new RosterFoldError(
      `"${m.type}" moves unit ${n} from ${where}, but the unit is ${describe(entry)}`,
      n,
    );
  };
  if (from === null) {
    if (entry !== undefined) throw refuse();
    return;
  }
  if (entry === undefined) throw refuse();
  switch (from.collection) {
    case "bookings":
      if (entry.state === "unattributed_out") return;
      if (entry.state === "out" && entry.uid_booking === from.uid) return;
      throw refuse();
    case "out-of-service":
      if (entry.state === "away" && entry.uid_out_of_service === from.uid) return;
      throw refuse();
    case "locations":
      // A RESTAGE (a `transfer` naming a booking, api-cloudrun#1302 ruling 9)
      // moves only that booking's PREPPED units, never shelf stock — and only
      // those prepped for the row it names (api-cloudrun#1553, D6).
      if (isRestage(m)) {
        if (
          entry.state === "prepped" && entry.uid_booking === m.uid_booking && entry.uid_location === from.uid &&
          entry.path_source_item.join("/") === (m.path_source_item ?? []).join("/")
        ) return;
        throw refuse();
      }
      if (
        entry.state === "prepped" && onRosterLadder(m) && m.custody?.from === "staged" &&
        entry.uid_booking === m.uid_booking && entry.uid_location === from.uid
      ) return;
      if (entry.state === "shelf" && entry.uid_location === from.uid && entry.flag === shelfFlag(m, "from")) return;
      throw refuse();
    default:
      throw refuse();
  }
}

/**
 * A `transfer` naming an OUTBOUND booking: prepped units moving between two
 * locations of any role (shelf-free-count S1: an in-place prep may be moved to
 * staging). Custody is null (the units are prepped before and after),
 * so the roster reads the booking off the subject instead. An inbound restage
 * (kind code `receipt_transfer`) moves received units, which the roster holds
 * as shelf units, so it folds as a plain transfer.
 */
function isRestage(m: RosterMovement): boolean {
  return m.type === "transfer" && m.uid_booking !== null && onRosterLadder(m);
}

function oosSource(m: RosterMovement): string | null {
  return m.sources.find((s) => s.collection === "out-of-service")?.uid ?? null;
}

/** Where a line's `to` side puts a unit, or `undefined` when it leaves the roster. */
function destination(
  m: RosterMovement,
  n: number,
  entry: UnitRosterEntryType | undefined,
  to: DocSourceType | null,
): UnitRosterEntryType | undefined {
  if (to === null) return undefined;
  switch (to.collection) {
    case "bookings":
      return { state: "out", uid_booking: to.uid };
    case "out-of-service":
      return { state: "away", uid_out_of_service: to.uid };
    case "locations": {
      if ((onRosterLadder(m) && m.custody?.to === "staged") || isRestage(m)) {
        if (m.uid_booking === null) throw new RosterFoldError(`"${m.type}" preps unit ${n} onto no booking`, n);
        return preppedEntry(m, m.uid_booking, to.uid, n);
      }
      const flag = shelfFlag(m, "to");
      if (flag === null) return { state: "shelf", uid_location: to.uid, flag: null, uid_out_of_service: null };
      const record = oosSource(m) ?? (entry?.state === "shelf" && entry.flag === flag ? entry.uid_out_of_service : null);
      if (record === null) {
        throw new RosterFoldError(`"${m.type}" flags unit ${n} ${flag} but names no out-of-service record`, n);
      }
      return { state: "shelf", uid_location: to.uid, flag, uid_out_of_service: record };
    }
    default:
      throw new RosterFoldError(`"${m.type}" moves unit ${n} to ${to.collection}, which is not a place`, n);
  }
}

/**
 * The rebook pair: a unit that stays at the customer moves from booking A's
 * `held` to booking B's. `rebook_out` (subject A) only CHECKS that each named
 * unit is `out` on A, and changes nothing. `rebook_in` (subject B) re-points
 * each unit from A — the one `bookings` entry in its `sources[]` — to B.
 *
 * So the pair folds in ONE order, A's half first: the other way round,
 * `rebook_out` finds the unit already on B and refuses. That is deliberate, as
 * a half applied alone is then detectable: a `rebook_in` naming a unit not on
 * its counterpart, or a `rebook_out` whose units were moved by something else.
 *
 * An `unattributed_out` unit may be rebooked too, as a check-in may take one
 * off any booking (`checkSource`): it is out on SOME booking, and nobody wrote
 * down which (a conversion residue). Rebooking it is what writes the booking
 * down — B — so the extension settles it the way a check-in does (owner,
 * 2026-10-07). The writer caps how many it names at A's untracked `held` count.
 *
 * The arm is keyed on the custody bucket the pair carries (`custody.from` on
 * `rebook_out`, `custody.to` on `rebook_in`). Only `held` moves the roster. A
 * bucket off the booking (`ended` and the off-chain stages, open `lost` included —
 * a repoint or grain carry, api-cloudrun#1313) moves the booking's unit SETS and
 * leaves the roster as it is: a returned, lost, damaged, cleaning or
 * maintenance unit stands on a shelf, at a record, or nowhere (written off),
 * and is never with a booking. So a terminal half refuses a unit the roster
 * holds booking-bound (`prepped`, `out`, `unattributed_out`) — that is a unit
 * that did not come back — and accepts the rest, an absent one included. Any
 * other bucket (`staged`) is refused: only a complete order carries custody
 * this way.
 */
function foldRebook(
  roster: RosterUnits,
  next: RosterUnits,
  m: RosterMovement,
  once: (n: number) => void,
): RosterUnits {
  if (m.uid_booking === null) throw new RosterFoldError(`"${m.type}" names units but no booking`);
  const bucket = m.type === "rebook_out" ? m.custody?.from : m.custody?.to;
  if (bucket !== "held") {
    if (!OFF_BOOKING_BUCKETS.has(bucket ?? "")) {
      throw new RosterFoldError(`"${m.type}" names units in ${bucket ?? "no"} custody, which a rebook cannot carry`);
    }
    for (const { number: n } of m.units) {
      once(n);
      const entry = next[String(n)];
      if (isBookingBound(entry)) {
        throw new RosterFoldError(`"${m.type}" carries unit ${n} as ${bucket}, but the unit is ${describe(entry)}`, n);
      }
    }
    return roster;
  }
  let from = m.uid_booking;
  if (m.type === "rebook_in") {
    const counterparts = m.sources.filter((s) => s.collection === "bookings" && s.uid !== m.uid_booking);
    if (counterparts.length !== 1) {
      throw new RosterFoldError(`"rebook_in" must name exactly one counterpart booking in sources[], found ${counterparts.length}`);
    }
    from = counterparts[0].uid;
  }
  for (const { number: n } of m.units) {
    once(n);
    const entry = next[String(n)];
    const onFrom = entry?.state === "out" && entry.uid_booking === from;
    if (!onFrom && entry?.state !== "unattributed_out") {
      throw new RosterFoldError(`"${m.type}" rebooks unit ${n} off ${from}, but the unit is ${describe(entry)}`, n);
    }
    if (m.type === "rebook_in") next[String(n)] = { state: "out", uid_booking: m.uid_booking };
  }
  return next;
}

/** Whether a custody step leaves or reaches an out-of-service stage, a transfer half excepted. */
function touchesOffChain(custody: RosterMovement["custody"]): boolean {
  if (custody === null || custody.from === null || custody.to === null) return false;
  return !isChainStage(custody.from) || !isChainStage(custody.to);
}

/**
 * Check the units a lineless out-of-service custody step names, changing
 * nothing: it is written beside the record movement that moves them.
 *
 * - On a ladder the roster names (outbound: `lost → lost_unrecovered`, a found
 *   unit, their undos), every stage it can leave or reach is off the booking, so
 *   a unit the roster holds booking-bound did not go out of service: refused. An
 *   absent one is accepted: settled with its supplier or written off.
 * - On the other (the hire's half of a mark), the unit may stand anywhere, with
 *   a customer included, but must be on the roster: a hired unit leaves it only
 *   when it goes back to its supplier.
 */
function checkCustodyOnly(roster: RosterUnits, m: RosterMovement, once: (n: number) => void): RosterUnits {
  const named = onRosterLadder(m);
  for (const { number: n } of m.units) {
    once(n);
    const entry = roster[String(n)];
    if (named ? isBookingBound(entry) : entry === undefined) {
      throw new RosterFoldError(`"${m.type}" moves unit ${n}'s custody, but the unit is ${describe(entry)}`, n);
    }
  }
  return roster;
}

/**
 * The outbound row-move pair, when it names units (api-cloudrun#1553, D4): a
 * row of a serialized booking moved within its grain while holding PREPPED
 * units. A prepped entry names its row, so the pair re-keys it, as the rebook
 * pair re-points an `out` unit:
 *
 * - `row_move_out` (`{staged → null}`, the OLD path) only CHECKS that each
 *   named unit is prepped on the booking — and, where the entry names a row,
 *   on that row — and changes nothing;
 * - `row_move_in` (`{null → staged}`, the NEW path) re-keys each unit to the
 *   new path, where it stands.
 *
 * Any other key names no units: an `out`, returned or flagged unit's roster
 * entry carries no row, so nothing it records moves. Inbound row moves carry no
 * units at all (their contract forbids them).
 */
function foldRowMove(
  roster: RosterUnits,
  next: RosterUnits,
  m: RosterMovement,
  once: (n: number) => void,
): RosterUnits {
  const isOut = m.type === "row_move_out";
  const key = isOut ? m.custody?.from : m.custody?.to;
  if (key !== "staged") {
    throw new RosterFoldError(`"${m.type}" names units in ${key ?? "no"} custody; only a prepped row move names units`);
  }
  const path = m.path_source_item;
  if (m.uid_booking === null || path === undefined || path === null) {
    throw new RosterFoldError(`"${m.type}" names units but no booking row`);
  }
  for (const { number: n } of m.units) {
    once(n);
    const entry = next[String(n)];
    if (entry?.state !== "prepped" || entry.uid_booking !== m.uid_booking) {
      throw new RosterFoldError(`"${m.type}" moves unit ${n}'s row, but the unit is ${describe(entry)}`, n);
    }
    if (isOut) {
      if (entry.path_source_item.join("/") !== path.join("/")) {
        throw new RosterFoldError(
          `"${m.type}" moves unit ${n} off row ${path.join("/")}, but it is prepped for row ${entry.path_source_item.join("/")}`,
          n,
        );
      }
      continue;
    }
    next[String(n)] = preppedEntry(m, m.uid_booking, entry.uid_location, n);
  }
  return isOut ? roster : next;
}

/**
 * The roster boundaries. Each line is in place (`MovementSchema` rule 6), so
 * its one place says where the line's units STAND:
 *
 * | place | `enroll` puts the unit | `unenroll` takes it from |
 * |---|---|---|
 * | `locations/L` | `shelf` at L, flagged `service.to` for the record in `sources[]` | `shelf` at L with that flag and record |
 * | `out-of-service/R` | `away` at R | `away` at R |
 * | `bookings/B` | `unattributed_out` — the seed never knew which number went to which booking | refused (a teardown waits until no unit is with a booking) |
 *
 * An `enroll` refuses a number already on the roster; an `unenroll` refuses a
 * unit that is not where its line says, and removes the rest.
 */
function foldRosterBoundary(next: RosterUnits, m: RosterMovement, once: (n: number) => void): RosterUnits {
  const flag = asFlag(m.service?.to);
  const record = oosSource(m);
  for (const line of m.lines) {
    const units = line.units ?? [];
    if (units.length !== line.quantity) {
      throw new RosterFoldError(`"${m.type}" names units, so each line names exactly its quantity`);
    }
    const place = line.location.to;
    if (place === null) throw new RosterFoldError(`"${m.type}" has a line to no place`);
    for (const n of units) {
      once(n);
      const entry = next[String(n)];
      if (m.type === "enroll") {
        if (entry !== undefined) {
          throw new RosterFoldError(`"enroll" numbers unit ${n}, but the unit is already ${describe(entry)}`, n);
        }
        switch (place.collection) {
          case "bookings":
            next[String(n)] = { state: "unattributed_out" };
            break;
          case "out-of-service":
            next[String(n)] = { state: "away", uid_out_of_service: place.uid };
            break;
          case "locations":
            if (flag !== null && record === null) {
              throw new RosterFoldError(`"enroll" flags unit ${n} ${flag} but names no out-of-service record`, n);
            }
            next[String(n)] = {
              state: "shelf",
              uid_location: place.uid,
              flag,
              uid_out_of_service: flag === null ? null : record,
            };
            break;
          default:
            throw new RosterFoldError(`"enroll" places unit ${n} at ${place.collection}, which is not a place`, n);
        }
        continue;
      }
      const there = place.collection === "out-of-service"
        ? entry?.state === "away" && entry.uid_out_of_service === place.uid
        : place.collection === "locations" && entry?.state === "shelf" && entry.uid_location === place.uid &&
          entry.flag === flag && (flag === null || entry.uid_out_of_service === record);
      if (!there) {
        throw new RosterFoldError(
          `"unenroll" retires unit ${n} from ${place.collection}/${place.uid}, but the unit is ${describe(entry)}`,
          n,
        );
      }
      delete next[String(n)];
    }
  }
  const named = new Set(m.units.map((u) => u.number));
  for (const n of named) {
    if (!m.lines.some((l) => (l.units ?? []).includes(n))) {
      throw new RosterFoldError(`"${m.type}"'s lines must name exactly the units it names`, n);
    }
  }
  return next;
}

/**
 * Fold one movement's units into a product's roster, returning the NEW map
 * (the input is not mutated, so a rejected group member's fold rolls back by
 * dropping the result).
 *
 * The one author of roster state: api-cloudrun's ledger writer runs it for
 * every movement it applies, and `audit-unit-replay` runs it over the whole
 * journal and diffs against the stored roster
 * (`api-cloudrun/.claude/plans/serial-tracking.md` D5). A movement naming no
 * units leaves the roster untouched.
 *
 * Driven by each line's places, so it needs no knowledge of the movement type
 * and a reversal (lines negated, type kept) folds correctly:
 *
 * | line `to`             | the unit becomes                                       |
 * |-----------------------|--------------------------------------------------------|
 * | `null` (outside)      | removed — the number is no longer active               |
 * | `bookings/B`          | `out` on B                                             |
 * | `out-of-service/R`    | `away` at R                                            |
 * | `locations/L`         | `prepped` on the booking if custody lands in `staged`; else `shelf` at L, flagged by the arrival's flag and the record in `sources[]` |
 *
 * `prep` and `unprep` carry lines, as their contracts say (`stage` / `unstage`,
 * `locations → locations`): every prep writes one since shelf-free-count, an
 * in-place one as `L → L`, and they fold through the table above. A LINELESS
 * prep or unprep — journal written before then — still folds: a prep turns
 * an unflagged shelf unit `prepped` where it stands, and an unprep puts it
 * back. `rebook_out` / `rebook_in` have no lines either: an `out` unit stays at
 * the customer and moves from one booking to another, and a terminal one moves
 * nothing (see `foldRebook`).
 * `enroll` / `unenroll` have IN-PLACE lines and open or close the roster's
 * interval: an enroll places units where they stand, an unenroll retires them
 * (see `foldRosterBoundary`), so the roster is the fold of its journal from an
 * EMPTY map.
 *
 * Every unit must be where the line's `from` side says — absent for a unit
 * coming in, `out` on the booking (or `unattributed_out`) for one coming back,
 * on the shelf with the expected flag, and so on. Anything else throws
 * {@link RosterFoldError}.
 */
export function foldRosterUnits(roster: RosterUnits, m: RosterMovement): RosterUnits {
  if (m.units.length === 0) return roster;
  const next: RosterUnits = { ...roster };
  const moved = new Set<number>();
  const once = (n: number) => {
    if (moved.has(n)) throw new RosterFoldError(`"${m.type}" moves unit ${n} twice`, n);
    moved.add(n);
  };

  // An INBOUND rebook or row move (kind codes `subrent_rebook_*`,
  // `receipt_row_move_*`; types `rebook_*` / `row_move_*` since W2): a subrent
  // Extend moves `held` units from leg A's inbound booking to leg B's
  // (one-document-model ruling 57), a row move re-attributes a purchase row's
  // units. The roster never names an inbound booking — a stocked unit stands
  // on a shelf, at a record, or with a customer on an OUTBOUND booking — so
  // nothing it records moves. Each named unit must still be on the roster: a
  // rented-in unit joined it at its receipt and leaves it when sent back, so
  // one absent here was already sent back.
  const rebook = m.type === "rebook_out" || m.type === "rebook_in";
  const rowMove = m.type === "row_move_out" || m.type === "row_move_in";
  if (m.ladder !== null && !onRosterLadder(m) && m.lines.length === 0 && (rebook || rowMove)) {
    for (const { number: n } of m.units) {
      once(n);
      if (next[String(n)] === undefined) {
        throw new RosterFoldError(`"${m.type}" moves unit ${n} between inbound rows, but the unit is not on the roster`, n);
      }
    }
    return roster;
  }

  if (m.lines.length === 0 && rebook) return foldRebook(roster, next, m, once);

  if (m.type === "enroll" || m.type === "unenroll") return foldRosterBoundary(next, m, once);

  if (rowMove) return foldRowMove(roster, next, m, once);

  // A step wholly on the customer's side (a sale's unit lost in transit, and its
  // undo): the unit left the roster at the sale, so it must still be absent,
  // and nothing changes (stock campaign decision 5).
  if (m.lines.length === 0 && isCustomerCustodyStep(m.type, m.custody)) {
    for (const { number: n } of m.units) {
      once(n);
      if (next[String(n)] !== undefined) {
        throw new RosterFoldError(
          `"${m.type}" names unit ${n} on the customer's side, but the roster still holds it: ${describe(next[String(n)])}`,
          n,
        );
      }
    }
    return roster;
  }

  // A custody step off the holder that moves nothing: an open loss closed, the
  // hire's half of a mark, a record's return to service, a lineless settle
  // (rulings 212, 226, 325). The unit's roster entry is the record's own
  // movement's to change, so nothing changes here.
  if (m.lines.length === 0 && touchesOffChain(m.custody)) return checkCustodyOnly(roster, m, once);

  if (m.lines.length === 0) {
    const preps = onRosterLadder(m) && m.custody?.to === "staged" && m.custody.from === "committed";
    const unpreps = onRosterLadder(m) && m.custody?.from === "staged" && m.custody.to === "committed";
    if (!preps && !unpreps) {
      throw new RosterFoldError(`"${m.type}" names units but moves nothing physically`);
    }
    for (const { number: n } of m.units) {
      once(n);
      const entry = next[String(n)];
      if (preps) {
        if (entry?.state !== "shelf" || entry.flag !== null || m.uid_booking === null) {
          throw new RosterFoldError(`"${m.type}" preps unit ${n}, but the unit is ${describe(entry)}`, n);
        }
        next[String(n)] = preppedEntry(m, m.uid_booking, entry.uid_location, n);
      } else {
        if (entry?.state !== "prepped" || entry.uid_booking !== m.uid_booking) {
          throw new RosterFoldError(`"${m.type}" unpreps unit ${n}, but the unit is ${describe(entry)}`, n);
        }
        next[String(n)] = { state: "shelf", uid_location: entry.uid_location, flag: null, uid_out_of_service: null };
      }
    }
    return next;
  }

  for (const line of m.lines) {
    const units = line.units ?? [];
    if (units.length !== line.quantity) {
      throw new RosterFoldError(`"${m.type}" names units, so each line names exactly its quantity`);
    }
    for (const n of units) {
      once(n);
      const entry = next[String(n)];
      checkSource(m, n, entry, line.location.from);
      const dest = destination(m, n, entry, line.location.to);
      if (dest === undefined) delete next[String(n)];
      else next[String(n)] = dest;
    }
  }
  const named = new Set(m.units.map((u) => u.number));
  if (named.size !== moved.size || [...moved].some((n) => !named.has(n))) {
    throw new RosterFoldError(`"${m.type}"'s lines must move exactly the units it names`);
  }
  return next;
}

// ── A missed trip ────────────────────────────────────────────────────

/** A movement as {@link foldRosterSession} reads it: the roster fold's fields plus its session. */
export type RosterSessionMovement = RosterMovement & Pick<Movement, "uuid_session">;

/**
 * What a movement's custody step is on its ladder's work page: a FORWARD step's
 * section (`prep`, `checkout`, `return`, …), or `null` for an undo, a step off
 * the table, or a movement on a ladder the roster does not name. Read off
 * `CUSTODY_TRANSITIONS` rather than stage names, which mean different places
 * on the two ladders.
 */
function forwardSection(m: RosterMovement): string | null {
  if (!onRosterLadder(m) || m.ladder === null || m.custody === null) return null;
  const { from, to } = m.custody;
  const ladder = m.ladder;
  const id = CUSTODY_TRANSITION_IDS.find((t) => CUSTODY_TRANSITIONS[t].from === from && CUSTODY_TRANSITIONS[t].to === to);
  if (id === undefined || !isLadderTransitionId(ladder, id)) return null;
  const slot = transitionSlot(ladder, id);
  return slot.direction === "forward" ? slot.section : null;
}

/** One unit's trip: indices into the folded list, in order (a prep, when there is one; the check-out; the outcome). */
interface RosterTrip {
  unit: number;
  uid_booking: string;
  steps: number[];
}

/** `m` with its units narrowed to those `keep` accepts, each line's quantity following its units. */
function narrowUnits(m: RosterMovement, keep: (n: number) => boolean): RosterMovement {
  return {
    ...m,
    units: m.units.filter((u) => keep(u.number)),
    lines: m.lines.flatMap((l) => {
      if (l.units === undefined) return [l];
      const units = l.units.filter(keep);
      return units.length === 0 ? [] : [{ ...l, units, quantity: units.length }];
    }),
  };
}

/**
 * The trips in `movements`: per (session, booking, unit), a forward
 * `checkout` step followed by a forward `return` step OUT OF the stage the
 * check-out reached, naming the same unit, with the forward `prep` before it
 * when the session holds one. A `return` step out of any other stage (a
 * returned unit marked afterwards) is not a trip's outcome.
 */
function rosterTrips(movements: readonly RosterSessionMovement[]): RosterTrip[] {
  const trips: RosterTrip[] = [];
  const key = (m: RosterSessionMovement, n: number) => `${m.uuid_session}|${m.uid_booking}|${n}`;
  const prepAt = new Map<string, number>();
  const outAt = new Map<string, number>();
  movements.forEach((m, i) => {
    const section = forwardSection(m);
    if (section === null || m.uid_booking === null) return;
    for (const { number: n } of m.units) {
      const k = key(m, n);
      const out = outAt.get(k);
      if (section === "prep") prepAt.set(k, i);
      else if (section === "checkout") outAt.set(k, i);
      else if (section === "return" && out !== undefined && movements[out].custody?.to === m.custody?.from) {
        const prep = prepAt.get(k);
        trips.push({
          unit: n,
          uid_booking: m.uid_booking,
          steps: prep !== undefined && prep < out ? [prep, out, i] : [out, i],
        });
        outAt.delete(k);
      }
    }
  });
  return trips;
}

/**
 * A missed trip the roster cannot fold movement by movement, judged on its net.
 * `cause` is what the movement-by-movement fold refused with.
 */
function foldMissedTrip(
  roster: RosterUnits,
  trip: RosterTrip,
  steps: readonly RosterMovement[],
  cause: RosterFoldError,
): RosterUnits {
  const n = trip.unit;
  const entry = roster[String(n)];
  const outcome = steps[steps.length - 1];
  const stage = outcome.custody?.to ?? "no";
  const lineOf = (m: RosterMovement) => m.lines.find((l) => l.units?.includes(n));
  const firstLined = steps.find((s) => lineOf(s) !== undefined);
  const leaves = firstLined === undefined ? null : lineOf(firstLined)!.location.from;
  const lands = lineOf(outcome)?.location.to ?? null;
  const landsFlagged = lands?.collection === "locations" && shelfFlag(outcome, "to") !== null;

  // A clean return to the shelf the trip left: nothing changed, wherever the
  // unit has been since. It only has to still be active.
  if (
    entry !== undefined && leaves?.collection === "locations" && lands?.collection === "locations" &&
    leaves.uid === lands.uid && !landsFlagged
  ) return roster;

  // Prepped or out on ANOTHER booking, or out on one nobody recorded.
  const elsewhere = isBookingBound(entry) &&
    !(entry !== undefined && "uid_booking" in entry && entry.uid_booking === trip.uid_booking);
  if (elsewhere && lands?.collection === "out-of-service") {
    throw new RosterFoldError(
      `unit ${n} is ${describe(entry)} today, so it cannot have gone ${stage} on ${trip.uid_booking}'s trip`,
      n,
    );
  }
  if (elsewhere && landsFlagged) {
    throw new RosterFoldError(
      `unit ${n} is ${describe(entry)} today, so its ${stage} record must have ended before that check-out, and a ` +
        `record ends on the record, not in a custody save`,
      n,
    );
  }
  throw cause;
}

/**
 * Fold one write's movements into a roster, judging a MISSED TRIP on its net
 * (backdated-custody Phase B item 6). The one author of that rule: api-cloudrun's
 * ledger writer folds a commit group with it, and `audit-unit-replay` folds the
 * same group with it, so a trip the writer accepted replays clean.
 *
 * A trip is a check-out (into `held` from `staged` or `committed`) followed, in the same session and on the same booking,
 * by a forward step out of `held` naming the same unit: a check-out an operator
 * forgot, entered with its outcome in one request. The movements are dated in
 * the past, but the roster is current-state, so the check-out's `from` is
 * checked against where the unit stands TODAY, which may be out on order B.
 *
 * Each trip unit is first folded movement by movement, exactly as
 * {@link foldRosterUnits} would (a unit still on the shelf the trip left). Only
 * when that refuses is the trip judged on its net:
 *
 * | outcome | today the unit is | result |
 * |---|---|---|
 * | `ended`, back to the shelf it left | anywhere on the roster | unchanged |
 * | `lost` | out on another booking | refused: a lost unit does not go out again |
 * | `damaged` / `cleaning` / `maintenance` | out on another booking | refused, naming it |
 * | anything | anywhere else | the movement-by-movement refusal |
 *
 * A flag outcome is refused rather than closed, because ending a record
 * (`return_to_service`) is a record event with no booking ladder, so it cannot
 * be dated inside a custody save.
 *
 * ⚠️ **Where the unit stood on the trip's day is not checked**: the roster is
 * current-state. That gap is the serial twin of the shelf-history warning
 * (`firstShelfShortfall`, `utils/journal.ts`): past state is reported, not
 * refused. Every other movement, and every unit not on a trip, folds exactly as
 * `foldRosterUnits` folds it, in list order.
 */
export function foldRosterSession(
  roster: RosterUnits,
  movements: readonly RosterSessionMovement[],
): RosterUnits {
  const trips = rosterTrips(movements);
  const tripUnitsAt = new Map<number, Set<number>>();
  const tripsEndingAt = new Map<number, RosterTrip[]>();
  for (const trip of trips) {
    for (const i of trip.steps) {
      const set = tripUnitsAt.get(i) ?? new Set<number>();
      set.add(trip.unit);
      tripUnitsAt.set(i, set);
    }
    const end = trip.steps[trip.steps.length - 1];
    tripsEndingAt.set(end, [...(tripsEndingAt.get(end) ?? []), trip]);
  }

  let current = roster;
  movements.forEach((m, i) => {
    const excluded = tripUnitsAt.get(i);
    current = foldRosterUnits(current, excluded === undefined ? m : narrowUnits(m, (n) => !excluded.has(n)));
    for (const trip of tripsEndingAt.get(i) ?? []) {
      const steps = trip.steps.map((j) => narrowUnits(movements[j], (n) => n === trip.unit));
      try {
        let next = current;
        for (const s of steps) next = foldRosterUnits(next, s);
        current = next;
      } catch (e) {
        if (!(e instanceof RosterFoldError)) throw e;
        current = foldMissedTrip(current, trip, steps, e);
      }
    }
  });
  return current;
}
