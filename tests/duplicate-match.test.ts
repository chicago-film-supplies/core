import { assertEquals } from "@std/assert";
import {
  type ContactMatchInput,
  contactMatchReasons,
  editDistance,
  organizationNameMatch,
} from "../src/utils/duplicate-match.ts";

const GROUPS = [{ names: ["tim", "timothy"] }, { names: ["jose", "pepé"] }, { names: ["alex", "alexander"] }, {
  names: ["alex", "alexandra"],
}];

const person = (
  first_name: string,
  last_name: string | null = null,
  over: Partial<ContactMatchInput> = {},
): ContactMatchInput => ({ first_name, last_name, alternate_names: [], phones: [], ...over });

/** Both ways round, so no rule depends on which record is being typed. */
function reasons(a: ContactMatchInput, b: ContactMatchInput): string[] {
  const out = contactMatchReasons(a, b, GROUPS);
  assertEquals(contactMatchReasons(b, a, GROUPS), out);
  return out;
}

Deno.test("contacts match on the same first and last name, ignoring case, accents, punctuation", () => {
  assertEquals(reasons(person("José", "O'Example"), person("jose", "O Example")), ["name"]);
  assertEquals(reasons(person("Jean-Luc", "Example"), person("Jean Luc", "Example")), ["name"]);
  assertEquals(reasons(person("Jane", "Example"), person("Jane", "Sample")), []);
  assertEquals(reasons(person("Jane", "Example"), person("John", "Example")), []);
});

Deno.test("contacts: synonyms count, folded, and two groups sharing a name do not join", () => {
  assertEquals(reasons(person("Tim", "Example"), person("Timothy", "Example")), ["name"]);
  assertEquals(reasons(person("José", "Example"), person("Pepe", "Example")), ["name"]);
  assertEquals(reasons(person("Alexander", "Example"), person("Alexandra", "Example")), []);
  assertEquals(reasons(person("Tim", "Example"), person("Timothy", "Sample")), []);
});

Deno.test("contacts: a one-word alternate replaces the first name, a longer one is a whole name", () => {
  const nate = person("Nate", "Example", { alternate_names: ["Nathan", "Jean-Luc", "Rex Q Stage"] });
  assertEquals(reasons(nate, person("Nathan", "Example")), ["name"]);
  // Counted before folding: "Jean-Luc" is one word, not a whole name.
  assertEquals(reasons(nate, person("Jean-Luc", "Example")), ["name"]);
  assertEquals(reasons(nate, person("Jean", "Luc")), []);
  assertEquals(reasons(nate, person("Rex", "Stage")), ["name"]);
  assertEquals(reasons(nate, person("Nathan", "Sample")), []);
  const long = person("Ana", "Example", { alternate_names: ["Ana Maria de la Cruz"] });
  assertEquals(reasons(long, person("Ana Maria", "de la Cruz")), ["name"]);
});

Deno.test("contacts: a first name alone matches nobody, and nor does the start of one", () => {
  assertEquals(reasons(person("Jane"), person("Jane")), []);
  assertEquals(reasons(person("Jane"), person("Jane", "Example")), []);
  assertEquals(reasons(person("Dan", "Example"), person("Dana", "Example")), []);
  // A last name that is only punctuation is no last name.
  assertEquals(reasons(person("Jane", "-"), person("Jane", ".")), []);
});

Deno.test("contacts match on a shared phone in any spelling, and report both reasons", () => {
  const a = person("Jane", "Example", { phones: ["+13125550142", "+13125550143"] });
  assertEquals(reasons(a, person("Sam", "Sample", { phones: ["(312) 555-0143"] })), ["phone"]);
  assertEquals(reasons(a, person("Jane", "Example", { phones: ["+13125550142"] })), ["phone", "name"]);
  assertEquals(reasons(a, person("Sam", "Sample", { phones: ["+13125550199"] })), []);
});

function match(a: string, b: string): string | null {
  const out = organizationNameMatch(a, b);
  assertEquals(organizationNameMatch(b, a), out);
  return out;
}

Deno.test("organizations: the same once a legal ending is dropped", () => {
  assertEquals(match("Example Films", "Example Films"), "same");
  assertEquals(match("Example Films, LLC", "example films"), "same");
  assertEquals(match("Example Films L.L.C.", "Example Films Inc."), "same");
  assertEquals(match("Example Films Co., Ltd.", "Example Films"), "same");
  assertEquals(match("Arc", "ARC Inc"), "same");
});

Deno.test("organizations: an ending counts only at the end, and is never the whole name", () => {
  assertEquals(match("Co Example Pictures", "Example Pictures"), null);
  assertEquals(match("LLC", "Inc"), null);
  assertEquals(match("Company", "Corporation"), null);
});

Deno.test("organizations: one or two letters different", () => {
  assertEquals(match("Example Films", "Exmaple Films"), "close");
  assertEquals(match("Example Film", "Example Films LLC"), "close");
  assertEquals(match("Example Films", "Another Films"), null);
});

Deno.test("organizations: one name begins with the other, by whole words", () => {
  assertEquals(match("12 Blocks Live LLC", "12 Blocks Live LLC d/b/a Everexample Studio"), "starts_with");
  assertEquals(match('"One, Two, Three" Canada LTD', "One Two Three LLC"), "starts_with");
  assertEquals(match("Example", "Examplesmith Pictures"), null);
});

Deno.test("organizations: a name under five letters matches only when it is the same", () => {
  assertEquals(match("Arc", "Ark"), null);
  assertEquals(match("Arc", "Arc Light Pictures"), null);
  assertEquals(match("!!!", "Example"), null);
});

Deno.test("editDistance counts edits and stops past the cap", () => {
  assertEquals(editDistance("kitten", "sitting", 5), 3);
  assertEquals(editDistance("same", "same", 2), 0);
  assertEquals(editDistance("abcdef", "uvwxyz", 2), 3);
  assertEquals(editDistance("a", "abcdef", 2), 3);
});
