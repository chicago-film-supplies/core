import { assertEquals } from "@std/assert";
import { actorLabel } from "../src/utils/actors.ts";

const USER = "testuser100000000000";

Deno.test("actorLabel: a name wins over everything the uid could say", () => {
  assertEquals(actorLabel(USER, "Pat Example"), "Pat Example");
  assertEquals(actorLabel("migration-bot", "Tree Migration"), "Tree Migration");
});

Deno.test("actorLabel: a user's id with no name is an unknown user, never the id", () => {
  for (const name of [undefined, null, "", "  "]) assertEquals(actorLabel(USER, name), "Unknown user");
});

Deno.test("actorLabel: a bot or script uid reads as words", () => {
  assertEquals(actorLabel("migration-bot"), "Migration Bot");
  assertEquals(actorLabel("script"), "Script");
  assertEquals(actorLabel("migrate-purchases-to-lines"), "Migrate Purchases To Lines");
});

Deno.test("actorLabel: a GitHub uid reads as the login, unchanged", () => {
  assertEquals(actorLabel("github:some-login"), "some-login");
  assertEquals(actorLabel("github:renovate[bot]"), "renovate[bot]");
});

Deno.test("actorLabel: a uid that holds no words is still labelled", () => {
  assertEquals(actorLabel(""), "Unknown user");
  assertEquals(actorLabel("--"), "Unknown user");
});
