/**
 * The one line-edit module (one-document-model rulings 190–193, 195–197; spec S6
 * and S7, `api-cloudrun/.claude/plans/line-model-spec-RECORD.md`). Expectations are
 * written out by hand; the two sweeps each carry a companion asserted to FAIL,
 * with a counter per arm (`cfs-money` § The sweep discipline).
 */
import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { z } from "zod";
import { fdwPrice } from "./helpers/formulas.ts";
import { payableLine } from "./helpers/payable.ts";
import {
  billingDestinationDivider,
  billProductLine,
  billProductLineInput,
  billReplacementLine,
  billReplacementLineInput,
  billServiceLine,
  billServiceLineInput,
  creditNoteLine,
  fulfillmentLine,
  fulfillmentLineInput,
  invoiceLine as seededInvoiceLine,
  invoiceLineInput,
  orderLine as seededOrderLine,
  orderLineInput,
  purchaseDividerInput,
  purchaseLineInput,
  receiptLine,
} from "./helpers/lines.ts";
import {
  CreditNoteDocLineItem,
  FulfillmentItemInputLine,
  FulfillmentLineItem,
  InvoiceDocDestinationItem,
  InvoiceDocLineItem,
  InvoiceItemInputDestination,
  InvoiceItemInputGroup,
  InvoiceItemInputLine,
  InvoiceItemInputOrder,
  isLineItemType,
  OrderDocLineItem,
  OrderItemDestination,
  OrderItemGroup,
  OrderItemLine,
  PurchaseBillRowInput,
  PurchaseDocumentProductItemSchema,
  PurchaseDocumentReplacementItemSchema,
  PurchaseDocumentServiceItemSchema,
  PurchaseReceiptLineItem,
  PurchaseRentalItemSchema,
  PurchaseReplacementItemSchema,
  PurchaseRowInput,
  PurchaseSaleItemSchema,
  PurchaseServiceItemSchema,
  UpdateInvoiceInput,
  UpdateOrderInput,
  UpdatePurchaseBillInput,
  UpdatePurchaseInput,
} from "../src/schemas/mod.ts";
import {
  applyLineEdit,
  diffItems,
  diffLine,
  LINE_EDIT_GRAINS,
  LINE_EDIT_REFUSALS,
  type LineEditContext,
  type LineEditGrain,
  lineEditKeys,
  lineEditSide,
  type LineLike,
} from "../src/utils/line-edit.ts";
import { projectOrderItemToInvoiceItem } from "../src/utils/invoices.ts";
import { projectPurchaseLineToBillLine } from "../src/utils/purchase-documents.ts";
import { partOf } from "../src/utils/price-document.ts";
import { applyDiscountTerms } from "../src/schemas/_line-money.ts";

const D = "0b6c3a51-6c1a-4f0e-9a51-6f1f2b9d0a01";
const O = "orderUid00000000000a";
const P = "purchaseUid000000000";
const LIGHT = "prodLight00000000000";

const CTX: LineEditContext = {
  products: new Map([[LIGHT, { uid_tracking_category: "trackcat000000000001" }]]),
  receivedAt: () => 0,
};

/** A receivable order line: a RATE line by default, STATED when `stated` is given. */
function typedOrderLine(over: { quantity?: number; stated?: number; discount?: { rate: number; type: "percent" | "flat"; amount_cents: number } | null } = {}) {
  const quantity = over.quantity ?? 3;
  const discount = over.discount ?? null;
  const gross = over.stated ?? 1000 * quantity;
  // The shared seed states every key (ruling 204); spread so the typed row reads as a `LineLike`.
  return seededOrderLine({
      uid: LIGHT, type: "rental", name: "Light", description: "", quantity, path: [D, LIGHT],
      stock_method: "bulk", zero_priced: false, uid_tax_class: "TaxC1assDefau1tAAAAA",
      ledger_account: 4000, uid_tracking_category: null, crms_id: null,
      price: {
        ...fdwPrice(1000, 5),
        base_percent: null,
        replacement_cents: 1000,
        stated_cents: over.stated ?? null,
        subtotal_cents: gross,
        subtotal_discounted_cents: gross - (discount?.amount_cents ?? 0),
        discount,
        taxes: [],
        taxes_base: [],
        total_cents: gross - (discount?.amount_cents ?? 0),
      },
    });
}
type SaleOver = NonNullable<Parameters<typeof payableLine<"sale">>[1]>;
// The typed row reads as a `LineLike` through a spread.
const orderLine = (over: Parameters<typeof typedOrderLine>[0] = {}): LineLike => ({ ...typedOrderLine(over) });
const invoiceLine = (over: Parameters<typeof orderLine>[0] = {}): LineLike => ({ ...projectOrderItemToInvoiceItem(typedOrderLine(over), O) });
const purchaseLine = (over: SaleOver = {}): LineLike => ({ ...typedPurchaseLine(over) });
const typedPurchaseLine = (over: SaleOver = {}) => payableLine("sale", { amount_cents: 3000, quantity: 3, ...over });
const billLine = (): LineLike => ({ ...projectPurchaseLineToBillLine(typedPurchaseLine(), { uid_purchase: P, quantity: 3, from: 0 }) });

/** The update input's `items` element for a grain — what an echo is parsed through. */
function inputElement(grain: LineEditGrain): z.ZodType {
  const root = { order: UpdateOrderInput, invoice: UpdateInvoiceInput, purchase: UpdatePurchaseInput, bill: UpdatePurchaseBillInput }[grain];
  // deno-lint-ignore no-explicit-any
  const unwrap = (n: any): any => {
    while (n && !n._zod.def.shape && n._zod.def.type !== "array") n = n._zod.def.innerType ?? n._zod.def.in ?? n._zod.def.schema;
    return n;
  };
  const items = unwrap(unwrap(root)._zod.def.shape.items);
  return items._zod.def.element;
}
/** A stored row as a client echoes it: parsed through its grain's input, unknown keys stripped. */
const isRecord = (v: unknown): v is LineLike => typeof v === "object" && v !== null && !Array.isArray(v);
const echo = (grain: LineEditGrain, row: LineLike): LineLike => {
  const out: unknown = inputElement(grain).parse(row);
  assert(isRecord(out), `${grain}: an echo parses to an object`);
  return out;
};

// ── The key sets (C10, ruling 197) ─────────────────────────────────

Deno.test("lineEditKeys: read off the schemas, per input ARM — input keys in, derived money and identity out, units_from server-owned", () => {
  for (const grain of LINE_EDIT_GRAINS) {
    const { compared, serverOwned } = lineEditKeys(grain);
    const arms = Object.keys(compared);
    assert(arms.includes("rental") && arms.includes("sale"), `${grain}: the arm walk reached ${arms}`);
    for (const [type, keys] of Object.entries(compared).filter(([t]) => isLineItemType(t))) {
      assert(keys.length > 8, `${grain}/${type}: the input walk reached ${keys.length} keys`);
      for (const k of ["quantity", "type", "price.stated_cents", "price.discount.rate", "price.rates", "uid_tracking_category"]) {
        assert(keys.includes(k), `${grain}/${type} compares ${k}`);
      }
      for (const k of ["price.subtotal_cents", "price.total_cents", "price.taxes", "price.counts", "price.discount.amount_cents", "uid", "path"]) {
        assert(!keys.includes(k), `${grain}/${type} must not compare ${k}`);
      }
    }
    // The bill's move pointer is server-owned too (ruling 204 Q6); the payable
    // grains read the purchase AND the bill stored schemas, so both carry it.
    const want = lineEditSide(grain) === "payable" ? ["path_source_item", "units_from"] : ["units_from"];
    assertEquals(serverOwned, want, `${grain}: the server-owned keys`);
  }
  assert(lineEditKeys("order").compared.rental.includes("ledger_account"));
  assert(lineEditKeys("bill").compared.sale.includes("ledger_account"));
  // Per arm, and that is load-bearing: a Buy line's input takes no `name` (the
  // writer derives it), a service line's does.
  assert(!lineEditKeys("purchase").compared.sale.includes("name"));
  assert(lineEditKeys("purchase").compared.service.includes("name"));
});

// ── The echo invariant (S7, ruling 193) ────────────────────────────

const ECHO_ROWS: Record<LineEditGrain, () => LineLike[]> = {
  order: () => [
    orderLine(),
    orderLine({ stated: 2500, discount: { rate: 10, type: "percent", amount_cents: 250 } }),
    { ...orderLine(), uid_tax_class_override: "TaxC1assOverr1deAAAA" },
  ],
  invoice: () => [
    invoiceLine(),
    { ...invoiceLine({ stated: 2500, discount: { rate: 10, type: "percent", amount_cents: 250 } }), units_from: 1 },
  ],
  purchase: () => [purchaseLine(), purchaseLine({ uid_tax_class_override: null })],
  bill: () => [billLine()],
};

Deno.test("echo: sending a stored row straight back changes nothing and refuses nothing, every grain and kind (ruling 193)", () => {
  let stripped = 0;
  for (const grain of LINE_EDIT_GRAINS) {
    for (const stored of ECHO_ROWS[grain]()) {
      const echoed = echo(grain, stored);
      if (JSON.stringify(echoed) !== JSON.stringify(stored)) stripped++;
      assertEquals(diffLine(grain, stored, echoed).fields, [], `${grain}: an echo is no change`);
      const applied = applyLineEdit(grain, stored, diffLine(grain, stored, echoed), CTX);
      assert(applied.ok && applied.line === stored, `${grain}: an empty change returns the stored row itself`);
    }
  }
  // Non-vacuity: the echo really is a different object shape (the input strips
  // keys a client may not send), so "no change" is a comparison, not identity.
  assert(stripped > 0, "every echo was byte-identical: the property would pass without diffLine");
});

Deno.test("echo companion: the same rows with ONE real edit are a change — the property can fail", () => {
  for (const grain of LINE_EDIT_GRAINS) {
    for (const stored of ECHO_ROWS[grain]()) {
      const edited = { ...echo(grain, stored), quantity: Number(stored.quantity) + 1 };
      assertEquals(diffLine(grain, stored, edited).fields.map((f) => f.key), ["quantity"], grain);
    }
  }
  // And derived money a client sends (its optimistic recompute) is not one.
  const stored = orderLine();
  assert(isRecord(stored.price));
  const optimistic = { ...stored, price: { ...stored.price, subtotal_cents: 1, total_cents: 1, taxes: [{ uid: "x" }] } };
  assertEquals(diffLine("order", stored, optimistic).fields, []);
});

// ── applyLineEdit ──────────────────────────────────────────────────

/** Apply `submitted` over `stored` for `grain`, asserting it is accepted. */
function edit(grain: LineEditGrain, stored: LineLike, submitted: LineLike): LineLike {
  const r = applyLineEdit(grain, stored, diffLine(grain, stored, submitted), CTX);
  assert(r.ok, JSON.stringify(!r.ok && r.refusals));
  return r.line;
}
// An echoed (input) discount carries terms only, so its cents are optional.
type PriceView = LineLike & { discount: { amount_cents?: number } | null };
const isPriceView = (p: unknown): p is PriceView =>
  isRecord(p) && (p.discount === null || isRecord(p.discount));
const priceOf = (row: LineLike): PriceView => {
  assert(isPriceView(row.price), "a line's price carries a discount that is null or an object");
  return row.price;
};

Deno.test("applyLineEdit: a STATED line's quantity edit keeps its total and restates its cents (D7), except on a purchase (342)", () => {
  const stored = orderLine({ stated: 1000, discount: { rate: 10, type: "percent", amount_cents: 100 } });
  const out = edit("order", stored, { ...echo("order", stored), quantity: 4 });
  assertEquals(priceOf(out).stated_cents, 1000, "stated means stated");
  assertEquals(priceOf(out).discount?.amount_cents, 100);
  // A flat discount is per unit, so its cents move with the quantity: $1 × 4.
  const flat = orderLine({ stated: 1000, discount: { rate: 1, type: "flat", amount_cents: 300 } });
  assertEquals(priceOf(edit("order", flat, { ...echo("order", flat), quantity: 4 })).discount?.amount_cents, 400);
  const billed = billLine();
  assertEquals(edit("bill", billed, { ...echo("bill", billed), quantity: 5 }).amount_cents, 3000, "a bill states what the supplier charges");
});

/** A Buy of `quantity` for `cents`, undiscounted. */
const buy = (quantity: number, cents: number) =>
  purchaseLine({ quantity, amount_cents: cents, price: { ...typedPurchaseLine().price, stated_cents: cents, discount: null } });

Deno.test("ruling 342: a purchase line's total follows its quantity — $100 for 10, cut to 6, is $60", () => {
  const ten = buy(10, 10_000);
  const six = edit("purchase", ten, { ...echo("purchase", ten), quantity: 6 });
  assertEquals([priceOf(six).stated_cents, six.amount_cents], [6_000, 6_000]);
  const back = edit("purchase", six, { ...echo("purchase", six), quantity: 10 });
  assertEquals(back.amount_cents, 10_000, "and back");
  // A total stated with the quantity wins.
  const said = edit("purchase", ten, { ...echo("purchase", ten), quantity: 6, price: { ...priceOf(echo("purchase", ten)), stated_cents: 7_000 } });
  assertEquals(said.amount_cents, 7_000);
  // A percent discount is re-applied to the new gross.
  const off = purchaseLine({ quantity: 10, amount_cents: 9_000, price: { ...typedPurchaseLine().price, stated_cents: 10_000, discount: { rate: 10, type: "percent", amount_cents: 1_000 } } });
  const cut = edit("purchase", off, { ...echo("purchase", off), quantity: 6 });
  assertEquals([priceOf(cut).stated_cents, priceOf(cut).discount?.amount_cents, cut.amount_cents], [6_000, 600, 5_400]);
});

Deno.test("ruling 289: a received Buy keeps its unit cost; its quantity still moves at it", () => {
  const ten = buy(10, 10_000);
  const row = echo("purchase", ten);
  const at = (received: number, submitted: LineLike, grain: LineEditGrain = "purchase", stored = ten) => {
    const r = applyLineEdit(grain, stored, diffLine(grain, stored, submitted), { ...CTX, receivedAt: () => received });
    return r.ok ? r.line.amount_cents : r.refusals.map((x) => `${x.code} ${x.path.join(".")}`);
  };
  const stating = (cents: number, quantity = 10) => ({ ...row, quantity, price: { ...priceOf(row), stated_cents: cents } });
  assertEquals(at(8, { ...row, quantity: 6 }), 6_000, "below what was received, at the same cost");
  assertEquals(at(8, stating(6_000, 6)), 6_000, "the manager sends the scaled total it computed");
  assertEquals(at(8, stating(9_000)), ["unit_cost_locked price.stated_cents"]);
  assertEquals(at(8, stating(10_000, 6)), 6_000, "an echoed total is no statement, so it scales");
  assertEquals(at(8, stating(7_000, 6)), ["unit_cost_locked price.stated_cents"]);
  assertEquals(at(8, { ...row, price: { ...priceOf(row), discount: { rate: 10, type: "percent" } } }), ["unit_cost_locked price.discount"]);
  assertEquals(at(0, stating(9_000)), 9_000, "nothing received yet");
});

Deno.test("applyLineEdit: the kind switches — stating a total on a rate line, and clearing it back to its rates", () => {
  const rate = orderLine({ discount: { rate: 10, type: "percent", amount_cents: 300 } });
  const stated = edit("order", rate, { ...echo("order", rate), price: { ...priceOf(echo("order", rate)), stated_cents: 2000 } });
  assertEquals(priceOf(stated).stated_cents, 2000);
  assertEquals(priceOf(stated).discount?.amount_cents, 200, "the switch is a rate event on the new gross");
  const back = edit("order", stated, { ...echo("order", stated), price: { ...priceOf(echo("order", stated)), stated_cents: null } });
  assertEquals(priceOf(back).stated_cents, null, "a rate line states no gross: `null`, never dropped (ruling 204)");
  assertEquals(priceOf(back).discount?.amount_cents, 300, "the formula's money: 3 × $10.00 at 10%");
});

Deno.test("applyLineEdit: refusals land on the row's field (rulings 195, 197; the uncounted row; no money input)", () => {
  const codes = (grain: LineEditGrain, stored: LineLike, submitted: LineLike) => {
    const r = applyLineEdit(grain, stored, diffLine(grain, stored, submitted), CTX);
    return r.ok ? [] : r.refusals.map((x) => `${x.code} ${x.path.join(".")}`);
  };
  // 195: a discount larger than the gross, on a stated line and on a rate line.
  const stated = orderLine({ stated: 1000 });
  assertEquals(codes("order", stated, { ...echo("order", stated), price: { ...priceOf(echo("order", stated)), discount: { rate: 5, type: "flat" } } }), [
    "discount_exceeds_gross price.discount.rate",
  ]);
  const rate = orderLine();
  assertEquals(codes("order", rate, { ...echo("order", rate), price: { ...priceOf(echo("order", rate)), discount: { rate: 50, type: "flat" } } }), [
    "discount_exceeds_gross price.discount.rate",
  ]);
  // 197: a server-owned key.
  const part = { ...invoiceLine(), units_from: 1 };
  assertEquals(codes("invoice", part, { ...echo("invoice", part), units_from: 2 }), ["server_owned units_from"]);
  // An uncounted payable kit header takes no account and no money.
  const header = purchaseLine({ ledger_account: null });
  assertEquals(codes("purchase", header, { ...echo("purchase", header), ledger_account: 1999 }), ["uncounted_row ledger_account"]);
  // A flat line cleared of its gross with no rates has no money input.
  const bought = purchaseLine();
  assertEquals(codes("purchase", bought, { ...echo("purchase", bought), price: { ...priceOf(echo("purchase", bought)), stated_cents: null } }), [
    "no_money_input price.stated_cents",
  ]);
  // 205: a counted row's account may not be cleared.
  assertEquals(codes("order", rate, { ...echo("order", rate), ledger_account: null }), ["account_required ledger_account"]);
  // The vocabulary is closed and every code above is in it.
  assertEquals([...LINE_EDIT_REFUSALS].sort(), ["account_required", "discount_exceeds_gross", "no_money_input", "server_owned", "uncounted_row", "unit_cost_locked"]);
});

Deno.test("applyLineEdit: a cleared account is REFUSED on both sides, never reset; a cleared category still resets (ruling 205, withdrawing 196)", () => {
  const refused = (grain: LineEditGrain, stored: LineLike, key: "ledger_account") => {
    const r = applyLineEdit(grain, stored, diffLine(grain, stored, { ...echo(grain, stored), [key]: null }), CTX);
    return r.ok ? `reset to ${r.line[key]}` : r.refusals.map((x) => `${x.code} ${x.path.join(".")}`).join();
  };
  // Every billing grain, receivable and payable: no server fills an account.
  assertEquals(refused("order", { ...orderLine(), ledger_account: 4140 }, "ledger_account"), "account_required ledger_account");
  assertEquals(refused("invoice", invoiceLine(), "ledger_account"), "account_required ledger_account");
  assertEquals(refused("purchase", purchaseLine(), "ledger_account"), "account_required ledger_account");
  assertEquals(refused("bill", billLine(), "ledger_account"), "account_required ledger_account");
  // A custom line that has no product is refused too (no side default either).
  const custom = { ...orderLine(), uid: "custom-0b9e2f4a-0000-4000-8000-000000000009", ledger_account: 4140 };
  assertEquals(refused("order", custom, "ledger_account"), "account_required ledger_account");
  // Choosing an account is still an edit, on both sides.
  assertEquals(edit("order", custom, { ...echo("order", custom), ledger_account: 4800 }).ledger_account, 4800);
  assertEquals(edit("purchase", purchaseLine(), { ...echo("purchase", purchaseLine()), ledger_account: 1400 }).ledger_account, 1400);
  // An uncounted kit header keeps its own rule: its `null` is the header mark, not a clear.
  const header = purchaseLine({ ledger_account: null });
  assert(applyLineEdit("purchase", header, diffLine("purchase", header, echo("purchase", header)), CTX).ok);
  // The tracking category is NOT the account: a clear still resets to the product's (S15's own text).
  const tracked = { ...orderLine(), uid_tracking_category: "trackcat000000000002" };
  assertEquals(edit("order", tracked, { ...echo("order", tracked), uid_tracking_category: null }).uid_tracking_category, "trackcat000000000001");
});

Deno.test("a receivable line states its account, a custom line included — stored and input, order and invoice", () => {
  const CUSTOM = "custom-0b9e2f4a-0000-4000-8000-000000000009";
  const issuePaths = (schema: z.ZodType, row: LineLike) => {
    const r = schema.safeParse(row);
    return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
  };
  const cases: [string, z.ZodType, () => LineLike, LineEditGrain | null][] = [
    ["stored order line", OrderDocLineItem, () => orderLine(), null],
    ["stored invoice line", InvoiceDocLineItem, () => invoiceLine(), null],
    ["order input", inputElement("order"), () => echo("order", orderLine()), "order"],
    ["invoice input", inputElement("invoice"), () => echo("invoice", invoiceLine()), "invoice"],
  ];
  for (const [label, schema, row] of cases) {
    // Control: the base row parses, so a failure below is the refine's.
    assertEquals(issuePaths(schema, row()), [], `${label}: the base row parses`);
    assertEquals(issuePaths(schema, { ...row(), ledger_account: null }), ["ledger_account"], `${label}: a product line with no account`);
    assertEquals(issuePaths(schema, { ...row(), uid: CUSTOM, ledger_account: null }), ["ledger_account"], `${label}: a custom line with no account`);
    assertEquals(issuePaths(schema, { ...row(), uid: CUSTOM, ledger_account: 4800 }), [], `${label}: a custom line may state 4800`);
  }
});

// ── diffItems (ruling 192) ─────────────────────────────────────────

Deno.test("diffItems: pairs through pairItemsAcrossRebuild — a line under a renamed group still pairs; adds and removals reported", () => {
  const G1 = "0b6c3a51-6c1a-4f0e-9a51-6f1f2b9d0a02";
  const G2 = "0b6c3a51-6c1a-4f0e-9a51-6f1f2b9d0a03";
  const row = (uid: string, path: string[]): LineLike & { uid: string; path: string[]; type: string } => ({ ...typedOrderLine(), uid, path });
  const div = (uid: string, path: string[], type: string): LineLike & { uid: string; path: string[]; type: string } => ({ uid, path, type, name: uid });
  const stored = [div(D, [D], "destination"), div(G1, [D, G1], "group"), row(LIGHT, [D, G1, LIGHT]), row("prodGone000000000000", [D, G1, "prodGone000000000000"])];
  const submitted = [div(D, [D], "destination"), div(G2, [D, G2], "group"), { ...row(LIGHT, [D, G2, LIGHT]), quantity: 9 }, row("prodNew0000000000000", [D, G2, "prodNew0000000000000"])];
  const out = diffItems("order", stored, submitted);
  assertEquals(out.paired.map((p) => [p.stored.path.join("/"), p.change.fields.map((f) => f.key)]), [[`${D}/${G1}/${LIGHT}`, ["quantity"]]]);
  assertEquals(out.added.map((r) => r.uid), ["prodNew0000000000000"]);
  assertEquals(out.removed.map((r) => r.uid), ["prodGone000000000000"]);
});

// ── The property sweeps (step 1's proof) ───────────────────────────

/** A small deterministic PRNG, so a failure reproduces. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

Deno.test("sweep: parts cut by partOf sum EXACTLY to the line, both kinds × both sides' row shapes — and per-part rounding does not", () => {
  const r = rng(189);
  const wrong = { stated: 0, rate: 0 };
  const exercised = { stated: 0, rate: 0, receivable: 0, payable: 0 };
  for (let i = 0; i < 20_000; i++) {
    const q = 2 + Math.floor(r() * 10);
    const kind = r() < 0.5 ? "stated" as const : "rate" as const;
    const side = r() < 0.5 ? "receivable" as const : "payable" as const;
    const terms = r() < 0.7 ? { type: "percent" as const, rate: Math.round(r() * 3000) / 100 } : null;
    const gross = 1 + Math.floor(r() * 500_000);
    const rate = 1 + Math.floor(r() * 50_000);
    const priceBase = kind === "stated"
      ? { rates: [], counts: [], stated_cents: gross, discount: terms && applyDiscountTerms(gross, q, terms).discount }
      : { rates: [{ rate_key: "day", amount_cents: rate }], counts: [{ rate_key: "day", num: 1 + Math.floor(r() * 9), den: 1 + Math.floor(r() * 5) }], discount: terms && { ...terms, amount_cents: 0 } };
    const line: Parameters<typeof partOf>[0] = { quantity: q, ...(side === "payable" ? { amount_cents: 0 } : {}), price: priceBase };
    exercised[kind]++;
    exercised[side]++;
    const whole = partOf(line, 0, q);
    let gross_ = 0, cents = 0, net = 0, naive = 0;
    let at = 0;
    while (at < q) {
      const next = Math.min(q, at + 1 + Math.floor(r() * 3));
      const part = partOf(line, at, next);
      gross_ += part.stated_cents;
      cents += part.discount?.amount_cents ?? 0;
      net += part.amount_cents;
      // The wrong form: each part priced on its own, from 0, rounded on its own.
      naive += partOf(line, 0, next - at).amount_cents;
      at = next;
    }
    assertEquals([gross_, cents, net], [whole.stated_cents, whole.discount?.amount_cents ?? 0, whole.amount_cents]);
    if (naive !== whole.amount_cents) wrong[kind]++;
  }
  // Every arm reached, and the companion bites on EACH kind (reported per arm).
  for (const [arm, n] of Object.entries(exercised)) assert(n > 4000, `arm ${arm} exercised only ${n} times`);
  assert(wrong.stated > 0, "per-part rounding never disagreed on a STATED line: the corpus does not discriminate");
  assert(wrong.rate > 0, "per-part rounding never disagreed on a RATE line: the corpus does not discriminate");
});

Deno.test("sweep: a STATED line's quantity edit keeps its total on an order and follows the units on a purchase — and re-deriving from a per-unit price does not", () => {
  const r = rng(1890);
  let wrong = 0;
  for (let i = 0; i < 5_000; i++) {
    const q = 1 + Math.floor(r() * 12);
    const q2 = 1 + Math.floor(r() * 12);
    const gross = 1 + Math.floor(r() * 200_000);
    const terms = r() < 0.5 ? { type: "percent" as const, rate: Math.round(r() * 3000) / 100 } : null;
    const grain: LineEditGrain = r() < 0.5 ? "order" : "purchase";
    const discount = terms && applyDiscountTerms(gross, q, terms).discount;
    const stored = grain === "order"
      ? orderLine({ quantity: q, stated: gross, discount })
      : purchaseLine({ quantity: q, amount_cents: gross - (discount?.amount_cents ?? 0), price: { ...typedPurchaseLine().price, stated_cents: gross, discount } });
    const out = edit(grain, stored, { ...echo(grain, stored), quantity: q2 });
    // Half-up on the exact quotient, by remainder rather than by the implementation's identity.
    const [whole, rest] = [Math.floor((gross * q2) / q), (gross * q2) % q];
    const want = grain === "order" ? gross : 2 * rest >= q ? whole + 1 : whole;
    assertEquals(priceOf(out).stated_cents, want);
    const expected = applyDiscountTerms(want, q2, terms);
    assertEquals(priceOf(out).discount?.amount_cents ?? 0, expected.discount?.amount_cents ?? 0);
    if (grain === "purchase") assertEquals(out.amount_cents, expected.amount_cents);
    // The wrong form: the total re-derived from a per-unit price at the new count.
    if (q2 !== q && Math.round((gross * q2) / q) !== gross) wrong++;
  }
  assert(wrong > 0, "the per-unit re-derivation never disagreed: the corpus does not discriminate");
});

Deno.test("partOf reads a stated line's STORED cents, not a re-applied rate (D7) — a companion to the sweep above", () => {
  // 10% of $10.00 is 100¢, but the line stores 101¢: the parts slice 101.
  const line = { quantity: 3, price: { rates: [], counts: [], stated_cents: 1000, discount: { rate: 10, type: "percent" as const, amount_cents: 101 } } };
  assertEquals([0, 1, 2].map((k) => partOf(line, k, k + 1).discount?.amount_cents).reduce((a, b) => a! + b!, 0), 101);
  assertNotEquals(applyDiscountTerms(1000, 3, { rate: 10, type: "percent" }).discount?.amount_cents, 101);
});

// ── Ruling 204: a row states EVERY key — the drop-one-key property (F4.9) ──────

/**
 * The checker: every key of a VALID row (and every key of its `price`), deleted
 * one at a time, must be refused with issues at exactly that key's path. Returns
 * the keys whose deletion was NOT refused that way — empty means the row's
 * shape states every key.
 *
 * ⚠️ The rows come from the shared seeds (`./helpers/lines.ts`), which state
 * every key by construction, so the rows themselves prove nothing about the
 * schema; the DELETION is the assertion, which is why the seeds may be used here.
 */
function keysNotRequired(schema: z.ZodType, row: Record<string, unknown>, allowed: ReadonlySet<string> = new Set()): string[] {
  const control = schema.safeParse(row);
  if (!control.success) return [`<control row does not parse: ${control.error.issues.map((i) => i.path.join(".")).join(", ")}>`];
  const misses: string[] = [];
  const tryDrop = (keyPath: string[], dropped: Record<string, unknown>) => {
    const key = keyPath.join(".");
    if (allowed.has(key)) return;
    const r = schema.safeParse(dropped);
    const paths = r.success ? [] : [...new Set(r.error.issues.map((i) => i.path.join(".")))];
    if (paths.length !== 1 || paths[0] !== key) misses.push(`${key} → ${r.success ? "accepted" : JSON.stringify(paths)}`);
  };
  for (const key of Object.keys(row)) {
    const { [key]: _dropped, ...rest } = row;
    tryDrop([key], rest);
  }
  const price = row.price;
  if (isRecord(price)) {
    for (const key of Object.keys(price)) {
      const { [key]: _dropped, ...rest } = price;
      tryDrop(["price", key], { ...row, price: rest });
    }
  }
  return misses;
}

/** Keys a row may still omit, each for a reason ruling 204 states. */
const STILL_OPTIONAL: ReadonlySet<string> = new Set([
  // DERIVED: absence means "this writer does not author it" (F4.5).
  "price.taxes_base",
]);

Deno.test("ruling 204: every key of every line arm is REQUIRED — drop any one and the parse names exactly it", async (t) => {
  const arms: Array<[string, z.ZodType, Record<string, unknown>]> = [
    // stored rows
    ["order line", OrderDocLineItem, { ...seededOrderLine() }],
    ["invoice line", InvoiceDocLineItem, { ...seededInvoiceLine() }],
    ["fulfillment line", FulfillmentLineItem, { ...fulfillmentLine() }],
    ["receipt line", PurchaseReceiptLineItem, { ...receiptLine() }],
    ["AR credit line", CreditNoteDocLineItem, { ...creditNoteLine() }],
    ["purchase sale", PurchaseSaleItemSchema, { ...payableLine("sale") }],
    ["purchase rental", PurchaseRentalItemSchema, { ...payableLine("rental") }],
    ["purchase service", PurchaseServiceItemSchema, { ...payableLine("service") }],
    ["purchase replacement", PurchaseReplacementItemSchema, { ...payableLine("replacement") }],
    ["bill sale/rental", PurchaseDocumentProductItemSchema, { ...billProductLine() }],
    ["bill service", PurchaseDocumentServiceItemSchema, { ...billServiceLine() }],
    ["bill replacement", PurchaseDocumentReplacementItemSchema, { ...billReplacementLine() }],
    ["billing destination divider", InvoiceDocDestinationItem, { ...billingDestinationDivider() }],
    // input rows
    ["order line input", OrderItemLine, { ...orderLineInput() }],
    ["invoice line input", InvoiceItemInputLine, { ...invoiceLineInput() }],
    ["fulfillment line input", FulfillmentItemInputLine, { ...fulfillmentLineInput() }],
    ["purchase sale input", PurchaseRowInput, { ...purchaseLineInput("sale") }],
    ["purchase rental input", PurchaseRowInput, { ...purchaseLineInput("rental") }],
    ["purchase service input", PurchaseRowInput, { ...purchaseLineInput("service") }],
    ["purchase replacement input", PurchaseRowInput, { ...purchaseLineInput("replacement") }],
    ["bill sale input", PurchaseBillRowInput, { ...billProductLineInput("sale") }],
    ["bill service input", PurchaseBillRowInput, { ...billServiceLineInput() }],
    ["bill replacement input", PurchaseBillRowInput, { ...billReplacementLineInput() }],
    ["order destination divider input", OrderItemDestination, { uid: D, type: "destination", name: "", description: "", path: [D] }],
    ["order group divider input", OrderItemGroup, { uid: D, type: "group", name: "G", description: "", path: [D] }],
    ["invoice destination divider input", InvoiceItemInputDestination, { uid: D, type: "destination", name: "", description: "", path: [D], path_extension_for: null }],
    ["invoice group divider input", InvoiceItemInputGroup, { uid: D, type: "group", name: "G", description: "", path: [D] }],
    ["invoice order divider input", InvoiceItemInputOrder, { uid: O, type: "order", name: "", description: "", path: [O] }],
    ["purchase destination divider input", PurchaseRowInput, { ...purchaseDividerInput("destination") }],
    ["purchase group divider input", PurchaseRowInput, { ...purchaseDividerInput("group") }],
    ["bill purchase divider input", PurchaseBillRowInput, { type: "purchase", uid: P, path: [P], name: "PO-1" }],
    ["bill destination divider input", PurchaseBillRowInput, { type: "destination", uid: D, path: [P, D], name: "", path_extension_for: null }],
    ["bill group divider input", PurchaseBillRowInput, { type: "group", uid: D, path: [P, D], name: "G" }],
  ];
  for (const [label, schema, row] of arms) {
    await t.step(label, () => {
      assertEquals(keysNotRequired(schema, row, STILL_OPTIONAL), [], `${label}: these keys may be omitted`);
    });
  }
  // Non-vacuity: the walk reached the keys ruling 204 is about.
  const invoiceKeys = Object.keys(seededInvoiceLine());
  for (const k of ["units_from", "path_source_item", "out_of_service", "exchanged_for", "substituted_for", "quantity_per_parent", "crms_id"]) {
    assert(invoiceKeys.includes(k), `the invoice seed states ${k}`);
  }
});

Deno.test("ruling 204 control: the checker FAILS a key relaxed to `.optional().default([])` — it can see a miss", () => {
  const planted = z.strictObject({ uid: z.string(), list: z.array(z.string()).optional().default([]) });
  assertEquals(keysNotRequired(planted, { uid: "x", list: [] }), ["list → accepted"]);
  const strict = z.strictObject({ uid: z.string(), list: z.array(z.string()) });
  assertEquals(keysNotRequired(strict, { uid: "x", list: [] }), [], "and passes the same key required");
});
