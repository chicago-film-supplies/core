import { assert, assertEquals } from "@std/assert";
import { fdwPrice, fixedPrice } from "./helpers/formulas.ts";
import { getInitialValues } from "../src/schemas/initial.ts";
import { ACCEPTS_PAYMENT_STATUSES, canOperatorTransition, CreateInvoiceInput, INVOICE_STATUS_CONTRACTS, InvoiceDocLineItem, InvoiceDocOrderItem, InvoiceItemInputLine, InvoiceSchema, type InvoiceStatusType, LIVE_IN_XERO_STATUSES, REACHED_XERO_STATUSES, SETTLED_STATUSES, UpdateInvoiceInput } from "../src/schemas/invoice.ts";
import { deriveInvoiceStatus } from "../src/utils/invoices.ts";
import { unplacedEndpoints } from "../src/schemas/mod.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";
import { invoiceLineInput } from "./helpers/lines.ts";

/**
 * The old `derivePaymentStatus(status, paid, due, credited)` argument order over
 * {@link deriveInvoiceStatus}, so these cases read as they did before the rename.
 * `total_cents` is reconstructed as `paid + credited + due`, which is the
 * identity every stored invoice satisfies.
 */
const derive = (status: InvoiceStatusType, paid: number, due: number, credited = 0) =>
  deriveInvoiceStatus({
    status,
    totals: { total_cents: paid + credited + due, amount_paid_cents: paid, amount_credited_cents: credited, amount_void_cents: 0, amount_due_cents: due },
  });

// `uid_thread` is a branded `ThreadId`; the schema walk seeds string leaves as
// `""`, which it rejects. Supply a real id, as every prod doc carries one.
const invoiceBase = { ...getInitialValues(InvoiceSchema), uid_thread: "testthread0000000001" } as Record<string, unknown>;
const totalsBase = invoiceBase.totals as Record<string, unknown>;
const lineSeed = getInitialValues(InvoiceDocLineItem);
// The form seed names no formula (ruling 8): price lines on the Five-day week fixture.
const priceBase = { ...lineSeed.price, ...fdwPrice(0, 5) };
// A product line states its account (ruling 205): the form seed leaves `ledger_account` null.
const lineItemBase = { ...lineSeed, uid_tax_class: "TaxC1assDefau1tAAAAA", ledger_account: 4000, price: priceBase };

const validDocDates = {
  delivery_start: "2026-03-01T00:00:00.000-06:00",
  delivery_start_fs: mockTimestamp,
  delivery_end: "2026-03-01T00:00:00.000-06:00",
  delivery_end_fs: mockTimestamp,
  collection_start: "2026-03-10T00:00:00.000-06:00",
  collection_start_fs: mockTimestamp,
  collection_end: "2026-03-10T00:00:00.000-06:00",
  collection_end_fs: mockTimestamp,
  days_active: null,
  charge_windows: [{ start: "2026-03-01T00:00:00.000-06:00", end: "2026-03-10T00:00:00.000-06:00" }],
};

/**
 * A placed endpoint. Every non-draft stored document needs one on each leg
 * (`checkStoredEndpoints`), and three of the tests below flip `validInvoice` out
 * of draft — so the fixture is placed, and the unplaced case is its own test.
 */
const placedEndpoint = {
  uid: "testdest100000000000",
  address: {
    city: "Chicago",
    country_name: "United States",
    full: "3100 W Fillmore St, Chicago, IL, 60612, United States",
    name: "",
    postcode: "60612",
    region: "IL",
    street: "3100 W Fillmore St",
    street2: "",
    address_coordinates: { latitude: 41.8708, longitude: -87.7036 },
  },
  instructions: null,
  contact: null,
};

const validDestination = {
  uid_source: "testorder10000000000",
  // The pair's identity — its destination divider's uid. See the twin in
  // `tests/order.test.ts`.
  uid: "11111111-1111-4111-8111-111111111111",
  dates: validDocDates,
  delivery: placedEndpoint,
  collection: placedEndpoint,
  // ⚠️ **Spelled out because the invoice grain no longer defaults them, and this
  // fixture is the reason that mattered.** `InvoiceDocDestination` carried
  // `z.boolean().default(false)` on both flags until 2026-09-09, so this literal
  // parsed while omitting a directional flag — the same shape as the 8 prod
  // invoices core#101 repaired. Both grains now spread `DestinationPairCore`,
  // where the flags are required.
  customer_collecting: false,
  customer_returning: false,
  // Required-nullable on the stored pair: `null` is an ordinary leg.
  exchange: null,
};

/** The source order's divider — an order-linked invoice's `items[0]` (`checkLeadingDivider`). */
const ORDER_DIVIDER = {
  uid: "testorder10000000000",
  type: "order",
  name: "Order #1000",
  description: "",
  path: ["testorder10000000000"],
};

/**
 * A line as a client sends it: the shared seed (every key stated, ruling 204),
 * this file's defaults, then the case's keys — `price` merged over the seeded
 * price. Untyped overrides on purpose: a negative case states a refused value.
 */
const inputLine = (over: Record<string, unknown> = {}) => {
  const base = invoiceLineInput({ uid: "item1000000000000000", type: "rental", name: "Spot Light", quantity: 1, path: ["item1000000000000000"] });
  const price = over.price;
  return { ...base, ...over, price: { ...base.price, ...(typeof price === "object" && price !== null ? price : {}) } };
};

/** A divider as a client sends it: every key stated (ruling 204 Q7). */
const inputDivider = (type: "destination" | "group" | "order", over: Record<string, unknown>) => ({
  type,
  name: type === "group" ? "Group" : "",
  description: "",
  ...(type === "destination" ? { path_extension_for: null } : {}),
  ...over,
});

const validLine = {
  ...lineItemBase,
  uid: "item1000000000000000",
  type: "rental",
  name: "Camera Rental",
  quantity: 1,
  price: {
    ...priceBase,
    ...fdwPrice(50000, 5),
    subtotal_cents: 50000,
    subtotal_discounted_cents: 50000,
    total_cents: 50000,
  },
};

const validInvoice = {
  ...invoiceBase,
  uid: "testinv1000000000000",
  number: 1001,
  status: "draft",
  query_by_orders: ["testorder10000000000"],
  number_orders: [1000],
  date: "2026-03-01T00:00:00.000-06:00",
  date_fs: mockTimestamp,
  due_date: "2026-03-31T00:00:00.000-05:00",
  due_date_fs: mockTimestamp,
  counterparty: {
    uid: "testorg1000000000000",
    // Required since core#77 — every stored snapshot carries the frozen chain.
    path: [{ uid: "testorg1000000000000", name: "Acme Corp", derived: false }],
    xero_id: null,
    billing_address: null,
  },
  destinations: [validDestination],
  // Order-linked, so it LEADS with its order divider (api-cloudrun#1154).
  items: [ORDER_DIVIDER, validLine],
  totals: {
    ...totalsBase,
    subtotal_cents: 50000,
    subtotal_discounted_cents: 50000,
    total_cents: 50000,
    amount_due_cents: 50000,
  },
  created_by: { uid: "testuser100000000000", name: "Test User" },
  updated_by: { uid: "testuser100000000000", name: "Test User" },
  created_at: mockTimestamp,
  updated_at: mockTimestamp,
};

Deno.test("InvoiceSchema validates a complete document", () => {
  assertEquals(InvoiceSchema.safeParse(validInvoice).success, true);
});

Deno.test("InvoiceSchema allows empty destinations when query_by_orders is empty (standalone invoice)", () => {
  const doc = { ...validInvoice, query_by_orders: [], number_orders: [], destinations: [] };
  assertEquals(InvoiceSchema.safeParse(doc).success, true);
});

Deno.test("InvoiceSchema rejects empty destinations when query_by_orders is non-empty", () => {
  const doc = { ...validInvoice, destinations: [] };
  const result = InvoiceSchema.safeParse(doc);
  assertEquals(result.success, false);
  if (!result.success) {
    assertEquals(result.error.issues[0].path.join("."), "destinations");
  }
});

/**
 * The two states `destinations` used to conflate — core#97 increment 3.
 *
 * 🔴 **ABSENT and `[]` are different accepted sets under `z.strictObject`, and
 * they get opposite verdicts.** The `.default([])` this replaces made the KEY
 * omittable, which is inert on a write (`validateBeforeWrite` discards
 * `result.data`) and therefore bought nothing except that 2 prod invoices
 * carried no key at all — against a declaration that is non-optional, so
 * `docData<Invoice>` handed their readers `undefined`. A stored `[]` is a
 * different thing entirely and stays legal for a standalone invoice, which the
 * arm two tests above already covers and which the document `.refine()` bounds
 * the moment a source order appears.
 */
Deno.test("InvoiceSchema rejects an ABSENT destinations key, while [] stays legal", () => {
  const { destinations: _dropped, ...withoutKey } = validInvoice;
  const absent = InvoiceSchema.safeParse(withoutKey);
  assertEquals(absent.success, false, "an absent `destinations` key must be refused");
  if (!absent.success) {
    assertEquals(absent.error.issues[0].path.join("."), "destinations");
  }
  // The positive control, and it is the point of the pair: dropping the default
  // must not smuggle in an unconditional `.min(1)`.
  const standalone = { ...validInvoice, query_by_orders: [], number_orders: [], destinations: [] };
  assertEquals(InvoiceSchema.safeParse(standalone).success, true, "a standalone invoice may still store []");
});

/**
 * `subject` is a bare `z.string()` at all three grains — core#97 increment 3.
 * `tests/subject-parity.test.ts` holds the cross-grain claim; this is the
 * document-level arm for the grain that actually moved, and for the value it
 * moved away from.
 */
Deno.test("InvoiceSchema rejects a null or absent subject", () => {
  const nulled = InvoiceSchema.safeParse({ ...validInvoice, subject: null });
  assertEquals(nulled.success, false, "`null` is no longer how the invoice spells no-subject");
  if (!nulled.success) assertEquals(nulled.error.issues[0].path.join("."), "subject");

  // ⚠️ Deleted rather than destructured: `validInvoice` inherits `subject` from
  // its `getInitialValues` base, so the key exists at RUNTIME and not in the
  // literal's inferred TYPE. A destructure would not compile, and — more to the
  // point — would not have removed anything.
  const withoutKey = { ...validInvoice } as Record<string, unknown>;
  delete withoutKey.subject;
  assertEquals(InvoiceSchema.safeParse(withoutKey).success, false, "an absent `subject` key must be refused");

  // `""` is the value `createInvoice` now writes, and the one order and
  // fulfillment have always written.
  assertEquals(InvoiceSchema.safeParse({ ...validInvoice, subject: "" }).success, true);
});

Deno.test("InvoiceSchema rejects invalid status", () => {
  const doc = { ...validInvoice, status: "pending" };
  assertEquals(InvoiceSchema.safeParse(doc).success, false);
});

/** Totals whose derived status IS `status`: the schema refines the two equal. */
function settledAs(status: InvoiceStatusType) {
  const t = validInvoice.totals;
  if (status === "part_paid") return { ...t, amount_paid_cents: 1, amount_due_cents: t.total_cents - 1 };
  if (status === "paid") return { ...t, amount_paid_cents: t.total_cents, amount_due_cents: 0 };
  // The journal's void: the whole total in the void bucket (#436, billing ruling 272).
  if (status === "void") return { ...t, amount_void_cents: t.total_cents, amount_due_cents: 0 };
  return t;
}

Deno.test("checkStoredEndpoints — a draft or void invoice may leave a leg unplaced; nothing live may", () => {
  const unplaced = { uid: null, address: null, instructions: null, contact: null };
  const withLeg = (status: InvoiceStatusType, collection: typeof unplaced | typeof placedEndpoint) => ({
    ...validInvoice,
    status,
    totals: settledAs(status),
    destinations: [{ ...validDestination, collection }],
  });
  assertEquals(InvoiceSchema.safeParse(withLeg("draft", unplaced)).success, true, "a draft is still being built");
  // A void invoice is terminal and bills nothing — an unplaced draft must be voidable.
  const voided = InvoiceSchema.safeParse(withLeg("void", unplaced));
  assertEquals(voided.success, true, JSON.stringify(voided.error?.issues));
  for (const status of ["issued", "part_paid", "paid"] as const) {
    const result = InvoiceSchema.safeParse(withLeg(status, unplaced));
    assertEquals(result.success, false, `${status} with an unplaced leg`);
    if (!result.success) {
      const paths = result.error.issues.map((i) => i.path.join("."));
      assert(paths.includes("destinations.0.collection.uid"), paths.join(", "));
      assert(paths.includes("destinations.0.collection.address"), paths.join(", "));
      assert(!paths.some((p) => p.startsWith("destinations.0.delivery")), "the placed leg is not reported");
    }
    assertEquals(InvoiceSchema.safeParse(withLeg(status, placedEndpoint)).success, true, `${status} placed`);
  }
});

Deno.test("unplacedEndpoints — the refinement as data, so a writer can 400 on it", () => {
  const unplaced = { uid: null, address: null };
  const rental = [{ type: "rental" }];
  for (const status of ["draft", "canceled", "void"]) {
    assertEquals(unplacedEndpoints(status, [{ delivery: unplaced, collection: unplaced }], rental), [], status);
    // …and a null collection leg beside a rental, which past draft is an `endpoint` gap.
    assertEquals(unplacedEndpoints(status, [{ delivery: unplaced, collection: null }], rental), [], `${status} null leg`);
  }
  for (const status of ["quoted", "committed", "issued", "paid"]) {
    assertEquals(unplacedEndpoints(status, [{ delivery: unplaced, collection: unplaced }], rental).length, 4, status);
  }
  assertEquals(unplacedEndpoints("committed", [{ delivery: placedEndpoint, collection: placedEndpoint }], rental), []);
  assertEquals(
    unplacedEndpoints("committed", [{ delivery: placedEndpoint, collection: { uid: "x", address: null } }], rental),
    [{ index: 0, side: "collection", field: "address" }],
  );
});

Deno.test("unplacedEndpoints — a null collection leg is legal exactly when nothing comes back", async (t) => {
  await t.step("no rental: a null leg is no gap, past draft included", () => {
    assertEquals(unplacedEndpoints("committed", [{ delivery: placedEndpoint, collection: null }], [{ type: "sale" }]), []);
  });
  await t.step("a rental: a null leg is ONE gap, named `endpoint`, not two halves", () => {
    assertEquals(
      unplacedEndpoints("committed", [{ delivery: placedEndpoint, collection: null }], [{ type: "sale" }, { type: "rental" }]),
      [{ index: 0, side: "collection", field: "endpoint" }],
    );
  });
  await t.step("a draft with a rental may still hold a null leg", () => {
    assertEquals(unplacedEndpoints("draft", [{ delivery: placedEndpoint, collection: null }], [{ type: "rental" }]), []);
  });
  await t.step("control: an UNPLACED leg on a sales-only document is still two gaps", () => {
    // `null` means "collects nothing"; `{ uid: null, address: null }` means "not
    // picked yet", and past draft that stays refused whatever the items are.
    assertEquals(unplacedEndpoints("committed", [{ delivery: placedEndpoint, collection: { uid: null, address: null } }], []).length, 2);
  });
});

Deno.test("InvoiceSchema accepts part_paid and void statuses", () => {
  assertEquals(InvoiceSchema.safeParse({ ...validInvoice, status: "part_paid", totals: settledAs("part_paid") }).success, true);
  assertEquals(InvoiceSchema.safeParse({ ...validInvoice, status: "void", totals: settledAs("void") }).success, true);
});

Deno.test("InvoiceSchema accepts optional fields", () => {
  const doc = {
    ...validInvoice,
    subject: "March rental",
    reference: "PO-123",
    due_date: "2026-04-01T00:00:00.000-05:00",
  };
  assertEquals(InvoiceSchema.safeParse(doc).success, true);
});

Deno.test("InvoiceSchema accepts legacy CRMS fields", () => {
  const doc = {
    ...validInvoice,
    crms_id: 500,
    crms_opportunity_ids: [100, 200],
    counterparty: {
      ...validInvoice.counterparty,
      crms_id: 100,
    },
    items: [ORDER_DIVIDER, {
      ...validLine,
      crms_id: 42,
    }],
  };
  assertEquals(InvoiceSchema.safeParse(doc).success, true);
});

Deno.test("InvoiceSchema rejects removed legacy item-level tax_profile field", () => {
  const doc = {
    ...validInvoice,
    items: [ORDER_DIVIDER, {
      ...validLine,
      price: {
        ...validLine.price,
        tax_profile: "tax_chicago_rental_tax",
      },
    }],
  };
  assertEquals(InvoiceSchema.safeParse(doc).success, false);
});

Deno.test("InvoiceSchema carries settlement totals without a payments array", () => {
  // `payments[]` was deleted 2026-08-03. The totals it used to sit beside are
  // now derived from the `settlements` journal by `recomputeSettlementTotals`.
  const doc = {
    ...validInvoice,
    status: "part_paid",
    totals: {
      ...validInvoice.totals,
      amount_paid_cents: 25000,
      amount_due_cents: 25000,
    },
  };
  assertEquals(InvoiceSchema.safeParse(doc).success, true);
});

Deno.test("InvoiceSchema rejects additional properties", () => {
  const doc = { ...validInvoice, bogus: true };
  assertEquals(InvoiceSchema.safeParse(doc).success, false);
});

Deno.test("InvoiceSchema accepts line item with path", () => {
  const doc = {
    ...validInvoice,
    items: [ORDER_DIVIDER, {
      ...validLine,
      path: ["dest1000000000000000", "group100000000000000"],
    }],
  };
  assertEquals(InvoiceSchema.safeParse(doc).success, true);
});

Deno.test("InvoiceSchema accepts group item in items array", () => {
  const doc = {
    ...validInvoice,
    items: [
      ORDER_DIVIDER,
      {
        uid: "550e8400-e29b-41d4-a716-446655440000",
        type: "group",
        name: "Lighting Package",
        description: "",
        path: [],
      },
      validLine,
    ],
  };
  assertEquals(InvoiceSchema.safeParse(doc).success, true);
});

Deno.test("InvoiceSchema accepts destination item in items array", () => {
  const doc = {
    ...validInvoice,
    items: [
      ORDER_DIVIDER,
      {
        uid: "550e8400-e29b-41d4-a716-446655440001",
        type: "destination",
        name: "Main Venue",
        description: "",
        path: [],
        path_extension_for: null,
      },
      validLine,
    ],
  };
  assertEquals(InvoiceSchema.safeParse(doc).success, true);
});

Deno.test("InvoiceSchema accepts mixed items (line + group + destination)", () => {
  const doc = {
    ...validInvoice,
    items: [
      ORDER_DIVIDER,
      {
        uid: "550e8400-e29b-41d4-a716-446655440001",
        type: "destination",
        name: "Main Venue",
        description: "",
        path: [],
        path_extension_for: null,
      },
      {
        uid: "550e8400-e29b-41d4-a716-446655440000",
        type: "group",
        name: "Lighting Package",
        description: "",
        path: ["550e8400-e29b-41d4-a716-446655440001"],
      },
      {
        ...validLine,
        path: ["550e8400-e29b-41d4-a716-446655440001", "550e8400-e29b-41d4-a716-446655440000"],
      },
    ],
  };
  assertEquals(InvoiceSchema.safeParse(doc).success, true);
});

Deno.test("InvoiceSchema accepts transaction_fees in totals", () => {
  const doc = {
    ...validInvoice,
    totals: {
      ...validInvoice.totals,
      transaction_fees: [{
        uid: "fee10000000000000000",
        name: "Credit Card Fee",
        rate: 3,
        type: "percent",
        amount_cents: 1500,
      }],
      total_cents: 51500,
      amount_due_cents: 51500,
    },
  };
  assertEquals(InvoiceSchema.safeParse(doc).success, true);
});

Deno.test("BOTH invoice input arms accept `reference` as `null` — the seed's own shape", () => {
  // 🔴 The round-trip, not a hand-built payload: `getInitialValues` reads the
  // STORED schema, where `reference` is bare `.nullable()`, so it seeds it as
  // `null`. The manager drafts an invoice by projecting that seed straight
  // through these input arms. While they were `.optional()` alone, the system
  // refused a payload it had produced itself — `expected string, received null`
  // — and invoice drafting was unreachable from the manager's own flow.
  //
  // ⚠️ Asserting on the SEED is what makes this test honest. Writing
  // `{ reference: null }` by hand would pass the moment someone re-tightened the arm
  // and changed the seed to match, which is the fixed-point trap: a check that
  // can only ever agree with the thing it is checking.
  //
  // ⭐ SURVIVED the `external_notes`/`internal_notes` → `notes` consolidation
  // (2026-09-06) rather than dying with its field. The property it guards is
  // about the SEED reaching the input arms, not about which field carries it,
  // and the stored arm going from `.nullable().optional()` to bare `.nullable()`
  // does not change what `getInitialValues` produces for it.
  //
  // ⭐ And survived `notes`' own removal (2026-11-28, one-document-model ruling
  // 209 / core#152): retargeted to `reference`, which has the same shape — bare
  // `.nullable()` stored, `.nullable().optional()` on both input arms.
  const seed = getInitialValues(InvoiceSchema) as Record<string, unknown>;
  assertEquals(seed.reference, null, "the stored seed really is null");

  const base = {
    uuid_session: "3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b",
    counterparty: { uid: "testorg1000000000000" },
    status: "draft",
    query_by_orders: ["testorder10000000001"],
    reference: seed.reference,
  };
  const created = CreateInvoiceInput.safeParse(base);
  assertEquals(
    created.success,
    true,
    created.success ? "" : JSON.stringify(created.error.issues),
  );

  // ⚠️ The UPDATE arm had the identical gap and is easy to fix only on the
  // create side — an operator clearing a reference sends `null` here.
  const updated = UpdateInvoiceInput.safeParse({
    version: 0,
    reference: null,
  });
  assertEquals(
    updated.success,
    true,
    updated.success ? "" : JSON.stringify(updated.error.issues),
  );
});

Deno.test("CreateInvoiceInput accepts valid input", () => {
  const input = {
    uuid_session: "3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b",
    query_by_orders: ["order100000000000000"],
    counterparty: { uid: "org10000000000000000" },
  };
  assertEquals(CreateInvoiceInput.safeParse(input).success, true);
});

Deno.test("CreateInvoiceInput requires at least one order", () => {
  const input = {
    uuid_session: "3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b",
    query_by_orders: [],
    counterparty: { uid: "org10000000000000000" },
  };
  assertEquals(CreateInvoiceInput.safeParse(input).success, false);
});

Deno.test("CreateInvoiceInput accepts items with path and destination fields", () => {
  const input = {
    uuid_session: "3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b",
    query_by_orders: ["order100000000000000"],
    counterparty: { uid: "org10000000000000000" },
    items: [
      inputDivider("destination", { uid: "dest1000000000000000", name: "Venue", path: ["dest1000000000000000"] }),
      inputDivider("group", { uid: "group100000000000000", name: "Lighting", path: ["dest1000000000000000", "group100000000000000"] }),
      inputLine({ path: ["dest1000000000000000", "group100000000000000"] }),
    ],
  };
  assertEquals(CreateInvoiceInput.safeParse(input).success, true);
});

Deno.test("InvoiceSchema accepts order divider item in items array", () => {
  const doc = {
    ...validInvoice,
    items: [
      {
        uid: "550e8400-e29b-41d4-a716-446655440002",
        type: "order",
        name: "Order #1001",
        description: "",
        path: [],
      },
      {
        ...validLine,
        path: ["550e8400-e29b-41d4-a716-446655440002"],
      },
    ],
  };
  assertEquals(InvoiceSchema.safeParse(doc).success, true);
});

// Option B (Phase A relaxation): the order divider's uid is the source order's
// Firestore doc-id (NOT a uuid) and carries no uid_order. This doc would FAIL
// under the pre-A schema (uid: z.uuid() + uid_order required) and must pass now.
Deno.test("InvoiceSchema accepts an Option-B order divider: Firestore-id uid, no uid_order", () => {
  const doc = {
    ...validInvoice,
    items: [
      {
        uid: "k7Hq2mNpQ4rStUvWxYz0",
        type: "order",
        name: "Order #1001",
        path: [],
        description: "",
      },
      {
        ...validLine,
        path: ["k7Hq2mNpQ4rStUvWxYz0"],
      },
    ],
  };
  assertEquals(InvoiceSchema.safeParse(doc).success, true);
});

// Phase D: uid_order is removed from the order-divider doc schema. A divider
// still carrying it is rejected — strictObject surfaces unrecognized_keys on the
// bare member (InvoiceSchema.items is a plain union, so its top-level code would
// be invalid_union instead — assert against the member to pin the real reason).
Deno.test("InvoiceDocOrderItem rejects a uid_order key (Phase D: field removed)", () => {
  const result = InvoiceDocOrderItem.safeParse({
    uid: "order100000000000000",
    type: "order",
    name: "Order #1001",
    path: [],
    uid_order: "order100000000000000",
    description: "",
  });
  assertEquals(result.success, false);
  if (!result.success) {
    assertEquals(result.error.issues[0].code, "unrecognized_keys");
  }
});

Deno.test("InvoiceSchema accepts full multi-order hierarchy", () => {
  const doc = {
    ...validInvoice,
    query_by_orders: ["order100000000000000", "order-2"],
    items: [
      {
        uid: "550e8400-e29b-41d4-a716-446655440010",
        type: "order",
        name: "Order #1001",
        description: "",
        path: [],
      },
      {
        uid: "550e8400-e29b-41d4-a716-446655440001",
        type: "destination",
        name: "Main Venue",
        description: "",
        path: ["550e8400-e29b-41d4-a716-446655440010"],
        path_extension_for: null,
      },
      {
        ...validLine,
        path: ["550e8400-e29b-41d4-a716-446655440010", "550e8400-e29b-41d4-a716-446655440001"],
      },
      {
        uid: "550e8400-e29b-41d4-a716-446655440020",
        type: "order",
        name: "Order #1002",
        description: "",
        path: [],
      },
      {
        ...lineItemBase,
        uid: "item2000000000000000",
        type: "sale",
        name: "Tripod Sale",
        quantity: 2,
        price: {
          ...priceBase,
          ...fixedPrice(20000),
          subtotal_cents: 40000,
          subtotal_discounted_cents: 40000,
          total_cents: 40000,
        },
        path: ["550e8400-e29b-41d4-a716-446655440020"],
      },
    ],
  };
  assertEquals(InvoiceSchema.safeParse(doc).success, true);
});

Deno.test("CreateInvoiceInput accepts order divider items", () => {
  const input = {
    uuid_session: "3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b",
    query_by_orders: ["order100000000000000"],
    counterparty: { uid: "org10000000000000000" },
    items: [
      inputDivider("order", { uid: "orderdiv100000000000", name: "Order #1001", path: ["orderdiv100000000000"] }),
      inputDivider("destination", { uid: "dest1000000000000000", name: "Venue", path: ["orderdiv100000000000"] }),
      inputLine({ path: ["orderdiv100000000000", "dest1000000000000000"] }),
    ],
  };
  assertEquals(CreateInvoiceInput.safeParse(input).success, true);

  // The transitional `uid_order` this test used to carry is now rejected rather
  // than ignored. Phase D made the divider's identity the source order's uid;
  // the field has had no reader since, and the manager stopped sending it.
  const withRetiredField = {
    ...input,
    items: [{ ...input.items[0], uid_order: "order100000000000000" }],
  };
  assertEquals(CreateInvoiceInput.safeParse(withRetiredField).success, false);
});

Deno.test("UpdateInvoiceInput requires version", () => {
  const input = { status: "issued" };
  assertEquals(UpdateInvoiceInput.safeParse(input).success, false);
  assertEquals(UpdateInvoiceInput.safeParse({ ...input, version: 1 }).success, true);
});

// ── Invoice item input — the discriminated boundary ───────────────

Deno.test("CreateInvoiceInput: an item must declare its type", () => {
  // `type` was `.optional()`, which is why `buildInvoiceItems` carried two
  // `item.type ?? "rental"` defaults — defaulting an under-specified item into
  // the ONE type whose stored contract demands a `price.replacement`.
  const bad = CreateInvoiceInput.safeParse({
    uuid_session: "3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b",
    query_by_orders: ["order100000000000000"],
    counterparty: { uid: "org10000000000000000" },
    items: [{ uid: "item1000000000000000", name: "Spot Light", quantity: 1 }],
  });
  assertEquals(bad.success, false);
  assertEquals(bad.error?.issues[0].path, ["items", 0, "type"]);
});

Deno.test("CreateInvoiceInput: a divider cannot carry a price or a quantity", () => {
  const bad = CreateInvoiceInput.safeParse({
    uuid_session: "3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b",
    query_by_orders: ["order100000000000000"],
    counterparty: { uid: "org10000000000000000" },
    items: [inputDivider("order", { uid: "order100000000000000", name: "Order #1", path: ["order100000000000000"], quantity: 2, price: { ...fdwPrice(1000, 5) } })],
  });
  assertEquals(bad.success, false);
  assertEquals(bad.error?.issues[0].code, "unrecognized_keys");
});

Deno.test("UpdateInvoiceInput: a line ships back with its stored extras", () => {
  // Same asymmetry as the order side: the line arm strips, the divider arms
  // reject. A stored invoice line carries xero_id/crms_id/computed price fields.
  const ok = UpdateInvoiceInput.safeParse({
    version: 1,
    items: [inputLine({
      path: ["order100000000000000"],
      price: { ...fdwPrice(10000, 5), subtotal_cents: 10000, total_cents: 10900 },
      xero_id: "550e8400-e29b-41d4-a716-446655440099",
      crms_id: 4021,
    })],
  });
  assertEquals(ok.success, true);
  const item = (ok.data as unknown as { items: Array<Record<string, unknown>> }).items[0];
  assertEquals(item.xero_id, undefined);
  assertEquals(item.crms_id, undefined);
  // The computed half of the price is stripped too — this path recomputes.
  assertEquals((item.price as Record<string, unknown>).subtotal_cents, undefined);
});

Deno.test("UpdateInvoiceInput: percent_of_total is inexpressible on an input line", () => {
  const bad = UpdateInvoiceInput.safeParse({
    version: 1,
    items: [inputLine({ price: { price_formula: null, rates: [], base_percent: 3 } })],
  });
  assertEquals(bad.success, false);
  assertEquals(bad.error?.issues[0].path, ["items", 0, "price", "base_percent"]);
});

Deno.test("CreateInvoiceInput: an invoice may still start with a line item", () => {
  // Unlike CreateOrderInput there is NO "first item must be a destination"
  // refine here, and there must not be: 28 prod invoices are flat CRMS invoices
  // that start with a line.
  assertEquals(
    CreateInvoiceInput.safeParse({
      uuid_session: "3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b",
      query_by_orders: ["order100000000000000"],
      counterparty: { uid: "org10000000000000000" },
      items: [inputLine({ type: "service", name: "Delivery" })],
    }).success,
    true,
  );
});

// ── The three-term settlement identity ───────────────────────────
//
// `amount_paid + amount_credited + amount_due === total`. Shipped here rather
// than as a parnas Item 3 step, and with `void` exempt from the start —
// `markInvoiceVoidedFromXero` zeroes both amounts while keeping `total`, which
// is exactly the 4 corpus-wide violators, all of them void.

const withTotals = (t: Record<string, number>) => ({
  ...validInvoice,
  totals: { ...validInvoice.totals, ...t },
});

Deno.test("the identity refine rejects a three-term violation", () => {
  const bad = InvoiceSchema.safeParse(
    withTotals({ total_cents: 100000, amount_paid_cents: 40000, amount_credited_cents: 10000, amount_due_cents: 40000 }),
  );
  assertEquals(bad.success, false);
  assertEquals(bad.error?.issues[0].path, ["totals", "amount_due_cents"]);
});

Deno.test("the identity refine accepts a fully-credited invoice", () => {
  // #1301's shape: billed 18,196 / collected 16,000 / wrote off 2,196.
  assertEquals(
    InvoiceSchema.safeParse(
      withTotals({ total_cents: 1_819_600, amount_paid_cents: 1_600_000, amount_credited_cents: 219_600, amount_due_cents: 0 }),
    ).success,
    true,
  );
});

Deno.test("the identity refine accepts a credit with ZERO cash — #1322's shape", () => {
  assertEquals(
    InvoiceSchema.safeParse(
      withTotals({ total_cents: 449_562, amount_paid_cents: 0, amount_credited_cents: 449_562, amount_due_cents: 0 }),
    ).success,
    true,
  );
});

Deno.test("the identity refine is EXACT — there is no tolerance left to tolerate", () => {
  // ⚠️ **This test replaces one that could not survive the migration**, and
  // deleting rather than converting it is the point.
  //
  // It used to read *"tolerates a half-cent, not a whole one"* and asserted
  // that `amount_paid_cents: 100_000` against a `total_cents: 100_000` parsed clean, because
  // the refine allowed `<= 0.005`. Scaled by 100 that fixture is 99,999.6
  // cents — not an integer, so it is unrepresentable as an `amount_paid_cents`
  // and `z.int()` rejects it before the refine is ever reached. A mechanical
  // ×100 pass would have produced a test that still passed, for a reason with
  // nothing to do with the identity it claims to check.
  //
  // The half-cent gap it was written to permit is now unrepresentable by
  // construction, so what is left to assert is the identity itself: exact, and
  // a one-cent gap — the smallest gap that can still exist — is rejected.
  assertEquals(
    InvoiceSchema.safeParse(
      withTotals({ total_cents: 100_000, amount_paid_cents: 100_000, amount_due_cents: 0 }),
    ).success,
    true,
  );
  assertEquals(
    InvoiceSchema.safeParse(
      withTotals({ total_cents: 100_000, amount_paid_cents: 99_999, amount_due_cents: 0 }),
    ).success,
    false,
    "a one-cent gap is a real projection defect and must not parse",
  );
  // And a non-integer cent count cannot even reach the refine.
  assertEquals(
    InvoiceSchema.safeParse(
      withTotals({ total_cents: 100_000, amount_paid_cents: 99_999.6, amount_due_cents: 0 }),
    ).success,
    false,
    "amount_paid_cents is z.int() — a fractional cent is not a representable amount",
  );
});

Deno.test("VOID is NOT exempt any more — the identity holds on all four buckets (#436)", () => {
  // The inverse of the test this replaces. That one asserted a void invoice
  // could carry `paid 0 / credited 0 / due 0` against a 247,000 total, because
  // `amount_due_cents` was FORCED to zero by the void writer while the journal
  // still folded to `total`. The exemption is what made the class invisible: an
  // invoice voided by a path that never zeroed the balance parsed exactly as
  // cleanly as one that had, and 7 prod invoices sat that way.
  //
  // A void is now a `void` settlement summing into `amount_void_cents`, so the
  // 0 is DERIVED and the status has stopped participating in the arithmetic.
  assertEquals(
    InvoiceSchema.safeParse({
      ...withTotals({ total_cents: 247_000, amount_paid_cents: 0, amount_credited_cents: 0, amount_due_cents: 0 }),
      status: "void",
    }).success,
    false,
    "a void invoice with no void bucket is now a projection defect, not an exempt shape",
  );

  // The shape the journal actually produces: the whole total in the void bucket.
  assertEquals(
    InvoiceSchema.safeParse({
      ...withTotals({
        total_cents: 247_000,
        amount_paid_cents: 0,
        amount_credited_cents: 0,
        amount_void_cents: 247_000,
        amount_due_cents: 0,
      }),
      status: "void",
    }).success,
    true,
  );

  // Reaching this state on a live `issued` invoice takes a void row without the
  // status move: since the status is refined against the derivation, that is
  // refused at the write rather than left for an audit to report.
  const live = InvoiceSchema.safeParse({
    ...withTotals({
      total_cents: 247_000,
      amount_paid_cents: 0,
      amount_credited_cents: 0,
      amount_void_cents: 247_000,
      amount_due_cents: 0,
    }),
    status: "issued",
  });
  assertEquals(live.success, false);
  // Two refines read it: the status derivation, and the void-iff rule
  // (billing ruling 272) — void money on a live invoice is a void the status forgot.
  assertEquals(live.error!.issues.map((i) => i.message), [
    "status must equal deriveInvoiceStatus over the totals",
    "an invoice is void exactly when it carries a void stamp or void money",
  ]);
});

Deno.test("settlement totals are REQUIRED — the W2 cutover stamps every invoice (billing ruling 272)", () => {
  for (const key of ["amount_credited_cents", "amount_void_cents"] as const) {
    const totals = Object.fromEntries(Object.entries(validInvoice.totals).filter(([k]) => k !== key));
    const r = InvoiceSchema.safeParse({ ...validInvoice, totals });
    assertEquals(r.success ? [] : r.error.issues.map((x) => x.path.join(".")), [`totals.${key}`], `without ${key}`);
  }
});

Deno.test("void iff a void stamp or void money — the bill's rule (billing ruling 272)", () => {
  const zero = { ...validInvoice.totals, total_cents: 0, amount_paid_cents: 0, amount_credited_cents: 0, amount_void_cents: 0, amount_due_cents: 0 };
  const paths = (doc: Record<string, unknown>) => {
    const r = InvoiceSchema.safeParse(doc);
    return r.success ? [] : r.error.issues.map((x) => x.path.join("."));
  };
  // A $0 void folds to 0 money, so only the stamp records it.
  const zeroVoid = { ...validInvoice, items: [], status: "void", totals: zero };
  assertEquals(paths({ ...zeroVoid, voided_at: mockTimestamp }), []);
  assertEquals(paths(zeroVoid), ["status"], "a $0 void with no stamp says nothing");
  // A stamp on a live invoice is a void that the status forgot.
  assertEquals(paths({ ...validInvoice, voided_at: mockTimestamp }), ["status"]);
  // A pre-stamp void still says so in its money.
  assertEquals(paths({ ...validInvoice, status: "void", totals: settledAs("void") }), []);
});

Deno.test("payments is REJECTED now — the strict object is what enforces the deletion", () => {
  // The inverse of the test this replaces. `payments[]` survived one beta purely
  // as parse tolerance, because a strictObject would have failed every
  // un-migrated invoice on its next write. `--drop-legacy` stripped the field
  // from all 967 prod / 968 dev invoices on 2026-08-02, so the same strictness
  // now runs the other way: an invoice cannot acquire a `payments` array again,
  // and a writer that tries gets a validation error rather than a silent second
  // settlement ledger.
  assertEquals(
    InvoiceSchema.safeParse({
      ...withTotals({ total_cents: 50000, amount_paid_cents: 50000, amount_due_cents: 0 }),
      payments: [{
        uid: "0195f3a1-0000-7000-8000-000000000002",
        xero_payment_id: "xp-1",
        date: "2026-03-01T00:00:00.000-06:00",
        amount_cents: 50000,
        reference: null,
        status: "active",
      }],
    }).success,
    false,
  );
  // …and the same document without it still parses, so the rejection is about
  // `payments` and not about the fixture drifting.
  assertEquals(
    InvoiceSchema.safeParse(withTotals({ total_cents: 50000, amount_paid_cents: 50000, amount_due_cents: 0 })).success,
    true,
  );
});

// ── INVOICE_STATUS_CONTRACTS ────────────────────────────────────
//
// Five hand-written status sets across four repos collapse onto this table's
// columns. The tests below assert what the `Readonly<Record<…>>` annotation
// cannot: the annotation forces every status to answer every column, but it
// says nothing about whether the ANSWERS are coherent.

Deno.test("every operator transition table row is transcribed, not imported", () => {
  // Deliberately a hand-written second statement of the same facts. Importing
  // the table and deriving the expectation from it would make this test agree
  // with the table wherever the table moved — the fixed-point trap this
  // campaign exists to remove. It is a golden: any edit here must be a
  // deliberate one, made in two places.
  const expected: Record<string, string[]> = {
    draft: ["issued", "void"],
    issued: ["void"],
    part_paid: ["void"],
    paid: ["void"],
    credited: ["void"],
    void: [], // terminal
  };
  for (const [from, tos] of Object.entries(expected)) {
    assertEquals(
      [...INVOICE_STATUS_CONTRACTS[from as InvoiceStatusType].operator_moves],
      tos,
      `operator_moves drifted for "${from}"`,
    );
  }
  assertEquals(Object.keys(INVOICE_STATUS_CONTRACTS).sort(), Object.keys(expected).sort());
});

Deno.test("live in Xero implies reached Xero — and the two differ on exactly `void`", () => {
  // The pair that looked like duplicates for as long as they were separate
  // constants. If they ever coincide, one of them has lost its reason to exist
  // and the collapse that was refused should be revisited deliberately.
  const live: string[] = [];
  const reached: string[] = [];
  for (const [status, c] of Object.entries(INVOICE_STATUS_CONTRACTS)) {
    if (c.live_in_xero) live.push(status);
    if (c.reached_xero) reached.push(status);
    assertEquals(!c.live_in_xero || c.reached_xero, true, `${status}: live but never reached`);
  }
  assertEquals(reached.filter((s) => !live.includes(s)), ["void"]);
});

Deno.test("a settled invoice accepts no further payment", () => {
  // `paid` and `void` are both frozen; the failure this forbids is a payment
  // recorded against a fully-settled invoice, which drives `amount_due`
  // negative and lets `deriveInvoiceStatus` re-derive `paid` from it — the
  // overpayment absorbed silently.
  for (const [status, c] of Object.entries(INVOICE_STATUS_CONTRACTS)) {
    assertEquals(!c.settled || !c.accepts_payment, true, `${status}: settled and still paying`);
  }
  // …and `paid` is settled while `issued`/`part_paid` are not, so the
  // implication above is not vacuously satisfied by an all-false column.
  assertEquals(INVOICE_STATUS_CONTRACTS.paid.settled, true);
  assertEquals(INVOICE_STATUS_CONTRACTS.issued.settled, false);
  assertEquals(INVOICE_STATUS_CONTRACTS.part_paid.accepts_payment, true);
});

Deno.test("`void` is terminal and nothing reaches it from itself", () => {
  assertEquals([...INVOICE_STATUS_CONTRACTS.void.operator_moves], []);
  assertEquals(canOperatorTransition("void", "issued"), false);
  assertEquals(canOperatorTransition("void", "draft"), false);
  assertEquals(canOperatorTransition("void", "paid"), false);
  assertEquals(canOperatorTransition("void", "part_paid"), false);
  assertEquals(canOperatorTransition("void", "void"), false);
});

Deno.test("canOperatorTransition answers false for a status outside the vocabulary", () => {
  // The `"voided"` class: a string that is not a member of the enum must not
  // throw on an undefined lookup, and must not read as permission either.
  assertEquals(canOperatorTransition("voided", "void"), false);
  assertEquals(canOperatorTransition("draft", "voided"), false);
  assertEquals(canOperatorTransition("", ""), false);
  // Non-vacuity: the function does say yes to something.
  assertEquals(canOperatorTransition("draft", "issued"), true);
});

Deno.test("each derived status list matches its column and none is empty", () => {
  const from = (col: "reached_xero" | "live_in_xero" | "settled" | "accepts_payment") =>
    (Object.keys(INVOICE_STATUS_CONTRACTS) as InvoiceStatusType[])
      .filter((s) => INVOICE_STATUS_CONTRACTS[s][col]).sort();
  assertEquals([...REACHED_XERO_STATUSES].sort(), from("reached_xero"));
  assertEquals([...LIVE_IN_XERO_STATUSES].sort(), from("live_in_xero"));
  assertEquals([...SETTLED_STATUSES].sort(), from("settled"));
  assertEquals([...ACCEPTS_PAYMENT_STATUSES].sort(), from("accepts_payment"));
  // An empty list would silently disable whatever query consumes it — a
  // `not-in []` filter matches everything, which is how the `"voided"` defect
  // behaved. Pin the memberships that queries actually depend on.
  assertEquals([...SETTLED_STATUSES].sort(), ["credited", "paid", "void"]);
  assertEquals([...LIVE_IN_XERO_STATUSES].sort(), ["credited", "issued", "paid", "part_paid"]);
  assertEquals([...ACCEPTS_PAYMENT_STATUSES].sort(), ["issued", "part_paid"]);
  assertEquals([...REACHED_XERO_STATUSES].sort(), ["credited", "issued", "paid", "part_paid", "void"]);
});

Deno.test("deriveInvoiceStatus never leaves a terminal status, and never invents one", () => {
  // The status writer that legitimately moves OUTSIDE `operator_moves` — which
  // is why the column is named for the operator and not for legality. Pinned
  // here so a future reader who applies `operator_moves` to this path finds a
  // red test rather than a broken Xero void.
  assertEquals(derive("draft", 500, 0), "draft");
  assertEquals(derive("void", 0, 500), "void");
  assertEquals(derive("issued", 0, 500), "issued");
  assertEquals(derive("issued", 100, 400), "part_paid");
  assertEquals(derive("issued", 500, 0), "paid");
  // `issued → part_paid` and `issued → paid` are BOTH absent from
  // `operator_moves.issued`, and both are correct here.
  assertEquals(INVOICE_STATUS_CONTRACTS.issued.operator_moves.includes("part_paid"), false);
  assertEquals(INVOICE_STATUS_CONTRACTS.issued.operator_moves.includes("paid"), false);
});

Deno.test("UpdateInvoiceInput.due_date: null is the clear verb, \"\" is still not", async (t) => {
  // manager#326 — the control cleared to `""`, which fails `chicagoStartOfDay()`,
  // so the store aborted before any request and the field showed an error
  // indicator with no message. The repair is a null arm, NOT a looser string:
  // `""` has to stay rejected or the same silent-abort path reopens for an
  // operator who types and deletes a character.
  const base = { version: 1 };
  const cases: Array<[string, unknown, boolean]> = [
    ["null clears", null, true],
    ["absent preserves", undefined, true],
    ["a Chicago start-of-day is accepted", "2026-08-23T00:00:00.000-05:00", true],
    ["empty string is rejected", "", false],
    ["a bare calendar date is rejected", "2026-08-23", false],
  ];
  for (const [label, value, expected] of cases) {
    await t.step(label, () => {
      const input = value === undefined ? base : { ...base, due_date: value };
      assertEquals(UpdateInvoiceInput.safeParse(input).success, expected);
    });
  }

  // The clear arm has to survive to the consumer as a distinguishable value —
  // `null` and "absent" mean different things on this input and a parse that
  // collapsed one into the other would make the verb unreadable.
  const cleared = UpdateInvoiceInput.safeParse({ ...base, due_date: null });
  assert(cleared.success);
  assertEquals(cleared.data.due_date, null);
  assertEquals("due_date" in cleared.data, true);
  const untouched = UpdateInvoiceInput.safeParse(base);
  assert(untouched.success);
  assertEquals(untouched.data.due_date, undefined);
});

Deno.test("Invoice.due_date: one empty spelling, null, with its mirror (billing ruling 274)", () => {
  // The question this test used to pin — whether an explicit null on the
  // optional int64 `due_date_fs` Typesense field is safe — is answered by the
  // bill, which always stored null: 369 prod bills carry `due_date_fs: null`
  // and index with the field omitted (prod bill #409, 2026-12-04). So the
  // invoice takes the bill's spelling, and an absent key is refused.
  const base = { ...validInvoice, due_date: null, due_date_fs: null };
  assertEquals(InvoiceSchema.safeParse(base).success, true);
  for (const key of ["due_date", "due_date_fs"] as const) {
    const rest = Object.fromEntries(Object.entries(base).filter(([k]) => k !== key));
    const r = InvoiceSchema.safeParse(rest);
    assertEquals(r.success ? [] : r.error.issues.map((x) => x.path.join(".")), [key], `without ${key}`);
  }
  const half = InvoiceSchema.safeParse({ ...base, due_date_fs: mockTimestamp });
  assertEquals(half.success ? [] : half.error.issues.map((x) => x.path.join(".")), ["due_date_fs"]);
});

/**
 * The PDF journal and its render-param stamps (api-cloudrun#651).
 *
 * `pdf_versions` is required as of the documents-menu campaign — licensed by
 * `createInvoice`, which has always written `pdf_versions: []` on create, so the
 * 143 prod invoices lacking the key are legacy rather than current output. The
 * two `params` maps record what each artifact was ACTUALLY rendered at, as
 * `resolveRenderParams` resolved it; `{}` means nothing was recorded.
 */
Deno.test("InvoiceSchema accepts a pdf_versions row carrying its render params", () => {
  const res = InvoiceSchema.safeParse({
    ...validInvoice,
    pdf_versions: [{
      version: 1,
      file_key: `invoices/${validInvoice.uid}/11111111-2222-4333-8444-555555555555.pdf`,
      created_at: mockTimestamp,
      created_by: { uid: "u1000000000000000000", name: "Tester" },
      deleted_at: null,
      params: { hide_zero_priced_components: true },
      params_context: {
        uid_template_version: "testtplversion000001",
        params: [{ key: "hide_zero_priced_components", type: "boolean", label: "Hide zero-priced components", default: false }],
      },
      source_hash: "1:abc123def",
    }],
  });
  assertEquals(res.success, true);
});

Deno.test("InvoiceSchema rejects a pdf_versions row with no source_hash", () => {
  const res = InvoiceSchema.safeParse({
    ...validInvoice,
    pdf_versions: [{
      version: 1,
      file_key: `invoices/${validInvoice.uid}/11111111-2222-4333-8444-555555555555.pdf`,
      created_at: mockTimestamp,
      created_by: { uid: "u1000000000000000000", name: "Tester" },
      deleted_at: null,
      params: {},
      params_context: null,
    }],
  });
  assertEquals(res.success, false);
});

Deno.test("InvoiceSchema rejects a pdf_versions row with no params key", () => {
  const res = InvoiceSchema.safeParse({
    ...validInvoice,
    pdf_versions: [{
      version: 1,
      file_key: `invoices/${validInvoice.uid}/11111111-2222-4333-8444-555555555555.pdf`,
      created_at: mockTimestamp,
      created_by: { uid: "u1000000000000000000", name: "Tester" },
      deleted_at: null,
      params_context: null,
    }],
  });
  assertEquals(res.success, false);
});

Deno.test("InvoiceSchema rejects a non-boolean render param value", () => {
  const res = InvoiceSchema.safeParse({
    ...validInvoice,
    pdf_versions: [{
      version: 1,
      file_key: `invoices/${validInvoice.uid}/11111111-2222-4333-8444-555555555555.pdf`,
      created_at: mockTimestamp,
      created_by: { uid: "u1000000000000000000", name: "Tester" },
      deleted_at: null,
      params: { hide_zero_priced_components: "true" },
      params_context: null,
      source_hash: "1:abc123def",
    }],
  });
  assertEquals(res.success, false);
});

Deno.test("InvoiceSchema requires pdf_versions", () => {
  const doc = { ...validInvoice } as Record<string, unknown>;
  delete doc.pdf_versions;
  assertEquals(InvoiceSchema.safeParse(doc).success, false);
});

// api-cloudrun#1129: the four draft-PDF fields were purged from storage in both
// projects and then deleted, so a strict invoice now refuses each of them.
for (const [field, value] of [
  ["uploadcare_uuid", "11111111-2222-4333-8444-555555555555"],
  ["pdf_generated_at", mockTimestamp],
  ["pdf_params", {}],
  ["pdf_params_context", null],
] as const) {
  Deno.test(`InvoiceSchema rejects the retired draft-PDF field ${field}`, () => {
    assertEquals(InvoiceSchema.safeParse({ ...validInvoice, [field]: value }).success, false);
  });
}

Deno.test("InvoiceSchema requires params_context on a pdf_versions row", () => {
  const res = InvoiceSchema.safeParse({
    ...validInvoice,
    pdf_versions: [{
      version: 1,
      file_key: `invoices/${validInvoice.uid}/11111111-2222-4333-8444-555555555555.pdf`,
      created_at: mockTimestamp,
      created_by: { uid: "u1000000000000000000", name: "Tester" },
      deleted_at: null,
      params: {},
    }],
  });
  assertEquals(res.success, false);
});

// ── substituted_for (manager#399, manager#414) ──────────────────

Deno.test("substituted_for: `[]` is the ordinary state, and an ABSENT key is refused (ruling 204)", () => {
  // Every line states the key; a line that stands in for nothing states `[]`.
  const line = { ...lineItemBase, uid: "Item0000000000000001", type: "rental", name: "Light", path: ["Item0000000000000001"], substituted_for: [] };
  const parsed = InvoiceDocLineItem.safeParse(line);
  assertEquals(parsed.success, true, JSON.stringify(parsed.success ? {} : parsed.error.issues));
  const { substituted_for: _absent, ...withoutKey } = line;
  const refused = InvoiceDocLineItem.safeParse(withoutKey);
  assertEquals(refused.error?.issues.map((i) => i.path.join(".")), ["substituted_for"]);
});

Deno.test("substituted_for: an entry list is accepted and NULL is refused", () => {
  // ⚠️ Both halves matter. `null` being refused is what makes "absent" the only
  // spelling of "not a substitution" — two spellings of one state is what the
  // repo's nullable-over-optional ruling exists to prevent, and here it is
  // enforced by choosing ONE of them rather than accepting both.
  const line = {
    ...lineItemBase,
    uid: "Item0000000000000002",
    type: "rental",
    name: "Light Y",
    path: ["Item0000000000000002"],
    substituted_for: [{ path: ["Destination000000001", "Item0000000000000001"], quantity: 1 }],
  } as Record<string, unknown>;

  const ok = InvoiceDocLineItem.safeParse(line);
  assertEquals(ok.success, true, JSON.stringify(ok.success ? {} : ok.error.issues));

  assertEquals(
    InvoiceDocLineItem.safeParse({ ...line, substituted_for: null }).success,
    false,
  );
});

Deno.test("path_substituted_for is gone from the stored line — a document still carrying it is refused (S4)", () => {
  // The contract step of manager#414: the legacy key is no longer declared, and
  // the line is a strictObject, so any stored document still carrying it fails
  // to parse. Both corpora must scan to 0 before this publishes.
  const line = {
    ...lineItemBase,
    uid: "Item0000000000000002",
    type: "rental",
    name: "Light Y",
    path: ["Item0000000000000002"],
  } as Record<string, unknown>;
  assertEquals(InvoiceDocLineItem.safeParse(line).success, true);
  assertEquals(
    InvoiceDocLineItem.safeParse({ ...line, path_substituted_for: ["Destination000000001", "Item0000000000000001"] }).success,
    false,
  );
});

Deno.test("substituted_for: the INPUT schema accepts it, or every PUT drops it", () => {
  // 🔴 `InvoiceItemInputLineInner` is a plain `z.object`, so an unknown key is
  // STRIPPED rather than rejected — and `buildInvoiceItems` rebuilds each stored
  // line from typed fields. A field missing from the input channel therefore
  // fails SILENTLY: the manager writes the substitution, the API accepts the
  // request, and the divergence record is simply gone from the stored document.
  const parsed = UpdateInvoiceInput.safeParse({
    version: 1,
    items: [inputLine({
      uid: "Item0000000000000002",
      path: ["Item0000000000000002"],
      substituted_for: [{ path: ["Destination000000001", "Item0000000000000001"], quantity: 1 }],
    })],
  });
  assertEquals(parsed.success, true, JSON.stringify(parsed.success ? {} : parsed.error.issues));
  const items = (parsed.success ? parsed.data.items : []) as unknown as Array<Record<string, unknown>>;
  assertEquals(items[0].substituted_for, [{ path: ["Destination000000001", "Item0000000000000001"], quantity: 1 }]);
});

Deno.test("reference is bounded at 255, matching the order and fulfillment grains", () => {
  // The invoice was the only one of the three without a bound (core#97
  // increment 1). Asserted on the FIELD rather than through a whole document,
  // so a failure is attributable to the bound and not to an unrelated required
  // key drifting underneath the fixture.
  // deno-lint-ignore no-explicit-any
  const reference = (InvoiceSchema as any)._zod.def.shape.reference;
  assertEquals(reference.safeParse("PO #12398").success, true);
  assertEquals(reference.safeParse(null).success, true, "null stays a legal reference");
  assertEquals(reference.safeParse("x".repeat(255)).success, true, "255 is the boundary and must pass");
  assertEquals(
    reference.safeParse("x".repeat(256)).success,
    false,
    "a 256-char reference must be refused — 0 of 1,040 stored invoices exceed 255",
  );
});

Deno.test("the input schema refuses everything the document schema refuses (core#102)", async (t) => {
  // 🔴 The gap this closes: the input was a plain `z.object` with no bounds
  // while the stored schema carried them, so a client could send `name: ""`,
  // pass request validation, and have the document refused one layer down at
  // `validateBeforeWrite`. The failure surfaced inside the write path instead of
  // at the boundary — a worse error for an operator and a worse log line.
  //
  // ⭐ Written BEHAVIOURALLY rather than by comparing declarations, because the
  // two sides legitimately differ in shape: the document requires what the input
  // leaves `.optional()`, and only the *constraint* has to line up. Each case
  // asserts the document refuses the value FIRST, so the arm cannot pass
  // vacuously if a document bound is ever relaxed — that control is the half
  // that makes this a guard rather than a restatement.
  // deno-lint-ignore no-explicit-any
  const docLine = (InvoiceDocLineItem as any)._zod.def.shape ??
    // deno-lint-ignore no-explicit-any
    (InvoiceDocLineItem as any)._zod.def.innerType._zod.def.shape;
  // deno-lint-ignore no-explicit-any
  const inLine = (InvoiceItemInputLine as any)._zod.def.innerType?._zod.def.shape ??
    // deno-lint-ignore no-explicit-any
    (InvoiceItemInputLine as any)._zod.def.shape;

  const cases: Array<[string, unknown, unknown, unknown]> = [
    ["items[].name — empty", docLine.name, inLine.name, ""],
    ["items[].name — 101 chars", docLine.name, inLine.name, "x".repeat(101)],
    ["items[].quantity — negative", docLine.quantity, inLine.quantity, -1],
    ["items[].quantity — fractional", docLine.quantity, inLine.quantity, 2.5],
  ];
  for (const [label, docNode, inNode, value] of cases) {
    await t.step(label, () => {
      // deno-lint-ignore no-explicit-any
      assertEquals((docNode as any).safeParse(value).success, false, `control: the DOCUMENT must refuse ${label}`);
      // deno-lint-ignore no-explicit-any
      assertEquals((inNode as any).safeParse(value).success, false, `the INPUT must refuse it too — ${label}`);
    });
  }

  await t.step("reference — 256 chars", () => {
    // deno-lint-ignore no-explicit-any
    const doc = (InvoiceSchema as any)._zod.def.shape.reference;
    // deno-lint-ignore no-explicit-any
    const inp = (UpdateInvoiceInput as any)._zod.def.shape.reference;
    const long = "x".repeat(256);
    assertEquals(doc.safeParse(long).success, false, "control: the DOCUMENT must refuse a 256-char reference");
    assertEquals(inp.safeParse(long).success, false, "the INPUT must refuse it too");
    assertEquals(inp.safeParse("x".repeat(255)).success, true, "255 is the boundary and must still pass");
    assertEquals(inp.safeParse(null).success, true, "null stays a legal reference");
  });

  await t.step("a blank row still SEEDS, even though it cannot be submitted", () => {
    // The whole reason `name` carries `initial: ""`. Seeding and submitting are
    // different questions and this pins both halves at once.
    assertEquals(getInitialValues(InvoiceItemInputLine).name, "");
    // deno-lint-ignore no-explicit-any
    assertEquals((inLine.name as any).safeParse("").success, false);
  });
});

Deno.test("path: required on every invoice input arm, matching the order grain (core#105)", async (t) => {
  // 🔴 `path` is the row identity and `computeInvoiceItemPaths` is its ONE
  // author, so an item that arrives without one addresses nothing. Until
  // `@cfs/core@10.0.0-beta.400` all FOUR invoice input arms had it `.optional()`
  // while the order grain had all three of its arms REQUIRED — the invoice was
  // the outlier, 1 of 3 on the line arm and 4 of 4 across the file.
  //
  // ⚠️ The failure this closes is not a 400. `buildInvoiceItems` passed
  // `item.path ?? []` straight through, so an omitted path used to PERSIST as
  // `path: []` — the same hole the divider-less branch of
  // `computeInvoiceItemPaths` had, at a second call site. The write path
  // recovers it today, which is why this was latent rather than live; the
  // schema is what stops it becoming live again.
  //
  // ⭐ Gate taken before tightening (`cfs-release-order`'s REFINE row: the
  // client must ship the field BEFORE the API demands it). The manager sends a
  // `path` on every item of every invoice-items PUT, measured across all five
  // of its `items:` writes rather than read off a comment: `buildDiff` is
  // top-level-key granularity so any items change sends the WHOLE array from
  // the store; three of the five run `computeInvoiceItemPaths` directly and the
  // other two spread an already-pathed line; a newly created divider is built
  // `path: []` and re-pathed in the same updater; and `repriceInvoiceItems`
  // `cloneDeep`s and touches prices only.
  // Each arm a full row (ruling 204) minus `path`, so the path is the only defect.
  const pathless = (row: Record<string, unknown>) => {
    const { path: _path, ...rest } = row;
    return rest;
  };
  const arms: Array<[string, Record<string, unknown>]> = [
    ["line", pathless(inputLine({ uid: "Item0000000000000002" }))],
    ["destination", pathless(inputDivider("destination", { uid: "Destination000000001" }))],
    ["group", pathless(inputDivider("group", { uid: "Group000000000000001" }))],
    ["order", pathless(inputDivider("order", { uid: "Order000000000000001" }))],
  ];
  for (const [label, base] of arms) {
    await t.step(`${label}: REFUSED without a path`, () => {
      const parsed = UpdateInvoiceInput.safeParse({ version: 1, items: [base] });
      assertEquals(parsed.success, false, `${label} arm still accepts a path-less item`);
    });
    await t.step(`${label}: accepted with one — the discriminating half`, () => {
      const parsed = UpdateInvoiceInput.safeParse({
        version: 1,
        items: [{ ...base, path: [base.uid] }],
      });
      assertEquals(
        parsed.success,
        true,
        JSON.stringify(parsed.success ? {} : parsed.error.issues),
      );
    });
  }
});

// ── The lost/damaged mirror is a claim about the lines ───────────

Deno.test("InvoiceSchema requires query_by_out_of_service to be exactly the set its lines carry", () => {
  const line: Record<string, unknown> = validLine;
  const lost = { ...line, uid: "item2000000000000000", type: "replacement", out_of_service: [{ uid: "Oos00000000000000001", quantity: line.quantity as number }] };

  // Stated on a line, absent from the mirror → refused.
  assertEquals(InvoiceSchema.safeParse({ ...validInvoice, items: [ORDER_DIVIDER, line, lost] }).success, false);
  // Mirrored → accepted.
  const mirrored = InvoiceSchema.safeParse({
    ...validInvoice,
    items: [ORDER_DIVIDER, line, lost],
    query_by_out_of_service: ["Oos00000000000000001"],
  });
  assertEquals(mirrored.success, true, JSON.stringify(mirrored.success ? {} : mirrored.error.issues));
  // A mirror naming a record no line bills → refused.
  assertEquals(
    InvoiceSchema.safeParse({ ...validInvoice, query_by_out_of_service: ["Oos00000000000000001"] }).success,
    false,
  );
  // No L&D line, no key — the ordinary invoice.
  assertEquals(InvoiceSchema.safeParse(validInvoice).success, true);
});

/**
 * A record marked lost/damaged at return is keyed by its movement id, not an
 * auto-id (api-cloudrun#1094). The literal is prod order #1028's shape — the
 * invoice that could not be created while this field was `FirestoreId`.
 */
Deno.test("InvoiceSchema accepts a replacement line billing a movement-keyed out-of-service record", () => {
  const recordUid =
    "cb6cedff-1c2d-4e3f-8a9b-0c1d2e3f4a5b|mark_damaged|clcL167FROJu5FITEpIK:J7svp77V0tLx6xBaKRBx:f035e652-4b5d-4e6f-8a9b-0c1d2e3f4a5b";
  const line: Record<string, unknown> = validLine;
  const lost = { ...line, uid: "item2000000000000000", type: "replacement", out_of_service: [{ uid: recordUid, quantity: line.quantity as number }] };
  const parsed = InvoiceSchema.safeParse({
    ...validInvoice,
    items: [ORDER_DIVIDER, line, lost],
    query_by_out_of_service: [recordUid],
  });
  assertEquals(parsed.success, true, JSON.stringify(parsed.success ? {} : parsed.error.issues));

  // The request body's line — what POST /invoices parses.
  const input = InvoiceItemInputLine.safeParse(inputLine({
    uid: "item2000000000000000",
    type: "replacement",
    path: ["item2000000000000000"],
    out_of_service: [{ uid: recordUid, quantity: 1 }],
  }));
  assertEquals(input.success, true, JSON.stringify(input.success ? {} : input.error.issues));
  assertEquals(
    InvoiceItemInputLine.safeParse(inputLine({ uid: "item2000000000000000", type: "replacement", path: ["item2000000000000000"], out_of_service: [{ uid: "not an id", quantity: 1 }] })).success,
    false,
  );

  // Neither id shape → still refused.
  const garbage = { ...lost, out_of_service: [{ uid: "not an id", quantity: line.quantity as number }] };
  assertEquals(
    InvoiceSchema.safeParse({ ...validInvoice, items: [ORDER_DIVIDER, line, garbage], query_by_out_of_service: ["not an id"] })
      .success,
    false,
  );
});

Deno.test("out_of_service is valid on a replacement or service line and no other type", () => {
  const line: Record<string, unknown> = validLine;
  const oos = "Oos00000000000000001";
  const withType = (type: string) => ({ ...line, uid: "item2000000000000000", type, out_of_service: [{ uid: oos, quantity: line.quantity as number }] });
  const stored = (type: string) =>
    InvoiceSchema.safeParse({ ...validInvoice, items: [ORDER_DIVIDER, line, withType(type)], query_by_out_of_service: [oos] });
  const input = (type: string) =>
    InvoiceItemInputLine.safeParse(inputLine({ uid: "item2000000000000000", type, path: ["item2000000000000000"], out_of_service: [{ uid: oos, quantity: 1 }] }));

  // A cleaning/maintenance charge is a service line (api-cloudrun#1163).
  const service = stored("service");
  assertEquals(service.success, true, JSON.stringify(service.success ? {} : service.error.issues));
  assertEquals(input("service").success, true);
  assertEquals(input("replacement").success, true);

  // Every other type still refuses — the tax resolver keys on TYPE.
  for (const type of ["rental", "sale", "transaction_fee"]) {
    assertEquals(stored(type).success, false, `${type} must not carry out_of_service`);
    assertEquals(input(type).success, false, `${type} input must not carry out_of_service`);
  }
});

Deno.test("totals.closure_count: legal only on a $0 invoice, and never negative (api-cloudrun#1169)", () => {
  const zero = {
    ...validInvoice,
    status: "issued",
    totals: { ...validInvoice.totals, subtotal_cents: 0, subtotal_discounted_cents: 0, total_cents: 0, amount_due_cents: 0 },
  };
  assertEquals(InvoiceSchema.safeParse({ ...zero, status: "paid", totals: { ...zero.totals, closure_count: 1 } }).success, true);
  // Absent and 0 both mean "not closed".
  assertEquals(InvoiceSchema.safeParse(zero).success, true);
  assertEquals(InvoiceSchema.safeParse({ ...validInvoice, totals: { ...validInvoice.totals, closure_count: 0 } }).success, true);

  const owing = InvoiceSchema.safeParse({ ...validInvoice, totals: { ...validInvoice.totals, closure_count: 1 } });
  assertEquals(owing.success, false, "a closed invoice that still owes money is the #2396 shape from the other side");
  assertEquals(owing.error!.issues.map((i) => i.path.join(".")), ["totals.closure_count"]);

  const negative = InvoiceSchema.safeParse({ ...zero, totals: { ...zero.totals, closure_count: -1 } });
  assertEquals(negative.success, false);
  assertEquals(negative.error!.issues.map((i) => i.path.join(".")), ["totals.closure_count"]);
});

// ── line money: checked while the invoice may still be repriced ─────────────
//
// purchases-as-documents Phase 5: the backfill found PAID, CRMS-authored invoices
// whose stored line money no `rates × counts` reproduces (and the old pricer
// never did either). A frozen invoice keeps its money; only a repriceable one is
// held to the formula. The two arms below are each other's companion.

/** `validInvoice` with its rental line's week rate moved off the stored money (50000 → 40000). */
function withUnreproducibleLine(overrides: Record<string, unknown> = {}) {
  const line = { ...validLine, price: { ...validLine.price, rates: [{ rate_key: "week", amount_cents: 40000 }] } };
  return { ...validInvoice, items: [ORDER_DIVIDER, line], ...overrides };
}

Deno.test("InvoiceSchema: an unfrozen invoice whose line money its rates × counts do not reproduce is refused", () => {
  const draft = InvoiceSchema.safeParse(withUnreproducibleLine());
  assertEquals(draft.success, false);
  assertEquals(
    draft.error!.issues.map((i) => i.path.join(".")).sort(),
    ["items.1.price.subtotal_cents", "items.1.price.subtotal_discounted_cents"],
  );
  // `issued` with nothing settled is still repriceable.
  assertEquals(InvoiceSchema.safeParse(withUnreproducibleLine({ status: "issued" })).success, false);
});

Deno.test("InvoiceSchema: a FROZEN invoice keeps line money its counts do not reproduce", () => {
  const paid = withUnreproducibleLine({
    status: "paid",
    totals: { ...validInvoice.totals, amount_paid_cents: 50000, amount_due_cents: 0 },
  });
  assertEquals(InvoiceSchema.safeParse(paid).success, true, "paid");
  // Frozen by the SETTLEMENT, not the status column: a part payment freezes too.
  const partPaid = withUnreproducibleLine({
    status: "part_paid",
    totals: { ...validInvoice.totals, amount_paid_cents: 10000, amount_due_cents: 40000 },
  });
  assertEquals(InvoiceSchema.safeParse(partPaid).success, true, "part_paid");
  assertEquals(InvoiceSchema.safeParse(withUnreproducibleLine({ status: "void", totals: settledAs("void") })).success, true, "void");
});

// The invoice input price takes the stored-form echo too — see the order twin in
// `tests/order.test.ts` ("a stored-form echo keeps price_formula").
Deno.test("InvoiceItemInputLine: a stored-form price echo keeps price_formula", () => {
  const formula = { uid: "FiveDayWeekPriceForm", name: "Five-day week", basis: "time" as const };
  const r = InvoiceItemInputLine.safeParse({
    uid: "custom-ca5a8b1c-eb0c-46fa-9db3-c3f9ff64ced6",
    type: "rental",
    name: "Desk Lamp",
    description: "",
    quantity: 26,
    path: ["custom-ca5a8b1c-eb0c-46fa-9db3-c3f9ff64ced6"],
    price: {
      price_formula: formula,
      rates: [{ rate_key: "week", amount_cents: 3500 }],
      counts: [{ rate_key: "week", num: 7, den: 5 }],
      base_percent: null,
      discount: null,
      stated_cents: null,
    },
    ledger_account: 4000,
    uid_tracking_category: null,
    uid_tax_class_override: null,
    substituted_for: [],
    zero_priced: null,
    quantity_per_parent: null,
    out_of_service: [],
    path_source_item: null,
    units_from: null,
    exchanged_for: [],
  });
  assert(r.success, JSON.stringify(r.error?.issues));
  const price = r.data.price;
  assertEquals(price.price_formula, formula);
  assertEquals("counts" in price, false);
});

// ── W4R: the out-of-service link as a list (owner ruling 16, 2026-11-10) ──

Deno.test("W4R: out_of_service shares sum to the line's quantity, are unique by record, and the retired uid_out_of_service is refused stored, stripped on input", () => {
  const line: Record<string, unknown> = validLine; // quantity 1
  const A = "Oos00000000000000001";
  const B = "Oos00000000000000002";
  const lost = (link: Record<string, unknown>) => ({ ...line, uid: "item2000000000000000", type: "replacement", ...link });
  const paths = (link: Record<string, unknown>, mirror: string[]) => {
    const r = InvoiceSchema.safeParse({ ...validInvoice, items: [ORDER_DIVIDER, line, lost(link)], query_by_out_of_service: mirror });
    return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
  };

  // Two records on one line, one of them at a zero share: legal, and the mirror lists BOTH.
  assertEquals(paths({ out_of_service: [{ uid: A, quantity: 0 }, { uid: B, quantity: 1 }] }, [A, B]), []);
  assertEquals(paths({ out_of_service: [{ uid: A, quantity: 0 }, { uid: B, quantity: 1 }] }, [B]), ["query_by_out_of_service"]);
  // Shares summing to more than the line: refused at the list.
  assertEquals(paths({ out_of_service: [{ uid: A, quantity: 1 }, { uid: B, quantity: 1 }] }, [A, B]), ["items.2.out_of_service"]);
  // A record twice: refused at the second entry's uid.
  assertEquals(paths({ out_of_service: [{ uid: A, quantity: 0 }, { uid: A, quantity: 1 }] }, [A]), ["items.2.out_of_service.1.uid"]);
  // Empty: the invoice line's "bills no record" — every line states the key (ruling 204).
  assertEquals(paths({ out_of_service: [] }, []), []);
  // The pre-W4R single link was retired at W4K's contract publish: a strict
  // stored line refuses it as an unknown key, alone or beside the list.
  assertEquals(paths({ uid_out_of_service: A }, []), ["items.2"]);
  assertEquals(paths({ uid_out_of_service: A, out_of_service: [{ uid: A, quantity: 1 }] }, [A]), ["items.2"]);
  // The list is still a replacement/service line's only.
  const rental = InvoiceSchema.safeParse({
    ...validInvoice,
    items: [ORDER_DIVIDER, line, { ...lost({ out_of_service: [{ uid: A, quantity: 1 }] }), type: "rental" }],
    query_by_out_of_service: [A],
  });
  assertEquals(rental.success ? [] : rental.error.issues.map((i) => i.path.join(".")), ["items.2.out_of_service"]);

  // The input line: the same rules. Every input line states its quantity (ruling 204).
  const input = (link: Record<string, unknown>, quantity: number) =>
    InvoiceItemInputLine.safeParse(inputLine({
      uid: "item2000000000000000",
      type: "replacement",
      path: ["item2000000000000000"],
      quantity,
      ...link,
    }));
  const inputPaths = (link: Record<string, unknown>, quantity: number) => {
    const r = input(link, quantity);
    return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
  };
  assertEquals(inputPaths({ out_of_service: [{ uid: A, quantity: 2 }, { uid: B, quantity: 1 }] }, 3), []);
  assertEquals(inputPaths({ out_of_service: [{ uid: A, quantity: 2 }] }, 3), ["out_of_service"]);
  // An input line is `z.object`: a stale client's retired key is stripped, not refused.
  const stale = input({ uid_out_of_service: A, out_of_service: [{ uid: A, quantity: 2 }] }, 2);
  assert(stale.success);
  assertEquals("uid_out_of_service" in stale.data, false);
  // An input entry strips an unknown key rather than refusing it.
  const stripped = input({ out_of_service: [{ uid: A, quantity: 1, note: "x" }] }, 1);
  assert(stripped.success);
  assertEquals(stripped.data.out_of_service, [{ uid: A, quantity: 1 }]);
});

Deno.test("UpdateInvoiceInput.status admits only \"issued\" (ruling 188): a void is its route", () => {
  assertEquals(UpdateInvoiceInput.safeParse({ version: 1, status: "issued" }).success, true);
  for (const status of ["void", "paid", "part_paid", "draft"]) {
    assertEquals(UpdateInvoiceInput.safeParse({ version: 1, status }).success, false, status);
  }
});

Deno.test("CreateInvoiceInput (271): a create states its session, and a client-minted uid is not one", () => {
  const input = { query_by_orders: ["order100000000000000"], counterparty: { uid: "org10000000000000000" } };
  for (const over of [{}, { uid: "newinv10000000000000" }, { uuid_session: "newinv10000000000000" }]) {
    const r = CreateInvoiceInput.safeParse({ ...input, ...over });
    assertEquals(r.error?.issues.map((i) => i.path.join(".")), ["uuid_session"]);
  }
});
