import { assert, assertEquals } from "@std/assert";
import { fdwPrice, fixedPrice } from "./helpers/formulas.ts";
import { getInitialValues } from "../src/schemas/initial.ts";
import { CreateOrderInput, Discount, DiscountInput, DocDestination, EXCHANGE_DISPOSITIONS, isLineItem, ItemPrice, OrderDocDates, OrderDocItem, type OrderDocItemType, OrderDocItemPrice, OrderItem, OrderSchema, UpdateOrderInput } from "../src/schemas/order.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";
import { orderLine as seededOrderLine, orderLineInput } from "./helpers/lines.ts";

// `uid_thread` is a branded `ThreadId`; the schema walk seeds string leaves as
// `""`, which it rejects. Supply a real id, as every prod doc carries one.
const orderBase = { ...getInitialValues(OrderSchema), uid_thread: "testthread0000000001" } as Record<string, unknown>;
const totalsBase = orderBase.totals as Record<string, unknown>;
const datesBase = getInitialValues(OrderDocDates) as Record<string, unknown>;
const destBase = getInitialValues(DocDestination) as Record<string, unknown>;
// The form seed names no formula (a formula is a document, ruling 8), so a stored
// line's base price takes the Five-day week fixture at $0 — money 0, counts 5/5.
const priceBase = { ...getInitialValues(OrderDocItemPrice), ...fdwPrice(0, 5) } as Record<string, unknown>;

/**
 * A minimal VALID stored line item, for the `OrderSchema` / `OrderDocItem` cases
 * below. Each case overrides exactly the field it is about, so the ONLY invalid
 * thing in the payload is the thing under test.
 *
 * That property used to be implicit and W5 broke it: making `price` and
 * `stock_method` required turned every negative fixture that omitted them into a
 * test passing for the wrong reason — "rejects a float `chargeable_days`" would
 * have gone green on a missing `stock_method` and never reached the price at all.
 *
 * `stock_method: "none"` is the default because it is the one value that needs no
 * `price.replacement`, which keeps a case about anything else minimal.
 */
const docLine = (over: Record<string, unknown> = {}) => ({
  // Every key stated by the shared seed (ruling 204); the case's own keys below.
  ...seededOrderLine({
    uid: "testprod100000000000",
    type: "rental",
    name: "Camera",
    description: "",
    quantity: 1,
    stock_method: "none",
    zero_priced: null,
    uid_tax_class: "TaxC1assDefau1tAAAAA",
    ledger_account: 4000,
    uid_tracking_category: null,
    price: { ...fdwPrice(0, 5), replacement_cents: null },
    path: [],
  }),
  ...over,
});

const validDates = {
  delivery_start: "2026-03-01T00:00:00Z",
  delivery_end: "2026-03-01T00:00:00Z",
  collection_start: "2026-03-10T00:00:00Z",
  collection_end: "2026-03-10T00:00:00Z",
  charge_windows: [{ start: "2026-03-01T00:00:00Z", end: "2026-03-10T00:00:00Z" }],
};

const validDocDates = {
  ...datesBase,
  delivery_start: "2026-03-01T00:00:00Z",
  delivery_start_fs: mockTimestamp,
  delivery_end: "2026-03-01T00:00:00Z",
  delivery_end_fs: mockTimestamp,
  collection_start: "2026-03-10T00:00:00Z",
  collection_start_fs: mockTimestamp,
  collection_end: "2026-03-10T00:00:00Z",
  collection_end_fs: mockTimestamp,
  days_active: 7,
  charge_windows: [{ start: "2026-03-01T00:00:00Z", end: "2026-03-10T00:00:00Z" }],
};

// Each destination now owns its own full date range (delivery/collection +
// optional charge override). There is no order-level `dates` anymore.
const validDestination = {
  dates: validDates,
  delivery: { uid: "testdest100000000000" },
  collection: { uid: "testdest200000000000" },
  // Required on the input since api-cloudrun#1154 — a writer default was the
  // same "we deliver" hole the stored tightening closed.
  customer_collecting: false,
  customer_returning: false,
};

const validDocDestination = {
  ...destBase,
  // The pair's identity IS its destination divider's uid, and `getInitialValues`
  // seeds a FORM field rather than a valid one — so a required `z.uuid()` has to
  // be stated here or every case below fails on the fixture instead of on the
  // thing it is about.
  uid: "11111111-1111-4111-8111-111111111111",
  dates: validDocDates,
  // The seed's `collection` is `null` (the leg is nullable since api-cloudrun#1154),
  // but these dates describe a collection — so the pair states the leg they describe.
  collection: destBase.delivery,
  customer_returning: false,
};

// ── CreateOrderInput ─────────────────────────────────────────────

Deno.test("CreateOrderInput validates a complete input", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [validDestination],
    items: [
      INPUT_DIVIDER,
      inputLine({ name: "Camera", quantity: 2, path: ["dest1000000000000000"] }),
    ],
    subject: "Film shoot",
  };
  assertEquals(CreateOrderInput.safeParse(input).success, true);
});

Deno.test("CreateOrderInput: a new order starts in a plan status — never active, complete or canceled (G5)", () => {
  const input = (status: string) => ({
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status,
    destinations: [validDestination],
    items: [
      INPUT_DIVIDER,
      inputLine({ name: "Camera", quantity: 2, path: ["dest1000000000000000"] }),
    ],
    subject: "Film shoot",
  });
  for (const status of ["draft", "quoted", "committed"]) assertEquals(CreateOrderInput.safeParse(input(status)).success, true, status);
  for (const status of ["active", "complete", "canceled"]) assertEquals(CreateOrderInput.safeParse(input(status)).success, false, status);
});

Deno.test("CreateOrderInput rejects empty destinations", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [],
  };
  assertEquals(CreateOrderInput.safeParse(input).success, false);
});

Deno.test("CreateOrderInput rejects invalid status", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "invalid",
    destinations: [validDestination],
  };
  assertEquals(CreateOrderInput.safeParse(input).success, false);
});

// 🔴 This arm used to assert that a bad `tax_profile` was REJECTED. The field
// left the input at api-cloudrun#596 item 2, and the replacement is not a
// deletion: `CreateOrderInput` is a `z.object`, not a `z.strictObject`, so a
// client still sending the enum is accepted and the key is STRIPPED. That is
// what makes the removal a non-breaking one — a manager built against the old
// schema keeps creating orders — and it is worth an arm, because the same
// payload against a strict object would 400 every legacy client at once.
Deno.test("CreateOrderInput IGNORES a legacy tax_profile — accepted, then stripped", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [validDestination],
  };
  const result = CreateOrderInput.safeParse(input);
  assertEquals(result.success, true);
  assertEquals("tax_profile" in (result.data ?? {}), false);

  // Even a value the enum never held. Nothing validates it because nothing
  // reads it — the jurisdiction lives on `destinations[i].jurisdiction`.
  assertEquals(
    CreateOrderInput.safeParse({ ...input, tax_profile: "invalid" }).success,
    true,
  );
});

Deno.test("CreateOrderInput strips extra properties on destination dates", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [{ ...validDestination, dates: { ...validDates, extra_field: "nope" } }],
  };
  const result = CreateOrderInput.safeParse(input);
  assertEquals(result.success, true);
  if (result.success) {
    assertEquals("extra_field" in result.data.destinations[0].dates, false);
  }
});

Deno.test("CreateOrderInput strips extra properties on destination endpoint", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [{
      dates: validDates,
      delivery: { uid: "testdest100000000000", bonus: true },
      collection: { uid: "testdest200000000000" },
      customer_collecting: false,
      customer_returning: false,
    }],
  };
  const result = CreateOrderInput.safeParse(input);
  assertEquals(result.success, true);
  if (result.success) {
    assertEquals("bonus" in result.data.destinations[0].delivery!, false);
  }
});

Deno.test("CreateOrderInput accepts destination with null contact", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [{
      dates: validDates,
      delivery: { uid: "testdest100000000000", contact: null },
      collection: { uid: "testdest200000000000" },
      customer_collecting: false,
      customer_returning: false,
    }],
  };
  assertEquals(CreateOrderInput.safeParse(input).success, true);
});

Deno.test("CreateOrderInput accepts destination with complete contact", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [{
      dates: validDates,
      delivery: { uid: "testdest100000000000", contact: { uid: "testcontact100000000", first_name: "Jane", last_name: "Doe", name: "Jane Doe", phones: ["+13125550100"] } },
      collection: { uid: "testdest200000000000" },
      customer_collecting: false,
      customer_returning: false,
    }],
  };
  assertEquals(CreateOrderInput.safeParse(input).success, true);
});

Deno.test("CreateOrderInput rejects destination contact missing first_name", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [{
      dates: validDates,
      delivery: { uid: "testdest100000000000", contact: { uid: "testcontact100000000" } },
      collection: { uid: "testdest200000000000" },
    }],
  };
  assertEquals(CreateOrderInput.safeParse(input).success, false);
});

Deno.test("CreateOrderInput rejects destination contact missing uid", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [{
      dates: validDates,
      delivery: { uid: "testdest100000000000", contact: { name: "Jane" } },
      collection: { uid: "testdest200000000000" },
    }],
  };
  assertEquals(CreateOrderInput.safeParse(input).success, false);
});

Deno.test("CreateOrderInput accepts per-pair customer_collecting/returning", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [
      { ...validDestination, customer_collecting: true, customer_returning: false },
      { ...validDestination, customer_collecting: false, customer_returning: true },
    ],
  };
  assertEquals(CreateOrderInput.safeParse(input).success, true);
});

Deno.test("CreateOrderInput PRESERVES a destination pair's uid — it used to be stripped", () => {
  // 🔴 The boundary half of the pair-uid model. `Destination` is `z.object`, so
  // until this field was declared a client-sent `uid` was silently dropped here
  // and the server had nothing to join on but `divider.uid_delivery` — which is
  // the field the contract step deletes. The manager has minted the correct
  // value since `buildDestinationPairWithDivider` landed and ships the whole
  // pair; this is what stops it being thrown away.
  const dividerUid = "11111111-1111-4111-8111-111111111111";
  const result = CreateOrderInput.safeParse({
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [{ ...validDestination, uid: dividerUid }],
  });
  assertEquals(result.success, true);
  if (result.success) assertEquals(result.data.destinations?.[0].uid, dividerUid);
});

Deno.test("CreateOrderInput still accepts a destination pair with NO uid", () => {
  // The widening never rejects what was previously valid: a caller that states
  // nothing falls to the endpoint derivation, which is every caller today.
  const result = CreateOrderInput.safeParse({
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [validDestination],
  });
  assertEquals(result.success, true);
  if (result.success) assertEquals(result.data.destinations?.[0].uid, undefined);
});

Deno.test("a destination pair's uid REFUSES a destinations doc id", () => {
  // ⚠️ Typed `z.uuid()`, matching the stored pair and the divider arm it names —
  // deliberately not `ItemUid`, which also admits a 20-char `FirestoreId`.
  // Accepting one would let a caller state the very `destinations/{uid}` value
  // the identity exists to stop being the join.
  const result = CreateOrderInput.safeParse({
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [{ ...validDestination, uid: "notauuidatall0000000" }],
  });
  assertEquals(result.success, false);
});

/**
 * 🔴 **This arm asserted the OPPOSITE until 2026-09-08, and the reversal is the
 * point.** It read "DocDestination defaults customer_collecting/returning to
 * false" and passed a pair with neither flag.
 *
 * That default never reached Firestore: `validateBeforeWrite` discards
 * `result.data` and writes the RAW doc, so its one effect was to let a writer
 * omit the field and pass validation. An absent flag then reads as `false`
 * everywhere downstream — *"we deliver"* — which is the answer that sends a
 * crew to an address.
 *
 * ⚠️ Both polarities are asserted. "The parse fails" alone would also pass
 * against a schema that had broken some other way, so the arm below it supplies
 * the pair explicitly and requires success.
 */
Deno.test("DocDestination REFUSES a pair that omits customer_collecting/returning", () => {
  const withoutFlags = {
    uid: "11111111-1111-4111-8111-111111111111",
    dates: validDocDates,
    delivery: { uid: null, address: null, instructions: null, contact: null },
    collection: { uid: null, address: null, instructions: null, contact: null },
    // Stated for the same reason the dates above are: `exchange` is
    // required-nullable, so omitting it would add a THIRD issue and the
    // assertion below would pass for the wrong reason. The subject is the flags.
    exchange: null,
  };
  const refused = DocDestination.safeParse(withoutFlags);
  assertEquals(refused.success, false, "an omitted flag must not parse to `false`");
  assertEquals(
    refused.success === false &&
      refused.error.issues.map((i) => i.path.join(".")).sort(),
    ["customer_collecting", "customer_returning"],
    "and BOTH are named, so a writer is told what to stamp",
  );

  const stamped = DocDestination.safeParse({
    ...withoutFlags,
    customer_collecting: false,
    customer_returning: false,
  });
  assertEquals(stamped.success, true);
  if (stamped.success) {
    assertEquals(stamped.data.customer_collecting, false);
    assertEquals(stamped.data.customer_returning, false);
  }
});

/**
 * ⭐ **The form seed is UNCHANGED by that removal, and this is what says so.**
 * `getInitialValues` falls through to `case "boolean": return false`, so
 * dropping the `.default(false)` needed no `.meta({ initial })` beside it — the
 * type-derived zero was already the right seed. The five
 * `z.boolean().default(true)` fields needed one precisely because theirs was
 * not (`schemas/initial.ts`).
 */
Deno.test("getInitialValues seeds collecting false, and a null collection leg with a null flag", () => {
  // ⚠️ Since api-cloudrun#1154 `collection` and `customer_returning` are both
  // nullable, and a nullable's type-zero is `null` — so the seed is a pair that
  // collects nothing, which `checkCollectionFlag` accepts. Measured: no consumer
  // seeds a pair from `getInitialValues(DocDestination)` (the manager builds pairs
  // with `buildDestinationPairWithDivider` and states both flags).
  const seed = getInitialValues(DocDestination) as Record<string, unknown>;
  assertEquals(seed.customer_collecting, false);
  assertEquals(seed.collection, null);
  assertEquals(seed.customer_returning, null);
});

Deno.test("CreateOrderInput rejects invalid item inclusion_type", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [validDestination],
    items: [
      INPUT_DIVIDER,
      inputLine({ path: ["dest1000000000000000"], inclusion_type: "invalid" }),
    ],
  };
  assertEquals(CreateOrderInput.safeParse(input).success, false);
});

Deno.test("CreateOrderInput accepts null inclusion_type", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [validDestination],
    items: [
      INPUT_DIVIDER,
      inputLine({ path: ["dest1000000000000000"], inclusion_type: null }),
    ],
  };
  assertEquals(CreateOrderInput.safeParse(input).success, true);
});

Deno.test("CreateOrderInput rejects a fractional item rate", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [validDestination],
    items: [
      INPUT_DIVIDER,
      inputLine({ path: ["dest1000000000000000"], price: { rates: [{ rate_key: "week", amount_cents: 0.5 }] } }),
    ],
  };
  assertEquals(CreateOrderInput.safeParse(input).success, false);
});

Deno.test("CreateOrderInput rejects invalid item discount type", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [validDestination],
    items: [
      INPUT_DIVIDER,
      inputLine({ path: ["dest1000000000000000"], price: { discount: { rate: 10, type: "invalid" } } }),
    ],
  };
  assertEquals(CreateOrderInput.safeParse(input).success, false);
});

Deno.test("CreateOrderInput accepts item with discount and taxes", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [validDestination],
    items: [
      INPUT_DIVIDER,
      inputLine({
        price: {
          ...fdwPrice(10000, 5),
          discount: { rate: 20, type: "percent" },
          // A derived key (ruling 204 Q3): stripped, never read.
          taxes: [{ uid: "testchirentaltax0000" }],
        },
      }),
    ],
  };
  assertEquals(CreateOrderInput.safeParse(input).success, true);
});

Deno.test("CreateOrderInput accepts item with null discount", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [validDestination],
    items: [
      INPUT_DIVIDER,
      inputLine({ path: ["dest1000000000000000"], price: { discount: null } }),
    ],
  };
  assertEquals(CreateOrderInput.safeParse(input).success, true);
});

Deno.test("CreateOrderInput rejects float quantity on items", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [validDestination],
    items: [
      INPUT_DIVIDER,
      inputLine({ path: ["dest1000000000000000"], quantity: 1.5 }),
    ],
  };
  assertEquals(CreateOrderInput.safeParse(input).success, false);
});

Deno.test("CreateOrderInput rejects items not starting with destination", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [validDestination],
    items: [{ uid: "testitem100000000000", type: "rental", path: [], name: "Camera" }],
  };
  assertEquals(CreateOrderInput.safeParse(input).success, false);
});

Deno.test("CreateOrderInput REFUSES an explicit empty items array — and accepts it absent", () => {
  // api-cloudrun#1154: an order is born with its divider. Absent means "seed it";
  // `[]` means "an order with no divider", which the stored schema refuses.
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [validDestination],
  };
  assertEquals(CreateOrderInput.safeParse({ ...input, items: [] }).success, false);
  assertEquals(CreateOrderInput.safeParse(input).success, true);
});

Deno.test("CreateOrderInput rejects items without type", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [validDestination],
    items: [{ uid: "testitem100000000000", path: [], name: "Camera" }],
  };
  assertEquals(CreateOrderInput.safeParse(input).success, false);
});

Deno.test("CreateOrderInput rejects items without path", () => {
  const input = {
    uid: "testorder10000000000",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    destinations: [validDestination],
    items: [{ uid: "dest1000000000000000", type: "destination", name: "Chicago" }],
  };
  assertEquals(CreateOrderInput.safeParse(input).success, false);
});

// ── UpdateOrderInput ─────────────────────────────────────────────

Deno.test("UpdateOrderInput accepts partial update", () => {
  const input = { status: "active", version: 1 };
  assertEquals(UpdateOrderInput.safeParse(input).success, true);
});

Deno.test("UpdateOrderInput rejects missing version", () => {
  assertEquals(UpdateOrderInput.safeParse({}).success, false);
});

/** A destination divider as a client sends it: every key stated (ruling 204 Q7). */
const INPUT_DIVIDER = { uid: "dest1000000000000000", type: "destination", name: "Chicago", description: "", path: [] };

/**
 * A line as a client sends it: the shared seed (every key stated, ruling 204),
 * this file's defaults, then the case's own keys — `price` merged over the
 * seeded price, so a case naming one price key still states the rest. Untyped
 * overrides on purpose: a negative case states a value the schema must refuse.
 */
const inputLine = (over: Record<string, unknown> = {}) => {
  const base = orderLineInput({ uid: "testitem100000000000", type: "rental", name: "Camera", quantity: 2, path: ["dest1000000000000000"] });
  const price = over.price;
  return { ...base, ...over, price: { ...base.price, ...(typeof price === "object" && price !== null ? price : {}) } };
};

// ── OrderSchema (document) ───────────────────────────────────────

/** The destination divider answering `validDocDestination`. */
const DOC_DIVIDER = {
  uid: "11111111-1111-4111-8111-111111111111",
  type: "destination",
  name: "Chicago",
  description: "",
  path: ["11111111-1111-4111-8111-111111111111"],
};

const minimalDoc = {
  ...orderBase,
  uid: "testorder10000000000",
  number: 1001,
  status: "draft",
  counterparty: {
    uid: null,
    // Required since core#77. A stored snapshot always carries the frozen
    // chain — `buildOrganizationSnapshot` writes `path: org.path` and
    // `Organization.path` is itself required — so a fixture without one is not
    // a document any writer can produce. ⚠️ Note the deliberate asymmetry with
    // `uid: null` beside it: this is the SNAPSHOT, which has no refinement tying
    // the two together, and a fixture that is not a real customer still has to
    // be a parseable document.
    path: [{ uid: "testorg1000000000000", name: "Test Acme Corp", derived: false }],
    xero_id: null,
    // Required since api-cloudrun#489 — a stored snapshot always carries the
    // customer's profile, so a fixture without one is not a document any writer
    // can produce.
  },
  destinations: [validDocDestination],
  // `items.min(1)`, led by the divider that answers the one pair (api-cloudrun#1154).
  items: [DOC_DIVIDER],
  totals: {
    ...totalsBase,
    subtotal_cents: 10000,
    subtotal_discounted_cents: 10000,
    total_cents: 10000,
  },
  created_at: mockTimestamp,
  updated_at: mockTimestamp,
};

Deno.test("OrderSchema validates a minimal document", () => {
  assertEquals(OrderSchema.safeParse(minimalDoc).success, true);
});

Deno.test("OrderSchema validates a complete document", () => {
  const doc = {
    ...minimalDoc,
    items: [
      {
        uid: "11111111-1111-4111-8111-111111111111",
        type: "destination",
        name: "Test Chicago Office",
        description: "",
        path: [],
      },
      {
        uid: "550e8400-e29b-41d4-a716-446655440001",
        type: "group",
        name: "Test Lighting",
        description: "",
        path: ["11111111-1111-4111-8111-111111111111"],
      },
      docLine({
        uid: "testprod100000000000",
        type: "rental",
        name: "Camera",
        description: "",
        path: ["11111111-1111-4111-8111-111111111111", "550e8400-e29b-41d4-a716-446655440001"],
        quantity: 2,
        uid_tax_class: "TaxC1assDefau1tAAAAA",
        ledger_account: 4000,
        uid_tracking_category: null,
        price: {
          ...docLine().price,
          ...fdwPrice(10000, 5),
          replacement_cents: 500000,
          subtotal_cents: 20000,
          subtotal_discounted_cents: 20000,
          taxes: [{
            uid: "testchirentaltax0000",
            name: "Chicago Rental Tax",
            rate: 15,
            type: "percent",
            amount_cents: 3000,
          }],
          total_cents: 23000,
        },
        stock_method: "bulk",
        zero_priced: null,
      }),
    ],
    query_by_items: ["testprod100000000000"],
    query_by_contacts: ["testcontact100000000"],
    crms_id: 12345,
    crms_status: "active",
    subject: "Film shoot",
    reference: "PO-123",
  };
  assertEquals(OrderSchema.safeParse(doc).success, true);
});

Deno.test("OrderDocItemPrice round-trips an optional taxes_base snapshot", () => {
  const parsed = OrderDocItemPrice.parse({
    ...priceBase,
    ...fdwPrice(10000, 5),
    subtotal_cents: 10000,
    subtotal_discounted_cents: 10000,
    taxes: [{ uid: "testfrankforttax0000", name: "Frankfort Sales Tax", rate: 8, type: "percent", amount_cents: 800 }],
    taxes_base: [{ uid: "testchisalestax00000", name: "Chicago Sales Tax", rate: 10.25, type: "percent" }],
    total_cents: 10800,
  });
  assertEquals(parsed.taxes_base?.length, 1);
  assertEquals(parsed.taxes_base?.[0].uid, "testchisalestax00000");
  // taxes_base is amount-less (TaxRef) — the charged tax stays on `taxes`.
  assertEquals("amount" in (parsed.taxes_base![0] as unknown as Record<string, unknown>), false);
});

Deno.test("OrderDocItemPrice accepts a price without taxes_base (optional, back-compat)", () => {
  // A pre-`taxes_base` doc omits the key entirely — it must still validate and
  // leave taxes_base undefined (no default injected).
  const { taxes_base: _omit, ...withoutBase } = priceBase as Record<string, unknown>;
  const parsed = OrderDocItemPrice.parse(withoutBase);
  assertEquals(parsed.taxes_base, undefined);
});

Deno.test("OrderDocItemPrice rejects an amount on a taxes_base entry (strict TaxRef)", () => {
  const result = OrderDocItemPrice.safeParse({
    ...priceBase,
    taxes_base: [{ uid: "testchisalestax00000", name: "Chicago Sales Tax", rate: 10.25, type: "percent", amount_cents: 1000 }],
  });
  assertEquals(result.success, false);
});

Deno.test("OrderSchema rejects non-integer number", () => {
  const doc = { ...minimalDoc, number: 1.5 };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema rejects additional properties", () => {
  const doc = { ...minimalDoc, bonus_field: true };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema rejects additional properties on organization", () => {
  const doc = {
    ...minimalDoc,
    // ⚠️ `path` is present so this stays a test about `extra`. Without it the
    // parse would fail for TWO reasons and pass vacuously — a negative test that
    // a later tightening silently rewrote into a test of the tightening.
    counterparty: { uid: null, name: "Acme", path: minimalDoc.counterparty.path, extra: true },
  };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema rejects additional properties on totals", () => {
  const doc = {
    ...minimalDoc,
    totals: { discount_amount_cents: 0, subtotal_cents: 0, subtotal_discounted_cents: 0, taxes: [], transaction_fees: [], total_cents: 0, extra: 1 },
  };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema rejects additional properties on destination dates", () => {
  const doc = {
    ...minimalDoc,
    destinations: [{ ...validDocDestination, dates: { ...validDocDates, extra: "nope" } }],
  };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema rejects missing organization name", () => {
  const doc = {
    ...minimalDoc,
    // `path` present for the same reason as the `extra` case above: the
    // assertion has to be about the missing NAME.
    counterparty: { uid: null, path: minimalDoc.counterparty.path },
  };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema rejects destination item with non-uuid uid", () => {
  const doc = {
    ...minimalDoc,
    items: [DOC_DIVIDER, {
      uid: "not-a-uuid",
      type: "destination",
      name: "Test",
      path: [],
    }],
  };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema rejects group item with non-uuid uid", () => {
  const doc = {
    ...minimalDoc,
    items: [DOC_DIVIDER, {
      uid: "not-a-uuid",
      type: "group",
      name: "Test Group",
      path: [],
    }],
  };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema rejects line item with invalid type", () => {
  const doc = {
    ...minimalDoc,
    items: [DOC_DIVIDER, { uid: "testprod100000000000", type: "invalid", name: "Thing" }],
  };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema accepts all doc line item types", () => {
  for (const type of ["rental", "replacement", "sale", "service", "surcharge"]) {
    const doc = { ...minimalDoc, items: [DOC_DIVIDER, docLine({ type, name: "Thing" })] };
    assertEquals(OrderSchema.safeParse(doc).success, true, `type "${type}" should be valid`);
  }
});

Deno.test("OrderSchema requires price and stock_method on a stored line item", () => {
  // W5. Both were `.optional()` while no writer had ever omitted either —
  // 0 of 9,303 prod line items were missing one — so three call sites
  // downstream were compensating for a shape that does not exist.
  for (const field of ["price", "stock_method"]) {
    const item = docLine();
    delete (item as Record<string, unknown>)[field];
    const r = OrderSchema.safeParse({ ...minimalDoc, items: [DOC_DIVIDER, item] });
    assertEquals(r.success, false, `omitting "${field}" should be rejected`);
    assertEquals(r.error?.issues[0].path, ["items", 1, field]);
  }
});

Deno.test("OrderSchema rejects rental without price.replacement_cents", () => {
  const doc = { ...minimalDoc, items: [DOC_DIVIDER, docLine({ stock_method: "bulk" })] };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema rejects rental with null price.replacement_cents", () => {
  const doc = {
    ...minimalDoc,
    items: [DOC_DIVIDER, docLine({ stock_method: "bulk", price: { ...priceBase, replacement_cents: null } })],
  };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema accepts rental with stock_method none and no price.replacement_cents", () => {
  const doc = { ...minimalDoc, items: [DOC_DIVIDER, docLine({ name: "Service Fee" })] };
  assertEquals(OrderSchema.safeParse(doc).success, true);
});

Deno.test("OrderSchema rejects custom line item type", () => {
  const doc = {
    ...minimalDoc,
    items: [DOC_DIVIDER, { uid: "testprod100000000000", type: "custom", name: "Thing" }],
  };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema rejects a fractional tier count in price", () => {
  const doc = {
    ...minimalDoc,
    items: [DOC_DIVIDER, docLine({
      price: {
        ...priceBase,
        ...fdwPrice(10000),
        counts: [{ rate_key: "week", num: 3.5, den: 5 }],
        subtotal_cents: 10000,
        subtotal_discounted_cents: 10000,
        total_cents: 10000,
      },
    })],
  };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema rejects a price formula snapshot with an unknown basis", () => {
  const doc = {
    ...minimalDoc,
    items: [DOC_DIVIDER, docLine({
      price: {
        ...priceBase,
        ...fdwPrice(10000, 5),
        price_formula: { uid: "FiveDayWeekFormu1aAA", name: "Daily", basis: "daily" },
        subtotal_cents: 10000,
        subtotal_discounted_cents: 10000,
        total_cents: 10000,
      },
    })],
  };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema rejects invalid discount type", () => {
  const doc = {
    ...minimalDoc,
    items: [DOC_DIVIDER, docLine({
      price: {
        ...priceBase,
        ...fixedPrice(10000),
        subtotal_cents: 10000,
        subtotal_discounted_cents: 9000,
        discount: { rate: 10, type: "invalid", amount_cents: 1000 },
        total_cents: 9000,
      },
    })],
  };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema validates destination with contact", () => {
  const doc = {
    ...minimalDoc,
    destinations: [{
      uid: "11111111-1111-4111-8111-111111111111",
      dates: validDocDates,
      delivery: {
        uid: "testdest100000000000",
        address: {
          city: "Chicago",
          country_name: "US",
          full: "123 Main St, Chicago, IL",
          name: "Office",
          postcode: "60601",
          region: "IL",
          street: "123 Main St",
        },
        instructions: "Ring bell",
        contact: {
          uid: "testcontact100000000",
          first_name: "John",
          // Present-and-null, never absent — required and nullable as of core#84.
          middle_name: null,
          last_name: "Doe",
          pronunciation: null,
          name: "John Doe",
          phones: ["+13125550142"],
        },
      },
      collection: {
        uid: null,
        address: null,
        instructions: null,
        contact: null,
      },
      customer_collecting: false,
      customer_returning: false,
      exchange: null,
    }],
  };
  assertEquals(OrderSchema.safeParse(doc).success, true);
});

Deno.test("OrderSchema rejects doc destination contact missing name", () => {
  const doc = {
    ...minimalDoc,
    destinations: [{
      dates: validDocDates,
      delivery: {
        uid: "testdest100000000000",
        address: null,
        instructions: null,
        contact: { uid: "testcontact100000000" },
      },
      collection: {
        uid: null,
        address: null,
        instructions: null,
        contact: null,
      },
    }],
  };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema rejects doc destination contact with short phone", () => {
  const doc = {
    ...minimalDoc,
    destinations: [{
      dates: validDocDates,
      delivery: {
        uid: "testdest100000000000",
        address: null,
        instructions: null,
        contact: {
          uid: "testcontact100000000",
          name: "John Doe",
          phones: ["123"],
        },
      },
      collection: {
        uid: null,
        address: null,
        instructions: null,
        contact: null,
      },
    }],
  };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema rejects reference over 255 chars", () => {
  const doc = { ...minimalDoc, reference: "x".repeat(256) };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema rejects empty destinations array", () => {
  const doc = { ...minimalDoc, destinations: [] };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema rejects extra properties on line item price", () => {
  const doc = {
    ...minimalDoc,
    items: [DOC_DIVIDER, docLine({
      price: {
        ...priceBase,
        ...fixedPrice(10000),
        subtotal_cents: 10000,
        subtotal_discounted_cents: 10000,
        total_cents: 10000,
        extra: true,
      },
    })],
  };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema rejects float quantity on line items", () => {
  const doc = {
    ...minimalDoc,
    items: [DOC_DIVIDER, docLine({ quantity: 1.5 })],
  };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema rejects negative quantity on line items", () => {
  const doc = {
    ...minimalDoc,
    items: [DOC_DIVIDER, docLine({ quantity: -1 })],
  };
  assertEquals(OrderSchema.safeParse(doc).success, false);
});

Deno.test("OrderSchema accepts valid inclusion_type values", () => {
  for (const val of ["default", "mandatory", "optional", null]) {
    const doc = {
      ...minimalDoc,
      items: [DOC_DIVIDER, docLine({ inclusion_type: val })],
    };
    assertEquals(OrderSchema.safeParse(doc).success, true, `inclusion_type "${val}" should be valid`);
  }
});

// ── Status transition helpers ────────────────────────────────────

import {
  BILLABLE_ORDER_STATUSES,
  BOOKS_NOTHING_ORDER_STATUSES,
  CARD_BEARING_ORDER_STATUSES,
  ORDER_STATUS_ALLOCATES_STOCK,
  ORDER_STATUS_AS_BOOKING_STATUS,
  ORDER_STATUS_TRAITS,
  ORDER_STATUSES,
  REPRICEABLE_ORDER_STATUSES,
  TERMINAL_ORDER_STATUSES,
} from "../src/schemas/order.ts";
// Shared with the purchase since the W2 cutover (ruling 228).
import {
  INITIATOR_COMPUTED_STATUSES,
  INITIATOR_USER_STATUSES,
  initiatorStatusTransitions,
  isValidInitiatorStatusTransition,
} from "../src/schemas/custody-ladders.ts";

Deno.test("initiatorStatusTransitions returns the other user statuses for a user status", () => {
  assertEquals(initiatorStatusTransitions("draft"), ["quoted", "committed", "canceled"]);
  assertEquals(initiatorStatusTransitions("quoted"), ["draft", "committed", "canceled"]);
  assertEquals(initiatorStatusTransitions("committed"), ["draft", "quoted", "canceled"]);
  assertEquals(initiatorStatusTransitions("canceled"), ["draft", "quoted", "committed"]);
});

Deno.test("initiatorStatusTransitions: complete has none; active may only be canceled (decision 13)", () => {
  assertEquals(initiatorStatusTransitions("complete"), []);
  assertEquals(initiatorStatusTransitions("active"), ["canceled"]);
  assertEquals(isValidInitiatorStatusTransition("active", "canceled", "manual"), true);
  assertEquals(isValidInitiatorStatusTransition("active", "draft", "manual"), false);
});

Deno.test("order status traits: user and computed statuses partition ORDER_STATUSES, and `authored` is the user set", () => {
  assertEquals([...INITIATOR_USER_STATUSES, ...INITIATOR_COMPUTED_STATUSES].sort(), [...ORDER_STATUSES].sort());
  assertEquals(new Set(INITIATOR_USER_STATUSES).size + new Set(INITIATOR_COMPUTED_STATUSES).size, ORDER_STATUSES.length);
  for (const s of ORDER_STATUSES) {
    assertEquals(ORDER_STATUS_TRAITS[s].authored, (INITIATOR_USER_STATUSES as readonly string[]).includes(s), s);
  }
});

Deno.test("order status traits: every derived subset equals the hand-written set it replaced (stock campaign P1)", () => {
  // The literal each consumer spelled by hand, frozen here as the oracle.
  assertEquals([...TERMINAL_ORDER_STATUSES], ["complete", "canceled"]);
  // `active` joined on 2026-12-11 (owner): a live order takes a rate change until it is finished.
  assertEquals([...REPRICEABLE_ORDER_STATUSES], ["draft", "quoted", "committed", "active"]);
  assertEquals([...CARD_BEARING_ORDER_STATUSES], ["quoted", "committed", "active", "complete"]);
  assertEquals([...BILLABLE_ORDER_STATUSES], ["quoted", "committed", "active", "complete"]);
  assertEquals([...BOOKS_NOTHING_ORDER_STATUSES], ["draft", "canceled"]);
  // api-cloudrun src/lib/stockAllocation.ts and src/lib/stockSummary.ts, verbatim.
  assertEquals({ ...ORDER_STATUS_ALLOCATES_STOCK }, {
    draft: false, quoted: false, committed: false, active: true, complete: false, canceled: false,
  });
  // Ruling 223: `draft` left the booking statuses at W2 C10, so a draft order books with none.
  assertEquals({ ...ORDER_STATUS_AS_BOOKING_STATUS }, {
    draft: null, quoted: "quoted", committed: "committed", active: "active", complete: "complete", canceled: null,
  });
  // A booking-less status has no plan bucket, and vice versa.
  for (const s of ORDER_STATUSES) {
    assertEquals(ORDER_STATUS_TRAITS[s].booksNothing, ORDER_STATUS_TRAITS[s].planBucket === null, s);
  }
});

Deno.test("isValidInitiatorStatusTransition accepts no-op writes", () => {
  for (const s of [...INITIATOR_USER_STATUSES, ...INITIATOR_COMPUTED_STATUSES]) {
    assertEquals(isValidInitiatorStatusTransition(s, s, "manual"), true, `same-status no-op for "${s}"`);
  }
});

Deno.test("isValidInitiatorStatusTransition rejects manual writes into computed statuses", () => {
  assertEquals(isValidInitiatorStatusTransition("committed", "active", "manual"), false);
  assertEquals(isValidInitiatorStatusTransition("draft", "active", "manual"), false);
  assertEquals(isValidInitiatorStatusTransition("quoted", "complete", "manual"), false);
});

Deno.test("isValidInitiatorStatusTransition rejects manual writes out of computed statuses", () => {
  assertEquals(isValidInitiatorStatusTransition("active", "committed", "manual"), false);
  assertEquals(isValidInitiatorStatusTransition("complete", "draft", "manual"), false);
  assertEquals(isValidInitiatorStatusTransition("complete", "canceled", "manual"), false);
});

Deno.test("isValidInitiatorStatusTransition allows propagation writes into computed statuses", () => {
  assertEquals(isValidInitiatorStatusTransition("committed", "active", "propagation"), true);
  assertEquals(isValidInitiatorStatusTransition("active", "complete", "propagation"), true);
  assertEquals(isValidInitiatorStatusTransition("committed", "complete", "propagation"), true);
});

Deno.test("isValidInitiatorStatusTransition allows manual transitions between user statuses", () => {
  assertEquals(isValidInitiatorStatusTransition("draft", "quoted", "manual"), true);
  assertEquals(isValidInitiatorStatusTransition("quoted", "committed", "manual"), true);
  assertEquals(isValidInitiatorStatusTransition("committed", "canceled", "manual"), true);
});

// ── Discount rate bounds ──────────────────────────────────────────
//
// `rate` means two different things depending on `type`, so a single
// `.min(0).max(100)` would be wrong. For `percent` it is a percentage and must
// sit in [0, 100] — Xero's `DiscountRate` rejects anything else, and
// `calculateItemSubtotal` would otherwise drive `subtotal_discounted` above the
// subtotal or below zero. For `flat` it is dollars per unit per pricing factor
// (`rate × quantity × pricingFactor === amount`), so it is unbounded above.

Deno.test("Discount: percent rate must be within [0, 100]", () => {
  assertEquals(Discount.safeParse({ type: "percent", rate: 0, amount_cents: 0 }).success, true);
  assertEquals(Discount.safeParse({ type: "percent", rate: 50, amount_cents: 1000 }).success, true);
  assertEquals(Discount.safeParse({ type: "percent", rate: 100, amount_cents: 1000 }).success, true);
  assertEquals(Discount.safeParse({ type: "percent", rate: 100.01, amount_cents: 1000 }).success, false);
  assertEquals(Discount.safeParse({ type: "percent", rate: -0.01, amount_cents: 1000 }).success, false);
});

Deno.test("Discount: flat rate is per-unit dollars — unbounded above, never negative", () => {
  // A $150/unit discount on a $200/unit line is legal; capping at 100 would ban it.
  assertEquals(Discount.safeParse({ type: "flat", rate: 150, amount_cents: 30000 }).success, true);
  assertEquals(Discount.safeParse({ type: "flat", rate: 0, amount_cents: 0 }).success, true);
  assertEquals(Discount.safeParse({ type: "flat", rate: -1, amount_cents: 0 }).success, false);
});

Deno.test("Discount: computed amount is never negative", () => {
  assertEquals(Discount.safeParse({ type: "percent", rate: 10, amount_cents: -100 }).success, false);
});

Deno.test("DiscountInput: same rate bounds as the stored discount", () => {
  assertEquals(DiscountInput.safeParse({ type: "percent", rate: 100 }).success, true);
  assertEquals(DiscountInput.safeParse({ type: "percent", rate: 101 }).success, false);
  assertEquals(DiscountInput.safeParse({ type: "percent", rate: -1 }).success, false);
  assertEquals(DiscountInput.safeParse({ type: "flat", rate: 150 }).success, true);
  assertEquals(DiscountInput.safeParse({ type: "flat", rate: -1 }).success, false);
});

Deno.test("Discount: the rate error names the field, not the object", () => {
  const r = Discount.safeParse({ type: "percent", rate: 120, amount_cents: 1000 });
  assertEquals(r.success, false);
  if (!r.success) assertEquals(r.error.issues[0].path, ["rate"]);
});

// ── transaction_fee: one claimant, one price shape ───────────────────

const feeLine = docLine({
  uid: "77LKBYcC09u1PZFhxmDJ",
  type: "transaction_fee",
  name: "Credit Card Processing Fee",
  description: "",
  quantity: 1,
  path: ["77LKBYcC09u1PZFhxmDJ"],
  // A fee holds no stock, and W5 requires every line type to say so rather than
  // exempting the fee with a contract axis. `"none"` is the honest value.
  stock_method: "none",
  zero_priced: null,
  uid_tax_class: "TaxC1assDefau1tAAAAA",
  ledger_account: 4000,
  uid_tracking_category: null,
  // A `percent_of_total` fee carries its rate in `base_percent` (a 4dp
  // percentage), never in `base_cents` — D1's split, enforced by
  // `checkPriceBaseUnit`. 3% here, not $3.00.
  price: { ...docLine().price, price_formula: null, rates: [], counts: [], base_percent: 3 },
});

Deno.test("OrderDocItem: a transaction_fee is an ordinary line item", () => {
  const r = OrderDocItem.safeParse(feeLine);
  assertEquals(r.success, true, JSON.stringify(r.error?.issues));
});

Deno.test("OrderDocItem: the old PriceModifier fee price is now unrepresentable", () => {
  // The shape `OrderDocTransactionFeeItem` used to accept. It parsed before
  // because a second arm claimed the same discriminator; `isLineItem` then
  // handed callers a `price` with no `taxes`, and `xeroQuotes` read
  // `price.taxes[0]` off it. There is one claimant now, so this is a 400.
  const r = OrderDocItem.safeParse({
    ...feeLine,
    price: { uid: "77LKBYcC09u1PZFhxmDJ", name: "Card Fee", rate: 3, type: "percent", amount_cents: 0 },
  });
  assertEquals(r.success, false);
});

Deno.test("OrderDocItem: a wrong field lands on the field, not the whole item", () => {
  // The reason to discriminate at all: an undiscriminated union reports
  // `items.N: Invalid input` because every arm failed. A DU picks the arm off
  // `type` first, so the issue names the field the author actually got wrong.
  const r = OrderDocItem.safeParse({ ...feeLine, price: { ...feeLine.price, base_percent: "three" } });
  assertEquals(r.success, false);
  if (!r.success) assertEquals(r.error.issues[0].path, ["price", "base_percent"]);
});

Deno.test("OrderDocItem: a divider carrying a price is rejected on the divider arm", () => {
  const r = OrderDocItem.safeParse({
    uid: "3f1e2d4c-5b6a-4789-8c9d-0e1f2a3b4c5d",
    type: "group",
    name: "Lighting",
    description: "",
    path: ["3f1e2d4c-5b6a-4789-8c9d-0e1f2a3b4c5d"],
    price: priceBase,
  });
  assertEquals(r.success, false);
  if (!r.success) assertEquals(r.error.issues[0].code, "unrecognized_keys");
});

Deno.test("OrderDocItem: an unknown type reports at `type`, not as a whole-item failure", () => {
  const r = OrderDocItem.safeParse({ ...feeLine, type: "gratuity" });
  assertEquals(r.success, false);
  if (!r.success) assertEquals(r.error.issues[0].path, ["type"]);
});

Deno.test("OrderDocLineItem: the rental replacement refine still fires inside the union", () => {
  // `.refine()` on a DU arm survives — and reports at its declared path rather
  // than collapsing to the union root.
  const r = OrderDocItem.safeParse({
    ...feeLine,
    type: "rental",
    stock_method: "bulk",
    price: { ...priceBase, ...fixedPrice(1000) },
  });
  assertEquals(r.success, false);
  if (!r.success) assertEquals(r.error.issues[0].path, ["price", "replacement_cents"]);
});

Deno.test("isLineItem narrows a transaction_fee to the one line-item shape", () => {
  const item = OrderDocItem.parse(feeLine) as OrderDocItemType;
  assertEquals(isLineItem(item), true);
  // Sound now: the narrowed type really does carry an OrderDocItemPrice, so
  // reading `price.taxes` cannot hit a PriceModifier that never had one.
  if (isLineItem(item)) assertEquals(item.price?.taxes, []);
});

// ── ITEM_CONTRACTS at the schema boundary ────────────────────────

Deno.test("percent_of_total is inexpressible on a non-fee line", () => {
  // It used to be merely THROWN ON, at runtime, inside `perUnitSubtotal` —
  // reachable only once the totals pass ran. The contract makes it unwritable.
  const bad = OrderDocItem.safeParse(
    docLine({
      type: "sale",
      name: "Gel Pack",
      // A percent-of-total price on a sale: wrong in exactly ONE way.
      price: { ...priceBase, price_formula: null, rates: [], counts: [], base_percent: 3 },
    }),
  );
  assertEquals(bad.success, false);
  assertEquals(bad.error?.issues[0].path, ["price", "base_percent"]);

  // The fee is the one type priced from the document total.
  assertEquals(
    OrderDocItem.safeParse(docLine({
      uid: "testfee1000000000000",
      type: "transaction_fee",
      name: "Card Fee",
      price: { ...priceBase, price_formula: null, rates: [], counts: [], base_percent: 3 },
    })).success,
    true,
  );
  // ...and a flat-amount fee stays legal: the converse is deliberately not asserted.
  assertEquals(
    OrderDocItem.safeParse(docLine({
      uid: "testfee1000000000000",
      type: "transaction_fee",
      name: "Card Fee",
      price: { ...priceBase, ...fixedPrice(0) },
    })).success,
    true,
  );
});

Deno.test("a transaction_fee cannot carry price.replacement_cents", () => {
  const bad = OrderDocItem.safeParse(docLine({
    uid: "testfee1000000000000",
    type: "transaction_fee",
    name: "Card Fee",
    price: { ...priceBase, replacement_cents: 10000 },
  }));
  assertEquals(bad.success, false);
  assertEquals(bad.error?.issues[0].path, ["price", "replacement_cents"]);
});

Deno.test("the contract check still reports at its declared path inside the union", () => {
  // `.superRefine` replaced a hand-written `.refine`; a DU arm's check must
  // still emit at ["price","replacement_cents"] rather than at the union root.
  const bad = OrderDocItem.safeParse(docLine({
    stock_method: "bulk",
    price: { ...priceBase, replacement_cents: null },
  }));
  assertEquals(bad.success, false);
  assertEquals(bad.error?.issues[0].path, ["price", "replacement_cents"]);

  // Unchanged escape hatch: a rental holding no stock needs no replacement value.
  assertEquals(
    OrderDocItem.safeParse(docLine({
      price: { ...priceBase, replacement_cents: null },
    })).success,
    true,
  );
});

// ── OrderItem (input) — the discriminated boundary ────────────────

Deno.test("OrderItem: a divider cannot carry a price or a quantity", () => {
  // The flat input schema accepted every line field on every type, so this
  // payload parsed and only failed at `validateBeforeWrite`, as an
  // `unrecognized_keys` complaint about the STORED shape.
  const bad = OrderItem.safeParse({ ...INPUT_DIVIDER, quantity: 3, price: { ...fdwPrice(10000, 5) } });
  assertEquals(bad.success, false);
  assertEquals(bad.error?.issues[0].code, "unrecognized_keys");

  const badGroup = OrderItem.safeParse({
    uid: "group100000000000000",
    type: "group",
    name: "Lighting",
    path: ["dest1000000000000000"],
    stock_method: "bulk",
  });
  assertEquals(badGroup.success, false);
});

Deno.test("OrderItem: a line item still ships back with its stored extras", () => {
  // The line arm is deliberately NOT strict — the manager PUTs `items` whole
  // from a store holding stored doc items, so a line arrives carrying computed
  // price fields, `crms_id` and `taxes_base`. Those are stripped, as they always
  // were; tightening this arm would 400 every such client.
  const ok = OrderItem.safeParse(inputLine({
    price: { ...fdwPrice(10000, 5), subtotal_cents: 20000, total_cents: 22000, taxes: [{ uid: "tax10000000000000000" }] },
    crms_id: 4021,
    taxes_base: [{ uid: "tax10000000000000000", name: "Chicago", rate: 9, type: "percent" }],
  }));
  assertEquals(ok.success, true);
  const parsed = ok.data as { crms_id?: unknown; taxes_base?: unknown };
  assertEquals(parsed.crms_id, undefined);
  assertEquals(parsed.taxes_base, undefined);
});

Deno.test("OrderItem: percent_of_total is inexpressible on an input line too", () => {
  const bad = OrderItem.safeParse(inputLine({ path: [], price: { price_formula: null, rates: [], base_percent: 3 } }));
  assertEquals(bad.success, false);
  assertEquals(bad.error?.issues[0].path, ["price", "base_percent"]);

  assertEquals(
    OrderItem.safeParse(inputLine({
      uid: "testfee1000000000000",
      type: "transaction_fee",
      name: "Card Fee",
      path: [],
      price: { price_formula: null, rates: [], base_percent: 3 },
    })).success,
    true,
  );
});

Deno.test("OrderItem: the input does NOT enforce the replacement axis", () => {
  // Deliberate: `required_when_stocked` keys on `stock_method`, which the server
  // reads off the product, not off the payload. Enforcing it here would reject a
  // legal rental line for an unstocked product. Storage still enforces it.
  assertEquals(
    OrderItem.safeParse(inputLine({ path: [], stock_method: "bulk", price: { ...fdwPrice(10000, 5), replacement_cents: null } })).success,
    true,
  );
});

Deno.test("OrderItem: a bad discriminator reports at ['type']", () => {
  const bad = OrderItem.safeParse({ uid: "testitem100000000000", type: "nonsense", path: [] });
  assertEquals(bad.success, false);
  assertEquals(bad.error?.issues[0].path, ["type"]);
});

Deno.test("OrderDocItem: a stored line that omits zero_priced is refused — the key is required, `null` is the answer for a non-component", () => {
  // Positive control first: the same line with the key stated `null` parses, so the
  // refusal below is attributable to the ABSENT key and not to the fixture.
  assertEquals(OrderDocItem.safeParse(docLine()).success, true, "control line must parse");
  const { zero_priced: _dropped, ...withoutKey } = docLine();
  const result = OrderDocItem.safeParse(withoutKey);
  assertEquals(result.success, false);
  assertEquals(
    result.error?.issues.some((i) => i.path.at(-1) === "zero_priced"),
    true,
    "the refusal must name zero_priced, not something else on the line",
  );
});

Deno.test("OrderDocItem: a stored line must STATE both posting keys (`LedgerPostingCore`), a custom line included", () => {
  assertEquals(OrderDocItem.safeParse({ ...docLine(), uid_tracking_category: null }).success, true, "control: a null category parses on a product line");
  const productNull = OrderDocItem.safeParse({ ...docLine(), ledger_account: null });
  assertEquals(productNull.error?.issues.map((i) => i.path.join(".")), ["ledger_account"], "a product line states its account");
  const custom = "custom-0b9e2f4a-0000-4000-8000-000000000009";
  assertEquals(OrderDocItem.safeParse({ ...docLine(), uid: custom, path: [custom], ledger_account: null, uid_tracking_category: null }).success, false, "a custom line states its account too");
  for (const key of ["ledger_account", "uid_tracking_category"] as const) {
    const withoutKey = { ...docLine() } as Record<string, unknown>;
    delete withoutKey[key];
    const result = OrderDocItem.safeParse(withoutKey);
    assertEquals(result.success, false, `${key} absent must be refused`);
    assertEquals(result.error?.issues.some((i) => i.path.at(-1) === key), true, `the refusal must name ${key}`);
  }
});

Deno.test("OrderItem input: both posting keys are REQUIRED (missing is a 400, ruling 204), and no line's account may be null", () => {
  const custom = "custom-0b9e2f4a-0000-4000-8000-000000000009";
  assertEquals(OrderItem.safeParse(inputLine({ ledger_account: null })).error?.issues.map((i) => i.path.join(".")), ["ledger_account"], "no server fill: a product line states its account");
  for (const over of [{ uid_tracking_category: null }, { uid: custom, ledger_account: 4800, uid_tracking_category: null }, { ledger_account: 4100, uid_tracking_category: "TrackCat000000000001" }]) {
    const r = OrderItem.safeParse(inputLine(over));
    assertEquals(r.success, true, JSON.stringify(over));
    assertEquals(r.success && Object.keys(over).every((k) => k in r.data), true, "a stated key reaches the handler, not stripped");
  }
  for (const key of ["ledger_account", "uid_tracking_category"] as const) {
    const { [key]: _dropped, ...withoutKey } = inputLine();
    const r = OrderItem.safeParse(withoutKey);
    assertEquals(r.error?.issues.map((i) => i.path.join(".")), [key], `${key} omitted is refused by name`);
  }
});

// ── Exchange pairs — an exchange is a destination pair ────────────────

const PARENT_PAIR = "11111111-1111-4111-8111-111111111111";
const EXCHANGE_PAIR = "22222222-2222-4222-8222-222222222222";

/** The minimal document with a parent leg and an exchange leg against it. */
function docWithExchange(exchange: unknown, exchangeUid = EXCHANGE_PAIR) {
  // Each pair is answered by its divider (`checkDestinationJoin`); the exchange
  // uid is a parameter so a test can point a pair at a divider that exists.
  const divider = (uid: string) => ({ uid, type: "destination", name: "Site", description: "", path: [uid] });
  return {
    ...minimalDoc,
    items: [divider(PARENT_PAIR), divider(exchangeUid)],
    destinations: [
      validDocDestination,
      { ...validDocDestination, uid: exchangeUid, exchange },
    ],
  };
}

Deno.test("OrderSchema accepts an exchange leg naming an ordinary leg of the same document", () => {
  const parsed = OrderSchema.safeParse(docWithExchange({ uid_pair: PARENT_PAIR, disposition: "same_trip" }));
  assertEquals(parsed.success, true, JSON.stringify(parsed.success ? {} : parsed.error.issues));
  assertEquals(OrderSchema.safeParse(docWithExchange({ uid_pair: PARENT_PAIR, disposition: "send_now" })).success, true);
});

Deno.test("OrderSchema accepts a pair with no exchange — null and absent alike", () => {
  assertEquals(OrderSchema.safeParse(docWithExchange(null)).success, true);
  assertEquals(OrderSchema.safeParse(minimalDoc).success, true);
});

Deno.test("OrderSchema refuses an exchange naming no pair, itself, or another exchange", () => {
  const orphan = OrderSchema.safeParse(
    docWithExchange({ uid_pair: "33333333-3333-4333-8333-333333333333", disposition: "same_trip" }),
  );
  assertEquals(orphan.success, false, "a parent pair that is not on the document");

  const itself = OrderSchema.safeParse(docWithExchange({ uid_pair: EXCHANGE_PAIR, disposition: "same_trip" }));
  assertEquals(itself.success, false, "a pair naming itself");

  // A chain: exchange B against exchange A. Two exchanges on one leg are two pairs naming
  // the SAME parent, never a chain.
  const chained = OrderSchema.safeParse({
    ...minimalDoc,
    destinations: [
      validDocDestination,
      { ...validDocDestination, uid: EXCHANGE_PAIR, exchange: { uid_pair: PARENT_PAIR, disposition: "same_trip" } },
      {
        ...validDocDestination,
        uid: "44444444-4444-4444-8444-444444444444",
        exchange: { uid_pair: EXCHANGE_PAIR, disposition: "same_trip" },
      },
    ],
  });
  assertEquals(chained.success, false, "an exchange against an exchange");
});

Deno.test("OrderSchema refuses an unknown disposition and an extra exchange key", () => {
  assertEquals(OrderSchema.safeParse(docWithExchange({ uid_pair: PARENT_PAIR, disposition: "later" })).success, false);
  assertEquals(
    OrderSchema.safeParse(docWithExchange({ uid_pair: PARENT_PAIR, disposition: "same_trip", note: "x" })).success,
    false,
  );
});

// ── An exchange's replacement line may say what it replaces (api-cloudrun#1114) ──

const X_LINE = "testprod100000000000";
const Y_LINE = "testprod200000000000";

/** A priced order line — the minimum `OrderDocLineItem` parses. */
function orderLine(uid: string, path: string[], extra: Record<string, unknown> = {}) {
  return {
    ...seededOrderLine({
      uid,
      type: "rental",
      name: "Light",
      description: "",
      path,
      quantity: 1,
      uid_tax_class: "TaxC1assDefau1tAAAAA",
      ledger_account: 4000,
      uid_tracking_category: null,
      price: {
        ...fdwPrice(10000, 1),
        replacement_cents: 500000,
        subtotal_cents: 10000,
        subtotal_discounted_cents: 10000,
        taxes: [],
        total_cents: 10000,
      },
      stock_method: "bulk",
      zero_priced: null,
    }),
    ...extra,
  };
}

/** An exchange leg against the parent, X on the parent, and Y on the exchange naming `exchanged_for`. */
function docWithExchangeLine(exchangedFor: unknown, exchange: unknown = { uid_pair: PARENT_PAIR, disposition: "same_trip" }) {
  return {
    ...docWithExchange(exchange),
    items: [
      { uid: PARENT_PAIR, type: "destination", name: "Set", description: "", path: [PARENT_PAIR] },
      orderLine(X_LINE, [PARENT_PAIR, X_LINE]),
      { uid: EXCHANGE_PAIR, type: "destination", name: "Exchange", description: "", path: [EXCHANGE_PAIR] },
      orderLine(Y_LINE, [EXCHANGE_PAIR, Y_LINE], { exchanged_for: exchangedFor }),
    ],
  };
}

Deno.test("OrderSchema accepts `exchanged_for` naming a row on the leg the exchange is against", () => {
  const parsed = OrderSchema.safeParse(docWithExchangeLine([{ path: [PARENT_PAIR, X_LINE], quantity: 1, reason: "damaged" }]));
  assertEquals(parsed.success, true, JSON.stringify(parsed.success ? {} : parsed.error.issues));
});

Deno.test("OrderSchema refuses `exchanged_for` on a row that is not under an exchange pair", () => {
  const parsed = OrderSchema.safeParse(docWithExchangeLine([{ path: [PARENT_PAIR, X_LINE], quantity: 1, reason: "damaged" }], null));
  assertEquals(parsed.success, false);
  assertEquals(parsed.error?.issues.some((i) => i.path.join(".") === "items.3.exchanged_for"), true);
});

Deno.test("OrderSchema refuses `exchanged_for` naming a row on some OTHER leg", () => {
  // The same shared refine the fulfillment runs — one author, so the order
  // cannot accept a pointer its own projection would then fail to store.
  const otherLeg = OrderSchema.safeParse(docWithExchangeLine([{ path: [EXCHANGE_PAIR, Y_LINE], quantity: 1, reason: "damaged" }]));
  assertEquals(otherLeg.success, false);
});

Deno.test("🔴 OrderSchema ACCEPTS `exchanged_for` naming a parent-leg row the order no longer carries", () => {
  // Sales removed the damaged line (the unit is still out on set). That is a
  // difference to surface for an operator, not a document to refuse — requiring
  // the row to exist forced writers to refuse the edit or drop the pointer.
  const gone = OrderSchema.safeParse(docWithExchangeLine([{ path: [PARENT_PAIR, "testprodgone00000000"], quantity: 1, reason: "damaged" }]));
  assertEquals(gone.success, true, JSON.stringify(gone.success ? {} : gone.error.issues));
});

Deno.test("OrderItem (input) carries `exchanged_for` through a parse", () => {
  // 🔴 The input is a `z.object`, so an undeclared key is STRIPPED: without the
  // declaration every order PUT would succeed and drop the exchange's link.
  const parsed = OrderItem.safeParse(inputLine({
    uid: Y_LINE,
    path: [EXCHANGE_PAIR, Y_LINE],
    exchanged_for: [{ path: [PARENT_PAIR, X_LINE], quantity: 1, reason: "damaged" }],
  }));
  assertEquals(parsed.success, true, JSON.stringify(parsed.success ? {} : parsed.error.issues));
  assertEquals((parsed.success ? parsed.data as { exchanged_for?: unknown[] } : {}).exchanged_for?.length, 1);
});

// ── S8c step 4: the old names are gone (api-cloudrun#1147) ────────────

const EXCHANGE_ENTRY = [{ path: [PARENT_PAIR, X_LINE], quantity: 1, reason: "damaged" }];

Deno.test("S8c-5: the stored disposition is `same_trip | send_now` — the old `exchange` value is refused", () => {
  assertEquals([...EXCHANGE_DISPOSITIONS], ["same_trip", "send_now"]);
  assertEquals(OrderSchema.safeParse(docWithExchangeLine(EXCHANGE_ENTRY)).success, true);
  assertEquals(OrderSchema.safeParse(docWithExchangeLine(EXCHANGE_ENTRY, { uid_pair: PARENT_PAIR, disposition: "exchange" })).success, false);
});

Deno.test("S8c-5: a stored order line carrying the old `exchanged_for` is refused", () => {
  const doc = docWithExchangeLine(undefined);
  const items = doc.items.map((it, i) => (i === 3 ? { ...it, replaces: EXCHANGE_ENTRY } : it));
  assertEquals(OrderSchema.safeParse({ ...doc, items }).success, false);
});

Deno.test("S8c-5: OrderItem (input) STRIPS an old-named `exchanged_for` — it is no longer an input channel", () => {
  // The input is a `z.object` (the house rule), so an old name is dropped
  // rather than refused. Every writer moved to `exchanged_for` in S8c step 2.
  const parsed = OrderItem.safeParse(inputLine({ uid: Y_LINE, path: [EXCHANGE_PAIR, Y_LINE], replaces: EXCHANGE_ENTRY }));
  assertEquals(parsed.success, true, JSON.stringify(parsed.success ? {} : parsed.error.issues));
  assertEquals("replaces" in (parsed.success ? parsed.data : {}), false);
});

// ── A client echoing a STORED line price keeps its formula (api-cloudrun order 1083) ──
//
// The manager PUTs `items` in stored form: `price.price_formula`, never
// `price.uid_price_formula`. Before 2026-11-02 the input stripped the snapshot,
// so a custom line arrived with no formula and the writer refused it on every
// save. The snapshot is now an input spelling; the echoed computed keys are
// still stripped, and so is any extra key inside the snapshot (stripping twin).
const STORED_LINE_PRICE = {
  stated_cents: null,
  base_percent: null,
  replacement_cents: 0,
  subtotal_cents: 127400,
  subtotal_discounted_cents: 127400,
  discount: null,
  taxes: [{ uid: "VEW4Ivy7VNqgxFA5eJw6", name: "Chicago Rental Tax", rate: 15, type: "percent", amount_cents: 19110 }],
  total_cents: 146510,
  taxes_base: [{ uid: "VEW4Ivy7VNqgxFA5eJw6", name: "Chicago Rental Tax", rate: 15, type: "percent" }],
  price_formula: { uid: "FiveDayWeekPriceForm", name: "Five-day week", basis: "time" },
  rates: [{ rate_key: "week", amount_cents: 3500 }],
  counts: [{ rate_key: "week", num: 7, den: 5 }],
};

Deno.test("ItemPrice: a stored-form echo keeps price_formula and strips the computed keys", () => {
  const r = ItemPrice.safeParse(STORED_LINE_PRICE);
  assert(r.success, JSON.stringify(r.error?.issues));
  const out = r.data;
  assertEquals(out.price_formula, STORED_LINE_PRICE.price_formula);
  // Every DERIVED key is stripped (ruling 204 Q3), the computed money included.
  for (const k of ["counts", "subtotal_cents", "subtotal_discounted_cents", "taxes", "taxes_base", "total_cents"]) {
    assertEquals(k in out, false, k);
  }
});

Deno.test("ItemPrice: an extra key inside the echoed snapshot is stripped, not refused", () => {
  const r = ItemPrice.safeParse({ ...STORED_LINE_PRICE, price_formula: { ...STORED_LINE_PRICE.price_formula, legacy: 1 } });
  assertEquals(r.success, true);
  assertEquals(r.data?.price_formula, STORED_LINE_PRICE.price_formula);
});

Deno.test("ItemPrice: the retired `uid_price_formula` alias is stripped, never read — the snapshot is the one spelling (ruling 204 R3)", () => {
  const r = ItemPrice.safeParse({ ...STORED_LINE_PRICE, uid_price_formula: "FixedPriceFormula000" });
  assert(r.success, JSON.stringify(r.error?.issues));
  assertEquals("uid_price_formula" in r.data, false);
  assertEquals(r.data.price_formula, STORED_LINE_PRICE.price_formula);
});
