/**
 * Phone numbers: the one parser and the one display form.
 *
 * ```ts
 * import { formatPhone, parsePhone } from "@cfs/core/utils/phone";
 *
 * parsePhone("(312) 555-0142"); // { ok: true, value: "+13125550142" }
 * formatPhone("+13125550142"); // "(312) 555-0142"
 * ```
 *
 * The finished form is E.164: `+`, the country code, the number, no separators.
 * Both functions are synchronous and pure, and both leave a finished number as
 * it is. They are the only code that knows which library does the work.
 *
 * ⚠️ **Imports nothing from the schemas barrel**, because the phone input schema
 * calls {@link parsePhone} and a barrel import here would be a cycle.
 *
 * @module
 */
import {
  parsePhoneNumberFromString,
  validatePhoneNumberLength,
} from "libphonenumber-js/min";

/** Why a text is not a phone number {@link parsePhone} accepts. */
export type PhoneErrorKind =
  | "empty"
  | "too_short"
  | "too_long"
  | "letters"
  | "extension"
  | "invalid";

/** What an operator is told, per {@link PhoneErrorKind}. The input schema and the manager say the same thing. */
export const PHONE_ERROR_MESSAGES: Readonly<Record<PhoneErrorKind, string>> = {
  empty: "Enter a phone number",
  too_short: "This phone number is too short",
  too_long: "This phone number is too long",
  letters: "A phone number cannot contain letters",
  extension: "Phone extensions are not supported",
  invalid: "This is not a phone number",
};

/** What {@link parsePhone} returns: the E.164 number, or why there is none. */
export type ParsePhoneResult =
  | { ok: true; value: string }
  | { ok: false; kind: PhoneErrorKind };

/** The longest text handed to the library. The longest real spelling is well under it. */
const MAX_TEXT = 40;

/** Invisible direction marks, which a number copied from a contacts app carries. */
const DIRECTION_MARKS = /[‎‏‪-‮⁦-⁩]/g;

/**
 * Read a typed phone number into E.164. A number with no `+` is read as US/Canada.
 *
 * ⚠️ **A foreign number typed without its `+` can read as a US one**:
 * `55 1234 5678`, from Mexico City, has ten digits and becomes area code 551. No
 * check can tell, so an operator is shown what was understood.
 *
 * ⚠️ **Length is checked, assignment is not.** The library's `isValid()` patterns
 * go stale and reject newly issued numbers, so `(555) 012-3456` is accepted.
 *
 * 🔴 **The length and `;phone-context=` checks run BEFORE the library.** Version
 * 1.13.18 has a pattern that can hang on crafted text and one that gives
 * alternating answers, and these two keep both out of reach.
 */
export function parsePhone(text: string): ParsePhoneResult {
  if (text.length > MAX_TEXT) return { ok: false, kind: "too_long" };
  if (/;phone-context=/i.test(text)) return { ok: false, kind: "invalid" };
  const typed = text.replace(DIRECTION_MARKS, "").trim();
  if (typed === "") return { ok: false, kind: "empty" };

  const number = parsePhoneNumberFromString(typed, "US");
  // Before letters, or "x5" is reported as a stray letter.
  if (number?.ext) return { ok: false, kind: "extension" };
  // The library cuts `1-800-FLOWERS` to `1-800` instead of refusing it.
  if (/\p{L}/u.test(typed)) return { ok: false, kind: "letters" };
  if (number?.isPossible()) return { ok: true, value: number.number };

  switch (validatePhoneNumberLength(typed, "US")) {
    case "TOO_SHORT":
      return { ok: false, kind: "too_short" };
    case "TOO_LONG":
      return { ok: false, kind: "too_long" };
    default:
      return { ok: false, kind: "invalid" };
  }
}

/** `+`, a country code that does not start with 0, seven to fifteen digits in all. */
const E164 = /^\+[1-9]\d{6,14}$/;

/**
 * A stored number as a reader expects it: `(312) 555-0142` for US/Canada, and
 * `+44 20 7946 0958` for anywhere else.
 *
 * **Text that is not E.164 is returned unchanged**, so this is safe on a value
 * stored before the format was settled.
 */
export function formatPhone(text: string): string {
  if (!E164.test(text)) return text;
  const number = parsePhoneNumberFromString(text);
  if (number === undefined) return text;
  return number.countryCallingCode === "1" ? number.formatNational() : number.formatInternational();
}

/**
 * The country a stored number belongs to, in English: `United States`, `Mexico`.
 * `null` for text that is not E.164, and for a number no one country owns.
 *
 * For showing an operator what {@link parsePhone} understood. A number typed
 * without its `+` can read as a US one, and only they can tell.
 */
export function phoneCountry(text: string): string | null {
  const country = E164.test(text) ? parsePhoneNumberFromString(text)?.country : undefined;
  return country === undefined ? null : new Intl.DisplayNames(["en"], { type: "region" }).of(country) ?? null;
}

/**
 * The texts a stored number is found by: all its digits, the national digits, the
 * last seven and the last four. What `phones_str` holds in a search index.
 *
 * Text that is not E.164 gives its digits alone, so a value stored before the
 * format was settled is still found.
 */
export function phoneSearchForms(text: string): string[] {
  const number = E164.test(text) ? parsePhoneNumberFromString(text) : undefined;
  const digits = text.replace(/\D/g, "");
  const national: string = number?.nationalNumber ?? digits;
  return [...new Set([digits, national, national.slice(-7), national.slice(-4)])].filter((form) => form !== "");
}

/**
 * The digits to search {@link phoneSearchForms} with, when `query` is a phone
 * number or the start of one, else `null` and the query is sent as typed.
 *
 * Read as a phone: digits and phone punctuation only, with seven digits or more,
 * or an opening `+` or `(`. So `1706-2` and `1500.00` are left alone, because a
 * document number and an amount are searched in the same box.
 */
export function phoneSearchQuery(query: string): string | null {
  const typed = query.replace(DIRECTION_MARKS, "").trim();
  if (!/^[+(]?[\d\s().-]*$/.test(typed) || /^\d+\.\d{0,2}$/.test(typed)) return null;
  const digits = typed.replace(/\D/g, "");
  if (digits === "" || (digits.length < 7 && !/^[+(]/.test(typed))) return null;
  const parsed = parsePhone(typed);
  return parsed.ok ? parsed.value.slice(1) : digits;
}
