/**
 * **The ONE rule for "are these two names the same name?"** on every record an
 * operator names and CFS keeps unique: tracking categories, suppliers,
 * department types, location types, locations, price formulas, tags, stores,
 * tax codes, tax classes and organizations.
 *
 * {@link foldName} is the rule. Its result is stored as `name_key`, and the API's
 * uniqueness guard looks the key up by equality.
 *
 * ⚠️ **No person's name is stored or refused by it.** `foldPersonName`
 * (`core/src/schemas/common.ts`) decides that, and only trims and lower-cases:
 * "O'Brien" and "O Brien" may be two people, and nothing requires a person's name to
 * be unique. For a person, `foldName` only suggests a likely duplicate
 * (`core/src/utils/duplicate-match.ts`).
 *
 * @module
 */
import { z } from "zod";

/**
 * The comparable form of a record's name. Two names are the same name when their
 * folds are equal.
 *
 * In order:
 *  - decompose (NFKD) and strip combining marks, so "Café" is "cafe";
 *  - turn each run of anything that is not a letter or a number, in any script,
 *    into one space, then trim;
 *  - lower-case.
 *
 * "Hair & Makeup", "hair  makeup" and "Hair/Makeup" are one name. A MISSING
 * separator still counts: "Shelf A" is not "ShelfA".
 *
 * ⚠️ `toLowerCase`, not `toLocaleLowerCase`: the result is stored, so it must not
 * depend on the runtime's locale.
 *
 * ⚠️ A name of pure punctuation folds to `""`, so {@link UniqueNameInput} refuses
 * one: otherwise "---" and "!!!" would be one name.
 */
export function foldName(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .toLowerCase();
}

/**
 * The stored `name_key`. No length limit: folding can lengthen a name ("½" is
 * "1 2"), so a limit copied from `name` would refuse a legal one.
 */
export const NameKey: z.ZodType<string> = z.string();

/**
 * Refuse a stored `name_key` that disagrees with the name it is derived from.
 * The guard finds a name by its key alone, so a stale key hides the record from it.
 */
export function checkNameKey(doc: { name: string; name_key: string }, ctx: z.RefinementCtx): void {
  const expected = foldName(doc.name);
  if (doc.name_key !== expected) {
    ctx.addIssue({
      code: "custom",
      path: ["name_key"],
      message: `name_key must be foldName(name) — "${expected}"`,
    });
  }
}

/** Whether a name has anything left to compare once folded. */
export function hasNameKey(name: string): boolean {
  return foldName(name) !== "";
}

/** What an input says when {@link hasNameKey} is false. */
export const EMPTY_NAME_KEY_MESSAGE = "A name needs at least one letter or number";

/** A unique record's `name` as a create or rename input takes it. */
export const UniqueNameInput: z.ZodType<string> = z
  .string()
  .min(1)
  .max(100)
  .refine(hasNameKey, EMPTY_NAME_KEY_MESSAGE);
