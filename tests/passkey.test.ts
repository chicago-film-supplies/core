import { assert, assertEquals } from "@std/assert";
import {
  FinishPasskeyRegistrationInput,
  FinishPasskeySignInInput,
  MAX_PASSKEYS,
  type Passkey,
  PasskeySchema,
  PasskeysResponseSchema,
  schemas,
  UpdatePasskeyInput,
} from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { mockTimestamp, STAMPS } from "./helpers/timestamp.ts";

const passkey: Passkey = {
  uid: "0123456789abcdef".repeat(4),
  user_id: "testuser100000000000",
  credential_id: "AbC-_123",
  public_key: "pQECAyYgASFYIA",
  counter: 0,
  transports: ["internal", "hybrid"],
  backed_up: true,
  rp_id: "chicagofilmsupplies.com",
  name: "Mac",
  last_used_at: null,
  ...STAMPS,
};

/** The path of every issue, dotted. */
function issuePaths(result: { error?: { issues: { path: PropertyKey[] }[] } }): string[] {
  return (result.error?.issues ?? []).map((i) => i.path.join("."));
}

Deno.test("PasskeySchema: a passkey parses, used or not, and getTestDoc builds one", () => {
  for (const doc of [passkey, { ...passkey, last_used_at: mockTimestamp, counter: 7, transports: [] }]) {
    assertEquals(PasskeySchema.parse(doc), doc);
  }
  assertEquals(getTestDoc(PasskeySchema, { name: "Phone" }, { now: mockTimestamp }).name, "Phone");
});

Deno.test("PasskeySchema: each field is checked", () => {
  const cases: [string, unknown][] = [
    ["uid", passkey.credential_id],
    ["user_id", ""],
    ["credential_id", "has+slash/"],
    ["credential_id", "a".repeat(1365)],
    ["public_key", ""],
    ["counter", -1],
    ["rp_id", ""],
    ["name", ""],
    ["name", "x".repeat(51)],
  ];
  for (const [field, value] of cases) {
    const result = PasskeySchema.safeParse({ ...passkey, [field]: value });
    assert(!result.success, field);
    assertEquals([...new Set(issuePaths(result).map((p) => p.split(".")[0]))], [field]);
  }
  assert(!PasskeySchema.safeParse({ ...passkey, challenge: "x" }).success, "an unknown field is refused");
});

Deno.test("passkeys is registered, so a write to it is validated", () => {
  assertEquals(schemas["passkeys"], PasskeySchema);
  assertEquals(MAX_PASSKEYS, 10);
});

Deno.test("PasskeysResponseSchema: a row never carries the key", () => {
  const row = { uid: passkey.uid, name: "Mac", backed_up: true, created_at: "2026-12-31T12:00:00.000-06:00", last_used_at: null };
  assertEquals(PasskeysResponseSchema.parse({ passkeys: [row] }), { passkeys: [row] });
  for (const key of ["credential_id", "public_key", "counter"]) {
    assert(!PasskeysResponseSchema.safeParse({ passkeys: [{ ...row, [key]: "x" }] }).success, key);
  }
});

// What `@simplewebauthn/browser` 14.x posts, with the keys the server does not read.
const registration = {
  id: "AbC-_123",
  rawId: "AbC-_123",
  type: "public-key",
  authenticatorAttachment: "platform",
  clientExtensionResults: { credProps: { rk: true } },
  response: {
    clientDataJSON: "eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIn0",
    attestationObject: "o2NmbXRkbm9uZQ",
    transports: ["internal", "something-new"],
    publicKeyAlgorithm: -7,
    publicKey: "MFkw",
    authenticatorData: "SZYN",
  },
};
const assertion = {
  id: "AbC-_123",
  rawId: "AbC-_123",
  type: "public-key",
  authenticatorAttachment: "platform",
  clientExtensionResults: {},
  response: { clientDataJSON: "eyJ0", authenticatorData: "SZYN", signature: "MEUC", userHandle: "aGFuZGxl" },
};

Deno.test("FinishPasskeyRegistrationInput: keeps what the server verifies, strips the rest, trims the name", () => {
  assertEquals(FinishPasskeyRegistrationInput.parse({ name: " My Mac ", response: registration }), {
    name: "My Mac",
    response: {
      id: "AbC-_123",
      rawId: "AbC-_123",
      type: "public-key",
      clientExtensionResults: { credProps: { rk: true } },
      response: {
        clientDataJSON: registration.response.clientDataJSON,
        attestationObject: registration.response.attestationObject,
        transports: ["internal", "something-new"],
      },
    },
  });
});

Deno.test("FinishPasskeySignInInput: keeps the user handle, which may be absent", () => {
  const { authenticatorAttachment: _, ...kept } = assertion;
  assertEquals<unknown>(FinishPasskeySignInInput.parse({ response: assertion }), { response: kept });
  const { userHandle: _handle, ...response } = assertion.response;
  assert(FinishPasskeySignInInput.safeParse({ response: { ...assertion, response } }).success);
});

Deno.test("the two answers are not interchangeable, and each field is checked", () => {
  assert(!FinishPasskeySignInInput.safeParse({ response: registration }).success);
  assert(!FinishPasskeyRegistrationInput.safeParse({ name: "Mac", response: assertion }).success);
  const wrong = (change: object) => issuePaths(FinishPasskeySignInInput.safeParse({ response: { ...assertion, ...change } }));
  assertEquals(wrong({ type: "password" }), ["response.type"]);
  assertEquals(wrong({ id: "a b" }), ["response.id"]);
  assertEquals(wrong({ response: { ...assertion.response, signature: "" } }), ["response.response.signature"]);
});

Deno.test("a passkey's name is asked for, and kept short", () => {
  for (const name of ["", "   ", "x".repeat(51)]) {
    assertEquals(issuePaths(UpdatePasskeyInput.safeParse({ name })), ["name"], JSON.stringify(name));
  }
  assertEquals(UpdatePasskeyInput.parse({ name: "Phone " }), { name: "Phone" });
});
