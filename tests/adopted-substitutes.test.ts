/**
 * The initiator takes up a product its billing document already bills as a
 * substitute (core#139; spec in manager#472's plan). The row used to be dropped: it
 * had no units of its own, and its stand-in units left with the line they stood for.
 */
import { assertEquals } from "@std/assert";
import type { InvoiceDocItemType } from "../src/schemas/mod.ts";
import type { LineItem } from "../src/utils/orders.ts";
import { computeInvoiceItemPaths, resyncInvoiceLines, syncOrderToInvoiceSelective } from "../src/utils/invoices.ts";
import { fixedPrice } from "./helpers/formulas.ts";
import { fid, legUid } from "./helpers/ids.ts";
import { billingDestinationDivider, invoiceLine, orderLine } from "./helpers/lines.ts";
import { purchaseDivider } from "./helpers/payable.ts";

const O = fid("order"), D = legUid("leg"), X = fid("light"), Y = fid("stand"), PART = fid("part");
// A leg divider is the same row on an order and a purchase.
const leg = purchaseDivider(D, "Leg") as LineItem;
const onInvoice = billingDestinationDivider({ uid: D, name: "Leg", path: [O, D] }) as InvoiceDocItemType;
const asked = (path: string[], quantity: number, cents = 100): LineItem =>
  orderLine({ uid: path.at(-1)!, type: "sale", path: [D, ...path], quantity, price: fixedPrice(cents) }) as LineItem;
const billed = (path: string[], quantity: number, standsFor = 0, cents = 100): InvoiceDocItemType =>
  invoiceLine({
    uid: path.at(-1)!, type: "sale", path: [O, D, ...path], quantity, price: fixedPrice(cents),
    substituted_for: standsFor > 0 ? [{ path: [D, X], quantity: standsFor }] : [],
  }) as InvoiceDocItemType;
const sync = (prev: LineItem[], next: LineItem[], rows: InvoiceDocItemType[]) =>
  syncOrderToInvoiceSelective([leg, ...prev], [leg, ...next], [onInvoice, ...rows], O);
type Line = { uid: string; quantity: number; substituted_for: { quantity: number }[] };
const read = (rows: InvoiceDocItemType[]) =>
  (rows.filter((r) => r.type === "sale") as unknown as Line[]).map((r) => [r.uid, r.quantity, r.substituted_for.reduce((n, e) => n + e.quantity, 0)]);

Deno.test("swapping the line for its substitute keeps the substitute, as an ordinary line", () => {
  assertEquals(read(sync([asked([X], 5)], [asked([Y], 5)], [billed([Y], 5, 5)])), [[Y, 5, 0]]);
});

Deno.test("adding the substitute and then removing the line ends the same way", () => {
  const added = sync([asked([X], 5)], [asked([X], 5), asked([Y], 5)], [billed([Y], 5, 5)]);
  assertEquals(read(added), [[Y, 10, 5]]);
  assertEquals(read(sync([asked([X], 5), asked([Y], 5)], [asked([Y], 5)], added)), [[Y, 5, 0]]);
});

Deno.test("the order's new quantity is billed, at the rate the invoice already bills", () => {
  const [, row] = sync([asked([X], 5)], [asked([Y], 3, 250)], [billed([Y], 5, 5, 175)]);
  assertEquals(read([row]), [[Y, 3, 0]]);
  assertEquals((row as unknown as { price: unknown }).price, (billed([Y], 1, 0, 175) as unknown as { price: unknown }).price);
});

Deno.test("units of its own are an override, so they stay", () => {
  assertEquals(read(sync([asked([X], 5)], [asked([Y], 5)], [billed([Y], 7, 5)])), [[Y, 2, 0]]);
});

Deno.test("part of the line was substituted: the rest of it goes, the substitute stays", () => {
  assertEquals(read(sync([asked([X], 5)], [asked([Y], 5)], [billed([X], 2), billed([Y], 3, 3)])), [[Y, 5, 0]]);
});

Deno.test("a substitute kit is kept whole", () => {
  // Each row of a substitute kit carries its own entry.
  const kit = [billed([Y], 1, 1), billed([Y, PART], 4, 4)];
  const order = [asked([Y], 1), asked([Y, PART], 4)];
  assertEquals(read(sync([asked([X], 1)], order, kit)), [[Y, 1, 0], [PART, 4, 0]]);
  const added = sync([asked([X], 1)], [asked([X], 1), ...order], kit);
  assertEquals(read(added), [[Y, 2, 1], [PART, 8, 4]]);
  assertEquals(read(sync([asked([X], 1), ...order], order, added)), [[Y, 1, 0], [PART, 4, 0]]);
});

// ── Resyncing one line undoes a substitution on both (owner, 2026-12-12) ──

const scope = { uid: O, type: "order", name: "Order", path: [O], description: "" } as InvoiceDocItemType;
const resync = (order: LineItem[], rows: InvoiceDocItemType[], ...path: string[]) => {
  const out = resyncInvoiceLines([scope, onInvoice, ...rows], [leg, ...order], O, [[O, D, ...path]]);
  // Every row sits where its path says: the array is what the writer re-paths from.
  assertEquals(computeInvoiceItemPaths(out).map((r) => r.path), out.map((r) => r.path));
  return read(out);
};

Deno.test("resyncing the substitute gives the line its units back", () => {
  const order = [asked([X], 5), asked([Y], 3)];
  assertEquals(resync(order, [billed([Y], 8, 5)], Y), [[X, 5, 0], [Y, 3, 0]]);
  assertEquals(resync(order, [billed([X], 2), billed([Y], 6, 3)], Y), [[X, 5, 0], [Y, 3, 0]]);
});

Deno.test("resyncing the line takes its units back from the substitute", () => {
  const order = [asked([X], 5), asked([Y], 3)];
  assertEquals(resync(order, [billed([X], 2), billed([Y], 6, 3)], X), [[X, 5, 0], [Y, 3, 0]]);
  assertEquals(resync(order, [billed([Y], 8, 5)], X), [[X, 5, 0], [Y, 3, 0]], "the invoice no longer holds the line");
});

Deno.test("a substitute the order does not carry goes, from either side", () => {
  for (const chosen of [X, Y]) assertEquals(resync([asked([X], 5)], [billed([Y], 5, 5)], chosen), [[X, 5, 0]]);
});

Deno.test("the substitute's own override stays when the LINE is resynced", () => {
  assertEquals(resync([asked([X], 5), asked([Y], 3)], [billed([Y], 9, 5)], X), [[X, 5, 0], [Y, 4, 0]]);
});

Deno.test("a kit is undone whole, from any of its rows", () => {
  const order = [asked([X], 2), asked([X, PART], 6)];
  const rows = [billed([Y], 2, 2), invoiceLine({ uid: PART, type: "sale", path: [O, D, Y, PART], quantity: 8, price: fixedPrice(0), substituted_for: [{ path: [D, X], quantity: 8 }] }) as InvoiceDocItemType];
  for (const path of [[Y], [Y, PART], [X], [X, PART]]) assertEquals(resync(order, rows, ...path), [[X, 2, 0], [PART, 6, 0]], path.join("/"));
});

Deno.test("two substitutes for one line: resyncing one leaves the other's claim", () => {
  const Z = fid("third");
  const order = [asked([X], 5)];
  const rows = [billed([Y], 2, 2), billed([Z], 3, 3)];
  assertEquals(resync(order, rows, Y), [[X, 2, 0], [Z, 3, 3]]);
  assertEquals(resync(order, rows, X), [[X, 5, 0]]);
});

Deno.test("a line no substitution touches changes nothing else", () => {
  const order = [asked([X], 5), asked([Y], 3), asked([PART], 4)];
  assertEquals(resync(order, [billed([PART], 1), billed([Y], 8, 5)], PART), [[PART, 4, 0], [Y, 8, 5]]);
});
