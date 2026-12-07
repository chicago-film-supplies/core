/**
 * A hired unit's two bookings (custody unification rulings 212, 226, 319–330):
 * the customer's on an order and the supplier's on a purchase. An
 * out-of-service step on either is written on both, with the record, in one
 * commit, whichever screen it starts from: the order's lever, the receipt's, or
 * the record itself.
 *
 * One rule per edge with several firing contexts, referenced as
 * {@link HIRE_CUSTODY_STEPS}, for the reason `STOCK_STEPS` is one.
 */
import type { CollectionRule, EnforcementRef, PropagationModule } from "./types.ts";

/** The pairing itself, asserted on the table. */
const HIRE_STEP: EnforcementRef = {
  kind: "test",
  ref: "core/tests/custody-transitions.test.ts::custody transitions - the hire's half of each outbound step (rulings 212, 226)",
  clause:
    "each outbound out-of-service step's inbound half, by hand: a mark off `held` or off a return moves the hire from `held`, not recovered settles it, a reclassification follows, and a chain step moves no hire",
  gates: true,
};

/** Where a return to service puts each booking, asserted on the table. */
const BACK_IN_SERVICE: EnforcementRef = {
  kind: "test",
  ref: "core/tests/custody.test.ts::backInServiceStep: a found unit ends on its order and is stocked on its hire; a closed order does not move",
  clause: "per ladder and stage, the booking's step when its record returns a unit to service, and its undo",
  gates: true,
};

/** The owner change's plan, asserted on its function. */
const OWNER_CHANGE: EnforcementRef = {
  kind: "test",
  ref: "core/tests/out-of-service.test.ts::planOwnerChange: an order's damage moves from CFS to PO-101 to PO-102, the order untouched (ruling 327)",
  clause:
    "the old hire's open units go back to `held`, the new hire's go out of service, the record's two hire sources are rewritten together, and the order's booking and row do not change",
  gates: true,
};

const hireCustodyRules: CollectionRule[] = [
  {
    id: "hire-custody:bookings-to-bookings",
    source: "bookings",
    target: "bookings",
    mode: "co-write",
    invariant:
      "A hired unit's out-of-service step moves both its bookings in one commit. From the ORDER (rulings 212, 226): a mark, its undo, not recovered and its undo also take `hireTransitionFor` on the hire, once per hire named. Whose units they are is read, never guessed: a serialized unit's hire is the inbound booking whose `held` set holds its number; a bulk mark says in `hires` (ruling 324), and one that needs the answer and has none is refused. From the RECEIPT (ruling 320): a settle also closes the customer's side, `lost_to_lost_unrecovered` on the order's booking, and its undo reopens it. The other booking carries no client version: a concurrent change to it is retried, and refuses only when it no longer holds enough units (ruling 329).",
    enforced_by: [HIRE_STEP],
    trigger: "an out-of-service step on a booking whose units are hired",
    fields: [
      { source: ["breakdown"], target: ["breakdown"], transform: "the step's hire half: one out-of-service stage against `held`, by `hireTransitionFor`" },
      { source: ["units"], target: ["units"], transform: "serialized only: the same numbers, between the same two sets" },
    ],
  },
  {
    id: "hire-custody:bookings-to-transactions",
    source: "bookings",
    target: "transactions",
    mode: "co-write",
    invariant:
      "The other booking's half is its own LINELESS movement in the same session, one per (hire row, reason): the inbound slot's arm (`subrent_lost`, `subrent_damaged`, …, `subrent_reclassify`; a settle's `return_to_supplier` is the one that has lines) naming the hire's booking, its row in `path_source_item` and the record in sources[]. The movement that moved the unit physically is the mark's own. One mark of mixed ownership writes one mark movement per owner, each in its own sub-session, because a record's id is its mark's id (ruling 324).",
    enforced_by: [HIRE_STEP],
    trigger: "an out-of-service step on a booking whose units are hired",
    fields: [
      { source: ["uid"], target: ["uid_booking"], transform: "the hire's inbound booking" },
      { source: ["breakdown"], target: ["custody"], transform: "the step's hire half, `from → to`" },
      { source: [], target: ["path_source_item"], transform: "the Subrent row: the one `hires` names, or the one the hire's own mark movement names" },
    ],
  },
  {
    id: "hire-custody:bookings-to-out-of-service",
    source: "bookings",
    target: "out-of-service",
    mode: "co-write",
    invariant:
      "A record opens per OWNER (ruling 324): one for CFS's units and one for each hire row named, each naming its hire in sources[] from the mark, `bookings:<inbound>` and `purchases:<uid>` together (ruling 212). CFS's own units' record names neither. The undo reverses every one of them.",
    trigger: "a mark on hired units",
    fields: [
      { source: ["uid"], target: ["sources", "uid"], transform: "the hire's inbound booking, and the purchase its id's first segment names" },
      { source: ["uid"], target: ["query_by_sources"], transform: "`bookings:<inbound>` and `purchases:<uid>`, together" },
    ],
  },
  {
    id: "hire-custody:record-to-bookings",
    source: "out-of-service",
    target: "bookings",
    mode: "co-write",
    invariant:
      "A record's own resolutions move its bookings, through `back_in_service` (`backInServiceStep`, rulings 212, 325, 330): a FOUND unit ends on its order (`lost → ended`) and is stocked on its hire (`lost → held`); any other out-of-service unit returned to service is stocked on its hire, and the order a damaged one closed does not move; a unit received damaged goes back to `staged`. Taken back, each goes the other way under its own undo code, so undoing a found unit puts its order back to Lost. Refused once the unit has left the shelf.",
    enforced_by: [BACK_IN_SERVICE],
    trigger: "a record's `returned_to_service` changes while it names a booking at an open stage",
    fields: [
      { source: ["breakdown", "returned_to_service"], target: ["breakdown"], transform: "the bucket's change, between the stage and where its `back_in_service` cell sends it" },
      { source: ["units", "returned_to_service"], target: ["units"], transform: "serialized only: the same numbers" },
    ],
  },
  {
    id: "hire-custody:owner-to-bookings",
    source: "out-of-service",
    target: "bookings",
    mode: "co-write",
    invariant:
      "The Owner control (ruling 327, `planOwnerChange`): a record PUT's `hire` moves the record's OPEN units between two hires, or a hire and CFS, in one save. The old hire takes the mark's undo, the new one the mark, and, when the order already reads not recovered, the settle too (ruling 344). The record's sources are rewritten in the same write; its resolved units stay on the original and the open ones go to a sibling, as a reason change splits. The order's booking does not move. Nothing stores the owner.",
    enforced_by: [OWNER_CHANGE],
    trigger: "a record PUT names `hire`",
    fields: [
      { source: ["sources"], target: ["breakdown"], transform: "old hire: the record's reason − n, `held` + n; new hire: `held` − n, the reason + n" },
    ],
  },
];

/**
 * The steps of a transaction that can move a HIRED unit's custody from the
 * order's side or the record's: the hire's half, and the purchase finalized
 * from its bookings. Explicit tuple type for JSR's declaration emit (core#43).
 */
export const HIRE_CUSTODY_STEPS: readonly [
  "hire-custody:bookings-to-bookings",
  "hire-custody:bookings-to-transactions",
  "hire-custody:bookings-to-out-of-service",
  "purchase-custody:purchase-to-receipt",
  "purchase-custody:receipt-to-inbound-bookings",
  "purchase-custody:inbound-bookings-to-purchase",
  "purchase-card:purchases-to-card",
] = [
  "hire-custody:bookings-to-bookings",
  "hire-custody:bookings-to-transactions",
  "hire-custody:bookings-to-out-of-service",
  "purchase-custody:purchase-to-receipt",
  "purchase-custody:receipt-to-inbound-bookings",
  "purchase-custody:inbound-bookings-to-purchase",
  "purchase-card:purchases-to-card",
];

/** Everything `propagation/hire-custody.ts` contributes to the catalog. */
export const hireCustody: PropagationModule = { rules: hireCustodyRules, transactions: [] };
