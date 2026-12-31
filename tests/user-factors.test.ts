import { assert, assertEquals } from "@std/assert";
import {
  ClearFactorsResponseSchema,
  formatRecoveryCode,
  RECOVERY_CODE_COUNT,
  RecoveryCodesResponseSchema,
  schemas,
  TotpSetupResponseSchema,
  TotpStatusResponseSchema,
  type UserFactors,
  UserFactorsSchema,
} from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { mockTimestamp, STAMPS } from "./helpers/timestamp.ts";

const HASH = "$argon2id$v=19$m=16384,t=3,p=1$c2FsdHNhbHRzYWx0$dGFndGFndGFndGFndGFn";
/** 160 bits in base32: what must never be stored. */
const PLAIN_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

const totp: NonNullable<UserFactors["totp"]> = {
  secret: { ciphertext: "aB3-_".repeat(9) + "abc", iv: "aB3-_aB3-_aB3-_a", key_id: "k1" },
  added_at: mockTimestamp,
  last_step: 58000000,
  recovery_codes: Array.from({ length: 10 }, () => ({ code_hash: HASH, used_at: null })),
  code_tries: null,
  failure_count: 0,
};
const factors: UserFactors = { uid: "testuser100000000000", totp, setup_code: null, ...STAMPS };

/** Refused, and at exactly this path. */
function refusedAt(input: unknown, path: string) {
  const result = UserFactorsSchema.safeParse(input);
  assert(!result.success, `accepted, expected a refusal at ${path}`);
  assertEquals([...new Set(result.error.issues.map((i) => i.path.join(".")))], [path]);
}

Deno.test("UserFactorsSchema: an app, a setup code, both or neither", () => {
  const setup_code = { code_hash: HASH, expires_at: mockTimestamp };
  const used = { ...totp, recovery_codes: totp.recovery_codes.with(3, { code_hash: HASH, used_at: mockTimestamp }) };
  const tried = { ...totp, code_tries: { attempt_count: 2, first_attempt_at: 1700000000000 }, failure_count: 100 };
  const docs: UserFactors[] = [
    factors,
    { ...factors, totp: null },
    { ...factors, totp: null, setup_code },
    { ...factors, totp: used, setup_code },
    { ...factors, totp: tried },
  ];
  for (const doc of docs) assertEquals(UserFactorsSchema.parse(doc), doc);
  assertEquals(getTestDoc(UserFactorsSchema, {}, { now: mockTimestamp }).totp, null);
});

Deno.test("UserFactorsSchema: a plain secret or a plain code is refused", () => {
  refusedAt({ ...factors, totp: { ...totp, secret: { ...totp.secret, ciphertext: PLAIN_SECRET } } }, "totp.secret.ciphertext");
  refusedAt({ ...factors, totp: { ...totp, secret: PLAIN_SECRET } }, "totp.secret");
  const recovery_codes = totp.recovery_codes.with(0, { code_hash: "ABCD-EFGH-JKLM-NPQR", used_at: null });
  refusedAt({ ...factors, totp: { ...totp, recovery_codes } }, "totp.recovery_codes.0.code_hash");
  refusedAt({ ...factors, setup_code: { code_hash: "ABCDEFGHJKLMNPQR", expires_at: mockTimestamp } }, "setup_code.code_hash");
});

Deno.test("UserFactorsSchema: ten recovery codes, one IV length, and a bounded count", () => {
  assertEquals(RECOVERY_CODE_COUNT, 10);
  refusedAt({ ...factors, totp: { ...totp, recovery_codes: totp.recovery_codes.slice(1) } }, "totp.recovery_codes");
  refusedAt({ ...factors, totp: { ...totp, secret: { ...totp.secret, iv: "short" } } }, "totp.secret.iv");
  refusedAt({ ...factors, totp: { ...totp, secret: { ...totp.secret, key_id: "k1:abc" } } }, "totp.secret.key_id");
  refusedAt({ ...factors, totp: { ...totp, last_step: -1 } }, "totp.last_step");
  refusedAt({ ...factors, totp: { ...totp, failure_count: 101 } }, "totp.failure_count");
});

Deno.test("user-factors is registered, so a write to it is validated", () => {
  assertEquals(schemas["user-factors"], UserFactorsSchema);
});

Deno.test("TotpSetupResponseSchema: the secret and its address, both marked for redaction", () => {
  const answer = { secret: PLAIN_SECRET, otpauth_uri: `otpauth://totp/CFS:jane%40x.com?secret=${PLAIN_SECRET}&issuer=CFS` };
  assertEquals(TotpSetupResponseSchema.parse(answer), answer);
  assert(!TotpSetupResponseSchema.safeParse({ ...answer, secret: "GEZDGNBV" }).success);
  assert(!TotpSetupResponseSchema.safeParse({ ...answer, otpauth_uri: "https://x.com" }).success);
});

Deno.test("TotpStatusResponseSchema: says how many codes are left, and never carries one", () => {
  const on = { totp: { added_at: "2026-12-31T12:00:00.000-06:00", recovery_codes_left: 7 } };
  assertEquals(TotpStatusResponseSchema.parse(on), on);
  assertEquals(TotpStatusResponseSchema.parse({ totp: null }), { totp: null });
  assert(!TotpStatusResponseSchema.safeParse({ totp: { ...on.totp, secret: totp.secret } }).success);
});

Deno.test("RecoveryCodesResponseSchema: ten codes, as they are written down", () => {
  assertEquals(formatRecoveryCode("ABCDEFGHJKLMNPQR"), "ABCD-EFGH-JKLM-NPQR");
  const recovery_codes = Array.from({ length: 10 }, () => "ABCD-EFGH-JKLM-NPQR");
  assertEquals(RecoveryCodesResponseSchema.parse({ recovery_codes }), { recovery_codes });
  assert(!RecoveryCodesResponseSchema.safeParse({ recovery_codes: recovery_codes.slice(1) }).success);
});

Deno.test("ClearFactorsResponseSchema: a setup code for staff, null for a customer, and never left out", () => {
  for (const setup_code of ["ABCD-EFGH-JKLM-NPQR", null]) {
    assertEquals(ClearFactorsResponseSchema.parse({ success: true, setup_code }), { success: true, setup_code });
  }
  for (const bad of [{ success: true }, { success: true, setup_code: "" }, { success: true, setup_code: null, email: "x" }]) {
    assert(!ClearFactorsResponseSchema.safeParse(bad).success);
  }
});
