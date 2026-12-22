import { assertEquals } from "@std/assert";
import { roleHistoryIssues, type RoleWindowType, UserSchema } from "../src/schemas/user.ts";
import { computeRoleChange, renameRoleInHistory } from "../src/utils/role-history.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const T0 = "2026-01-05T09:00:00.000-06:00";
const T1 = "2026-03-02T10:00:00.000-06:00";
const T2 = "2026-06-01T08:30:00.000-05:00";
const T3 = "2026-09-01T08:30:00.000-05:00";
const N1 = "testorgnode100000000";
const N2 = "testorgnode200000000";

const user = (over: Record<string, unknown> = {}) => ({
  uid: "testuser100000000000",
  email: "a@example.com",
  kind: "user",
  first_name: "A",
  middle_name: null,
  last_name: null,
  pronunciation: null,
  name: "A",
  email_verified: true,
  roles: Array<string>(),
  role_history: Array<RoleWindowType>(),
  organization_roles: Array<{ role: string; uid_organizations: string[] }>(),
  query_by_roles: Array<string>(),
  prefs_firestore: {},
  prefs_typesense: {},
  created_at: mockTimestamp,
  updated_at: mockTimestamp,
  ...over,
});

const paths = (value: unknown): string[] => {
  const r = UserSchema.safeParse(value);
  return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
};

const w = (role: string, node: string | null, start: string, end: string | null = null): RoleWindowType => ({
  role,
  uid_organization: node,
  start,
  end,
});

// ── The refine, one arm at a time, against a valid control ───────────────────

const valid = user({
  roles: ["admin"],
  role_history: [w("warehouse", null, T0, T1), w("admin", null, T1), w("customer", N1, T1)],
  organization_roles: [{ role: "customer", uid_organizations: [N1] }],
  query_by_roles: ["admin", "customer", "warehouse"],
});

Deno.test("UserSchema: a history with a closed spell, an open global and an open node role parses", () => {
  assertEquals(paths(valid), []);
});

Deno.test("UserSchema: role_history, organization_roles and query_by_roles are REQUIRED", () => {
  for (const key of ["role_history", "organization_roles", "query_by_roles"] as const) {
    const { [key]: _gone, ...without } = valid;
    assertEquals(paths(without).includes(key), true, key);
  }
});

Deno.test("UserSchema: roles must be exactly the open global windows", () => {
  assertEquals(paths({ ...valid, roles: ["admin", "warehouse"] }), ["roles"]);
  assertEquals(paths({ ...valid, roles: [] }), ["roles"]);
});

Deno.test("UserSchema: organization_roles must be exactly the open node windows", () => {
  assertEquals(paths({ ...valid, organization_roles: [] }), ["organization_roles"]);
  assertEquals(
    paths({ ...valid, organization_roles: [{ role: "customer", uid_organizations: [N1, N2] }] }),
    ["organization_roles"],
  );
});

Deno.test("UserSchema: a role appears in ONE organization_roles entry, a node once per role", () => {
  const twice = {
    ...valid,
    role_history: [...valid.role_history, w("customer", N2, T1)],
    organization_roles: [{ role: "customer", uid_organizations: [N1] }, { role: "customer", uid_organizations: [N2] }],
  };
  assertEquals(paths(twice), ["organization_roles.1.role"]);
  assertEquals(
    paths({ ...valid, organization_roles: [{ role: "customer", uid_organizations: [N1, N1] }] }),
    ["organization_roles.0.uid_organizations"],
  );
});

Deno.test("UserSchema: at most five node roles (the rules' lookup budget)", () => {
  const six = ["a", "b", "c", "d", "e", "f"];
  const value = user({
    role_history: six.map((r) => w(r, N1, T0)),
    organization_roles: six.map((r) => ({ role: r, uid_organizations: [N1] })),
    query_by_roles: six,
  });
  assertEquals(paths(value), ["organization_roles"]);
});

Deno.test("UserSchema: windows end after they start, never overlap, and only the last is open", () => {
  const base = { roles: [], query_by_roles: ["admin"] };
  assertEquals(paths(user({ ...base, role_history: [w("admin", null, T1, T1)] })), ["role_history.0.end"]);
  assertEquals(
    paths(user({ ...base, roles: ["admin"], role_history: [w("admin", null, T0), w("admin", null, T1)] })),
    ["role_history.0.end"],
  );
  assertEquals(
    paths(user({ ...base, role_history: [w("admin", null, T0, T2), w("admin", null, T1, T2)] })),
    ["role_history.1.start"],
  );
  assertEquals(
    paths(user({ ...base, role_history: [w("admin", null, T1, T2), w("admin", null, T0, T1)] })),
    ["role_history.1.start"],
  );
  // A gap is allowed, and so is a spell that starts exactly where the last ended.
  assertEquals(paths(user({ ...base, role_history: [w("admin", null, T0, T1), w("admin", null, T1, T2)] })), []);
});

Deno.test("UserSchema: the same role at two nodes, or globally and at a node, are independent spells", () => {
  const value = user({
    roles: ["customer"],
    role_history: [w("customer", null, T0), w("customer", N1, T0), w("customer", N2, T0)],
    organization_roles: [{ role: "customer", uid_organizations: [N1, N2] }],
    query_by_roles: ["customer"],
  });
  assertEquals(paths(value), []);
});

Deno.test("UserSchema: query_by_roles is every role in the history, closed spells included", () => {
  assertEquals(paths({ ...valid, query_by_roles: ["admin", "customer"] }), ["query_by_roles"]);
  assertEquals(paths({ ...valid, query_by_roles: ["admin", "customer", "warehouse", "warehouse"] }), ["query_by_roles"]);
});

Deno.test("UserSchema: times compare as instants, not strings — the same instant in two offsets", () => {
  // 15:00Z written two ways; a string compare calls the -05:00 one LATER.
  const a = "2026-06-01T10:00:00.000-05:00";
  const b = "2026-06-01T09:00:00.000-06:00";
  assertEquals(roleHistoryIssues({ roles: [], organization_roles: [], query_by_roles: ["admin"], role_history: [w("admin", null, T0, a), w("admin", null, b, T3)] }), []);
});

// ── The helper ───────────────────────────────────────────────────────────────

Deno.test("computeRoleChange: creation opens one window per role at now", () => {
  const out = computeRoleChange(undefined, { roles: ["authenticated"], organization_roles: [] }, T0);
  assertEquals(out, {
    roles: ["authenticated"],
    role_history: [w("authenticated", null, T0)],
    organization_roles: Array<{ role: string; uid_organizations: string[] }>(),
    query_by_roles: ["authenticated"],
  });
});

Deno.test("computeRoleChange: a removed role closes at now, a kept one is untouched, an added one opens", () => {
  const start = computeRoleChange(undefined, { roles: ["warehouse", "authenticated"], organization_roles: [] }, T0);
  const out = computeRoleChange(start.role_history, { roles: ["authenticated", "admin"], organization_roles: [] }, T1);
  assertEquals(out.role_history, [
    w("warehouse", null, T0, T1),
    w("authenticated", null, T0),
    w("admin", null, T1),
  ]);
  assertEquals(out.query_by_roles, ["admin", "authenticated", "warehouse"]);
});

Deno.test("computeRoleChange: a spell removed at the instant it opened is dropped, never zero-length", () => {
  const added = computeRoleChange(undefined, { roles: ["admin"], organization_roles: [] }, T1);
  const removed = computeRoleChange(added.role_history, { roles: [], organization_roles: [] }, T1);
  assertEquals(removed.role_history, []);
  assertEquals(removed.query_by_roles, []);
});

Deno.test("computeRoleChange: node grants are per node; dropping one node closes only that spell", () => {
  const a = computeRoleChange(undefined, {
    roles: ["customer"],
    organization_roles: [{ role: "customer", uid_organizations: [N1, N2] }],
  }, T0);
  const b = computeRoleChange(a.role_history, {
    roles: ["customer"],
    organization_roles: [{ role: "customer", uid_organizations: [N2] }],
  }, T1);
  assertEquals(b.role_history, [w("customer", null, T0), w("customer", N1, T0, T1), w("customer", N2, T0)]);
  assertEquals(b.organization_roles, [{ role: "customer", uid_organizations: [N2] }]);
});

Deno.test("computeRoleChange: deletion closes every open spell", () => {
  const a = computeRoleChange(undefined, {
    roles: ["admin"],
    organization_roles: [{ role: "customer", uid_organizations: [N1] }],
  }, T0);
  const out = computeRoleChange(a.role_history, { roles: [], organization_roles: [] }, T1);
  assertEquals(out.role_history.every((x) => x.end === T1), true);
  assertEquals(out.roles, []);
  assertEquals(out.organization_roles, []);
});

Deno.test("renameRoleInHistory: one role keeps one name across its whole history", () => {
  const a = computeRoleChange(undefined, {
    roles: ["ops"],
    organization_roles: [{ role: "ops", uid_organizations: [N1] }],
  }, T0);
  const closed = computeRoleChange(a.role_history, { roles: [], organization_roles: [] }, T1);
  const reopened = computeRoleChange(closed.role_history, { roles: ["ops"], organization_roles: [] }, T2);
  const renamed = renameRoleInHistory(reopened, "ops", "operations");
  assertEquals(renamed.role_history.map((x) => x.role), ["operations", "operations", "operations"]);
  assertEquals(renamed.roles, ["operations"]);
  assertEquals(renamed.query_by_roles, ["operations"]);
  assertEquals(roleHistoryIssues(renamed), []);
});

/** Deterministic PRNG, so a failing sweep reproduces. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

Deno.test("computeRoleChange: never produces a history the schema refine refuses (random sweep)", () => {
  const rand = rng(20261215);
  const ROLES = ["admin", "warehouse", "customer", "customer-admin", "agent", "authenticated"];
  const NODES = [N1, N2, "testorgnode300000000"];
  const pick = <T>(xs: readonly T[]) => xs.filter(() => rand() < 0.4);
  let failures = 0;
  for (let run = 0; run < 2_000; run++) {
    let state = computeRoleChange(undefined, { roles: pick(ROLES), organization_roles: [] }, T0);
    let t = Date.parse(T0);
    for (let step = 0; step < 8; step++) {
      // Sometimes the SAME instant twice, so the zero-length arm is exercised.
      if (rand() < 0.7) t += Math.floor(rand() * 86_400_000);
      const now = new Date(t).toISOString();
      const nodeRoles = pick(ROLES.slice(2, 4)).map((role) => ({ role, uid_organizations: pick(NODES) }));
      state = computeRoleChange(state.role_history, { roles: pick(ROLES), organization_roles: nodeRoles }, now);
      if (roleHistoryIssues(state).length > 0) failures++;
    }
  }
  assertEquals(failures, 0);
});
