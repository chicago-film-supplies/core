import { assertEquals } from "@std/assert";
import { CreateUserInput, UpdateUserInput, UserSchema } from "../src/schemas/user.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const base = {
  uid: "testuser100000000000",
  email: "test@example.com",
  kind: "user",
  first_name: "Alex",
  // Present-and-null, never absent — required and nullable as of core#84.
  middle_name: null,
  last_name: null,
  pronunciation: null,
  name: "Alex",
  email_verified: false,
  role_history: [],
  organization_roles: [],
  query_by_roles: [],
  prefs_firestore: {},
  prefs_typesense: {},
  created_at: mockTimestamp,
  updated_at: mockTimestamp,
};

Deno.test("UserSchema validates a complete user document", () => {
  const result = UserSchema.safeParse({
    ...base,
    last_name: "Hughes",
    uid_contact: "testcontact100000000",
  });
  assertEquals(result.success, true);
});

Deno.test("UserSchema requires last_name PRESENT — `null` is how a user has none", () => {
  // core#84: present-and-null, never absent. Both halves, so this asserts the
  // rule rather than "parses for some reason".
  assertEquals(UserSchema.safeParse(base).success, true);
  const { last_name: _omitted, ...withoutLast } = base;
  assertEquals(UserSchema.safeParse(withoutLast).success, false);
});

Deno.test("UserSchema rejects missing required fields", () => {
  const result = UserSchema.safeParse({ uid: "testuser100000000000" });
  assertEquals(result.success, false);
});

Deno.test("UserSchema rejects missing first_name", () => {
  const { first_name: _, ...rest } = base;
  const result = UserSchema.safeParse(rest);
  assertEquals(result.success, false);
});

Deno.test("UserSchema rejects invalid email", () => {
  const result = UserSchema.safeParse({ ...base, email: "not-an-email" });
  assertEquals(result.success, false);
});

Deno.test("UserSchema refuses a password_hash: it lives in user-credentials", () => {
  const result = UserSchema.safeParse({ ...base, password_hash: "$argon2id$v=19$abc" });
  assertEquals(result.success, false);
});

Deno.test("UserSchema requires email_verified", () => {
  // Was `.default(false)`. A default makes the parse pass without putting the
  // field in the stored doc (`validateBeforeWrite` writes the RAW object), and
  // the `users` Typesense config declares it required — so the doc could never
  // index. See `tests/typesense-parity.test.ts`.
  const { email_verified: _, ...rest } = base;
  assertEquals(UserSchema.safeParse(rest).success, false);

  const result = UserSchema.safeParse({ ...rest, email_verified: false });
  assertEquals(result.success, true);
  if (result.success) {
    assertEquals(result.data.email_verified, false);
  }
});

Deno.test("UserSchema rejects additional properties", () => {
  const result = UserSchema.safeParse({ ...base, extraField: "not allowed" });
  assertEquals(result.success, false);
});

Deno.test("UserSchema rejects old preference field names", () => {
  for (const old of ["tablePreferences", "columnPreferences", "filterPreferences"]) {
    const result = UserSchema.safeParse({ ...base, [old]: {} });
    assertEquals(result.success, false, `should reject "${old}"`);
  }
});

Deno.test("UserSchema rejects old uid_customer field", () => {
  const result = UserSchema.safeParse({ ...base, uid_customer: "testcontact100000000" });
  assertEquals(result.success, false);
});

Deno.test("UserSchema accepts prefs_firestore", () => {
  const result = UserSchema.safeParse({
    ...base,
    prefs_firestore: {
      orders: {
        columns: ["number", "status"],
        filters: { status: ["active"] },
        sort: { column: "number", direction: "desc" },
      },
    },
  });
  assertEquals(result.success, true);
});

Deno.test("UserSchema accepts prefs_typesense", () => {
  const result = UserSchema.safeParse({
    ...base,
    prefs_typesense: {
      bookings: {
        columns: ["number", "name"],
        filters: { status: [] },
        sort: { column: "number", direction: "desc" },
      },
    },
  });
  assertEquals(result.success, true);
});

Deno.test("CreateUserInput accepts a full valid payload", () => {
  const result = CreateUserInput.safeParse({
    email: "new@example.com",
    first_name: "New",
    last_name: "User",
    password: "supersecret",
    roles: ["admin"],
    uid_contact: "testcontact100000000",
  });
  assertEquals(result.success, true);
});

Deno.test("CreateUserInput accepts minimal payload", () => {
  const result = CreateUserInput.safeParse({
    email: "new@example.com",
    first_name: "New",
    password: "supersecret",
  });
  assertEquals(result.success, true);
});

Deno.test("CreateUserInput rejects short password", () => {
  const result = CreateUserInput.safeParse({
    email: "new@example.com",
    first_name: "New",
    password: "short",
  });
  assertEquals(result.success, false);
});

Deno.test("UpdateUserInput validates prefs-only payload", () => {
  const valid = UpdateUserInput.safeParse({
    version: 0,
    prefs_firestore: {
      orders: {
        columns: ["number"],
        filters: {},
        sort: { column: "number", direction: "asc" },
      },
    },
  });
  assertEquals(valid.success, true);
});

Deno.test("UpdateUserInput accepts name fields", () => {
  const valid = UpdateUserInput.safeParse({
    version: 0,
    first_name: "Jane",
    last_name: "Doe",
  });
  assertEquals(valid.success, true);
});

Deno.test("UpdateUserInput requires version", () => {
  const result = UpdateUserInput.safeParse({
    prefs_typesense: {
      bookings: {
        columns: ["number"],
        filters: {},
        sort: { column: "number", direction: "desc" },
      },
    },
  });
  assertEquals(result.success, false);
});

Deno.test("UpdateUserInput strips unknown fields", () => {
  const result = UpdateUserInput.safeParse({
    version: 1,
    password_hash: "should-be-stripped",
    roles: ["admin"],
  });
  assertEquals(result.success, true);
  if (result.success) {
    assertEquals("password_hash" in result.data, false);
    assertEquals("roles" in result.data, false);
  }
});

Deno.test("UserSchema defaults version to 0", () => {
  const result = UserSchema.safeParse(base);
  assertEquals(result.success, true);
  if (result.success) {
    assertEquals(result.data.version, 0);
  }
});

Deno.test("UserSchema accepts middle_name and pronunciation", () => {
  const result = UserSchema.safeParse({
    ...base,
    middle_name: "Quincy",
    last_name: "Hughes",
    pronunciation: "AL-iks HYOOZ",
  });
  assertEquals(result.success, true);
});

Deno.test("UserSchema rejects empty middle_name", () => {
  const result = UserSchema.safeParse({ ...base, middle_name: "" });
  assertEquals(result.success, false);
});

Deno.test("UserSchema rejects pronunciation longer than 100 chars", () => {
  const result = UserSchema.safeParse({ ...base, pronunciation: "x".repeat(101) });
  assertEquals(result.success, false);
});

Deno.test("CreateUserInput accepts middle_name and pronunciation", () => {
  const result = CreateUserInput.safeParse({
    email: "test@example.com",
    first_name: "Alex",
    middle_name: "Quincy",
    last_name: "Hughes",
    pronunciation: "AL-iks",
    password: "supersecret",
  });
  assertEquals(result.success, true);
});

Deno.test("UpdateUserInput accepts middle_name only", () => {
  const result = UpdateUserInput.safeParse({ middle_name: "Quincy", version: 3 });
  assertEquals(result.success, true);
});

Deno.test("UpdateUserInput accepts pronunciation only", () => {
  const result = UpdateUserInput.safeParse({ pronunciation: "AL-iks", version: 3 });
  assertEquals(result.success, true);
});

Deno.test("UserSchema: kind is required, github_login optional, and a stated one is checked", () => {
  for (const kind of ["user", "integration", "script"]) {
    assertEquals(UserSchema.safeParse({ ...base, kind }).success, true, kind);
  }
  assertEquals(UserSchema.safeParse({ ...base, kind: "bot" }).success, false);
  const { kind: _kind, ...kindless } = base;
  assertEquals(UserSchema.safeParse(kindless).error?.issues.map((i) => i.path), [["kind"]]);
  assertEquals(UserSchema.safeParse({ ...base, github_login: "some-login1" }).success, true);
  for (const github_login of ["", "-lead", "has space", "github:some-login", "a".repeat(40)]) {
    assertEquals(UserSchema.safeParse({ ...base, github_login }).success, false, github_login);
  }
});

Deno.test("UserSchema: a bot parses with a `.invalid` address and a global role", () => {
  const start = "2026-12-21T09:00:00.000-06:00";
  const result = UserSchema.safeParse({
    ...base,
    kind: "integration",
    email: "xero@bots.invalid",
    roles: ["bot-xero"],
    role_history: [{ role: "bot-xero", uid_organization: null, start, end: null }],
    query_by_roles: ["bot-xero"],
  });
  assertEquals(result.error?.issues ?? [], []);
});

Deno.test("UserSchema: a bot holds no contact and no organization role; a person may", () => {
  const linked = { uid_contact: "testcontact100000000" };
  const node = "testorg1000000000000";
  const start = "2026-12-21T09:00:00.000-06:00";
  const atNode = {
    role_history: [{ role: "customer", uid_organization: node, start, end: null }],
    organization_roles: [{ role: "customer", uid_organizations: [node] }],
    query_by_roles: ["customer"],
  };
  const paths = (over: Record<string, unknown>) =>
    UserSchema.safeParse({ ...base, ...over }).error?.issues.map((i) => i.path.join(".")) ?? [];
  for (const kind of ["integration", "script"]) {
    assertEquals(paths({ kind, ...linked }), ["uid_contact"], kind);
    assertEquals(paths({ kind, ...atNode }), ["organization_roles"], kind);
    assertEquals(paths({ kind, uid_contact: null }), [], kind);
  }
  assertEquals(paths({ kind: "user", ...linked, ...atNode }), []);
});

Deno.test("UpdateUserInput cannot name kind or github_login", () => {
  const parsed = UpdateUserInput.parse({ version: 1, kind: "script", github_login: "some-login" });
  assertEquals("kind" in parsed || "github_login" in parsed, false);
});

Deno.test("UserSchema: `webauthn_user_id` and `shared` may be missing, and no input sets them", () => {
  const webauthn_user_id = "a".repeat(43);
  assertEquals(UserSchema.safeParse({ ...base, webauthn_user_id, shared: true }).success, true);
  for (const bad of ["short", "a".repeat(87), "a".repeat(42) + "=", null]) {
    assertEquals(UserSchema.safeParse({ ...base, webauthn_user_id: bad }).success, false, String(bad));
  }
  const update = UpdateUserInput.parse({ version: 0, webauthn_user_id, shared: false });
  assertEquals(update, { version: 0 });
  const create = CreateUserInput.parse({ email: "a@b.co", first_name: "A", password: "Abc12345", webauthn_user_id, shared: true });
  assertEquals(Object.keys(create).sort(), ["email", "first_name", "password"]);
});
