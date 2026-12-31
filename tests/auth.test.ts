/**
 * The /auth inputs: registration, claiming a contact, passwords and emailed codes.
 *
 * Plan: `api-cloudrun/.claude/plans/customer-access-scoping.md`, *Accounts build — spec*.
 */
import { assert, assertEquals } from "@std/assert";
import type { z } from "zod";
import {
  AcceptInviteInput,
  ChangePasswordInput,
  ClaimContactInput,
  CompleteRegistrationInput,
  ConfirmTotpInput,
  CreateUserInput,
  EMAIL_CODE_ALPHABET,
  FinishEmailChangeInput,
  FinishPasswordResetInput,
  IdentityCheckInput,
  LoginInput,
  NewPassword,
  normalizeEmailCode,
  RegisterInput,
  SecondStepInput,
  StartFactorInput,
} from "../src/schemas/mod.ts";
import { EmailCode } from "../src/schemas/auth.ts";
import { fid } from "./helpers/ids.ts";

/** The path of every issue a failed parse reports, dotted. */
function issuePaths(result: { success: boolean; error?: { issues: { path: PropertyKey[] }[] } }): string[] {
  return (result.error?.issues ?? []).map((i) => i.path.join("."));
}

Deno.test("RegisterInput: a password is not part of registration, and a stray one is stripped", () => {
  const parsed = RegisterInput.parse({ email: "jane@x.com", first_name: "Jane", password: "correct-horse-battery" });
  assertEquals(parsed, { email: "jane@x.com", first_name: "Jane" });
});

const completeBase = { token: "a-token", password: "correct-horse" };

Deno.test("CompleteRegistrationInput: a token and a first password parse", () => {
  assertEquals(CompleteRegistrationInput.parse(completeBase), completeBase);
});

Deno.test("CompleteRegistrationInput: each field fails alone", () => {
  const cases: [string, unknown][] = [
    ["token", { ...completeBase, token: "" }],
    ["password", { ...completeBase, password: "short" }],
    ["password", { ...completeBase, password: "x".repeat(101) }],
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

// ── Passwords ───────────────────────────────────────────────────────

const TOO_SHORT = "Password must be at least 8 characters";
const TOO_LONG = "Password must be 100 characters or fewer";
const HAS_SPACE = "Password cannot contain spaces";
const NOT_ASCII = "Password can only use unaccented letters, numbers and common symbols";

/** Each password the rule refuses, and the one thing it says. */
const REFUSED_PASSWORDS: [string, string][] = [
  ["a".repeat(7), TOO_SHORT],
  ["a".repeat(101), TOO_LONG],
  ["correct horse", HAS_SPACE],
  [" password", HAS_SPACE],
  ["password ", HAS_SPACE],
  ["passwörd", NOT_ASCII],
  ["password\u{1f511}", NOT_ASCII],
  ["password\u00a0", NOT_ASCII],
  ["pass\tword", NOT_ASCII],
  ["password\n", NOT_ASCII],
  ["pass\u0000word", NOT_ASCII],
  ["password\u007f", NOT_ASCII],
];

Deno.test("NewPassword: 8 to 100 printable ASCII characters, unchanged", () => {
  const symbols = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";
  for (const password of ["a".repeat(8), "a".repeat(100), symbols, "Abc12345"]) {
    assertEquals(NewPassword.parse(password), password);
  }
});

Deno.test("NewPassword: each refusal says the one thing to fix", () => {
  for (const [password, message] of REFUSED_PASSWORDS) {
    const result = NewPassword.safeParse(password);
    assert(!result.success, JSON.stringify(password));
    assertEquals(result.error.issues.map((i) => i.message), [message], JSON.stringify(password));
  }
});

Deno.test("every input that sets a password applies the rule, and names its field", () => {
  const setters: [string, z.ZodType, Record<string, unknown>, string][] = [
    ["CompleteRegistrationInput", CompleteRegistrationInput, { token: "a-token" }, "password"],
    ["AcceptInviteInput", AcceptInviteInput, { token: "a-token" }, "password"],
    ["CreateUserInput", CreateUserInput, { email: "jane@x.com", first_name: "Jane" }, "password"],
    ["FinishPasswordResetInput", FinishPasswordResetInput, { code: "ABCDEFGH" }, "password"],
    ["ChangePasswordInput", ChangePasswordInput, { current_password: "old", sign_out_everywhere: false }, "new_password"],
  ];
  for (const [name, schema, rest, field] of setters) {
    assert(schema.safeParse({ ...rest, [field]: "Abc12345" }).success, name);
    for (const [password] of REFUSED_PASSWORDS) {
      const result = schema.safeParse({ ...rest, [field]: password });
      assert(!result.success, `${name}: ${JSON.stringify(password)}`);
      assertEquals(issuePaths(result), [field], name);
    }
  }
});

Deno.test("an input that checks a password takes one older than the rule", () => {
  for (const [password] of REFUSED_PASSWORDS) {
    assertEquals(LoginInput.parse({ email: "jane@x.com", password }).password, password);
    const change = { current_password: password, new_password: "Abc12345", sign_out_everywhere: true };
    assertEquals(ChangePasswordInput.parse(change), change);
  }
  assertEquals(issuePaths(LoginInput.safeParse({ email: "jane@x.com", password: "" })), ["password"]);
});

Deno.test("ChangePasswordInput: signing out everywhere is stated, not assumed", () => {
  const result = ChangePasswordInput.safeParse({ current_password: "old", new_password: "Abc12345" });
  assertEquals(issuePaths(result), ["sign_out_everywhere"]);
});

Deno.test("deleting every passkey with a new password is asked for, never assumed", () => {
  const inputs: [z.ZodType, Record<string, unknown>][] = [
    [ChangePasswordInput, { current_password: "old", new_password: "Abc12345", sign_out_everywhere: false }],
    [FinishPasswordResetInput, { code: "ABCD2345", password: "Abc12345" }],
  ];
  for (const [schema, input] of inputs) {
    assertEquals(schema.parse(input), input);
    for (const delete_passkeys of [true, false]) {
      assertEquals(schema.parse({ ...input, delete_passkeys }), { ...input, delete_passkeys });
    }
    assertEquals(issuePaths(schema.safeParse({ ...input, delete_passkeys: "yes" })), ["delete_passkeys"]);
  }
});

// ── Emailed codes ───────────────────────────────────────────────────

Deno.test("EMAIL_CODE_ALPHABET: 32 characters, none of them misread", () => {
  assertEquals(new Set(EMAIL_CODE_ALPHABET).size, 32);
  assertEquals(EMAIL_CODE_ALPHABET.length, 32);
  for (const c of "IO01") assert(!EMAIL_CODE_ALPHABET.includes(c), c);
});

Deno.test("EmailCode: case, spaces and dashes do not matter", () => {
  const typed = [
    "ABCD2345",
    "abcd2345",
    " abcd-2345 ",
    "ABCD 2345",
    "a b c d 2 3 4 5",
    "ABCD\u20132345",
    "ABCD\u00a02345\n",
  ];
  for (const text of typed) {
    assertEquals(normalizeEmailCode(text), "ABCD2345", JSON.stringify(text));
    assertEquals(EmailCode.parse(text), "ABCD2345", JSON.stringify(text));
  }
});

Deno.test("EmailCode: a wrong length or a character no code has is refused, once", () => {
  const wrong = ["", "ABCD234", "ABCD23456", "ABCD-234", "--------", "ABCDI234", "ABCDO234", "ABCD0234", "ABCD1234", "ABCD_234", "ÀBCD2345"];
  for (const text of wrong) {
    const result = EmailCode.safeParse(text);
    assert(!result.success, JSON.stringify(text));
    assertEquals(result.error.issues.length, 1, JSON.stringify(text));
  }
});

Deno.test("the finish inputs normalize the code", () => {
  assertEquals(FinishEmailChangeInput.parse({ code: "abcd-2345" }), { code: "ABCD2345" });
  assertEquals(FinishPasswordResetInput.parse({ code: "abcd-2345", password: "Abc12345" }), {
    code: "ABCD2345",
    password: "Abc12345",
  });
  assertEquals(issuePaths(FinishEmailChangeInput.safeParse({})), ["code"]);
});

// ── Identity check ──────────────────────────────────────────────────

Deno.test("IdentityCheckInput: exactly one proof, for a known action", () => {
  const response = {
    id: "AbC-_1",
    rawId: "AbC-_1",
    type: "public-key",
    response: { clientDataJSON: "e30", authenticatorData: "AAAA", signature: "MEUC" },
    clientExtensionResults: {},
  };
  const byPassword = { action: "add_passkey", password: "short" };
  const byPasskey = { action: "change_email", response };
  assertEquals<unknown>(IdentityCheckInput.parse({ action: "delete_totp", code: "123 456" }), { action: "delete_totp", code: "123456" });
  assertEquals<unknown>(IdentityCheckInput.parse({ action: "add_totp", recovery_code: "abcd-efgh-jkmn-pqrs" }), {
    action: "add_totp",
    recovery_code: "ABCDEFGHJKMNPQRS",
  });
  assertEquals<unknown>(IdentityCheckInput.parse(byPassword), byPassword);
  assertEquals<unknown>(IdentityCheckInput.parse(byPasskey), byPasskey);
  const refused: [string, unknown][] = [
    ["password", { action: "add_passkey" }],
    ["password", { ...byPasskey, password: "short" }],
    ["password", { action: "add_passkey", password: "" }],
    ["password", { action: "delete_totp", password: "short", code: "123456" }],
    ["code", { action: "delete_totp", code: "12345" }],
    ["action", { action: "delete_user", password: "short" }],
    ["response.response.signature", { ...byPasskey, response: { ...response, response: { ...response.response, signature: "a b" } } }],
  ];
  for (const [path, input] of refused) assertEquals(issuePaths(IdentityCheckInput.safeParse(input)), [path]);
});

// ── The second step ─────────────────────────────────────────────────

Deno.test("SecondStepInput: each kind takes its own proof, however it was typed", () => {
  for (const code of ["012345", " 012 345", "012-345"]) {
    assertEquals(SecondStepInput.parse({ kind: "totp", code }), { kind: "totp", code: "012345" }, code);
  }
  for (const code of ["ABCDEFGHJKLMNPQR", "abcd-efgh-jklm-npqr", " abcd efgh jklm npqr "]) {
    assertEquals(SecondStepInput.parse({ kind: "recovery_code", code }), { kind: "recovery_code", code: "ABCDEFGHJKLMNPQR" }, code);
  }
  const refused: [string, unknown][] = [
    ["code", { kind: "totp", code: "12345" }],
    ["code", { kind: "totp", code: "1234567" }],
    ["code", { kind: "totp", code: "12345a" }],
    ["code", { kind: "totp", code: "\u0661\u0662\u0663\u0664\u0665\u0666" }],
    ["code", { kind: "recovery_code", code: "123456" }],
    ["code", { kind: "recovery_code", code: "ABCD-EFGH-JKLM-NPQ0" }],
    ["code", { kind: "totp" }],
    ["response", { kind: "passkey", code: "123456" }],
    ["kind", { kind: "password", code: "123456" }],
  ];
  for (const [path, input] of refused) {
    assertEquals(issuePaths(SecondStepInput.safeParse(input)), [path], JSON.stringify(input));
  }
});

Deno.test("a reset takes a second factor when it is asked for one", () => {
  const input = { code: "ABCD2345", password: "Abc12345" };
  assertEquals<unknown>(FinishPasswordResetInput.parse({ ...input, factor: { kind: "totp", code: "123 456" } }), {
    ...input,
    factor: { kind: "totp", code: "123456" },
  });
  assertEquals(issuePaths(FinishPasswordResetInput.safeParse({ ...input, factor: { kind: "totp", code: "1" } })), ["factor.code"]);
});

Deno.test("ConfirmTotpInput and StartFactorInput", () => {
  assertEquals(ConfirmTotpInput.parse({ code: "123 456" }), { code: "123456" });
  assertEquals(issuePaths(ConfirmTotpInput.safeParse({})), ["code"]);
  assertEquals(StartFactorInput.parse({}), {});
  assertEquals(StartFactorInput.parse({ setup_code: "abcd-efgh-jklm-npqr" }), { setup_code: "ABCDEFGHJKLMNPQR" });
  assertEquals(issuePaths(StartFactorInput.safeParse({ setup_code: "ABCD2345" })), ["setup_code"]);
});
