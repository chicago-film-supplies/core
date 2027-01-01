import { assertEquals } from "@std/assert";
import { MAX_PREVIEW_ORGANIZATIONS, SessionSchema } from "../src/schemas/session.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

Deno.test("SessionSchema validates a complete session document", () => {
  const result = SessionSchema.safeParse({
    uid: "a".repeat(64),
    user_id: "testuser100000000000",
    anonymous: false,
    expiresAt: mockTimestamp,
    created_at: 1700000000000,
    user_agent: "Mozilla/5.0",
  });
  assertEquals(result.success, true);
});

Deno.test("SessionSchema validates an anonymous session", () => {
  const result = SessionSchema.safeParse({
    uid: "b".repeat(64),
    user_id: "",
    anonymous: true,
    expiresAt: mockTimestamp,
    created_at: 1700000000000,
    user_agent: "",
  });
  assertEquals(result.success, true);
});

Deno.test("SessionSchema rejects session ID with wrong length", () => {
  const result = SessionSchema.safeParse({
    uid: "tooshort",
    user_id: "testuser100000000000",
    anonymous: false,
    expiresAt: mockTimestamp,
    created_at: 1700000000000,
    user_agent: "Mozilla/5.0",
  });
  assertEquals(result.success, false);
});

Deno.test("SessionSchema rejects a raw 40-character session token as its id", () => {
  const result = SessionSchema.safeParse({
    uid: "a".repeat(40),
    user_id: "testuser100000000000",
    anonymous: false,
    expiresAt: mockTimestamp,
    created_at: 1700000000000,
    user_agent: "Mozilla/5.0",
  });
  assertEquals(result.success, false);
});

Deno.test("SessionSchema rejects missing required fields", () => {
  const result = SessionSchema.safeParse({ uid: "a".repeat(64) });
  assertEquals(result.success, false);
});

Deno.test("SessionSchema rejects additional properties", () => {
  const result = SessionSchema.safeParse({
    uid: "a".repeat(64),
    user_id: "testuser100000000000",
    anonymous: false,
    expiresAt: mockTimestamp,
    created_at: 1700000000000,
    user_agent: "Mozilla/5.0",
    extraField: "not allowed",
  });
  assertEquals(result.success, false);
});

Deno.test("SessionSchema rejects non-number created_at", () => {
  const result = SessionSchema.safeParse({
    uid: "a".repeat(64),
    user_id: "testuser100000000000",
    anonymous: false,
    expiresAt: mockTimestamp,
    created_at: "not a number",
    user_agent: "Mozilla/5.0",
  });
  assertEquals(result.success, false);
});

Deno.test("SessionSchema: `method` may be missing, and only a known way to sign in is accepted", () => {
  const stored = {
    uid: "a".repeat(64),
    user_id: "testuser100000000000",
    anonymous: false,
    expiresAt: mockTimestamp,
    created_at: 1700000000000,
    user_agent: "Mozilla/5.0",
  };
  assertEquals(SessionSchema.parse(stored), stored);
  assertEquals(SessionSchema.parse({ ...stored, method: "password" }).method, "password");
  for (const method of ["passkey", "totp", "recovery_code"]) {
    assertEquals<unknown>(SessionSchema.parse({ ...stored, method }).method, method);
  }
  for (const method of ["sms", "", null]) {
    assertEquals(SessionSchema.safeParse({ ...stored, method }).success, false, String(method));
  }
});

Deno.test("SessionSchema: a preview may name organizations and a contact, by document id and up to the cap", () => {
  const stored = {
    uid: "a".repeat(64),
    user_id: "testuser100000000000",
    anonymous: false,
    expiresAt: mockTimestamp,
    created_at: 1700000000000,
    user_agent: "Mozilla/5.0",
    preview_role: "customer",
  };
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `org${String(i).padStart(17, "0")}`);
  const named = { ...stored, uid_preview_organizations: ids(MAX_PREVIEW_ORGANIZATIONS), uid_preview_contact: ids(1)[0] };
  assertEquals(SessionSchema.parse(named), named);
  for (const uid_preview_organizations of [[], ids(MAX_PREVIEW_ORGANIZATIONS + 1), ["projectA"]]) {
    assertEquals(SessionSchema.safeParse({ ...stored, uid_preview_organizations }).success, false);
  }
  assertEquals(SessionSchema.safeParse({ ...stored, uid_preview_contact: null }).success, false);
});
