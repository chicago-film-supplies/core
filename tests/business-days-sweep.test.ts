/**
 * The business-day helpers against the code they replaced (core#147).
 *
 * The count feeds billing, so the rewrite must answer identically. The `old*`
 * functions are that code FROZEN as the oracle: they share nothing with
 * `src/utils/dates.ts`, so never refactor them to match it.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import { addDays, differenceInCalendarDays, isSameDay, isWeekend, parseISO } from "date-fns";
import { TZDate, tz } from "@date-fns/tz";
import { chargeWindowBusinessDays, countCfsBusinessDays, getEndDateByChargePeriod, isHoliday } from "../src/utils/dates.ts";

function oldIsHoliday(testDate: Date, holidays: string[]): boolean {
  for (const holiday of holidays) {
    if (isSameDay(parseISO(holiday, { in: tz("America/Chicago") }), testDate)) return true;
  }
  return false;
}

function oldCount(start: Date, end: Date, holidays: string[]): { calendarDays: number; days: number } {
  if (differenceInCalendarDays(end, start) <= -2) throw new Error("non-terminating");
  let calendarDays = 0;
  let days = 0;
  let lastTested = start;
  const lastDay = addDays(end, 1);
  while (isSameDay(lastDay, lastTested) === false) {
    calendarDays++;
    if (isWeekend(lastTested) === false && oldIsHoliday(lastTested, holidays) === false) days++;
    lastTested = addDays(lastTested, 1);
  }
  return { calendarDays, days };
}

function oldEnd(startDate: Date, chargePeriod: number, holidays: string[]): Date {
  let endDate = startDate;
  let chargeableDays = 0;
  while (chargeableDays < chargePeriod) {
    if (!isWeekend(endDate) && !oldIsHoliday(endDate, holidays)) chargeableDays++;
    if (chargeableDays < chargePeriod) endDate = addDays(endDate, 1);
  }
  return endDate;
}

/** Weekday, weekend, consecutive and DST-day holidays, plus the non-bare and junk forms a list could hold. */
const HOLIDAYS = [
  "2026-01-01", // Thursday
  "2026-03-08", // Sunday: clocks go forward
  "2026-03-09", // the Monday after
  "2026-07-03", // Friday
  "2026-07-04", // Saturday
  "2026-11-01", // Sunday: clocks go back
  "2026-11-02", // the Monday after
  "2026-11-26",
  "2026-11-27",
  "2026-12-25",
  "2027-01-01",
  "2026-05-25T00:00:00.000-05:00", // offset form
  "2026-09-08T03:00:00.000Z", // the evening of Monday the 7th in Chicago
  "2026-02-30", // no such day
  "not a date",
];

/** Either side of midnight, and inside the hour each clock change skips or repeats. */
const TIMES: [number, number][] = [[0, 0], [1, 30], [2, 30], [9, 0], [15, 0], [23, 59]];

/** Chicago is production; the others, and a plain Date, pin the zone handling of the raw Date API. */
const ZONES = ["America/Chicago", "UTC", "Asia/Tokyo"];

/** A seeded generator, so a failure reproduces. */
function rng(seed: number): (n: number) => number {
  let s = seed;
  return (n) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return Math.floor((s / 2 ** 32) * n);
  };
}

function compare(start: Date, end: Date): number {
  const label = `${start.toISOString()} → ${end.toISOString()}`;
  const got = countCfsBusinessDays(start, end, HOLIDAYS);
  const want = oldCount(start, end, HOLIDAYS);
  assertEquals({ calendarDays: got.calendarDays, days: got.days }, want, label);
  assertEquals(got.weeks, want.days / 5, label);
  assertEquals(got.calendarWeeks, want.calendarDays / 5, label);
  return want.days;
}

Deno.test("business days: every window around each clock change and year end matches the old walk", () => {
  let counted = 0;
  for (const [y, m, d] of [[2026, 2, 4], [2026, 9, 28], [2026, 11, 22]]) {
    for (let from = 0; from < 8; from++) {
      for (let len = -1; len <= 6; len++) {
        for (const [h, min] of TIMES) {
          const start = new TZDate(y, m, d + from, h, min, "America/Chicago");
          const end = new TZDate(y, m, d + from + len, 15, 0, "America/Chicago");
          counted += compare(start, end);
        }
      }
    }
  }
  assert(counted > 0);
});

Deno.test("business days: random windows in several zones match the old walk", () => {
  const pick = rng(147);
  for (let i = 0; i < 200; i++) {
    const zone = ZONES[pick(ZONES.length)];
    const day = pick(400);
    const [sh, sm] = TIMES[pick(TIMES.length)];
    const [eh, em] = TIMES[pick(TIMES.length)];
    const start = new TZDate(2026, 0, 1 + day, sh, sm, zone);
    const end = new TZDate(2026, 0, 1 + day + pick(40) - 1, eh, em, zone);
    compare(start, end);
    compare(new Date(+start), addDays(new Date(+start), pick(20)));
  }
});

Deno.test("getEndDateByChargePeriod matches the old walk", () => {
  const pick = rng(148);
  for (let i = 0; i < 200; i++) {
    const [h, m] = TIMES[pick(TIMES.length)];
    const start = new TZDate(2026, 0, 1 + pick(400), h, m, ZONES[pick(ZONES.length)]);
    const period = 1 + pick(25);
    assertEquals(
      getEndDateByChargePeriod(start, period, HOLIDAYS).toISOString(),
      oldEnd(start, period, HOLIDAYS).toISOString(),
      `${start.toISOString()} + ${period}`,
    );
  }
});

Deno.test("isHoliday matches the old test at every time of every day, in every zone", () => {
  let hits = 0;
  for (let d = 0; d < 400; d++) {
    for (const zone of ZONES) {
      const [h, m] = TIMES[d % TIMES.length];
      const date = new TZDate(2026, 0, 1 + d, h, m, zone);
      const want = oldIsHoliday(date, HOLIDAYS);
      assertEquals(isHoliday(date, HOLIDAYS), want, date.toISOString());
      if (want) hits++;
    }
  }
  assert(hits > 20, `only ${hits} holidays hit`);
});

// Counted by hand off a calendar, so they hold even if the oracle is wrong.
Deno.test("business days: hand-counted windows", () => {
  const count = (start: string, end: string) => chargeWindowBusinessDays([{ start, end }], HOLIDAYS)[0];
  // Fri Mar 6 → Tue Mar 10: Fri, Tue (weekend, then Monday the 9th closed) over the spring change.
  assertEquals(count("2026-03-06T09:00:00.000-06:00", "2026-03-10T15:00:00.000-05:00"), 2);
  // Fri Oct 30 → Wed Nov 4: Fri, Tue, Wed (Monday the 2nd closed) over the autumn change.
  assertEquals(count("2026-10-30T09:00:00.000-05:00", "2026-11-04T15:00:00.000-06:00"), 3);
  // A UTC instant that is still Thursday Jul 2 in Chicago: one day, then the 3rd is closed.
  assertEquals(count("2026-07-03T03:00:00.000Z", "2026-07-04T03:00:00.000Z"), 1);
  // An end one day before its start is zero; two days before throws.
  assertEquals(count("2026-06-10T09:00:00.000-05:00", "2026-06-09T15:00:00.000-05:00"), 0);
  assertThrows(() => count("2026-06-10T09:00:00.000-05:00", "2026-06-08T15:00:00.000-05:00"));
});
