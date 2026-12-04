/**
 * Pick sheet — every open line at one destination, or with one organization,
 * **across orders**. The read half of the fulfillment surface at the grain the
 * work actually has.
 *
 * A worker is at a place with a customer's gear in their hands, not inside one
 * order, and `fulfillments/{uid}` is 1:1 with an order
 * ({@link ./fulfillment.ts}). Every fulfillment surface that existed before this
 * was keyed on one order, so *"show me everything open at this destination"* had
 * no answer that was not a client-side fold.
 *
 * ## This is a DERIVED document, like a movement session
 *
 * Nothing is stored at this shape. It is rebuilt on every call from `bookings`
 * (membership and custody) and `fulfillments` (the rows), which is safe to
 * repeat because both are read-only inputs — the same contract
 * {@link ./movement-session.ts} states for the journal.
 *
 * ⚠️ **This is NOT a render model.** The manager's former `PickSheetSection`
 * (its pick-sheet wrapper, deleted in custody M1b-2 when the fulfillment page
 * moved onto `custodyLegs`) carried whole `Booking` objects and `Map`s keyed by
 * item path, neither of which crosses a wire. This one is the document a
 * non-realtime caller is handed.
 *
 * ⭐ **The owner designation, however, DID cross over** (`beta.381`), and the
 * line it moved is worth knowing: the manager's *representation* of it stayed
 * behind — two `Map`s — while the FACT it encodes, *"which one of these lines
 * carries this booking's quantities"*, is now `PickSheetItem.owner_path`. It
 * came over because a packing list with a state column per `breakdown` bucket
 * asks the question per ROW, and {@link PickSheetDestination.bookings} answers
 * only per leg. A fact every consumer would otherwise re-derive identically is a
 * fact the writer should state; `core/CLAUDE.md` § *Promoting a type to core*
 * carries the reversal in full.
 *
 * ## The structure is NESTING, and it is not a path grain
 *
 * `orders[] → destinations[] → items[]`, with every `items[].path` carried
 * **verbatim** from its own document.
 *
 * 🔴 **A cross-order or scoped VIEW groups existing paths and must never
 * recompute them.** An earlier revision of this design called for a
 * `computePickSheetItemPaths` and two new level tuples; that is withdrawn and
 * must not be rebuilt, for two reasons that generalise to any cross-document
 * view:
 *
 * 1. There is no `organization` divider type, and minting one is not local — it
 *    forces `ITEM_CONTRACTS.order.parentable_by` from `[]` to `["organization"]`,
 *    weakening `validateItemParentage` for every invoice, whose `order` dividers
 *    sit at the root.
 * 2. A `path` is a row identity **within one document**. Pooling two documents'
 *    paths into one namespace would collide rows that are not the same row —
 *    which is why an order's own uid is a level of the nesting rather than a
 *    segment of a path.
 *
 * @module
 */
import { z } from "zod";
import { AnyUid, FirestoreId, ItemUid } from "./_uid.ts";
import {
  ComponentTypeEnum,
  type ComponentTypeType,
  OrgPathNode,
  type OrgPathNodeType,
} from "./common.ts";
import { chicagoInstant } from "./_datetime.ts";
import {
  BOOKING_STATUSES,
  BookingBreakdownSchema,
  type BookingBreakdown,
  type BookingStatusType,
  type BookingStore,
  BookingStoreSchema,
  type BookingUnitSetsType,
  BookingUnitSetsSchema,
} from "./booking.ts";
import {
  DocDestination,
  type DocDestinationType,
  ORDER_STATUSES,
  type OrderStatusType,
} from "./order.ts";
import { FulfillmentItem, type FulfillmentItemType } from "./fulfillment.ts";
import { ownsKey } from "./custody.ts";

// ── The gate ────────────────────────────────────────────────────────

/**
 * Which legs a sheet admits.
 *
 * 🔴 **`customer_collecting` and `customer_returning` are DIRECTIONAL and
 * independent, and treating them as one boolean is a measured defect rather
 * than a simplification.** Verified against the writer
 * (`api-cloudrun/src/services/webhooks/opportunity.ts`, now deleted): `customer_collecting`
 * repoints the **delivery** endpoint at our own store, `customer_returning`
 * repoints the **collection** endpoint. Nothing makes them move together, so
 * `customer_collecting || customer_returning` over-suppresses — a leg we deliver
 * and the customer returns has a REAL delivery endpoint, and hiding it means a
 * crew standing at that address is told nothing is out there.
 *
 * - `crew` — the leg's outbound work happens at the scoped place:
 *   `!customer_collecting`. Reproduces the `destinations.pick_bucket` roll-up
 *   row exactly, because that key is
 *   `customer_collecting ? "customer-collect" : delivery.uid`.
 * - `counter` — the leg has work at our own counter in EITHER direction:
 *   `customer_collecting || customer_returning`.
 * - `all` — no gate.
 *
 * ⭐ **`crew` and `counter` deliberately OVERLAP rather than partition.** A leg
 * we deliver and the customer returns has crew work outbound and counter work
 * inbound, so it belongs on both sheets, and each shows it to whoever has the
 * job. A partition would have to pick one and be wrong for the other.
 */
export const PICK_SHEET_GATES = ["all", "crew", "counter"] as const;

/** One member of {@link PICK_SHEET_GATES}. */
export type PickSheetGateType = typeof PICK_SHEET_GATES[number];

/** Zod enum over {@link PICK_SHEET_GATES}. */
export const PickSheetGateEnum: z.ZodType<PickSheetGateType> = z.enum(PICK_SHEET_GATES);

/**
 * The structural minimum the gate reads off a destination pair.
 *
 * Deliberately not the whole {@link DocDestinationType}: asking for that would
 * force every test to build `dates`, two endpoints and a jurisdiction that the
 * predicate never looks at.
 */
export type PickSheetGatePair = Pick<
  DocDestinationType,
  "customer_collecting" | "customer_returning"
>;

/**
 * Does this leg have work on a sheet gated this way? See {@link PICK_SHEET_GATES}.
 *
 * ⚠️ **One owner, deliberately, and it lives in a schema module rather than a
 * util.** The rule is the closed vocabulary's own semantics — a second copy
 * beside the enum is exactly how the `||` defect above survived as long as it
 * did — and `src/utils/*` entrypoints are walked by the template-helper
 * generator, which would advertise a warehouse predicate to PDF authors.
 */
export function pickSheetGateAdmits(
  pair: PickSheetGatePair,
  gate: PickSheetGateType,
): boolean {
  if (gate === "all") return true;
  // `=== true`: a null `customer_returning` is a pair with no collection leg,
  // which has no counter return to admit.
  if (gate === "counter") return pair.customer_collecting || pair.customer_returning === true;
  return !pair.customer_collecting;
}

// ── The leg's direction ─────────────────────────────────────────────

/**
 * Which way one leg's work is going.
 *
 * ⭐ **Derived from CUSTODY, never stated** — the same rule that already decides
 * which date `PickSheetDestination.due_at` carries. A leg whose units are all in
 * flight is waiting on its collection; everything earlier is waiting on its
 * delivery.
 *
 * ⚠️ **Exactly two members, and deliberately no `all`** — unlike
 * {@link PICK_SHEET_GATES}, which has one. A gate is only ever *chosen*, so an
 * `all` member costs nothing there; a direction is *computed*, and giving the
 * enum a third value would widen {@link pickSheetLegDirection}'s return type to
 * include one it can never produce. "Both directions" is the ABSENCE of a
 * filter, which is why {@link PickSheet.leg} is nullable rather than `"all"`.
 */
export const PICK_SHEET_LEGS = ["delivery", "collection"] as const;

/** One member of {@link PICK_SHEET_LEGS}. */
export type PickSheetLegType = typeof PICK_SHEET_LEGS[number];

/** Zod enum over {@link PICK_SHEET_LEGS}. */
export const PickSheetLegEnum: z.ZodType<PickSheetLegType> = z.enum(PICK_SHEET_LEGS);

/**
 * The structural minimum the direction reads off a leg's bookings.
 *
 * Deliberately not the whole {@link PickSheetBooking} — the same reasoning as
 * {@link PickSheetGatePair}. Narrow enough that api-cloudrun's own `Booking`
 * satisfies it structurally, which is what lets the fold call this rather than
 * keep a second copy.
 */
export type PickSheetLegCustody = Pick<PickSheetBooking, "type" | "breakdown">;

/**
 * Units on this leg that have not departed yet: planned (`quoted`, `committed`)
 * or on the prep shelf. Both direction rules read it, so they cannot disagree
 * about what "still to deliver" means.
 */
function isPendingBefore(bd: BookingBreakdown): boolean {
  return bd.quoted > 0 || bd.committed > 0 || bd.staged > 0;
}

/**
 * Which way this leg's work is going, from its bookings' custody.
 *
 * ⚠️ **The predicate is `sectionForBookings("outbound", …) === "return"`
 * (`utils/custody-sections.ts`), spelled out.**
 * That ladder is committed → staged → rental `held`, so "in flight" means no
 * `committed` and no `staged` anywhere on the leg plus at least one RENTAL
 * holding `held`, or ANY booking holding an open `lost` (ruling 212: a reported
 * loss waits at Return until found or marked not recovered, on every line
 * type). `quoted` is checked after `held` there and so does not enter here
 * either. **A non-rental `held` is terminal — checkout IS delivery for a
 * sale** — so it must not pull a leg onto a collection that will never happen.
 *
 * 🔴 **ONE owner, and it lives in a schema module rather than a util** — the
 * same two reasons as {@link pickSheetGateAdmits}. The rule is this vocabulary's
 * own semantics, so a second copy beside the enum is how the copies drift; and
 * `src/utils/*` entrypoints are walked by the template-helper generator, which
 * would advertise a custody predicate to PDF authors.
 *
 * ⚠️ **This answers what a leg is doing NOW, which is not what a printed
 * document IS.** Custody moves, so a delivery packing list re-rendered after its
 * goods went out would derive `collection` and change identity. Use this to
 * RESOLVE {@link PickSheet.leg} once, at build time; then read the stamped
 * field. Derivation supplies the default; the stamped value is the fact.
 */
export function pickSheetLegDirection(
  bookings: readonly PickSheetLegCustody[],
): PickSheetLegType {
  const pendingBefore = bookings.some((b) => isPendingBefore(b.breakdown));
  const inFlight = bookings.some((b) => (ownsKey(b.type, "held") && b.breakdown.held > 0) || b.breakdown.lost > 0);
  return !pendingBefore && inFlight ? "collection" : "delivery";
}

/**
 * The same direction as {@link pickSheetLegDirection}, from an ORDER's summed
 * `bookings_breakdown` rather than its individual bookings — `Σ > 0 ⟺ ∃ > 0`
 * over non-negative buckets, so the two agree everywhere the per-booking
 * predicate can be evaluated at all.
 *
 * ⚠️ **One asymmetry, and it is contained rather than absent.** This has no
 * `type` axis, so `inFlight` reads any `held > 0` as in flight — including a
 * SALE's, which the per-booking predicate excludes (`ownsKey`). On an order that
 * is not complete, though, any unit left is a rental `held` or an open `lost`
 * (both read `collection`) or pending work — `quoted`, `committed` or `staged` —
 * which both read as `delivery` first. Counting `quoted` as pending is what closed gap G14
 * (stock campaign P1): a sale fully out beside a still-`quoted` rental read
 * `collection` here and `delivery` per booking. A complete or canceled order
 * returns `null` before this runs ({@link deriveNextEventDate}). Pinned against
 * {@link pickSheetLegDirection} over constructed bookings — never re-derive an
 * oracle from this function itself.
 */
export function legDirectionFromBreakdown(bd: BookingBreakdown): PickSheetLegType {
  const pendingBefore = isPendingBefore(bd);
  const inFlight = bd.held > 0 || bd.lost > 0;
  return !pendingBefore && inFlight ? "collection" : "delivery";
}

/**
 * Does this leg belong on a sheet drawn for `leg`? Mirrors
 * {@link pickSheetGateAdmits}.
 *
 * `null` admits everything — it is the pick-sheet screen's own behaviour, where
 * a worker wants both directions at a place.
 */
export function pickSheetLegAdmits(
  bookings: readonly PickSheetLegCustody[],
  leg: PickSheetLegType | null,
): boolean {
  return leg === null || pickSheetLegDirection(bookings) === leg;
}

// ── The scope ───────────────────────────────────────────────────────

/**
 * What a sheet was drawn for — echoed back so a stored or forwarded sheet says
 * what it is an answer to.
 *
 * ⚠️ For `kind: "destination"`, `uid` is the `destinations/{uid}` **address-book**
 * id — the physical place, shared across orders, which is the only reason a
 * cross-order sheet finds anything at all. It is NOT a destination divider's
 * uid, which is per-document and joins nothing outside it. api-cloudrun#663 is
 * that pair confused the other way round.
 *
 * 🔴 **`order` is the DEGENERATE scope, and it exists because the widest one is
 * unsafe for a document that leaves the building.** The order-triggered packing
 * list travels in the box with the goods (`GET /packing-list?number=` is public
 * — the signed URL is the capability), so its contents reach a customer. A
 * `destination` scope spans organizations: measured on prod at
 * `3100 W Fillmore St`, **17 orders across 12 organizations**. Scoping that
 * document to the place would put eleven other customers' goods on it.
 *
 * ⭐ **It is not expressible as a filter, which is why it is a KIND.** The
 * `packing-list` template asserts `orders.length === order_count` and refuses a
 * short document; narrowing a destination-scoped fold to one order afterwards
 * breaks exactly the completeness check that assertion exists for. The scope has
 * to be narrow when the fold runs, not after.
 *
 * For `kind: "order"`, `uid` is the `orders/{uid}` document id and `uids` is
 * `[uid]`. Owner's decision, api-cloudrun#821.
 */
export interface PickSheetScope {
  kind: "destination" | "organization" | "order";
  /** The uid the caller asked about. */
  uid: string;
  /** Its display name, resolved at fold time; `""` when it could not be read. */
  name: string;
  /**
   * Every uid the membership query actually ran on.
   *
   * For a destination or an order that is `[uid]`. For an organization subtree it
   * is the resolved node set (`query_by_path array-contains uid`,
   * self-inclusive), so the response states the tree it was answered against
   * rather than leaving the caller to guess whether `subtree` did anything.
   */
  uids: string[];
}

/** Zod schema for {@link PickSheetScope}. */
export const PickSheetScopeSchema: z.ZodType<PickSheetScope> = z.strictObject({
  // ⚠️ Adding a member here is DEPLOY-ORDERED: `pickSheetAddress`'s grammar and
  // `resolveOrderScope` live in `api-cloudrun`, and the running service is what
  // validates a caller — not `main`, and not any repo's pin. Same class as
  // templates#156 / api-cloudrun#823.
  kind: z.enum(["destination", "organization", "order"]),
  uid: FirestoreId,
  // 🔴 **`mask`, and it is the ONE name on a pick sheet that is not a label.**
  // For `kind: "destination"` this field is assigned `destination.address.full`
  // verbatim (`api-cloudrun/src/services/pickSheets.ts`, `resolveDestinationScope`)
  // — a customer delivery address under a field CALLED `name`. The pii walker
  // routes by field name, and `name` is treated as a label outside the
  // contact/org/user schemas, so it passed through `applyPii` untouched.
  //
  // Measured 2026-09-05 by running `applyPii` over a populated `PickSheet`: 20
  // leaves sanitized through the composed `DocDestination` and `Address` — whose
  // `full` correctly masks — and this denormalized COPY of the same value did
  // not. That is the shape to watch for generally: the composed types are
  // handled, the flattened label copies of them are not.
  //
  // ⚠️ Consequence had this shipped untagged: the first
  // `templates_capture_fixture` on the `packing-list` family writes a real
  // address into the `templates` git repo, which is the one store fixtures are
  // committed to and the thing `scan:fixture-history` exists to discharge.
  name: z.string().default("").meta({ pii: "mask" }),
  uids: z.array(FirestoreId).default([]),
});

// ── A booking, as a pick sheet states it ────────────────────────────

/**
 * One aggregate booking on a leg — custody, and where the units live.
 *
 * 🔴 **No money.** A booking carries `unit_price_cents` and `total_price_cents`;
 * a pick sheet is a warehouse document and the fulfillment projection it is
 * built from is *"no price, no financial flags"*. Projecting the fields a picker
 * needs, rather than the whole booking, is what keeps that true by construction
 * instead of by convention.
 */
export interface PickSheetBooking {
  /**
   * `{uid_order}:{uid_product}:{destination pair uid}` — deterministic, hence
   * joinable. 🔴 Segment 3 is the pair's OWN uid (the leg), not its
   * `delivery.uid` (the address): two legs to one address are two bookings
   * (api-cloudrun#933).
   */
  uid: string;
  uid_product: string;
  name: string;
  type: ComponentTypeType;
  status: BookingStatusType;
  quantity: number;
  shortage: number;
  breakdown: BookingBreakdown;
  /**
   * Where the units are shelved.
   *
   * The one field on this document that answers *"where do I walk"*, which is
   * the question a pick sheet exists for. Carried verbatim off the booking.
   */
  stores: BookingStore[];
  /**
   * Which unit NUMBERS sit in each bucket, carried verbatim off the booking —
   * `null` when the booking is not unit-tracked. A packing list prints these
   * as ranges (`it.pickSheets.formatUnitRanges`).
   *
   * 🔴 **Numbers, never serials** (owner, 2026-10-08). A pick sheet is read on
   * `fulfillment.read`, the permission that already reads `booking.units`;
   * serials live on `units/unit-{n}` behind `units.read`, so carrying one here
   * would widen who can read it.
   *
   * ⚠️ The schema defaults an absent key to `null` for the committed
   * pick-sheet and packing-list fixtures that predate it, as
   * {@link PickSheetItem.owner_path} does; the fold always states it.
   */
  units: BookingUnitSetsType | null;
}

/** Zod schema for {@link PickSheetBooking}. */
export const PickSheetBookingSchema: z.ZodType<PickSheetBooking> = z.strictObject({
  uid: AnyUid,
  uid_product: FirestoreId,
  name: z.string().default(""),
  type: ComponentTypeEnum,
  status: z.enum(BOOKING_STATUSES),
  quantity: z.int(),
  shortage: z.int(),
  breakdown: BookingBreakdownSchema,
  stores: z.array(BookingStoreSchema).default([]),
  units: BookingUnitSetsSchema.nullable().default(null),
});

// ── A row ───────────────────────────────────────────────────────────

/**
 * One line on a sheet — a fulfillment row, carried verbatim, plus the booking
 * it resolves to.
 *
 * 🔴 **`bookings` cannot be the row source, and this is the whole reason the
 * sheet reads `fulfillments`.** There is no booking row for a `service` /
 * `surcharge` / `transaction_fee` line, none for a `stock_method: "none"`
 * product, and no dividers at all — so a bookings-derived sheet is silently
 * short, which is the one failure this surface refuses. Membership answers
 * *which orders*; the sanitized fulfillment projection supplies every row.
 */
export interface PickSheetItem {
  /** The fulfillment line or `group` divider, byte-identical to its document's. */
  item: FulfillmentItemType;
  /**
   * The aggregate booking this line resolves to, or `null` for a divider, a
   * non-stock line, or a line whose booking has not been written.
   *
   * ⚠️ **Several lines legitimately share one value.** A booking is aggregate
   * per `(order, product, leg)`, and the same product may repeat inside
   * one leg — a priced principal beside zero-priced accessories, a `splitItem`,
   * or a product appearing both standalone and as a kit component. Look the
   * quantities up in {@link PickSheetDestination.bookings}; do NOT sum this
   * field's booking across the lines that name it.
   *
   * ⭐ **{@link PickSheetItem.owner_path} designates which one of them carries
   * the quantities**, so a consumer never has to re-derive the rule.
   */
  uid_booking: string | null;
  /**
   * For a line that names a booking it does **not** own, the OWNER occurrence's
   * own `path`. `null` on the owner itself and on any line with no booking.
   *
   * 🔴 **This is the field that makes an aggregate booking safe to render.**
   * Because several lines share one `uid_booking`, drawing that booking's seven
   * buckets on each of them states its units N times — measured on prod at
   * **384 legs where one booking stands for 2+ lines**. Exactly one occurrence
   * is designated the owner; it renders the quantities, and every other names it
   * here so it can say *"counted on that line"* rather than reading as an
   * unexplained duplicate.
   *
   * ⚠️ **Ownership is `uid_booking !== null && owner_path === null`, and
   * {@link pickSheetItemOwnsBooking} is its one reader.** There is deliberately
   * no stored `owns_booking` twin: two fields stating one fact is two fields
   * that can disagree, and the pair that cannot is the pair with one author.
   *
   * The rule itself — structural parentage as a strict override, then the
   * largest ordered line quantity, then document order — lives with the fold
   * (`@cfs/core/utils/pick-sheet-fold`), because it is a decision about a
   * document rather than a property of one line.
   *
   * ⚠️ **The path ARRAY, not a joined key.** A consumer wants
   * `owner_path.at(-2)` — the owner's immediate parent, which names the row the
   * units are actioned under — and splitting a joined key back apart would
   * assume no uid ever contains a `:`.
   */
  owner_path: string[] | null;
  /**
   * The line's booking is `complete` — its units are back, or (a sale) gone
   * with the customer (core#96).
   *
   * 🔴 **It is what tells a blank row apart from a missing one.** A work-list
   * sheet (a destination's, an organization's) carries only open bookings, so a
   * finished line has no `uid_booking` and no numbers; without this a page of
   * them read as data nobody wrote down (order #961: 45 of 64 rows). An ORDER
   * sheet shows the finished line's units as well, and the flag lets a renderer
   * grey it. `false` on a divider, a non-stock line and an open booking.
   *
   * `.default(false)`: a pick sheet is a response body and a template fixture,
   * never a stored document, and a fixture captured before the field read false
   * for every line, which it was.
   */
  booking_complete: boolean;
}

/** Zod schema for {@link PickSheetItem}. */
export const PickSheetItemSchema: z.ZodType<PickSheetItem> = z.strictObject({
  item: FulfillmentItem,
  uid_booking: AnyUid.nullable(),
  owner_path: z.array(ItemUid).nullable().default(null),
  booking_complete: z.boolean().default(false),
});

/**
 * Does this line carry its booking's quantities?
 *
 * 🔴 **The one reader of the two-clause rule** stated on
 * {@link PickSheetItem.owner_path}. A divider and a non-stock line name no
 * booking and own nothing; a non-owner occurrence names one and points at its
 * owner. Only a line that names a booking and points at nobody owns it.
 *
 * ⚠️ **`owner_path === null` alone is NOT ownership**, and reading it that way
 * makes every divider and every service line an owner of nothing — which then
 * renders as a row with blank quantity cells where the sheet meant to render
 * nothing at all.
 */
export function pickSheetItemOwnsBooking(item: PickSheetItem): boolean {
  return item.uid_booking !== null && item.owner_path === null;
}

// ── A leg ───────────────────────────────────────────────────────────

/**
 * One order's one destination leg — a section of the sheet.
 *
 * Each destination dispatches independently, so the totals here are the leg's
 * own and never the order's.
 */
export interface PickSheetDestination {
  /**
   * The destination DIVIDER's uid — this leg's identity **within its order's
   * document**, and the pair's `uid`.
   *
   * 🔴 Not a `destinations/{uid}` address-book id; that is
   * {@link PickSheetDestination.destination}`.delivery.uid`. Confusing the two is
   * api-cloudrun#663.
   */
  uid: string;
  /**
   * The divider's own name — the address is on `destination.delivery`.
   *
   * 🔴 **PII-masked, because this is `DestinationDividerArm.name` COPIED
   * byte-for-byte** (`core/src/utils/pick-sheet-fold.ts:333`, under
   * `divider.type === "destination"`). The mask on the original is the whole
   * reason; see the schema below.
   */
  name: string;
  /** The stored pair, verbatim: both endpoints, the dates and the two flags. */
  destination: DocDestinationType;
  /**
   * When this leg is next due — the field the sheet is ordered on.
   *
   * Which date that is depends on which way the work is going, derived from
   * custody rather than from a page-level direction: a leg whose units are all
   * in flight is waiting on its collection, and everything earlier is waiting on
   * its delivery. `null` when the pair states neither date, and a null sorts
   * LAST rather than first.
   */
  due_at: string | null;
  /** Units across this leg's bookings — the section's summary number. */
  quantity: number;
  /** Those bookings' breakdowns, summed. Every bucket, not a stage label. */
  breakdown: BookingBreakdown;
  bookings: PickSheetBooking[];
  items: PickSheetItem[];
}

/** Zod schema for {@link PickSheetDestination}. */
export const PickSheetDestinationSchema: z.ZodType<PickSheetDestination> = z.strictObject({
  uid: ItemUid,
  // 🔴 **`mask`, and it is not a fresh ruling — it is the SAME VALUE as
  // `DestinationDividerArm.name`, which was reversed from `none` to `mask` on a
  // measurement (core `652b1ba`, `beta.327`).** `foldPickSheet` assigns
  // `name: divider.name` verbatim from the arm it just matched on
  // `type === "destination"`, so a pick sheet is a second projection of one
  // field. Measured at `beta.327`, before this line: a value in this `name`
  // survived `applyPii` UNCHANGED while `destination.delivery.address.full`
  // beside it masked.
  //
  // ⚠️ **The withdrawal recorded against core#81 — "a `Stage 4`-shaped section
  // label, not PII" — rested on the premise `652b1ba` then overturned**: that
  // an operator-typed destination label names a venue rather than a customer.
  // Measured over the `templates` repo's committed fixtures, 3 of 9 distinct
  // destination-divider names are customer data (templates#203).
  //
  // ⭐ **A copy must not be classified independently of its source.** Masking one
  // projection and passing the other manufactures exactly the cross-schema drift
  // `749aac6` refused for `subject`; here it would also mean the first
  // `templates_capture_fixture` on the packing-list family writes into git the
  // values templates#203 is purging out of it.
  //
  // ⚠️ Same accepted give-back as the arm: `fakeForMask` shape-detects 2-3
  // alphabetic tokens as a person, so a venue label masks to a person's name —
  // a LEGIBILITY defect on the packing list's section headings, not a leak
  // (api-cloudrun#837).
  name: z.string().meta({ pii: "mask" }).default(""),
  destination: DocDestination,
  // ⚠️ **A business datetime, so it takes a factory** — it was a bare
  // `z.string()` on a RENDERED field. The producer (`dueAtForLeg` in
  // `utils/pick-sheet-fold.ts`) byte-copies one of the pair's
  // `chicagoInstant()` dates, so this canonicalizes what is already canonical
  // and REFUSES anything that is not.
  //
  // 🔴 `chicagoStartOfDay()` would be actively wrong here. Every observed value
  // carries a real time of day (09:00 / 09:30 / 15:00), which is the only thing
  // a picker sequences a morning by; collapsing to midnight would tie every leg
  // falling on one calendar day and drop the sheet through to the `uid`
  // tiebreak.
  due_at: chicagoInstant().nullable(),
  quantity: z.int(),
  breakdown: BookingBreakdownSchema,
  bookings: z.array(PickSheetBookingSchema).default([]),
  items: z.array(PickSheetItemSchema).default([]),
});

// ── An order ────────────────────────────────────────────────────────

/** One order on a sheet, with only the legs the scope and gate admitted. */
export interface PickSheetOrder {
  uid: string;
  number: number;
  /** The order's status, carried through the fulfillment projection. */
  status: OrderStatusType;
  subject: string;
  /**
   * The customer, identified by `uid` and READ as its chain.
   *
   * 🔴 **A composed `name` used to sit here and has been REMOVED** (core#93).
   * `schemas/organization.ts` calls the chain "THE structural fact" — level,
   * root, parent and the composed display name are all read off it, so none of
   * them can drift from it. Storing the composed label instead kept the lossy
   * projection and threw away the structure: a renderer given only a name
   * cannot trim the chain against the document's own scope (as
   * `statement.eta` does), cannot group by ancestor, and cannot style segments.
   *
   * Write `composeOrgName(organization.organization_path)` for the label.
   *
   * ⚠️ **`uid` and `organization_path` are null TOGETHER.** A sheet legitimately
   * carries an unattributed order, and `null` there means *"no customer"*, not
   * *"a customer with no name"* — the same distinction the reporting surfaces
   * make. `.min(1)` when present, so an empty chain is unrepresentable.
   */
  organization: { uid: string | null; organization_path: OrgPathNodeType[] | null };
  destinations: PickSheetDestination[];
}

/** Zod schema for {@link PickSheetOrder}. */
export const PickSheetOrderSchema: z.ZodType<PickSheetOrder> = z.strictObject({
  uid: FirestoreId,
  number: z.int(),
  status: z.enum(ORDER_STATUSES),
  // 🔴 **`mask`, and the reason is the CORPUS rather than the schema — this one
  // is not findable by reading code.** `scope.name` above is denormalized by a
  // function you can grep (`resolveDestinationScope`); `subject` is a free-text
  // box with no semantic constraint, and operators use it to record **where a
  // shoot is**. The schema says `z.string()` and the field is called "subject",
  // so neither the pii dictionary's name heuristic nor a code audit can reach
  // it. Only reading the data can.
  //
  // Measured 2026-09-05 over 100 consecutive prod orders (#928–#1027). The
  // median is an equipment description — `6 Walkies`, `4' Tables`, `Tents`,
  // `Trash Pickups` — which is exactly what makes masking look unnecessary.
  // **8 of 100 carry a literal street address**, including origin/destination
  // shoot pairs:
  //
  //     2401 S Michigan > 141 W Jackson      9th St > Monroe St
  //     141 Jackson Mats                     172 Madison Cones, Signs
  //     Madison / Monroe    Cottage / 63rd   9th St
  //
  // …plus venues (`Hyatt Ohare`, `Cinespace Event`) and clients (`WNBA X LILLY`,
  // `CAA`). ⚠️ **A field is masked on its worst case, not its median.** The cost
  // is real and was weighed: a golden reviewer sees `Southfield` where the
  // fixture said `Tents`. The 8% that would otherwise be a filming address in a
  // permanent git commit decides it (owner's call, 2026-09-05).
  subject: z.string().default("").meta({ pii: "mask" }),
  organization: z.strictObject({
    uid: FirestoreId.nullable(),
    // PII rides in by COMPOSITION — `OrgPathNode.name` is already `pii: "mask"`.
    // ⭐ And it now masks at FULL DEPTH: each node carries its own `uid`, so a
    // 3-level chain draws three fakes where the composed name drew one.
    organization_path: z.array(OrgPathNode).min(1).max(3).nullable(),
  }),
  destinations: z.array(PickSheetDestinationSchema).default([]),
});

// ── The sheet ───────────────────────────────────────────────────────

/**
 * The aggregated pick sheet — one scope, one gate, N orders.
 *
 * Orders are in due order (each order's earliest leg, ties on uid) and each
 * order's legs are in due order within it, so the first thing on the page is the
 * first thing to do.
 */
export interface PickSheet {
  scope: PickSheetScope;
  gate: PickSheetGateType;
  /**
   * The direction this sheet was drawn for, or `null` for both.
   *
   * ⭐ **Stamped, not re-derived — the same contract as `scope` and `gate`.** A
   * sheet says what question it is an answer to, so a stored or forwarded one
   * still means what it meant. That is what makes a packing list a record: it
   * accompanies ONE movement, and re-rendering it weeks later must not silently
   * turn a delivery note into a collection note because custody moved
   * underneath it (templates#150).
   *
   * `pickSheetLegDirection` computes the default; a caller may override it. The
   * pick-sheet SCREEN passes `null` — a worker at a place wants both.
   */
  leg: PickSheetLegType | null;
  /**
   * The orders on THIS PAGE. `orders.length` is the page size; every count
   * below is the whole scope.
   */
  orders: PickSheetOrder[];
  /**
   * Distinct orders the scope and gate admit, **across every page**.
   *
   * ⚠️ **These four totals describe the SCOPE, not the page**, and there is
   * deliberately no page-sized twin of any of them — `orders.length` already
   * says that, and a pair of near-identical counters is how a reader ends up
   * quoting the wrong one. *"How much is out at this destination"* has to be
   * answerable from page 1 or the number is worse than absent; the fold runs
   * over the whole membership slice before it is clipped, so the totals cost
   * nothing.
   */
  order_count: number;
  /** Legs the scope and gate admit, across every page. */
  destination_count: number;
  /** Units across every admitted leg, across every page. */
  quantity: number;
  /**
   * Distinct organizations across every page, `null` counted once.
   *
   * A destination sheet spanning two customers is the case the order headers
   * exist for: a worker at a shared stage must not hand one production's gear to
   * another. {@link ./movement-session.ts} takes the same shape.
   *
   * ⚠️ **The composed name this used to carry was NOT a safety defect, and that
   * is worth stating because the shape invites the misreading.** Prod holds at
   * least twelve non-root organizations whose LEAF name is `Office` or
   * `Locations`, which reads like two customers rendering identically on a
   * warehouse floor. They did not: the stored value was the composed CHAIN, so
   * `Netflix Productions, LLC / Monster S4 / Office` and `Pursuit / Locations`
   * were already distinct. core#93 is about what a renderer can DO with the
   * chain, not about telling customers apart.
   */
  organizations: Array<{ uid: string | null; organization_path: OrgPathNodeType[] | null }>;
  /**
   * Orders in the membership slice with no readable fulfillment document.
   *
   * 🔴 **Surfaced, never dropped.** A pick sheet that is silently short is the
   * one failure this surface refuses. It means `bookings` and the projection
   * disagree, which is a finding
   * (`api-cloudrun/scripts/audit-fulfillment-projection.ts`), not a display
   * problem — so it is reported even when the page is otherwise complete.
   */
  missing_order_uids: string[];
  /**
   * Where the next page resumes from — pass it back as `start_after`. `null` is
   * the only end-of-results signal.
   *
   * ⚠️ **Pagination is by ORDER, never by row.** An order's legs and a leg's
   * lines are what a worker carries to one place; splitting them across pages
   * would hand somebody half a section and no way to know it.
   *
   * ⚠️ **Opaque, and it is the whole SORT KEY rather than the last uid.** The
   * sheet is ordered by `(due date, order uid)`, so a bare uid can only be
   * resumed from by finding it again — and the order it names may legitimately
   * have left the sheet by the next call, having been checked in. Carrying the
   * key means the resume is a comparison against a value the caller already
   * holds, which stays total when the corpus moves underneath it: no skips, no
   * repeats, terminates.
   */
  next_cursor: string | null;
  /** Set only when the page was clipped — what happened and what to do. */
  notice: string | null;
}

/** Zod schema for {@link PickSheet}. */
export const PickSheetSchema: z.ZodType<PickSheet> = z.strictObject({
  scope: PickSheetScopeSchema,
  gate: PickSheetGateEnum,
  leg: PickSheetLegEnum.nullable(),
  orders: z.array(PickSheetOrderSchema).default([]),
  order_count: z.int(),
  destination_count: z.int(),
  quantity: z.int(),
  organizations: z.array(z.strictObject({
    uid: FirestoreId.nullable(),
    organization_path: z.array(OrgPathNode).min(1).max(3).nullable(),
  })).default([]),
  missing_order_uids: z.array(FirestoreId).default([]),
  next_cursor: z.string().nullable(),
  notice: z.string().nullable(),
}).meta({ title: "PickSheet" });
