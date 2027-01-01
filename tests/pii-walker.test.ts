/**
 * PII walker + transforms unit tests.
 *
 * Covers:
 * - Each classification round-trips correctly (mask / hash / redact / none)
 * - Idempotency for mask / redact (hash is deterministic but not idempotent
 *   in the trivial sense — `hash(hash(x))` is the hash of a different value)
 * - Walker recursion: nested objects, arrays of objects, arrays of
 *   pii-tagged primitives
 * - Fail-closed: when no `hashFn` is supplied, `pii: "hash"` fields
 *   degrade to `[REDACTED]` rather than throwing or passing through raw
 * - Never throws on malformed input (circular refs, null, undefined)
 * - Walker leaves un-shaped passthrough data untouched (handled by the
 *   runtime denylist tier, not here)
 */

import { assert, assertEquals, assertNotEquals, assertStrictEquals } from "@std/assert";
import { z } from "zod";
import { applyPii, createLoggerStrategy, type PiiStrategy, readPiiTag } from "../src/schemas/pii/walker.ts";
import { mask, redact } from "../src/schemas/pii/transforms.ts";
import { nodeHash } from "../src/schemas/pii/hash-node.ts";
import { collectLeafPaths } from "../src/schemas/zod-walk.ts";

// ── Leaf transforms ─────────────────────────────────────────────────

Deno.test("mask: email keeps first char of local + full domain", () => {
  assertEquals(mask("alice@example.com"), "a****@example.com");
  assertEquals(mask("x@y.z"), "x*@y.z");
});

Deno.test("mask: long opaque string keeps first/last char", () => {
  assertEquals(mask("abcdefg"), "a*****g");
  assertEquals(mask("hello"), "h***o");
});

Deno.test("mask: short string is fully redacted (length < 4)", () => {
  assertEquals(mask("ab"), "[REDACTED]");
  assertEquals(mask("abc"), "[REDACTED]");
});

Deno.test("mask: idempotent on already-masked output (no further reveal)", () => {
  // The masked form of an email is a non-email shape (`a****@example.com`
  // still contains `@`), so re-masking would re-process. Verify that
  // re-masking a masked email doesn't accidentally LEAK more of the
  // original — the worst it should do is mask the masked form again.
  const masked = mask("alice@example.com");
  const twice = mask(masked);
  // The local part of `masked` is `a****` — first-char preservation
  // keeps `a`, masks the four asterisks. No leakage of original.
  assert(!twice.includes("alice"));
});

Deno.test("redact: returns the literal [REDACTED]", () => {
  assertEquals(redact(), "[REDACTED]");
});

Deno.test("nodeHash: deterministic for same (value, key)", () => {
  const h1 = nodeHash("alice@example.com", "test-key");
  const h2 = nodeHash("alice@example.com", "test-key");
  assertEquals(h1, h2);
  assertEquals(h1.length, 16);
});

Deno.test("nodeHash: differs across keys", () => {
  const h1 = nodeHash("alice@example.com", "key-A");
  const h2 = nodeHash("alice@example.com", "key-B");
  assertNotEquals(h1, h2);
});

// ── Strategy fail-closed ────────────────────────────────────────────

Deno.test("createLoggerStrategy: hash without key falls back to redact (fail-closed)", () => {
  const strategy = createLoggerStrategy(undefined);
  const result = strategy.apply("alice@example.com", "hash", "user.email");
  assertEquals(result, "[REDACTED]");
});

Deno.test("createLoggerStrategy: hash with key uses the hash function", () => {
  const strategy = createLoggerStrategy((v) => nodeHash(v, "test-key"));
  const result = strategy.apply("alice@example.com", "hash", "user.email");
  assertEquals(typeof result, "string");
  assert(typeof result === "string");
  assertEquals(result.length, 16);
  assertNotEquals(result, "[REDACTED]");
});

Deno.test("createLoggerStrategy: none passes through unchanged", () => {
  const strategy = createLoggerStrategy(undefined);
  assertEquals(strategy.apply("hello", "none", "x"), "hello");
});

Deno.test("createLoggerStrategy: non-string SCALARS under a tag fail closed", () => {
  const strategy = createLoggerStrategy(undefined);
  // These used to pass through raw, which is how a 6dp geocode reached the log.
  assertEquals(strategy.apply(42, "mask", "x"), "[REDACTED]");
  assertEquals(strategy.apply(true, "redact", "x"), "[REDACTED]");
  assertEquals(strategy.apply(41.8781, "mask", "coordinates.latitude"), "[REDACTED]");
  assertEquals(strategy.apply(10n, "hash", "x"), "[REDACTED]");
});

Deno.test("createLoggerStrategy: null and undefined still pass through", () => {
  const strategy = createLoggerStrategy(undefined);
  assertEquals(strategy.apply(null, "hash", "x"), null);
  assertEquals(strategy.apply(null, "mask", "x"), null);
  assertEquals(strategy.apply(undefined, "redact", "x"), undefined);
  // `none` short-circuits before any of it.
  assertEquals(strategy.apply(42, "none", "x"), 42);
});

Deno.test("createLoggerStrategy: containers pass through BY REFERENCE so the walker descends", () => {
  const strategy = createLoggerStrategy(undefined);
  const obj = { city: "Chicago" };
  const arr = [1, 2];
  // Reference identity is the contract `applyTagged` keys off: return the same
  // reference → keep descending; return anything else → replace wholesale. If
  // these were redacted, a masked `Address` would collapse to "[REDACTED]" and
  // its city/region/country_name `none` opt-outs would be destroyed.
  assertStrictEquals(strategy.apply(obj, "mask", "address"), obj);
  assertStrictEquals(strategy.apply(arr, "redact", "xs"), arr);
});

// ── Walker on representative shapes ─────────────────────────────────

Deno.test("walker: applies mask to a flat pii-tagged field", () => {
  const schema = z.object({
    email: z.string().meta({ pii: "mask" }),
    safe: z.string(),
  });
  const strategy = createLoggerStrategy(undefined);
  const out = applyPii(
    { email: "alice@example.com", safe: "keep-me" },
    schema,
    strategy,
  );
  assertEquals(out.email, "a****@example.com");
  assertEquals(out.safe, "keep-me");
});

Deno.test("walker: handles optional / nullable / default wrappers around pii", () => {
  const schema = z.object({
    a: z.string().meta({ pii: "mask" }).optional(),
    b: z.string().meta({ pii: "mask" }).nullable(),
    c: z.string().meta({ pii: "mask" }).default("x"),
  });
  const strategy = createLoggerStrategy(undefined);
  const out = applyPii(
    { a: "alice@example.com", b: "bob@example.com", c: "carol@example.com" },
    schema,
    strategy,
  );
  assertEquals(out.a, "a****@example.com");
  assertEquals(out.b, "b**@example.com");
  assertEquals(out.c, "c****@example.com");
});

Deno.test("walker: recurses into nested objects", () => {
  const schema = z.object({
    user: z.object({
      email: z.string().meta({ pii: "mask" }),
      id: z.string(),
    }),
  });
  const strategy = createLoggerStrategy(undefined);
  const out = applyPii(
    { user: { email: "alice@example.com", id: "u1000000000000000000" } },
    schema,
    strategy,
  );
  assertEquals(out.user.email, "a****@example.com");
  assertEquals(out.user.id, "u1000000000000000000");
});

Deno.test("walker: recurses into arrays of objects", () => {
  const schema = z.object({
    users: z.array(z.object({
      email: z.string().meta({ pii: "mask" }),
    })),
  });
  const strategy = createLoggerStrategy(undefined);
  const out = applyPii(
    { users: [{ email: "alice@example.com" }, { email: "bob@example.com" }] },
    schema,
    strategy,
  );
  assertEquals(out.users[0].email, "a****@example.com");
  assertEquals(out.users[1].email, "b**@example.com");
});

Deno.test("walker: applies redact to redact-tagged field", () => {
  const schema = z.object({
    password: z.string().meta({ pii: "redact" }),
  });
  const strategy = createLoggerStrategy(undefined);
  const out = applyPii({ password: "hunter2" }, schema, strategy);
  assertEquals(out.password, "[REDACTED]");
});

Deno.test("walker: pii=none is a pass-through", () => {
  const schema = z.object({
    user_id: z.string().meta({ pii: "none" }),
  });
  const strategy = createLoggerStrategy(undefined);
  const out = applyPii({ user_id: "u-123" }, schema, strategy);
  assertEquals(out.user_id, "u-123");
});

Deno.test("walker: applies hash via supplied hashFn", () => {
  const schema = z.object({
    user_id: z.string().meta({ pii: "hash" }),
  });
  const strategy = createLoggerStrategy((v) => nodeHash(v, "test-key"));
  const out = applyPii({ user_id: "alice" }, schema, strategy);
  assertNotEquals(out.user_id, "alice");
  assertNotEquals(out.user_id, "[REDACTED]");
  assertEquals(typeof out.user_id, "string");
  assert(typeof out.user_id === "string");
  assertEquals(out.user_id.length, 16);
});

Deno.test("walker: idempotent for mask / redact strategies", () => {
  const schema = z.object({
    email: z.string().meta({ pii: "mask" }),
    secret: z.string().meta({ pii: "redact" }),
  });
  const strategy = createLoggerStrategy(undefined);
  const once = applyPii({ email: "alice@example.com", secret: "hunter2" }, schema, strategy);
  const twice = applyPii(once, schema, strategy);
  // Mask of a masked email shouldn't leak the original — second pass
  // should produce a stable result (re-masking masked form is stable
  // shape-wise).
  assertEquals(twice.secret, "[REDACTED]");
  assert(!String(twice.email).includes("alice"));
});

Deno.test("walker: does not mutate the input record", () => {
  const schema = z.object({ email: z.string().meta({ pii: "mask" }) });
  const input = { email: "alice@example.com" };
  const strategy = createLoggerStrategy(undefined);
  const out = applyPii(input, schema, strategy);
  assertEquals(input.email, "alice@example.com");
  assertNotEquals(out.email, input.email);
});

Deno.test("walker: leaves passthrough fields untouched (no shape)", () => {
  const schema = z.object({
    msg: z.string(),
  }).passthrough();
  const strategy = createLoggerStrategy(undefined);
  const input: Record<string, unknown> = { msg: "x", unknown_field: "alice@example.com" };
  const out = scrub(input, schema, strategy);
  // Walker doesn't know about unknown_field — runtime denylist tier handles those.
  assertEquals(out.unknown_field, "alice@example.com");
});

Deno.test("walker: never throws on null / undefined leaves", () => {
  const schema = z.object({
    a: z.string().meta({ pii: "mask" }).nullable(),
    b: z.string().meta({ pii: "mask" }).optional(),
  });
  const strategy = createLoggerStrategy(undefined);
  const input: { a: null; b: undefined } = { a: null, b: undefined };
  const out = applyPii(input, schema, strategy);
  assertEquals(out.a, null);
  assertEquals(out.b, undefined);
});

Deno.test("walker: applies per-element transform on array of pii-tagged primitives", () => {
  const schema = z.object({
    emails: z.array(z.string().meta({ pii: "mask" })),
  });
  const strategy = createLoggerStrategy(undefined);
  const out = applyPii(
    { emails: ["alice@x.com", "bob@y.com"] },
    schema,
    strategy,
  );
  assertEquals(out.emails, ["a****@x.com", "b**@y.com"]);
});

// ── Order/Invoice free-text fixture-audit coverage ──────────────────
//
// These exercise the newly-tagged `instructions` / `description` / divider
// `name` fields on OrderSchema + InvoiceSchema so the fixture sanitizer
// (and the logger) won't leak them. Regressions here mean a future schema
// edit removed a `pii` tag without anyone noticing.

Deno.test("walker: masks destination instructions on OrderSchema", async () => {
  const { OrderSchema } = await import("../src/schemas/order.ts");
  const strategy = createLoggerStrategy(undefined);
  const doc = {
    uid: "o1000000000000000000",
    number: 1,
    status: "draft",
    counterparty: {
      uid: "org10000000000000000",
      // The customer name lives in the CHAIN now (api-cloudrun#780), and it
      // still carries `pii: "mask"` there — which is what this walker checks.
      path: [{ uid: "org10000000000000000", name: "Acme Inc", level: "organization" }],
      xero_id: null,
    },
    destinations: [
      {
        dates: {
          delivery_start: "2026-01-15T12:00:00.000-06:00",
          delivery_end: "2026-01-16T12:00:00.000-06:00",
          collection_start: "2026-01-16T12:00:00.000-06:00",
          collection_end: "2026-01-17T12:00:00.000-06:00",
          days_active: 2,
        },
        delivery: {
          uid: null,
          address: null,
          instructions: "key under mat, ask for John",
          contact: null,
        },
        collection: {
          uid: null,
          address: null,
          instructions: "ring bell at studio 4B",
          contact: null,
        },
        customer_collecting: false,
        customer_returning: false,
      },
    ],
    items: [],
  };
  const out = scrub(doc, OrderSchema, strategy);
  assertNotEquals(out.destinations[0].delivery.instructions, "key under mat, ask for John");
  assertNotEquals(out.destinations[0].collection.instructions, "ring bell at studio 4B");
  // Organization name is also mask-tagged.
  assertNotEquals(out.counterparty.path[0].name, "Acme Inc");
});

Deno.test("walker: masks the DESTINATION divider name, passes group names and every description", async () => {
  const { OrderSchema } = await import("../src/schemas/order.ts");
  const strategy = createLoggerStrategy(undefined);
  const doc = {
    uid: "o2000000000000000000",
    number: 2,
    status: "draft",
    counterparty: { uid: "org10000000000000000", name: "Acme", xero_id: null },
    destinations: [],
    items: [
      {
        uid: "00000000-0000-0000-0000-000000000001",
        type: "destination",
        name: "John Smith — primary studio",
        description: "deliver before 8am",
        path: [],
        uid_delivery: null,
        uid_collection: null,
      },
      {
        uid: "00000000-0000-0000-0000-000000000002",
        type: "group",
        name: "Smith family shoot",
        description: "no-flash gear only",
        path: [],
      },
      {
        uid: "li100000000000000000",
        type: "rental",
        name: "Custom item",
        description: "for John's birthday wedding video",
        quantity: 1,
        stock_method: "none",
        path: [],
      },
    ],
  };
  const out = scrub(doc, OrderSchema, strategy);
  // 🔴 **The DESTINATION divider name is masked as of 2026-09-05, and this
  // sample is why.** #40 passed both divider names through on the measurement
  // that 0 of 1,220 matched a contacts-doc name — an oracle that asks "is this a
  // PERSON". Measured over the 23 committed `templates` fixtures: 3 of the 9
  // distinct destination-divider names are customer data (one ORGANIZATION name,
  // two street addresses), already in git. An LLC is not a person, so the
  // original measurement was satisfied and the case was missed.
  //
  // ⭐ This sample was ALREADY in the fixture, deliberately, as "what a divider
  // name looks like when an operator DOES type a customer into it" — kept so the
  // consequence stayed visible rather than theoretical. It stopped being
  // theoretical, and the assertion is inverted rather than the sample removed.
  assertNotEquals(out.items[0].name, "John Smith — primary studio");

  // ⭐ **The GROUP divider still passes through, and that asymmetry is the
  // finding rather than an inconsistency.** The same measurement over group
  // names returns 19 distinct values and ZERO PII — catalog section headers
  // (`Delivery`, `Hair & Makeup`, `Grip & Electric`). An operator types a PLACE
  // into a destination divider and a CATEGORY into a group one, so a blanket
  // sweep of operator-typed labels would be wrong in the direction of destroying
  // the catalog text a fixture is drawn for.
  assertEquals(out.items[1].name, "Smith family shoot");

  // Every `description` likewise passes through verbatim: line-item text is
  // equipment/service/logistics wording, classified with `name` on a catalog
  // line rather than as customer data (#35).
  assertEquals(out.items[0].description, "deliver before 8am");
  assertEquals(out.items[1].description, "no-flash gear only");
  assertEquals(out.items[2].description, "for John's birthday wedding video");

  // The catalog product NAME is not PII and must survive verbatim — it is what
  // makes a fixture drawn from a real order worth drawing.
  assertEquals(out.items[2].name, "Custom item");
});

// ── Tag-shape coverage ──────────────────────────────────────────────
//
// `.meta()` registers on the instance it is called on, so the builder ORDER
// decides which node holds the tag. All four shapes below are legitimate and
// all appear in these schemas; all four must reach the strategy.
//
// The bug this guards: `Address` is `.strictObject({…}).nullable().meta({pii})`,
// so the tag sat on the ZodNullable. The walker unwrapped first and read only
// the final node, saw no tag, and passed every street/postcode/geocode straight
// through — while `pii.test.ts` (which walked the wrapper chain) stayed green.

/**
 * Run `applyPii` over a record and a schema that do not share a type parameter.
 * `applyPii<T>` ties `schema: ZodType<T>` to `record: T`; a fixture that is
 * deliberately looser than its schema cannot satisfy that, so the variance is
 * absorbed here once. The result is untyped on purpose: callers probe into it.
 */
// deno-lint-ignore no-explicit-any
function scrub(record: object, schema: z.ZodType, strategy: PiiStrategy): any {
  // cast: the ZodType<T> of applyPii is invariant in T, and these records are looser than their schemas
  return applyPii(record, schema as z.ZodType<object>, strategy);
}

/** Rewrites string leaves only — the logger's contract, made explicit. */
const stringOnly = {
  apply(value: unknown, classification: string) {
    if (typeof value !== "string") return value;
    return classification === "none" ? value : "XXX";
  },
};

Deno.test("tag shape: on a bare leaf — z.string().meta()", () => {
  const schema = z.strictObject({ a: z.string().meta({ pii: "mask" }) });
  assertEquals(applyPii({ a: "hi" }, schema, stringOnly), { a: "XXX" });
});

Deno.test("tag shape: BEFORE the wrapper — .meta().default()", () => {
  const schema = z.strictObject({ a: z.string().meta({ pii: "mask" }).default("") });
  assertEquals(applyPii({ a: "hi" }, schema, stringOnly), { a: "XXX" });
});

Deno.test("tag shape: AFTER the wrapper — .default().meta() (the ordering trap)", () => {
  const schema = z.strictObject({ a: z.string().default("").meta({ pii: "mask" }) });
  assertEquals(applyPii({ a: "hi" }, schema, stringOnly), { a: "XXX" });
});

Deno.test("tag shape: on an OBJECT — the tag must reach the leaves", () => {
  const schema = z.strictObject({
    addr: z.strictObject({ street: z.string(), postcode: z.string() }).meta({ pii: "mask" }),
  });
  assertEquals(
    applyPii({ addr: { street: "3100 W Fillmore St", postcode: "60612" } }, schema, stringOnly),
    { addr: { street: "XXX", postcode: "XXX" } },
  );
});

Deno.test("tag shape: on an object BEHIND a wrapper — .nullable().meta() (the Address shape)", () => {
  const schema = z.strictObject({
    addr: z.strictObject({ street: z.string() }).nullable().meta({ pii: "mask" }),
  });
  assertEquals(
    applyPii({ addr: { street: "3100 W Fillmore St" } }, schema, stringOnly),
    { addr: { street: "XXX" } },
  );
});

Deno.test("walker: a child's own tag overrides the inherited classification", () => {
  const schema = z.strictObject({
    addr: z.strictObject({
      street: z.string(),
      city: z.string().meta({ pii: "none" }),
    }).nullable().meta({ pii: "mask" }),
  });
  assertEquals(
    applyPii({ addr: { street: "3100 W Fillmore St", city: "Chicago" } }, schema, stringOnly),
    { addr: { street: "XXX", city: "Chicago" } },
  );
});

Deno.test("walker: a strategy may replace a whole container and stop the descent", () => {
  const schema = z.strictObject({
    addr: z.strictObject({
      street: z.string(),
      coords: z.strictObject({ latitude: z.number(), longitude: z.number() }).nullable(),
    }).nullable().meta({ pii: "mask" }),
  });
  // Mirrors the fixture sanitizer: null a {latitude,longitude} pair wholesale.
  // Nulling `latitude` on its own would fail `z.number()` on the way back in,
  // so a leaf-only transform cannot express this.
  const nullCoords = {
    apply(value: unknown, classification: string) {
      if (value !== null && typeof value === "object" && "latitude" in value) return null;
      if (typeof value !== "string") return value;
      return classification === "none" ? value : "XXX";
    },
  };
  assertEquals(
    applyPii(
      { addr: { street: "3100 W Fillmore St", coords: { latitude: 41.8708, longitude: -87.7036 } } },
      schema,
      nullCoords,
    ),
    { addr: { street: "XXX", coords: null } },
  );
});

// ── Reachability gate on the real OrderSchema ───────────────────────
//
// The tests above this section all set `address: null`, which is exactly why the
// suite was green while `applyPii` leaked every address into git. Populate it.

/** Records every (path, classification) the walker offers, passing values through. */
function probeStrategy(): { seen: string[]; strategy: { apply: (v: unknown, c: string, p: string) => unknown } } {
  const seen: string[] = [];
  return {
    seen,
    strategy: {
      apply(value: unknown, classification: string, fieldPath: string) {
        seen.push(`${fieldPath}:${classification}`);
        return value;
      },
    },
  };
}

const SAMPLE_ADDRESS = {
  city: "Chicago",
  country_name: "United States",
  full: "3100 W Fillmore St, Chicago, IL, 60612, United States",
  name: "Chicago Film Supplies",
  postcode: "60612",
  region: "IL",
  street: "3100 W Fillmore St",
  street2: "",
  mapbox_id: "dXJuOm1ieGFkcjo0Mg",
  address_coordinates: { latitude: 41.8708, longitude: -87.7036 },
  user_coordinates: { latitude: 41.8708, longitude: -87.7036 },
};

function orderWithAddresses(): Record<string, unknown> {
  return {
    uid: "o3000000000000000000",
    number: 3,
    status: "draft",
    counterparty: {
      uid: "org10000000000000000",
      name: "Lakeshore Pictures",
      xero_id: null,
      billing_address: { ...SAMPLE_ADDRESS },
    },
    destinations: [{
      delivery: { uid: null, address: { ...SAMPLE_ADDRESS }, instructions: null, contact: null },
      collection: { uid: null, address: { ...SAMPLE_ADDRESS }, instructions: null, contact: null },
    }],
    items: [],
  };
}

Deno.test("gate: every scalar under a masked Address is OFFERED to the strategy", async () => {
  const { OrderSchema } = await import("../src/schemas/order.ts");
  const { seen, strategy } = probeStrategy();
  scrub(orderWithAddresses(), OrderSchema, strategy);

  // The exact set that leaked. A tag the walker never offers is a tag that does
  // nothing — which is not something a presence check can see.
  const required = [
    "counterparty.billing_address.street:mask",
    "counterparty.billing_address.full:mask",
    "counterparty.billing_address.name:mask",
    "counterparty.billing_address.postcode:mask",
    "counterparty.billing_address.mapbox_id:mask",
    "counterparty.billing_address.address_coordinates.latitude:mask",
    "counterparty.billing_address.address_coordinates.longitude:mask",
    "counterparty.billing_address.user_coordinates.latitude:mask",
    "destinations.delivery.address.street:mask",
    "destinations.delivery.address.full:mask",
    "destinations.delivery.address.address_coordinates.latitude:mask",
    "destinations.collection.address.street:mask",
  ];
  for (const path of required) {
    assert(
      seen.includes(path),
      `walker never offered "${path}" to the strategy — its pii tag is a no-op`,
    );
  }
});

Deno.test("gate: a pii:none leaf is NOT transformed (the explicit opt-out is honoured)", async () => {
  const { OrderSchema } = await import("../src/schemas/order.ts");
  const { seen, strategy } = probeStrategy();
  scrub(orderWithAddresses(), OrderSchema, strategy);
  for (const path of ["counterparty.billing_address.city", "counterparty.billing_address.region"]) {
    assert(
      !seen.some((s) => s.startsWith(`${path}:`)),
      `"${path}" is tagged pii:"none" but the walker still handed it to the strategy`,
    );
  }
});

Deno.test("gate: no identifying address string survives a masking pass", async () => {
  const { OrderSchema } = await import("../src/schemas/order.ts");
  const out = scrub(orderWithAddresses(), OrderSchema, stringOnly);
  const billing = out.counterparty.billing_address;
  for (const leaf of ["street", "full", "name", "postcode", "mapbox_id"]) {
    assertEquals(billing[leaf], "XXX", `billing_address.${leaf} survived unmasked`);
  }
  assertEquals(out.destinations[0].delivery.address.street, "XXX");
  assertEquals(out.destinations[0].collection.address.full, "XXX");
  // Coarse geography is opted out on purpose — it identifies nobody, and it is
  // what keeps a sanitized address plausible.
  assertEquals(billing.city, "Chicago");
  assertEquals(billing.region, "IL");
  assertEquals(billing.country_name, "United States");
});

// ── Records ─────────────────────────────────────────────────────────
//
// `applyPii` had no `z.record` arm: `getShape` is `null` for one, so both callers
// fell through to `return value` and every tag underneath a dynamic-key map was
// decorative. `comment::reactions.<key>.<key>.name` was tagged `mask`, passed the
// whole PII suite, and was 100% unscrubbed at runtime.

Deno.test("record: a tagged field on the VALUE schema is scrubbed in every entry", () => {
  const schema = z.strictObject({
    members: z.record(z.string(), z.strictObject({
      uid: z.string(),
      name: z.string().meta({ pii: "mask" }),
    })),
  });
  assertEquals(
    applyPii(
      { members: { alice: { uid: "u1", name: "Alice Ng" }, bob: { uid: "u2", name: "Bob Roy" } } },
      schema,
      stringOnly,
    ),
    { members: { alice: { uid: "u1", name: "XXX" }, bob: { uid: "u2", name: "XXX" } } },
  );
});

Deno.test("record: the path segment is the literal <key>, never the map key", () => {
  // Load-bearing, not cosmetic. A map key is exactly as arbitrary as an array
  // index — and the array arm omits the index precisely so that the fixture
  // sanitizer, which seeds its deterministic fakes on (path, value), does not
  // reseed every fake and churn every golden the day someone reorders an array.
  // Echoing the map key here would reintroduce that for maps. It is also the
  // grammar `collectLeafPaths` emits, which is what lets `tests/pii.test.ts`
  // compare the lint's leaf set against the paths the walker offers.
  const schema = z.strictObject({
    members: z.record(z.string(), z.strictObject({ name: z.string().meta({ pii: "mask" }) })),
  });
  const { seen, strategy } = probeStrategy();
  applyPii({ members: { alice: { name: "Alice Ng" } } }, schema, strategy);

  assert(seen.includes("members.<key>.name:mask"), `offered: ${JSON.stringify(seen)}`);
  assert(!seen.some((s) => s.includes("alice")), "the walker echoed the map key into the path");
});

Deno.test("record: a tag on the VALUE schema itself scrubs every entry", () => {
  const schema = z.strictObject({
    aliases: z.record(z.string(), z.string().meta({ pii: "mask" })),
  });
  assertEquals(
    applyPii({ aliases: { home: "alice@x.com", work: "a.ng@corp.com" } }, schema, stringOnly),
    { aliases: { home: "XXX", work: "XXX" } },
  );
});

Deno.test("record: nested records compose — the `comment.reactions` shape", () => {
  // The exact schema that shipped a tagged, unscrubbed leaf:
  // `reactions: z.record(z.string(), z.record(z.string(), ActorRef))`, with
  // `ActorRef.name` tagged `mask`.
  const schema = z.strictObject({
    reactions: z.record(
      z.string(),
      z.record(z.string(), z.strictObject({ uid: z.string(), name: z.string().meta({ pii: "mask" }) })),
    ),
  });
  assertEquals(
    applyPii({ reactions: { "❤️": { u1: { uid: "u1", name: "Alice Ng" } } } }, schema, stringOnly),
    { reactions: { "❤️": { u1: { uid: "u1", name: "XXX" } } } },
  );
});

Deno.test("record: under a TAG, the classification pushes down into every entry", () => {
  const schema = z.strictObject({
    secrets: z.record(z.string(), z.strictObject({ label: z.string(), value: z.string() }))
      .meta({ pii: "redact" }),
  });
  const { seen, strategy } = probeStrategy();
  const out = applyPii({ secrets: { a: { label: "db", value: "hunter2" } } }, schema, strategy);

  // Each ENTRY gets first refusal as a container, at `path.<key>` — the seam the
  // fixture sanitizer uses to replace a whole object wholesale.
  assert(seen.includes("secrets.<key>:redact"), `offered: ${JSON.stringify(seen)}`);
  assert(seen.includes("secrets.<key>.label:redact"));
  assert(seen.includes("secrets.<key>.value:redact"));
  assertEquals(out.secrets.a.value, "hunter2"); // probe passes values through
});

Deno.test("record: a `none` field under a tagged record still opts out", () => {
  const schema = z.strictObject({
    people: z.record(z.string(), z.strictObject({
      name: z.string(),
      city: z.string().meta({ pii: "none" }),
    })).meta({ pii: "mask" }),
  });
  assertEquals(
    applyPii({ people: { a: { name: "Alice Ng", city: "Chicago" } } }, schema, stringOnly),
    { people: { a: { name: "XXX", city: "Chicago" } } },
  );
});

Deno.test("record: an array of records composes", () => {
  const schema = z.strictObject({
    pages: z.array(z.record(z.string(), z.strictObject({ name: z.string().meta({ pii: "mask" }) }))),
  });
  assertEquals(
    applyPii({ pages: [{ a: { name: "Alice" } }, { b: { name: "Bob" } }] }, schema, stringOnly),
    { pages: [{ a: { name: "XXX" } }, { b: { name: "XXX" } }] },
  );
});

Deno.test("record: idempotent, and does not mutate the input", () => {
  const schema = z.strictObject({
    members: z.record(z.string(), z.strictObject({ name: z.string().meta({ pii: "mask" }) })),
  });
  const input = { members: { alice: { name: "Alice Ng" } } };
  const once = applyPii(input, schema, stringOnly);
  const twice = applyPii(once, schema, stringOnly);
  assertEquals(input.members.alice.name, "Alice Ng", "input was mutated");
  assertEquals(once, twice);
});

// ── Bare unions ─────────────────────────────────────────────────────
//
// `resolveUnionMember` was only ever reached via `walkObject` — i.e. for a union
// sitting as an ARRAY ELEMENT (an order's `items[]`). A union in a plain field
// position hit `def.type === "object"`, failed, and returned the value untouched.
// No shipped schema has a tagged leaf under a bare union today; this is the arm
// that keeps the next one from being a silent leak.

Deno.test("union: a bare union field is narrowed by its discriminator and walked", () => {
  const schema = z.strictObject({
    action: z.union([
      z.strictObject({ kind: z.literal("email"), address: z.string().meta({ pii: "mask" }) }),
      z.strictObject({ kind: z.literal("call"), phone: z.string().meta({ pii: "mask" }) }),
    ]),
  });
  assertEquals(
    applyPii({ action: { kind: "email", address: "alice@x.com" } }, schema, stringOnly),
    { action: { kind: "email", address: "XXX" } },
  );
  assertEquals(
    applyPii({ action: { kind: "call", phone: "+13125550123" } }, schema, stringOnly),
    { action: { kind: "call", phone: "XXX" } },
  );
});

Deno.test("union: un-narrowable and UNTAGGED is left alone — the walker never guesses", () => {
  // No literal/enum discriminator, so no member can be identified. Guessing would
  // mean applying one member's tags to another member's data.
  const schema = z.strictObject({
    payload: z.union([
      z.strictObject({ a: z.string().meta({ pii: "mask" }) }),
      z.strictObject({ b: z.string() }),
    ]),
  });
  assertEquals(
    applyPii({ payload: { a: "alice@x.com" } }, schema, stringOnly),
    { payload: { a: "alice@x.com" } },
  );
});

Deno.test("union: un-narrowable but TAGGED fails closed to [REDACTED]", () => {
  // Inside a tagged subtree, "can't descend" must not mean "ship it raw".
  const schema = z.strictObject({
    payload: z.union([
      z.strictObject({ a: z.string() }),
      z.strictObject({ b: z.string() }),
    ]).meta({ pii: "mask" }),
  });
  assertEquals(
    scrub({ payload: { a: "alice@x.com" } }, schema, stringOnly),
    { payload: "[REDACTED]" },
  );
});

Deno.test("union: an all-scalar tagged union is scrubbed as a scalar", () => {
  const schema = z.strictObject({
    contact: z.union([z.string(), z.number()]).meta({ pii: "mask" }),
  });
  assertEquals(scrub({ contact: "alice@x.com" }, schema, stringOnly), { contact: "XXX" });
});

// ── Fail-closed on an undescendable tagged node ─────────────────────

Deno.test("fail-closed: a tagged z.custom is [REDACTED], not passed through raw", () => {
  // A Firestore `Timestamp` is a `z.custom` — object-shaped, no shape to descend.
  // The strategy declined first refusal (it handed the object back by reference,
  // which is its way of saying "descend"), and we cannot. Raw passthrough is the
  // one remaining way a tag can be decorative.
  const stamp = z.custom<{ seconds: number; nanoseconds: number }>(
    (v) => typeof v === "object" && v !== null && "seconds" in v,
  );
  const schema = z.strictObject({ born_at: stamp.meta({ pii: "redact" }) });
  assertEquals(
    scrub({ born_at: { seconds: 1, nanoseconds: 2 } }, schema, stringOnly),
    { born_at: "[REDACTED]" },
  );
});

Deno.test("fail-closed: a tagged z.date is [REDACTED]", () => {
  const schema = z.strictObject({ dob: z.date().meta({ pii: "mask" }) });
  assertEquals(scrub({ dob: new Date(0) }, schema, stringOnly), { dob: "[REDACTED]" });
});

Deno.test("fail-closed does NOT apply to untagged undescendable nodes", () => {
  // Scoped to `applyTagged` on purpose. Redacting every undescendable node the
  // walker meets would nuke `card.body` (a Tiptap `z.record(z.string(),
  // z.unknown())`), every `deleted_at` timestamp, `transaction.crms_sync`, …
  const stamp = z.custom<{ seconds: number }>(() => true);
  const schema = z.strictObject({ deleted_at: stamp.nullable() });
  assertEquals(
    applyPii({ deleted_at: { seconds: 7 } }, schema, stringOnly),
    { deleted_at: { seconds: 7 } },
  );
});

// ── `none` opts out ONE node, not a subtree ─────────────────────────

Deno.test("none: a `none` CONTAINER inside a tagged subtree does not prune its children", () => {
  // The old `applyTagged` did `if (childPii === "none") continue`, skipping the
  // entire subtree below the opted-out node. So a `mask`-tagged GRANDCHILD under a
  // `none` container was silently exempted — tagging a container `none` quietly
  // turned off everything beneath it.
  const schema = z.strictObject({
    profile: z.strictObject({
      street: z.string(),
      contact: z.strictObject({
        label: z.string().meta({ pii: "none" }),
        email: z.string().meta({ pii: "mask" }),
      }).meta({ pii: "none" }),
    }).meta({ pii: "mask" }),
  });
  assertEquals(
    applyPii(
      { profile: { street: "3100 W Fillmore St", contact: { label: "work", email: "alice@x.com" } } },
      schema,
      stringOnly,
    ),
    { profile: { street: "XXX", contact: { label: "work", email: "XXX" } } },
  );
});

Deno.test("none: a `none` SCALAR is never handed to the strategy at all", () => {
  // The opt-out has to stay a true opt-out: byte-identical to the old `continue`,
  // with the strategy never invoked. `Address.city` / `.region` / `.country_name`
  // depend on this — coarse geography is what keeps a sanitized address plausible.
  const schema = z.strictObject({
    addr: z.strictObject({
      street: z.string(),
      city: z.string().meta({ pii: "none" }),
    }).meta({ pii: "mask" }),
  });
  const { seen, strategy } = probeStrategy();
  applyPii({ addr: { street: "3100 W Fillmore St", city: "Chicago" } }, schema, strategy);
  assert(seen.includes("addr.street:mask"));
  assert(
    !seen.some((s) => s.startsWith("addr.city:")),
    `pii:"none" leaf was still offered to the strategy: ${JSON.stringify(seen)}`,
  );
});

// ── Arrays ──────────────────────────────────────────────────────────

Deno.test("array: an element's OWN tag beats the one inherited from the array", () => {
  // The old array arm in `applyTagged` never read the element's tag — it always
  // pushed the inherited one down. Same bug class as the `none`-prunes-a-subtree
  // one above, a few lines apart.
  const schema = z.strictObject({
    opted_out: z.array(z.string().meta({ pii: "none" })).meta({ pii: "mask" }),
    escalated: z.array(z.string().meta({ pii: "redact" })).meta({ pii: "mask" }),
  });
  const out = applyPii(
    { opted_out: ["Chicago", "Illinois"], escalated: ["hunter2"] },
    schema,
    createLoggerStrategy(undefined),
  );
  assertEquals(out.opted_out, ["Chicago", "Illinois"]);
  assertEquals(out.escalated, ["[REDACTED]"]);
});

Deno.test("array: paths carry NO index — the golden-churn tripwire", () => {
  // The fixture sanitizer seeds deterministic fakes on (path, value). Adding an
  // index would reseed every fake in an array the moment a line item moved, and
  // churn every golden in `templates/`. If this ever fails, a golden re-bless is
  // about to land on someone.
  const schema = z.strictObject({
    items: z.array(z.strictObject({ name: z.string().meta({ pii: "mask" }) })),
  });
  const { seen, strategy } = probeStrategy();
  applyPii({ items: [{ name: "Alice" }, { name: "Bob" }] }, schema, strategy);

  assert(seen.includes("items.name:mask"), `offered: ${JSON.stringify(seen)}`);
  assert(!seen.some((s) => s.includes("[")), `an array index leaked into a path: ${JSON.stringify(seen)}`);
});

Deno.test("containers: an empty {} or [] under a tag does not throw", () => {
  const schema = z.strictObject({
    people: z.record(z.string(), z.strictObject({ name: z.string() })).meta({ pii: "mask" }),
    tags: z.array(z.string()).meta({ pii: "mask" }),
    empty: z.strictObject({ name: z.string().optional() }).meta({ pii: "mask" }),
  });
  assertEquals(
    applyPii({ people: {}, tags: [], empty: {} }, schema, stringOnly),
    { people: {}, tags: [], empty: {} },
  );
});

// ── One reader ──────────────────────────────────────────────────────

/**
 * The guard (`tests/pii.test.ts`) reads tags via `collectLeafPaths`' merged
 * `leaf.meta.pii`. The runtime reads them via `readPiiTag`. If those two ever
 * disagree about WHERE a tag is allowed to live, the guard reports a field as
 * protected while `applyPii` logs it raw — which is exactly how `Address`'s
 * object-level tag stayed green in the test while doing nothing at runtime.
 *
 * They HAVE disagreed: `collectLeafPaths` looked through `.readonly()`,
 * `.nonoptional()` and `.transform()`; `readMetaThroughWrappers` did not. So
 * `z.string().meta({pii:"mask"}).transform(s => s.trim())` read `mask` in the
 * test and `undefined` at runtime. `WRAPPER_TYPES` was widened to match and a
 * pipe arm added to the meta reader.
 *
 * This is the regression test. It covers every wrapper form, with the tag placed
 * both BEFORE and AFTER each wrapper, and asserts three things agree:
 * the two readers, and that `applyPii` actually transforms the value.
 */
Deno.test("one reader: readPiiTag, collectLeafPaths and applyPii agree on every wrapper form", () => {
  const fields: Record<string, z.ZodType> = {
    bare: z.string().meta({ pii: "mask" }),

    // Tag BEFORE the wrapper (registers on the inner node).
    optional_inner: z.string().meta({ pii: "mask" }).optional(),
    nullable_inner: z.string().meta({ pii: "mask" }).nullable(),
    default_inner: z.string().meta({ pii: "mask" }).default("x"),
    catch_inner: z.string().meta({ pii: "mask" }).catch("x"),
    prefault_inner: z.string().meta({ pii: "mask" }).prefault("x"),
    readonly_inner: z.string().meta({ pii: "mask" }).readonly(),
    nonoptional_inner: z.string().meta({ pii: "mask" }).optional().nonoptional(),
    // A ZodPipe: the tag is on the input side of the transform.
    transform_inner: z.string().meta({ pii: "mask" }).transform((s) => s.trim()),

    // Tag AFTER the wrapper (registers on the wrapper node) — the `Address` shape.
    optional_outer: z.string().optional().meta({ pii: "mask" }),
    nullable_outer: z.string().nullable().meta({ pii: "mask" }),
    default_outer: z.string().default("x").meta({ pii: "mask" }),
    catch_outer: z.string().catch("x").meta({ pii: "mask" }),
    readonly_outer: z.string().readonly().meta({ pii: "mask" }),
  };

  const schema = z.object(fields);
  const { leaves, unhandled } = collectLeafPaths(schema, { inherit: ["pii"] });
  assertEquals(unhandled, [], "collectLeafPaths could not interpret the wrapper fixture");

  const record: Record<string, string> = {};
  for (const key of Object.keys(fields)) record[key] = "sensitive@example.com";

  const scrubbed: Record<string, unknown> = scrub(record, schema, stringOnly);

  const disagreements: string[] = [];
  for (const key of Object.keys(fields)) {
    const viaReadPiiTag = readPiiTag(fields[key]);
    const leaf = leaves.find((l) => l.path === key);
    const viaCollect = leaf?.meta.pii;

    if (viaReadPiiTag !== "mask") {
      disagreements.push(`${key}: readPiiTag → ${viaReadPiiTag} (expected "mask")`);
    }
    if (viaCollect !== "mask") {
      disagreements.push(`${key}: collectLeafPaths → ${viaCollect} (expected "mask")`);
    }
    // The reads agreeing is necessary but not sufficient — the DESCENT has to
    // reach the field too, which is a different code path (`unwrapZod`).
    if (scrubbed[key] !== "XXX") {
      disagreements.push(`${key}: applyPii left it as ${JSON.stringify(scrubbed[key])} — tag is decorative`);
    }
  }

  assertEquals(
    disagreements,
    [],
    `The two tag readers and the runtime must agree:\n  ${disagreements.join("\n  ")}`,
  );
});

// ── A copied field must not be classified independently of its source ────

/**
 * 🔴 **`PickSheetDestination.name` IS `DestinationDividerArm.name`** — assigned
 * verbatim at `core/src/utils/pick-sheet-fold.ts:333`, inside the branch
 * that has just matched `divider.type === "destination"`. One operator-typed
 * value, two schemas.
 *
 * ⭐ **The assertion is that the two AGREE, not that either holds a particular
 * tag**, because the failure this exists for is a divergence: `652b1ba` reversed
 * the arm from `none` to `mask` on a corpus measurement and left the copy
 * behind, so for four published versions the same value masked in an order and
 * passed through verbatim in a pick sheet. A value assertion alone would have
 * gone green on either half; only the comparison names the defect.
 *
 * ⚠️ Pinning `"mask"` as well is deliberate and is the second half — an
 * equality check is satisfied by both sides regressing together, which is
 * exactly what a future "these labels are just venues" ruling would do.
 */
Deno.test("walker: the pick sheet's copy of the destination divider name carries its source's tag", async () => {
  const { DestinationDividerArm } = await import("../src/schemas/_dividers.ts");
  const { PickSheetDestinationSchema } = await import("../src/schemas/pick-sheet.ts");

  const tagOf = (schema: z.ZodType, label: string): unknown => {
    const { leaves, unhandled } = collectLeafPaths(schema, { inherit: ["pii"] });
    assertEquals(unhandled, [], `collectLeafPaths could not interpret ${label}`);
    const leaf = leaves.find((l) => l.path === "name");
    assert(leaf !== undefined, `${label} has no \`name\` leaf — the copy moved, so this guard is stale`);
    return leaf.meta.pii;
  };

  const source = tagOf(DestinationDividerArm, "DestinationDividerArm");
  const copy = tagOf(PickSheetDestinationSchema, "PickSheetDestinationSchema");

  assertEquals(
    copy,
    source,
    "PickSheetDestination.name is DestinationDividerArm.name copied byte-for-byte " +
      "(core/src/utils/pick-sheet-fold.ts:333). One fact must not carry two " +
      "classifications — that is the cross-schema drift core `749aac6` refused for `subject`.",
  );
  assertEquals(source, "mask", "the destination divider name is masked as of core `652b1ba`");

  // The tag has to REACH the value: `applyPii` descends by a different path than
  // either tag reader, and a decorative tag is the failure `652b1ba`'s own guard
  // was written to catch one level up.
  const doc = {
    uid: "00000000-0000-0000-0000-000000000001",
    name: "2401 S Michigan Ave",
    destination: null,
    due_at: null,
    quantity: 0,
    breakdown: {},
    bookings: [],
    items: [],
  };
  const out = scrub(doc, PickSheetDestinationSchema, createLoggerStrategy(undefined));
  assertNotEquals(
    out.name,
    "2401 S Michigan Ave",
    "an address an operator typed as a destination label reached a pick sheet verbatim",
  );
});
