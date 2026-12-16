/**
 * core#130 — one core author per domain rule that api-cloudrun, the manager and
 * the templates each used to implement on their own.
 *
 * Each block plants the input on which a deleted copy DISAGREED with the rule
 * that won, and asserts the winning answer — so the test names the divergence
 * it closed rather than restating the happy path.
 */
import { assertEquals } from "@std/assert";
import { fid } from "./helpers/ids.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import {
  deriveInvoiceStatus,
  computeInvoiceItemPaths,
  INVOICE_ITEM_LEVELS,
  type InvoiceItem,
  invoiceHasMoneySettlement,
  invoicePairKey,
} from "../src/utils/invoices.ts";
import { formatDiscriminatedRate, formatRate } from "../src/utils/money.ts";
import { seedLineCounts } from "../src/utils/price-document.ts";
import { businessDayWindows, FIVE_DAY_WEEK, FIXED, tier } from "./helpers/formulas.ts";
import { cardNextStatus, cardStatusOptions, isCardFieldLocked, isEventCard } from "../src/utils/cards.ts";
import {
  ComponentSchema,
  type Card,
  type DocSourceType,
  deriveCreditStatus,
  type Movement,
  type MovementServiceType,
  MOVEMENT_KINDS,
  movementKindLadder,
  takeBackReasonsFor,
} from "../src/schemas/mod.ts";
import { reclassPairReversal, standaloneReversalRefusal } from "../src/utils/movements.ts";
import { buildDocumentTaxContext } from "../src/utils/taxes.ts";
import { type ComponentDraft, normalizeAuthoredComponents } from "../src/utils/products.ts";
import { derivedProjectOf, isOrgDerived } from "../src/utils/organizations.ts";
import { type RebookLine, rebookProblems } from "../src/utils/custody.ts";
import { documentRenderRows, getGroupPath, itemDividers, ORDER_ITEM_LEVELS, type LineItem, type StructuralItem } from "../src/utils/orders.ts";

// ── Row 1: credit status (both sides, ruling 34 Q1 / ruling 103) ──────────────

Deno.test("row 1: a racing over-allocation leaves the credit ISSUED, never a stale applied", () => {
  // `api-cloudrun/src/services/creditNotes.ts` kept `fresh.status`, so an `applied` note driven negative
  // by a concurrent allocation stayed `applied` — a document the refine rejects.
  assertEquals(deriveCreditStatus({ status: "applied" }, -500, 900), "issued");
  assertEquals(deriveCreditStatus({ status: "issued" }, -1, 900), "issued");
});

Deno.test("row 1: zero remaining on a credit with value is applied; void and draft are never promoted", () => {
  assertEquals(deriveCreditStatus({ status: "issued" }, 0, 900), "applied");
  assertEquals(deriveCreditStatus({ status: "applied" }, 1200, 1200), "issued");
  assertEquals(deriveCreditStatus({ status: "void" }, 0, 900), "void");
  assertEquals(deriveCreditStatus({ status: "void" }, -10, 900), "void");
  // `api-cloudrun/src/services/invoices.ts` mapped draft → issued; a reap or repair must not promote one.
  assertEquals(deriveCreditStatus({ status: "draft" }, 700, 700), "draft");
  // Ruling 103 changed this arm: a drafted note at zero stayed applied before.
  assertEquals(deriveCreditStatus({ status: "draft" }, 0, 700), "draft");
});

Deno.test("row 1: a $0 credit is issued, never applied, on either side (ruling 103)", () => {
  // The AR derivation answered `applied` here before ruling 103; the payable one did not.
  assertEquals(deriveCreditStatus({ status: "issued" }, 0, 0), "issued");
  assertEquals(deriveCreditStatus({ status: "applied" }, 0, 0), "issued");
});

// ── Row 2: settlement predicate ──────────────────────────────────────

Deno.test("row 2: a net-negative bucket still MOVED money, so it is a settlement", () => {
  // The deleted `hasSettlement` used `> 0` and answered false here.
  const zero = { amount_paid_cents: 0, amount_credited_cents: 0, amount_void_cents: 0 };
  assertEquals(invoiceHasMoneySettlement({ totals: { ...zero, amount_paid_cents: -100 } }), true);
  assertEquals(invoiceHasMoneySettlement({ totals: { ...zero, amount_void_cents: 300 } }), true);
  assertEquals(invoiceHasMoneySettlement({ totals: zero }), false);
});

Deno.test("row 2: a negative bucket is NOT part paid — status keeps its `> 0`", () => {
  const totals = { total_cents: 1000, amount_paid_cents: -100, amount_credited_cents: 0, amount_void_cents: 0 };
  assertEquals(deriveInvoiceStatus({ status: "issued", totals }), "issued");
  assertEquals(deriveInvoiceStatus({ status: "issued", totals: { ...totals, amount_paid_cents: 100 } }), "part_paid");
});

// ── Row 3: group path reads `path`, not position ─────────────────────

Deno.test("row 3: for [O, A, G, X, B, Y], Y sits in destination B with NO group", () => {
  // The manager's invoice copy walked past destination B and put Y in G.
  const row = (uid: string, type: InvoiceItem["type"]): InvoiceItem => ({ uid, name: uid, type, path: [] });
  const items = computeInvoiceItemPaths([
    row("O", "order"),
    row("A", "destination"),
    row("G", "group"),
    row("X", "rental"),
    row("B", "destination"),
    row("Y", "rental"),
  ]);
  const y = items.find((i) => i.uid === "Y")!;
  assertEquals(itemDividers(y, items, INVOICE_ITEM_LEVELS), {
    order: "O",
    destination: "B",
    group: null,
    product: null,
    productPath: null,
  });
  const x = items.find((i) => i.uid === "X")!;
  assertEquals(itemDividers(x, items, INVOICE_ITEM_LEVELS).group, "G");
  // A divider row never reports itself.
  const g = items.find((i) => i.uid === "G")!;
  assertEquals(itemDividers(g, items, INVOICE_ITEM_LEVELS), {
    order: "O",
    destination: "A",
    group: null,
    product: null,
    productPath: null,
  });
});

Deno.test("row 3: a component reports its parent product and the parent's path", () => {
  const items: LineItem[] = [
    { uid: "A", name: "A", type: "destination", path: ["A"] },
    { uid: "G", name: "G", type: "group", path: ["A", "G"] },
    { uid: "K", name: "K", type: "rental", path: ["A", "G", "K"] },
    { uid: "C", name: "C", type: "rental", path: ["A", "G", "K", "C"] },
  ];
  const c = itemDividers(items[3], items, ORDER_ITEM_LEVELS);
  assertEquals(c, { destination: "A", group: "G", product: "K", productPath: ["A", "G", "K"] });
  assertEquals(getGroupPath(items, 3), c);
});

// ── Row 4: formatRate ────────────────────────────────────────────────

Deno.test("row 4: a flat rate keeps its sub-cent digits and its cents", () => {
  // The manager's copy rounded to the cent ("$0.06"); core printed "$43.6".
  assertEquals(formatDiscriminatedRate({ type: "flat", rate: 0.055 }), "$0.055");
  assertEquals(formatDiscriminatedRate({ type: "flat", rate: 43.6 }), "$43.60");
  assertEquals(formatDiscriminatedRate({ type: "flat", rate: 0.0639 }), "$0.0639");
  assertEquals(formatDiscriminatedRate({ type: "flat", rate: 5 }), "$5.00");
  assertEquals(formatDiscriminatedRate({ type: "flat", rate: 1250.5 }), "$1,250.50");
  assertEquals(formatRate(-43.6, { symbol: "$" }), "-$43.60");
  assertEquals(formatRate(-0.00001, { symbol: "$" }), "$0.00");
});

Deno.test("row 4: a percent rate is capped at 4dp and trims to the digit", () => {
  // The manager's copy printed the raw float.
  assertEquals(formatDiscriminatedRate({ type: "percent", rate: 0.1 + 0.2 }), "0.3%");
  assertEquals(formatDiscriminatedRate({ type: "percent", rate: 10.25 }), "10.25%");
  assertEquals(formatDiscriminatedRate({ type: "percent", rate: 10 }), "10%");
  assertEquals(formatRate(1250.5), "1250.5");
});

// ── Row 5: the counts seed ───────────────────────────────────────────

Deno.test("row 5: a 2+ window pair seeds its METERED counts, joined by divider path", () => {
  const items = [
    { uid: "B", type: "destination", path: ["B"] },
    { uid: "A", type: "destination", path: ["A"] },
  ] satisfies StructuralItem[];
  // `destinations[]` is in a different order from the dividers: a positional
  // join would read B's windows for A.
  const destinations = [
    { uid: "A", dates: { charge_windows: businessDayWindows([8, 3]) } },
    { uid: "B", dates: { charge_windows: businessDayWindows([2]) } },
  ];
  // A plain Σ says 11; the pricer meters max(8,5) + max(3,5) = 13 business days.
  assertEquals(seedLineCounts(items, destinations, "A", FIVE_DAY_WEEK, []), [tier("week", 13, 5)]);
  assertEquals(seedLineCounts(items, destinations, "B", FIVE_DAY_WEEK, []), [tier("week", 5, 5)]);
  assertEquals(seedLineCounts(items, [{ uid: "A", dates: { charge_windows: null } }], "A", FIVE_DAY_WEEK, []), null);
  assertEquals(seedLineCounts(items, destinations, "nope", FIVE_DAY_WEEK, []), null);
  // A flat formula meters no time, wherever the line lands.
  assertEquals(seedLineCounts(items, destinations, "nope", FIXED, []), [tier("flat", 1, 1)]);
});

// ── Row 6: card locks and status options ─────────────────────────────

Deno.test("row 6: a status lock offers NO status, where the manager offered all six", () => {
  const card: Pick<Card, "locked" | "status"> = { locked: ["status"], status: "active" };
  assertEquals(cardStatusOptions(card), []);
  assertEquals(cardNextStatus(card), null);
  assertEquals(isCardFieldLocked(card, "status"), true);
});

Deno.test("row 6: status_auto narrows to current + blocked; all_day rides the dates lock", () => {
  const auto: Pick<Card, "locked" | "status"> = { locked: ["status_auto"], status: "active" };
  assertEquals(cardStatusOptions(auto), ["active", "blocked"]);
  assertEquals(cardNextStatus(auto), "blocked");
  assertEquals(isCardFieldLocked(auto, "status"), false);
  assertEquals(cardStatusOptions({ ...auto, status: "blocked" }), ["blocked"]);
  assertEquals(cardNextStatus({ ...auto, status: "blocked" }), null);
  const dated: Pick<Card, "locked"> = { locked: ["dates"] };
  assertEquals(isCardFieldLocked(dated, "all_day"), true);
  assertEquals(isCardFieldLocked(dated, "subject"), false);
  assertEquals(cardStatusOptions({ locked: [], status: "draft" }).length, 6);
  assertEquals(cardNextStatus({ locked: [], status: "draft" }), "planned");
});

Deno.test("row 6: an event card is sourced from a fulfillment; an orders source marks nothing", () => {
  assertEquals(isEventCard({ sources: [{ collection: "fulfillments", uid: "F" }] }), true);
  assertEquals(isEventCard({ sources: [{ collection: "orders", uid: "O" }] }), false);
});

// ── Row 7: document tax context ──────────────────────────────────────

Deno.test("row 7: exemption is sticky from either side, and a pair keeps its join key", () => {
  const base = { origin: "chicago" as const, catalog: { codes: [], rates: [], classes: [] }, asOf: "2026-10-01T00:00:00.000-05:00" };
  const exemptOrg = buildDocumentTaxContext({
    ...base,
    organization: { tax_exempt: true },
    documentExempt: false,
    destinations: [{ uid: "P1", delivery: undefined }],
  });
  // `doc ?? org` would un-exempt here.
  assertEquals(exemptOrg.exempt, true);
  assertEquals(exemptOrg.destinations[0]?.uid, "P1");
  assertEquals(exemptOrg.destinations[0]?.jurisdiction, null);
  // The manager passes a missing snapshot; it degrades to no claim, not exempt.
  const bare = buildDocumentTaxContext({ ...base, organization: null, destinations: undefined });
  assertEquals([bare.exempt, bare.organizationClaim, bare.destinations], [false, null, []]);
});

// ── Row 8: standalone reversal ───────────────────────────────────────

type ReclassHalf = Pick<Movement, "uid" | "type" | "sources" | "reverses">;
const reclassHalf = (uid: string, type: "reclass_out" | "reclass_in", partner: string): ReclassHalf => ({
  uid,
  type,
  reverses: null,
  sources: [
    { collection: "transactions", uid: partner, label: "reclass counterpart" },
    { collection: "products", uid: "P-twin", label: "Twin" },
  ],
});

Deno.test("row 8: a reclass half refuses with reclass_pair, naming its counterpart", () => {
  // Neither deleted copy refused it; reversing one half double-counts.
  assertEquals(standaloneReversalRefusal(reclassHalf("OUT", "reclass_out", "IN")), { code: "reclass_pair", uid: "IN" });
  assertEquals(standaloneReversalRefusal(reclassHalf("IN", "reclass_in", "OUT")), { code: "reclass_pair", uid: "OUT" });
});

Deno.test("row 8: the seven older classes, and a shelf write-off stays reversible", () => {
  assertEquals(standaloneReversalRefusal({ type: "count_open" }), { code: "count_boundary" });
  assertEquals(standaloneReversalRefusal({ type: "unenroll" }), { code: "roster_boundary" });
  assertEquals(standaloneReversalRefusal({ type: "check_out", uid_booking: "B" }), { code: "booking", uid: "B" });
  // The STORED ladder picks the lever (ruling 222: the merged type cannot say
  // it): an inbound booking's movement is never pointed at PUT /bookings (7a, C3).
  const po: DocSourceType[] = [{ collection: "purchases", uid: "PO" }];
  for (const code of ["purchase", "subrent_in", "subrent_out", "put_away", "receive_flag", "purchase_undo"] as const) {
    assertEquals(
      standaloneReversalRefusal({ type: MOVEMENT_KINDS[code].type, ladder: movementKindLadder(code), uid_booking: "IB", sources: po }),
      { code: "inbound_booking", uid: "IB" },
      code,
    );
  }
  // The same type on the outbound ladder answers the booking lever.
  assertEquals(
    standaloneReversalRefusal({ type: "unstage", ladder: "outbound", uid_booking: "B" }),
    { code: "booking", uid: "B" },
  );
  // A settle names its inbound booking too, and its record still answers.
  assertEquals(
    standaloneReversalRefusal({
      type: "rented_out",
      ladder: "inbound",
      uid_booking: "IB",
      sources: [{ collection: "purchases", uid: "PO" }, { collection: "out-of-service", uid: "R" }],
    }),
    { code: "out_of_service", uid: "R" },
  );
  // ...and so does its typed undo (7a, C3): the record PUT lowering the bucket writes it.
  assertEquals(
    standaloneReversalRefusal({
      type: "rented_in",
      ladder: "inbound",
      uid_booking: "IB",
      sources: [{ collection: "purchases", uid: "PO" }, { collection: "out-of-service", uid: "R" }],
    }),
    { code: "out_of_service", uid: "R" },
  );
  // A settle names a purchase too, but its lever is the RECORD PUT — so the
  // record answers, checked before the purchase branch, from either source:
  // off a flagged shelf the record is in `sources[]` only.
  assertEquals(
    standaloneReversalRefusal({
      type: "rented_out",
      sources: [{ collection: "purchases", uid: "PO" }, { collection: "out-of-service", uid: "R" }],
      lines: [{ quantity: 1, location: { from: { collection: "locations", uid: "L" }, to: null } }],
      service: { from: "damaged", to: null },
    }),
    { code: "out_of_service", uid: "R" },
  );
  assertEquals(
    standaloneReversalRefusal({
      type: "return_to_service",
      lines: [{ quantity: 1, location: { from: { collection: "out-of-service", uid: "R" }, to: null } }],
    }),
    { code: "out_of_service", uid: "R" },
  );
  const oos = (uids: string[]): DocSourceType[] => uids.map((uid) => ({ collection: "out-of-service", uid }));
  const service: MovementServiceType = { from: "damaged", to: null };
  assertEquals(
    standaloneReversalRefusal({ type: "transfer", service, sources: oos(["R1", "R2"]) }),
    { code: "oos_split", uid: "R1", uids: ["R1", "R2"] },
  );
  assertEquals(
    standaloneReversalRefusal({ type: "transfer", service, sources: oos(["R1"]) }),
    { code: "oos_flagged_transfer", uid: "R1" },
  );
  assertEquals(
    standaloneReversalRefusal({ type: "write_off", service, sources: oos(["R1"]) }),
    { code: "oos_flagged", uid: "R1" },
  );
  assertEquals(
    standaloneReversalRefusal({
      type: "write_off",
      lines: [{ quantity: 1, location: { from: { collection: "locations", uid: "L" }, to: null } }],
    }),
    null,
  );
});

Deno.test("row 8: a reclass pair reverses its IN half first, from either end", () => {
  const out = reclassHalf("OUT", "reclass_out", "IN");
  const inn = reclassHalf("IN", "reclass_in", "OUT");
  for (const [requested, partner] of [[out, inn], [inn, out]]) {
    const plan = reclassPairReversal(requested, partner);
    assertEquals("first" in plan && [plan.first.uid, plan.second.uid], ["IN", "OUT"]);
  }
  assertEquals(reclassPairReversal(out, reclassHalf("X", "reclass_in", "OTHER")), { refusal: "not_a_pair" });
  assertEquals(reclassPairReversal(out, reclassHalf("IN", "reclass_out", "OUT")), { refusal: "not_a_pair" });
  assertEquals(reclassPairReversal({ ...out, reverses: "Z" }, inn), { refusal: "is_reversal" });
  assertEquals(
    reclassPairReversal({ ...out, type: "transfer" }, inn),
    { refusal: "not_reclass" },
  );
});

// ── Row 9: component authoring ───────────────────────────────────────

Deno.test("row 9: zero-priced siblings sort first, so the optimistic order is the server's", () => {
  const draft = (uid: string, extra: Partial<ComponentDraft> = {}): ComponentDraft =>
    getTestDoc(ComponentSchema, { uid: fid(uid), path: [fid(uid)], type: "sale", quantity: 1, ...extra });
  const input = [draft("A"), draft("B", { zero_priced: true }), draft("C", { inclusion_type: "optional", quantity: 3 })];
  const out = normalizeAuthoredComponents(input);
  assertEquals(out.map((c) => c.uid), [fid("B"), fid("A"), fid("C")]);
  assertEquals(out.map((c) => [c.zero_priced, c.inclusion_type, c.quantity, c.price_overridden]), [
    [true, "default", 1, []],
    [false, "default", 1, []],
    [false, "optional", 0, []],
  ]);
  // The input is not reordered.
  assertEquals(input.map((c) => c.uid), [fid("A"), fid("B"), fid("C")]);
});

// ── Row 10: derived org nodes ────────────────────────────────────────

Deno.test("row 10: a derived node is read off its OWN segment; its project is found under the root", () => {
  const seg = (uid: string, derived = false) => ({ uid, name: uid, derived });
  const root = { uid: "R", path: [seg("R")] };
  const def = { uid: "D", path: [seg("R"), seg("D", true)] };
  const proj = { uid: "P", path: [seg("R"), seg("P")] };
  const grand = { uid: "G", path: [seg("R"), seg("P"), seg("G", true)] };
  assertEquals([root, def, proj].map((n) => isOrgDerived(n)), [false, true, false]);
  // An index-sourced segment carries no `derived`, so reads false.
  // @ts-expect-error an index-sourced segment legitimately lacks the required `derived`
  assertEquals(isOrgDerived({ path: [{ uid: "R", name: "R" }] }), false);
  assertEquals(isOrgDerived(null), false);
  assertEquals(derivedProjectOf([root, proj, def, grand], "R"), def);
  assertEquals(derivedProjectOf([root, proj, grand], "R"), null);
});

// ── Row 11: document render rows ─────────────────────────────────────

Deno.test("row 11: a fee strands no banner, and a hidden component's money rolls up by path", () => {
  const price = (cents: number, tax = 0) => ({
    subtotal_cents: cents,
    subtotal_discounted_cents: cents,
    total_cents: cents + tax,
    taxes: tax ? [{ amount_cents: tax }] : [],
  });
  const items = [
    { uid: "O", type: "order", path: ["O"] },
    { uid: "A", type: "destination", path: ["O", "A"] },
    { uid: "K", type: "rental", path: ["O", "A", "K"], price: price(1000, 100) },
    { uid: "C", type: "rental", path: ["O", "A", "K", "C"], zero_priced: true, price: price(0, 25) },
    { uid: "Z", type: "rental", path: ["O", "A", "Z"], zero_priced: true, price: price(0) },
    { uid: "F", type: "group", path: ["O", "A", "F"] },
    { uid: "fee", type: "transaction_fee", path: ["O", "A", "F", "fee"], price: price(300) },
  ];
  const rows = documentRenderRows(items, INVOICE_ITEM_LEVELS, { hideZeroPricedComponents: true });
  // The fee and its now-empty group are gone; the top-level zero-priced Z stays.
  assertEquals(rows.shownItems.map((i) => i.uid), ["O", "A", "K", "C", "Z"]);
  assertEquals(rows.renderedItems.map((i) => i.uid), ["O", "A", "K", "Z"]);
  assertEquals(rows.rolledUp.get(rows.pathKey(items[2])), { tax: 25, subtotal: 0, total: 25 });
  assertEquals(rows.componentDepth(items[3]), 1);
  // A quote has no `order` level: the same rows, one level shallower.
  const quote = documentRenderRows(items.slice(1).map((i) => ({ ...i, path: i.path.slice(1) })), ORDER_ITEM_LEVELS);
  assertEquals(quote.renderedItems.map((i) => i.uid), ["A", "K", "C", "Z"]);
});

// ── Row 12: rental-extension rebook checks ───────────────────────────

const rebookLine = (extra: Partial<RebookLine> = {}): RebookLine => ({
  path: ["A", "K"],
  name: "Chair",
  uidProduct: "P",
  quantity: 2,
  orderQuantity: 10,
  pickedQuantity: 10,
  serialized: false,
  from: "bA",
  to: "bB",
  carried: { held: extra.quantity ?? 2 },
  ...extra,
});
const bookingOut = (out: number, unitsOut: number[] | null = null) =>
  new Map([["bA", {
    uid: "bA",
    name: "Chair",
    breakdown: { held: out },
    quantity_ordered: out,
    units: unitsOut === null ? null : { held: unitsOut },
  }]]);

Deno.test("row 12: an order row of 10 the warehouse holds 8 of refuses — the manager allowed it", () => {
  const problems = rebookProblems({
    kind: "extend",
    lines: [rebookLine({ pickedQuantity: 8 })],
    bookings: bookingOut(10),
    unattributed: () => [],
  });
  assertEquals(problems.map((p) => p.code), ["picker_mismatch"]);
});

Deno.test("row 12: per-grain folds, units and the unrecorded pool", () => {
  // Two rows of one grain extend 6 + 6 against 10 out.
  assertEquals(
    rebookProblems({
      kind: "extend",
      lines: [rebookLine({ quantity: 6 }), rebookLine({ path: ["A", "K2"], quantity: 6 })],
      bookings: bookingOut(10),
      unattributed: () => [],
    }).map((p) => p.code),
    ["exceeds_out"],
  );
  const serial = (units: number[]) => rebookLine({ serialized: true, quantity: units.length, units });
  // Unit 7 is unrecorded and the booking has one untracked out: allowed.
  assertEquals(rebookProblems({ kind: "extend", lines: [serial([1, 7])], bookings: bookingOut(3, [1, 2]), unattributed: () => [7] }), []);
  assertEquals(
    rebookProblems({ kind: "extend", lines: [serial([1, 9])], bookings: bookingOut(3, [1, 2]), unattributed: () => [7] })
      .map((p) => p.code),
    ["unit_not_out"],
  );
  // core#135: a unit in neither set is ONE problem — it does not also spend
  // the unrecorded allowance (here 0: both out units are named).
  assertEquals(
    rebookProblems({ kind: "extend", lines: [serial([1, 9])], bookings: bookingOut(2, [1, 2]), unattributed: () => [7] })
      .map((p) => p.code),
    ["unit_not_out"],
  );
  // core#135: a seeded product's booking still storing `null` is every out
  // unit untracked, so all three may come from the pool…
  assertEquals(rebookProblems({ kind: "extend", lines: [serial([7, 8, 9])], bookings: bookingOut(3), unattributed: () => [6, 7, 8, 9] }), []);
  // …and a fourth exceeds both the out count and the allowance.
  assertEquals(
    rebookProblems({ kind: "extend", lines: [serial([6, 7, 8, 9])], bookings: bookingOut(3), unattributed: () => [6, 7, 8, 9] })
      .map((p) => p.code),
    ["exceeds_out", "too_many_unrecorded"],
  );
  assertEquals(
    rebookProblems({ kind: "extend", lines: [serial([1])], bookings: bookingOut(3, [1, 2]), unattributed: () => null })
      .map((p) => p.code),
    ["not_numbered"],
  );
  assertEquals(
    rebookProblems({ kind: "extend", lines: [rebookLine({ serialized: true })], bookings: bookingOut(3), unattributed: () => [] })
      .map((p) => p.code),
    ["units_required"],
  );
  // An undo must return the leg whole.
  assertEquals(
    rebookProblems({ kind: "undo", lines: [rebookLine({ quantity: 2 })], bookings: bookingOut(3), unattributed: () => [] })
      .map((p) => p.code),
    ["undo_partial"],
  );
});

// ── Row 13: invoice pair key ─────────────────────────────────────────

Deno.test("row 13: a pair's identity is scoped to its order", () => {
  assertEquals(invoicePairKey({ uid_source: "O1", uid: "P" }), "O1/P");
  assertEquals(invoicePairKey({ uid_source: "O2", uid: "P" }) === invoicePairKey({ uid_source: "O1", uid: "P" }), false);
});

// ── Row 14: take-back reasons ────────────────────────────────────────

Deno.test("row 14: lost needs send_now", () => {
  assertEquals(takeBackReasonsFor("send_now").includes("lost"), true);
  assertEquals([...takeBackReasonsFor("same_trip")].sort(), ["cleaning", "damaged", "maintenance"]);
});
