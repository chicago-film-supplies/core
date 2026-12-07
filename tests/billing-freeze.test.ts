/**
 * The one freeze judge (billing rulings 280, 299): what an edit of a settled
 * billing document may not change, per class, on both sides.
 */
import { assert, assertEquals } from "@std/assert";
import { INVOICE_FIELD_CLASSES, INVOICE_FIELD_FREEZE, type InvoiceFieldClass, type InvoiceStatusType, type Side } from "../src/schemas/mod.ts";
import { billingLineMoneyAgrees, frozenBillingChanges, frozenBillingMessage } from "../src/utils/billing-freeze.ts";

const ACCOUNT = { receivable: "ledger_account", payable: "ledger_account" } as const;
const WHO = { receivable: "organization", payable: "supplier" } as const;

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
  totals: { amount_paid_cents: paid, amount_credited_cents: 0, amount_void_cents: 0 },
  date: "2026-07-15T00:00:00.000-05:00",
  due_date: null,
  reference: "A",
  subject: "S",
  [WHO[side]]: { uid: "who1", name: "Golden" },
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
  Deno.test(`299 ${side}: the settled header refuses the counterparty and the date, and takes its text`, () => {
    assertEquals(each(side, () => ({ [WHO[side]]: { uid: "who2" }, date: "2026-07-16T00:00:00.000-05:00" })), settled(["counterparty", "date"]));
    assertEquals(each(side, () => ({ reference: "B", subject: "T", due_date: "2026-08-01T00:00:00.000-05:00" })), settled([]));
  });

  Deno.test(`${side}: an echo is never refused: a snapshot by uid, a line by value`, () => {
    assertEquals(each(side, (d) => ({ ...d, [WHO[side]]: { uid: "who1" } })), settled([]));
    assertEquals(each(side, () => ({})), settled([]));
  });

  Deno.test(`${side}: accounts freeze once settled, tracking only on void`, () => {
    const edited = () => ({ items: [DIVIDER, line(side, "a", { [ACCOUNT[side]]: 4700, uid_tracking_category: "electric" }), line(side, "b")] });
    assertEquals(each(side, edited), settled(["ledger_account"], ["ledger_account", "tracking"]));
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
    assertEquals(each(side, () => ({ items: [DIVIDER, moved, line(side, "b")] })), settled(["line_money", "ledger_account"]));
  });
}

Deno.test("billingLineMoneyAgrees reads every money key, and a rate at 4dp", () => {
  const a = line("receivable", "a");
  const with_ = (over: object) => ({ ...a, price: { ...a.price, ...over } });
  const changes: object[] = [
    { rates: [{ rate_key: "flat", amount_cents: 501 }] }, { subtotal_cents: 1 }, { subtotal_discounted_cents: 1 }, { total_cents: 1 },
    { discount: null }, { discount: { rate: 10.0001, type: "percent", amount_cents: 100 } }, { base_percent: 3 },
    { taxes: [] }, { taxes: [{ uid: "t", type: "percent", rate: 10, amount_cents: 91 }] },
  ];
  for (const c of changes) assert(!billingLineMoneyAgrees([a], [with_(c)]), JSON.stringify(c));
  assert(billingLineMoneyAgrees([a], [with_({ discount: { rate: 10 + 1e-9, type: "percent", amount_cents: 100 } })]));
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
