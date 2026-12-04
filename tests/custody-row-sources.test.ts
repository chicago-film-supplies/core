/**
 * `custodyRowSources` (`utils/custody-row-sources.ts`, custody unification W1
 * step C8, ruling 230) equals today's two classifiers — `fulfillmentRowSources`
 * on the outbound ladder and `receiptRowSources` on the inbound — through a
 * LITERAL old→new source map, over each one's own precedence fixture and a
 * sweep of every signature at every kind of path.
 *
 * Where the sides read a signature differently, the answer is a declared
 * `ROW_SOURCE_RULES` cell (in `tests/sided.test.ts`' shrink baseline); a test
 * here shows each cell is what the classifier reads.
 */
import { assertEquals } from "@std/assert";
import {
  FulfillmentLineItem,
  type FulfillmentItemType,
  type FulfillmentLineItemType,
  type PurchaseReceiptItemType,
  type PurchaseReceiptLineItemType,
  type Sided,
  sidedValue,
} from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { type FulfillmentRowSource, fulfillmentRowSources } from "../src/utils/fulfillment-items.ts";
import { type ReceiptRowSource, receiptRowSources } from "../src/utils/purchase-receipts.ts";
import {
  CUSTODY_ROW_SOURCES,
  type CustodyRowSource,
  custodyRowSources,
  ROW_SOURCE_RULES,
  type RowSourceRuleKey,
} from "../src/utils/custody-row-sources.ts";

/** Today's fulfillment sources in the one vocabulary. W2 renames the stored-side readers through this map. */
const FROM_FULFILLMENT: Readonly<Record<FulfillmentRowSource, CustodyRowSource>> = {
  order: "initiator",
  substitution: "substitution",
  exchange: "exchange",
  kept: "kept",
  invoice_projected: "billing_projected",
  unexplained: "unexplained",
};

/** Today's receipt sources in the one vocabulary. */
const FROM_RECEIPT: Readonly<Record<ReceiptRowSource, CustodyRowSource>> = {
  purchase: "initiator",
  exchange: "exchange",
  kept: "kept",
  receipt_extra: "custody_extra",
  unexplained: "unexplained",
};

const LEG = "00000000-0000-4000-8000-000000000000";
const EX = "33333333-3333-4333-8333-333333333333";
const GROUP = "11111111-1111-4111-8111-111111111111";
const ON = "AAAAAAAAAAAAAAAAAAAA";
const SERVICE = "BBBBBBBBBBBBBBBBBBBB";
const OFF = "CCCCCCCCCCCCCCCCCCCC";
const SUB = "DDDDDDDDDDDDDDDDDDDD";
const SUB_COMPONENT = "EEEEEEEEEEEEEEEEEEEE";

const leg = (uid: string) => ({ uid, type: "destination" as const, name: "Leg", description: "", path: [uid] });
const group = { uid: GROUP, type: "group" as const, name: "Group", description: "", path: [LEG, GROUP] };

const lastOf = (path: readonly string[]): string => path[path.length - 1] ?? "";

/** Every signature a stored row can carry. */
const SIGNATURES: ReadonlyArray<number | null> = [0, null, 2];

/** Every kind of path a row can sit at: on an initiator custody line, on a non-custody line, off the initiator, under a staged exchange leg. */
const PATHS: ReadonlyArray<readonly string[]> = [
  [LEG, GROUP, ON],
  [LEG, GROUP, SERVICE],
  [LEG, GROUP, OFF],
  [EX, OFF],
];

const INITIATOR = {
  items: [leg(LEG), group, { type: "rental", path: [LEG, GROUP, ON] }, { type: "service", path: [LEG, GROUP, SERVICE] }],
  destinations: [{ uid: LEG }],
};
const PAIRS = [{ uid: LEG, exchange: null }, { uid: EX, exchange: { uid_pair: LEG, disposition: "same_trip" } }];

function fulfillmentLine(path: readonly string[], q: number | null, extra: Partial<FulfillmentLineItemType> = {}): FulfillmentLineItemType {
  return getTestDoc(FulfillmentLineItem, { uid: lastOf(path), type: "rental", path: [...path], quantity: 1, quantity_ordered: q, ...extra });
}

function receiptLine(path: readonly string[], q: number | null): PurchaseReceiptLineItemType {
  return {
    uid: lastOf(path),
    type: "rental",
    name: "Chair",
    description: "",
    quantity: 1,
    zero_priced: null,
    quantity_per_parent: null,
    path: [...path],
    quantity_ordered: q,
    stock_method: "bulk",
    exchanged_for: [],
    billing_lines: [],
  };
}

Deno.test("custodyRowSources (outbound) equals fulfillmentRowSources at every signature on every kind of path", () => {
  const rows = PATHS.flatMap((path) => SIGNATURES.map((q) => fulfillmentLine(path, q)));
  // A substitute and its component: the licence reads `substituted_for`, then the anchor's subtree.
  const sub = fulfillmentLine([LEG, GROUP, SUB], null, { substituted_for: [{ path: [LEG, GROUP, ON], quantity: 1 }] });
  const subComponent = fulfillmentLine([LEG, GROUP, SUB, SUB_COMPONENT], 0);
  const items: FulfillmentItemType[] = [leg(LEG), group, ...rows, sub, subComponent, leg(EX)];
  for (const row of rows) {
    // Each row alone, so no row's licence explains another.
    const f = { items: [leg(LEG), group, row, leg(EX)], destinations: PAIRS };
    const old = fulfillmentRowSources(f, INITIATOR).get(row);
    assertEquals(custodyRowSources("outbound", f, INITIATOR).get(row), old && FROM_FULFILLMENT[old], row.path.join("/"));
  }
  const f = { items, destinations: PAIRS };
  const old = fulfillmentRowSources(f, INITIATOR);
  const now = custodyRowSources("outbound", f, INITIATOR);
  assertEquals(now.size, old.size, "dividers are not classified");
  for (const [row, source] of old) assertEquals(now.get(row), FROM_FULFILLMENT[source], row.path.join("/"));
  assertEquals([now.get(sub), now.get(subComponent)], ["substitution", "substitution"]);
});

Deno.test("custodyRowSources (inbound) equals receiptRowSources at every signature on every kind of path", () => {
  const rows = PATHS.flatMap((path) => SIGNATURES.map((q) => receiptLine(path, q)));
  const items: PurchaseReceiptItemType[] = [leg(LEG), group, ...rows, leg(EX)];
  for (const row of rows) {
    const r = { items: [leg(LEG), group, row, leg(EX)], destinations: PAIRS };
    const old = receiptRowSources(r, INITIATOR).get(row);
    assertEquals(custodyRowSources("inbound", r, INITIATOR).get(row), old && FROM_RECEIPT[old], row.path.join("/"));
  }
  const r = { items, destinations: PAIRS };
  const old = receiptRowSources(r, INITIATOR);
  const now = custodyRowSources("inbound", r, INITIATOR);
  assertEquals(now.size, old.size, "dividers are not classified");
  for (const [row, source] of old) assertEquals(now.get(row), FROM_RECEIPT[source], row.path.join("/"));
});

Deno.test("custodyRowSources: the old→new maps are total and land in the one vocabulary", () => {
  for (const v of [...Object.values(FROM_FULFILLMENT), ...Object.values(FROM_RECEIPT)]) {
    assertEquals(CUSTODY_ROW_SOURCES.includes(v), true, v);
  }
  // Every new source but `custody_extra`'s outbound arm is reached from one side or the other.
  const reached = new Set([...Object.values(FROM_FULFILLMENT), ...Object.values(FROM_RECEIPT)]);
  assertEquals(CUSTODY_ROW_SOURCES.filter((s) => !reached.has(s)), []);
});

Deno.test("custodyRowSources: each ROW_SOURCE_RULES cell is what the classifier reads, on both sides", () => {
  const nullRow = (ladderRow: "f" | "r") => ladderRow === "f" ? fulfillmentLine([LEG, GROUP, OFF], null) : receiptLine([LEG, GROUP, OFF], null);
  const positiveRow = (ladderRow: "f" | "r") => ladderRow === "f" ? fulfillmentLine([LEG, GROUP, OFF], 2) : receiptLine([LEG, GROUP, OFF], 2);
  const read = (ladder: "outbound" | "inbound", row: FulfillmentLineItemType | PurchaseReceiptLineItemType) =>
    custodyRowSources(ladder, { items: [leg(LEG), group, row], destinations: PAIRS }, INITIATOR).get(row);
  const cells: Sided<RowSourceRuleKey, CustodyRowSource> = ROW_SOURCE_RULES;
  assertEquals(
    [read("outbound", nullRow("f")), read("inbound", nullRow("r"))],
    [sidedValue(cells.unstated_signature, "receivable"), sidedValue(cells.unstated_signature, "payable")],
  );
  assertEquals(
    [read("outbound", positiveRow("f")), read("inbound", positiveRow("r"))],
    [sidedValue(cells.positive_signature, "receivable"), sidedValue(cells.positive_signature, "payable")],
  );
});
