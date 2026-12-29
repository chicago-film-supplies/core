/**
 * `PurchaseReceiptSchema` (`schemas/purchase-receipt.ts`), `custodyRowSources`
 * on a receipt (`utils/custody-row-sources.ts`) and `purchaseReceiptSharedFields`
 * (`utils/shared-fields.ts`) — one-document-model 7a C9. Each refine planted
 * both ways, so a refine that stopped firing fails here rather than reading as a
 * clean corpus.
 */
import { assert, assertEquals } from "@std/assert";
import {
  CrossOrderBookingUpdateInput,
  CrossReceiptBookingUpdateInput,
  isPurchaseReceiptLineItem,
  type PurchaseReceipt,
  type PurchaseReceiptItemType,
  type PurchaseReceiptLineItemType,
  PurchaseReceiptSchema,
  schemas,
  UpdateBookingInput,
  UpdateFulfillmentDestinationsInput,
  UpdateFulfillmentItemsInput,
  UpdatePurchaseReceiptDestinationsInput,
  UpdatePurchaseReceiptItemsInput,
} from "../src/schemas/mod.ts";
import { getTestDoc, type TestDocOptionsWithNow } from "../src/schemas/testing.ts";
import { deriveReceiptDueAt, receiptPathsPricedBy, receiptQueryByUidStore } from "../src/utils/purchase-receipts.ts";
import { type CustodyRowSource, custodyRowSources } from "../src/utils/custody-row-sources.ts";
import { mergeSharedFields, purchaseReceiptSharedFields } from "../src/utils/shared-fields.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const NOW: TestDocOptionsWithNow = { now: mockTimestamp };
const LEG = "00000000-0000-4000-8000-000000000000";
const GROUP = "11111111-1111-4111-8111-111111111111";
const PRODUCT = "AAAAAAAAAAAAAAAAAAAA";
const OTHER = "BBBBBBBBBBBBBBBBBBBB";

const destination = { uid: LEG, type: "destination" as const, name: "Warehouse", path: [LEG], description: "" };

function line(over: Partial<PurchaseReceiptLineItemType> = {}): PurchaseReceiptLineItemType {
  return {
    uid: PRODUCT,
    type: "sale",
    name: "Chair",
    description: "",
    quantity: 4,
    zero_priced: null,
    quantity_per_parent: null,
    path: [LEG, PRODUCT],
    quantity_ordered: 4,
    stock_method: "bulk",
    exchanged_for: [],
    substituted_for: [],
    billing_lines: [],
    ...over,
  };
}

/** A minimal valid receipt: one leg, one Buy line of 4. */
function receipt(items: PurchaseReceiptItemType[] = [destination, line()]): PurchaseReceipt {
  return { ...getTestDoc(PurchaseReceiptSchema, {}, NOW), items, query_by_items: [PRODUCT] };
}

const issues = (doc: unknown) => {
  const r = PurchaseReceiptSchema.safeParse(doc);
  return r.success ? [] : r.error.issues.map((i) => i.message);
};

Deno.test("PurchaseReceiptSchema: registered under the singular and plural pair", () => {
  assert(schemas["purchase-receipts"] === PurchaseReceiptSchema);
  assert(schemas["purchase-receipt"] === PurchaseReceiptSchema);
});

Deno.test("PurchaseReceiptSchema: a minimal receipt parses", () => {
  assertEquals(issues(receipt()), []);
});

Deno.test("PurchaseReceiptSchema: a line carries no price — money is not a receiving concern", () => {
  const priced = { ...line(), price: { total_cents: 100 } };
  assert(issues(receipt([destination, priced])).length > 0);
});

Deno.test("PurchaseReceiptSchema: only sale and rental rows — a service line moves no custody", () => {
  assertEquals(issues(receipt([destination, line({ type: "rental" })])), []);
  const service = { ...line(), type: "service" };
  // @ts-expect-error a service line is not a receiving row
  assert(issues(receipt([destination, service])).length > 0);
});

Deno.test("PurchaseReceiptSchema: quantity_ordered is REQUIRED-nullable", () => {
  assertEquals(issues(receipt([destination, line({ quantity_ordered: null })])), []);
  assertEquals(issues(receipt([destination, line({ quantity_ordered: 0, quantity: 0 })])), []);
  const { quantity_ordered: _, ...absent } = line();
  // @ts-expect-error quantity_ordered is required
  assert(issues(receipt([destination, absent])).length > 0);
});

Deno.test("PurchaseReceiptSchema: it leads with a destination divider its pair answers", () => {
  const group = { uid: GROUP, type: "group" as const, name: "G", path: [GROUP], description: "" };
  assert(
    issues(receipt([group, destination, line()])).some((m) => m.includes("a purchase receipt must lead with a destination")),
  );
  const orphan = { ...destination, uid: GROUP, path: [GROUP] };
  assert(issues(receipt([orphan, line({ path: [GROUP, PRODUCT] })])).some((m) => m.includes("names no destination divider")));
});

Deno.test("isPurchaseReceiptLineItem: decided by the row's type", () => {
  assert(isPurchaseReceiptLineItem(line()));
  assert(!isPurchaseReceiptLineItem(destination));
});

Deno.test("custodyRowSources (receipt): initiator, exchange, kept, custody_extra, billing_projected and unexplained, in that precedence", () => {
  const atPurchase = line();
  // A purchase path wins whatever quantity_ordered says (the sync re-stamps it later).
  const atPurchaseStale = line({ uid: OTHER, path: [LEG, OTHER], quantity_ordered: null });
  const kept = line({ uid: "CCCCCCCCCCCCCCCCCCCC", path: [LEG, "CCCCCCCCCCCCCCCCCCCC"], quantity_ordered: 0, quantity: 1 });
  const extra = line({ uid: "DDDDDDDDDDDDDDDDDDDD", path: [LEG, "DDDDDDDDDDDDDDDDDDDD"], quantity_ordered: null });
  const stale = line({ uid: "EEEEEEEEEEEEEEEEEEEE", path: [LEG, "EEEEEEEEEEEEEEEEEEEE"], quantity_ordered: 3 });
  // A bill line the purchase lacks, projected with its pointer (ruling 215).
  const billed = line({
    uid: "FFFFFFFFFFFFFFFFFFFF",
    path: [LEG, "FFFFFFFFFFFFFFFFFFFF"],
    quantity_ordered: 2,
    billing_lines: [{ uid_billing: "GGGGGGGGGGGGGGGGGGGG", path_billing_item: [LEG, "FFFFFFFFFFFFFFFFFFFF"] }],
  });
  const purchase = {
    items: [
      { type: "destination", path: [LEG] },
      { type: "sale", path: [LEG, PRODUCT] },
      { type: "rental", path: [LEG, OTHER] },
      // A charge line at the stale row's path moves no custody, so it explains nothing.
      { type: "service", path: [LEG, "EEEEEEEEEEEEEEEEEEEE"] },
    ],
    destinations: [{ uid: LEG }],
  };
  // A receipt-staged exchange leg (ruling 82): a pair the purchase lacks, marked `exchange`.
  const SWAP = "33333333-3333-4333-8333-333333333333";
  const swap = line({ uid: OTHER, path: [SWAP, OTHER], quantity_ordered: null });
  const receiptPairs = [{ uid: LEG, exchange: null }, { uid: SWAP, exchange: { uid_pair: LEG, disposition: "same_trip" } }];
  const sources = custodyRowSources(
    "inbound",
    { items: [destination, atPurchase, atPurchaseStale, kept, extra, stale, billed, swap], destinations: receiptPairs },
    purchase,
  );
  const got: Array<CustodyRowSource | undefined> = [atPurchase, atPurchaseStale, kept, extra, stale, billed, swap].map((r) =>
    sources.get(r)
  );
  assertEquals(got, ["initiator", "initiator", "kept", "custody_extra", "unexplained", "billing_projected", "exchange"]);
  assertEquals(sources.size, 7, "dividers are not classified");
  // Membership decides, never the field alone: the same leg on the PURCHASE is the purchase's.
  const onPurchase = custodyRowSources(
    "inbound",
    { items: [swap], destinations: receiptPairs },
    { ...purchase, destinations: [{ uid: LEG }, { uid: SWAP }] },
  );
  assertEquals(onPurchase.get(swap), "custody_extra");
});

Deno.test("purchaseReceiptSharedFields: classified once, grouped by merge unit", () => {
  const a = purchaseReceiptSharedFields();
  assert(a === purchaseReceiptSharedFields(), "memoized");
  assertEquals(a.line.map((f) => `${f.kind} ${f.path}${f.group ? ` [${f.group}]` : ""}`), [
    "propagated type",
    "propagated name",
    "propagated description",
    // The purchase's `stated_total` group, with one member on this pair.
    "propagated quantity [stated_total]",
    "propagated zero_priced",
    "propagated quantity_per_parent",
    // An exchange line's take-back list (ruling 81): merged WHOLE, three-way,
    // through the purchase line's `shared: "value"` tag; the custody keep runs after.
    "propagated exchanged_for",
  ]);
  assert(a.pair.some((f) => f.path === "dates.delivery_start" && f.kind === "propagated"));
  assert(a.pair.some((f) => f.path === "exchange.uid_pair" && f.kind === "propagated"), "the exchange marker merges per leaf");
  assert(a.pair.some((f) => f.path === "delivery" && f.kind === "atom"));
  assert(a.doc.some((f) => f.path === "counterparty" && f.kind === "atom"));

  // 🔴 The fields the writer must copy UNCONDITIONALLY are exactly the ones the
  // merge refuses. `reference` is among them on this pair (the purchase tags it a
  // homonym for its bills), unlike the fulfillment's, which merges per field.
  assertEquals(
    a.doc.filter((f) => f.kind !== "propagated" && f.kind !== "atom").map((f) => `${f.kind} ${f.path}`),
    [
      "homonym uid",
      "homonym number",
      "homonym status",
      // Custody ruling 215: set by the receipt writer, never merged.
      "homonym uid_store",
      "homonym date",
      "homonym date_fs",
      "homonym reference",
      // Decides access (Own), so the receipt copies it unconditionally.
      "homonym initiated_by",
      // The reverse index a contact merge finds documents by: each side derives
      // its own, the receipt from its destinations and its initiator.
      "derived query_by_contacts",
      // The same index for a destination merge.
      "derived query_by_destinations",
      "homonym version",
      "homonym created_by",
      "homonym updated_by",
      "homonym created_at",
      "homonym updated_at",
    ],
  );
});

Deno.test("purchaseReceiptSharedFields: an untouched row follows the purchase; a receiver's count stays", () => {
  const { line: fields } = purchaseReceiptSharedFields();
  const prev = line({ quantity: 4, name: "Chair" });
  const next = line({ quantity: 6, name: "Folding chair" });

  const untouched = mergeSharedFields(fields, prev, next, line({ quantity: 4, name: "Chair" }));
  assertEquals([untouched.merged.quantity, untouched.merged.name], [6, "Folding chair"]);

  // The supplier sent 3 of 4: the receiver's count survives the PO edit, and a
  // label correction still reaches the row.
  const short = mergeSharedFields(fields, prev, next, line({ quantity: 3, name: "Chair" }));
  assertEquals([short.merged.quantity, short.merged.name], [3, "Folding chair"]);
});

// ── due_at and query_by_uid_store (owner, 2026-11-11) ──────────────────

const LEG_B = "22222222-2222-4222-8222-222222222222";
const PURCHASE_UID = "PPPPPPPPPPPPPPPPPPPP";
const iso = (d: number) => `2026-12-${String(d).padStart(2, "0")}T09:00:00.000-06:00`;
const fsOf = (d: number) => ({ ...mockTimestamp, seconds: d });
const pair = (uid: string, deliver: number | null, back: number | null, end: number | null = null) => ({
  uid,
  dates: {
    delivery_start: deliver === null ? null : iso(deliver),
    delivery_start_fs: deliver === null ? null : fsOf(deliver),
    collection_start: back === null ? null : iso(back),
    collection_start_fs: back === null ? null : fsOf(back),
    collection_end: end === null ? null : iso(end),
    collection_end_fs: end === null ? null : fsOf(end),
  },
});
const zero = { committed: 0, transit_to_holder: 0, staged: 0, held: 0, transit_to_owner: 0 };
const booking = (type: "sale" | "rental", leg: string, held: Partial<typeof zero>, stores: string[] = []) => ({
  uid: `${PURCHASE_UID}:${PRODUCT}:${leg}`,
  type,
  breakdown: { ...zero, ...held },
  query_by_uid_store: stores,
});
const active = (destinations: ReturnType<typeof pair>[]) => ({ status: "active" as const, destinations });

Deno.test("deriveReceiptDueAt: a unit still to arrive is due at its pair's delivery_start", () => {
  const got = deriveReceiptDueAt(active([pair(LEG, 5, 9)]), [booking("sale", LEG, { committed: 2 })]);
  assertEquals(got, { iso: iso(5), fs: fsOf(5) });
});

Deno.test("deriveReceiptDueAt: a held SUBRENT is due back at collection_start; a held BUY is due nowhere", () => {
  const dests = [pair(LEG, 5, 9, 12)];
  assertEquals(deriveReceiptDueAt(active(dests), [booking("rental", LEG, { held: 2 })]).iso, iso(9));
  // The same key, a Buy: terminal, so nothing is due — what a summed rollup cannot tell apart.
  assertEquals(deriveReceiptDueAt(active(dests), [booking("sale", LEG, { held: 2 })]), { iso: null, fs: null });
  // No hire end stated: the supply end stands in.
  assertEquals(deriveReceiptDueAt(active([pair(LEG, 5, null, 12)]), [booking("rental", LEG, { staged: 1 })]).iso, iso(12));
});

Deno.test("deriveReceiptDueAt: the earliest open leg across pairs wins, its _fs from the same pair", () => {
  const dests = [pair(LEG, 20, 25), pair(LEG_B, 8, 14)];
  const got = deriveReceiptDueAt(active(dests), [booking("sale", LEG, { committed: 1 }), booking("rental", LEG_B, { held: 1 })]);
  assertEquals(got, { iso: iso(14), fs: fsOf(14) });
});

Deno.test("deriveReceiptDueAt: an exchange leg's booking is dated by its PARENT leg (C16)", () => {
  // LEG_B is an exchange on LEG; its own window (8 → 14) never drives the date.
  const dests = [pair(LEG, 20, 25), { ...pair(LEG_B, 8, 14), exchange: { uid_pair: LEG } }];
  assertEquals(deriveReceiptDueAt(active(dests), [booking("rental", LEG_B, { held: 1 })]).iso, iso(25));
  // A swap unit still to arrive reads the parent's COLLECTION, never its past
  // delivery (owner, 2026-11-13): one due date per leg family.
  assertEquals(deriveReceiptDueAt(active(dests), [booking("rental", LEG_B, { committed: 1 })]).iso, iso(25));
  assertEquals(
    deriveReceiptDueAt(active(dests), [booking("rental", LEG, { held: 2 }), booking("rental", LEG_B, { committed: 1 })]).iso,
    iso(25),
    "staging a swap does not move the family's due date",
  );
  // A non-exchange leg's to-arrive units still read its own delivery.
  assertEquals(deriveReceiptDueAt(active(dests), [booking("rental", LEG, { committed: 1 })]).iso, iso(20));
  // Without the pair passed, the booking names no pair and is dropped, which is
  // why the writer passes the receipt-authored pairs alongside the purchase's.
  assertEquals(deriveReceiptDueAt(active([pair(LEG, 20, 25)]), [booking("rental", LEG_B, { held: 1 })]).iso, null);
});

Deno.test("deriveReceiptDueAt: a COMMITTED purchase is due too — it is open until every booking closes (owner decision 1)", () => {
  // A W2 purchase reads `committed` until a unit passes staging, so this is the
  // ordinary state of a purchase whose receipt is awaited.
  assertEquals(deriveReceiptDueAt({ status: "committed", destinations: [pair(LEG, 5, 9)] }, [booking("sale", LEG, { committed: 2 })]), {
    iso: iso(5),
    fs: fsOf(5),
  });
});

Deno.test("deriveReceiptDueAt: null when the purchase is closed, nothing is open, or the pair states no date", () => {
  const dests = [pair(LEG, 5, 9)];
  const open = [booking("sale", LEG, { committed: 2 })];
  assertEquals(deriveReceiptDueAt({ status: "complete", destinations: dests }, open), { iso: null, fs: null });
  assertEquals(deriveReceiptDueAt({ status: "canceled", destinations: dests }, open), { iso: null, fs: null });
  assertEquals(deriveReceiptDueAt({ status: "draft", destinations: dests }, open), { iso: null, fs: null });
  assertEquals(deriveReceiptDueAt({ status: "quoted", destinations: dests }, open), { iso: null, fs: null });
  assertEquals(deriveReceiptDueAt(active(dests), [booking("rental", LEG, {})]), { iso: null, fs: null });
  assertEquals(deriveReceiptDueAt(active([pair(LEG, null, null)]), open), { iso: null, fs: null });
});

Deno.test("receiptQueryByUidStore: the purchase's store first, then each booking store once", () => {
  assertEquals(receiptQueryByUidStore({ uid_store: "S1" }, []), ["S1"]);
  assertEquals(
    receiptQueryByUidStore({ uid_store: "S1" }, [{ query_by_uid_store: ["S2", "S1"] }, { query_by_uid_store: ["S2", "S3"] }]),
    ["S1", "S2", "S3"],
  );
});

Deno.test("PurchaseReceiptSchema: due_at and query_by_uid_store are REQUIRED keys (nullable due)", () => {
  const { due_at: _d, ...noDue } = receipt();
  assert(issues(noDue).length > 0, "an absent due_at is refused, not defaulted");
  const { query_by_uid_store: _q, ...noStores } = receipt();
  assert(issues(noStores).length > 0);
  assertEquals(issues({ ...receipt(), due_at: null, due_at_fs: null }), []);
});

// ── the receipt as twin (custody C19: rulings 215, 230, 250, 253, 337, 340) ──

Deno.test("a receipt line states `substituted_for`, and one that does not is refused", () => {
  assertEquals(issues(receipt([destination, line({ substituted_for: [{ path: [LEG, OTHER], quantity: 1 }] })])), []);
  const { substituted_for: _gone, ...without } = line();
  assert(!PurchaseReceiptSchema.safeParse({ ...receipt(), items: [destination, without] }).success);
});

Deno.test("the receipt's inputs are the fulfillment's: rows, pairs and the cross-document lever", () => {
  const row = { uid: PRODUCT, path: [LEG, PRODUCT], quantity: 0, substituted_for: [], exchanged_for: [], stray: 1 };
  for (const [name, input] of Object.entries({ UpdateFulfillmentItemsInput, UpdatePurchaseReceiptItemsInput })) {
    const parsed = input.parse({ version: 1, lineItems: [row] });
    assertEquals(Object.keys(parsed.lineItems[0]).sort(), ["exchanged_for", "path", "quantity", "substituted_for", "uid"], name);
    for (const key of ["uid", "path", "quantity", "substituted_for", "exchanged_for"] as const) {
      const { [key]: _gone, ...missing } = row;
      assert(!input.safeParse({ version: 1, lineItems: [missing] }).success, `${name} without ${key}`);
    }
    assert(!input.safeParse({ lineItems: [row] }).success, `${name} without a version`);
  }
  // A new receipt row says Buy or Subrent: the product alone cannot.
  const typed = (type: string) => UpdatePurchaseReceiptItemsInput.safeParse({ version: 1, lineItems: [{ ...row, type }] });
  assertEquals([typed("sale").data?.lineItems[0].type, typed("rental").data?.lineItems[0].type, typed("service").success], ["sale", "rental", false]);

  const window = { uid: LEG, dates: { delivery_start: "2026-12-06T09:00:00.000-06:00" }, customer_collecting: true };
  for (const [name, input] of Object.entries({ UpdateFulfillmentDestinationsInput, UpdatePurchaseReceiptDestinationsInput })) {
    const [pair] = input.parse({ version: 1, destinations: [window] }).destinations;
    assertEquals(pair.dates, { delivery_start: "2026-12-06T09:00:00.000-06:00" }, `${name}: an absent bound stays absent`);
    assert(!("delivery" in pair), `${name}: an absent endpoint preserves`);
    const parse = (over: object) => input.safeParse({ version: 1, destinations: [{ uid: LEG, ...over }] }).success;
    assert(parse({ dates: { collection_end: null }, collection: null }), name);
    assert(!parse({ dates: { delivery_start: "2026-12-06" } }), `${name}: a bare date is refused`);
    assert(!parse({ delivery: { uid: null } }), `${name}: an endpoint is stated whole`);
    assert(parse({ delivery: { uid: null, address: null, instructions: null, contact: null, stray: 1 } }), name);
  }
  // The customer flags are an order's alone.
  const flags = (input: typeof UpdateFulfillmentDestinationsInput | typeof UpdatePurchaseReceiptDestinationsInput) =>
    "customer_collecting" in input.parse({ version: 1, destinations: [window] }).destinations[0];
  assertEquals([flags(UpdateFulfillmentDestinationsInput), flags(UpdatePurchaseReceiptDestinationsInput)], [true, false]);

  const PO = "CCCCCCCCCCCCCCCCCCCC";
  const uid = `${PO}:${PRODUCT}:${LEG}`;
  const uuid_session = "22222222-2222-4222-8222-222222222222";
  const extra = { uuid_session, versions: { [PO]: 3 }, date: "2026-12-06T09:00:00.000-06:00", reference: "DN-7" };
  const actions = [{ transition: "committed_to_staged", quantity: 1, path_source_item: [LEG, PRODUCT] }];
  for (const [name, input] of Object.entries({ CrossOrderBookingUpdateInput, CrossReceiptBookingUpdateInput })) {
    const body = { ...extra, updates: [{ uid, version: 0, actions }] };
    const parsed = input.parse(body);
    assertEquals([parsed.versions, parsed.reference], [extra.versions, "DN-7"], name);
    assert(!input.safeParse({ ...body, updates: [] }).success, name);
    assert(!input.safeParse({ ...body, uuid_session: undefined }).success, name);
  }
  // Ruling 253: the order's lever takes a reference too.
  assertEquals(UpdateBookingInput.parse({ version: 0, uuid_session, actions, reference: "WB-1" }).reference, "WB-1");
});

Deno.test("receiptPathsPricedBy: a substitute is received at its X's price, so one line prices both rows (ruling 337)", () => {
  const X = [LEG, PRODUCT];
  const Y = [LEG, OTHER];
  const rows = [{ path: X, substituted_for: [] }, { path: Y, substituted_for: [{ path: X, quantity: 2 }] }, { path: [LEG, "Z"] }];
  assertEquals(receiptPathsPricedBy(X, rows), [X, Y]);
  assertEquals(receiptPathsPricedBy(Y, rows), [Y]);
  assertEquals(receiptPathsPricedBy(X, rows.slice(1)), [X, Y], "X's row is gone once it is wholly substituted");
});
