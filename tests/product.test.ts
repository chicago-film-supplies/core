import { assertEquals } from "@std/assert";
import { datedPrice, FIVE_DAY_WEEK, FIXED } from "./helpers/formulas.ts";
import { AuthoredComponentSchema, ComponentSchema, CreateProductInput, deriveProductImageUuids, ProductSchema, roundComponentQuantity, UpdateProductInput } from "../src/schemas/product.ts";
import { getInitialValues } from "../src/schemas/initial.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

// `uid_thread` is a branded `ThreadId`, and the schema walk seeds every string
// leaf as `""` — which `ThreadId` correctly rejects. An optional branded id has
// no meaningful zero value, so the fixture supplies a real one, as every prod
// doc does (2,970/2,970 carry a conforming id).
const base = { ...getInitialValues(ProductSchema), uid_thread: "testthread0000000001" };
const actor = { uid: "testuser100000000000", name: "Test User" };
const validProduct = {
  ...base,
  uid: "testproduct100000000",
  name: "Canon C300",
  active: true,
  crms_id: 100,
  price: { ...base.price, ...datedPrice(FIVE_DAY_WEEK, 50000), replacement_cents: 500000, discountable: true },
  tags: [{ uid: "testt100000000000000", name: "Camera" }],
  webshop: { available: true },
  created_by: actor,
  updated_by: actor,
  created_at: mockTimestamp,
  updated_at: mockTimestamp,
};

Deno.test("ProductSchema validates a complete document", () => {
  assertEquals(ProductSchema.safeParse(validProduct).success, true);
});

Deno.test("ProductSchema validates with shipping", () => {
  const doc = {
    ...validProduct,
    shipping: {
      weight: 5,
      height: 10,
      width: 15,
      length: 20,
      air_hazardous: false,
      air_un: null,
    },
  };
  assertEquals(ProductSchema.safeParse(doc).success, true);
});

Deno.test("shipping dimensions: `null` is 'not measured yet', distinct from 0 (core#51)", () => {
  const unmeasured = {
    ...validProduct,
    shipping: { weight: null, height: null, width: null, length: null, air_hazardous: false, air_un: null },
  };
  assertEquals(ProductSchema.safeParse(unmeasured).success, true);

  // Partially measured — weighed but not sized — is the case a block-level
  // `measured_at` could not have expressed, and is why the four are per-field.
  const partial = {
    ...validProduct,
    shipping: { weight: 5, height: null, width: null, length: null, air_hazardous: false, air_un: null },
  };
  assertEquals(ProductSchema.safeParse(partial).success, true);

  // 0 remains legal and now means exactly one thing: measured, and it is zero.
  const measuredZero = {
    ...validProduct,
    shipping: { weight: 0, height: 0, width: 0, length: 0, air_hazardous: false, air_un: null },
  };
  assertEquals(ProductSchema.safeParse(measuredZero).success, true);

  // The INPUT boundary accepts null too — without this the schema change buys
  // nothing going forward, because a client with no measurement has no way to
  // say so and `Number("")` is 0.
  const inputUnmeasured = {
    ...validCreateInput,
    shipping: { weight: null, height: null, width: null, length: null, air_hazardous: false, air_un: null },
  };
  assertEquals(CreateProductInput.safeParse(inputUnmeasured).success, true);
});

Deno.test("ProductSchema validates with components", () => {
  const doc = {
    ...validProduct,
    components: [
      {
        uid: "testcomp100000000000",
        path: ["testproduct100000000"],
        name: "Battery",
        type: "rental",
        inclusion_type: "default",
        zero_priced: false,
        price_overridden: [],
        stock_method: "bulk",
        crms_id: 200,
        quantity: 2,
        price: {
          ...datedPrice(FIXED, 0),
          replacement_cents: 10000,
          revenue_ledger_account: 4000,
          discountable: false,
        },
      },
    ],
  };
  assertEquals(ProductSchema.safeParse(doc).success, true);
});

Deno.test("ProductSchema rejects rental without price.replacement_cents", () => {
  const doc = {
    ...validProduct,
    price: { ...(validProduct.price as Record<string, unknown>), replacement_cents: undefined },
  };
  assertEquals(ProductSchema.safeParse(doc).success, false);
});

Deno.test("ProductSchema accepts rental with stock_method none and no price.replacement_cents", () => {
  const doc = {
    ...validProduct,
    stock_method: "none",
    price: { ...(validProduct.price as Record<string, unknown>), replacement_cents: undefined },
  };
  assertEquals(ProductSchema.safeParse(doc).success, true);
});

// manager#685 / api-cloudrun#1369: a replacement is the lost-item charge and is
// never counted. Each case moves exactly ONE field off a valid replacement, so
// the refine — not some other constraint — is what decides it.
const validReplacement = {
  ...validProduct,
  type: "replacement",
  stock_method: "none",
  price: { ...(validProduct.price as Record<string, unknown>), ...datedPrice(FIXED, 0), replacement_cents: null },
  webshop: { available: false },
};

Deno.test("ProductSchema accepts a replacement with stock_method none", () => {
  assertEquals(ProductSchema.safeParse(validReplacement).success, true);
});

for (const stock_method of ["bulk", "serialized"] as const) {
  Deno.test(`ProductSchema rejects a replacement with stock_method ${stock_method}, at stock_method (manager#685)`, () => {
    const result = ProductSchema.safeParse({ ...validReplacement, stock_method });
    assertEquals(result.success, false);
    assertEquals(result.error?.issues.map((i) => i.path.join(".")), ["stock_method"]);
  });
}

Deno.test("ProductSchema leaves a counted stock_method legal on every other type", () => {
  for (const type of ["rental", "sale", "service", "surcharge", "transaction_fee"] as const) {
    assertEquals(ProductSchema.safeParse({ ...validReplacement, type, stock_method: "bulk", price: validProduct.price }).success, true, type);
  }
});

Deno.test("ProductSchema rejects rental component without price.replacement_cents", () => {
  const doc = {
    ...validProduct,
    components: [
      {
        uid: "testcomp100000000000",
        path: ["testproduct100000000"],
        name: "Battery",
        type: "rental",
        inclusion_type: "default",
        zero_priced: false,
        price_overridden: [],
        stock_method: "bulk",
        crms_id: 200,
        quantity: 2,
        price: { ...datedPrice(FIXED, 0), revenue_ledger_account: 4000, discountable: false },
      },
    ],
  };
  assertEquals(ProductSchema.safeParse(doc).success, false);
});

Deno.test("ProductSchema accepts rental component with stock_method none and no price.replacement_cents", () => {
  const doc = {
    ...validProduct,
    components: [
      {
        uid: "testcomp100000000000",
        path: ["testproduct100000000"],
        name: "Service Fee",
        type: "rental",
        inclusion_type: "default",
        zero_priced: false,
        price_overridden: [],
        stock_method: "none",
        crms_id: 200,
        quantity: 1,
        price: { ...datedPrice(FIXED, 0), revenue_ledger_account: 4000, discountable: false },
      },
    ],
  };
  assertEquals(ProductSchema.safeParse(doc).success, true);
});

Deno.test("ProductSchema rejects invalid type", () => {
  const doc = { ...validProduct, type: "invalid" };
  assertEquals(ProductSchema.safeParse(doc).success, false);
});

Deno.test("ProductSchema rejects invalid stock_method", () => {
  const doc = { ...validProduct, stock_method: "invalid" };
  assertEquals(ProductSchema.safeParse(doc).success, false);
});

Deno.test("ProductSchema rejects missing required fields", () => {
  assertEquals(ProductSchema.safeParse({ uid: "testproduct100000000", name: "Test" }).success, false);
});

Deno.test("ProductSchema rejects additional properties", () => {
  const doc = { ...validProduct, bogus: true };
  assertEquals(ProductSchema.safeParse(doc).success, false);
});

Deno.test("ProductSchema uid_thread is a ThreadId, not a bare string", () => {
  // The field was `defaultThreadId: z.string().optional()` — any string at all,
  // including "". It is now `ThreadId`, the same validator `cards`/`comments`
  // already used, which admits a Firestore auto-id or an EventCardId composite.
  // Probed before tightening: 2,970/2,970 prod docs and 3,011/3,011 dev docs
  // across all eight carriers already conform, so this rejects nothing stored.
  const accepts = (v: unknown) => ProductSchema.safeParse({ ...validProduct, uid_thread: v }).success;

  assertEquals(accepts("testthread0000000001"), true); // Firestore auto-id
  assertEquals(accepts("testorder00000000001:3f1c9b2e-5d4a-4c7b-9e18-2a6f0d3b7c51:start"), true); // EventCardId

  assertEquals(accepts(""), false); // the walk's zero value — the reason fixtures override it
  assertEquals(accepts("too-short"), false);
  assertEquals(accepts("testthread0000000001:bogus"), false); // half a composite
  assertEquals(accepts(42), false);

  // Still optional — absence is legal and is what makes the corpus audit the
  // only forward enforcement (see propagation/threads.ts).
  const { uid_thread: _omitted, ...withoutThread } = validProduct;
  assertEquals(ProductSchema.safeParse(withoutThread).success, true);
});

const validCreateInput = {
  uid: "testproduct100000000",
  name: "Canon C300",
  active: true,
  type: "rental" as const,
  stock_method: "serialized" as const,
  component_only: false,
  description: "",
  eligible_delivery: true,
  eligible_in_store_pickup: true,
  eligible_shipping_ground: false,
  eligible_shipping_air: false,
  price: {
    ...datedPrice(FIVE_DAY_WEEK, 50000),
    replacement_cents: 500000,
    // Required on the create input as of Wave 5b — `4000` is what rentals
    // actually carry in prod. Stated in the shared fixture so the negative
    // cases below still fail for the reason each one names.
    revenue_ledger_account: 4000 as const,
    discountable: true,
  },
  webshop: { available: false },
};

Deno.test("CreateProductInput requires price.replacement_cents for rental products", () => {
  const input = { ...validCreateInput, price: { ...validCreateInput.price, replacement_cents: undefined } };
  assertEquals(CreateProductInput.safeParse(input).success, false);
  assertEquals(CreateProductInput.safeParse(validCreateInput).success, true);
  assertEquals(CreateProductInput.safeParse({ ...input, type: "sale" }).success, true);
  assertEquals(CreateProductInput.safeParse({ ...input, stock_method: "none" }).success, true);
});

Deno.test("CreateProductInput refuses a counted replacement (manager#685)", () => {
  const input = { ...validCreateInput, type: "replacement", price: { ...validCreateInput.price, ...datedPrice(FIXED, 0), replacement_cents: null } };
  assertEquals(CreateProductInput.safeParse({ ...input, stock_method: "none" }).success, true);
  for (const stock_method of ["bulk", "serialized"] as const) {
    const result = CreateProductInput.safeParse({ ...input, stock_method });
    assertEquals(result.success, false, stock_method);
    assertEquals(result.error?.issues.map((i) => i.path.join(".")), ["stock_method"]);
  }
});

// api-cloudrun#1269 (owner ruling 2, 2026-10-09): `createProduct` authors no
// movement and no purchase. The input is a stripping `z.object`, so a deleted key
// would be dropped with a 200 and a stale client's opening stock lost silently.
// Each old block is therefore REFUSED by name. Both old payload shapes are sent
// whole, so the test fails if either key goes back to stripping.
Deno.test("CreateProductInput refuses the retired `transaction` and `purchase` blocks", () => {
  const paths = (input: unknown): string[] => {
    const r = CreateProductInput.safeParse(input);
    return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
  };
  const transaction = {
    type: "make",
    quantity: 2,
    total_cost_cents: 1000,
    date: "2026-09-16T12:00:00.000-05:00",
    reference: "",
    uuid_session: "7f3c1b1e-9d2a-4c1e-8f6a-2b3c4d5e6f70",
    allocations: [{ uid_location: "testlocation10000000", quantity: 2 }],
  };
  const purchase = {
    supplier: { uid: "testsupplier10000000" },
    store: { uid: "teststore10000000000" },
    date: "2026-10-06T00:00:00-05:00",
    quantity: 10,
    amount_cents: 125000,
    uuid_session: "0b6f3c1e-9d2a-4c1e-8f6a-2b3c4d5e6f71",
  };

  assertEquals(paths(validCreateInput), []);
  assertEquals(paths({ ...validCreateInput, transaction }), ["transaction"]);
  assertEquals(paths({ ...validCreateInput, purchase }), ["purchase"]);
  const refused = CreateProductInput.safeParse({ ...validCreateInput, purchase });
  assertEquals(!refused.success && refused.error.issues[0].message.includes("POST /purchases"), true);
  // An unrelated unknown key still strips, as on any input schema.
  assertEquals(paths({ ...validCreateInput, not_a_field: 1 }), []);
  // A form seeded from `getInitialValues` must carry neither key.
  const seed = getInitialValues(CreateProductInput) as Record<string, unknown>;
  assertEquals("transaction" in seed || "purchase" in seed, false);
});
Deno.test("CreateProductInput requires price.replacement_cents for rental components", () => {
  const rentalComponent = {
    uid: "testcomp100000000000",
    path: ["testproduct100000000"],
    name: "Battery",
    type: "rental" as const,
    inclusion_type: "default" as const,
    zero_priced: false,
    stock_method: "bulk" as const,
    crms_id: 200,
    quantity: 2,
    price: {
      ...datedPrice(FIXED, 0),
      revenue_ledger_account: 4000,
      discountable: false,
    },
  };
  assertEquals(CreateProductInput.safeParse({ ...validCreateInput, components: [rentalComponent] }).success, false);
  assertEquals(
    CreateProductInput.safeParse({
      ...validCreateInput,
      components: [{ ...rentalComponent, price: { ...rentalComponent.price, replacement_cents: 10000 } }],
    }).success,
    true,
  );
  assertEquals(
    CreateProductInput.safeParse({ ...validCreateInput, components: [{ ...rentalComponent, type: "sale" }] }).success,
    true,
  );
  assertEquals(
    CreateProductInput.safeParse({ ...validCreateInput, component_of: [rentalComponent] }).success,
    false,
  );
  assertEquals(
    CreateProductInput.safeParse({
      ...validCreateInput,
      components: [{ ...rentalComponent, stock_method: "none" }],
    }).success,
    true,
  );
});

Deno.test("ProductSchema xero_code: optional, nullable, non-empty", () => {
  // Back-compat: existing docs have no xero_code at all.
  assertEquals(ProductSchema.safeParse(validProduct).success, true);
  // Explicit null (product never pushed to Xero).
  assertEquals(ProductSchema.safeParse({ ...validProduct, xero_code: null }).success, true);
  // A real Xero Item Code — strings, not numbers (e.g. "406 - A", "312-Archived").
  const parsed = ProductSchema.safeParse({ ...validProduct, xero_code: "406 - A" });
  assertEquals(parsed.success, true);
  if (parsed.success) assertEquals(parsed.data.xero_code, "406 - A");
  // Empty string is meaningless — reject rather than silently emit an empty ItemCode.
  assertEquals(ProductSchema.safeParse({ ...validProduct, xero_code: "" }).success, false);
  // Codes are strings; a number is a type error, not a coercion.
  assertEquals(ProductSchema.safeParse({ ...validProduct, xero_code: 406 }).success, false);
});

// ── images[] + the query_by_images denormalization invariant ─────────

const IMG_A = "11111111-1111-4111-8111-111111111111";
const IMG_A_CUT = "aaaaaaaa-1111-4111-8111-111111111111";
const IMG_B = "22222222-2222-4222-8222-222222222222";

const imageRow = (uuid: string, uuid_cutout: string | null = null) => ({
  uuid,
  uuid_cutout,
  alt: null,
  width: null,
  height: null,
});

Deno.test("ProductSchema images: back-compat — neither field is required", () => {
  // The ~531 existing product docs carry no images at all.
  assertEquals(ProductSchema.safeParse(validProduct).success, true);
});

Deno.test("ProductSchema images: an image row requires every field, nullable but present", () => {
  const withImages = {
    ...validProduct,
    images: [imageRow(IMG_A)],
    query_by_images: [IMG_A],
  };
  assertEquals(ProductSchema.safeParse(withImages).success, true);

  // `validateBeforeWrite` writes the RAW doc, so a schema `.default()` never
  // materializes — an omitted field would persist as absent. Reject it here.
  for (const drop of ["uuid_cutout", "alt", "width", "height"]) {
    const row: Record<string, unknown> = { ...imageRow(IMG_A) };
    delete row[drop];
    assertEquals(
      ProductSchema.safeParse({ ...withImages, images: [row] }).success,
      false,
      `omitting images[].${drop} must be rejected`,
    );
  }
});

Deno.test("ProductSchema query_by_images: must be exactly the derived set", () => {
  const images = [imageRow(IMG_A, IMG_A_CUT), imageRow(IMG_B)];
  // walks `images` in order: each row's uuid, then its cutout when set
  const derived = [IMG_A, IMG_A_CUT, IMG_B];

  assertEquals(
    ProductSchema.safeParse({ ...validProduct, images, query_by_images: derived }).success,
    true,
  );

  // The case the invariant exists for: a bg-remove write that sets uuid_cutout
  // and forgets to re-derive the mirror. The cutout would then be invisible to
  // the orphan sweep's reference map.
  assertEquals(
    ProductSchema.safeParse({ ...validProduct, images, query_by_images: [IMG_A, IMG_B] }).success,
    false,
    "a mirror missing a cutout uuid must be rejected",
  );

  // Extra uuid — a delete that dropped the row but not the mirror entry.
  assertEquals(
    ProductSchema.safeParse({
      ...validProduct,
      images: [imageRow(IMG_A)],
      query_by_images: [IMG_A, IMG_B],
    }).success,
    false,
    "a mirror holding a uuid no image row carries must be rejected",
  );

  // Same uuids, different order — ACCEPTED. The mirror is an `array-contains`
  // index and orders nothing; `images` is the sole authority on display order.
  // Constraining the order here would reject an equally correct writer and
  // imply the mirror meant something it doesn't.
  assertEquals(
    ProductSchema.safeParse({ ...validProduct, images, query_by_images: [IMG_B, IMG_A, IMG_A_CUT] })
      .success,
    true,
    "the mirror's order is not meaningful and must not be constrained",
  );

  // A duplicate is still rejected — length is compared, so it cannot hide
  // behind a matching set.
  assertEquals(
    ProductSchema.safeParse({
      ...validProduct,
      images,
      query_by_images: [IMG_A, IMG_A, IMG_B, IMG_A_CUT],
    }).success,
    false,
    "a duplicated uuid must be rejected",
  );

  // One side without the other is drift, not a half-doc: `validateBeforeWrite`
  // validates the MERGED document, so a legitimate write always carries both.
  assertEquals(
    ProductSchema.safeParse({ ...validProduct, images }).success,
    false,
    "images without a mirror must be rejected",
  );
  assertEquals(
    ProductSchema.safeParse({ ...validProduct, query_by_images: [IMG_A] }).success,
    false,
    "a mirror without images must be rejected",
  );
});

Deno.test("deriveProductImageUuids: follows images order, cutout beside its original", () => {
  assertEquals(deriveProductImageUuids(undefined), []);
  assertEquals(deriveProductImageUuids([]), []);
  assertEquals(deriveProductImageUuids([imageRow(IMG_A)]), [IMG_A]);
  // Row order preserved, and each cutout sits next to the original it came from
  // — so the mirror reads as the display array, even though nothing may rely on
  // that (the refinement compares it as a multiset).
  assertEquals(
    deriveProductImageUuids([imageRow(IMG_A, IMG_A_CUT), imageRow(IMG_B)]),
    [IMG_A, IMG_A_CUT, IMG_B],
  );
});

Deno.test("price.revenue_ledger_account is REQUIRED on the document and on BOTH inputs", () => {
  // 568/568 in prod and dev carry the key (2026-08-23, `orderBy`
  // key-presence). Each arm drops exactly one field from an otherwise valid
  // value, so this asserts `revenue_ledger_account` rather than "something is missing".
  const { revenue_ledger_account: _a, ...priceWithoutCoa } = validProduct.price;
  assertEquals(ProductSchema.safeParse({ ...validProduct, price: priceWithoutCoa }).success, false);
  assertEquals(ProductSchema.safeParse(validProduct).success, true);

  const { revenue_ledger_account: _b, ...createPriceWithoutCoa } = validCreateInput.price;
  assertEquals(CreateProductInput.safeParse({ ...validCreateInput, price: createPriceWithoutCoa }).success, false);
  assertEquals(CreateProductInput.safeParse(validCreateInput).success, true);

  // The UPDATE input is the one that mattered: `price` there is a WHOLE-OBJECT
  // replacement, so an update omitting `revenue_ledger_account` used to erase the stored
  // account rather than leave it alone.
  const update = { uid: validProduct.uid, version: 0, price: validCreateInput.price };
  assertEquals(UpdateProductInput.safeParse(update).success, true);
  assertEquals(
    UpdateProductInput.safeParse({ ...update, price: createPriceWithoutCoa }).success,
    false,
  );

  // And it is REQUIRED on a component too (ruling 205): a component line built
  // from the entry states the account it posts to. The public catalogue still
  // carries none — its component is a different schema (`WebshopComponentSchema`),
  // built key by key by api-cloudrun's `mapComponentToWebshop`.
  const component = {
    uid: "testcomp100000000000",
    path: ["testproduct100000000"],
    name: "Battery",
    type: "rental",
    stock_method: "bulk",
    crms_id: 200,
    quantity: 2,
    price: { ...datedPrice(FIXED, 0), replacement_cents: 10000, revenue_ledger_account: 4000, discountable: false },
  };
  assertEquals(ComponentSchema.safeParse(component).success, true);
  const { revenue_ledger_account: _c, ...componentPriceWithoutCoa } = component.price;
  const refused = ComponentSchema.safeParse({ ...component, price: componentPriceWithoutCoa });
  assertEquals(refused.error?.issues.map((i) => i.path.join(".")), ["price.revenue_ledger_account"]);
});

Deno.test("components require inclusion_type, price_overridden and zero_priced; component_of requires none", () => {
  // The asymmetry is the point, and there are now THREE fields on the authored
  // side rather than two.
  //
  // `inclusion_type`: an `undefined` there is a silent fourth bucket both
  // expanders drop, so the component never reaches an order.
  //
  // `price_overridden` (api-cloudrun#862): only a parent authors an override,
  // so only the authored side can record one. On a back-reference the field
  // would be meaningless — nobody prices a parent from a child — and its
  // absence there is what makes a `component_of` price divergence
  // unambiguously a missed cascade, and therefore auditable.
  //
  // `zero_priced` (core#100 / manager#421 step 5): `buildOrderComponentLines`
  // writes `comp.zero_priced ?? null`, so one component authored without it puts
  // a `null` on every order line built from it and the array-level refinement
  // then refuses those documents. Requiring it here is what makes that
  // invariant true by construction rather than true until someone adds a
  // component. 175 of 175 prod entries already state it.
  //
  // `component_of` is the reciprocal back-reference: the parent authors the
  // relationship attributes, and 140 of 141 prod rows carry none of them, so
  // requiring either there would make 90 live products unwritable.
  const backRef = {
    uid: "testcomp100000000000",
    path: ["testproduct100000000"],
    name: "Battery",
    type: "rental",
    stock_method: "bulk",
    crms_id: 200,
    quantity: 2,
    price: { ...datedPrice(FIXED, 0), replacement_cents: 10000, revenue_ledger_account: 4000, discountable: false },
  };

  assertEquals(ComponentSchema.safeParse(backRef).success, true);
  assertEquals(AuthoredComponentSchema.safeParse(backRef).success, false);
  // Still false with any ONE missing — the fixture must supply all three, and
  // each is dropped in turn so a test that passes for the wrong reason cannot.
  assertEquals(
    AuthoredComponentSchema.safeParse({ ...backRef, price_overridden: [], zero_priced: false }).success,
    false,
  );
  assertEquals(
    AuthoredComponentSchema.safeParse({ ...backRef, inclusion_type: "default", zero_priced: false }).success,
    false,
  );
  assertEquals(
    AuthoredComponentSchema.safeParse({ ...backRef, inclusion_type: "default", price_overridden: [] }).success,
    false,
  );
  assertEquals(
    AuthoredComponentSchema.safeParse({
      ...backRef,
      inclusion_type: "default",
      price_overridden: [],
      zero_priced: false,
    }).success,
    true,
  );

  // And through the document: component_of takes the back-ref, components does not.
  assertEquals(ProductSchema.safeParse({ ...validProduct, component_of: [backRef] }).success, true);
  assertEquals(ProductSchema.safeParse({ ...validProduct, components: [backRef] }).success, false);

  // But the INPUT stays permissive: a client may omit inclusion_type and the
  // writer fills "default". Requiring it at the boundary would 400 any client
  // not rebuilt against this beta — manager is pinned several betas back on
  // purpose. Normalize at the writer, guard at storage.
  assertEquals(CreateProductInput.safeParse({ ...validCreateInput, components: [backRef] }).success, true);
});

// ── api-cloudrun#879: a product the API wrote can be PUT back ─────
//
// A stored `components` entry carries the writer-derived `price_overridden`, and
// the input node used to be the storage `z.strictObject`, so echoing a read
// product 400'd. The input node now STRIPS unknown keys — on the entry and on its
// `price` — while keeping both object-level refinements.

const componentBaseForEcho = {
  uid: "testparent1000000000",
  path: ["testparent1000000000"],
  name: "Kit",
  type: "rental",
  stock_method: "bulk",
  crms_id: 300,
  quantity: 1,
  price: { ...datedPrice(FIXED, 2500), replacement_cents: 10000, revenue_ledger_account: 4000, discountable: false },
};

const storedComponent = {
  uid: "testcomp100000000000",
  path: ["testproduct100000000"],
  name: "Battery",
  type: "rental",
  stock_method: "bulk",
  crms_id: 200,
  quantity: 2,
  inclusion_type: "default",
  zero_priced: false,
  price_overridden: ["rates"],
  price: { ...datedPrice(FIXED, 1500), replacement_cents: 10000, revenue_ledger_account: 4000, discountable: false },
};

Deno.test("an echoed stored product's components parse through both inputs, price_overridden stripped (api-cloudrun#879)", () => {
  // The fixture is a real stored document: the storage schema must accept it,
  // or the echo below proves nothing about a product the API wrote.
  const stored = { ...validProduct, components: [storedComponent], component_of: [componentBaseForEcho] };
  assertEquals(ProductSchema.safeParse(stored).success, true);

  const update = UpdateProductInput.safeParse({
    uid: stored.uid,
    version: 1,
    components: stored.components,
    component_of: stored.component_of,
    tags: stored.tags,
  });
  assertEquals(update.success, true, JSON.stringify(update.error?.issues));
  const entry: Record<string, unknown> = { ...update.data!.components![0] };
  assertEquals("price_overridden" in entry, false);
  // Everything the client DID author survives the strip.
  assertEquals(entry.inclusion_type, "default");
  assertEquals(entry.zero_priced, false);
  assertEquals((entry.price as { rates: { amount_cents: number }[] }).rates[0].amount_cents, 1500);

  const create = CreateProductInput.safeParse({ ...validCreateInput, components: [storedComponent] });
  assertEquals(create.success, true, JSON.stringify(create.error?.issues));
  assertEquals("price_overridden" in create.data!.components![0], false);

  // The nested `price` strips too, and so do `tags` / `alternates`.
  const nested = UpdateProductInput.safeParse({
    uid: stored.uid,
    version: 1,
    components: [{ ...storedComponent, price: { ...storedComponent.price, junk: 1 } }],
    alternates: [{ uid: "testalt1000000000000", name: "Alt", junk: 1 }],
    tags: [{ uid: "testt100000000000000", name: "Camera", junk: 1 }],
  });
  assertEquals(nested.success, true, JSON.stringify(nested.error?.issues));
  assertEquals("junk" in (nested.data!.components![0].price as Record<string, unknown>), false);
  assertEquals("junk" in nested.data!.alternates![0], false);
  assertEquals("junk" in nested.data!.tags![0], false);
});

Deno.test("the stripping input component node keeps both object-level refinements", () => {
  const parse = (entry: Record<string, unknown>) =>
    UpdateProductInput.safeParse({ uid: "testproduct100000000", version: 1, components: [entry] });

  // checkZeroPricedAmount: a zero-priced entry carrying a price still fails.
  const zeroPriced = parse({ ...storedComponent, zero_priced: true });
  assertEquals(zeroPriced.success, false);
  assertEquals(parse({ ...storedComponent, zero_priced: true, price: { ...storedComponent.price, rates: storedComponent.price.rates.map((r) => ({ ...r, amount_cents: 0 })) } }).success, true);

  // checkItemContract: a rental with no replacement price still fails.
  const { replacement_cents: _r, ...noReplacement } = storedComponent.price;
  assertEquals(parse({ ...storedComponent, price: noReplacement }).success, false);

  // checkPriceBaseUnit on the nested price: base_percent beside a two-member formula.
  assertEquals(parse({ ...storedComponent, price: { ...storedComponent.price, base_percent: 5 } }).success, false);

  // And the same on component_of.
  const back = UpdateProductInput.safeParse({
    uid: "testproduct100000000",
    version: 1,
    component_of: [{ ...storedComponent, zero_priced: true }],
  });
  assertEquals(back.success, false);
});

// ── An authored component quantity is a ratio: ≥ 0, at most 4 decimals ─────
//
// Bounded on the AUTHORED side only — the input keeps the loose field and the
// API writer rounds (`roundComponentQuantity`), so only a negative is refused.

Deno.test("an authored component quantity is ≥ 0 with at most 4 decimals; the input and component_of stay loose", () => {
  const authored = {
    uid: "testcomp100000000000",
    path: ["testproduct100000000"],
    name: "Battery",
    type: "rental",
    stock_method: "bulk",
    crms_id: 200,
    inclusion_type: "default",
    zero_priced: false,
    price_overridden: [],
    price: { ...datedPrice(FIXED, 0), replacement_cents: 10000, revenue_ledger_account: 4000, discountable: false },
  };
  const parses = (quantity: number) => AuthoredComponentSchema.safeParse({ ...authored, quantity }).success;

  // Every shape measured in the prod catalog 2026-10-11, the fence-post 1.01 included.
  for (const q of [0, 1, 2, 0.5, 0.25, 0.125, 0.04, 0.16, 0.1, 0.15, 1.01, 0.0001]) {
    assertEquals(parses(q), true, `quantity ${q}`);
  }
  for (const q of [-1, -0.5, 0.00001, 0.12345, 1 / 3]) {
    assertEquals(parses(q), false, `quantity ${q}`);
  }

  // The writer's normalization lands every value on the scale.
  assertEquals(roundComponentQuantity(1 / 3), 0.3333);
  assertEquals(roundComponentQuantity(0.12345), 0.1235);
  assertEquals(parses(roundComponentQuantity(1 / 3)), true);
  for (let i = 0; i <= 20_000; i++) {
    const q = roundComponentQuantity(i / 7919);
    assertEquals(parses(q), true, `rounded ${i}/7919 = ${q}`);
  }

  // The loose sides are untouched: a client sends 5 decimals and the writer rounds.
  const { inclusion_type: _i, zero_priced: _z, price_overridden: _p, ...unauthored } = authored;
  assertEquals(ComponentSchema.safeParse({ ...unauthored, quantity: 0.12345 }).success, true);
  assertEquals(ProductSchema.safeParse({ ...validProduct, component_of: [{ ...unauthored, quantity: 0.12345 }] }).success, true);
  assertEquals(ProductSchema.safeParse({ ...validProduct, components: [{ ...authored, quantity: 0.12345 }] }).success, false);
});

// ── core#78: a component cannot be priced from a document total ─────
//
// `ComponentObject.price` declared the full `PriceFormulaEnum` and, unlike the
// product arm and the two line-price families, carried no `checkPriceBaseUnit`.
// So `percent_of_total` with a null `base_percent` — a percentage of nothing —
// PARSED. Only `manager`'s two component price selects prevented it, by
// hand-listing two of three members, and manager#378's sweep replacing
// hand-listed vocabularies with derivations from core duly swept that away.
// The prevention now lives here, in the package that owns the vocabulary.

const componentBase = {
  uid: "testcomp100000000000",
  path: ["testproduct100000000"],
  name: "Battery",
  type: "rental",
  stock_method: "bulk",
  crms_id: 200,
  quantity: 2,
  price: { ...datedPrice(FIXED, 0), replacement_cents: 10000, revenue_ledger_account: 4000, discountable: false },
};

Deno.test("a component may be priced on any formula, with at least one rate", () => {
  for (const formula of [FIVE_DAY_WEEK, FIXED]) {
    const component = { ...componentBase, price: { ...componentBase.price, ...datedPrice(formula, 2500) } };
    assertEquals(ComponentSchema.safeParse(component).success, true, formula.name);
    assertEquals(
      AuthoredComponentSchema.safeParse({ ...component, inclusion_type: "default", price_overridden: [], zero_priced: false }).success,
      true,
      formula.name,
    );
  }
  // A component is never a percent fee, so it always carries a rate.
  assertEquals(ComponentSchema.safeParse({ ...componentBase, price: { ...componentBase.price, rates: [] } }).success, false);
});

Deno.test("a component may NOT be priced percent_of_total — on either side", () => {
  // Both sides, because `AuthoredComponentSchema` extends `ComponentSchema` and
  // an extension is exactly where a narrowing can be widened back by accident.
  const component = { ...componentBase, price: { ...componentBase.price, uid_price_formula: null, rates: [] } };
  assertEquals(ComponentSchema.safeParse(component).success, false);
  assertEquals(
    AuthoredComponentSchema.safeParse({ ...component, inclusion_type: "default", price_overridden: [], zero_priced: false }).success,
    false,
  );
});

Deno.test("a component priced percent_of_total is rejected even WITH a base_percent", () => {
  // 🔴 The fail-closed arm. The defect core#78 names is the missing
  // `checkPriceBaseUnit`, so the obvious repair is to add the rate — and if the
  // narrowing were expressed as a refinement on the pair rather than on the
  // vocabulary, supplying `base_percent` would make this pass. A component can
  // never price from a document total no matter what rate accompanies it,
  // because `ComponentTypeEnum` excludes `transaction_fee`.
  const component = {
    ...componentBase,
    price: { ...componentBase.price, uid_price_formula: null, rates: [], base_percent: 4 },
  };
  assertEquals(ComponentSchema.safeParse(component).success, false);
});

Deno.test("the PRODUCT price keeps all three formulas — the narrowing is not over-applied", () => {
  // ⚠️ Without this the narrowing could be widened to the product arm and every
  // arm above would stay green, taking the live "Card Fee" product with it:
  // `transaction_fee`, `percent_of_total`, `base_percent: 4`, `base_cents: 0`.
  const feeProduct = {
    ...validProduct,
    type: "transaction_fee",
    price: { ...validProduct.price, uid_price_formula: null, rates: [], base_percent: 4 },
  };
  assertEquals(ProductSchema.safeParse(feeProduct).success, true);
});

Deno.test("a component may NOT carry a base_percent beside a two-member formula", () => {
  // 🔴 **This is the half of core#78 that was real, and the ONLY arm here that
  // fails against the pre-change schema.** Measured 2026-09-07 against the
  // unmodified package: `{ formula: "fixed", base_percent: 4 }` on a component
  // parsed cleanly, because `ComponentObject` carried no `checkPriceBaseUnit`
  // while the product arm and both line-price families did.
  //
  // ⚠️ The issue's headline half — `formula: "percent_of_total"` — was NEVER
  // representable: `checkItemContract` → `checkItemPriceFormula` has always
  // rejected it for any type whose contract is not `from_total`, and
  // `ComponentTypeEnum` excludes `transaction_fee`. The arms above therefore
  // pass with or without the enum narrowing; they pin the vocabulary, not a
  // hole. This one pins the hole.
  const component = {
    ...componentBase,
    price: { ...componentBase.price, ...datedPrice(FIXED, 5000), base_percent: 4 },
  };
  assertEquals(ComponentSchema.safeParse(component).success, false);
  assertEquals(
    AuthoredComponentSchema.safeParse({ ...component, inclusion_type: "default", price_overridden: [], zero_priced: false }).success,
    false,
  );
});

Deno.test("a component with a NULL base_percent still parses — the copy path", () => {
  // ⚠️ Fail-closed companion to the arm above. `createProduct` copies a product
  // price into `components[]` by SPREAD, so the key travels whether or not the
  // component can use it, and a `z.strictObject` refuses an undeclared key —
  // which is why `base_percent` is declared here at all. A refinement that
  // rejected the key's PRESENCE rather than a non-null VALUE would 400 every
  // product create. Measured: all `base_percent` in both environments are null.
  const component = {
    ...componentBase,
    price: { ...componentBase.price, ...datedPrice(FIXED, 5000), base_percent: null },
  };
  assertEquals(ComponentSchema.safeParse(component).success, true);
});

// ── core#95 batch 9 — the six ProductSchema paths, asserted directly ─────────
//
// 🔴 **These exist because `validProduct` CANNOT fail them.** It is built from
// `getInitialValues(ProductSchema)`, whose walk is TYPE-derived and therefore
// seeds every key whether the schema requires it or not — so the fixture is
// complete by construction and a required-key tightening is invisible to it.
// That is the mirror of the inverted test batch 2 undid: not a green that
// asserts the default's spec, but a green that cannot see the default at all.
// One dropped key per case, so each names the constraint it tests.
for (const path of ["alternates", "components", "component_of"] as const) {
  Deno.test(`ProductSchema requires ${path} (core#95 batch 9)`, () => {
    const { [path]: _omit, ...doc } = validProduct;
    const parsed = ProductSchema.safeParse(doc);
    assertEquals(parsed.success, false);
    if (!parsed.success) {
      assertEquals(parsed.error.issues.map((i) => i.path.join(".")), [path]);
    }
  });
}

Deno.test("ProductSchema refuses a retired price.taxes (api-cloudrun#993)", () => {
  const parsed = ProductSchema.safeParse({ ...validProduct, price: { ...(validProduct.price as Record<string, unknown>), taxes: [] } });
  assertEquals(parsed.success, false);
});

for (const leaf of ["discountable"] as const) {
  Deno.test(`ProductSchema requires price.${leaf} (core#95 batch 9)`, () => {
    const { [leaf]: _omit, ...price } = validProduct.price as Record<string, unknown>;
    const parsed = ProductSchema.safeParse({ ...validProduct, price });
    assertEquals(parsed.success, false);
    if (!parsed.success) {
      assertEquals(parsed.error.issues.map((i) => i.path.join(".")), [`price.${leaf}`]);
    }
  });
}

Deno.test("ProductSchema requires webshop.available (core#95 batch 9)", () => {
  const { available: _omit, ...webshop } = validProduct.webshop as Record<string, unknown>;
  const parsed = ProductSchema.safeParse({ ...validProduct, webshop });
  assertEquals(parsed.success, false);
  if (!parsed.success) {
    assertEquals(parsed.error.issues.map((i) => i.path.join(".")), ["webshop.available"]);
  }
});

// ⚠️ **The MIRROR of a test that used to assert the opposite, and the flip is the
// point.** While `CreateProductInput` carried `.default([])` on these four, that
// default was the de-facto author of four STORED keys: the route validator
// returns `result.data`, so it materialized into every created product while no
// writer named them. The test here asserted that materialization — pinning a
// cross-repo coupling rather than removing it.
//
// `createProduct` now states all four at its construction site, so the defaults
// came off and the input says what it means: the client MAY omit, and omitting
// leaves the key absent for the writer to author. Asserting the absence is what
// stops a future session "helpfully" restoring the default and quietly taking
// authorship back.
Deno.test("CreateProductInput does NOT default the four array keys — the writer authors them", () => {
  assertEquals("alternates" in validCreateInput, false);
  const parsed = CreateProductInput.safeParse(validCreateInput);
  assertEquals(parsed.success, true);
  if (parsed.success) {
    for (const key of ["alternates", "components", "component_of", "tags"] as const) {
      assertEquals(key in parsed.data, false);
    }
  }
});

// ⭐ **Product-level `price.taxes` is RETIRED — api-cloudrun#993.** Storage
// refuses the key (`z.strictObject`), while both inputs (`z.object`) STRIP it,
// so a client that has not been rebuilt is not 400'd for sending it.
for (const [label, schema] of [
  ["CreateProductInput", CreateProductInput],
  ["UpdateProductInput", UpdateProductInput],
] as const) {
  Deno.test(`${label} strips a retired price.taxes rather than refusing it`, () => {
    const price = { ...(validCreateInput.price as Record<string, unknown>), taxes: [] };
    const parsed = schema.safeParse({ ...validCreateInput, price, version: 1 });
    assertEquals(parsed.success, true);
    if (parsed.success) assertEquals("taxes" in (parsed.data.price ?? {}), false);
  });
}

Deno.test("core#78: a component price cannot declare percent_of_total, nor a base_percent beside fixed", () => {
  const component = {
    uid: "testcomp100000000000",
    path: ["testproduct100000000"],
    name: "Battery",
    type: "rental",
    stock_method: "bulk",
    crms_id: 200,
    quantity: 2,
    price: { ...datedPrice(FIXED, 0), replacement_cents: 10000, revenue_ledger_account: 4000, discountable: false },
  };
  // The control: the same component parses, so each refusal below is the price's alone.
  assertEquals(ComponentSchema.safeParse(component).success, true);
  // The half that matters — a percent with no rate — is unrepresentable.
  const percent = { ...component, price: { ...component.price, uid_price_formula: null, rates: [], base_percent: null } };
  assertEquals(ComponentSchema.safeParse(percent).success, false);
  // And the mirror half: a rate beside a formula that never reads one.
  const stray = { ...component, price: { ...component.price, base_percent: 3 } };
  assertEquals(ComponentSchema.safeParse(stray).success, false);
});

// Absent-only (owner, 2026-10-25): a stored null is refused, and the form seed
// omits both keys — seeding the type-derived `""` would 400 every create.
Deno.test("ProductSchema uid_linked_* are absent-only and unseeded", () => {
  for (const key of ["uid_linked_rental", "uid_linked_replacement"] as const) {
    assertEquals(ProductSchema.safeParse({ ...validProduct, [key]: null }).success, false);
    assertEquals(ProductSchema.safeParse({ ...validProduct, [key]: "testproduct200000000" }).success, true);
    assertEquals(key in (getInitialValues(ProductSchema) as Record<string, unknown>), false);
  }
});
