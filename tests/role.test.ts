import { assertEquals } from "@std/assert";
import { CreateRoleInput, RoleSchema, RoleSummarySchema, UpdateRoleInput } from "../src/schemas/role.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const role = (over: Record<string, unknown> = {}) => ({
  name: "customer",
  label: "Customer",
  permissions: ["webshopProducts.read", "orders.read@organization"],
  staff: false,
  created_at: mockTimestamp,
  updated_at: mockTimestamp,
  ...over,
});

function issuePaths(value: unknown): string[] {
  const r = RoleSchema.safeParse(value);
  return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
}

Deno.test("RoleSchema: a minimal customer role parses", () => {
  assertEquals(issuePaths(role()), []);
});

Deno.test("RoleSchema: `staff` is REQUIRED — a stored role without it is refused", () => {
  const { staff: _s, ...without } = role();
  assertEquals(issuePaths(without), ["staff"]);
});

Deno.test("RoleSchema: a staff role is global-only — an @organization permission is refused on it", () => {
  assertEquals(issuePaths(role({ staff: true })), ["permissions.1"]);
  assertEquals(issuePaths(role({ staff: true, permissions: ["orders.read"] })), [], "the bare permission is fine");
});

Deno.test("RoleSchema: a row-scoped alias's whole-index .search is staff-only", () => {
  for (const p of ["orders.search", "invoices.search", "fulfillment.search"]) {
    assertEquals(issuePaths(role({ permissions: [p] })), ["permissions.0"], p);
    assertEquals(issuePaths(role({ staff: true, permissions: [p] })), [], `${p} on a staff role`);
  }
  assertEquals(issuePaths(role({ permissions: ["products.search"] })), [], "a WHOLE index's .search is not staff-only");
});

Deno.test("RoleSchema: an entry the parser cannot place is NOT refused here (api-cloudrun#443)", () => {
  assertEquals(issuePaths(role({ permissions: ["no.such.permission", "products.search@organization"] })), []);
  assertEquals(issuePaths(role({ staff: true, permissions: ["no.such.permission"] })), []);
});

Deno.test("RoleSummarySchema carries staff", () => {
  assertEquals(RoleSummarySchema.safeParse({ name: "admin", label: "Admin", permissions: [], staff: true }).success, true);
  assertEquals(RoleSummarySchema.safeParse({ name: "admin", label: "Admin", permissions: [] }).success, false);
});

Deno.test("CreateRoleInput requires staff; UpdateRoleInput STRIPS it, so a role never changes sides", () => {
  const create = { name: "billing", label: "Billing", permissions: ["invoices.read@organization"] };
  assertEquals(CreateRoleInput.safeParse(create).success, false);
  assertEquals(CreateRoleInput.safeParse({ ...create, staff: false }).success, true);
  const update = UpdateRoleInput.safeParse({ label: "Billing", permissions: [], staff: true });
  assertEquals(update.success, true);
  if (update.success) assertEquals("staff" in update.data, false);
});

Deno.test("RoleSchema: `users.search` is staff-only — the index holds every login's email", () => {
  assertEquals(issuePaths(role({ permissions: ["users.search"] })), ["permissions.0"]);
  assertEquals(issuePaths(role({ staff: true, permissions: ["users.search"] })), []);
});
