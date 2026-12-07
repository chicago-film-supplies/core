/**
 * The put-away RIDER (one-document-model 0b, "the checkout chain is a rider";
 * custody unification W2): an order's prep or check-out that draws units a
 * purchase has received and not put away yet also puts them away. A put-away
 * moves the purchase's booking and the step the order's, so one operator press
 * writes both.
 *
 * Its two rules are referenced as {@link PUT_AWAY_RIDER_STEPS} by every order
 * lever, for the reason `STOCK_STEPS` is one. The purchase is then finalized by
 * the purchase half of `HIRE_CUSTODY_STEPS`, which the same levers carry.
 */
import type { CollectionRule, EnforcementRef, PropagationModule } from "./types.ts";

/** Where the put-away lands, asserted on its function. */
const PLACER: EnforcementRef = {
  kind: "test",
  ref: "core/tests/allocation.test.ts::placeShelf: one store's storage only, the default first, then the shelf with fewest",
  clause: "a put-away lands on a storage shelf of the store the units are in, never on staging and never in another store",
  gates: true,
};

const TRIGGER = "an order's prep or check-out draws from a staging location where a purchase's booking holds received units";

const putAwayRiderRules: CollectionRule[] = [
  {
    id: "put-away-rider:bookings-to-bookings",
    source: "bookings",
    target: "bookings",
    mode: "co-write",
    invariant:
      "A prep or check-out that draws units standing in staging as a purchase's RECEIVED units puts them away in the same commit, before its own step: the inbound booking moves `staged → held`, oldest booking first by its order date then uid, or on a serialized product the booking holding the named units. Never more than the step draws beyond the order's own staged claims there. The operator is warned the receipt was not processed. The inbound booking carries no client version, as a hire's does not (ruling 329), and its purchase is finalized.",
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
      "The rider's put-away is an ordinary `put_away` movement on the inbound booking, in the request's session under its row's sub-session, folded onto the ledger before the step that rides it. It lands on the shelf `placeShelf` picks, and it is undone on the receipt like any put-away.",
    enforced_by: [PLACER],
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
