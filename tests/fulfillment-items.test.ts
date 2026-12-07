import { assertEquals } from "@std/assert";
import { keepKitAncestors, rebuildFulfillmentItems } from "../src/utils/fulfillment-items.ts";
import { custodyRowSources } from "../src/utils/custody-row-sources.ts";
import type { FulfillmentItemType, FulfillmentLineItemType } from "../src/schemas/fulfillment.ts";

const D = "dest-1", GA = "group-a", GB = "group-b";
const PARENT = "prod-parent", X = "prod-x", ALT = "prod-alt", Z = "prod-z";

function dest(uid: string): FulfillmentItemType {
  return { uid, type: "destination", name: "Dest", description: "", path: [uid] } as FulfillmentItemType;
}
function group(uid: string, d: string): FulfillmentItemType {
  return { uid, type: "group", name: "Group", description: "", path: [d, uid] } as FulfillmentItemType;
}
function line(uid: string, path: string[], qty = 1, extra: Partial<FulfillmentLineItemType> = {}): FulfillmentLineItemType {
  return { uid, type: "rental", name: uid, description: "", quantity: qty, path, ...extra } as FulfillmentLineItemType;
}
const lines = (items: readonly FulfillmentItemType[]) =>
  items.filter((i) => i.type !== "destination" && i.type !== "group") as FulfillmentLineItemType[];
const pathOf = (items: readonly FulfillmentItemType[], uid: string) => items.find((i) => i.uid === uid)?.path;

// The document from the dev failure: X is a component under a kit in group A,
// and a second group follows.
const STORED: FulfillmentItemType[] = [
  dest(D),
  group(GA, D),
  line(PARENT, [D, GA, PARENT]),
  line(X, [D, GA, PARENT, X]),
  group(GB, D),
  line(Z, [D, GB, Z]),
];

Deno.test("a substitution lands under its nearest surviving ancestor, not the last divider", () => {
  const submitted = [
    ...lines(STORED).map((l) => (l.uid === X ? { ...l, quantity: 0 } : l)),
    line(ALT, [D, GA, PARENT, ALT], 2, { substituted_for: [{ path: [D, GA, PARENT, X], quantity: 2 }] }),
  ];
  const out = rebuildFulfillmentItems(STORED, submitted);
  assertEquals(pathOf(out, ALT), [D, GA, PARENT, ALT]);
  // The bug this replaces produced [D, GB, ALT] — the LAST divider, parent lost.
  assertEquals(pathOf(out, Z), [D, GB, Z]);
});

Deno.test("🔴 the result does not depend on the order lines are submitted in", () => {
  // The property both previous implementations lacked, and the reason this
  // function exists: sequence comes from the STORED document.
  const base = [
    ...lines(STORED).map((l) => (l.uid === X ? { ...l, quantity: 0 } : l)),
    line(ALT, [D, GA, PARENT, ALT], 2, { substituted_for: [{ path: [D, GA, PARENT, X], quantity: 2 }] }),
  ];
  const expected = rebuildFulfillmentItems(STORED, base).map((i) => `${i.uid}:${(i.path ?? []).join("/")}`);

  const permutations = [
    [...base].reverse(),
    [base[3], base[0], base[2], base[1]],
    [base[2], base[3], base[1], base[0]],
  ];
  for (const [n, perm] of permutations.entries()) {
    const got = rebuildFulfillmentItems(STORED, perm).map((i) => `${i.uid}:${(i.path ?? []).join("/")}`);
    assertEquals(got, expected, `permutation ${n} produced a different tree`);
  }
});

Deno.test("a line the picker drops is removed; the rest keep their stored places", () => {
  const submitted = lines(STORED).filter((l) => l.uid !== X);
  const out = rebuildFulfillmentItems(STORED, submitted);
  assertEquals(out.some((i) => i.uid === X), false);
  assertEquals(pathOf(out, PARENT), [D, GA, PARENT]);
  assertEquals(pathOf(out, Z), [D, GB, Z]);
});

Deno.test("submitted values win for a line that stays — the picker owns quantity", () => {
  const submitted = lines(STORED).map((l) => (l.uid === Z ? { ...l, quantity: 99 } : l));
  const out = rebuildFulfillmentItems(STORED, submitted);
  assertEquals((out.find((i) => i.uid === Z) as FulfillmentLineItemType).quantity, 99);
});

Deno.test("structural items are never taken from the submission", () => {
  // The API strips them from the body; a submission that smuggled one in must
  // not be able to reshape the tree.
  const submitted = [
    ...lines(STORED),
    { uid: "smuggled-group", type: "group", name: "Nope", description: "", path: [D, "smuggled-group"] } as never,
  ];
  const out = rebuildFulfillmentItems(STORED, submitted as FulfillmentLineItemType[]);
  assertEquals(out.some((i) => i.uid === "smuggled-group"), false);
  assertEquals(out.filter((i) => i.type === "group").length, 2);
});

Deno.test("two substitutions against one seat keep their submitted order", () => {
  const ALT2 = "prod-alt2";
  const submitted = [
    ...lines(STORED).map((l) => (l.uid === X ? { ...l, quantity: 0 } : l)),
    line(ALT, [D, GA, PARENT, ALT], 1, { substituted_for: [{ path: [D, GA, PARENT, X], quantity: 1 }] }),
    line(ALT2, [D, GA, PARENT, ALT2], 1, { substituted_for: [{ path: [D, GA, PARENT, X], quantity: 1 }] }),
  ];
  const out = rebuildFulfillmentItems(STORED, submitted);
  const order = out.map((i) => i.uid);
  assertEquals(order.indexOf(ALT) < order.indexOf(ALT2), true);
  assertEquals(pathOf(out, ALT), [D, GA, PARENT, ALT]);
  assertEquals(pathOf(out, ALT2), [D, GA, PARENT, ALT2]);
});

Deno.test("a substitution whose X was removed in the same write still lands under its deepest surviving ancestor", () => {
  const submitted = [
    ...lines(STORED).filter((l) => l.uid !== X),
    line(ALT, [D, GA, PARENT, ALT], 1, { substituted_for: [{ path: [D, GA, PARENT, X], quantity: 1 }] }),
  ];
  const out = rebuildFulfillmentItems(STORED, submitted);
  // PARENT survives, so ALT stays under it rather than defaulting to the tail.
  assertEquals(pathOf(out, ALT), [D, GA, PARENT, ALT]);
});

Deno.test("keyed on path, not uid — a repeated uid keeps both rows distinct", () => {
  // `item.uid` repeats within one document in 18% of prod orders.
  const stored: FulfillmentItemType[] = [
    dest(D),
    group(GA, D),
    line(X, [D, GA, X], 1),
    group(GB, D),
    line(X, [D, GB, X], 5),
  ];
  const submitted = lines(stored).map((l) =>
    (l.path ?? []).includes(GB) ? { ...l, quantity: 7 } : l
  );
  const out = rebuildFulfillmentItems(stored, submitted);
  const inA = out.find((i) => (i.path ?? []).join("/") === [D, GA, X].join("/")) as FulfillmentLineItemType;
  const inB = out.find((i) => (i.path ?? []).join("/") === [D, GB, X].join("/")) as FulfillmentLineItemType;
  assertEquals(inA.quantity, 1);
  assertEquals(inB.quantity, 7);
});

// ── Ported from api-cloudrun's `fulfillmentReassembly` tests ──────────────
// These pinned the two shapes that trigger `computeItemPaths`' positional
// re-parenting. They move here with the function: the API now calls this, so
// the properties belong beside the implementation rather than beside a caller.

Deno.test("two destinations keep their own items", () => {
  const DA = "dest-a", DB = "dest-b", IX = "item-x", IY = "item-y";
  const stored: FulfillmentItemType[] = [
    dest(DA),
    line(IX, [DA, IX]),
    dest(DB),
    line(IY, [DB, IY]),
  ];
  const out = rebuildFulfillmentItems(stored, lines(stored));
  // The buggy concat gave BOTH items [DB, ...].
  assertEquals(pathOf(out, IX), [DA, IX]);
  assertEquals(pathOf(out, IY), [DB, IY]);
  // Depth-first contiguity: each destination is followed by its own item.
  assertEquals(out.map((i) => i.uid), [DA, IX, DB, IY]);

  // Path-stable across a second pass — a later PUT echoes these paths back, so
  // an unstable rebuild would fail counterpart validation with a terminal 400
  // that the recovery retry can never clear.
  const second = rebuildFulfillmentItems(out, lines(out));
  assertEquals(
    second.map((i) => ({ uid: i.uid, path: i.path })),
    out.map((i) => ({ uid: i.uid, path: i.path })),
  );
});

Deno.test("a dest-root line stays before the group divider", () => {
  const DA = "dest-a", G = "group-g", IX = "item-x", IY = "item-y";
  const stored: FulfillmentItemType[] = [
    dest(DA),
    line(IX, [DA, IX]), // dest-root, before the group divider
    group(G, DA),
    line(IY, [DA, G, IY]), // inside the group
  ];
  const out = rebuildFulfillmentItems(stored, lines(stored));
  assertEquals(pathOf(out, IX), [DA, IX]);
  assertEquals(pathOf(out, IY), [DA, G, IY]);
  assertEquals(out.map((i) => i.uid), [DA, IX, G, IY]);

  const second = rebuildFulfillmentItems(out, lines(out));
  assertEquals(
    second.map((i) => ({ uid: i.uid, path: i.path })),
    out.map((i) => ({ uid: i.uid, path: i.path })),
  );
});

Deno.test("a line whose ancestry no longer resolves goes to the ROOT, not the tail", () => {
  // A carried path naming a divider that no longer exists — a fan-out between
  // projection and PUT can remove one. It must not inherit whichever divider
  // happens to sit last; that is the re-parenting defect itself. Root states
  // "unknown" rather than asserting somewhere wrong.
  const DA = "dest-a", IX = "item-x", GHOST = "ghost-dest";
  const stored: FulfillmentItemType[] = [dest(DA)];
  const submitted = [line(IX, [GHOST, IX])];
  const out = rebuildFulfillmentItems(stored, submitted);
  assertEquals(out.map((i) => i.uid), [IX, DA]);
  assertEquals(pathOf(out, IX), [IX]);
});

// ── keepKitAncestors ──────────────────────────────────────────────

Deno.test("keepKitAncestors: a kept component keeps every product ancestor, at quantity 0", () => {
  const RIG = "prod-rig", CASE = "prod-case", BAR = "prod-bar", BULB = "prod-bulb";
  const rig = line(RIG, [D, GA, RIG], 1, { quantity_ordered: 1, zero_priced: null });
  const kase = line(CASE, [D, GA, RIG, CASE], 1, { quantity_ordered: 1, zero_priced: true });
  const bar = line(BAR, [D, GA, RIG, CASE, BAR], 2, { quantity_ordered: 2, zero_priced: true });
  const bulb = line(BULB, [D, GA, RIG, CASE, BAR, BULB], 4, { zero_priced: true });
  const other = line(Z, [D, GA, Z], 3, { quantity_ordered: 3 });
  const out = keepKitAncestors([rig, kase, bar, other], [bulb]);
  assertEquals([...out.keys()].map((r) => r.uid), [RIG, CASE, BAR]);
  assertEquals(
    [...out.values()].map((r) => [r.uid, r.quantity, r.quantity_ordered, r.zero_priced]),
    [[RIG, 0, 0, null], [CASE, 0, 0, true], [BAR, 0, 0, true]],
  );
});

Deno.test("keepKitAncestors: matched by PATH — of two copies of one kit, only the kept row's own copy", () => {
  // core#129's shape: the kit standalone and nested in a bigger kit, one group.
  const BIG = "prod-big";
  const standalone = line(PARENT, [D, GA, PARENT]);
  const big = line(BIG, [D, GA, BIG]);
  const nested = line(PARENT, [D, GA, BIG, PARENT], 1, { zero_priced: true });
  const keptComponent = line(X, [D, GA, BIG, PARENT, X], 1, { zero_priced: true });
  const out = keepKitAncestors([standalone, big, nested], [keptComponent]);
  assertEquals([...out.keys()].map((r) => r.path), [[D, GA, BIG], [D, GA, BIG, PARENT]]);
});

Deno.test("keepKitAncestors: a row is not its own ancestor, and nothing kept keeps nothing", () => {
  const kit = line(PARENT, [D, GA, PARENT]);
  assertEquals(keepKitAncestors([kit], [kit]).size, 0);
  assertEquals(keepKitAncestors([kit], []).size, 0);
});

// ── custodyRowSources on a fulfillment (the per-side classifier was deleted at W2) ──

Deno.test("custodyRowSources (fulfillment): each kind of stored row, by its own signature", () => {
  const EX = "exchange-leg";
  const order = {
    items: [dest(D), group(GA, D), line(PARENT, [D, GA, PARENT]), line(X, [D, GA, PARENT, X])],
    destinations: [{ uid: D }],
  };
  const ordered = line(PARENT, [D, GA, PARENT], 1, { quantity_ordered: 1 });
  const y = line(ALT, [D, GA, ALT], 1, { quantity_ordered: null, substituted_for: [{ path: [D, GA, PARENT, X], quantity: 1 }] });
  const yComponent = line(Z, [D, GA, ALT, Z], 1, { quantity_ordered: null });
  const kept = line("prod-kept", [D, GA, "prod-kept"], 1, { quantity_ordered: 0 });
  const invoiced = line("prod-inv", [D, GA, "prod-inv"], 2, {
    quantity_ordered: 2,
    billing_lines: [{ uid_billing: "inv-1", path_billing_item: [D, "prod-inv"] }],
  });
  // A positive count with no pointer: a projection that forgot it (billing ruling 267).
  const unpointed = line("prod-unp", [D, GA, "prod-unp"], 2, { quantity_ordered: 2 });
  const exchangeUnit = line("prod-ex", [EX, "prod-ex"], 1, { quantity_ordered: null });
  const stray = line("prod-stray", [D, GA, "prod-stray"], 1, { quantity_ordered: null });
  const fulfillment = {
    items: [dest(D), group(GA, D), ordered, y, yComponent, kept, invoiced, unpointed, dest(EX), exchangeUnit, stray],
    destinations: [{ uid: D, exchange: null }, { uid: EX, exchange: "same_trip" }],
  };
  const sources = custodyRowSources("outbound", fulfillment, order);
  assertEquals(
    [ordered, y, yComponent, kept, invoiced, unpointed, exchangeUnit, stray].map((r) => sources.get(r)),
    ["initiator", "substitution", "substitution", "kept", "billing_projected", "unexplained", "exchange", "custody_extra"],
  );
  assertEquals(sources.size, 8, "dividers are not classified");
});

Deno.test("custodyRowSources (fulfillment): an order path wins over every other signature", () => {
  // A merged Y is the order's own row; a stale stored `quantity_ordered: 0` on
  // a row the order carries again is still the order's.
  const order = { items: [dest(D), line(X, [D, X])], destinations: [{ uid: D }] };
  const merged = line(X, [D, X], 2, { quantity_ordered: 0, substituted_for: [{ path: [D, PARENT], quantity: 1 }] });
  assertEquals(custodyRowSources("outbound", { items: [dest(D), merged], destinations: [{ uid: D }] }, order).get(merged), "initiator");
});

Deno.test("custodyRowSources (fulfillment): an exchange leg the ORDER carries is the order's, not the warehouse's", () => {
  const EX = "sales-exchange";
  const unit = line("prod-ex", [EX, "prod-ex"], 1, { quantity_ordered: null });
  const order = { items: [dest(D), dest(EX)], destinations: [{ uid: D }, { uid: EX }] };
  const f = { items: [dest(D), dest(EX), unit], destinations: [{ uid: D }, { uid: EX, exchange: "same_trip" }] };
  assertEquals(custodyRowSources("outbound", f, order).get(unit), "custody_extra");
});
