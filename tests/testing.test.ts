/**
 * The `@cfs/core/schemas/testing` contract.
 *
 * The headline arm is the corpus gate — *"every collection schema has a
 * minimal fixture that parses"* — and it is the one that will catch a new
 * required field, a tightened leaf, or a new `superRefine`. Everything else
 * here exists because that arm alone cannot distinguish **"the corpus is
 * clean"** from **"the walker stopped reaching it"**, which is the same
 * pairing `tests/typesenseFieldCoverage.test.ts` uses: each property arm has a
 * companion that proves the arm can still fail.
 */
import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { z } from "zod";
import {
  BookingSchema,
  CreateContactInput,
  FirestoreTimestamp,
  getInitialValues,
  InventoryLedgerSchema,
  MovementSchema,
  movementMoneyFacts,
  ProductSchema,
  QuoteSchema,
  schemas,
  TemplateVersionSchema,
  UnitSchema,
} from "../src/schemas/mod.ts";
import {
  getFullTestDoc,
  getTestDoc,
  getTestDocPartial,
  type TestDocOptionsWithNow,
} from "../src/schemas/testing.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const NOW: TestDocOptionsWithNow = { now: mockTimestamp };
const BOOKING_ID = "AAAAAAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAA:9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48";

/**
 * The per-schema escape hatch, and the number that matters.
 *
 * A cross-field `superRefine` is not derivable from structure, so some schemas
 * cannot be satisfied by any structural walk. **Today that is exactly one of
 * 56** — every movement type demands either a booking-scoped custody
 * transition or a cost plus at least one line, so no single choice of `type`
 * works. Two more (`product`, `templates-versions`) were reachable only via the
 * enum-arm search below, and `recurrence` / `settlement` only because a
 * `.nullable()` field is left `null` in required-only mode.
 *
 * ⚠️ **This map growing is the signal.** An entry added here is a schema whose
 * minimal fixture now needs hand-written knowledge, which is precisely the cost
 * this helper exists to avoid paying 200 times over. The count is asserted, so
 * a new one cannot be added silently.
 */
const OVERRIDES: Record<string, Record<string, unknown>> = {
  // ⚠️ `sources` is derived from the lines by a cross-field refine: a credit names
  // its purchase, and the first enum member of `collection` is not `purchases`.
  "purchase-credit": {
    sources: [{ collection: "purchases", uid: "testpurch10000000000" }],
    query_by_sources: ["purchases:testpurch10000000000"],
  },
  // ⚠️ **Added when `name_key` became required** (api-cloudrun#1182).
  // `name_key === foldDepartmentTypeName(name)` is a CROSS-FIELD equality, the
  // class the walker cannot derive.
  "department-type": { name: "Locations", name_key: "locations" },
  // `names` is sorted and unique, and `names_key` is derived from it.
  "name-synonym": { names: ["tim", "timothy"], names_key: "tim timothy" },
  // `query_by_about` mirrors `about`, in order.
  "feed-entry": {
    about: [{ collection: "roles", uid: "customer" }],
    query_by_about: ["roles:customer"],
  },
  // ⚠️ **Added with `price-formulas`** (purchases-as-documents D1). Its ladder
  // is a web of cross-field rules — a `month` needs an anchor, only the last
  // segment takes the remainder, a `none` meter prices one flat segment — so the
  // walker's first enum member of each field cannot satisfy it. Fixed is the
  // smallest legal formula.
  "price-formula": {
    uid_superseded_by: null,
    meter: { source: "none", count: "calendar_day", gap_allowance: null },
    segments: [{ rate_key: "flat", unit: "none", anchor: null, consume: "remainder", rounding: "ceil", divisor: null }],
    minimum: null,
  },
  transaction: {
    // Since W2 C12 (ruling 222) the id carries a kind code whose type is the
    // movement's, and the stored money facts and ladder are the code's — both
    // cross-field, the class this entry already absorbs. `prep` is a `stage`,
    // the walker's first enum member.
    uid: `00000000-0000-4000-8000-000000000000|prep|${BOOKING_ID}`,
    ladder: "outbound",
    ...movementMoneyFacts("prep", "rental", []),
    uid_booking: BOOKING_ID,
    custody: { from: "quoted", to: "staged" },
    // The row the booking spans (ruling 65a: present exactly when uid_booking
    // is) — `BOOKING_ID`'s leg, then its product. A cross-field refine, the
    // class this entry already absorbs, so it is a key and not a new entry.
    path_source_item: ["9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48", "AAAAAAAAAAAAAAAAAAAA"],
  },
  // ⚠️ **Second entry, added when `path` became required** (api-cloudrun#709).
  // The organization tree's invariant 4 is `query_by_path === path.map(n => uid)`
  // — a CROSS-FIELD equality, which is exactly the class the walker's docstring
  // says it cannot derive: it can generate a valid `path` and a valid
  // `query_by_path` independently, and no structural rule makes the second echo
  // the first. Invariants 1 and 3 are the same shape (`path.at(-1).uid === uid`,
  // `derived_from === null ⟺ path.at(-1).derived === false`), so all three are
  // satisfied here by one hand-written node.
  //
  // ⭐ It counts as the walker keeping up, not falling behind: nothing about the
  // structure changed, a schema gained a cross-field refinement — the one thing
  // this list exists to absorb.
  organization: {
    path: [{ uid: "AAAAAAAAAAAAAAAAAAAA", name: "Fixture Org", derived: false }],
    query_by_path: ["AAAAAAAAAAAAAAAAAAAA"],
    derived_from: null,
    uid_department_type: null,
  },
  // ⚠️ **Third entry, added when the DESTINATION tree's `path` became required**
  // (2026-09-20) — the same class as `organization` above and for the same
  // reason, one level shallower. `query_by_path === path.map(n => n.uid)` and
  // `path.at(-1).uid === uid` are cross-field equalities. ⚠️ The fixture leaves
  // `address` at the walker's `null`, which is deliberate: invariants 3 and 5
  // (`street2` is the unit's name, `path[0].name` mirrors `address.name`) are
  // both guarded on an address being present, so overriding one here would buy
  // a second hand-written block and satisfy nothing extra. A property (depth 1)
  // states no `street2` either way.
  destination: {
    path: [{ uid: "AAAAAAAAAAAAAAAAAAAA", name: "Fixture Property" }],
    query_by_path: ["AAAAAAAAAAAAAAAAAAAA"],
  },
  // ⚠️ **Fourth entry, added when a settlement could name a credit note instead
  // of an invoice** (api-cloudrun#1207), and re-keyed when the targets became
  // role refs (one-document-model ruling 131). `billing` is nullable — null on a
  // refund — and the refine ties it to the TYPE, so the walker's `null` is a
  // payment with no billing document. Same class as the three above: a
  // cross-field rule, not a structural one. The walker's `credit: null` is what
  // a payment states, and its first enum member (`invoices`) makes it receivable.
  settlement: {
    billing: { collection: "invoices", uid: "AAAAAAAAAAAAAAAAAAAA" },
  },
  // ⚠️ **Fifth entry, added when the flat delivery id was refined to mirror its
  // ref** (core#103). The walker seeds `destinations.delivery: null` beside a
  // generated `uid_destination_delivery`, and no structural rule makes one echo
  // the other — the same cross-field class as the four above.
  // Since W2 C13 one booking schema holds both ladders (ruling 233): `source.uid`
  // names the document the id's first segment names, and the order-only fields
  // are stated exactly when outbound (`checkBookingLadder`) — the same
  // cross-field class. The inbound arm states the fewest, so it is the fixture.
  booking: {
    uid: "AAAAAAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAA:00000000-0000-4000-8000-000000000000",
    ladder: "inbound",
    source: { collection: "purchases", uid: "AAAAAAAAAAAAAAAAAAAA" },
    destinations: { delivery: { uid: "AAAAAAAAAAAAAAAAAAAA", address: null } },
    uid_destination_delivery: "AAAAAAAAAAAAAAAAAAAA",
  },
  // ⚠️ **Seventh entry, added when the purchase mirrors became required** (the
  // subrent plan's beta B). `query_by_products` and `query_by_item_types` are
  // cross-field equalities over the items; `query_by_orders` stays `[]`, which a
  // buy item derives. Since one-document-model Phase 3 the line sits under a
  // destination divider its pair answers — the walker's pair uid is the zero
  // UUID, so the divider takes it — and arrays are replaced wholesale, so the
  // divider and the whole minimal buy item are stated (with its `price`,
  // required since beta B). Still one entry.
  purchase: {
    query_by_products: ["AAAAAAAAAAAAAAAAAAAA"],
    query_by_item_types: ["sale"],
    items: [{
      uid: "00000000-0000-4000-8000-000000000000",
      type: "destination",
      name: "A",
      path: ["00000000-0000-4000-8000-000000000000"],
      description: "",
    }, {
      type: "sale",
      uid: "AAAAAAAAAAAAAAAAAAAA",
      path: ["00000000-0000-4000-8000-000000000000", "AAAAAAAAAAAAAAAAAAAA"],
      name: "A",
      description: "",
      zero_priced: null,
      uid_tax_class: "AAAAAAAAAAAAAAAAAAAA",
      quantity: 1,
      amount_cents: 0,
      // The stated-total money at amount 0 (one-document-model Phase 2).
      price: {
        price_formula: { uid: "AAAAAAAAAAAAAAAAAAAA", name: "A", basis: "flat" },
        rates: [],
        discount: null,
        taxes: [],
        // The flat meter's one tier (ruling 108), a cross-field refine.
        counts: [{ rate_key: "flat", num: 1, den: 1 }],
        stated_cents: 0,
        replacement_cents: null,
        subtotal_cents: 0,
        subtotal_discounted_cents: 0,
        total_cents: 0,
      },
      ledger_account: 1999,
      uid_tracking_category: null,
      landed_costs: [],
      // Every key stated (ruling 204): arrays replace wholesale, so the line is whole.
      quantity_per_parent: null,
      uid_tax_class_override: null,
    }],
  },
  // ⚠️ **Eighth entry, added when a bill's lines became items** (api-cloudrun#1407).
  // Since one-document-model Phase 3 a line sits under its purchase divider, and
  // `query_by_purchases` must name that divider — the same cross-field class. A credit needs none: its `items` may
  // be empty, which is what the walker builds.
  "purchase-bill": {
    query_by_purchases: ["AAAAAAAAAAAAAAAAAAAA"],
    number_purchases: [1],
    items: [{
      uid: "AAAAAAAAAAAAAAAAAAAA",
      type: "purchase",
      name: "PO-1",
      path: ["AAAAAAAAAAAAAAAAAAAA"],
      description: "",
    }, {
      // Directly under the purchase divider: a bill's `destinations` has no
      // minimum, so the walker builds none, and a line needs no pair to sit here.
      type: "sale",
      uid: "AAAAAAAAAAAAAAAAAAAB",
      path: ["AAAAAAAAAAAAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAB"],
      name: "A",
      description: "",
      zero_priced: null,
      uid_tax_class: "AAAAAAAAAAAAAAAAAAAA",
      // A catalog line's uid IS its product's (W4K), so the product is the row uid.
      quantity: 1,
      amount_cents: 0,
      price: {
        price_formula: { uid: "AAAAAAAAAAAAAAAAAAAA", name: "A", basis: "flat" },
        rates: [],
        discount: null,
        taxes: [],
        counts: [{ rate_key: "flat", num: 1, den: 1 }],
        stated_cents: 0,
        subtotal_cents: 0,
        subtotal_discounted_cents: 0,
        total_cents: 0,
      },
      ledger_account: 1999,
      uid_tracking_category: null,
      // Every key stated (ruling 204): arrays replace wholesale, so the line is whole.
      quantity_per_parent: null,
      uid_tax_class_override: null,
      xero_line_id: null,
      path_source_item: null,
      units_from: null,
      substituted_for: [],
      exchanged_for: [],
    }],
  },
};

/** Distinct schemas from the registry, keyed by their first (singular) name. */
function distinctSchemas(): Map<string, z.ZodType> {
  const byRef = new Map<z.ZodType, string>();
  for (const [name, schema] of Object.entries(schemas)) {
    if (!byRef.has(schema as z.ZodType)) byRef.set(schema as z.ZodType, name);
  }
  return new Map([...byRef].map(([schema, name]) => [name, schema]));
}

function shapeOf(schema: z.ZodType): Record<string, z.ZodType> | undefined {
  return (schema as unknown as { _zod: { def: { shape?: Record<string, z.ZodType> } } })._zod.def.shape;
}

/**
 * Is this declaration allowed to be **absent from the input**?
 *
 * ⚠️ Not the same question as "is it absent from the output". A `.default(x)`
 * field is required in `z.output` and present in the built document, yet the
 * schema still accepts a document without it — the default re-materializes. So
 * the omission property below can only be asserted over declarations that are
 * genuinely required on input, and a blanket *"omit any key and it fails"*
 * would be asserting something the schemas do not say.
 */
function isInputOptional(node: z.ZodType): boolean {
  // deno-lint-ignore no-explicit-any
  let n: any = node;
  while (n) {
    const t = n._zod.def.type;
    if (t === "optional" || t === "default" || t === "prefault" || t === "catch") return true;
    if (t === "unknown" || t === "any") return true;
    n = n._zod.def.innerType;
  }
  return false;
}

Deno.test("corpus gate — every registry schema has a minimal fixture that parses", () => {
  const all = distinctSchemas();
  assertEquals(all.size, 71, "registry size moved; re-measure the override list");

  const failures: string[] = [];
  for (const [name, schema] of all) {
    try {
      const doc = getTestDoc(schema, OVERRIDES[name], NOW);
      assert(schema.safeParse(doc).success, `${name}: returned a document it cannot re-parse`);
    } catch (e) {
      failures.push(`${name}: ${(e as Error).message.split("\n").slice(1, 4).join(" ").trim()}`);
    }
  }
  assertEquals(failures, [], failures.join("\n"));

  // The escape hatch is the measurement. Structural coverage is 61/63 without
  // it; if this grows for a reason OTHER than a new cross-field refinement, the
  // walker has stopped keeping up with the schemas.
  // 6 since core#103's booking delivery mirror, 7 since the purchase mirrors
  // became required, 8 since a bill item's `path` is `[uid]` (api-cloudrun#1407)
  // — each a new cross-field refinement — 9 with `price-formulas`' ladder, and 10
  // with a supplier credit's `sources` (one-document-model Phase 4), 11 with the
  // inbound booking's `source` (7a, C5), and back to 10 at W2 C13, when the two
  // booking schemas became one and their two entries one. 11 with `name-synonym`,
  // whose `names_key` is derived from its sorted `names`. 12 with `feed-entry`,
  // whose `query_by_about` mirrors `about`.
  assertEquals(Object.keys(OVERRIDES).length, 12, "a schema now needs hand-written fixture knowledge");
});

Deno.test("corpus gate companion — an unsatisfiable invariant still throws, naming its path", () => {
  const Unsatisfiable = z.strictObject({
    a: z.string(),
    b: z.string(),
  }).superRefine((v, ctx) => {
    if (v.a === v.b) ctx.addIssue({ code: "custom", path: ["b"], message: "a and b must differ" });
  });

  const err = assertThrows(() => getTestDoc(Unsatisfiable), Error);
  assertStringIncludes(err.message, "b: a and b must differ");
  assertStringIncludes(err.message, "does not parse");
});

Deno.test("required-only — omitting an input-required key is rejected on every schema", () => {
  let required = 0;
  let optional = 0;
  const holes: string[] = [];

  for (const [name, schema] of distinctSchemas()) {
    const shape = shapeOf(schema);
    if (!shape) continue;
    const doc = getTestDoc(schema, OVERRIDES[name], NOW) as Record<string, unknown>;

    for (const [key, node] of Object.entries(shape)) {
      if (!(key in doc)) continue;
      const { [key]: _dropped, ...rest } = doc;
      const accepted = schema.safeParse(rest).success;
      if (isInputOptional(node)) {
        optional++;
        continue;
      }
      required++;
      if (accepted) holes.push(`${name}.${key}`);
    }
  }

  assertEquals(holes, [], `these required keys can be omitted and still parse:\n${holes.join("\n")}`);
  // Non-vacuity, both ways: the classifier must be finding real members of
  // both classes, or "no holes" would mean nothing.
  assert(required > 400, `only ${required} required keys checked`);
  // ⚠️ This floor tracks core#95's own backlog, not a fixed population. `getTestDoc`
  // populates required-and-defaulted keys only (never bare `.optional()` ones — those
  // never reach `key in doc` above), so `optional` here is almost entirely counting
  // stored-schema `.default()` fields — exactly what this campaign retires batch by
  // batch. It legitimately shrinks; lowered from 50 to 20 (measured 49 as of batch 14
  // cluster 4) with headroom for the rest of the backlog. Re-lower with the same
  // reasoning if a future batch trips it — never restore the default to keep it green.
  assert(optional > 20, `only ${optional} input-optional keys found — the classifier is over-strict`);
});

Deno.test("required-only — an .optional() key is omitted, and getFullTestDoc emits it", () => {
  const S = z.strictObject({
    kept: z.string(),
    dropped: z.string().optional(),
    nullish: z.string().nullable(),
  });

  const minimal = getTestDoc(S) as Record<string, unknown>;
  assertEquals("dropped" in minimal, false);
  assertEquals(minimal.nullish, null);

  const full = getFullTestDoc(S) as Record<string, unknown>;
  assertEquals("dropped" in full, true);
  assertEquals(typeof full.dropped, "string");
  // `full` also populates a nullable rather than leaving it null — that is the
  // whole reason a caller reaches for it.
  assertEquals(typeof full.nullish, "string");
});

Deno.test("every leaf is verified against its own schema, not guessed from its type", () => {
  // `""` is a legal form seed and an illegal document value. This is the split
  // that put a repair on top of `getInitialValues` at every fixture site.
  const seeded = getInitialValues(CreateContactInput) as Record<string, unknown>;
  assertEquals(seeded.first_name, "");
  assertEquals(CreateContactInput.safeParse(seeded).success, false);

  // No cast: the return is `z.output<S>`, which is the point of difference 1.
  const fixture = getTestDoc(CreateContactInput);
  assertEquals(CreateContactInput.safeParse(fixture).success, true);
  assert(fixture.first_name.length > 0);

  // The sweep reaches constrained leaves of every family, not just `.min(1)`.
  assertEquals(getTestDoc(z.strictObject({ v: z.email() })).v, "test@example.com");
  assertEquals(getTestDoc(z.strictObject({ v: z.uuid() })).v.length, 36);
  // The sweep runs FIRST, so a `.min(3)` leaf takes the first *candidate* long
  // enough rather than a synthesized "aaa" — introspection is the fallback, not
  // the entry point, and inverting that is what silently halved the pass rate.
  assertEquals(getTestDoc(z.strictObject({ v: z.string().min(3) })).v, "AAAAAAAAAAAAAAAAAAAA");
  // No candidate is exactly six characters, so this one does reach the pad.
  assertEquals(getTestDoc(z.strictObject({ v: z.string().length(6) })).v, "aaaaaa");
  assertEquals(getTestDoc(z.strictObject({ v: z.int().min(5) })).v, 5);
  assertEquals(getTestDoc(z.strictObject({ v: z.number().gt(2) })).v, 3);
});

Deno.test("arrays honour .min(n) — the reason a bare seed cannot be a fixture", () => {
  const S = z.strictObject({
    none: z.array(z.string()),
    one: z.array(z.string().min(1)).min(1),
    three: z.array(z.int()).min(3),
  });
  const doc = getTestDoc(S);
  assertEquals(doc.none, []);
  assertEquals(doc.one, ["x"]);
  assertEquals(doc.three, [0, 0, 0]);
  assertEquals(S.safeParse(doc).success, true);
});

Deno.test("composite ids are built structurally, from the template literal's own parts", () => {
  // No candidate list can spell these; they come out of `z.templateLiteral`.
  const booking = getTestDoc(BookingSchema, OVERRIDES.booking, NOW);
  assertEquals(booking.uid.split(":").length, 3);

  const quote = getTestDoc(QuoteSchema, undefined, NOW);
  assert(/^[A-Za-z0-9]{20}:(v\d+|draft)$/.test(quote.uid), `quote uid was ${quote.uid}`);

  const movement = getTestDoc(MovementSchema, OVERRIDES.transaction, NOW);
  assertEquals(movement.uid.split("|").length, 3);
});

Deno.test("timestamps — the walker never fabricates one, and says so when it needs one", () => {
  const S = z.strictObject({ created_at: FirestoreTimestamp });

  const err = assertThrows(() => getTestDoc(S as z.ZodType), Error);
  assertStringIncludes(err.message, "options.now");
  assertStringIncludes(err.message, "does not fabricate");

  const filled = getTestDoc(S as z.ZodType, undefined, NOW) as Record<string, unknown>;
  assertEquals(filled.created_at, mockTimestamp);
});

Deno.test("timestamps — a caller's Timestamp is never merged into, only replaced", () => {
  // A real `Timestamp` is a class instance. Merging key-wise would strip its
  // prototype and leave a plain map, which parses and is wrong — the exact
  // hazard `options.now` exists to avoid.
  class FakeTimestamp {
    constructor(readonly seconds: number, readonly nanoseconds: number) {}
    toMillis() {
      return this.seconds * 1000;
    }
    toDate() {
      return new Date(this.toMillis());
    }
  }
  const instance = new FakeTimestamp(42, 0);
  const S = z.strictObject({ created_at: FirestoreTimestamp });

  const doc = getTestDoc(S as z.ZodType, { created_at: instance }, NOW) as Record<string, unknown>;
  assert(doc.created_at instanceof FakeTimestamp, "the class instance was flattened into a plain map");
});

Deno.test("overrides — objects merge key-wise, arrays and scalars replace, undefined deletes", () => {
  const S = z.strictObject({
    nested: z.strictObject({ a: z.string(), b: z.string() }),
    list: z.array(z.int()).min(2),
    scalar: z.string(),
    gone: z.string(),
  });

  const doc = getTestDoc(S, { nested: { b: "kept" }, list: [9, 8], scalar: "set" });
  assertEquals(doc.nested, { a: "", b: "kept" }, "a sibling key was lost — the merge is not deep");
  assertEquals(doc.list, [9, 8], "arrays must replace wholesale, not merge element-wise");
  assertEquals(doc.scalar, "set");

  // Deleting a required key is how a caller asks for the negative fixture, and
  // the parse is what makes it honest.
  assertThrows(() => getTestDoc(S, { gone: undefined }), Error, "gone");
});

Deno.test("enum-arm search — re-chooses exactly the listed arms across the corpus, by name", () => {
  // `product` parses only as a SALE: a rental obliges `price.replacement_cents`
  // through a superRefine. Documented, because it is surprising.
  const product = getTestDoc(ProductSchema, undefined, NOW);
  assertEquals(product.type, "sale");

  const version = getTestDoc(TemplateVersionSchema, undefined, NOW);
  assertEquals(version.status, "archived");

  // `booking` parses only as a non-rental: a rental obliges a collection ref
  // through a superRefine, and the walker seeds `destinations.collection: null`.
  // Since W2 C13 `BOOKING_TYPES` lists `sale` FIRST, so the search no longer
  // re-chooses it: the first arm is already the one that parses.
  const booking = getTestDoc(BookingSchema, OVERRIDES.booking, NOW);
  assertEquals(booking.type, "sale");

  // And the corpus-wide count, so a third one cannot appear unnoticed.
  const rechosen: string[] = [];
  for (const [name, schema] of distinctSchemas()) {
    const shape = shapeOf(schema);
    if (!shape) continue;
    let doc: Record<string, unknown>;
    try {
      doc = getTestDoc(schema, OVERRIDES[name], NOW) as Record<string, unknown>;
    } catch {
      continue;
    }
    for (const [key, node] of Object.entries(shape)) {
      // A key the override states was chosen by hand, not by the search.
      if (OVERRIDES[name] !== undefined && key in OVERRIDES[name]) continue;
      // deno-lint-ignore no-explicit-any
      let n: any = node;
      while (n._zod.def.innerType && n._zod.def.type !== "enum") n = n._zod.def.innerType;
      if (n._zod.def.type !== "enum") continue;
      const first = Object.values(n._zod.def.entries ?? {})[0];
      if (doc[key] !== undefined && doc[key] !== first) rechosen.push(`${name}.${key}`);
    }
  }
  // `inventory-ledger` parses only as `stock_method: "none"`: the cheapest valid
  // `quantity_held` is `null` (required-only seeds a nullable as null), and a
  // superRefine makes a null count and the `none` method one fact. So a bare
  // `getTestDoc(InventoryLedgerSchema)` is an UNCOUNTED ledger — a caller that
  // wants a counted one must override `stock_method` and both quantities.
  const ledger = getTestDoc(InventoryLedgerSchema, undefined, NOW);
  assertEquals([ledger.stock_method, ledger.quantity_held], ["none", null]);

  // `unit` parses only as a non-`active` number: an active one has exactly one
  // open history entry (`checkUnit` rule 3), and the required-only seed's
  // `serial_history` is `[]`. So a bare `getTestDoc(UnitSchema)` is VACANT — a
  // caller that wants an active unit supplies its open entry.
  const unit = getTestDoc(UnitSchema, undefined, NOW);
  assertEquals([unit.status, unit.serial_history], ["vacant", []]);

  assertEquals(rechosen.sort(), [
    // Both credits refuse `draft`, the shared vocabulary's first member: one
    // credit-role check since the W2 cutover (billing ruling 273).
    "credit-note.status",
    "inventory-ledger.stock_method",
    "product.type",
    // `purchase-bill.status` left this list when a pushed bill became draftable
    // (one-document-model rulings 41, 160): `draft`, the first member, now parses.
    "purchase-credit.status",
    "templates-versions.status",
    "unit.status",
  ]);
});

Deno.test("enum-arm search companion — the first arm really does fail without it", () => {
  // Otherwise the arm above is indistinguishable from "the first member always
  // happened to be right".
  const product = getTestDoc(ProductSchema, undefined, NOW);
  const forced = ProductSchema.safeParse({ ...product, type: "rental" });
  assertEquals(forced.success, false, "a rental now parses without a replacement price");

  const version = getTestDoc(TemplateVersionSchema, undefined, NOW);
  assertEquals(TemplateVersionSchema.safeParse({ ...version, status: "draft" }).success, false);
});

Deno.test("getTestDocPartial — returns exactly its fields, and checks each one", () => {
  const kept = getTestDocPartial(ProductSchema, { uid: "AAAAAAAAAAAAAAAAAAAA", name: "Rig" });
  assertEquals(Object.keys(kept).sort(), ["name", "uid"]);
  assertEquals(kept.name, "Rig");

  // A value the schema rejects is caught even though the document is partial.
  assertThrows(
    () => getTestDocPartial(ProductSchema, { uid: "not-a-firestore-id" }),
    Error,
    "uid",
  );
  // And a key the schema does not declare.
  assertThrows(
    () => getTestDocPartial(ProductSchema, { nmae: "typo" } as never),
    Error,
    "no such field",
  );
});

Deno.test("input schemas need no timestamp, and come back complete", () => {
  // The conditional options argument collapses to its optional arm for a schema
  // with no `created_at` — this call not needing a third argument IS the test.
  const input = getTestDoc(CreateContactInput);
  assertEquals(CreateContactInput.safeParse(input).success, true);
});
