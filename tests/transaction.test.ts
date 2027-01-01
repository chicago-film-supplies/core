/**
 * Movement schema — the per-kind contract is the thing under test.
 *
 * The contract is what makes a missing axis a validation error rather than a
 * silent zero, so every assertion here comes in pairs: the axis missing when it
 * is required, and the axis present when it is forbidden. A one-sided test would
 * pass against a schema that simply accepted everything.
 */
import { assert, assertEquals } from "@std/assert";
import { buildSupplierSnapshot } from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { MOVEMENT_OVERRIDES } from "./helpers/movement.ts";
import {
  CreateStoreTransferInput,
  CreateTransactionInput,
  getDisplayTransactionTypes,
  getTransactionMultiplier,
  hasCosts,
  MOVEMENT_CONTRACTS,
  MOVEMENT_TYPES,
  placeKindsForCustodyKey,
  MOVEMENT_ANNOTATION_KEYS,
  MovementSchema,
  MovementTypeEnum,
  StoreTransferLineInput,
  type StoreTransferLineInputType,
  UpdateTransactionInput,
} from "../src/schemas/transaction.ts";
import { CUSTODY_STAGES, isReturnPostingType } from "../src/schemas/mod.ts";
import {
  MOVEMENT_KIND_CODES,
  MOVEMENT_KINDS,
  type MovementKindCode,
  movementKindLadder,
  movementMoneyFacts,
} from "../src/schemas/movement-kinds.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const SESSION = "0199a1f2-3b4c-7d8e-9f01-234567890abc";
/** A reversal is a NEW session against the SAME subject — that is the whole id difference. */
const REVERSAL_SESSION = "0199a1f2-3b4c-7d8e-9f01-234567890abd";
const PRODUCT = "testprod100000000000";
const BOOKING = "testordr100000000000:testitem10000000000x:9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48";
const LOC_A = "testloc1000000000000";
const LOC_B = "testloc2000000000000";
const OOS = "testoos10000000000000".slice(0, 20);

const at = (uid: string) => ({ collection: "locations" as const, uid });
const atBooking = { collection: "bookings" as const, uid: BOOKING };
const atOos = { collection: "out-of-service" as const, uid: OOS };

const SUPPLIER = "testsupp100000000000";
// The builder below states the row itself, only for a movement that has a booking.
const { path_source_item: _row, ...base } = getTestDoc(MovementSchema, MOVEMENT_OVERRIDES, { now: mockTimestamp });

/** The purchase an inbound-ladder fixture belongs to (api-cloudrun#1210). */
const PURCHASE = "testpurch10000000000";
const atPurchase = { collection: "purchases" as const, uid: PURCHASE };
/** The leg the fixture's booking is on: the outbound BOOKING's third segment. */
const LEG = BOOKING.split(":")[2];
/** An inbound booking: `{purchase}:{product}:{leg}`, the grammar the row is checked against. */
const INBOUND_BOOKING = `${PURCHASE}:${PRODUCT}:${LEG}`;
/** The row of the purchase that booking's units sit on: `[leg, product]` (rulings 65, 65a). */
const SOURCE_ROW = [LEG, PRODUCT];
/** The row an OUTBOUND booking spans: `BOOKING`'s leg and its item segment. */
const OUTBOUND_ROW = [LEG, BOOKING.split(":")[1]];

/** The contract of a code's type. */
const contractOf = (code: MovementKindCode) => MOVEMENT_CONTRACTS[MOVEMENT_KINDS[code].type];

/** The ladder a code's booking is on, or `null` where its type forbids a booking. */
const codeLadder = (code: MovementKindCode) =>
  MOVEMENT_CONTRACTS[MOVEMENT_KINDS[code].type].booking === "forbidden" ? null : movementKindLadder(code);

/** The parts of a built movement the tests read back; every other key is whatever `over` stated. */
interface MovementDoc extends Record<string, unknown> {
  uid: string;
  uid_booking: string | null;
  sources: { collection: string; uid: string }[];
  lines: { quantity: number; location: { from: unknown; to: unknown }; units?: number[] }[];
  custody: { from: unknown; to: unknown } | null;
  service: { from: unknown; to: unknown } | null;
}

/**
 * A well-formed movement of kind `code`, built consistent with the row rule: a
 * movement with a booking names the row it acts for (`path_source_item`,
 * ruling 65a, both ladders), and one on the INBOUND ladder also names an
 * inbound booking and its purchase in `sources[]` — unless `over` states that
 * key, so a test of one rule can break exactly that rule and nothing else.
 *
 * Since W2 the fixture is keyed by KIND CODE (ruling 222), as a writer is: the
 * type, the stored `ladder` and the four money facts are all derived from it,
 * so every code is a case of its own.
 */
function movement(code: MovementKindCode, over: Record<string, unknown> = {}): MovementDoc {
  const doc = movementBase(code, over);
  const ladder = codeLadder(code);
  if (ladder === null) return doc;
  if (ladder === "outbound") {
    return doc.uid_booking === null || "path_source_item" in over ? doc : { ...doc, path_source_item: OUTBOUND_ROW };
  }
  const sources = doc.sources;
  return {
    ...doc,
    ...("uid_booking" in over ? {} : { uid_booking: INBOUND_BOOKING }),
    ...("sources" in over || sources.some((src) => src.collection === "purchases")
      ? {}
      : { sources: [...sources, atPurchase] }),
    ...("path_source_item" in over ? {} : { path_source_item: SOURCE_ROW }),
  };
}

function movementBase(code: MovementKindCode, over: Record<string, unknown> = {}): MovementDoc {
  const type = MOVEMENT_KINDS[code].type;
  const contract = MOVEMENT_CONTRACTS[type];
  const booking = contract.booking === "forbidden" ? null : BOOKING;
  const custodyNeeded = contract.custody === "required" ||
    (contract.custody === "with_booking" && booking !== null);

  // Pick a custody pair whose implied places match the contract's line places.
  // TOTAL over `MOVEMENT_TYPES`, deliberately — it was `Partial` with a `?? null`
  // fallback, so adding a custody-bearing type left the fixture silently
  // custody-less and the failure arrived as an assertion about the SCHEMA
  // ("unprep requires a custody transition") rather than about the missing
  // fixture. A total record makes the next one a compile error at this
  // declaration. The `forbidden` types carry an explicit null for the same
  // reason: so "no custody" is stated rather than defaulted.
  const custodyFor: Record<MovementKindCode, { from: string | null; to: string | null } | null> = {
    prep: { from: "committed", to: "staged" },
    check_out: { from: "staged", to: "held" },
    check_in: { from: "held", to: "ended" },
    mark_damaged: { from: "held", to: "damaged" },
    mark_lost: { from: "held", to: "lost" },
    // Each the mirror of its forward twin above.
    unprep: { from: "staged", to: "committed" },
    check_out_undo: { from: "held", to: "staged" },
    check_in_undo: { from: "ended", to: "held" },
    mark_lost_undo: { from: "lost", to: "held" },
    mark_damaged_undo: { from: "damaged", to: "held" },
    mark_cleaning: { from: "held", to: "cleaning" },
    mark_cleaning_undo: { from: "cleaning", to: "held" },
    mark_maintenance: { from: "held", to: "maintenance" },
    mark_maintenance_undo: { from: "maintenance", to: "held" },
    // One-sided: each half of the pair is a transition on ONE booking.
    rebook_out: { from: "held", to: null },
    rebook_in: { from: null, to: "held" },
    row_move_out: { from: "held", to: null },
    row_move_in: { from: null, to: "held" },
    sale: { from: "staged", to: "held" },
    sale_return: { from: "held", to: "ended" },
    // A sale's typed reversals and its custody-only losses (decision 5).
    sale_undo: { from: "held", to: "staged" },
    sale_return_undo: { from: "ended", to: "held" },
    sale_lost: { from: "held", to: "lost" },
    sale_lost_undo: { from: "lost", to: "held" },
    sale_damaged: { from: "held", to: "damaged" },
    sale_damaged_undo: { from: "damaged", to: "held" },
    opening_balance: null,
    // The inbound ladder (7a, C3): a receipt, a send-back and a settle each
    // step the line's inbound booking.
    purchase: { from: "committed", to: "staged" },
    find: null,
    make: null,
    adjustment_increase: null,
    adjustment_decrease: null,
    trade_in: null,
    write_off: null,
    reclass_out: null,
    reclass_in: null,
    subrent_in: { from: "committed", to: "staged" },
    subrent_out: { from: "held", to: "ended" },
    // Rulings 212, 226: a settle ends an OPEN stage.
    return_to_supplier: { from: "lost", to: "lost_unrecovered" },
    purchase_undo: { from: "staged", to: "committed" },
    subrent_in_undo: { from: "staged", to: "committed" },
    subrent_out_undo: { from: "ended", to: "held" },
    return_to_supplier_undo: { from: "lost_unrecovered", to: "lost" },
    put_away: { from: "staged", to: "held" },
    put_away_undo: { from: "held", to: "staged" },
    subrent_rebook_out: { from: "held", to: null },
    subrent_rebook_in: { from: null, to: "held" },
    receipt_row_move_out: { from: "held", to: null },
    receipt_row_move_in: { from: null, to: "held" },
    receive_flag: { from: "staged", to: "damaged" },
    // The inbound restage (staging-per-row D8): custody forbidden, as on `transfer`.
    receipt_transfer: null,
    transfer: null,
    return_to_service: null,
    // `with_booking`: the fixture attaches a booking, so it names the one
    // custody change a flag can carry — a damaged return found on the shelf.
    flag: { from: "ended", to: "damaged" },
    send_away: null,
    count_open: null,
    count_close: null,
    enroll: null,
    unenroll: null,
    // W2 (rulings 212, 226, 309): custody only.
    mark_unrecovered: { from: "lost", to: "lost_unrecovered" },
    mark_unrecovered_undo: { from: "lost_unrecovered", to: "lost" },
    subrent_lost: { from: "held", to: "lost" },
    subrent_lost_undo: { from: "lost", to: "held" },
    subrent_damaged: { from: "held", to: "damaged" },
    subrent_damaged_undo: { from: "damaged", to: "held" },
    subrent_cleaning: { from: "held", to: "cleaning" },
    subrent_cleaning_undo: { from: "cleaning", to: "held" },
    subrent_maintenance: { from: "held", to: "maintenance" },
    subrent_maintenance_undo: { from: "maintenance", to: "held" },
    subrent_reclassify: { from: "damaged", to: "cleaning" },
    // C18: the booking's half of a record's return to service.
    back_in_service: { from: "lost", to: "ended" },
    back_in_service_undo: { from: "ended", to: "lost" },
    receipt_back_in_service: { from: "cleaning", to: "held" },
    receipt_back_in_service_undo: { from: "held", to: "cleaning" },
    // C19: a Buy returned to its vendor, and its postings.
    purchase_return: { from: "held", to: "ended" },
    purchase_return_undo: { from: "ended", to: "held" },
    return_write_down: null,
    return_write_down_undo: null,
    return_cost_difference: null,
    return_cost_difference_undo: null,
    return_leftover: null,
    return_leftover_undo: null,
  };

  // TOTAL for the same reason as `custodyFor`. `null` on every type whose
  // contract makes the axis optional or forbidden, so "no service change" is
  // stated rather than defaulted.
  const serviceFor: Record<MovementKindCode, { from: string | null; to: string | null } | null> = {
    prep: null,
    check_out: null,
    check_in: null,
    mark_damaged: null,
    mark_lost: null,
    unprep: null,
    check_out_undo: null,
    check_in_undo: null,
    mark_lost_undo: null,
    mark_damaged_undo: null,
    mark_cleaning: null,
    mark_cleaning_undo: null,
    mark_maintenance: null,
    mark_maintenance_undo: null,
    rebook_out: null,
    rebook_in: null,
    row_move_out: null,
    row_move_in: null,
    sale: null,
    sale_return: null,
    sale_undo: null,
    sale_return_undo: null,
    sale_lost: null,
    sale_lost_undo: null,
    sale_damaged: null,
    sale_damaged_undo: null,
    opening_balance: null,
    purchase: null,
    find: null,
    make: null,
    adjustment_increase: null,
    adjustment_decrease: null,
    trade_in: null,
    write_off: null,
    reclass_out: null,
    reclass_in: null,
    subrent_in: null,
    subrent_out: null,
    // The fixture's line leaves the record place: a lost unit, settled.
    return_to_supplier: { from: "lost", to: null },
    purchase_undo: null,
    subrent_in_undo: null,
    subrent_out_undo: null,
    // The mirror: the unit comes back from outside to the record place.
    return_to_supplier_undo: { from: null, to: "lost" },
    put_away: null,
    put_away_undo: null,
    subrent_rebook_out: null,
    subrent_rebook_in: null,
    receipt_row_move_out: null,
    receipt_row_move_in: null,
    receive_flag: { from: null, to: "damaged" },
    receipt_transfer: null,
    transfer: null,
    return_to_service: null,
    flag: { from: null, to: "damaged" },
    send_away: { from: null, to: "lost" },
    // The fixture's line lands at a booking, the in-service axis.
    count_open: null,
    count_close: null,
    // The fixture's line stands on a shelf, in service.
    enroll: null,
    unenroll: null,
    mark_unrecovered: null,
    mark_unrecovered_undo: null,
    subrent_lost: null,
    subrent_lost_undo: null,
    subrent_damaged: null,
    subrent_damaged_undo: null,
    subrent_cleaning: null,
    subrent_cleaning_undo: null,
    subrent_maintenance: null,
    subrent_maintenance_undo: null,
    subrent_reclassify: null,
    back_in_service: null,
    back_in_service_undo: null,
    receipt_back_in_service: null,
    receipt_back_in_service_undo: null,
    purchase_return: null,
    purchase_return_undo: null,
    return_write_down: null,
    return_write_down_undo: null,
    return_cost_difference: null,
    return_cost_difference_undo: null,
    return_leftover: null,
    return_leftover_undo: null,
  };

  // A roster boundary numbers units where they stand, so it names them.
  const rosterBoundary = type === "enroll" || type === "unenroll";
  // A rented movement names its supplier and exactly one purchase.
  const subrent = MOVEMENT_KINDS[code].ownership === "rented" || type === "purchase_return" || type === "purchase_return_undo";

  // A settle and its undo run between the record and outside; every other
  // code takes the first place kind its type's contract allows.
  const placeKinds = code === "return_to_supplier"
    ? { from: ["out-of-service"], to: ["outside"] }
    : code === "return_to_supplier_undo"
    ? { from: ["outside"], to: ["out-of-service"] }
    : contract.places;
  let lines: MovementDoc["lines"] = [];
  if (placeKinds) {
    const place = (kinds: readonly string[]) =>
      kinds[0] === "locations"
        ? at(LOC_A)
        : kinds[0] === "bookings"
        ? atBooking
        : kinds[0] === "out-of-service"
        ? atOos
        : null;
    lines = [{
      quantity: 2,
      location: { from: place(placeKinds.from), to: place(placeKinds.to) },
      ...(rosterBoundary ? { units: [1001, 1002] } : {}),
    }];
  }

  // A booking's half of a return to service is one record's, with no service axis of its own.
  const recordStep = type === "back_in_service" || type === "back_in_service_undo";
  const sources = [
    ...(recordStep || ("service" in over ? over.service : serviceFor[code]) ? [{ collection: "out-of-service" as const, uid: OOS }] : []),
    ...(subrent || isReturnPostingType(type) ? [{ collection: "purchases" as const, uid: "testpurch10000000000" }] : []),
  ];
  return {
    ...base,
    uid: `${SESSION}|${code}|${booking ?? PRODUCT}`,
    number: 1,
    uid_product: PRODUCT,
    uid_booking: booking,
    type,
    ladder: booking === null ? null : movementKindLadder(code),
    ...movementMoneyFacts(code, "sale", sources),
    quantity: 2,
    custody: custodyNeeded ? custodyFor[code] : null,
    service: serviceFor[code],
    cost: contract.cost === "required" ? { amount_cents: -40000, unit_cost: 200, unit_costs_cents: [200, 200] } : null,
    // ⚠️ A `purchase` MUST carry a supplier, and a stored purchase with an
    // explicit `null` one is what the schema refuses; the base states none.
    supplier: type === "purchase" || subrent ? buildSupplierSnapshot({ uid: SUPPLIER, name: "Test Supplier" }) : null,
    lines,
    date: "2026-03-01T00:00:00Z",
    date_fs: mockTimestamp,
    reference: "test",
    uuid_session: SESSION,
    reverses: null,
    units: rosterBoundary
      ? [1001, 1002].map((n) => ({ uid_unit: `unit-${n}`, number: n, serial_number: null }))
      : [],
    query_by_unit_number: rosterBoundary ? [1001, 1002] : [],
    created_by: { uid: "botManager0000000000" },
    updated_by: { uid: "botManager0000000000" },
    created_at: mockTimestamp,
    updated_at: mockTimestamp,
    // A change of service state belongs to a record, named in `sources[]`;
    // a rented movement names its purchase. A settle names both.
    sources,
    ...over,
    // Derived from the FINAL booking, so an override of `uid_booking` alone
    // tests the rule it names rather than the ladder pin.
    ...("ladder" in over
      ? {}
      : { ladder: ("uid_booking" in over ? over.uid_booking : booking) == null ? null : movementKindLadder(code) }),
  };
}

// ── the contract holds for every type ───────────────────────────────

Deno.test("every movement type has a contract entry", () => {
  const missing = MOVEMENT_TYPES.filter((t) => !(t in MOVEMENT_CONTRACTS));
  assertEquals(missing, [], `no MOVEMENT_CONTRACTS entry: ${missing.join(", ")}`);
});

Deno.test("MovementSchema accepts a well-formed event of every type", () => {
  for (const type of MOVEMENT_KIND_CODES) {
    const result = MovementSchema.safeParse(movement(type));
    assertEquals(
      result.success,
      true,
      `${type} should parse: ${result.success ? "" : JSON.stringify(result.error.issues)}`,
    );
  }
});

// ── an inbound movement names its purchase and its row (rulings 65, 65a) ──

const INBOUND_TYPES = MOVEMENT_KIND_CODES.filter((t) => codeLadder(t) === "inbound");

Deno.test("an inbound-ladder movement names exactly ONE purchase: the one its booking belongs to", () => {
  for (const type of INBOUND_TYPES) {
    assertEquals(MovementSchema.safeParse(movement(type)).success, true, type);
    const own = movement(type).sources.filter((src) => src.collection !== "purchases");
    assertEquals(issuePaths(movement(type, { sources: own })), ["sources"], `${type}: none`);
    assertEquals(
      issuePaths(movement(type, { sources: [...own, atPurchase, { collection: "purchases", uid: "testpurch20000000000" }] })),
      ["sources"],
      `${type}: two`,
    );
    assertEquals(
      issuePaths(movement(type, { sources: [...own, { collection: "purchases", uid: "testpurch20000000000" }] })),
      ["sources"],
      `${type}: not its booking's purchase`,
    );
  }
});

Deno.test("an inbound-ladder movement names the row it acts for, checked against its booking id", () => {
  for (const type of INBOUND_TYPES) {
    assertEquals(contractOf(type).source_item, "with_booking", type);
    assertEquals(issuePaths(movement(type, { path_source_item: undefined })), ["path_source_item"], `${type}: absent`);
    // Another leg, and another product: each is a row the booking does not span.
    assertEquals(
      issuePaths(movement(type, { path_source_item: ["9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f49", PRODUCT] })),
      ["path_source_item"],
      `${type}: wrong leg`,
    );
    assertEquals(
      issuePaths(movement(type, { path_source_item: [LEG, "testprod200000000000"] })),
      ["path_source_item"],
      `${type}: wrong product`,
    );
    // A row under a group on that leg is still on the booking.
    assertEquals(
      MovementSchema.safeParse(movement(type, { path_source_item: [LEG, "0199a1f2-3b4c-7d8e-9f01-2345678900ab", PRODUCT] }))
        .success,
      true,
      `${type}: grouped row`,
    );
  }
});

Deno.test("an outbound movement names no purchase", () => {
  // Swept over every type rather than one example, so a new type defaults to
  // being checked. Each fixture is otherwise valid, so the ONE issue is the rule.
  for (const type of MOVEMENT_KIND_CODES) {
    if (codeLadder(type) === "inbound") continue;
    const base = movement(type);
    assertEquals(issuePaths({ ...base, sources: [...base.sources, atPurchase] }), ["sources"], type);
  }
});

Deno.test("an outbound booked movement names the row it acts for, checked against its booking id (ruling 65a)", () => {
  const OUTBOUND_BOOKED = MOVEMENT_KIND_CODES.filter((t) => codeLadder(t) === "outbound");
  // Not vacuous: the ladder holds the custody ladder, the rebook and row-move pairs and the restage.
  assert(OUTBOUND_BOOKED.length > 20, `${OUTBOUND_BOOKED.length} outbound types`);
  for (const type of OUTBOUND_BOOKED) {
    assertEquals(contractOf(type).source_item, "with_booking", type);
    assertEquals(MovementSchema.safeParse(movement(type)).success, true, `${type}: with its row`);
    // N+1's refusal: a booked outbound movement with no row.
    assertEquals(issuePaths(movement(type, { path_source_item: undefined })), ["path_source_item"], `${type}: absent`);
    assertEquals(
      issuePaths(movement(type, { path_source_item: ["9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f49", OUTBOUND_ROW[1]] })),
      ["path_source_item"],
      `${type}: wrong leg`,
    );
    assertEquals(
      issuePaths(movement(type, { path_source_item: [LEG, "testprod200000000000"] })),
      ["path_source_item"],
      `${type}: wrong product`,
    );
    // A kit component under a group on that leg is still on the booking, and so
    // is a component row of a TOP-LEVEL booking: the refine checks leg and
    // product, never the ancestry hash (the deleted-legacy-booking backfill arm).
    const kitComponent = [LEG, "0199a1f2-3b4c-7d8e-9f01-2345678900ab", "testkit1000000000000", OUTBOUND_ROW[1]];
    assertEquals(MovementSchema.safeParse(movement(type, { path_source_item: kitComponent })).success, true, `${type}: kit row`);
  }
});

Deno.test("a movement with no booking names no row, on either ladder (ruling 65a: the row travels with uid_booking)", () => {
  // The optional-booking types (a counter sale, a store transfer) take a
  // booking or not; with none, a row is refused.
  const optional = MOVEMENT_KIND_CODES.filter((t) => contractOf(t).booking === "optional");
  assert(optional.includes("sale") && optional.includes("transfer"), optional.join(","));
  // An INBOUND code of an optional-booking type (`receipt_transfer`,
  // `receive_flag`) always names its booking: the W1 inbound types required
  // one, and the merge into `transfer` / `flag` must not loosen that.
  const inbound = optional.filter((t) => movementKindLadder(t) === "inbound");
  assertEquals(inbound.sort(), ["receipt_transfer", "receive_flag"]);
  for (const type of inbound) {
    assert(issuePaths(movement(type, { uid_booking: null, custody: null })).includes("uid_booking"), type);
  }
  for (const type of optional.filter((t) => movementKindLadder(t) === "outbound")) {
    const bookingless = movement(type, { uid_booking: null, custody: null });
    assertEquals(MovementSchema.safeParse(bookingless).success, true, `${type}: bookingless, no row`);
    assertEquals(issuePaths({ ...bookingless, path_source_item: OUTBOUND_ROW }), ["path_source_item"], `${type}: bookingless with a row`);
  }
  for (const type of MOVEMENT_KIND_CODES) {
    if (contractOf(type).booking !== "forbidden") continue;
    assertEquals(contractOf(type).source_item, "forbidden", type);
    assertEquals(issuePaths({ ...movement(type), path_source_item: OUTBOUND_ROW }), ["path_source_item"], type);
  }
});

Deno.test("MOVEMENT_ANNOTATION_KEYS is exactly the keys tagged as annotations", () => {
  // Pinned so a new tag, or a lost one, is a reviewed change: every other key
  // is an append-only fact. `path_source_item` left the set when ruling 65a was
  // amended (2026-11-28, D7): a row move posts a pair, never a pointer patch.
  assertEquals([...MOVEMENT_ANNOTATION_KEYS].sort(), ["reference", "xero_id"]);
});

Deno.test("a stored purchase with an explicit null supplier is REFUSED", () => {
  const result = MovementSchema.safeParse({ ...movement("purchase"), supplier: null });
  assertEquals(result.success, false);
  assertEquals(
    result.success ? [] : result.error.issues.map((i) => i.path.join(".")),
    ["supplier"],
  );
});

Deno.test("...but a stored purchase with NO supplier KEY is accepted — the historical corpus", () => {
  // 🔴 The load-bearing arm. Measured 2026-08-31: of 76 prod / 111 dev
  // `purchase` movements, exactly ONE in each carries a `supplier` key at all.
  // A rule written as `== null` or `"supplier" in doc` reads all 75 remaining
  // prod documents as violations — and it is REACHABLE, not theoretical:
  // `reverseTransaction` copies the original's supplier onto a new movement of
  // the same type, so reversing any historical purchase would throw, and
  // reversal is the journal's only correction path.
  //
  // Both wrong predicates were written before this arm existed, and this is
  // what caught them.
  const { supplier: _absent, ...noKey } = movement("purchase");
  assertEquals(MovementSchema.safeParse(noKey).success, true);
});

Deno.test("...and a non-purchase with a null supplier is accepted — the fail-closed companion", () => {
  // Without this, the rule passes just as well written as "supplier must never
  // be null", which would refuse every `find`, `write_off` and custody step —
  // all of which `movementScaffold` stamps `supplier: null` on by design.
  for (const type of ["find", "write_off", "check_out", "transfer"] as const) {
    assertEquals(
      MovementSchema.safeParse({ ...movement(type), supplier: null }).success,
      true,
      `${type} carries no payable, so a null supplier is its normal state`,
    );
  }
});

Deno.test("the reversal of every type is writable — its contract is mirrored", () => {
  // A reversal keeps the original's type and negates its lines, so a reversed
  // `sale` runs outside→locations against a table that says locations→outside.
  // Without the mirror, EVERY reversal of a one-directional type is unwritable
  // and the journal has no correction path at all.
  for (const type of MOVEMENT_KIND_CODES) {
    const forward = movement(type);
    const reversal = movement(type, {
      uid: `${REVERSAL_SESSION}|${type}|${forward.uid_booking ?? PRODUCT}`,
      uuid_session: REVERSAL_SESSION,
      reverses: forward.uid,
      lines: forward.lines
        .map((l) => ({
          quantity: l.quantity,
          location: { from: l.location.to, to: l.location.from },
          ...(l.units ? { units: l.units } : {}),
        })),
      custody: forward.custody
        ? { from: forward.custody.to, to: forward.custody.from }
        : null,
      // Swapped end for end, exactly as custody is: the reversal's lines leave
      // where the original's landed, so each side's reason travels with them.
      service: forward.service ? { from: forward.service.to, to: forward.service.from } : null,
    });
    const result = MovementSchema.safeParse(reversal);
    assertEquals(
      result.success,
      true,
      `reversing ${type} should parse: ${result.success ? "" : JSON.stringify(result.error.issues)}`,
    );
  }
});

Deno.test("a reversal still may not name the WRONG KIND of place", () => {
  // Mirroring is not an exemption. A reversed purchase moves locations→outside;
  // a line claiming it moves out of a BOOKING is still a contract violation.
  const forward = movement("purchase");
  const bogus = movement("purchase", {
    uid: `${REVERSAL_SESSION}|purchase|${PRODUCT}`,
    uuid_session: REVERSAL_SESSION,
    reverses: forward.uid,
    lines: [{ quantity: 2, location: { from: atBooking, to: null } }],
  });
  assertEquals(MovementSchema.safeParse(bogus).success, false);
});

Deno.test("a mark undo's contract is its forward twin's, swapped end for end (api-cloudrun#1094)", () => {
  // Mirrored EXACTLY, including `mark_lost`'s widened origin: a loss may come
  // off the booking OR a shelf (api-cloudrun#1118), so its undo must be able to
  // put the unit back at either. A narrower undo would cost a second publish.
  for (const [undo, forward] of [["mark_lost_undo", "mark_lost"], ["mark_damaged_undo", "mark_damaged"]] as const) {
    const f = MOVEMENT_CONTRACTS[forward];
    const u = MOVEMENT_CONTRACTS[undo];
    assertEquals(u.places, { from: f.places!.to, to: f.places!.from }, `${undo} places`);
    assertEquals(
      { custody: u.custody, cost: u.cost, booking: u.booking },
      { custody: f.custody, cost: f.cost, booking: f.booking },
      `${undo} axes`,
    );
  }
});

Deno.test("mark_lost_undo may return a shelf-sourced loss to its shelf (`lost → returned`)", () => {
  const doc = movement("mark_lost_undo", {
    custody: { from: "lost", to: "ended" },
    lines: [{ quantity: 2, location: { from: atOos, to: at(LOC_A) } }],
  });
  const result = MovementSchema.safeParse(doc);
  assertEquals(result.success, true, result.success ? "" : JSON.stringify(result.error.issues));
});

Deno.test("a mark undo may not name the wrong kind of place", () => {
  // `damaged` is a STATE on a shelf, so its undo draws from `locations` — a line
  // drawing it from the record is the `lost` shape, and is refused.
  const bogusDamaged = movement("mark_damaged_undo", {
    lines: [{ quantity: 2, location: { from: atOos, to: atBooking } }],
  });
  assertEquals(MovementSchema.safeParse(bogusDamaged).success, false);
  // And a lost unit found again never left ownership, so it cannot re-enter it.
  const bogusLost = movement("mark_lost_undo", {
    custody: { from: "lost", to: null },
    lines: [{ quantity: 2, location: { from: null, to: at(LOC_A) } }],
  });
  assertEquals(MovementSchema.safeParse(bogusLost).success, false);
});

Deno.test("MovementSchema rejects an unknown type", () => {
  assertEquals(MovementSchema.safeParse(movement("purchase", { type: "teleport" })).success, false);
});

Deno.test("MovementSchema rejects additional properties", () => {
  assertEquals(MovementSchema.safeParse(movement("purchase", { bogus: true })).success, false);
});

// ── custody axis: missing AND stray both fail ───────────────────────

Deno.test("a type that requires custody rejects its absence", () => {
  for (const type of MOVEMENT_KIND_CODES) {
    if (contractOf(type).custody !== "required") continue;
    assertEquals(
      MovementSchema.safeParse(movement(type, { custody: null })).success,
      false,
      `${type} without custody should fail`,
    );
  }
});

Deno.test("a type that forbids custody rejects its presence", () => {
  for (const type of MOVEMENT_KIND_CODES) {
    if (contractOf(type).custody !== "forbidden") continue;
    const stray = { custody: { from: "staged", to: "held" } };
    assertEquals(
      MovementSchema.safeParse(movement(type, stray)).success,
      false,
      `${type} with custody should fail`,
    );
  }
});

Deno.test("write_off carries no custody — the booking keeps `damaged` forever", () => {
  // Removing the key would break sum(breakdown) === quantity. A write-off
  // removes ownership, not history.
  assertEquals(MOVEMENT_CONTRACTS.write_off.custody, "forbidden");
  assertEquals(MovementSchema.safeParse(movement("write_off")).success, true);
  assertEquals(
    MovementSchema.safeParse(movement("write_off", { custody: { from: "damaged", to: null } }))
      .success,
    false,
  );
});

Deno.test("a sale requires custody when booking-scoped and forbids it when not", () => {
  const scoped = movement("sale");
  assertEquals(MovementSchema.safeParse(scoped).success, true);
  assertEquals(MovementSchema.safeParse({ ...scoped, custody: null }).success, false);

  // Off-the-shelf: no booking, so no custody — the 247 stored order-sourced rows
  // and the manual transaction form both need this to be legal.
  const offShelf = {
    ...movement("sale", { path_source_item: undefined }),
    uid: `${SESSION}|sale|${PRODUCT}`,
    uid_booking: null,
    ladder: null,
    custody: null,
    lines: [{ quantity: 2, location: { from: at(LOC_A), to: null } }],
  };
  assertEquals(MovementSchema.safeParse(offShelf).success, true);
  assertEquals(
    MovementSchema.safeParse({ ...offShelf, custody: { from: "staged", to: "held" } }).success,
    false,
    "custody without a booking has no subject",
  );
});

Deno.test("a custody transition must name at least one side", () => {
  assertEquals(
    MovementSchema.safeParse(movement("check_out", { custody: { from: null, to: null } })).success,
    false,
  );
});

Deno.test("a one-sided custody transition is legal (order-edit case)", () => {
  // An order edit changes the booking's own quantity, moving units out of the
  // breakdown with no matching opposite key.
  const doc = movement("check_out", {
    custody: { from: "staged", to: null },
    lines: [{ quantity: 2, location: { from: at(LOC_A), to: atBooking } }],
  });
  assertEquals(MovementSchema.safeParse(doc).success, true);
});

// ── cost axis ───────────────────────────────────────────────────────

Deno.test("a type that requires cost rejects its absence", () => {
  for (const type of MOVEMENT_KIND_CODES) {
    if (!hasCosts(MOVEMENT_KINDS[type].type)) continue;
    assertEquals(
      MovementSchema.safeParse(movement(type, { cost: null })).success,
      false,
      `${type} without cost should fail`,
    );
  }
});

Deno.test("a type that forbids cost rejects its presence", () => {
  for (const type of MOVEMENT_KIND_CODES) {
    if (hasCosts(MOVEMENT_KINDS[type].type)) continue;
    const stray = { cost: { amount_cents: -40000, unit_cost: 200, unit_costs_cents: [200, 200] } };
    assertEquals(
      MovementSchema.safeParse(movement(type, stray)).success,
      false,
      `${type} with cost should fail`,
    );
  }
});

Deno.test("a transfer has no cost object to mis-gate (#286)", () => {
  // #286 was a costed transfer corrupting the basis. Under the contract the
  // corruption is not a bug to gate — it is unwritable.
  assertEquals(MOVEMENT_CONTRACTS.transfer.cost, "forbidden");
  assertEquals(hasCosts("transfer"), false);
  assertEquals(getTransactionMultiplier("transfer"), 0);
});

Deno.test("a no-refund sale_return is cost 0, not cost absent — the zero is the decision", () => {
  const doc = movement("sale_return", { cost: { amount_cents: 0, unit_cost: 0, unit_costs_cents: [] } });
  assertEquals(MovementSchema.safeParse(doc).success, true);
  assertEquals(MovementSchema.safeParse(movement("sale_return", { cost: null })).success, false);
});

// ── lines ───────────────────────────────────────────────────────────

Deno.test("prep moves units shelf → staging location; a lineless prep still parses (api-cloudrun#1302)", () => {
  assertEquals(MOVEMENT_CONTRACTS.stage.places, { from: ["locations"], to: ["locations"] });
  const lined = movement("prep", {
    lines: [{ quantity: 2, location: { from: at(LOC_A), to: at(LOC_B) } }],
  });
  assertEquals(MovementSchema.safeParse(lined).success, true);
  // Lineless stays legal in the schema: an uncounted product, and the
  // writer's four exemptions on a counted one, which only the writer knows.
  assertEquals(MovementSchema.safeParse(movement("prep", { lines: [] })).success, true);
  // A prep never lands at a booking — that is a check-out.
  const toBooking = movement("prep", {
    lines: [{ quantity: 2, location: { from: at(LOC_A), to: atBooking } }],
  });
  assertEquals(MovementSchema.safeParse(toBooking).success, false);
  // The unprep (an `unstage`) is its mirror, staging → shelf.
  assertEquals(MOVEMENT_CONTRACTS.unstage.places, { from: ["locations"], to: ["locations"] });
});

Deno.test("transfer may name a booking (a restage) and still carries no custody (api-cloudrun#1302)", () => {
  assertEquals(MOVEMENT_CONTRACTS.transfer.booking, "optional");
  assertEquals(MovementSchema.safeParse(movement("transfer")).success, true, "the booking-scoped restage");
  assertEquals(MovementSchema.safeParse(movement("transfer", { uid_booking: null })).success, true, "a plain transfer");
  const withCustody = movement("transfer", { custody: { from: "staged", to: "staged" } });
  assertEquals(MovementSchema.safeParse(withCustody).success, false, "custody stays forbidden");
});

Deno.test("a type that only means anything as a count rejects an empty lines array", () => {
  let refused = 0;
  for (const type of MOVEMENT_KIND_CODES) {
    const contract = contractOf(type);
    if (contract.places === null || contract.uncounted === "lineless") continue;
    refused++;
    assertEquals(
      MovementSchema.safeParse(movement(type, { lines: [] })).success,
      false,
      `${type} with no lines should fail`,
    );
  }
  // Fail-closed: a loop that skipped every type would pass vacuously.
  assert(refused >= 10, `only ${refused} refused types were checked`);
});

Deno.test("an uncounted product's step is lineless: the ladder and two record resolutions accept `lines: []`", () => {
  const lineless = MOVEMENT_KIND_CODES.filter((t) =>
    contractOf(t).places !== null && contractOf(t).uncounted === "lineless"
  );
  assertEquals([...lineless].sort(), [
    "check_in",
    "check_in_undo",
    "check_out",
    "check_out_undo",
    // A product owning nothing off-shelf still writes its count boundary.
    "count_open",
    // A product born serialized enrolls 0; an empty roster unenrolls 0.
    "enroll",
    "flag",
    "mark_cleaning",
    "mark_cleaning_undo",
    "mark_damaged",
    "mark_damaged_undo",
    "mark_lost",
    "mark_lost_undo",
    "mark_maintenance",
    "mark_maintenance_undo",
    // A physical move since api-cloudrun#1302, and lineless for an uncounted product.
    "prep",
    // The inbound ladder (7a): a put-away of an uncounted product, or of units a
    // historic receipt already shelved; a received-damaged flag on an uncounted one.
    "put_away",
    "put_away_undo",
    "receive_flag",
    "return_to_service",
    "sale",
    "sale_return",
    "sale_return_undo",
    "sale_undo",
    "unenroll",
    "unprep",
    "write_off",
  ]);
  for (const type of lineless) {
    const doc = movement(type, {
      lines: [],
      ...(type === "enroll" || type === "unenroll" ? { quantity: 0, units: [], query_by_unit_number: [] } : {}),
      ...(contractOf(type).cost === "required"
        ? { cost: { amount_cents: 0, unit_cost: 0, unit_costs_cents: [] } }
        : {}),
    });
    const parsed = MovementSchema.safeParse(doc);
    assertEquals(parsed.success, true, `${type}: ${parsed.error?.message}`);
  }
});

Deno.test("a lineless cost-bearing movement must state a zero cost (core#75)", () => {
  const zero = { amount_cents: 0, unit_cost: 0, unit_costs_cents: [] };
  const money = { amount_cents: 1200, unit_cost: 12, unit_costs_cents: [1200] };
  for (const type of ["sale", "sale_return", "write_off"] as const) {
    assertEquals(MovementSchema.safeParse(movement(type, { lines: [], cost: zero })).success, true, type);
    assertEquals(MovementSchema.safeParse(movement(type, { lines: [], cost: money })).success, false, type);
    // The same money WITH a line is an ordinary movement — the refusal above
    // is the lineless rule and not a fixture that could never parse.
    assertEquals(MovementSchema.safeParse(movement(type, { cost: money })).success, true, `${type} with lines`);
  }
});

Deno.test("a lineless flag still answers rule 4: {r → r} and a lost flag stay refused", () => {
  const flag = (service: { from: string | null; to: string | null }) =>
    MovementSchema.safeParse(movement("flag", { lines: [], service })).success;
  assertEquals(flag({ from: null, to: "damaged" }), true);
  assertEquals(flag({ from: "damaged", to: "damaged" }), false);
  assertEquals(flag({ from: null, to: "lost" }), false);
});

Deno.test("balance rule 1: lines sum to the event quantity", () => {
  const ok = movement("check_out", {
    quantity: 3,
    lines: [
      { quantity: 2, location: { from: at(LOC_A), to: atBooking } },
      { quantity: 1, location: { from: at(LOC_B), to: atBooking } },
    ],
  });
  assertEquals(MovementSchema.safeParse(ok).success, true, "split pick across two shelves");

  const short = { ...ok, quantity: 5 };
  assertEquals(MovementSchema.safeParse(short).success, false);
});

Deno.test("a duplicate location across two lines is legal (#287 dissolves)", () => {
  // Under the old nested stores[]/locations[] shape a repeated uid_location was
  // silently SUMMED into the ledger while location staging collapsed to one
  // last-write-wins doc. Under lines[] it is just two rows.
  const doc = movement("check_out", {
    quantity: 3,
    lines: [
      { quantity: 2, location: { from: at(LOC_A), to: atBooking } },
      { quantity: 1, location: { from: at(LOC_A), to: atBooking } },
    ],
  });
  assertEquals(MovementSchema.safeParse(doc).success, true);
});

Deno.test("a line must move from somewhere, to somewhere, or both", () => {
  const doc = movement("check_out", {
    lines: [{ quantity: 2, location: { from: null, to: null } }],
  });
  assertEquals(MovementSchema.safeParse(doc).success, false);
});

Deno.test("balance rule 2: a line's place must be the kind the type implies", () => {
  // check_out is locations → bookings. A line landing at another location is a
  // transfer, not a checkout.
  const wrongTo = movement("check_out", {
    custody: { from: "staged", to: null },
    lines: [{ quantity: 2, location: { from: at(LOC_A), to: at(LOC_B) } }],
  });
  assertEquals(MovementSchema.safeParse(wrongTo).success, false);

  const wrongFrom = movement("check_out", {
    lines: [{ quantity: 2, location: { from: atOos, to: atBooking } }],
  });
  assertEquals(MovementSchema.safeParse(wrongFrom).success, false);
});

Deno.test("a DocSource that is not a place is rejected on a line", () => {
  const doc = movement("check_out", {
    lines: [{
      quantity: 2,
      location: { from: { collection: "orders", uid: "testordr100000000000" }, to: atBooking },
    }],
  });
  assertEquals(MovementSchema.safeParse(doc).success, false);
});

Deno.test("balance rule 3: custody and placement must agree on the kind of place", () => {
  // custody.to "ended" implies a locations doc; the line says the booking.
  const doc = movement("check_in", {
    lines: [{ quantity: 2, location: { from: atBooking, to: atBooking } }],
  });
  assertEquals(MovementSchema.safeParse(doc).success, false);
});

Deno.test("a sale drops ownership one-sidedly — that is what drops quantity_held", () => {
  assertEquals(MOVEMENT_CONTRACTS.sale.places?.to, ["outside"]);
  assertEquals(getTransactionMultiplier("sale"), -1);
  const doc = movement("sale");
  assertEquals(MovementSchema.safeParse(doc).success, true);
  assertEquals(doc.lines.length, 1);
});

Deno.test("placeKindsForCustodyKey names a place for every stage on both ladders", () => {
  for (const ladder of ["outbound", "inbound"] as const) {
    const missing = CUSTODY_STAGES.filter((k) => placeKindsForCustodyKey(ladder, k).length === 0);
    assertEquals(missing, [], `${ladder}: no place for ${missing.join(", ")}`);
  }
});

Deno.test("an outbound `held` is the one stage whose place depends on the booking type", () => {
  // A rental's units sit at the booking; a sale's left ownership at the sale.
  assertEquals([...placeKindsForCustodyKey("outbound", "held")].sort(), ["bookings", "outside"]);
});

// ── booking subject ─────────────────────────────────────────────────

Deno.test("a booking-scoped type requires uid_booking", () => {
  for (const type of MOVEMENT_KIND_CODES) {
    if (contractOf(type).booking !== "required") continue;
    assertEquals(
      MovementSchema.safeParse(movement(type, { uid_booking: null })).success,
      false,
      `${type} without uid_booking should fail`,
    );
  }
});

Deno.test("an ownership-only type forbids uid_booking", () => {
  for (const type of MOVEMENT_KIND_CODES) {
    if (contractOf(type).booking !== "forbidden") continue;
    assertEquals(
      MovementSchema.safeParse(movement(type, { uid_booking: BOOKING })).success,
      false,
      `${type} with uid_booking should fail`,
    );
  }
});

// ── identity ────────────────────────────────────────────────────────

Deno.test("uid is the derived composite — there is no auto-id alternative", () => {
  assertEquals(MovementSchema.safeParse(movement("check_out")).success, true);
  // The corpus is re-keyed by the migration rather than carried: uuid_session is
  // required on every movement anyway, so a historical row gets a session and
  // therefore a derived id too.
  const autoId = movement("purchase", { uid: "legacytxn00000000000" });
  assertEquals(MovementSchema.safeParse(autoId).success, false);
});

Deno.test("uid rejects a malformed derived id", () => {
  for (
    const bad of [
      `${SESSION}|check_out`, // missing subject
      `${SESSION}|check_out|${PRODUCT}|extra`, // the arity trap
      `not-a-uuid|check_out|${PRODUCT}`,
      `${SESSION}|Check_Out|${PRODUCT}`,
    ]
  ) {
    assertEquals(
      MovementSchema.safeParse(movement("check_out", { uid: bad })).success,
      false,
      `${bad} should be rejected`,
    );
  }
});

Deno.test("uuid_session must be a uuid", () => {
  assertEquals(
    MovementSchema.safeParse(movement("check_out", { uuid_session: "session-1" })).success,
    false,
  );
});

// ── multiplier + display ────────────────────────────────────────────

Deno.test("getTransactionMultiplier is total — it never throws", () => {
  for (const type of MOVEMENT_KIND_CODES) {
    const m = getTransactionMultiplier(MOVEMENT_KINDS[type].type);
    assertEquals([1, -1, 0].includes(m), true, `${type} returned ${m}`);
  }
});

Deno.test("getTransactionMultiplier returns 1 for types that add owned stock", () => {
  for (const type of ["purchase", "make", "find", "opening_balance", "adjustment_increase"] as const) {
    assertEquals(getTransactionMultiplier(type), 1, `${type} should return 1`);
  }
});

Deno.test("getTransactionMultiplier returns -1 for types that remove owned stock", () => {
  for (const type of ["sale", "trade_in", "write_off", "adjustment_decrease"] as const) {
    assertEquals(getTransactionMultiplier(type), -1, `${type} should return -1`);
  }
});

Deno.test("getTransactionMultiplier returns 0 for movements that do not change ownership", () => {
  for (
    const type of [
      "prep",
      "check_out",
      "check_in",
      "mark_damaged",
      "mark_lost",
      "mark_lost_undo",
      "mark_damaged_undo",
      "transfer",
    ] as const
  ) {
    assertEquals(getTransactionMultiplier(MOVEMENT_KINDS[type].type), 0, `${type} should return 0`);
  }
});

Deno.test("getDisplayTransactionTypes hides booking-scoped and transfer types", () => {
  const shown: readonly string[] = getDisplayTransactionTypes();
  for (
    const hidden of [
      "prep",
      "check_out",
      "check_in",
      "mark_damaged",
      "mark_lost",
      "mark_lost_undo",
      "mark_damaged_undo",
      "transfer",
      "opening_balance",
    ] as const
  ) {
    assertEquals(shown.includes(hidden), false, `${hidden} should be hidden`);
  }
  assertEquals(shown.includes("purchase"), false, "a purchase is received against a Purchase document");
  assertEquals(shown.includes("sale"), true);
});

Deno.test("getDisplayTransactionTypes(true) offers only stock-adding types", () => {
  for (const t of getDisplayTransactionTypes(true)) {
    assertEquals(getTransactionMultiplier(t), 1, `${t} should add stock`);
  }
});

/**
 * The invariant the sibling tests above could not see (core#41).
 *
 * They enumerate which types must be hidden — a list that stays green while the
 * picker offers something the API refuses, because "is `sale_return` hidden?"
 * was never one of the questions asked. The relationship that actually matters
 * is **⊆**: every type the manager renders must be one `CreateTransactionInput`
 * accepts. Asserted by running the real schema rather than by comparing against
 * a second copy of the list, so it cannot drift into a restatement.
 *
 * `sale_return` was the live instance: it has no *required* booking, so it
 * passed the old `MOVEMENT_CONTRACTS`-derived filter and reached the picker,
 * while `MANUAL_MOVEMENT_TYPES` refused it — an operator picking it got a 400.
 */
// ── input schemas ───────────────────────────────────────────────────

// A keyed `find`: `purchase` is no longer operator-keyable (api-cloudrun#1210).
// Every test below spreads this, so each negative case must drop or change
// exactly one field of it, or it becomes "fails for SOME reason".
const validCreateInput = {
  uid_product: PRODUCT,
  type: "find",
  quantity: 10,
  total_cost_cents: 250000,
  date: "2026-03-01T00:00:00Z",
  reference: "PO-001",
  uuid_session: SESSION,
  supplier: { uid: SUPPLIER },
};

Deno.test("every displayed transaction type is one CreateTransactionInput accepts", () => {
  for (const type of getDisplayTransactionTypes()) {
    const parsed = CreateTransactionInput.safeParse({ ...validCreateInput, type });
    assertEquals(
      parsed.success,
      true,
      `the picker offers "${type}" but CreateTransactionInput rejects it — an operator ` +
        `choosing it gets a 400. Either add it to MANUAL_MOVEMENT_TYPES or stop displaying it.`,
    );
  }
});

/** The same relation for the first-transaction subset. */
Deno.test("every increaseOnly transaction type is one CreateTransactionInput accepts", () => {
  for (const type of getDisplayTransactionTypes(true)) {
    const parsed = CreateTransactionInput.safeParse({ ...validCreateInput, type });
    assertEquals(parsed.success, true, `increaseOnly offers "${type}" but the input rejects it`);
  }
});

/**
 * `opening_balance` is pre-2023 history only (owner ruling, 2026-10-09): the
 * input refuses it at any date, while the 156 stored rows still parse.
 */
Deno.test("CreateTransactionInput refuses opening_balance; a stored one still parses", () => {
  const refused = CreateTransactionInput.safeParse({ ...validCreateInput, type: "opening_balance" });
  assertEquals(refused.success, false);
  assertEquals(MovementTypeEnum.safeParse("opening_balance").success, true);
  assertEquals(getDisplayTransactionTypes().includes("opening_balance"), false);
});

Deno.test("CreateTransactionInput REFUSES a purchase, with or without a supplier", () => {
  // A purchase is received against a Purchase document (api-cloudrun#1210); the
  // keyed movement was the old path and posted its own movement-level Xero bill.
  for (const supplier of [{ uid: SUPPLIER }, null, undefined]) {
    const parsed = CreateTransactionInput.safeParse({ ...validCreateInput, type: "purchase", supplier });
    assertEquals(parsed.success, false);
    assertEquals(parsed.error?.issues.some((i) => i.path.join(".") === "type"), true);
  }
  // Control: the same payload as a `find` parses, so the refusal is the TYPE.
  assertEquals(CreateTransactionInput.safeParse({ ...validCreateInput, type: "find" }).success, true);
});

Deno.test("getDisplayTransactionTypes never offers a purchase", () => {
  assertEquals(getDisplayTransactionTypes().includes("purchase"), false);
  assertEquals(getDisplayTransactionTypes(true).includes("purchase"), false);
});

Deno.test("CreateTransactionInput accepts an event with no allocations (server allocates)", () => {
  assertEquals(CreateTransactionInput.safeParse(validCreateInput).success, true);
});

Deno.test("CreateTransactionInput accepts an explicit multi-location allocation", () => {
  const input = {
    ...validCreateInput,
    allocations: [{ uid_location: LOC_A, quantity: 6 }, { uid_location: LOC_B, quantity: 4 }],
  };
  assertEquals(CreateTransactionInput.safeParse(input).success, true);
});

Deno.test("CreateTransactionInput repeats a location freely — it is two rows, not a duplicate", () => {
  const input = {
    ...validCreateInput,
    allocations: [{ uid_location: LOC_A, quantity: 6 }, { uid_location: LOC_A, quantity: 4 }],
  };
  assertEquals(CreateTransactionInput.safeParse(input).success, true);
});

Deno.test("CreateTransactionInput requires a session and never honours a client uid", () => {
  const { uuid_session: _drop, ...noSession } = validCreateInput;
  assertEquals(CreateTransactionInput.safeParse(noSession).success, false);

  // The document id is derived (`{uuid_session}|{type}|{subject}`), which is what
  // makes a retried create idempotent. A client-supplied `uid` is stripped by the
  // non-strict input object rather than 400'd — what matters is that it cannot
  // reach the writer and displace the derived id.
  const parsed = CreateTransactionInput.safeParse({
    ...validCreateInput,
    uid: "testtxn1000000000000",
  });
  assertEquals(parsed.success, true);
  assertEquals(Object.keys(parsed.success ? parsed.data : {}).includes("uid"), false);
});

Deno.test("CreateTransactionInput rejects booking-scoped types — the picker writes those", () => {
  for (const type of ["check_out", "check_in", "prep", "mark_damaged", "mark_lost", "transfer"]) {
    assertEquals(
      CreateTransactionInput.safeParse({ ...validCreateInput, type }).success,
      false,
      `${type} should not be operator-keyable`,
    );
  }
});

Deno.test("UpdateTransactionInput carries no balance-affecting field", () => {
  assertEquals(UpdateTransactionInput.safeParse({ reference: "note", version: 3 }).success, true);
  for (const balance of [{ quantity: 5 }, { type: "sale" }, { total_cost_cents: 1000 }, { date: "2026-03-01T00:00:00Z" }]) {
    const result = UpdateTransactionInput.safeParse({ reference: "note", version: 3, ...balance });
    assertEquals(result.success, true, "unknown keys are stripped, not accepted");
    assertEquals(
      Object.keys(result.success ? result.data : {}).sort(),
      ["reference", "version"],
      `${JSON.stringify(balance)} must not survive parsing`,
    );
  }
});

Deno.test("CreateStoreTransferInput takes explicit lines", () => {
  const input = {
    uid_product: PRODUCT,
    date: "2026-03-01T00:00:00Z",
    reference: "move",
    uuid_session: SESSION,
    lines: [{ from: LOC_A, to: LOC_B, quantity: 4, oos: null }],
  };
  assertEquals(CreateStoreTransferInput.safeParse(input).success, true);
  assertEquals(CreateStoreTransferInput.safeParse({ ...input, lines: [] }).success, false);
  // No total_cost: a transfer nets to zero on ownership.
  const costed = CreateStoreTransferInput.safeParse({ ...input, total_cost_cents: 10000 });
  assertEquals(
    Object.keys(costed.success ? costed.data : {}).includes("total_cost"),
    false,
  );
});

Deno.test("a restage line names its order row, and only beside its booking (ruling 65a, api-cloudrun#1553)", () => {
  const line = { from: LOC_A, to: LOC_B, quantity: 2, oos: null };
  const booked = { ...line, uid_booking: BOOKING };
  assertEquals(StoreTransferLineInput.safeParse({ ...booked, path_source_item: OUTBOUND_ROW }).success, true, "a restage naming its row");
  // Required since api-cloudrun#1553 (D6, a hard cutover): a staged claim names its row.
  assertEquals(StoreTransferLineInput.safeParse(booked).success, false, "a restage names its row");
  const orphan = StoreTransferLineInput.safeParse({ ...line, path_source_item: OUTBOUND_ROW });
  assertEquals(orphan.success, false, "a row with no booking names nothing");
  assertEquals(orphan.error?.issues.map((i) => i.path.join(".")), ["path_source_item"]);
  assertEquals(StoreTransferLineInput.safeParse({ ...booked, path_source_item: [] }).success, false, "an empty path is no row");
});

/**
 * The COMPILE-TIME half of the restage rules (api-cloudrun#1553). The line type
 * is a union and the schema is one `z.object` cast to it, so the cast is true
 * only while every shape the union excludes is also refused at runtime. Each
 * `@ts-expect-error` below fails `deno check` the day its shape compiles again;
 * each `assertEquals` beside it fails the day the runtime stops refusing it.
 * Optional `path_source_item` compiled a manager restage that named no row.
 */
Deno.test("a restage line's rules are in the TYPE as well as the schema (api-cloudrun#1553)", () => {
  const base = { from: LOC_A, to: LOC_B, quantity: 2 };
  const plain: StoreTransferLineInputType = { ...base, oos: null };
  const restage: StoreTransferLineInputType = { ...base, oos: null, uid_booking: BOOKING, path_source_item: OUTBOUND_ROW };
  const refused: Array<[string, StoreTransferLineInputType]> = [
    // @ts-expect-error a restage names its row
    ["restage with no row", { ...base, oos: null, uid_booking: BOOKING }],
    // @ts-expect-error a row with no booking names nothing
    ["row with no booking", { ...base, oos: null, path_source_item: OUTBOUND_ROW }],
    // @ts-expect-error a restage never moves an out-of-service record's units
    ["restage of a record", { ...base, oos: { uid: OOS }, uid_booking: BOOKING, path_source_item: OUTBOUND_ROW }],
  ];
  for (const line of [plain, restage]) assertEquals(StoreTransferLineInput.safeParse(line).success, true);
  for (const [why, line] of refused) assertEquals(StoreTransferLineInput.safeParse(line).success, false, why);
});

/**
 * core#45 — the scalar quantity must equal Σ allocations at the DOOR.
 *
 * `CreateProductInput` has carried the identical rule since #168. This boundary
 * did not, so a mismatched payload validated field-by-field, reached write time,
 * and was caught by `checkMovementContract` balance rule 1 — where
 * `assertValidForWrite` throws a bare `Error` and the client gets an opaque
 * **500** instead of a 400 naming the field.
 *
 * Until this landed the CLIENT was the only real guard: the manager gates its
 * Create button on `Σ allocations === quantity`, which is a UI courtesy rather
 * than a contract, and anything reaching the route by another path had none.
 */
Deno.test("CreateTransactionInput rejects quantity ≠ Σ allocations", () => {
  const result = CreateTransactionInput.safeParse({
    ...validCreateInput,
    quantity: 10,
    allocations: [{ uid_location: LOC_A, quantity: 4 }, { uid_location: LOC_B, quantity: 3 }],
  });
  assertEquals(result.success, false, "7 allocated against a quantity of 10 must not validate");
  if (!result.success) {
    assertEquals(result.error.issues[0].path, ["quantity"], "the issue must name the field");
  }
});

Deno.test("CreateTransactionInput accepts quantity === Σ allocations", () => {
  assertEquals(
    CreateTransactionInput.safeParse({
      ...validCreateInput,
      quantity: 7,
      allocations: [{ uid_location: LOC_A, quantity: 4 }, { uid_location: LOC_B, quantity: 3 }],
    }).success,
    true,
  );
});

/**
 * Absent allocations is NOT a violation — it means "the server allocates",
 * which is the documented default and the reason the field is optional. A
 * refine that forgot this would break every create that omits them.
 */
Deno.test("CreateTransactionInput still accepts no allocations at all", () => {
  const { allocations: _drop, ...noAllocs } = { ...validCreateInput, allocations: undefined };
  assertEquals(CreateTransactionInput.safeParse(noAllocs).success, true);
});

// ── rule 4: the service axis ────────────────────────────────────────

Deno.test("rule 4: a type that forbids the axis refuses one", () => {
  const bad = movement("check_in", { service: { from: null, to: "damaged" } });
  assertEquals(MovementSchema.safeParse(bad).success, false);
});

Deno.test("rule 4: flag and send_away require the axis", () => {
  assertEquals(MovementSchema.safeParse(movement("flag", { service: null })).success, false);
  assertEquals(MovementSchema.safeParse(movement("send_away", { service: null })).success, false);
});

Deno.test("rule 4: lost is a PLACE, never a flag on a shelf", () => {
  const bad = movement("flag", { service: { from: null, to: "lost" } });
  assertEquals(MovementSchema.safeParse(bad).success, false);
});

Deno.test("rule 4: a flag is always in place, and must change the reason", () => {
  const flag = movement("flag", {
    uid_booking: null,
    uid: `${SESSION}|flag|${PRODUCT}`,
    custody: null,
    service: { from: null, to: "damaged" },
  });
  assertEquals(MovementSchema.safeParse(flag).success, true, "flagging units where they stand");
  const same = { ...flag, service: { from: "damaged", to: "damaged" } };
  assertEquals(MovementSchema.safeParse(same).success, false, "{r → r} in place changes nothing");
  const moved = { ...flag, lines: [{ quantity: 2, location: { from: at(LOC_A), to: at(LOC_B) } }] };
  assertEquals(MovementSchema.safeParse(moved).success, false, "moving flagged units is a transfer, never a flag");
});

Deno.test("rule 4: a transfer carries flagged units with their flag, sourced to ONE record", () => {
  const plain = movement("transfer", { lines: [{ quantity: 2, location: { from: at(LOC_A), to: at(LOC_B) } }] });
  assertEquals(MovementSchema.safeParse(plain).success, true, "units in service: service null, no record");
  const flagged = { ...plain, service: { from: "cleaning", to: "cleaning" }, sources: [{ collection: "out-of-service", uid: OOS }] };
  assertEquals(MovementSchema.safeParse(flagged).success, true, "a record's flagged units, flag and all");
  assertEquals(
    MovementSchema.safeParse({ ...flagged, sources: [] }).success,
    false,
    "a flagged transfer must name its record",
  );
  assertEquals(
    MovementSchema.safeParse({ ...flagged, sources: [{ collection: "out-of-service", uid: OOS }, { collection: "out-of-service", uid: "testoos2000000000000" }] }).success,
    false,
    "ONE record per movement",
  );
  assertEquals(
    MovementSchema.safeParse({ ...flagged, service: { from: null, to: "cleaning" } }).success,
    false,
    "a transfer never changes the reason — that is a flag, in place",
  );
  assertEquals(
    MovementSchema.safeParse({ ...flagged, service: { from: "lost", to: "lost" } }).success,
    false,
    "lost is a place, never a flag on a shelf",
  );
});

Deno.test("rule 4: every change of service state names its record", () => {
  const unsourced = movement("send_away", { sources: [] });
  assertEquals(MovementSchema.safeParse(unsourced).success, false);
});

Deno.test("rule 4: send_away must name the reason at the record", () => {
  const bad = movement("send_away", { service: { from: "damaged", to: null } });
  assertEquals(MovementSchema.safeParse(bad).success, false);
});

Deno.test("rule 4: a write-off may not leave units out of service", () => {
  const bad = movement("write_off", {
    lines: [{ quantity: 2, location: { from: atOos, to: null } }],
    service: { from: "lost", to: "lost" },
  });
  assertEquals(MovementSchema.safeParse(bad).success, false);
  const good = { ...bad, service: { from: "lost", to: null } };
  assertEquals(MovementSchema.safeParse(good).success, true);
});

Deno.test("rule 4: an axis must name the reason at a record endpoint", () => {
  // return_to_service off a record with an axis that forgot the record side.
  const bad = movement("return_to_service", { service: { from: null, to: null } });
  assertEquals(MovementSchema.safeParse(bad).success, false, "an all-null axis is refused outright");
  const missing = movement("write_off", {
    lines: [{ quantity: 2, location: { from: atOos, to: null } }],
    service: { from: null, to: null },
  });
  assertEquals(MovementSchema.safeParse(missing).success, false);
});

Deno.test("rule 4: the service key is always present — backfilled 2026-09-27", () => {
  const { service: _omitted, ...legacy } = movement("transfer", { lines: [{ quantity: 2, location: { from: at(LOC_A), to: at(LOC_B) } }] });
  assertEquals(MovementSchema.safeParse(legacy).success, false, "absent is not a spelling of null");
});

Deno.test("StoreTransferLineInput: every key is required; oos is an answer, null included", () => {
  const line = { from: LOC_A, to: LOC_B, quantity: 2, oos: null };
  const ok = (l: unknown) => StoreTransferLineInput.safeParse(l).success;
  assertEquals(ok(line), true, "units in service");
  assertEquals(ok({ ...line, oos: { uid: OOS } }), true, "one record's flagged units");
  const { oos: _, ...noOos } = line;
  assertEquals(ok(noOos), false, "oos must be present, even as null");
  // The client names the record, nothing else: anything beside `uid` is stripped, never read.
  const named = StoreTransferLineInput.safeParse({ ...line, oos: { uid: OOS, reason: "cleaning" } });
  assertEquals(named.success && named.data.oos, { uid: OOS }, "the client names the record, nothing else");
  assertEquals(ok({ ...line, to: LOC_A }), false, "a line moves units to a DIFFERENT location");
  assertEquals(ok({ ...line, quantity: 0 }), false);
});

// ── rule 5: which units moved ───────────────────────────────────────
//
// Each negative case asserts the PATH of the one issue it expects, so a case
// cannot pass by failing for some other reason.

const unit = (number: number, serial: string | null = null) => ({
  uid_unit: `unit-${number}`,
  number,
  serial_number: serial,
});

/** A two-unit check_out naming units 3 and 7 on its one line. */
function unitsCheckOut(over: Record<string, unknown> = {}) {
  return movement("check_out", {
    units: [unit(3, "SN-A"), unit(7)],
    query_by_unit_number: [3, 7],
    lines: [{ quantity: 2, location: { from: at(LOC_A), to: atBooking }, units: [3, 7] }],
    ...over,
  });
}

function issuePaths(doc: unknown): string[] {
  const r = MovementSchema.safeParse(doc);
  return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
}

Deno.test("rule 5: only the twin reclass, the count boundaries and a return's postings forbid units", () => {
  // A reclass moves units between two products' rosters; a count boundary is
  // not where a serialized product's units are placed (its roster's `enroll`
  // is), so naming one there would place it twice. The subrent types ALLOW
  // units since serialized subrent (api-cloudrun serialized-subrent § 5): a
  // numbered vendor unit's ownership is its open history entry's `supplier`,
  // and its number goes vacant when it goes back.
  const forbidden = MOVEMENT_KIND_CODES.filter((t) => contractOf(t).units === "forbidden");
  assertEquals(forbidden.sort(), [
    "count_close",
    "count_open",
    "reclass_in",
    "reclass_out",
    // A returned Buy's postings: money only.
    "return_cost_difference",
    "return_cost_difference_undo",
    "return_leftover",
    "return_leftover_undo",
    "return_write_down",
    "return_write_down_undo",
  ]);
  // The OUTBOUND row-move pair allows units since api-cloudrun#1553 (D4): a
  // prepped roster entry names its row, so a pair carrying `prepped` names the
  // row's prepped units and `foldRosterUnits` re-keys them. Since W2 the
  // inbound pair is the same type (ruling 222, units allowed): the roster
  // never names an inbound booking, so it only checks the units are on it.
  assertEquals(MOVEMENT_CONTRACTS.row_move_out.units, "allowed");
  assertEquals(MOVEMENT_CONTRACTS.row_move_in.units, "allowed");
  for (const t of ["subrent_in", "subrent_out", "return_to_supplier"] as const) {
    assertEquals(contractOf(t).units, "allowed", t);
  }
});

Deno.test("rule 5: every type accepts empty unit keys (the scaffold) and refuses absent ones", () => {
  // Required since 2026-10-03: every stored movement in both environments
  // carries both keys, so an absent key is a writer that skipped the scaffold.
  for (const type of MOVEMENT_KIND_CODES) {
    // A roster boundary with lines must name its units (rule 6), so its
    // unit-less form is the zero-unit boundary.
    const zero = type === "enroll" || type === "unenroll" ? { lines: [], quantity: 0 } : {};
    const stamped = movement(type, { units: [], query_by_unit_number: [], ...zero });
    assertEquals(issuePaths(stamped), [], `${type}: names no units`);
    const absent = movement(type);
    delete absent.units;
    delete absent.query_by_unit_number;
    assertEquals(issuePaths(absent).sort(), ["query_by_unit_number", "units"], `${type}: keys absent`);
  }
});

Deno.test("rule 5: a movement naming its units, on one line or split across two", () => {
  assertEquals(issuePaths(unitsCheckOut()), []);
  const split = unitsCheckOut({
    lines: [
      { quantity: 1, location: { from: at(LOC_A), to: atBooking }, units: [7] },
      { quantity: 1, location: { from: at(LOC_B), to: atBooking }, units: [3] },
    ],
  });
  assertEquals(issuePaths(split), []);
});

Deno.test("rule 5: a type with no lines may still name its units", () => {
  const prep = movement("prep", { lines: [], units: [unit(3), unit(7)], query_by_unit_number: [3, 7] });
  assertEquals(issuePaths(prep), []);
});

Deno.test("rule 5: units and the mirror are each required", () => {
  const noMirror = unitsCheckOut();
  delete noMirror.query_by_unit_number;
  assertEquals(issuePaths(noMirror), ["query_by_unit_number"]);
  const noUnits = movement("check_out", { query_by_unit_number: [] });
  delete noUnits.units;
  assertEquals(issuePaths(noUnits), ["units"]);
});

Deno.test("rule 5: the mirror is units[].number in order", () => {
  assertEquals(issuePaths(unitsCheckOut({ query_by_unit_number: [7, 3] })), ["query_by_unit_number"]);
  assertEquals(issuePaths(unitsCheckOut({ query_by_unit_number: [3] })), ["query_by_unit_number"]);
});

Deno.test("rule 5: named units number exactly the quantity", () => {
  // A lineless prep, so nothing else can fail.
  const one = movement("prep", { lines: [], units: [unit(3)], query_by_unit_number: [3] });
  assertEquals(issuePaths(one), ["units"]);
});

Deno.test("rule 5: units are strictly ascending, so no unit appears twice", () => {
  const descending = unitsCheckOut({ units: [unit(7), unit(3)], query_by_unit_number: [7, 3] });
  assertEquals(issuePaths(descending), ["units.1.number"]);
  // A lineless prep, so the ordering is the only thing that can fail.
  const repeated = movement("prep", { lines: [], units: [unit(3), unit(3)], query_by_unit_number: [3, 3] });
  assertEquals(issuePaths(repeated), ["units.1.number"]);
});

Deno.test("rule 5: each uid_unit is the id its number derives", () => {
  // Well-formed and distinct, and still wrong: it names unit 8 while the
  // timeline mirror says 7.
  const misnamed = unitsCheckOut({ units: [unit(3), { ...unit(7), uid_unit: "unit-8" }] });
  assertEquals(issuePaths(misnamed), ["units.1.uid_unit"]);
  // The shape alone is refused: a Firestore auto-id is not a unit id.
  const autoId = unitsCheckOut({ units: [unit(3), { ...unit(7), uid_unit: "testunit000000000007" }] });
  assertEquals(issuePaths(autoId), ["units.1.uid_unit"]);
});

Deno.test("rule 5: a reclass names no units, but may carry the empty keys", () => {
  const reclass = movement("reclass_out", {
    units: [unit(3), unit(7)],
    query_by_unit_number: [3, 7],
    lines: [{ quantity: 2, location: { from: at(LOC_A), to: null }, units: [3, 7] }],
  });
  assertEquals(issuePaths(reclass), ["units"]);
  assertEquals(issuePaths(movement("reclass_out", { units: [], query_by_unit_number: [] })), []);
});

Deno.test("rule 5: each line names exactly its quantity of the movement's units", () => {
  const short = unitsCheckOut({
    lines: [{ quantity: 2, location: { from: at(LOC_A), to: atBooking }, units: [3] }],
  });
  assertEquals(issuePaths(short), ["lines.0.units", "lines"]);
  const stranger = unitsCheckOut({
    lines: [{ quantity: 2, location: { from: at(LOC_A), to: atBooking }, units: [3, 9] }],
  });
  assertEquals(issuePaths(stranger), ["lines.0.units", "lines"]);
});

Deno.test("rule 5: the lines name each unit exactly once", () => {
  const twice = unitsCheckOut({
    lines: [
      { quantity: 1, location: { from: at(LOC_A), to: atBooking }, units: [3] },
      { quantity: 1, location: { from: at(LOC_B), to: atBooking }, units: [3] },
    ],
  });
  assertEquals(issuePaths(twice), ["lines"]);
  const unplaced = unitsCheckOut({
    lines: [{ quantity: 2, location: { from: at(LOC_A), to: atBooking } }],
  });
  assertEquals(issuePaths(unplaced), ["lines"]);
});

Deno.test("rule 5: a line names no units when the movement names none", () => {
  const bad = movement("check_out", {
    units: [],
    query_by_unit_number: [],
    lines: [{ quantity: 2, location: { from: at(LOC_A), to: atBooking }, units: [3, 7] }],
  });
  assertEquals(issuePaths(bad), ["lines.0.units"]);
});

// ── serialized_details is gone ──────────────────────────────────────

Deno.test("serialized_details is refused on a stored movement", () => {
  // 0 of 22,150 prod and 0 of 22,162 dev movements carry the key (2026-10-03).
  const legacy = movement("check_out", { serialized_details: { asset_tags: ["W-1"], serial_numbers: ["SN-1"] } });
  assertEquals(issuePaths(legacy), [""]);
});

Deno.test("serialized_details is gone from both inputs — a client sending it has it stripped", () => {
  const sent = { serialized_details: { asset_tags: ["W-1"], serial_numbers: [] } };
  const tx = CreateTransactionInput.parse({
    uid_product: PRODUCT,
    type: "adjustment_increase",
    quantity: 1,
    total_cost_cents: 0,
    date: "2026-03-01T00:00:00.000-06:00",
    reference: "",
    uuid_session: SESSION,
    ...sent,
  });
  assertEquals("serialized_details" in tx, false);
  const transfer = CreateStoreTransferInput.parse({
    uid_product: PRODUCT,
    date: "2026-03-01T00:00:00.000-06:00",
    reference: "",
    uuid_session: SESSION,
    lines: [{ from: LOC_A, to: LOC_B, quantity: 1, oos: null }],
    ...sent,
  });
  assertEquals("serialized_details" in transfer, false);
});

// ── Rule 6: a roster boundary numbers units where they STAND ──

function enrollDoc(over: Record<string, unknown> = {}) {
  return movement("enroll", {
    units: [unit(3), unit(7)],
    query_by_unit_number: [3, 7],
    lines: [{ quantity: 2, location: { from: at(LOC_A), to: at(LOC_A) }, units: [3, 7] }],
    ...over,
  });
}

Deno.test("rule 6: an in-place enroll naming its units parses; flagged and away units carry {r → r} and one record", () => {
  assertEquals(issuePaths(enrollDoc()), []);
  assertEquals(
    issuePaths(enrollDoc({
      service: { from: "damaged", to: "damaged" },
      sources: [{ collection: "out-of-service", uid: OOS }],
      lines: [
        { quantity: 1, location: { from: at(LOC_A), to: at(LOC_A) }, units: [3] },
        { quantity: 1, location: { from: atOos, to: atOos }, units: [7] },
      ],
    })),
    [],
  );
  assertEquals(
    issuePaths(enrollDoc({ lines: [{ quantity: 2, location: { from: atBooking, to: atBooking }, units: [3, 7] }] })),
    [],
  );
});

Deno.test("rule 6: a line that MOVES units is refused — an enrollment is held-neutral", () => {
  assertEquals(
    issuePaths(enrollDoc({ lines: [{ quantity: 2, location: { from: at(LOC_A), to: at(LOC_B) }, units: [3, 7] }] })),
    ["lines.0.location"],
  );
});

Deno.test("rule 6: an enrollment of a COUNT, a lineless one naming units, and a flagging axis are refused", () => {
  assertEquals(
    issuePaths(enrollDoc({ units: [], query_by_unit_number: [], lines: [{ quantity: 2, location: { from: at(LOC_A), to: at(LOC_A) } }] })),
    ["units"],
  );
  assertEquals(issuePaths(enrollDoc({ lines: [] })), ["quantity"]);
  assertEquals(
    issuePaths(enrollDoc({ service: { from: null, to: "damaged" }, sources: [{ collection: "out-of-service", uid: OOS }] })),
    ["service"],
  );
  assertEquals(
    issuePaths(enrollDoc({ service: { from: "lost", to: "lost" }, sources: [{ collection: "out-of-service", uid: OOS }] })),
    ["service.to"],
  );
});

Deno.test("rule 6: an unenroll cannot take units off a booking — a teardown waits until none is with one", () => {
  const doc = movement("unenroll", {
    units: [unit(3)],
    query_by_unit_number: [3],
    quantity: 1,
    lines: [{ quantity: 1, location: { from: atBooking, to: atBooking }, units: [3] }],
  });
  assertEquals(issuePaths(doc).sort(), ["lines.0.location.from", "lines.0.location.to"]);
});

// ── subrent: custody without ownership ───────────────────────────────

const SUBRENT_IN_OUT = ["subrent_in", "subrent_out"] as const;

Deno.test("subrent in/out: cost-forbidden, custody direction off places, no Xero posting", () => {
  for (const type of SUBRENT_IN_OUT) {
    const merged = MOVEMENT_KINDS[type].type;
    assertEquals(getTransactionMultiplier(merged), type.endsWith("_in") ? 1 : -1, type);
    assertEquals(hasCosts(merged), false, type);
    // A cost on either is a contract violation, not a free extra.
    const costed = movement(type, { cost: { amount_cents: 0, unit_cost: 0, unit_costs_cents: [0, 0] } });
    assertEquals(issuePaths(costed), ["cost"], type);
  }
});

Deno.test("every subrent type names exactly ONE purchase and a supplier — strict, no history to tolerate", () => {
  for (const type of MOVEMENT_KIND_CODES.filter((c) => MOVEMENT_KINDS[c].ownership === "rented")) {
    const own = movement(type).sources.filter((s) => s.collection !== "purchases");
    assertEquals(issuePaths(movement(type, { sources: own })), ["sources"], `${type} naming none`);
    assertEquals(
      issuePaths(movement(type, {
        sources: [...own, atPurchase, { collection: "purchases", uid: "testpurch20000000000" }],
      })),
      ["sources"],
      `${type} naming two`,
    );
    assertEquals(issuePaths(movement(type, { supplier: null })), ["supplier"], `${type} null supplier`);
    const { supplier: _absent, ...noKey } = movement(type);
    assertEquals(issuePaths(noKey), ["supplier"], `${type} absent supplier`);
  }
});

Deno.test("subrent in/out name their units on a serialized product (serialized-subrent § 5)", () => {
  // The movement's line places from the fixture, with the units attached.
  for (const type of SUBRENT_IN_OUT) {
    const base = movement(type, { quantity: 2 });
    const lines = base.lines.map((l) => ({ quantity: 2, location: l.location, units: [3004, 3007] }));
    const named = { ...base, lines, units: [unit(3004, "IMEI-1"), unit(3007)], query_by_unit_number: [3004, 3007] };
    assertEquals(issuePaths(named), [], type);
  }
});

Deno.test("rule 5: a type that forbids units says ITS reason, not the reclass wording for all", () => {
  for (const type of MOVEMENT_KIND_CODES.filter((t) => contractOf(t).units === "forbidden")) {
    const named = movement(type, { units: [unit(3)], query_by_unit_number: [3] });
    const r = MovementSchema.safeParse(named);
    assert(!r.success, type);
    const msg = r.error.issues.find((i) => i.path.join(".") === "units")?.message ?? "";
    assert(msg.startsWith(`a "${type}" never names units: `), `${type}: ${msg}`);
    assert(!msg.includes("its contract forbids them"), `${type} has no stated reason`);
  }
});

Deno.test("subrent in/out move clean units only: a service transition is refused, though the type allows one (ruling 222)", () => {
  for (const type of SUBRENT_IN_OUT) {
    const flagged = movement(type, {
      service: { from: "damaged", to: null },
      sources: [atPurchase, { collection: "out-of-service", uid: OOS }],
    });
    // The per-code rule names it; rule 4's endpoint check (a clean line from
    // outside cannot carry a reason) also fires on the receipt.
    assert(issuePaths(flagged).includes("service"), type);
    assert(
      MovementSchema.safeParse(flagged).error?.issues.some((i) => i.message.includes("moves clean units only")),
      type,
    );
  }
});

// ── return_to_supplier: a lost or damaged rented unit, settled (api-cloudrun#1360) ──

/**
 * A flagged rented unit settled off its shelf: the record is in `sources[]`
 * only. Its custody step is `damaged → damaged_settled` (rulings 212, 226;
 * required since W2 C12, when the custody-less settles were measured at 0).
 */
function settleFromShelf(over: Record<string, unknown> = {}) {
  return movement("return_to_supplier", {
    service: { from: "damaged", to: null },
    custody: { from: "damaged", to: "damaged_settled" },
    lines: [{ quantity: 2, location: { from: at(LOC_A), to: null } }],
    ...over,
  });
}

Deno.test("return_to_supplier: lowers held, owns nothing, carries no cost and posts nothing", () => {
  assertEquals(MOVEMENT_KINDS.return_to_supplier.type, "rented_out");
  assertEquals(getTransactionMultiplier("rented_out"), -1);
  assertEquals(hasCosts("rented_out"), false);
  const costed = movement("return_to_supplier", { cost: { amount_cents: 0, unit_cost: 0, unit_costs_cents: [0, 0] } });
  assertEquals(issuePaths(costed), ["cost"]);
});

Deno.test("return_to_supplier: settles from the record place OR a flagged shelf", () => {
  assertEquals(issuePaths(movement("return_to_supplier")), [], "a lost unit at the record");
  assertEquals(issuePaths(settleFromShelf()), [], "a flagged unit on a shelf");
});

Deno.test("return_to_supplier: service is REQUIRED — a clean rented unit is a subrent_out", () => {
  // The fail-closed half: with the axis absent, the record-naming rule never
  // runs. Since W2 the TYPE (`rented_out`) allows a null axis, so the code's
  // per-kind rule is what refuses it (ruling 222).
  const clean = movement("return_to_supplier", {
    service: null,
    custody: { from: "damaged", to: "damaged_settled" },
    lines: [{ quantity: 2, location: { from: at(LOC_A), to: null } }],
    sources: [atPurchase],
  });
  assertEquals(issuePaths(clean), ["service"]);
});

Deno.test("return_to_supplier: custody is REQUIRED since W2 C12 — the custody-less settle is unrepresentable", () => {
  assertEquals(issuePaths(settleFromShelf({ custody: null })), ["custody"]);
});

Deno.test("return_to_supplier: the units leave service — service.to must be null", () => {
  // Rule 4's `outside` endpoint and the type rule both say so.
  assert(issuePaths(settleFromShelf({ service: { from: "damaged", to: "damaged" } })).includes("service.to"));
});

Deno.test("return_to_supplier: names exactly ONE out-of-service record in sources[]", () => {
  const two = settleFromShelf({
    sources: [atPurchase, { collection: "out-of-service", uid: OOS }, { collection: "out-of-service", uid: "testoos2000000000000" }],
  });
  assertEquals(issuePaths(two), ["sources"]);
  const none = settleFromShelf({ sources: [atPurchase] });
  assert(issuePaths(none).includes("sources"));
});

Deno.test("return_to_supplier: never to a shelf, a booking or a record — the units leave custody", () => {
  const toShelf = movement("return_to_supplier", {
    service: { from: "lost", to: null },
    lines: [{ quantity: 2, location: { from: atOos, to: at(LOC_B) } }],
  });
  assert(issuePaths(toShelf).includes("lines.0.location.to"));
  const fromBooking = settleFromShelf({
    service: { from: "damaged", to: null },
    lines: [{ quantity: 2, location: { from: atBooking, to: null } }],
  });
  assert(issuePaths(fromBooking).includes("lines.0.location.from"));
});

// ── the stored money facts and the ladder (ruling 222, W2 C12) ──

Deno.test("the stored facts are pinned to the kind code: each planted mismatch is refused at its field", () => {
  // Every code's derived facts parse (the fixture derives them), so each case
  // below is ONE planted fact against an otherwise valid movement.
  // The type's contract pin and the code's entry both see these two.
  assertEquals(issuePaths(movement("find", { basis_source: "forbidden" })), ["basis_source", "basis_source"]);
  assertEquals(issuePaths(movement("prep", { basis_source: "stated" })), ["basis_source", "basis_source"]);
  assertEquals(issuePaths(movement("prep", { posting_document: "movement_adjustment" })), ["posting_document", "posting_document"]);
  // Only the code's entry can see these: the type's contract allows each.
  assertEquals(issuePaths(movement("find", { decrease_offset: "inventory_shrink" })), ["decrease_offset"]);
  assertEquals(issuePaths(movement("write_off", { decrease_offset: "adjustment_clearing" })), ["decrease_offset"]);
  assertEquals(issuePaths(movement("subrent_in", { ownership: "owned" })), ["ownership"]);
  // The refunded return: the facts must follow the credit note it names.
  const refunded = movement("sale_return", { sources: [{ collection: "credit-notes", uid: "cn1" }] });
  assertEquals(issuePaths(refunded), ["basis_source", "posting_document"]);
});

Deno.test("the id carries a kind code, and the code's type is the movement's", () => {
  assertEquals(issuePaths(movement("prep", { uid: `${SESSION}|stage|${BOOKING}` })), ["uid"]);
  assertEquals(issuePaths(movement("prep", { type: "unstage" })), ["type"]);
  // A code of the right type passes: `put_away` IS an `unstage`.
  assertEquals(issuePaths(movement("unprep", { uid: `${SESSION}|put_away|${BOOKING}` })), ["ladder"]);
});

Deno.test("ladder is null exactly when uid_booking is, and is the code's ladder", () => {
  assertEquals(issuePaths(movement("prep", { ladder: null })), ["ladder"]);
  // Also read for the place table, so a wrong ladder drags its line rules too.
  assert(issuePaths(movement("prep", { ladder: "inbound" })).includes("ladder"));
  assert(issuePaths(movement("put_away_undo", { ladder: "outbound" })).includes("ladder"));
  assertEquals(issuePaths(movement("find", { ladder: "outbound" })), ["ladder"]);
  // `stage` runs on both ladders, each under its own code.
  assertEquals(contractOf("prep").ladders, ["outbound", "inbound"]);
  assertEquals(contractOf("check_out").ladders, ["outbound"]);
  assertEquals(contractOf("find").ladders, []);
});

Deno.test("return_to_supplier: not a manual type", () => {
  const r = CreateTransactionInput.safeParse({ type: "return_to_supplier" });
  assert(!r.success);
  assert(r.error.issues.some((i) => i.path.join(".") === "type"));
});

Deno.test("a transfer line STRIPS an unknown key, as every input does (core CLAUDE.md § Document vs input schemas)", () => {
  const line = { from: LOC_A, to: LOC_B, quantity: 2, oos: null, unknown_key: 1 };
  const parsed = StoreTransferLineInput.safeParse(line);
  assertEquals(parsed.success, true, "an unknown key is not a refusal");
  assertEquals(parsed.success && "unknown_key" in parsed.data, false, "and it does not survive the parse");
  const nested = StoreTransferLineInput.safeParse({ ...line, oos: { uid: OOS, extra: true } });
  assertEquals(nested.success && nested.data.oos !== null && "extra" in nested.data.oos, false, "nor inside oos");
});

// ── A custom line's movement is LINELESS (ruling 228, W2 C14) ───────

/** A custom order line's uid, and its booking: the same id grammar, the custom uid as the item. */
const CUSTOM = "custom-0b7c3f8e-2a51-4c55-9d0e-6f1b2a3c4d5e";
const CUSTOM_BOOKING = `testordr100000000000:${CUSTOM}:${LEG}`;

/** A custody step on a custom line's booking, lineless as its writer will write it. */
function customStep(code: MovementKindCode, over: Record<string, unknown> = {}) {
  return movement(code, {
    uid: `${SESSION}|${code}|${CUSTOM_BOOKING}`,
    uid_product: CUSTOM,
    uid_booking: CUSTOM_BOOKING,
    path_source_item: [LEG, CUSTOM],
    lines: [],
    // A custom line has no basis: a type whose contract REQUIRES a cost (a
    // `sale`) states a $0 one, which is the writer's obligation (A9).
    ...(contractOf(code).cost === "required" ? { cost: { amount_cents: 0, unit_cost: 0, unit_costs_cents: [] } } : {}),
    ...over,
  });
}

Deno.test("a custom rental's and a custom sale's custody steps parse LINELESS", () => {
  for (const code of ["prep", "check_out", "check_in", "sale"] as const) {
    const result = MovementSchema.safeParse(customStep(code));
    assertEquals(result.success, true, `${code}: ${result.success ? "" : JSON.stringify(result.error.issues)}`);
  }
});

Deno.test("a custom line's movement carrying a line, or a cost, is refused at exactly that path", () => {
  const withLine = MovementSchema.safeParse(customStep("check_out", {
    lines: [{ quantity: 2, location: { from: at(LOC_A), to: atBooking } }],
  }));
  assertEquals(withLine.success, false);
  assertEquals(withLine.success ? [] : withLine.error.issues.map((i) => i.path.join(".")), ["lines"]);
  // The control: the same step on a catalog product with that line parses.
  assertEquals(MovementSchema.safeParse(movement("check_out")).success, true);
  const withCost = MovementSchema.safeParse(customStep("sale", { cost: { amount_cents: -40000, unit_cost: 200, unit_costs_cents: [200, 200] } }));
  assertEquals(withCost.success ? [] : withCost.error.issues.map((i) => i.path.join(".")), ["cost"]);
});

Deno.test("a catalog product's uid is still a FirestoreId: `custom-` is the only other shape uid_product takes", () => {
  const bad = MovementSchema.safeParse(movement("check_out", { uid_product: "not-a-product" }));
  assertEquals(bad.success, false);
});

Deno.test("back_in_service: lands only where its stage's table says, and names exactly one record (C18)", () => {
  const ok = (code: MovementKindCode, over: Record<string, unknown> = {}) => MovementSchema.safeParse(movement(code, over)).success;
  assert(ok("back_in_service"));
  assert(ok("receipt_back_in_service"));
  assert(ok("receipt_back_in_service", { custody: { from: "damaged", to: "staged" } }), "received damaged");
  // An order's damaged unit closed its booking, which stays; a hire's never ends by coming back.
  assert(!ok("back_in_service", { custody: { from: "damaged", to: "ended" } }));
  assert(!ok("receipt_back_in_service", { custody: { from: "lost", to: "ended" } }));
  assert(!ok("back_in_service", { custody: { from: "ended", to: "lost" } }), "that is its undo");
  assert(!ok("back_in_service", { sources: [] }));
});
