/**
 * The put-away RIDER (one-document-model 0b, "the checkout chain is a rider";
 * custody unification W2): an order's prep or check-out that draws units a
 * purchase has received and not put away yet also puts them away. A put-away
 * moves the purchase's booking and the step the order's, so one operator press
 * writes both.
 *
 * Owner ruling 2 (2026-12-16) widened it from a prep or check-out to ANY step
 * that takes received units: a received unit is not available until put away,
 * so the step puts it away in place and takes it. Which units is core's custody
 * chain (`planStep`): free units first, then received claims (oldest purchase
 * first) before any order's prepped ones (`propagation/decrease-unprep.ts`).
 *
 * Its two rules are referenced as {@link PUT_AWAY_RIDER_STEPS} by every
 * transaction whose steps can take units off a location, for the reason
 * `STOCK_STEPS` is one: both custody levers and, since one-allocator Phase C,
 * the record, movement, transfer and reclass writers. The purchase is then
 * finalized: by the purchase half of `HIRE_CUSTODY_STEPS` on the outbound
 * lever, the `purchase-custody:*` steps on the inbound one, and under its own
 * record (`finalize-purchase`) on the other writers.
 */
import type { CollectionRule, EnforcementRef, PropagationModule } from "./types.ts";

/**
 * Where the put-away lands: where its units stand (owner ruling 2, 2026-12-16;
 * one-allocator Phase B). It used to land on `placeShelf`'s shelf, with a
 * fallback and a `put_away_without_shelf` warning for a product with no shelf
 * in the store (api-cloudrun#1594 item 5); in place needs no shelf, so both
 * went. ⚠️ The api step this names lands with the api's pin bump to the beta
 * that declares it, in the same commit, or `enforcedByResolves` fails that bump.
 */
const IN_PLACE: EnforcementRef = {
  kind: "test",
  ref: "api-cloudrun/tests/integration/bookings/putAwayRider.test.ts::a put-away a step carries lands where its units stand, with or without a storage shelf",
  clause:
    "a ridden put-away is `L → L` at the location its units stand, on prep and on check-out, whether or not the product has a storage shelf in that store, and no `put_away_without_shelf` is reported. Does NOT cover which received units are taken (the oldest booking first).",
  gates: true,
};

/** The same put-away on the standalone writers and the inbound lever (one-allocator Phase C). */
const WRITERS: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/inventory/writerChain.test.ts::a decrease takes a received unit before another order's prepped one, putting it away in place",
  clause:
    "a decrease short of free units puts a purchase's received unit away in place (`L → L`) in the same commit and takes it, before any order's prepped unit, and lists it in `unprocessed_receipts`; the inbound lever's send-back does the same for another purchase's received units (its sibling step). Does NOT cover the reclass, transfer and record writers one by one: they reach it through the same `WriterChain`.",
  gates: true,
};

const TRIGGER =
  "a step takes units at a location where a purchase's booking holds received units and the location's free units do not cover it: an order's prep or check-out, a step off a shelf on either lever, or a record, movement, transfer or reclass writer";

const putAwayRiderRules: CollectionRule[] = [
  {
    id: "put-away-rider:bookings-to-bookings",
    source: "bookings",
    target: "bookings",
    mode: "co-write",
    invariant:
      "A step that takes units a purchase holds RECEIVED (a staged claim at any location) — a prep or check-out, or any other step whose free units do not cover it — puts them away in the same commit, before its own step: the inbound booking moves `staged → held`, oldest booking first by its order date then uid, or on a serialized product the booking holding the named units. Never more than the step takes beyond its own free units and, for an order's step, its own staged claims there. The operator is warned the receipt was not processed (`unprocessed_receipts`). The inbound booking carries no client version, as a hire's does not (ruling 329), and its purchase is finalized.",
    trigger: TRIGGER,
    fields: [
      { source: ["breakdown"], target: ["breakdown"], transform: "the inbound booking's `staged` − n, `held` + n" },
      { source: ["units"], target: ["units"], transform: "serialized only: the named numbers, between the same two sets" },
      { source: [], target: ["stores"], transform: "the received row's staged claim, released" },
    ],
  },
  {
    id: "put-away-rider:bookings-to-transactions",
    source: "bookings",
    target: "transactions",
    mode: "co-write",
    invariant:
      "The rider's put-away is an ordinary `put_away` movement on the inbound booking, in the request's session under its row's sub-session, folded onto the ledger before the step that rides it. It is IN PLACE, `L → L` where its units stand (owner ruling 2), and the step then takes them from there; it is undone on the receipt like any put-away.",
    enforced_by: [IN_PLACE, WRITERS],
    trigger: TRIGGER,
    fields: [
      { source: ["uid"], target: ["uid_booking"], transform: "the inbound booking" },
      { source: ["breakdown"], target: ["custody"], transform: "`staged → held`" },
      { source: [], target: ["path_source_item"], transform: "the received row whose staged claim stands there" },
    ],
  },
];

/** The rider's steps. Explicit tuple type for JSR's declaration emit (core#43). */
export const PUT_AWAY_RIDER_STEPS: readonly ["put-away-rider:bookings-to-bookings", "put-away-rider:bookings-to-transactions"] = [
  "put-away-rider:bookings-to-bookings",
  "put-away-rider:bookings-to-transactions",
];

/** Everything `propagation/put-away-rider.ts` contributes to the catalog. */
export const putAwayRider: PropagationModule = { rules: putAwayRiderRules, transactions: [] };
