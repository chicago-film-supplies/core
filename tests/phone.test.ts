import { assertEquals, assertNotEquals } from "@std/assert";
import { formatPhone, parsePhone } from "../src/utils/phone.ts";
import { FORMAT_PHONE_CASES, PARSE_PHONE_CASES } from "../src/utils/phone-cases.ts";
import { z } from "zod";

for (const { name, text, expected } of PARSE_PHONE_CASES) {
  Deno.test(`parsePhone — ${name}`, () => assertEquals(parsePhone(text), expected));
}

for (const { name, text, expected } of FORMAT_PHONE_CASES) {
  Deno.test(`formatPhone — ${name}`, () => assertEquals(formatPhone(text), expected));
}

Deno.test("parsePhone returns E.164, and a second parse of it changes nothing", () => {
  const values = PARSE_PHONE_CASES.flatMap((c) => c.expected.ok ? [c.expected.value] : []);
  assertNotEquals(values.length, 0);
  for (const value of values) {
    assertEquals(z.e164().safeParse(value).success, true, value);
    assertEquals(parsePhone(value), { ok: true, value });
  }
});

Deno.test("what formatPhone prints parses back to the same number", () => {
  for (const { expected } of PARSE_PHONE_CASES) {
    if (expected.ok) assertEquals(parsePhone(formatPhone(expected.value)), expected);
  }
});

Deno.test("parsePhone gives one answer however often it is asked", () => {
  for (const { text, expected } of PARSE_PHONE_CASES) {
    for (let i = 0; i < 3; i++) assertEquals(parsePhone(text), expected);
  }
});
