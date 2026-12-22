import { assertEquals, assertThrows } from "@std/assert";
import {
  calendarDate,
  chicagoInstant,
  chicagoStartOfDay,
  toChicagoInstant,
  toChicagoStartOfDay,
} from "../src/schemas/_datetime.ts";

// Note: the _datetime.ts transforms are intentionally duplicated from
// @cfs/core/utils/dates to avoid a cross-package runtime dependency.
// The expectation strings below are the parity contract — they must
// match the corresponding expectations in utilities-next/tests/dates.test.ts
// exactly. If you change one suite, change the other.

// ── toChicagoInstant ────────────────────────────────────────────

Deno.test("toChicagoInstant: Z → Chicago offset (CST)", () => {
  assertEquals(
    toChicagoInstant("2025-12-22T15:15:00.000Z"),
    "2025-12-22T09:15:00.000-06:00",
  );
});

Deno.test("toChicagoInstant: Z → Chicago offset (CDT)", () => {
  assertEquals(
    toChicagoInstant("2025-07-04T14:15:00.000Z"),
    "2025-07-04T09:15:00.000-05:00",
  );
});

Deno.test("toChicagoInstant is no-op on canonical form", () => {
  assertEquals(
    toChicagoInstant("2025-12-22T09:15:00.000-06:00"),
    "2025-12-22T09:15:00.000-06:00",
  );
});

Deno.test("toChicagoInstant is idempotent", () => {
  const once = toChicagoInstant("2025-12-22T15:15:00.000Z");
  assertEquals(toChicagoInstant(once), once);
});

// ── toChicagoStartOfDay ─────────────────────────────────────────

Deno.test("toChicagoStartOfDay snaps to Chicago midnight", () => {
  assertEquals(
    toChicagoStartOfDay("2025-12-22T15:15:00.000Z"),
    "2025-12-22T00:00:00.000-06:00",
  );
});

Deno.test("toChicagoStartOfDay crosses to previous Chicago day", () => {
  assertEquals(
    toChicagoStartOfDay("2025-12-22T03:00:00.000Z"),
    "2025-12-21T00:00:00.000-06:00",
  );
});

Deno.test("toChicagoStartOfDay handles date-only string (CDT)", () => {
  assertEquals(
    toChicagoStartOfDay("2025-07-04"),
    "2025-07-04T00:00:00.000-05:00",
  );
});

Deno.test("toChicagoStartOfDay is idempotent", () => {
  const once = toChicagoStartOfDay("2025-12-22T15:15:00.000Z");
  assertEquals(toChicagoStartOfDay(once), once);
});

// ── Factories: chicagoInstant() ─────────────────────────────────

Deno.test("chicagoInstant factory parses Z form and canonicalizes", () => {
  const schema = chicagoInstant();
  assertEquals(
    schema.parse("2025-12-22T15:15:00.000Z"),
    "2025-12-22T09:15:00.000-06:00",
  );
});

Deno.test("chicagoInstant factory parses offset form unchanged", () => {
  const schema = chicagoInstant();
  assertEquals(
    schema.parse("2025-12-22T09:15:00.000-06:00"),
    "2025-12-22T09:15:00.000-06:00",
  );
});

Deno.test("chicagoInstant factory normalizes cross-tz input to Chicago", () => {
  const schema = chicagoInstant();
  assertEquals(
    schema.parse("2025-12-23T00:15:00.000+09:00"),
    "2025-12-22T09:15:00.000-06:00",
  );
});

Deno.test("chicagoInstant factory rejects bare date (no offset)", () => {
  const schema = chicagoInstant();
  assertThrows(() => schema.parse("2025-12-22"));
});

Deno.test("chicagoInstant factory rejects malformed input", () => {
  const schema = chicagoInstant();
  assertThrows(() => schema.parse("not a date"));
});

Deno.test("chicagoInstant factory double-parse is idempotent", () => {
  const schema = chicagoInstant();
  const once = schema.parse("2025-12-22T15:15:00.000Z");
  assertEquals(schema.parse(once), once);
});

// ── Factories: chicagoStartOfDay() ──────────────────────────────

Deno.test("chicagoStartOfDay factory snaps Z form to Chicago midnight", () => {
  const schema = chicagoStartOfDay();
  assertEquals(
    schema.parse("2025-12-22T15:15:00.000Z"),
    "2025-12-22T00:00:00.000-06:00",
  );
});

Deno.test("chicagoStartOfDay factory crosses to previous day correctly", () => {
  const schema = chicagoStartOfDay();
  assertEquals(
    schema.parse("2025-12-22T03:00:00.000Z"),
    "2025-12-21T00:00:00.000-06:00",
  );
});

Deno.test("chicagoStartOfDay factory rejects bare date string", () => {
  const schema = chicagoStartOfDay();
  assertThrows(() => schema.parse("2025-12-22"));
});

Deno.test("chicagoStartOfDay factory double-parse is idempotent", () => {
  const schema = chicagoStartOfDay();
  const once = schema.parse("2025-12-22T15:15:00.000Z");
  assertEquals(schema.parse(once), once);
});

// ── The year range ──────────────────────────────────────────────

for (const [name, factory] of [["chicagoInstant", chicagoInstant], ["chicagoStartOfDay", chicagoStartOfDay]] as const) {
  Deno.test(`${name} refuses a year outside 2000 to 2099, read in Chicago`, () => {
    const refused = [
      "0002-11-29T00:00:36.000-05:50", // prod purchase 320
      "1969-12-31T00:00:00.000-06:00", // the epoch, which reached 8 prod invoices
      "2000-01-01T05:59:59.999Z", // still 1999 in Chicago
      "2100-01-01T06:00:00.000Z",
    ];
    for (const input of refused) {
      const result = factory().safeParse(input);
      assertEquals(result.success, false, input);
      assertEquals(result.error?.issues.map((i) => i.message), ["The year must be between 2000 and 2099"], input);
    }
  });

  Deno.test(`${name} keeps both ends of the range`, () => {
    // The floor is a stored value: a price rate that has always applied.
    assertEquals(factory().parse("2000-01-01T00:00:00.000-06:00"), "2000-01-01T00:00:00.000-06:00");
    assertEquals(factory().safeParse("2100-01-01T05:59:59.999Z").success, true); // still 2099 in Chicago
  });

  Deno.test(`${name} refuses a month or day that does not exist`, () => {
    for (const day of ["2026-00-10", "2026-13-10", "2026-01-00", "2026-01-32", "2026-02-29", "2026-02-30", "2026-04-31"]) {
      assertEquals(factory().safeParse(`${day}T12:00:00.000-06:00`).success, false, day);
    }
    assertEquals(factory().safeParse("2028-02-29T12:00:00.000-06:00").success, true);
  });
}

Deno.test("calendarDate keeps the day as written, inside the same year range", () => {
  for (const day of ["2000-01-01", "2028-02-29", "2099-12-31"]) assertEquals(calendarDate().parse(day), day);
  for (const day of ["0002-11-29", "1999-12-31", "2100-01-01"]) {
    assertEquals(calendarDate().safeParse(day).error?.issues.map((i) => i.message), ["The year must be between 2000 and 2099"], day);
  }
  for (const day of ["2026-02-30", "2026-13-01", "2026-1-5", "2026-01-05T00:00:00Z"]) {
    assertEquals(calendarDate().safeParse(day).success, false, day);
  }
});
