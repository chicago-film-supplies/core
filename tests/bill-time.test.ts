/**
 * A bill's TIME line on the account (one-document-model 6e-0b2 F5; owner
 * 2026-11-15), built by the ONE remainder builder since 6e-0d2 (ruling 168): a
 * line's never-billed units at its own path, then its owed extension groups as
 * date-extension sections priced on the billed row's terms (ruling 175). The
 * round trip is the proof: fold the built bill beside the first and nothing is
 * owed any more.
 */
import { assertEquals, assertThrows } from "@std/assert";
import { accountInitiator, type AccountingContext, billedByPath, buildOverbillingCredits, type PayableFoldBill } from "../src/utils/quantityAccounting.ts";
import { timeCreditMoney, type TimeCreditRowLike } from "../src/utils/price-formulas.ts";
import { creditTimeCounts } from "../src/utils/purchase-documents.ts";
import { buildRemainder } from "../src/utils/billing-remainder.ts";
import { businessDayWindow, fdwCounts, fdwPrice, FORMULAS, tier } from "./helpers/formulas.ts";
import type { LineItem } from "../src/utils/orders.ts";
import { payableLine, payablePrice } from "./helpers/payable.ts";
import type { Purchase } from "../src/schemas/mod.ts";

type Billable = Pick<Purchase, "uid" | "items" | "destinations">;
const asPurchase = (p: unknown) => p as Billable;

const P = "purchase-1";
const D = "dest-1";
const G = "group-1";
const X = "prod-x";
const ctx: AccountingContext = { formulas: FORMULAS, holidays: [] };
const row = (o: Record<string, unknown>) => o as unknown as LineItem;

/** A purchase hiring `quantity` of X, its pair windowed over `days` business days (the bill's clip). */
function purchaseOf(quantity: number, days: number) {
  const items = [
    row({ uid: D, type: "destination", path: [D], name: "Shop", description: "" }),
    row({ uid: G, type: "group", path: [D, G], name: "Lights", description: "" }),
    // The shared purchase-line builder: every key stated (ruling 204), no cast.
    payableLine("rental", {
      uid: X,
      path: [D, G, X],
      name: "Light",
      description: "",
      quantity,
      amount_cents: null,
      price: { ...payablePrice(0, { formula: fdwPrice(10000).price_formula }), ...fdwPrice(10000) },
    }),
  ];
  return {
    uid: P,
    items,
    destinations: [{ uid: D, dates: { delivery_start: businessDayWindow(days).start, charge_windows: [businessDayWindow(days)] } }],
  };
}

/** A bill of `quantity` X over the first `days` business days. */
function firstBill(quantity: number, days: number): PayableFoldBill {
  return {
    uid: "bill-1",
    status: "issued",
    number: 1,
    destinations: [{ uid: D, uid_source: P, dates: { charge_windows: [businessDayWindow(days)] } }],
    items: [
      { uid: P, type: "purchase", path: [P], name: "PO-1", description: "" },
      { uid: D, type: "destination", path: [P, D], name: "Shop", description: "" },
      { uid: G, type: "group", path: [P, D, G], name: "Lights", description: "" },
      { uid: X, type: "rental", path: [P, D, G, X], quantity, amount_cents: 0, price: { ...fdwPrice(10000, days), discount: null, taxes: [] } },
    ],
  } as unknown as PayableFoldBill;
}

function lineOf(purchase: ReturnType<typeof purchaseOf>, bills: PayableFoldBill[]) {
  const account = accountInitiator("payable", purchase, billedByPath("payable", purchase, bills), null, [], ctx, null);
  return account.lines.find((l) => l.path.join("/") === `${D}/${G}/${X}`)!;
}

let seq = 0;
const mint = () => `ext-${++seq}`;

/** The payable remainder of `purchase` over `bills`, through the one builder. */
function remainderOf(purchase: ReturnType<typeof purchaseOf>, bills: PayableFoldBill[]) {
  const account = accountInitiator("payable", purchase, billedByPath("payable", purchase, bills), null, [], ctx, null);
  return buildRemainder("payable", [{ initiator: { number: 1, ...asPurchase(purchase) } as never, account }], mint);
}

Deno.test("the remainder: a line's never-billed units at its own path, as a part, then its owed time", () => {
  // 3 hired, 2 billed over 5 days; the bill now runs to 7.
  const line = lineOf(purchaseOf(3, 7), [firstBill(2, 5)]);
  assertEquals(line.remaining.units, 1);
  assertEquals(line.remaining.owed.map((g) => [g.quantity, g.extension_counts]), [[2, [tier("week", 2, 5)]]]);
  const built = remainderOf(purchaseOf(3, 7), [firstBill(2, 5)]);
  const own = built.items.find((r) => r.path.join("/") === `${P}/${D}/${G}/${X}`) as unknown as { quantity: number; units_from?: number };
  // The never-billed unit, continuing where the line's billing stands (ruling 174).
  assertEquals([own.quantity, own.units_from], [1, 2]);
  const section = built.items.filter((r) => r.path[1] !== D && r.path.length > 1);
  assertEquals(section.map((r) => r.type), ["destination", "group", "rental"]);
  assertEquals((section[2] as unknown as { quantity: number }).quantity, 2);
});

Deno.test("the remainder: nothing unbilled builds the divider skeleton and bills nothing", () => {
  // Billed 2 over the whole 5-day window: nothing new, no time owed.
  const built = remainderOf(purchaseOf(2, 5), [firstBill(2, 5)]);
  assertEquals(built.bills, false);
  assertEquals(built.items.map((r) => r.type), ["purchase", "destination", "group"]);
});

Deno.test("the remainder: the owed time is a section extending its destination, and folds back to nothing owed", () => {
  const purchase = purchaseOf(2, 7);
  const built = remainderOf(purchase, [firstBill(2, 5)]);
  const sectionDivider = built.items.find((r) => (r as { path_extension_for?: string[] | null }).path_extension_for != null)!;
  const E = sectionDivider.uid;
  assertEquals(built.items.filter((r) => r.path[1] === E).map((r) => [r.type, r.path.join("/")]), [
    ["destination", `${P}/${E}`],
    ["group", `${P}/${E}/${G}`],
    ["rental", `${P}/${E}/${G}/${X}`],
  ]);
  assertEquals((sectionDivider as { path_extension_for?: string[] }).path_extension_for, [D]);
  const ext = built.items.find((r) => r.path.join("/") === `${P}/${E}/${G}/${X}`) as unknown as { quantity: number; price: { counts: unknown } };
  assertEquals([ext.quantity, ext.price.counts], [2, [tier("week", 2, 5)]]);
  // The section's window starts the day after the first bill's ended (Fri Jan 9).
  assertEquals(built.destinations.filter((d) => d.uid === E).map((d) => d.dates.charge_windows![0].start.slice(0, 10)), ["2026-01-10"]);

  // Round trip: the two bills together owe nothing, and add no units.
  const second = { uid: "bill-2", status: "issued", number: 2, destinations: built.destinations, items: built.items } as unknown as PayableFoldBill;
  const after = lineOf(purchase, [firstBill(2, 5), second]);
  assertEquals([after.billed.quantity, after.remaining.units, after.remaining.owed], [2, 0, []]);
  assertEquals(after.extension.groups, []);
});

Deno.test("the remainder: owed time on a destination with no charge window refuses by name", () => {
  const purchase = purchaseOf(2, 7);
  const account = accountInitiator("payable", purchase, billedByPath("payable", purchase, [firstBill(2, 5)]), null, [], ctx, null);
  const open = { ...purchase, number: 1, destinations: [{ uid: D, dates: { delivery_start: null, charge_windows: null } }] };
  assertThrows(() => buildRemainder("payable", [{ initiator: open as never, account }], mint), Error, "no charge window");
});

// The companion: today's writer re-billed the SAME units over the cumulative window,
// which the account reads as those units billed twice over overlapping time.
Deno.test("the cumulative re-bill this replaces is read as doubled time (why the writer moved with the fold)", () => {
  const purchase = purchaseOf(2, 7);
  const cumulative = {
    ...firstBill(2, 7),
    uid: "bill-2",
    number: 2,
    items: firstBill(2, 7).items.map((r) => (r.uid === X ? { ...r, price: { ...(r as { price: object }).price, counts: fdwCounts(2, { stated: true }) } } : r)),
  } as unknown as PayableFoldBill;
  const line = lineOf(purchase, [firstBill(2, 5), cumulative]);
  assertEquals(line.billed.quantity, 4, "the account counts the re-billed units twice");
});

/** A bill of `quantity` X over the first `days` business days, as its own document. */
const billOf = (uid: string, number: number, quantity: number, days: number): PayableFoldBill =>
  ({ ...firstBill(quantity, days), uid, number }) as PayableFoldBill;

Deno.test("creditTimeCounts: the newest billed time is credited first, as one exact mean row", () => {
  // One unit billed 5 days (ends Fri Jan 9), one billed 7 days (ends Tue Jan 13).
  const line = lineOf(purchaseOf(2, 7), [billOf("bill-a", 1, 1, 5), billOf("bill-b", 2, 1, 7)]);
  assertEquals(line.extension.billed.map((g) => [g.quantity, g.billed_counts]).sort(), [[1, [tier("week", 1, 1)]], [1, [tier("week", 7, 5)]]].sort());
  // 1 unit: the newest group's 7 days, not the 5.
  assertEquals(creditTimeCounts(line, 1), [tier("week", 7, 5)]);
  // 2 units: the mean, 6 days a unit, so 2 × 6 = 5 + 7 days in total.
  assertEquals(creditTimeCounts(line, 2), [tier("week", 6, 5)]);
});

Deno.test("creditTimeCounts: no billed time is null; an extended group credits its whole billed time", () => {
  assertEquals(creditTimeCounts(lineOf(purchaseOf(2, 7), []), 1), null);
  // The extended units' group carries the section's added days on top of the first bill's.
  const purchase = purchaseOf(2, 7);
  const built = remainderOf(purchase, [firstBill(2, 5)]);
  const second = { uid: "bill-2", status: "issued", number: 2, destinations: built.destinations, items: built.items } as unknown as PayableFoldBill;
  assertEquals(creditTimeCounts(lineOf(purchase, [firstBill(2, 5), second]), 2), [tier("week", 7, 5)]);
});

// ── A shortened window on the PAYABLE side (api-cloudrun#1607) ──────────
// Core offers a time credit for a shortened rental window on both sides; the
// supplier-credit create used to 400 on it. The offer is the same on a pushed
// row (a RATE row) and a linked one (a STATED row: Xero's gross governs), and
// `timeCreditMoney` prices each as a difference of the row's own money.

/** `firstBill`, LINKED: Xero's stated gross on the time row. */
function linkedBill(quantity: number, days: number, statedCents: number): PayableFoldBill {
  const bill = firstBill(quantity, days);
  return {
    ...bill,
    items: bill.items.map((r) =>
      r.uid === X ? { ...r, amount_cents: statedCents, price: { ...(r as { price: object }).price, stated_cents: statedCents } } : r
    ),
  } as unknown as PayableFoldBill;
}

function offerOf(purchase: ReturnType<typeof purchaseOf>, bills: PayableFoldBill[]) {
  return buildOverbillingCredits(accountInitiator("payable", purchase, billedByPath("payable", purchase, bills), null, [], ctx, null));
}

const timeRowOf = (bill: PayableFoldBill) => bill.items.find((r) => r.uid === X) as unknown as TimeCreditRowLike;

Deno.test("buildOverbillingCredits (payable): a shortened window on a PUSHED time row is offered as time, priced as a difference", () => {
  // Billed 2 units over 10 business days; the purchase now hires them for 7.
  const bill = firstBill(2, 10);
  const out = offerOf(purchaseOf(2, 7), [bill]);
  assertEquals(out.refused, []);
  assertEquals(
    out.notes.map((n) => [n.uid_billing, n.lines.map((l) => [l.path_billing_item.join("/"), l.quantity, l.credited_counts])]),
    [["bill-1", [[`${P}/${D}/${G}/${X}`, 2, [tier("week", 3, 5)]]]]],
  );
  // 2 × 10000 × 3/5 = 12000¢ off a row the formula stores at 40000¢.
  const line = out.notes[0].lines[0];
  assertEquals(timeCreditMoney(timeRowOf(bill), { units_credited: 0, units: line.quantity, credited: line.credited_counts! }).net_cents, 12000);
});

Deno.test("buildOverbillingCredits (payable): the same shortening on a LINKED time row is offered alike, and slices Xero's gross", () => {
  const bill = linkedBill(2, 10, 39999);
  const out = offerOf(purchaseOf(2, 7), [bill]);
  assertEquals(out.refused, []);
  assertEquals(out.notes.flatMap((n) => n.lines.map((l) => [n.uid_billing, l.quantity, l.credited_counts])), [["bill-1", 2, [tier("week", 3, 5)]]]);
  // 3 of the 10 billed days of Xero's 39999¢: 39999 − round(39999 × 7/10) = 39999 − 27999.
  const line = out.notes[0].lines[0];
  assertEquals(timeCreditMoney(timeRowOf(bill), { units_credited: 0, units: line.quantity, credited: line.credited_counts! }).net_cents, 12000);
});
