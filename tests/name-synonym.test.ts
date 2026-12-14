import { assertEquals } from "@std/assert";
import {
  CreateNameSynonymInput,
  nameSynonymKey,
  NameSynonymSchema,
  normalizeSynonymNames,
  UpdateNameSynonymInput,
} from "../src/schemas/mod.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const actor = { uid: "testuser100000000000", name: "Test User" };
const valid = (overrides: Record<string, unknown> = {}) => ({
  uid: "testsyn1000000000000",
  names: ["tim", "timothy"],
  names_key: "tim timothy",
  version: 0,
  created_by: actor,
  updated_by: actor,
  created_at: mockTimestamp,
  updated_at: mockTimestamp,
  ...overrides,
});
const issues = (doc: unknown): string[] => {
  const result = NameSynonymSchema.safeParse(doc);
  return result.success ? [] : [...new Set(result.error.issues.map((i) => i.path.join(".")))];
};

Deno.test("NameSynonymSchema accepts a stored group, accents and apostrophes included", () => {
  assertEquals(issues(valid()), []);
  const names = normalizeSynonymNames(["José", "D'Arcy"]);
  assertEquals(issues(valid({ names, names_key: nameSynonymKey(names) })), []);
});

Deno.test("NameSynonymSchema refuses names that are not in their stored form", () => {
  for (const names of [["Tim", "timothy"], ["timothy", "tim"], ["tim", "tim", "timothy"]]) {
    assertEquals(issues(valid({ names })), ["names"], names.join());
  }
});

Deno.test("NameSynonymSchema refuses a word the index would split, and a group of one or eleven", () => {
  for (const word of ["tim tams", "tim-bob", "tim1", ""]) {
    const names = normalizeSynonymNames([word, "aaa"]);
    assertEquals(issues(valid({ names, names_key: nameSynonymKey(names) })), [`names.${names.indexOf(word)}`], word);
  }
  assertEquals(issues(valid({ names: ["tim"], names_key: "tim" })), ["names"]);
  const eleven = [..."abcdefghijk"];
  assertEquals(issues(valid({ names: eleven, names_key: nameSynonymKey(eleven) })), ["names"]);
});

Deno.test("NameSynonymSchema requires names_key, and refuses one that disagrees", () => {
  const { names_key: _omitted, ...without } = valid();
  assertEquals(issues(without), ["names_key"]);
  assertEquals(issues(valid({ names_key: "tim tom" })), ["names_key"]);
});

Deno.test("nameSynonymKey is one key for one set of names, whatever the order or case", () => {
  assertEquals(nameSynonymKey(["Timothy", " tim "]), nameSynonymKey(["TIM", "timothy", "tim"]));
  assertEquals(nameSynonymKey(["alex", "alexander"]) === nameSynonymKey(["alex", "alexandra"]), false);
});

Deno.test("the inputs store what was typed in its stored form, and refuse one name typed twice", () => {
  assertEquals(CreateNameSynonymInput.parse({ names: [" Timothy", "Tim"] }), { names: ["tim", "timothy"] });
  assertEquals(CreateNameSynonymInput.safeParse({ names: ["Tim", "tim"] }).success, false);
  assertEquals(CreateNameSynonymInput.safeParse({ names: ["Tim Tam", "Tim"] }).success, false);
  const update = { uid: "testsyn1000000000000", names: ["Tim", "Timothy"], version: 2 };
  assertEquals(UpdateNameSynonymInput.parse(update), { ...update, names: ["tim", "timothy"] });
  assertEquals(UpdateNameSynonymInput.safeParse({ ...update, version: undefined }).success, false);
});
