/**
 * The /auth inputs that registration and claiming a contact take.
 *
 * Plan: `api-cloudrun/.claude/plans/customer-access-scoping.md`, *Accounts build — spec*.
 */
import { assert, assertEquals } from "@std/assert";
import { ClaimContactInput, CompleteRegistrationInput, RegisterInput } from "../src/schemas/mod.ts";
import { fid } from "./helpers/ids.ts";

/** The path of every issue a failed parse reports, dotted. */
function issuePaths(result: { success: boolean; error?: { issues: { path: PropertyKey[] }[] } }): string[] {
  return (result.error?.issues ?? []).map((i) => i.path.join("."));
}

Deno.test("RegisterInput: a password is not part of registration, and a stray one is stripped", () => {
  const parsed = RegisterInput.parse({ email: "jane@x.com", first_name: "Jane", password: "correct horse battery" });
  assertEquals(parsed, { email: "jane@x.com", first_name: "Jane" });
});

const completeBase = { token: "a-token", password: "correct horse" };

Deno.test("CompleteRegistrationInput: a token and a first password parse", () => {
  assertEquals(CompleteRegistrationInput.parse(completeBase), completeBase);
});

Deno.test("CompleteRegistrationInput: each field fails alone", () => {
  const cases: [string, unknown][] = [
    ["token", { ...completeBase, token: "" }],
    ["password", { ...completeBase, password: "short" }],
    ["password", { ...completeBase, password: "x".repeat(129) }],
    ["token", { password: completeBase.password }],
    ["password", { token: completeBase.token }],
  ];
  for (const [path, input] of cases) {
    const result = CompleteRegistrationInput.safeParse(input);
    assert(!result.success, `${path}: ${JSON.stringify(input)}`);
    assertEquals(issuePaths(result), [path]);
  }
});

Deno.test("ClaimContactInput: a contact uid is required and must be a document id", () => {
  const uid = fid("contact1");
  assertEquals(ClaimContactInput.parse({ uid_contact: uid }), { uid_contact: uid });
  for (const input of [{}, { uid_contact: "" }, { uid_contact: "not a firestore id" }]) {
    const result = ClaimContactInput.safeParse(input);
    assert(!result.success, JSON.stringify(input));
    assertEquals(issuePaths(result), ["uid_contact"]);
  }
});
