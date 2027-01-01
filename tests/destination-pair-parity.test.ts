/**
 * The order grain and the invoice grain must share ONE instance per
 * destination-pair field.
 *
 * ## What this replaces, and what it caught
 *
 * `DocDestination` (`schemas/order.ts`) and `InvoiceDocDestination`
 * (`schemas/invoice.ts`) were two independent `z.strictObject`s restating the
 * same six keys. `InvoiceDocDestinationType extends DocDestinationType`, so the
 * TYPE was inherited and the compiler was satisfied; the schema inherited
 * nothing, and `invoice.ts` said so in its own words — *"🔴 THIS LIST INHERITS
 * NOTHING."*
 *
 * They drifted, in the direction this pair can least afford. `9435a15`
 * (2026-09-08) made `customer_collecting` / `customer_returning` REQUIRED on the
 * order grain, because the `.default(false)` they carried never materializes in
 * Firestore (`validateBeforeWrite` discards `result.data`) and its one effect
 * was to let a writer omit a flag that reads downstream as `false`, i.e. *"we
 * deliver"* — the answer that sends a crew to an address. The invoice grain kept
 * both defaults for another day, and 16 flags were absent across 8 prod invoices
 * (core#101).
 *
 * ⭐ **Both grains now spread `DestinationPairCore`, and the spread is what a
 * SHADOWED key defeats.** `{ ...DestinationPairCore, customer_collecting:
 * z.boolean().default(false) }` compiles and the later key silently wins — which
 * is the same shape as the original drift, one level down. Instance identity is
 * the only assertion that sees it.
 *
 * ⚠️ **Structural equality would NOT do.** Two separately-declared but identical
 * nodes are still a defect: `z.globalRegistry` is a WeakMap keyed on the
 * instance, so a copy carries none of the base's `.meta()`, and a dropped `pii`
 * or `column` tag is invisible to `tests/pii.test.ts` and
 * `tests/display-columns.test.ts` by construction. Only `===` sees it.
 *
 * ⚠️ Reached through the PUBLIC schemas rather than by reading the shape object
 * twice, so what is checked is what a consumer can actually parse with.
 */
import { assert, assertEquals } from "@std/assert";
import { z } from "zod";
import { tsAt } from "./helpers/timestamp.ts";
import { DestinationPairCore, DestinationPairInputCore, PairInputCore } from "../src/schemas/order.ts";
import {
  CreateInvoiceInput,
  CreateOrderInput,
  Destination,
  DocDestination,
  InvoiceDestinationInput,
  InvoiceDocDestination,
  PurchaseBillDestinationInput,
  PurchaseDestinationInput,
  PurchaseDestinationSchema,
  UpdateInvoiceInput,
  UpdateOrderInput,
} from "../src/schemas/mod.ts";
import { PurchaseDocDestinationSchema } from "../src/schemas/purchase-bill.ts";
import type { FirestoreTimestampType } from "../src/schemas/common.ts";

/** `core` has no firebase-admin dependency — `FirestoreTimestamp` is a duck-typed
 *  `z.custom` accepting the public `{seconds, nanoseconds}` accessor shape. */
function fsTs(iso: string): FirestoreTimestampType {
  return tsAt(iso);
}

/** The `z.strictObject` shape behind an annotated `z.ZodType<T>` schema. */
function shapeOf(schema: z.ZodType, label: string): Record<string, z.ZodType> {
  assert(schema instanceof z.ZodObject, `${label}: not an object schema`);
  return schema.shape;
}

const GRAINS = [
  ["DocDestination", DocDestination],
  ["InvoiceDocDestination", InvoiceDocDestination],
] as const;

Deno.test("every DestinationPairCore field is present on both grains", () => {
  const missing: string[] = [];
  for (const [label, schema] of GRAINS) {
    const shape = shapeOf(schema, label);
    for (const key of Object.keys(DestinationPairCore)) {
      if (!(key in shape)) missing.push(`${label}.${key}`);
    }
  }
  assertEquals(
    missing,
    [],
    "A shared destination-pair field is absent from a grain. Add it, or remove it " +
      "from DestinationPairCore — a field on one grain and not the other is the " +
      "drift that object exists to stop:\n" + missing.join("\n"),
  );
});

Deno.test("every shared field is the SAME INSTANCE on both grains", () => {
  const drifted: string[] = [];
  for (const [label, schema] of GRAINS) {
    const shape = shapeOf(schema, label);
    for (const [key, canonical] of Object.entries(DestinationPairCore)) {
      if (!(key in shape)) continue; // reported by the arm above
      if (shape[key] !== canonical) {
        drifted.push(`${label}.${key} — re-declared instead of spreading DestinationPairCore.${key}`);
      }
    }
  }
  assertEquals(
    drifted,
    [],
    "A grain re-declared or SHADOWED a shared field. It may be byte-identical " +
      "today and it is still a defect: `.meta()` is registered per INSTANCE, so " +
      "the copy carries none of the base's pii/column/label tags and nothing else " +
      "would notice:\n" + drifted.join("\n"),
  );
});

/**
 * ⚠️ **Key ORDER is asserted, not just membership** — a schema's key order is its
 * Firestore-surface column order (`getFirestoreColumns` walks the shape), so a
 * spread that moved a key would move the operator's column picker. That is
 * precisely why `schemas/_items.ts` references its shared fields per key instead:
 * the line item's six shared fields are not contiguous in any grain. Here they
 * are the whole object and the scope key (`uid_source`, which replaced `uid_order`) is first, which is what makes the
 * spread inert. This arm is what keeps it inert.
 */
Deno.test("both grains' key order is exactly the shared shape (invoice prefixed by its scope keys)", () => {
  const core = Object.keys(DestinationPairCore);
  assertEquals(
    Object.keys(shapeOf(DocDestination, "DocDestination")),
    core,
    "the order grain is the shared shape and nothing else",
  );
  assertEquals(
    Object.keys(shapeOf(InvoiceDocDestination, "InvoiceDocDestination")),
    // Ruling 109: one scope key, `uid_source`.
    ["uid_source", ...core],
    "the invoice grain is its scope keys plus the shared shape, in that order — a new " +
      "key here is an operator-visible column move, so state it deliberately",
  );
});

Deno.test("DestinationPairCore is not vacuous", () => {
  // The failure mode: someone empties the shape object and both arms above pass
  // by iterating nothing. Same guard as `tests/item-shape-parity.test.ts`.
  assert(Object.keys(DestinationPairCore).length >= 7, "DestinationPairCore has lost fields");
});

/**
 * The tightening this pass landed, asserted as VALUES on the grain that did not
 * have it.
 *
 * ⚠️ Separate from the parity arms on purpose. Instance identity says the two
 * grains agree; it cannot say *what* they agree on, so a later edit to
 * `DestinationPairCore` could re-add the default on both at once with every
 * parity arm still green. `tests/order.test.ts` pins the same pair of assertions
 * on the order grain; this is the invoice half.
 */
Deno.test("InvoiceDocDestination REFUSES a pair that omits customer_collecting/returning", () => {
  const base = {
    uid_source: "testorder10000000000",
    uid: "11111111-1111-4111-8111-111111111111",
    // ⚠️ **Complete on purpose, all nine keys** (fourteen until charge-windows
    // step 5 deleted the five legacy charge fields). This map used to state six
    // and parse anyway, because `OrderDocDates` carried `.default(null)` on
    // every field. Those defaults are gone (a default on a stored schema is
    // inert — `validateBeforeWrite` persists the raw document — so its one
    // effect was letting a writer omit a key), which means an incomplete map is
    // now itself a refusal. That would make the assertion below pass for the
    // WRONG reason: the subject here is the two flags, and the positive control
    // at the foot of this test is only a control if the fixture's dates are not
    // also at fault.
    dates: {
      delivery_start: "2026-01-05T08:00:00.000-06:00",
      delivery_start_fs: fsTs("2026-01-05T08:00:00.000-06:00"),
      delivery_end: "2026-01-05T09:00:00.000-06:00",
      delivery_end_fs: fsTs("2026-01-05T09:00:00.000-06:00"),
      collection_start: "2026-01-09T08:00:00.000-06:00",
      collection_start_fs: fsTs("2026-01-09T08:00:00.000-06:00"),
      collection_end: "2026-01-09T09:00:00.000-06:00",
      collection_end_fs: fsTs("2026-01-09T09:00:00.000-06:00"),
      days_active: 5,
      charge_windows: [{ start: "2026-01-05T08:00:00.000-06:00", end: "2026-01-09T09:00:00.000-06:00" }],
    },
    delivery: { uid: null, address: null, instructions: null, contact: null },
    collection: { uid: null, address: null, instructions: null, contact: null },
    // Stated for the same reason the dates above are: both are required-nullable,
    // so omitting one would add a THIRD issue and the assertion below would pass
    // for the wrong reason. The subject is the flags; `jurisdiction` has its own
    // refusal test at the foot of this file.
    jurisdiction: null,
    exchange: null,
  };

  const refused = InvoiceDocDestination.safeParse(base);
  assertEquals(refused.success, false, "an omitted flag must not parse to `false`");
  assertEquals(
    refused.success === false && refused.error.issues.map((i) => i.path.join(".")).sort(),
    ["customer_collecting", "customer_returning"],
    "and BOTH are named, so a writer is told what to stamp",
  );

  // Positive control — the same pair with both flags supplied must still parse,
  // so the refusal above is attributable to the flags and not to the fixture.
  const stamped = InvoiceDocDestination.safeParse({
    ...base,
    customer_collecting: false,
    customer_returning: false,
  });
  assertEquals(stamped.success, true, "control pair must parse");
  if (stamped.success) {
    assertEquals(stamped.data.customer_collecting, false);
    assertEquals(stamped.data.customer_returning, false);
    assertEquals(stamped.data.uid_source, "testorder10000000000");
  }
});

// ── The input twins (one-document-model Phase 5b) ────────────────────

const INPUT_GRAINS = [
  ["Destination", Destination, DestinationPairInputCore],
  ["InvoiceDestinationInput", InvoiceDestinationInput, DestinationPairInputCore],
  ["PurchaseDestinationInput", PurchaseDestinationInput, PairInputCore],
] as const;

Deno.test("every input pair field is the SAME INSTANCE as its core", () => {
  assert(Object.keys(PairInputCore).length >= 3, "PairInputCore has lost fields");
  assert(Object.keys(DestinationPairInputCore).length >= 7, "DestinationPairInputCore has lost fields");
  const drifted: string[] = [];
  for (const [label, schema, core] of INPUT_GRAINS) {
    const shape = shapeOf(schema, label);
    for (const [key, canonical] of Object.entries(core)) {
      if (shape[key] !== canonical) drifted.push(`${label}.${key}`);
    }
  }
  assertEquals(drifted, [], "A pair input re-declared or SHADOWED a core field:\n" + drifted.join("\n"));
});

const ISO_START = "2026-01-05T08:00:00.000-06:00";
const ISO_END = "2026-01-09T09:00:00.000-06:00";

/** A stored pair's dates: every boundary, its `_fs` mirror and the derived day count. */
const storedDates = () => ({
  delivery_start: ISO_START,
  delivery_start_fs: fsTs(ISO_START),
  delivery_end: ISO_START,
  delivery_end_fs: fsTs(ISO_START),
  collection_start: ISO_END,
  collection_start_fs: fsTs(ISO_END),
  collection_end: ISO_END,
  collection_end_fs: fsTs(ISO_END),
  days_active: 5,
  charge_windows: [{ start: ISO_START, end: ISO_END }],
});

const storedEndpoint = () => ({
  uid: null,
  address: {
    city: "Chicago",
    country_name: "United States",
    full: "1 Main St",
    name: "Stage",
    postcode: "60601",
    region: "IL",
    street: "1 Main St",
    address_coordinates: { latitude: 41.8, longitude: -87.6 },
  },
  instructions: null,
  contact: null,
});

const STORED_CORE = () => ({
  uid: "11111111-1111-4111-8111-111111111111",
  dates: storedDates(),
  delivery: storedEndpoint(),
  collection: storedEndpoint(),
});
const CUSTOMER_KEYS = { customer_collecting: false, customer_returning: false, jurisdiction: null, exchange: null };

Deno.test("a stored pair echoed through each input parses with its derived keys gone", () => {
  const stored = [
    ["Destination", Destination, { ...STORED_CORE(), ...CUSTOMER_KEYS }],
    ["InvoiceDestinationInput", InvoiceDestinationInput, { uid_source: "testorder10000000000", ...STORED_CORE(), ...CUSTOMER_KEYS }],
    ["PurchaseDestinationInput", PurchaseDestinationInput, STORED_CORE()],
  ] as const;
  for (const [label, schema, pair] of stored) {
    const parsed = schema.safeParse(pair);
    assert(parsed.success, `${label}: ${!parsed.success && JSON.stringify(parsed.error.issues)}`);
    const dates: Record<string, unknown> = { ...parsed.data.dates };
    assertEquals(
      Object.keys(dates).sort(),
      ["charge_windows", "collection_end", "collection_start", "delivery_end", "delivery_start"],
      `${label}: only the authored boundaries survive`,
    );
  }
});

Deno.test("every pair input strips an unknown key at every level instead of refusing it", () => {
  const planted = () => {
    const delivery = storedEndpoint();
    return {
      ...STORED_CORE(),
      ...CUSTOMER_KEYS,
      uid_source: "testorder10000000000",
      stray: 1,
      delivery: {
        ...delivery,
        stray: 1,
        address: { ...delivery.address, stray: 1, address_coordinates: { ...delivery.address.address_coordinates, stray: 1 } },
      },
      exchange: { uid_pair: "22222222-2222-4222-8222-222222222222", disposition: "same_trip", stray: 1 },
    };
  };
  for (const [label, schema] of INPUT_GRAINS) {
    const parsed = schema.safeParse(planted());
    assert(parsed.success, `${label}: ${!parsed.success && JSON.stringify(parsed.error.issues)}`);
    assertEquals(JSON.stringify(parsed.data).includes("stray"), false, `${label} kept a planted key`);
  }
});

Deno.test("an invoice pair input requires its scope and identity; an order pair's uid stays optional", () => {
  const base = { uid_source: "testorder10000000000", ...STORED_CORE(), ...CUSTOMER_KEYS };
  const { uid_source: _o, ...noScope } = base;
  assertEquals(InvoiceDestinationInput.safeParse(noScope).error?.issues.map((i) => i.path.join(".")), ["uid_source"]);
  // The retired spelling no longer scopes it (ruling 109): stripped, so still no scope.
  assertEquals(InvoiceDestinationInput.safeParse({ ...noScope, uid_order: "testorder10000000000" }).error?.issues.map((i) => i.path.join(".")), ["uid_source"]);
  const { uid: _u, ...noUid } = base;
  assertEquals(InvoiceDestinationInput.safeParse(noUid).error?.issues.map((i) => i.path.join(".")), ["uid"]);
  const { uid: _v, ...orderPair } = { ...STORED_CORE(), ...CUSTOMER_KEYS };
  assertEquals(Destination.safeParse(orderPair).success, true);
});

// ── `jurisdiction` is stated on every receivable pair (api-cloudrun#668) ──

/**
 * Every grain a receivable pair is parsed at, whole documents included: the API
 * validates a request body and a stored document, never a bare pair, so the path
 * in the refusal is asserted as an operator's client would receive it.
 */
const JURISDICTION_GRAINS = (() => {
  const orderPair = () => ({ ...STORED_CORE(), ...CUSTOMER_KEYS });
  const invoicePair = () => ({ uid_source: "testorder10000000000", ...orderPair() });
  const wrap = (rest: Record<string, unknown>) => (pair: unknown) => ({ ...rest, destinations: [pair] });
  const bare = (pair: unknown) => pair;
  const inBody = "destinations.0.jurisdiction";
  return [
    ["stored order and fulfillment pair", DocDestination, orderPair, bare, "jurisdiction"],
    ["stored invoice and credit-note pair", InvoiceDocDestination, invoicePair, bare, "jurisdiction"],
    ["order pair input", Destination, orderPair, bare, "jurisdiction"],
    ["invoice pair input", InvoiceDestinationInput, invoicePair, bare, "jurisdiction"],
    [
      "POST /orders",
      CreateOrderInput,
      orderPair,
      wrap({ uid: "testorder10000000000", counterparty: { uid: "testorg1000000000000" }, status: "draft" }),
      inBody,
    ],
    ["PUT /orders/{uid}", UpdateOrderInput, orderPair, wrap({ version: 1 }), inBody],
    [
      "POST /invoices",
      CreateInvoiceInput,
      invoicePair,
      wrap({
        uuid_session: "33333333-3333-4333-8333-333333333333",
        query_by_orders: ["testorder10000000000"],
        counterparty: { uid: "testorg1000000000000" },
      }),
      inBody,
    ],
    ["PUT /invoices/{uid}", UpdateInvoiceInput, invoicePair, wrap({ version: 1 }), inBody],
  ] as const;
})();

for (const [label, schema, pairOf, wrap, path] of JURISDICTION_GRAINS) {
  Deno.test(`${label}: a pair that omits jurisdiction is REFUSED, naming it`, () => {
    const { jurisdiction: _omitted, ...without } = pairOf();
    const refused = schema.safeParse(wrap(without));
    assertEquals(refused.success, false, "an omitted tax override must be refused, never guessed");
    // The WHOLE issue list, so the refusal is for this one reason.
    assertEquals(refused.error?.issues.map((i) => i.path.join(".")), [path]);
  });

  Deno.test(`${label}: null and a real jurisdiction are both accepted, and survive the parse`, () => {
    for (const jurisdiction of [null, "rantoul", "no_nexus"] as const) {
      const parsed = schema.safeParse(wrap({ ...pairOf(), jurisdiction }));
      assert(parsed.success, `${jurisdiction}: ${!parsed.success && JSON.stringify(parsed.error.issues)}`);
      const data: object = parsed.data;
      const pair: unknown = "destinations" in data && Array.isArray(data.destinations) ? data.destinations[0] : data;
      assert(typeof pair === "object" && pair !== null && "jurisdiction" in pair, "the key survives the parse");
      assertEquals(pair.jurisdiction, jurisdiction);
    }
  });
}

Deno.test("the payable pairs carry no jurisdiction", () => {
  const payable = [
    ["PurchaseDestinationSchema", PurchaseDestinationSchema],
    ["PurchaseDocDestinationSchema", PurchaseDocDestinationSchema],
    ["PurchaseDestinationInput", PurchaseDestinationInput],
    ["PurchaseBillDestinationInput", PurchaseBillDestinationInput],
  ] as const;
  for (const [label, schema] of payable) {
    assertEquals("jurisdiction" in shapeOf(schema, label), false, `${label} gained a customer tax field`);
  }
});
