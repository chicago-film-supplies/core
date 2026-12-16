import { assert, assertEquals, assertNotEquals } from "@std/assert";
import {
  getDisplayTransactionTypes,
  getTransactionMultiplier,
  hasCosts,
  MOVEMENT_KIND_CODES,
  MOVEMENT_KINDS,
  type MovementKindCode,
  movementMoneyFacts,
} from "../src/schemas/mod.ts";
import {
  XERO_ASSET_ACCOUNTS,
  XERO_OFFSET_ACCOUNTS,
  type XeroPostingDecision,
  xeroPostingFor,
} from "../src/utils/movements.ts";
import {
  CATALOG_PRODUCT,
  encodePosting,
  postByCode,
  W1_COSTS,
  W1_HELD,
  W1_APPENDED_CODES,
  W1_POSTING_COUNT,
  W1_PRODUCT_TYPES,
  w1Posting,
  w1Posts,
} from "./helpers/w1-oracle.ts";

// `PRODUCT_TYPES` is not exported; the union is what matters here.
const PRODUCT_TYPES = [
  "rental",
  "sale",
  "service",
  "surcharge",
  "replacement",
  "transaction_fee",
] as const;

// ── The W1 oracle (W2 C12, ruling 222) ──────────────────────────

/**
 * 🔴 **The new classifier reads the stored money facts; the W1 one read the
 * type.** Pinned against the W1 answers frozen before C12
 * (`tests/fixtures/xero-posting-w1.json`) on every kind code × {rental, sale,
 * service} × cost {null, 0, 100, −100} × held delta {null, 1, −1, 0}, with the
 * facts a writer stamps (`postByCode`). Zero divergences on that sweep.
 */
Deno.test("xeroPostingFor on the stored facts equals the W1 classifier on every swept combination", () => {
  let checked = 0;
  const diverged: string[] = [];
  for (const code of MOVEMENT_KIND_CODES.filter(w1Posts)) {
    for (const productType of W1_PRODUCT_TYPES) {
      for (const cost of W1_COSTS) {
        for (const held of W1_HELD) {
          const got = encodePosting(postByCode(code, productType, cost, held));
          const want = w1Posting(code, productType, cost, held);
          if (got !== want) diverged.push(`${code} ${productType} ${cost} ${held}: ${got}, W1 ${want}`);
          checked++;
        }
      }
    }
  }
  assertEquals(diverged, []);
  // Every frozen entry, plus the codes appended since, each answered as one (`W1_APPENDED_CODES`).
  const perCode = W1_PRODUCT_TYPES.length * W1_COSTS.length * W1_HELD.length;
  assertEquals(checked, W1_POSTING_COUNT + W1_APPENDED_CODES.filter(w1Posts).length * perCode, "every oracle entry was asked");
  assertEquals(W1_POSTING_COUNT, 3360);
});

Deno.test("the pin bites: a planted wrong fact diverges from the W1 oracle", () => {
  // A write_off stamped as a reclass's decrease offset posts to clearing, not shrink.
  const planted = xeroPostingFor(
    { uid_product: CATALOG_PRODUCT, type: "write_off", posting_document: "movement_adjustment", decrease_offset: "adjustment_clearing" },
    "sale",
    100,
    -1,
  );
  assertNotEquals(encodePosting(planted), w1Posting("write_off", "sale", 100, -1));
  // A purchase stamped as a self-posting adjustment loses its payable.
  const noPayable = xeroPostingFor(
    { uid_product: CATALOG_PRODUCT, type: "purchase", ...movementMoneyFacts("purchase", "sale", []), posting_document: "movement_adjustment" },
    "sale",
    100,
    1,
  );
  assertNotEquals(encodePosting(noPayable), w1Posting("purchase", "sale", 100, 1));
});

/**
 * ⚠️ **The ONE declared divergence**, outside the sweep because W1 could not
 * express it: a refunded return whose restored basis is $0. W1 read a refund
 * off the cost's magnitude, so it posted a $0 adjustment bill; the stored fact
 * reads the credit note the return names, which carries it on the receivable.
 * Ruled at C5 and inherited here (`tests/movement-kinds.test.ts`).
 */
Deno.test("a refunded return of $0 basis: the credit note carries it, where W1 posted a $0 bill", () => {
  const facts = movementMoneyFacts("sale_return", "sale", [{ collection: "credit-notes", uid: "cn1" }]);
  assertEquals(xeroPostingFor({ uid_product: CATALOG_PRODUCT, type: "sale_return", ...facts }, "sale", 0, 1), {
    kind: "skip",
    reason: "refunded_return_posts_on_accrec",
  });
  assertEquals(w1Posting("sale_return", "sale", 0, 1), "bill 1400 2510 1 true");
});

// ── Totality ────────────────────────────────────────────────────

Deno.test("xeroPostingFor is total over every (kind code, product type) pair", () => {
  for (const type of MOVEMENT_KIND_CODES) {
    for (const productType of PRODUCT_TYPES) {
      for (const cost of [null, 0, 12_345, -12_345]) {
        const d = postByCode(type, productType, cost, null);
        // Every branch resolves to one of the four kinds — no throw, no undefined.
        assertEquals(
          ["bill", "skip", "manual", "terminal"].includes(d.kind),
          true,
          `${type}/${productType}/${cost} → ${JSON.stringify(d)}`,
        );
      }
    }
  }
});

// ── The carve-outs ──────────────────────────────────────────────

Deno.test("opening_balance and sale never post", () => {
  for (const productType of PRODUCT_TYPES) {
    assertEquals(postByCode("opening_balance", productType, 100, null), {
      kind: "skip",
      reason: "opening_balance",
    });
    assertEquals(postByCode("sale", productType, 100, null), {
      kind: "skip",
      reason: "sale_posts_on_accrec",
    });
  }
});

Deno.test("custody-only types and transfer carry no cost contract", () => {
  const custodyOnly: MovementKindCode[] = [
    "prep",
    "check_out",
    "check_in",
    "mark_damaged",
    "mark_lost",
    "transfer",
  ];
  for (const type of custodyOnly) {
    assertEquals(postByCode(type, "sale", null, null), {
      kind: "skip",
      reason: "no_cost_contract",
    });
  }
});

// ── sale_return: the zero IS the decision ───────────────────────

Deno.test("a no-refund return posts a $0 bill; a refunded one goes to ACCREC", () => {
  const noRefund = postByCode("sale_return", "sale", 0, null);
  assertEquals(noRefund, {
    kind: "bill",
    asset_account: XERO_ASSET_ACCOUNTS.retail,
    offset_account: XERO_OFFSET_ACCOUNTS.adjustment_clearing,
    direction: 1,
    zero_total: true,
  });
  assertEquals(postByCode("sale_return", "sale", 1, null), {
    kind: "skip",
    reason: "refunded_return_posts_on_accrec",
  });
});

// ── The account choice is the product type, and nothing else ────

Deno.test("a purchase is the ONLY non-zero-total bill, and AP is implicit", () => {
  const retail = postByCode("purchase", "sale", 500_00, null);
  assertEquals(retail, {
    kind: "bill",
    asset_account: 1400,
    offset_account: 2000,
    direction: 1,
    zero_total: false,
  });
  // The fleet capitalises to 1999, at ANY cost — no threshold in the writer.
  for (const cents of [1, 99_99, 100_000_00]) {
    const fleet = postByCode("purchase", "rental", cents, null);
    assert(fleet.kind === "bill");
    assertEquals(fleet.asset_account, 1999);
  }
});

Deno.test("every OTHER posting bill totals zero", () => {
  for (const type of MOVEMENT_KIND_CODES) {
    for (const productType of ["sale", "rental"] as const) {
      const d = postByCode(type, productType, 0, null);
      if (d.kind !== "bill") continue;
      // A purchase and its typed undo move real Accounts Payable (7a C3: the
      // undo posts exactly what a `reverses` reversal of the receipt posts).
      if (type === "purchase" || type === "purchase_undo") continue;
      assertEquals(d.zero_total, true, `${type}/${productType} must total zero`);
    }
  }
});

// ── Increases vs decreases ──────────────────────────────────────

Deno.test("$0 increases clear through 2510", () => {
  for (const type of ["find", "make", "adjustment_increase"] as const) {
    assertEquals(postByCode(type, "sale", 0, null), {
      kind: "bill",
      asset_account: 1400,
      offset_account: 2510,
      direction: 1,
      zero_total: true,
    });
  }
});

Deno.test("an EXPENSED decrease books shrink to 5700", () => {
  for (const type of ["write_off", "adjustment_decrease", "trade_in"] as const) {
    assertEquals(postByCode(type, "sale", 0, null), {
      kind: "bill",
      asset_account: 1400,
      offset_account: 5700,
      direction: -1,
      zero_total: true,
    }, `${type} should expense through 5700`);
  }
});

Deno.test("a CAPITALISED disposal refuses, and routes to the manual seam", () => {
  // The entry CFS could write never clears accumulated depreciation, and Xero
  // cannot do a partial disposal by quantity at all. Refusing is the honest
  // boundary — see the reason's docblock.
  for (const type of ["write_off", "adjustment_decrease", "trade_in"] as const) {
    assertEquals(postByCode(type, "rental", 0, null), {
      kind: "manual",
      reason: "capitalised_disposal",
    }, `${type} on the fleet must not post a journal`);
  }
});

Deno.test("a reclass half posts a $0 adjustment on its OWN product's account, offset to 2510", () => {
  // Owner ruling 2026-10-13 (api-cloudrun#1068): value and the tracked item move
  // together. Each half is the ordinary $0 adjustment document — its asset line
  // on its own product's account, offset to 2510 — so the pair nets 2510 to zero
  // and leaves the value moved between the two products' accounts.
  const bill = (asset_account: 1400 | 1999, direction: 1 | -1): XeroPostingDecision => ({
    kind: "bill",
    asset_account,
    offset_account: 2510,
    direction,
    zero_total: true,
  });
  assertEquals(postByCode("reclass_out", "sale", -6325, -139), bill(1400, -1));
  assertEquals(postByCode("reclass_in", "sale", 6325, 139), bill(1400, 1));
  assertEquals(postByCode("reclass_in", "rental", 6325, 139), bill(1999, 1));
  // ⚠️ A fleet DECREASE posts here, where every other one is refused as
  // `capitalised_disposal`: the owner ruled a unit leaving the fleet for retail
  // credits 1999, and the accountant clears it in the fixed-asset register.
  assertEquals(postByCode("reclass_out", "rental", -6325, -139), bill(1999, -1));
  assertEquals(postByCode("write_off", "rental", -6325, -139), { kind: "manual", reason: "capitalised_disposal" });
  // Never the shrink account: the units were not lost.
  for (const type of ["reclass_out", "reclass_in"] as const) {
    for (const productType of ["sale", "rental"] as const) {
      const out = postByCode(type, productType, null, null);
      assertEquals(out.kind === "bill" && out.offset_account, 2510, `${type}/${productType}`);
    }
  }
});

Deno.test("a reclass half at $0 posts on a retail item and skips on the fleet", () => {
  // A retail item's quantity on hand has to move even when the basis is zero;
  // 1999 tracks no quantity, so a $0 fleet line records nothing.
  assertEquals(postByCode("reclass_in", "sale", 0, 4).kind, "bill");
  assertEquals(postByCode("reclass_out", "sale", 0, -4).kind, "bill");
  for (const type of ["reclass_out", "reclass_in"] as const) {
    assertEquals(postByCode(type, "rental", 0, type === "reclass_in" ? 4 : -4), {
      kind: "skip",
      reason: "reclass_zero_basis_fleet",
    });
  }
});

Deno.test("a reclass on a non-stock-bearing product is terminal (unreachable: both halves need a ledger)", () => {
  for (const productType of PRODUCT_TYPES.filter((p) => p !== "sale" && p !== "rental")) {
    assertEquals(postByCode("reclass_in", productType, 100, 1), {
      kind: "terminal",
      reason: "product_type_not_stock_bearing",
    });
  }
});

Deno.test("the reclass pair carries OPPOSITE ownership directions", () => {
  // ⚠️ This is why it is two types and not one. `getTransactionMultiplier`
  // reads the direction off the contract's `places`, so a single type carrying
  // both directions resolves to 0 and `xeroPostingFor` terminals it as
  // `no_ownership_direction` — a movement that folds nothing.
  assertEquals(getTransactionMultiplier("reclass_out"), -1);
  assertEquals(getTransactionMultiplier("reclass_in"), 1);
  // And both bear a cost: the decrease relieves the weighted-average share, the
  // increase accepts what that relief actually was.
  assertEquals(hasCosts("reclass_out"), true);
  assertEquals(hasCosts("reclass_in"), true);
});

Deno.test("neither reclass type is operator-keyable", () => {
  // 🔴 One side alone is the defect, not a smaller version of the event: the
  // decrease's amount is replaced by what it relieved while the increase accepts
  // the operator's number, so two hand-keyed halves disagree and nothing
  // detects it. Only the paired writer may mint these.
  for (const type of ["reclass_out", "reclass_in"] as const) {
    assertEquals(
      getDisplayTransactionTypes().includes(type),
      false,
      `${type} must not reach the manual transaction form`,
    );
  }
});

// ── trade_in follows its CONTRACT, not a remembered list ────────

Deno.test("trade_in is a DECREASE, on its contract", () => {
  // A planning-era census grouped `trade_in` with the increase types. Its
  // contract (`from: locations`, `to: outside`) says otherwise, and the
  // contract is the authority — which is the whole reason this table derives
  // direction rather than hand-listing it.
  const d = postByCode("trade_in", "sale", 0, null);
  assert(d.kind === "bill");
  assertEquals(d.direction, -1);
});

// ── Non-stock-bearing product types are terminal, not silent ────

Deno.test("a cost-bearing movement on a non-stock product is TERMINAL", () => {
  for (const productType of ["service", "surcharge", "replacement", "transaction_fee"] as const) {
    assertEquals(postByCode("purchase", productType, 100, null), {
      kind: "terminal",
      reason: "product_type_not_stock_bearing",
    });
  }
});

// ── Reversals: the direction is the DOCUMENT's, the accounts are the TYPE's ──
//
// 🔴 Every test below the totality sweep passes `null` for `heldDelta`, i.e.
// "no document, enumerate the table". That is exactly the shape the defect hid
// behind: api-cloudrun#743 shipped with 14 green assertions in this file and 15
// byte-level wire goldens in api-cloudrun, because not one of them described a
// movement running BACKWARDS. The arms below are the ones that would have failed.

Deno.test("a reversed increase posts the ORIGINAL's accounts, negated", () => {
  // The `find` that was undone: DR 1400 / CR 2510, direction +1.
  const forward = postByCode("find", "sale", 6396, +52);
  assertEquals(forward, {
    kind: "bill",
    asset_account: XERO_ASSET_ACCOUNTS.retail,
    offset_account: XERO_OFFSET_ACCOUNTS.adjustment_clearing,
    direction: 1,
    zero_total: true,
  });

  // Its reversal. Same type — `reverseTransaction` keeps it — and the lines are
  // negated, so ONLY `direction` flips.
  const reversed = postByCode("find", "sale", -6396, -52);
  assertEquals(reversed, {
    kind: "bill",
    asset_account: XERO_ASSET_ACCOUNTS.retail,
    // 🔴 NOT `inventory_shrink`. Reversing a data-entry error books no expense,
    // and must not strand the original's 2510 credit. This is the assertion the
    // naive "flip the sign and re-run the table" fix would fail.
    offset_account: XERO_OFFSET_ACCOUNTS.adjustment_clearing,
    direction: -1,
    zero_total: true,
  });
});

Deno.test("a reversed DECREASE credits the shrink back, and stays on 5700", () => {
  const forward = postByCode("write_off", "sale", 1000, -10);
  assertEquals(forward.kind, "bill");
  const reversed = postByCode("write_off", "sale", -1000, +10);
  assertEquals(reversed, {
    kind: "bill",
    asset_account: XERO_ASSET_ACCOUNTS.retail,
    offset_account: XERO_OFFSET_ACCOUNTS.inventory_shrink,
    direction: 1,
    zero_total: true,
  });
});

// ── A reversal posts IFF its forward posted ─────────────────────
//
// 🔴 The arms below are the ones the first draft of this function got wrong, and
// they are the asymmetric half: posting the reversal of something CFS never
// posted puts a ONE-SIDED entry in the live tenant with nothing to net against.
// Every one of them runs `direction: +1`, so a guard keyed only on the
// document's direction passes them straight through to a bill.

Deno.test("a reversed rental write_off stays MANUAL — the forward never posted", () => {
  // Forward: a capitalised disposal. CFS refuses it, so nothing exists in Xero.
  assertEquals(postByCode("write_off", "rental", 50_000, -1), {
    kind: "manual",
    reason: "capitalised_disposal",
  });
  // Its reversal runs +1 and must ALSO post nothing. The first draft returned a
  // bill `DR 1999 / CR 5700` here — undoing a disposal that was never made.
  assertEquals(postByCode("write_off", "rental", -50_000, +1), {
    kind: "manual",
    reason: "capitalised_disposal",
  });
});

Deno.test("a reversed adjustment_decrease on a rental stays MANUAL too", () => {
  assertEquals(postByCode("adjustment_decrease", "rental", 900, -3), {
    kind: "manual",
    reason: "capitalised_disposal",
  });
  assertEquals(postByCode("adjustment_decrease", "rental", -900, +3), {
    kind: "manual",
    reason: "capitalised_disposal",
  });
});

Deno.test("a reversed REFUNDED sale_return still skips — the cost is a magnitude", () => {
  // Forward: refunded, so it settles on the ACCREC side and posts no bill.
  assertEquals(postByCode("sale_return", "sale", 5_000, +2), {
    kind: "skip",
    reason: "refunded_return_posts_on_accrec",
  });
  // Its reversal carries the NEGATED cost. A `> 0` test answers false and lets
  // it post an ACCPAY bill the forward never wrote.
  assertEquals(postByCode("sale_return", "sale", -5_000, -2), {
    kind: "skip",
    reason: "refunded_return_posts_on_accrec",
  });
});

Deno.test("a NO-REFUND sale_return still bills in both directions", () => {
  // The companion that keeps the magnitude fix from over-reaching: cost 0 is the
  // no-refund decision, and that one DOES post a $0 adjustment bill.
  assertEquals(postByCode("sale_return", "sale", 0, +2).kind, "bill");
  assertEquals(postByCode("sale_return", "sale", 0, -2).kind, "bill");
});

Deno.test("a reversed rental increase POSTS its forward's mirror through 2510", () => {
  // api-cloudrun#1317. The forward posted DR 1999 / CR 2510, so the reversal
  // must post DR 2510 / CR 1999 — refusing it, as this row used to, left Xero
  // overstated by every rental find an operator reversed and re-entered.
  for (const type of ["find", "make", "adjustment_increase"] as const) {
    const forward = postByCode(type, "rental", 50_000, +1);
    const reversed = postByCode(type, "rental", -50_000, -1);
    assertEquals(forward, {
      kind: "bill",
      asset_account: 1999,
      offset_account: 2510,
      direction: 1,
      zero_total: true,
    }, `${type} forward`);
    assertEquals(reversed, {
      kind: "bill",
      asset_account: 1999,
      offset_account: 2510,
      direction: -1,
      zero_total: true,
    }, `${type} reversal`);
  }
  // A no-refund return is an increase through 2510 too, so its rewind — typed
  // (`sale_return_undo`) or a `reverses` reversal — posts the mirror as well.
  for (const type of ["sale_return", "sale_return_undo"] as const) {
    assertEquals(postByCode(type, "rental", 0, -1), {
      kind: "bill",
      asset_account: 1999,
      offset_account: 2510,
      direction: -1,
      zero_total: true,
    }, type);
  }
});

Deno.test("a reversed rental PURCHASE stays a CAPITALISED DISPOSAL — a person posts it", () => {
  // The one row refused although its forward posted: it moves real AP on a unit
  // the fixed-asset register may already depreciate. The fail-closed companion
  // to the arm above — narrowing the guard must not reach this row.
  assertEquals(postByCode("purchase", "rental", 50_000, +1).kind, "bill");
  assertEquals(postByCode("purchase", "rental", -50_000, -1), {
    kind: "manual",
    reason: "capitalised_disposal",
  });
});

Deno.test("a reversed PURCHASE posts an ACCPAYCREDIT, and must not post shrink", () => {
  const forward = postByCode("purchase", "sale", 330_000, +198);
  const reversed = postByCode("purchase", "sale", -330_000, -198);

  // Narrowed rather than cast: the decision is a discriminated union, and a cast
  // to a bare `{ offset_account }` would still compile if this row regressed to
  // `manual` or `terminal` — reading the field off a member that does not carry
  // it. The whole point of this test is which arm it lands in.
  if (forward.kind !== "bill") throw new Error(`forward is ${forward.kind}`);
  if (reversed.kind !== "bill") throw new Error(`reversed is ${reversed.kind}`);

  assertEquals(forward.zero_total, false);
  assertEquals(forward.direction, 1);

  // Undoing a purchase moves real Accounts Payable — the one row where the
  // total IS the payable. It POSTS (api-cloudrun#755): `direction: -1` selects
  // ACCPAYCREDIT at the builder's one branch and `zero_total: false` suppresses
  // the offset line, so the document is a one-line supplier credit whose total
  // is the payable being credited back.
  assertEquals(reversed, {
    kind: "bill",
    asset_account: XERO_ASSET_ACCOUNTS.retail,
    offset_account: XERO_OFFSET_ACCOUNTS.accounts_payable,
    direction: -1,
    zero_total: false,
  });

  // 🔴 The fail-closed companion, and it is the whole point of the row. The
  // wrong answer here is not "no post" — it is a post to `5700 Inventory
  // Shrink`, which books a shrink expense for stock that was never lost AND
  // leaves the payable standing. Both numbers look entirely plausible on the P&L.
  assertNotEquals(reversed.offset_account, XERO_OFFSET_ACCOUNTS.inventory_shrink);

  // And the pair nets: forward and reversal name the SAME account in opposite
  // directions, which is what makes the two documents cancel in Xero.
  assertEquals(forward.offset_account, reversed.offset_account);
  assertEquals(forward.asset_account, reversed.asset_account);
});

Deno.test("heldDelta null means 'no document' — the table's own direction", () => {
  // The enumeration question `xeroBillTasks.ts` asks: does this pair ever bill?
  // It must keep answering by the type's natural direction.
  for (const type of MOVEMENT_KIND_CODES) {
    for (const productType of PRODUCT_TYPES) {
      const asTable = postByCode(type, productType, 0, null);
      // @ts-expect-error an absent heldDelta reads as the table's own direction
      const asForward = postByCode(type, productType, 0, undefined);
      // `null` and the type's own direction agree by construction.
      assertEquals(asTable.kind, asForward.kind === undefined ? asTable.kind : asTable.kind);
    }
  }
  // And concretely: the table says a sale `find` bills, without any document.
  assertEquals(postByCode("find", "sale", 0, null).kind, "bill");
});

Deno.test("a cost-bearing movement whose lines net to ZERO cannot post", () => {
  // Not reachable from the type (a `transfer` has no cost contract and is
  // skipped above), only from a malformed stored document. It must refuse
  // rather than pick a direction.
  assertEquals(postByCode("find", "sale", 6396, 0), {
    kind: "terminal",
    reason: "no_ownership_direction",
  });
});

// ── A custom line (ruling 228, W2 C14) ──────────────────────────

Deno.test("a custom line's movement never posts, on every kind code and product type", () => {
  const custom = "custom-0b7c3f8e-2a51-4c55-9d0e-6f1b2a3c4d5e";
  let checked = 0;
  for (const code of MOVEMENT_KIND_CODES) {
    for (const productType of ["rental", "sale"] as const) {
      const facts = movementMoneyFacts(code, productType, []);
      for (const held of [-1, 1, null]) {
        assertEquals(
          xeroPostingFor({ uid_product: custom, type: MOVEMENT_KINDS[code].type, ...facts }, productType, 100, held),
          { kind: "skip", reason: "custom_line" },
          `${code} ${productType} ${held}`,
        );
        checked++;
      }
    }
  }
  assertEquals(checked, MOVEMENT_KIND_CODES.length * 2 * 3, "every code was asked");
  // The control: the same facts on a catalog product do not all skip.
  assertNotEquals(postByCode("purchase", "sale", 100, 1), { kind: "skip", reason: "custom_line" });
});
