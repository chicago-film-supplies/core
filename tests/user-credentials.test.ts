import { assertEquals } from "@std/assert";
import { UserCredentialsSchema } from "../src/schemas/user-credentials.ts";
import { schemas } from "../src/schemas/mod.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const base = {
  uid: "testuser100000000000",
  password_hash: "$argon2id$v=19$m=19456,t=2,p=1$abc$def",
  created_at: mockTimestamp,
  updated_at: mockTimestamp,
};

Deno.test("UserCredentialsSchema validates a complete document", () => {
  assertEquals(UserCredentialsSchema.safeParse(base).success, true);
});

Deno.test("UserCredentialsSchema rejects an empty hash and an unknown field", () => {
  assertEquals(UserCredentialsSchema.safeParse({ ...base, password_hash: "" }).success, false);
  assertEquals(UserCredentialsSchema.safeParse({ ...base, email: "a@example.com" }).success, false);
});

Deno.test("user-credentials is registered, so a write to it is validated", () => {
  assertEquals(schemas["user-credentials"], UserCredentialsSchema);
});
