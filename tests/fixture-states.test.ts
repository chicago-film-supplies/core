/**
 * `utils/fixture-states.ts` (manager#342): each e2e fixture state, its
 * stability, and the contract that ties a state to the advisory finding it
 * names.
 *
 * The documents are `getTestDoc` bases (complete, typed, parsing) with the
 * fields each case is ABOUT spread on afterwards, the way `staged-claims.test.ts`
 * builds a booking: the items and statuses are what a state reads.
 *
 * ⭐ **The cross-check is the point of the file.** For every positive case,
 * `initiatorBillingAdvisory` over the same documents must emit the state's
 * code. A predicate is allowed to MISS an order the advisory flags
 * (conservative); it is not allowed to accept one the advisory does not. Every
 * negative case changes exactly ONE fact from its positive, so a predicate
 * gutted to `() => true` fails on the negative, and the cross-check fails if
 * the predicate drifts from the advisory.
 */
import { assert, assertEquals } from "@std/assert";
import { BookingSchema, type Booking, CreditNoteSchema, type CreditNote, InvoiceSchema, type Invoice, OrderSchema, type Order } from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { FIXTURE_STATE_NAMES, FIXTURE_STATES, type FixtureDocs, type FixtureStateName, fixtureSettled } from "../src/utils/fixture-states.ts";
import { initiatorBillingAdvisory } from "../src/utils/document-actions.ts";
import { fdwPrice, FORMULAS } from "./helpers/formulas.ts";
import { bookingId, fid, legUid } from "./helpers/ids.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const NOW = { now: mockTimestamp };
const stamps = { created_at: mockTimestamp, updated_at: mockTimestamp };
const ORD = fid("ordFixtureStates");
const CAM_PRODUCT = fid("camProduct");
const LEG = legUid("leg1");

// ── documents ────────────────────────────────────────────────────────

const WINDOW = { start: "2026-09-06T00:00:00.000-05:00", end: "2026-09-11T00:00:00.000-05:00" };
const PAIR = { uid: "dest", dates: { charge_windows: [WINDOW] } };
const DEST = { uid: "dest", type: "destination", name: "Venue", description: "", path: ["dest"] };

/** A rental line at `path`, priced as the advisory's own tests price it. */
const line = (uid: string, path: string[], quantity: number) => ({
  uid, type: "rental", name: uid, description: "", quantity, path,
  stock_method: "reserve", zero_priced: false, ledger_account: 4000, uid_tax_class: "TaxC1assDefau1tAAAAA",
  price: { ...fdwPrice(1000, 5), subtotal_cents: 0, subtotal_discounted_cents: 0, discount: null, taxes: [], total_cents: 0, replacement_cents: 1000 },
});

const ORDER_BASE: Order = getTestDoc(OrderSchema, stamps, NOW);
const INVOICE_BASE: Invoice = getTestDoc(InvoiceSchema, stamps, NOW);
const CREDIT_BASE: CreditNote = getTestDoc(CreditNoteSchema, stamps, NOW);

/** An order with one leg holding `lines` ([uid, quantity]). */
function order(lines: [string, number][], status: Order["status"] = "active", extra: object[] = []): Order {
  const items = [DEST, ...lines.map(([u, q]) => line(u, ["dest", u], q)), ...extra] as unknown as Order["items"];
  return { ...ORDER_BASE, uid: ORD, status, items, destinations: [PAIR] as unknown as Order["destinations"] };
}

/** An invoice of the order billing `lines` on its leg. */
function invoice(uid: string, lines: [string, number][], status: Invoice["status"] = "issued"): Invoice {
  const items = [
    { uid: ORD, type: "order", name: "Order", description: "", path: [ORD] },
    { uid: "dest", type: "destination", name: "Venue", description: "", path: [ORD, "dest"] },
    ...lines.map(([u, q]) => line(u, [ORD, "dest", u], q)),
  ] as unknown as Invoice["items"];
  return { ...INVOICE_BASE, uid, status, crms_id: null, items, destinations: [{ ...PAIR, uid_source: ORD }] as unknown as Invoice["destinations"] };
}

/** The invoice with its `extra` row rewritten by `f`. */
function withExtra(inv: Invoice, f: (row: Record<string, unknown>) => Record<string, unknown>): Invoice {
  const items = inv.items.map((it) => (it.uid === "extra" ? f(it as unknown as Record<string, unknown>) : it)) as unknown as Invoice["items"];
  return { ...inv, items };
}

/** A paid invoice: frozen. */
const paid = (inv: Invoice): Invoice => ({
  ...inv, status: "paid", totals: { ...inv.totals, amount_paid_cents: 1, amount_due_cents: 0 } as Invoice["totals"],
});

/** The order's booking for `cam`, with `n` units at `stage`. A sale, so it names no collection: the states read only `source`, `breakdown` and the quantities. */
function booking(stage: "committed" | "staged" | "held" | "ended", n: number, quantity_ordered = n): Booking {
  return getTestDoc(BookingSchema, {
    uid: bookingId(ORD, CAM_PRODUCT, LEG),
    ladder: "outbound",
    source: { collection: "orders", uid: ORD },
    uid_product: CAM_PRODUCT,
    type: "sale",
    quantity: n,
    quantity_ordered,
    breakdown: { quoted: 0, committed: 0, staged: 0, held: 0, ended: 0, lost: 0, damaged: 0, cleaning: 0, maintenance: 0, [stage]: n } as never,
    destinations: { delivery: { uid: fid("dest1"), address: null }, collection: null },
    uid_destination_delivery: fid("dest1"),
    uid_destination_collection: null,
  }, NOW);
}

const docs = (o: Partial<FixtureDocs> & { order: Order }): FixtureDocs => ({ billing: [], credits: [], bookings: [], ...o });

/** The advisory's codes over the same documents; custody read off the bookings as the journal would state it. */
function advisoryCodes(d: FixtureDocs): string[] {
  const received = d.bookings.reduce((n, b) => n + b.quantity - (b.breakdown.committed ?? 0) - (b.breakdown.quoted ?? 0), 0);
  const a = initiatorBillingAdvisory("receivable", d.order as never, {
    billing: d.billing as never,
    credits: d.credits as never,
    accounting: { formulas: FORMULAS, holidays: [] },
    custody: new Map(received > 0 ? [["dest/cam", { received, returned: 0 }]] : []),
    now: "2026-11-18T12:00:00.000-06:00",
  });
  return a.computed ? a.findings.map((f) => f.code) : [`not computed: ${a.reason}`];
}

/** One positive per state, and its negatives, each changing one fact. */
const CASES: Record<FixtureStateName, { positive: FixtureDocs; negatives: Record<string, FixtureDocs> }> = {
  custody_unbilled: {
    positive: docs({ order: order([["cam", 2]]), bookings: [booking("held", 2)] }),
    negatives: {
      "a draft invoice is live": docs({ order: order([["cam", 2]]), bookings: [booking("held", 2)], billing: [invoice("inv", [["cam", 2]], "draft")] }),
      "nothing moved": docs({ order: order([["cam", 2]]), bookings: [booking("committed", 2)] }),
      "the line was removed": docs({ order: order([["cam", 2]]), bookings: [booking("held", 2, 0)] }),
      "the order is canceled": docs({ order: order([["cam", 2]], "canceled"), bookings: [booking("held", 2)] }),
    },
  },
  line_unbilled: {
    positive: docs({ order: order([["cam", 2], ["tripod", 1]]), billing: [invoice("inv", [["cam", 2]])] }),
    negatives: {
      "every line is billed": docs({ order: order([["cam", 2], ["tripod", 1]]), billing: [invoice("inv", [["cam", 2], ["tripod", 1]])] }),
      "no live invoice": docs({ order: order([["cam", 2], ["tripod", 1]]), billing: [invoice("inv", [["cam", 2]], "void")] }),
      "a credit note exists": docs({ order: order([["cam", 2], ["tripod", 1]]), billing: [invoice("inv", [["cam", 2]])], credits: [CREDIT_BASE] }),
      "the unbilled line is an exchange": docs({
        order: order([["cam", 2]], "active", [{ ...line("swap", ["dest", "swap"], 1), exchanged_for: [{ path: ["dest", "cam"], quantity: 1, reason: "damaged" }] }]),
        billing: [invoice("inv", [["cam", 2]])],
      }),
      "the invoice is CRMS-authored": docs({ order: order([["cam", 2], ["tripod", 1]]), billing: [{ ...invoice("inv", [["cam", 2]]), crms_id: 72 }] }),
      "the invoice is unaligned": docs({
        order: { ...order([]), items: [DEST, { uid: "grp", type: "group", name: "G", description: "", path: ["dest", "grp"] }, line("cam", ["dest", "grp", "cam"], 2), line("tripod", ["dest", "grp", "tripod"], 1)] as unknown as Order["items"] },
        billing: [invoice("inv", [["cam", 2]])],
      }),
    },
  },
  billed_beyond_initiator: {
    positive: docs({ order: order([["cam", 2]]), billing: [invoice("inv", [["cam", 2], ["extra", 1]])] }),
    negatives: {
      "the invoice bills only order lines": docs({ order: order([["cam", 2]]), billing: [invoice("inv", [["cam", 2]])] }),
      "the invoice is void": docs({ order: order([["cam", 2]]), billing: [invoice("inv", [["cam", 2], ["extra", 1]], "void")] }),
      "the order is canceled": docs({ order: order([["cam", 2]], "canceled"), billing: [invoice("inv", [["cam", 2], ["extra", 1]])] }),
      // Dev order #10's shape: a settled real order whose only extra line sits on a CRMS-authored invoice.
      "the invoice is CRMS-authored": docs({ order: order([["cam", 2]]), billing: [{ ...invoice("inv", [["cam", 2], ["extra", 1]]), crms_id: 72 }] }),
      "the extra line bills an out-of-service record": docs({
        order: order([["cam", 2]]),
        billing: [withExtra(invoice("inv", [["cam", 2], ["extra", 1]]), (row) => ({ ...row, out_of_service: [{ uid: "oosRecord00000000001", quantity: 1 }] }))],
      }),
      "the extra line is a replacement": docs({
        order: order([["cam", 2]]),
        billing: [withExtra(invoice("inv", [["cam", 2], ["extra", 1]]), (row) => ({ ...row, type: "replacement" }))],
      }),
    },
  },
};

// ── tests ────────────────────────────────────────────────────────────

Deno.test("fixture-states: every named state has cases", () => {
  assertEquals(Object.keys(CASES).sort(), [...FIXTURE_STATE_NAMES].sort());
  assertEquals(Object.keys(FIXTURE_STATES).sort(), [...FIXTURE_STATE_NAMES].sort());
});

for (const name of FIXTURE_STATE_NAMES) {
  const { positive, negatives } = CASES[name];

  Deno.test(`fixture-states: ${name} holds on its positive case, and the advisory agrees`, () => {
    assert(FIXTURE_STATES[name].holds(positive), `${name} should hold`);
    assert(advisoryCodes(positive).includes(name), `advisory emitted ${JSON.stringify(advisoryCodes(positive))}, not ${name}`);
  });

  for (const [why, d] of Object.entries(negatives)) {
    Deno.test(`fixture-states: ${name} does not hold when ${why}`, () => {
      assertEquals(FIXTURE_STATES[name].holds(d), false);
    });
  }
}

Deno.test("fixture-states: an accepted order always makes the advisory emit the state (sweep over every case)", () => {
  for (const name of FIXTURE_STATE_NAMES) {
    const all = [CASES[name].positive, ...Object.values(CASES[name].negatives)];
    for (const other of FIXTURE_STATE_NAMES) {
      for (const d of [...all, CASES[other].positive, ...Object.values(CASES[other].negatives)]) {
        if (FIXTURE_STATES[name].holds(d)) assert(advisoryCodes(d).includes(name), `${name} accepted an order the advisory reads as ${JSON.stringify(advisoryCodes(d))}`);
      }
    }
  }
});

// ── stability ────────────────────────────────────────────────────────

const SETTLED = docs({ order: order([["cam", 2], ["tripod", 1]]), billing: [paid(invoice("inv", [["cam", 2]]))], bookings: [booking("ended", 2)] });

Deno.test("fixtureSettled: billed and frozen, every booking closed, no draft credit", () => {
  assert(fixtureSettled(SETTLED));
  assertEquals(fixtureSettled({ ...SETTLED, billing: [invoice("inv", [["cam", 2]])] }), false, "an issued, unpaid invoice is not frozen");
  assertEquals(fixtureSettled({ ...SETTLED, billing: [] }), false, "an order not yet invoiced is not settled");
  // A SALE held by the customer has closed (`stageCloses`); prepped units have not.
  assert(fixtureSettled({ ...SETTLED, bookings: [booking("held", 2)] }), "a sale out with its buyer is done");
  assertEquals(fixtureSettled({ ...SETTLED, bookings: [booking("staged", 2)] }), false, "units still prepped");
  assertEquals(fixtureSettled({ ...SETTLED, credits: [{ ...CREDIT_BASE, status: "draft" }] }), false, "a draft credit");
});

/** For each state that can be settled, a settled order in it: the real-data case a resolver prefers. */
const SETTLED_POSITIVES: Partial<Record<FixtureStateName, FixtureDocs>> = {
  line_unbilled: SETTLED,
  billed_beyond_initiator: { ...SETTLED, billing: [paid(invoice("inv", [["cam", 2], ["tripod", 1], ["extra", 1]]))] },
};

Deno.test("fixture-states: `settleable` is true exactly for the states that can co-hold with fixtureSettled", () => {
  const all = Object.values(CASES).flatMap((c) => [c.positive, ...Object.values(c.negatives)]);
  all.push(...Object.values(SETTLED_POSITIVES) as FixtureDocs[]);
  // Returned units: the most settled custody an unbilled order can have.
  all.push(docs({ order: order([["cam", 2]]), bookings: [booking("ended", 2)] }));
  for (const name of FIXTURE_STATE_NAMES) {
    const example = SETTLED_POSITIVES[name];
    if (FIXTURE_STATES[name].settleable) {
      assert(example !== undefined, `${name} claims settleable but has no settled example`);
      assert(FIXTURE_STATES[name].holds(example) && fixtureSettled(example), `${name}'s settled example is not settled in it`);
    } else {
      assertEquals(example, undefined, `${name} has a settled example but claims it cannot be settled`);
      for (const d of all) assertEquals(FIXTURE_STATES[name].holds(d) && fixtureSettled(d), false, name);
    }
  }
});
