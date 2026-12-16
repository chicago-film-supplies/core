/**
 * The one freeze judge (billing rulings 280, 299): what an edit of a settled
 * billing document may not change, per class, on both sides.
 */
import { assert, assertEquals, assertNotEquals, assertThrows } from "@std/assert";
import { INVOICE_FIELD_CLASSES, INVOICE_FIELD_FREEZE, INVOICE_STATUS_CONTRACTS, InvoiceStatusEnum, type InvoiceFieldClass, type InvoiceStatusType, type Side, SIDES } from "../src/schemas/mod.ts";
import { assertBillingEdit, billingLineMoneyAgrees, frozenBillingChanges, frozenBillingMessage } from "../src/utils/billing-freeze.ts";
import { DocumentActionRefusal } from "../src/utils/document-actions.ts";
import { type BillingFieldLock, billingFieldLock, invoiceFieldIsFrozen, invoiceHasSettlement, invoiceIsFrozen } from "../src/utils/invoices.ts";
import { invoiceRepriceRefusal } from "../src/utils/price-document.ts";

const ACCOUNT = { receivable: "ledger_account", payable: "ledger_account" } as const;

const line = (side: Side, uid: string, over: Record<string, unknown> = {}) => ({
  uid,
  type: "sale",
  path: ["scope", uid],
  name: uid,
  quantity: 2,
  [ACCOUNT[side]]: 4000,
  uid_tracking_category: "grip",
  price: {
    rates: [{ rate_key: "flat", amount_cents: 500 }],
    subtotal_cents: 1_000, subtotal_discounted_cents: 900, total_cents: 990,
    discount: { rate: 10, type: "percent", amount_cents: 100 },
    taxes: [{ uid: "t", type: "percent", rate: 10, amount_cents: 90 }],
  },
  ...over,
});
const DIVIDER = { uid: "scope", type: "group", path: ["scope"] };
const doc = (side: Side, status: InvoiceStatusType, paid = 0) => ({
  status,
  xero_document: "invoice" as const,
  totals: { amount_paid_cents: paid, amount_credited_cents: 0, amount_void_cents: 0 },
  date: "2026-07-15T00:00:00.000-05:00",
  due_date: null,
  reference: "A",
  subject: "S",
  counterparty: { uid: "who1", name: "Golden" },
  items: [DIVIDER, line(side, "a"), line(side, "b")],
});
const STATES = (side: Side) => ({
  draft: doc(side, "draft"),
  issued: doc(side, "issued"),
  part_paid: doc(side, "part_paid", 400),
  paid: doc(side, "paid", 1_980),
  void: doc(side, "void"),
});
const each = (side: Side, edit: (d: ReturnType<typeof doc>) => object) =>
  Object.fromEntries(Object.entries(STATES(side)).map(([k, d]) => [k, frozenBillingChanges(side, d, edit(d))]));
const settled = (classes: InvoiceFieldClass[], onVoid = classes) => ({ draft: [], issued: [], part_paid: classes, paid: classes, void: onVoid });

for (const side of ["receivable", "payable"] as const) {
  Deno.test(`299 ${side}: the settled header refuses the date (an invoice its counterparty too), and takes its text`, () => {
    assertEquals(each(side, () => ({ counterparty: { uid: "who2" }, date: "2026-07-16T00:00:00.000-05:00" })), settled(side === "receivable" ? ["counterparty", "date"] : ["date"], ["counterparty", "date"]));
    assertEquals(each(side, () => ({ reference: "B", subject: "T", due_date: "2026-08-01T00:00:00.000-05:00" })), settled([]));
  });

  Deno.test(`${side}: an echo is never refused: a snapshot by uid, a line by value`, () => {
    assertEquals(each(side, (d) => ({ ...d, counterparty: { uid: "who1" } })), settled([]));
    assertEquals(each(side, () => ({})), settled([]));
  });

  Deno.test(`${side}: an invoice's accounts freeze once settled, a bill's and all tracking only on void`, () => {
    const edited = () => ({ items: [DIVIDER, line(side, "a", { [ACCOUNT[side]]: 4700, uid_tracking_category: "electric" }), line(side, "b")] });
    assertEquals(each(side, edited), settled(side === "receivable" ? ["ledger_account"] : [], ["ledger_account", "tracking"]));
  });

  Deno.test(`${side}: money: a reorder agrees; a move, an added line and a repriced one do not`, () => {
    const [a, b] = [line(side, "a"), line(side, "b")];
    const items = (...rows: object[]) => () => ({ items: [DIVIDER, ...rows] });
    assertEquals(each(side, items(b, a)), settled([]));
    assertEquals(each(side, items({ ...a, name: "Renamed" }, b)), settled([]));
    assertEquals(each(side, items({ ...a, path: ["scope", "g", "a"] }, b)), settled(["line_money"]));
    assertEquals(each(side, items(a, b, line(side, "c"))), settled(["line_money"]));
    assertEquals(each(side, items(a)), settled(["line_money"]));
    assertEquals(each(side, items({ ...a, quantity: 3 }, b)), settled(["line_money"]));
  });

  Deno.test(`${side}: a moved line's account is judged against the row it was`, () => {
    const moved = line(side, "a", { path: ["scope", "g", "a"], [ACCOUNT[side]]: 4700 });
    assertEquals(each(side, () => ({ items: [DIVIDER, moved, line(side, "b")] })), settled(side === "receivable" ? ["line_money", "ledger_account"] : ["line_money"], ["line_money", "ledger_account"]));
  });
}

Deno.test("billingLineMoneyAgrees reads every money key, and a rate at 4dp", () => {
  const a = line("receivable", "a");
  const with_ = (over: object) => ({ ...a, price: { ...a.price, ...over } });
  const changes: object[] = [
    { rates: [{ rate_key: "flat", amount_cents: 501 }] }, { subtotal_cents: 1 }, { subtotal_discounted_cents: 1 }, { total_cents: 1 },
    { discount: null }, { discount: { rate: 10.0001, type: "percent", amount_cents: 100 } }, { base_percent: 3 }, { stated_cents: 1_000 },
    { taxes: [] }, { taxes: [{ uid: "t", type: "percent", rate: 10, amount_cents: 91 }] },
  ];
  for (const c of changes) assert(!billingLineMoneyAgrees("receivable", [a], [with_(c)]), JSON.stringify(c));
  assert(billingLineMoneyAgrees("receivable", [a], [with_({ discount: { rate: 10 + 1e-9, type: "percent", amount_cents: 100 } })]));
});

Deno.test("the message names the document and what is frozen", () => {
  assertEquals(
    frozenBillingMessage("payable", { status: "paid" }, ["counterparty", "line_money"]),
    "the bill has a payment or supplier credit on it, so its supplier, line amounts cannot change; take that off first, or void the bill and make a new one",
  );
  assertEquals(frozenBillingMessage("receivable", { status: "void" }, ["tracking"]), "the invoice is void, so its tracking categories cannot change");
  // Both sides state the same header text, so neither has a key in no class (ruling 274).
  assert(INVOICE_FIELD_CLASSES.every((c) => INVOICE_FIELD_FREEZE[c].members.receivable.length > 0 && INVOICE_FIELD_FREEZE[c].members.payable.length > 0));
});

// ── the one predicate ────────────────────────────────────────────────

const INVOICE_STATUSES = Object.keys(INVOICE_STATUS_CONTRACTS).filter((s): s is InvoiceStatusType => InvoiceStatusEnum.safeParse(s).success);
/** Every way a billing document settles, one fact at a time, and none. */
const NONE = { amount_paid_cents: 0, amount_credited_cents: 0, amount_void_cents: 0 };
const SETTLEMENTS = [NONE, { ...NONE, amount_paid_cents: 1 }, { ...NONE, amount_paid_cents: -1 }, { ...NONE, amount_credited_cents: 1 }, { ...NONE, amount_void_cents: 1 }, { ...NONE, closure_count: 1 }, { ...NONE, closure_count: 0 }];

Deno.test("invoiceIsFrozen and invoiceRepriceRefusal agree over every status and settlement", () => {
  // The answer written out by hand, so a change to the shared predicate fails here too.
  const want: Record<InvoiceStatusType, boolean> = { draft: false, issued: false, part_paid: false, paid: true, credited: true, void: true };
  assertEquals(Object.keys(want).sort(), [...INVOICE_STATUSES].sort());
  for (const status of INVOICE_STATUSES) {
    SETTLEMENTS.forEach((totals, i) => {
      const frozen = want[status] || (i >= 1 && i <= 5);
      const label = `${status} ${JSON.stringify(totals)}`;
      assertEquals(invoiceIsFrozen({ status, totals }), frozen, label);
      assertEquals(invoiceRepriceRefusal({ kind: "invoice", status, has_settlement: invoiceHasSettlement({ totals }) }) !== null, frozen, label);
    });
  }
});

Deno.test("a bill freezes what Xero refuses, over every status and settlement: ACCPAY and card", () => {
  for (const status of INVOICE_STATUSES) {
    for (const totals of SETTLEMENTS) {
      const frozen = (xero_document: "invoice" | "bank_transaction") =>
        INVOICE_FIELD_CLASSES.filter((c) => invoiceFieldIsFrozen("payable", { status, totals, xero_document }, c));
      const label = `${status} ${JSON.stringify(totals)}`;
      const settledNow = invoiceIsFrozen({ status, totals });
      const isVoid = status === "void";
      assertEquals(frozen("invoice"), [...(isVoid ? ["counterparty"] : []), ...(settledNow ? ["date", "line_money"] : []), ...(isVoid ? ["ledger_account", "tracking"] : [])], label);
      assertEquals(frozen("bank_transaction"), settledNow ? ["counterparty", "date", "line_money", "ledger_account", ...(isVoid ? ["tracking"] : []), "text"] : [], label);
    }
  }
});

Deno.test("billingFieldLock: frozen, or settled and not taken by Xero", () => {
  const locks = (side: Side, over: object) =>
    Object.fromEntries(INVOICE_FIELD_CLASSES.map((c) => [c, billingFieldLock(side, { ...doc(side, "paid", 1_980), ...over }, c)]));
  const F: BillingFieldLock = "frozen";
  const settledMoney = { date: F, line_money: F, ledger_account: F };
  assertEquals(locks("receivable", {}), { counterparty: F, ...settledMoney, tracking: null, text: "not_taken_by_xero" });
  assertEquals(locks("payable", {}), { counterparty: null, ...settledMoney, ledger_account: null, tracking: null, text: null });
  // A card bill's tracking is saved in CFS only (ruling 260), so Xero refusing it locks nothing.
  assertEquals(locks("payable", { xero_document: "bank_transaction" }), { counterparty: F, ...settledMoney, tracking: null, text: F });
  for (const side of SIDES) {
    for (const c of INVOICE_FIELD_CLASSES) assertEquals(billingFieldLock(side, doc(side, "issued"), c), null, `${side} ${c}`);
    // Xero edits nothing that is voided, so an editor offers no class of a void document.
    for (const c of INVOICE_FIELD_CLASSES) assertNotEquals(billingFieldLock(side, doc(side, "void"), c), null, `void ${side} ${c}`);
  }
});

Deno.test("assertBillingEdit throws the one refusal, naming the document and every class; an allowed edit passes", () => {
  const stored = { ...doc("payable", "paid", 1_980), number: 42 };
  const moved = { ...stored, date: "2026-07-16T00:00:00.000-05:00", items: [DIVIDER, line("payable", "a")] };
  const e = assertThrows(
    () => assertBillingEdit("payable", stored, moved),
    DocumentActionRefusal,
    "bill 42: the bill has a payment or supplier credit on it, so its date, line amounts cannot change",
  );
  assertEquals(e.action, "edit_items");
  const readdressed = { ...stored, counterparty: { uid: "who2", name: "Other" }, reference: "B" };
  assertBillingEdit("payable", stored, readdressed);
  assertBillingEdit("payable", stored, stored);
});
