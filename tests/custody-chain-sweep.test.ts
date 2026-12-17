/**
 * **The pickers-as-oracle sweep** (api-cloudrun one-allocator plan, Phase A
 * proof): over generated ledgers, claims, plan entries and journals,
 * `planStep` must reproduce today's api pickers (`tests/helpers/picker-oracle.ts`,
 * frozen) for every step kind a counted product takes, EXCEPT where the owner
 * changed the answer on purpose — each such change is a named {@link Ruling}
 * the oracle applies, never an edit to it.
 *
 * Exact where today's picker places every unit; where it runs short (a 400
 * today), the chain may go further by the owner's rulings 2 and 6, and the
 * sweep checks only what those rulings fix: the chain takes everything today's
 * picker took, and the rest only from other bookings' claims, by their
 * release step.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  buildHoldings,
  CustodyChainError,
  type CustodyChainStep,
  type CustodyStepRequest,
  type Holdings,
  type HoldingsFlag,
  type HoldingsClaim,
  planStep,
} from "../src/utils/custody-chain.ts";
import { type InventoryLedger, InventoryLedgerSchema, type MovementLineType } from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import type { StagedClaim } from "../src/utils/journal.ts";
import { bookingId, fid, legUid } from "./helpers/ids.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";
import {
  type JournalMovement,
  type Move,
  type OracleAnswer,
  oracleCheckOut,
  oracleCheckOutUndo,
  oracleDecrease,
  oracleOffEnded,
  oraclePrep,
  oraclePutAway,
  oracleReceive,
  oracleRecordMove,
  oracleReturnToService,
  oracleTransfer,
  type OracleState,
  oracleUnprep,
  type Ruling,
  type Site,
} from "./helpers/picker-oracle.ts";

// ── The world ───────────────────────────────────────────────────────

const PRODUCT = fid("cord");
const LEG = legUid("leg1");
const ROW = [LEG, PRODUCT];
const ROW2 = [LEG, fid("group2"), PRODUCT];
const ORDER = bookingId(fid("order1"), PRODUCT, LEG);
const OTHER = bookingId(fid("order2"), PRODUCT, LEG);
const OTHER2 = bookingId(fid("order3"), PRODUCT, LEG);
const BUY = bookingId(fid("purchase1"), PRODUCT, LEG);
const BUY2 = bookingId(fid("purchase2"), PRODUCT, LEG);
/** The one out-of-service record: every generated out-of-service unit is its, flagged where it stands. */
const RECORD = fid("oosrec");

const STORE_A = fid("storea"); // the default store
const STORE_B = fid("storeb");
// Named "C East", so it sorts after "B North" by name while its uid sorts first.
const STORE_C = fid("store0c");
const S1 = fid("shelf1"); // A, the product's default storage location
const S2 = fid("shelf2"); // A, storage
const ST = fid("stagea"); // A, the store's default staging location
const S3 = fid("shelf3"); // B, storage
const ST2 = fid("stageb"); // B, the store's default staging location
const S4 = fid("shelf4"); // A, storage: S2's tier, so ranking by units decides between them
const S5 = fid("shelf5"); // C, storage; C has no staging location

const LOCATIONS = [
  { uid: S1, store: STORE_A, name: "Shelf 1", role: "storage" as const, default: true },
  { uid: S2, store: STORE_A, name: "Shelf 2", role: "storage" as const, default: false },
  { uid: ST, store: STORE_A, name: "Staging A", role: "staging" as const, default: false },
  { uid: S3, store: STORE_B, name: "Shelf 3", role: "storage" as const, default: false },
  { uid: ST2, store: STORE_B, name: "Staging B", role: "staging" as const, default: false },
  { uid: S4, store: STORE_A, name: "Shelf 4", role: "storage" as const, default: false },
  { uid: S5, store: STORE_C, name: "Shelf 5", role: "storage" as const, default: false },
];
const ARRIVAL = { [STORE_A]: ST, [STORE_B]: ST2, [STORE_C]: null };
const NAMES: Record<string, string> = {
  [S1]: "S1", [S2]: "S2", [ST]: "STA", [S3]: "S3", [ST2]: "STB",
  [S4]: "S4", [S5]: "S5",
  [ORDER]: "ORDER", [OTHER]: "OTHER", [OTHER2]: "OTHER2", [BUY]: "BUY", [BUY2]: "BUY2",
};

/** mulberry32: a seeded generator, so every case replays. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface World {
  ledger: InventoryLedger;
  orderClaims: StagedClaim[];
  received: Array<{ uid_booking: string; claims: StagedClaim[] }>;
  plan: Site[];
  /** RECORD's flagged sites, in its journal order (generated, so the order is not the ledger's). */
  flagged: Site[];
}

/** A generated product: units, out-of-service units and claims of both ladders at each location. */
function world(seed: number): World {
  const r = rng(seed);
  const int = (n: number) => Math.floor(r() * (n + 1));
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const qty = new Map(LOCATIONS.map((l) => [l.uid, int(5)]));
  const oos = new Map(LOCATIONS.map((l) => [l.uid, r() < 0.2 ? Math.min(1, qty.get(l.uid)!) : 0]));
  const room = new Map(LOCATIONS.map((l) => [l.uid, qty.get(l.uid)! - oos.get(l.uid)!]));
  const orderClaims: StagedClaim[] = [];
  const received: Array<{ uid_booking: string; claims: StagedClaim[] }> = [{ uid_booking: BUY, claims: [] }, { uid_booking: BUY2, claims: [] }];
  const add = (into: StagedClaim[], uid_booking: string, path: string[]) => {
    const loc = pick(LOCATIONS).uid;
    const q = Math.min(room.get(loc)!, 1 + int(2));
    if (q <= 0) return;
    room.set(loc, room.get(loc)! - q);
    const found = into.find((c) => c.uid_booking === uid_booking && c.uid_location === loc && c.path_source_item.join() === path.join());
    if (found) found.quantity += q;
    else into.push({ uid_booking, path_source_item: path, uid_location: loc, quantity: q });
  };
  for (let i = int(3); i > 0; i--) add(orderClaims, ORDER, pick([ROW, ROW2]));
  for (let i = int(2); i > 0; i--) add(orderClaims, pick([OTHER, OTHER2]), ROW);
  for (let i = int(2); i > 0; i--) add(received[0].claims, BUY, ROW);
  if (r() < 0.3) add(received[1].claims, BUY2, ROW);
  const plan: Site[] = [];
  for (let i = int(2); i > 0; i--) plan.push({ uid_location: pick([S1, S2, S3, S4]), quantity: 1 + int(2) });
  const staged = (uid: string) =>
    [...orderClaims, ...received.flatMap((x) => x.claims)].filter((c) => c.uid_location === uid).reduce((n, c) => n + c.quantity, 0);
  const stores = [STORE_C, STORE_A, STORE_B].map((uid_store) => {
    const locations = LOCATIONS.filter((l) => l.store === uid_store).map((l) => ({
      uid_location: l.uid,
      name: l.name,
      default: l.default,
      max: null,
      quantity: qty.get(l.uid)!,
      quantity_out_of_service: oos.get(l.uid)!,
      quantity_staged: staged(l.uid),
      role: l.role,
    }));
    return {
      uid_store,
      name: uid_store === STORE_A ? "A Main" : uid_store === STORE_B ? "B North" : "C East",
      default: uid_store === STORE_A,
      crms_stock_level_id: null,
      quantity: locations.reduce((n, l) => n + l.quantity, 0),
      locations,
    };
  });
  const total = stores.reduce((n, s) => n + s.quantity, 0);
  const totalOos = [...oos.values()].reduce((n, q) => n + q, 0);
  const ledger = getTestDoc(InventoryLedgerSchema, {
    uid: PRODUCT,
    uid_product: PRODUCT,
    quantity_held: total,
    quantity_in_service: total - totalOos,
    quantity_out_of_service: totalOos,
    out_of_service_breakdown: { cleaning: 0, damaged: totalOos, maintenance: 0, lost: 0 },
    store_breakdown: stores,
  }, { now: mockTimestamp });
  const flagged = LOCATIONS.map((l) => ({ uid_location: l.uid, quantity: oos.get(l.uid)! }))
    .filter((f) => f.quantity > 0)
    .map((f) => ({ f, k: r() }))
    .sort((a, b) => a.k - b.k)
    .map((x) => x.f);
  return { ledger, orderClaims, received: received.filter((x) => x.claims.length > 0), plan, flagged };
}

function holdingsOf(w: World): Holdings {
  const claims: HoldingsClaim[] = [
    ...w.orderClaims.map((c) => ({ ...c, ladder: "outbound" as const })),
    ...w.received.flatMap((x) => x.claims.map((c) => ({ ...c, ladder: "inbound" as const }))),
  ];
  const h = buildHoldings({
    ledger: w.ledger,
    claims,
    plans: w.plan.map((p) => ({ uid_booking: ORDER, ...p })),
    flagged: w.flagged.map((f): HoldingsFlag => ({ uid_record: RECORD, ...f })),
    arrival: ARRIVAL,
    // The request's own booking first, then purchases oldest first (as the oracle's `received`).
    booking_order: [ORDER, BUY, BUY2],
  });
  assert(h !== null);
  return h;
}

const stateOf = (w: World): OracleState => ({ breakdown: w.ledger.store_breakdown, orderClaims: w.orderClaims, received: w.received, arrival: ARRIVAL });

// ── Comparing ───────────────────────────────────────────────────────

/** A line as a move: a location's uid, a booking as `booking:<uid>`, anything else `null`. */
function toMove(l: MovementLineType): Move {
  const end = (p: MovementLineType["location"]["from"]) =>
    p === null ? null : p.collection === "locations" ? p.uid : p.collection === "bookings" ? `booking:${p.uid}` : null;
  return { from: end(l.location.from), to: end(l.location.to), quantity: l.quantity };
}

/** Moves summed per (from, to), sorted: line order and splitting carry no meaning. */
function canon(moves: readonly Move[]): string[] {
  const m = new Map<string, number>();
  for (const x of moves) {
    if (x.quantity === 0) continue;
    const name = (e: string | null) => e === null ? "null" : e.startsWith("booking:") ? `@${NAMES[e.slice(8)]}` : NAMES[e] ?? e;
    const k = `${name(x.from)}→${name(x.to)}`;
    m.set(k, (m.get(k) ?? 0) + x.quantity);
  }
  return [...m].map(([k, q]) => `${q}×${k}`).sort();
}

function canonReleases(rs: ReadonlyArray<{ code: string; uid_booking: string; path_source_item: readonly string[]; moves: readonly Move[] }>): string[] {
  const by = new Map<string, Move[]>();
  for (const r of rs) {
    const k = `${r.code}:${NAMES[r.uid_booking]}:${r.path_source_item.length}`;
    by.set(k, [...(by.get(k) ?? []), ...r.moves]);
  }
  return [...by].map(([k, ms]) => `${k}[${canon(ms).join(",")}]`).sort();
}

const chainReleases = (steps: readonly CustodyChainStep[]) =>
  steps.filter((s) => s.release).map((s) => ({ code: s.code, uid_booking: s.uid_booking!, path_source_item: s.path_source_item!, moves: s.lines.map(toMove) }));
const ownMoves = (steps: readonly CustodyChainStep[]) => steps.filter((s) => !s.release).flatMap((s) => s.lines.map(toMove));

interface Divergence {
  kind: string;
  seed: number;
  detail: string;
}

/**
 * After any plan: no location holds more claimed and flagged units than units
 * (the one decrease rule's invariant), and the folded holdings rebuild. A step
 * that takes a claim without its release breaks the first.
 */
function checkAfter(kind: string, seed: number, h: Holdings, out: Divergence[]): void {
  for (const s of h.ledger.store_breakdown) {
    for (const l of s.locations) {
      const claimed = h.claims.filter((c) => c.uid_location === l.uid_location).reduce((n, c) => n + c.quantity, 0);
      if (claimed + (l.quantity_out_of_service ?? 0) > l.quantity) {
        out.push({ kind, seed, detail: `${NAMES[l.uid_location]} holds ${l.quantity}, claimed ${claimed}, flagged ${l.quantity_out_of_service ?? 0}` });
      }
    }
  }
  try {
    buildHoldings({ ledger: h.ledger, claims: h.claims });
  } catch (e) {
    out.push({ kind, seed, detail: `the result does not rebuild: ${e instanceof Error ? e.message : e}` });
  }
}

/** Exact: the step's own lines, its releases and its shortage. */
function compareExact(kind: string, seed: number, steps: readonly CustodyChainStep[], shortage: number, want: OracleAnswer, out: Divergence[]): void {
  const got = { moves: canon(ownMoves(steps)), releases: canonReleases(chainReleases(steps)), shortage };
  const exp = { moves: canon(want.moves), releases: canonReleases(want.releases), shortage: want.shortage };
  if (JSON.stringify(got) !== JSON.stringify(exp)) out.push({ kind, seed, detail: `chain ${JSON.stringify(got)} oracle ${JSON.stringify(exp)}` });
}

/**
 * Past today's shortage (rulings 2 and 6): the chain takes at least as much,
 * and what it takes beyond today it takes only from other bookings' claims, by
 * their release step.
 */
function compareBeyond(kind: string, seed: number, steps: readonly CustodyChainStep[], shortage: number, want: OracleAnswer, quantity: number, out: Divergence[]): void {
  const took = quantity - shortage;
  if (took < quantity - want.shortage) out.push({ kind, seed, detail: `chain took ${took}, today ${quantity - want.shortage}` });
  for (const s of steps.filter((x) => x.release)) {
    for (const l of s.lines) {
      if (l.location.from?.uid !== l.location.to?.uid) out.push({ kind, seed, detail: `release ${s.code} of ${NAMES[s.uid_booking!]} moves units` });
    }
  }
}

const SEEDS = Array.from({ length: 400 }, (_, i) => i + 1);
/**
 * Every option on: the owner's rulings (the sweep's two answers included) and
 * today's two defects fixed. Not `rider_in_place`: under
 * `free_first` an exactly-compared case never reaches a received claim, so
 * ruling 2 is asserted directly past today's shortage ({@link compareBeyond}:
 * every release stays where it stands).
 */
const RULED_KEYS = ["top_up", "free_first", "s2_in_place", "location_once", "fallback_per_store", "undo_top_up", "own_shelf_first"] as const;
const RULED: Ruling = {
  top_up: true,
  free_first: true,
  s2_in_place: true,
  location_once: true,
  fallback_per_store: true,
  undo_top_up: true,
  own_shelf_first: true,
};

const custody = (over: Partial<CustodyStepRequest>): CustodyStepRequest => ({
  kind: "custody",
  ladder: "outbound",
  transition: "committed_to_staged",
  line_type: "rental",
  uid_booking: ORDER,
  path_source_item: ROW,
  quantity: 1,
  uid_store: STORE_A,
  ...over,
});

/** A row's prep journal, newest first: moved and in-place lines between the generated locations. */
function prepJournal(seed: number): JournalMovement[] {
  const r = rng(seed * 7919);
  const locs = LOCATIONS.map((l) => l.uid);
  const pick = () => locs[Math.floor(r() * locs.length)];
  return Array.from({ length: Math.floor(r() * 3) }, () => {
    const from = pick();
    return { code: "prep", lines: [{ from, to: r() < 0.3 ? from : (r() < 0.5 ? ST : ST2), quantity: 1 + Math.floor(r() * 3) }] };
  });
}

function checkOutJournal(seed: number): JournalMovement[] {
  const r = rng(seed * 104729);
  const locs = LOCATIONS.map((l) => l.uid);
  return Array.from({ length: Math.floor(r() * 3) }, () => ({
    code: "check_out",
    lines: [{ from: locs[Math.floor(r() * locs.length)], to: `booking:${ORDER}`, quantity: 1 + Math.floor(r() * 2) }],
  }));
}

const asChainJournal = (j: readonly JournalMovement[], booking: string) =>
  j.map((m) => ({
    lines: m.lines.map((l): MovementLineType => ({
      quantity: l.quantity,
      location: {
        from: l.from === null ? null : l.from.startsWith("booking:") ? { collection: "bookings", uid: booking } : { collection: "locations", uid: l.from },
        to: l.to === null ? null : l.to.startsWith("booking:") ? { collection: "bookings", uid: booking } : { collection: "locations", uid: l.to },
      },
    })),
  }));

/** Cases per step kind: compared exactly, and past today's shortage. */
type Counts = Record<string, { exact: number; beyond: number }>;

/** Every case of every step kind under `RULED` with `off` turned off; each divergence named by kind and seed. */
function sweep(off: keyof Ruling | null = null): { out: Divergence[]; counts: Counts } {
  const ruled: Ruling = off === null ? RULED : { ...RULED, [off]: false };
  const out: Divergence[] = [];
  const counts: Counts = {};
  const count = (kind: string, arm: "exact" | "beyond") => {
    counts[kind] ??= { exact: 0, beyond: 0 };
    counts[kind][arm]++;
  };
  /** Exact when today's (ruled) picker places every unit, else past today's shortage against today's UNRULED answer. */
  const judge = (kind: string, seed: number, steps: readonly CustodyChainStep[], shortage: number, want: OracleAnswer, today: () => OracleAnswer, quantity: number) => {
    if (want.shortage === 0) {
      count(kind, "exact");
      compareExact(kind, seed, steps, shortage, want, out);
    } else {
      count(kind, "beyond");
      compareBeyond(kind, seed, steps, shortage, today(), quantity, out);
    }
  };
  const guard = (kind: string, seed: number, f: () => void) => {
    try {
      f();
    } catch (e) {
      out.push({ kind, seed, detail: `threw: ${e instanceof Error ? e.message : e}` });
    }
  };
  for (const seed of SEEDS) {
    const w = world(seed);
    const h = holdingsOf(w);
    const st = stateOf(w);
    const r = rng(seed * 31);
    const q = 1 + Math.floor(r() * 10);
    const roll = r();
    const store = roll < 0.6 ? STORE_A : roll < 0.85 ? STORE_B : STORE_C;
    const run = (kind: string, req: Parameters<typeof planStep>[1]) => {
      const p = planStep(h, req);
      checkAfter(kind, seed, p.holdings, out);
      return p;
    };

    for (const variant of ["plain", "named", "in_place"] as const) {
      const kind = `prep ${variant}`;
      guard(kind, seed, () => {
        const named = variant === "named" ? LOCATIONS[Math.floor(r() * LOCATIONS.length)].uid : null;
        const req = custody({ quantity: q, uid_store: store, uid_location: named, in_place: variant === "in_place" });
        const plan = run(kind, req);
        const args = { uid_booking: ORDER, uid_store: store, quantity: q, plan: w.plan, uid_location: named, in_place: variant === "in_place" };
        judge(kind, seed, plan.steps, plan.shortage, oraclePrep(st, args, ruled), () => oraclePrep(st, args), q);
      });
    }

    guard("check-out", seed, () => {
      const plan = run("check-out", custody({ transition: "staged_to_held", quantity: q, uid_store: store }));
      const want = oracleCheckOut(st, { uid_booking: ORDER, path_source_item: ROW, quantity: q });
      // Exact, shortage included: past its booking's claims a check-out is short, today (a 400) and in the chain.
      count("check-out", "exact");
      compareExact("check-out", seed, plan.steps, plan.shortage, want, out);
    });

    guard("unprep", seed, () => {
      const journal = prepJournal(seed);
      const own = w.orderClaims.filter((c) => c.uid_booking === ORDER && c.path_source_item.join() === ROW.join()).reduce((n, c) => n + c.quantity, 0);
      if (own === 0) return;
      const n = Math.min(q, own);
      const plan = run("unprep", custody({ transition: "staged_to_committed", quantity: n, uid_store: store, journal: asChainJournal(journal, ORDER) }));
      const want = oracleUnprep(st, { uid_booking: ORDER, path_source_item: ROW, quantity: n, journal }, ruled);
      count("unprep", "exact");
      compareExact("unprep", seed, plan.steps, plan.shortage, { ...want, shortage: want.lineless }, out);
    });

    guard("check-out undo", seed, () => {
      const journal = checkOutJournal(seed);
      const plan = run("check-out undo", custody({ transition: "held_to_staged", quantity: q, uid_store: store, journal: asChainJournal(journal, ORDER) }));
      const want = oracleCheckOutUndo(st, { uid_booking: ORDER, uid_store: store, quantity: q, plan: w.plan, journal }, ruled);
      count("check-out undo", "exact");
      compareExact("check-out undo", seed, plan.steps, plan.shortage, want, out);
    });

    for (const [kind, transition, to] of [
      ["check-in undo", "ended_to_held", `booking:${ORDER}`],
      ["loss off ended", "ended_to_lost", null],
    ] as const) {
      guard(kind, seed, () => {
        const req = custody({ transition, quantity: q, uid_store: store, uid_record: transition === "ended_to_lost" ? fid("oos9") : null });
        const plan = run(kind, req);
        const args = { uid_booking: ORDER, uid_store: store, quantity: q, plan: w.plan, to };
        judge(kind, seed, plan.steps, plan.shortage, oracleOffEnded(st, args, ruled), () => oracleOffEnded(st, args), q);
      });
    }

    guard("adjustment_decrease", seed, () => {
      const plan = run("adjustment_decrease", { kind: "movement", code: "adjustment_decrease", quantity: q, uid_store: STORE_A });
      judge("adjustment_decrease", seed, plan.steps, plan.shortage, oracleDecrease(st, { quantity: q }, ruled), () => oracleDecrease(st, { quantity: q }), q);
    });

    guard("inbound receive", seed, () => {
      const named = r() < 0.3 ? ST2 : null;
      if (named === null && ARRIVAL[store] === null) {
        // Both refuse: a store with no default staging location needs a named landing.
        assertThrows(() => planStep(h, custody({ ladder: "inbound", line_type: "sale", uid_booking: BUY, quantity: q, uid_store: store })), CustodyChainError, "no default location");
        assertThrows(() => oracleReceive(st, { uid_store: store, quantity: q }), Error, "no inbox");
        return;
      }
      const plan = run("inbound receive", custody({ ladder: "inbound", line_type: "sale", uid_booking: BUY, quantity: q, uid_store: store, uid_location: named }));
      count("inbound receive", "exact");
      compareExact("inbound receive", seed, plan.steps, plan.shortage, oracleReceive(st, { uid_store: store, quantity: q, uid_location: named }), out);
    });

    guard("inbound put-away", seed, () => {
      const mine = w.received.find((x) => x.uid_booking === BUY);
      if (!mine) return;
      const n = Math.min(q, mine.claims.reduce((k, c) => k + c.quantity, 0));
      const plan = run("inbound put-away", custody({ ladder: "inbound", transition: "staged_to_held", uid_booking: BUY, quantity: n, uid_store: store }));
      count("inbound put-away", "exact");
      compareExact("inbound put-away", seed, plan.steps, plan.shortage, oraclePutAway(st, { uid_booking: BUY, quantity: n }, ruled), out);
    });

    guard("inbound send-back", seed, () => {
      const plan = run("inbound send-back", custody({ ladder: "inbound", transition: "held_to_ended", line_type: "sale", uid_booking: BUY, quantity: q, uid_store: store }));
      judge("inbound send-back", seed, plan.steps, plan.shortage, oracleDecrease(st, { quantity: q }, ruled), () => oracleDecrease(st, { quantity: q }), q);
    });

    // ── the record writers' moves off the shelves ──
    const recordMoves = [
      ["flag on", "flag", "unplaced", { from: null, to: "damaged" }, "in_place"],
      ["flag off", "flag", "flagged", { from: "damaged", to: null }, "in_place"],
      ["send_away unplaced", "send_away", "unplaced", { from: null, to: "damaged" }, null],
      ["send_away flagged", "send_away", "flagged", { from: "damaged", to: "damaged" }, null],
      ["write_off unplaced", "write_off", "unplaced", null, null],
      ["write_off flagged", "write_off", "flagged", { from: "damaged", to: null }, null],
    ] as const;
    for (const [kind, code, from, service, to] of recordMoves) {
      guard(kind, seed, () => {
        // A record's flagged units are few: ask for at most what it holds, and sometimes one more.
        const n = from === "flagged" ? Math.max(1, w.flagged.reduce((k, f) => k + f.quantity, 0) + (r() < 0.2 ? 1 : 0)) : q;
        const plan = run(kind, {
          kind: "movement",
          code,
          quantity: n,
          uid_store: store,
          uid_record: RECORD,
          service,
          // write_off leaves a shelf or the record: this is the shelf.
          ...(code === "write_off" ? { from: "locations" as const } : {}),
        });
        const args = { from, flagged: w.flagged, quantity: n, to };
        judge(kind, seed, plan.steps, plan.shortage, oracleRecordMove(st, args, ruled), () => oracleRecordMove(st, args), n);
      });
    }

    guard("return to service", seed, () => {
      if (ARRIVAL[store] === null) {
        assertThrows(
          () => planStep(h, { kind: "movement", code: "return_to_service", quantity: q, uid_store: store, uid_record: RECORD, service: { from: "damaged", to: null } }),
          CustodyChainError,
          "no default location",
        );
        return;
      }
      const plan = run("return to service", { kind: "movement", code: "return_to_service", quantity: q, uid_store: store, uid_record: RECORD, service: { from: "damaged", to: null } });
      count("return to service", "exact");
      compareExact("return to service", seed, plan.steps, plan.shortage, oracleReturnToService(st, { uid_store: store, quantity: q }), out);
    });

    guard("transfer", seed, () => {
      const from = LOCATIONS[Math.floor(r() * LOCATIONS.length)].uid;
      const to = LOCATIONS[Math.floor(r() * LOCATIONS.length)].uid;
      const n = 1 + Math.floor(r() * 4);
      const plan = run("transfer", { kind: "movement", code: "transfer", quantity: n, uid_store: store, uid_location: from, uid_location_to: to });
      const args = { from, to, quantity: n };
      judge("transfer", seed, plan.steps, plan.shortage, oracleTransfer(st, args, ruled), () => oracleTransfer(st, args), n);
    });

    guard("restage", seed, () => {
      const mine = w.orderClaims.filter((c) => c.uid_booking === ORDER && c.path_source_item.join() === ROW.join());
      if (mine.length === 0) return;
      const from = mine[Math.floor(r() * mine.length)].uid_location;
      const to = r() < 0.5 ? ST : ST2;
      const n = 1 + Math.floor(r() * 3);
      const restage = { ladder: "outbound" as const, uid_booking: ORDER, path_source_item: ROW };
      const plan = run("restage", { kind: "movement", code: "transfer", quantity: n, uid_store: store, uid_location: from, uid_location_to: to, restage });
      const want = oracleTransfer(st, { from, to, quantity: n, restage: { ...restage, claims: w.orderClaims } });
      if (want.shortage > 0) {
        // Today refuses; the chain moves what the row holds there and no more, and releases nothing.
        count("restage", "beyond");
        const held = mine.filter((c) => c.uid_location === from).reduce((k, c) => k + c.quantity, 0);
        if (plan.shortage !== n - held || plan.steps.some((x) => x.release)) out.push({ kind: "restage", seed, detail: `short ${plan.shortage}, held ${held}` });
        return;
      }
      count("restage", "exact");
      compareExact("restage", seed, plan.steps, plan.shortage, want, out);
    });
  }
  return { out, counts };
}

const report = (out: readonly Divergence[]): string => {
  const byKind = new Map<string, Divergence[]>();
  for (const d of out) byKind.set(d.kind, [...(byKind.get(d.kind) ?? []), d]);
  return [...byKind].map(([k, ds]) => `${k}: ${ds.length}\n  ${ds.slice(0, 3).map((d) => `#${d.seed} ${d.detail}`).join("\n  ")}`).join("\n");
};

Deno.test("custody chain sweep - planStep reproduces today's pickers, with the owner's rulings as named exceptions", () => {
  const { out, counts } = sweep();
  assertEquals(out.length, 0, report(out));
  // A floor per kind, so a generator that stopped reaching a step cannot read as clean.
  const floors: Record<string, { exact: number; beyond: number }> = {
    "prep plain": { exact: 250, beyond: 20 },
    "prep named": { exact: 250, beyond: 20 },
    "prep in_place": { exact: 250, beyond: 20 },
    "check-out": { exact: 350, beyond: 0 },
    "unprep": { exact: 120, beyond: 0 },
    "check-out undo": { exact: 350, beyond: 0 },
    "check-in undo": { exact: 250, beyond: 20 },
    "loss off ended": { exact: 250, beyond: 20 },
    "adjustment_decrease": { exact: 250, beyond: 20 },
    "inbound receive": { exact: 300, beyond: 0 },
    "inbound put-away": { exact: 150, beyond: 0 },
    "inbound send-back": { exact: 250, beyond: 20 },
    "flag on": { exact: 300, beyond: 20 },
    "flag off": { exact: 200, beyond: 120 },
    "send_away unplaced": { exact: 300, beyond: 20 },
    "send_away flagged": { exact: 200, beyond: 120 },
    "write_off unplaced": { exact: 300, beyond: 20 },
    "write_off flagged": { exact: 200, beyond: 120 },
    "return to service": { exact: 300, beyond: 0 },
    "transfer": { exact: 140, beyond: 180 },
    "restage": { exact: 80, beyond: 50 },
  };

  for (const [kind, floor] of Object.entries(floors)) {
    const c = counts[kind] ?? { exact: 0, beyond: 0 };
    assert(c.exact >= floor.exact && c.beyond >= floor.beyond, `${kind}: ${JSON.stringify(c)} under the floor ${JSON.stringify(floor)}`);
  }
  assertEquals(Object.keys(counts).sort(), Object.keys(floors).sort());
});

Deno.test("custody chain sweep - every named exception is load-bearing: with it off, the chain and the oracle disagree", () => {
  // An exception that no case needs any more has outlived its reason.
  assertEquals(Object.keys(RULED).sort(), [...RULED_KEYS].sort());
  for (const off of RULED_KEYS) {
    assert(sweep(off).out.length > 0, `${off}: turned off, the sweep still agrees, so nothing needs it`);
  }
});
