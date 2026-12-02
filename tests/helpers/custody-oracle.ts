/**
 * FROZEN copies of the api's pure custody functions, as the parity oracle for
 * `utils/custody.ts`.
 *
 * - `deriveCustodyTransitions`, `deriveWithLossUndos`, `canonicalLossUndos`:
 *   `api-cloudrun/src/lib/bookingMovements.ts` at api-cloudrun `0f3fc1a0`.
 * - `planBucketMoves`: `api-cloudrun/src/lib/serviceFlag.ts` at the same sha,
 *   its `ValidationError` replaced by a plain `Error`.
 *
 * ⚠️ **Do not edit these to make a test pass.** They are the behaviour core's
 * versions replace; the point of the sweep is that the two agree wherever the
 * plan says they must, and disagree only where an owner ruling says they do.
 * Delete this file when the api and manager copies are deleted (custody-actions
 * P2/P3).
 */
import type {
  BookingBreakdown,
  CustodyStage,
  ComponentTypeType,
  MovementTypeType,
  OOSBreakdown,
  OOSReasonType,
} from "../../src/schemas/mod.ts";

export interface OracleTransition {
  type: MovementTypeType;
  from: CustodyStage;
  to: CustodyStage;
  quantity: number;
}

function take(
  falls: Map<CustodyStage, number>,
  fallKey: CustodyStage,
  rises: Map<CustodyStage, number>,
  riseKey: CustodyStage,
): number {
  const taken = Math.min(falls.get(fallKey) ?? 0, rises.get(riseKey) ?? 0);
  if (taken > 0) {
    falls.set(fallKey, (falls.get(fallKey) ?? 0) - taken);
    rises.set(riseKey, (rises.get(riseKey) ?? 0) - taken);
  }
  return taken;
}

// The SEVEN keys, deliberately not `CUSTODY_STAGES`: this is the api's
// behaviour frozen before `cleaning`/`maintenance` existed, and the sweep only
// ever draws breakdowns over these seven.
const BREAKDOWN_KEYS = [
  "quoted",
  "committed",
  "staged",
  "held",
  "ended",
  "lost",
  "damaged",
] as const;

export function deriveCustodyTransitions(
  prev: BookingBreakdown,
  next: BookingBreakdown,
  bookingType: ComponentTypeType,
): OracleTransition[] {
  if (bookingType !== "rental" && bookingType !== "sale") return [];
  const isSale = bookingType === "sale";
  const falls = new Map<CustodyStage, number>();
  const rises = new Map<CustodyStage, number>();
  for (const key of BREAKDOWN_KEYS) {
    const delta = next[key] - prev[key];
    if (delta < 0) falls.set(key, -delta);
    else if (delta > 0) rises.set(key, delta);
  }
  const transitions: OracleTransition[] = [];
  const add = (type: MovementTypeType, from: CustodyStage, to: CustodyStage, quantity: number) => {
    if (quantity > 0) transitions.push({ type, from, to, quantity });
  };
  const unprepDirect = take(falls, "staged", rises, "committed");
  const prepDirect = take(falls, "committed", rises, "staged");
  const outFromPrepped = take(falls, "staged", rises, "held");
  const outFromReserved = take(falls, "committed", rises, "held");
  add("prep", "committed", "staged", prepDirect + outFromReserved);
  add(isSale ? "sale" : "check_out", "staged", "held", outFromPrepped + outFromReserved);
  add(isSale ? "sale_return" : "check_in", "held", "ended", take(falls, "held", rises, "ended"));
  if (!isSale) {
    add("mark_damaged", "held", "damaged", take(falls, "held", rises, "damaged"));
    add("mark_lost", "held", "lost", take(falls, "held", rises, "lost"));
    add("mark_lost", "ended", "lost", take(falls, "ended", rises, "lost"));
    add("flag", "ended", "damaged", take(falls, "ended", rises, "damaged"));
  }
  if (isSale) {
    add("unprep", "staged", "committed", unprepDirect);
    return transitions;
  }
  const outFromReturned = take(falls, "ended", rises, "held");
  const preppedFromOut = take(falls, "held", rises, "staged");
  const reservedFromOut = take(falls, "held", rises, "committed");
  const preppedFromReturned = take(falls, "ended", rises, "staged");
  const reservedFromReturned = take(falls, "ended", rises, "committed");
  add("check_in_undo", "ended", "held", outFromReturned + preppedFromReturned + reservedFromReturned);
  add("check_out_undo", "held", "staged", preppedFromOut + reservedFromOut + preppedFromReturned + reservedFromReturned);
  add("unprep", "staged", "committed", unprepDirect + reservedFromOut + reservedFromReturned);
  return transitions;
}

export interface OracleLossUndo {
  reason: "lost" | "damaged";
  origin: CustodyStage;
  quantity: number;
}

function undoType(reason: "lost" | "damaged", origin: CustodyStage): MovementTypeType {
  if (reason === "damaged" && origin === "ended") return "flag";
  return reason === "lost" ? "mark_lost_undo" : "mark_damaged_undo";
}

export function canonicalLossUndos(prev: BookingBreakdown, next: BookingBreakdown): OracleLossUndo[] {
  const undos: OracleLossUndo[] = [];
  for (const reason of ["lost", "damaged"] as const) {
    const fall = prev[reason] - next[reason];
    if (fall > 0) undos.push({ reason, origin: "held", quantity: fall });
  }
  return undos;
}

export function deriveWithLossUndos(
  prev: BookingBreakdown,
  next: BookingBreakdown,
  bookingType: ComponentTypeType,
  undos: readonly OracleLossUndo[],
): OracleTransition[] {
  if (bookingType !== "rental" || undos.length === 0) {
    return deriveCustodyTransitions(prev, next, bookingType);
  }
  const mid: BookingBreakdown = { ...prev };
  const grouped = new Map<string, OracleLossUndo>();
  for (const u of undos) {
    mid[u.reason] -= u.quantity;
    mid[u.origin] += u.quantity;
    const key = `${u.reason}|${u.origin}`;
    const g = grouped.get(key);
    if (g) g.quantity += u.quantity;
    else grouped.set(key, { ...u });
  }
  const undoTransitions: OracleTransition[] = [...grouped.values()]
    .filter((g) => g.quantity > 0)
    .map((g) => ({ type: undoType(g.reason, g.origin), from: g.reason, to: g.origin, quantity: g.quantity }));
  return [...undoTransitions, ...deriveCustodyTransitions(mid, next, bookingType)];
}

// ── the record side ──

// `returned_to_supplier` widened by hand (api-cloudrun#1360): this oracle is
// independent of `serviceMovesFor`, so it spells the fifth bucket out itself —
// including reading an ABSENT key as 0 — rather than borrowing the helpers.
type OOSPlace = "unplaced" | "flagged" | "away" | "written_off" | "returned_to_service" | "returned_to_supplier";

export function planBucketMoves(
  prev: OOSBreakdown,
  next: OOSBreakdown,
  quantity: number,
  reason: OOSReasonType,
): { from: OOSPlace; to: OOSPlace; quantity: number }[] {
  const supplier = (b: OOSBreakdown) => (b.returned_to_supplier === undefined ? 0 : b.returned_to_supplier);
  const placed = (b: OOSBreakdown) => b.flagged + b.away + b.written_off + b.returned_to_service + supplier(b);
  const level = (b: OOSBreakdown): Record<OOSPlace, number> => ({
    unplaced: quantity - placed(b),
    flagged: b.flagged,
    away: b.away,
    written_off: b.written_off,
    returned_to_service: b.returned_to_service,
    returned_to_supplier: supplier(b),
  });
  const before = level(prev);
  const after = level(next);
  if (after.unplaced < 0) throw new Error("over");
  if (after.returned_to_service < before.returned_to_service) throw new Error("rts");
  if (after.written_off < before.written_off) throw new Error("internal");
  if (after.returned_to_supplier < before.returned_to_supplier) throw new Error("internal");
  if (after.unplaced > before.unplaced) throw new Error("unplace");
  if (reason === "lost" && after.flagged > 0) throw new Error("lostflag");
  const spare: Record<OOSPlace, number> = {
    unplaced: 0,
    flagged: 0,
    away: 0,
    written_off: 0,
    returned_to_service: 0,
    returned_to_supplier: 0,
  };
  const need: Record<OOSPlace, number> = { ...spare };
  for (const p of Object.keys(before) as OOSPlace[]) {
    const d = after[p] - before[p];
    if (d < 0) spare[p] = -d;
    if (d > 0) need[p] = d;
  }
  const PREFERENCE: ReadonlyArray<[OOSPlace, readonly OOSPlace[]]> = [
    ["written_off", ["away", "flagged", "unplaced"]],
    ["returned_to_service", ["away", "flagged", "unplaced"]],
    ["returned_to_supplier", ["away", "flagged"]],
    ["away", ["flagged", "unplaced"]],
    ["flagged", ["away", "unplaced"]],
  ];
  const moves: { from: OOSPlace; to: OOSPlace; quantity: number }[] = [];
  for (const [to, sources] of PREFERENCE) {
    for (const from of sources) {
      const q = Math.min(need[to], spare[from]);
      if (q <= 0) continue;
      moves.push({ from, to, quantity: q });
      need[to] -= q;
      spare[from] -= q;
    }
  }
  const stuck = (Object.keys(spare) as OOSPlace[]).filter((p) => spare[p] > 0);
  if (stuck.length > 0) throw new Error("stuck");
  return moves;
}
