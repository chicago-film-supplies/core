/**
 * The journal fold (`utils/journal.ts`). The custody-replay cases are carried
 * over verbatim from api-cloudrun's custodyReplay unit test, which tested the
 * same functions before they moved to core (stock campaign P1; the api copy
 * and its test were deleted in P3).
 *
 * Pure — no Firestore, no app boot. These assert the DESIGN's claims rather than
 * the code's behaviour: that the two writer normalizations net out, that the
 * planning keys are excluded on purpose, and that each of the "correctly silent"
 * cases is distinguished from a real divergence. An audit that cannot tell those
 * apart is worse than none, because it trains you to ignore it.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  classifyInboundReplay,
  classifyReplay,
  type CustodyEvent,
  custodyByBooking,
  custodyByGrain,
  foldJournal,
  journalOrder,
  ladderHistoryKeys,
  REBUILD_AT_MS,
  recordOrder,
  replayOrder,
  type JournalMovement,
  orphanedCustody,
  replayCustody,
  type UnitJournalMovement,
  unitOutSpells,
  unitsByBooking,
} from "../src/utils/journal.ts";
import {
  type BookingBreakdown,
  type CustodyStage,
  CUSTODY_HISTORY_KEYS,
  emptyBookingBreakdown,
  MOVEMENT_KINDS,
  type MovementKindCode,
  movementKindLadder,
} from "../src/schemas/mod.ts";
import { movementId } from "../src/utils/movements.ts";

const FULFILLMENT_KEYS = CUSTODY_HISTORY_KEYS;

function breakdown(over: Partial<BookingBreakdown> = {}): BookingBreakdown {
  return { quoted: 0, committed: 0, staged: 0, held: 0, ended: 0, lost: 0, damaged: 0, cleaning: 0, maintenance: 0, transit_to_holder: 0, transit_to_owner: 0, lost_unrecovered: 0, damaged_settled: 0, ...over };
}

/** Each `ev` lands one minute after the last, so a log reads in the order written. */
let clock = Date.parse("2026-09-01T09:00:00.000-05:00");

function ev(
  from: CustodyStage | null,
  to: CustodyStage | null,
  quantity: number,
  date: string = new Date((clock += 60_000)).toISOString(),
): CustodyEvent {
  return { custody: { from, to }, quantity, date };
}

/**
 * The ordinary case: the booking's product is one the order names, so an empty
 * log means the booking predates the writers.
 */
const PRODUCT = "prod-ordinary";
const ON_ORDER: ReadonlySet<string> = new Set([PRODUCT, "prod-some-other-line"]);

/**
 * A substitution's replacement Y. The order deliberately still names X, so Y's
 * product is absent from `order.items[]` — that absence IS the discriminator.
 */
const REPLACEMENT = "prod-substituted-in";

Deno.test("custodyReplay - the history keys are the ones the order path cannot originate", () => {
  // Not an arbitrary list. `calculateBookingBreakdown` carries exactly these
  // forward verbatim and re-derives only `quoted`/`committed`, which is what
  // makes the identity exact. If that function ever originates one of these,
  // this audit silently starts lying.
  // `cleaning`/`maintenance` joined with custody-actions P2b: a mark or a flag
  // is their only origin, exactly as for `damaged`. The transit stages and
  // `lost_unrecovered` joined at W2 C10 (rulings 212, 220): every stage past
  // the plan is history.
  assertEquals([...FULFILLMENT_KEYS], [
    "transit_to_holder", "staged", "held", "transit_to_owner", "ended",
    "lost", "damaged", "cleaning", "maintenance", "lost_unrecovered", "damaged_settled",
  ]);
});

Deno.test("custodyReplay - a full prep → check out → return cycle reproduces the breakdown", () => {
  const events = [
    ev("committed", "staged", 3),
    ev("staged", "held", 3),
    ev("held", "ended", 3),
  ];
  const net = replayCustody(events, "outbound");
  assertEquals(net.staged, 0);
  assertEquals(net.held, 0);
  assertEquals(net.ended, 3);

  const { verdict } = classifyReplay(
    { type: "rental", breakdown: breakdown({ ended: 3 }), uid_product: PRODUCT },
    events,
    ON_ORDER,
  );
  assertEquals(verdict, "ok");
});

Deno.test("custodyReplay - an un-prepped check-out nets to zero prepped, not to a phantom", () => {
  // The writer normalizes `reserved → out` into `prep` + `check_out` so neither
  // type occurs twice in one session (they would collide on the derived doc id).
  // The intermediate state must never appear in the fold.
  const events = [ev("committed", "staged", 2), ev("staged", "held", 2)];
  assertEquals(replayCustody(events, "outbound").staged, 0);
  assertEquals(replayCustody(events, "outbound").held, 2);
  assertEquals(
    classifyReplay({ type: "rental", breakdown: breakdown({ held: 2 }), uid_product: PRODUCT }, events, ON_ORDER).verdict,
    "ok",
  );
});

Deno.test("custodyReplay - a reversal nets itself out with no special case", () => {
  const events = [ev("staged", "held", 4), ev("held", "staged", 4)];
  assertEquals(replayCustody(events, "outbound").held, 0);
  assertEquals(replayCustody(events, "outbound").staged, 0);
});

Deno.test("custodyReplay - a partial return leaves the remainder out", () => {
  // The leading `prep` is not optional padding: `deriveCustodyTransitions` always
  // emits one for units entering `prepped`, so a log that jumps straight to
  // `check_out` describes a booking that cannot exist. Omitting it here drove
  // `prepped` to -5 and the fold correctly refused to call it `ok`.
  const events = [
    ev("committed", "staged", 5),
    ev("staged", "held", 5),
    ev("held", "ended", 2),
    ev("held", "damaged", 1),
  ];
  const net = replayCustody(events, "outbound");
  assertEquals(net.held, 2);
  assertEquals(net.ended, 2);
  assertEquals(net.damaged, 1);
  assertEquals(
    classifyReplay(
      { type: "rental", breakdown: breakdown({ committed: 0, held: 2, ended: 2, damaged: 1 }), uid_product: PRODUCT },
      events,
      ON_ORDER,
    ).verdict,
    "ok",
  );
});

Deno.test("custodyReplay - quoted and reserved are NOT compared, by design", () => {
  // A booking sitting entirely at `reserved` has no events and must still be
  // `ok`: the order path put it there and no physical event occurred. Comparing
  // the planning keys would make every un-fulfilled booking a false positive —
  // the failure mode that makes an audit worthless.
  const { verdict, deltas } = classifyReplay(
    { type: "rental", breakdown: breakdown({ committed: 6 }), uid_product: PRODUCT },
    [],
    ON_ORDER,
  );
  assertEquals(verdict, "ok");
  assertEquals(Object.keys(deltas), []);
});

Deno.test("custodyReplay - a booking whose log is missing an event DIVERGES", () => {
  // Three units were prepped and all three went out, but the log recorded a
  // check-out of only 2. This is the bug report the audit exists to produce —
  // and note it is NOT `partial_history`: nothing folds negative, so the gap is
  // in the middle of the log, not off its front.
  const events = [ev("committed", "staged", 3), ev("staged", "held", 2)];
  const { verdict, deltas } = classifyReplay(
    { type: "rental", breakdown: breakdown({ held: 3 }), uid_product: PRODUCT },
    events,
    ON_ORDER,
  );
  assertEquals(verdict, "diverged");
  assertEquals(deltas.held, { stored: 3, replayed: 2 });
  assertEquals(deltas.staged, { stored: 0, replayed: 1 });
});

Deno.test("custodyReplay - stored fulfillment state with NO events is history, not a bug", () => {
  // Pre-cutover. Distinct from the case above — that one has a log which fails
  // to reproduce the booking; this one has no log at all because there was none
  // when it was fulfilled.
  const { verdict, deltas } = classifyReplay(
    { type: "rental", breakdown: breakdown({ ended: 4 }), uid_product: PRODUCT },
    [],
    ON_ORDER,
  );
  assertEquals(verdict, "no_events");
  assertEquals(deltas.ended, { stored: 4, replayed: 0 });
});

Deno.test("custodyReplay - a sale's loss in transit emits nothing and is not a divergence", () => {
  // Ownership dropped at the sale, so placing the units at an out-of-service
  // record would drive `quantity_in_service` negative and wedge a legitimate
  // edit shut. The booking records it; there is no inventory event.
  //
  // The signature is PAIRED, and the obvious predicate ("every disagreeing key
  // is lost/damaged") is dead code: the booking moved the unit OUT of `out`, so
  // the log is also long on `out` by exactly the same amount. 5 sold, 2 returned,
  // 1 damaged in transit — the log knows the first two legs and neither of the
  // third, so it reads out=3/damaged=0 against a stored out=2/damaged=1.
  const events = [ev("committed", "staged", 5), ev("staged", "held", 5), ev("held", "ended", 2)];
  const { verdict, deltas } = classifyReplay(
    { type: "sale", breakdown: breakdown({ held: 2, ended: 2, damaged: 1 }), uid_product: PRODUCT },
    events,
    ON_ORDER,
  );
  assertEquals(verdict, "sale_untracked_loss");
  assertEquals(deltas.held, { stored: 2, replayed: 3 });
  assertEquals(deltas.damaged, { stored: 1, replayed: 0 });
});

Deno.test("custodyReplay - a sale whose out is wrong by MORE than its loss still diverges", () => {
  // The exemption requires the two sides to balance. Here the log is long on
  // `out` by 2 while only 1 unit is unaccounted as damaged, so a real error is
  // hiding behind a legitimate silent transition — and must not ride it.
  const events = [ev("committed", "staged", 5), ev("staged", "held", 5), ev("held", "ended", 2)];
  const { verdict } = classifyReplay(
    { type: "sale", breakdown: breakdown({ held: 1, ended: 2, damaged: 1 }), uid_product: PRODUCT },
    events,
    ON_ORDER,
  );
  assertEquals(verdict, "diverged");
});

Deno.test("custodyReplay - a sale diverging on a NON-loss key is still a divergence", () => {
  // The sale exemption is scoped to `lost`/`damaged`. A wrong `out` is a real
  // bug on a sale exactly as it is on a rental, and must not ride the exemption.
  const events = [ev("committed", "staged", 5), ev("staged", "held", 5)];
  const { verdict } = classifyReplay(
    { type: "sale", breakdown: breakdown({ held: 3, damaged: 1 }), uid_product: PRODUCT },
    events,
    ON_ORDER,
  );
  assertEquals(verdict, "diverged");
});

Deno.test("custodyReplay - a NEGATIVE fold is partial history, not a writer bug", () => {
  // A booking prepped before the writers landed and checked out after: the log
  // holds the `check_out` but not the `prep`, so `prepped` folds to -2. That is
  // structurally impossible for a complete log — every unit leaving a key must
  // first have entered it — which localizes the gap to the log's FRONT rather
  // than leaving it ambiguous. Expected during the cutover; a bug report after
  // the migration.
  const events = [ev("staged", "held", 2)];
  const { verdict, deltas } = classifyReplay(
    { type: "rental", breakdown: breakdown({ held: 2 }), uid_product: PRODUCT },
    events,
    ON_ORDER,
  );
  assertEquals(verdict, "partial_history");
  assertEquals(deltas.staged, { stored: 0, replayed: -2 });
});

Deno.test("custodyReplay - a substitution's replacement is its OWN bucket, not no_events", () => {
  // api-cloudrun#887. A fulfillment substitution releases X's booking and
  // commits Y's, and Y seeds its breakdown from X so custody the picker
  // established survives the swap (#882). Y therefore carries real `prepped`/
  // `out` units against an empty log — structurally identical to a pre-cutover
  // booking, and the two must not share a count: one shrinks to zero and the
  // other grows with picker activity, so a single number cannot be read at all.
  const { verdict, deltas } = classifyReplay(
    { type: "rental", breakdown: breakdown({ held: 3 }), uid_product: REPLACEMENT },
    [],
    ON_ORDER,
  );
  assertEquals(verdict, "substitution_seeded");
  assertEquals(deltas.held, { stored: 3, replayed: 0 });
});

Deno.test("custodyReplay - the discriminator is the PRODUCT, not the empty log", () => {
  // Both arms have no events and the same stored breakdown. The ONLY difference
  // is whether the order names the product — which is what makes this a real
  // split rather than a relabelling. Asserted as a pair, because an arm that
  // agrees with itself would pass if the branch were dropped entirely.
  const stored = breakdown({ staged: 2, held: 5 });
  assertEquals(
    classifyReplay({ type: "rental", breakdown: stored, uid_product: PRODUCT }, [], ON_ORDER).verdict,
    "no_events",
  );
  assertEquals(
    classifyReplay({ type: "rental", breakdown: stored, uid_product: REPLACEMENT }, [], ON_ORDER)
      .verdict,
    "substitution_seeded",
  );
});

Deno.test("custodyReplay - a replacement whose log DOES fail to reproduce it still diverges", () => {
  // The new bucket is reached only through the empty-log arm. A replacement
  // booking that later acquires events and then disagrees with them is a bug
  // report exactly as any other booking would be — the substitution licence
  // covers the seeding, not everything that happens afterwards.
  const events = [ev("committed", "staged", 3), ev("staged", "held", 2)];
  const { verdict } = classifyReplay(
    { type: "rental", breakdown: breakdown({ held: 3 }), uid_product: REPLACEMENT },
    events,
    ON_ORDER,
  );
  assertEquals(verdict, "diverged");
});

Deno.test("custodyReplay - a booking that reproduces exactly is ok whatever its product", () => {
  // The product test sits BELOW the delta check, so a replacement whose seeded
  // breakdown happens to be all-zero on the fulfillment keys is `ok` and never
  // enters either silent bucket. Guards against moving the branch up, which
  // would inflate `substitution_seeded` with every un-fulfilled replacement.
  const { verdict } = classifyReplay(
    { type: "rental", breakdown: breakdown({ committed: 4 }), uid_product: REPLACEMENT },
    [],
    ON_ORDER,
  );
  assertEquals(verdict, "ok");
});

Deno.test("custodyReplay - an EMPTY product set is not a safe stand-in for an absent order", () => {
  // ⚠️ The reason `orderProducts` is required and non-nullable. An empty prefix
  // matches nothing, so passing `new Set()` for "I could not read the order"
  // files EVERY pre-cutover booking as a substitution — silently re-creating the
  // conflation this split removed, in the direction that hides the historical
  // count rather than inflating it.
  //
  // This asserts the hazard rather than a guard: the function cannot detect the
  // caller's mistake, so `scripts/audit-custody-replay.ts` counts unresolvable
  // bookings separately and exits non-zero instead of calling in.
  const { verdict } = classifyReplay(
    { type: "rental", breakdown: breakdown({ ended: 4 }), uid_product: PRODUCT },
    [],
    new Set(),
  );
  assertEquals(verdict, "substitution_seeded");
});

// ── A missing front that a later undo cancels (order #1021, found in custody-actions P0) ──

Deno.test("custodyReplay - an event and its own undo with no front is partial_history, not diverged", () => {
  // Units went out before the journal existed (no check_out), then a check-in and
  // its undo were written. The final net is 0 everywhere, so the final-net test
  // alone filed this `diverged`; the prefix after the check-in holds out = -1.
  const events = [
    ev("held", "ended", 1, "2026-09-29T10:00:00.000-05:00"),
    ev("ended", "held", 1, "2026-09-29T10:05:00.000-05:00"),
  ];
  const r = classifyReplay({ type: "rental", breakdown: breakdown({ held: 1 }), uid_product: PRODUCT }, events, ON_ORDER);
  assertEquals(r.verdict, "partial_history");
});

Deno.test("custodyReplay - the prefix walk is by TIME, not by the order the caller read them", () => {
  // Same log as above handed over newest-first: out → returned is still the first
  // instant, so the verdict must not depend on read order.
  const events = [
    ev("ended", "held", 1, "2026-09-29T10:05:00.000-05:00"),
    ev("held", "ended", 1, "2026-09-29T10:00:00.000-05:00"),
  ];
  const r = classifyReplay({ type: "rental", breakdown: breakdown({ held: 1 }), uid_product: PRODUCT }, events, ON_ORDER);
  assertEquals(r.verdict, "partial_history");
});

Deno.test("custodyReplay - one instant folds as one step: check_out before prep in read order is not a gap", () => {
  // An un-prepped check-out writes prep + check_out in one session, one instant.
  // Read check_out first and a per-event walk would see prepped = -2; the whole
  // instant folds first, so a complete log with a real divergence stays diverged.
  const t = "2026-09-29T11:00:00.000-05:00";
  const events = [ev("staged", "held", 2, t), ev("committed", "staged", 2, t)];
  const r = classifyReplay({ type: "rental", breakdown: breakdown({ held: 3 }), uid_product: PRODUCT }, events, ON_ORDER);
  assertEquals(r.verdict, "diverged");
});

// ── journalOrder and the projections (stock campaign P1) ─────────────

/** A journal movement of kind `code` (default `check_in`), its type and stored ladder read off the code (ruling 222). */
const mv = (
  { code = "check_in", ...over }: Partial<JournalMovement> & Pick<JournalMovement, "date" | "number"> & { code?: MovementKindCode },
): JournalMovement => {
  const uid_booking = over.uid_booking === undefined ? "o:p:d" : over.uid_booking;
  return {
    uid: movementId("s", code, `m${over.number}`),
    type: MOVEMENT_KINDS[code].type,
    custody: null,
    quantity: 1,
    units: [],
    ...over,
    uid_booking,
    ladder: over.ladder !== undefined ? over.ladder : uid_booking === null ? null : movementKindLadder(code),
  };
};

Deno.test("journalOrder: the instant first, parsed — not the text — then the number", () => {
  // 01:30 CDT is 06:30Z; 01:10 CST (after the fall-back) is 07:10Z. As text the CST one sorts first.
  const cdt = mv({ date: "2026-11-01T01:30:00.000-05:00", number: 9 });
  const cst = mv({ date: "2026-11-01T01:10:00.000-06:00", number: 1 });
  assertEquals([cst, cdt].sort(journalOrder).map((m) => m.number), [9, 1]);
  // One instant: the number decides, which is what takes a rebook_out before its rebook_in.
  const t = "2026-10-08T10:00:00.000-05:00";
  assertEquals([mv({ date: t, number: 5 }), mv({ date: t, number: 4 })].sort(journalOrder).map((m) => m.number), [4, 5]);
});

Deno.test("foldJournal: per booking, per grain, orphaned, and units — one ordered pass", () => {
  const t = (minute: number) => `2026-10-08T10:${String(minute).padStart(2, "0")}:00.000-05:00`;
  const A = "ord:prod:leg";
  const A2 = "ord:prod:leg:sig1";
  const GONE = "ord:prod:leg:sig2";
  const journal = [
    mv({ date: t(3), number: 3, uid_booking: A, custody: { from: "held", to: "ended" }, units: [{ number: 7 }] }),
    mv({ date: t(1), number: 1, uid_booking: A, custody: { from: "committed", to: "staged" }, units: [{ number: 7 }] }),
    mv({ date: t(2), number: 2, uid_booking: A, custody: { from: "staged", to: "held" }, units: [{ number: 7 }] }),
    // A carry moved one returned unit off a deleted id onto A2.
    mv({ date: t(4), number: 4, uid_booking: GONE, custody: { from: null, to: "ended" } }),
    mv({ date: t(5), number: 5, uid_booking: GONE, custody: { from: "ended", to: null } }),
    mv({ date: t(5), number: 6, uid_booking: A2, custody: { from: null, to: "ended" } }),
  ];
  const [byBooking, byGrain, orphans, units] = foldJournal(journal, [
    custodyByBooking("outbound"),
    custodyByGrain("outbound"),
    orphanedCustody("outbound", new Set([A, A2])),
    unitsByBooking("outbound"),
  ] as const);
  assertEquals(byBooking.get(A)!.ended, 1);
  assertEquals(byBooking.get(A)!.staged, 0);
  assertEquals(byGrain.get("ord:prod:leg")!.ended, 2, "the grain pools every signature");
  assertEquals(orphans.get(GONE)!.ended, 0, "a carried-away id nets to zero");
  assertEquals(orphans.has(A), false);
  // The whole journal, from empty sets: 7 is prepped, then out, then returned.
  assertEquals([...(units.get(A)!.ended ?? [])], [7]);
  assertEquals([...(units.get(A)!.held ?? [])], []);
  assertEquals([...(units.get(A)!.staged ?? [])], []);
});

// ── Two ladders (7a, C10) ────────────────────────────────────────────

Deno.test("the fold reads the STORED ladder: a stage on either ladder folds only on its own", () => {
  // `prep` and `put_away_undo` are both a `stage` (ruling 222); the type cannot
  // say which ladder, the stored `ladder` does. (`movementKindLadder` is pinned
  // against W1's per-type ladder in `tests/movement-kinds.test.ts`.)
  const B = "src:prod:leg";
  const at = "2026-11-12T10:00:00.000-06:00";
  const journal = [
    mv({ date: at, number: 1, code: "prep", uid_booking: B, custody: { from: "committed", to: "staged" } }),
    mv({ date: at, number: 2, code: "put_away_undo", uid_booking: B, custody: { from: "held", to: "staged" } }),
  ];
  assertEquals(journal[0].type, journal[1].type);
  const [outbound, inbound] = foldJournal(journal, [custodyByBooking("outbound"), custodyByBooking("inbound")] as const);
  assertEquals([outbound.get(B)!.staged, outbound.get(B)!.held], [1, 0]);
  assertEquals([inbound.get(B)!.staged, inbound.get(B)!.held], [1, -1]);
});

Deno.test("ladderHistoryKeys: both ladders' identity covers the one set of history keys", () => {
  // One stored vocabulary on both ladders (ruling 220, W2 C10).
  assertEquals(ladderHistoryKeys("outbound"), CUSTODY_HISTORY_KEYS);
  assertEquals(ladderHistoryKeys("inbound"), CUSTODY_HISTORY_KEYS);
});

Deno.test("foldJournal: a shared spelling folds on its STORED ladder, never the other's", () => {
  const t = (minute: number) => `2026-11-12T10:${String(minute).padStart(2, "0")}:00.000-06:00`;
  // One id on both ladders: the two collections share an id grammar, and since
  // W2 a type runs on both (`stage`), so only the stored `ladder` tells them apart.
  const B = "src:prod:leg";
  const journal = [
    mv({ date: t(1), number: 1, code: "check_out", uid_booking: B, custody: { from: "staged", to: "held" } }),
    mv({ date: t(2), number: 2, code: "mark_lost", uid_booking: B, custody: { from: "held", to: "lost" } }),
    mv({ date: t(1), number: 3, code: "subrent_in", uid_booking: B, custody: { from: "committed", to: "staged" }, quantity: 2 }),
    mv({ date: t(2), number: 4, code: "put_away", uid_booking: B, custody: { from: "staged", to: "held" }, quantity: 2 }),
    // Inbound `lost` was the settled stage, now `lost_unrecovered` (ruling 212).
    mv({ date: t(3), number: 5, code: "return_to_supplier", uid_booking: B, custody: { from: "held", to: "lost_unrecovered" } }),
  ];
  const [outbound, inbound, outboundOrphans, inboundOrphans, outboundGrain, inboundGrain] = foldJournal(journal, [
    custodyByBooking("outbound"),
    custodyByBooking("inbound"),
    orphanedCustody("outbound", new Set([B])),
    orphanedCustody("inbound", new Set()),
    custodyByGrain("outbound"),
    custodyByGrain("inbound"),
  ] as const);
  const net = (over: Partial<Record<typeof CUSTODY_HISTORY_KEYS[number], number>>) => ({
    ...Object.fromEntries(CUSTODY_HISTORY_KEYS.map((k) => [k, 0])),
    ...over,
  });
  assertEquals(outbound.get(B), net({ lost: 1, staged: -1 }));
  assertEquals(inbound.get(B), net({ held: 1, lost_unrecovered: 1 }));
  assertEquals(outboundOrphans.size, 0, "an inbound movement is never an outbound orphan");
  assertEquals(inboundOrphans.get(B)!.held, 1, "orphaned against its OWN collection's ids");
  assertEquals(outboundGrain.get(B)!.lost, 1);
  assertEquals(inboundGrain.get(B)!.lost, 0, "an inbound and an outbound grain are never pooled");
  assertEquals(inboundGrain.get(B)!.lost_unrecovered, 1);
  assertEquals(replayCustody(journal.filter((m) => m.ladder === "inbound"), "inbound").lost_unrecovered, 1);
});

function inbound(over: Partial<BookingBreakdown> = {}): BookingBreakdown {
  return { ...emptyBookingBreakdown(), ...over };
}
const iev = ev;

Deno.test("classifyInboundReplay: receive, put away, send back reproduces a subrent's breakdown", () => {
  const events = [iev("committed", "staged", 4), iev("staged", "held", 4), iev("held", "ended", 3)];
  const r = classifyInboundReplay({ breakdown: inbound({ committed: 6, held: 1, ended: 3 }) }, events);
  assertEquals(r.verdict, "ok", "committed is a plan key, outside the identity");
  assertEquals(r.deltas, {});
});

Deno.test("classifyInboundReplay: a reversal or a typed undo nets out with no special case", () => {
  const events = [iev("committed", "staged", 2), iev("staged", "committed", 2)];
  assertEquals(classifyInboundReplay({ breakdown: inbound({ committed: 2 }) }, events).verdict, "ok");
});

Deno.test("classifyInboundReplay: a missing event diverges; custody with no events is no_events", () => {
  const short = classifyInboundReplay(
    { breakdown: inbound({ held: 3 }) },
    [iev("committed", "staged", 3), iev("staged", "held", 2)],
  );
  assertEquals(short.verdict, "diverged");
  assertEquals(short.deltas, { staged: { stored: 0, replayed: 1 }, held: { stored: 3, replayed: 2 } });
  assertEquals(classifyInboundReplay({ breakdown: inbound({ held: 3 }) }, []).verdict, "no_events");
  assertEquals(classifyInboundReplay({ breakdown: inbound({ committed: 3 }) }, []).verdict, "ok");
});

Deno.test("classifyInboundReplay: a log missing its front is partial_history", () => {
  const r = classifyInboundReplay({ breakdown: inbound({ ended: 2 }) }, [iev("held", "ended", 2)]);
  assertEquals(r.verdict, "partial_history");
});

// ── recordOrder / replayOrder (api-cloudrun#1255) ────────────────────

const ts = (iso: string) => {
  const ms = Date.parse(iso);
  return { toMillis: () => ms, toDate: () => new Date(ms), seconds: Math.floor(ms / 1000), nanoseconds: (ms % 1000) * 1e6 };
};
const rm = (number: number, date: string, created: string) => ({ number, date, created_at: ts(created) });

Deno.test("REBUILD_AT_MS is the rebuild's last write run, before the first live movement", () => {
  assertEquals(new Date(REBUILD_AT_MS).toISOString(), "2026-10-03T15:20:59.228Z");
  assert(REBUILD_AT_MS < Date.parse("2026-10-03T16:11:30.695Z"));
});

Deno.test("replayOrder: a backdated post-rebuild purchase applies when it was recorded", () => {
  // Recorded 10-07 but dated 09-01: the live writer applied it after the 10-05 sale.
  const sale = rm(30000, "2026-10-05T10:00:00.000-05:00", "2026-10-05T15:00:00.000Z");
  const purchase = rm(30100, "2026-09-01T10:00:00.000-05:00", "2026-10-07T15:00:00.000Z");
  assertEquals([purchase, sale].sort(replayOrder).map((m) => m.number), [30000, 30100]);
  // journalOrder would put the purchase first — the wrong answer for basis.
  assertEquals([purchase, sale].sort(journalOrder).map((m) => m.number), [30100, 30000]);
});

Deno.test("replayOrder: a carried pre-rebuild movement keeps business order", () => {
  // Carried with its 2025 created_at, but the rebuild folded it at its 2026 date, after the find.
  const carried = rm(7, "2026-03-01T10:00:00.000-06:00", "2025-01-01T00:00:00.000Z");
  const find = rm(22000, "2026-02-01T10:00:00.000-06:00", "2026-10-03T04:03:58.152Z");
  assertEquals([carried, find].sort(replayOrder).map((m) => m.number), [22000, 7]);
  assertEquals([carried, find].sort(recordOrder).map((m) => m.number), [7, 22000]);
});

Deno.test("replayOrder: every rebuilt movement precedes every live one, whatever the dates", () => {
  const rebuilt = rm(25465, "2026-12-01T10:00:00.000-06:00", "2026-10-03T15:20:59.228Z");
  const live = rm(25466, "2026-10-03T11:11:30.695-05:00", "2026-10-03T16:11:30.695Z");
  assertEquals([live, rebuilt].sort(replayOrder).map((m) => m.number), [25465, 25466]);
});

Deno.test("recordOrder: created_at, then number; a write sentinel is refused", () => {
  const at = "2026-10-08T15:36:21.822Z";
  assertEquals([rm(2, "x", at), rm(1, "x", at)].sort(recordOrder).map((m) => m.number), [1, 2]);
  const sentinel = { number: 3, date: "x", created_at: { isEqual: () => false } };
  assertThrows(() => recordOrder(sentinel, rm(1, "x", at)), Error, "not a stored Timestamp");
});

// ── unitOutSpells ────────────────────────────────────────────────────

const SHELF_L = "Lshelf00000000000000";
const BK_A = "bookingA";
const BK_B = "bookingB";

let um = 0;
/** A movement naming units, `um` minutes after 09:00 on 2026-10-01 (Chicago). */
function unitMove(
  code: MovementKindCode,
  units: number[],
  over: Partial<UnitJournalMovement> = {},
): UnitJournalMovement {
  um += 1;
  const ladder = over.uid_booking === undefined || over.uid_booking === null ? null : movementKindLadder(code);
  return {
    uid: movementId("s", code, `m${um}`),
    type: MOVEMENT_KINDS[code].type,
    ladder,
    number: um,
    date: new Date(Date.parse("2026-10-01T09:00:00.000-05:00") + um * 60_000).toISOString(),
    uid_booking: null,
    custody: null,
    service: null,
    quantity: units.length,
    lines: [],
    units: units.map((n) => ({ uid_unit: `unit-${n}`, number: n, serial_number: null })),
    sources: [],
    ...over,
  };
}
const line = (units: number[], from: string | null, to: string | null) => ({
  quantity: units.length,
  units,
  location: {
    from: from === null ? null : from.startsWith("booking")
      ? { collection: "bookings" as const, uid: from }
      : { collection: "locations" as const, uid: from },
    to: to === null ? null : to.startsWith("booking")
      ? { collection: "bookings" as const, uid: to }
      : { collection: "locations" as const, uid: to },
  },
});

Deno.test("unitOutSpells: a check-out opens a spell, a rebook pair moves it, a check-in closes it", () => {
  const enroll = unitMove("enroll", [3001, 3002], { lines: [line([3001, 3002], SHELF_L, SHELF_L)] });
  const out = unitMove("check_out", [3001], {
    uid_booking: BK_A,
    custody: { from: "committed", to: "held" },
    lines: [line([3001], SHELF_L, BK_A)],
  });
  const rebookOut = unitMove("rebook_out", [3001], {
    uid_booking: BK_A,
    custody: { from: "held", to: null },
    sources: [{ collection: "bookings", uid: BK_B }],
  });
  const rebookIn = unitMove("rebook_in", [3001], {
    uid_booking: BK_B,
    custody: { from: null, to: "held" },
    sources: [{ collection: "bookings", uid: BK_A }],
  });
  const back = unitMove("check_in", [3001], {
    uid_booking: BK_B,
    custody: { from: "held", to: "ended" },
    lines: [line([3001], BK_B, SHELF_L)],
  });
  // Folded out of order on purpose: foldJournal sorts by journalOrder.
  const [state] = foldJournal([back, rebookIn, out, enroll, rebookOut], [unitOutSpells()] as const);
  assertEquals(state.findings, []);
  assertEquals(state.spells.get(3001), [
    { uid_booking: BK_A, start: out.date, end: rebookIn.date },
    { uid_booking: BK_B, start: rebookIn.date, end: back.date },
  ]);
  assertEquals(state.spells.get(3002), undefined, "a unit that never left has no spell");
});

Deno.test("unitOutSpells: a missed trip entered after B's check-out lands on its own days (journalOrder)", () => {
  const day = (d: number) => `2026-10-0${d}T00:00:00.000-05:00`;
  const enroll = unitMove("enroll", [3001], { lines: [line([3001], SHELF_L, SHELF_L)], date: day(1) });
  // B's check-out is RECORDED first (lower number), dated day 5.
  const bOut = unitMove("check_out", [3001], {
    uid_booking: BK_B,
    custody: { from: "committed", to: "held" },
    lines: [line([3001], SHELF_L, BK_B)],
    date: day(5),
  });
  // A's trip is recorded later, dated days 2 and 4.
  const aOut = unitMove("check_out", [3001], {
    uid_booking: BK_A,
    custody: { from: "committed", to: "held" },
    lines: [line([3001], SHELF_L, BK_A)],
    date: day(2),
  });
  const aBack = unitMove("check_in", [3001], {
    uid_booking: BK_A,
    custody: { from: "held", to: "ended" },
    lines: [line([3001], BK_A, SHELF_L)],
    date: day(4),
  });
  assert(bOut.number < aOut.number, "B's check-out was recorded before A's trip");
  const [state] = foldJournal([enroll, bOut, aOut, aBack], [unitOutSpells()] as const);
  assertEquals(state.findings, []);
  assertEquals(state.spells.get(3001), [
    { uid_booking: BK_A, start: day(2), end: day(4) },
    { uid_booking: BK_B, start: day(5), end: null },
  ]);
});

Deno.test("unitOutSpells: an enroll onto a booking is unattributed_out — no spell — until a rebook writes the booking down", () => {
  const enroll = unitMove("enroll", [3010], { lines: [line([3010], BK_A, BK_A)] });
  const [seeded] = foldJournal([enroll], [unitOutSpells()] as const);
  assertEquals(seeded.roster["3010"], { state: "unattributed_out" });
  assertEquals(seeded.spells.get(3010), undefined);

  const rebookIn = unitMove("rebook_in", [3010], {
    uid_booking: BK_B,
    custody: { from: null, to: "held" },
    sources: [{ collection: "bookings", uid: BK_A }],
  });
  const [after] = foldJournal([enroll, rebookIn], [unitOutSpells()] as const);
  assertEquals(after.spells.get(3010), [{ uid_booking: BK_B, start: rebookIn.date, end: null }]);
});

Deno.test("unitOutSpells: a movement the roster fold refuses is a FINDING, skipped, not a throw", () => {
  // 3020 was never enrolled, so checking it out is refused.
  const out = unitMove("check_out", [3020], {
    uid_booking: BK_A,
    custody: { from: "committed", to: "held" },
    lines: [line([3020], SHELF_L, BK_A)],
  });
  const [state] = foldJournal([out], [unitOutSpells()] as const);
  assertEquals(state.findings.map((f) => [f.uid_movement, f.unit]), [[out.uid, 3020]]);
  assertEquals(state.spells.size, 0);
  assertEquals(state.roster, {});
});

Deno.test("unitOutSpells: shares one fold with the existing projections", () => {
  const enroll = unitMove("enroll", [3030], { lines: [line([3030], SHELF_L, SHELF_L)] });
  const out = unitMove("check_out", [3030], {
    uid_booking: BK_A,
    custody: { from: "committed", to: "held" },
    lines: [line([3030], SHELF_L, BK_A)],
  });
  const [spells, byBooking] = foldJournal([enroll, out], [unitOutSpells(), unitsByBooking("outbound")] as const);
  assertEquals(spells.spells.get(3030)?.length, 1);
  assertEquals([...(byBooking.get(BK_A)?.held ?? [])], [3030]);
});
