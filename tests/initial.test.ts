import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  ContactSchema,
  InvoiceSchema,
  OrganizationSchema,
  DestinationSchema,
  LocationSchema,
  OrderSchema,
  ProductSchema,
  TagSchema,
  TaxRateSchema,
  StoreSchema,
  TemplateSchema,
  TrackingCategorySchema,
  MovementSchema,
  UserSchema,
  WebshopProductSchema,
  DestinationEndpoint,
  OrderItem,
  type OrderItemLineType,
  OrderDocDestinationItem,
  RecurrenceSchema,
  getInitialValues,
  BookingSchema,
  CreateInvoiceInput,
  CreateProductInput,
  CreditNoteDocLineItem,
  CUSTODY_STAGES,
  DocDestination,
  InvoiceDocLineItem,
  InvoiceItemInputLine,
  PurchaseDocumentProductItemSchema,
  UpdateInvoiceInput,
} from "../src/schemas/mod.ts";
import * as schemaExports from "../src/schemas/mod.ts";

Deno.test("getInitialValues — produces object for every collection schema", () => {
  const schemas = [
    ContactSchema, OrganizationSchema, DestinationSchema, LocationSchema,
    OrderSchema, ProductSchema, TagSchema, TaxRateSchema, TemplateSchema,
    TrackingCategorySchema, MovementSchema, UserSchema,
  ];
  for (const schema of schemas) {
    const result = getInitialValues(schema);
    assertEquals(typeof result, "object");
    assertEquals(result !== null, true);
    assertEquals(Array.isArray(result), false);
  }
});

Deno.test("getInitialValues — produces object for sub-schemas", () => {
  for (const schema of [DestinationEndpoint, OrderItem, OrderDocDestinationItem]) {
    const result = getInitialValues(schema);
    assertEquals(typeof result, "object");
    assertEquals(result !== null, true);
  }
});

Deno.test("getInitialValues — strings default to empty string", () => {
  const result = getInitialValues(ContactSchema);
  assertEquals(result.first_name, "");
  assertEquals(result.uid, "");
});

Deno.test("getInitialValues — arrays default to empty array", () => {
  const result = getInitialValues(ContactSchema);
  assertEquals(result.emails, []);
  assertEquals(result.phones, []);
  assertEquals(result.organizations, []);
});

Deno.test("getInitialValues — numbers default to zero", () => {
  const result = getInitialValues(ContactSchema);
  assertEquals(result.version, 0);
});

Deno.test("getInitialValues — nullable fields default to null", () => {
  const result = getInitialValues(OrganizationSchema);
  assertEquals(result.billing_address, null);
});

Deno.test("getInitialValues — enum fields use first value", () => {
  // ⚠️ This led with `OrganizationSchema.tax_profile === "tax_applied"` until
  // api-cloudrun#596 item 3 deleted the field. `MovementSchema.type` carries
  // the same property, so the arm keeps its subject rather than losing it.
  //
  // First member of MOVEMENT_TYPES, which now leads with the custody-bearing
  // fulfillment events (`stage` since W2 C12, ruling 222). Forms pick their
  // options from getDisplayTransactionTypes(), not from this synthesized default.
  const txResult = getInitialValues(MovementSchema);
  assertEquals(txResult.type, "stage");

  const taxResult = getInitialValues(TaxRateSchema);
  assertEquals(taxResult.type, "percent");
});

Deno.test("getInitialValues — defaults are used when present", () => {
  const result = getInitialValues(TaxRateSchema);
  assertEquals(result.version, 0);
  // `applied_from` was asserted here as `"1970-01-01T00:00:00Z"` and is not any
  // more — it never had a default, so it was never this arm's subject, and the
  // date branch now SKIPs it (core#107). The arm below owns that fact.
});

Deno.test("getInitialValues — date and datetime fields are omitted", () => {
  // 🔴 **The seed for a date is ABSENCE, not the epoch** (core#107). The epoch
  // is not nullish, so it survived every `input.x ?? <server default>` on the
  // writer side; that is how 8 prod invoices reached `due_date: 1969-12-31`, 7
  // of them AUTHORISED in the live Xero AR ledger. `TaxRateSchema.applied_from` is
  // a `chicagoStartOfDay()` pipe and is the datetime branch's witness here.
  assertEquals("applied_from" in getInitialValues(TaxRateSchema), false);
  // ...and `RecurrenceSchema.active_from` the `format === "date"` branch's,
  // which is live rather than theoretical.
  assertEquals("active_from" in getInitialValues(RecurrenceSchema), false);
});

Deno.test("getInitialValues — NO schema seeds an epoch date, anywhere", () => {
  // ⭐ **A VALUE assertion swept over every schema, not a location ratchet.**
  // The two arms above name the witnesses that motivated core#107; this one is
  // what stops the class coming back through a schema nobody thought to list.
  // It walks everything `src/schemas/mod.ts` exports because the population GREW
  // twice while the issue sat open — `ClientLogEntrySchema`, `XeroBudgetSchema`,
  // `HolidayDatesSchema`, `CreateStoreTransferInput` and
  // `ReverseTransactionInput` all arrived after the first measurement — and a
  // hand-maintained list of 22 would have missed each one.
  const EPOCHS = new Set(["1970-01-01T00:00:00Z", "1970-01-01"]);

  function findEpochs(value: unknown, path: string, out: string[]): void {
    if (typeof value === "string") {
      if (EPOCHS.has(value)) out.push(`${path} = ${JSON.stringify(value)}`);
      return;
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) return;
    for (const [key, inner] of Object.entries(value)) {
      findEpochs(inner, path ? `${path}.${key}` : key, out);
    }
  }

  let walked = 0;
  const findings: string[] = [];
  for (const [name, exported] of Object.entries(schemaExports)) {
    // deno-lint-ignore no-explicit-any
    const schema = exported as any;
    if (!schema || typeof schema !== "object" || schema?._zod?.def?.type !== "object") {
      continue;
    }
    walked++;
    const hits: string[] = [];
    findEpochs(getInitialValues(schema), "", hits);
    for (const hit of hits) findings.push(`${name}.${hit}`);
  }

  // ⚠️ **Non-vacuity: a walk that resolved nothing would pass silently**, which
  // is the one way this arm could rot into a no-op — an export-shape change in
  // `src/schemas/mod.ts`, or a rename that empties the filter. 222 object schemas measured
  // 2026-09-13; the floor is deliberately far below it, because the count grows
  // with every schema added and a tight bound would fail on unrelated work.
  assertEquals(walked > 150, true, `only ${walked} object schemas walked — the sweep lost its corpus`);
  assertEquals(findings, [], `epoch-seeded date(s):\n  ${findings.join("\n  ")}`);
});

Deno.test("getInitialValues — custom types (FirestoreTimestamp) are omitted", () => {
  const result = getInitialValues(ContactSchema);
  assertEquals("created_at" in result, false);
  assertEquals("updated_at" in result, false);
});

Deno.test("getInitialValues — nested objects are recursed", () => {
  const result = getInitialValues(OrderSchema);
  assertEquals(typeof result.counterparty, "object");
  const org = result.counterparty as unknown as Record<string, unknown>;
  // `name` is gone from the snapshot (api-cloudrun#780); `path` is what the
  // form seeds now, and `uid` is still the addressed organization.
  assertEquals("name" in org, false);
  assertEquals(org.uid, null);
  assertEquals(Array.isArray(org.path), true);
});

Deno.test("getInitialValues — records default to empty object", () => {
  const result = getInitialValues(ProductSchema);
  assertEquals(result.alternates, []);

  const userResult = getInitialValues(UserSchema);
  assertEquals(userResult.prefs_firestore, {});
  assertEquals(userResult.prefs_typesense, {});
});

Deno.test("getInitialValues — the invoice PDF journal seeds to its empty state", () => {
  // 1.6 of the documents-menu plan rests on the claim that the TYPE-DERIVED
  // zero is already the right seed for these fields, so none of them needs
  // `.meta({ initial })`. That is a claim, so it gets an assertion: `[]` for
  // the array genuinely IS the blank state — unlike
  // the `z.boolean().default(true)` case `.meta({ initial })` was invented for,
  // where the derived zero (`false`) is the wrong answer.
  const result = getInitialValues(InvoiceSchema);
  assertEquals(result.pdf_versions, []);
});

Deno.test("getInitialValues — template enums use first value", () => {
  const result = getInitialValues(TemplateSchema);
  assertEquals(result.collection_source, "orders");
  assertEquals(result.collection_target, "quotes");
});

Deno.test("getInitialValues — product price has correct structure", () => {
  // No cast: the return is typed now, so `price` is `ProductPrice | undefined`
  // and `?.` is the honest read — the partial genuinely may not carry it.
  const price = getInitialValues(ProductSchema).price;
  // A formula is a document now: the seed names none and states no rates (D4).
  assertEquals(price?.uid_price_formula, null);
  assertEquals(price?.rates, []);
  assertEquals("taxes" in (price ?? {}), false);
  assertEquals(price?.discountable, true);
  // COA revenue codes are numeric — JS sorts object keys numerically, so first is 2210
  assertEquals(price?.revenue_ledger_account, 2210);
});

Deno.test("getInitialValues — order item input schema works", () => {
  // `OrderItem` is a discriminated union and the walk collapses it to its FIRST
  // resolvable arm — the line arm, whose position is load-bearing and documented
  // at its declaration. The type system cannot know which arm the walk picked, so
  // naming it here is the honest form; that erasure is precisely what the
  // `Partial<z.output<S>>` return type now surfaces instead of hiding behind
  // `Record<string, unknown>`.
  const result = getInitialValues(OrderItem) as Partial<OrderItemLineType>;
  assertEquals(result.uid, "");
  assertEquals(result.type, "rental");
  assertEquals(result.stock_method, "bulk");
  assertEquals(result.quantity, 0);
});

Deno.test("getInitialValues — throws for non-object schema", async () => {
  const { z } = await import("zod");
  assertThrows(() => getInitialValues(z.string()), Error, "getInitialValues requires an object schema");
  assertThrows(() => getInitialValues(z.array(z.string())), Error, "getInitialValues requires an object schema");
});

Deno.test("getInitialValues — literal fields use the literal value", () => {
  const result = getInitialValues(OrderDocDestinationItem);
  assertEquals(result.type, "destination");
});

Deno.test("getInitialValues — .meta({ initial }) wins over the type-derived zero", async () => {
  const { z } = await import("zod");
  const result = getInitialValues(z.object({
    annotated: z.boolean().meta({ initial: true }),
    bare: z.boolean(),
    str: z.string().meta({ initial: "hello" }),
    num: z.number().meta({ initial: 42 }),
    arr: z.array(z.string()).meta({ initial: ["a"] }),
  }));
  assertEquals(result.annotated, true);
  assertEquals(result.bare, false);
  assertEquals(result.str, "hello");
  assertEquals(result.num, 42);
  assertEquals(result.arr, ["a"]);
});

Deno.test("getInitialValues — .meta({ initial }) is found through wrappers", async () => {
  const { z } = await import("zod");
  const result = getInitialValues(z.object({
    // Annotation on the leaf, wrapper above it — resolveField recurses into
    // `.optional()`'s innerType, so the leaf tag is still reached.
    opt: z.boolean().meta({ initial: true }).optional(),
    // Annotation on the wrapper itself.
    onWrapper: z.boolean().optional().meta({ initial: true }),
  }));
  assertEquals(result.opt, true);
  assertEquals(result.onWrapper, true);
});

Deno.test("getInitialValues — .meta() without `initial` leaves resolution unchanged", async () => {
  const { z } = await import("zod");
  const result = getInitialValues(z.object({
    tagged: z.string().meta({ pii: "mask" }),
    both: z.boolean().meta({ pii: "none", initial: true }),
  }));
  assertEquals(result.tagged, "");
  assertEquals(result.both, true);
});

Deno.test("getInitialValues — the five boolean fields that lost .default(true) still seed true", () => {
  // The regression this annotation exists to prevent: dropping `.default(true)`
  // for Typesense parity must not flip a create form to `false`.
  const product = getInitialValues(ProductSchema);
  assertEquals(product.active, true);
  assertEquals(product.eligible_delivery, true);
  assertEquals(product.eligible_in_store_pickup, true);

  const store = getInitialValues(StoreSchema);
  assertEquals(store.active, true);

  const webshop = getInitialValues(WebshopProductSchema);
  assertEquals(webshop.active, true);
});

Deno.test("getInitialValues — fields whose dropped default equalled the type-zero are unchanged", () => {
  const product = getInitialValues(ProductSchema);
  assertEquals(product.component_only, false);
  assertEquals(product.eligible_shipping_ground, false);
  assertEquals(product.eligible_shipping_air, false);

  const contact = getInitialValues(ContactSchema);
  assertEquals(contact.emails, []);
  assertEquals(contact.phones, []);

  // 🔴 **The two `tax_profile` seeds this checked are gone with the field**
  // (api-cloudrun#596 item 3) — an organization seeded `"tax_applied"` and an
  // ORDER seeded `null`, the whole point being that a client which never
  // touched the control could not tax an exempt customer.
  //
  // The successor property is stronger and is asserted here: the seeds now come
  // from the AXES, and `getInitialValues` recursing INTO an optional is what
  // makes an order's create payload carry an explicit `tax_exempt: false`
  // nobody chose. That `false` is harmless ONLY because the fold in
  // `documentTaxContext` is `org.tax_exempt || doc.tax_exempt === true`, never
  // `doc ?? org` — so it cannot un-exempt an exempt customer.
  const org = getInitialValues(OrganizationSchema);
  assertEquals(org.jurisdiction_claim, null, "the customer asserts no jurisdiction by default");
  assertEquals(org.tax_exempt, false, "and is not exempt by default");
  // ⚠️ **`null`, not `false` — and the difference from the organization above
  // is the point.** A DOCUMENT's exemption is nullable: `null` means "asserts
  // nothing, inherit the customer's". A CUSTOMER has no one to inherit from, so
  // its axis is a plain optional boolean and seeds `false`. Asserting the same
  // value for both would have hidden that.
  const order = getInitialValues(OrderSchema);
  assertEquals(order.tax_exempt, null, "a new order asserts nothing — it inherits");
  assertEquals(
    "tax_profile" in order,
    false,
    "and the retired enum is not seeded — the schema has no such key",
  );
});

// ── Seed assertions relocated from the files that tested something else (core#169) ──
// A form seed is the subject of these; none is a fixture base, which is why they
// live here and every other test file builds its documents with `getTestDoc`.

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

Deno.test("seed: the pointer is seeded `null` — a required class-C key (ruling 204), both grains", () => {
  assertEquals(getInitialValues(InvoiceDocLineItem).path_source_item, null);
  assertEquals(getInitialValues(InvoiceItemInputLine).path_source_item, null);
  assertEquals("path_invoice_item" in (getInitialValues(CreditNoteDocLineItem) as object), false, "the retired spelling stays gone");
});

Deno.test("a seeded billing pair states uid_source and no retired source key (ruling 109)", async () => {
  const { InvoiceDocDestination, InvoiceDestinationInput, PurchaseDocDestinationSchema, PurchaseBillDestinationInput } = await import("../src/schemas/mod.ts");
  for (const schema of [InvoiceDocDestination, InvoiceDestinationInput, PurchaseDocDestinationSchema, PurchaseBillDestinationInput]) {
    const seeded = getInitialValues(schema) as Record<string, unknown>;
    assert("uid_source" in seeded, "uid_source is seeded");
    for (const key of ["uid_order", "uid_purchase"]) assert(!(key in seeded), `${key} is seeded`);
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

Deno.test("seed: the credit-note line states the take-back list empty, as the invoice line's (ruling 204)", () => {
  assertEquals(getInitialValues(CreditNoteDocLineItem).exchanged_for, []);
});

Deno.test("seed: an input row's blank name still SEEDS, though it cannot be submitted", () => {
  assertEquals(getInitialValues(InvoiceItemInputLine).name, "");
});

Deno.test("seed: a CreateProductInput form carries neither `transaction` nor `purchase`", () => {
  const seed = getInitialValues(CreateProductInput) as Record<string, unknown>;
  assertEquals("transaction" in seed || "purchase" in seed, false);
});

Deno.test("seed: ProductSchema omits both uid_linked_* keys (absent-only)", () => {
  for (const key of ["uid_linked_rental", "uid_linked_replacement"]) {
    assertEquals(key in (getInitialValues(ProductSchema) as Record<string, unknown>), false, key);
  }
});

Deno.test("seed: a bill product line omits reverses_billing, so a seeded line is not born refused", () => {
  assertEquals("reverses_billing" in (getInitialValues(PurchaseDocumentProductItemSchema) as object), false);
});

Deno.test("seed: a booking states every custody stage in its breakdown", () => {
  const seed = getInitialValues(BookingSchema) as { breakdown?: Record<string, unknown> };
  assertEquals(Object.keys(seed.breakdown ?? {}).sort(), [...CUSTODY_STAGES].sort());
});
