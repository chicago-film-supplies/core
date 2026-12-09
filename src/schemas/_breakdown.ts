/**
 * The booking custody breakdown: its keys, their labels and its schemas — the
 * ONE declaration of what a booking's units can be doing.
 *
 * INTERNAL — not an entrypoint in `deno.json`'s `exports` map. `booking.ts`
 * re-exports every public name here, so `@cfs/core/schemas` is still the
 * address. It is its own module for one reason: `order.ts` needs the key list
 * for its `bookings_breakdown` roll-up, and `booking.ts` already imports
 * `order.ts`, so the list living in `booking.ts` would make the two a cycle.
 *
 * ## `cleaning` and `maintenance` (api-cloudrun custody-actions P2b)
 *
 * Owner, 2026-09-30, reversing ruling R2: every out-of-service reason is a
 * booking bucket. A unit that came back dirty reads `cleaning`, not `returned`
 * with a flag beside it. The buckets are HISTORY — the condition a unit came
 * back in — exactly as `lost`/`damaged` already are: clearing, cleaning or
 * returning the unit to service on its record never moves the booking; only a
 * correction does (an undo, or a reclassification among the three flag
 * reasons).
 *
 * Both keys are REQUIRED, reached through the add-field order
 * (`cfs-release-order`): `beta.570` added them optional and read an absent key
 * as 0, the writers then stated them (api v0.311.0), a backfill zero-filled
 * every stored booking and order roll-up (2026-09-30, 0 misses in both envs by
 * `api-cloudrun/scripts/audit-breakdown-keys.ts`), and this `feat!` made them
 * required. Prod held 0 cleaning/maintenance records when the keys were added,
 * so nothing but the zero-fill was migrated.
 *
 * @module
 */
import { z } from "zod";
import { UnitSet } from "./unit.ts";
import type { OOSReasonType } from "./common.ts";

// ── The stage vocabulary (custody unification ruling 220) ───────────
//
// It lives HERE, the leaf module, rather than in `custody-ladders.ts`: the
// breakdown's keys ARE the stages (W2 step C10,
// `api-cloudrun/.claude/plans/custody-unification-RECORD.md`), and `custody-ladders.ts`
// reaches this module back through `schemas/custody.ts`, so a value import the other
// way would be a cycle. `custody-ladders.ts` re-exports every name below.

/**
 * The ladder chain, in order. A unit climbs it; `stageCloses` and `stageLive`
 * read positions on it. Explicit tuple type rather than `as const` alone:
 * core#43 is JSR's npm `.d.ts` emit truncating an inferred tuple.
 */
export const LADDER_CHAIN: readonly [
  "quoted",
  "committed",
  "transit_to_holder",
  "staged",
  "held",
  "transit_to_owner",
  "ended",
] = ["quoted", "committed", "transit_to_holder", "staged", "held", "transit_to_owner", "ended"];
/** One {@link LADDER_CHAIN} stage. */
export type ChainStage = typeof LADDER_CHAIN[number];

/**
 * The out-of-service stages: off the chain, each reached from an origin stage
 * on it. `lost_unrecovered` is `lost`'s terminal twin (ruling 212), and
 * `damaged_settled` is `damaged`'s (rulings 226, 307): the open stage says the
 * unit is out of service, the terminal one that the counterparty's part is
 * finished.
 */
export const OFF_CHAIN_STAGES: readonly [
  "lost",
  "damaged",
  "cleaning",
  "maintenance",
  "lost_unrecovered",
  "damaged_settled",
] = [
  "lost",
  "damaged",
  "cleaning",
  "maintenance",
  "lost_unrecovered",
  "damaged_settled",
];
/** One {@link OFF_CHAIN_STAGES} stage. */
export type OffChainStage = typeof OFF_CHAIN_STAGES[number];

/**
 * **The stored stage names, the same on both ladders** (ruling 220): the keys of
 * every booking breakdown, order and purchase roll-up, unit set and movement
 * custody pair.
 */
export const CUSTODY_STAGES: readonly [
  "quoted",
  "committed",
  "transit_to_holder",
  "staged",
  "held",
  "transit_to_owner",
  "ended",
  "lost",
  "damaged",
  "cleaning",
  "maintenance",
  "lost_unrecovered",
  "damaged_settled",
] = [...LADDER_CHAIN, ...OFF_CHAIN_STAGES];
/** One stage name. */
export type CustodyStage = typeof CUSTODY_STAGES[number];

/** Zod enum over the stages: the custody axis of a movement. */
export const CustodyStageEnum: z.ZodType<CustodyStage> = z.enum(CUSTODY_STAGES);

/** The PLAN stages: promised, nothing moved. Every other stage is history ({@link CUSTODY_HISTORY_KEYS}). */
export const PLAN_STAGES: readonly ["quoted", "committed"] = ["quoted", "committed"];

/**
 * The stage labels an operator reads on the outbound ladder. `CUSTODY_LADDERS`
 * reads them, and so do the breakdown schema's column headings below: one
 * declaration per ladder, never a copy (display rule T9 needs each unique).
 */
export const OUTBOUND_STAGE_LABELS: Readonly<Record<CustodyStage, string>> = {
  quoted: "Quoted",
  committed: "Reserved",
  transit_to_holder: "Delivering",
  staged: "Prepped",
  held: "Out",
  transit_to_owner: "Collecting",
  ended: "Returned",
  lost: "Lost",
  damaged: "Damaged",
  cleaning: "Cleaning",
  maintenance: "Maintenance",
  lost_unrecovered: "Lost, not recovered",
  // Ruling 307: on both ladders' vocabulary; no outbound step reaches it.
  damaged_settled: "Damaged, settled",
};

/** {@link OUTBOUND_STAGE_LABELS}' inbound twin. */
export const INBOUND_STAGE_LABELS: Readonly<Record<CustodyStage, string>> = {
  quoted: "Draft",
  committed: "Ordered",
  transit_to_holder: "Arriving",
  staged: "Received",
  held: "Stocked",
  transit_to_owner: "Leaving",
  ended: "Sent back",
  lost: "Lost",
  damaged: "Damaged",
  cleaning: "Cleaning",
  maintenance: "Maintenance",
  lost_unrecovered: "Lost, settled",
  damaged_settled: "Damaged, settled",
};

// ── The breakdown ────────────────────────────────────────────────────

/**
 * Per-stage quantity breakdown for a booking, on EITHER ladder: one shape
 * keyed by {@link CustodyStage} (W2 step C10; owner 2026-12-02, one shape for
 * both ladders). A stage a ladder never reaches stores 0.
 *
 * ⚠️ It is no longer embedded anywhere in the stock projection. `stock/{P}`'s
 * entries are PRE-REDUCED and anonymous, so the breakdown reaches availability
 * as a number and never as a structure.
 *
 * 🔴 **Never add its keys up by name.** A sum spelled key by key compiled
 * through the arrival of `cleaning` and `maintenance` and silently stopped
 * counting them. Sum through `sumBreakdownKeys` (`utils/bookings.ts`), which
 * `tests/breakdown-sums.test.ts` enforces.
 */
export type BookingBreakdown = Record<CustodyStage, number>;

/**
 * The breakdown schema with one ladder's column headings. Keys alphabetical:
 * a schema's key order is its Firestore-surface column order (`core/CLAUDE.md`).
 * Two annotated instances of one shape, so each ladder's columns head the way
 * its operator reads them.
 */
function breakdownSchemaWithLabels(labels: Readonly<Record<CustodyStage, string>>): z.ZodType<BookingBreakdown> {
  return z.strictObject({
    cleaning: z.int().meta({ column: true, label: labels.cleaning }),
    committed: z.int().meta({ column: true, label: labels.committed }),
    damaged: z.int().meta({ column: true, label: labels.damaged }),
    damaged_settled: z.int().meta({ column: true, label: labels.damaged_settled }),
    ended: z.int().meta({ column: true, label: labels.ended }),
    held: z.int().meta({ column: true, label: labels.held }),
    lost: z.int().meta({ column: true, label: labels.lost }),
    lost_unrecovered: z.int().meta({ column: true, label: labels.lost_unrecovered }),
    maintenance: z.int().meta({ column: true, label: labels.maintenance }),
    quoted: z.int().meta({ column: true, label: labels.quoted }),
    staged: z.int().meta({ column: true, label: labels.staged }),
    transit_to_holder: z.int().meta({ column: true, label: labels.transit_to_holder }),
    transit_to_owner: z.int().meta({ column: true, label: labels.transit_to_owner }),
  });
}

/** Zod schema for an order's booking breakdown: {@link BookingBreakdown} with the outbound headings. */
export const BookingBreakdownSchema: z.ZodType<BookingBreakdown> = breakdownSchemaWithLabels(OUTBOUND_STAGE_LABELS);

/** Zod schema for a purchase's booking breakdown: the same shape, with the inbound headings. */
export const InboundBreakdownSchema: z.ZodType<BookingBreakdown> = breakdownSchemaWithLabels(INBOUND_STAGE_LABELS);

/** A breakdown with every stage at zero. */
export function emptyBookingBreakdown(): BookingBreakdown {
  return {
    quoted: 0,
    committed: 0,
    transit_to_holder: 0,
    staged: 0,
    held: 0,
    transit_to_owner: 0,
    ended: 0,
    lost: 0,
    damaged: 0,
    cleaning: 0,
    maintenance: 0,
    lost_unrecovered: 0,
    damaged_settled: 0,
  };
}

/**
 * Every stage but the plan: units something physically happened to. A booking
 * holding any is part of what happened, so an order edit keeps it
 * (api-cloudrun#1147), and it is the set a serialized booking names units in
 * ({@link BOOKING_UNIT_BUCKETS}, the same stages alphabetized — pinned below).
 * The same on both ladders.
 */
export const CUSTODY_HISTORY_KEYS: readonly [
  "transit_to_holder",
  "staged",
  "held",
  "transit_to_owner",
  "ended",
  "lost",
  "damaged",
  "cleaning",
  "maintenance",
  "lost_unrecovered",
  "damaged_settled",
] = [
  "transit_to_holder",
  "staged",
  "held",
  "transit_to_owner",
  "ended",
  "lost",
  "damaged",
  "cleaning",
  "maintenance",
  "lost_unrecovered",
  "damaged_settled",
];

/**
 * The outbound stages a RENTAL booking is `complete` in: back, back out of
 * service, or lost and not recovered. ⚠️ **`lost` is NOT here** (ruling 212): a
 * lost unit may still turn up, so it holds its booking open. A sold line also
 * closes at `held` (`stageCloses`); this list's readers are the outbound
 * section and unit code the custody sections replace. `damaged_settled` is
 * absent because no outbound step reaches it (ruling 307).
 */
export const BOOKING_BREAKDOWN_TERMINAL_KEYS: readonly [
  "ended",
  "damaged",
  "cleaning",
  "maintenance",
  "lost_unrecovered",
] = ["ended", "damaged", "cleaning", "maintenance", "lost_unrecovered"];

/**
 * The stages an order row's units sit in once custody has MOVED for them: every
 * history stage, since committed → staged is a movement (owner, 2026-11-28, Q2
 * of the ruling-65a window). The receivable read-out of a row's net custody,
 * read by the initiator billing advisory (`custodyBySourceItem("outbound", …)`).
 */
export const OUTBOUND_RECEIVED_KEYS: typeof CUSTODY_HISTORY_KEYS = CUSTODY_HISTORY_KEYS;

/**
 * The stages an order row's units sit in once they are physically BACK: ended,
 * or back out of service (`damaged`, `cleaning`, `maintenance`).
 * ⚠️ **`lost` and `lost_unrecovered` are excluded** (owner, 2026-11-28, Q2): a
 * lost unit is not back. A read-out for the billing advisory, never a closure
 * rule.
 */
export const OUTBOUND_RETURNED_KEYS: readonly ["ended", "damaged", "cleaning", "maintenance"] = [
  "ended",
  "damaged",
  "cleaning",
  "maintenance",
];

/**
 * The stages a purchase row's units sit in once RECEIVED: every history stage
 * past `transit_to_holder`. Their sum is what the retired purchase line bucket
 * `quantity_received` counted (one-document-model C8, the C12 identity).
 */
export const INBOUND_RECEIVED_KEYS: readonly [
  "staged",
  "held",
  "transit_to_owner",
  "ended",
  "lost",
  "damaged",
  "cleaning",
  "maintenance",
  "lost_unrecovered",
  "damaged_settled",
] = [
  "staged",
  "held",
  "transit_to_owner",
  "ended",
  "lost",
  "damaged",
  "cleaning",
  "maintenance",
  "lost_unrecovered",
  "damaged_settled",
];

/**
 * The stages a purchase row's units sit in once NO LONGER OWED to the supplier:
 * handed back, or settled lost or damaged. Their sum is what the retired
 * subrent bucket `quantity_returned` counted, a settled unit included
 * (api-cloudrun#1360, D3). ⚠️ **The OPEN `lost` and `damaged` are not here**
 * (rulings 212, 226): a unit marked lost or damaged is still owed until its
 * supplier is settled, which moves it to `lost_unrecovered` / `damaged_settled`.
 */
export const INBOUND_RETURNED_KEYS: readonly ["ended", "lost_unrecovered", "damaged_settled"] = [
  "ended",
  "lost_unrecovered",
  "damaged_settled",
];

/**
 * The out-of-service stages a reason names: a unit back (or not) with a
 * REASON. Each is an `OOSReasonType` and every reason is one of them (pinned
 * below), so a fifth reason cannot arrive without its stage.
 */
export const OUT_OF_SERVICE_KEYS: readonly ["lost", "damaged", "cleaning", "maintenance"] = [
  "lost",
  "damaged",
  "cleaning",
  "maintenance",
];

/**
 * **The stages a record's units may be at on a booking, by its reason**: the
 * open stage and the one it ends at. A `lost` record's units are
 * `lost_unrecovered` once nobody expects them back, and the record is still
 * theirs, so anything moving custody WITH its records (a grain carry, a
 * repoint, an extension) reads this, never {@link OUT_OF_SERVICE_KEYS}, which
 * is the reasons alone. Pinned to `CUSTODY_LADDERS` by
 * `tests/custody-ladders.test.ts`.
 */
export const RECORD_STAGES: Readonly<Record<OOSReasonType, readonly OffChainStage[]>> = {
  lost: ["lost", "lost_unrecovered"],
  damaged: ["damaged", "damaged_settled"],
  cleaning: ["cleaning"],
  maintenance: ["maintenance"],
};

/** One out-of-service key. */
export type OutOfServiceKeyType = typeof OUT_OF_SERVICE_KEYS[number];

// The partitions, both directions, at compile time.
type _Both<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
type _PlanOrHistory = typeof PLAN_STAGES[number] | typeof CUSTODY_HISTORY_KEYS[number];
type _TerminalKey = typeof BOOKING_BREAKDOWN_TERMINAL_KEYS[number];
const _subsetParity: [
  _Both<_PlanOrHistory, CustodyStage>,
  _Both<OutOfServiceKeyType, OOSReasonType>,
  _Both<_TerminalKey, "ended" | "lost_unrecovered" | Exclude<OutOfServiceKeyType, "lost">>,
  // Received is the history less what is still on its way in.
  _Both<typeof INBOUND_RECEIVED_KEYS[number] | "transit_to_holder", typeof CUSTODY_HISTORY_KEYS[number]>,
  _Both<
    Extract<typeof INBOUND_RECEIVED_KEYS[number], typeof INBOUND_RETURNED_KEYS[number]>,
    typeof INBOUND_RETURNED_KEYS[number]
  >,
] = [true, true, true, true, true];
void _subsetParity;

/**
 * A breakdown object schema DERIVED from {@link CUSTODY_STAGES}, for the
 * breakdown's two other stored or wire spellings: the order's
 * `bookings_breakdown` roll-up and `UpdateBookingInput.breakdown`. Each used to
 * be a hand-written copy of the seven keys, and the input's copy was a
 * non-strict `z.object` — so a new key would have been STRIPPED off the wire
 * with nothing failing.
 *
 * `leaf` is each key's schema. Every key is required.
 */
export function breakdownObjectSchema(
  leaf: () => z.ZodType<number>,
  mode: "strict" | "strip",
): z.ZodType<BookingBreakdown> {
  const shape: Record<string, z.ZodType> = {};
  for (const key of CUSTODY_STAGES) shape[key] = leaf();
  const schema = mode === "strict" ? z.strictObject(shape) : z.object(shape);
  return schema as unknown as z.ZodType<BookingBreakdown>;
}

// ── Unit sets (serialized products) ─────────────────────────────────

/**
 * The stages that hold NAMED units on a serialized product's booking
 * (`api-cloudrun/.claude/plans/serial-tracking.md` D2), on either ladder: the
 * history stages, alphabetical, because key order is column order.
 *
 * `quoted` and `committed` are absent on purpose: a committed unit is a count
 * against the shelf, not a particular radio. Units are named from staging on.
 * Every terminal stage carries a set too, because a shrinking `held` set alone
 * cannot say which units came back and which were lost.
 */
export const BOOKING_UNIT_BUCKETS: readonly [
  "cleaning",
  "damaged",
  "damaged_settled",
  "ended",
  "held",
  "lost",
  "lost_unrecovered",
  "maintenance",
  "staged",
  "transit_to_holder",
  "transit_to_owner",
] = [
  "cleaning",
  "damaged",
  "damaged_settled",
  "ended",
  "held",
  "lost",
  "lost_unrecovered",
  "maintenance",
  "staged",
  "transit_to_holder",
  "transit_to_owner",
];

/** One bucket that holds named units. */
export type BookingUnitBucketType = typeof BOOKING_UNIT_BUCKETS[number];

// Compile-time guard: the unit buckets ARE the history keys, both directions.
const _unitBucketParity: _Both<BookingUnitBucketType, typeof CUSTODY_HISTORY_KEYS[number]> = true;
void _unitBucketParity;

/**
 * Which units sit in each bucket of a booking. Each set is a canonical
 * `UnitSet` (ascending, unique), and the sets are pairwise disjoint.
 *
 * `units[k].length` may be LESS than `breakdown[k]`: the difference is the
 * bucket's UNTRACKED count, units a bulk → serialized conversion found already
 * prepped or out and could not name. It is derived, never stored —
 * `untrackedUnitCount` (`@cfs/core/utils/bookings`).
 */
export type BookingUnitSetsType = Record<BookingUnitBucketType, number[]>;

/**
 * A unit-sets schema over one ladder's unit buckets: a canonical `UnitSet` per
 * bucket, and every unit in at most one bucket. The ONE implementation behind
 * {@link BookingUnitSetsSchema} and the inbound ladder's `BookingUnitSetsSchema`
 * (`_booking-types.ts`), so the disjointness rule cannot differ by ladder.
 *
 * INTERNAL — this module is not an entrypoint, and no barrel re-exports it.
 */
export function unitSetsSchema<B extends string>(buckets: readonly B[]): z.ZodType<Record<B, number[]>> {
  const shape: Record<string, z.ZodType> = {};
  for (const key of buckets) shape[key] = UnitSet;
  return (z.strictObject(shape) as unknown as z.ZodType<Record<B, number[]>>).superRefine((sets, ctx) => {
    const seen = new Map<number, B>();
    for (const key of buckets) {
      for (const n of sets[key]) {
        const other = seen.get(n);
        if (other !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: `unit ${n} is in both "${other}" and "${key}"; a unit is in one bucket at a time`,
          });
        }
        seen.set(n, key);
      }
    }
  });
}

/** Zod schema for {@link BookingUnitSetsType}, built the way {@link breakdownObjectSchema} is. */
export const BookingUnitSetsSchema: z.ZodType<BookingUnitSetsType> = unitSetsSchema(BOOKING_UNIT_BUCKETS);

/** Empty sets in every unit bucket: a seeded booking that names no unit yet. */
export function emptyBookingUnitSets(): BookingUnitSetsType {
  return {
    cleaning: [],
    damaged: [],
    damaged_settled: [],
    ended: [],
    held: [],
    lost: [],
    lost_unrecovered: [],
    maintenance: [],
    staged: [],
    transit_to_holder: [],
    transit_to_owner: [],
  };
}
