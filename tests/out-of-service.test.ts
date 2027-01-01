import { assert, assertEquals } from "@std/assert";
import { BookingAction, type DocSourceType, MovementId, recordBookingSources, recordHire } from "../src/schemas/mod.ts";
import { planOwnerChange } from "../src/utils/bookings-inbound.ts";
import { ownedMarkOffers } from "../src/utils/custody-offers.ts";
import {
  CreateOutOfServiceInput,
  OutOfServiceSchema,
  UpdateOutOfServiceInput,
} from "../src/schemas/out-of-service.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const fs = mockTimestamp;

function issuePaths(doc: unknown): string[] {
  const r = OutOfServiceSchema.safeParse(doc);
  return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
}

const validOOS = {
  uid: "testoos1000000000000",
  uid_product: "testprod100000000000",
  product: { uid: "testprod100000000000", name: "C-Stand" },
  number: 1,
  reason: "damaged",
  status: "active",
  quantity: 2,
  breakdown: { flagged: 2, away: 0, written_off: 0, returned_to_service: 0, returned_to_supplier: 0 },
  units: null,
  canceled_at: null,
  organization: null,
  dates: {
    start: "2026-03-01T00:00:00.000-06:00",
    start_fs: fs,
    end: null,
    end_fs: null,
  },
  destination: null,
  uid_destination: null,
  supplier: null,
  sources: [{ collection: "orders", uid: "testorder10000000000", label: "Order #1001" }],
  query_by_sources: ["orders:test-order-1"],
  path_source_item: null,
  found_during: null,
  query_by_found_during: null,
  split_from: [],
  stores: [],
  query_by_uid_store: [],
  query_by_uid_location: [],
  version: 0,
  created_by: { uid: "testuser100000000000" },
  updated_by: { uid: "testuser100000000000" },
  created_at: mockTimestamp,
  updated_at: mockTimestamp,
};

Deno.test("OutOfServiceSchema validates a complete document", () => {
  assertEquals(OutOfServiceSchema.safeParse(validOOS).success, true);
});

Deno.test("OutOfServiceSchema: `units` is REQUIRED-nullable — absent refused, null accepted (serial-tracking D6)", () => {
  const { units: _units, ...absent } = validOOS;
  const r = OutOfServiceSchema.safeParse(absent);
  assertEquals(r.success, false);
  assertEquals(r.error?.issues.map((i) => i.path.join(".")), ["units"]);
  assertEquals(OutOfServiceSchema.safeParse({ ...validOOS, units: null }).success, true);
});

Deno.test("OutOfServiceSchema validates all reasons", () => {
  const reasons = ["cleaning", "damaged", "maintenance", "lost"];
  for (const reason of reasons) {
    const doc = { ...validOOS, reason };
    assertEquals(OutOfServiceSchema.safeParse(doc).success, true, `reason "${reason}" should be valid`);
  }
});

Deno.test("OutOfServiceSchema rejects invalid reason", () => {
  const doc = { ...validOOS, reason: "stolen" };
  assertEquals(OutOfServiceSchema.safeParse(doc).success, false);
});

Deno.test("OutOfServiceSchema accepts empty sources for ad-hoc OOS", () => {
  const doc = { ...validOOS, sources: [], query_by_sources: [] };
  assertEquals(OutOfServiceSchema.safeParse(doc).success, true);
});

Deno.test("OutOfServiceSchema accepts plural sources (booking + order)", () => {
  const doc = {
    ...validOOS,
    sources: [
      { collection: "bookings", uid: "testorder10000000000:testprod100000000000:9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48", label: "Booking #5" },
      { collection: "orders", uid: "testorder10000000000", label: "Order #1001" },
    ],
    query_by_sources: ["bookings:test-booking-1", "orders:test-order-1"],
  };
  assertEquals(OutOfServiceSchema.safeParse(doc).success, true);
});

Deno.test("OutOfServiceSchema validates with stores", () => {
  const doc = {
    ...validOOS,
    status: "complete",
    breakdown: { flagged: 0, away: 0, written_off: 1, returned_to_service: 1, returned_to_supplier: 0 },
    dates: { ...validOOS.dates, end: "2026-03-15T00:00:00.000-05:00", end_fs: fs },
    stores: [{
      uid_store: "teststore10000000000",
      name: "Main",
      default: true,
      quantity: 2,
      locations: [{
        uid_location: "testloc1000000000000",
        name: "Shelf A",
        quantity: 5,
        transactionQuantity: 2,
      }],
    }],
  };
  assertEquals(OutOfServiceSchema.safeParse(doc).success, true);
});

Deno.test("OutOfServiceSchema: a store location carries no `default` copy (api-cloudrun#1302 phase 5)", () => {
  const doc = {
    ...validOOS,
    stores: [{
      uid_store: "teststore10000000000",
      name: "Main",
      default: true,
      quantity: 2,
      locations: [{ uid_location: "testloc1000000000000", name: "Shelf A", quantity: 2, transactionQuantity: 2 }],
    }],
  };
  assertEquals(OutOfServiceSchema.safeParse(doc).success, true);
  const withCopy = { ...doc, stores: [{ ...doc.stores[0], locations: [{ ...doc.stores[0].locations[0], default: true }] }] };
  assertEquals(OutOfServiceSchema.safeParse(withCopy).success, false, "the retired copy is refused");
});

Deno.test("OutOfServiceSchema rejects additional properties", () => {
  const doc = { ...validOOS, bogus: true };
  assertEquals(OutOfServiceSchema.safeParse(doc).success, false);
});

Deno.test("OutOfServiceSchema validates organization denormalization", () => {
  const doc = {
    ...validOOS,
    organization: {
      uid: "testorg1000000000000",
      path: [{ uid: "testorg1000000000000", name: "Acme Co", level: "organization" }],
      crms_id: 42,
    },
  };
  assertEquals(OutOfServiceSchema.safeParse(doc).success, true);
});

Deno.test("OutOfServiceSchema accepts a record not yet in effect — units in no bucket", () => {
  const doc = {
    ...validOOS,
    status: "active",
    breakdown: { flagged: 0, away: 0, written_off: 0, returned_to_service: 0, returned_to_supplier: 0 },
    dates: { start: null, start_fs: null, end: null, end_fs: null },
  };
  assertEquals(OutOfServiceSchema.safeParse(doc).success, true);
});

Deno.test("CreateOutOfServiceInput accepts a minimal payload", () => {
  const input = {
    uid_product: "testprod100000000000",
    reason: "damaged" as const,
    quantity: 2,
    dates: { start: "2026-03-01T00:00:00.000-06:00" },
    uuid_session: "9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48",
  };
  assertEquals(CreateOutOfServiceInput.safeParse(input).success, true);
  const { uuid_session: _, ...noSession } = input;
  assertEquals(CreateOutOfServiceInput.safeParse(noSession).success, false, "uuid_session is required");
});

Deno.test("CreateOutOfServiceInput names its order row only with a bookings source (ruling 65a)", () => {
  const input = {
    uid_product: "testprod100000000000",
    reason: "damaged" as const,
    quantity: 1,
    dates: { start: "2026-03-01T00:00:00.000-06:00" },
    uuid_session: "9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48",
  };
  const row = ["9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48", "testprod100000000000"];
  const sources = [{ collection: "bookings" as const, uid: "testordr100000000000:testprod100000000000:9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48" }];
  assertEquals(CreateOutOfServiceInput.safeParse({ ...input, sources, path_source_item: row }).success, true, "a booking-sourced record naming its row");
  assertEquals(CreateOutOfServiceInput.safeParse({ ...input, sources }).success, true, "the row is optional");
  const orphan = CreateOutOfServiceInput.safeParse({ ...input, path_source_item: row });
  assertEquals(orphan.success, false, "a row with no booking names nothing");
  assertEquals(orphan.error?.issues.map((i) => i.path.join(".")), ["path_source_item"]);
  // Off its booking (another leg) is a 400 at the door, as the stored refine would refuse it.
  const offLeg = CreateOutOfServiceInput.safeParse({ ...input, sources, path_source_item: ["0d5e7c3b-2f48-4e57-8a91-9c2f4a106b3d", "testprod100000000000"] });
  assertEquals(offLeg.error?.issues.map((i) => i.path.join(".")), ["path_source_item"]);
});

Deno.test("OutOfServiceSchema: path_source_item is REQUIRED-nullable and on the record's CAUSE booking (ruling 65a D8)", () => {
  const LEG = "9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48";
  const OTHER_LEG = "0d5e7c3b-2f48-4e57-8a91-9c2f4a106b3d";
  const booking = `testorder10000000000:testprod100000000000:${LEG}`;
  const inbound = `testpurch10000000000:testprod100000000000:${LEG}`;
  const issues = (doc: Record<string, unknown>) => OutOfServiceSchema.safeParse(doc).error?.issues.map((i) => i.path.join(".")) ?? [];
  const { path_source_item: _row, ...absent } = validOOS;
  assertEquals(issues(absent), ["path_source_item"], "absent is a writer that forgot");
  assertEquals(issues({ ...validOOS, path_source_item: null }), [], "null names no row");
  const outbound = { ...validOOS, query_by_sources: [`bookings:${booking}`, "orders:testorder10000000000"] };
  assertEquals(issues({ ...outbound, path_source_item: [LEG, "testprod100000000000"] }), []);
  assertEquals(issues({ ...outbound, path_source_item: [LEG, "kit00000000000000000", "testprod100000000000"] }), [], "a component row: the hash is never checked");
  assertEquals(issues({ ...outbound, path_source_item: [OTHER_LEG, "testprod100000000000"] }), ["path_source_item"], "another leg");
  assertEquals(issues({ ...outbound, path_source_item: [LEG, "otherprod00000000000"] }), ["path_source_item"], "another item");
  assertEquals(issues({ ...validOOS, path_source_item: [LEG, "testprod100000000000"] }), ["path_source_item"], "no booking to be on");
  // Received damaged: the cause is the inbound booking. A later settle may append another.
  const received = { ...validOOS, query_by_sources: ["purchases:testpurch10000000000", `bookings:${inbound}`] };
  assertEquals(issues({ ...received, path_source_item: [LEG, "testprod100000000000"] }), []);
  assertEquals(issues({ ...received, path_source_item: [OTHER_LEG, "testprod100000000000"] }), ["path_source_item"]);
  // A customer's loss settled back to the supplier: the outbound booking is the cause, and wins.
  const settled = { ...outbound, query_by_sources: [...outbound.query_by_sources, "purchases:testpurch10000000000", `bookings:testpurch10000000000:testprod100000000000:${OTHER_LEG}`] };
  assertEquals(issues({ ...settled, path_source_item: [LEG, "testprod100000000000"] }), []);
  assertEquals(issues({ ...settled, path_source_item: [OTHER_LEG, "testprod100000000000"] }), ["path_source_item"], "the resolution row is not the cause");
  // Two outbound bookings named: no single cause.
  const two = { ...outbound, query_by_sources: [`bookings:${booking}`, `bookings:testorder10000000000:testprod100000000000:${OTHER_LEG}`] };
  assertEquals(issues({ ...two, path_source_item: [LEG, "testprod100000000000"] }), ["path_source_item"]);
});

Deno.test("CreateOutOfServiceInput: allocations must sum to the quantity", () => {
  const base = {
    uid_product: "testprod100000000000",
    reason: "cleaning" as const,
    quantity: 3,
    dates: {},
    uuid_session: "9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48",
  };
  assertEquals(
    CreateOutOfServiceInput.safeParse({ ...base, allocations: [{ uid_location: "testloc1000000000000", quantity: 3 }] }).success,
    true,
  );
  assertEquals(
    CreateOutOfServiceInput.safeParse({ ...base, allocations: [{ uid_location: "testloc1000000000000", quantity: 2 }] }).success,
    false,
  );
});

Deno.test("OutOfServiceSchema: the breakdown may not place more units than the record holds", () => {
  const doc = { ...validOOS, breakdown: { flagged: 2, away: 1, written_off: 0, returned_to_service: 0, returned_to_supplier: 0 } };
  assertEquals(OutOfServiceSchema.safeParse(doc).success, false);
});

Deno.test("OutOfServiceSchema: returned_to_supplier is REQUIRED in storage — absent refused, stated parses", () => {
  assertEquals(OutOfServiceSchema.safeParse(validOOS).success, true);
  const absent = { ...validOOS, breakdown: { flagged: 2, away: 0, written_off: 0, returned_to_service: 0 } };
  assertEquals(issuePaths(absent), ["breakdown.returned_to_supplier"]);
  const settled = { ...validOOS, breakdown: { flagged: 1, away: 0, written_off: 0, returned_to_service: 0, returned_to_supplier: 1 } };
  assertEquals(OutOfServiceSchema.safeParse(settled).success, true);
  const negative = { ...validOOS, breakdown: { ...validOOS.breakdown, returned_to_supplier: -1 } };
  assertEquals(OutOfServiceSchema.safeParse(negative).success, false);
});

Deno.test("OutOfServiceSchema: the over-placement guard fires when returned_to_supplier is the overflow", () => {
  const supplierOver = { ...validOOS, breakdown: { flagged: 2, away: 0, written_off: 0, returned_to_service: 0, returned_to_supplier: 1 } };
  assertEquals(issuePaths(supplierOver), ["breakdown"]);
});

Deno.test("OutOfServiceSchema: units — returned_to_supplier is a required set, and a stated one is counted", () => {
  const units = { away: [], flagged: [1, 2], returned_to_service: [], returned_to_supplier: [], written_off: [] };
  assertEquals(OutOfServiceSchema.safeParse({ ...validOOS, units }).success, true);
  const { returned_to_supplier: _omitted, ...fourSets } = units;
  assertEquals(OutOfServiceSchema.safeParse({ ...validOOS, units: fourSets }).success, false, "an absent set is refused in storage");
  const settledUnits = { ...units, flagged: [2], returned_to_supplier: [1] };
  const settled = { ...validOOS, breakdown: { flagged: 1, away: 0, written_off: 0, returned_to_service: 0, returned_to_supplier: 1 }, units: settledUnits };
  assertEquals(OutOfServiceSchema.safeParse(settled).success, true);
  // More named than the bucket holds.
  assertEquals(issuePaths({ ...validOOS, units: { ...units, flagged: [2], returned_to_supplier: [1] } }), ["units.returned_to_supplier"]);
  // A unit in two buckets, one of them the new one.
  assertEquals(
    issuePaths({ ...settled, units: { ...settledUnits, flagged: [1] } }).includes("units.returned_to_supplier"),
    true,
  );
});

Deno.test("UpdateOutOfServiceInput: a client built before the bucket sends four keys, and that parses — storage is tightened, not the input", () => {
  const base = { uuid_session: "0199a1f2-3b4c-7d8e-9f01-234567890abc", version: 0 };
  const four = { flagged: 1, away: 0, written_off: 0, returned_to_service: 0 };
  assertEquals(UpdateOutOfServiceInput.safeParse({ ...base, breakdown: four }).success, true);
  const fourSets = { away: [], flagged: [1], returned_to_service: [], written_off: [] };
  assertEquals(UpdateOutOfServiceInput.safeParse({ ...base, breakdown: four, units: fourSets }).success, true);
  // The stated 0 and the absent key are the same request.
  const parsed = UpdateOutOfServiceInput.safeParse({ ...base, breakdown: { ...four, returned_to_supplier: 0 } });
  assertEquals(parsed.success, true);
  // Over-placement is still caught with the key absent: undefined in a raw sum is NaN.
  const over = UpdateOutOfServiceInput.safeParse({ ...base, breakdown: { flagged: 2, away: 1, written_off: 0, returned_to_service: 0 }, units: { away: [], flagged: [1, 2, 3, 4], returned_to_service: [], written_off: [] } });
  assertEquals(over.success, false);
});

Deno.test("OutOfServiceSchema: uid_destination mirrors destination", () => {
  const destination = { uid: "testdest100000000000", address: null };
  assertEquals(
    OutOfServiceSchema.safeParse({ ...validOOS, destination, uid_destination: "testdest100000000000" }).success,
    true,
  );
  assertEquals(OutOfServiceSchema.safeParse({ ...validOOS, destination, uid_destination: null }).success, false);
});

Deno.test("OutOfServiceSchema: product is REQUIRED, and uid_product mirrors product.uid", () => {
  const { product, ...withoutProduct } = validOOS;
  assertEquals(OutOfServiceSchema.safeParse(validOOS).success, true);
  assertEquals(issuePaths(withoutProduct), ["product"]);
  assertEquals(issuePaths({ ...validOOS, product: { ...product, uid: "testprod200000000000" } }), ["uid_product"]);
  assertEquals(issuePaths({ ...validOOS, product: { ...product, name: "" } }), ["product.name"]);
});

Deno.test("OutOfServiceSchema refuses the retired card-status buckets", () => {
  const doc = {
    ...validOOS,
    breakdown: { draft: 0, planned: 0, active: 2, blocked: 0, written_off: 0, returned_to_service: 0 },
  };
  assertEquals(OutOfServiceSchema.safeParse(doc).success, false);
});

Deno.test("UpdateOutOfServiceInput requires version", () => {
  const session = "9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48";
  const ok = UpdateOutOfServiceInput.safeParse({ status: "canceled", version: 1, uuid_session: session });
  assertEquals(ok.success, true);
  const missingVersion = UpdateOutOfServiceInput.safeParse({ status: "canceled", uuid_session: session });
  assertEquals(missingVersion.success, false);
  const missingSession = UpdateOutOfServiceInput.safeParse({ status: "canceled", version: 1 });
  assertEquals(missingSession.success, false);
});

Deno.test("UpdateOutOfServiceInput: a reason edit is a flag reason only", () => {
  const session = "9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48";
  assertEquals(UpdateOutOfServiceInput.safeParse({ reason: "cleaning", version: 1, uuid_session: session }).success, true);
  assertEquals(
    UpdateOutOfServiceInput.safeParse({ reason: "lost", version: 1, uuid_session: session }).success,
    false,
    "lost is a PLACE change, not a reason edit",
  );
  assertEquals(
    UpdateOutOfServiceInput.safeParse({ status: "active", version: 1, uuid_session: session }).success,
    false,
    "only canceled is client-settable",
  );
});

Deno.test("OOS destination input: { kind: uid } or { kind: address }, or null to clear", () => {
  const base = {
    uid_product: "testprod100000000000",
    reason: "damaged" as const,
    quantity: 1,
    dates: {},
    uuid_session: "9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48",
  };
  const address = {
    city: "Chicago",
    country_name: "United States",
    full: "1 Vendor Way, Chicago, IL 60601",
    name: "1 Vendor Way",
    postcode: "60601",
    region: "IL",
    street: "1 Vendor Way",
  };
  const parse = (destination: unknown) => CreateOutOfServiceInput.safeParse({ ...base, destination }).success;
  assertEquals(parse({ kind: "uid", uid: "testdest100000000000" }), true, "an existing destination");
  assertEquals(parse({ kind: "address", address }), true, "a new address the server resolves");
  assertEquals(parse(null), true, "null clears");
  assertEquals(parse({ uid: "testdest100000000000" }), false, "the discriminator is required");
  assertEquals(parse({ kind: "uid", uid: "testdest100000000000", address }), false, "one arm's keys only");
  assertEquals(parse({ kind: "address", address: null }), false, "the address arm refuses null");
  assertEquals(
    UpdateOutOfServiceInput.safeParse({ uuid_session: base.uuid_session, version: 1, destination: { kind: "address", address } }).success,
    true,
    "update takes the same union",
  );
});


// ── C18: owners and where a unit was found (rulings 225, 322, 324, 327, 328) ──

const LEG = "33333333-3333-4333-8333-333333333333";
const PROD = "testprod100000000000";
const ORDER = "testorder10000000000";
const PO101 = "testpurch10100000000";
const PO102 = "testpurch10200000000";
const hireOf = (purchase: string) => ({ uid_booking: `${purchase}:${PROD}:${LEG}`, path_source_item: [LEG, PROD] });

Deno.test("OutOfServiceSchema: split_from is always stated, takes either form of record id, and never names the record itself", () => {
  const { split_from: _s, ...absent } = validOOS;
  assertEquals(issuePaths(absent), ["split_from"]);
  // A mark's record is named by its movement, so a split of a split names both forms.
  const marked = `8f14e45f-ceea-467f-a8c1-0123456789ab|mark_damaged|${validOOS.uid_product}`;
  assertEquals(issuePaths({ ...validOOS, split_from: [marked, "splitOriginal0000001"] }), []);
  assertEquals(issuePaths({ ...validOOS, split_from: ["not an id"] }), ["split_from.0"]);
  assertEquals(issuePaths({ ...validOOS, split_from: [marked, validOOS.uid] }), ["split_from"]);
});

Deno.test("OutOfServiceSchema: found_during is required-nullable, mirrored, and never a document sources[] names", () => {
  const found = { source: { collection: "orders", uid: ORDER }, path_source_item: [LEG, PROD] };
  const { found_during: _f, ...absent } = validOOS;
  assertEquals(issuePaths(absent), ["found_during"]);
  assertEquals(issuePaths({ ...validOOS, found_during: found, query_by_found_during: `orders:${ORDER}` }), []);
  assertEquals(issuePaths({ ...validOOS, found_during: found }), ["query_by_found_during"]);
  assertEquals(issuePaths({ ...validOOS, query_by_found_during: `orders:${ORDER}` }), ["query_by_found_during"]);
  // Ruling 322: an owned unit's record never names its purchase in sources[], or its vendor is expected to bill for it.
  const owned = { ...validOOS, found_during: { ...found, source: { collection: "purchases", uid: PO101 } }, query_by_found_during: `purchases:${PO101}` };
  assertEquals(issuePaths(owned), []);
  assertEquals(issuePaths({ ...owned, query_by_sources: [`purchases:${PO101}`] }), ["found_during"]);
  assertEquals(issuePaths({ ...owned, found_during: { ...found, source: { collection: "invoices", uid: PO101 } } })[0], "found_during.source.collection");
});

Deno.test("OutOfServiceSchema: a custom rental line's record names its own uid, and its movements parse (ruling 328)", () => {
  const custom = "custom-44444444-4444-4444-8444-444444444444";
  assertEquals(issuePaths({ ...validOOS, uid_product: custom, product: { uid: custom, name: "Crane mat" } }), []);
  assertEquals(issuePaths({ ...validOOS, uid_product: "nope", product: { uid: "nope", name: "X" } }).sort(), ["product.uid", "uid_product"]);
  assertEquals(MovementId.safeParse(`${LEG}|write_off|${custom}`).success, true);
  assertEquals(MovementId.safeParse(`${LEG}|write_off|custom-nope`).success, false);
});

Deno.test("UpdateOutOfServiceInput: hire names the owner, null is CFS's, absent is no change, and the old picker is refused", () => {
  const base = { uuid_session: "0199a1f2-3b4c-7d8e-9f01-234567890abc", version: 0 };
  const paths = (input: Record<string, unknown>) => {
    const r = UpdateOutOfServiceInput.safeParse({ ...base, ...input });
    return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
  };
  assertEquals(paths({}), []);
  assertEquals(paths({ hire: hireOf(PO101) }), []);
  assertEquals(UpdateOutOfServiceInput.parse({ ...base, hire: null }).hire, null);
  assertEquals(paths({ hire: { ...hireOf(PO101), path_source_item: [LEG, "anotherprod000000000"] } }), ["hire.path_source_item"]);
  assertEquals(paths({ uid_purchase: PO101 }), ["uid_purchase"]);
  assertEquals(paths({ path_source_item: [LEG, PROD] }), ["path_source_item"]);
});

Deno.test("hires: 3 damaged, 1 CFS's and 2 on PO-101, on an order's mark and on a new record (ruling 324)", () => {
  const share = { ...hireOf(PO101), quantity: 2 };
  const mark = (over: Record<string, unknown>) => {
    const r = BookingAction.safeParse({ transition: "held_to_damaged", quantity: 3, path_source_item: [LEG, PROD], ...over });
    return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
  };
  assertEquals(mark({ hires: [share] }), []);
  assertEquals(mark({ hires: [] }), [], "all CFS's");
  assertEquals(mark({}), [], "the api refuses it where it is needed");
  assertEquals(mark({ hires: [share, { ...hireOf(PO102), quantity: 1 }] }), []);
  assertEquals(mark({ hires: [share, { ...hireOf(PO102), quantity: 2 }] }), ["hires"], "4 of 3");
  assertEquals(mark({ hires: [share, { ...share, quantity: 1 }] }), ["hires"], "one row twice");
  assertEquals(mark({ hires: [share], units: [1, 2, 3] }), ["hires"], "numbered units say whose they are");
  assertEquals(mark({ transition: "held_to_ended", hires: [] }), ["hires"], "only a mark");
  assertEquals(mark({ transition: "ended_to_cleaning", hires: [share] }), []);
  const create = (hires: unknown) =>
    CreateOutOfServiceInput.safeParse({ uid_product: PROD, reason: "damaged", quantity: 3, dates: {}, uuid_session: "0199a1f2-3b4c-7d8e-9f01-234567890abc", hires }).success;
  assertEquals([create([share]), create([{ ...share, quantity: 4 }])], [true, false]);
});

const ownable = (sources: Array<[DocSourceType["collection"], string]>, over: Partial<Parameters<typeof planOwnerChange>[0]["record"]> = {}) => ({
  uid: "testoos1000000000000",
  uid_product: PROD,
  number: 7,
  reason: "damaged" as const,
  status: "active" as const,
  quantity: 3,
  breakdown: { flagged: 2, away: 0, written_off: 0, returned_to_service: 1, returned_to_supplier: 0 },
  units: null,
  sources: sources.map(([collection, uid]) => ({ collection, uid })),
  path_source_item: [LEG, PROD],
  ...over,
});
const orderBooking = `${ORDER}:${PROD}:${LEG}`;
const onHire = (purchase: string): Array<[DocSourceType["collection"], string]> => [["bookings", hireOf(purchase).uid_booking], ["purchases", purchase]];
const fromOrder: Array<[DocSourceType["collection"], string]> = [["bookings", orderBooking], ["orders", ORDER]];
const change = { held: 5, billed: 0, unrecovered: false };

Deno.test("planOwnerChange: an order's damage moves from CFS to PO-101 to PO-102, the order untouched (ruling 327)", () => {
  const toHire = planOwnerChange({ ...change, record: ownable(fromOrder), hire: hireOf(PO101) });
  assert(toHire.ok);
  // 3 on the record, 1 already back in service: the 2 open ones move and the record splits.
  assertEquals([toHire.quantity, toHire.split, toHire.settles], [2, true, false]);
  assertEquals(toHire.steps, [{ ...hireOf(PO101), transition: "held_to_damaged", quantity: 2 }]);
  assertEquals(toHire.query_by_sources, [`bookings:${orderBooking}`, `orders:${ORDER}`, `bookings:${hireOf(PO101).uid_booking}`, `purchases:${PO101}`]);
  const across = planOwnerChange({ ...change, record: ownable([...fromOrder, ...onHire(PO101)]), hire: hireOf(PO102) });
  assert(across.ok);
  assertEquals(across.steps.map((s) => [s.uid_booking, s.transition]), [
    [hireOf(PO101).uid_booking, "damaged_to_held"],
    [hireOf(PO102).uid_booking, "held_to_damaged"],
  ]);
  assertEquals(recordBookingSources(across.query_by_sources), { outbound: [orderBooking], inbound: [hireOf(PO102).uid_booking] });
  assert(!across.query_by_sources.includes(`purchases:${PO101}`), "both of the old hire's keys go");
  assertEquals(across.path_source_item, [LEG, PROD], "the order's row is the cause");
  assertEquals(recordHire(across.query_by_sources), hireOf(PO102).uid_booking);
});

Deno.test("planOwnerChange: a record born on a receipt takes the hire's row, or none for CFS's, and still parses", () => {
  const record = ownable(onHire(PO101));
  const cfs = planOwnerChange({ ...change, record, hire: null });
  assert(cfs.ok);
  assertEquals([cfs.sources, cfs.path_source_item], [[], null]);
  assertEquals(cfs.steps, [{ uid_booking: hireOf(PO101).uid_booking, transition: "damaged_to_held", quantity: 2, path_source_item: null }]);
  const other = planOwnerChange({ ...change, record, hire: hireOf(PO102) });
  assert(other.ok);
  for (const p of [cfs, other]) {
    assertEquals(issuePaths({ ...validOOS, sources: p.sources, query_by_sources: p.query_by_sources, path_source_item: p.path_source_item }), []);
  }
});

Deno.test("planOwnerChange: an unrecovered unit given to a hire settles it in the same save (ruling 344)", () => {
  const lost = ownable(fromOrder, { reason: "lost", quantity: 1, breakdown: { flagged: 0, away: 1, written_off: 0, returned_to_service: 0, returned_to_supplier: 0 } });
  const plan = planOwnerChange({ ...change, record: lost, hire: hireOf(PO101), unrecovered: true });
  assert(plan.ok);
  assertEquals([plan.settles, plan.steps.map((s) => s.transition)], [true, ["held_to_lost", "lost_to_lost_unrecovered"]]);
});

Deno.test("planOwnerChange: every refusal", () => {
  const why = (over: Partial<Parameters<typeof planOwnerChange>[0]>) => {
    const p = planOwnerChange({ ...change, record: ownable(fromOrder), hire: hireOf(PO101), ...over });
    return p.ok ? "" : p.message.replace(/^.*#7: /, "");
  };
  assertEquals(why({}), "");
  assertEquals(why({ billed: 1 }), "1 unit(s) of it are on a supplier's bill.");
  assertEquals(why({ held: 1 }), "that hire has 1 in stock, not the 2 this record holds.");
  assertEquals(why({ hire: null }), "its units are already CFS's.");
  assertEquals(why({ record: ownable([...fromOrder, ...onHire(PO101)]) }), "its units are already on that hire.");
  assertEquals(why({ hire: { uid_booking: `${PO101}:anotherprod000000000:${LEG}`, path_source_item: [LEG, "anotherprod000000000"] } }), "that hire is of another product.");
  assertEquals(why({ record: ownable(fromOrder, { status: "complete" }) }), "none of its units is still out of service.");
  assert(why({ record: ownable(fromOrder, { units: { away: [], flagged: [1, 2], returned_to_service: [3], written_off: [], returned_to_supplier: [] } }) }).startsWith("its units are named by number"));
  assert(why({ record: ownable(onHire(PO102), { uid: `${LEG}|receive_flag|${hireOf(PO102).uid_booking}` }) }).startsWith("its units were received damaged"));
});

Deno.test("ownedMarkOffers: a bought line's marks, capped at received less open marks and the shelf (ruling 322)", () => {
  const line = { type: "sale" as const, uid_purchase: PO101, path: [LEG, PROD], received: 4 };
  const marked = (open: number, path = [LEG, PROD], uid = PO101) => ({
    status: "active" as const,
    quantity: open + 1,
    breakdown: { flagged: open, away: 0, written_off: 0, returned_to_service: 1, returned_to_supplier: 0 },
    found_during: { source: { collection: "purchases" as const, uid }, path_source_item: path },
  });
  const max = (records: ReturnType<typeof marked>[], shelf: number) => ownedMarkOffers(line, records, shelf).map((o) => [o.reason, o.max]);
  const all = (n: number) => ["lost", "damaged", "cleaning", "maintenance"].map((r) => [r, n]);
  assertEquals(max([], 10), all(4));
  assertEquals(max([marked(1)], 10), all(3), "1 marked from the line and still open; the 1 back in service does not count");
  assertEquals(max([marked(1, [LEG, "x"]), marked(1, [LEG, PROD], PO102)], 10), all(4), "another row's marks are not this one's");
  assertEquals(max([], 2), all(2));
  assertEquals(max([marked(4)], 10), []);
  // A hired line's marks are its booking's own steps.
  assertEquals(ownedMarkOffers({ ...line, type: "rental" }, [], 10), []);
});
