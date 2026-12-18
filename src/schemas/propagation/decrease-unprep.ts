/**
 * **The one decrease rule** (shelf-free-count R5 + R8 + E2), as the custody
 * levers write it: a step that takes units off a location takes its FREE units
 * first, and where the location then holds more staged (and flagged) units than
 * units, the excess of other orders' staged claims there is UN-PREPPED in the
 * same commit — `planDecreaseUnpreps` (`utils/journal.ts`) decides whose. The
 * other order's row drops back to `committed` with its claim released in place,
 * and the response warns `prepped_elsewhere`.
 *
 * Which claims a step releases is core's custody chain (`utils/custody-chain.ts`,
 * `planStep`): free units first, then other bookings' claims by their release
 * step, a purchase's received ones (`propagation/put-away-rider.ts`) before
 * another order's prepped ones (these rules).
 *
 * Its two rules are referenced as {@link DECREASE_UNPREP_STEPS} by every
 * transaction whose steps can take units off a location, for the reason
 * `STOCK_STEPS` is one: both custody levers (a mark or flag after a return, a
 * check-in undo; a put-away undo, a send-back, a mark on a stocked hired unit),
 * and since one-allocator Phase C the record, movement, transfer and reclass
 * writers (`flag`, `send_away` and `write_off` of units in service,
 * `adjustment_decrease`, a transfer out, a reclass out, a reversal of an
 * increase). The levers finalize the un-prepped order through the
 * `update-booking:booking-to-order` step they already carry; the other writers
 * run the order's finalize under its own record (`finalize-order`).
 */
import type { CollectionRule, EnforcementRef, PropagationModule } from "./types.ts";

/** The un-prep the rule writes, and what it leaves the other order. */
const UNPREPPED: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/bookings/decreaseUnprep.test.ts::a receipt's put-away undo past the free units un-preps another order's row in the same save, and warns",
  clause:
    "a decrease that leaves a location holding more staged units than units un-preps the excess in the same commit: the other order's row is back at `committed`, its claim at that location released in place (`L → L`), and the response lists it in `prepped_elsewhere`. Does NOT cover the manager's rendering of the warning, nor the record, movement and transfer writers (`WRITERS`).",
  gates: true,
};

/** The same rule on the standalone writers (one-allocator Phase C). */
const WRITERS: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/inventory/writerChain.test.ts::a decrease past the free units un-preps another order's row in the same save, and warns",
  clause:
    "`POST /transactions` (a decrease, and a reversal of an increase), `POST /store-transfers`, `POST /stock-reclasses` and its reverse, and the out-of-service record's create and PUT take free units first and only then another order's prepped units, un-prepping them in place in the same commit and listing them in `prepped_elsewhere`. One step per writer. Does NOT cover a serialized product's named units on these writers.",
  gates: true,
};

const TRIGGER =
  "a step takes units off a location — a custody step (a mark, flag or check-in undo after a return; a put-away undo, send-back or mark on a stocked unit) or a record, movement, transfer or reclass writer (units flagged, sent away or written off from service; a decrease; a transfer out; a reclass out; a reversal of an increase) — and the location's free units do not cover it";

const decreaseUnprepRules: CollectionRule[] = [
  {
    id: "decrease-unprep:bookings-to-bookings",
    source: "bookings",
    target: "bookings",
    mode: "co-write",
    invariant:
      "Where a step's free units do not cover it, the shortfall is taken from other bookings' staged claims by their release step (core `planStep`): a purchase's received claims first (put away in place, `propagation/put-away-rider.ts`), then ORDER bookings' (the demand ladder), the request's own bookings' first, then every other's by ascending (booking, row). Each such order row moves `staged → committed` by what it lost and its claim at that location is released. A received (inbound) claim is never un-prepped. The other order's booking carries no client version, as a rider's does not (ruling 329): it is written under the `updateTime` the snapshot saw, and its order is finalized.",
    trigger: TRIGGER,
    fields: [
      { source: ["breakdown"], target: ["breakdown"], transform: "the other booking's `staged` − n, `committed` + n" },
      { source: ["units"], target: ["units"], transform: "serialized only: the units the roster holds prepped for that row at that location, ascending" },
      { source: [], target: ["stores"], transform: "the row's staged claim at that location, released" },
    ],
  },
  {
    id: "decrease-unprep:bookings-to-transactions",
    source: "bookings",
    target: "transactions",
    mode: "co-write",
    invariant:
      "One `unprep` movement per un-prepped (booking, row), in the request's session under that row's sub-session, with an IN-PLACE line `L → L` at each location it releases, so the ledger nets the line to zero units and lowers `quantity_staged` there. Folded in the same commit as the step that caused it, so the location never stands with more staged units than units.",
    enforced_by: [UNPREPPED, WRITERS],
    trigger: TRIGGER,
    fields: [
      { source: ["uid"], target: ["uid_booking"], transform: "the un-prepped order booking" },
      { source: ["breakdown"], target: ["custody"], transform: "`staged → committed`" },
      { source: ["stores"], target: ["lines"], transform: "one in-place line per released claim location" },
      { source: [], target: ["path_source_item"], transform: "the row whose claim is released" },
    ],
  },
];

/** The rule's steps. Explicit tuple type for JSR's declaration emit (core#43). */
export const DECREASE_UNPREP_STEPS: readonly ["decrease-unprep:bookings-to-bookings", "decrease-unprep:bookings-to-transactions"] = [
  "decrease-unprep:bookings-to-bookings",
  "decrease-unprep:bookings-to-transactions",
];

/** Everything `propagation/decrease-unprep.ts` contributes to the catalog. */
export const decreaseUnprep: PropagationModule = { rules: decreaseUnprepRules, transactions: [] };
