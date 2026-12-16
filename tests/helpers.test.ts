/**
 * The shared fixture builders in `tests/helpers/` each produce a document their own
 * schema accepts, with the money written out by hand (core#169 phase B). A builder
 * that drifted from its schema would otherwise be found only by the first test that
 * happened to use it.
 */
import { assertEquals } from "@std/assert";
import {
  FulfillmentDestinationItem,
  FulfillmentGroupItem,
  OrderDocDestinationItem,
  OrderDocGroupItem,
  OrderDocLineItem,
} from "../src/schemas/mod.ts";
import {
  fdwOrderLine,
  fulfillmentDestination,
  fulfillmentGroup,
  orderDestination,
  orderGroup,
} from "./helpers/lines.ts";
import { receivablePair, TIME_PRICE } from "./helpers/payable.ts";
import { STAMPS, tsAt } from "./helpers/timestamp.ts";

const D = "0b6c3a51-6c1a-4f0e-9a51-6f1f2b9d0a01";
const G = "0b6c3a51-6c1a-4f0e-9a51-6f1f2b9d0a02";
const LIGHT = "testprod000000000001";

Deno.test("fdwOrderLine states integer-multiply money and parses against its schema", () => {
  const line = fdwOrderLine(LIGHT, [D, G, LIGHT], 3, 1250);
  // Written by hand: 3 × $12.50 a week over one week.
  assertEquals(
    [
      line.price.subtotal_cents,
      line.price.subtotal_discounted_cents,
      line.price.total_cents,
    ],
    [3750, 3750, 3750],
  );
  assertEquals(line.price.rates, [{ rate_key: "week", amount_cents: 1250 }]);
  assertEquals(line.path, [D, G, LIGHT]);
  const parsed = OrderDocLineItem.safeParse(line);
  assertEquals(
    parsed.success,
    true,
    parsed.success ? "" : JSON.stringify(parsed.error.issues),
  );
});

Deno.test("fdwOrderLine: an override of price merges over the money, and the rest is overridable", () => {
  const line = fdwOrderLine("light", ["light"], 2, 1000, {
    name: "Light kit",
    price: { total_cents: 1 },
  });
  assertEquals([line.name, line.price.subtotal_cents, line.price.total_cents], [
    "Light kit",
    2000,
    1,
  ]);
});

Deno.test("divider builders default their path and parse against their schemas", () => {
  const cases: Array<
    {
      row: { type: string; path: string[] };
      path: string[];
      schema: {
        safeParse: (
          x: unknown,
        ) => { success: boolean; error?: { issues: unknown[] } };
      };
    }
  > = [
    { row: orderDestination(D), path: [D], schema: OrderDocDestinationItem },
    { row: orderGroup(G, D), path: [D, G], schema: OrderDocGroupItem },
    {
      row: fulfillmentDestination(D),
      path: [D],
      schema: FulfillmentDestinationItem,
    },
    { row: fulfillmentGroup(G, D), path: [D, G], schema: FulfillmentGroupItem },
  ];
  for (const { row, path, schema } of cases) {
    assertEquals(row.path, path);
    const parsed = schema.safeParse(row);
    assertEquals(
      parsed.success,
      true,
      `${row.type}: ${JSON.stringify(parsed.error?.issues)}`,
    );
  }
  assertEquals(orderGroup(G, D, { path: ["x"] }).path, ["x"]);
});

Deno.test("receivablePair carries a hire window and the store at both ends", () => {
  const pair = receivablePair("pair-1", {
    start: "2026-09-01T09:00:00.000-05:00",
    end: "2026-09-05T17:00:00.000-05:00",
  });
  assertEquals(pair.uid, "pair-1");
  assertEquals(pair.dates.delivery_start, "2026-09-01T09:00:00.000-05:00");
  assertEquals(pair.collection, pair.delivery);
  assertEquals(receivablePair("pair-2").collection, null);
  assertEquals(receivablePair("pair-3", null, { exchange: "x" }).exchange, "x");
});

Deno.test("TIME_PRICE states the month and week rates; STAMPS and tsAt({seconds}) agree", () => {
  assertEquals(TIME_PRICE.rates, [{ rate_key: "month", amount_cents: 15750 }, {
    rate_key: "week",
    amount_cents: 4500,
  }]);
  assertEquals(
    tsAt({ seconds: 86400 }).toMillis(),
    tsAt("1970-01-02T00:00:00.000Z").toMillis(),
  );
  assertEquals(Object.keys(STAMPS), ["created_at", "updated_at"]);
});
