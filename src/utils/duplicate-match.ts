/**
 * Whether two records LOOK like one person or one customer, entered twice.
 *
 * ```ts
 * import { contactMatchReasons, organizationNameMatch } from "@cfs/core/utils/duplicate-match";
 *
 * contactMatchReasons(draft, stored, synonymGroups); // ["phone", "name"]
 * organizationNameMatch("Acme Films", "Acme Films, LLC"); // "same"
 * ```
 *
 * **A suggestion, never a refusal.** Two people share a name and an office shares
 * a phone, so a match is shown to a person, who decides. What may not be repeated
 * (a contact's email, a top-level organization's name) is the API's to refuse.
 *
 * Names are compared by `foldName`, which is looser than `foldPersonName`:
 * `foldPersonName` decides what is STORED as the same name.
 *
 * @module
 */
import { type Contact, foldName, type NameSynonym } from "../schemas/mod.ts";
import { splitFullName } from "./contact-name.ts";
import { phoneIdentity } from "./contact-merge.ts";

/** What two contacts share. An email is not here: the API refuses a second holder. */
export type ContactMatchReason = "phone" | "name";

/** The fields of a contact that are compared. */
export type ContactMatchInput = Pick<Contact, "first_name" | "last_name" | "alternate_names" | "phones">;

/** One name a person goes by, folded. */
interface PersonName {
  whole: string;
  first: string;
  /** `""` when the name cannot be split into a first and a last. */
  last: string;
}

/**
 * Every name a contact goes by that holds a last name.
 *
 * A one-word alternate replaces the first name; a longer one is a whole name. The
 * words are counted BEFORE folding, which turns "Jean-Luc" into two.
 */
function personNames(contact: ContactMatchInput): PersonName[] {
  const names: PersonName[] = [];
  const last = foldName(contact.last_name ?? "");
  const addFirst = (firstName: string): void => {
    const first = foldName(firstName);
    if (first !== "" && last !== "") names.push({ whole: `${first} ${last}`, first, last });
  };
  addFirst(contact.first_name);
  for (const alternate of contact.alternate_names) {
    if (alternate.trim().split(/\s+/).length === 1) {
      addFirst(alternate);
      continue;
    }
    const whole = foldName(alternate);
    const parts = splitFullName(alternate);
    if (whole !== "") names.push({ whole, first: foldName(parts.first_name), last: foldName(parts.last_name ?? "") });
  }
  return names;
}

/**
 * Why two contacts look like one person; `[]` when they do not.
 *
 * - `phone`: they share a number.
 * - `name`: the same first and last name. Middle names, accents and punctuation
 *   are ignored, alternate names count, and so do two first names in one of
 *   `groups`. A contact with only a first name matches nobody by it.
 */
export function contactMatchReasons(
  a: ContactMatchInput,
  b: ContactMatchInput,
  groups: readonly Pick<NameSynonym, "names">[],
): ContactMatchReason[] {
  const reasons: ContactMatchReason[] = [];

  const phones = new Set(a.phones.map(phoneIdentity));
  if (b.phones.some((phone) => phones.has(phoneIdentity(phone)))) reasons.push("phone");

  const sameFirst = (x: string, y: string): boolean =>
    x === y ||
    groups.some(({ names }) => {
      // Folded here too: a stored group keeps its accents.
      const folded = names.map(foldName);
      return folded.includes(x) && folded.includes(y);
    });
  const others = personNames(b);
  const sameName = personNames(a).some((x) =>
    others.some((y) => x.whole === y.whole || (x.last !== "" && x.last === y.last && sameFirst(x.first, y.first)))
  );
  if (sameName) reasons.push("name");

  return reasons;
}

/**
 * How alike two organization names are, closest first:
 *
 * - `same`: equal once case, accents, punctuation and a legal ending are dropped.
 * - `starts_with`: one is the other with more words after it.
 * - `close`: one or two letters differ.
 */
export type OrganizationNameMatch = "same" | "starts_with" | "close";

/** Endings that say what kind of company it is, as `foldName` leaves them. */
const LEGAL_ENDINGS: readonly (readonly string[])[] = [
  ["llc"],
  ["l", "l", "c"],
  ["inc"],
  ["incorporated"],
  ["ltd"],
  ["limited"],
  ["corp"],
  ["corporation"],
  ["co"],
  ["company"],
];

/** Shorter names than this match only when they are the same: "Arc" and "Ark" are two companies. */
const MIN_NEAR_MATCH_LETTERS = 5;

/** The most letters that may differ in a `close` match. */
const MAX_CLOSE_EDITS = 2;

/** The words of a name without its legal endings. They are dropped from the end only, and never all of them. */
function organizationWords(name: string): string[] {
  let words = foldName(name).split(" ");
  for (;;) {
    const ending = LEGAL_ENDINGS.find((e) =>
      e.length < words.length && e.every((word, i) => words[words.length - e.length + i] === word)
    );
    if (ending === undefined) return words;
    words = words.slice(0, -ending.length);
  }
}

/** How alike two organization names are, or `null` when they are not. */
export function organizationNameMatch(a: string, b: string): OrganizationNameMatch | null {
  const [shorter, longer] = [organizationWords(a), organizationWords(b)].sort((x, y) => x.length - y.length);
  const [short, long] = [shorter.join(" "), longer.join(" ")];
  if (short === "" || long === "") return null;
  if (short === long) return "same";

  const letters = (text: string): number => text.replaceAll(" ", "").length;
  if (Math.min(letters(short), letters(long)) < MIN_NEAR_MATCH_LETTERS) return null;
  if (shorter.every((word, i) => longer[i] === word)) return "starts_with";
  return editDistance(short, long, MAX_CLOSE_EDITS) <= MAX_CLOSE_EDITS ? "close" : null;
}

/**
 * How many letters must be added, removed or changed to turn `a` into `b`
 * (Levenshtein). It stops counting past `cap` and returns `cap + 1`.
 */
export function editDistance(a: string, b: string, cap: number): number {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const v = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
      row.push(v);
      if (v < best) best = v;
    }
    if (best > cap) return cap + 1;
    prev = row;
  }
  return Math.min(prev[b.length], cap + 1);
}
