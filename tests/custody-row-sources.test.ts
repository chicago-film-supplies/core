/**
 * `custodyRowSources` (`utils/custody-row-sources.ts`, custody unification
 * ruling 230; billing rulings 267, 285) — the ONE row classifier for both
 * custody documents since the W2 cutover deleted `fulfillmentRowSources` and
 * `receiptRowSources`.
 *
 * The oracle is a HAND-WRITTEN literal table (ladder × path × signature ×
 * pointer → source), never another function: the per-side classifiers the W1
 * pins compared against are gone. Every cell was checked by reading the
 * precedence, and the two cells W2 changed are named where they sit.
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
  type PurchaseReceiptLineItemType,
  type Sided,
  sidedValue,
} from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import {
  type CustodyRowSource,
  custodyRowSources,
  ROW_SOURCE_RULES,
  type RowSourceRuleKey,
} from "../src/utils/custody-row-sources.ts";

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

/** Every kind of path a row can sit at: on an initiator custody line, on a non-custody line, off the initiator, under a staged exchange leg. */
const PATHS: Readonly<Record<string, readonly string[]>> = {
  on: [LEG, GROUP, ON],
  service: [LEG, GROUP, SERVICE],
  off: [LEG, GROUP, OFF],
  exchange: [EX, OFF],
};

/** A billing-line pointer, as a projected row carries one. */
const POINTER = [{ uid_billing: "IIIIIIIIIIIIIIIIIIII", path_billing_item: [LEG, OFF] }];

const INITIATOR = {
  items: [leg(LEG), group, { type: "rental", path: [LEG, GROUP, ON] }, { type: "service", path: [LEG, GROUP, SERVICE] }],
  destinations: [{ uid: LEG }],
};
const PAIRS = [{ uid: LEG, exchange: null }, { uid: EX, exchange: { uid_pair: LEG, disposition: "same_trip" } }];

function fulfillmentLine(path: readonly string[], q: number | null, extra: Partial<FulfillmentLineItemType> = {}): FulfillmentLineItemType {
  return getTestDoc(FulfillmentLineItem, { uid: lastOf(path), type: "rental", path: [...path], quantity: 1, quantity_ordered: q, ...extra });
}

function receiptLine(path: readonly string[], q: number | null, extra: Partial<PurchaseReceiptLineItemType> = {}): PurchaseReceiptLineItemType {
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
    ...extra,
  };
}

/**
 * `${ladder} ${path} ${quantity_ordered} ${pointer}` → source. A row at an
 * initiator path is the initiator's whatever it carries; then `0` is kept, on an
 * exchange leg too (core#160: the order carried the leg and removed it, while a
 * projection-staged unit states `null`); an exchange leg the initiator lacks
 * outranks the rest; `null` is the side cell, and a positive count is
 * `billing_projected` ONLY with a pointer.
 */
const EXPECTED: Readonly<Record<string, CustodyRowSource>> = {
  "outbound on 0 -": "initiator", "outbound on 0 ptr": "initiator",
  "outbound on null -": "initiator", "outbound on null ptr": "initiator",
  "outbound on 2 -": "initiator", "outbound on 2 ptr": "initiator",
  // A fulfillment carries service lines, so the order's service line is a custody line there.
  "outbound service 0 -": "initiator", "outbound service 0 ptr": "initiator",
  "outbound service null -": "initiator", "outbound service null ptr": "initiator",
  "outbound service 2 -": "initiator", "outbound service 2 ptr": "initiator",
  "outbound off 0 -": "kept", "outbound off 0 ptr": "kept",
  "outbound off null -": "unexplained", "outbound off null ptr": "unexplained",
  // W2: a positive count with no pointer was `invoice_projected`; it is a finding now.
  "outbound off 2 -": "unexplained", "outbound off 2 ptr": "billing_projected",
  "outbound exchange 0 -": "kept", "outbound exchange 0 ptr": "kept",
  "outbound exchange null -": "exchange", "outbound exchange null ptr": "exchange",
  "outbound exchange 2 -": "exchange", "outbound exchange 2 ptr": "exchange",
  "inbound on 0 -": "initiator", "inbound on 0 ptr": "initiator",
  "inbound on null -": "initiator", "inbound on null ptr": "initiator",
  "inbound on 2 -": "initiator", "inbound on 2 ptr": "initiator",
  // A purchase's service line moves no custody, so a receipt row at its path is not the purchase's.
  "inbound service 0 -": "kept", "inbound service 0 ptr": "kept",
  "inbound service null -": "custody_extra", "inbound service null ptr": "custody_extra",
  "inbound service 2 -": "unexplained", "inbound service 2 ptr": "billing_projected",
  "inbound off 0 -": "kept", "inbound off 0 ptr": "kept",
  "inbound off null -": "custody_extra", "inbound off null ptr": "custody_extra",
  // W2: the receipt's new arm — a bill line projected with its pointer (ruling 215).
  "inbound off 2 -": "unexplained", "inbound off 2 ptr": "billing_projected",
  "inbound exchange 0 -": "kept", "inbound exchange 0 ptr": "kept",
  "inbound exchange null -": "exchange", "inbound exchange null ptr": "exchange",
  "inbound exchange 2 -": "exchange", "inbound exchange 2 ptr": "exchange",
};

Deno.test("custodyRowSources: the literal table, every ladder × path × signature × pointer", () => {
  const seen: string[] = [];
  for (const ladder of ["outbound", "inbound"] as const) {
    for (const [name, path] of Object.entries(PATHS)) {
      for (const q of [0, null, 2]) {
        for (const [tag, pointer] of [["-", []], ["ptr", POINTER]] as const) {
          const key = `${ladder} ${name} ${q} ${tag}`;
          seen.push(key);
          // Each row alone, so no row's licence explains another.
          const row = ladder === "outbound"
            ? fulfillmentLine(path, q, { billing_lines: [...pointer] })
            : receiptLine(path, q, { billing_lines: [...pointer] });
          const got = custodyRowSources(ladder, { items: [leg(LEG), group, row, leg(EX)], destinations: PAIRS }, INITIATOR)
            .get(row);
          assertEquals(got, EXPECTED[key], key);
        }
      }
    }
  }
  assertEquals(seen.sort(), Object.keys(EXPECTED).sort(), "the table and the sweep cover the same cells");
});

Deno.test("custodyRowSources: a substitute and its component read substitution on the outbound ladder; dividers are not classified", () => {
  const sub = fulfillmentLine([LEG, GROUP, SUB], null, { substituted_for: [{ path: [LEG, GROUP, ON], quantity: 1 }] });
  const subComponent = fulfillmentLine([LEG, GROUP, SUB, SUB_COMPONENT], 0);
  const items: FulfillmentItemType[] = [leg(LEG), group, sub, subComponent, leg(EX)];
  const now = custodyRowSources("outbound", { items, destinations: PAIRS }, INITIATOR);
  assertEquals(now.size, 2);
  assertEquals([now.get(sub), now.get(subComponent)], ["substitution", "substitution"]);
});

Deno.test("custodyRowSources: each ROW_SOURCE_RULES cell is what the classifier reads, on both sides", () => {
  const read = (ladder: "outbound" | "inbound", row: FulfillmentLineItemType | PurchaseReceiptLineItemType) =>
    custodyRowSources(ladder, { items: [leg(LEG), group, row], destinations: PAIRS }, INITIATOR).get(row);
  const cells: Sided<RowSourceRuleKey, CustodyRowSource> = ROW_SOURCE_RULES;
  assertEquals(
    [read("outbound", fulfillmentLine([LEG, GROUP, OFF], null)), read("inbound", receiptLine([LEG, GROUP, OFF], null))],
    [sidedValue(cells.unstated_signature, "receivable"), sidedValue(cells.unstated_signature, "payable")],
  );
  const substituted = fulfillmentLine([LEG, GROUP, SUB], null, { substituted_for: [{ path: [LEG, GROUP, ON], quantity: 1 }] });
  assertEquals(read("outbound", substituted), sidedValue(cells.substitution, "receivable"));
});
