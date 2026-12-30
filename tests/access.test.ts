import { assertEquals, assertThrows } from "@std/assert";
import {
  formatRolePermission,
  isMachinePermission,
  isOrganizationPermission,
  isPermission,
  MACHINE_PERMISSIONS,
  ORGANIZATION_PERMISSIONS,
  type OrganizationPermission,
  organizationScopedPermission,
  parseRolePermission,
  type Permission,
  PERMISSIONS,
} from "../src/schemas/permissions.ts";
import {
  type AccessibleTo,
  canAccess,
  EMPTY_ACCESS,
  encodeAccessibleTo,
  encodeReaderScope,
  type ReaderScope,
} from "../src/utils/access.ts";

// ─── parseRolePermission ──────────────────────────────────────────────────────

Deno.test("parseRolePermission: every cataloged permission parses bare as global, and round-trips", () => {
  for (const permission of PERMISSIONS) {
    const parsed = parseRolePermission(permission);
    assertEquals(parsed, { scope: "global", permission });
    assertEquals(formatRolePermission(parsed!), permission);
  }
});

Deno.test("parseRolePermission: every node permission parses suffixed as organization, and round-trips", () => {
  for (const permission of ORGANIZATION_PERMISSIONS) {
    const encoded = organizationScopedPermission(permission);
    assertEquals(encoded, `${permission}@organization`);
    const parsed = parseRolePermission(encoded);
    assertEquals(parsed, { scope: "organization", permission });
    assertEquals(formatRolePermission(parsed!), encoded);
  }
});

Deno.test("parseRolePermission: a suffix on a permission that does nothing at a node is refused", () => {
  const nodeSet = new Set<string>(ORGANIZATION_PERMISSIONS);
  const others = PERMISSIONS.filter((p) => !nodeSet.has(p));
  assertEquals(others.length > 0, true);
  for (const permission of others) assertEquals(parseRolePermission(`${permission}@organization`), null, permission);
});

Deno.test("parseRolePermission: a grant may be held at a node, a role DEFINITION never", () => {
  // Phase 2b: a customer admin grants and removes roles at their nodes, but
  // role definitions are staff-only — an edit reaches every holder everywhere.
  for (const p of ["roleGrants.read", "roleGrants.create", "roleGrants.delete"] as const) {
    assertEquals(parseRolePermission(`${p}@organization`), { scope: "organization", permission: p });
  }
  for (const p of ["roles.create", "roles.read", "roles.update", "roles.delete"]) {
    assertEquals(parseRolePermission(`${p}@organization`), null, p);
  }
});

Deno.test("parseRolePermission: anything it cannot place is null, never the bare half", () => {
  for (
    const value of [
      "",
      "@",
      "orders.read@",
      "@organization",
      "orders.read@*",
      "orders.read@Organization",
      "orders.read@organization@organization",
      "orders.read@node",
      "orders.reed",
      "orders.reed@organization",
      "orders.read ",
      " orders.read@organization",
    ]
  ) {
    assertEquals(parseRolePermission(value), null, JSON.stringify(value));
  }
});

Deno.test("ORGANIZATION_PERMISSIONS is a subset of the catalog with no repeats", () => {
  const catalog = new Set<string>(PERMISSIONS);
  for (const p of ORGANIZATION_PERMISSIONS) assertEquals(catalog.has(p), true, p);
  assertEquals(new Set(ORGANIZATION_PERMISSIONS).size, ORGANIZATION_PERMISSIONS.length);
});

Deno.test("MACHINE_PERMISSIONS is a subset of the catalog with no repeats, and none is held at a node", () => {
  const catalog = new Set<string>(PERMISSIONS);
  for (const p of MACHINE_PERMISSIONS) {
    assertEquals(catalog.has(p), true, p);
    assertEquals(isMachinePermission(p), true, p);
    assertEquals(isOrganizationPermission(p), false, p);
    assertEquals(parseRolePermission(`${p}@organization`), null, p);
  }
  assertEquals(new Set(MACHINE_PERMISSIONS).size, MACHINE_PERMISSIONS.length);
});

Deno.test("a machine-only delete sits in a namespace people use, and no person may hold it", () => {
  for (const p of ["bookings.delete", "threads.delete", "destinations.delete"]) assertEquals(isMachinePermission(p), true, p);
  for (const p of ["cards.delete", "bookings.update", "destinations.update"]) assertEquals(isMachinePermission(p), false, p);
});

Deno.test("the permissions that covered several collections are gone", () => {
  for (const p of ["projections.update", "orders.reprice", "syncState.update", "templates.syncComments"]) {
    assertEquals(isPermission(p), false, p);
  }
});

Deno.test("a void or an account setting is not machine-only: a person may hold it", () => {
  for (const p of ["invoices.void", "bills.void", "chartOfAccounts.update", "orders.read", "xero.read"]) {
    assertEquals(isPermission(p), true, p);
    assertEquals(isMachinePermission(p), false, p);
  }
});

// ─── accessible_to ───────────────────────────────────────────────────────────

const P2 = "P2xxxxxxxxxxxxxxxxxx";
const P3 = "P3xxxxxxxxxxxxxxxxxx";
const C9 = "C9xxxxxxxxxxxxxxxxxx";

Deno.test("encodeAccessibleTo: the plan's order row", () => {
  const order: AccessibleTo = { global: ["orders.read"], nodes: { "orders.read": [P2] }, contacts: [C9] };
  assertEquals(encodeAccessibleTo(order), [`contact@${C9}`, "orders.read@*", `orders.read@${P2}`]);
});

Deno.test("encodeAccessibleTo: empty means hidden — [] matches no reader", () => {
  assertEquals(encodeAccessibleTo(EMPTY_ACCESS), []);
  const everything: ReaderScope = {
    global: [...PERMISSIONS],
    nodes: Object.fromEntries(ORGANIZATION_PERMISSIONS.map((p) => [p, [P2, P3]])),
    contact: C9,
  };
  assertEquals(canAccess(EMPTY_ACCESS, everything), false);
});

Deno.test("a node grant never reaches another node, and a node grant is not a global one", () => {
  const order: AccessibleTo = { global: ["orders.read"], nodes: { "orders.read": [P2] }, contacts: [] };
  const atP3: ReaderScope = { global: [], nodes: { "orders.read": [P3] }, contact: null };
  const atP2InvoicesOnly: ReaderScope = { global: [], nodes: { "invoices.read": [P2] }, contact: null };
  const atP2: ReaderScope = { global: [], nodes: { "orders.read": [P2] }, contact: null };
  assertEquals(canAccess(order, atP3), false);
  assertEquals(canAccess(order, atP2InvoicesOnly), false);
  assertEquals(canAccess(order, atP2), true);
  // A reader holding orders.read at P2 does NOT match a staff-only document readable globally.
  const staffOnly: AccessibleTo = { global: ["orders.read"], nodes: {}, contacts: [] };
  assertEquals(canAccess(staffOnly, atP2), false);
  assertEquals(encodeReaderScope(atP2).includes("orders.read@*"), false);
});

Deno.test("encoders refuse a uid that would collide with another value", () => {
  for (const bad of ["", "*@x", "a`b", "a,b"]) {
    assertThrows(() => encodeAccessibleTo({ global: [], nodes: { "orders.read": [bad] }, contacts: [] }));
    assertThrows(() => encodeReaderScope({ global: [], nodes: {}, contact: bad }));
  }
});

Deno.test("encoders refuse a node entry for a permission that cannot be held at a node", () => {
  const nodes = { "products.read": [P2] };
  // @ts-expect-error products.read is not an organization permission
  assertThrows(() => encodeAccessibleTo({ global: [], nodes, contacts: [] }));
});

/** Deterministic PRNG, so a failure reproduces. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

Deno.test("canAccess agrees with matching the two encodings, over every permission and node kind", () => {
  const rand = rng(20261214);
  const pick = <T>(xs: readonly T[], p: number): T[] => xs.filter(() => rand() < p);
  const perms: readonly Permission[] = ["orders.read", "fulfillment.read", "invoices.read", "users.invite", "products.read"];
  const nodePerms: readonly OrganizationPermission[] = ORGANIZATION_PERMISSIONS;
  const uids = ["N1xxxxxxxxxxxxxxxxxx", "N2xxxxxxxxxxxxxxxxxx", "N3xxxxxxxxxxxxxxxxxx"];
  const contacts = ["Caxxxxxxxxxxxxxxxxxx", "Cbxxxxxxxxxxxxxxxxxx"];
  const nodesOf = (): AccessibleTo["nodes"] =>
    Object.fromEntries(pick(nodePerms, 0.4).map((p) => [p, pick(uids, 0.4)]));
  let positives = 0;
  const N = 20_000;
  for (let i = 0; i < N; i++) {
    const access: AccessibleTo = { global: pick(perms, 0.2), nodes: nodesOf(), contacts: pick(contacts, 0.3) };
    const scope: ReaderScope = {
      global: pick(perms, 0.15),
      nodes: nodesOf(),
      contact: rand() < 0.5 ? contacts[Math.floor(rand() * contacts.length)] : null,
    };
    const docValues = new Set(encodeAccessibleTo(access));
    const matched = encodeReaderScope(scope).some((v) => docValues.has(v));
    assertEquals(canAccess(access, scope), matched, JSON.stringify({ access, scope }));
    if (matched) positives++;
  }
  // Both arms must be exercised, or agreement is vacuous.
  assertEquals(positives > N / 10 && positives < (N * 9) / 10, true, `positives ${positives} of ${N}`);
});
