/**
 * `utils/custody-sections.ts` (custody unification W1 step M1b, ruling 216):
 * the custody page's section model on either ladder.
 *
 * - **outbound** equals the outbound model (`utils/fulfillment-stage.ts`)
 *   directly (W2 C10: the stored keys ARE the stages), on every line type,
 *   section and side, and over a sweep of booking sets for the section a set stands at;
 * - **inbound** is pinned by HAND-WRITTEN expectations (never computed by the
 *   module): a Subrent's and a Buy's sides, written out stage by stage.
 */
import { assertEquals, assertThrows } from "@std/assert";
import { CUSTODY_STAGES, type CustodyStage } from "../src/schemas/mod.ts";
import { COMPONENT_TYPES } from "../src/schemas/common.ts";
import { CUSTODY_LADDERS } from "../src/schemas/custody-ladders.ts";
import {
  bucketsForBookingSide,
  FULFILLMENT_STAGE_LABELS,
  FULFILLMENT_STAGES,
  getStageForBookings,
  qtyOnStageSide,
} from "../src/utils/fulfillment-stage.ts";
import { fullBookingBreakdown } from "../src/utils/bookings.ts";
import {
  pageSections,
  sectionForBookings,
  sectionLabel,
  stagesOnSide,
  unitsOnSide,
  workSections,
} from "../src/utils/custody-sections.ts";

const SIDES = ["source", "target"] as const;

/**
 * Placeholders no outbound booking reaches (ruling 308), which the outbound
 * fulfillment model has never named. The equivalence below leaves them out;
 * that model is replaced by the custody sections later in C10.
 */
const TRANSIT_PLACEHOLDERS: ReadonlySet<CustodyStage> = new Set(["transit_to_holder", "transit_to_owner"]);
const reached = (s: CustodyStage) => !TRANSIT_PLACEHOLDERS.has(s);

Deno.test("custody sections - outbound work sections are Prep, Check Out, Return, with today's labels", () => {
  assertEquals(
    workSections("outbound").map((w) => [w.section, w.from, w.to, w.label]),
    [
      ["prep", "committed", "staged", "Prep"],
      ["checkout", "staged", "held", "Check Out"],
      ["return", "held", "ended", "Return"],
    ],
  );
  assertEquals(pageSections("outbound"), [...FULFILLMENT_STAGES]);
  for (const s of FULFILLMENT_STAGES) assertEquals(sectionLabel("outbound", s), FULFILLMENT_STAGE_LABELS[s]);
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
  for (const ladder of ["outbound", "inbound"] as const) {
    const { sections, section_labels } = CUSTODY_LADDERS[ladder];
    assertEquals(Object.keys(section_labels).sort(), [...sections].sort(), ladder);
  }
  assertThrows(() => sectionLabel("outbound", "receive"));
});

Deno.test("custody sections - outbound sides equal bucketsForBookingSide, every type, section and side", () => {
  for (const type of COMPONENT_TYPES) {
    for (const section of FULFILLMENT_STAGES) {
      for (const side of SIDES) {
        const today = bucketsForBookingSide({ type }, section, side);
        const now = stagesOnSide("outbound", type, section, side).filter(reached);
        assertEquals(now, today, `${type} ${section} ${side}`);
      }
    }
  }
});

Deno.test("custody sections - outbound unitsOnSide equals qtyOnStageSide on a booking holding every key", () => {
  const breakdown = fullBookingBreakdown(Object.fromEntries(CUSTODY_STAGES.filter(reached).map((k, i) => [k, i + 1])));
  for (const type of COMPONENT_TYPES) {
    for (const section of FULFILLMENT_STAGES) {
      for (const side of SIDES) {
        assertEquals(unitsOnSide("outbound", { type, breakdown }, section, side), qtyOnStageSide({ type, breakdown }, section, side), `${type} ${section} ${side}`);
      }
    }
  }
});

Deno.test("custody sections - outbound sectionForBookings equals getStageForBookings over a sweep of booking sets", () => {
  // One key held per booking, for one or two bookings of any type: every ordering
  // the first-match scan can take.
  const singles = COMPONENT_TYPES.flatMap((type) =>
    CUSTODY_STAGES.map((k: CustodyStage) => ({ type, breakdown: fullBookingBreakdown({ [k]: 1 }) }))
  );
  const sets = [[], ...singles.map((b) => [b]), ...singles.flatMap((a) => singles.map((b) => [a, b]))];
  for (const set of sets) {
    assertEquals(sectionForBookings("outbound", set), getStageForBookings(set), JSON.stringify(set.map((b) => [b.type, b.breakdown])));
  }
});

Deno.test("custody sections - a Subrent's sides, stage by stage (hand-written)", () => {
  // One breakdown shape over every stage (ruling 308), so each side lists all
  // twelve. A Subrent's open out-of-service stages (`lost`, `cleaning`,
  // `maintenance`, origin `held`) are still owed back (rulings 226, 293), so
  // they sit on send-back's pending side; `damaged` and `lost_unrecovered`
  // close until ruling 226's split lands.
  const expect: Record<string, [string[], string[]]> = {
    quoted: [["quoted"], ["ended", "damaged", "lost_unrecovered"]],
    receive: [
      ["quoted", "committed"],
      ["transit_to_holder", "staged", "held", "transit_to_owner", "ended", "lost", "damaged", "cleaning", "maintenance", "lost_unrecovered"],
    ],
    put_away: [
      ["quoted", "committed", "transit_to_holder", "staged"],
      ["held", "transit_to_owner", "ended", "lost", "damaged", "cleaning", "maintenance", "lost_unrecovered"],
    ],
    send_back: [
      ["quoted", "committed", "transit_to_holder", "staged", "held", "lost", "cleaning", "maintenance"],
      ["transit_to_owner", "ended", "damaged", "lost_unrecovered"],
    ],
    complete: [[], ["ended", "damaged", "lost_unrecovered"]],
  };
  for (const [section, [source, target]] of Object.entries(expect)) {
    assertEquals(stagesOnSide("inbound", "rental", section, "source"), source, `${section} source`);
    assertEquals(stagesOnSide("inbound", "rental", section, "target"), target, `${section} target`);
  }
});

Deno.test("custody sections - a Buy ends when stocked: held is past every section (hand-written)", () => {
  assertEquals(stagesOnSide("inbound", "sale", "put_away", "source"), ["quoted", "committed", "transit_to_holder", "staged"]);
  // `lost` / `cleaning` / `maintenance` are open on a Buy (the ruling 237
  // table's `O--H`) and never reached: a Buy unit lost or broken after receipt
  // is a shelf event (ruling 225). Open at origin `held`, they read pending.
  assertEquals(stagesOnSide("inbound", "sale", "send_back", "source"), [
    "quoted", "committed", "transit_to_holder", "staged", "lost", "cleaning", "maintenance",
  ]);
  assertEquals(stagesOnSide("inbound", "sale", "complete", "target"), ["held", "transit_to_owner", "ended", "damaged", "lost_unrecovered"]);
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
