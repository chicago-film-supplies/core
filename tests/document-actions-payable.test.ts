/**
 * The one action catalog on the PAYABLE side (`src/utils/document-actions.ts`;
 * one-document-model F15). Each pre-F15 payable scenario, stated against the
 * role functions through the thin adapters below, which map argument SHAPES only.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import * as cat from "../src/utils/document-actions.ts";
import { DocumentActionRefusal } from "../src/utils/document-actions.ts";
import { deriveInvoiceStatus } from "../src/utils/invoices.ts";
import { billLineCreditMoney, billLineCreditParts, purchaseBillingFold } from "../src/utils/purchase-documents.ts";
import { billingNamesLine } from "../src/utils/quantityAccounting.ts";
import { billedNetAP } from "./helpers/account.ts";
import { sliceSubstitutedFor } from "../src/utils/substitutions.ts";
import type { InitiatorLineCustody } from "../src/utils/journal.ts";
import type { PurchaseBill, PurchaseCredit, PurchaseDestination, PurchaseDocumentItem, PurchaseItem } from "../src/schemas/mod.ts";
import { priceFormulaRefOf } from "../src/utils/price-formulas.ts";
import { FIXED, VISION } from "./helpers/formulas.ts";
import { loose } from "./helpers/lines.ts";
import type { PricingFormulas } from "../src/utils/price-formulas.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";
import { asCreditRows, payablePrice, withPayableMoney } from "./helpers/payable.ts";

/** The purchase every fixture bill bills (one-document-model Phase 3). */
const PU = "testpurch10000000000";
const FIXED_PRICE = payablePrice(0, { formula: priceFormulaRefOf(FIXED) });
// A TIME-shaped line: refused by the schemas until one-document-model Phase 3,
// still read by the ruleset's time branches, which these cases keep covered.
const TIME_PRICE = {
  ...payablePrice(0, { formula: priceFormulaRefOf(VISION) }),
  rates: [{ rate_key: "month", amount_cents: 15750 }, { rate_key: "week", amount_cents: 4500 }],
};

// `billed: n` is a FIXTURE key, not a stored one: what a line has billed is the
// billing fold over its bills (ruling 42), so `billedBills` turns it into a live
// bill billing `n` units at the line's path.
const buy = (o: Record<string, unknown> = {}) => loose<PurchaseActionItem>({
  type: "sale", uid: "b", path: ["b"], quantity: 3, price: FIXED_PRICE, ...o,
});
const subrent = (o: Record<string, unknown> = {}) => loose<PurchaseActionItem>({
  type: "rental", uid: "s", path: ["s"], quantity: 2, price: FIXED_PRICE, ...o,
});
const charge = (o: Record<string, unknown> = {}) => loose<PurchaseActionItem>({
  type: "service", uid: "c", path: ["c"], quantity: 2, price: FIXED_PRICE, ...o,
});
const timeCharge = (o: Record<string, unknown> = {}) => charge({ price: TIME_PRICE, ...o });

/** One live bill billing each fixture line's `billed` units at its path; none when nothing is billed. */
const billedBills = (items: readonly { type?: string; path?: string[]; billed?: number }[]): PurchaseBill[] => {
  const lines = items
    .filter((i) => (i.billed ?? 0) > 0 && i.path !== undefined)
    .map((i): [string, number] => [i.path!.join("/"), i.billed!]);
  return lines.length === 0 ? [] : [voidBill("billed", lines)];
};
/** The billing fold over the fixture lines' `billed` units, plus any extra documents. */
const foldOf = (items: PurchaseActionItem[], bills: PurchaseBill[] = billedBills(items), credits: PurchaseCredit[] = []) =>
  purchaseBillingFold({ uid_purchase: PU, purchase_items: items, bills, credits });

/** The instant offers are asked at, and a window that ends before and after it. */
const NOW = "2026-11-11T12:00:00.000-06:00";
const BEFORE = "2026-11-01T00:00:00.000-05:00";
/** A pair answering every fixture line's `path[0]` (the fixtures carry no dividers), its window ending at `end`. */
const pairFor = (uid: string, end: string | null = null) =>
  loose<PurchaseDestination>({ uid, dates: { collection_end: end, charge_windows: end === null ? null : [{ start: BEFORE, end }] } });
/** Row custody (C8): what each fixture line has received and returned, by path. */
type Got = Record<string, { received: number; returned?: number }>;
const custodyOf = (got: Got): Map<string, InitiatorLineCustody> =>
  new Map(Object.entries(got).map(([k, v]) => [k, { received: v.received, returned: v.returned ?? 0 }]));
const ctx = (got: Got = {}, extra: Partial<PurchaseOfferContext> = {}): PurchaseOfferContext =>
  ({ custody: custodyOf(got), now: NOW, bills: [], credits: [], ...extra });
const NONE = { received: 0, returned: 0 };

const po = (
  items: PurchaseActionItem[],
  status: "draft" | "quoted" | "committed" | "active" | "complete" | "canceled" = "active",
  query_by_bills: string[] = [],
  windowEnd: string | null = null,
) => ({ uid: PU, status, items, query_by_bills, destinations: items.map((i) => pairFor(i.path[0], windowEnd)) });
/** Offers on a purchase with row custody `got`, its lines' `billed` units billed by one live bill. */
const offersOf = (purchase: ReturnType<typeof po>, got: Got = {}, extra: Partial<PurchaseOfferContext> = {}) =>
  purchaseActionsFor(purchase, ctx(got, { bills: billedBills(purchase.items), ...extra }));
const keys = (offers: { key: string }[]) => offers.map((o) => o.key);
const offer = (offers: ReturnType<typeof purchaseActionsFor>, key: string) => offers.find((o) => o.key === key);

// ── adapters onto the catalog ────────────────────────────────────────

const InvoiceActionRefusal = DocumentActionRefusal;
const ACCOUNTING = { formulas: new Map([[FIXED.uid, FIXED], [VISION.uid, VISION]]) satisfies PricingFormulas, holidays: [] };
type PurchaseActionItem = { type: "sale" | "rental" | "service" | "replacement"; uid: string; path: string[]; quantity: number; price: unknown };
interface PurchaseOfferContext {
  custody: Map<string, InitiatorLineCustody>;
  now: string;
  bills: PurchaseBill[];
  credits: PurchaseCredit[];
}
type OldPurchase = { uid: string; status: "draft" | "quoted" | "committed" | "active" | "complete" | "canceled"; items: readonly { type?: string; path?: string[]; billed?: number }[]; destinations: readonly unknown[] };
const initiatorCtx = (c: PurchaseOfferContext): cat.InitiatorOfferContext<"payable"> => ({
  billing: c.bills, credits: c.credits, accounting: ACCOUNTING, custody: c.custody, now: c.now, replacement_units: 0, on_request_units: 0,
});
const asPurchase = (p: OldPurchase) => loose<cat.InitiatorOfferDocuments["payable"]>({ number: 1, ...p });
const purchaseActionsFor = (p: OldPurchase, c: PurchaseOfferContext) => cat.initiatorActionsFor("payable", asPurchase(p), initiatorCtx(c));
const assertPurchaseAction = (p: OldPurchase, c: PurchaseOfferContext, request: cat.InitiatorActionRequest) =>
  cat.assertInitiatorAction("payable", asPurchase(p), initiatorCtx(c), request);
/** `create_billing`'s line for `path`, as `bill_item` used to be offered (ruling 114). */
const billLine = (offers: cat.DocumentActionOffer[], path: string) =>
  offers.find((o) => o.action === "create_billing")?.bill_lines?.find((l) => l.path.join("/") === path);

/** The old per-purchase bill context, as the catalog's initiators and credits. */
interface OldBillContext {
  per_purchase: { uid_purchase: string; purchase: { items: readonly unknown[] }; bills: PurchaseBill[]; credits: PurchaseCredit[] }[];
  xero_sync_status?: cat.BillingOfferContext<"payable">["xero_sync_status"];
}
const initiatorsOf = (c: OldBillContext): cat.OfferInitiatorDocuments<"payable">[] =>
  c.per_purchase.map((p) => ({ initiator: loose<cat.InitiatorOfferDocuments["payable"]>({ uid: p.uid_purchase, items: p.purchase.items }), billing: p.bills, credits: p.credits }));
const creditsOf = (c: OldBillContext) => c.per_purchase.flatMap((p) => p.credits);
const asBill = (b: PurchaseBill) => loose<cat.BillingOfferDocuments["payable"]>({ ...b, xero_id: b.xero_id ?? null });
/** A live closure row on a closed $0 bill: what `reverse_settlement` reverses (ruling 115). */
const closureRows = (b: PurchaseBill) => (b.totals.closure_count ?? 0) > 0 ? [{ uid: "closure", type: "closure" as const, reverses: null, xero_id: null }] : [];
const purchaseBillActionsFor = (b: PurchaseBill, c: OldBillContext) =>
  cat.billingActionsFor("payable", asBill(b), {
    settlements: closureRows(b), credits: creditsOf(c), initiators: initiatorsOf(c), xero_sync_status: c.xero_sync_status ?? "not_applicable",
  });
const purchaseBillVoidRefusal = (b: PurchaseBill, c: OldBillContext) => cat.voidRefusal("payable", asBill(b), creditsOf(c), initiatorsOf(c));
const purchaseBillPushRefusal = (b: PurchaseBill, status: cat.BillingOfferContext<"payable">["xero_sync_status"]) => cat.pushRefusal("payable", asBill(b), status);
const creditableBillLines = (b: PurchaseBill, c: OldBillContext) =>
  cat.creditableLines("payable", asBill(b), { credits: creditsOf(c), initiators: initiatorsOf(c) })
    .map(({ billed_time: _t, unit_time: _u, ...line }) => line);
const asRequested = (b: PurchaseBill, lines: readonly { path_billing_item: readonly string[]; quantity: number }[]) =>
  lines.map((l) => ({ name: l.path_billing_item.join("/"), quantity: l.quantity, uid_billing: b.uid, path_billing_item: l.path_billing_item }));
const purchaseBillCreditRefusal = (b: PurchaseBill, c: OldBillContext, lines: readonly { path_billing_item: readonly string[]; quantity: number }[]) =>
  cat.creditRefusal("payable", asBill(b), { credits: creditsOf(c), initiators: initiatorsOf(c) }, asRequested(b, lines));
type OldBillRequest =
  | { action: "void"; context: OldBillContext }
  | { action: "close" }
  | { action: "push_to_xero"; status: cat.BillingOfferContext<"payable">["xero_sync_status"] }
  | { action: "allocate_credit"; amount_cents: number }
  | { action: "add_credit"; context: OldBillContext; lines: readonly { path_billing_item: readonly string[]; quantity: number }[] };
function assertPurchaseBillAction(b: PurchaseBill, r: OldBillRequest): void {
  const bill = asBill(b);
  switch (r.action) {
    case "void":
      return cat.assertBillingAction("payable", bill, { action: "void", credits: creditsOf(r.context), initiators: initiatorsOf(r.context) });
    case "push_to_xero":
      return cat.assertBillingAction("payable", bill, { action: "push_to_xero", xero_sync_status: r.status });
    case "add_credit":
      return cat.assertBillingAction("payable", bill, { action: "add_credit", lines: asRequested(b, r.lines), credits: creditsOf(r.context), initiators: initiatorsOf(r.context) });
    default:
      return cat.assertBillingAction("payable", bill, r);
  }
}

// The gaps and side-only entries are cells of `ACTION_OFFER_CELLS`; their one
// shrink-only baseline is `tests/sided.test.ts`.

Deno.test("purchaseItemTouched: custody, a bill, and a time line a bill names — billed is the fold (ruling 42)", () => {
  // A line with a formula is touched exactly when the catalog no longer offers a basis change.
  const touched = (item: PurchaseActionItem, custody = NONE) =>
    offer(offersOf(po([item]), { [item.path[0]]: custody }), `change_basis:${item.path.join("/")}`) === undefined;
  assert(!touched(buy()));
  assert(touched(buy(), { received: 1, returned: 0 }));
  assert(touched(buy({ billed: 1 })));
  assert(touched(subrent(), { received: 1, returned: 1 }));
  assert(!touched(timeCharge()));
  assert(touched(timeCharge({ billed: 1 })), "a time line a live bill names is touched");
});

Deno.test("purchaseItemTouched: a line whose bill was voided but whose credit stands is touched (ruling 102, the account's named)", () => {
  const line = buy();
  const voided = voidBill("v", [["b", 2]], { voided_at: mockTimestamp });
  const touched = (credits: PurchaseCredit[]) => offer(offersOf(po([line]), {}, { bills: [voided], credits }), "change_basis:b") === undefined;
  assert(!touched([]), "a voided bill alone names nothing");
  assert(touched([voidCredit([["b", 1]])]), "a live reversing credit names the line");
  assert(!touched([voidCredit([["b", 1]], "void")]), "a void credit names nothing");
});

Deno.test("the fold names a line: a voided bill names nothing; another purchase's lines are not this one's", () => {
  // A bill line sits at `[purchase uid, ...its purchase line's path]` (one-document-model Phase 3).
  const lines = [charge(), charge({ uid: "d", path: ["d"] })];
  const line = loose<PurchaseDocumentItem>({ type: "service", path: [PU, "c"], quantity: 1, amount_cents: 100, price: FIXED_PRICE });
  const moved = loose<PurchaseDocumentItem>({ type: "service", path: [PU, "x"], path_source_item: ["d"], quantity: 1, amount_cents: 100, price: FIXED_PRICE });
  const elsewhere = loose<PurchaseDocumentItem>({ type: "service", path: ["OtherPurchase0000000", "c"], quantity: 1, amount_cents: 100, price: FIXED_PRICE });
  const divider = loose<PurchaseDocumentItem>({ type: "purchase", uid: PU, path: [PU] });
  const named = (bills: PurchaseBill[]) => {
    const fold = foldOf(lines, bills);
    return ["c", "d"].filter((k) => billingNamesLine(fold.byPath.get(k)));
  };
  assertEquals(named([{ ...voidBill("a", []), items: [divider, line, moved, elsewhere] }]), ["c", "d"]);
  assertEquals(named([{ ...voidBill("a", [], { voided_at: mockTimestamp }), items: [divider, line] }]), []);
});

Deno.test("ruling 340: a purchase never offers Close, however much is still to arrive", () => {
  for (const status of ["draft", "quoted", "committed", "active", "complete", "canceled"] as const) {
    for (const received of [0, 1, 3]) {
      const keys = offersOf(po([buy(), subrent(), charge()], status), { b: { received } }).map((o) => o.key);
      assertEquals(keys.filter((k) => k.startsWith("close")), [], `${status} ${received}`);
    }
  }
});

Deno.test("add_bill: any purchase that is not canceled, fully billed included (owner, 2026-11-05)", () => {
  assert(offer(offersOf(po([buy({ billed: 3 })], "complete"), { b: { received: 3 } }), "create_billing"));
  assertEquals(offer(offersOf(po([buy()], "canceled")), "create_billing"), undefined);
});

Deno.test("add_credit: a billed line, or any bill, which reaches a time-only purchase", () => {
  assertEquals(offer(offersOf(po([timeCharge()])), "add_credit"), undefined);
  assert(offer(offersOf(po([buy({ billed: 1 })])), "add_credit"));
  // Read off the billing documents the context carries, never `query_by_bills` (F15: one input per fact).
  assert(offer(offersOf(po([timeCharge()]), {}, { bills: [voidBill("bill1", [])] }), "add_credit"));
});

Deno.test("create_billing lines: a flat line's remaining units; an over-billed line offers none", () => {
  // Ruling 114: `bill_item` retired into `create_billing`'s lines.
  assertEquals(billLine(offersOf(po([buy({ billed: 1 })])), "b")?.max_quantity, 2);
  assertEquals(billLine(offersOf(po([buy({ billed: 4 })])), "b"), undefined);
  assertEquals(billLine(offersOf(po([buy()], "canceled")), "b"), undefined);
});

Deno.test("credit_overbilling (payable, ruling 119): offered on an over-billed purchase, its note naming the bill row; not otherwise", () => {
  // Billed 4 of 3: one unit over-billed on the live bill's row.
  const over = po([buy({ billed: 4 })]);
  assert(offer(offersOf(over), "credit_overbilling"), "an over-billed purchase is offered the credit");
  const bills = billedBills(over.items);
  const ctxOver = initiatorCtx(ctx({}, { bills }));
  // The offer the api's guard rebuilds: one note per bill, its line naming the bill row and the over-billed units.
  const notes = cat.buildOverbillingCreditsFor("payable", asPurchase(over), ctxOver).notes;
  assertEquals(notes.map((n) => [n.uid_billing, n.lines.map((l) => [l.path_billing_item, l.quantity])]), [["billed", [[[PU, "b"], 1]]]]);
  // The api asserts the same rule.
  cat.assertInitiatorAction("payable", asPurchase(over), ctxOver, { action: "credit_overbilling" });
  // Exactly billed, billed short, and canceled-but-unbilled: nothing over-billed, nothing offered.
  for (const p of [po([buy({ billed: 3 })]), po([buy({ billed: 1 })]), po([buy()], "canceled")]) {
    assertEquals(offer(offersOf(p), "credit_overbilling"), undefined);
    assertThrows(() => cat.assertInitiatorAction("payable", asPurchase(p), initiatorCtx(ctx({}, { bills: billedBills(p.items) })), { action: "credit_overbilling" }), DocumentActionRefusal);
  }
});

Deno.test("create_billing lines: a time line offers its open units — nothing is metered until Phase 3", () => {
  const line = subrent({ uid: "t", path: ["t"], price: TIME_PRICE, quantity: 1 });
  assertEquals(billLine(offersOf(po([line]), { t: { received: 1, returned: 1 } }), "t")?.max_quantity, 1);
});

Deno.test("change_basis: only an untouched line; remove_item: every line (rulings 229, 323)", () => {
  assertEquals(keys(offersOf(po([timeCharge()]))).filter((k) => /remove|basis/.test(k)), ["remove_item:c", "change_basis:c"]);
  const billed = offersOf(po([timeCharge({ billed: 1 })]));
  assertEquals(keys(billed).filter((k) => /remove|basis/.test(k)), ["remove_item:c"]);
  // A received line and a billed one may be removed: the receipt row stays, and the bill keeps its line.
  assert(offer(offersOf(po([buy({ billed: 2 })]), { b: { received: 2 } }), "remove_item:b"));
});

/** A bill for the void rules: pushed, live and unsettled unless told otherwise. Its lines are `[path, quantity]`. */
const voidBill = (
  uid: string,
  lines: [string, number][],
  o: Partial<PurchaseBill> & { totals_over?: Partial<PurchaseBill["totals"]> } = {},
) => {
  const { totals_over, ...rest } = o;
  return loose<PurchaseBill>({
    uid,
    number: 7,
    status: o.voided_at !== undefined || (totals_over?.amount_void_cents ?? 0) !== 0 ? "void" : "issued",
    origin: "pushed",
    xero_document: "invoice",
    items: lines.map(([path, quantity]) => ({ type: "sale", path: [PU, path], quantity, amount_cents: 100 * quantity, price: FIXED_PRICE })),
    totals: { total_cents: 1000, amount_paid_cents: 0, amount_credited_cents: 0, amount_void_cents: 0, amount_due_cents: 1000, ...totals_over },
    ...rest,
  });
};
const voidCredit = (lines: [string, number][], status: PurchaseCredit["status"] = "issued") =>
  loose<PurchaseCredit>({ status, items: asCreditRows(lines.map(([path, quantity]) => ({ type: "sale", path: [PU, path], quantity, amount_cents: 100 * quantity, price: FIXED_PRICE }))) });
const noDocuments = { per_purchase: [{ uid_purchase: PU, purchase: { items: [] }, bills: [], credits: [] }] };
const asLines = (...items: PurchaseActionItem[]) => items.map((i) => loose<PurchaseItem>(i));

Deno.test("purchaseBillActionsFor: a live ACCPAY with money due, capped at what is due", () => {
  const bill = (due: number, o: Partial<PurchaseBill["totals"]> = {}, xero_document: PurchaseBill["xero_document"] = "invoice") =>
    voidBill("b", [], { xero_document, totals_over: { amount_due_cents: due, ...o } });
  const allocations = (b: PurchaseBill) => purchaseBillActionsFor(b, noDocuments).filter((a) => a.action === "allocate_credit");
  assertEquals(allocations(bill(400)), [{ key: "allocate_credit", action: "allocate_credit", max_cents: 400 }]);
  assertEquals(allocations(bill(0)), []);
  assertEquals(allocations(bill(1000, { amount_void_cents: 1000 })), [], "voided, though a stale due reads money owed");
  assertEquals(allocations(bill(400, {}, "bank_transaction")), [], "a card payment is born paid");
});

Deno.test("purchaseBillVoidRefusal: one row per reason, and the offer follows it", () => {
  const items = asLines(buy());
  const ctx = (bills: PurchaseBill[], credits: PurchaseCredit[] = []) => ({ per_purchase: [{ uid_purchase: PU, purchase: { items }, bills, credits }] });
  const refuse = (b: PurchaseBill, c: ReturnType<typeof ctx>, reason: string) => {
    assertEquals(purchaseBillVoidRefusal(b, c)?.includes(reason), true, purchaseBillVoidRefusal(b, c) ?? "no refusal");
    assertEquals(purchaseBillActionsFor(b, c).some((a) => a.action === "void"), false);
  };
  const allow = (b: PurchaseBill, c: ReturnType<typeof ctx>) => {
    assertEquals(purchaseBillVoidRefusal(b, c), null);
    assertEquals(purchaseBillActionsFor(b, c).filter((a) => a.action === "void"), [{ key: "void", action: "void" }]);
  };

  const live = voidBill("a", [["b", 5]]);
  allow(live, ctx([live]));
  const free = voidBill("a", [["b", 5]], { totals_over: { total_cents: 0, amount_due_cents: 0 } });
  allow(free, ctx([free]));

  const stamped = voidBill("a", [["b", 5]], { voided_at: mockTimestamp });
  refuse(stamped, ctx([stamped]), "cannot be voided");
  const annulled = voidBill("a", [["b", 5]], { totals_over: { amount_void_cents: 1000, amount_due_cents: 0 } });
  refuse(annulled, ctx([annulled]), "cannot be voided");

  const linked = voidBill("a", [["b", 5]], { origin: "linked", xero_id: "x" });
  refuse(linked, ctx([linked]), "linked");
  const paid = voidBill("a", [["b", 5]], { totals_over: { amount_paid_cents: 1, amount_due_cents: 999 } });
  refuse(paid, ctx([paid]), "payments or credits");
  const credited = voidBill("a", [["b", 5]], { totals_over: { amount_credited_cents: 1, amount_due_cents: 999 } });
  refuse(credited, ctx([credited]), "payments or credits");
});

Deno.test("purchaseBillVoidRefusal: refused only when the void leaves a credit with no bill under it", () => {
  const items = asLines(buy(), buy({ uid: "other", path: ["other"] }));
  const a = voidBill("a", [["b", 5]]);
  const b = voidBill("b", [["b", 5]]);
  const refused = (bills: PurchaseBill[], credits: PurchaseCredit[]) =>
    purchaseBillVoidRefusal(a, { per_purchase: [{ uid_purchase: PU, purchase: { items }, bills, credits }] })?.includes("void the supplier credit first") === true;

  assertEquals(refused([a], [voidCredit([["b", 2]])]), true, "bill 5, credit 2, nothing else billed: net −2");
  assertEquals(refused([a, b], [voidCredit([["b", 2]])]), false, "the other bill still covers it: net 3");
  assertEquals(refused([a, b], [voidCredit([["b", 5]])]), false, "exactly covered: net 0 is not negative");
  assertEquals(refused([a, b], [voidCredit([["b", 6]])]), true, "the other bill covers only 5 of 6");
  assertEquals(refused([a], [voidCredit([["b", 2]], "void")]), false, "a void credit is not subtracted");
  assertEquals(refused([a, { ...b, status: "void" as const, voided_at: mockTimestamp }], [voidCredit([["b", 2]])]), true, "a void bill covers nothing");
  assertEquals(refused([a], [voidCredit([["other", 2]])]), false, "a line stranded already, which this bill does not name, is not its problem");
  assertEquals(
    purchaseBillVoidRefusal(a, { per_purchase: [{ uid_purchase: PU, purchase: { items }, bills: [], credits: [voidCredit([["b", 2]])] }] })?.includes("void the supplier credit first"),
    true,
    "the bill itself need not be in the list",
  );
});

Deno.test("purchaseBillVoidRefusal: a time line counts nothing, so its credit refuses nothing", () => {
  const bill = voidBill("a", [["c", 5]]);
  assertEquals(
    purchaseBillVoidRefusal(bill, { per_purchase: [{ uid_purchase: PU, purchase: { items: asLines(timeCharge()) }, bills: [bill], credits: [voidCredit([["c", 2]])] }] }),
    null,
  );
});

Deno.test("supplier credit: void only while nothing has drawn on it, read off its journal (F15)", () => {
  const credit = (status: "issued" | "applied" | "void", remaining: number) =>
    ({ uid: "pc", status, remaining_credit_cents: remaining });
  const keysOf = (c: cat.CreditOfferDocuments["payable"], allocations: cat.OfferCreditRow[]) =>
    cat.creditActionsFor("payable", c, { allocations, target: null }).map((o) => o.key);
  // The payable twin of AR's rule: no live allocation, no live refund; an
  // operator records a supplier's cash refund as on AR.
  assertEquals(keysOf(credit("issued", 1000), []), ["void_credit", "allocate_credit", "record_refund"]);
  assertEquals(keysOf(credit("issued", 999), [{ uid: "a", type: "credit", reverses: null, xero_id: null }]), ["allocate_credit", "record_refund"]);
  assertEquals(
    keysOf(credit("issued", 1000), [{ uid: "a", type: "credit", reverses: null, xero_id: null }, { uid: "r", type: "credit_reversal", reverses: "a", xero_id: null }]),
    ["void_credit", "allocate_credit", "record_refund"],
  );
  assertEquals(keysOf(credit("issued", 999), [{ uid: "a", type: "refund", reverses: null, xero_id: null }]), ["allocate_credit", "record_refund", "reverse_settlement:a"]);
  assertEquals(keysOf(credit("void", 1000), []), []);
  cat.assertCreditAction("payable", credit("issued", 1000), { action: "record_refund", amount_cents: 1000 });
  assertThrows(
    () => cat.assertCreditAction("payable", credit("issued", 1000), { action: "record_refund", amount_cents: 1001 }),
    DocumentActionRefusal,
    "exceeds",
  );
});

Deno.test("a supplier credit is used on any bill under the same Xero contact, and on no other", () => {
  const credit: cat.CreditOfferDocuments["payable"] = { uid: "pc", status: "issued", remaining_credit_cents: 500 };
  const target = (credit: string | null, billing: string | null): cat.AllocationTargets["payable"] => ({
    status: "issued", totals: { amount_due_cents: 300 }, xero_document: "invoice", xero_contacts: { credit, billing },
  });
  const offered = (to: cat.AllocationTargets["payable"]) => cat.creditActionsFor("payable", credit, { allocations: [], target: to }).filter((o) => o.action === "allocate_credit");
  const assertAllocation = (to: cat.AllocationTargets["payable"]) => cat.assertCreditAction("payable", credit, { action: "allocate_credit", amount_cents: 300, target: to });
  // Which organization either document names is not asked: two departments may share the contact.
  assertEquals(offered(target("contact-1", "contact-1")), [{ key: "allocate_credit", action: "allocate_credit", max_cents: 300 }]);
  assertAllocation(target("contact-1", "contact-1"));
  for (const [c, b] of [["contact-1", "contact-2"], ["contact-1", null], [null, "contact-1"], [null, null]] as const) {
    assertEquals(offered(target(c, b)), []);
    assertThrows(() => assertAllocation(target(c, b)), DocumentActionRefusal, "not on the same counterparty");
  }

  // Neither stored document carries a contact, so a caller that did not read them does not compile.
  // @ts-expect-error `xero_contacts` is missing
  const unread: cat.AllocationTargets["payable"] = { status: "issued", totals: { amount_due_cents: 300 }, xero_document: "invoice" };
  assertEquals(offered(unread), [], "and it fails closed");
});

Deno.test("deriveInvoiceStatus reads a bill as it reads an invoice: every member, off the totals", () => {
  const status = (total_cents: number, paid: number, credited: number, closure_count = 0, stored: "issued" | "void" = "issued") =>
    deriveInvoiceStatus({
      status: stored,
      totals: { total_cents, amount_paid_cents: paid, amount_credited_cents: credited, amount_void_cents: 0, closure_count },
    });
  assertEquals(status(1000, 0, 0), "issued");
  assertEquals(status(0, 0, 0), "issued", "an unclosed $0 bill, whatever Xero says");
  assertEquals(status(0, 0, 0, 1), "paid", "closed by an operator");
  assertEquals(status(1000, 400, 0), "part_paid");
  assertEquals(status(1000, 0, 400), "part_paid");
  assertEquals(status(1000, 1000, 0), "paid");
  assertEquals(status(1000, 600, 400), "paid", "money was paid, so credit does not name it");
  assertEquals(status(1000, 1200, 0), "paid", "an overpayment from Xero is a fact");
  assertEquals(status(1000, 0, 1000), "credited");
  assertEquals(status(1000, 600, 0, 0, "void"), "void", "void is an explicit move");
  assertEquals(status(1000, -100, 0), "issued", "a net-negative bucket is not part paid");
});

Deno.test("purchaseBillPushRefusal: one row per reason, and the offer follows it", () => {
  const pushes = (b: PurchaseBill, status?: "in_sync" | "out_of_sync" | "unknown" | "not_applicable") =>
    purchaseBillActionsFor(b, { ...noDocuments, xero_sync_status: status }).filter((a) => a.action === "push_to_xero");
  const refuse = (b: PurchaseBill, reason: string) => {
    assertEquals(purchaseBillPushRefusal(b, "out_of_sync")?.includes(reason), true, purchaseBillPushRefusal(b, "out_of_sync") ?? "no refusal");
    assertEquals(pushes(b, "out_of_sync"), []);
  };

  const live = voidBill("a", []);
  for (const status of ["out_of_sync", "unknown"] as const) {
    assertEquals(purchaseBillPushRefusal(live, status), null);
    assertEquals(pushes(live, status), [{ key: "push_to_xero", action: "push_to_xero" }]);
  }
  assertEquals(purchaseBillPushRefusal(live, "in_sync")?.includes("in_sync with Xero"), true);
  assertEquals(pushes(live, "in_sync"), []);
  assertEquals(pushes(live), [], "no status given, no offer");

  refuse(voidBill("a", [], { totals_over: { amount_void_cents: 1000, amount_due_cents: 0 } }), "not pushed to Xero");
  // A linked bill may be pushed while unpaid, as a pushed one; a settled one may not.
  assertEquals(purchaseBillPushRefusal(voidBill("a", [], { origin: "linked" }), "out_of_sync"), null);
  refuse(voidBill("a", [], { origin: "linked", totals_over: { amount_paid_cents: 1000, amount_due_cents: 0 } }), "linked");

  // A settled bill may ask: Xero takes its tracking, and the task answers the rest.
  for (const settled of [{ amount_paid_cents: 1, amount_due_cents: 999 }, { amount_credited_cents: 1, amount_due_cents: 999 }]) {
    const bill = voidBill("a", [], { totals_over: settled });
    assertEquals(purchaseBillPushRefusal(bill, "out_of_sync"), null);
    assertEquals(pushes(bill, "out_of_sync"), [{ key: "push_to_xero", action: "push_to_xero" }]);
  }
});

Deno.test("purchaseActionsFor: a divider row is no line — it offers nothing and changes no offer (one-document-model Phase 3)", () => {
  const divider = { type: "destination" as const };
  // No bill: a bill must hang on the purchase's divider skeleton, which this
  // path-less fixture divider has none of (the fold would read it unaligned).
  const lines = [buy(), timeCharge()];
  const withDivider = { ...po(lines), items: [divider, ...lines] };
  assertEquals(purchaseActionsFor(withDivider, ctx({}, { bills: [] })), offersOf(po(lines)));
});

Deno.test("a $0 bill offers Mark Paid until it is closed, then the closure's reversal (ruling 115); the assert follows the offer", () => {
  const zero = (closure_count = 0) =>
    voidBill("a", [], { totals_over: { total_cents: 0, amount_due_cents: 0, closure_count } });
  const has = (b: PurchaseBill, key: string) => purchaseBillActionsFor(b, noDocuments).some((o) => o.key === key);
  assert(has(zero(), "close"));
  assert(!has(zero(), "reverse_settlement:closure"));
  assert(!has(zero(1), "close"), "already closed");
  assert(has(zero(1), "reverse_settlement:closure"), "un-closed by reversing its closure row, as an invoice is");
  assert(!has(voidBill("a", []), "close"), "only a bill totalling $0 closes");
  assertPurchaseBillAction(zero(), { action: "close" });
  assertThrows(() => assertPurchaseBillAction(voidBill("a", []), { action: "close" }), InvoiceActionRefusal, "totalling $0");
  // A payment row is reversed here exactly as an invoice's is (6e-0b3): an
  // operator's unsynced record is reversible, and so is one CFS pushed to Xero
  // (its reversal deletes the Payment there first); one Xero authored is not.
  const unlinked = [{ uid: "p", type: "payment" as const, reverses: null, xero_id: null }];
  cat.assertBillingAction("payable", asBill(zero(1)), { action: "reverse_settlement", uid_settlement: "p", settlements: unlinked });
  const XID = "d2f3c1a0-0000-4000-8000-000000000001";
  const madeInXero = [{ uid: "p", type: "payment" as const, reverses: null, xero_id: XID, origin: "linked" as const }];
  assertThrows(
    () => cat.assertBillingAction("payable", asBill(zero(1)), { action: "reverse_settlement", uid_settlement: "p", settlements: madeInXero }),
    DocumentActionRefusal,
    "made in Xero",
  );
  const pushed = [{ uid: "p", type: "payment" as const, reverses: null, xero_id: XID, origin: "pushed" as const }];
  cat.assertBillingAction("payable", asBill(zero(1)), { action: "reverse_settlement", uid_settlement: "p", settlements: pushed });
  // A card bill's born-paid row carries the SPEND's id (ruling 129). It is
  // undone by voiding the bill, whoever authored it — pushed included.
  const card = asBill(voidBill("a", [], { xero_document: "bank_transaction" }));
  for (const origin of ["pushed", "linked"] as const) {
    assertThrows(
      () =>
        cat.assertBillingAction("payable", card, {
          action: "reverse_settlement",
          uid_settlement: "p",
          settlements: [{ uid: "p", type: "payment", reverses: null, xero_id: XID, origin }],
        }),
      DocumentActionRefusal,
      "voiding the bill",
    );
  }
  const offersFor = (row: cat.OfferSettlement, bill = voidBill("a", [])) =>
    cat.billingActionsFor("payable", asBill(bill), { settlements: [row], credits: [], initiators: [], xero_sync_status: "in_sync" })
      .some((o) => o.action === "reverse_settlement");
  assertEquals(offersFor({ uid: "r", type: "payment", reverses: null, xero_id: null }), true, "an unlinked payment");
  assertEquals(offersFor({ uid: "r", type: "payment", reverses: null, xero_id: "x", origin: "pushed" }), true, "a payment CFS pushed");
  assertEquals(offersFor({ uid: "r", type: "payment", reverses: null, xero_id: "x", origin: "linked" }), false, "a payment made in Xero");
  assertEquals(offersFor({ uid: "r", type: "payment", reverses: null, xero_id: "x" }), false, "a linked payment with no origin fails closed");
  assertEquals(
    offersFor({ uid: "r", type: "payment", reverses: null, xero_id: "x", origin: "pushed" }, voidBill("a", [], { xero_document: "bank_transaction" })),
    false,
    "a card bill's payment",
  );
  assertEquals(offersFor({ uid: "r", type: "credit", reverses: null, xero_id: null }), true, "an allocation");
});

Deno.test("supplier credit: a refund is reversed from the credit while CFS authored it (pushed or unsynced), never once Xero did", () => {
  const credit = { uid: "pc", status: "issued" as const, remaining_credit_cents: 0 };
  const refund = (o: Partial<cat.OfferCreditRow> = {}): cat.OfferCreditRow => ({ uid: "r", type: "refund", reverses: null, xero_id: null, ...o });
  const offered = (rows: cat.OfferCreditRow[]) =>
    cat.creditActionsFor("payable", credit, { allocations: rows, target: null }).filter((o) => o.action === "reverse_settlement").map((o) => o.key);
  assertEquals(offered([refund()]), ["reverse_settlement:r"], "unsynced");
  assertEquals(offered([refund({ xero_id: "x", origin: "pushed" })]), ["reverse_settlement:r"], "pushed");
  assertEquals(offered([refund({ xero_id: "x", origin: "linked" })]), [], "made in Xero");
  assertEquals(offered([refund(), { uid: "rr", type: "refund_reversal", reverses: "r", xero_id: null }]), [], "already reversed");
  assertEquals(offered([{ uid: "a", type: "credit", reverses: null, xero_id: null }]), [], "an allocation is reversed from its bill");
  const assertReverse = (rows: cat.OfferCreditRow[], uid = "r") =>
    cat.assertCreditAction("payable", credit, { action: "reverse_settlement", uid_settlement: uid, settlements: rows });
  assertReverse([refund({ xero_id: "x", origin: "pushed" })]);
  assertThrows(() => assertReverse([refund({ xero_id: "x", origin: "linked" })]), DocumentActionRefusal, "made in Xero");
  assertThrows(() => assertReverse([{ uid: "a", type: "credit", reverses: null, xero_id: null }], "a"), DocumentActionRefusal, "reverse it from there");
  assertThrows(() => assertReverse([], "r"), DocumentActionRefusal, "not on this");
});

Deno.test("assertPurchaseBillAction: allocate caps at what is due; void reads the shared refusal", () => {
  const bill = voidBill("a", [], { totals_over: { amount_due_cents: 400 } });
  assertPurchaseBillAction(bill, { action: "allocate_credit", amount_cents: 400 });
  assertThrows(() => assertPurchaseBillAction(bill, { action: "allocate_credit", amount_cents: 401 }), InvoiceActionRefusal, "exceeds");
  assertThrows(() => assertPurchaseBillAction(bill, { action: "allocate_credit", amount_cents: 0 }), InvoiceActionRefusal);
  const linked = voidBill("a", [], { origin: "linked", xero_id: "x" });
  assertThrows(() => assertPurchaseBillAction(linked, { action: "void", context: noDocuments }), InvoiceActionRefusal, "linked");
});

Deno.test("the credit and initiator asserts refuse what is not offered, and allow what is", () => {
  const credit = {
    status: "issued" as const,
    totals: { subtotal_cents: 10, subtotal_discounted_cents: 10, discount_amount_cents: 0, taxes: [], total_cents: 10 },
    remaining_credit_cents: 10,
  };
  const pc = loose<cat.CreditOfferDocuments["payable"]>({ uid: "pc", ...credit });
  cat.assertCreditAction("payable", pc, { action: "void_credit", allocations: [] });
  assertThrows(() => cat.assertCreditAction("payable", pc, { action: "void_credit", allocations: [{ uid: "a", type: "credit", reverses: null, xero_id: null }] }), InvoiceActionRefusal, "live allocation");
  assertThrows(() => cat.assertCreditAction("payable", { ...pc, status: "void" }, { action: "void_credit", allocations: [] }), InvoiceActionRefusal, "void");
  assertPurchaseAction(po([timeCharge()]), ctx(), { action: "change_basis", path: ["c"] });
  assertThrows(
    () => assertPurchaseAction(po([timeCharge()]), ctx({}, { bills: billedBills([timeCharge({ billed: 1 })]) }), { action: "change_basis", path: ["c"] }),
    InvoiceActionRefusal,
    "change_basis",
  );
});

// ── add_credit from a bill's lines (one-document-model 6d, rulings 21–23) ──

/** A bill line or a credit line at `[PU, ...rel]`, $1.00 a unit unless told otherwise. */
const row = (rel: string[], quantity: number, o: Record<string, unknown> = {}) =>
  loose<PurchaseDocumentItem>(withPayableMoney({ type: "sale", uid: rel.at(-1), path: [PU, ...rel], quantity, amount_cents: 100 * quantity, price: FIXED_PRICE, ledger_account: 1400, ...o }));
const bill6d = (uid: string, items: PurchaseDocumentItem[], o: Partial<PurchaseBill> = {}) =>
  ({ ...voidBill(uid, []), items, ...o });
const credit6d = (items: PurchaseDocumentItem[], status: PurchaseCredit["status"] = "issued") =>
  loose<PurchaseCredit>({ status, items: asCreditRows(items) });
/** A whole-unit credit line naming bill `uidBill`'s line at `[PU, ...rel]`, copying its path (counts `[]`, ruling 106). */
const named = (uidBill: string, rel: string[], quantity: number, o: Record<string, unknown> = {}) =>
  row(rel, quantity, { uid_billing: uidBill, path_billing_item: [PU, ...rel], price: { ...FIXED_PRICE, counts: [] }, ...o });
const ctx6d = (bills: PurchaseBill[], credits: PurchaseCredit[] = [], items = asLines(buy({ uid: "x", path: ["x"], quantity: 5 }))) =>
  ({ per_purchase: [{ uid_purchase: PU, purchase: { items }, bills, credits }] });
const unitsAt = (b: PurchaseBill, c: ReturnType<typeof ctx6d>) =>
  Object.fromEntries(creditableBillLines(b, c).map((l) => [l.path.slice(1).join("/"), l.units]));

Deno.test("creditableBillLines: units left per bill line, net of credits naming it (6d)", () => {
  const a = bill6d("A", [row(["x"], 5)]);
  assertEquals(creditableBillLines(a, ctx6d([a])), [{ path: [PU, "x"], uid: "x", billed: 5, units: 5 }], "uncredited");
  assertEquals(unitsAt(a, ctx6d([a], [credit6d([named("A", ["x"], 2)])])), { x: 3 }, "part-credited");
  assertEquals(unitsAt(a, ctx6d([a], [credit6d([named("A", ["x"], 2)], "void")])), { x: 5 }, "a void credit takes nothing");
  assertEquals(unitsAt(a, ctx6d([a], [credit6d([named("A", ["x"], 5)])])), { x: 0 }, "fully credited");
  assertEquals(purchaseBillActionsFor(a, ctx6d([a], [credit6d([named("A", ["x"], 5)])])).some((o) => o.action === "add_credit"), false, "0 left is absent");
  const offered = purchaseBillActionsFor(a, ctx6d([a])).find((o) => o.action === "add_credit");
  assertEquals(offered?.lines?.map(({ billed_time: _t, unit_time: _u, ...l }) => l), [{ path: [PU, "x"], uid: "x", billed: 5, units: 5 }]);
});

Deno.test("creditableBillLines: the per-line cap binds while the pool still has room from another bill (6d item 2)", () => {
  const a = bill6d("A", [row(["x"], 5)]);
  const b = bill6d("B", [row(["x"], 5)]);
  const c = ctx6d([a, b], [credit6d([named("A", ["x"], 5)])]);
  // The pool is 10 − 5 = 5, yet bill A's line has nothing left.
  assertEquals(unitsAt(a, c), { x: 0 });
  assertEquals(unitsAt(b, c), { x: 5 });
  // Arm B in the row's own terms first: a flat row's budget is its units (AR's wording, F15 item 5).
  assertEquals(purchaseBillCreditRefusal(a, c, [{ path_billing_item: [PU, "x"], quantity: 1 }])?.includes("less what is already credited (5)"), true);
  assertThrows(
    () => assertPurchaseBillAction(a, { action: "add_credit", context: c, lines: [{ path_billing_item: [PU, "x"], quantity: 1 }] }),
    InvoiceActionRefusal,
    "already credited",
  );
  assertPurchaseBillAction(b, { action: "add_credit", context: c, lines: [{ path_billing_item: [PU, "x"], quantity: 5 }] });
});

Deno.test("creditableBillLines: a DRAFT bill is not in the credit pool, though it bills (ruling 162)", () => {
  const a = bill6d("A", [row(["x"], 5)]);
  const draft = bill6d("B", [row(["x"], 5)], { status: "draft" });
  // A pool credit of 4: the pool is A's 5 alone, so 1 is left; counted with the draft it would be 6, capped at A's 5.
  const c = ctx6d([a, draft], [credit6d([row(["x"], 4)])]);
  assertEquals(unitsAt(a, c), { x: 1 });
  assertEquals(creditableBillLines(draft, c), [], "a draft offers nothing of its own");
});

Deno.test("add_credit: a purchase billed only by DRAFTS offers no credit (ruling 162)", () => {
  assertEquals(offer(offersOf(po([timeCharge()]), {}, { bills: [voidBill("bill1", [], { status: "draft" })] }), "add_credit"), undefined);
});

Deno.test("creditableBillLines: the pool caps a line too, when a purchase-form credit drew on it (6d)", () => {
  const a = bill6d("A", [row(["x"], 5)]);
  const b = bill6d("B", [row(["x"], 5)]);
  // A credit naming no bill line takes 8 of the pool of 10: 2 left, for either bill.
  const c = ctx6d([a, b], [credit6d([row(["x"], 8)])]);
  assertEquals(unitsAt(a, c), { x: 2 });
  assertEquals(purchaseBillCreditRefusal(a, c, [{ path_billing_item: [PU, "x"], quantity: 2 }]), null);
  assertEquals(purchaseBillCreditRefusal(a, c, [{ path_billing_item: [PU, "x"], quantity: 3 }])?.includes("(2 of 5)"), true);
});

Deno.test("creditableBillLines: a time line and a $0 line are offered (F15 item 5, ruling 118); a kit header, another purchase's line and a bill not live are not", () => {
  const time = row(["t"], 2, { price: { ...TIME_PRICE, counts: [{ rate_key: "week", num: 1, den: 1 }] } });
  const header = row(["k"], 1, { ledger_account: null, amount_cents: 0 });
  const free = row(["z"], 1, { amount_cents: 0 });
  const elsewhere: PurchaseDocumentItem = { ...row(["x"], 1), path: ["otherpurch0000000000", "x"] };
  const a = bill6d("A", [time, header, free, elsewhere, row(["x"], 1)]);
  assertEquals(Object.keys(unitsAt(a, ctx6d([a]))), ["t", "z", "x"]);
  const voided = bill6d("A", [row(["x"], 1)], { status: "void" });
  assertEquals(creditableBillLines(voided, ctx6d([voided])), []);
  assertEquals(purchaseBillCreditRefusal(a, ctx6d([a]), [{ path_billing_item: [PU, "t"], quantity: 1 }]), null, "a time line is creditable, as on AR");
  assertEquals(purchaseBillCreditRefusal(a, ctx6d([a]), [{ path_billing_item: [PU, "k"], quantity: 1 }])?.includes("no line at"), true, "a kit header is refused by name");
});

Deno.test("creditableBillLines: a bill-authored line is creditable, capped by its own join (6d, ruling 23)", () => {
  // `extra` is on no purchase line: its pool is what bills hold at its own path.
  const a = bill6d("A", [row(["x"], 5), row(["extra"], 2, { type: "service", amount_cents: 300 })]);
  assertEquals(unitsAt(a, ctx6d([a])), { x: 5, extra: 2 });
  assertEquals(unitsAt(a, ctx6d([a], [credit6d([named("A", ["extra"], 1, { type: "service" })])])), { x: 5, extra: 1 });
});

Deno.test("creditableBillLines: a substituted kit's component is never offered alone; its root is, a $0 header included (api-cloudrun#1475)", () => {
  // X is a kit: a header over 2 components a unit. Y, its alternate kit, stands in for all 2;
  // the server stamps Y's component with its share of the root's entry.
  const items = asLines(buy({ uid: "k", path: ["k"], quantity: 2 }), buy({ uid: "c", path: ["k", "c"], quantity: 4 }));
  const component = row(["y", "yc"], 4, { quantity_per_parent: 2, substituted_for: [{ path: ["k"], quantity: 4 }] });
  const headerRoot = row(["y"], 2, { ledger_account: null, amount_cents: 0, substituted_for: [{ path: ["k"], quantity: 2 }] });
  const a = bill6d("A", [headerRoot, component]);
  // The $0 header root is offered for its whole subtree; the component is bound to it.
  assertEquals(creditableBillLines(a, ctx6d([a], [], items)), [{ path: [PU, "y"], uid: "y", billed: 2, units: 2, stands_in_for: ["k"] }]);
  assertEquals(
    purchaseBillCreditRefusal(a, ctx6d([a], [], items), [{ path_billing_item: [PU, "y", "yc"], quantity: 1 }])?.includes("no line at"),
    true,
    "a component alone would un-bill X itself by its units",
  );
  // A priced root is offered the same way; its component still is not.
  const pricedRoot = row(["y"], 2, { substituted_for: [{ path: ["k"], quantity: 2 }] });
  const b = bill6d("A", [pricedRoot, component]);
  assertEquals(Object.keys(unitsAt(b, ctx6d([b], [], items))), ["y"]);
  // A substitute kit whose rows carry no money is offered too (ruling 118): a units
  // credit of it still un-bills the units the fold counts.
  const free = bill6d("A", [headerRoot, { ...component, amount_cents: 0 }]);
  assertEquals(creditableBillLines(free, ctx6d([free], [], items)).map((l) => l.uid), ["y"]);
});

Deno.test("billLineCreditParts: a substitute kit's root credit copies its subtree by the bill's ratio, and nets X and its components to 0 (api-cloudrun#1475)", () => {
  // X: a header k (3) over c, 7 a kit (21). Y: a $0 header y (3) over yc, 7 a kit (21), for $1.00,
  // standing in for all of X. A kit's ratio is its quantity_per_parent, so it is whole.
  const items = asLines(buy({ uid: "k", path: ["k"], quantity: 3 }), buy({ uid: "c", path: ["k", "c"], quantity: 21 }));
  const purchaseKeys = new Set(items.map((i) => i.path.join("/")));
  const y = row(["y"], 3, { ledger_account: null, amount_cents: 0, substituted_for: [{ path: ["k"], quantity: 3 }] });
  const yc = row(["y", "yc"], 21, { amount_cents: 100, quantity_per_parent: 7, substituted_for: [{ path: ["k"], quantity: 21 }] });
  const bill = bill6d("A", [y, yc]);
  const credits: PurchaseCredit[] = [];
  const net = (path: string[]) => billedNetAP(path, { uid_purchase: PU, purchase_items: items, bills: [bill], credits });
  // The fold: Y's component money lands on X, its units on X's component.
  assertEquals([net(["k"]), net(["k", "c"]), net(["y", "yc"])], [
    { quantity: 3, amount_cents: 100 },
    { quantity: 21, amount_cents: 0 },
    { quantity: 0, amount_cents: 0 },
  ]);
  // Three credits of one root unit each: yc takes 7 units each, priced first-come over
  // $1.00: 33¢ (7/21 of 100 = 33.33), 34¢ (14/21 → 67, less 33¢), 33¢ (100 − 67).
  const expected = [[7, 33], [7, 34], [7, 33]];
  for (const [i, [units, cents]] of expected.entries()) {
    const parts = billLineCreditParts({ bill, path: [PU, "y"], n: 1, credits, purchaseKeys });
    assertEquals(
      parts.map((p) => [p.line.path.slice(1).join("/"), p.n, p.amount_cents, p.substituted_for]),
      [["y", 1, 0, [{ path: ["k"], quantity: 1 }]], ["y/yc", units, cents, [{ path: ["k"], quantity: units }]]],
      `credit ${i + 1}`,
    );
    credits.push(credit6d(parts.map((p) =>
      named("A", p.line.path.slice(1), p.n, {
        ledger_account: p.line.ledger_account,
        amount_cents: p.amount_cents,
        substituted_for: p.substituted_for,
      })
    )));
  }
  assertEquals([net(["k"]), net(["k", "c"]), net(["y", "yc"])], [
    { quantity: 0, amount_cents: 0 },
    { quantity: 0, amount_cents: 0 },
    { quantity: 0, amount_cents: 0 },
  ]);
  assertEquals(creditableBillLines(bill, { per_purchase: [{ uid_purchase: PU, purchase: { items }, bills: [bill], credits }] })[0].units, 0);
  // A kit is priced from its rows: a stated amount is refused.
  assertThrows(
    () => billLineCreditParts({ bill, path: [PU, "y"], n: 1, credits: [], purchaseKeys, memo_cents: 10 }),
    RangeError,
    "states no amount",
  );
  // An ordinary row is one part, as before.
  const plain = bill6d("B", [row(["x"], 5)]);
  assertEquals(
    billLineCreditParts({ bill: plain, path: [PU, "x"], n: 2, credits: [], purchaseKeys }).map((p) => [p.n, p.amount_cents]),
    [[2, 200]],
  );
});

Deno.test("creditableBillLines: one segment per credit — a substitute's stand-ins for each X, then its own units (6d, owner 2026-11-11)", () => {
  const items = asLines(buy({ uid: "x", path: ["x"], quantity: 5 }));
  // Whole: Y stands in for all 5 of X — one segment, capped by X's pool (5).
  const whole = bill6d("A", [row(["y"], 5, { substituted_for: [{ path: ["x"], quantity: 5 }] })]);
  assertEquals(creditableBillLines(whole, ctx6d([whole])), [{ path: [PU, "y"], uid: "y", billed: 5, units: 5, stands_in_for: ["x"] }]);
  // A credit of 2 copies the row and slices the entries: X's pool falls to 3, and 3 are left.
  const back = credit6d([named("A", ["y"], 2, { substituted_for: [{ path: ["x"], quantity: 2 }] })]);
  assertEquals(unitsAt(whole, ctx6d([whole], [back])), { y: 3 });
  // …and the credit un-bills X itself, by its stand-in units: X's net falls 5 → 3.
  const docs = (credits: PurchaseCredit[]) => ({ uid_purchase: PU, purchase_items: items, bills: [whole], credits });
  assertEquals(billedNetAP(["x"], docs([])).quantity, 5);
  assertEquals(billedNetAP(["x"], docs([back])).quantity, 3);
  // Partial: Y is 5, of which 2 stand in for X. The first credit may take only those 2…
  const partial = bill6d("A", [row(["y"], 5, { substituted_for: [{ path: ["x"], quantity: 2 }] })]);
  assertEquals(creditableBillLines(partial, ctx6d([partial])), [{ path: [PU, "y"], uid: "y", billed: 5, units: 2, stands_in_for: ["x"] }]);
  assertEquals(
    purchaseBillCreditRefusal(partial, ctx6d([partial]), [{ path_billing_item: [PU, "y"], quantity: 3 }])?.includes("stand in for x; credit those first"),
    true,
  );
  // …then, once they are credited, Y's own 3.
  const stands = credit6d([named("A", ["y"], 2, { substituted_for: [{ path: ["x"], quantity: 2 }] })]);
  assertEquals(creditableBillLines(partial, ctx6d([partial], [stands])), [{ path: [PU, "y"], uid: "y", billed: 5, units: 3 }]);
  // A purchase-form credit took 1 of X's pool: the stand-in segment is capped at 1.
  assertEquals(unitsAt(partial, ctx6d([partial], [credit6d([row(["x"], 1)])])), { y: 1 });
  // A spent entry (the purchase no longer carries X) stands in for nothing: the fold counts all 5 at Y's own join.
  assertEquals(unitsAt(partial, ctx6d([partial], [], asLines(buy({ uid: "w", path: ["w"] })))), { y: 5 });
});

Deno.test("creditableBillLines: crediting a substitute segment by segment nets every line's billed money to exactly 0 (6d)", () => {
  // Y: 7 units for $1.01, its first 2 standing in for x1, the next 2 for x2, 3 its own.
  // Odd cents on purpose, so a re-split of a straddling credit would move one.
  const items = asLines(buy({ uid: "x1", path: ["x1"], quantity: 2 }), buy({ uid: "x2", path: ["x2"], quantity: 2 }));
  const entries = [{ path: ["x1"], quantity: 2 }, { path: ["x2"], quantity: 2 }];
  const y = row(["y"], 7, { amount_cents: 101, substituted_for: entries });
  const bill = bill6d("A", [y]);
  const credits: PurchaseCredit[] = [];
  const net = (path: string) => billedNetAP([path], { uid_purchase: PU, purchase_items: items, bills: [bill], credits });
  const billed = { x1: net("x1").amount_cents, x2: net("x2").amount_cents, y: net("y").amount_cents };
  assertEquals(billed.x1 + billed.x2 + billed.y, 101);
  // Each credit takes ALL it is offered — the form's default — priced and sliced as the API will.
  let taken = 0;
  let taken_cents = 0;
  const runs: number[] = [];
  while (taken < 7) {
    const [line] = creditableBillLines(bill, { per_purchase: [{ uid_purchase: PU, purchase: { items }, bills: [bill], credits }] });
    assert(line.units >= 1, `units ${taken + 1}.. are offered`);
    const n = line.units;
    const cents = billLineCreditMoney({ line: { quantity: 7, amount_cents: 101, price: { discount: null, stated_cents: 101 } }, credited: { quantity: taken, amount_cents: taken_cents }, n }).amount_cents;
    const slice = sliceSubstitutedFor(entries, taken, taken + n);
    credits.push(credit6d([named("A", ["y"], n, { amount_cents: cents, ...(slice.length > 0 ? { substituted_for: slice } : {}) })]));
    runs.push(n);
    taken += n;
    taken_cents += cents;
  }
  assertEquals(runs, [2, 2, 3], "one credit per segment");
  assertEquals(taken_cents, 101);
  assertEquals([net("x1"), net("x2"), net("y")], [{ quantity: 0, amount_cents: 0 }, { quantity: 0, amount_cents: 0 }, { quantity: 0, amount_cents: 0 }]);
  assertEquals(creditableBillLines(bill, { per_purchase: [{ uid_purchase: PU, purchase: { items }, bills: [bill], credits }] })[0].units, 0);
});

Deno.test("creditableBillLines: the straddling credit the rule refuses is the one that moves a cent (6d)", () => {
  // Y: 3 units for $1.00, its first unit standing in for X. The bill gives X 33¢, Y's own 67¢.
  const items = asLines(buy({ uid: "x", path: ["x"], quantity: 1 }));
  const bill = bill6d("A", [row(["y"], 3, { amount_cents: 100, substituted_for: [{ path: ["x"], quantity: 1 }] })]);
  const net = (credits: PurchaseCredit[], path: string) =>
    billedNetAP([path], { uid_purchase: PU, purchase_items: items, bills: [bill], credits }).amount_cents;
  assertEquals([net([], "x"), net([], "y")], [33, 67]);
  // Built by hand, a credit of units 1–2 (67¢, one standing in for X) then unit 3 (33¢)
  // leaves X at −1¢ and Y at +1¢: its fold gives X half of 67¢, rounded up.
  const straddle = [
    credit6d([named("A", ["y"], 2, { amount_cents: 67, substituted_for: [{ path: ["x"], quantity: 1 }] })]),
    credit6d([named("A", ["y"], 1, { amount_cents: 33 })]),
  ];
  assertEquals([net(straddle, "x"), net(straddle, "y")], [-1, 1]);
  // The rule refuses that first credit, and the segment-by-segment pair nets both to 0.
  const ctx: OldBillContext = { per_purchase: [{ uid_purchase: PU, purchase: { items }, bills: [bill], credits: [] }] };
  assertEquals(purchaseBillCreditRefusal(bill, ctx, [{ path_billing_item: [PU, "y"], quantity: 2 }])?.includes("credit those first"), true);
  const segmented = [
    credit6d([named("A", ["y"], 1, { amount_cents: 33, substituted_for: [{ path: ["x"], quantity: 1 }] })]),
    credit6d([named("A", ["y"], 2, { amount_cents: 67 })]),
  ];
  assertEquals([net(segmented, "x"), net(segmented, "y")], [0, 0]);
});

Deno.test("issue: an EMPTY draft bill is not offered Issue, and the assert refuses it (api-cloudrun#1536)", () => {
  const ctx = ctx6d([]);
  const issues = (b: PurchaseBill) => purchaseBillActionsFor(b, ctx).some((o) => o.action === "issue");
  const divider = loose<PurchaseDocumentItem>({ uid: PU, type: "purchase", path: [PU] });
  const empty = bill6d("E", [divider], { status: "draft" });
  // A kit header alone posts nothing to Xero, so it holds no line.
  const headerOnly = bill6d("H", [divider, row(["k"], 1, { ledger_account: null })], { status: "draft" });
  const oneLine = bill6d("L", [divider, row(["x"], 1)], { status: "draft" });
  assertEquals([issues(empty), issues(headerOnly), issues(oneLine)], [false, false, true]);
  assertThrows(() => cat.assertBillingAction("payable", asBill(empty), { action: "issue" }), DocumentActionRefusal, "holds no lines");
  cat.assertBillingAction("payable", asBill(oneLine), { action: "issue" });
  // The status arm still decides first: an issued bill with a line is not offered Issue.
  assertEquals(issues(bill6d("I", [divider, row(["x"], 1)])), false);
});

// ── the initiator's billing advisory (ruling 210), payable side ──────

/**
 * A buy line priced at 100¢ a unit, what every fixture bill charges a unit, so a
 * billed line's money agrees with its stated price and only the case that means
 * to raises `stated_money_mismatch`.
 */
const paid = (o: Record<string, unknown> = {}) => {
  const quantity = typeof o.quantity === "number" ? o.quantity : 3;
  return buy({ price: payablePrice(100 * quantity, { formula: priceFormulaRefOf(FIXED) }), ...o, quantity });
};

/** The advisory on a fixture purchase; `null` documents are NOT READ. */
const advise = (
  purchase: OldPurchase,
  o: { bills?: PurchaseBill[] | null; credits?: PurchaseCredit[] | null; accounting?: typeof ACCOUNTING | null; got?: Got } = {},
) =>
  cat.initiatorBillingAdvisory("payable", asPurchase(purchase), {
    billing: o.bills === undefined ? billedBills(purchase.items) : o.bills,
    credits: o.credits === undefined ? [] : o.credits,
    accounting: o.accounting === undefined ? ACCOUNTING : o.accounting,
    custody: custodyOf(o.got ?? {}),
    now: NOW,
  });
const codes = (a: cat.InitiatorBillingAdvisory) => a.computed ? a.findings.map((f) => f.code) : [`not computed: ${a.reason}`];
const pathsOf = (a: cat.InitiatorBillingAdvisory, code: cat.InitiatorAdvisoryCode) =>
  a.computed ? a.findings.find((f) => f.code === code)?.paths ?? [] : [];

Deno.test("advisory (payable): every code's severity is stated once, in the table", () => {
  const all: cat.InitiatorAdvisoryCode[] = [
    "custody_unbilled", "billing_on_canceled", "credits_unkeyed", "line_unbilled",
    "line_overbilled", "stated_money_mismatch", "line_billed_short", "billed_beyond_initiator",
  ];
  assertEquals(Object.keys(cat.INITIATOR_ADVISORY_SEVERITY).sort(), [...all].sort());
});

Deno.test("advisory (payable): unread billing, credits or accounting answer 'not computed', never a figure", () => {
  const p = po([paid({ billed: 1 })]);
  assertEquals(codes(advise(p, { bills: null })), ["not computed: billing_unread"]);
  assertEquals(codes(advise(p, { credits: null })), ["not computed: credits_unread"]);
  assertEquals(codes(advise(p, { accounting: null })), ["not computed: accounting_unread"]);
});

Deno.test("advisory (payable): no live billing — custody moved on a custody line warns; before custody, nothing", () => {
  const p = po([paid(), charge()]);
  const clean = advise(p, { bills: [] });
  assertEquals([codes(clean), clean.computed && clean.severity], [[], null]);
  const moved = advise(p, { bills: [], got: { b: { received: 1 } } });
  assertEquals([codes(moved), pathsOf(moved, "custody_unbilled"), moved.computed && moved.severity], [["custody_unbilled"], [["b"]], "warning"]);
  // A charge moves no custody: a custody entry on it is not "custody moved".
  assertEquals(codes(advise(p, { bills: [], got: { c: { received: 1 } } })), []);
  // Answered without the credits: owing nothing before custody needs none of them.
  assertEquals(codes(advise(p, { bills: [], credits: null, got: { b: { received: 1 } } })), ["custody_unbilled"]);
});

Deno.test("advisory (payable): a void bill is no live billing; a draft is", () => {
  const p = po([paid()]);
  const got = { b: { received: 3 } };
  assertEquals(codes(advise(p, { bills: [voidBill("v", [["b", 3]], { voided_at: mockTimestamp })], got })), ["custody_unbilled"]);
  assertEquals(codes(advise(p, { bills: [voidBill("d", [["b", 3]], { status: "draft" })], got })), []);
});

Deno.test("advisory (payable): a canceled purchase reports only a live bill against it", () => {
  assertEquals(codes(advise(po([paid()], "canceled"), { bills: [], got: { b: { received: 1 } } })), []);
  const billed = advise(po([paid({ billed: 1 })], "canceled"));
  assertEquals(codes(billed), ["billing_on_canceled"]);
  assertEquals(billed.computed && billed.findings[0].documents, ["billed"]);
});

Deno.test("advisory (payable): line codes — unbilled, billed short, over-billed — with their severities", () => {
  const p = po([paid({ uid: "x", path: ["x"], billed: 1 }), paid({ uid: "y", path: ["y"], billed: 4 }), paid({ uid: "z", path: ["z"] })]);
  const a = advise(p);
  assertEquals(codes(a), ["line_unbilled", "line_overbilled", "line_billed_short"]);
  assertEquals([pathsOf(a, "line_unbilled"), pathsOf(a, "line_overbilled"), pathsOf(a, "line_billed_short")], [[["z"]], [["y"]], [["x"]]]);
  assertEquals(a.computed && a.severity, "warning");
  // Info alone: a line billed short is normal in passing.
  const short = advise(po([paid({ billed: 1 })]));
  assertEquals([codes(short), short.computed && short.severity], [["line_billed_short"], "info"]);
  // Fully billed: clean.
  const full = advise(po([paid({ billed: 3 })]));
  assertEquals([codes(full), full.computed && full.severity, full.computed && full.remaining_lines], [[], null, 0]);
});

Deno.test("advisory (payable): a billed row no leg can be named for keeps its DOCUMENT path, beside its bill", () => {
  const p = po([paid({ uid: "x", path: ["x"], quantity: 5 })]);
  const extra = bill6d("A", [row(["x"], 5), row(["w"], 2)]);
  const a = advise(p, { bills: [extra] });
  assertEquals(codes(a), ["billed_beyond_initiator"]);
  const f = a.computed ? a.findings[0] : undefined;
  // The fixture purchase names no single destination, so the row cannot be placed on a
  // leg: it has no initiator-relative path, and keeps its document's (scope divider first).
  assertEquals([f?.paths, f?.documents, f?.rows], [[], ["A"], [{ document_uid: "A", path: [PU, "w"] }]]);
  assertEquals(a.computed && a.severity, "info");
});

Deno.test("advisory (payable): a credit the fold cannot key is reported, never silently netted", () => {
  const p = po([paid({ uid: "x", path: ["x"], quantity: 5 })]);
  const bill = bill6d("A", [row(["x"], 5)]);
  // A credit naming a line bill A does not carry: no row to net it against.
  const stray: PurchaseCredit = { ...credit6d([named("A", ["gone"], 1)]), uid: "cr-stray" };
  const a = advise(p, { bills: [bill], credits: [stray] });
  assertEquals(codes(a).includes("credits_unkeyed"), true);
  assertEquals(a.computed && a.findings.find((f) => f.code === "credits_unkeyed")?.documents, ["cr-stray"]);
});

Deno.test("advisory (payable): remaining_lines > 0 exactly when the catalog offers create_remaining_billing", () => {
  const fixtures: [ReturnType<typeof po>, Got][] = [
    [po([paid()]), {}],
    [po([paid({ billed: 1 })]), {}],
    [po([paid({ billed: 3 })]), {}],
    [po([paid({ billed: 4 })]), {}],
    [po([paid({ uid: "x", path: ["x"], billed: 3 }), paid({ uid: "z", path: ["z"] })]), { z: { received: 1 } }],
    [po([timeCharge({ billed: 1 })]), {}],
    [po([subrent({ billed: 1 })]), { s: { received: 2 } }],
  ];
  for (const [p, got] of fixtures) {
    const a = advise(p, { got });
    const offered = offersOf(p, got).some((o) => o.action === "create_remaining_billing");
    assertEquals(a.computed && (a.remaining_lines ?? 0) > 0, offered, JSON.stringify(p.items));
  }
});

Deno.test("advisory (payable): a stated line billed for other money than its units cost", () => {
  // Stated at $0 for 3, billed 100¢ a unit: what the bill charges is not what the units cost.
  const a = advise(po([buy({ billed: 3 })]));
  assertEquals([codes(a), pathsOf(a, "stated_money_mismatch")], [["stated_money_mismatch"], [["b"]]]);
});
