import { assert, assertEquals, assertFalse, assertThrows } from "@std/assert";

import {
  collectSubstitutionAnchors,
  directSubstitutionCredit,
  liveSubstitutionAnchors,
  findSubtreeAnchor,
  isAtOrBelow,
  isInSubstitutedSubtree,
  isRemovedBySubstitution,
  isStrictlyBelow,
  overclaimedExchanges,
  repointExchangedFor,
  sliceSubstitutedFor,
  standInUnits,
  substituteKitRoots,
  substitutionResync,
  unresolvedExchangedFor,
  exchangeEligibility,
} from "../src/utils/substitutions.ts";
import {
  SubstitutedForList,
} from "../src/schemas/common.ts";
import { mapPathsAcrossRebuild } from "../src/utils/item-pairing.ts";

/**
 * The path algebra behind every substitution guard, on both surfaces.
 *
 * ⚠️ **These arms MOVED here from
 * `api-cloudrun/tests/unit/substitutedSubtree.test.ts` with the code they
 * cover**, when the invoice sync became the fourth, fifth and sixth caller and
 * the predicate's home in `api-cloudrun` became wrong. What stayed behind is
 * `itemsWithSubstitutions` — the booking projection's input, which reads
 * `price.total_cents` and belongs to the order→booking projection rather than
 * to the predicate.
 *
 * The guards that CONSUME these predicates are exercised where they live:
 * api-cloudrun's `tests/integration/fulfillment/` for the wire boundary, and
 * `tests/invoices.test.ts` here for the order→invoice sync.
 */


// ── the prefix test itself ───────────────────────────────────────

Deno.test("isAtOrBelow: a path is at-or-below itself", () => {
  assert(isAtOrBelow(["d", "x"], ["d", "x"]));
});

Deno.test("isAtOrBelow: a proper prefix is an ancestor", () => {
  assert(isAtOrBelow(["d", "x", "c1"], ["d", "x"]));
  assert(isAtOrBelow(["d", "x", "c1", "c2"], ["d", "x"]));
});

Deno.test("isAtOrBelow: a longer candidate ancestor is never one", () => {
  assertFalse(isAtOrBelow(["d", "x"], ["d", "x", "c1"]));
});

Deno.test("isAtOrBelow: a sibling is not an ancestor", () => {
  assertFalse(isAtOrBelow(["d", "y"], ["d", "x"]));
});

/**
 * 🔴 The arm this module exists in its own file for.
 *
 * Every other path comparison on this surface goes through a `join("\x1f")` key,
 * and reusing that instinct for the PREFIX test is wrong with any separator:
 * `["a","b"].join()` is a string prefix of `["a","bc"].join()`, so a
 * `startsWith` reports an unrelated sibling's component as part of a substituted
 * subtree — which would let a submission remove rows it never named.
 *
 * Fails against a `pathKey(a).startsWith(pathKey(b))` implementation; passes
 * against the element-wise one.
 */
Deno.test("isAtOrBelow: a uid that EXTENDS another is not a descendant of it", () => {
  assertFalse(isAtOrBelow(["d", "bc"], ["d", "b"]));
  assertFalse(isAtOrBelow(["d", "bc", "c1"], ["d", "b"]));
  // …and the genuine descendant of the same short uid still resolves.
  assert(isAtOrBelow(["d", "b", "c1"], ["d", "b"]));
});

Deno.test("isStrictlyBelow: excludes the row itself", () => {
  assertFalse(isStrictlyBelow(["d", "x"], ["d", "x"]));
  assert(isStrictlyBelow(["d", "x", "c1"], ["d", "x"]));
});

// ── anchors ──────────────────────────────────────────────────────

Deno.test("collectSubstitutionAnchors: only rows carrying substituted_for", () => {
  const anchors = collectSubstitutionAnchors([
    { path: ["d", "a"] },
    { path: ["d", "y"], substituted_for: [{ path: ["d", "x"], quantity: 1 }] },
    { path: ["d", "y", "c1"] },
    { path: ["d", "b"], substituted_for: undefined },
    { path: ["d", "e"], substituted_for: [] },
  ]);
  assertEquals(anchors.length, 1);
  assertEquals(anchors[0].path, ["d", "y"]);
  assertEquals(anchors[0].substitutedFor, ["d", "x"]);
});

// ── removal: read from the X side ────────────────────────────────

Deno.test("collectSubstitutionAnchors: an EMPTY path on either side is not an anchor", () => {
  // 🔴 `[]` is a prefix of every path, so one empty anchor explains the entire
  // document — every guard relaxed at once, silently, in the permissive
  // direction. Reachable rather than theoretical: the field is `.optional()`
  // with no `.min(1)` and `getInitialValues` materializes an optional array as
  // `[]`, so any line seeded from the schema carries one.
  const fromSeed = collectSubstitutionAnchors([
    { path: ["d", "y"], substituted_for: [{ path: [], quantity: 1 }] },
  ]);
  assertEquals(fromSeed, []);
  assertFalse(
    isRemovedBySubstitution(["completely", "unrelated"], fromSeed),
    "an empty substitutedFor must license NOTHING, not everything",
  );

  // The mirror: an anchor with no path of its own would put every row in the
  // document inside its subtree.
  const noOwnPath = collectSubstitutionAnchors([
    { path: [], substituted_for: [{ path: ["d", "x"], quantity: 1 }] },
  ]);
  assertEquals(noOwnPath, []);
  assertFalse(isInSubstitutedSubtree(["completely", "unrelated"], noOwnPath));
});

Deno.test("isRemovedBySubstitution: X itself is explained", () => {
  const anchors = collectSubstitutionAnchors([
    { path: ["d", "y"], substituted_for: [{ path: ["d", "x"], quantity: 1 }] },
  ]);
  assert(isRemovedBySubstitution(["d", "x"], anchors));
});

Deno.test("isRemovedBySubstitution: X's whole component subtree is explained", () => {
  const anchors = collectSubstitutionAnchors([
    { path: ["d", "y"], substituted_for: [{ path: ["d", "x"], quantity: 1 }] },
  ]);
  assert(isRemovedBySubstitution(["d", "x", "c1"], anchors));
  assert(isRemovedBySubstitution(["d", "x", "c1", "c2"], anchors));
});

Deno.test("isRemovedBySubstitution: an unrelated row is NOT explained", () => {
  const anchors = collectSubstitutionAnchors([
    { path: ["d", "y"], substituted_for: [{ path: ["d", "x"], quantity: 1 }] },
  ]);
  assertFalse(isRemovedBySubstitution(["d", "z"], anchors));
  assertFalse(isRemovedBySubstitution(["d", "z", "c1"], anchors));
  // The omission guard keeps its teeth with no anchors at all.
  assertFalse(isRemovedBySubstitution(["d", "x"], []));
});

/**
 * 🔴 The two path fields are NOT interchangeable, and swapping them is the
 * failure this module's shape exists to prevent: Y's own path licenses
 * ADDITIONS, X's licenses REMOVALS. An implementation that read `path` here
 * would explain the absence of a row the submission never mentioned.
 */
Deno.test("isRemovedBySubstitution: reads substitutedFor, never the anchor's own path", () => {
  const anchors = collectSubstitutionAnchors([
    { path: ["d", "y"], substituted_for: [{ path: ["d", "x"], quantity: 1 }] },
  ]);
  assert(isRemovedBySubstitution(["d", "x"], anchors));
  assertFalse(isRemovedBySubstitution(["d", "y"], anchors));
});

// ── subtree: read from the Y side ────────────────────────────────

Deno.test("isInSubstitutedSubtree: Y's components are explained", () => {
  const anchors = collectSubstitutionAnchors([
    { path: ["d", "y"], substituted_for: [{ path: ["d", "x"], quantity: 1 }] },
  ]);
  assert(isInSubstitutedSubtree(["d", "y", "c1"], anchors));
  assert(isInSubstitutedSubtree(["d", "y", "c1", "c2"], anchors));
});

/**
 * ⚠️ Y is validated by the substitution branch (in-place path, live
 * `Product.alternates[]`). Admitting it here as well would let a row license
 * its own presence and skip that branch entirely.
 */
Deno.test("isInSubstitutedSubtree: Y is NOT inside its own subtree", () => {
  const anchors = collectSubstitutionAnchors([
    { path: ["d", "y"], substituted_for: [{ path: ["d", "x"], quantity: 1 }] },
  ]);
  assertFalse(isInSubstitutedSubtree(["d", "y"], anchors));
});

Deno.test("isInSubstitutedSubtree: X's surviving descendants are not explained as additions", () => {
  const anchors = collectSubstitutionAnchors([
    { path: ["d", "y"], substituted_for: [{ path: ["d", "x"], quantity: 1 }] },
  ]);
  assertFalse(isInSubstitutedSubtree(["d", "x", "c1"], anchors));
});

// ── nested kits ──────────────────────────────────────────────────

Deno.test("findSubtreeAnchor: returns the NEAREST enclosing anchor", () => {
  const anchors = collectSubstitutionAnchors([
    { path: ["d", "y"], substituted_for: [{ path: ["d", "x"], quantity: 1 }] },
    { path: ["d", "y", "c1", "y2"], substituted_for: [{ path: ["d", "y", "c1", "x2"], quantity: 1 }] },
  ]);
  // A component of the inner substitution belongs to the inner anchor — the
  // product whose `components[]` must sanction it.
  assertEquals(findSubtreeAnchor(["d", "y", "c1", "y2", "c9"], anchors)?.path, [
    "d",
    "y",
    "c1",
    "y2",
  ]);
  // A component of the outer one still resolves to the outer.
  assertEquals(findSubtreeAnchor(["d", "y", "c1"], anchors)?.path, ["d", "y"]);
});

Deno.test("findSubtreeAnchor: undefined when nothing encloses the path", () => {
  const anchors = collectSubstitutionAnchors([
    { path: ["d", "y"], substituted_for: [{ path: ["d", "x"], quantity: 1 }] },
  ]);
  assertEquals(findSubtreeAnchor(["d", "z", "c1"], anchors), undefined);
  assertEquals(findSubtreeAnchor(["d", "y"], anchors), undefined);
});

// ── substituted_for (manager#414, Track S1) ──────────────────────────────────

Deno.test("collectSubstitutionAnchors: a substituted_for subtree anchors at its ROOT only, one anchor per X", () => {
  const anchors = collectSubstitutionAnchors([
    { path: ["d", "y"], quantity: 5, substituted_for: [{ path: ["d", "x1"], quantity: 2 }, { path: ["d", "x2"], quantity: 1 }] },
    { path: ["d", "y", "c"], quantity: 10, substituted_for: [{ path: ["d", "x1"], quantity: 4 }] },
  ]);
  assertEquals(anchors.map((a) => [a.path.join("/"), a.substitutedFor.join("/"), a.quantity]), [
    ["d/y", "d/x1", 2],
    ["d/y", "d/x2", 1],
  ]);
});

Deno.test("standInUnits: sums only entries whose X is live", () => {
  const row = { path: ["d", "y"], substituted_for: [{ path: ["d", "x1"], quantity: 2 }, { path: ["d", "x2"], quantity: 1 }] };
  assertEquals(standInUnits(row, new Set(["d/x1", "d/x2"])), 3);
  assertEquals(standInUnits(row, new Set(["d/x2"])), 1);
  assertEquals(standInUnits({ path: ["d", "y"] }, new Set(["d/x"])), 0);
});

Deno.test("SubstitutedForList: entries are unique by path, and a path and a positive quantity are required", () => {
  const d = "Dest1AAAAAAAAAAAAAAA", x = "ProdXAAAAAAAAAAAAAAA", w = "ProdWAAAAAAAAAAAAAAA";
  assert(SubstitutedForList.safeParse([{ path: [d, x], quantity: 2 }, { path: [d, w], quantity: 1 }]).success);
  assertFalse(SubstitutedForList.safeParse([{ path: [d, x], quantity: 2 }, { path: [d, x], quantity: 1 }]).success);
  assertFalse(SubstitutedForList.safeParse([{ path: [], quantity: 2 }]).success);
  assertFalse(SubstitutedForList.safeParse([{ path: [d, x], quantity: 0 }]).success);
});

// ── substitutionResync (manager#414, S2) ─────────────────────────

const line = (path: string[], quantity: number) => ({ type: "rental", path, quantity });

Deno.test("substitutionResync: merged Y reads order-equivalent, and re-offsets on the next order", () => {
  const X = ["d", "x"], Y = ["d", "y"];
  const rows = [{ path: Y, quantity: 4, substituted_for: [{ path: X, quantity: 2 }] }];
  const r = substitutionResync(rows, [line(X, 2), line(Y, 2)], [line(X, 2), line(Y, 3)]);
  assertEquals(r.orderEquivalent(Y, rows[0]), 2);
  assertEquals(r.reoffset(Y, rows[0].substituted_for, 3), {
    quantity: 5,
    substituted_for: [{ path: X, quantity: 2 }],
    substituted: true,
  });
});

Deno.test("substitutionResync: a partial X is credited, its components by the order's ratio", () => {
  const X = ["d", "x"], C = ["d", "x", "c"], Y = ["d", "y"];
  const rows = [{ path: Y, quantity: 1, substituted_for: [{ path: X, quantity: 1 }] }];
  const order = [line(X, 4), line(C, 8)];
  const r = substitutionResync(rows, order, order);
  assertEquals(r.orderEquivalent(X, { path: X, quantity: 3 }), 4);
  assertEquals(r.orderEquivalent(C, { path: C, quantity: 6 }), 8);
  assertEquals(r.reoffset(C, undefined, 8).quantity, 6);
});

Deno.test("substitutionResync: X gone from the next order drops the entry WITH its units", () => {
  const X = ["d", "x"], Y = ["d", "y"];
  const entries = [{ path: X, quantity: 2 }];
  const r = substitutionResync([{ path: Y, quantity: 4, substituted_for: entries }], [line(X, 2), line(Y, 2)], [line(Y, 2)]);
  assertEquals(r.anchorsNext, []);
  assertEquals(r.reoffset(Y, entries, 2), { quantity: 2, substituted_for: undefined, substituted: true });
});

Deno.test("substitutionResync: an entry already spent on the previous order keeps its units", () => {
  const X = ["d", "x"], Y = ["d", "y"];
  const entries = [{ path: X, quantity: 2 }];
  const r = substitutionResync([{ path: Y, quantity: 4, substituted_for: entries }], [line(Y, 2)], [line(Y, 2)]);
  const equivalent = r.orderEquivalent(Y, { path: Y, quantity: 4, substituted_for: entries });
  assertEquals(equivalent, 4, "nothing live to subtract");
  assertEquals(r.reoffset(Y, entries, equivalent), { quantity: 4, substituted_for: undefined, substituted: true });
});

Deno.test("substitutionResync: X reparented re-points the entry", () => {
  const X = ["d", "g1", "x"], X2 = ["d", "g2", "x"], Y = ["d", "g1", "y"];
  const entries = [{ path: X, quantity: 2 }];
  const r = substitutionResync(
    [{ path: Y, quantity: 2, substituted_for: entries }],
    [line(X, 2)],
    [line(X2, 2)],
    (p) => (p.join("/") === X.join("/") ? X2 : undefined),
  );
  assertEquals(r.reoffset(Y, entries, 0).substituted_for, [{ path: X2, quantity: 2 }]);
});

// ── repointExchangedFor — an exchange's pointer follows X (api-cloudrun#1114) ─────

Deno.test("repointExchangedFor: an entry naming a row that is there is kept as it is", () => {
  const r = repointExchangedFor([{ path: ["L", "X"], quantity: 2, reason: "damaged" }], [{ path: ["L", "X"] }]);
  assertEquals(r, [{ path: ["L", "X"], quantity: 2, reason: "damaged" }]);
});

Deno.test("repointExchangedFor: X regrouped — the map carries the entry to X's new path", () => {
  const prev = [{ uid: "X", path: ["L", "X"] }];
  const next = [{ uid: "G", path: ["L", "G"] }, { uid: "X", path: ["L", "G", "X"] }];
  const r = repointExchangedFor([{ path: ["L", "X"], quantity: 1, reason: "damaged" }], next, [mapPathsAcrossRebuild(prev, next)]);
  assertEquals(r, [{ path: ["L", "G", "X"], quantity: 1, reason: "damaged" }]);
});

Deno.test("🔴 repointExchangedFor: X substituted away — NOT moved onto the stand-in; which unit broke is the operator's fact", () => {
  const rows = [{ path: ["L", "Z"], substituted_for: [{ path: ["L", "X"], quantity: 1 }] }];
  assertEquals(repointExchangedFor([{ path: ["L", "X"], quantity: 1, reason: "damaged" }], rows), [{ path: ["L", "X"], quantity: 1, reason: "damaged" }]);
});

Deno.test("🔴 repointExchangedFor: X gone — the entry is KEPT verbatim, a difference to surface, never dropped", () => {
  const r = repointExchangedFor([{ path: ["L", "X"], quantity: 3, reason: "damaged" }], [{ path: ["L", "Y"] }]);
  assertEquals(r, [{ path: ["L", "X"], quantity: 3, reason: "damaged" }]);
});

Deno.test("repointExchangedFor: two entries landing on one row MERGE, so the list stays unique by path", () => {
  // X moved onto the path another entry already names — `ExchangedForList`
  // refuses a duplicate path, so the result must sum rather than repeat.
  const moved = { toPath: (p: readonly string[] | undefined) => (p?.join("/") === "L/Xold" ? ["L", "X"] : undefined) };
  const r = repointExchangedFor(
    [{ path: ["L", "X"], quantity: 1, reason: "damaged" }, { path: ["L", "Xold"], quantity: 2, reason: "damaged" }],
    [{ path: ["L", "X"] }],
    [moved],
  );
  assertEquals(r, [{ path: ["L", "X"], quantity: 3, reason: "damaged" }]);
});

Deno.test("repointExchangedFor: the reason is carried, and one row under two reasons stays TWO entries", () => {
  const r = repointExchangedFor(
    [{ path: ["L", "X"], quantity: 2, reason: "cleaning" }, { path: ["L", "X"], quantity: 1, reason: "damaged" }],
    [{ path: ["L", "X"] }],
  );
  assertEquals(r, [
    { path: ["L", "X"], quantity: 2, reason: "cleaning" },
    { path: ["L", "X"], quantity: 1, reason: "damaged" },
  ]);
});

// ── overclaimedExchanges — the authoring cap (api-cloudrun#1116) ──────

const row = (path: string[], quantity: number, exchangedFor?: Array<{ path: string[]; quantity: number }>) => ({
  path,
  quantity,
  exchanged_for: exchangedFor?.map((e) => ({ ...e, reason: "damaged" as const })),
});

Deno.test("overclaimedExchanges: exchanges within the row's quantity report nothing", () => {
  const next = [row(["R", "X"], 5), row(["S1", "Y"], 2, [{ path: ["R", "X"], quantity: 2 }]), row(["S2", "Y"], 3, [{ path: ["R", "X"], quantity: 3 }])];
  assertEquals(overclaimedExchanges([], next), []);
});

Deno.test("overclaimedExchanges: a new exchange pushing the SUM over the row is reported", () => {
  const prev = [row(["R", "X"], 5), row(["S1", "Y"], 4, [{ path: ["R", "X"], quantity: 4 }])];
  const next = [...prev, row(["S2", "Y"], 2, [{ path: ["R", "X"], quantity: 2 }])];
  assertEquals(overclaimedExchanges(prev, next), [{ path: ["R", "X"], quantity: 5, claimed: 6 }]);
});

Deno.test("🔴 overclaimedExchanges: lowering X under an EXISTING claim is not refused — a difference, not a write error", () => {
  const prev = [row(["R", "X"], 5), row(["S1", "Y"], 4, [{ path: ["R", "X"], quantity: 4 }])];
  const next = [row(["R", "X"], 3), row(["S1", "Y"], 4, [{ path: ["R", "X"], quantity: 4 }])];
  assertEquals(overclaimedExchanges(prev, next), []);
});

Deno.test("overclaimedExchanges: a chained claim counts against the earlier exchange's row, not the root's", () => {
  const next = [
    row(["R", "X"], 1),
    row(["S1", "Y"], 1, [{ path: ["R", "X"], quantity: 1 }]),
    row(["S2", "Y"], 1, [{ path: ["S1", "Y"], quantity: 1 }]),
  ];
  assertEquals(overclaimedExchanges([], next), []);
});

Deno.test("overclaimedExchanges: a dangling entry is skipped", () => {
  assertEquals(overclaimedExchanges([], [row(["S1", "Y"], 9, [{ path: ["R", "gone"], quantity: 9 }])]), []);
});

// ── unresolvedExchangedFor — a dangling pointer is surfaced, not refused (manager#537) ─

Deno.test("unresolvedExchangedFor: an entry naming a row the document carries is resolved", () => {
  const rows = [
    { path: ["L"] },
    { path: ["L", "X"] },
    { path: ["S"] },
    { path: ["S", "Y"], exchanged_for: [{ path: ["L", "X"], quantity: 1, reason: "damaged" as const }] },
  ];
  // Population: the document DOES carry an exchanged_for entry, so an empty answer means resolved, not absent.
  assertEquals(rows.flatMap((r) => r.exchanged_for ?? []).length, 1);
  assertEquals(unresolvedExchangedFor(rows), []);
});

Deno.test("🔴 unresolvedExchangedFor: an entry naming a row the document no longer carries is reported, with the row carrying it", () => {
  const rows = [
    { path: ["L"] },
    { path: ["S"] },
    { path: ["S", "Y"], exchanged_for: [
      { path: ["L", "X"], quantity: 2, reason: "damaged" as const },
      { path: ["L", "Z"], quantity: 1, reason: "cleaning" as const },
    ] },
    { path: ["L", "Z"] },
  ];
  assertEquals(unresolvedExchangedFor(rows), [{ path: ["S", "Y"], entry: { path: ["L", "X"], quantity: 2, reason: "damaged" } }]);
});

Deno.test("unresolvedExchangedFor: a path that names a divider is present — presence is by path, not by row type", () => {
  const rows = [
    { path: ["L"] },
    { path: ["L", "G"] },
    { path: ["S", "Y"], exchanged_for: [{ path: ["L", "G"], quantity: 1, reason: "damaged" as const }] },
  ];
  assertEquals(unresolvedExchangedFor(rows), []);
});

// ── S8c step 4: `replaces` is gone (api-cloudrun#1147) ──────────────────

Deno.test("S8c-5: the exchange readers read `exchanged_for` only — an old-named `replaces` claims nothing", () => {
  const entry = { path: ["L", "X"], quantity: 2, reason: "damaged" as const };
  const gone = { path: ["L", "GONE"], quantity: 1, reason: "damaged" as const };
  const rows = [
    { path: ["L", "X"], quantity: 1 },
    { path: ["S", "Y"], quantity: 1, exchanged_for: [entry, gone] },
    { path: ["S", "Y2"], quantity: 1, replaces: [entry, gone] },
  ];
  assertEquals(unresolvedExchangedFor(rows).map((u) => u.path.join("/")), ["S/Y"], "only the new name's dangling entry is found");
  // Only Y's claim of 2 counts against X, which holds 1.
  assertEquals(overclaimedExchanges([], rows).map((r) => r.claimed), [2]);
});

Deno.test("exchangeEligibility: a rental with units out, on an original leg with a return trip (G11 (f))", () => {
  const pairs = [
    { uid: "A", exchange: null, collection: { uid: "ret" } },
    { uid: "X", exchange: { uid_pair: "A" }, collection: { uid: "ret" } },
    { uid: "N", exchange: null, collection: null },
  ];
  const rental = { type: "rental", breakdown: { held: 2 } };
  assertEquals(exchangeEligibility({ booking: rental, leg: { uid: "A", exchange: null }, pairs }), { ok: true, uid_pair: "A", out: 2 });
  // An exchange leg stages against its parent (flat chaining).
  assertEquals(exchangeEligibility({ booking: rental, leg: { uid: "X", exchange: { uid_pair: "A" } }, pairs }), { ok: true, uid_pair: "A", out: 2 });
  const why = (r: ReturnType<typeof exchangeEligibility>) => (r.ok ? "" : r.message);
  assertEquals(why(exchangeEligibility({ booking: { type: "sale", breakdown: { held: 2 } }, leg: { uid: "A", exchange: null }, pairs })).includes("customer's"), true);
  assertEquals(why(exchangeEligibility({ booking: rental, leg: { uid: "N", exchange: null }, pairs })).includes("return trip"), true);
  assertEquals(why(exchangeEligibility({ booking: { type: "rental", breakdown: { held: 0 } }, leg: { uid: "A", exchange: null }, pairs })).includes("No units are out"), true);
});

Deno.test("liveSubstitutionAnchors: keeps only anchors whose X the order still carries", () => {
  const anchors = [
    { path: ["y"], substitutedFor: ["kit", "x"], quantity: 2 },
    { path: ["z"], substitutedFor: ["gone"], quantity: 1 },
  ];
  const order = [{ type: "rental", path: ["kit"] }, { type: "rental", path: ["kit", "x"] }];
  assertEquals(liveSubstitutionAnchors(order, anchors), [anchors[0]]);
  assertEquals(liveSubstitutionAnchors([], anchors), []);
});

Deno.test("directSubstitutionCredit: anchors sharing one X sum, keyed by X's joined path", () => {
  const direct = directSubstitutionCredit([
    { path: ["y"], substitutedFor: ["kit", "x"], quantity: 2 },
    { path: ["w"], substitutedFor: ["kit", "x"], quantity: 3 },
    { path: ["v"], substitutedFor: ["a"], quantity: 1 },
  ]);
  assertEquals([...direct], [["kit/x", 5], ["a", 1]]);
});

Deno.test("sliceSubstitutedFor: the entries units (from, to] carry, first units first, zeros dropped (6d)", () => {
  const entries = [{ path: ["a"], quantity: 2 }, { path: ["b"], quantity: 3 }];
  assertEquals(sliceSubstitutedFor(entries, 0, 5), entries, "the whole row");
  assertEquals(sliceSubstitutedFor(entries, 1, 3), [{ path: ["a"], quantity: 1 }, { path: ["b"], quantity: 1 }], "straddles the boundary");
  assertEquals(sliceSubstitutedFor(entries, 2, 5), [{ path: ["b"], quantity: 3 }], "a is not reached, so it is dropped, never 0");
  assertEquals(sliceSubstitutedFor(entries, 4, 7), [{ path: ["b"], quantity: 1 }], "past the last entry the units are the row's own");
  assertEquals(sliceSubstitutedFor(entries, 5, 8), [], "all own units");
  assertEquals(sliceSubstitutedFor(entries, 3, 3), [], "an empty range");
  assertThrows(() => sliceSubstitutedFor(entries, 3, 2), RangeError);
  assertThrows(() => sliceSubstitutedFor(entries, 0.5, 2), RangeError);
  // Consecutive slices partition the entries: two partial credits of one row sum to its entries.
  const first = sliceSubstitutedFor(entries, 0, 3);
  const second = sliceSubstitutedFor(entries, 3, 5);
  assertEquals([...first, ...second].reduce((n, e) => n + e.quantity, 0), 5);
});

// ── substituteKitRoots (api-cloudrun#1597 4e) ───────────────────────

Deno.test("substituteKitRoots: a kit root binds its subtree, a lone substitute binds nothing, a component is no root", () => {
  type Row = { path: string[]; substituted_for?: { path: string[]; quantity: number }[] };
  const X = [{ path: ["x"], quantity: 2 }];
  const rows: Row[] = [
    { path: ["d", "y"], substituted_for: X },
    { path: ["d", "y", "c1"], substituted_for: [{ path: ["x"], quantity: 4 }] },
    { path: ["d", "y", "c2"] },
    { path: ["d", "z"], substituted_for: [{ path: ["w"], quantity: 1 }] },
    { path: ["d", "plain"] },
  ];
  const roots = substituteKitRoots(rows, (r) => r.substituted_for);
  assertEquals([...roots.keys()], ["d/y", "d/z"]);
  assertEquals(roots.get("d/y")!.map((r) => r.path.join("/")), ["d/y/c1", "d/y/c2"]);
  assertEquals(roots.get("d/z"), []);
  assertFalse(roots.has("d/y/c1"));
});

Deno.test("substituteKitRoots: equals the two inline rules it replaced over 2,000 random trees", () => {
  type Row = { path: string[]; substituted_for?: { path: string[]; quantity: number }[] };
  let seed = 0x1597;
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)];
  const below = (rows: readonly Row[], at: readonly string[]) =>
    rows.filter((x) => x.path.length > at.length && at.every((p, i) => x.path[i] === p));
  // The receivable rule as `creditRows` wrote it (frozen): every root, its subtree.
  const oldCreditKits = (rows: readonly Row[]) => {
    const withEntries = rows.filter((r) => (r.substituted_for?.length ?? 0) > 0)
      .map((r) => ({ path: r.path, substituted_for: r.substituted_for! }));
    const roots = new Set(collectSubstitutionAnchors(withEntries).map((x) => x.path.join("/")));
    const out = new Map<string, Row[]>();
    for (const r of withEntries) if (roots.has(r.path.join("/"))) out.set(r.path.join("/"), below(rows, r.path));
    return out;
  };
  // The payable rule as `substituteKitSubtree` wrote it (frozen): one root's subtree.
  const oldSubtree = (rows: readonly Row[], path: readonly string[]) => {
    const entriesOf = (r: Row) => r.substituted_for ?? [];
    const key = path.join("/");
    const self = rows.find((r) => r.path.join("/") === key);
    if (self === undefined || entriesOf(self).length === 0) return [];
    const withEntries = rows.filter((r) => entriesOf(r).length > 0).map((r) => ({ path: r.path, substituted_for: entriesOf(r) }));
    if (!collectSubstitutionAnchors(withEntries).some((a) => a.path.join("/") === key)) return [];
    return below(rows, path);
  };
  let rootsSeen = 0;
  for (let run = 0; run < 2000; run++) {
    const paths: string[][] = [];
    const grow = (parent: string[], depth: number) => {
      const n = Math.floor(next() * 3) + (depth === 0 ? 1 : 0);
      for (let i = 0; i < n; i++) {
        const p = [...parent, `n${paths.length}`];
        paths.push(p);
        if (depth < 3) grow(p, depth + 1);
      }
    };
    grow([], 0);
    const xs = [["x1"], ["x2"], ["x3"]];
    const rows: Row[] = paths.map((path) =>
      next() < 0.4
        ? { path, substituted_for: Array.from({ length: 1 + Math.floor(next() * 2) }, () => ({ path: pick(xs), quantity: 1 })) }
        : { path }
    );
    const got = substituteKitRoots(rows, (r) => r.substituted_for);
    assertEquals(got, oldCreditKits(rows), `run ${run}`);
    for (const r of rows) assertEquals(got.get(r.path.join("/")) ?? [], oldSubtree(rows, r.path), `run ${run} ${r.path.join("/")}`);
    rootsSeen += got.size;
  }
  assert(rootsSeen > 500, `the sweep reached ${rootsSeen} roots`);
});
