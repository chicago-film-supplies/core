/**
 * Schema factories that accept any valid ISO datetime string and
 * canonicalize the parsed output to Chicago offset form
 * (`YYYY-MM-DDTHH:MM:SS.sss±HH:MM`). Used in every schema file where
 * `z.iso.datetime({ offset: true })` was previously used.
 *
 * The runtime transforms are duplicated from `@cfs/core/utils/dates`
 * (`toChicagoInstant` / `toChicagoStartOfDay`) to avoid a cross-package
 * runtime dependency. They MUST produce identical output — the parity
 * test in `tests/_datetime.test.ts` enforces this against the
 * utilities-next fixtures.
 *
 * @module
 */

import { z } from "zod";
import { format, getYear, isValid, parseISO, startOfDay } from "date-fns";
import { tz } from "@date-fns/tz";

/**
 * Canonicalize any valid ISO datetime string to Chicago offset form,
 * preserving the instant. Idempotent.
 */
export function toChicagoInstant(input: string): string {
  return parseISO(input, { in: tz("America/Chicago") }).toISOString();
}

/**
 * Canonicalize to Chicago local midnight for the calendar date containing
 * the input instant. Idempotent.
 */
export function toChicagoStartOfDay(input: string): string {
  return startOfDay(parseISO(input, { in: tz("America/Chicago") }))
    .toISOString();
}

/**
 * The Chicago calendar date (`YYYY-MM-DD`) holding an instant. Same output as
 * `toChicagoYmd` in `@cfs/core/utils/dates`, duplicated for the same reason as
 * the two transforms above.
 */
export function toChicagoYmd(input: string): string {
  return format(parseISO(input), "yyyy-MM-dd", { in: tz("America/Chicago") });
}

const plausibleYear = (year: number) => year >= 2000 && year <= 2099;
const YEAR_MESSAGE = "The year must be between 2000 and 2099";

/**
 * An ISO datetime with an offset, whose Chicago year is 2000 to 2099.
 *
 * `z.iso.datetime` already refuses a month, day or hour that does not exist. It
 * takes any four-digit year, and a browser's date input reports a half-typed one:
 * prod purchase 320 was stored as `0002-11-29`, and 8 invoices as `1969-12-31`.
 * Measured over prod on 2026-12-22 (101,283 documents), that purchase and its
 * receipt were the only values outside the range.
 *
 * ⚠️ **2000 is a floor, not a round number.** A price rate that has always applied
 * starts at `2000-01-01T00:00:00.000-06:00`, on hundreds of products.
 */
const plausibleDatetime = () =>
  z.iso.datetime({ offset: true }).refine((input) => {
    const at = parseISO(input, { in: tz("America/Chicago") });
    // Not a datetime at all: the format check has already said so.
    return !isValid(at) || plausibleYear(getYear(at));
  }, YEAR_MESSAGE);

/**
 * Factory for "true instant" datetime fields (transaction.date,
 * order.dates.*, booking.dates.*, etc.). Input must be a valid ISO
 * datetime string with an offset; output is Chicago offset form.
 *
 * ⚠️ **Not the tax window.** `tax.applied_from` / `applied_to` /
 * `effective_from` are CALENDAR DATES and take {@link chicagoStartOfDay}: a rate
 * boundary set at 14:30 would leave half a day pricing at the old rate.
 */
export const chicagoInstant = (): z.ZodType<string, string> =>
  plausibleDatetime().transform(toChicagoInstant);

/**
 * Factory for "calendar date" datetime fields (invoice.date,
 * invoice.due_date, payments[].date). Input must be a valid ISO
 * datetime string with an offset; output is Chicago local midnight
 * in offset form.
 */
export const chicagoStartOfDay = (): z.ZodType<string, string> =>
  plausibleDatetime().transform(toChicagoStartOfDay);

/**
 * Factory for a pure calendar date with no time and no zone, `YYYY-MM-DD`
 * (holidays, recurrence bounds). Never canonicalized: there is no instant to
 * convert. Same year range as the two above.
 */
export const calendarDate = (): z.ZodType<string, string> =>
  z.iso.date().refine((ymd) => {
    const day = parseISO(ymd);
    return !isValid(day) || plausibleYear(getYear(day));
  }, YEAR_MESSAGE);
