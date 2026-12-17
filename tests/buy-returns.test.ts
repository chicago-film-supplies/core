/**
 * A Buy returned to its vendor (custody unification C19; rulings 227, 245–248,
 * 282, 296, 338, 350). The figures are the rulings' own worked examples.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  InboundBookingActions,
  InventoryLedgerSchema,
  MOVEMENT_KINDS,
  type MovementKindCode,
  movementMoneyFacts,
  type MovementTypeType,
} from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { applyInboundCustodyActions } from "../src/utils/bookings-inbound.ts";
import {
  type BuyRowMovement,
  planReturnPostings,
  purchaseReliefCents,
  receiptCostCents,
  type ReturnPosting,
  returnRestoreCents,
} from "../src/utils/buy-returns.ts";
import { CustodyRefusal } from "../src/utils/custody.ts";
import { remainingToBill } from "../src/utils/quantityAccounting.ts";
import { applyMovementToLedger, movementId, xeroPostingFor } from "../src/utils/movements.ts";
import { custodyOffers } from "../src/utils/custody-offers.ts";
import { emptyBookingBreakdown, stageCloses, stageOwned } from "../src/schemas/mod.ts";
import { deriveLadderStatus } from "../src/utils/custody-status.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";
import { payableLine, payablePrice } from "./helpers/payable.ts";
import { holdings, PURCHASE_B, ROW, STORE } from "./helpers/holdings.ts";

const PRODUCT = "AbCdEfGhIjKlMnOpQrSt";
let n = 0;
/** One row movement: `cents` signed as stored. */
const m = (type: MovementTypeType, quantity: number, cents: number, of?: string): BuyRowMovement => ({
  uid: `m${++n}`,
  type,
  quantity,
  cost: { amount_cents: cents, unit_cost: 0, unit_costs_cents: [] },
  reverses: null,
  sources: of === undefined ? [] : [{ collection: "transactions", uid: of }],
});
const post = (p: ReturnPosting): BuyRowMovement => m(p.type, p.quantity, p.amount_cents, p.uid_return);
const brief = (plan: ReturnPosting[]) => plan.map((p) => [p.type, p.quantity, p.amount_cents]);

// ── custody ──────────────────────────────────────────────────────────

Deno.test("a Buy goes back: held → ended leaves ownership, closes, and a complete purchase does not reopen (227, 254)", () => {
  const b = { type: "sale" as const, breakdown: { ...emptyBookingBreakdown(), held: 4 } };
  assertEquals(deriveLadderStatus("inbound", b), "complete");
  const ROW = ["leg", "row"];
  const back = applyInboundCustodyActions(b, [{ transition: "held_to_ended", quantity: 3, path_source_item: ROW }]);
  assertEquals([back.breakdown.held, back.breakdown.ended, back.status], [1, 3, "complete"]);
  assertEquals(back.transitions.map((t) => t.code), ["purchase_return"]);
  assert(stageOwned("inbound", "sale", "held") && !stageOwned("inbound", "sale", "ended") && stageCloses("inbound", "sale", "ended"));
  const undone = applyInboundCustodyActions({ type: "sale", breakdown: back.breakdown }, [{ transition: "ended_to_held", quantity: 3, path_source_item: ROW }]);
  assertEquals([undone.breakdown, undone.transitions[0].code], [b.breakdown, "purchase_return_undo"]);
});

Deno.test("a Buy's return is capped at the shelf: `held` never falls when its stock sells", () => {
  const b = { uid: PURCHASE_B, type: "sale" as const, breakdown: { ...emptyBookingBreakdown(), held: 10 } };
  const max = (onShelf: number) =>
    custodyOffers("inbound", b, [], { canStage: true, holdings: { holdings: holdings({ shelf: { quantity: onShelf } }), path_source_item: ROW, uid_store: STORE } })
      .find((o) => o.transition === "held_to_ended")?.max;
  assertEquals([max(50), max(4), max(0)], [10, 4, undefined]);
});

Deno.test("an arrived-damaged Buy unit goes back (248); a stocked one on a record names it, one movement per record", () => {
  const ROW = ["Leg00000000000000000", PRODUCT];
  const damaged = { type: "sale" as const, breakdown: { ...emptyBookingBreakdown(), damaged: 1, held: 3 } };
  const app = applyInboundCustodyActions(damaged, [{ transition: "damaged_to_damaged_settled", quantity: 1, path_source_item: ROW }]);
  assertEquals([app.transitions[0].code, app.transitions[0].service, app.status], ["purchase_return", { from: "damaged", to: null }, "complete"]);

  const rec = (s: string) => `3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b|flag|${PRODUCT}${s}`.slice(0, 64);
  const press = (type: "sale" | "rental", uids: (string | undefined)[]) =>
    applyInboundCustodyActions(
      { type, breakdown: damaged.breakdown },
      uids.map((uid) => ({ transition: "held_to_ended" as const, quantity: 1, path_source_item: ROW, ...(uid ? { uid_out_of_service: uid } : {}) })),
    );
  assertEquals(press("sale", [undefined, rec("")]).breakdown.ended, 2, "clean units and a record's, in one press");
  assertThrows(() => press("sale", [rec(""), rec("")]), CustodyRefusal, "same");
  assertThrows(() => press("rental", [rec("")]), CustodyRefusal, "names no record");
  const wire = (uid: string | undefined) =>
    InboundBookingActions.safeParse([
      { transition: "held_to_ended", quantity: 1, path_source_item: ["leg", PRODUCT] },
      { transition: "held_to_ended", quantity: 1, path_source_item: ["leg", PRODUCT], uid_out_of_service: uid },
    ]).success;
  assertEquals(wire(undefined), false, "the same movement twice");
});

// ── basis (246, 338) ─────────────────────────────────────────────────

const ledger = (held: number, basis: number) => ({
  ...getTestDoc(InventoryLedgerSchema, {}, { now: mockTimestamp }),
  quantity_held: held,
  quantity_in_service: held,
  quantity_rented_in: 0,
  total_cost_basis_cents: basis,
  store_breakdown: [],
});
const kind = (code: MovementKindCode) => ({
  uid: movementId("s", code, "p"),
  type: MOVEMENT_KINDS[code].type,
  ...movementMoneyFacts(code, "sale", []),
});
const fold = (code: MovementKindCode, l: ReturnType<typeof ledger>, q: number, cents: number, lines: boolean) =>
  applyMovementToLedger(
    l,
    {
      ...kind(code),
      quantity: q,
      lines: lines ? [{ quantity: q, location: { from: { collection: "locations", uid: "LocA0000000000000000" }, to: null } }] : [],
      cost: { amount_cents: cents, unit_cost: 0, unit_costs_cents: [] },
      custody: null,
      reverses: null,
      service: null,
      ladder: null,
      uid_booking: null,
    },
    new Map(),
    mockTimestamp,
  );

Deno.test("ruling 338: a return relieves its exact cost, or the average when that is more than the basis left", () => {
  const relieved = (q: number) => {
    const r = fold("purchase_return", ledger(10, 2_000), q, -300 * q, true);
    return [r.costAppliedCents, r.ledger.total_cost_basis_cents, r.basisUnderflowCents];
  };
  assertEquals(relieved(10), [-2_000, 0, 0], "$20 left, ten $3 units: $20 off stock");
  assertEquals(relieved(8), [-1_600, 400, 0], "eight: $16 off");
  assertEquals(relieved(6), [-1_800, 200, 0], "six cost $18, which is there");
  // A replay reads the amount the fold stored and relieves the same.
  assertEquals(fold("purchase_return", ledger(10, 2_000), 8, -1_600, true).costAppliedCents, -1_600);
  // The same cost on a write_off is the average: the exact branch is the return's alone.
  assertEquals(fold("write_off", ledger(10, 2_000), 6, -1_800, true).costAppliedCents, -1_200);
});

Deno.test("a return's posting leaves the ledger alone, even one owning nothing", () => {
  for (const code of ["return_write_down", "return_write_down_undo", "return_cost_difference", "return_cost_difference_undo", "return_leftover", "return_leftover_undo"] as const) {
    for (const l of [ledger(10, 2_000), ledger(0, 0)]) {
      const r = fold(code, l, 8, -1_600, false);
      assertEquals({ ...r.ledger, updated_at: null }, { ...l, updated_at: null }, code);
      assertEquals(r.costAppliedCents, -1_600, "what a writer stores is the posting");
    }
  }
});

Deno.test("ruling 246: a return and a receipt undo draw on ONE newest-first consumption", () => {
  // 5 @ $10, then 5 @ $12.
  const row = [m("purchase", 5, 5_000), m("purchase", 5, 6_000)];
  assertEquals(purchaseReliefCents(row, 2), 2_400);
  const returned = [...row, m("purchase_return", 2, -2_400)];
  assertEquals(purchaseReliefCents(returned, 4), 3 * 1_200 + 1_000, "a return counts as prior, as an undo does");
  assertEquals(purchaseReliefCents([...row, m("purchase_undo", 2, -2_400)], 4), 4_600);
  assertThrows(() => purchaseReliefCents(returned, 9), RangeError, "only 8");
  // Undone, its units are available again at their own cost.
  assertEquals(purchaseReliefCents([...returned, m("purchase_return_undo", 2, 2_400)], 5), 6_000);
  // A later receipt does not move what an earlier return took.
  assertEquals(purchaseReliefCents([...returned, m("purchase", 2, 4_000)], 5), 4_000 + 3 * 1_200);
});

Deno.test("undoing a return restores exactly what it relieved, in parts that sum to it", () => {
  const row = [m("purchase", 3, 1_000), m("purchase_return", 3, -1_000)];
  const one = returnRestoreCents(row, 1);
  const rest = returnRestoreCents([...row, m("purchase_return_undo", 1, one)], 2);
  assertEquals([one, rest, one + rest], [333, 667, 1_000]);
  // A limited return (338) restores the average it relieved, not the exact cost.
  assertEquals(returnRestoreCents([m("purchase", 10, 3_000), m("purchase_return", 8, -1_600)], 8), 1_600);
  assertThrows(() => returnRestoreCents(row, 4), RangeError);
});

Deno.test("ruling 245: 10 @ $10, receive 8, return 2, receive 2 costs $20", () => {
  const line = payableLine("sale", { quantity: 10, amount_cents: 10_000, landed_costs: [], price: payablePrice(10_000) });
  const row = [m("purchase", 8, 8_000), m("purchase_return", 2, -2_000)];
  assertEquals(receiptCostCents(line, row, 8, 2), 2_000);
  assertThrows(() => receiptCostCents(line, row, 8, 3), RangeError);
});

// ── billing (296) ────────────────────────────────────────────────────

Deno.test("ruling 296: what is left to bill is ordered less billed less returned, never below 0", () => {
  assertEquals([remainingToBill({ quantity: 10 }, 4, 2), remainingToBill({ quantity: 10 }, 9, 2), remainingToBill({ quantity: 10 }, 4)], [4, 0, 6]);
});

// ── Xero (282, 296, 338) ─────────────────────────────────────────────

/** 10 received at $3 each, `q` returned for `relieved`. */
const returnedRow = (q: number, relieved: number) => [m("purchase", 10, 3_000), m("purchase_return", q, -relieved)];
const state = (billed: number, over: { ordered?: number; received?: number } = {}) => ({
  ordered: over.ordered ?? 10,
  custody: { received: over.received ?? 10 },
  billed,
});

Deno.test("ruling 282's rows: not billed posts nothing; billed is written down; a credit reverses it; a voided credit re-posts", () => {
  let row = returnedRow(4, 1_200);
  assertEquals(planReturnPostings(row, state(0)), [], "not yet billed");
  const down = planReturnPostings(row, state(10));
  assertEquals(brief(down), [["return_write_down", 4, -1_200]]);
  row = [...row, ...down.map(post)];
  assertEquals(planReturnPostings(row, state(10)), [], "run twice, it answers nothing");
  const credited = planReturnPostings(row, state(6));
  assertEquals(brief(credited), [["return_write_down_undo", 4, 1_200]]);
  row = [...row, ...credited.map(post)];
  assertEquals(brief(planReturnPostings(row, state(10))), [["return_write_down", 4, -1_200]], "the credit was voided");
});

Deno.test("ruling 296: on a partly billed line the unbilled units absorb the returns first", () => {
  assertEquals(planReturnPostings(returnedRow(4, 1_200), state(6)), [], "the 4 unbilled are the 4 returned");
  assertEquals(brief(planReturnPostings(returnedRow(4, 1_200), state(7))), [["return_write_down", 1, -300]]);
  // Two are still to arrive: billed 8 of 10, received 8, returned 2, so 8 are kept or owed.
  assertEquals(planReturnPostings(returnedRow(2, 600), state(8, { received: 8 })), []);
  // An edit cut the line to 6 after 8 came in; the 2 past it went back, and the 6 kept are billed.
  assertEquals(planReturnPostings(returnedRow(2, 600), state(6, { ordered: 6, received: 8 })), []);
  // Over-billing is not a return: it is never written down past what went back.
  assertEquals(planReturnPostings([m("purchase", 10, 3_000)], state(12)), []);
  assertEquals(brief(planReturnPostings(returnedRow(1, 300), state(30))), [["return_write_down", 1, -300]]);
});

Deno.test("ruling 338: the difference comes off cost of sales when the units go back at cost, never while written down", () => {
  // Eight $3 units against $20 of basis: $16 relieved, $8 short of their cost.
  const unbilled = planReturnPostings(returnedRow(8, 1_600), state(0));
  assertEquals(brief(unbilled), [["return_cost_difference", 8, 800]], "never billed: at once");
  // Billed and not credited: the loss is the $16 that was left.
  let row = returnedRow(8, 1_600);
  const down = planReturnPostings(row, state(10));
  assertEquals(brief(down), [["return_write_down", 8, -1_600]]);
  row = [...row, ...down.map(post)];
  const credit = planReturnPostings(row, state(2));
  assertEquals(brief(credit), [["return_write_down_undo", 8, 1_600], ["return_cost_difference", 8, 800]], "the credit lands");
  row = [...row, ...credit.map(post)];
  assertEquals(brief(planReturnPostings(row, state(10))), [["return_write_down", 8, -1_600], ["return_cost_difference_undo", 8, -800]]);
  assertEquals(brief(planReturnPostings(returnedRow(10, 2_000), state(0))), [["return_cost_difference", 10, 1_000]], "all ten: $10");
});

Deno.test("ruling 350: five units worth $20, all returned at their own $15, expense the other $5", () => {
  const r = fold("purchase_return", ledger(5, 2_000), 5, -1_500, true);
  assertEquals([r.costAppliedCents, r.ledger.total_cost_basis_cents, r.ledger.average_unit_cost, r.basisUnderflowCents], [-2_000, 0, 0, 0]);
  // A replay reads the stored amount and relieves the same; one unit left is not the last.
  assertEquals(fold("purchase_return", ledger(5, 2_000), 5, -2_000, true).costAppliedCents, -2_000);
  assertEquals(fold("purchase_return", ledger(5, 2_000), 4, -1_200, true).costAppliedCents, -1_200);
  // Rented units are not CFS's: the last OWNED unit empties it.
  const rentedIn = { ...ledger(7, 2_000), quantity_rented_in: 2 };
  assertEquals(fold("purchase_return", rentedIn, 5, -1_500, true).costAppliedCents, -2_000);

  let row = [m("purchase", 5, 1_500), m("purchase_return", 5, -2_000)];
  const five = (billed: number) => {
    const plan = planReturnPostings(row, state(billed, { ordered: 5, received: 5 }));
    row = [...row, ...plan.map(post)];
    return brief(plan);
  };
  assertEquals(five(0), [["return_leftover", 5, -500]], "never billed: at once");
  assertEquals(five(0), [], "run twice, it answers nothing");
  assertEquals(five(5), [["return_write_down", 5, -2_000], ["return_leftover_undo", 5, 500]], "written down: the $20 is already expensed");
  assertEquals(five(0), [["return_write_down_undo", 5, 2_000], ["return_leftover", 5, -500]], "credited");
  // Undoing the return puts the whole $20 back and takes the $5 expense off.
  const back = returnRestoreCents(row, 5);
  assertEquals(back, 2_000);
  row = [...row, m("purchase_return_undo", 5, back)];
  assertEquals(five(0), [["return_leftover_undo", 5, 500]]);
});

Deno.test("an undone return takes its postings back, and each return's close to zero however billing moves", () => {
  // Two returns at different costs: 3 for $10.20, 2 for $6.80 (one $17 receipt of 5).
  const base = [m("purchase", 5, 1_700), m("purchase_return", 3, -1_020), m("purchase_return", 2, -680)];
  const [, a, b] = base;
  let row = [...base];
  const step = (billed: number, over = {}) => {
    const plan = planReturnPostings(row, state(billed, { ordered: 5, received: 5, ...over }));
    row = [...row, ...plan.map(post)];
    return plan;
  };
  // A seeded walk over every billed count; the books end where they began.
  let seed = 7;
  for (let i = 0; i < 200; i++) {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    step(seed % 6);
    const net = (uid: string) => row.filter((x) => x.sources.some((s) => s.uid === uid)).reduce((sum, x) => sum + (x.cost?.amount_cents ?? 0), 0);
    const units = row.reduce((sum, x) => sum + (x.type === "return_write_down" ? x.quantity : x.type === "return_write_down_undo" ? -x.quantity : 0), 0);
    assertEquals(units, seed % 6, "every billed unit past the 0 kept is written down");
    assert(net(a.uid) <= 0 && net(a.uid) >= -1_020 && net(b.uid) <= 0 && net(b.uid) >= -680);
  }
  step(5);
  assertEquals(row.reduce((sum, x) => sum + (x.type.startsWith("return_") ? x.cost?.amount_cents ?? 0 : 0), 0), -1_700);
  row = [...row, m("purchase_return_undo", 5, 1_700)];
  step(5);
  assertEquals(row.reduce((sum, x) => sum + (x.type.startsWith("return_") ? x.cost?.amount_cents ?? 0 : 0), 0), 0);
  assertEquals(step(5), []);
});

Deno.test("what each posts: the return nothing, a write-down 5700 against 1400, its undo and the difference back, the fleet by hand", () => {
  const on = (code: MovementKindCode, product: "sale" | "rental") =>
    xeroPostingFor({ uid_product: PRODUCT, type: MOVEMENT_KINDS[code].type, ...movementMoneyFacts(code, product, []) }, product, -100, null);
  for (const code of ["purchase_return", "purchase_return_undo"] as const) {
    assertEquals(on(code, "sale"), { kind: "skip", reason: "return_posts_separately" });
  }
  const bill = (direction: 1 | -1) => ({ kind: "bill", asset_account: 1400, offset_account: 5700, direction, zero_total: true }) as const;
  assertEquals(on("return_write_down", "sale"), bill(-1));
  assertEquals(on("return_write_down_undo", "sale"), bill(1));
  assertEquals(on("return_cost_difference", "sale"), bill(1));
  assertEquals(on("return_cost_difference_undo", "sale"), bill(-1));
  assertEquals(on("return_leftover", "sale"), bill(-1));
  assertEquals(on("return_leftover_undo", "sale"), bill(1));
  assertEquals(on("return_write_down", "rental"), { kind: "manual", reason: "capitalised_disposal" });
});
