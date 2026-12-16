/**
 * Movement document schema — Firestore collection: `transactions`
 *
 * An append-only journal of inventory movement. Every event is **one subject**
 * (a booking for custody events, a product for ownership events) plus a set of
 * signed lines, grouped with its siblings by a client-minted `uuid_session`.
 *
 * The collection keeps its name — the journal was migrated in place — but the
 * document is a `Movement`, not the old current-state `Transaction`.
 *
 * ## Four axes
 *
 * Each answers an independent question about the same physical unit:
 *
 * | Axis       | Question                              | Lands on                                  |
 * |------------|---------------------------------------|-------------------------------------------|
 * | `custody`  | How far through this order is it?     | `booking.breakdown` — `CUSTODY_STAGES` |
 * | `lines[]`  | Where is it in the warehouse?         | `locations.products[]`; `quantity_held`   |
 * | `cost`     | What is it carried at on the books?   | `inventory-ledgers.total_cost_basis`      |
 * | `service`  | Is it out of service, and why?        | `out_of_service_breakdown`; per-shelf OOS |
 *
 * `service` is the newest and the only optional one: movements written before
 * it existed carry no key, and read as "no service change" — see
 * {@link MovementServiceType}.
 *
 * `cost` is **cost only, never revenue** — customer-facing money lives in Xero;
 * the only money here is inventory's carrying value.
 *
 * `custody` and `lines` are correlated but not derivable from each other:
 * custody implies the *kind* of place a unit is in ({@link CUSTODY_PLACE_KINDS})
 * but not *which* location, because where a returning unit goes back to is an
 * operator's choice.
 *
 * ## Conservation is structural, not checked
 *
 * A line's contribution to `quantity_held` is
 * `(location.to ? +q : 0) + (location.from ? −q : 0)` — no cross-line
 * summation. `{from: null, to: L3}` reads "entered ownership at L3";
 * `{from: L3, to: null}` reads "left ownership from L3"; both non-null is a
 * move that leaves ownership untouched. A half-move is inexpressible.
 *
 * `lines: []` means **nothing physically moved** — a rebook (the units stay at
 * the customer), an uncounted product's step (no shelves to name), or a `prep`
 * that stages nothing (api-cloudrun#1302: a prep moves units shelf → a staging
 * location, except where the applier exempts it). ⚠️ It *reads* like the shape
 * for a cost-only adjustment too, and that is the trap: no contract pairs
 * `lines: []` with a cost, and `applyMovementToLedger` would fold one to nothing
 * if one did. See the depreciation note on {@link MOVEMENT_TYPES} (core#75).
 *
 * @module
 */
import { z } from "zod";
import { BookedProductUid, BookingId, FirestoreId, isCustomItemUid, ItemUid, MovementId, OutOfServiceId, UnitId, XeroId } from "./_uid.ts";
import { SerialNumber, UnitNumber, UnitSet } from "./unit.ts";
import { chicagoInstant } from "./_datetime.ts";
import { getNodeMeta } from "./zod-walk.ts";
import { rowOffBookingIssue } from "../utils/booking-id.ts";
import {
  ActorRef,
  type ActorRefType,
  type CfsSourceCollectionType,
  DocSource,
  type DocSourceType,
  FirestoreTimestamp,
  type FirestoreTimestampType,
  OOS_FLAG_REASONS,
  OOSReasonEnum,
  type OOSReasonType,
  TimestampFields,
  UidNameRef,
  type UidNameRefType,
} from "./common.ts";
import { type CustodyStage, CustodyStageEnum } from "./_breakdown.ts";
import { CUSTODY_LADDERS } from "./custody-ladders.ts";
import {
  BASIS_SOURCES,
  type BasisSource,
  checkMovementMoneyFacts,
  DECREASE_OFFSETS,
  type DecreaseOffset,
  MOVEMENT_KIND_CODES,
  MOVEMENT_KINDS,
  MOVEMENT_OWNERSHIPS,
  movementKindCodeOf,
  movementKindLadder,
  type MovementOwnership,
  POSTING_DOCUMENTS,
  type PostingDocument,
} from "./movement-kinds.ts";

// ── Movement types ──────────────────────────────────────────────────

/**
 * Every kind of movement, as ONE classifier. There is deliberately no second
 * `kind` field: `type` is required in a strict object and drives
 * {@link getTransactionMultiplier}, so a document can never be half-classified.
 *
 * Grouped by which axes the type carries — see {@link MOVEMENT_CONTRACTS}, which
 * is the machine-readable form of the same grouping.
 *
 * **Removed in the journal migration**, all with zero stored instances in prod
 * AND dev, unreachable from `MANUAL_TRANSACTION_TYPES` and
 * {@link getDisplayTransactionTypes}: `acquisition`, `disposal`,
 * `partial_disposal`, `depreciation_tax`, `depreciation_gaap`. They were the
 * only unclassified branch, which is why `getTransactionMultiplier` used to
 * throw — a live 500 waiting on a type nothing could produce.
 *
 * Asset depreciation IS on the roadmap. When it lands:
 *   - **`depreciation` wants to be ONE type with a `book` field** on the cost
 *     object, not `depreciation_tax` + `depreciation_gaap`. As types they double
 *     every future cost-only event; as a field the book is one dimension.
 *     🔴 **The movement shape does NOT already exist.** This note claimed it
 *     did — *"`lines: []` + a negative `cost`, the same shape a late
 *     landed-cost adjustment uses"* — and that was wrong in three independent
 *     ways, each measured (core#75):
 *       1. **No contract permits it.** `places: null` means "lines must be
 *          empty", and the only entries carrying it are the rebook pair
 *          (`prep` did until api-cloudrun#1302), whose `cost` is `forbidden`. Every cost-bearing type has `places` set, and
 *          `checkMovementContract` then requires at least one line — so
 *          `MovementSchema` rejects `lines: []` beside a cost on **every**
 *          {@link MOVEMENT_TYPES} member. `places: null` + `cost: "required"`
 *          is a pairing {@link MOVEMENT_CONTRACTS} has never carried.
 *       2. **The fold would ignore it anyway.** `applyMovementToLedger`
 *          (`utils/movements.ts`) touches `total_cost_basis_cents` only inside
 *          `delta > 0` / `delta < 0`, where `delta` is
 *          `movementHeldDelta(lines)`. `lines: []` + $500 leaves the basis at
 *          0; the same cost on one `+10` line moves it to 50000.
 *       3. **And it could not reach Xero.** `xeroPostingFor`
 *          (`utils/movements.ts`) terminals a cost-bearing movement whose lines
 *          net to zero as `no_ownership_direction`, deliberately, because a
 *          document like that is malformed today.
 *     So a cost-only event needs all three gates opened, in one change: a
 *     contract entry pairing `places: null` with `cost: "required"`, a
 *     `delta === 0` arm in the fold — which owes its own decision about
 *     `average_unit_cost`, since the basis moves while the quantity does not —
 *     and a posting decision that is not derived from an ownership direction
 *     there is none of.
 *     The "late landed-cost adjustment" cited as precedent is not writable
 *     today either, by the same mechanism. (1) and (2) are pinned in
 *     `tests/movements.test.ts` and (3) in `tests/xero-posting.test.ts`, so the
 *     day someone mints the contract entry is the day a pin goes red rather
 *     than the day the ledger silently stops moving.
 *   - **`disposal` wants to come back as its own type**, even though `write_off`
 *     already covers the mechanics (`out-of-service → null` + `cost`). Finance
 *     reporting a "disposals" line has to tell a disposal from a damage
 *     write-off, and inferring that from "is there an OOS record in `sources[]`"
 *     is inferring cause from effect — the same reason a refund is a credit-note
 *     link and not a `total_cost > 0` test.
 *   - `acquisition` and `partial_disposal` do NOT come back: the first is
 *     `purchase`, and the second is a `disposal` whose quantity is less than
 *     what's held. Quantity already says it.
 *
 * `transfer_increase` / `transfer_decrease` collapsed into a single
 * {@link MOVEMENT_CONTRACTS} `transfer`: they existed only because one row could
 * not say "out of A, into B", which `location: {from, to}` now says. The
 * migration rewrites the stored pairs.
 */
export const MOVEMENT_TYPES = [
  // Custody only — booking-scoped fulfillment, no ownership or cost change.
  //
  // ── W2 (ruling 222): a type states the physical fact and its money cause,
  // never the ladder ──
  //
  // `stage` moves units from a storage shelf onto a staging location and
  // `unstage` moves them back. Each runs on either ladder: `stage` is an
  // order's prep (kind code `prep`) and a purchase's put-away walked back
  // (`put_away_undo`); `unstage` is a prep walked back (`unprep`) and a
  // put-away (`put_away`). The rebook, row-move, `transfer` and `flag` types
  // below absorbed their inbound twins the same way, and `rented_in` /
  // `rented_out` the subrent types. The ladder is the movement's stored
  // `ladder`, and what else the code says is read off the movement id
  // (`schemas/movement-kinds.ts`).
  "stage",
  "unstage",
  "check_out",
  "check_in",
  "mark_damaged",
  "mark_lost",
  // The reachable rewinds. A picker can move custody DOWN the ladder —
  // un-prepping a pick, pulling back a check-out, undoing a return — and until
  // these types existed those transitions emitted
  // NOTHING, because `deriveCustodyTransitions` mapped only the forward
  // direction and an unmapped transition yields no movement by design. The
  // breakdown moved and the journal did not, so the next forward action
  // legitimately re-emitted its `prep`/`check_out` and the two disagreed
  // forever: 16 of the 23 `audit-custody-replay` divergences measured on prod
  // 2026-09-18 are exactly this, across orders #971, #1012 and #897.
  //
  // 🔴 **These are events in their own right, NOT reversals.** A reversal keeps
  // its original's type, names it in `reverses`, and negates its lines; an
  // operator putting units back on the shelf is a new physical fact that undoes
  // no single row — one un-prep can walk back part of each of several earlier
  // preps. Spelling them as their own types is what keeps `reverses` meaning
  // only what it says, and it costs nothing else: every rewind is ownership-neutral
  // and `cost: "forbidden"`, so `getTransactionMultiplier` returns 0 and
  // `xeroPostingFor` skips them on `no_cost_contract` — both DERIVED from the
  // contract, so neither needed an arm.
  //
  // ⭐ **Their contracts are DERIVED, not written** (stock campaign P1): every
  // undo type is listed in `MOVEMENT_UNDOES` beside the forward it walks back,
  // and its contract is that forward's mirrored. The discriminator for whether
  // one belongs is whether a writer can emit it, never whether the vocabulary
  // looks symmetric. Since W2 a prep walked back is an `unstage`, a forward
  // type of its own (ruling 222), so it is no longer an undo type.
  //
  // 🔴 **A mark undo is NOT a way to get a unit back that WAS lost.** That is
  // `return_to_service` below, and the two claim different things: the undo
  // says the loss never happened, so the booking's `lost` falls and the event's
  // out-of-service record is cancelled; a return says it happened and resolved,
  // so the booking keeps `lost: N` forever, exactly as it keeps `damaged: N` past
  // a write-off, because a resolution restores placement without editing
  // history. So the writer must refuse an undo once the record has any
  // `returned_to_service` / `written_off` progress or has been billed, and
  // point at the record instead.
  //
  // ⚠️ `return_to_service` is keyed on the out-of-service RECORD, not on a
  // booking. Its writer is `updateOutOfService`
  // (`api-cloudrun/src/services/outOfService.ts`), since api-cloudrun#1094 step
  // 4 — the out-of-service propagation rule had specified that cowrite before
  // either the type or the writer existed
  // (`schemas/propagation/out-of-service.ts`).
  //
  // ⭐ **A sale rewind exists since stock campaign decision 5** (api-cloudrun#1054):
  // `sale_undo` / `sale_return_undo`, declared with the sale types below. They
  // move ownership and carry a cost, so unlike these they are TYPED REVERSALS.
  "check_out_undo",
  "check_in_undo",
  "mark_lost_undo",
  "mark_damaged_undo",
  // ── cleaning and maintenance, mirroring `mark_damaged` exactly ──
  //
  // Owner, 2026-09-30 (custody-actions P2b, reversing R2): every out-of-service
  // reason is a booking bucket, so a dirty or worn return is its OWN event — an
  // arrival onto the arrival shelf, flagged there by its custody key — rather
  // than a `check_in` with a no-custody `flag` beside it. One type per reason,
  // rather than one generalised `mark_damaged`, so the journal says what came
  // back and a check-in carrying damaged, cleaning and maintenance units writes
  // three movements with three distinct ids (a movement id is
  // `{session}|{type}|{booking}`). Owner choice, 2026-09-30.
  //
  // `ended → cleaning` on a unit already back is a `flag`, as
  // `ended → damaged` is; these four are the at-check-in pair and its undo.
  "mark_cleaning",
  "mark_cleaning_undo",
  "mark_maintenance",
  "mark_maintenance_undo",
  // ── the rebook pair: units that STAY out move to another booking ──
  //
  // A rental extension (api-cloudrun#1235): the
  // customer keeps k of a leg's units past its collection date. Nothing moves
  // physically; what changes is which booking records the k units as `held`,
  // because a booking's window IS its leg's dates. So `rebook_out` takes k off
  // leg A's booking (`custody {held → null}`) and `rebook_in` puts them on leg
  // B's (`{null → held}`), in ONE session.
  //
  // 🔴 **Two types, not one movement carrying a second booking.** A movement has
  // exactly one subject and its id is `{session}|{type}|{subject}`; `custody` is
  // a transition INSIDE that subject. One `held → held` movement would be a no-op
  // on A and invisible on B, so a custody replay would read both bookings as
  // diverged. The pair mirrors `reclass_out`/`reclass_in` below, and names its
  // counterpart booking in `sources[]` the way the reclass names its twin.
  //
  // ⭐ **A second use, any bucket:** the complete-order GRAIN CARRY
  // (api-cloudrun#1204) re-attributes a terminal history (`ended`, `lost_unrecovered`, …)
  // off a pre-#1145 3-segment booking id onto the ids the order now implies. Same
  // shape, `{X → null}` / `{null → X}` for the bucket X it moves, one sub-session
  // per bucket. Nothing in the contract below restricts the bucket.
  //
  // ⚠️ **No undo type.** The inverse of A → B is a rebook B → A, the same pair
  // pointed the other way. The `*_undo` types exist only to walk DOWN the ladder.
  //
  // ⚠️ **Not a custody transition** (`CUSTODY_TRANSITIONS`): a transition is a
  // `from !== to` step within one booking and feeds the operator's action menu.
  // So `custodyTransitionForMovement` answers `null` for both, by design.
  "rebook_out",
  "rebook_in",
  // ── the row-move pair: custody STAYS on its booking and changes ROW ──
  //
  // One-document-model ruling 65a as amended (owner, 2026-11-28, D7): a
  // movement names the document row it acts for (`path_source_item`), and that
  // is a FACT, never edited. When an edit moves a row inside its grain — a
  // regroup or a reorder, same product, leg and kit ancestry, so the same
  // booking — its custody is re-attributed by this pair, in the commit that
  // moves the row and under the row's sub-session: per custody key `k` the row
  // holds `n > 0` units of, `row_move_out` `{k → null}` naming the OLD path and
  // `row_move_in` `{null → k}` naming the NEW one, quantity `n`, on the row's
  // unchanged booking.
  //
  // Nothing moved physically, so no lines, no cost and no ledger effect. The
  // booking's unit sets do not change (it is one booking). Units appear on a
  // pair only when its key is `staged` (api-cloudrun#1553, D4): a prepped
  // roster entry names its row, so the out half names the row's prepped units
  // (checked there) and the in half re-keys them to the new path. The unit
  // replay deletes and re-adds them in one session, netting to nothing. The
  // booking replay nets each pair to zero; the per-row fold (old path −n, new
  // path +n) is an order-independent sum, so a path a later row re-occupies
  // (`item.uid` repeats within a document) is harmless.
  //
  // 🔴 **Not the rebook pair.** A rebook moves units BETWEEN two bookings
  // (A's window to B's), and names its counterpart booking in `sources[]`;
  // this moves the row WITHIN one booking. Rejected alternatives (owner): a
  // pointer patch of `path_source_item` in place (it edits stored movements),
  // and one hop movement carrying a `path_source_item_prev` (it makes the
  // per-row fold order-dependent and adds a field).
  //
  // ⚠️ No undo type and no custody transition, as the rebook pair: the inverse
  // of a move is the move back, and a transition is a `from !== to` step an operator
  // takes. Since W2 the pair runs on both ladders: it absorbed the inbound
  // `receipt_row_move_*` (ruling 222, units allowed).
  "row_move_out",
  "row_move_in",
  // Custody + ownership + cost.
  "sale",
  "sale_return",
  // ── a sale's rewinds and its losses (stock campaign decision 5, api-cloudrun#1054) ──
  //
  // `sale_undo` / `sale_return_undo` are TYPED REVERSALS: a check-out or a
  // return that never happened, on a sale. Unlike the rental rewinds they move
  // ownership and carry a cost, so their contract is the forward's MIRRORED
  // (`MOVEMENT_UNDOES`) and they route through `isReversing` exactly where a
  // `reverses` reversal does: `xeroPostingFor` takes the forward's accounts
  // (no new posting rows) and the fold relieves exactly what the forward
  // restored. The basis of a `sale_undo` is read from the booking's own journal,
  // newest first (`consumeNewestFirst`).
  //
  // `sale_lost` / `sale_damaged` and their undos are CUSTODY ONLY: a sold unit
  // lost or damaged in transit was already the customer's (`ownsKey`), so the
  // event moves no place and no cost — lineless, `places: null`. Before them a
  // sale's `held → lost` was legal and wrote NO movement (gap G6).
  "sale_undo",
  "sale_return_undo",
  "sale_lost",
  "sale_lost_undo",
  "sale_damaged",
  "sale_damaged_undo",
  // Ownership + cost, no order involved.
  "opening_balance",
  "purchase",
  "find",
  "make",
  "adjustment_increase",
  "adjustment_decrease",
  "trade_in",
  "write_off",
  // ── the twin reclass, which is TWO types and one event ──
  //
  // A product CFS both sells and rents is two products (`Combo Hanger` beside
  // `Combo Hanger (Purchase)`), and stock physically moves between them: bought
  // as retail, boxed, then a portion committed to the rental fleet. Six products
  // on prod carry Σ 5,683 units that moved with nothing recording it, so the
  // cost stayed on the twin that was purchased and the other ledger reads zero
  // (api-cloudrun#1068).
  //
  // 🔴 **Two types rather than one, and it is not a stylistic choice.**
  // {@link getTransactionMultiplier} reads the DIRECTION off the contract's
  // `places`, so one type carrying both directions resolves to `0` and
  // `xeroPostingFor` terminals it as `no_ownership_direction`. The pair is what
  // makes each side's direction derivable, exactly as `sale`/`sale_return` are
  // two types for one commercial relationship.
  //
  // 🔴 **And the ends are `outside`, NOT a `products` place kind, because
  // conservation here is STRUCTURAL.** A line contributes
  // `(to ? +q : 0) + (from ? −q : 0)` with no cross-line summation, so a line
  // reading `{from: shelf, to: <the other product>}` nets to ZERO on the ledger
  // it is stored against — it would leave the source's `quantity_held`
  // untouched, which is the one thing a reclass must move. Adding `products` to
  // {@link PLACE_KINDS} would therefore buy a prettier document and a fold that
  // does nothing.
  //
  // ⚠️ **Neither is a member of `MANUAL_MOVEMENT_TYPES`, deliberately**, so
  // `CreateTransactionInput` refuses both and one side cannot be keyed alone.
  // The asymmetry is the whole reason: a cost-bearing DECREASE has the
  // operator's number replaced by the weighted-average share it actually
  // relieved, while an INCREASE accepts it, so "enter the same figure on both
  // sides" yields two ledgers that are each internally consistent, disagree with
  // each other, and trip no detector. The amount must be read back from what the
  // decrease relieved, which only a paired writer can do.
  "reclass_out",
  "reclass_in",
  // ── a subrent: in CFS's custody, not CFS's own (api-cloudrun subrent POs) ──
  //
  // A subrent borrows units from a supplier for a hire window: they go out and
  // come back through the ordinary ladder, then go back to the supplier. Until
  // these existed nothing could say "in our custody, not owned" — every
  // `outside → locations` type ENTERS OWNERSHIP and requires a cost, so a $0
  // `purchase` of 10 rented steamers would have diluted the owned average to
  // half and a weighted-relief return would have destroyed owned basis.
  //
  // - `rented_in` — a supplier's units enter CFS's custody: received from the
  //   supplier (kind code `subrent_in`), a send-back walked back
  //   (`subrent_out_undo`), or a settle walked back (`return_to_supplier_undo`).
  // - `rented_out` — they leave it: sent back (`subrent_out`), a receipt walked
  //   back (`subrent_in_undo`), or SETTLED (`return_to_supplier`): a rented unit
  //   lost or damaged, which goes to the supplier's account as a loss or damage
  //   charge on the hire's bill rather than physically back (api-cloudrun#1360).
  //   A settle carries a service axis and names its out-of-service record; a
  //   send-back of clean units carries none.
  //
  // 🔴 **Neither is `purchase`, `find`, `write_off` or a `check_*`.** A rented
  // movement's `ownership` is `rented`, so the fold moves
  // `InventoryLedger.quantity_rented_in` with `quantity_held`, and the units CFS
  // OWNS (`held − rented_in`), the basis and the average do not move. Both are
  // cost-forbidden: a subrent's money is a job cost on its bill, never an asset
  // cost on a movement. And `rented_in` is not `check_in`, because a customer's
  // units are still in CFS custody (ruling 222).
  //
  // The supplier end is `outside`: a line nets `(to ? +q) + (from ? −q)`, so a
  // non-null supplier endpoint would net the movement to zero and
  // `quantity_held` would never move.
  //
  // Each names its purchase and its supplier, moves the line's INBOUND booking
  // (its custody is required since W2; the settles stored before W2 with no
  // custody step numbered 0 in both projects, measured 2026-12-04), and is
  // raised by the purchase or, for a settle, by the record PUT moving
  // `returned_to_supplier`. On a serialized product they name their units, and
  // a numbered subrent unit's OWNERSHIP is its open history entry's `supplier`
  // (`api-cloudrun/.claude/plans/serialized-subrent.md` § 1).
  "rented_in",
  "rented_out",
  // A purchase walked back: the cost-bearing inbound rewind, a TYPED reversal
  // that relieves the basis its receipt restored, read newest first off the
  // booking's journal as `sale_undo` does.
  "purchase_undo",
  // Placement only — nets to zero on ownership and touches no cost.
  "transfer",
  "return_to_service",
  // ── out of service: a STATE on a shelf, or a PLACE at the record ──
  //
  // Owner, 2026-09-25: a `lost` unit is on no shelf anywhere; a `damaged`,
  // `cleaning` or `maintenance` unit HAS a location — usually in the building,
  // sometimes at a vendor. So the reason is a state and the location is a
  // place, and they are separate facts carried on separate axes:
  //
  // - `flag` changes the STATE of units on a shelf and moves nothing off it:
  //   `{null→r}` flags, `{r→r′}` reclassifies, `{r→null}` clears (a flagged
  //   unit going back into service), `{r→r}` between two shelves moves flagged
  //   units. The flag lands at the destination.
  // - `send_away` moves units off the shelf to the out-of-service RECORD, the
  //   way `check_out` moves them to a booking: a shelf loss (`{null→lost}`) or
  //   a vendor trip (`{damaged→damaged}` for an already-flagged unit). Coming
  //   back is `return_to_service`, as coming back from a customer is `check_in`.
  //
  // Each pairs with the record bucket it produces, as `write_off` pairs with
  // `written_off`: `flag` → `flagged`, `send_away` → `away`. Both are
  // ownership-neutral and cost-forbidden, so `getTransactionMultiplier` returns
  // 0 and `xeroPostingFor` skips them on `no_cost_contract` with no arm of its
  // own. api-cloudrun#768, #1118.
  "flag",
  "send_away",
  // ── the count boundaries: a ledger starts or stops COUNTING ──
  //
  // A `stock_method` flip between `none` and a counted method changes what the
  // ledger claims to KNOW (`quantity_held` null ↔ a number), not where any unit
  // is. Until these existed the flip wrote no movement and stamped a
  // `counted_from` marker on the ledger instead, so a replay had to be told
  // where the journal stopped describing the count (api-cloudrun#1254, #1205).
  // Now the boundary IS a movement, and a replay reads its starting state off
  // the journal (`replayStartsUncounted`).
  //
  // - `count_open` turns an uncounted ledger into a counted one, seeded from the
  //   units owned OFF any shelf. One movement per axis, each a set of lines from
  //   outside ownership: the units out on live rental bookings (`service:
  //   null`, a line per booking), and per out-of-service reason the units away
  //   at the open records (`service: {null → r}`, a line per record, the
  //   records in `sources[]`) — one reason per movement, because a movement
  //   carries one service transition. A product owning nothing off-shelf writes
  //   ONE lineless `count_open` of quantity 0, so the boundary is still in the
  //   journal. The shelves are counted in afterwards by ordinary movements.
  // - `count_close` makes a counted ledger uncounted: lineless and ABSOLUTE.
  //   Held, in-service, the shelves, the basis and the out-of-service breakdown
  //   all go, whatever they were; the held quantity it discarded is reported
  //   (`LedgerFoldResult.countClosedHeld`), never thrown. The writer refuses a
  //   close while units sit on a shelf or carry basis.
  //
  // Both are ownership-axis events with no cost, so `xeroPostingFor` skips them
  // on `no_cost_contract` with no arm of its own. Neither is a manual type, and
  // neither is reversible: a boundary is undone by the opposite boundary.
  //
  // ⚠️ **There are deliberately no markers on the ledger.** A counted ledger
  // born counted (every product created `bulk` or `serialized`) needs nothing:
  // a replay with no boundary in its journal starts at the ledger's birth
  // state. Only a FLIP writes a boundary.
  "count_open",
  "count_close",
  // ── the roster boundaries: a product starts or stops NUMBERING its units ──
  //
  // A serialized product's roster says where each numbered unit is. Until
  // these existed the D9 seed wrote the roster with no movement, so a replay
  // had no starting state and inferred each unit's start from its first
  // movement (api-cloudrun#1254, #1253). Now each roster INTERVAL is bracketed
  // by movements, and the roster is the fold of the journal from empty.
  //
  // - `enroll` gives numbers to units CFS already holds, where they stand. Its
  //   lines are IN PLACE (`from` and `to` the same place), so it moves nothing
  //   on the ledger — `heldDelta` of an in-place line is 0 — while saying where
  //   each named unit is: a shelf (`service: null`, or `{r → r}` for one
  //   record's flagged units, that record in `sources[]`), a record holding
  //   units away (`{r → r}`, the record in `sources[]`), or a booking holding
  //   units out, which the roster records as `unattributed_out` because which
  //   number went to which booking was never written down. One movement per
  //   placement group: a movement carries one service transition and the
  //   roster fold reads one record. A product born `serialized` enrolls 0: one
  //   lineless `enroll`, so every interval still opens with one.
  // - `unenroll` retires the numbers when the product stops being serialized:
  //   in-place lines over shelf and away units (units with a booking refuse
  //   the change before it starts), each named unit leaving the roster. An
  //   empty roster writes one lineless `unenroll` of 0.
  //
  // Both are held-neutral (`getTransactionMultiplier` 0), cost-free (so
  // `xeroPostingFor` skips them on `no_cost_contract`), not manual and not
  // reversible: an interval is closed by the opposite boundary.
  //
  // ⚠️ **There is no roster marker, as there is no ledger marker.** Numbers
  // are never reused (`nextFreeNumbers` draws above every number the product
  // ever had), so a journal holding several intervals folds from empty.
  "enroll",
  "unenroll",
  // ── custody unification W2 (rulings 212, 226, 287, 309; api-cloudrun/.claude/plans/custody-unification-RECORD.md) ──
  //
  // `mark_unrecovered` closes an OPEN outbound loss (ruling 212: `lost` is open,
  // `lost_unrecovered` its terminal twin). It moves no place and no cost: the
  // unit was already at its record, and an owned unit's write-off is its own
  // `write_off`. Ruling 287 appends one per backfilled booking.
  //
  // The `subrent_*` marks are the hire's half of an out-of-service mark on a
  // subrented unit (ruling 226: every such mark writes both bookings). They are
  // custody only, shaped like `sale_lost`: the outbound mark already moved the
  // unit, and the supplier's unit carries no CFS basis. `subrent_reclassify` is
  // the hire's half of a reclassification among damaged, cleaning and
  // maintenance; it is its own inverse.
  "mark_unrecovered",
  "mark_unrecovered_undo",
  "subrent_lost",
  "subrent_lost_undo",
  "subrent_damaged",
  "subrent_damaged_undo",
  "subrent_cleaning",
  "subrent_cleaning_undo",
  "subrent_maintenance",
  "subrent_maintenance_undo",
  "subrent_reclassify",
  // ── C18 (rulings 212, 325, 330) ──
  //
  // A record returns a unit to service: the record's own `return_to_service`
  // (or a clearing flag) moves the unit, and `back_in_service` moves the
  // BOOKING, on either ladder — an order's found unit `lost → ended`, a hire's
  // out-of-service unit back to `held`. It is a record action, not a step an
  // operator takes on a booking, so no transition slot writes it; where it may
  // land is the stage's `back_in_service` (`CUSTODY_LADDERS`).
  "back_in_service",
  "back_in_service_undo",
  // ── C19 (rulings 227, 246, 248, 282, 338): a Buy returned to its vendor ──
  //
  // `purchase_return` sends owned units back: `held → ended`, or an
  // arrived-damaged unit `damaged → damaged_settled`, off a shelf or an
  // out-of-service record. It relieves basis and posts nothing to Xero itself.
  //
  // What Xero owes for the return depends on billing, which keeps moving after
  // it: so each posting is its OWN movement, numbered and lineless, that the
  // ledger fold leaves alone (`isReturnPostingType`). A `return_write_down`
  // expenses returned units the supplier billed and has not credited; a
  // `return_cost_difference` takes off cost of sales what the supplier takes
  // back beyond the basis relieved, and a `return_leftover` (ruling 350) expenses
  // the value left in stock when the last owned unit goes back.
  // `planReturnPostings` (`utils/buy-returns.ts`) decides all three.
  "purchase_return",
  "purchase_return_undo",
  "return_write_down",
  "return_write_down_undo",
  "return_cost_difference",
  "return_cost_difference_undo",
  "return_leftover",
  "return_leftover_undo",
] as const;

/** Union of all movement type string literals. */
export type MovementTypeType = typeof MOVEMENT_TYPES[number];
/** Zod schema for MovementTypeType. */
export const MovementTypeEnum: z.ZodType<MovementTypeType> = z.enum(MOVEMENT_TYPES);

// ── Placement kinds ─────────────────────────────────────────────────

/**
 * The kinds of place a unit can be in. `"outside"` is the absence of a place —
 * a `null` side of `location`, meaning outside CFS's CUSTODY entirely: the
 * supplier a unit was bought from or is rented from, the customer a unit was
 * sold to, the void a write-off sends it to. Ownership is a separate question
 * since subrents (a `rented_in` / `rented_out` crosses this boundary without owning).
 */
export const PLACE_KINDS = ["locations", "bookings", "out-of-service", "outside"] as const;
/** One kind of place a unit can occupy. */
export type PlaceKindType = typeof PLACE_KINDS[number];

/**
 * **Location is a total function**: every owned unit is in exactly one kind of
 * place, determined by its custody key. Consumed by the balance checker (rule 2)
 * and by every writer, so the mapping exists once.
 *
 * `held` is the one key whose place depends on the booking: a rental's units sit
 * at the booking until they come back, a sale's units left ownership at the
 * point of sale and are nowhere.
 *
 * 🔴 **`damaged` is a STATE and `lost` is a PLACE, and they are not symmetric
 * however much the two keys look alike.** A damaged unit is *on a shelf* — it
 * is physically present, CFS knows exactly where it is, and it is merely not
 * available; a lost unit is off-shelf and pending a resolution, which is the
 * same shape as `held`. Mapping `damaged` to `out-of-service` said a broken unit
 * is nowhere in particular, and it contradicted `write_off`'s own contract
 * comment below — *"an operator finding a broken unit on a shelf can write it
 * off from there"* — which presupposes exactly what this table denied.
 *
 * ⚠️ So `quantity_out_of_service` can no longer be read off the movement
 * ENDPOINT alone: a damaged unit never touches an `out-of-service` place. See
 * `deriveServiceQuantities`, which carries one term per kind and they are
 * disjoint by construction.
 */
export const CUSTODY_PLACE_KINDS: Readonly<
  Record<CustodyStage, readonly PlaceKindType[]>
> = {
  quoted: ["locations"],
  committed: ["locations"],
  transit_to_holder: ["bookings", "outside"],
  staged: ["locations"],
  held: ["bookings", "outside"],
  transit_to_owner: ["bookings", "outside"],
  ended: ["locations"],
  lost: ["out-of-service"],
  damaged: ["locations"],
  // States on a shelf, like `damaged`: a dirty or worn unit is in the building.
  cleaning: ["locations"],
  maintenance: ["locations"],
  lost_unrecovered: ["out-of-service", "outside"],
  // Ruling 307: no outbound step reaches it; settled is gone, as on the inbound ladder.
  damaged_settled: ["outside"],
};

/**
 * {@link CUSTODY_PLACE_KINDS} for the INBOUND ladder (`schemas/_booking-types.ts`):
 * the kind of place a purchase's unit is in, per inbound key. Its own table rather
 * than more rows in the outbound one, because five keys are spelled the same on
 * both ladders (`quoted`, `lost`, `damaged` and the two transit keys) and mean a
 * different place on each — a lost RENTED unit has been settled with the supplier
 * and is nowhere, where an outbound `lost` unit is at its out-of-service record.
 * A check that looked an inbound key up in the outbound table would validate it
 * against the wrong place, silently; so `checkMovementContract` reads the table of
 * the movement's own stored `ladder`.
 *
 * `damaged` is OPEN since the W2 cutover (ruling 226): a unit received broken,
 * or a subrented unit marked damaged, is on a CFS shelf with its record and
 * still owed to (or claimable from) the supplier. The settle moves it to
 * `damaged_settled`, which is gone (`outside`), the twin of `lost_unrecovered`.
 */
export const INBOUND_CUSTODY_PLACE_KINDS: Readonly<
  Record<CustodyStage, readonly PlaceKindType[]>
> = {
  quoted: ["outside"],
  committed: ["outside"],
  transit_to_holder: ["outside"],
  staged: ["locations"],
  // A held unit may go out on an outbound booking or be flagged on a record.
  held: ["locations", "bookings", "out-of-service"],
  transit_to_owner: ["outside"],
  ended: ["outside"],
  lost: ["out-of-service"],
  damaged: ["locations"],
  cleaning: ["locations"],
  maintenance: ["locations"],
  lost_unrecovered: ["outside"],
  damaged_settled: ["outside"],
};

// ── The per-kind contract ───────────────────────────────────────────

/**
 * How the three axes may be filled for one movement type.
 *
 * Fixing this per type is what makes a missing axis a validation error rather
 * than a silent zero, a stray axis a validation error, and reversal a pure
 * negate-every-line transform. It is `hasCosts(type)` generalized to all three
 * axes.
 *
 * `custody: "with_booking"` — required exactly when `uid_booking` is set. Sales
 * are the only types that legitimately happen both ways: 247 stored rows are
 * order-sourced (a booking's units being sold), and the manual transaction form
 * lets an operator key an off-the-shelf sale with no order at all.
 */
/**
 * Which booking ladder a movement's `uid_booking` and custody pair belong to:
 * `outbound` (an order's booking) or `inbound` (a purchase's); both are in
 * `bookings`, whose `ladder` field says which (ruling 233). Named for the LADDER, not the side, because core's `Side`
 * (`schemas/side.ts`) is `receivable | payable` and means the document, not the
 * direction units travel.
 */
export const BOOKING_LADDERS = ["outbound", "inbound"] as const;
/** One {@link BOOKING_LADDERS} member. */
export type BookingLadderType = typeof BOOKING_LADDERS[number];

export interface MovementContract {
  /**
   * The forward type a COST-BEARING undo says never happened (`sale_undo`,
   * `sale_return_undo`, `purchase_undo`), or `null`. Exact relief is a money
   * fact, so these three keep it on the type (ruling 222): the fold relieves
   * what the forward added and `xeroPostingFor` takes the forward's accounts.
   *
   * ⚠️ **A custody-only undo type reads `null` here** although its contract is
   * still derived by mirroring its forward ({@link MOVEMENT_UNDOES}). Whether a
   * movement walks another back is a fact of its kind CODE, read off its id
   * (`MOVEMENT_KIND_UNDOES`, `isReversing` in `utils/movements.ts`), because
   * W2's merges put a forward and an undo under one type.
   */
  undoes: MovementTypeType | null;
  /**
   * The booking ladders a movement of this type may name its booking on —
   * empty EXACTLY when `booking` is `forbidden`. Derived from the kind codes
   * whose type this is (`movementKindLadder`), so a merged type such as
   * `stage` runs on both and `check_out` on the outbound one only. A stored
   * movement states its own `ladder`, and the schema checks it against its
   * code's (ruling 222).
   */
  ladders: readonly BookingLadderType[];
  /** Whether the custody axis must, must not, or (with a booking) must appear. */
  custody: "required" | "forbidden" | "with_booking";
  /** Whether the cost axis must or must not appear. */
  cost: "required" | "forbidden";
  /** `null` ⇒ `lines` must be empty (nothing physically moved). */
  places: { from: readonly PlaceKindType[]; to: readonly PlaceKindType[] } | null;
  /** Whether a `uid_booking` subject must, must not, or may appear. */
  booking: "required" | "forbidden" | "optional";
  /**
   * Whether the {@link MovementServiceType} axis must be an axis, must be
   * `null`, or may be either. The KEY is always present; this is about its
   * VALUE, which is why the third arm is `nullable` and not `optional`.
   *
   * `nullable` only where a movement may or may not change service state:
   * a `write_off` from a shelf of units that were never flagged changes none,
   * and one of flagged units clears them. `mark_damaged` / `mark_damaged_undo`
   * are `forbidden`, deliberately — their in-place damage is carried by the
   * custody axis (`custody.to === "damaged"`), and a second carrier on the same
   * movement is how a unit gets counted twice.
   */
  service: "required" | "forbidden" | "nullable";
  /**
   * Whether the movement may name WHICH units moved (`Movement.units`).
   * `allowed` means the list may be empty or non-empty; `forbidden` means it
   * must be empty or absent.
   *
   * `forbidden` only on the twin reclass. A unit's identity belongs to ONE
   * product's roster. A reclass ends the units' ownership under this product
   * and starts it under another, so a `uid_unit` carried across would name a
   * unit on the wrong product's roster.
   */
  units: "forbidden" | "allowed";
  /**
   * Whether the type may be written with `lines: []` for an UNCOUNTED product
   * (`InventoryLedger.quantity_held: null`), which has no shelves for a line
   * to name.
   *
   * `lineless` on the booking ladder (check-out, check-in, the marks, a shelf
   * flag, a sale and its return, every undo) and on the two record
   * resolutions an uncounted unit can reach (`return_to_service`,
   * `write_off`). An uncounted product's units are still delivered, returned,
   * lost and damaged, and each of those is still a movement, so the custody
   * journal and the out-of-service record stay complete. What the movement
   * cannot say is WHERE: there is no shelf, so it carries the custody step and
   * no line.
   *
   * `refused` on everything that only means anything as a count: buying,
   * counting, adjusting, reclassing, a transfer between shelves, a vendor
   * trip off a flagged shelf.
   *
   * ⚠️ **The schema cannot see the ledger, so it accepts a lineless
   * `lineless` type for ANY product.** The fold is what refuses one on a
   * COUNTED ledger — `LedgerFoldResult.linelessCountedQuantity`, on the same
   * writer-refuses / scan-counts split as `basisUnderflowCents`. A lineless
   * check-out on a counted ledger would move custody and leave the shelf
   * holding units that left it.
   *
   * ⚠️ **A lineless cost-bearing movement must state a ZERO cost.** That is
   * the core#75 trap: `lines: []` beside a non-zero cost is a cost-only event
   * the fold folds to nothing. An uncounted ledger carries no basis, so zero is
   * also the true cost.
   */
  uncounted: "lineless" | "refused";
  /**
   * Whether `path_source_item` — the row of the booking's source document the
   * movement acts for — must or must not appear (one-document-model rulings 65
   * and 65a). DERIVED from {@link booking} when the table is built:
   * `with_booking` on either ladder, `forbidden` where no booking is allowed.
   *
   * `with_booking` is the {@link custody} column's precedent: the row is
   * required exactly when `uid_booking` is set. A row belongs to a booking, so
   * a bookingless `transfer`, `flag` or `sale` (a store transfer, an
   * out-of-service flag, a counter sale) has none to name, and requiring it
   * outright on the outbound ladder would refuse all three. Every inbound
   * movement names a booking, so `with_booking` there is `required` in effect.
   *
   * ⭐ **Outbound joined in the ruling-65a window** (2026-11-28; live in prod
   * 2026-11-29, api 0.428.0), a hard
   * cutover with its backfill: until then outbound read `forbidden`, so no
   * per-row custody could be built for an order's lines.
   */
  source_item: "with_booking" | "forbidden";
}

/** A returned Buy's Xero posting, forward or undone: money on the purchase's booking, nothing moved. */
const RETURN_POSTING_CONTRACT: BaseMovementContract = {
  custody: "forbidden",
  cost: "required",
  places: null,
  booking: "required",
  service: "forbidden",
  units: "forbidden",
  uncounted: "refused",
};

/**
 * The hand-written half of {@link MOVEMENT_CONTRACTS}: every type that is not an
 * undo. `undoes` is filled in for all of them as `null` when the table is built.
 */
const FORWARD_CONTRACTS: Readonly<Record<ForwardMovementTypeType, BaseMovementContract>> = {
  // A stage is a PHYSICAL move: units leave their shelf for a staging location
  // (api-cloudrun#1302, ruling 1 — Fillmore stages in Staging - Back, Staging -
  // Front and a van packed the night before). It was `places: null` until then,
  // which left prepped units showing on their shelf until check-out.
  //
  // Since shelf-free-count, EVERY prep on a counted ledger writes lines: one
  // whose units stay put is an in-place `L → L` line at their shelf, so
  // prepped units always have a location (any role) and the fold can count
  // them per location (`quantity_prepped`). `uncounted: "lineless"` keeps a
  // lineless prep legal in the SCHEMA for an uncounted product, and for the
  // two exemptions that outlive the backfill until phase 4 (an unprep of a
  // historical lineless prep, a revert's release). The fold reports any other
  // as `linelessCountedQuantity`.
  //
  // ⚠️ Roll-forward only: a stored lined prep fails every parse on a core older
  // than this one.
  //
  // On the inbound ladder a stage is a put-away walked back (kind code
  // `put_away_undo`): received units back onto staging.
  stage: {
    custody: "required",
    cost: "forbidden",
    places: { from: ["locations"], to: ["locations"] },
    booking: "required",
    service: "forbidden",
    units: "allowed",
    uncounted: "lineless",
  },
  // Staging → storage: a prep walked back (`unprep`), or a purchase's received
  // units put away (`put_away`). Cost-forbidden: the units are already owned (a
  // buy) or already in custody (a subrent); it changes only where they are.
  // `lineless` for the uncounted product and for the backfill's put-away of
  // units a historic receipt already shelved (written by the backfill, ledger
  // untouched).
  unstage: {
    custody: "required",
    cost: "forbidden",
    places: { from: ["locations"], to: ["locations"] },
    booking: "required",
    service: "forbidden",
    units: "allowed",
    uncounted: "lineless",
  },
  check_out: {
    custody: "required",
    cost: "forbidden",
    places: { from: ["locations"], to: ["bookings"] },
    booking: "required",
    service: "forbidden",
    units: "allowed",
    uncounted: "lineless",
  },
  check_in: {
    custody: "required",
    cost: "forbidden",
    places: { from: ["bookings"], to: ["locations"] },
    booking: "required",
    service: "forbidden",
    units: "allowed",
    uncounted: "lineless",
  },
  // A damaged return IS a return that also sets a flag — identical in places to
  // `check_in`, so `allocationSide` answers `"to"` and the return flow picks the
  // destination shelf exactly as a clean return does. That shelf is knowable
  // ONLY at the moment of the return and cannot be reconstructed afterwards,
  // which is why this had to land before `mark_damaged` became operator-
  // reachable rather than after.
  //
  // ⚠️ **`from` is `bookings` alone, and a shelf-discovered damage is NOT a
  // narrower version of this movement — it is a `flag`.** A unit found broken
  // on a shelf changes no place, so it is flagged where it stands: `{null →
  // damaged}`, carrying custody `ended → damaged` when it is a booking's
  // returned unit (`ended_to_damaged` in `CUSTODY_TRANSITIONS`) and none
  // when an operator opens a standalone record. Widening `from` to `locations`
  // would also flip `allocationSide` to `"both"` and demand a SOURCE shelf on a
  // return whose source is the booking.
  mark_damaged: {
    custody: "required",
    cost: "forbidden",
    places: { from: ["bookings"], to: ["locations"] },
    booking: "required",
    service: "forbidden",
    units: "allowed",
    uncounted: "lineless",
  },
  // `locations` is a legitimate origin here and NOT for `mark_damaged`, and the
  // asymmetry is the model rather than an oversight: a unit that should be on a
  // shelf and cannot be found genuinely leaves that shelf — "it's no longer on a
  // shelf, but it is expecting a resolution" — so the loss is a real movement
  // with a real source. `allocationSide` therefore answers `"from"`, and the
  // operator names the shelf the unit is going missing from.
  mark_lost: {
    custody: "required",
    cost: "forbidden",
    places: { from: ["bookings", "locations"], to: ["out-of-service"] },
    booking: "required",
    service: "forbidden",
    units: "allowed",
    uncounted: "lineless",
  },
  // ── the reachable rewinds are NOT here ──
  // Every `*_undo` contract is DERIVED below as its forward
  // twin's contract with `places` swapped end for end — see `MOVEMENT_UNDOES`.
  // They used to be seven hand-mirrored rows, of which only `places` was ever
  // checked against the forward.
  //
  // `mark_damaged`, for the two other in-building reasons. The custody key
  // carries the flag (`custody.to === "cleaning"`), so `service` is forbidden
  // for the reason `MovementContract.service` gives.
  mark_cleaning: {
    custody: "required",
    cost: "forbidden",
    places: { from: ["bookings"], to: ["locations"] },
    booking: "required",
    service: "forbidden",
    units: "allowed",
    uncounted: "lineless",
  },
  mark_maintenance: {
    custody: "required",
    cost: "forbidden",
    places: { from: ["bookings"], to: ["locations"] },
    booking: "required",
    service: "forbidden",
    units: "allowed",
    uncounted: "lineless",
  },
  // ── the rebook pair ──
  // `places: null` as `prep` has: the units are at the customer before and
  // after, so no line exists to write and the multiplier is 0. The custody axis
  // is one-sided on each half (`{held → null}`, `{null → held}`), which
  // `MovementCustody` allows. No ledger, location or cost effect.
  rebook_out: { custody: "required", cost: "forbidden", places: null, booking: "required", service: "forbidden", units: "allowed", uncounted: "lineless" },
  rebook_in: { custody: "required", cost: "forbidden", places: null, booking: "required", service: "forbidden", units: "allowed", uncounted: "lineless" },
  // The row-move pair: one-sided custody on ONE booking, nothing physical, and
  // `units: "forbidden"` because the booking's unit sets do not change. See the
  // vocabulary.
  // Units are ALLOWED on the outbound pair (api-cloudrun#1553, D4) for one
  // reason: a PREPPED roster entry names its row, so a pair carrying `staged`
  // names the row's prepped units and the roster re-keys them to the new path
  // (`foldRosterUnits`). The booking's unit SETS still do not change — the
  // booking replay nets each pair to zero. Any other key names none.
  row_move_out: { custody: "required", cost: "forbidden", places: null, booking: "required", service: "forbidden", units: "allowed", uncounted: "lineless" },
  row_move_in: { custody: "required", cost: "forbidden", places: null, booking: "required", service: "forbidden", units: "allowed", uncounted: "lineless" },
  // A one-sided line: the units leave both the shelf and ownership, and that is
  // what drops `quantity_held`.
  //
  // Both `locations` and `bookings` are legitimate origins, and this is not a
  // compatibility carve-out: an off-the-shelf sale takes units straight off a
  // shelf, while an order-scoped sale whose units were already checked out takes
  // them from the booking they are sitting at. Constraining to one would make the
  // other unwritable.
  sale: {
    custody: "with_booking",
    cost: "required",
    places: { from: ["locations", "bookings"], to: ["outside"] },
    booking: "optional",
    service: "forbidden",
    units: "allowed",
    uncounted: "lineless",
  },
  // A no-refund return is the same event with `cost.amount === 0` — the zero IS
  // the decision, which is why cost is required rather than nullable here.
  sale_return: {
    custody: "with_booking",
    cost: "required",
    places: { from: ["outside"], to: ["locations"] },
    booking: "optional",
    service: "forbidden",
    units: "allowed",
    uncounted: "lineless",
  },
  opening_balance: {
    custody: "forbidden",
    cost: "required",
    places: { from: ["outside"], to: ["locations"] },
    booking: "forbidden",
    service: "forbidden",
    units: "allowed",
    uncounted: "refused",
  },
  // A buy's receipt: `committed → staged` on the line's INBOUND booking (7a,
  // C3), so the receipt is an inbound custody step as a check-out is an
  // outbound one. Received units land in CFS staging (`staged` places at
  // `locations`).
  purchase: {
    custody: "required",
    cost: "required",
    places: { from: ["outside"], to: ["locations"] },
    booking: "required",
    service: "forbidden",
    units: "allowed",
    uncounted: "refused",
  },
  find: {
    custody: "forbidden",
    cost: "required",
    places: { from: ["outside"], to: ["locations"] },
    booking: "forbidden",
    service: "forbidden",
    units: "allowed",
    uncounted: "refused",
  },
  make: {
    custody: "forbidden",
    cost: "required",
    places: { from: ["outside"], to: ["locations"] },
    booking: "forbidden",
    service: "forbidden",
    units: "allowed",
    uncounted: "refused",
  },
  adjustment_increase: {
    custody: "forbidden",
    cost: "required",
    places: { from: ["outside"], to: ["locations"] },
    booking: "forbidden",
    service: "forbidden",
    units: "allowed",
    uncounted: "refused",
  },
  adjustment_decrease: {
    custody: "forbidden",
    cost: "required",
    places: { from: ["locations"], to: ["outside"] },
    booking: "forbidden",
    service: "forbidden",
    units: "allowed",
    uncounted: "refused",
  },
  trade_in: {
    custody: "forbidden",
    cost: "required",
    places: { from: ["locations"], to: ["outside"] },
    booking: "forbidden",
    service: "forbidden",
    units: "allowed",
    uncounted: "refused",
  },
  // ── the twin reclass ──
  // Mirrors of `adjustment_decrease` / `adjustment_increase`: the units leave
  // ownership OF THIS PRODUCT and enter ownership of the other one. The pair is
  // recoverable from either end through `sources[]`, which is where the
  // counterpart movement and the counterpart product are named — a `sources[]`
  // entry is not a place, so it cannot disturb the fold.
  reclass_out: {
    custody: "forbidden",
    cost: "required",
    places: { from: ["locations"], to: ["outside"] },
    booking: "forbidden",
    service: "forbidden",
    units: "forbidden",
    uncounted: "refused",
  },
  reclass_in: {
    custody: "forbidden",
    cost: "required",
    places: { from: ["outside"], to: ["locations"] },
    booking: "forbidden",
    service: "forbidden",
    units: "forbidden",
    uncounted: "refused",
  },
  // ── a subrent (see `MOVEMENT_TYPES`) ──
  // `cost: "forbidden"` is the whole point. `units: "allowed"`: a serialized
  // product can be subrented, and the opened history entry's `supplier` says
  // whose each numbered unit is; a returned vendor unit's number goes vacant
  // like any departure (D8). Both are custody steps on the line's INBOUND
  // booking (7a C3), always: the settles stored before W2 with no custody step
  // numbered 0 in both projects (2026-12-04), so custody is `required`.
  //
  // `service: "nullable"`: a receipt or a send-back moves clean units with no
  // axis; a SETTLE (kind code `return_to_supplier`) resolves an out-of-service
  // record's units — a flagged unit off its shelf, or a lost or away unit from
  // the record — and carries the axis, which makes the record-naming rule run
  // (rule 4 below). Its walk-back (`return_to_supplier_undo`) is a `rented_in`
  // landing back at the record, which is why `rented_in` may land at one.
  rented_in: {
    custody: "required",
    cost: "forbidden",
    places: { from: ["outside"], to: ["locations", "out-of-service"] },
    booking: "required",
    service: "nullable",
    units: "allowed",
    uncounted: "refused",
  },
  rented_out: {
    custody: "required",
    cost: "forbidden",
    places: { from: ["locations", "out-of-service"], to: ["outside"] },
    booking: "required",
    service: "nullable",
    units: "allowed",
    uncounted: "refused",
  },
  // No custody: the booking keeps `damaged: N` forever — a terminal key and part
  // of its history — so removing it would break `sum(breakdown) === quantity`.
  // A write-off removes ownership, not history.
  //
  // `locations` is allowed alongside `out-of-service` because requiring a unit to
  // pass through an OOS record before it can be written off is a workflow rule,
  // not a physical one — an operator finding a broken unit on a shelf can write
  // it off from there.
  write_off: {
    custody: "forbidden",
    cost: "required",
    places: { from: ["out-of-service", "locations"], to: ["outside"] },
    booking: "forbidden",
    service: "nullable",
    units: "allowed",
    uncounted: "lineless",
  },
  // Nets to zero on ownership, so it has no cost object to mis-gate — which is
  // what made #286 (a costed transfer corrupting the basis) possible.
  // THE one movement that changes a unit's location (owner, 2026-09-27: one
  // route moves units between locations). Its `service` is `null` for units
  // that are in service, or `{r → r}` for one out-of-service record's flagged
  // units, which travel WITH their flag — and then `sources[]` names that
  // record, because a location carries one flagged count with no reason and a
  // record finds its units only through `query_by_sources`.
  //
  // `booking: "optional"` (api-cloudrun#1302, ruling 9): a RESTAGE — staged units
  // moving Back → Front → Van — is a transfer naming the booking whose units
  // they are, so its `stores` moves in the same write. Custody stays
  // forbidden: the units are prepped before and after. `forbidden` was never a
  // deliberate exclusion — transfer was defined as a pure place move before
  // staging existed.
  transfer: {
    custody: "forbidden",
    cost: "forbidden",
    places: { from: ["locations"], to: ["locations"] },
    booking: "optional",
    service: "nullable",
    units: "allowed",
    uncounted: "refused",
  },
  // The found-and-returned resolution: a unit recorded lost turns up and goes
  // back on a shelf. Until this existed `out-of-service` was a ONE-WAY place —
  // `write_off` was the only contract with `from: ["out-of-service"]`, so a unit
  // that entered could leave only by being written off, and the other resolution
  // the workflow actually has had no expression at all.
  //
  // ⚠️ **`find` is not this, and reaching for it silently inflates stock.**
  // `find` is `outside → locations` for a unit CFS did not previously own, so it
  // is cost-bearing and ADDS to `quantity_held`. A lost unit never left
  // `quantity_held` — `deriveServiceQuantities` subtracts it from
  // `quantity_in_service`, not from the held count — so restoring it must be
  // ownership-neutral. Hence the same shape as `transfer`: no custody, no cost,
  // and `hasCosts` therefore routes it to `xeroPostingFor`'s
  // `no_cost_contract` skip with no arm of its own.
  //
  // `booking: "forbidden"` because the resolution belongs to the out-of-service
  // RECORD, not to whichever booking happened to lose the unit — one record can
  // outlive its order, and `returned_to_service` is keyed on the record.
  return_to_service: {
    custody: "forbidden",
    cost: "forbidden",
    places: { from: ["out-of-service"], to: ["locations"] },
    booking: "forbidden",
    service: "nullable",
    units: "allowed",
    uncounted: "lineless",
  },
  // ── out of service ──
  // In place. `with_booking` rather than `forbidden`: a booking `returned →
  // damaged` changes a custody key and is this movement, while a check-in
  // cleaning flag, a reclassification or a move of flagged units changes none
  // and names its booking in `sources[]` instead.
  //
  // ⚠️ **In place, always** — every line's `from` and `to` are the SAME
  // location (owner, 2026-09-27). A flag changes what units ARE where they
  // stand; moving flagged units is a `transfer` carrying `{r → r}`. The places
  // are `locations → locations` only because a line needs two ends, which is
  // why `allocationSide("flag")` answers `"both"` without meaning a flag moves.
  flag: {
    custody: "with_booking",
    cost: "forbidden",
    places: { from: ["locations"], to: ["locations"] },
    booking: "optional",
    service: "required",
    units: "allowed",
    uncounted: "lineless",
  },
  // ── a sale's losses: custody only ──
  // The units left CFS ownership at the sale, so a loss or damage in transit is
  // the customer's: no place, no cost, no line. The custody pair (`held → lost`,
  // `held → damaged`) is the whole event, which is what makes it replayable.
  sale_lost: { custody: "required", cost: "forbidden", places: null, booking: "required", service: "forbidden", units: "allowed", uncounted: "lineless" },
  sale_damaged: { custody: "required", cost: "forbidden", places: null, booking: "required", service: "forbidden", units: "allowed", uncounted: "lineless" },
  // ── custody only, W2 (rulings 212, 226; see `MOVEMENT_TYPES`) ──
  // An open loss closed (`lost → lost_unrecovered`): the unit is already at its
  // record, so nothing moves but the booking's custody.
  mark_unrecovered: { custody: "required", cost: "forbidden", places: null, booking: "required", service: "forbidden", units: "allowed", uncounted: "lineless" },
  // The hire's half of a mark on a subrented unit: the outbound mark moved the
  // unit, and a supplier's unit carries no CFS basis.
  subrent_lost: { custody: "required", cost: "forbidden", places: null, booking: "required", service: "forbidden", units: "allowed", uncounted: "lineless" },
  subrent_damaged: { custody: "required", cost: "forbidden", places: null, booking: "required", service: "forbidden", units: "allowed", uncounted: "lineless" },
  subrent_cleaning: { custody: "required", cost: "forbidden", places: null, booking: "required", service: "forbidden", units: "allowed", uncounted: "lineless" },
  subrent_maintenance: { custody: "required", cost: "forbidden", places: null, booking: "required", service: "forbidden", units: "allowed", uncounted: "lineless" },
  subrent_reclassify: { custody: "required", cost: "forbidden", places: null, booking: "required", service: "forbidden", units: "allowed", uncounted: "lineless" },
  // The booking's half of a record's return to service (C18): the record's own movement moved the unit.
  back_in_service: { custody: "required", cost: "forbidden", places: null, booking: "required", service: "forbidden", units: "allowed", uncounted: "lineless" },
  // A Buy sent back to its vendor. `service: "nullable"`: a flagged or away unit
  // may go back too, clearing its flag (ruling 248).
  purchase_return: {
    custody: "required",
    cost: "required",
    places: { from: ["locations", "out-of-service"], to: ["outside"] },
    booking: "required",
    service: "nullable",
    units: "allowed",
    uncounted: "refused",
  },
  // Its Xero postings (ruling 282): money only, so no place, no custody and no units.
  return_write_down: RETURN_POSTING_CONTRACT,
  return_cost_difference: RETURN_POSTING_CONTRACT,
  return_leftover: RETURN_POSTING_CONTRACT,
  // Shelf → record. `booking: "forbidden"` for the reason `return_to_service`
  // gives: the trip belongs to the RECORD, not to whichever order happened to
  // surface it, and the booking (if any) is named in `sources[]`.
  send_away: {
    custody: "forbidden",
    cost: "forbidden",
    places: { from: ["locations"], to: ["out-of-service"] },
    booking: "forbidden",
    service: "required",
    units: "allowed",
    uncounted: "refused",
  },
  // ── the count boundaries (see `MOVEMENT_TYPES`) ──
  // `count_open` enters ownership AT the off-shelf places: a booking holding
  // units out on a rental, or an out-of-service record holding units away.
  // `outside → X` makes it +1 to `getTransactionMultiplier`, which is what files
  // it on the ownership axis. `service: "nullable"` because the booking axis is
  // in service and each record axis is not; rule 4 then requires a record line
  // to name its reason and a booking line to name none. `lineless` because a
  // product owning nothing off-shelf still writes its boundary. `units:
  // "forbidden"`: a serialized product's units are placed by its roster's
  // `enroll`, never by a count.
  count_open: {
    custody: "forbidden",
    cost: "forbidden",
    places: { from: ["outside"], to: ["bookings", "out-of-service"] },
    booking: "forbidden",
    service: "nullable",
    units: "forbidden",
    uncounted: "lineless",
  },
  // `places: null` — nothing moves; the fold sets the count to null absolutely.
  count_close: {
    custody: "forbidden",
    cost: "forbidden",
    places: null,
    booking: "forbidden",
    service: "forbidden",
    units: "forbidden",
    uncounted: "lineless",
  },
  // ── the roster boundaries (see `MOVEMENT_TYPES`) ──
  // In place, always: every line's `from` and `to` are the SAME place, so the
  // kinds on both sides are the same list and the multiplier reads 0. `lineless`
  // for the zero-unit interval (a product born serialized; a teardown of an
  // empty roster). `uid_booking` stays null: a booking an enroll names is a
  // PLACE on a line, never the movement's subject, because the units are not
  // attributed to it.
  enroll: {
    custody: "forbidden",
    cost: "forbidden",
    places: { from: ["locations", "bookings", "out-of-service"], to: ["locations", "bookings", "out-of-service"] },
    booking: "forbidden",
    service: "nullable",
    units: "allowed",
    uncounted: "lineless",
  },
  // No `bookings`: a teardown is refused while any unit is with a booking.
  unenroll: {
    custody: "forbidden",
    cost: "forbidden",
    places: { from: ["locations", "out-of-service"], to: ["locations", "out-of-service"] },
    booking: "forbidden",
    service: "nullable",
    units: "allowed",
    uncounted: "lineless",
  },
};

/**
 * Every UNDO type and the forward type it says never happened — the one
 * declaration the undo contracts are built from. Pinned against each
 * transition's inverse arm (`CUSTODY_TRANSITIONS`, `inverseTransition`) by
 * `tests/custody-transitions.test.ts`, so a transition pair and its movement
 * pair cannot disagree.
 *
 * 🔴 **`mark_lost_undo` mirrors `mark_lost` EXACTLY, including the widening on
 * its origin.** A loss may come off the booking (`held → lost`) or off a shelf
 * (`ended → lost`, api-cloudrun#1118), so its undo puts the unit back at
 * either. The writer takes the destination from the consumed record's own mark
 * lines — never re-derived from the breakdown.
 *
 * ⚠️ **A rewind is an event in its own right, not a `reverses` reversal**
 * (see {@link MOVEMENT_TYPES}): one un-prep can walk back part of each of
 * several preps. What it shares with a reversal is the mirrored contract, and —
 * for the three that carry cost — the exact relief.
 *
 * Since W2 this lists undo TYPES. A walk-back merged into a forward type
 * (`unprep` and `put_away` are both `unstage`; `subrent_out_undo` is a
 * `rented_in`) is not one; its undo-ness is its kind code's
 * (`MOVEMENT_KIND_UNDOES`).
 */
export const UNDO_MOVEMENT_TYPES = [
  "check_out_undo",
  "check_in_undo",
  "mark_lost_undo",
  "mark_damaged_undo",
  "mark_cleaning_undo",
  "mark_maintenance_undo",
  "sale_undo",
  "sale_return_undo",
  "sale_lost_undo",
  "sale_damaged_undo",
  // the inbound ladder's cost-bearing rewind (7a, C3)
  "purchase_undo",
  // W2 (rulings 212, 226)
  "mark_unrecovered_undo",
  "subrent_lost_undo",
  "subrent_damaged_undo",
  "subrent_cleaning_undo",
  "subrent_maintenance_undo",
  // C18 (ruling 330)
  "back_in_service_undo",
  // C19 (rulings 227, 282, 338)
  "purchase_return_undo",
  "return_write_down_undo",
  "return_cost_difference_undo",
  // C20 (ruling 350)
  "return_leftover_undo",
] as const;

/** A movement type that undoes another ({@link MOVEMENT_UNDOES}). */
export type UndoMovementTypeType = typeof UNDO_MOVEMENT_TYPES[number];
/** Every movement type that is not an undo. */
export type ForwardMovementTypeType = Exclude<MovementTypeType, UndoMovementTypeType>;

/** Each undo type's forward — see {@link UNDO_MOVEMENT_TYPES}. Explicitly typed for JSR's declaration emit. */
export const MOVEMENT_UNDOES: Readonly<Record<UndoMovementTypeType, ForwardMovementTypeType>> = {
  check_out_undo: "check_out",
  check_in_undo: "check_in",
  mark_lost_undo: "mark_lost",
  mark_damaged_undo: "mark_damaged",
  mark_cleaning_undo: "mark_cleaning",
  mark_maintenance_undo: "mark_maintenance",
  sale_undo: "sale",
  sale_return_undo: "sale_return",
  sale_lost_undo: "sale_lost",
  sale_damaged_undo: "sale_damaged",
  purchase_undo: "purchase",
  mark_unrecovered_undo: "mark_unrecovered",
  subrent_lost_undo: "subrent_lost",
  subrent_damaged_undo: "subrent_damaged",
  subrent_cleaning_undo: "subrent_cleaning",
  subrent_maintenance_undo: "subrent_maintenance",
  back_in_service_undo: "back_in_service",
  purchase_return_undo: "purchase_return",
  return_write_down_undo: "return_write_down",
  return_cost_difference_undo: "return_cost_difference",
  return_leftover_undo: "return_leftover",
};

/**
 * {@link MovementContract.ladders} for one type: the ladder of every kind code
 * whose type it is, or none where the contract forbids a booking.
 */
function laddersOf(type: MovementTypeType, contract: BaseMovementContract): readonly BookingLadderType[] {
  if (contract.booking === "forbidden") return [];
  const ladders = new Set<BookingLadderType>();
  for (const code of MOVEMENT_KIND_CODES) {
    if (MOVEMENT_KINDS[code].type === type) ladders.add(movementKindLadder(code));
  }
  return BOOKING_LADDERS.filter((l) => ladders.has(l));
}

/** A contract before its `undoes`, `ladders` and `source_item` are filled in. */
export type BaseMovementContract = Omit<MovementContract, "undoes" | "ladders" | "source_item">;

/** {@link MovementContract.source_item}: with its booking where a booking is allowed, forbidden with none. */
function sourceItemOf(contract: BaseMovementContract): MovementContract["source_item"] {
  return contract.booking === "forbidden" ? "forbidden" : "with_booking";
}

/** The forward contract mirrored: `places` swapped end for end, every other axis identical. */
function mirrorContract(forward: BaseMovementContract): BaseMovementContract {
  return {
    ...forward,
    places: forward.places === null ? null : { from: forward.places.to, to: forward.places.from },
  };
}

/**
 * The per-kind line contract, one entry per {@link MOVEMENT_TYPES} member: every
 * forward contract as written, and every undo derived by {@link mirrorContract}.
 * Mirroring rather than exempting the undos keeps the check real: an undo must
 * still name places of the RIGHT KIND, in the opposite order — the same
 * reasoning `checkMovementContract` applies to a `reverses` reversal. Only a
 * cost-bearing undo keeps `undoes` (see {@link MovementContract.undoes}).
 */
export const MOVEMENT_CONTRACTS: Readonly<Record<MovementTypeType, MovementContract>> = (() => {
  const table = {} as Record<MovementTypeType, MovementContract>;
  for (const type of MOVEMENT_TYPES) {
    const isUndo = (UNDO_MOVEMENT_TYPES as readonly string[]).includes(type);
    const forward = isUndo ? MOVEMENT_UNDOES[type as UndoMovementTypeType] : type as ForwardMovementTypeType;
    const base = isUndo ? mirrorContract(FORWARD_CONTRACTS[forward]) : FORWARD_CONTRACTS[forward];
    const undoes = isUndo && base.cost === "required" ? forward : null;
    table[type] = { ...base, undoes, ladders: laddersOf(type, base), source_item: sourceItemOf(base) };
  }
  return table;
})();

/**
 * Returns +1 for movements that increase HELD quantity, -1 for those that
 * decrease it, and 0 for those that leave it untouched (a `transfer`, or a
 * custody-only fulfillment step). Held is CUSTODY, which since subrents is not
 * the same as ownership: `rented_in` is +1 and owns nothing. A caller asking an
 * OWNERSHIP question pairs this with `hasCosts` — every type that changes
 * ownership carries a cost, and the rented pair is cost-forbidden. ⚠️ It used to list "a cost-only adjustment"
 * as a third case; there is no such member, and there cannot be one until the
 * two gates in the depreciation note on {@link MOVEMENT_TYPES} are opened
 * (core#75).
 *
 * **Total** — it cannot throw. The financial-only types that used to make it
 * partial are gone; see {@link MOVEMENT_TYPES}. Derived from the contract so it
 * cannot drift from it.
 *
 * 🔴 **This answers a question about a TYPE. It cannot classify a DOCUMENT, and
 * using it that way reached a live ledger.** A reversal keeps its original's
 * type — `reverseTransaction` negates the lines and the cost, while `reverses`
 * names the relationship — so this returns `+1` for a reversed `find` exactly as
 * it does for the `find` being undone. `xeroPostingFor` derived a bill's
 * direction from it and posted a second increase: prod Xero went
 * `QuantityOnHand` 43 → 44 → 45 while the CFS ledger correctly went
 * 38 → 39 → 38 (api-cloudrun#743).
 *
 * ⭐ **For a stored movement, use `movementHeldDelta(m.lines)`
 * (`utils/movements.ts`) instead** — that is what `applyMovementToLedger` has
 * always folded, and `negateLines`'s docblock says why it is the right source:
 * *"because a line carries both sides, negating it needs no knowledge of the
 * movement type."* A document's own lines cannot disagree with the ledger they
 * produced; a type-level prediction can.
 */
export function getTransactionMultiplier(type: MovementTypeType): 1 | -1 | 0 {
  const places = MOVEMENT_CONTRACTS[type].places;
  if (!places) return 0;
  const entering = places.from.includes("outside");
  const leaving = places.to.includes("outside");
  if (entering && !leaving) return 1;
  if (leaving && !entering) return -1;
  return 0;
}

/**
 * Which way each Xero posting of a returned Buy moves the ASSET account, per
 * type: a write-down and a leftover credit it, a cost difference debits it, and
 * each undo runs the other way. These movements carry no line, so no line can say it.
 */
export const RETURN_POSTING_DIRECTIONS: Readonly<Partial<Record<MovementTypeType, 1 | -1>>> = {
  return_write_down: -1,
  return_write_down_undo: 1,
  return_cost_difference: 1,
  return_cost_difference_undo: -1,
  return_leftover: -1,
  return_leftover_undo: 1,
};

/** Is `type` a returned Buy's Xero posting (ruling 282): money with no unit, which the ledger fold leaves alone? */
export function isReturnPostingType(type: MovementTypeType): boolean {
  return RETURN_POSTING_DIRECTIONS[type] !== undefined;
}

/** Whether a movement type carries a cost object. Derived from the contract. */
export function hasCosts(type: MovementTypeType): boolean {
  return MOVEMENT_CONTRACTS[type].cost === "required";
}

/**
 * Movement types suitable for the manual transaction form.
 *
 * **Derived from {@link MANUAL_MOVEMENT_TYPES}, which is what
 * `CreateTransactionInput` validates against — so the picker cannot offer a type
 * the API rejects.** It used to re-derive the set independently from
 * `MOVEMENT_CONTRACTS`, and the two disagreed: `sale_return` has no *required*
 * booking, so it passed that filter and reached the manager's type picker, while
 * the input schema refused it. An operator picking it got a 400. (core#41)
 *
 * There is no asymmetry left: `opening_balance` was the last, accepted by the
 * input and hidden here, until the input stopped accepting it (2026-10-09).
 *
 * When `increaseOnly` is true, returns only types that add stock — for the first
 * transaction on a product.
 */
export function getDisplayTransactionTypes(increaseOnly?: boolean): MovementTypeType[] {
  if (increaseOnly) return ["make", "find"];
  return [...MANUAL_MOVEMENT_TYPES];
}

// ── Line, custody and cost ──────────────────────────────────────────

/**
 * One physical movement of `quantity` units between two places.
 *
 * A `null` side means "outside CFS custody" — for most types that is also
 * outside ownership, but a rented line (`rented_in`, `rented_out`) crosses custody alone
 * (the units are the supplier's). Both sides non-null is a move that leaves
 * `quantity_held` untouched.
 *
 * Note `lines[]` is NOT directly queryable — Firestore `array-contains` works on
 * scalar arrays, not nested object fields. Query paths come from the flat
 * `query_by_*` denorms.
 */
export interface MovementLineType {
  quantity: number;
  location: { from: DocSourceType | null; to: DocSourceType | null };
  /**
   * The unit numbers this line placed, a subset of the movement's
   * `units[].number`. Replaying the lines puts each unit at a location.
   *
   * Empty or absent when the movement names no units. When it names some,
   * every line names exactly `quantity` of them, and the lines together
   * partition the movement's units. That is rule 5 of `checkMovementContract`.
   *
   * Optional because no stored movement carries the key yet. The serial plan
   * (`api-cloudrun/.claude/plans/serial-tracking.md` § *Movements*) makes it
   * required after counting key presence in both environments.
   */
  units?: number[];
}

/** Zod schema for one movement line. */
export const MovementLine: z.ZodType<MovementLineType> = z.strictObject({
  quantity: z.number().int().positive().meta({ column: true, label: "Quantity" }),
  location: z.strictObject({
    from: DocSource.nullable().meta({ label: "From" }),
    to: DocSource.nullable().meta({ label: "To" }),
  }).refine(
    (l) => l.from !== null || l.to !== null,
    { message: "A line must move units from somewhere, to somewhere, or both" },
  ),
  units: z.array(z.int().positive()).optional(),
});

/**
 * One identified unit a movement moved.
 *
 * `serial_number` is a SNAPSHOT taken when the movement was written. Which
 * serial a unit number carries can change (a replacement takes over a vacant
 * number), and a remap never rewrites past movements. So the journal says
 * which serial was in hand at the time, not which serial the number carries
 * now.
 */
export interface MovementUnitType {
  /** The unit's document id, `unit-{number}` — derived, see `UnitId`. */
  uid_unit: string;
  /** The unit's number within its product: the asset tag. */
  number: number;
  /** The serial the unit carried when this movement was written. */
  serial_number: string | null;
}

/** Zod schema for one identified unit on a movement. */
export const MovementUnit: z.ZodType<MovementUnitType> = z.strictObject({
  uid_unit: UnitId,
  number: UnitNumber,
  serial_number: SerialNumber.nullable(),
});

/**
 * The custody transition this event records, as a pair of breakdown keys.
 *
 * Named `custody` and deliberately NOT `status` or `state`: `Booking` already
 * has a `status` field (`quoted/committed/part_staged/staged/active/
 * complete`) that is a different thing from a breakdown key, and the two enums
 * share several words — `status: {from: "staged"}` would misread as
 * `booking.status`.
 *
 * A side may be `null` for a one-sided transition: an order edit that changes
 * the booking's own quantity moves units into or out of the breakdown without a
 * matching opposite key.
 *
 * The keys are STAGES (`CUSTODY_STAGES`), the same on both ladders (ruling
 * 220). A stage names a different place on each ladder, so
 * `checkMovementContract` reads the movement's stored `ladder` for the place
 * table.
 */
export interface MovementCustodyType {
  from: CustodyStage | null;
  to: CustodyStage | null;
}


/** Zod schema for a custody transition. */
export const MovementCustody: z.ZodType<MovementCustodyType> = z.strictObject({
  from: CustodyStageEnum.nullable(),
  to: CustodyStageEnum.nullable(),
}).refine(
  (c) => c.from !== null || c.to !== null,
  { message: "A custody transition must name at least one side" },
);

/**
 * The out-of-service reason on each side of this event — `null` on a side means
 * "in service" there.
 *
 * Named `service` and deliberately NOT `reason`, for the reason `custody` is not
 * `status`: `OutOfService.reason` is a different field (the record's CURRENT
 * reason), and `service: {to: "damaged"}` must not misread as it.
 *
 * It answers per line ENDPOINT, by the kind of place the endpoint is:
 *
 * - at an `out-of-service` record, the side's reason is the bucket the units
 *   are counted in while they stand there (a `lost` unit, a unit at a vendor);
 * - at a `locations` shelf, it is the FLAG the units carry on that shelf, and
 *   it moves the shelf's own `quantity_out_of_service` as well as the bucket;
 * - at a booking or outside ownership it must be `null`: units at a customer or
 *   gone are not out of service.
 *
 * So `send_away` of a flagged unit is `{damaged → damaged}`: the shelf's flag
 * comes off and the record's placement goes on, and the `damaged` bucket nets
 * to zero. See `deriveServiceQuantities` (`utils/movements.ts`).
 *
 * ⚠️ **Optional on the document** — movements written before this axis carry
 * no key, and read as "no service change". Their in-place damage is carried by
 * `custody.to === "damaged"` and their placement reason by the out-of-service
 * record, exactly as before; the fold keeps both paths.
 */
export interface MovementServiceType {
  from: OOSReasonType | null;
  to: OOSReasonType | null;
}

/** Zod schema for a service transition. */
export const MovementService: z.ZodType<MovementServiceType> = z.strictObject({
  from: OOSReasonEnum.nullable(),
  to: OOSReasonEnum.nullable(),
}).refine(
  (sv) => sv.from !== null || sv.to !== null,
  { message: "A service transition must name at least one side" },
);

/**
 * The carrying-value change this event records. `amount_cents` is signed:
 * negative removes basis, positive adds it. `unit_costs_cents[]` carries the
 * per-unit basis actually consumed or added, which the weighted-average cost
 * fold reads.
 *
 * ⚠️ **`unit_cost` sits between two `_cents` fields and is NOT one of them.**
 * It is a per-unit **rate** at 4dp, and quantizing it to the cent is a measured
 * regression, not a hypothetical: `@cfs/core@10.0.0-beta.117` emitted it
 * through `fromCentsBig` and a 100-unit $6.39 purchase reported $0.06/unit — a
 * 6% error that went a week undetected because every movement written in that
 * window happened to divide evenly at the cent. A mechanical "convert every
 * money field in this object" pass restores it exactly.
 */
export interface MovementCostType {
  amount_cents: number;
  /** A per-unit RATE at 4dp — dollars, not cents. See the type docblock. */
  unit_cost: number;
  unit_costs_cents: number[];
}

/** Zod schema for a cost change. */
export const MovementCost: z.ZodType<MovementCostType> = z.strictObject({
  amount_cents: z.int().meta({ column: true, label: "Cost" }),
  // `unit: "usd"` NAMES the unit rather than asserting mere rate-ness — 4dp
  // dollars, so the cell reaches for a rate formatter and not the 2dp money one
  // that rendered $0.0639/unit as `$0.00`. A bare `rate: true` marker would
  // repeat `money: boolean`'s mistake of carrying no unit at all.
  unit_cost: z.number().meta({ column: true, label: "Unit Cost", unit: "usd" }),
  unit_costs_cents: z.array(z.int()),
});

// ── The document ────────────────────────────────────────────────────

/** A movement-journal event. */
export interface Movement {
  /**
   * `{uuid_session}|{type}|{subject}`. Equals the document id.
   *
   * One shape, no auto-id alternative: `uuid_session` is required on every
   * movement, so the migration has to mint one for each historical row
   * regardless — and once it has, deriving the id costs nothing and spares every
   * reader a "which shape is this" branch. The corpus is re-keyed rather than
   * carried, which is safe because the only things referencing a transaction by
   * id were 900 auto-cowritten threads, none of which holds a comment.
   */
  uid: string;
  /**
   * This movement's own sequence number, unique across the collection.
   *
   * Genuinely new: the old `source.number` was the *source's* number, not the
   * transaction's — measured on prod, 138 distinct values across 917 docs with
   * 63 reused, because order-sourced rows denormalised the *order's* number.
   * The order's number survives as a `label` on its `sources[]` entry.
   */
  number: number;

  // ── subject: exactly one per event ────────────────────────────────
  /**
   * The product moved — or, for a custom `rental` / `sale` line, that line's
   * `custom-` uid (`BookedProductUid`, ruling 228): its movement is lineless
   * (rule 7), so it reaches no ledger and posts nothing.
   */
  uid_product: string;
  /** The custody subject. `null` for ownership-only events. */
  uid_booking: string | null;

  // ── what happened ─────────────────────────────────────────────────
  /**
   * The physical fact and its money cause (ruling 222). Coarser than the kind
   * code the id carries: `stage` is a `prep` or a `put_away_undo`. The schema
   * holds the two equal through `MOVEMENT_KINDS[code].type`.
   */
  type: MovementTypeType;
  /**
   * The ladder `uid_booking` is on — `null` exactly when `uid_booking` is.
   * Stored because a type no longer says it (`stage` runs on both) and a
   * booking id cannot either (one grammar, two collections). Checked against
   * the id's kind code (`movementKindLadder`).
   */
  ladder: BookingLadderType | null;
  // ── the money facts (ruling 222; `schemas/movement-kinds.ts`) ──
  // Stored because a merged type can no longer say them. A writer stamps
  // `movementMoneyFacts(code, productType, sources)`; the schema pins each to
  // the kind code and to what the type's contract can still derive.
  /** Whose units cross the custody boundary: `owned`, `rented` (a supplier's) or `none`. */
  ownership: MovementOwnership;
  /** Where `cost.amount_cents` comes from; `forbidden` exactly when the contract forbids a cost. */
  basis_source: BasisSource;
  /** Which document carries the movement's money to the ledger. */
  posting_document: PostingDocument;
  /** What a self-posting decrease is written down against, else `null`. */
  decrease_offset: DecreaseOffset | null;
  quantity: number;
  custody: MovementCustodyType | null;
  /**
   * The out-of-service state change, or `null` for none — see
   * {@link MovementServiceType}. ALWAYS present (owner, 2026-09-27): every
   * stored movement was backfilled to `null` before this tightened, and a
   * non-null axis names its out-of-service record in `sources[]`.
   */
  service: MovementServiceType | null;
  cost: MovementCostType | null;
  /** Physical movement. Empty when nothing moved. */
  lines: MovementLineType[];
  /** The physical instant the movement happened, not when it was recorded. */
  date: string;
  date_fs: FirestoreTimestampType;
  /** Free text — the one balance-irrelevant field still editable in place. */
  reference: string;

  // ── grouping, idempotency, correction ─────────────────────────────
  /** One per operator action. Client-minted, so a retry storm collapses. */
  uuid_session: string;
  /** The uid of the movement this one negates. */
  reverses: string | null;

  // ── provenance ────────────────────────────────────────────────────
  sources: DocSourceType[];
  query_by_sources: string[];

  // ── denormalised query keys ───────────────────────────────────────
  query_by_uid_store: string[];
  query_by_uid_location: string[];

  // ── unit identity ─────────────────────────────────────────────────
  /**
   * Which units moved, ascending by `number`. `[]` means the movement names no
   * units: a bulk or untracked product, or a tracked one moved without naming
   * them. When non-empty it lists exactly `quantity` units (rule 5 of
   * `checkMovementContract`).
   *
   * Required: 22,150 of 22,150 prod and 22,162 of 22,162 dev movements carry
   * the key, every one empty (2026-10-03), because `movementScaffold` stamps
   * `[]` on every write and the journal rebuild (api-cloudrun#1088) rewrote
   * every stored movement through it. Do not index-exempt it: the per-unit
   * timeline queries `query_by_unit_number`, and an exemption would also hide
   * any future key-presence count.
   */
  units: MovementUnitType[];
  /**
   * `units[].number`, flat, in the same order: the per-unit timeline query
   * (`array-contains`). Required for the same reason and count as `units`.
   */
  query_by_unit_number: number[];

  // ── external links ────────────────────────────────────────────────
  /**
   * The Xero `InvoiceID` of the ACCPAY bill this movement posted, or absent
   * when it has never been pushed.
   *
   * **Optional, not required-nullable, and that is measured rather than
   * chosen.** 0 of 1,153 prod and 0 of 1,405 dev movements carry the key in any
   * form (2026-08-30), so a required-nullable declaration would reject every
   * stored document on its next write. Absent means "never pushed" — exactly
   * what `optional` says. Measured in BOTH environments deliberately, per
   * `core/CLAUDE.md` § "Making a field REQUIRED": dev holds 252 movements prod
   * does not, and prod-only is how a tightening ships broken.
   *
   * **No `.default()`.** `.default(x).optional()` is `Optional(Default(x))` and
   * the default is DEAD (`core/CLAUDE.md`; `tests/inert-defaults.test.ts` is the
   * ratchet). `movementScaffold` constructs this as `null` explicitly instead,
   * because schema defaults never materialise on that write path.
   *
   * `z.uuid()`, not `z.uuidv4()`: every other `xero_id` in core is `z.uuid()`
   * (`core/src/schemas/chart-of-accounts.ts`, `credit-note.ts`,
   * `core/src/schemas/common.ts`, `product.ts`), and
   * narrowing this one alone would make it stricter than the four beside it for
   * no measured reason.
   *
   * ⚠️ **`xero_id == null` means "CFS holds no receipt", NOT "Xero holds no
   * bill".** The POST and this write-back are not atomic, and for ACCPAY a
   * retry does not self-heal the way ACCREC does — `POST /Invoices` upserts on
   * `InvoiceNumber` for ACCREC only. The push service must adopt-or-create.
   *
   * ⚠️ **TWO authors, and this line used to say one.** The bill-push service
   * writes it via `validatedPatchDoc` after POSTing a `CFS-MOV-{number}` bill;
   * `createTransaction`'s `linkedXeroId` backfill option stamps it at creation
   * with the GUID of a Xero document that ALREADY EXISTS — a historic supplier
   * document the journal merely records. Neither is balance-affecting, so it
   * does not join `UpdateTransactionInput`.
   *
   * 🔴 **The GUID can live in any of THREE Xero collections, and nothing stored
   * says which.** The push service authors ACCPAY bills and ACCPAYCREDIT notes;
   * the backfill links whatever the purchase actually was — and most CFS
   * purchases were paid by card, so that is usually a SPEND **bank
   * transaction**. `z.uuid()` cannot tell them apart: all three are plain
   * GUIDs. A reader that needs the collection must resolve it against Xero
   * rather than infer it from the movement's posting direction, which can only
   * ever name two. See `api-cloudrun/src/lib/xeroDocumentKind.ts` and
   * chicago-film-supplies/api-cloudrun#1091.
   */
  xero_id?: string | null;

  /**
   * Who the stock was bought from — or, on a subrent movement, rented from
   * — snapshotted `{uid, name}` at the time. `null` on every other type; never
   * `null` on a subrent type.
   *
   * ⚠️ **Optional, not required-nullable, and for the same reason as `xero_id`
   * directly above** — 1,159 prod / 1,414 dev movements predate the field
   * (measured 2026-08-30, both environments), so a required key would reject
   * every stored document on its next write. 76 prod / 111 dev of them are
   * `purchase` movements, which is the population that will eventually carry a
   * value.
   *
   * 🔴 **The name is POINT-IN-TIME and deliberately does NOT cascade on a
   * supplier rename.** A movement is an immutable historical record, so the
   * supplier name *as it was when we bought* is the fact it should hold —
   * rewriting it later would falsify history, which is the opposite of what a
   * cascade does for a live order. The closest precedent agrees in spirit: the
   * organization-name cascade scopes itself to not-yet-settled documents, and
   * every movement is settled by nature. The refusal is recorded explicitly in
   * `core/src/schemas/propagation/suppliers.ts` rather than left as a silent
   * absence.
   *
   * ⚠️ **`xero_id` is NOT denormalized here on purpose.** The push reads it from
   * the supplier document at push time, so a supplier whose Xero contact is
   * created or re-adopted later still pushes correctly instead of carrying a
   * frozen `null` on a row nothing ever rewrites.
   */
  supplier?: UidNameRefType | null;
  /**
   * The ROW of the booking's source document this movement acts for, by its
   * `path` (one-document-model rulings 65 and 65a). The document is the
   * booking id's first segment — a purchase today, an order from Phase 9 — and
   * the row is read on that source's custody projection (the receipt or the
   * fulfillment, which share its uid and path space and keep a row while
   * custody lives), so the pointer never dangles when a line is removed.
   *
   * It exists because a booking is coarser than a row: one booking
   * (`{source}:{product}:{leg}[:{sig}]`) spans every row of one product on one
   * leg, so two rows in two groups share it. A receipt posts the price of the
   * ROW it received for, and a row's received and returned counts are the net
   * of the movements naming it. Every journal reader that attributes a movement
   * to a row keys on this, never on `uid_product`.
   *
   * **Present exactly when `uid_booking` is** ({@link MovementContract.source_item}
   * `with_booking`), on both ladders: required on the inbound ladder since 7a,
   * and on the outbound ladder since the ruling-65a window (2026-11-28). The
   * refine below checks it against the booking id: the path's leg (`path[0]`)
   * is the booking's leg and its row uid is the booking's product. ⚠️ It does
   * NOT check the kit-ancestry hash, and must not start to: 674 prod outbound
   * movements on DELETED legacy top-level bookings (165 bookings, every one
   * netting to zero on `CUSTODY_HISTORY_KEYS`) are stamped to a component row
   * of that product on that leg, which no ancestry hash of a 3-segment id can
   * name. Optional on the interface for the reason `uid_booking`'s requirement
   * lives in the refine: it is conditional.
   *
   * Outbound expand/contract, recorded so a later census need not re-derive
   * it (prod `cfs-3100`, 2026-11-28): 25,819 outbound movements, 0 carrying
   * the key. 24,991 resolve to exactly one fulfillment row (13,169 of them kit
   * components, 2 on a kept row), 154 sit on 50 bookings two to five rows
   * share (stamped to the owner row, `chooseBookingOwner`, a stated ruling),
   * 674 on deleted bookings as above. A hard cutover: this beta requires it,
   * the api stamps every new movement, and a named migration stamps the stored
   * ones in `test`, dev and prod right after the api deploys. Renamed from
   * `path_purchase_item` (api-cloudrun#1407); a bill line keeps that name,
   * because its target is fixed.
   *
   * 🔴 **A FACT, not a pointer** (one-document-model ruling 65a as amended
   * 2026-11-28, D7): a stored movement's row is never edited. A row whose path
   * moves inside its grain (a regroup, a reorder) is re-attributed by a
   * `row_move_out` / `row_move_in` pair, on either ladder, naming the old and
   * the new path, so the per-row fold stays an order-independent sum. The booking
   * replay nets each pair to zero; the ledger replay never reads the key.
   */
  path_source_item?: string[];

  // ── standard ──────────────────────────────────────────────────────
  version: number;
  created_by: ActorRefType;
  updated_by: ActorRefType;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/** The kind of place a `DocSource` points at, for contract checking. */
function placeKind(source: DocSourceType | null): PlaceKindType {
  if (source === null) return "outside";
  const collection: CfsSourceCollectionType = source.collection;
  if (collection === "locations" || collection === "bookings" || collection === "out-of-service") {
    return collection;
  }
  // Anything else is not a place; reported as a contract violation by the caller.
  return "outside";
}

/**
 * The place kinds a custody key implies, from its LADDER's table —
 * {@link CUSTODY_PLACE_KINDS} for outbound, {@link INBOUND_CUSTODY_PLACE_KINDS}
 * for inbound. Total: every stage exists on both ladders (ruling 220).
 */
export function placeKindsForCustodyKey(
  ladder: BookingLadderType,
  key: CustodyStage,
): readonly PlaceKindType[] {
  return ladder === "inbound" ? INBOUND_CUSTODY_PLACE_KINDS[key] : CUSTODY_PLACE_KINDS[key];
}

/** True when `source` names a real place (not the absence of one). */
function isPlace(source: DocSourceType | null): boolean {
  return source !== null &&
    (source.collection === "locations" || source.collection === "bookings" ||
      source.collection === "out-of-service");
}

/**
 * Enforces the per-kind contract and the two surviving balance rules.
 *
 * The old "custody lines sum to Δquantity" and "Σ placement == Σ held" rules are
 * gone: with `from`/`to` on one line, an unbalanced move cannot be written.
 *
 * **A reversal's placement contract is its type's, MIRRORED.** A reversal keeps
 * the original's type and negates its lines, so a reversed `sale` runs
 * `outside → locations` against a table that says `locations → outside`. Without
 * the mirror the contract rejects it, and every reversal of a one-directional
 * type — sale, purchase, write_off, check_out, … — is unwritable. Mirroring here
 * rather than exempting reversals keeps the check real: a reversal must still
 * name places of the RIGHT KIND, just in the opposite order. (`custody` needs no
 * mirror: the writer swaps its two ends, so rule 3 lines up side-for-side.)
 */
function checkMovementContract(m: Movement, ctx: z.RefinementCtx): void {
  const base = MOVEMENT_CONTRACTS[m.type];
  if (!base) return;
  const contract: MovementContract = m.reverses === null || base.places === null ? base : {
    ...base,
    places: { from: base.places.to, to: base.places.from },
  };

  // ── booking subject ──
  if (contract.booking === "required" && m.uid_booking === null) {
    ctx.addIssue({
      code: "custom",
      path: ["uid_booking"],
      message: `"${m.type}" is a booking-scoped event and requires uid_booking`,
    });
  }
  if (contract.booking === "forbidden" && m.uid_booking !== null) {
    ctx.addIssue({
      code: "custom",
      path: ["uid_booking"],
      message: `"${m.type}" is not booking-scoped; uid_booking must be null`,
    });
  }

  // ── custody axis ──
  const custodyRequired = contract.custody === "required" ||
    (contract.custody === "with_booking" && m.uid_booking !== null);
  const custodyForbidden = contract.custody === "forbidden" ||
    (contract.custody === "with_booking" && m.uid_booking === null);
  if (custodyRequired && m.custody === null) {
    ctx.addIssue({
      code: "custom",
      path: ["custody"],
      message: `"${m.type}" requires a custody transition`,
    });
  }
  if (custodyForbidden && m.custody !== null) {
    ctx.addIssue({
      code: "custom",
      path: ["custody"],
      message: `"${m.type}" must not carry a custody transition`,
    });
  }
  // Every stage exists on both ladders (ruling 220, W2 C10), so no key is
  // "of the other ladder"; what a stage means is per ladder, which is why rule
  // 3 below reads the movement's own ladder's place table.
  const ladder: BookingLadderType = m.ladder ?? "outbound";

  // ── the kind code, the ladder and the money facts (ruling 222) ──
  checkMovementKind(m, contract, ctx);

  // ── cost axis ──
  if (contract.cost === "required" && m.cost === null) {
    ctx.addIssue({ code: "custom", path: ["cost"], message: `"${m.type}" requires a cost` });
  }
  if (contract.cost === "forbidden" && m.cost !== null) {
    ctx.addIssue({ code: "custom", path: ["cost"], message: `"${m.type}" must not carry a cost` });
  }

  // Rule 5: unit identity. Runs before the lines checks, which return early.
  checkMovementUnits(m, contract, ctx);

  // Rule 6: a roster boundary. Also before the lines checks, for the same reason.
  if (m.type === "enroll" || m.type === "unenroll") checkRosterBoundary(m, ctx);

  // Rule 7: a CUSTOM line's movement is LINELESS (ruling 228, W2 C14). A custom
  // line names no product, so it has no ledger, no shelf and no `stock/{P}`:
  // its custody is journalled and nothing is folded or posted. Before the lines
  // checks, which would otherwise demand a line of a type whose contract
  // refuses an uncounted step.
  if (isCustomItemUid(m.uid_product)) {
    if (m.lines.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["lines"],
        message: "a custom line names no product and no ledger, so its movement carries no lines (ruling 228)",
      });
    }
    if (m.cost !== null && m.cost.amount_cents !== 0) {
      ctx.addIssue({
        code: "custom",
        path: ["cost"],
        message: "a custom line's movement moves no ledger units, so its cost must be 0 (ruling 228)",
      });
    }
    checkMovementService(m, contract, ctx);
    return;
  }

  // ── lines ──
  if (contract.places === null) {
    if (m.lines.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["lines"],
        message: `"${m.type}" moves nothing physically; lines must be empty`,
      });
    }
    return;
  }
  if (m.lines.length === 0) {
    // An uncounted product's step: custody moved, and no shelf exists to name.
    // Whether the LEDGER is uncounted is the fold's to check — see
    // `MovementContract.uncounted`.
    if (contract.uncounted === "lineless") {
      if (m.cost !== null && m.cost.amount_cents !== 0) {
        ctx.addIssue({
          code: "custom",
          path: ["cost"],
          message: `a lineless "${m.type}" moves no units, so its cost must be 0 (core#75)`,
        });
      }
      // Rules 1–3 read lines; rule 4's axis rules do not, and still apply.
      checkMovementService(m, contract, ctx);
      return;
    }
    ctx.addIssue({
      code: "custom",
      path: ["lines"],
      message: `"${m.type}" moves units and requires at least one line`,
    });
    return;
  }

  // Rule 1: the lines allocate exactly the event's quantity.
  const total = m.lines.reduce((sum, l) => sum + l.quantity, 0);
  if (total !== m.quantity) {
    ctx.addIssue({
      code: "custom",
      path: ["lines"],
      message: `lines sum to ${total} but quantity is ${m.quantity}`,
    });
  }

  // Rule 2: each side is the kind of place the contract (and hence custody) implies.
  m.lines.forEach((line, i) => {
    for (const side of ["from", "to"] as const) {
      const source = line.location[side];
      const allowed = contract.places![side];
      if (source !== null && !isPlace(source)) {
        ctx.addIssue({
          code: "custom",
          path: ["lines", i, "location", side],
          message: `"${source.collection}" is not a place units can be in`,
        });
        continue;
      }
      const kind = placeKind(source);
      if (!allowed.includes(kind)) {
        ctx.addIssue({
          code: "custom",
          path: ["lines", i, "location", side],
          message: `"${m.type}" moves ${side} ${allowed.join(" or ")}, got "${kind}"`,
        });
      }
    }
  });

  // Rule 3: custody and placement must agree on the kind of place, looked up in
  // the type's OWN ladder's table. A shared spelling looked up in the outbound
  // table would validate an inbound key against the wrong place, silently.
  if (m.custody !== null) {
    for (const side of ["from", "to"] as const) {
      const key = m.custody[side];
      if (key === null) continue;
      const implied = placeKindsForCustodyKey(ladder, key);
      m.lines.forEach((line, i) => {
        const kind = placeKind(line.location[side]);
        if (!implied.includes(kind)) {
          ctx.addIssue({
            code: "custom",
            path: ["lines", i, "location", side],
            message:
              `custody.${side} "${key}" implies ${implied.join(" or ")}, but the line says "${kind}"`,
          });
        }
      });
    }
  }

  // Rule 4: the service axis, and agreement between it and the places.
  checkMovementService(m, contract, ctx);
}

/**
 * Rule 7 of {@link checkMovementContract}: what the id's kind code says and
 * the stored facts must agree (ruling 222).
 *
 * - The id carries a kind code, and the code's type is the movement's type.
 * - `ladder` is `null` exactly when `uid_booking` is, and otherwise the
 *   code's ladder; an INBOUND code always names its booking (every W1 inbound
 *   type required one, and `transfer`, which absorbed `receipt_transfer`, may
 *   go without).
 * - A merged type keeps the per-code axis its W1 types differed on: a
 *   `rented_out` / `rented_in` carries a service axis exactly when it is a
 *   settle or a settle walked back (`return_to_supplier[_undo]`), never on a
 *   plain receipt or send-back.
 * - The four money facts are pinned twice: to what the type's contract can
 *   still derive (`basis_source` is `forbidden` exactly when the contract
 *   forbids a cost, a cost-forbidden movement posts nothing, only a
 *   self-posting adjustment names a decrease offset), and to the code's
 *   `MOVEMENT_KINDS` entry (`checkMovementMoneyFacts`).
 */
function checkMovementKind(m: Movement, contract: MovementContract, ctx: z.RefinementCtx): void {
  const code = movementKindCodeOf(m.uid);
  if (code === null) {
    ctx.addIssue({ code: "custom", path: ["uid"], message: `${m.uid} carries no movement kind code` });
  } else if (MOVEMENT_KINDS[code].type !== m.type) {
    ctx.addIssue({
      code: "custom",
      path: ["type"],
      message: `a "${code}" movement is a "${MOVEMENT_KINDS[code].type}", not a "${m.type}"`,
    });
  }

  if (code !== null && m.uid_booking === null && contract.booking !== "forbidden" && movementKindLadder(code) === "inbound") {
    ctx.addIssue({ code: "custom", path: ["uid_booking"], message: `a "${code}" movement names its inbound booking` });
  }
  if (m.type === "back_in_service" || m.type === "back_in_service_undo") {
    // The undo's custody, and a reversal's, read end for end.
    const asWritten = (m.type === "back_in_service") === (m.reverses === null);
    const back = asWritten ? m.custody : m.custody && { from: m.custody.to, to: m.custody.from };
    const lands = m.ladder === null || back?.from == null ? [] : CUSTODY_LADDERS[m.ladder].stages[back.from].back_in_service;
    if (back?.to == null || !lands.some((s) => s === back.to)) {
      ctx.addIssue({
        code: "custom",
        path: ["custody"],
        message: `a "${m.type}" moves a booking's units between an out-of-service stage and where they go back in service`,
      });
    }
    if (m.sources.filter((s) => s.collection === "out-of-service").length !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["sources"],
        message: `a "${m.type}" is one record's, and names exactly ONE out-of-service record in sources[]`,
      });
    }
  }
  if (code !== null && (m.type === "rented_in" || m.type === "rented_out")) {
    const settles = code === "return_to_supplier" || code === "return_to_supplier_undo";
    if ((m.service !== null) !== settles) {
      ctx.addIssue({
        code: "custom",
        path: ["service"],
        message: settles
          ? `a "${code}" movement settles an out-of-service record's units and carries its service axis`
          : `a "${code}" movement moves clean units only; a flagged or lost rented unit is settled`,
      });
    }
  }

  if (m.type === "purchase_return" || m.type === "purchase_return_undo") {
    // An arrived-damaged unit is flagged on its shelf: sending it back clears the flag, or the shelf keeps counting it.
    const flagged = [m.custody?.from, m.custody?.to].some((s) => s != null && CUSTODY_LADDERS.inbound.stages[s].reason !== null);
    if (flagged && m.service === null) {
      ctx.addIssue({
        code: "custom",
        path: ["service"],
        message: `a "${m.type}" of a damaged unit carries its record's service axis`,
      });
    }
  }

  if ((m.ladder === null) !== (m.uid_booking === null)) {
    ctx.addIssue({
      code: "custom",
      path: ["ladder"],
      message: "ladder names the ladder of uid_booking: null exactly when uid_booking is",
    });
  } else if (m.ladder !== null && code !== null && m.ladder !== movementKindLadder(code)) {
    ctx.addIssue({
      code: "custom",
      path: ["ladder"],
      message: `a "${code}" movement names an ${movementKindLadder(code)} booking, not an ${m.ladder} one`,
    });
  }

  const costForbidden = contract.cost === "forbidden";
  if ((m.basis_source === "forbidden") !== costForbidden) {
    ctx.addIssue({
      code: "custom",
      path: ["basis_source"],
      message: `"${m.type}" ${costForbidden ? "carries no cost, so basis_source must be" : "carries a cost, so basis_source may not be"} "forbidden"`,
    });
  }
  if (costForbidden && m.posting_document !== "none") {
    ctx.addIssue({
      code: "custom",
      path: ["posting_document"],
      message: `"${m.type}" carries no cost, so posting_document must be "none"`,
    });
  }
  if (m.decrease_offset !== null && m.posting_document !== "movement_adjustment") {
    ctx.addIssue({
      code: "custom",
      path: ["decrease_offset"],
      message: `a decrease_offset is only for a movement posting its own adjustment, not "${m.posting_document}"`,
    });
  }
  if (code !== null) {
    const facts = {
      ownership: m.ownership,
      basis_source: m.basis_source,
      posting_document: m.posting_document,
      decrease_offset: m.decrease_offset,
    };
    for (const { path, message } of checkMovementMoneyFacts(code, facts, m.sources)) {
      ctx.addIssue({ code: "custom", path: [path], message });
    }
  }
}

/**
 * Rule 6 of {@link checkMovementContract}: an `enroll` / `unenroll` names
 * units where they STAND.
 *
 * - Every line is in place: `from` and `to` are the same document. That is
 *   what makes the movement held-neutral (`heldDelta` of such a line is 0)
 *   while still saying where each unit is.
 * - With lines, the movement names exactly its units — an enrollment of a
 *   COUNT would number nothing. Without lines it is the zero-unit boundary:
 *   quantity 0, no units.
 * - A service axis is `{r → r}`: the units keep the state they already have.
 *   `{null → r}` would flag units, which is a `flag`'s job, not a roster's.
 */
function checkRosterBoundary(m: Movement, ctx: z.RefinementCtx): void {
  m.lines.forEach((line, i) => {
    const { from, to } = line.location;
    if (from === null || to === null || from.collection !== to.collection || from.uid !== to.uid) {
      ctx.addIssue({
        code: "custom",
        path: ["lines", i, "location"],
        message: `"${m.type}" numbers units where they stand; each line's from and to must be the same place`,
      });
    }
  });
  if (m.lines.length > 0 && m.units.length === 0) {
    ctx.addIssue({
      code: "custom",
      path: ["units"],
      message: `"${m.type}" with lines must name the units it ${m.type === "enroll" ? "numbers" : "retires"}`,
    });
  }
  if (m.lines.length === 0 && (m.quantity !== 0 || m.units.length > 0)) {
    ctx.addIssue({
      code: "custom",
      path: ["quantity"],
      message: `a lineless "${m.type}" is the zero-unit boundary: quantity 0 and no units`,
    });
  }
  if (m.service !== null && m.service.from !== m.service.to) {
    ctx.addIssue({
      code: "custom",
      path: ["service"],
      message: `"${m.type}" keeps the units' state: service must be {r → r}`,
    });
  }
  if (m.service !== null && m.sources.filter((s) => s.collection === "out-of-service").length !== 1) {
    ctx.addIssue({
      code: "custom",
      path: ["sources"],
      message: `"${m.type}" of out-of-service units names exactly ONE out-of-service record in sources[]`,
    });
  }
  // On a shelf the state is a FLAG; `lost` is a place, never a shelf state.
  const reason = m.service?.to ?? null;
  if (
    reason !== null && !(OOS_FLAG_REASONS as readonly string[]).includes(reason) &&
    m.lines.some((l) => l.location.to?.collection === "locations")
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["service", "to"],
      message: `"${m.type}" numbers units on a shelf flagged ${OOS_FLAG_REASONS.join(", ")}; "${reason}" is not a flag`,
    });
  }
}

/**
 * Why each type whose contract forbids units forbids them — the refusal text
 * names the type's own reason rather than one type's wording for all.
 */
const UNITS_FORBIDDEN_REASON: Partial<Record<MovementTypeType, string>> = {
  reclass_out: "it moves units between two products' rosters, which the twin reclass does by count",
  reclass_in: "it moves units between two products' rosters, which the twin reclass does by count",
  count_open: "a serialized product's units are placed by its roster's enroll, not by a count boundary",
  count_close: "a serialized product's units are placed by its roster's enroll, not by a count boundary",
  return_write_down: "it posts money for units its return already moved",
  return_write_down_undo: "it posts money for units its return already moved",
  return_cost_difference: "it posts money for units its return already moved",
  return_cost_difference_undo: "it posts money for units its return already moved",
  return_leftover: "it posts money for units its return already moved",
  return_leftover_undo: "it posts money for units its return already moved",
};

/**
 * Rule 5 of {@link checkMovementContract}: which units moved.
 *
 * - The mirror `query_by_unit_number` is `units[].number` in order.
 * - A contract that forbids units allows none.
 * - Non-empty `units` lists exactly `quantity` units, strictly ascending by
 *   `number` (so no number repeats), and each `uid_unit` is the id its
 *   `number` derives, `unit-{number}`. A mismatch would point the journal at
 *   one unit while the timeline query finds another.
 * - Each line's `units` is empty or absent, or exactly `line.quantity` numbers.
 *   When the movement names units and has lines, the lines together name each
 *   unit exactly once. With no units named, no line may name any.
 */
function checkMovementUnits(
  m: Movement,
  contract: MovementContract,
  ctx: z.RefinementCtx,
): void {
  const units = m.units;
  const numbers = units.map((u) => u.number);
  const mirror = m.query_by_unit_number;
  if (mirror.length !== numbers.length || mirror.some((n, i) => n !== numbers[i])) {
    ctx.addIssue({
      code: "custom",
      path: ["query_by_unit_number"],
      message: `query_by_unit_number must equal units[].number in order (${numbers.join(", ")})`,
    });
  }

  if (contract.units === "forbidden" && units.length > 0) {
    ctx.addIssue({
      code: "custom",
      path: ["units"],
      message: `a "${m.type}" never names units: ${UNITS_FORBIDDEN_REASON[m.type] ?? "its contract forbids them"}`,
    });
  }

  if (units.length > 0) {
    if (units.length !== m.quantity) {
      ctx.addIssue({
        code: "custom",
        path: ["units"],
        message: `names ${units.length} units but quantity is ${m.quantity}`,
      });
    }
    numbers.forEach((n, i) => {
      if (i > 0 && n <= numbers[i - 1]) {
        ctx.addIssue({
          code: "custom",
          path: ["units", i, "number"],
          message: `units must be strictly ascending by number; ${n} follows ${numbers[i - 1]}`,
        });
      }
    });
    // Strictly ascending numbers already make the derived ids distinct.
    units.forEach((u, i) => {
      if (u.uid_unit !== `unit-${u.number}`) {
        ctx.addIssue({
          code: "custom",
          path: ["units", i, "uid_unit"],
          message: `uid_unit ${u.uid_unit} is not unit ${u.number}'s id (unit-${u.number})`,
        });
      }
    });
  }

  const named = new Set(numbers);
  const placed = new Map<number, number>();
  m.lines.forEach((line, i) => {
    const lineUnits = line.units ?? [];
    if (lineUnits.length === 0) return;
    if (units.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["lines", i, "units"],
        message: "a line names units but the movement names none",
      });
      return;
    }
    if (lineUnits.length !== line.quantity) {
      ctx.addIssue({
        code: "custom",
        path: ["lines", i, "units"],
        message: `line ${i} names ${lineUnits.length} units but moves ${line.quantity}`,
      });
    }
    for (const n of lineUnits) {
      if (!named.has(n)) {
        ctx.addIssue({
          code: "custom",
          path: ["lines", i, "units"],
          message: `line ${i} names unit ${n}, which is not in the movement's units`,
        });
      }
      placed.set(n, (placed.get(n) ?? 0) + 1);
    }
  });
  if (units.length > 0 && m.lines.length > 0) {
    const wrong = numbers.filter((n) => placed.get(n) !== 1);
    if (wrong.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["lines"],
        message: `the lines must name each unit exactly once; not so for ${wrong.join(", ")}`,
      });
    }
  }
}

/**
 * Rule 4 of {@link checkMovementContract}: the `service` axis.
 *
 * A required axis must be non-null, a forbidden one must be `null`; the key
 * itself is always present.
 *
 * Then, per line endpoint (see {@link MovementServiceType}): a side at an
 * `out-of-service` record must name the reason the units are counted under
 * there, and a side at a booking or outside ownership must name none. A shelf
 * side may name either — `null` is an unflagged unit.
 *
 * A reversal swaps the axis end for end, as it swaps `places` and `custody`.
 */
function checkMovementService(
  m: Movement,
  contract: MovementContract,
  ctx: z.RefinementCtx,
): void {
  const service = m.service;
  if (contract.service === "required" && service === null) {
    ctx.addIssue({
      code: "custom",
      path: ["service"],
      message: `"${m.type}" changes service state and requires a service transition`,
    });
    return;
  }
  if (contract.service === "forbidden" && service !== null) {
    ctx.addIssue({
      code: "custom",
      path: ["service"],
      message: `"${m.type}" must not carry a service transition`,
    });
    return;
  }
  if (service === null) return;

  // The type-specific rules read the FORWARD direction.
  const forward: MovementServiceType = m.reverses === null
    ? service
    : { from: service.to, to: service.from };

  if (m.type === "flag") {
    // `lost` is a PLACE, never a flag on a shelf: a lost unit is on no shelf.
    for (const side of ["from", "to"] as const) {
      const reason = forward[side];
      if (reason !== null && !(OOS_FLAG_REASONS as readonly string[]).includes(reason)) {
        ctx.addIssue({
          code: "custom",
          path: ["service", side],
          message: `a flag is ${OOS_FLAG_REASONS.join(", ")} on a shelf; "${reason}" is not`,
        });
      }
    }
    // In place, always: moving flagged units is a `transfer` carrying the flag.
    m.lines.forEach((l, i) => {
      if (l.location.from?.uid !== l.location.to?.uid) {
        ctx.addIssue({
          code: "custom",
          path: ["lines", i, "location"],
          message: "a flag changes units where they stand; moving flagged units is a transfer",
        });
      }
    });
    // …so `{r → r}` in place changes nothing at all.
    if (forward.from === forward.to) {
      ctx.addIssue({
        code: "custom",
        path: ["service"],
        message: "a flag must change the reason: {r → r} in place changes nothing",
      });
    }
  }
  if (m.type === "transfer") {
    // A flagged transfer carries ONE record's units: the same flag reason
    // leaves and arrives, and that record is named in `sources[]`.
    if (forward.from === null || forward.from !== forward.to) {
      ctx.addIssue({
        code: "custom",
        path: ["service"],
        message: "a transfer carries flagged units with their flag: service must be {r → r}",
      });
    } else if (!(OOS_FLAG_REASONS as readonly string[]).includes(forward.from)) {
      ctx.addIssue({
        code: "custom",
        path: ["service", "from"],
        message: `a transfer moves units on a shelf; "${forward.from}" is not a flag`,
      });
    }
    if (m.sources.filter((s) => s.collection === "out-of-service").length !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["sources"],
        message: "a flagged transfer names exactly ONE out-of-service record in sources[]",
      });
    }
  }
  // Every change of service state belongs to a record — a record finds its
  // movements only through `query_by_sources`.
  if (!m.sources.some((s) => s.collection === "out-of-service")) {
    ctx.addIssue({
      code: "custom",
      path: ["sources"],
      message: `"${m.type}" changes out-of-service state, so sources[] must name its out-of-service record`,
    });
  }
  if (m.type === "send_away" && forward.to === null) {
    ctx.addIssue({
      code: "custom",
      path: ["service", "to"],
      message: `"send_away" puts units out of service at the record and must name why`,
    });
  }
  // A settle (a `rented_out` with a service axis, kind code
  // `return_to_supplier`) resolves ONE record's units: its bucket is the one
  // that moves, and off a flagged shelf `sources[]` is the only place the
  // record appears.
  if (m.type === "rented_out" && m.sources.filter((s) => s.collection === "out-of-service").length !== 1) {
    ctx.addIssue({
      code: "custom",
      path: ["sources"],
      message: `a settling "rented_out" resolves one record's units and names exactly ONE out-of-service record in sources[]`,
    });
  }
  if (
    (m.type === "write_off" || m.type === "return_to_service" || m.type === "rented_out") &&
    forward.to !== null
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["service", "to"],
      message: `"${m.type}" takes units out of the out-of-service state; service.to must be null`,
    });
  }

  m.lines.forEach((line, i) => {
    for (const end of ["from", "to"] as const) {
      const kind = placeKind(line.location[end]);
      const reason = service[end];
      if (kind === "out-of-service" && reason === null) {
        ctx.addIssue({
          code: "custom",
          path: ["service", end],
          message: `line ${i} is ${end === "from" ? "leaving" : "landing at"} an out-of-service record, ` +
            `so service.${end} must name the reason its units are counted under`,
        });
      }
      if ((kind === "bookings" || kind === "outside") && reason !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["service", end],
          message: `line ${i}'s ${end} is ${kind === "bookings" ? "a booking" : "outside ownership"}, ` +
            `which is never out of service; service.${end} must be null`,
        });
      }
    }
  });
}

// The object, before its refines: `MOVEMENT_ANNOTATION_KEYS` reads its tags.
const MovementObject = z.strictObject({
  uid: MovementId,
  number: z.int().min(0).meta({ serverSortVia: "number", column: true, label: "#" }),
  uid_product: BookedProductUid,
  // Safe to constrain: the historical corpus has no uid_booking at all (it is
  // null for every migrated doc), so only new writers reach this.
  uid_booking: BookingId.nullable(),
  type: MovementTypeEnum.meta({ column: true, label: "Type" }),
  // Required since W2 (ruling 222): the cutover's rewrite stamps all five on
  // every stored movement before the api reads them. No `.default()`.
  ladder: z.enum(BOOKING_LADDERS).nullable(),
  ownership: z.enum(MOVEMENT_OWNERSHIPS),
  basis_source: z.enum(BASIS_SOURCES),
  posting_document: z.enum(POSTING_DOCUMENTS),
  decrease_offset: z.enum(DECREASE_OFFSETS).nullable(),
  quantity: z.number().meta({ serverSortVia: "quantity", column: true, label: "Quantity" }),
  custody: MovementCustody.nullable(),
  // Required-nullable: backfilled to `null` in both projects on 2026-09-27
  // (prod 2642/2642, dev 3635/3635) after `movementScaffold` had stamped it on
  // every write. No `.default()` — see `tests/inert-defaults.test.ts`.
  service: MovementService.nullable(),
  cost: MovementCost.nullable(),
  lines: z.array(MovementLine).meta({ label: "Line" }),
  date: chicagoInstant().meta({ serverSortVia: "date_fs", column: true, label: "Date" }),
  date_fs: FirestoreTimestamp,
  reference: z.string().meta({ column: true, label: "Reference", journal: "annotation" }),
  uuid_session: z.uuid(),
  // Required-but-nullable; all 932 prod movements carry the KEY as `null`
  // (2026-08-23) because no movement has been reversed yet. Not dead — the
  // reversal path reads it at `:535`. CLAUDE.md § "Is a field dead?".
  reverses: MovementId.nullable(),
  // Bare `z.array(DocSource)` — the dropped `.default([])` is core#95 batch
  // 10. 2,015/2,015 prod, 2,205/2,205 dev already carry the key
  // (`createTransaction`, `reverseTransaction` and `createStoreTransfer` each
  // name `sources` explicitly).
  sources: z.array(DocSource).meta({ label: "Source" }),
  query_by_sources: z.array(z.string()),
  query_by_uid_store: z.array(FirestoreId),
  query_by_uid_location: z.array(FirestoreId),
  // Required since 2026-10-03; the key-presence counts are on the interface.
  units: z.array(MovementUnit),
  query_by_unit_number: z.array(UnitNumber),
  // Optional, never required-nullable: 0 of 1,153 prod / 0 of 1,405 dev
  // movements carry the key (2026-08-30). See the interface docblock.
  xero_id: XeroId.nullable().optional().meta({ journal: "annotation" }),
  // Optional for the same reason as `xero_id` above: 1,159 prod / 1,414 dev
  // movements predate it (2026-08-30). ⚠️ The `.meta({ label })` is REQUIRED,
  // not decoration — `UidNameRef.name` is annotated `column: true` with no label
  // on purpose, so the key holding it must supply one, or
  // `display-columns.test.ts` T9 fails on "every declared column composes a
  // non-empty label".
  supplier: UidNameRef.nullable().optional().meta({ label: "Supplier" }),
  // Present ⟺ `uid_booking` is (`MovementContract.source_item`) — the refine
  // below. A fact since ruling 65a's amendment, so no `journal: "annotation"`
  // tag and `assertMovementPatch` refuses it. See the interface.
  // `seed: false`: `[]` fails `.min(1)`, so a form seed omits the key — the bill
  // item's `path_purchase_item` precedent.
  path_source_item: z.array(ItemUid).min(1).optional().meta({ seed: false }),
  version: z.int().min(0).default(0),
  created_by: ActorRef.meta({ column: true, label: "Created By" }),
  updated_by: ActorRef.meta({ column: true, label: "Updated By" }),
  ...TimestampFields,
});

/**
 * The top-level `Movement` keys a writer may PATCH after the movement is
 * created (one-document-model ruling 65a): the keys tagged
 * `.meta({ journal: "annotation" })`, read off the declarations so the tag is
 * the only list. Every other key is a FACT and append-only: what moved, where,
 * at what cost, under which custody step and booking, and why (`sources`).
 *
 * ⚠️ **Three more writes after create are NOT in this set, by kind rather than
 * by omission**: the bookkeeping stamps (`version`, `updated_by`,
 * `updated_at`) that accompany every patch, and a `DocSource.label` — a
 * display denormalization inside `lines[].location` and `sources[]` that a
 * rename cascade relabels (`api-cloudrun/src/services/afterLocationWrite.ts`).
 * A label lives inside a shared node whose `uid` is a fact, so it cannot carry
 * the tag. A patch ratchet allows all three explicitly.
 */
export const MOVEMENT_ANNOTATION_KEYS: readonly string[] = Object.entries(MovementObject.shape)
  .filter(([, node]) => getNodeMeta(node as z.ZodType)?.journal === "annotation")
  .map(([key]) => key);

/** Zod schema for a Movement. */
export const MovementSchema: z.ZodType<Movement> = MovementObject.superRefine(checkMovementContract).superRefine((doc, ctx) => {
  // 🔴 **A stored `purchase` must name its supplier — but the rule is keyed on
  // the KEY BEING PRESENT, not on the value, and that is a measurement rather
  // than a softening.**
  //
  // Measured 2026-08-31, both environments: of 76 prod / 111 dev `purchase`
  // movements, exactly **1** in each carries a `supplier` key at all. A flat
  // "purchase ⇒ supplier" would make 75 prod / 110 dev STORED documents
  // unparseable, which is the failure class `core/CLAUDE.md` § "Making a field
  // REQUIRED" exists to prevent — and it is reachable, not theoretical:
  // `reverseTransaction` copies the original's supplier onto a new movement of
  // the SAME type, so reversing any historical purchase would throw, and
  // reversal is the journal's only correction path.
  //
  // ⭐ Keying on presence loses nothing, because `movementScaffold` stamps the
  // key on EVERY movement it writes. So any purchase written by current code is
  // covered; only the pre-field corpus is exempt, and it is exempt by being
  // structurally distinguishable rather than by an allowlist. This is the same
  // absent-vs-null distinction `xero_id` two fields up already turns on.
  //
  // What this catches that `CreateTransactionInput` cannot: a writer that
  // constructs a purchase movement WITHOUT going through `createTransaction` —
  // Phase 4's history importer above all.
  // ⚠️ `=== null`, NOT `== null` and NOT `"supplier" in doc`. Zod materializes an
  // absent optional key as `undefined` on the parsed output, so both of those
  // read a historical document — which carries no key at all — as a violation.
  // Caught by `MovementSchema accepts a well-formed event of every type`, whose
  // fixture sets no supplier: the first predicate here failed all 76 prod
  // purchases in one line, which is the whole hazard this rule is shaped to
  // avoid.
  if (doc.type === "purchase" && doc.supplier === null) {
    ctx.addIssue({
      code: "custom",
      path: ["supplier"],
      message:
        "a purchase must name the supplier it was bought from — its offset is Accounts Payable, " +
        "so the bill it posts has to be billed to somebody",
    });
  }
  // A rented movement (ruling 222: `ownership` replaced the subrent type list)
  // has no pre-field history, so its rule is strict where the purchase's above
  // must tolerate an absent key: the units belong to the supplier, and a hire
  // that cannot say whose units they are cannot be returned to anybody.
  const returnsToVendor = doc.type === "purchase_return" || doc.type === "purchase_return_undo";
  if ((doc.ownership === "rented" || returnsToVendor) && (doc.supplier === null || doc.supplier === undefined)) {
    ctx.addIssue({
      code: "custom",
      path: ["supplier"],
      message: `a ${doc.type} names the supplier the units ${returnsToVendor ? "went back to" : "are rented from"}`,
    });
  }

  // An inbound-ladder movement names the purchase its booking belongs to
  // (api-cloudrun#1210; one-document-model 7a, ruling 65), and the purchase finds
  // its movements — and their reversals, which carry the same `sources[]` — only
  // through `query_by_sources`, the out-of-service shape. EXACTLY one, and the
  // one the booking id names: the row it acts for is `(purchase,
  // path_source_item)`, so a second would make that row ambiguous. A movement on
  // the outbound ladder, or with no booking, names none: it moves stock already
  // in CFS's custody, or leaves it for somebody who is not a supplier.
  const contract = MOVEMENT_CONTRACTS[doc.type];
  const purchaseUids = doc.sources.filter((s) => s.collection === "purchases").map((s) => s.uid);
  const bookingSegments = doc.uid_booking === null ? null : doc.uid_booking.split(":");
  if (doc.ladder === "inbound") {
    if (purchaseUids.length !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["sources"],
        message: `a ${doc.type} names exactly ONE purchase in sources[] — the one its inbound booking belongs to`,
      });
    } else if (bookingSegments !== null && bookingSegments[0] !== purchaseUids[0]) {
      ctx.addIssue({
        code: "custom",
        path: ["sources"],
        message: `the purchase in sources[] (${purchaseUids[0]}) is not the one booking ${doc.uid_booking} belongs to`,
      });
    }
  } else if (purchaseUids.length > 0) {
    ctx.addIssue({
      code: "custom",
      path: ["sources"],
      message: `a "${doc.type}" is not on the inbound ladder and cannot name a purchase in sources[]`,
    });
  }
  // The ROW it acts for (rulings 65, 65a): present exactly when the booking is
  // (`with_booking`), and checked against the booking id without reading the
  // booking — the path's leg is the id's leg and its row uid is the id's
  // product. Never the ancestry hash: see the interface.
  const path = doc.path_source_item;
  if (contract.source_item === "with_booking" && doc.uid_booking !== null && path === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["path_source_item"],
      message: `a ${doc.type} names the row of its booking's source it acts for (path_source_item)`,
    });
  }
  if (contract.source_item === "forbidden" && path !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["path_source_item"],
      message: `a ${doc.type} names no booking, so it has no source row: path_source_item travels with uid_booking`,
    });
  }
  if (path !== undefined && contract.source_item !== "forbidden") {
    if (doc.uid_booking === null) {
      ctx.addIssue({
        code: "custom",
        path: ["path_source_item"],
        message: "path_source_item names a row of the booking's source, and this movement names no booking",
      });
    } else {
      const issue = rowOffBookingIssue(path, doc.uid_booking);
      if (issue !== null) ctx.addIssue({ code: "custom", path: ["path_source_item"], message: issue });
    }
  }
}).meta({
  title: "Movement",
  collection: "transactions",
  displayDefaults: {
    // `total_cost` and `source.type` are gone — the cost object and `sources[]`
    // replaced them. `tests/display-defaults.test.ts` resolves every path here.
    // `supplier.name`, not `supplier`: `UidNameRef.name` is the annotated node
    // and the key holding it supplies the heading, so the column already exists
    // and is already offered by the picker. Annotating the OBJECT too would mint
    // a second column with the same heading — measured, both render.
    //
    // It is `null` on every ownership type but `purchase` (78 of 1,161 prod
    // movements), so it is a mostly-empty default column. That is the shipped
    // precedent rather than a new cost: `reference` below is SPARSER on the same
    // denominator (72 of 1,161), and the rows this one does populate are
    // precisely the ones the Held tab is opened for.
    columns: ["date", "number", "quantity", "type", "reference", "supplier.name"],
    filters: {},
    sort: { column: "date", direction: "desc" },
    groupBy: [
      { field: null, label: "None" },
      { field: "type", label: "Type", kind: "enum" },
    ],
  },
});

// ── Input schemas ───────────────────────────────────────────────────

/**
 * Types an operator may key directly. The booking-scoped fulfillment events are
 * excluded — the picker writes those — as are `transfer` (its own UI) and
 * `sale_return` (raised from the sale it reverses, so it can find the basis).
 *
 * ⚠️ **`purchase` is NOT a member (api-cloudrun#1210).** Stock bought from a
 * supplier is received against a `Purchase` document, whose receipt movements
 * carry the `purchases` source and are billed through a `PurchaseBill`. A keyed
 * `purchase` movement was the old path: it posted its own movement-level Xero
 * bill, with no purchase to receive against. This is an INPUT refusal only —
 * stored `purchase` movements still parse (`MovementTypeEnum` is unchanged).
 *
 * ⚠️ **`opening_balance` is NOT a member either (owner ruling, 2026-10-09).** It
 * is pre-2023 history only: all 156 stored rows sit at the 2023-01-01 line
 * (`Date.UTC(2023,0,1)`), written by the journal rebuild through
 * `MovementSchema`, which still accepts the type. Stock found since then is a
 * `find`; stock bought is a purchase. Refusing the type outright needs no date
 * boundary, so there is none to get wrong across the Chicago offset.
 *
 * ⚠️ **Neither `rented_in` nor `rented_out` is either.** Each moves a
 * purchase line's inbound booking in the same write, and a settle an
 * out-of-service record's `returned_to_supplier` too, so a keyed one would move custody with neither
 * document knowing.
 */
const MANUAL_MOVEMENT_TYPES = [
  "find",
  "make",
  "adjustment_increase",
  "sale",
  "write_off",
  "trade_in",
  "adjustment_decrease",
] as const;

/**
 * One requested placement of `quantity` units. Direction-agnostic on purpose:
 * {@link MOVEMENT_CONTRACTS} decides whether it lands on `location.from` or
 * `location.to`, so the client never has to know which way a type moves.
 */
export interface MovementAllocationInputType {
  uid_location: string;
  quantity: number;
  /**
   * Which units this placement moves, on a serialized product: a canonical
   * `UnitSet` of exactly `quantity` numbers. When one allocation names units,
   * every allocation does, and together they partition the input's own unit
   * list (see {@link allocationUnitsIssue}).
   */
  units?: number[];
}

/** Zod schema for one requested placement. */
export const MovementAllocationInput: z.ZodType<MovementAllocationInputType> = z.object({
  uid_location: FirestoreId,
  quantity: z.number().int().positive(),
  units: UnitSet.optional(),
}).refine((a) => a.units === undefined || a.units.length === a.quantity, {
  message: "an allocation that names units names exactly `quantity` of them",
  path: ["units"],
});

/**
 * What is wrong with how an input's allocations name its units, or `null`.
 *
 * Either no allocation names units, or every one does and together they name
 * exactly `numbers` — the input's own list — each unit once. Shared by
 * `CreateTransactionInput` and `CreateOutOfServiceInput`, so the two inputs
 * that place units on shelves cannot disagree about it.
 */
export function allocationUnitsIssue(
  numbers: readonly number[] | undefined,
  allocations: readonly MovementAllocationInputType[] | undefined,
): string | null {
  if (!allocations) return null;
  const naming = allocations.filter((a) => a.units !== undefined).length;
  if (naming === 0) return null;
  if (naming !== allocations.length) return "when one allocation names units, every allocation must";
  if (!numbers) return "allocations name units, so the input must list them too";
  const placed = allocations.flatMap((a) => a.units!).sort((a, b) => a - b);
  const want = [...numbers].sort((a, b) => a - b);
  if (placed.length !== want.length || placed.some((n, i) => n !== want[i])) {
    return "the allocations' units must be exactly the input's units, each placed once";
  }
  return null;
}

/**
 * The types that bring a unit IN to CFS's custody, so may carry the serial it
 * arrives with: the manual ownership in-types, plus `rented_in`, whose
 * supplier's device arrives with its own serial (raised from the purchase, not
 * typed by hand, but read through the same {@link MovementUnitInput}). Every
 * other type names units by number only: a serial changes on an existing number
 * through `PUT /units/{uid}`, never by moving it.
 */
export const UNIT_SERIAL_IN_TYPES = [
  "purchase",
  "find",
  "make",
  "opening_balance",
  "adjustment_increase",
  "rented_in",
] as const;

/**
 * One unit a manual movement names. `serial_number` only on an in-type
 * ({@link UNIT_SERIAL_IN_TYPES}): the serial the unit arrives with, which
 * opens its serial history.
 */
export interface MovementUnitInputType {
  number: number;
  serial_number?: string;
}

/** Zod schema for {@link MovementUnitInputType}. */
export const MovementUnitInput: z.ZodType<MovementUnitInputType> = z.object({
  number: UnitNumber,
  serial_number: SerialNumber.optional(),
});

/** Input for creating a manual movement. */
export interface CreateTransactionInputType {
  uid_product: string;
  type: typeof MANUAL_MOVEMENT_TYPES[number];
  quantity: number;
  total_cost_cents: number;
  date: string;
  reference: string;
  uuid_session: string;
  allocations?: MovementAllocationInputType[];
  /**
   * Which units this movement moves, on a serialized product: exactly
   * `quantity` of them, ascending by number, each once
   * (`api-cloudrun/.claude/plans/serial-tracking.md` D8). An in-type names a
   * vacant number or a fresh one, with the serial it arrives with; an out-type
   * names active units, which the movement leaves `vacant`.
   */
  units?: MovementUnitInputType[];
  /**
   * Who the stock was bought from. Only a `purchase` names one, and
   * `CreateTransactionInput` no longer accepts that type (a purchase is received
   * against a `Purchase` document), so this is `null`/absent on every keyed
   * movement; the writer refuses anything else.
   *
   * 🔴 **The uid ONLY — the caller does NOT supply the name.** `Movement.supplier`
   * is a `{uid, name}` snapshot, and a client that asserted the name could store
   * one that never matched the supplier document. `CreateOrderInput.organization`
   * is `{ uid }` for exactly this reason: the server owns the denorm, so the
   * snapshot is true at the moment it is written by construction rather than by
   * the client's good behaviour.
   */
  supplier?: { uid: string } | null;
}

/**
 * Input schema for creating a manual movement.
 *
 * `uid` is gone: the document id is derived (`{uuid_session}|{type}|{subject}`),
 * which is what makes a retried create idempotent instead of appending a second
 * event. `allocations` is optional — absent means the server allocates.
 */
export const CreateTransactionInput: z.ZodType<CreateTransactionInputType> = z.object({
  uid_product: FirestoreId,
  type: z.enum(MANUAL_MOVEMENT_TYPES),
  quantity: z.number().int().positive(),
  total_cost_cents: z.int().min(0),
  date: chicagoInstant(),
  reference: z.string(),
  uuid_session: z.uuid(),
  allocations: z.array(MovementAllocationInput).min(1).optional(),
  units: z.array(MovementUnitInput).optional(),
  // The uid alone; the writer resolves the name. See the interface docblock.
  supplier: z.object({ uid: FirestoreId }).nullable().optional(),
}).superRefine((t, ctx) => {
  if (t.units !== undefined) {
    const numbers = t.units.map((u) => u.number);
    if (numbers.length !== t.quantity) {
      ctx.addIssue({ code: "custom", path: ["units"], message: "a movement that names units names exactly `quantity` of them" });
    }
    for (let i = 1; i < numbers.length; i++) {
      if (numbers[i] <= numbers[i - 1]) {
        ctx.addIssue({ code: "custom", path: ["units", i], message: "units must be ascending by number, each named once" });
        break;
      }
    }
    if (!(UNIT_SERIAL_IN_TYPES as readonly string[]).includes(t.type)) {
      t.units.forEach((u, i) => {
        if (u.serial_number !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["units", i, "serial_number"],
            message: `a "${t.type}" names units by number only; a serial arrives with a unit coming in`,
          });
        }
      });
    }
  }
  const issue = allocationUnitsIssue(t.units?.map((u) => u.number), t.allocations);
  if (issue !== null) ctx.addIssue({ code: "custom", path: ["allocations"], message: issue });
}).refine(
  // The scalar quantity must equal Σ per-location allocation, or the movement is
  // born desynced. `CreateProductInput` has carried the identical rule since
  // #168 (`schemas/product.ts`, on `transaction.quantity`); this boundary did
  // not, so the two disagreed about the same invariant.
  //
  // Without it the payload passes the door — every field validates
  // independently — and is caught only at write time by
  // `MovementSchema.superRefine` → `checkMovementContract` balance rule 1, where
  // `assertValidForWrite` throws a bare `Error`. The client gets an opaque
  // **500** instead of a 400 naming the field. Until this landed the CLIENT was
  // the only real guard: the manager gates its Create button on
  // `Σ allocations === quantity`, which is a UI courtesy, not a contract. core#45.
  //
  // Absent `allocations` is explicitly NOT a violation — it means "the server
  // allocates", which is the documented default and why the field is optional.
  (t) =>
    !t.allocations ||
    t.quantity === t.allocations.reduce((sum, a) => sum + a.quantity, 0),
  {
    message: "quantity must equal the sum of per-location allocation quantities",
    path: ["quantity"],
  },
) as z.ZodType<CreateTransactionInputType>;

/**
 * Input for editing a movement's descriptive fields.
 *
 * **Balance-affecting fields are absent by design.** Quantity, type, cost,
 * placement and date change through a reversal plus a corrected event, not an
 * in-place edit — that is what makes the collection a journal rather than a
 * mutable table. Only `reference` still edits in place.
 */
export interface UpdateTransactionInputType {
  reference: string;
  version: number;
}

/** Input schema for editing a movement's descriptive fields. */
export const UpdateTransactionInput: z.ZodType<UpdateTransactionInputType> = z.object({
  reference: z.string(),
  version: z.int().min(0),
});

/** Input for reversing a movement. */
export interface ReverseTransactionInputType {
  uuid_session: string;
  reference: string;
  date?: string;
}

/**
 * Input schema for reversing a movement. The reversal negates every line of the
 * event it names; nothing else is client-supplied, so a reversal cannot silently
 * disagree with what it reverses.
 */
export const ReverseTransactionInput: z.ZodType<ReverseTransactionInputType> = z.object({
  uuid_session: z.uuid(),
  reference: z.string(),
  date: chicagoInstant().optional(),
});

/**
 * One line of a transfer: `quantity` units leave location `from` for location
 * `to`. `oos` says WHICH units:
 *
 *  - `null` — units that are in service;
 *  - `{ uid }` — THAT out-of-service record's flagged units, which travel with
 *    their flag. The server writes them as a `transfer {r → r}` naming the
 *    record in `sources[]`, checks the record has that many flagged units on
 *    `from`, and re-derives its `stores[]`.
 *
 * Every key is required; `null` is an answer. The client sends the record's
 * identity only — its reason and number are the server's to read.
 */
/** The keys every transfer line carries; see {@link StoreTransferLineInputType}. */
export interface StoreTransferLineBase {
  from: string;
  to: string;
  quantity: number;
  oos: { uid: string } | null;
  /**
   * Which units this line moves, on a serialized product: a canonical
   * `UnitSet` of exactly `quantity` numbers. A flagged unit travels with its
   * flag, as the line's `oos` already says.
   */
  units?: number[];
}

/**
 * An ORDINARY transfer line: no booking, so no row. Units a live booking holds
 * staged beyond the location's free quantity are refused by the api.
 */
export interface PlainTransferLineInputType extends StoreTransferLineBase {
  uid_booking?: undefined;
  path_source_item?: undefined;
}

/**
 * A RESTAGE (api-cloudrun#1302 ruling 9): this booking's staged units move
 * between two staging locations (Back → Front → Van) and stay staged, on
 * either ladder — an order's prepped units or a purchase's received ones
 * (api-cloudrun#1553 D8). The api refuses one unless both ends are staging and
 * the ROW holds at least `quantity` staged at `from`, and moves that row's
 * claim in the same write. The booking's own `ladder` says which ladder (one
 * `bookings` collection since W2 C13); an inbound restage is written as a
 * `transfer` with kind code `receipt_transfer`.
 *
 * The line is a `z.object` (an input strips unknown keys) since the ruling-65a
 * window; before it, it was a `z.strictObject`, which is why `uid_booking`
 * needed the api first.
 */
export interface RestageLineInputType extends StoreTransferLineBase {
  /** A restage moves a booking's staged units, never an out-of-service record's. */
  oos: null;
  uid_booking: string;
  /**
   * The ROW a restage is for, of the booking's order or purchase (one-document-model
   * ruling 65a; staging-per-row D6, api-cloudrun#1553): two rows of one product,
   * leg and kit ancestry share one booking, so the booking cannot say whose
   * staged claim moved. The api stamps it on the `transfer` as
   * `path_source_item`. A row of `uid_booking` (`rowOffBookingIssue`).
   */
  path_source_item: string[];
}

/**
 * One line of a transfer — an ordinary move or a restage. A UNION so the
 * compiler, not only the api, refuses a restage with no row, a row with no
 * booking, or a restage of an out-of-service record (staging-per-row, api-cloudrun#1553). Optional `path_source_item`
 * beside optional `uid_booking` compiled a restage that named no row, and only
 * the runtime refine refused it.
 *
 * {@link StoreTransferLineInput} parses it as ONE `z.object` with refines and is
 * cast to this type (precedent: `CreateOutOfServiceInput`): the refines are what
 * make the cast true, and keep the api's plain-language refusals that a
 * `z.union`'s "invalid input" would lose. `tests/transaction.test.ts` pins both
 * halves — each excluded shape is refused at runtime AND fails to compile.
 */
export type StoreTransferLineInputType = PlainTransferLineInputType | RestageLineInputType;

/** Zod schema for {@link StoreTransferLineInputType}. */
export const StoreTransferLineInput: z.ZodType<StoreTransferLineInputType> = z.object({
  from: FirestoreId,
  to: FirestoreId,
  quantity: z.number().int().positive(),
  oos: z.object({ uid: OutOfServiceId }).nullable(),
  units: UnitSet.optional(),
  uid_booking: BookingId.optional(),
  path_source_item: z.array(ItemUid).min(1).optional(),
}).refine((l) => (l.path_source_item === undefined) === (l.uid_booking === undefined), {
  message: "a restage names its row: path_source_item travels with uid_booking, and never without",
  path: ["path_source_item"],
}).refine((l) => {
  return l.path_source_item === undefined || l.uid_booking === undefined || rowOffBookingIssue(l.path_source_item, l.uid_booking) === null;
}, {
  message: "a restage's path_source_item must be a row of the booking it names",
  path: ["path_source_item"],
}).refine((l) => l.uid_booking === undefined || l.oos === null, {
  message: "a restage moves a booking's staged units, never an out-of-service record's",
  path: ["uid_booking"],
}).refine((l) => l.from !== l.to, {
  message: "a transfer line moves units to a DIFFERENT location",
  path: ["to"],
}).refine((l) => l.units === undefined || l.units.length === l.quantity, {
  message: "a line that names units names exactly `quantity` of them",
  path: ["units"],
}) as z.ZodType<StoreTransferLineInputType>;

/** Input for creating a store-to-store transfer. */
export interface CreateStoreTransferInputType {
  uid_product: string;
  date: string;
  reference: string;
  uuid_session: string;
  lines: StoreTransferLineInputType[];
}

/**
 * Input schema for `POST /store-transfers` — THE one route that moves units
 * between locations (owner, 2026-09-27), in service or flagged.
 *
 * Explicit lines rather than paired `from[]` / `to[]` arrays: one line is one
 * physical move, so there is no hidden pairing rule, and a line can say whose
 * flagged units it carries. `total_cost` is gone — a transfer nets to zero on
 * ownership, so it has no cost object to mis-gate, which is what made #286
 * possible.
 */
export const CreateStoreTransferInput: z.ZodType<CreateStoreTransferInputType> = z.object({
  uid_product: FirestoreId,
  date: chicagoInstant(),
  reference: z.string(),
  uuid_session: z.uuid(),
  lines: z.array(StoreTransferLineInput).min(1),
});

// Totality of `MOVEMENT_CONTRACTS` over `MOVEMENT_TYPES`, and of
// `CUSTODY_PLACE_KINDS` over the breakdown keys, is enforced by the
// `Readonly<Record<…>>` annotations on the declarations themselves — an
// incomplete literal is a type error there, and an extra key is an excess
// property. Two `X extends keyof typeof X_TABLE` guards used to sit here
// claiming to do that job; because the annotation already fixes `keyof` to the
// union, both read `T extends T` and could not fail. Deleting them was verified
// to lose nothing: an unbacked `MOVEMENT_TYPES` member still fails `deno check`
// at the annotation, which is where the error belongs.
