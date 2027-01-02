import { assertEquals } from "@std/assert";
import {
  CreateOrganizationInput,
  OrganizationSchema,
  UpdateOrganizationInput,
} from "../src/schemas/organization.ts";
import { foldName, OrgPath, OrgPathNode } from "../src/schemas/mod.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const ts = { created_at: mockTimestamp, updated_at: mockTimestamp };

const validAddress = {
  city: "Chicago",
  country_name: "US",
  full: "123 Main St, Chicago, IL",
  name: "HQ",
  postcode: "60601",
  region: "IL",
  street: "123 Main St",
};

const actor = { uid: "testuser100000000000" };

/**
 * A MINIMAL VALID organization document, so every negative case below fails for
 * exactly the reason it names.
 *
 * ⚠️ Introduced when `uid_thread` became required (2026-08-23). The
 * "rejects additional properties" case below is the one that shows why: it
 * already omitted `emails`, `phones`, `contacts`, `query_by_contacts` and both
 * timestamps, so it rejected whether or not the extra key was there — the same
 * defect this file's `tax_profile` test had already been corrected for, still
 * live one test lower down.
 */
const validOrganization = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
  const doc = organizationFields(overrides);
  // Every arm below that renames the leaf would otherwise fail on invariant 16.
  const leaf = Array.isArray(doc.path) ? doc.path.at(-1) : undefined;
  return { name_key: foldName(leaf?.name ?? ""), ...doc };
};
const organizationFields = (overrides: Record<string, unknown>): Record<string, unknown> => ({
  uid: "testorg1000000000000",
  // ⚠️ **No `name` scalar, and the four tree fields stated.** The scalar was
  // removed and `path` made required (api-cloudrun#709), so this is what a
  // minimal valid organization now IS — a fixture carrying the old shape would
  // fail every arm below for the wrong reason.
  path: [{ uid: "testorg1000000000000", name: "Acme", level: "organization" }],
  query_by_path: ["testorg1000000000000"],
  uid_department_type: null,
  crms_id: 1,
  xero_id: null,
  emails: [],
  phones: [],
  billing_address: null,
  contacts: [],
  query_by_contacts: [],
  query_by_roles: [],
  individual: false,
  customer: true,
  supplier: false,
  uid_thread: "testthread0000000000",
  activity_at: ts.created_at,
  created_by: actor,
  updated_by: actor,
  ...ts,
  ...overrides,
});

Deno.test("OrganizationSchema validates a complete document", () => {
  const doc = validOrganization({
    // The name is the path node's, not a scalar override.
    path: [{ uid: "testorg1000000000000", name: "Acme Corp", level: "organization" }],
    crms_id: 100,
    xero_id: "00000000-0000-4000-8000-000000000001",
    emails: ["info@acme.com"],
    phones: ["+13125550142"],
    billing_address: validAddress,
    contacts: [{
      uid: "testc100000000000000",
      first_name: "John",
      // Present-and-null, never absent — required and nullable as of core#84.
      middle_name: null,
      last_name: null,
      pronunciation: null,
      name: "John",
      roles: ["admin"],
    }],
    query_by_contacts: ["testc100000000000000"],
    query_by_roles: ["admin"],
  });
  assertEquals(OrganizationSchema.safeParse(doc).success, true);
});

Deno.test("OrganizationSchema requires activity_at — tightened once both corpora were backfilled (api-cloudrun#979)", () => {
  const { activity_at: _omitted, ...without } = validOrganization();
  const result = OrganizationSchema.safeParse(without);
  assertEquals(result.success, false);
  assertEquals(result.error?.issues.some((i) => i.path[0] === "activity_at"), true, "the issue names activity_at");
  assertEquals(OrganizationSchema.safeParse(validOrganization({ activity_at: null })).success, false, "never nullable");
});

Deno.test("OrganizationSchema refuses the deleted dates and last_order keys", () => {
  assertEquals(OrganizationSchema.safeParse(validOrganization({ dates: { start: null, wrap: null } })).success, false);
  assertEquals(OrganizationSchema.safeParse(validOrganization({ last_order: null })).success, false);
});

Deno.test("OrganizationSchema rejects missing required fields", () => {
  assertEquals(OrganizationSchema.safeParse({ uid: "testorg1000000000000" }).success, false);
});

Deno.test("OrganizationSchema requires uid_thread — every organization is born with a thread", () => {
  // 291/291 prod and 313/313 dev carry the key (2026-08-23, `orderBy`
  // key-presence), and dev's 22 native extras carrying it is what makes this a
  // fact about `createOrganization` rather than about the CRMS ingest.
  const { uid_thread: _omitted, ...withoutThread } = validOrganization();
  assertEquals(OrganizationSchema.safeParse(withoutThread).success, false);
});

Deno.test("OrganizationSchema accepts null billing_address", () => {
  // `contacts` lost its `.default()` — the Typesense config declares it
  // required and a default never reaches the stored doc. See
  // `tests/typesense-parity.test.ts`.
  assertEquals(OrganizationSchema.safeParse(validOrganization({ billing_address: null })).success, true);
});

Deno.test("OrganizationSchema rejects ANY tax_profile — the field is gone (#596 item 3)", () => {
  // Was "rejects invalid tax_profile", asserting the member was validated.
  // The key itself no longer exists, so a VALID old member is refused exactly
  // like an invalid one — and asserting the valid one is what distinguishes
  // "the field was deleted" from "the field is still validated".
  // ⚠️ **A COMPLETE document, and that is the correction.** The arm this
  // replaces asserted only `success === false` against a fixture missing
  // `emails`, `phones`, `contacts`, `query_by_contacts` and the timestamps — so
  // it rejected whether or not `tax_profile` was there, and would have passed
  // against a schema that never validated the field at all. A one-sided
  // rejection assertion needs its positive half or it proves nothing.
  assertEquals(OrganizationSchema.safeParse(validOrganization()).success, true, "…without it, this parses");
  for (const value of ["tax_applied", "invalid"]) {
    assertEquals(
      OrganizationSchema.safeParse(validOrganization({ tax_profile: value })).success,
      false,
      `a stored ${value} is refused as an unknown key`,
    );
  }
});

Deno.test("OrganizationSchema rejects additional properties", () => {
  assertEquals(OrganizationSchema.safeParse(validOrganization({ bogus: true })).success, false);
});

Deno.test("CreateOrganizationInput accepts valid input", () => {
  const input = {
    uid: "testorg1000000000000",
    name: "Acme",
    billing_address: validAddress,
  };
  assertEquals(CreateOrganizationInput.safeParse(input).success, true);
});

Deno.test("UpdateOrganizationInput accepts partial update", () => {
  const input = { name: "New Name", version: 1 };
  assertEquals(UpdateOrganizationInput.safeParse(input).success, true);
});

// ─── The tree: the invariants that read ONE document ───────────────────
//
// 🔴 **Asserted DIRECTLY, and that is the point.** The rest of the tree guard is
// a fixed-point check — "`path` equals what the recompute produces" — which is
// defined in terms of the normalizer and can therefore only ever agree with it.
// Exactly that shape certified 79 provably-wrong item paths as clean,
// corpus-wide, for as long as `computeInvoiceItemPaths` had a hole in it.
//
// Each case plants ONE violation into an otherwise valid document, so none can
// pass because of a second, unrelated failure.

const ROOT_ID = "aaaaaaaaaaaaaaaaaaaa";
const PROJECT_ID = "bbbbbbbbbbbbbbbbbbbb";
const TYPE_ID = "dddddddddddddddddddd";
const SELF_ID = "testorg1000000000000";

const treeRoot = { uid: ROOT_ID, name: "Netflix Productions, LLC", level: "organization" };
const treeProject = { uid: PROJECT_ID, name: "Saturn Return", level: "project" };
const treeSelf = { uid: SELF_ID, name: "Locations", level: "department" };

/** A valid DEPARTMENT node, so each negative below differs from it by one field. */
const validTreeOrganization = (overrides: Record<string, unknown> = {}) =>
  validOrganization({
    path: [treeRoot, treeProject, treeSelf],
    query_by_path: [ROOT_ID, PROJECT_ID, SELF_ID],
      uid_department_type: TYPE_ID,
    ...overrides,
  });

// The two levels that MAY state a billing address, so invariant 11 has controls at the
// levels it must not reach. ⚠️ Each leaf carries SELF_ID
// rather than its own constant — `path` is self-inclusive (invariant 1), so a
// borrowed leaf uid fails on 1 and the control would pass for the wrong reason.
const namedProject = (overrides: Record<string, unknown> = {}) =>
  validOrganization({
    path: [treeRoot, { ...treeProject, uid: SELF_ID }],
    query_by_path: [ROOT_ID, SELF_ID],
      uid_department_type: null,
    ...overrides,
  });

/** A department directly under its organization, at the position a project also has. */
const directDepartment = (overrides: Record<string, unknown> = {}) =>
  validOrganization({
    path: [treeRoot, treeSelf],
    query_by_path: [ROOT_ID, SELF_ID],
    uid_department_type: TYPE_ID,
    ...overrides,
  });

const namedRoot = (overrides: Record<string, unknown> = {}) =>
  validOrganization({
    path: [{ ...treeRoot, uid: SELF_ID }],
    query_by_path: [SELF_ID],
      uid_department_type: null,
    ...overrides,
  });

Deno.test("OrganizationSchema accepts a complete department node", () => {
  const result = OrganizationSchema.safeParse(validTreeOrganization());
  assertEquals(result.success, true, JSON.stringify(result.error?.issues));
});

Deno.test("tree invariant 1 — path is SELF-INCLUSIVE, and nothing else defends that", () => {
  // `assertValidForWrite` / `assertValidPatch` read `doc.uid` and compare it to
  // `ref.id`; neither can see `path.at(-1).uid`. So `path` carries a second copy
  // of the document's own id that only this refinement guards.
  const doc = validTreeOrganization({ path: [treeRoot, treeProject, { ...treeSelf, uid: PROJECT_ID }] });
  assertEquals(OrganizationSchema.safeParse(doc).success, false);
});

/**
 * An address that STATES something — complete, because `Address` has no
 * `.default("")` any more (core#95 batch 3).
 *
 * ⭐ These three literals used to be `{ full: "…" }` alone, and the tightening is
 * what showed why {@link assertBillingIssue} asserts the issue PATH rather than
 * `success`. A one-key address is now refused for INCOMPLETENESS, at
 * `billing_address.city` and six siblings — which means `superRefine` never runs
 * and there is no `billing_address` issue at all. A bare `success === false`
 * would have gone green on a document refused for a reason the test is not about.
 */
const statedAddress = (full: string) => ({
  city: "",
  country_name: "",
  full,
  name: "",
  postcode: "",
  region: "",
  street: "",
});

/**
 * The document is refused, AND the reason is `billing_address`.
 *
 * 🔴 A bare `success === false` is satisfied by any failure at all, so it cannot
 * tell an arm that fired from an arm whose fixture drifted onto a different
 * invariant. Naming the issue path is what makes each negative here reachable
 * only through the arm it is written for.
 */
function assertBillingIssue(doc: Record<string, unknown>) {
  const result = OrganizationSchema.safeParse(doc);
  assertEquals(result.success, false, "expected the document to be refused");
  const paths = result.error?.issues.map((i) => i.path.join(".")) ?? [];
  assertEquals(
    paths.includes("billing_address"),
    true,
    `expected a billing_address issue, got [${paths.join(", ")}]`,
  );
}

Deno.test("tree invariant 11 — a DEPARTMENT inherits its billing address, it never states one", () => {
  // 🔴 The CONTRACT half of api-cloudrun#777, landing after the corpus half
  // (29 prod departments cleared 2026-09-04) and after manager stopped offering
  // the editor. Until it existed the corpus was clean and nothing kept it clean.
  const stated = statedAddress("5808 W Sunset Blvd, Los Angeles, CA, 90028, United States");

  // The positive: a department stating nothing is what all 29 prod departments
  // are now, and it must keep parsing.
  assertEquals(
    OrganizationSchema.safeParse(validTreeOrganization()).success,
    true,
    JSON.stringify(OrganizationSchema.safeParse(validTreeOrganization()).error?.issues),
  );

  // The negative — the shape `updateOrganization` accepted until this landed.
  //
  // ⭐ **Asserted on the ISSUE PATH, not on `success`.** A document differing
  // from the valid one by a single field can only fail for one reason, but
  // `success === false` cannot say which — and every negative in this file is
  // one edit away from failing on invariant 1 instead and passing for it.
  assertBillingIssue(validTreeOrganization({ billing_address: stated }));

  // The LEVEL, not the position: this one sits where a project does, and a project may state.
  assertBillingIssue(directDepartment({ billing_address: stated }));

  // ⚠️ And the ROOT keeps its own — the level that always states one. An arm
  // that fired here would take every customer's bill-to block with it.
  assertEquals(
    OrganizationSchema.safeParse(namedRoot({ billing_address: stated })).success,
    true,
    JSON.stringify(OrganizationSchema.safeParse(namedRoot({ billing_address: stated })).error?.issues),
  );
  assertEquals(
    OrganizationSchema.safeParse(namedProject({ billing_address: stated })).success,
    true,
  );
});

/** Refused, AND the issue names exactly `field` — see {@link assertBillingIssue}. */
function assertIssueAt(doc: Record<string, unknown>, field: string) {
  const result = OrganizationSchema.safeParse(doc);
  assertEquals(result.success, false, "expected the document to be refused");
  const paths = result.error?.issues.map((i) => i.path.join(".")) ?? [];
  assertEquals(paths.includes(field), true, `expected a ${field} issue, got [${paths.join(", ")}]`);
}

function assertParses(doc: Record<string, unknown>) {
  const result = OrganizationSchema.safeParse(doc);
  assertEquals(result.success, true, JSON.stringify(result.error?.issues));
}

Deno.test("tree invariant 12 — a DEPARTMENT states neither tax axis; it inherits both", () => {
  // The positive: what all 38 prod typed departments hold today.
  assertParses(validTreeOrganization({ jurisdiction_claim: null, tax_exempt: false }));
  assertParses(validTreeOrganization());

  assertIssueAt(validTreeOrganization({ jurisdiction_claim: "frankfort" }), "jurisdiction_claim");
  assertIssueAt(validTreeOrganization({ tax_exempt: true }), "tax_exempt");

  // The level, not the position.
  assertParses(directDepartment({ jurisdiction_claim: null, tax_exempt: false }));
  assertIssueAt(directDepartment({ jurisdiction_claim: "frankfort" }), "jurisdiction_claim");
  assertIssueAt(directDepartment({ tax_exempt: true }), "tax_exempt");

  // ⚠️ The controls: a root states both, and a named project may override the
  // claim and add an exemption. An arm reaching either takes every customer's tax.
  assertParses(namedRoot({ jurisdiction_claim: "frankfort", tax_exempt: true }));
  assertParses(namedProject({ jurisdiction_claim: "rantoul", tax_exempt: true }));
});

Deno.test("tree invariant 4 — query_by_path IS path.map(n => n.uid), order included", () => {
  assertEquals(
    OrganizationSchema.safeParse(validTreeOrganization({ query_by_path: [ROOT_ID, PROJECT_ID] })).success,
    false,
    "a short mirror",
  );
  assertEquals(
    OrganizationSchema.safeParse(validTreeOrganization({ query_by_path: [SELF_ID, PROJECT_ID, ROOT_ID] })).success,
    false,
    "the right uids in the wrong order — this is what makes it a MIRROR rather than a set",
  );
});

Deno.test("tree invariant 8 — uid_department_type is set on exactly the departments, wherever they hang", () => {
  assertParses(directDepartment());
  assertParses(validTreeOrganization());
  assertIssueAt(directDepartment({ uid_department_type: null }), "uid_department_type");
  assertIssueAt(validTreeOrganization({ uid_department_type: null }), "uid_department_type");
  assertIssueAt(namedProject({ uid_department_type: TYPE_ID }), "uid_department_type");
  assertIssueAt(namedRoot({ uid_department_type: TYPE_ID }), "uid_department_type");
});

// ─── The levels (`OrgPath`) ─────────────────────────────────────────────────

const at = (uid: string, level: string) => ({ uid, name: `Node ${uid[0]}`, level });
const A = ROOT_ID;
const B = PROJECT_ID;
const C = "cccccccccccccccccccc";
const D = "eeeeeeeeeeeeeeeeeeee";

const LEGAL_PATHS = [
  [at(A, "organization")],
  [at(A, "organization"), at(B, "project")],
  [at(A, "organization"), at(B, "department")],
  [at(A, "organization"), at(B, "project"), at(C, "department")],
];
/** Each with the entry its first issue must name. */
const ILLEGAL_PATHS: { label: string; path: ReturnType<typeof at>[]; issue: string }[] = [
  { label: "a project at the top", path: [at(A, "project")], issue: "0.level" },
  { label: "a department at the top", path: [at(A, "department")], issue: "0.level" },
  { label: "a department at the top of a longer path", path: [at(A, "department"), at(B, "project")], issue: "0.level" },
  { label: "an organization under an organization", path: [at(A, "organization"), at(B, "organization")], issue: "1.level" },
  { label: "a project under a project", path: [at(A, "organization"), at(B, "project"), at(C, "project")], issue: "2.level" },
  { label: "a project under a department", path: [at(A, "organization"), at(B, "department"), at(C, "project")], issue: "2.level" },
  { label: "a department under a department", path: [at(A, "organization"), at(B, "department"), at(C, "department")], issue: "2.level" },
  {
    label: "four entries",
    path: [at(A, "organization"), at(B, "project"), at(C, "department"), at(D, "department")],
    issue: "",
  },
];

Deno.test("OrgPath — accepts the four legal paths, and refuses each illegal one at the entry at fault", () => {
  for (const path of LEGAL_PATHS) {
    assertEquals(OrgPath.safeParse(path).success, true, path.map((n) => n.level).join(" / "));
  }
  for (const { label, path, issue } of ILLEGAL_PATHS) {
    const result = OrgPath.safeParse(path);
    assertEquals(result.success, false, label);
    assertEquals(result.error?.issues[0].path.join("."), issue, label);
  }
  assertEquals(OrgPath.safeParse([]).success, false, "an empty path names nobody");
});

Deno.test("OrgPathNode — an entry states a level, and refuses the retired `derived`", () => {
  const node = at(A, "organization");
  const { level: _level, ...unlevelled } = node;
  assertEquals(OrgPathNode.safeParse(node).success, true);
  assertEquals(OrgPathNode.safeParse(unlevelled).success, false);
  assertEquals(OrgPathNode.safeParse({ ...unlevelled, derived: false }).success, false);
  assertEquals(OrgPathNode.safeParse({ ...node, derived: false }).success, false);
  assertEquals(OrgPathNode.safeParse({ ...node, level: "season" }).success, false);
});

Deno.test("OrganizationSchema — an illegal path is refused, and so are the retired fields", () => {
  for (const { label, path } of ILLEGAL_PATHS) {
    const own = path[path.length - 1];
    const doc = validOrganization({
      uid: own.uid,
      path,
      query_by_path: path.map((n) => n.uid),
      uid_department_type: own.level === "department" ? TYPE_ID : null,
    });
    // A set: four entries break the length and the levels both.
    const refused = new Set(OrganizationSchema.safeParse(doc).error?.issues.map((i) => i.path[0]));
    assertEquals([...refused], ["path"], label);
  }
  assertEquals(OrganizationSchema.safeParse(validOrganization({ derived_from: null })).success, false);
  assertEquals(OrganizationSchema.safeParse(validOrganization({ description: "" })).success, false);
});

Deno.test("UpdateOrganizationInput — a client still sending `description` is not refused, and it is dropped", () => {
  const parsed = UpdateOrganizationInput.safeParse({ version: 1, description: "Season 1" });
  assertEquals(parsed.success, true);
  assertEquals("description" in (parsed.data ?? {}), false);
});

Deno.test("tree — crms_id is nullable, for the nodes that were never numbered", () => {
  assertEquals(OrganizationSchema.safeParse(validOrganization({ crms_id: null })).success, true);
  assertEquals(OrganizationSchema.safeParse(validOrganization({ crms_id: undefined })).success, false, "nullable, never optional");
});

Deno.test("invariant 16 — name_key is the fold of the node's OWN name, at every depth", () => {
  const keyOf = (name_key: string) =>
    OrganizationSchema.safeParse(validTreeOrganization({ name_key })).error?.issues.map((i) => i.path.join("."));
  assertEquals(keyOf("locations"), undefined);
  assertEquals(keyOf("netflix productions llc"), ["name_key"], "the root's name is not this node's");
});

Deno.test("CreateOrganizationInput carries uid_parent — the server derives path from the RESOLVED parent", () => {
  assertEquals(
    CreateOrganizationInput.safeParse({ uid: "testorg1000000000000", name: "Locations", uid_parent: PROJECT_ID, uid_department_type: TYPE_ID, billing_address: validAddress }).success,
    true,
  );
});

Deno.test("UpdateOrganizationInput distinguishes ABSENT from an explicit null uid_parent", () => {
  // Absent means "leave the parent alone"; `null` means "promote to a root".
  // Collapsing them is core#70's *"an optional value can be set but never
  // unset"* surface, which this model stays off.
  const absent = UpdateOrganizationInput.safeParse({ name: "New Name", version: 1 });
  assertEquals(absent.success, true);
  assertEquals("uid_parent" in (absent.data ?? {}), false);

  const explicitNull = UpdateOrganizationInput.safeParse({ uid_parent: null, version: 1 });
  assertEquals(explicitNull.success, true);
  assertEquals(explicitNull.data?.uid_parent, null);
});

Deno.test("activity_at — a Timestamp or ABSENT, never null, and never client-authored", () => {
  const ok = (doc: Record<string, unknown>) => OrganizationSchema.safeParse(doc).success;
  const ts = { seconds: 1_757_000_000, nanoseconds: 0, toMillis: () => 1_757_000_000_000, toDate: () => new Date(0) };
  assertEquals(ok(namedRoot({ activity_at: ts })), true, "a root carries one");
  assertEquals(ok(validTreeOrganization({ activity_at: ts })), true, "…and so does a department");
  assertEquals(ok(namedRoot()), true, "absent still parses — the expand third");
  assertEquals(ok(namedRoot({ activity_at: null })), false, "null is not a state this field has");
  assertEquals(ok(namedRoot({ activity_at: "2026-09-13T00:00:00.000-05:00" })), false, "an ISO string is not a Timestamp");

  // `z.object` strips unknown keys, so the claim is that the PARSED input has none.
  const create = CreateOrganizationInput.safeParse({ uid: SELF_ID, name: "Acme", billing_address: null, activity_at: ts });
  assertEquals(create.success, true);
  assertEquals("activity_at" in (create.data ?? {}), false);
  const update = UpdateOrganizationInput.safeParse({ version: 1, activity_at: ts });
  assertEquals(update.success, true);
  assertEquals("activity_at" in (update.data ?? {}), false);
  for (const key of ["active", "active_override"]) {
    assertEquals(ok(namedProject({ [key]: false })), false, `${key} is deleted — a strict schema refuses it`);
  }
});

// ── The merge link (api-cloudrun#978) ───────────────────────────────────────

Deno.test("OrganizationSchema accepts a TOMBSTONE — merged_to naming a head, with merged_from carried forward", () => {
  const doc = validOrganization({ merged_to: "testhead000000000000", merged_from: ["testloser00000000000"] });
  const result = OrganizationSchema.safeParse(doc);
  assertEquals(result.success, true, JSON.stringify(result.error?.issues));
  assertEquals(OrganizationSchema.safeParse(validOrganization()).success, true, "absent merged_to is a LIVE node — no backfill");
});

Deno.test("merge invariant 13 — a node is never its own head, nor in its own merged_from", () => {
  const self = validOrganization({ merged_to: "testorg1000000000000" });
  const r1 = OrganizationSchema.safeParse(self);
  assertEquals(r1.success, false);
  assertEquals(r1.error?.issues.map((i) => i.path.join(".")), ["merged_to"]);

  const listed = validOrganization({ merged_from: ["testloser00000000000", "testorg1000000000000"] });
  const r2 = OrganizationSchema.safeParse(listed);
  assertEquals(r2.success, false);
  assertEquals(r2.error?.issues.map((i) => i.path.join(".")), ["merged_from"]);
});

Deno.test("OrganizationSchema refuses a merged_to that is not a Firestore id, and an explicit null", () => {
  assertEquals(OrganizationSchema.safeParse(validOrganization({ merged_to: "not-an-id" })).success, false);
  // Optional, NOT nullable: "live" is spelled by absence only, so there is one
  // spelling for readers to test and `isOrgTombstone` is the one test.
  assertEquals(OrganizationSchema.safeParse(validOrganization({ merged_to: null })).success, false);
});

// ── Customer access (customer-access-scoping S3, S5) ────────────────────────

const roleRow = (roles: string[]) => ({
  uid: "testc100000000000000",
  first_name: "John",
  middle_name: null,
  last_name: null,
  pronunciation: null,
  name: "John",
  roles,
});

Deno.test("invariant 14 — query_by_roles is exactly the roles on contacts[].roles", () => {
  assertParses(validOrganization({ contacts: [roleRow(["customer"])], query_by_contacts: ["testc100000000000000"], query_by_roles: ["customer"] }));
  assertIssueAt(validOrganization({ contacts: [roleRow(["customer"])], query_by_contacts: ["testc100000000000000"] }), "query_by_roles");
  assertIssueAt(validOrganization({ query_by_roles: ["customer"] }), "query_by_roles");
});

Deno.test("S3 — a contact row's roles are RoleIds", () => {
  assertIssueAt(
    validOrganization({ contacts: [roleRow(["Not A Role"])], query_by_contacts: ["testc100000000000000"], query_by_roles: ["Not A Role"] }),
    "contacts.0.roles.0",
  );
});

Deno.test("invariant 15 — only a ROOT may be an individual", () => {
  assertParses(validOrganization({ individual: true }));
  assertIssueAt(validTreeOrganization({ individual: true }), "individual");
  assertIssueAt(namedProject({ individual: true }), "individual");
  assertIssueAt(directDepartment({ individual: true }), "individual");
  assertParses(validTreeOrganization({ individual: false }));
});

Deno.test("individual is REQUIRED", () => {
  const { individual: _i, ...without } = validOrganization();
  assertIssueAt(without, "individual");
});

// ── the marks: customer, supplier, both or neither ───────────────────

Deno.test("an organization is a customer, a supplier, both or neither, at every level", () => {
  for (const build of [validOrganization, namedProject, directDepartment, validTreeOrganization]) {
    for (const customer of [true, false]) {
      for (const supplier of [true, false]) assertParses(build({ customer, supplier }));
    }
  }
  // A person ordering for themselves may also be somebody CFS buys from.
  assertParses(validOrganization({ individual: true, supplier: true }));
});

Deno.test("both marks are REQUIRED and are booleans", () => {
  for (const mark of ["customer", "supplier"]) {
    const without = validOrganization();
    delete without[mark];
    assertIssueAt(without, mark);
    assertIssueAt(validOrganization({ [mark]: null }), mark);
  }
});

Deno.test("both inputs take the marks and need neither; one left out is not filled in", () => {
  const create = { uid: "testorg1000000000000", name: "Acme", billing_address: null };
  assertEquals(CreateOrganizationInput.parse({ ...create, supplier: true }).supplier, true);
  // The writer states `?? false`. A default here would say so for an update too.
  for (const parsed of [CreateOrganizationInput.parse(create), UpdateOrganizationInput.parse({ version: 1 })]) {
    assertEquals("customer" in parsed || "supplier" in parsed, false);
  }
  assertEquals(UpdateOrganizationInput.parse({ version: 1, customer: false }).customer, false);
  assertEquals(UpdateOrganizationInput.safeParse({ version: 1, customer: null }).success, false);
});
