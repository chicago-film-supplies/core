/**
 * The connected app on an actor, and what a token may carry.
 */
import { assert, assertEquals } from "@std/assert";
import { ActorRef, McpOAuthTokenSchema } from "../src/schemas/mod.ts";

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
