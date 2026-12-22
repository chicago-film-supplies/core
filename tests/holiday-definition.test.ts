import { assertEquals } from "@std/assert";
import {
  CreateHolidayDefinitionInput,
  HolidayDefinitionSchema,
  UpdateHolidayDefinitionInput,
} from "../src/schemas/holiday-definition.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";
import { fid } from "./helpers/ids.ts";

const actor = { uid: fid("botManager") };
const meta = {
  active: true,
  version: 0,
  created_by: actor,
  updated_by: actor,
  created_at: mockTimestamp,
  updated_at: mockTimestamp,
};
const DEF_ID = "aB3dE5gH7jK9mN1pQ3rT";

Deno.test("HolidayDefinitionSchema validates a fixed-date holiday", () => {
  const doc = {
    uid: DEF_ID,
    type: "fixed",
    name: "Christmas Day",
    display_month: 12,
    js_month: 11,
    date: 25,
    ...meta,
  };
  assertEquals(HolidayDefinitionSchema.safeParse(doc).success, true);
});

Deno.test("HolidayDefinitionSchema validates a variable-date holiday", () => {
  const doc = {
    uid: DEF_ID,
    type: "variable",
    name: "Thanksgiving",
    display_month: 11,
    js_month: 10,
    day: "4",
    display_day: "Thursday",
    week: "4",
    display_suffix: "th",
    ...meta,
  };
  assertEquals(HolidayDefinitionSchema.safeParse(doc).success, true);
});

Deno.test("HolidayDefinitionSchema applies the version default when omitted", () => {
  const doc = {
    uid: DEF_ID,
    type: "fixed",
    name: "New Year's Day",
    display_month: 1,
    js_month: 0,
    date: 1,
    active: true,
    created_by: actor,
    updated_by: actor,
    created_at: mockTimestamp,
    updated_at: mockTimestamp,
  };
  const parsed = HolidayDefinitionSchema.safeParse(doc);
  assertEquals(parsed.success, true);
  if (parsed.success) {
    assertEquals(parsed.data.version, 0);
  }
});

// core#95 batch 16: `active` lost its inert `.default(true)` — `createHolidayDefinition`
// already states it explicitly. Mirror of the test above: omitting the key now fails
// rather than silently defaulting.
Deno.test("HolidayDefinitionSchema requires active", () => {
  const doc = {
    uid: DEF_ID,
    type: "fixed",
    name: "New Year's Day",
    display_month: 1,
    js_month: 0,
    date: 1,
    version: 0,
    created_by: actor,
    updated_by: actor,
    created_at: mockTimestamp,
    updated_at: mockTimestamp,
  };
  const parsed = HolidayDefinitionSchema.safeParse(doc);
  assertEquals(parsed.success, false);
});

Deno.test("HolidayDefinitionSchema rejects a uuid uid (Firestore auto-id only)", () => {
  const doc = {
    uid: "11111111-1111-4111-8111-111111111111",
    type: "fixed",
    name: "Christmas Day",
    display_month: 12,
    js_month: 11,
    date: 25,
    ...meta,
  };
  assertEquals(HolidayDefinitionSchema.safeParse(doc).success, false);
});

Deno.test("HolidayDefinitionSchema rejects additional properties", () => {
  const doc = {
    uid: DEF_ID,
    type: "fixed",
    name: "Christmas Day",
    display_month: 12,
    js_month: 11,
    date: 25,
    bogus: true,
    ...meta,
  };
  assertEquals(HolidayDefinitionSchema.safeParse(doc).success, false);
});

Deno.test("CreateHolidayDefinitionInput accepts fixed + variable inputs", () => {
  assertEquals(
    CreateHolidayDefinitionInput.safeParse({
      type: "fixed",
      name: "Christmas Day",
      month: 12,
      date: 25,
    }).success,
    true,
  );
  assertEquals(
    CreateHolidayDefinitionInput.safeParse({
      type: "variable",
      name: "Thanksgiving",
      month: 11,
      day: 4,
      week: "4",
    }).success,
    true,
  );
});

Deno.test("CreateHolidayDefinitionInput rejects a fixed input missing date", () => {
  assertEquals(
    CreateHolidayDefinitionInput.safeParse({ type: "fixed", name: "X", month: 12 }).success,
    false,
  );
});

Deno.test("CreateHolidayDefinitionInput rejects a variable input missing week", () => {
  assertEquals(
    CreateHolidayDefinitionInput.safeParse({ type: "variable", name: "X", month: 11, day: 4 }).success,
    false,
  );
});

Deno.test("UpdateHolidayDefinitionInput requires uid + version", () => {
  assertEquals(
    UpdateHolidayDefinitionInput.safeParse({
      uid: DEF_ID,
      version: 3,
      type: "fixed",
      name: "Christmas Day",
      month: 12,
      date: 25,
    }).success,
    true,
  );
  // Missing version → rejected.
  assertEquals(
    UpdateHolidayDefinitionInput.safeParse({
      uid: DEF_ID,
      type: "fixed",
      name: "Christmas Day",
      month: 12,
      date: 25,
    }).success,
    false,
  );
});

Deno.test("a fixed holiday refuses a day its month does not have every year", () => {
  const create = (month: number, date: number) => CreateHolidayDefinitionInput.safeParse({ type: "fixed", name: "A", month, date });
  const update = (month: number, date: number) =>
    UpdateHolidayDefinitionInput.safeParse({ uid: DEF_ID, version: 0, type: "fixed", name: "A", month, date });
  for (const parse of [create, update]) {
    for (const [month, date] of [[2, 29], [2, 30], [4, 31], [6, 31], [9, 31], [11, 31]]) {
      const result = parse(month, date);
      assertEquals(result.error?.issues.map((i) => i.path), [["date"]], `${month}/${date}`);
    }
    for (const [month, date] of [[1, 31], [2, 28], [4, 30], [7, 4], [12, 31]]) {
      assertEquals(parse(month, date).success, true, `${month}/${date}`);
    }
  }
});
