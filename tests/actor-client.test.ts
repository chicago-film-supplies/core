/**
 * The connected app on an actor, and what a token may carry.
 */
import { assert, assertEquals } from "@std/assert";
import type { z } from "zod";
import {
  ActorRef,
  ActorRefInput,
  CommentSchema,
  FeedActor,
  McpOAuthCodeSchema,
  type McpOAuthPermissionEnd,
  McpOAuthTokenSchema,
  TagSchema,
  UnitSchema,
} from "../src/schemas/mod.ts";
import { MovementSessionSchema } from "../src/schemas/movement-session.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { fid } from "./helpers/ids.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const PAT = fid("pat");
const person = { uid: PAT };
const NAMED = { uid: PAT, name: "Pat Example" };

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

Deno.test("ActorRef: a name is refused, and so is any other key", () => {
  const refused = (value: unknown) => {
    const r = ActorRef.safeParse(value);
    return r.error?.issues.map((i) => (i.code === "unrecognized_keys" ? i.keys : i.code));
  };
  assertEquals(refused(NAMED), [["name"]]);
  assertEquals(refused({ ...person, email: "a@b.co" }), [["email"]]);
});

Deno.test("an actor's uid is a user's document id, and no label", () => {
  for (const uid of ["", "migration-bot", "github:octocat", "test-user"]) {
    assertEquals(ActorRef.safeParse({ uid }).error?.issues.map((i) => i.path), [["uid"]], uid);
    assertEquals(FeedActor.safeParse({ kind: "script", uid, uid_contact: null }).error?.issues.map((i) => i.path), [["uid"]], uid);
  }
  assert(FeedActor.safeParse({ kind: "script", uid: PAT, uid_contact: null }).success);
});

Deno.test("a stored actor's name is refused wherever the actor sits: a field, an array and a map", () => {
  const tag = getTestDoc(TagSchema, {}, { now: mockTimestamp });
  const unit = getTestDoc(UnitSchema, {
    uid: "unit-3000",
    number: 3000,
    serial_number: null,
    status: "active",
    serial_history: [{
      serial_number: null,
      start: "2026-10-03T09:00:00.000-05:00",
      end: null,
      reason: "initial",
      uid_movement: null,
      supplier: null,
      notes: "",
      changed_by: person,
    }],
  }, { now: mockTimestamp });
  const comment = getTestDoc(CommentSchema, {}, { now: mockTimestamp });

  // One field differs between the two documents each case parses.
  const cases: [string, z.ZodType, (actor: unknown) => unknown, string][] = [
    ["field", TagSchema, (actor) => ({ ...tag, created_by: actor }), "created_by"],
    ["array", UnitSchema, (actor) => ({ ...unit, serial_history: [{ ...unit.serial_history[0], changed_by: actor }] }), "serial_history.0.changed_by"],
    ["map", CommentSchema, (actor) => ({ ...comment, reactions: { "👍": { u1: actor } } }), "reactions.👍.u1"],
  ];
  for (const [label, schema, build, path] of cases) {
    assertEquals(schema.safeParse(build(person)).error?.issues, undefined, `${label}: accepted without a name`);
    assertEquals(schema.safeParse(build(NAMED)).error?.issues.map((i) => i.path.join(".")), [path], label);
  }
});

Deno.test("ActorRefInput: a name and any unknown key are dropped, never refused", () => {
  // A queued payload that does not parse is dropped with a 200, so a refusal here
  // would lose a void that waited in the queue.
  assertEquals(
    ActorRefInput.parse({ ...NAMED, extra: 1, client: { client_id: "mcp-1", name: "Claude", scope: "x" } }),
    { uid: PAT, client: { client_id: "mcp-1", name: "Claude" } },
  );
  assertEquals(ActorRefInput.parse(person), person);
  assertEquals(ActorRefInput.safeParse({ name: "Pat Example" }).success, false);
});

Deno.test("MovementSession: the session names who did it, and carries no client", () => {
  const session = getTestDoc(MovementSessionSchema);
  const parse = (created_by: unknown) => MovementSessionSchema.safeParse({ ...session, created_by }).success;
  assertEquals(parse(NAMED), true);
  assertEquals(parse(person), false);
  assertEquals(parse({ ...NAMED, uid: "migration-bot" }), false);
  assertEquals(parse({ ...NAMED, client: { client_id: "mcp-1", name: "Claude" } }), false);
});
