import { assert, assertEquals } from "@std/assert";
import {
  type AuthAttempt,
  AuthAttemptSchema,
  EMAIL_CODE_MAX_TRIES,
  type EmailCodeAttempt,
  type PasskeyChallengeAttempt,
  type SignInAttempt,
  type TotpSetupAttempt,
  schemas,
} from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const base = {
  uid: "0123456789abcdef".repeat(4),
  user_id: "testuser100000000000",
  expiresAt: mockTimestamp,
  created_at: 1700000000000,
};

const emailCode: EmailCodeAttempt = {
  ...base,
  kind: "email_code",
  purpose: "password_reset",
  email: "jane@example.com",
  code_hash: "$argon2id$v=19$m=16384,t=3,p=1$c2FsdHNhbHRzYWx0$dGFndGFndGFndGFndGFn",
  wrong_tries: 0,
};

const knownDevice: AuthAttempt = { ...base, kind: "known_device", password_tries: null };

/** Refused, and at exactly this path. */
function refusedAt(input: unknown, path: string) {
  const result = AuthAttemptSchema.safeParse(input);
  assert(!result.success, `accepted, expected a refusal at ${path}`);
  assertEquals([...new Set(result.error.issues.map((i) => i.path.join(".")))], [path]);
}

Deno.test("AuthAttemptSchema: both kinds parse, and an open window of password tries", () => {
  const counting: AuthAttempt = { ...knownDevice, password_tries: { attempt_count: 2, first_attempt_at: 1700000000000 } };
  const change: AuthAttempt = { ...emailCode, purpose: "email_change" };
  for (const doc of [emailCode, change, knownDevice, counting]) {
    assertEquals(AuthAttemptSchema.parse(doc), doc);
  }
});

Deno.test("AuthAttemptSchema: getTestDoc builds each kind", () => {
  const now = { now: mockTimestamp };
  assertEquals(getTestDoc(AuthAttemptSchema, { kind: "email_code" }, now).kind, "email_code");
  assertEquals(getTestDoc(AuthAttemptSchema, { kind: "known_device" }, now).kind, "known_device");
  assertEquals(getTestDoc(AuthAttemptSchema, { kind: "passkey_challenge" }, now).user_id, null);
  assertEquals(getTestDoc(AuthAttemptSchema, { kind: "identity_check" }, now).kind, "identity_check");
});

Deno.test("AuthAttemptSchema: the id is a SHA-256 in hex, never the cookie's token", () => {
  refusedAt({ ...emailCode, uid: "a".repeat(40) }, "uid");
  refusedAt({ ...emailCode, uid: "Z".repeat(64) }, "uid");
});

Deno.test("AuthAttemptSchema: an attempt belongs to somebody", () => {
  refusedAt({ ...emailCode, user_id: "" }, "user_id");
  refusedAt({ ...knownDevice, user_id: "" }, "user_id");
});

Deno.test("AuthAttemptSchema: a code stored unhashed is refused", () => {
  refusedAt({ ...emailCode, code_hash: "ABCDEFGH" }, "code_hash");
});

Deno.test("AuthAttemptSchema: a code takes five wrong tries and no sixth", () => {
  assertEquals(EMAIL_CODE_MAX_TRIES, 5);
  assert(AuthAttemptSchema.safeParse({ ...emailCode, wrong_tries: 5 }).success);
  refusedAt({ ...emailCode, wrong_tries: 6 }, "wrong_tries");
});

Deno.test("AuthAttemptSchema: an unknown purpose or kind is refused", () => {
  refusedAt({ ...emailCode, purpose: "sign_in" }, "purpose");
  refusedAt({ ...knownDevice, kind: "sms" }, "kind");
});

Deno.test("AuthAttemptSchema: no kind carries another's fields, nor the code itself", () => {
  refusedAt({ ...emailCode, code: "ABCDEFGH" }, "");
  refusedAt({ ...knownDevice, code_hash: emailCode.code_hash }, "");
});

const challenge: PasskeyChallengeAttempt = {
  ...base,
  kind: "passkey_challenge",
  purpose: "register",
  challenge: "dGhpcy1pcy1hLWNoYWxsZW5nZQ",
  rp_id: "localhost",
  origin: "https://localhost:3443",
};

Deno.test("AuthAttemptSchema: a sign-in challenge is nobody's yet, and every other one is somebody's", () => {
  const signIn: PasskeyChallengeAttempt = { ...challenge, purpose: "sign_in", user_id: null };
  const check: PasskeyChallengeAttempt = { ...challenge, purpose: "identity_check" };
  const second: PasskeyChallengeAttempt = { ...challenge, purpose: "second_step" };
  refusedAt({ ...second, user_id: null }, "user_id");
  for (const doc of [challenge, signIn, check, second]) assertEquals(AuthAttemptSchema.parse(doc), doc);
  refusedAt({ ...challenge, user_id: null }, "user_id");
  refusedAt({ ...check, user_id: null }, "user_id");
  refusedAt({ ...signIn, user_id: base.user_id }, "user_id");
  refusedAt({ ...signIn, user_id: "" }, "user_id");
});

Deno.test("AuthAttemptSchema: a challenge holds an exact origin", () => {
  for (const origin of ["https://localhost:3443/", "https://a.com/path", "a.com", "javascript:alert(1)", ""]) {
    refusedAt({ ...challenge, origin }, "origin");
  }
  refusedAt({ ...challenge, challenge: "not base64url=" }, "challenge");
});

Deno.test("AuthAttemptSchema: an identity check names one known action", () => {
  const actions = ["add_passkey", "delete_passkey", "change_email", "clear_factors", "add_totp", "delete_totp", "new_recovery_codes"];
  for (const action of actions) {
    assert(AuthAttemptSchema.safeParse({ ...base, kind: "identity_check", action }).success, action);
  }
  refusedAt({ ...base, kind: "identity_check", action: "delete_user" }, "action");
  refusedAt({ ...base, kind: "identity_check" }, "action");
});

Deno.test("AuthAttemptSchema: a half-finished sign-in says who, how it began, and what may finish it", () => {
  const signIn: SignInAttempt = { ...base, kind: "sign_in", first_step: "password", methods: ["totp", "recovery_code", "passkey"] };
  const noFactor: SignInAttempt = { ...signIn, first_step: "invite", methods: [] };
  const proved: SignInAttempt = { ...noFactor, first_step: "setup_code" };
  for (const doc of [signIn, noFactor, proved]) assertEquals(AuthAttemptSchema.parse(doc), doc);
  refusedAt({ ...signIn, user_id: null }, "user_id");
  refusedAt({ ...signIn, first_step: "passkey" }, "first_step");
  refusedAt({ ...signIn, methods: ["totp", "totp"] }, "methods");
  refusedAt({ ...signIn, methods: ["password"] }, "methods.0");
  const { methods: _, ...unsaid } = signIn;
  refusedAt(unsaid, "methods");
});

Deno.test("AuthAttemptSchema: an app being set up holds its secret encrypted", () => {
  const secret = { ciphertext: "a".repeat(48), iv: "b".repeat(16), key_id: "k1" };
  const setup: TotpSetupAttempt = { ...base, kind: "totp_setup", secret };
  assertEquals(AuthAttemptSchema.parse(setup), setup);
  refusedAt({ ...setup, secret: { ...secret, ciphertext: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" } }, "secret.ciphertext");
});

Deno.test("auth-attempts is registered, so a write to it is validated", () => {
  assertEquals(schemas["auth-attempts"], AuthAttemptSchema);
});
