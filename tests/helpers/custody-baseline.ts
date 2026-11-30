/**
 * Today's custody answers, per (ladder, line type, stage) — the projection
 * `tests/fixtures/custody-baseline.json` froze on 2026-11-30, before custody
 * unification W1 (`api-cloudrun/.claude/plans/custody-unification.md`, step C1).
 *
 * Every W1 step that builds a new table (`CUSTODY_LADDERS`, the transition
 * table, the one status derivation, the one offer function) pins it against
 * the FIXTURE through its old→new key map, never against these functions,
 * which W2 deletes or changes. `tests/custody-baseline.test.ts` checks that the
 * functions still produce the fixture until then.
 *
 * The enumeration is bounded: one booking per stage holding 2 units there,
 * plus the mixed shapes a status needs (part-prepped, out beside returned).
 * Each step is tried at quantity 1 with no context, so a refusal is recorded as
 * `null` with no message (wording is not behaviour).
 */
import {
  BOOKING_BREAKDOWN_KEYS,
  type BookingBreakdown,
  type BookingBreakdownKeyType,
  CUSTODY_RULE_IDS,
  emptyInboundBreakdown,
  INBOUND_BOOKING_TYPES,
  INBOUND_BREAKDOWN_KEYS,
  INBOUND_CUSTODY_RULE_IDS,
  type InboundBookingTypeType,
  type InboundBreakdown,
  type InboundBreakdownKeyType,
  inboundOwnsKey,
  isInboundLive,
  isInboundTerminal,
  ownsKey,
} from "../../src/schemas/mod.ts";
import { fullBookingBreakdown, hasCustodyHistory, isBookingClosed, liveCustody } from "../../src/utils/bookings.ts";
import { applyCustodyActions, custodyActionsFor, deriveCustodyStatus } from "../../src/utils/custody.ts";
import {
  applyInboundCustodyActions,
  deriveInboundBookingStatus,
  inboundLiveCustody,
  isInboundBookingClosed,
} from "../../src/utils/bookings-inbound.ts";

const ROW = ["leg", "row"];
const OUTBOUND_TYPES = ["rental", "sale"] as const;

/** One step's result: the keys that moved and the movements written, or `null` when refused. */
export interface StepResult {
  moved: Record<string, number>;
  movements: string[];
}

export interface OutboundCell {
  owns: boolean | null;
  closed: boolean;
  live: number;
  history: boolean;
  status: string;
  offers: { rule: string; max: number; natural: boolean }[];
  steps: Record<string, StepResult | null>;
}

export interface InboundCell {
  owns: boolean | null;
  terminal: boolean | null;
  live_key: boolean | null;
  closed: boolean;
  live: number;
  status: string;
  steps: Record<string, StepResult | null>;
}

export interface CustodyBaseline {
  outbound: Record<string, Record<string, OutboundCell>>;
  inbound: Record<string, Record<string, InboundCell>>;
}

function outboundBreakdown(fill: Partial<Record<BookingBreakdownKeyType, number>>): BookingBreakdown {
  return fullBookingBreakdown(fill);
}

function diff(before: BookingBreakdown | InboundBreakdown, after: BookingBreakdown | InboundBreakdown): Record<string, number> {
  const was = new Map<string, number>(Object.entries(before));
  const moved: Record<string, number> = {};
  for (const [k, v] of Object.entries(after)) {
    const d = v - (was.get(k) ?? 0);
    if (d !== 0) moved[k] = d;
  }
  return moved;
}

/** The shapes each ladder is projected over: one per stage, then the mixed ones a status needs. */
const OUTBOUND_SHAPES: Record<string, Partial<Record<BookingBreakdownKeyType, number>>> = {
  ...Object.fromEntries(BOOKING_BREAKDOWN_KEYS.map((k) => [k, { [k]: 2 }])),
  "reserved+prepped": { reserved: 1, prepped: 1 },
  "out+returned": { out: 1, returned: 1 },
};

const INBOUND_SHAPES: Record<string, Partial<Record<InboundBreakdownKeyType, number>>> = {
  ...Object.fromEntries(INBOUND_BREAKDOWN_KEYS.map((k) => [k, { [k]: 2 }])),
  "ordered+received": { ordered: 1, received: 1 },
};

function outboundCell(type: typeof OUTBOUND_TYPES[number], shape: string): OutboundCell {
  const fill = OUTBOUND_SHAPES[shape];
  const breakdown = outboundBreakdown(fill);
  const base = { type, breakdown, quantity: 2 };
  const booking = { ...base, status: deriveCustodyStatus(base) };
  const single = Object.keys(fill).length === 1 ? Object.keys(fill)[0] as BookingBreakdownKeyType : null;
  const steps: Record<string, StepResult | null> = {};
  for (const rule of CUSTODY_RULE_IDS) {
    try {
      const app = applyCustodyActions(booking, [{ rule, quantity: 1, path_source_item: ROW }]);
      steps[rule] = {
        moved: diff(breakdown, app.breakdown),
        movements: app.transitions.map((t) => t.type),
      };
    } catch {
      steps[rule] = null;
    }
  }
  return {
    owns: single === null ? null : ownsKey(type, single),
    closed: isBookingClosed(booking),
    live: liveCustody(booking),
    history: hasCustodyHistory(booking),
    status: booking.status,
    offers: custodyActionsFor(booking, { canPrepCheckout: true }).map((o) => ({
      rule: o.rule,
      max: o.max,
      natural: o.natural,
    })),
    steps,
  };
}

function inboundCell(type: InboundBookingTypeType, shape: string): InboundCell {
  const fill = INBOUND_SHAPES[shape];
  const breakdown: InboundBreakdown = { ...emptyInboundBreakdown(), ...fill };
  const booking = { type, breakdown };
  const single = Object.keys(fill).length === 1 ? Object.keys(fill)[0] as InboundBreakdownKeyType : null;
  const steps: Record<string, StepResult | null> = {};
  for (const rule of INBOUND_CUSTODY_RULE_IDS) {
    try {
      const app = applyInboundCustodyActions(booking, [{ rule, quantity: 1, path_source_item: ROW }]);
      steps[rule] = {
        moved: diff(breakdown, app.breakdown),
        movements: app.transitions.map((t) => t.type),
      };
    } catch {
      steps[rule] = null;
    }
  }
  return {
    owns: single === null ? null : inboundOwnsKey(type, single),
    terminal: single === null ? null : isInboundTerminal(type, single),
    live_key: single === null ? null : isInboundLive(type, single),
    closed: isInboundBookingClosed(booking),
    live: inboundLiveCustody(booking),
    status: deriveInboundBookingStatus(booking),
    steps,
  };
}

/** Project today's functions over the bounded enumeration. */
export function captureCustodyBaseline(): CustodyBaseline {
  const outbound: CustodyBaseline["outbound"] = {};
  for (const type of OUTBOUND_TYPES) {
    outbound[type] = Object.fromEntries(Object.keys(OUTBOUND_SHAPES).map((s) => [s, outboundCell(type, s)]));
  }
  const inbound: CustodyBaseline["inbound"] = {};
  for (const type of INBOUND_BOOKING_TYPES) {
    inbound[type] = Object.fromEntries(Object.keys(INBOUND_SHAPES).map((s) => [s, inboundCell(type, s)]));
  }
  return { outbound, inbound };
}
