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
 * is to call {@link parsePhone} and a barrel import here would be a cycle.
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
