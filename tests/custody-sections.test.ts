/**
 * `utils/custody-sections.ts` (custody unification M1b, ruling 216; the section
 * vocabulary is ruling 252): the custody page's section model on either ladder.
 *
 * Every expectation here is HAND-WRITTEN (ruling 237), never computed by the
 * module. The outbound half replaced `tests/fulfillment-stage.test.ts` when
 * W2 C10 deleted that model; its cases are carried over as literals.
 */
import { assertEquals, assertThrows } from "@std/assert";
import {
  CARD_ACTION_LADDER,
  CardActionSchema,
  CUSTODY_SECTIONS,
  CUSTODY_SERVICE_SECTIONS,
  CUSTODY_STAGES,
  CUSTODY_TRANSITIONS,
  CUSTODY_WORK_SECTIONS,
  type CustodySection,
  type CustodyStage,
  INITIATOR_STATUSES,
  type InitiatorStatus,
  OUTBOUND_STAGE_LABELS,
} from "../src/schemas/mod.ts";
import { CUSTODY_LADDERS } from "../src/schemas/custody-ladders.ts";
import { fullBookingBreakdown, hasCustodyHistory } from "../src/utils/bookings.ts";
import {
  forwardWorkOpen,
  isWorkSection,
  pageSections,
  sectionForBookings,
  sectionLabel,
  stagesOnSide,
  unitsOnSide,
  workSections,
} from "../src/utils/custody-sections.ts";

const LADDERS = ["outbound", "inbound"] as const;

// ── The vocabulary (ruling 252) ──────────────────────────────────────────────

Deno.test("custody sections - the vocabulary, hand-written", () => {
  assertEquals([...CUSTODY_SECTIONS], [
    "quoted", "prep", "checkout", "return", "receive", "put_away", "send_back", "service", "settle", "complete",
  ]);
  assertEquals([...CUSTODY_WORK_SECTIONS], ["prep", "checkout", "return", "receive", "put_away", "send_back"]);
  assertEquals([...CUSTODY_SERVICE_SECTIONS], ["service", "settle"]);
});

Deno.test("custody sections - every member is used, by exactly the ladders that should use it", () => {
  // The compiler closes one direction (a ladder, a label or an arm naming an
  // unknown section does not type-check). This closes the other: a member no
  // ladder lists is dead vocabulary, and a WORK section two ladders share would
  // make a card's action ambiguous about its ladder.
  const users = new Map<string, string[]>();
  for (const ladder of LADDERS) {
    for (const s of pageSections(ladder)) users.set(s, [...(users.get(s) ?? []), ladder]);
    for (const s of CUSTODY_LADDERS[ladder].sections) {
      if (!pageSections(ladder).includes(s)) users.set(s, [...(users.get(s) ?? []), ladder]);
    }
  }
  assertEquals(Object.fromEntries([...users].sort(([a], [b]) => a.localeCompare(b))), {
    checkout: ["outbound"],
    complete: ["outbound", "inbound"],
    prep: ["outbound"],
    put_away: ["inbound"],
    quoted: ["outbound", "inbound"],
    receive: ["inbound"],
    return: ["outbound"],
    send_back: ["inbound"],
    service: ["outbound"],
    settle: ["inbound"],
  });
  for (const s of CUSTODY_SECTIONS) assertEquals(users.has(s), true, `${s} is used by no ladder`);
});

Deno.test("custody sections - the work sections are exactly the sections owning a forward chain step", () => {
  const owning = LADDERS.flatMap((l) => workSections(l).map((w) => w.section));
  assertEquals([...owning].sort(), [...CUSTODY_WORK_SECTIONS].sort());
  // Every transition arm's section is one its ladder lists.
  for (const [id, t] of Object.entries(CUSTODY_TRANSITIONS)) {
    for (const ladder of LADDERS) {
      const slot = t[ladder];
      if ("not_applicable" in slot) continue;
      assertEquals(CUSTODY_LADDERS[ladder].sections.includes(slot.section), true, `${id} ${ladder} ${slot.section}`);
    }
  }
  assertEquals(isWorkSection("send_back"), true);
  assertEquals(isWorkSection("service"), false);
  assertEquals(isWorkSection("complete"), false);
});

Deno.test("custody sections - a card's action is a work section of its source's ladder", () => {
  assertEquals(CARD_ACTION_LADDER, { fulfillment: "outbound", purchase: "inbound" });
  const ok = [
    ["fulfillment", "prep"], ["fulfillment", "checkout"], ["fulfillment", "return"],
    ["purchase", "receive"], ["purchase", "put_away"], ["purchase", "send_back"],
  ] as const;
  for (const [source, value] of ok) assertEquals(CardActionSchema.safeParse({ source, value }).success, true, `${source} ${value}`);
  for (const [source, value] of [["fulfillment", "receive"], ["purchase", "prep"], ["purchase", "return_to_supplier"], ["fulfillment", "service"]]) {
    assertEquals(CardActionSchema.safeParse({ source, value }).success, false, `${source} ${value}`);
  }
});

// ── Work sections and labels ─────────────────────────────────────────────────

Deno.test("custody sections - outbound work sections are Prep, Check Out, Return (hand-written)", () => {
  assertEquals(
    workSections("outbound").map((w) => [w.section, w.from, w.to, w.label]),
    [
      ["prep", "committed", "staged", "Prep"],
      ["checkout", "staged", "held", "Check Out"],
      ["return", "held", "ended", "Return"],
    ],
  );
  assertEquals(pageSections("outbound"), ["quoted", "prep", "checkout", "return", "complete"]);
  assertEquals(sectionLabel("outbound", "quoted"), "Quoted");
  assertEquals(sectionLabel("outbound", "complete"), "Complete");
});

Deno.test("custody sections - the stage labels the page renders (hand-written)", () => {
  // ⚠️ `held` is "Out", NOT "Checked Out" (owner, 2026-09-09), so it is not the
  // past participle of the Check Out section; the other two sections' stages are.
  assertEquals(OUTBOUND_STAGE_LABELS.held, "Out");
  assertEquals(OUTBOUND_STAGE_LABELS.quoted, "Quoted");
  assertEquals(OUTBOUND_STAGE_LABELS.cleaning, "Cleaning");
  assertEquals(OUTBOUND_STAGE_LABELS.maintenance, "Maintenance");
  assertEquals(OUTBOUND_STAGE_LABELS.damaged_settled, "Damaged, settled");
  assertEquals(Object.keys(OUTBOUND_STAGE_LABELS).length, 13);
});

Deno.test("custody sections - inbound work sections are Receive, Put Away, Send Back (hand-written)", () => {
  assertEquals(
    workSections("inbound").map((w) => [w.section, w.from, w.to, w.label]),
    [
      ["receive", "committed", "staged", "Receive"],
      ["put_away", "staged", "held", "Put Away"],
      ["send_back", "held", "ended", "Send Back"],
    ],
  );
  assertEquals(pageSections("inbound"), ["quoted", "receive", "put_away", "send_back", "complete"]);
  assertEquals(sectionLabel("inbound", "quoted"), "Draft");
  assertEquals(sectionLabel("inbound", "complete"), "Complete");
});

Deno.test("custody sections - every ladder names every section it lists", () => {
  for (const ladder of LADDERS) {
    const { sections, section_labels } = CUSTODY_LADDERS[ladder];
    assertEquals(Object.keys(section_labels).sort(), [...sections].sort(), ladder);
  }
  assertThrows(() => sectionLabel("outbound", "receive"));
});

// ── Forward work is open (ruling 228; replaced canPrepCheckout) ──────────────

Deno.test("custody sections - forward work is open only at committed and active, on both ladders", () => {
  const open: Record<InitiatorStatus, boolean> = {
    draft: false,
    quoted: false,
    committed: true,
    active: true,
    complete: false,
    canceled: false,
  };
  for (const s of INITIATOR_STATUSES) assertEquals(forwardWorkOpen(s), open[s], s);
});

// ── Outbound sides (hand-written; replaced bucketsForBookingSide) ────────────

type Sides = Partial<Record<CustodySection, [CustodyStage[], CustodyStage[]]>>;
// Ruling 212: an outbound `lost` is OPEN, at origin `held`, so it is pending at
// Return until the unit is found or marked not recovered. Every other stage past
// the holder closes.
const CLOSED: CustodyStage[] = ["ended", "damaged", "cleaning", "maintenance", "lost_unrecovered", "damaged_settled"];
const PAST_HOLDER: CustodyStage[] = ["transit_to_owner", ...CLOSED];
/** Past the holder with the open loss in stage order: a target side before Return. */
const PAST_HOLDER_WITH_LOST: CustodyStage[] = [
  "transit_to_owner", "ended", "lost", "damaged", "cleaning", "maintenance", "lost_unrecovered", "damaged_settled",
];

function assertSides(ladder: "outbound" | "inbound", type: "rental" | "sale", expect: Sides): void {
  for (const section of pageSections(ladder)) {
    const want = expect[section];
    if (want === undefined) throw new Error(`no expectation for ${ladder} ${type} ${section}`);
    assertEquals(stagesOnSide(ladder, type, section, "source"), want[0], `${type} ${section} source`);
    assertEquals(stagesOnSide(ladder, type, section, "target"), want[1], `${type} ${section} target`);
  }
}

Deno.test("custody sections - a rental's outbound sides, section by section (hand-written)", () => {
  // A rental's `held` is in flight (it comes back), so it is pending until Return.
  assertSides("outbound", "rental", {
    quoted: [["quoted"], CLOSED],
    prep: [["quoted", "committed"], ["transit_to_holder", "staged", "held", ...PAST_HOLDER_WITH_LOST]],
    checkout: [["quoted", "committed", "transit_to_holder", "staged"], ["held", ...PAST_HOLDER_WITH_LOST]],
    return: [["quoted", "committed", "transit_to_holder", "staged", "held", "lost"], PAST_HOLDER],
    complete: [[], CLOSED],
  });
});

Deno.test("custody sections - a sale's outbound held is terminal: it is past Return, never pending (hand-written)", () => {
  // 🔴 Checkout IS delivery for a sale. Offering its `held` for return would
  // write sold goods back into stock (380 prod bookings, 23,440 units, when the
  // fulfillments campaign measured it).
  assertSides("outbound", "sale", {
    quoted: [["quoted"], ["held", ...PAST_HOLDER]],
    prep: [["quoted", "committed"], ["transit_to_holder", "staged", "held", ...PAST_HOLDER_WITH_LOST]],
    checkout: [["quoted", "committed", "transit_to_holder", "staged"], ["held", ...PAST_HOLDER_WITH_LOST]],
    // A sold unit reported lost is open too (ruling 212): it waits at Return for "not recovered".
    return: [["quoted", "committed", "transit_to_holder", "staged", "lost"], ["held", ...PAST_HOLDER]],
    complete: [[], ["held", ...PAST_HOLDER]],
  });
});

Deno.test("custody sections - outbound unitsOnSide sums a booking's units on one side", () => {
  const rental = { type: "rental" as const, breakdown: fullBookingBreakdown({ staged: 1, held: 2, ended: 4 }) };
  assertEquals(unitsOnSide("outbound", rental, "return", "source"), 3);
  assertEquals(unitsOnSide("outbound", rental, "return", "target"), 4);
  assertEquals(unitsOnSide("outbound", rental, "checkout", "target"), 6);
  const sale = { type: "sale" as const, breakdown: fullBookingBreakdown({ held: 3 }) };
  assertEquals(unitsOnSide("outbound", sale, "return", "source"), 0);
  assertEquals(unitsOnSide("outbound", sale, "return", "target"), 3);
});

Deno.test("custody sections - custody history is the WIDEST target side: the freeze is never narrower than a column", () => {
  // 🔴 `hasCustodyHistory` decides what an order edit may not rewrite or delete
  // (api-cloudrun#880, #1147). A row the page draws as already actioned at ANY
  // section must be one it protects, or an edit un-freezes picked rows.
  for (const type of ["rental", "sale"] as const) {
    for (const k of CUSTODY_STAGES) {
      const b = { type, breakdown: fullBookingBreakdown({ [k]: 1 }) };
      for (const section of pageSections("outbound")) {
        if (unitsOnSide("outbound", b, section, "target") > 0) {
          assertEquals(hasCustodyHistory(b), true, `${type} ${k} on ${section}'s target side has no history`);
        }
      }
    }
  }
  // …and strictly one-directional: prepped units are history and sit on no
  // Check Out or Return target.
  const prepped = { type: "rental" as const, breakdown: fullBookingBreakdown({ staged: 3 }) };
  assertEquals(hasCustodyHistory(prepped), true);
  assertEquals(unitsOnSide("outbound", prepped, "checkout", "target"), 0);
  assertEquals(unitsOnSide("outbound", prepped, "return", "target"), 0);
});

Deno.test("custody sections - outbound sectionForBookings (hand-written)", () => {
  const b = (type: "sale" | "rental", stages: Partial<Record<CustodyStage, number>>) => ({
    type,
    breakdown: fullBookingBreakdown(stages),
  });
  assertEquals(sectionForBookings("outbound", [b("rental", { committed: 1 })]), "prep");
  assertEquals(sectionForBookings("outbound", [b("rental", { staged: 1 }), b("rental", { committed: 1 })]), "prep");
  assertEquals(sectionForBookings("outbound", [b("rental", { staged: 1, held: 2 })]), "checkout");
  assertEquals(sectionForBookings("outbound", [b("rental", { held: 3 })]), "return");
  assertEquals(sectionForBookings("outbound", [b("rental", { ended: 1, lost_unrecovered: 1, damaged: 1 })]), "complete");
  // Ruling 212: an open loss holds the leg at Return.
  assertEquals(sectionForBookings("outbound", [b("rental", { ended: 1, lost: 1, damaged: 1 })]), "return");
  // A sale's `held` is terminal: it never holds the leg at Return.
  assertEquals(sectionForBookings("outbound", [b("sale", { held: 3 })]), "complete");
  assertEquals(sectionForBookings("outbound", [b("sale", { held: 3 }), b("rental", { held: 2 })]), "return");
  // Quoted surfaces only when nothing is actionable; an empty set is complete.
  assertEquals(sectionForBookings("outbound", [b("rental", { quoted: 2 })]), "quoted");
  assertEquals(sectionForBookings("outbound", [b("rental", { quoted: 2 }), b("rental", { committed: 1 })]), "prep");
  assertEquals(sectionForBookings("outbound", []), "complete");
});

// ── Inbound (hand-written) ───────────────────────────────────────────────────

Deno.test("custody sections - a Subrent's sides, stage by stage (hand-written)", () => {
  // One breakdown shape over every stage (ruling 308), so each side lists all
  // thirteen. A Subrent's open out-of-service stages are still owed back
  // (rulings 226, 293): `lost`, `cleaning` and `maintenance` (origin `held`) and
  // `damaged` (origin `staged`, where a unit received broken waits) sit on
  // send-back's pending side. Only the settled twins (`lost_unrecovered`,
  // `damaged_settled`, ruling 307) close beside `ended`.
  const expect: Sides = {
    quoted: [["quoted"], ["ended", "lost_unrecovered", "damaged_settled"]],
    receive: [
      ["quoted", "committed"],
      [
        "transit_to_holder", "staged", "held", "transit_to_owner", "ended", "lost", "damaged", "cleaning", "maintenance",
        "lost_unrecovered", "damaged_settled",
      ],
    ],
    put_away: [
      ["quoted", "committed", "transit_to_holder", "staged", "damaged"],
      ["held", "transit_to_owner", "ended", "lost", "cleaning", "maintenance", "lost_unrecovered", "damaged_settled"],
    ],
    send_back: [
      ["quoted", "committed", "transit_to_holder", "staged", "held", "lost", "damaged", "cleaning", "maintenance"],
      ["transit_to_owner", "ended", "lost_unrecovered", "damaged_settled"],
    ],
    complete: [[], ["ended", "lost_unrecovered", "damaged_settled"]],
  };
  for (const section of pageSections("inbound")) {
    const [source, target] = expect[section] ?? [[], []];
    assertEquals(stagesOnSide("inbound", "rental", section, "source"), source, `${section} source`);
    assertEquals(stagesOnSide("inbound", "rental", section, "target"), target, `${section} target`);
  }
});

Deno.test("custody sections - a Buy ends when stocked: held is past every section (hand-written)", () => {
  // Ruling 226: a Buy received damaged is an OPEN vendor claim at origin `staged`, so it is not yet put away.
  assertEquals(stagesOnSide("inbound", "sale", "put_away", "source"), ["quoted", "committed", "transit_to_holder", "staged", "damaged"]);
  // `lost` / `cleaning` / `maintenance` are open on a Buy (the ruling 237
  // table's `O-LH`) and never reached: a Buy unit lost or broken after receipt
  // is a shelf event (ruling 225). Open at origin `held`, they read pending.
  assertEquals(stagesOnSide("inbound", "sale", "send_back", "source"), [
    "quoted", "committed", "transit_to_holder", "staged", "lost", "damaged", "cleaning", "maintenance",
  ]);
  assertEquals(stagesOnSide("inbound", "sale", "complete", "target"), ["held", "transit_to_owner", "ended", "lost_unrecovered", "damaged_settled"]);
});

Deno.test("custody sections - inbound sectionForBookings (hand-written)", () => {
  const b = (type: "sale" | "rental", key: string) => ({ type, breakdown: { [key]: 1 } });
  assertEquals(sectionForBookings("inbound", [b("rental", "committed")]), "receive");
  assertEquals(sectionForBookings("inbound", [b("rental", "staged"), b("rental", "held")]), "put_away");
  assertEquals(sectionForBookings("inbound", [b("rental", "held")]), "send_back");
  // A Buy's stocked units are its end: nothing left to send back.
  assertEquals(sectionForBookings("inbound", [b("sale", "held")]), "complete");
  assertEquals(sectionForBookings("inbound", [b("rental", "quoted")]), "quoted");
  assertEquals(sectionForBookings("inbound", [b("rental", "ended")]), "complete");
});
