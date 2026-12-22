/**
 * The connected app on an actor, and what a token may carry.
 */
import { assert, assertEquals } from "@std/assert";
import { ActorRef, ActorRefInput, McpOAuthCodeSchema, type McpOAuthPermissionEnd, McpOAuthTokenSchema } from "../src/schemas/mod.ts";
import { MovementSessionSchema } from "../src/schemas/movement-session.ts";
import { getTestDoc } from "../src/schemas/testing.ts";

const person = { uid: "u1", name: "Pat Example" };

Deno.test("ActorRef: a person alone, and a person through an app", () => {
  assert(ActorRef.safeParse(person).success);
  assert(ActorRef.safeParse({ ...person, client: { client_id: "mcp-1", name: "Claude" } }).success);
});

Deno.test("ActorRef: a half-filled or extended client is refused", () => {
  for (
    const client of [
      null,
      { client_id: "mcp-1" },
      { name: "Claude" },
      { client_id: "", name: "Claude" },
      { client_id: "mcp-1", name: "x".repeat(256) },
      { client_id: "mcp-1", name: "Claude", scope: "mcp:cfs" },
    ]
  ) {
    assertEquals(ActorRef.safeParse({ ...person, client }).success, false, JSON.stringify(client));
  }
});

Deno.test("McpOAuthToken: a token minted before these fields still parses", () => {
  const stored = {
    user_uid: "u1",
    client_id: "mcp-1",
    scope: "mcp:cfs",
    created_at: 1,
    expiresAt: { seconds: 1, nanoseconds: 0 },
  };
  assert(McpOAuthTokenSchema.safeParse(stored).success);
  // A permission that has since been retired must not make the token unreadable.
  assert(McpOAuthTokenSchema.safeParse({ ...stored, permissions: ["a.retired.permission"] }).success);
  assertEquals(McpOAuthTokenSchema.safeParse({ ...stored, resource: "not a url" }).success, false);
});

Deno.test("McpOAuthToken and McpOAuthCode: permission_ends is optional, and each entry is strict", () => {
  const token = {
    user_uid: "u1",
    client_id: "mcp-1",
    scope: "mcp:cfs",
    permissions: ["orders.update"],
    created_at: 1,
    expiresAt: { seconds: 1, nanoseconds: 0 },
  };
  const code = {
    ...token,
    redirect_uri: "https://example.com/callback",
    code_challenge: "challenge",
    code_challenge_method: "S256",
  };
  const end: McpOAuthPermissionEnd = { permission: "orders.update", ends_at: 1_800_000_000_000 };

  for (const [schema, stored] of [[McpOAuthTokenSchema, token], [McpOAuthCodeSchema, code]] as const) {
    const issues = (entry: unknown) =>
      schema.safeParse({ ...stored, permission_ends: [entry] }).error?.issues.map((i) => [i.code, i.path]);

    assertEquals(schema.parse(stored).permission_ends, undefined);
    assertEquals(schema.parse({ ...stored, permission_ends: [end] }).permission_ends, [end]);
    // A permission that has since been retired must not make the token unreadable.
    assertEquals(issues({ ...end, permission: "a.retired.permission" }), undefined);

    assertEquals(issues({ ...end, extra: 1 }), [["unrecognized_keys", ["permission_ends", 0]]]);
    assertEquals(issues({ ...end, ends_at: "2026-12-22" }), [["invalid_type", ["permission_ends", 0, "ends_at"]]]);
    assertEquals(issues({ permission: end.permission }), [["invalid_type", ["permission_ends", 0, "ends_at"]]]);
  }
});

Deno.test("ActorRef: the name is optional, and still accepted while stored documents carry one", () => {
  assert(ActorRef.safeParse({ uid: "u1" }).success);
  assert(ActorRef.safeParse(person).success);
  assertEquals(ActorRef.safeParse({ uid: "u1", name: "" }).success, false);
  assertEquals(ActorRef.safeParse({ uid: "u1", email: "a@b.co" }).success, false);
});

Deno.test("ActorRefInput: a name and any unknown key are dropped, never refused", () => {
  // A queued payload that does not parse is dropped with a 200, so a refusal here
  // would lose a void that waited in the queue.
  assertEquals(
    ActorRefInput.parse({ ...person, extra: 1, client: { client_id: "mcp-1", name: "Claude", scope: "x" } }),
    { uid: "u1", client: { client_id: "mcp-1", name: "Claude" } },
  );
  assertEquals(ActorRefInput.parse({ uid: "u1" }), { uid: "u1" });
  assertEquals(ActorRefInput.safeParse({ name: "Pat Example" }).success, false);
});

Deno.test("MovementSession: the session names who did it, and carries no client", () => {
  const session = getTestDoc(MovementSessionSchema);
  const parse = (created_by: unknown) => MovementSessionSchema.safeParse({ ...session, created_by }).success;
  assertEquals(parse({ uid: "migration-bot", name: "Migration Bot" }), true);
  assertEquals(parse({ uid: "migration-bot" }), false);
  assertEquals(parse({ ...person, client: { client_id: "mcp-1", name: "Claude" } }), false);
});
