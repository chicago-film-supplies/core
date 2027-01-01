import { assertEquals } from "@std/assert";
import { buildSupplierSnapshot } from "../src/schemas/mod.ts";
import {
  cardFilesRecord,
  computeCardActionFromBookings,
  cardPickBucket,
  computeCardStatusFromBookings,
  eventCardUid,
  parseEventCardUid,
  PICK_BUCKET_CUSTOMER_COLLECT,
  type CardSiblingBooking,
} from "../src/utils/cards.ts";
import type { Booking, CardStatus } from "../src/schemas/mod.ts";

const breakdown = (overrides: Partial<Booking["breakdown"]> = {}): Booking["breakdown"] => ({
  quoted: 0, committed: 0, staged: 0, held: 0, ended: 0, lost: 0, damaged: 0, cleaning: 0, maintenance: 0, transit_to_holder: 0, transit_to_owner: 0, lost_unrecovered: 0, damaged_settled: 0,
  ...overrides,
});

const rental = (qty: number, b: Partial<Booking["breakdown"]> = {}): CardSiblingBooking => ({
  type: "rental", quantity: qty, breakdown: breakdown(b),
});

const sale = (qty: number, b: Partial<Booking["breakdown"]> = {}): CardSiblingBooking => ({
  type: "sale", quantity: qty, breakdown: breakdown(b),
});

// ── start side ─────────────────────────────────────────────────────

Deno.test("start: nothing has moved → planned", () => {
  const siblings = [rental(5, { committed: 5 }), rental(3, { committed: 3 })];
  assertEquals(computeCardStatusFromBookings("start", siblings, "planned"), "planned");
});

Deno.test("start: any out > 0 with pre-delivery remaining → active", () => {
  const siblings = [rental(5, { committed: 4, held: 1 }), rental(3, { committed: 3 })];
  assertEquals(computeCardStatusFromBookings("start", siblings, "planned"), "active");
});

Deno.test("start: pre_delivery === 0 → complete (everything has at least left)", () => {
  const siblings = [rental(5, { held: 5 }), rental(3, { held: 1, ended: 2 })];
  assertEquals(computeCardStatusFromBookings("start", siblings, "planned"), "complete");
});

Deno.test("start: blocked is preserved against any roll-up", () => {
  const siblings = [rental(5, { committed: 5 })];
  assertEquals(computeCardStatusFromBookings("start", siblings, "blocked"), "blocked");
});

Deno.test("start: canceled is preserved", () => {
  const siblings = [rental(5, { held: 5 })];
  assertEquals(computeCardStatusFromBookings("start", siblings, "canceled"), "canceled");
});

Deno.test("draft is preserved on both sides — a quote's card never enters the work queue", () => {
  // A quoted order's bookings sit at `quoted`, which the start roll-up would
  // read as `planned` (pre-delivery, nothing out). The card stays `draft` until
  // the writer lets go of it when the order leaves `quoted`.
  const siblings = [rental(5, { quoted: 5 })];
  assertEquals(computeCardStatusFromBookings("start", siblings, "draft"), "draft");
  assertEquals(computeCardStatusFromBookings("end", siblings, "draft"), "draft");
  // …and the SAME siblings from `planned` still roll up, so the keep-list is
  // what decides it, not the bookings.
  assertEquals(computeCardStatusFromBookings("start", siblings, "planned"), "planned");
});

// ── end side ───────────────────────────────────────────────────────

Deno.test("end: nothing returned → planned", () => {
  const siblings = [rental(5, { committed: 5 }), rental(3, { committed: 3 })];
  assertEquals(computeCardStatusFromBookings("end", siblings, "planned"), "planned");
});

Deno.test("end: still_out > 0 → active even before any return", () => {
  const siblings = [rental(5, { held: 5 }), rental(3, { committed: 3 })];
  assertEquals(computeCardStatusFromBookings("end", siblings, "planned"), "active");
});

Deno.test("end: terminal > 0 → active until all collected", () => {
  const siblings = [rental(5, { ended: 2, committed: 3 })];
  assertEquals(computeCardStatusFromBookings("end", siblings, "planned"), "active");
});

Deno.test("end: terminal === total → complete", () => {
  const siblings = [rental(5, { ended: 5 }), rental(3, { lost_unrecovered: 1, damaged: 1, ended: 1 })];
  assertEquals(computeCardStatusFromBookings("end", siblings, "active"), "complete");
});

Deno.test("end: sale-only siblings → complete (no collection event)", () => {
  const siblings = [sale(2, { held: 2 }), sale(1, { held: 1 })];
  assertEquals(computeCardStatusFromBookings("end", siblings, "planned"), "complete");
});

Deno.test("end: mixed sale + rental excludes sale from roll-up", () => {
  const siblings = [sale(2, { held: 2 }), rental(3, { ended: 3 })];
  assertEquals(computeCardStatusFromBookings("end", siblings, "active"), "complete");
});

Deno.test("end: #866-shape — some reserved, rest returned, no out → active (do not over-complete)", () => {
  // Mid-cycle order: units never shipped sit `reserved`, so terminal < total.
  // Must stay active — order isn't done; the fix must not collapse this to complete.
  const siblings = [rental(6, { committed: 4, ended: 2 })];
  assertEquals(computeCardStatusFromBookings("end", siblings, "active"), "active");
});

Deno.test("end: #893-shape — rental still out → active", () => {
  const siblings = [rental(3, { held: 3 })];
  assertEquals(computeCardStatusFromBookings("end", siblings, "active"), "active");
});

Deno.test("end: blocked preserved", () => {
  const siblings = [rental(5, { ended: 5 })];
  assertEquals(computeCardStatusFromBookings("end", siblings, "blocked"), "blocked");
});

// ── computeCardActionFromBookings ──────────────────────────────────

// start side
Deno.test("action start: reserved → prep", () => {
  const siblings = [rental(5, { committed: 5 }), rental(3, { committed: 3 })];
  assertEquals(computeCardActionFromBookings("start", siblings, "planned"), {
    source: "fulfillment",
    value: "prep",
  });
});

Deno.test("action start: prepped-only → checkout", () => {
  const siblings = [rental(5, { staged: 5 })];
  assertEquals(computeCardActionFromBookings("start", siblings, "active"), {
    source: "fulfillment",
    value: "checkout",
  });
});

Deno.test("action start: mixed reserved + prepped → prep (still unprepped quantity)", () => {
  const siblings = [rental(5, { committed: 2, staged: 3 })];
  assertEquals(computeCardActionFromBookings("start", siblings, "active"), {
    source: "fulfillment",
    value: "prep",
  });
});

Deno.test("action start: fully out → null", () => {
  const siblings = [rental(5, { held: 5 }), rental(3, { held: 1, ended: 2 })];
  assertEquals(computeCardActionFromBookings("start", siblings, "active"), null);
});

Deno.test("action start: quote-only (nothing reserved/prepped) → null", () => {
  const siblings = [rental(5, { quoted: 5 })];
  assertEquals(computeCardActionFromBookings("start", siblings, "planned"), null);
});

Deno.test("action start: sale lines count (no sale filter on start) → prep", () => {
  const siblings = [sale(2, { committed: 2 })];
  assertEquals(computeCardActionFromBookings("start", siblings, "planned"), {
    source: "fulfillment",
    value: "prep",
  });
});

// end side
Deno.test("action end: out > 0 → return", () => {
  const siblings = [rental(5, { held: 5 })];
  assertEquals(computeCardActionFromBookings("end", siblings, "active"), {
    source: "fulfillment",
    value: "return",
  });
});

Deno.test("action end: nothing out yet → null", () => {
  const siblings = [rental(5, { committed: 5 })];
  assertEquals(computeCardActionFromBookings("end", siblings, "planned"), null);
});

Deno.test("action end: all returned → null", () => {
  const siblings = [rental(5, { ended: 5 })];
  assertEquals(computeCardActionFromBookings("end", siblings, "active"), null);
});

Deno.test("action end: sale-only out → null (sales excluded from end)", () => {
  const siblings = [sale(2, { held: 2 }), sale(1, { held: 1 })];
  assertEquals(computeCardActionFromBookings("end", siblings, "planned"), null);
});

Deno.test("action end: mixed sale(out) + rental(out) → return (rental drives)", () => {
  const siblings = [sale(2, { held: 2 }), rental(3, { held: 3 })];
  assertEquals(computeCardActionFromBookings("end", siblings, "active"), {
    source: "fulfillment",
    value: "return",
  });
});

// terminal / non-actionable statuses → null on either side
const NON_ACTIONABLE: CardStatus[] = ["blocked", "canceled", "complete", "draft"];
for (const current of NON_ACTIONABLE) {
  Deno.test(`action: ${current} start with reserved → null`, () => {
    const siblings = [rental(5, { committed: 5 })];
    assertEquals(computeCardActionFromBookings("start", siblings, current), null);
  });
  Deno.test(`action: ${current} end with out → null`, () => {
    const siblings = [rental(5, { held: 5 })];
    assertEquals(computeCardActionFromBookings("end", siblings, current), null);
  });
}

// ── cardPickBucket ───────────────────────────────────────────────────

const dest = (uid: string | null) => ({ uid, address: null, instructions: null, contact: null });

Deno.test("cardPickBucket: a :start leg the customer COLLECTS is customer-collect", () => {
  assertEquals(
    cardPickBucket({ destination: dest("store0000000000000000"), fulfillments: { leg: "start", customer_collecting: true } }),
    PICK_BUCKET_CUSTOMER_COLLECT,
  );
});

Deno.test("cardPickBucket: a :start leg we DELIVER is its destination uid", () => {
  assertEquals(
    cardPickBucket({ destination: dest("dest1000000000000000"), fulfillments: { leg: "start", customer_collecting: false } }),
    "dest1000000000000000",
  );
});

Deno.test("cardPickBucket: an :end leg reads customer_RETURNING, not collecting", () => {
  // Both polarities of the end arm, so a helper that read the start flag for
  // every leg (it has none here) cannot pass.
  assertEquals(
    cardPickBucket({ destination: dest("store0000000000000000"), fulfillments: { leg: "end", customer_returning: true } }),
    PICK_BUCKET_CUSTOMER_COLLECT,
  );
  assertEquals(
    cardPickBucket({ destination: dest("dest1000000000000000"), fulfillments: { leg: "end", customer_returning: false } }),
    "dest1000000000000000",
  );
});

Deno.test("cardPickBucket: no fulfillments payload is null, never a guess from destination.uid", () => {
  assertEquals(cardPickBucket({ destination: dest("store0000000000000000") }), null);
});

Deno.test("cardPickBucket: a delivered leg with no destination uid is null", () => {
  assertEquals(cardPickBucket({ destination: dest(null), fulfillments: { leg: "start", customer_collecting: false } }), null);
  assertEquals(cardPickBucket({ destination: null, fulfillments: { leg: "start", customer_collecting: false } }), null);
});

// ── eventCardUid / parseEventCardUid ────────────────────────────────

const PAIR = "e005eda3-42f3-4dde-add2-7fb96f632984";

Deno.test("eventCardUid — fulfillment, pair, side", () => {
  assertEquals(eventCardUid("xbuHnaf17Ixrnv2YIC9E", PAIR, "end"), `xbuHnaf17Ixrnv2YIC9E:${PAIR}:end`);
});

Deno.test("parseEventCardUid — reads back what eventCardUid wrote, both sides", () => {
  for (const side of ["start", "end"] as const) {
    assertEquals(parseEventCardUid(eventCardUid("ord1", PAIR, side)), { fulfillmentUid: "ord1", pairUid: PAIR, side });
  }
});

Deno.test("parseEventCardUid — null for anything that is not an event card id", () => {
  // An address-keyed id from before the pair re-key names no leg.
  assertEquals(parseEventCardUid("ord1:vTn8CTAwwJHEJZLBzsOw:end"), null);
  assertEquals(parseEventCardUid(`ord1:${PAIR}:middle`), null);
  assertEquals(parseEventCardUid(`:${PAIR}:start`), null);
  assertEquals(parseEventCardUid(`ord1:${PAIR}:start:extra`), null);
  // A to-do card's auto-id.
  assertEquals(parseEventCardUid("Zq3kP0aLmN8rT2vW4xYz"), null);
});

// ── cardFilesRecord ────────────────────────────────────────────────

Deno.test("cardFilesRecord: an event card's files are its fulfillment's", () => {
  const card = {
    uid: "card1",
    sources: [{ collection: "orders" as const, uid: "ord1" }, { collection: "fulfillments" as const, uid: "ful1" }],
  };
  assertEquals(cardFilesRecord(card), { collection: "fulfillments", uid: "ful1" });
});

Deno.test("cardFilesRecord: a purchase card's files are its purchase's", () => {
  const card = {
    uid: "card1",
    sources: [{ collection: "purchases" as const, uid: "po1" }],
    purchases: { number: 212, supplier: buildSupplierSnapshot({ uid: "sup1", name: "Baycom" }) },
  };
  assertEquals(cardFilesRecord(card), { collection: "purchases", uid: "po1" });
});

Deno.test("cardFilesRecord: any other card holds its own, a to-do linking a purchase included", () => {
  const own = { collection: "cards", uid: "card1" };
  assertEquals(cardFilesRecord({ uid: "card1", sources: [{ collection: "purchases", uid: "po1" }] }), own);
  assertEquals(cardFilesRecord({ uid: "card1", sources: [{ collection: "orders", uid: "ord1" }] }), own);
});

Deno.test("cardFilesRecord: a hand-made locked card with no source holds its own", () => {
  const card = { uid: "card1", sources: [], locked: ["card" as const, "sources" as const] };
  assertEquals(cardFilesRecord(card), { collection: "cards", uid: "card1" });
});
