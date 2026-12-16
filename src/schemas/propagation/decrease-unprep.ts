/**
 * **The one decrease rule** (shelf-free-count R5 + R8 + E2), as the custody
 * levers write it: a step that takes units off a location takes its FREE units
 * first, and where the location then holds more staged (and flagged) units than
 * units, the excess of other orders' staged claims there is UN-PREPPED in the
 * same commit — `planDecreaseUnpreps` (`utils/journal.ts`) decides whose. The
 * other order's row drops back to `committed` with its claim released in place,
 * and the response warns `prepped_elsewhere`.
 *
 * Its two rules are referenced as {@link DECREASE_UNPREP_STEPS} by every lever
 * transaction whose steps can take units off a location — the outbound lever
 * (a mark or flag after a return, a check-in undo) and the inbound lever (a
 * put-away undo, a send-back, a mark on a stocked hired unit) — for the reason
 * `STOCK_STEPS` is one. The un-prepped order is finalized after the commit by
 * the `update-booking:booking-to-order` step those transactions already carry.
 *
 * ⚠️ The record, movement and store-transfer writers (`flag`, `send_away`,
 * `write_off`, `adjustment_decrease`, a transfer out) take the same rule in a
 * later beta, with their emitters: a step declared before its emitter blocks
 * every api pin bump (`propagationCoverage`).
 */
import type { CollectionRule, EnforcementRef, PropagationModule } from "./types.ts";

/** The un-prep the rule writes, and what it leaves the other order. */
const UNPREPPED: EnforcementRef = {
  kind: "test",
  ref:
    "api-cloudrun/tests/integration/bookings/decreaseUnprep.test.ts::a receipt's put-away undo past the free units un-preps another order's row in the same save, and warns",
  clause:
    "a decrease that leaves a location holding more staged units than units un-preps the excess in the same commit: the other order's row is back at `committed`, its claim at that location released in place (`L → L`), and the response lists it in `prepped_elsewhere`. Does NOT cover the manager's rendering of the warning, nor the record, movement and transfer writers.",
  gates: true,
};

const TRIGGER =
  "a custody step takes units off a location (a mark, flag or check-in undo after a return; a put-away undo, send-back or mark on a stocked unit) and the location is left holding more staged and flagged units than units";

const decreaseUnprepRules: CollectionRule[] = [
  {
    id: "decrease-unprep:bookings-to-bookings",
    source: "bookings",
    target: "bookings",
    mode: "co-write",
    invariant:
      "Where a lever's steps leave a location with `quantity_staged + quantity_out_of_service > quantity`, the excess is un-prepped from the staged claims of ORDER bookings there (the demand ladder): the request's own bookings' first, then every other's by ascending (booking, row). Each such row moves `staged → committed` by what it lost and its claim at that location is released. A received (inbound) claim is never un-prepped; an excess it alone would cover is refused by the ledger's check. The other order's booking carries no client version, as a rider's does not (ruling 329): it is written under the `updateTime` the snapshot saw, and its order is finalized.",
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
    enforced_by: [UNPREPPED],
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
