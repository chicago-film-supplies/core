/**
 * **Today's api pickers, frozen as the oracle for the custody chain's sweep**
 * (api-cloudrun one-allocator plan, Phase A proof; `tests/custody-chain-sweep.test.ts`).
 *
 * Pure copies, taken 2026-12-17 from api-cloudrun's local branch
 * shelf-free-count (the R5 interim; several of these files exist only there,
 * so they are named in plain text, not cited), of the location decisions the
 * api's custody levers make for a COUNTED product:
 *
 * - `allocateOutbound` / `allocateInbound` — src/lib/bookingMovements.ts;
 * - `drawFromSites`, `journalReturnSites`, `fillReturnSites`, `shelfNear`,
 *   `pairLines`, `liveUnflagged` — src/lib/stagingCustody.ts;
 * - `ridesForDraw`, `drawAfterRides`, `withReceivedDrawable` — src/lib/putAwayRider.ts;
 * - `owedUnpreps` — src/lib/decreaseUnprep.ts;
 * - `defaultAllocations` — src/lib/movementBuild.ts;
 * - the composites (`oraclePrep`, `oracleCheckOut`, …) — the branches of
 *   `stagingParts` and `allocationsForTransition` (src/services/bookings.ts)
 *   and `inboundStepLines` (src/lib/inboundPlacement.ts) that choose
 *   locations, with the api's context replaced by plain arguments.
 *
 * 🔴 **Never edit this to make a test pass** (`core-testing` skill, *Frozen
 * oracles*). An answer the owner changed on purpose is a {@link Ruling} option,
 * hand-written and named, applied by the sweep: `top_up` (2026-12-17, a short
 * first-try list tops up rather than re-allocating the whole quantity),
 * `free_first` (ruling 1, 2026-12-16: free units across the store before any
 * claim), `rider_in_place` (ruling 2: a received unit a step takes is put away
 * where it stands) and `s2_in_place` (shelf-free-count S2). Two options fix
 * TODAY'S DEFECTS (`location_once`, `fallback_per_store`), and two are the
 * owner's answers to the sweep (`undo_top_up`, `own_shelf_first`). With every option
 * off, each composite is today's behaviour.
 *
 * Moves are plain `{ from, to, quantity }` with location uids (`null`: the end
 * is not a location), so the sweep compares them without the chain's types.
 */
import type { StoreBreakdownEntry } from "../../src/schemas/mod.ts";
import { locationRole } from "../../src/schemas/mod.ts";
import { allocateBookingToStores, compareShelves, freeBreakdown, placeShelf } from "../../src/utils/allocation.ts";
import { planDecreaseUnpreps, type StagedClaim } from "../../src/utils/journal.ts";

/** Units at one location. */
export interface Site {
  uid_location: string;
  quantity: number;
}

/** One line, by location uid. */
export interface Move {
  from: string | null;
  to: string | null;
  quantity: number;
}

/** A release the oracle expects: another booking's step, in place. */
export interface OracleRelease {
  code: "unprep" | "put_away";
  uid_booking: string;
  path_source_item: string[];
  moves: Move[];
}

/** What a composite answers. */
export interface OracleAnswer {
  moves: Move[];
  releases: OracleRelease[];
  /** Units today's picker could not place (a 400 today, after the clamp). */
  shortage: number;
}

/** The owner's deliberate changes, each off by default. */
export interface Ruling {
  /**
   * Owner, 2026-12-17: a short first-try list (named, arrival, plan) TOPS UP
   * from the allocator instead of re-allocating the whole quantity. The rest is
   * ranked once, on the free base, before any of it is drawn.
   */
  top_up?: boolean;
  /** Ruling 1 (2026-12-16): a step draws FREE units across the store before any booking's claims (no received or prepped unit in the ranking base). */
  free_first?: boolean;
  /** Ruling 2 (2026-12-16): a received unit a step takes is put away IN PLACE, and taken from where it stood. */
  rider_in_place?: boolean;
  /**
   * TODAY'S DEFECT, not a ruling: `allocateOutbound`'s first-try list caps each
   * entry at its location's free units on its own, so a named location that is
   * also a plan entry (or two plan entries at one location) draws those units
   * twice, and the ledger's non-negative check then refuses the save. On: a
   * location's free units are handed out once across the list.
   */
  location_once?: boolean;
  /** shelf-free-count S2 (owner, 2026-12-15): put-away of a received claim already on a storage shelf stays where it stands. */
  s2_in_place?: boolean;
  /**
   * TODAY'S DEFECT, not a ruling: an un-prep sends every staged unit the
   * journal cannot place to `placeShelf` in the store of the LAST staging site
   * drawn, so a row with claims in two stores moves units between stores. On:
   * each unit to `placeShelf` in its own store.
   */
  fallback_per_store?: boolean;
  /**
   * Owner, 2026-12-17 (after the sweep): a check-out undo the journal cannot
   * fully place TOPS UP — the journal's sites, then `placeShelf` in the store —
   * instead of re-placing the WHOLE quantity on the booking's plan entries,
   * then `placeShelf` (today). The top-up ruling extended to undos; a plan
   * entry is no landing.
   */
  undo_top_up?: boolean;
  /**
   * Owner, 2026-12-17 (after the sweep): an un-prep or a put-away of PART of
   * a row takes its claims on a storage shelf before its staged ones — the
   * order a check-out takes them in — instead of the claims' stored order
   * (today). For these two steps a shelf claim moves nothing (in place), so the
   * chain's order releases the units that need no move first.
   */
  own_shelf_first?: boolean;
}

/** A plain journal movement, newest first, as the api reads it per row. */
export interface JournalMovement {
  code: string;
  lines: Move[];
}

/** One received booking (a purchase), oldest first. */
export interface Received {
  uid_booking: string;
  claims: StagedClaim[];
}

// ── Copied primitives ───────────────────────────────────────────────

const sum = (xs: ReadonlyArray<{ quantity: number }>): number => xs.reduce((n, x) => n + x.quantity, 0);
const rowKey = (p: readonly string[]): string => p.join("/");

/** `liveUnflagged`: each location's units less its out-of-service ones. */
export function liveUnflagged(breakdown: readonly StoreBreakdownEntry[]): Map<string, number> {
  const live = new Map<string, number>();
  for (const s of breakdown) {
    for (const l of s.locations) {
      const q = Math.max(0, l.quantity - (l.quantity_out_of_service ?? 0));
      if (q > 0) live.set(l.uid_location, (live.get(l.uid_location) ?? 0) + q);
    }
  }
  return live;
}

/** `withReceivedDrawable`: `quantity_staged` less the given claims, so `freeBreakdown` gives them back. */
export function withDrawable(breakdown: readonly StoreBreakdownEntry[], claims: readonly StagedClaim[]): StoreBreakdownEntry[] {
  if (claims.length === 0) return [...breakdown];
  const back = new Map<string, number>();
  for (const c of claims) back.set(c.uid_location, (back.get(c.uid_location) ?? 0) + c.quantity);
  return breakdown.map((s) => ({
    ...s,
    locations: s.locations.map((l) =>
      l.quantity_staged === undefined || !back.has(l.uid_location)
        ? l
        : { ...l, quantity_staged: Math.max(0, l.quantity_staged - back.get(l.uid_location)!) }
    ),
  }));
}

/** `freeBreakdown` less what an earlier draw took (the `top_up` ruling's second pass). */
function minus(breakdown: readonly StoreBreakdownEntry[], taken: readonly Site[]): StoreBreakdownEntry[] {
  const t = new Map<string, number>();
  for (const a of taken) t.set(a.uid_location, (t.get(a.uid_location) ?? 0) + a.quantity);
  return breakdown.map((s) => {
    const locations = s.locations.map((l) => ({ ...l, quantity: Math.max(0, l.quantity - (t.get(l.uid_location) ?? 0)) }));
    return { ...s, locations, quantity: sum(locations) };
  });
}

function mergeSites(sites: readonly Site[]): Site[] {
  const out: Site[] = [];
  for (const s of sites) {
    if (s.quantity <= 0) continue;
    const f = out.find((o) => o.uid_location === s.uid_location);
    if (f) f.quantity += s.quantity;
    else out.push({ ...s });
  }
  return out;
}

/**
 * `allocateOutbound`: the first-try list capped at each location's free units,
 * else the WHOLE quantity re-allocated over the free base (`top_up`: the rest
 * only). `base` is the breakdown BEFORE `freeBreakdown`.
 */
export function allocateOutbound(
  firsts: readonly Site[],
  base: readonly StoreBreakdownEntry[],
  quantity: number,
  ruling: Ruling = {},
): { allocations: Site[]; shortage: number } {
  const drawable = freeBreakdown(base);
  const live = new Map<string, number>();
  for (const s of drawable) for (const l of s.locations) if (l.quantity > 0) live.set(l.uid_location, (live.get(l.uid_location) ?? 0) + l.quantity);
  if (quantity <= 0) return { allocations: [], shortage: 0 };
  const fromFirst: Site[] = [];
  let remaining = quantity;
  for (const f of firsts) {
    if (remaining <= 0) break;
    const used = ruling.location_once ? sum(fromFirst.filter((a) => a.uid_location === f.uid_location)) : 0;
    const take = Math.min(remaining, f.quantity, (live.get(f.uid_location) ?? 0) - used);
    if (take > 0) {
      fromFirst.push({ uid_location: f.uid_location, quantity: take });
      remaining -= take;
    }
  }
  if (remaining === 0) return { allocations: mergeSites(fromFirst), shortage: 0 };
  if (ruling.top_up) {
    // The rest in the allocator's order, RANKED ONCE on the free base (a tier
    // list is ordered before any of it is drawn), each location less what the
    // first-try list already took there.
    const left = minus(drawable, fromFirst);
    const rest: Site[] = [];
    const stores = [...drawable].sort((a, b) => Number(b.default) - Number(a.default) || a.name.localeCompare(b.name));
    for (const s of stores) {
      for (const l of [...s.locations].sort(compareShelves)) {
        if (remaining <= 0) break;
        const have = left.flatMap((x) => x.locations).find((x) => x.uid_location === l.uid_location)?.quantity ?? 0;
        const take = Math.min(remaining, have);
        if (take > 0) rest.push({ uid_location: l.uid_location, quantity: take });
        remaining -= take;
      }
    }
    return { allocations: mergeSites([...fromFirst, ...rest]), shortage: remaining };
  }
  const { stores, shortage } = allocateBookingToStores(drawable, quantity);
  return { allocations: stores.flatMap((s) => s.locations.map((l) => ({ uid_location: l.uid_location, quantity: l.quantity }))), shortage };
}

/** `allocateInbound`: the plan entries, then the rest on `placeShelf` in `uidStore`. */
export function allocateInbound(plan: readonly Site[], breakdown: readonly StoreBreakdownEntry[], quantity: number, uidStore: string): Site[] | null {
  if (quantity <= 0) return [];
  const out: Site[] = [];
  let remaining = quantity;
  for (const p of plan) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, p.quantity);
    if (take > 0) {
      out.push({ uid_location: p.uid_location, quantity: take });
      remaining -= take;
    }
  }
  if (remaining === 0 && out.length > 0) return out;
  const fallback = placeShelf(breakdown, uidStore);
  if (fallback === null) return null;
  const existing = out.find((a) => a.uid_location === fallback);
  if (existing) existing.quantity += remaining;
  else out.push({ uid_location: fallback, quantity: remaining });
  return out;
}

/** `drawFromSites`: claims in order, each capped by what its location still holds. */
export function drawFromSites(sites: readonly Site[], live: ReadonlyMap<string, number>, quantity: number, used: Map<string, number> = new Map()): Site[] {
  const out: Site[] = [];
  let left = quantity;
  for (const site of sites) {
    if (left <= 0) break;
    const room = (live.get(site.uid_location) ?? 0) - (used.get(site.uid_location) ?? 0);
    const take = Math.min(left, site.quantity, room);
    if (take <= 0) continue;
    const prev = out.find((a) => a.uid_location === site.uid_location);
    if (prev) prev.quantity += take;
    else out.push({ uid_location: site.uid_location, quantity: take });
    used.set(site.uid_location, (used.get(site.uid_location) ?? 0) + take);
    left -= take;
  }
  return out;
}

/**
 * `journalReturnSites`: the net of a row's forward lines (`from`) less its undo
 * lines (`to`) per location, the location seen in the newest forward movement
 * first. `journal` is NEWEST FIRST.
 */
export function journalReturnSites(journal: readonly JournalMovement[], forward: readonly string[], undo: readonly string[]): Site[] {
  const net = new Map<string, number>();
  const lastSeen = new Map<string, number>();
  journal.forEach((m, i) => {
    const rank = journal.length - i;
    const isForward = forward.includes(m.code);
    if (!isForward && !undo.includes(m.code)) return;
    for (const l of m.lines) {
      const end = isForward ? l.from : l.to;
      if (end === null) continue;
      net.set(end, (net.get(end) ?? 0) + (isForward ? l.quantity : -l.quantity));
      if (isForward) lastSeen.set(end, Math.max(lastSeen.get(end) ?? 0, rank));
    }
  });
  return [...net].filter(([, q]) => q > 0)
    .sort(([a], [b]) => (lastSeen.get(b) ?? 0) - (lastSeen.get(a) ?? 0))
    .map(([uid_location, quantity]) => ({ uid_location, quantity }));
}

/** `fillReturnSites`: sites capped at `quantity`, the rest on `fallback`, or `null` without one. */
export function fillReturnSites(sites: readonly Site[], quantity: number, fallback: string | null): Site[] | null {
  const out: Site[] = [];
  let left = quantity;
  for (const s of sites) {
    if (left <= 0) break;
    const take = Math.min(left, s.quantity);
    out.push({ uid_location: s.uid_location, quantity: take });
    left -= take;
  }
  if (left > 0) {
    if (fallback === null) return null;
    const existing = out.find((a) => a.uid_location === fallback);
    if (existing) existing.quantity += left;
    else out.push({ uid_location: fallback, quantity: left });
  }
  return out;
}

/** `shelfNear`: `placeShelf` in the store `uidLocation` stands in. */
export function shelfNear(breakdown: readonly StoreBreakdownEntry[], uidLocation: string): string | null {
  const store = breakdown.find((s) => s.locations.some((l) => l.uid_location === uidLocation));
  return store ? placeShelf(breakdown, store.uid_store) : null;
}

/** `pairLines`: two equal-total lists paired greedily into `from → to` moves. */
export function pairLines(sources: readonly Site[], destinations: readonly Site[]): Move[] {
  const src = sources.map((a) => ({ ...a }));
  const dst = destinations.map((a) => ({ ...a }));
  const out: Move[] = [];
  let i = 0;
  let j = 0;
  while (i < src.length && j < dst.length) {
    const q = Math.min(src[i].quantity, dst[j].quantity);
    if (q > 0) out.push({ from: src[i].uid_location, to: dst[j].uid_location, quantity: q });
    src[i].quantity -= q;
    dst[j].quantity -= q;
    if (src[i].quantity === 0) i++;
    if (dst[j].quantity === 0) j++;
  }
  return out;
}

const roleIn = (breakdown: readonly StoreBreakdownEntry[], uid: string): "staging" | "storage" => {
  const l = breakdown.flatMap((s) => s.locations).find((x) => x.uid_location === uid);
  return l ? locationRole(l) : "storage";
};

// ── The put-away rider ──────────────────────────────────────────────

/** `ridesForDraw` + `drawAfterRides` (+ `landing`): received units a draw takes, put away first. */
function ride(
  draw: readonly Site[],
  breakdown: readonly StoreBreakdownEntry[],
  orderClaims: readonly StagedClaim[],
  received: readonly Received[],
  ruling: Ruling,
): { draw: Site[]; releases: OracleRelease[] } {
  const live = liveUnflagged(breakdown);
  const claimed = new Map<string, number>();
  for (const c of orderClaims) claimed.set(c.uid_location, (claimed.get(c.uid_location) ?? 0) + c.quantity);
  const releases: OracleRelease[] = [];
  const at = (sites: readonly { uid_location: string; quantity: number }[], uid: string) => sum(sites.filter((s) => s.uid_location === uid));
  let after: Site[] = [...draw];
  for (const uid of new Set(draw.map((d) => d.uid_location))) {
    const waiting = received.reduce((n, r) => n + at(r.claims, uid), 0);
    if (waiting === 0) continue;
    const free = Math.max(0, (live.get(uid) ?? 0) - (claimed.get(uid) ?? 0) - waiting);
    let left = Math.min(waiting, at(draw, uid) - free);
    for (const r of received) {
      const cs = r.claims.filter((c) => c.uid_location === uid).sort((a, b) => rowKey(a.path_source_item).localeCompare(rowKey(b.path_source_item)));
      for (const c of cs) {
        if (left <= 0) break;
        const take = Math.min(left, c.quantity);
        const to = ruling.rider_in_place ? uid : shelfNear(breakdown, uid) ?? uid;
        const found = releases.find((x) => x.uid_booking === r.uid_booking && rowKey(x.path_source_item) === rowKey(c.path_source_item));
        const move = { from: uid, to, quantity: take };
        if (found) found.moves.push(move);
        else releases.push({ code: "put_away", uid_booking: r.uid_booking, path_source_item: [...c.path_source_item], moves: [move] });
        after = mergeSites([...after, { uid_location: uid, quantity: -take }, { uid_location: to, quantity: take }]);
        left -= take;
      }
    }
  }
  return { draw: mergeSites(after), releases };
}

// ── The one decrease rule ───────────────────────────────────────────

/**
 * `owedUnpreps`: after a draw, each location left holding more staged and
 * flagged units than units has the excess of ORDER claims un-prepped in place,
 * the request's own booking first.
 */
function owedUnpreps(breakdown: readonly StoreBreakdownEntry[], draw: readonly Site[], orderClaims: readonly StagedClaim[], own: string): OracleRelease[] {
  const out: OracleRelease[] = [];
  for (const s of breakdown) {
    for (const l of s.locations) {
      const after = l.quantity - sum(draw.filter((d) => d.uid_location === l.uid_location));
      let left = (l.quantity_staged ?? 0) + (l.quantity_out_of_service ?? 0) - after;
      for (const pool of [orderClaims.filter((c) => c.uid_booking === own), orderClaims.filter((c) => c.uid_booking !== own)]) {
        if (left <= 0) break;
        const plan = planDecreaseUnpreps({ quantity: left, free: 0, claims: pool, uid_location: l.uid_location });
        for (const u of plan.unpreps) {
          const found = out.find((x) => x.uid_booking === u.uid_booking && rowKey(x.path_source_item) === rowKey(u.path_source_item));
          const move = { from: u.uid_location, to: u.uid_location, quantity: u.quantity };
          if (found) found.moves.push(move);
          else out.push({ code: "unprep", uid_booking: u.uid_booking, path_source_item: [...u.path_source_item], moves: [move] });
        }
        left = plan.beyond;
      }
    }
  }
  return out;
}

// ── The composites ──────────────────────────────────────────────────

/** What every composite reads. */
export interface OracleState {
  breakdown: StoreBreakdownEntry[];
  /** Outbound (order) claims, every booking. */
  orderClaims: StagedClaim[];
  /** Inbound (received) claims, by purchase, oldest purchase first. */
  received: Received[];
  /** `uid_store` → the store's default staging (arrival) location. */
  arrival: Record<string, string | null>;
}

/** Shelves a draw takes off, as moves to `to` (a booking or nowhere). */
const toEnd = (sites: readonly Site[], to: string | null): Move[] => sites.map((s) => ({ from: s.uid_location, to, quantity: s.quantity }));

/**
 * An outbound prep (`stagingParts`, the counted arm, no missed trip): the named
 * location first, the booking's plan entries, then free units (received ones
 * given back while the rider stands), each received unit taken put away first;
 * to the named location, the store's staging default, or in place.
 */
export function oraclePrep(
  st: OracleState,
  req: { uid_booking: string; uid_store: string; quantity: number; plan: Site[]; uid_location?: string | null; in_place?: boolean },
  ruling: Ruling = {},
): OracleAnswer {
  const arrival = st.arrival[req.uid_store] ?? null;
  const arrivalStaging = arrival !== null && roleIn(st.breakdown, arrival) === "staging";
  const dest = req.in_place ? null : req.uid_location ?? (arrivalStaging ? arrival : null);
  const firsts = req.uid_location && !req.in_place ? [{ uid_location: req.uid_location, quantity: req.quantity }] : [];
  const receivedClaims = st.received.flatMap((r) => r.claims);
  const base = ruling.free_first ? st.breakdown : withDrawable(st.breakdown, receivedClaims);
  const drawn = allocateOutbound([...firsts, ...req.plan], base, req.quantity, ruling);
  const own = st.orderClaims.filter((c) => c.uid_booking === req.uid_booking);
  const others = st.orderClaims.filter((c) => c.uid_booking !== req.uid_booking);
  const rode = ride(drawn.allocations, st.breakdown, [...own, ...others], st.received, ruling);
  return { moves: rode.draw.map((s) => ({ from: s.uid_location, to: dest ?? s.uid_location, quantity: s.quantity })), releases: rode.releases, shortage: drawn.shortage };
}

/** A check-out off `staged` (`stagingParts`, counted): the row's claims shelf first, then the booking's other rows'. */
export function oracleCheckOut(st: OracleState, req: { uid_booking: string; path_source_item: string[]; quantity: number }): OracleAnswer {
  const live = liveUnflagged(st.breakdown);
  const mine = st.orderClaims.filter((c) => c.uid_booking === req.uid_booking);
  const role = (uid: string) => roleIn(st.breakdown, uid);
  const own = mine.filter((c) => rowKey(c.path_source_item) === rowKey(req.path_source_item))
    .sort((a, b) => Number(role(a.uid_location) === "staging") - Number(role(b.uid_location) === "staging"));
  const otherRows = mine.filter((c) => rowKey(c.path_source_item) !== rowKey(req.path_source_item))
    .sort((a, b) => rowKey(a.path_source_item).localeCompare(rowKey(b.path_source_item)));
  const used = new Map<string, number>();
  const fromOwn = drawFromSites(own, live, req.quantity, used);
  const fromOthers = drawFromSites(otherRows, live, req.quantity - sum(fromOwn), used);
  const taken = mergeSites([...fromOwn, ...fromOthers]);
  return { moves: toEnd(taken, `booking:${req.uid_booking}`), releases: [], shortage: req.quantity - sum(taken) };
}

/**
 * An un-prep of the row's own claims (`stagingParts`, counted): shelf claims in
 * place; staged ones back to the row's own preps' MOVED-line sources that are
 * not staging, newest first, then `placeShelf` in the staging location's store.
 * Units beyond the row's claims are lineless (a historical prep).
 */
export function oracleUnprep(
  st: OracleState,
  req: { uid_booking: string; path_source_item: string[]; quantity: number; journal: JournalMovement[] },
  ruling: Ruling = {},
): OracleAnswer & { lineless: number } {
  const live = liveUnflagged(st.breakdown);
  const role = (uid: string) => roleIn(st.breakdown, uid);
  const own = st.orderClaims.filter((c) => c.uid_booking === req.uid_booking && rowKey(c.path_source_item) === rowKey(req.path_source_item));
  if (ruling.own_shelf_first) own.sort((a, b) => Number(role(a.uid_location) === "staging") - Number(role(b.uid_location) === "staging"));
  const sources = drawFromSites(own, live, req.quantity);
  const staged = sources.filter((s) => role(s.uid_location) === "staging");
  const moves: Move[] = sources.filter((s) => role(s.uid_location) !== "staging").map((s) => ({ from: s.uid_location, to: s.uid_location, quantity: s.quantity }));
  if (sum(staged) > 0) {
    const moved = req.journal.map((m) => ({ ...m, lines: m.lines.filter((l) => l.from !== l.to) }));
    const sites = journalReturnSites(moved, ["prep"], ["unprep"]).filter((s) => role(s.uid_location) !== "staging");
    if (ruling.fallback_per_store) {
      // The journal's sites first, then each unit onto placeShelf in its own store.
      const queue = sites.map((x) => ({ ...x }));
      for (const piece of staged) {
        let left = piece.quantity;
        for (const site of queue) {
          const q = Math.min(left, site.quantity);
          if (q <= 0) continue;
          moves.push({ from: piece.uid_location, to: site.uid_location, quantity: q });
          site.quantity -= q;
          left -= q;
        }
        if (left > 0) moves.push({ from: piece.uid_location, to: shelfNear(st.breakdown, piece.uid_location), quantity: left });
      }
    } else {
      const dests = fillReturnSites(sites, sum(staged), shelfNear(st.breakdown, staged[staged.length - 1].uid_location));
      if (dests === null) throw new Error("oracle: no storage location to unprep onto");
      moves.push(...pairLines(staged, dests));
    }
  }
  return { moves, releases: [], shortage: 0, lineless: req.quantity - sum(sources) };
}

/** A check-out undo (`stagingParts`): the row's check-outs' sources by the journal, else WHOLLY `allocateInbound`. */
export function oracleCheckOutUndo(
  st: OracleState,
  req: { uid_booking: string; uid_store: string; quantity: number; plan: Site[]; journal: JournalMovement[] },
  ruling: Ruling = {},
): OracleAnswer {
  const sites = journalReturnSites(req.journal, ["check_out"], ["check_out_undo"]);
  if (ruling.undo_top_up) {
    const placed = fillReturnSites(sites, req.quantity, placeShelf(st.breakdown, req.uid_store));
    if (placed === null) throw new Error("oracle: nowhere to return to");
    return { moves: placed.map((s) => ({ from: `booking:${req.uid_booking}`, to: s.uid_location, quantity: s.quantity })), releases: [], shortage: 0 };
  }
  const fromJournal = fillReturnSites(sites, req.quantity, null);
  const landed = fromJournal ?? allocateInbound(req.plan, st.breakdown, req.quantity, req.uid_store);
  if (landed === null) throw new Error("oracle: nowhere to return to");
  return { moves: landed.map((s) => ({ from: `booking:${req.uid_booking}`, to: s.uid_location, quantity: s.quantity })), releases: [], shortage: 0 };
}

/**
 * A step off `ended` that takes units off a shelf (`allocationsForTransition`:
 * a check-in undo, a flag): the arrival location first, the plan entries, then
 * the allocator over every in-service unit but the RECEIVED ones (order claims
 * given back, `decreaseBase`), and the one decrease rule's un-preps after.
 */
export function oracleOffEnded(
  st: OracleState,
  req: { uid_booking: string; uid_store: string; quantity: number; plan: Site[]; to: string | null },
  ruling: Ruling = {},
): OracleAnswer {
  const arrival = st.arrival[req.uid_store] ?? null;
  const firsts = arrival ? [{ uid_location: arrival, quantity: req.quantity }, ...req.plan] : req.plan;
  const base = ruling.free_first ? st.breakdown : withDrawable(st.breakdown, st.orderClaims);
  const drawn = allocateOutbound(firsts, base, req.quantity, ruling);
  return {
    moves: toEnd(drawn.allocations, req.to),
    releases: owedUnpreps(st.breakdown, drawn.allocations, st.orderClaims, req.uid_booking),
    shortage: drawn.shortage,
  };
}

/** A decrease with no booking (`defaultAllocations`): the allocator over unflagged units (free units under `free_first`). */
export function oracleDecrease(st: OracleState, req: { quantity: number }, ruling: Ruling = {}): OracleAnswer {
  const base = ruling.free_first
    ? freeBreakdown(st.breakdown)
    : st.breakdown.map((s) => {
      const locations = s.locations.map((l) => ({ ...l, quantity: Math.max(0, l.quantity - (l.quantity_out_of_service ?? 0)) }));
      return { ...s, locations, quantity: sum(locations) };
    });
  const { stores, shortage } = allocateBookingToStores(base, req.quantity);
  const sites = stores.flatMap((s) => s.locations.map((l) => ({ uid_location: l.uid_location, quantity: l.quantity })));
  return { moves: toEnd(sites, null), releases: ruling.free_first ? [] : owedUnpreps(st.breakdown, sites, st.orderClaims, ""), shortage };
}

/** An inbound receipt (`inboundStepLines`, `purchase`): the named location, else the store's default staging location. */
export function oracleReceive(st: OracleState, req: { uid_store: string; quantity: number; uid_location?: string | null }): OracleAnswer {
  const to = req.uid_location ?? st.arrival[req.uid_store] ?? null;
  if (to === null) throw new Error("oracle: no inbox");
  return { moves: [{ from: null, to, quantity: req.quantity }], releases: [], shortage: 0 };
}

/** An inbound put-away (`inboundStepLines`, `put_away`): the purchase's claims, each onto `shelfNear` its site. */
export function oraclePutAway(st: OracleState, req: { uid_booking: string; quantity: number }, ruling: Ruling = {}): OracleAnswer {
  const claims = [...(st.received.find((r) => r.uid_booking === req.uid_booking)?.claims ?? [])];
  if (ruling.own_shelf_first) claims.sort((a, b) => Number(roleIn(st.breakdown, a.uid_location) === "staging") - Number(roleIn(st.breakdown, b.uid_location) === "staging"));
  const from = fillReturnSites(claims, req.quantity, null);
  if (from === null) return { moves: [], releases: [], shortage: req.quantity - sum(claims) };
  const stays = (uid: string) => ruling.s2_in_place && roleIn(st.breakdown, uid) !== "staging";
  const to = from.map((s) => ({ uid_location: stays(s.uid_location) ? s.uid_location : shelfNear(st.breakdown, s.uid_location) ?? s.uid_location, quantity: s.quantity }));
  return { moves: pairLines(from, to), releases: [], shortage: 0 };
}

// ── The record writers and store transfers (frozen 2026-12-17) ───────
//
// Copied from the same branch: `allocateUnflagged` and `takeFlagged`
// (src/lib/serviceFlag.ts), the move table of `updateOutOfServiceRecord`
// (src/services/outOfService.ts: `unplaced>flagged` and `flagged>returned_to_service`
// as a `flag` in place, `>away` as a `send_away` to the record, `>written_off`
// off the shelf, `away>returned_to_service` onto `recordArrival`), and
// `createStoreTransfer`'s line guards (src/services/storeTransfers.ts). Today
// each refuses (a 400) rather than placing part; the composites report that as
// a shortage of the whole quantity, and place nothing.

/**
 * `allocateUnflagged`: shelves holding unflagged units, the default store
 * first, then by name; within a store `compareShelves` on the unflagged count.
 * A staged unit is unflagged, so today it is drawn like a free one.
 * `free_first` (ruling 1): free units only.
 */
export function allocateUnflagged(breakdown: readonly StoreBreakdownEntry[], quantity: number, ruling: Ruling = {}): { sites: Site[]; shortage: number } {
  const base = ruling.free_first ? freeBreakdown(breakdown) : breakdown.map((s) => ({
    ...s,
    locations: s.locations.map((l) => ({ ...l, quantity: Math.max(0, l.quantity - (l.quantity_out_of_service ?? 0)) })),
  }));
  const stores = [...base].sort((a, b) => a.default === b.default ? a.name.localeCompare(b.name) : a.default ? -1 : 1);
  const sites: Site[] = [];
  let left = quantity;
  for (const store of stores) {
    for (const loc of [...store.locations].sort(compareShelves)) {
      if (left === 0) break;
      const take = Math.min(loc.quantity, left);
      if (take <= 0) continue;
      sites.push({ uid_location: loc.uid_location, quantity: take });
      left -= take;
    }
  }
  return left > 0 ? { sites: [], shortage: quantity } : { sites, shortage: 0 };
}

/** `takeFlagged`: a record's flagged shelves in journal (insertion) order; short is a 400. */
export function takeFlagged(shelves: readonly Site[], quantity: number): { sites: Site[]; shortage: number } {
  const sites: Site[] = [];
  let left = quantity;
  for (const s of shelves) {
    if (left === 0) break;
    const take = Math.min(s.quantity, left);
    sites.push({ uid_location: s.uid_location, quantity: take });
    left -= take;
  }
  return left > 0 ? { sites: [], shortage: quantity } : { sites, shortage: 0 };
}

/** A record move off the shelves: `unplaced` units by `allocateUnflagged`, `flagged` ones by `takeFlagged`; to `"in_place"` (a flag), or off the shelf. */
export function oracleRecordMove(
  st: OracleState,
  req: { from: "unplaced" | "flagged"; flagged: readonly Site[]; quantity: number; to: "in_place" | null },
  ruling: Ruling = {},
): OracleAnswer {
  const { sites, shortage } = req.from === "unplaced" ? allocateUnflagged(st.breakdown, req.quantity, ruling) : takeFlagged(req.flagged, req.quantity);
  const moves = sites.map((s) => ({ from: s.uid_location, to: req.to === "in_place" ? s.uid_location : null, quantity: s.quantity }));
  return { moves, releases: [], shortage };
}

/** `away>returned_to_service`: the record's units onto `recordArrival`, the default staging location of the store they left. */
export function oracleReturnToService(st: OracleState, req: { uid_store: string; quantity: number }): OracleAnswer {
  const to = st.arrival[req.uid_store] ?? null;
  if (to === null) throw new Error("oracle: no arrival location");
  return { moves: [{ from: null, to, quantity: req.quantity }], releases: [], shortage: 0 };
}

/**
 * `createStoreTransfer`, one line: an ordinary line moves units off `from` if
 * they are unflagged there and, out of a STAGING location holding claims, free
 * (today a storage shelf's claims are not consulted); a restage line moves its
 * row's own claim there. `free_first` (ruling 1): an ordinary line counts only
 * free units, wherever it starts.
 */
export function oracleTransfer(
  st: OracleState,
  req: { from: string; to: string; quantity: number; restage?: { uid_booking: string; path_source_item: string[]; claims: readonly StagedClaim[] } },
  ruling: Ruling = {},
): OracleAnswer {
  const claimsHere = [...st.orderClaims, ...st.received.flatMap((r) => r.claims)].filter((c) => c.uid_location === req.from);
  let room: number;
  if (req.restage) {
    const r = req.restage;
    room = sum(r.claims.filter((c) => c.uid_booking === r.uid_booking && rowKey(c.path_source_item) === rowKey(r.path_source_item) && c.uid_location === req.from));
  } else {
    const live = liveUnflagged(st.breakdown).get(req.from) ?? 0;
    const holders = ruling.free_first || (roleIn(st.breakdown, req.from) === "staging" && claimsHere.length > 0);
    room = holders ? live - sum(claimsHere) : live;
  }
  if (req.quantity > room) return { moves: [], releases: [], shortage: req.quantity };
  return { moves: [{ from: req.from, to: req.to, quantity: req.quantity }], releases: [], shortage: 0 };
}
