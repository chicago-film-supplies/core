import { assertEquals } from "@std/assert";
import { datedPrice, FIVE_DAY_WEEK, FIXED } from "./helpers/formulas.ts";
import { WebshopProductSchema } from "../src/schemas/webshop-product.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const base = getTestDoc(WebshopProductSchema, {}, { now: mockTimestamp });
const validWebshopProduct = {
  ...base,
  uid: "testwp10000000000000",
  name: "Canon C300",
  active: true,
  price: {
    uid_price_formula: "FiveDayWeekFormu1aAA",
    rates: [{ uid: "00000000-0000-4000-8000-000000000001", rate_key: "week", amount_cents: 50000, applied_from: "2026-01-01T00:00:00.000-06:00", applied_to: null }],
    discountable: true,
  },
  webshop: { available: true, description: "Great camera" },
  created_at: mockTimestamp,
  updated_at: mockTimestamp,
};

Deno.test("WebshopProductSchema validates a complete document", () => {
  assertEquals(WebshopProductSchema.safeParse(validWebshopProduct).success, true);
});

Deno.test("WebshopProductSchema rejects replacement type", () => {
  const doc = { ...validWebshopProduct, type: "replacement" };
  assertEquals(WebshopProductSchema.safeParse(doc).success, false);
});

Deno.test("WebshopProductSchema accepts optional tags", () => {
  const doc = {
    ...validWebshopProduct,
    tags: [{ uid: "testt100000000000000", name: "Camera" }],
    query_by_tags: ["testt100000000000000"],
  };
  assertEquals(WebshopProductSchema.safeParse(doc).success, true);
});

Deno.test("WebshopProductSchema rejects missing required fields", () => {
  assertEquals(WebshopProductSchema.safeParse({ uid: "testwp10000000000000" }).success, false);
});

Deno.test("WebshopProductSchema rejects additional properties", () => {
  const doc = { ...validWebshopProduct, bogus: true };
  assertEquals(WebshopProductSchema.safeParse(doc).success, false);
});

// ── core#89: the webshop price formula is the COMPONENT subset ──────────────
//
// 🔴 **`percent_of_total` is not merely unreachable here, it is uninhabitable.**
// Neither webshop price arm declares `base_percent` at all, so the member named
// a formula whose rate the document is structurally incapable of carrying — and
// a webshop document mirrors a product confined to `WEBSHOP_PRODUCT_TYPES`,
// which excludes the one type (`transaction_fee`) that legitimately prices from
// a document total.
//
// ⚠️ Each case mutates EXACTLY ONE field of the valid fixture above, so it
// cannot degrade into "fails for some reason" — the file's existing
// `rejects replacement type` arm is the shape being mirrored.
//
// Corpus re-measured immediately before this landed (2026-09-07, prod
// `cfs-3100`): 244 webshop-products, **0** with `price.formula ==
// percent_of_total`, **0** with a type in `{replacement, transaction_fee}`, and
// **0** `percent_of_total` across every `components[]`/`component_of[]` entry of
// all 244 (paged to `next_cursor: null`, not sampled). Dev agrees on the
// top-level count.
Deno.test("WebshopProductSchema rejects percent_of_total on the product price", () => {
  const doc = {
    ...validWebshopProduct,
    price: { ...validWebshopProduct.price, uid_price_formula: null, rates: [] },
  };
  assertEquals(WebshopProductSchema.safeParse(doc).success, false);
});

Deno.test("WebshopProductSchema rejects percent_of_total on a component's price", () => {
  const component = {
    uid: "testwpc00000000000000".slice(0, 20),
    path: [],
    name: "Battery",
    type: "rental",
    quantity: 1,
    price: { uid_price_formula: null, rates: [], discountable: false },
  };
  const doc = { ...validWebshopProduct, components: [component] };
  assertEquals(WebshopProductSchema.safeParse(doc).success, false);
});

// The fail-closed companion: both rejections above would also pass against a
// schema that rejected EVERY formula, or every component. A member the subset
// keeps has to still be accepted, or the narrowing is indistinguishable from a
// ban.
Deno.test("WebshopProductSchema accepts a component priced on a time formula", () => {
  const component = {
    uid: "testwpc00000000000000".slice(0, 20),
    path: [],
    name: "Battery",
    type: "rental",
    quantity: 1,
    price: { ...datedPrice(FIVE_DAY_WEEK, 0), discountable: false },
  };
  const doc = { ...validWebshopProduct, components: [component] };
  assertEquals(WebshopProductSchema.safeParse(doc).success, true);
});

// ── core#95 batch 9 — the seven WebshopProductSchema paths, asserted directly ──
//
// 🔴 Same reason as `product.test.ts`: `validWebshopProduct` spreads
// `getInitialValues(WebshopProductSchema)`, whose walk is TYPE-derived, so the
// fixture states every key whether the schema asks for it or not and is
// structurally incapable of failing a required-key tightening. The corpus
// reparse and these cases are the gate; the fixture is not.
for (const path of ["alternates", "components", "component_of"] as const) {
  Deno.test(`WebshopProductSchema requires ${path} (core#95 batch 9)`, () => {
    const { [path]: _omit, ...doc } = validWebshopProduct;
    const parsed = WebshopProductSchema.safeParse(doc);
    assertEquals(parsed.success, false);
    if (!parsed.success) {
      assertEquals(parsed.error.issues.map((i) => i.path.join(".")), [path]);
    }
  });
}

Deno.test("WebshopProductSchema refuses a retired price.taxes (api-cloudrun#993)", () => {
  const parsed = WebshopProductSchema.safeParse({ ...validWebshopProduct, price: { ...validWebshopProduct.price, taxes: [] } });
  assertEquals(parsed.success, false);
});

Deno.test("WebshopProductSchema requires webshop.available (core#95 batch 9)", () => {
  const { available: _omit, ...webshop } = validWebshopProduct.webshop;
  const parsed = WebshopProductSchema.safeParse({ ...validWebshopProduct, webshop });
  assertEquals(parsed.success, false);
  if (!parsed.success) {
    assertEquals(parsed.error.issues.map((i) => i.path.join(".")), ["webshop.available"]);
  }
});

// ⭐ `components[]` and `component_of[]` are ONE node (`WebshopComponentSchema`)
// reached at two positions, so the requirement is asserted at both — a single
// declaration can still be unreached through one of its embeddings.
for (const arm of ["components", "component_of"] as const) {
  Deno.test(`WebshopProductSchema accepts ${arm}[].price with no taxes`, () => {
    const component = {
      uid: "testwpc000000000000a",
      path: [],
      name: "Battery",
      type: "rental",
      quantity: 1,
      price: { ...datedPrice(FIXED, 0), discountable: false },
    };
    assertEquals(WebshopProductSchema.safeParse({ ...validWebshopProduct, [arm]: [component] }).success, true);
  });
}

Deno.test("WebshopProductSchema images: every key is stated, and nothing else is public", () => {
  const image = {
    uid: "testphoto00000000000",
    sha256: "a".repeat(64),
    width: 1800,
    height: 1200,
    thumbhash: null,
    alt: "A radio in its charger",
    view: "main",
    display_source: "cutout",
  };
  const refusedAt = (row: Record<string, unknown>) =>
    WebshopProductSchema.safeParse({ ...validWebshopProduct, images: [row] }).error?.issues.map((i) => i.path.join(".")) ?? [];
  assertEquals(refusedAt(image), []);
  for (const key of Object.keys(image)) {
    const { [key]: _gone, ...rest } = Object.fromEntries(Object.entries(image));
    assertEquals(refusedAt(rest), [`images.0.${key}`]);
  }
  assertEquals(refusedAt({ ...image, alt: "" }), ["images.0.alt"], "a public photo has alt text");
  assertEquals(refusedAt({ ...image, credit: "Jane" }), ["images.0"], "a photographer's name is not projected");
});
