/**
 * The phone cases every build of {@link parsePhone} must answer identically.
 *
 * Test data, published so core's suite and the manager's run ONE file: the
 * library resolves differently under Deno and under a bundler, and two copies of
 * the cases would drift. No runtime code imports it, and every number is fictional
 * or from a range reserved for examples.
 *
 * ```ts
 * import { PARSE_PHONE_CASES } from "@cfs/core/utils/phone-cases";
 * ```
 *
 * @module
 */
import type { ParsePhoneResult } from "./phone.ts";

/** One text and what {@link parsePhone} answers for it. */
export interface ParsePhoneCase {
  /** What the case covers. */
  name: string;
  text: string;
  expected: ParsePhoneResult;
}

/** One text and what {@link formatPhone} prints for it. */
export interface FormatPhoneCase {
  name: string;
  text: string;
  expected: string;
}

const US: ParsePhoneResult = { ok: true, value: "+13125550142" };
const GB: ParsePhoneResult = { ok: true, value: "+442079460958" };

/** Every stored format, the foreign shapes, and each refusal. */
export const PARSE_PHONE_CASES: readonly ParsePhoneCase[] = [
  { name: "parentheses", text: "(312) 555-0142", expected: US },
  { name: "dashes", text: "312-555-0142", expected: US },
  { name: "dots", text: "312.555.0142", expected: US },
  { name: "spaces", text: " 312 555 0142 ", expected: US },
  { name: "ten digits", text: "3125550142", expected: US },
  { name: "eleven digits", text: "13125550142", expected: US },
  { name: "country code and separators", text: "+1 (312) 555-0142", expected: US },
  { name: "already finished", text: "+13125550142", expected: US },
  { name: "hidden direction marks", text: "‪(312) 555-0142‬", expected: US },
  { name: "UK", text: "+44 20 7946 0958", expected: GB },
  { name: "UK with (0)", text: "+44 (0)20 7946 0958", expected: GB },
  { name: "UK dialled from the US with 011", text: "011 44 20 7946 0958", expected: GB },
  { name: "Italy keeps its zero", text: "+39 06 1234 5678", expected: { ok: true, value: "+390612345678" } },
  { name: "Mexico", text: "+52 55 1234 5678", expected: { ok: true, value: "+525512345678" } },
  {
    name: "Mexico with the retired mobile 1 is refused, not guessed at",
    text: "+52 1 55 1234 5678",
    expected: { ok: false, kind: "too_long" },
  },
  {
    name: "Mexico without + reads as area code 551",
    text: "55 1234 5678",
    expected: { ok: true, value: "+15512345678" },
  },
  { name: "Argentina mobile", text: "+54 9 11 2345 6789", expected: { ok: true, value: "+5491123456789" } },
  {
    name: "Argentina mobile in the local 15 form",
    text: "+54 11 15 2345 6789",
    expected: { ok: true, value: "+5491123456789" },
  },
  { name: "empty", text: "", expected: { ok: false, kind: "empty" } },
  { name: "only spaces", text: "   ", expected: { ok: false, kind: "empty" } },
  { name: "no area code", text: "555-0142", expected: { ok: false, kind: "too_short" } },
  { name: "too many digits", text: "312555014212", expected: { ok: false, kind: "too_long" } },
  { name: "text over the limit", text: "3".repeat(41), expected: { ok: false, kind: "too_long" } },
  { name: "letters", text: "1-800-FLOWERS", expected: { ok: false, kind: "letters" } },
  { name: "a word beside the number", text: "call 3125550142", expected: { ok: false, kind: "letters" } },
  { name: "extension, x", text: "312-555-0142 x5", expected: { ok: false, kind: "extension" } },
  { name: "extension, spelled", text: "312-555-0142 ext. 5", expected: { ok: false, kind: "extension" } },
  {
    name: "phone-context",
    text: "+13125550142;phone-context=+1",
    expected: { ok: false, kind: "invalid" },
  },
  { name: "unknown country code", text: "+999 1234 5678", expected: { ok: false, kind: "invalid" } },
  { name: "two numbers", text: "312 555 0142 / 312 555 0199", expected: { ok: false, kind: "too_long" } },
];

/** Both display forms, and the texts that must come back untouched. */
export const FORMAT_PHONE_CASES: readonly FormatPhoneCase[] = [
  { name: "US", text: "+13125550142", expected: "(312) 555-0142" },
  { name: "UK", text: "+442079460958", expected: "+44 20 7946 0958" },
  { name: "Italy", text: "+390612345678", expected: "+39 06 1234 5678" },
  { name: "older stored format", text: "312.555.0142", expected: "312.555.0142" },
  { name: "ten digits", text: "3125550142", expected: "3125550142" },
  { name: "not a number", text: "front desk", expected: "front desk" },
  { name: "unknown country code", text: "+99912345678", expected: "+99912345678" },
  { name: "empty", text: "", expected: "" },
];
