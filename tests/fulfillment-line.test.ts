import { assert, assertEquals, assertStrictEquals } from "@std/assert";

import {
  fulfillmentSourceOfComponent,
  projectFulfillmentLine,
  substitutionRootQuantityPerParent,
  substitutionRootZeroPriced,
} from "../src/utils/fulfillment-items.ts";
import { catalogComponentAt, retypedLine } from "../src/utils/order-lines.ts";
import type { COARevenueType, DocLineItemTypeType, PriceFormulaRef } from "../src/schemas/mod.ts";
import { FDW_REF, FIVE_DAY_WEEK, FIXED, FIXED_REF, tier } from "./helpers/formulas.ts";

type RetypeFixture = {
  type: DocLineItemTypeType;
  ledger_account: COARevenueType;
  price: RetypePriceFixture;
};
type RetypePriceFixture = {
  price_formula: PriceFormulaRef | null;
  rates: { rate_key: string; amount_cents: number }[];
  counts: unknown[];
  replacement_cents?: number | null;
  taxes: unknown[];
};

/**
 * The ONE fulfillment line projector, moved from api-cloudrun
 * `src/lib/fulfillmentLine.ts` (api-cloudrun#1287) so the manager's optimistic
 * substitution and the server build the same row. The key sets are FROZEN
 * LITERALS, not derived from the builder's own output — an expectation computed
 * by the code under test can only agree with it.
 */
const sortedKeys = (o: object) => Object.keys(o).sort();

Deno.test("projectFulfillmentLine: every optional key present — the full key set", () => {
  const line = projectFulfillmentLine(
    { uid: "p", type: "rental", name: "P", description: "d", stock_method: "bulk", zero_priced: false },
    2,
    ["dest", "p"],
    { order_number: 1043, uid_order: "ord", quantity_ordered: 2 },
  );
  assertEquals(sortedKeys(line), [
    "billing_lines",
    "description",
    "exchanged_for",
    "name",
    "order_number",
    "path",
    "quantity",
    "quantity_ordered",
    "quantity_per_parent",
    "stock_method",
    "substituted_for",
    "type",
    "uid",
    "uid_order",
    "zero_priced",
  ]);
});

/**
 * 🔴 The arm that pins the property the order-side merge depends on: a key whose
 * PRESENCE moved with its VALUE would make a catalog edit a permanent diff. So
 * every key is stated whatever the source says (ruling 204): `null` for a
 * scalar the source does not state, `[]` for a list.
 */
Deno.test("projectFulfillmentLine: a bare source states EVERY key, each at its empty value (ruling 204)", () => {
  const line = projectFulfillmentLine({ uid: "p", type: "rental", name: "P", stock_method: "bulk" }, 1, ["dest", "p"]);
  assertEquals(sortedKeys(line), [
    "billing_lines",
    "description",
    "exchanged_for",
    "name",
    "order_number",
    "path",
    "quantity",
    "quantity_ordered",
    "quantity_per_parent",
    "stock_method",
    "substituted_for",
    "type",
    "uid",
    "uid_order",
    "zero_priced",
  ]);
  for (const key of ["zero_priced", "quantity_ordered", "quantity_per_parent", "order_number", "uid_order"] as const) {
    assertStrictEquals(line[key], null, key);
  }
  assertEquals(line.substituted_for, []);
  assertEquals(line.exchanged_for, []);
  assertEquals(line.billing_lines, []);
  assertStrictEquals(line.description, "");
});

Deno.test("projectFulfillmentLine: an undefined order fact is stated as null, never stored as undefined", () => {
  const line = projectFulfillmentLine(
    { uid: "p", type: "rental", name: "P", stock_method: "bulk" },
    1,
    ["dest", "p"],
    { order_number: undefined, uid_order: undefined },
  );
  assertStrictEquals(line.order_number, null);
  assertStrictEquals(line.uid_order, null);
  assert(!Object.values(line).includes(undefined));
});

Deno.test("projectFulfillmentLine: an exchange's `exchanged_for` is carried as a COPY, and `[]` when the order states none", () => {
  // api-cloudrun#1114 — the order line states it; the projection must carry it
  // or the checkout rider marks nothing damaged.
  const exchanged_for = [{ path: ["parent", "x"], quantity: 1, reason: "damaged" as const }];
  const line = projectFulfillmentLine({ uid: "y", type: "rental", name: "Y", stock_method: "bulk" }, 1, ["exchange", "y"], { exchanged_for });
  assertEquals(line.exchanged_for, exchanged_for);
  exchanged_for[0].path.push("mutated");
  assertEquals(line.exchanged_for?.[0].path, ["parent", "x"], "the stored row must not alias the order's array");
  const bare = projectFulfillmentLine({ uid: "y", type: "rental", name: "Y", stock_method: "bulk" }, 1, ["exchange", "y"], {});
  assertEquals(bare.exchanged_for, []);
});

// api-cloudrun#1055 — the three answers a replacement root can need, each a
// different non-omission: a kit component's slot states a boolean (core#100
// refuses anything else), a top-level slot states `null`, and a flagged slot
// hands its `true` to the replacement.
Deno.test("substitutionRootZeroPriced: the replacement takes the slot's answer", () => {
  assertStrictEquals(substitutionRootZeroPriced({ zero_priced: true }), true);
  assertStrictEquals(substitutionRootZeroPriced({ zero_priced: false }), false);
  assertStrictEquals(substitutionRootZeroPriced({ zero_priced: null }), null);
  assertStrictEquals(substitutionRootZeroPriced({}), null);
});

Deno.test("fulfillmentSourceOfComponent: a catalog row that says nothing is billed — a boolean, never null", () => {
  const row = { uid: "c", name: "C", type: "rental", stock_method: "bulk" };
  assertStrictEquals(fulfillmentSourceOfComponent(row).zero_priced, false);
  assertStrictEquals(fulfillmentSourceOfComponent({ ...row, zero_priced: true }).zero_priced, true);
  assertEquals(fulfillmentSourceOfComponent({ ...row, description: "d" }), {
    uid: "c",
    type: "rental",
    name: "C",
    description: "d",
    stock_method: "bulk",
    zero_priced: false,
    quantity_per_parent: 1,
  });
});

Deno.test("fulfillmentSourceOfComponent: the catalog row's ratio is the stamp, 1 when it states none", () => {
  const row = { uid: "c", name: "C", type: "rental", stock_method: "bulk" };
  assertStrictEquals(fulfillmentSourceOfComponent({ ...row, quantity: 0.5 }).quantity_per_parent, 0.5);
  assertStrictEquals(fulfillmentSourceOfComponent(row).quantity_per_parent, 1);
});

// Y takes X's slot, so it takes X's ratio; a pre-stamp or top-level X gives none.
Deno.test("substitutionRootQuantityPerParent: the replacement takes X's stamp", () => {
  assertStrictEquals(substitutionRootQuantityPerParent({ quantity_per_parent: 0.5 }), 0.5);
  assertStrictEquals(substitutionRootQuantityPerParent({ quantity_per_parent: 0 }), 0);
  assertStrictEquals(substitutionRootQuantityPerParent({ quantity_per_parent: null }), null);
  assertStrictEquals(substitutionRootQuantityPerParent({}), null);
});

Deno.test("projectFulfillmentLine: quantity_per_parent is always stated — a pre-stamp source states null (ruling 204 Q1b)", () => {
  const base = { uid: "p", type: "rental" as const, name: "P", stock_method: "bulk" as const };
  assertStrictEquals(projectFulfillmentLine(base, 1, ["p"]).quantity_per_parent, null);
  assertStrictEquals(projectFulfillmentLine({ ...base, quantity_per_parent: null }, 1, ["p"]).quantity_per_parent, null);
  assertStrictEquals(projectFulfillmentLine({ ...base, quantity_per_parent: 0.5 }, 1, ["p"]).quantity_per_parent, 0.5);
});

// A kit listing one product under TWO parents — included free under X, charged
// directly — is the case a first-uid lookup gets wrong (api-cloudrun#1287 item 2).
const KIT = {
  uid: "K",
  components: [
    { uid: "X", path: ["K"], zero_priced: false },
    { uid: "C", path: ["K", "X"], zero_priced: true },
    { uid: "C", path: ["K"], zero_priced: false },
  ],
};

Deno.test("catalogComponentAt resolves BY PATH, never by first uid", () => {
  assertStrictEquals(catalogComponentAt(KIT, ["X"], "C")?.zero_priced, true);
  assertStrictEquals(catalogComponentAt(KIT, [], "C")?.zero_priced, false);
  assertStrictEquals(catalogComponentAt(KIT, ["Z"], "C"), undefined);
  assertStrictEquals(catalogComponentAt(KIT, ["X", "C"], "C"), undefined);
});

Deno.test("retypedLine: the formula follows the type, rates move by key, replacement only where the key exists", () => {
  const order: RetypePriceFixture = { price_formula: FIXED_REF, rates: [{ rate_key: "flat", amount_cents: 500 }], counts: [tier("flat", 1, 1)], replacement_cents: null, taxes: [{ x: 1 }] };
  // Fixed → Five-day week: the `week` key is new, so it takes the line's first amount; counts clear for the pricer.
  assertEquals(retypedLine({ type: "sale", ledger_account: 4200, price: order }, "rental", FIVE_DAY_WEEK).price, {
    price_formula: FDW_REF, rates: [{ rate_key: "week", amount_cents: 500 }], counts: [], replacement_cents: 0, taxes: [],
  });
  const rental: RetypePriceFixture = { price_formula: FDW_REF, rates: [{ rate_key: "week", amount_cents: 500 }], counts: [tier("week", 3, 5)], replacement_cents: 0, taxes: [] };
  assertEquals(retypedLine({ type: "rental", ledger_account: 4000, price: rental }, "sale", FIXED).price, {
    price_formula: FIXED_REF, rates: [{ rate_key: "flat", amount_cents: 500 }], counts: [], replacement_cents: null, taxes: [],
  });
  // An invoice line has no `replacement_cents`, and retyping must not add one.
  const invoice: RetypePriceFixture = { price_formula: FIXED_REF, rates: [{ rate_key: "flat", amount_cents: 500 }], counts: [], taxes: [] };
  assert(!("replacement_cents" in retypedLine({ type: "sale", ledger_account: 4200, price: invoice }, "rental", FIVE_DAY_WEEK).price));
});

Deno.test("retypedLine: the account follows the type, unless an operator picked another (core#178)", () => {
  const price: RetypePriceFixture = { price_formula: FDW_REF, rates: [{ rate_key: "week", amount_cents: 500 }], counts: [], taxes: [] };
  const line: RetypeFixture = { type: "rental", ledger_account: 4000, price };
  const service = retypedLine(line, "service", FIXED);
  assertEquals([service.type, service.ledger_account], ["service", 4100]);
  // Twice in a row: the second move starts from the first's default.
  assertEquals(retypedLine(service, "replacement", FIXED).ledger_account, 4210);
  // Picked by an operator: 4140 Pass Through, and the old 4800 of a line stored before core#178.
  assertEquals(retypedLine({ ...line, ledger_account: 4140 }, "service", FIXED).ledger_account, 4140);
  assertEquals(retypedLine({ ...line, ledger_account: 4800 }, "service", FIXED).ledger_account, 4800);
});
