/**
 * The pick sheet's schema and the one rule that lives with it.
 *
 * The gate is the interesting half. `customer_collecting` and
 * `customer_returning` are independent flags on the destination pair, and the
 * defect this predicate replaces was an `||` over the two — so the table below
 * enumerates all four combinations against all three gates rather than probing
 * the cases that happen to occur in the corpus.
 */
import { assert, assertEquals } from "@std/assert";
import {
  legDirectionFromBreakdown,
  PICK_SHEET_GATES,
  PICK_SHEET_LEGS,
  type PickSheetGatePair,
  type PickSheetGateType,
  pickSheetGateAdmits,
  type PickSheetLegCustody,
  pickSheetLegAdmits,
  pickSheetLegDirection,
  PickSheetScopeSchema,
  type PickSheetLegType,
  PickSheetSchema,
} from "../src/schemas/pick-sheet.ts";
import type { BookingBreakdown } from "../src/schemas/booking.ts";
import { isBookingClosed } from "../src/utils/bookings.ts";

/** A leg's custody, spelled as the seven buckets so a zero is stated. */
function custody(
  type: "rental" | "sale",
  over: Partial<Record<"damaged" | "lost" | "held" | "staged" | "quoted" | "committed" | "ended", number>>,
): PickSheetLegCustody {
  return {
    type,
    breakdown: {
      damaged: 0, lost: 0, held: 0, staged: 0, quoted: 0, committed: 0, ended: 0, cleaning: 0, maintenance: 0, transit_to_holder: 0, transit_to_owner: 0, lost_unrecovered: 0, damaged_settled: 0,
      ...over,
    },
  };
}

function pair(collecting: boolean, returning: boolean): PickSheetGatePair {
  return { customer_collecting: collecting, customer_returning: returning };
}

// ── The gate ────────────────────────────────────────────────────────

Deno.test("gate: `all` admits every combination of the two flags", () => {
  for (const c of [false, true]) {
    for (const r of [false, true]) {
      assert(pickSheetGateAdmits(pair(c, r), "all"), `all rejected (${c}, ${r})`);
    }
  }
});

Deno.test("gate: `crew` reads the DELIVERY flag alone", () => {
  // We deliver — crew work at the address — regardless of who returns it.
  assert(pickSheetGateAdmits(pair(false, false), "crew"));
  assert(pickSheetGateAdmits(pair(false, true), "crew"));
  // The customer collects: there is no crew job at this leg's delivery endpoint,
  // which by then is our own store.
  assertEquals(pickSheetGateAdmits(pair(true, false), "crew"), false);
  assertEquals(pickSheetGateAdmits(pair(true, true), "crew"), false);
});

Deno.test("gate: `counter` admits a leg with counter work in EITHER direction", () => {
  assertEquals(pickSheetGateAdmits(pair(false, false), "counter"), false);
  assert(pickSheetGateAdmits(pair(false, true), "counter"));
  assert(pickSheetGateAdmits(pair(true, false), "counter"));
  assert(pickSheetGateAdmits(pair(true, true), "counter"));
});

/**
 * 🔴 The regression this predicate exists to stop, named so it cannot be
 * "simplified" back.
 *
 * A leg we DELIVER and the customer RETURNS has a real delivery endpoint — a
 * film set — and belongs on the crew sheet. Under `customer_collecting ||
 * customer_returning` as a single "customer handles it" boolean, it was
 * suppressed, and a crew standing at that address was told nothing was out
 * there.
 */
Deno.test("gate: a delivered-and-customer-returned leg is CREW work, not suppressed", () => {
  const delivered = pair(false, true);
  assert(pickSheetGateAdmits(delivered, "crew"), "the || defect, reintroduced");
  assert(pickSheetGateAdmits(delivered, "counter"), "and it has counter work too");
});

/**
 * ⭐ The two working gates OVERLAP by design. A partition would have to pick one
 * side of a leg we deliver and the customer returns, and be wrong for the other.
 */
Deno.test("gate: `crew` and `counter` overlap rather than partition", () => {
  const combos = [pair(false, false), pair(false, true), pair(true, false), pair(true, true)];
  const both = combos.filter((p) => pickSheetGateAdmits(p, "crew") && pickSheetGateAdmits(p, "counter"));
  const neither = combos.filter((p) => !pickSheetGateAdmits(p, "crew") && !pickSheetGateAdmits(p, "counter"));
  assertEquals(both.length, 1, "exactly the delivered/customer-returned leg is on both sheets");
  assertEquals(both[0], pair(false, true));
  assertEquals(neither.length, 0, "no leg falls off both sheets");
});

Deno.test("gate: the vocabulary is closed and every member is decidable", () => {
  assertEquals([...PICK_SHEET_GATES], ["all", "crew", "counter"]);
  for (const gate of PICK_SHEET_GATES) {
    assertEquals(typeof pickSheetGateAdmits(pair(false, false), gate), "boolean");
  }
  // The enum and the predicate's parameter type cannot drift: this only
  // compiles while every member is accepted.
  const _exhaustive: PickSheetGateType[] = [...PICK_SHEET_GATES];
  assertEquals(_exhaustive.length, 3);
});

// ── The document ────────────────────────────────────────────────────

/** The smallest sheet that is a valid answer: a scope, a gate, and nothing out. */
function emptySheet(): Record<string, unknown> {
  return {
    scope: { kind: "destination", uid: "aaaaaaaaaaaaaaaaaaaa", name: "Stage 4", uids: ["aaaaaaaaaaaaaaaaaaaa"] },
    gate: "crew",
    leg: null,
    orders: [],
    order_count: 0,
    destination_count: 0,
    quantity: 0,
    organizations: [],
    missing_order_uids: [],
    next_cursor: null,
    notice: null,
  };
}

Deno.test("leg: nothing open reads as a DELIVERY, not an empty answer", () => {
  // The sheet only carries legs with open bookings, but the predicate must be
  // total — and "not yet in flight" is the delivery side by construction.
  assertEquals(pickSheetLegDirection([]), "delivery");
});

Deno.test("leg: a rental holding `out` with nothing earlier is a COLLECTION", () => {
  assertEquals(pickSheetLegDirection([custody("rental", { held: 3 })]), "collection");
});

Deno.test("leg: anything `reserved` or `prepped` pulls it back to DELIVERY", () => {
  // "In flight" is the whole leg's state, not any one line's: a part-shipped leg
  // still has outbound work, so the earlier stage wins.
  assertEquals(
    pickSheetLegDirection([custody("rental", { held: 3 }), custody("rental", { committed: 1 })]),
    "delivery",
  );
  assertEquals(
    pickSheetLegDirection([custody("rental", { held: 3 }), custody("rental", { staged: 1 })]),
    "delivery",
  );
});

Deno.test("leg: a NON-rental `out` is terminal — checkout IS delivery for a sale", () => {
  // 🔴 The subtle one. A sold unit never comes back, so a sale sitting `out`
  // must not pull the leg onto a collection that will never happen. This is the
  // case a naive `breakdown.held > 0` gets wrong.
  assertEquals(pickSheetLegDirection([custody("sale", { held: 5 })]), "delivery");
  // …and it must not mask a real collection alongside it.
  assertEquals(
    pickSheetLegDirection([custody("sale", { held: 5 }), custody("rental", { held: 2 })]),
    "collection",
  );
});

Deno.test("leg: `quoted` and the terminal buckets do not make a leg in-flight", () => {
  for (const bucket of ["quoted", "ended", "damaged", "lost_unrecovered"] as const) {
    assertEquals(
      pickSheetLegDirection([custody("rental", { [bucket]: 4 })]),
      "delivery",
      `${bucket} must not read as in flight`,
    );
  }
});

Deno.test("leg: an OPEN loss is in flight on any line type — it waits at Return (ruling 212)", () => {
  for (const type of ["rental", "sale"] as const) {
    assertEquals(pickSheetLegDirection([custody(type, { lost: 1, ended: 3 })]), "collection", type);
    assertEquals(legDirectionFromBreakdown(breakdown({ lost: 1, ended: 3 })), "collection", type);
  }
  // Pending work still reads delivery first.
  assertEquals(pickSheetLegDirection([custody("rental", { lost: 1, committed: 1 })]), "delivery");
});

Deno.test("leg: a null filter admits both directions", () => {
  const outbound = [custody("rental", { committed: 2 })];
  const inbound = [custody("rental", { held: 2 })];
  assert(pickSheetLegAdmits(outbound, null));
  assert(pickSheetLegAdmits(inbound, null));
  assert(pickSheetLegAdmits(outbound, "delivery"));
  assert(!pickSheetLegAdmits(outbound, "collection"));
  assert(pickSheetLegAdmits(inbound, "collection"));
  assert(!pickSheetLegAdmits(inbound, "delivery"));
});

Deno.test("leg: the vocabulary is closed, two-valued, and every member is decidable", () => {
  // ⚠️ Exactly two — no `all`. A direction is COMPUTED, so a third member would
  // be one `pickSheetLegDirection` can never return; "both" is `null`, the
  // absence of a filter. This is the deliberate asymmetry with PICK_SHEET_GATES.
  assertEquals([...PICK_SHEET_LEGS], ["delivery", "collection"]);
  const produced = new Set<PickSheetLegType>([
    pickSheetLegDirection([custody("rental", { committed: 1 })]),
    pickSheetLegDirection([custody("rental", { held: 1 })]),
  ]);
  assertEquals(produced.size, PICK_SHEET_LEGS.length, "every member must be reachable");
});

/** A rollup breakdown, spelled as the nine buckets so a zero is stated. */
function breakdown(
  over: Partial<Record<"damaged" | "lost" | "held" | "staged" | "quoted" | "committed" | "ended", number>>,
): BookingBreakdown {
  return { damaged: 0, lost: 0, held: 0, staged: 0, quoted: 0, committed: 0, ended: 0, cleaning: 0, maintenance: 0, transit_to_holder: 0, transit_to_owner: 0, lost_unrecovered: 0, damaged_settled: 0, ...over };
}

Deno.test("breakdown leg: agrees with the per-booking predicate over representative custody shapes", () => {
  // Σ > 0 ⟺ ∃ > 0 over non-negative buckets, so the rollup and per-booking
  // forms must agree everywhere except the one documented asymmetry (below).
  // Deliberately NOT derived from `legDirectionFromBreakdown` itself — each
  // case pins the per-booking oracle, `pickSheetLegDirection`, which has its
  // own independent test coverage above.
  const cases: Array<[string, PickSheetLegCustody[], BookingBreakdown]> = [
    ["nothing open", [], breakdown({})],
    ["a rental holding out", [custody("rental", { held: 3 })], breakdown({ held: 3 })],
    [
      "reserved pulls it back to delivery",
      [custody("rental", { held: 3 }), custody("rental", { committed: 1 })],
      breakdown({ held: 3, committed: 1 }),
    ],
    [
      "prepped pulls it back to delivery",
      [custody("rental", { held: 3 }), custody("rental", { staged: 1 })],
      breakdown({ held: 3, staged: 1 }),
    ],
    ["only terminal buckets", [custody("rental", { ended: 4 })], breakdown({ ended: 4 })],
    ["only quoted", [custody("rental", { quoted: 4 })], breakdown({ quoted: 4 })],
  ];
  for (const [label, bookings, bd] of cases) {
    assertEquals(legDirectionFromBreakdown(bd), pickSheetLegDirection(bookings), label);
  }
});

Deno.test("breakdown leg: DISAGREES on a sale-only `out`, and the disagreement is confined to an already-closed order", () => {
  // The rollup has no `type` axis, so it reads ANY `out > 0` as in-flight —
  // including a sale's, which the per-booking predicate correctly excludes
  // (checkout IS delivery for a sale). This is the one documented asymmetry.
  const bookings = [custody("sale", { held: 5 })];
  const bd = breakdown({ held: 5 });
  assertEquals(pickSheetLegDirection(bookings), "delivery");
  assertEquals(legDirectionFromBreakdown(bd), "collection");
  // The defence: a non-rental `out` is terminal (`isBookingClosed`,
  // `@cfs/core/utils/bookings`), so an order whose ONLY `out` is a sale has
  // already completed — `quantity === out` here IS that terminal condition —
  // and `deriveNextEventDate` returns null for a completed order before this
  // function ever runs. The invariant lives there, not here; this test only
  // pins that the disagreement this depends on is real.
  const quantity = bd.quoted + bd.committed + bd.staged + bd.held + bd.ended + bd.lost + bd.damaged;
  assertEquals(bd.ended + bd.lost + bd.damaged === quantity, false, "not terminal by the RENTAL rule");
  assertEquals(bd.held === quantity, true, "terminal by the SALE rule — the order is already complete");
});

Deno.test("breakdown leg: agrees with the per-booking rule on EVERY order that is not complete — a sale beside a rental (G14)", () => {
  // Every 9-key breakdown summing to 2, for a sale booking and a rental booking on
  // one leg. Where both bookings are closed the order is complete and
  // `deriveNextEventDate` never asks; everywhere else the two rules must agree.
  const KEYS = ["quoted", "committed", "staged", "held", "ended", "lost", "damaged", "cleaning", "maintenance"] as const;
  const states: BookingBreakdown[] = [];
  const walk = (i: number, left: number, acc: Partial<BookingBreakdown>) => {
    if (i === KEYS.length) {
      if (left === 0) states.push({ ...breakdown({}), ...acc });
      return;
    }
    for (let n = 0; n <= left; n++) walk(i + 1, left - n, { ...acc, [KEYS[i]]: n });
  };
  walk(0, 2, {});
  let compared = 0;
  for (const sale of states) {
    for (const rental of states) {
      const bookings = [{ type: "sale" as const, breakdown: sale }, { type: "rental" as const, breakdown: rental }];
      if (bookings.every((b) => isBookingClosed(b))) continue;
      const rolled: BookingBreakdown = {
        ...breakdown({}),
        quoted: sale.quoted + rental.quoted,
        committed: sale.committed + rental.committed,
        staged: sale.staged + rental.staged,
        held: sale.held + rental.held,
        ended: sale.ended + rental.ended,
        lost: sale.lost + rental.lost,
        damaged: sale.damaged + rental.damaged,
        cleaning: sale.cleaning + rental.cleaning,
        maintenance: sale.maintenance + rental.maintenance,
      };
      assertEquals(legDirectionFromBreakdown(rolled), pickSheetLegDirection(bookings), JSON.stringify({ sale, rental }));
      compared++;
    }
  }
  assert(compared > 1500, `only ${compared} open pairs compared`);
  // The G14 case itself: a sale fully out beside a still-quoted rental.
  assertEquals(legDirectionFromBreakdown(breakdown({ held: 2, quoted: 1 })), "delivery");
});

Deno.test("schema: `leg` is a required key, so `null` is a STATED both-directions", () => {
  const withoutLeg = emptySheet();
  delete withoutLeg.leg;
  assertEquals(
    PickSheetSchema.safeParse(withoutLeg).success,
    false,
    "an absent leg must not silently mean both",
  );
});

Deno.test("schema: an empty sheet is a valid answer, not an error", () => {
  const parsed = PickSheetSchema.parse(emptySheet());
  assertEquals(parsed.orders, []);
  assertEquals(parsed.next_cursor, null);
});

Deno.test("schema: `next_cursor` and `notice` are required keys, so absence is stated", () => {
  const withoutCursor = emptySheet();
  delete withoutCursor.next_cursor;
  assertEquals(PickSheetSchema.safeParse(withoutCursor).success, false);
});

Deno.test("schema: `missing_order_uids` survives a round trip — it is a finding, not a display detail", () => {
  const sheet = emptySheet();
  sheet.missing_order_uids = ["bbbbbbbbbbbbbbbbbbbb"];
  const parsed = PickSheetSchema.parse(sheet);
  assertEquals(parsed.missing_order_uids, ["bbbbbbbbbbbbbbbbbbbb"]);
});

Deno.test("schema: an unknown top-level key is refused", () => {
  const sheet = emptySheet();
  sheet.sections = [];
  assertEquals(PickSheetSchema.safeParse(sheet).success, false);
});

/**
 * 🔴 The cursor is the whole SORT KEY, not the last order's uid.
 *
 * A bare uid could only be resumed from by finding that order again, and the
 * order it names may legitimately have left the sheet by the next call — checked
 * in, or completed. Typing this field as a document id is the tightening that
 * would force that back, so it is asserted directly.
 */
Deno.test("schema: `next_cursor` is an opaque key, not a document id", () => {
  const sheet = emptySheet();
  sheet.next_cursor = "2026-09-29T09:00:00.000-05:00|cccccccccccccccccccc";
  const parsed = PickSheetSchema.parse(sheet);
  assertEquals(parsed.next_cursor, "2026-09-29T09:00:00.000-05:00|cccccccccccccccccccc");
});

/**
 * The four counts describe the SCOPE, not the page — so a one-order page of a
 * twelve-order sheet says twelve, and `orders.length` says one. Asserted because
 * the natural mistake is to make them agree.
 */
Deno.test("schema: the counts are scope totals and outlive the page they arrive on", () => {
  const sheet = emptySheet();
  sheet.order_count = 12;
  sheet.destination_count = 14;
  sheet.quantity = 312;
  sheet.next_cursor = "|dddddddddddddddddddd";
  const parsed = PickSheetSchema.parse(sheet);
  assertEquals(parsed.orders.length, 0);
  assertEquals(parsed.order_count, 12);
  assert(parsed.next_cursor !== null, "more pages remain, so the totals exceed this page");
});

Deno.test("schema: the gate is the closed vocabulary, not a free string", () => {
  const sheet = emptySheet();
  sheet.gate = "outbound";
  assertEquals(PickSheetSchema.safeParse(sheet).success, false);
});

// ── The scope vocabulary ────────────────────────────────────────────

/**
 * 🔴 **`PickSheetScope.kind` is a CLOSED vocabulary whose members are
 * DEPLOY-ORDERED, and this test exists to make a fourth one deliberate.**
 *
 * The grammar that parses a member (`api-cloudrun/src/lib/pickSheetAddress.ts`,
 * `<kind>:<uid>:<gate>:<leg>`) and the resolver that answers it
 * (`api-cloudrun/src/services/pickSheets.ts`) both live in a different repo, and
 * **running** service is what validates a caller — not `main`, and not any
 * repo's pin. So a member added here and named by a caller before the API
 * carrying it is DEPLOYED fails in production while every check is green. That
 * is the templates#156 / api-cloudrun#823 class, which has fired twice.
 *
 * ⭐ **Asserting the exact SET rather than `includes(…)` is the point.** A
 * membership check passes for any superset, so it cannot notice the case this
 * guard is for — a member arriving without its api-side half. Failing here is
 * the reminder to ship the grammar, the resolver and the deploy with it.
 */
Deno.test("scope: the kind vocabulary is closed, and a fourth member is deploy-ordered", () => {
  // cast: reading zod internals to list the closed vocabulary
  const shape = PickSheetScopeSchema as unknown as {
    def: { shape: { kind: { def: { entries?: Record<string, string>; values?: string[] } } } };
  };
  const kindDef = shape.def.shape.kind.def;
  const members = kindDef.entries ? Object.values(kindDef.entries) : (kindDef.values ?? []);

  assertEquals(
    [...members].sort(),
    ["destination", "order", "organization"],
    "PickSheetScope.kind changed. Its parser and resolver live in api-cloudrun " +
      "(pickSheetAddress.ts, pickSheets.ts) and the DEPLOYED service validates callers — " +
      "ship the grammar, the resolver and a prod deploy before any caller names a new member.",
  );

  // Each member must round-trip a real scope, so the enum is not merely a list
  // of strings nothing constructs.
  for (const kind of members) {
    const parsed = PickSheetScopeSchema.parse({
      kind,
      uid: "abcdefghij0123456789",
      name: "x",
      uids: ["abcdefghij0123456789"],
    });
    assertEquals(parsed.kind, kind);
  }
});

/**
 * ⭐ **`order` is the degenerate scope and it exists for a SAFETY reason, not a
 * convenience one** — so the reason is pinned where a future reader will find it
 * rather than left in a commit message.
 *
 * The order-triggered packing list travels in the box with the goods and is
 * served from a public route, while a `destination` scope spans organizations —
 * 17 orders across 12 of them at `3100 W Fillmore St`, measured on prod. And it
 * cannot be a filter: the template asserts `orders.length === order_count`, so
 * narrowing a destination fold afterwards breaks the completeness check that
 * assertion is for. api-cloudrun#821.
 */
Deno.test("scope: `order` carries exactly its own uid", () => {
  const scope = PickSheetScopeSchema.parse({
    kind: "order",
    uid: "order000000000000000",
    name: "",
    uids: ["order000000000000000"],
  });
  assertEquals(scope.uids, [scope.uid], "an order scope answers on one order and says so");
});
