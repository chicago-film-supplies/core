import { assertEquals, assertThrows } from "@std/assert";

/** A real 20-char Firestore id — `FirestoreId` rejects anything else, and a
 * fixture that fails on the uid makes a "rejects a bad name" test pass for the
 * wrong reason. */
const ORG_ID = "x0fdH2hFqKY9HsOsEmi4";
import {
  assertOrgAncestorsComplete,
  buildOrganizationSnapshot,
  clearedOrganizationMarks,
  composeOrgName,
  computeOrganizationNode,
  isOrganizationDormant,
  isOrgTombstone,
  ORGANIZATION_DORMANT_AFTER_DAYS,
  organizationActivityMs,
  organizationDormantCutoffMs,
  inheritsFromParent,
  isOrgDepartment,
  isOrgRoot,
  organizationContactRow,
  organizationNodeFields,
  OrganizationTreeError,
  orgChildren,
  orgDescendants,
  orgLevel,
  orgOwnName,
  orgParentLevels,
  orgParentUid,
  orgRootUid,
  orgScopeUids,
  orgSlots,
  rehangOrgPath,
  renameInOrgPath,
  resolveBillingAddress,
  resolveTaxAxes,
  sameOrgPath,
  siblingCollisions,
  toOrgAncestorFacts,
  validateMergeLinks,
  validateOrganizationTree,
} from "../src/utils/organizations.ts";
import {
  DocumentOrganizationSnapshot,
  type Organization,
  OrganizationContact,
  type OrganizationMergePreview,
  OrganizationSchema,
  type OrgLevel,
  type OrgPathNodeType,
  SIDE_OF_COLLECTION,
} from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const ORG_OWN_NAME = "Kenwood TV Productions Inc";
/** The slice of an organization the snapshot builder reads. */
type OrgFixture = Pick<Organization, "uid" | "path" | "crms_id" | "jurisdiction_claim" | "tax_exempt" | "xero_id" | "billing_address" >;
type OrgTreeFixture = OrgFixture & Pick<Organization, "query_by_path" | "uid_department_type">;
const ORG: OrgTreeFixture = {
  uid: ORG_ID,
  // ⚠️ **A `path`, and no `name` scalar** — the same lesson this fixture's own
  // note below records, applied to itself. The scalar was removed and `path`
  // made required (api-cloudrun#709), so an organization carrying the one and
  // not the other is no longer a document the corpus could hold.
  path: [{ uid: ORG_ID, name: ORG_OWN_NAME, level: "organization" }],
  query_by_path: [ORG_ID],
  uid_department_type: null,
  crms_id: 4321,
  // 🔴 **The axes, not the enum — and the fixture had to move for the
  // assertions to mean anything.** It carried `tax_profile: "tax_frankfort"`
  // and neither axis, which was a plausible document while the enum was the
  // source of truth and is an IMPOSSIBLE one now. api-cloudrun's `seedOrg`
  // taught this exactly: an organization fixture that is not a plausible
  // document leaves the arm meant to catch a defect with nothing to fire on.
  jurisdiction_claim: "frankfort",
  tax_exempt: false,
  xero_id: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  billing_address: {
    city: "Frankfort",
    country_name: "United States",
    full: "19900 S Harlem Avenue, Frankfort, IL, 60423, United States",
    name: "",
    postcode: "60423",
    region: "IL",
    street: "19900 S Harlem Avenue",
  },
};

Deno.test("buildOrganizationSnapshot carries the AXES, and no longer the enum", () => {
  // The assertion this replaces read `.tax_profile === "tax_frankfort"` — the
  // field #486 was missing from three of four hand-rolled literals. The axes
  // now carry that same fact and carry it BETTER: `tax_frankfort` welded a
  // jurisdiction to an exemption slot, and these two say each separately.
  const snapshot = buildOrganizationSnapshot(ORG, new Map());
  assertEquals(snapshot.jurisdiction_claim, "frankfort");
  assertEquals(snapshot.tax_exempt, false);
  // 🔴 The half that makes this a real assertion: the key is ABSENT, not
  // undefined-valued. Firestore stores a present-but-undefined key as null on
  // some paths and drops it on others, and `scripts/migrate-drop-tax-profile.ts`
  // would then be racing a writer that keeps putting it back.
  assertEquals("tax_profile" in snapshot, false);
});

Deno.test("buildOrganizationSnapshot FREEZES the chain, not just its composed text", () => {
  // 🔴 **The arm that was missing for the field's whole life.** `path` was
  // declared on the snapshot, argued for at length, and emitted by NOTHING —
  // its backfill ran and was deleted without the writer ever being opened, so
  // documents accrued pathless at ~5/day. Nothing failed, because nothing
  // asked.
  //
  // ⭐ Asserted DIRECTLY against the organization's own chain rather than
  // against `composeOrgName(snapshot.path)`, which would be a fixed point: it
  // is defined in terms of the same input and can only ever agree. The whole
  // point of storing the chain beside the text is that the text cannot be
  // grouped on, joined on, or parsed back — so the test has to read the
  // structure.
  const snapshot = buildOrganizationSnapshot(ORG, new Map());
  assertEquals(snapshot.path, ORG.path);
  assertEquals(snapshot.path?.at(-1)?.uid, ORG_ID);
  // ⭐ **And the composed scalar is NOT emitted — asserted positively, on the
  // KEY rather than the value.** This assertion used to read
  // `snapshot.name === composeOrgName(ORG.path)`; deleting it outright would
  // have rested the new behaviour on nothing, and a writer that "helpfully"
  // restored the line would pass. `in` rather than `=== undefined` because
  // Firestore treats an absent key and a present-but-undefined one differently
  // — and `validateBeforeWrite`'s `scanForUndefined` rejects the latter.
  assertEquals("name" in snapshot, false);
});

Deno.test("buildOrganizationSnapshot produces a snapshot the shared schema accepts", () => {
  // The union taken on `name` and `billing_address` has to admit what the
  // builder emits, or the three writers that call it fail `validateBeforeWrite`
  // at runtime rather than here.
  // Acceptance, not round-trip equality: `Address`'s `.default("")` fields
  // materialize on parse, and `validateBeforeWrite` discards the parsed output
  // anyway — so asserting the output equals the input would only be asserting
  // which keys carry a default.
  const snapshot = buildOrganizationSnapshot(ORG, new Map());
  assertEquals(DocumentOrganizationSnapshot.safeParse(snapshot).success, true);
});

Deno.test("buildOrganizationSnapshot: falsy crms_id/xero_id/billing_address become null", () => {
  const bare = buildOrganizationSnapshot({
    ...ORG,
    crms_id: 0,
    xero_id: "",
    billing_address: null,
  }, new Map());
  // `|| null`, matching every call site it replaces — a `crms_id` of 0 is not a
  // CRMS id, and Firestore stores an absent xero_id as null rather than "".
  assertEquals(bare.crms_id, null);
  assertEquals(bare.xero_id, null);
  assertEquals(bare.billing_address, null);
});

Deno.test("buildOrganizationSnapshot: overrides win, for the CRMS member_id case", () => {
  // The CRMS opportunity webhook stamps the snapshot's `crms_id` from the
  // opportunity payload's `member_id`, not from the org document — that is the
  // one field the four writers legitimately disagree on, so it is a parameter
  // rather than a reason to keep a fourth hand-written literal.
  const snapshot = buildOrganizationSnapshot(ORG, new Map(), { crms_id: 9999 });
  assertEquals(snapshot.crms_id, 9999);
  // A depth-1 node composes to its own segment — which is the name the
  // OVERRIDES could still put back, so the assertion is that they did not.
  assertEquals(composeOrgName(snapshot.path), ORG_OWN_NAME);
  assertEquals("name" in snapshot, false);
  assertEquals(snapshot.jurisdiction_claim, "frankfort");
});

/**
 * A MINIMAL-VALID snapshot — every required field and nothing else.
 *
 * ⚠️ **Its existence is the point.** Each negative test below spreads it and
 * breaks exactly one thing, so the assertion stays about that thing. Built by
 * hand from the fixtures instead, a later tightening makes every one of them
 * fail for a second reason and pass **vacuously** — the test still reports
 * `success === false` while no longer testing its own subject. `path` became
 * required in core#77 and would have done exactly that to all three.
 */
const MINIMAL_SNAPSHOT = {
  uid: ORG_ID,
  path: [{ uid: ORG_ID, name: "A", level: "organization" as const }],
  xero_id: null,
};

Deno.test("the shared snapshot admits both a present and an absent billing_address", () => {
  // Order had it `.optional()`, invoice + credit note required with an explicit
  // stored `null`. Merging to either side alone makes existing documents of the
  // other unwritable, so both must parse.
  const base = MINIMAL_SNAPSHOT;
  assertEquals(DocumentOrganizationSnapshot.safeParse(base).success, true);
  assertEquals(
    DocumentOrganizationSnapshot.safeParse({ ...base, billing_address: null }).success,
    true,
  );
});

Deno.test("the shared snapshot now REFUSES a name — the contract third of its removal", () => {
  // 🔴 **This assertion has now been inverted TWICE, and the sequence is the
  // expand/migrate/contract argument written as tests.** It began as *"rejects
  // an out-of-bounds name"* (the merge of three hand-written literals took the
  // bounded side), became *"admits an ABSENT name"* at `beta.306`, and is now
  // the refusal — a `z.strictObject` rejects the undeclared key outright.
  //
  // ⚠️ **The middle step is the one that made this safe**, and deleting it from
  // the record would make the removal look like a two-step. Every order/invoice
  // write validates the FULL document, so *required* and *deleted* have disjoint
  // accepted sets: the corpus had to be emptied while BOTH parsed.
  assertEquals(
    DocumentOrganizationSnapshot.safeParse({ ...MINIMAL_SNAPSHOT, name: "A" }).success,
    false,
  );
  // …and the nameless shape is the only one now.
  assertEquals(DocumentOrganizationSnapshot.safeParse(MINIMAL_SNAPSHOT).success, true);
  // The label comes from the chain, which is the whole point of the removal.
  assertEquals(composeOrgName(MINIMAL_SNAPSHOT.path), "A");
});

Deno.test("the shared snapshot REFUSES a chain that ends somewhere else — api-cloudrun#775", () => {
  // The #1010 shape: `uid` names one organization, the frozen chain describes
  // another's tree. It parsed, wrote and audited clean for four days because
  // the two were independent fields and nothing compared them.
  //
  // ⭐ Direct, not a fixed point — the assertion consults `uid`, which
  // `composeOrgName(path)` cannot produce. Every other guard in this campaign
  // compares a stored value against something derived from `path` alone.
  const otherOrg = "cccccccccccccccccccc";
  assertEquals(
    DocumentOrganizationSnapshot.safeParse({
      ...MINIMAL_SNAPSHOT,
      path: [{ uid: otherOrg, name: "Someone Else", level: "organization" }],
    }).success,
    false,
  );
  // …and a DEEPER chain is judged on its leaf, not on membership: an ancestor
  // carrying the uid is not the same fact as the chain ending there.
  assertEquals(
    DocumentOrganizationSnapshot.safeParse({
      ...MINIMAL_SNAPSHOT,
      path: [
        { uid: ORG_ID, name: "A", level: "organization" },
        { uid: otherOrg, name: "Someone Else", level: "project" },
      ],
    }).success,
    false,
  );
  // A snapshot naming NO organization is exempt — `uid` is `.nullable()`, so
  // there is no id for the leaf to equal. Dev holds 155 of these
  // (api-cloudrun#774); prod holds none.
  assertEquals(
    DocumentOrganizationSnapshot.safeParse({ ...MINIMAL_SNAPSHOT, uid: null }).success,
    true,
  );
});

Deno.test("the shared snapshot now REFUSES a tax_profile — api-cloudrun#596 item 3", () => {
  // 🔴 **This assertion has been inverted THREE times, and the sequence is the
  // whole expand/migrate/contract argument written as tests.**
  //
  //   before #489  — absent ADMITTED  (the field was arriving, optional)
  //   #489         — absent REFUSED   (contract: it became required)
  //   #596 expand  — absent ADMITTED  (it is leaving, optional again)
  //   #596 contract— present REFUSED  (this arm)
  //
  // Every one of those flips is forced by the same fact: this is a
  // `z.strictObject` and every write validates the FULL document, so two schema
  // versions have DISJOINT accepted sets whichever direction the field moves. A
  // required field refuses documents lacking it; a DELETED field refuses
  // documents still carrying it.
  //
  // ⚠️ Which is why the middle step was gated on PROD, not on this repo:
  // storage was emptied (2,317 documents, 2026-08-22) only once the deployed
  // API ran the optional schema. Reaching this state before that would have
  // refused every order write, the CRMS opportunity webhook included, whose
  // failures are silent drops.
  const clean = DocumentOrganizationSnapshot.safeParse(MINIMAL_SNAPSHOT);
  assertEquals(clean.success, true, "a snapshot without the field is the only shape now");

  // 🔴 The half that makes this the CONTRACT rather than a restatement: a
  // snapshot still carrying the key is REFUSED, and refused because the key is
  // unknown rather than because its value is wrong — so a valid old member is
  // rejected exactly like an invalid one.
  for (const value of ["tax_applied", "tax_frankfort", "tax_narnia"]) {
    assertEquals(
      // Spread from the minimal-valid base, so `tax_profile` is the ONE thing
      // wrong with this document — otherwise a later required field would make
      // the refusal true for a reason this test is not about.
      DocumentOrganizationSnapshot.safeParse({ ...MINIMAL_SNAPSHOT, tax_profile: value }).success,
      false,
      `a stored ${value} must be refused — that is what made the migration a precondition`,
    );
  }
});

Deno.test("the shared snapshot now REQUIRES path — core#77's contract third", () => {
  // 🔴 **The whole value of this change, stated as the one thing it makes
  // impossible.** `path` was declared, argued for at length, and emitted by
  // NOTHING for months without a single failure — because `.optional()` meant no
  // schema ever refused a document lacking it. api-cloudrun accrued pathless
  // orders and invoices at ~5/day on exactly that hole.
  //
  // ⚠️ The direction is the SAFE one and this is the fact that says so: adding a
  // requirement to a field every stored document already carries strands no
  // reader, so it needs none of the four-step ordering a REMOVAL does. The
  // precondition is a claim about the corpus — `missing: 0` on both
  // environments over 2,049 chains, 2026-09-01 — not about this repo.
  const { path: _dropped, ...pathless } = MINIMAL_SNAPSHOT;
  assertEquals(
    DocumentOrganizationSnapshot.safeParse(pathless).success,
    false,
    "a snapshot with no frozen chain must no longer parse",
  );
  assertEquals(DocumentOrganizationSnapshot.safeParse(MINIMAL_SNAPSHOT).success, true);

  // The bounds came with it and are not incidental: `.min(1)` is what makes
  // `composeOrgName` non-empty by construction, and `.max(3)` is ORG_LEVELS.
  assertEquals(
    DocumentOrganizationSnapshot.safeParse({ ...MINIMAL_SNAPSHOT, path: [] }).success,
    false,
    "an EMPTY chain is not a chain — it composes to no name at all",
  );
});

// ─── The tree ───────────────────────────────────────────────────────────────
//
// ⚠️ **Every negative case below plants ONE violation into an otherwise valid
// node.** A hand-spelled invalid fixture makes a test pass for the wrong reason
// — `tests/organization.test.ts` records two of this file's siblings already
// doing that — and here it is worse than usual: the four one-document
// invariants and the three context invariants can each mask another.

const ROOT_ID = "aaaaaaaaaaaaaaaaaaaa";
const PROJECT_ID = "bbbbbbbbbbbbbbbbbbbb";
const DEPT_ID = "cccccccccccccccccccc";
const TYPE_ID = "dddddddddddddddddddd";

const rootNode: OrgPathNodeType = { uid: ROOT_ID, name: "Netflix Productions, LLC", level: "organization" };
const projectNode: OrgPathNodeType = { uid: PROJECT_ID, name: "Saturn Return", level: "project" };
const deptNode: OrgPathNodeType = { uid: DEPT_ID, name: "Locations", level: "department" };

const rootDoc = { uid: ROOT_ID, path: [rootNode], uid_department_type: null, individual: false };
const projectDoc = { uid: PROJECT_ID, path: [rootNode, projectNode], uid_department_type: null, individual: false };
const deptDoc = { uid: DEPT_ID, path: [rootNode, projectNode, deptNode], uid_department_type: TYPE_ID, individual: false };
/** The same department with no project: directly under its customer, where a project also hangs. */
const directDeptDoc = { ...deptDoc, path: [rootNode, deptNode] };

Deno.test("computeOrganizationNode is the ONE author — path is [...parent.path, self]", () => {
  const root = computeOrganizationNode(rootNode, null);
  assertEquals(root.path, [rootNode]);
  assertEquals(root.query_by_path, [ROOT_ID]);

  const project = computeOrganizationNode(projectNode, { uid: ROOT_ID, path: root.path });
  assertEquals(project.path, [rootNode, projectNode]);
  assertEquals(project.query_by_path, [ROOT_ID, PROJECT_ID]);

  const dept = computeOrganizationNode(deptNode, { uid: PROJECT_ID, path: project.path });
  assertEquals(dept.path, [rootNode, projectNode, deptNode]);
  assertEquals(dept.query_by_path, [ROOT_ID, PROJECT_ID, DEPT_ID]);
  assertEquals(dept.name_key, "locations", "its OWN name, never the chain's");
});

Deno.test("computeOrganizationNode refuses anything under a department, and a project under a project", () => {
  const under = (level: OrgLevel, parent: { uid: string; path: OrgPathNodeType[] }) => () =>
    computeOrganizationNode({ uid: "eeeeeeeeeeeeeeeeeeee", name: "S2", level }, parent);
  assertThrows(under("department", deptDoc), OrganizationTreeError, "a department cannot hang under a department");
  assertThrows(under("project", directDeptDoc), OrganizationTreeError, "a project cannot hang under a department");
  // A SEASON is part of the project title, not a level of its own.
  assertThrows(under("project", projectDoc), OrganizationTreeError, "a project cannot hang under a project");
});

Deno.test("computeOrganizationNode — a department directly under a customer, with no project between", () => {
  const node = computeOrganizationNode(deptNode, rootDoc);
  assertEquals(node, { path: [rootNode, deptNode], query_by_path: [ROOT_ID, DEPT_ID], name_key: "locations" });
  assertThrows(() => computeOrganizationNode(deptNode, null), OrganizationTreeError, "the first entry of a path is an organization");
});

Deno.test("computeOrganizationNode refuses a cycle — a node cannot be its own ancestor", () => {
  assertThrows(
    () => computeOrganizationNode(rootNode, { uid: PROJECT_ID, path: projectDoc.path }),
    Error,
    "its own path",
  );
});

Deno.test("computeOrganizationNode refuses an un-backfilled parent rather than minting a wrong path", () => {
  assertThrows(
    // a pathless parent is unrepresentable in the type but still refused at runtime, which is what this asserts.
    // @ts-expect-error path is required on a parent
    () => computeOrganizationNode(projectNode, { uid: ROOT_ID, path: undefined }),
    Error,
    "has no path",
  );
});

Deno.test("the derivations are READ OFF path — there is no stored level, root or parent", () => {
  assertEquals(orgLevel(rootDoc), "organization");
  assertEquals(orgLevel(projectDoc), "project");
  assertEquals(orgLevel(deptDoc), "department");
  // ⚠️ The pathless arm moved OUT of here and became a throw — see
  // "orgLevel THROWS rather than answering null". `path` is required and
  // `.min(1).max(3)`, so this function no longer has a null to return, and a
  // reader of RAW Firestore data asks about `path` itself.
  assertEquals(orgRootUid(deptDoc), ROOT_ID);
  assertEquals(orgParentUid(deptDoc), PROJECT_ID);
  assertEquals(orgParentUid(rootDoc), null, "a root's parent is null");
  assertEquals(orgOwnName(deptDoc), "Locations");
});

Deno.test("composeOrgName joins every entry, and a direct department reads customer / department", () => {
  assertEquals(composeOrgName(deptDoc.path), "Netflix Productions, LLC / Saturn Return / Locations");
  assertEquals(composeOrgName(directDeptDoc.path), "Netflix Productions, LLC / Locations");
  assertEquals(composeOrgName([rootNode]), "Netflix Productions, LLC");
  assertEquals(composeOrgName([]), "", "a draft");
});

Deno.test("composeOrgName elides the MIDDLE before it shortens, and never truncates the tail", () => {
  // 50 is Xero's contact-name cap, passed in — core owns the algorithm, api owns
  // the constant.
  // ⚠️ **52, not the 50 the plan doc claimed.** The measurement matters in the
  // direction that makes the branch live rather than theoretical, so the
  // correction only strengthens it — but a figure quoted as "exactly at the cap"
  // is one edit from reading as "fits".
  const full = "Netflix Productions, LLC / Saturn Return / Locations";
  assertEquals(full.length, 52, "the live case is TWO characters over Xero's 50 — this is not a theoretical branch");

  const elided = composeOrgName(deptDoc.path, { maxLength: 50 });
  assertEquals(elided, "Netflix Productions, LLC / … / Locations");
  assertEquals(elided.length <= 50, true);
  assertEquals(elided.endsWith("Locations"), true, "the LEAF is the identity — it maps to a Xero contact and therefore to a receivable");
});

Deno.test("composeOrgName shortens the ROOT when eliding the middle is not enough", () => {
  const longRoot = { uid: ROOT_ID, name: "A Very Long Legal Entity Name That Will Not Fit Anywhere", level: "organization" as const };
  const out = composeOrgName([longRoot, projectNode, deptNode], { maxLength: 30 });
  assertEquals(out.length <= 30, true);
  assertEquals(out.endsWith("Locations"), true, "the leaf survives whole");
  assertEquals(out.includes("…"), true, "the elision is VISIBLE — a silent drop makes a real two-level path and an elided three-level one indistinguishable in Xero");
});

Deno.test("composeOrgName keeps the leaf when even the leaf alone is over budget", () => {
  const out = composeOrgName([rootNode, projectNode, { uid: DEPT_ID, name: "Transportation and Logistics", level: "department" }], { maxLength: 12 });
  assertEquals(out.length <= 12, true);
  assertEquals(out.startsWith("Transport"), true, "there is nothing more identifying left to preserve");
});

Deno.test("validateOrganizationTree — invariant 5: the ancestors ARE the parent's path", () => {
  assertEquals(validateOrganizationTree(deptDoc, projectDoc, []), []);
  assertEquals(validateOrganizationTree(rootDoc, null, []), []);

  const stale = { ...deptDoc, path: [rootNode, { ...projectNode, name: "Saturn Return (old)" }, deptNode] };
  const violations = validateOrganizationTree(stale, projectDoc, []);
  assertEquals(violations.length, 1);
  assertEquals(violations[0].includes("did not reach this node"), true);

  const wrongDepth = validateOrganizationTree(deptDoc, rootDoc, []);
  assertEquals(wrongDepth.length, 1);
  assertEquals(wrongDepth[0].includes("ancestor"), true);
});

Deno.test("validateOrganizationTree — invariant 6: sibling names are unique by foldName", () => {
  const sibling = { uid: "ffffffffffffffffffff", path: [rootNode, projectNode, { uid: "ffffffffffffffffffff", name: "  locations ", level: "department" as const }], uid_department_type: null, individual: false };
  const violations = validateOrganizationTree(deptDoc, projectDoc, [sibling]);
  assertEquals(violations.length, 1);
  assertEquals(violations[0].includes("already named"), true);
});

Deno.test("validateOrganizationTree — invariant 6b: department-type uniqueness is a plain EQUALITY check", () => {
  // This is what the vocabulary buys: comparing catalog uids rather than
  // case-folding two strings that may be `Transportation` and `Transpo`.
  const sibling = {
    uid: "ffffffffffffffffffff",
    path: [rootNode, projectNode, { uid: "ffffffffffffffffffff", name: "Transpo", level: "department" as const }],
    uid_department_type: TYPE_ID,
    individual: false,
  };
  const violations = validateOrganizationTree(deptDoc, projectDoc, [sibling]);
  assertEquals(violations.length, 1);
  assertEquals(violations[0].includes("department type"), true, "the NAMES differ and the guard still fires — which a string compare could not do");
});

Deno.test("validateOrganizationTree returns [] for an un-backfilled node rather than inventing findings", () => {
  // @ts-expect-error path is required on a stored organization
  assertEquals(validateOrganizationTree({ uid: ROOT_ID, path: undefined, uid_department_type: null, individual: false }, null, []), []);
});

// ── The completeness assertion — what REPLACED the ratchet ──────────────────
//
// ⭐ **This is a migration, not a deletion.** api-cloudrun's
// `organizationTreeCoverage` arm E greped `src/` for a bare
// `buildOrganizationSnapshot(` with a one-entry allowlist — a TEXT guard
// standing in for a missing type distinction, needing a negative assertion just
// to avoid flagging `buildResolvedOrganizationSnapshot`, which contains the bare
// name as a substring. The class it policed is now closed by construction: the
// builder resolves internally and refuses an ancestors map that cannot support
// the resolution.
//
// 🔴 **Assert the THROW.** A test that only checks the happy path reports zero
// findings for every way this can break.

const DEPT_ORG: OrgFixture = {
  uid: DEPT_ID,
  path: [rootNode, projectNode, deptNode],
  crms_id: null,
  jurisdiction_claim: null,
  tax_exempt: false,
  xero_id: null,
  billing_address: null,
};

Deno.test("buildOrganizationSnapshot THROWS for a depth-3 node given an incomplete map", () => {
  // The exact shape arm E existed to catch: a caller that hand-rolled an empty
  // map, or forgot one of the two ancestors. Either used to produce a snapshot
  // freezing `null` / `false` onto a department document — silently, and
  // correctly-looking, right up until a department stopped stating its own.
  const err = assertThrows(
    () => buildOrganizationSnapshot(DEPT_ORG, new Map()),
    Error,
    "were not supplied",
  );
  // Names the uids, so the failure is actionable at the call site.
  assertEquals(err.message.includes(ROOT_ID), true);
  assertEquals(err.message.includes(PROJECT_ID), true);

  // A PARTIAL map is refused too — one ancestor present is not "close enough".
  assertThrows(
    () => buildOrganizationSnapshot(DEPT_ORG, new Map([[PROJECT_ID, null]])),
    Error,
    ROOT_ID,
  );
});

Deno.test("buildOrganizationSnapshot RESOLVES the inherited values given a complete map", () => {
  // The other half: the throw must not be the only outcome, or the mechanism is
  // just a refusal. A stating ROOT, a silent project, a department that states
  // nothing — the case `resolveTaxAxes` and `resolveBillingAddress` exist for,
  // asserted through the builder that every document writer actually calls.
  const snapshot = buildOrganizationSnapshot(
    DEPT_ORG,
    new Map([
      [ROOT_ID, { billing_address: BURBANK, jurisdiction_claim: "frankfort" as const, tax_exempt: true }],
      [PROJECT_ID, { billing_address: null, jurisdiction_claim: null, tax_exempt: false }],
    ]),
  );
  assertEquals(snapshot.billing_address, BURBANK);
  assertEquals(snapshot.jurisdiction_claim, "frankfort");
  assertEquals(snapshot.tax_exempt, true);
  // The chain is frozen whole, and the leaf is still the addressed node.
  assertEquals(snapshot.path?.at(-1)?.uid, DEPT_ID);
  assertEquals(DocumentOrganizationSnapshot.safeParse(snapshot).success, true);
});

Deno.test("buildOrganizationSnapshot: a ROOT asserts nothing — the depth-1 case is correct by construction", () => {
  // `path.slice(0, -1)` is empty, so `new Map()` is COMPLETE here rather than
  // tolerated. This is what stops the assertion being a thing every caller has
  // to remember to satisfy.
  const snapshot = buildOrganizationSnapshot(ORG, new Map());
  assertEquals(snapshot.uid, ORG_ID);
});

Deno.test("assertOrgAncestorsComplete: a TOMBSTONE satisfies it, an absent key does not", () => {
  // 🔴 The distinction the whole `OrgAncestors` type exists to carry. Both walk
  // identically inside the resolvers; only here do they differ.
  assertOrgAncestorsComplete(DEPT_ORG, new Map([[ROOT_ID, null], [PROJECT_ID, null]]));
  assertThrows(() => assertOrgAncestorsComplete(DEPT_ORG, new Map([[ROOT_ID, null]])), Error, PROJECT_ID);
});

// ── One spelling of depth ────────────────────────────────────────────────────

Deno.test("orgLevel THROWS rather than answering null for a document outside the tree", () => {
  // `path` has been required and `.min(1).max(3)` since beta.305, so every
  // `=== null` test on this was dead — and the `| null` kept callers writing
  // them. A caller holding RAW Firestore data asks about `path` first.
  // @ts-expect-error path is required
  assertThrows(() => orgLevel({ path: undefined }), Error);
  assertThrows(() => orgLevel({ path: [] }), Error);
  // The shape before levels were stored.
  // @ts-expect-error level is required on every entry
  assertThrows(() => orgLevel({ path: [{ uid: ROOT_ID, name: "Netflix" }] }), Error, "none on its last");
});

Deno.test("isOrgRoot / isOrgDepartment agree with orgLevel, and a direct department is one", () => {
  const root = { path: [rootNode] };
  const project = { path: [rootNode, projectNode] };
  const department = { path: [rootNode, projectNode, deptNode] };
  assertEquals([isOrgRoot(root), isOrgRoot(project), isOrgRoot(department)], [true, false, false]);
  assertEquals([isOrgRoot(directDeptDoc), isOrgDepartment(directDeptDoc), orgLevel(directDeptDoc)], [false, true, "department"]);
  assertEquals(orgParentUid(directDeptDoc), ROOT_ID);
  assertEquals([isOrgDepartment(root), isOrgDepartment(project), isOrgDepartment(department)], [false, false, true]);
  // `orgParentUid`'s `null` now means exactly one thing: a root.
  assertEquals(orgParentUid(root), null);
  assertEquals(orgParentUid(department), PROJECT_ID);
});

// ── resolveBillingAddress — api-cloudrun#777 ────────────────────────────────
//
// Organization states, project overrides, department inherits. `null` on a node
// means "ask my parent".

// ⚠️ **COMPLETE, and not behind a cast.** `Address` is a `z.strictObject` with
// six more required keys, so `{ full } as NonNullable<…>` is a fixture the
// schema rejects — and any assertion that the builder's output PARSES then fails
// on the fixture rather than on the code. The same partial-address cast had
// already killed `api-cloudrun/scripts/audit-organization-tree.ts`'s self-test.
const CHICAGO: NonNullable<Organization["billing_address"]> = {
  full: "2558 W 16th St, Chicago, IL, 60608, United States",
  name: "Cinespace Chicago Film Studios",
  street: "2558 W 16th St",
  city: "Chicago",
  region: "IL",
  postcode: "60608",
  country_name: "United States",
};
const BURBANK: NonNullable<Organization["billing_address"]> = {
  full: "500 S Buena Vista St, Burbank, CA, 91521, United States",
  name: "20th Television",
  street: "500 S Buena Vista St",
  city: "Burbank",
  region: "CA",
  postcode: "91521",
  country_name: "United States",
};

/** A department node; `ancestors` is what the caller would have point-got. */
const dept = (billing: Organization["billing_address"]) => ({
  uid: DEPT_ID,
  path: [rootNode, projectNode, deptNode],
  billing_address: billing,
});

Deno.test("resolveBillingAddress: a node that states one answers itself", () => {
  assertEquals(resolveBillingAddress(dept(CHICAGO), new Map()), { address: CHICAGO, uid_source: DEPT_ID });
});

Deno.test("resolveBillingAddress: a department with none inherits its PROJECT's", () => {
  const ancestors = new Map([
    [ROOT_ID, { billing_address: BURBANK }],
    [PROJECT_ID, { billing_address: CHICAGO }],
  ]);
  assertEquals(resolveBillingAddress(dept(null), ancestors), {
    address: CHICAGO,
    uid_source: PROJECT_ID,
  });
});

Deno.test("resolveBillingAddress: NEAREST-first — a project overrides its organization", () => {
  // 🔴 Root-first would invert the rule. This is the `20th Television` case:
  // the root states its Burbank corporate address while the production bills at
  // Cinespace Chicago, so a root-first walk returns the wrong address for every
  // document under it.
  const ancestors = new Map([
    [ROOT_ID, { billing_address: BURBANK }],
    [PROJECT_ID, { billing_address: CHICAGO }],
  ]);
  const { address, uid_source } = resolveBillingAddress(dept(null), ancestors);
  assertEquals(address, CHICAGO);
  assertEquals(uid_source, PROJECT_ID);
  assertEquals(address === BURBANK, false);
});

Deno.test("resolveBillingAddress: the walk passes THROUGH a null project to the root", () => {
  const ancestors = new Map([
    [ROOT_ID, { billing_address: BURBANK }],
    [PROJECT_ID, { billing_address: null }],
  ]);
  assertEquals(resolveBillingAddress(dept(null), ancestors), {
    address: BURBANK,
    uid_source: ROOT_ID,
  });
});

Deno.test("resolveBillingAddress: nothing in the chain states one → null, and it SAYS so", () => {
  const ancestors = new Map([
    [ROOT_ID, { billing_address: null }],
    [PROJECT_ID, { billing_address: null }],
  ]);
  // ⚠️ `uid_source: null` is the signal a caller needs to distinguish "inherited
  // from nobody" from "inherited from the root" — audit arm 10 is exactly this
  // condition, and a bare `null` address could not be told from an unresolved read.
  assertEquals(resolveBillingAddress(dept(null), ancestors), { address: null, uid_source: null });
});

Deno.test("resolveBillingAddress: a MISSING ancestor states nothing rather than throwing", () => {
  // A dangling chain is `repair-dangling-organization-refs.ts`'s finding. Throwing
  // here would take down every order write for the subtree instead of one report.
  const ancestors = new Map([[ROOT_ID, { billing_address: BURBANK }]]);
  assertEquals(resolveBillingAddress(dept(null), ancestors), {
    address: BURBANK,
    uid_source: ROOT_ID,
  });
  assertEquals(resolveBillingAddress(dept(null), new Map()), { address: null, uid_source: null });
});

Deno.test("resolveBillingAddress: the LEAF is read from the node, never from the map", () => {
  // A caller holds the node it is writing; making it also put that node in
  // `ancestors` would mean a caller who forgot silently inherits past a node
  // that states its own address — a wrong bill-to, not an error.
  const ancestors = new Map([[ROOT_ID, { billing_address: BURBANK }]]);
  assertEquals(resolveBillingAddress(dept(CHICAGO), ancestors), {
    address: CHICAGO,
    uid_source: DEPT_ID,
  });
});

// ── resolveTaxAxes ───────────────────────────────────────────────────────────
//
// Claim: nearest non-null, leaf-first (organization states, project overrides,
// department inherits). Exemption: sticky — true if ANY node is, sourced to the
// TOPMOST. Every expected value below is written by hand.

const deptAxes = (claim: Organization["jurisdiction_claim"] = null, exempt = false) => ({
  uid: DEPT_ID,
  path: [rootNode, projectNode, deptNode],
  jurisdiction_claim: claim,
  tax_exempt: exempt,
});

Deno.test("resolveTaxAxes: a department inherits the ROOT's claim through a silent project", () => {
  // The Kenwood TV case — the root claims `frankfort`, its departments state nothing.
  const ancestors = new Map([
    [ROOT_ID, { jurisdiction_claim: "frankfort" as const, tax_exempt: false }],
    [PROJECT_ID, { jurisdiction_claim: null, tax_exempt: false }],
  ]);
  assertEquals(resolveTaxAxes(deptAxes(), ancestors), {
    jurisdiction_claim: "frankfort",
    uid_claim_source: ROOT_ID,
    tax_exempt: false,
    uid_exempt_source: null,
  });
});

Deno.test("resolveTaxAxes: NEAREST claim wins — a project overrides its organization", () => {
  const ancestors = new Map([
    [ROOT_ID, { jurisdiction_claim: "frankfort" as const, tax_exempt: false }],
    [PROJECT_ID, { jurisdiction_claim: "rantoul" as const, tax_exempt: false }],
  ]);
  assertEquals(resolveTaxAxes(deptAxes(), ancestors), {
    jurisdiction_claim: "rantoul",
    uid_claim_source: PROJECT_ID,
    tax_exempt: false,
    uid_exempt_source: null,
  });
});

Deno.test("resolveTaxAxes: exemption is STICKY — a project's false cannot un-exempt the root", () => {
  const ancestors = new Map([
    [ROOT_ID, { jurisdiction_claim: null, tax_exempt: true }],
    [PROJECT_ID, { jurisdiction_claim: "rantoul" as const, tax_exempt: false }],
  ]);
  assertEquals(resolveTaxAxes(deptAxes(), ancestors), {
    jurisdiction_claim: "rantoul",
    uid_claim_source: PROJECT_ID,
    tax_exempt: true,
    uid_exempt_source: ROOT_ID,
  });
});

Deno.test("resolveTaxAxes: a project may ADD an exemption its organization lacks", () => {
  const ancestors = new Map([
    [ROOT_ID, { jurisdiction_claim: "frankfort" as const, tax_exempt: false }],
    [PROJECT_ID, { jurisdiction_claim: null, tax_exempt: true }],
  ]);
  assertEquals(resolveTaxAxes(deptAxes(), ancestors), {
    jurisdiction_claim: "frankfort",
    uid_claim_source: ROOT_ID,
    tax_exempt: true,
    uid_exempt_source: PROJECT_ID,
  });
});

Deno.test("resolveTaxAxes: two exempt nodes source to the TOPMOST, not the nearest", () => {
  // The node whose flag a project editor cannot clear is the root's; reporting
  // the project would render an editable checkbox whose edit changes nothing.
  const project = {
    uid: PROJECT_ID,
    path: [rootNode, projectNode],
    jurisdiction_claim: null,
    tax_exempt: true,
  };
  const ancestors = new Map([[ROOT_ID, { jurisdiction_claim: null, tax_exempt: true }]]);
  assertEquals(resolveTaxAxes(project, ancestors), {
    jurisdiction_claim: null,
    uid_claim_source: null,
    tax_exempt: true,
    uid_exempt_source: ROOT_ID,
  });
});

Deno.test("resolveTaxAxes: a root answers for itself, with no ancestors at all", () => {
  const root = { uid: ROOT_ID, path: [rootNode], jurisdiction_claim: "frankfort" as const, tax_exempt: true };
  assertEquals(resolveTaxAxes(root, new Map()), {
    jurisdiction_claim: "frankfort",
    uid_claim_source: ROOT_ID,
    tax_exempt: true,
    uid_exempt_source: ROOT_ID,
  });
});

Deno.test("resolveTaxAxes: nothing stated anywhere → null claim, not exempt, and no sources", () => {
  const nothing = { jurisdiction_claim: null, tax_exempt: false };
  const ancestors = new Map([[ROOT_ID, nothing], [PROJECT_ID, nothing]]);
  assertEquals(resolveTaxAxes(deptAxes(), ancestors), {
    jurisdiction_claim: null,
    uid_claim_source: null,
    tax_exempt: false,
    uid_exempt_source: null,
  });
});

Deno.test("resolveTaxAxes: a TOMBSTONE states nothing, exactly as an absent key does", () => {
  // ⚠️ The two are deliberately indistinguishable INSIDE the walk — a deleted
  // ancestor must not take down every order write in the subtree. The
  // difference is enforced one level up, by `assertOrgAncestorsComplete`.
  const tombstoned = new Map([
    [ROOT_ID, { jurisdiction_claim: "frankfort" as const, tax_exempt: true }],
    [PROJECT_ID, null],
  ]);
  assertEquals(resolveTaxAxes(deptAxes(), tombstoned), {
    jurisdiction_claim: "frankfort",
    uid_claim_source: ROOT_ID,
    tax_exempt: true,
    uid_exempt_source: ROOT_ID,
  });
  // And a tombstoned EXEMPT root reads as NOT exempt — the documented,
  // deliberate consequence of swallowing a dangling reference.
  assertEquals(resolveTaxAxes(deptAxes(), new Map([[ROOT_ID, null], [PROJECT_ID, null]])), {
    jurisdiction_claim: null,
    uid_claim_source: null,
    tax_exempt: false,
    uid_exempt_source: null,
  });
});

Deno.test("resolveTaxAxes: a MISSING ancestor states nothing rather than throwing", () => {
  const ancestors = new Map([[ROOT_ID, { jurisdiction_claim: "frankfort" as const, tax_exempt: true }]]);
  assertEquals(resolveTaxAxes(deptAxes(), ancestors), {
    jurisdiction_claim: "frankfort",
    uid_claim_source: ROOT_ID,
    tax_exempt: true,
    uid_exempt_source: ROOT_ID,
  });
  assertEquals(resolveTaxAxes(deptAxes(), new Map()), {
    jurisdiction_claim: null,
    uid_claim_source: null,
    tax_exempt: false,
    uid_exempt_source: null,
  });
});

Deno.test("resolveTaxAxes: the LEAF is read from the node, never from the map", () => {
  // A map entry for the leaf itself must be ignored — the caller holds the node.
  const project = { uid: PROJECT_ID, path: [rootNode, projectNode], jurisdiction_claim: "rantoul" as const, tax_exempt: false };
  const ancestors = new Map([
    [ROOT_ID, { jurisdiction_claim: "frankfort" as const, tax_exempt: false }],
    [PROJECT_ID, { jurisdiction_claim: "frankfort" as const, tax_exempt: true }],
  ]);
  assertEquals(resolveTaxAxes(project, ancestors), {
    jurisdiction_claim: "rantoul",
    uid_claim_source: PROJECT_ID,
    tax_exempt: false,
    uid_exempt_source: null,
  });
});

Deno.test("isOrganizationDormant — strictly older than 60 days, at the 60-day boundary", () => {
  assertEquals(ORGANIZATION_DORMANT_AFTER_DAYS, 60);
  const now = Date.parse("2026-09-13T12:00:00.000Z");
  const day = 86_400_000;
  const cutoff = organizationDormantCutoffMs(now);
  assertEquals(cutoff, now - 60 * day);
  assertEquals(isOrganizationDormant({ activity_at: cutoff }, now), false, "exactly at the cutoff is active — the sort's `>=`");
  assertEquals(isOrganizationDormant({ activity_at: cutoff - 1 }, now), true, "one ms past it is dormant");
  assertEquals(isOrganizationDormant({ activity_at: now }, now), false);
  // The stored shape, not only the Typesense int64.
  const ts = { seconds: (cutoff - day) / 1000, nanoseconds: 0, toMillis: () => cutoff - day, toDate: () => new Date(cutoff - day) };
  assertEquals(isOrganizationDormant({ activity_at: ts }, now), true);
  // @ts-expect-error a cloned map has lost its timestamp methods
  assertEquals(organizationActivityMs({ activity_at: { seconds: 2, nanoseconds: 5_000_000 } }), 2005, "a cloned map still reads");
  assertEquals(isOrganizationDormant({}, now), false, "an unstamped node is never muted");
  assertEquals(isOrganizationDormant({ activity_at: null }, now), false);
});

// ── Tombstones (api-cloudrun#978) ───────────────────────────────────────────

const HEAD_ID = "hhhhhhhhhhhhhhhhhhhh";
const LOSER_ID = "llllllllllllllllllll";

Deno.test("isOrgTombstone — reads the stored merged_to OR the Typesense merged bool", () => {
  assertEquals(isOrgTombstone({}), false, "a projection that selected neither is live");
  assertEquals(isOrgTombstone({ merged_to: HEAD_ID }), true);
  assertEquals(isOrgTombstone({ merged_to: null }), false);
  assertEquals(isOrgTombstone({ merged_to: "" }), false);
  assertEquals(isOrgTombstone({ merged: true }), true);
  assertEquals(isOrgTombstone({ merged: false }), false);
  assertEquals(isOrgTombstone({ merged: null }), false);
});

Deno.test("isOrganizationDormant — a tombstone is dormant however recent its activity_at", () => {
  const now = Date.UTC(2026, 8, 28);
  // A tombstone keeps billing its invoiced orders, so the stamper can keep this fresh.
  assertEquals(isOrganizationDormant({ activity_at: now, merged_to: HEAD_ID }, now), true);
  assertEquals(isOrganizationDormant({ activity_at: now, merged: true }, now), true, "the Typesense hit's shape");
  assertEquals(isOrganizationDormant({ activity_at: now, merged: false }, now), false);
  assertEquals(isOrganizationDormant({ activity_at: now }, now), false, "the discriminating half: the same node without the link is live");
});

Deno.test("validateOrganizationTree 6 — a tombstone neither holds its name against a live sibling nor is refused for it", () => {
  const tombstone = {
    uid: "ffffffffffffffffffff",
    path: [rootNode, projectNode, { uid: "ffffffffffffffffffff", name: "Locations", level: "department" as const }],
    uid_department_type: null,
    individual: false,
    merged_to: HEAD_ID,
  };
  const liveTwin = { ...tombstone, merged_to: undefined };
  // The discriminating half: the same sibling, live, is a clash.
  assertEquals(validateOrganizationTree(deptDoc, projectDoc, [liveTwin]).length, 1);
  assertEquals(validateOrganizationTree(deptDoc, projectDoc, [tombstone]), [], "the SIBLING side");
  // A parent rename cascades into the tombstone and re-validates IT, beside the
  // live node that took its name.
  assertEquals(validateOrganizationTree(tombstone, projectDoc, [deptDoc]), [], "the NODE side");
});

Deno.test("validateOrganizationTree 6 — an individual neither holds its name against another root nor is refused for it", () => {
  const other = "ffffffffffffffffffff";
  const twin = { ...rootDoc, uid: other, path: [{ ...rootNode, uid: other }] };
  const person = { ...twin, individual: true };
  // The discriminating half: two businesses with one name clash.
  assertEquals(validateOrganizationTree(rootDoc, null, [twin]).length, 1);
  assertEquals(validateOrganizationTree(rootDoc, null, [person]), [], "the SIBLING side");
  assertEquals(validateOrganizationTree(person, null, [rootDoc]), [], "the NODE side");
});

Deno.test("validateOrganizationTree 6b — a tombstone does not hold its department type either, on either side", () => {
  const tombstone = {
    uid: "ffffffffffffffffffff",
    path: [rootNode, projectNode, { uid: "ffffffffffffffffffff", name: "Transpo", level: "department" as const }],
    uid_department_type: TYPE_ID,
    individual: false,
    merged_to: HEAD_ID,
  };
  assertEquals(validateOrganizationTree(deptDoc, projectDoc, [{ ...tombstone, merged_to: undefined }]).length, 1);
  assertEquals(validateOrganizationTree(deptDoc, projectDoc, [tombstone]), []);
  assertEquals(validateOrganizationTree(tombstone, projectDoc, [deptDoc]), []);
});

Deno.test("validateMergeLinks — a consistent tombstone and a live node both pass", () => {
  assertEquals(validateMergeLinks({ uid: LOSER_ID, merged_to: HEAD_ID }, { uid: HEAD_ID, merged_from: [LOSER_ID] }), []);
  assertEquals(validateMergeLinks({ uid: HEAD_ID }, null), []);
});

Deno.test("validateMergeLinks — each of the three links, refused alone", () => {
  const tomb = { uid: LOSER_ID, merged_to: HEAD_ID };
  const unlisted = validateMergeLinks(tomb, { uid: HEAD_ID, merged_from: [] });
  assertEquals(unlisted.length, 1);
  assertEquals(unlisted[0].includes("does not list it"), true);
  assertEquals(validateMergeLinks(tomb, { uid: HEAD_ID }).length, 1, "absent merged_from means []");

  const deadHead = validateMergeLinks(tomb, { uid: HEAD_ID, merged_from: [LOSER_ID], merged_to: ROOT_ID });
  assertEquals(deadHead.length, 1);
  assertEquals(deadHead[0].includes("re-point"), true, "a chain must be one hop — the head is itself a tombstone");

  const missing = validateMergeLinks(tomb, null);
  assertEquals(missing.length, 1);
  assertEquals(missing[0].includes("does not exist"), true);

  const wrongHead = validateMergeLinks(tomb, { uid: ROOT_ID, merged_from: [LOSER_ID] });
  assertEquals(wrongHead.length, 1);
  assertEquals(wrongHead[0].includes("checked against"), true, "a caller passing the wrong document gets told, not a verdict about some other node");

  assertEquals(validateMergeLinks({ uid: HEAD_ID }, { uid: ROOT_ID, merged_from: [] }).length, 1, "a live node checked against a head is a caller error");
});

// ─── One author for each tree rule (api-cloudrun#1064) ──────────────────────

const OTHER_ID = "ffffffffffffffffffff";
/** Fails the test if `fn` changes what it was given. */
function unchanged<T>(input: T, fn: (input: T) => void): void {
  const before = structuredClone(input);
  fn(input);
  assertEquals(input, before, "the input must not be mutated");
}

Deno.test("organizationNodeFields — the mirror and the key follow from the path, in new arrays", () => {
  unchanged([rootNode, projectNode], (path) => {
    const fields = organizationNodeFields(path);
    assertEquals(fields, { path: [rootNode, projectNode], query_by_path: [ROOT_ID, PROJECT_ID], name_key: "saturn return" });
    fields.path[0].name = "Changed";
  });
});

Deno.test("OrganizationTreeError — each refusal carries its reason, and a fault in stored data is a plain Error", () => {
  const extra: OrgPathNodeType = { uid: OTHER_ID, name: "S2", level: "department" };
  const reasonOf = (fn: () => unknown) => assertThrows(fn, OrganizationTreeError).reason;
  assertEquals(reasonOf(() => computeOrganizationNode(extra, deptDoc)), "wrong_level");
  assertEquals(reasonOf(() => computeOrganizationNode(rootNode, projectDoc)), "repeated");
  assertEquals(reasonOf(() => organizationNodeFields([...deptDoc.path, extra])), "wrong_level");
  assertEquals(reasonOf(() => rehangOrgPath(deptDoc.path, PROJECT_ID, [extra, rootNode, projectNode])), "wrong_level");
  assertEquals(reasonOf(() => rehangOrgPath(deptDoc.path, OTHER_ID, [extra])), "not_below");

  const pathless = assertThrows(() => computeOrganizationNode(projectNode, { uid: ROOT_ID, path: [] }), Error, "has no path");
  assertEquals(pathless instanceof OrganizationTreeError, false);
  const empty = assertThrows(() => organizationNodeFields([]), Error, "cannot be empty");
  assertEquals(empty instanceof OrganizationTreeError, false);
});

Deno.test("renameInOrgPath — renames the one entry, and a rename that changes nothing compares the same", () => {
  unchanged(deptDoc.path, (path) => {
    assertEquals(renameInOrgPath(path, PROJECT_ID, "Saturn"), [rootNode, { ...projectNode, name: "Saturn" }, deptNode]);
    assertEquals(sameOrgPath(path, renameInOrgPath(path, PROJECT_ID, projectNode.name)), true);
    assertEquals(sameOrgPath(path, renameInOrgPath(path, OTHER_ID, "Nobody")), true);
    assertEquals(sameOrgPath(path, renameInOrgPath(path, PROJECT_ID, "Saturn")), false);
  });
});

Deno.test("rehangOrgPath — the moved node's new path, then what was below it", () => {
  const newRoot: OrgPathNodeType = { uid: OTHER_ID, name: "Apple", level: "organization" };
  const renamed = { ...projectNode, name: "Saturn" };
  unchanged(deptDoc.path, (path) => {
    assertEquals(rehangOrgPath(path, PROJECT_ID, [newRoot, renamed]), [newRoot, renamed, deptNode]);
    // The project promoted to a customer: the department below moves up a place and keeps its level.
    const promoted: OrgPathNodeType = { ...projectNode, level: "organization" };
    assertEquals(rehangOrgPath(path, PROJECT_ID, [promoted]), [promoted, deptNode]);
  });
  // A customer moved under another becomes a project, and its direct department follows.
  const asProject: OrgPathNodeType = { ...rootNode, level: "project" };
  assertEquals(rehangOrgPath(directDeptDoc.path, ROOT_ID, [newRoot, asProject]), [newRoot, asProject, deptNode]);
  // Its projects cannot: they would be projects under a project.
  assertEquals(
    assertThrows(() => rehangOrgPath(projectDoc.path, ROOT_ID, [newRoot, asProject]), OrganizationTreeError).reason,
    "wrong_level",
  );
});

Deno.test("sameOrgPath — uid, name, level, order and length all count; two absent paths are the same", () => {
  const path = [rootNode, projectNode];
  assertEquals(sameOrgPath(path, structuredClone(path)), true);
  assertEquals(sameOrgPath(path, [rootNode, { ...projectNode, uid: OTHER_ID }]), false);
  assertEquals(sameOrgPath(path, [rootNode, { ...projectNode, name: "saturn return" }]), false);
  assertEquals(sameOrgPath(path, [rootNode, { ...projectNode, level: "department" }]), false);
  assertEquals(sameOrgPath(path, [projectNode, rootNode]), false);
  assertEquals(sameOrgPath(path, [rootNode]), false);
  assertEquals(sameOrgPath([rootNode], path), false);
  assertEquals(sameOrgPath(undefined, undefined), true);
  assertEquals(sameOrgPath(path, undefined), false);
  assertEquals(sameOrgPath(undefined, path), false);
});

Deno.test("orgSlots — each entry in its own level's slot, so a direct department never fills the project's", () => {
  assertEquals(orgSlots(deptDoc.path), { organization: rootNode, project: projectNode, department: deptNode });
  assertEquals(orgSlots(directDeptDoc.path), { organization: rootNode, project: null, department: deptNode });
  assertEquals(orgSlots([rootNode]), { organization: rootNode, project: null, department: null });
  assertEquals(orgSlots([]), { organization: null, project: null, department: null });
});

Deno.test("orgChildren / orgDescendants — one level or all, never the node itself, tombstones only when asked", () => {
  const goneDept = { uid: OTHER_ID, path: [rootNode, projectNode, { uid: OTHER_ID, name: "Grip", level: "department" as const }], merged_to: DEPT_ID };
  const rows = [goneDept, rootDoc, projectDoc, deptDoc];
  const uids = (found: readonly { uid: string }[]) => found.map((row) => row.uid);

  assertEquals(uids(orgChildren(rows, ROOT_ID, { live: true })), [PROJECT_ID]);
  assertEquals(uids(orgChildren(rows, PROJECT_ID, { live: true })), [DEPT_ID]);
  assertEquals(uids(orgChildren(rows, PROJECT_ID, { live: false })), [OTHER_ID, DEPT_ID], "in the order given");
  assertEquals(uids(orgChildren(rows, DEPT_ID, { live: false })), []);

  assertEquals(uids(orgDescendants(rows, ROOT_ID, { live: true })), [PROJECT_ID, DEPT_ID]);
  assertEquals(uids(orgDescendants(rows, ROOT_ID, { live: false })), [OTHER_ID, PROJECT_ID, DEPT_ID]);
  assertEquals(uids(orgDescendants(rows, DEPT_ID, { live: false })), []);
});

Deno.test("orgParentLevels — every level above, so a department may hang under a customer", () => {
  assertEquals(orgParentLevels("organization"), []);
  assertEquals(orgParentLevels("project"), ["organization"]);
  assertEquals(orgParentLevels("department"), ["organization", "project"]);
});

Deno.test("siblingCollisions — says who and why, for a node that is not there yet", () => {
  const sibling = (uid: string, name: string, type: string | null) => ({
    uid,
    path: [rootNode, projectNode, { uid, name, level: "department" as const }],
    uid_department_type: type,
    individual: false,
  });
  const both = sibling(OTHER_ID, " LOCATIONS", TYPE_ID);
  const typeOnly = sibling("gggggggggggggggggggg", "Transpo", TYPE_ID);
  assertEquals(siblingCollisions(deptDoc, [deptDoc, both, typeOnly]), [
    { uid: OTHER_ID, kind: "name" },
    { uid: OTHER_ID, kind: "department_type" },
    { uid: "gggggggggggggggggggg", kind: "department_type" },
  ]);
  assertEquals(siblingCollisions(deptDoc, [sibling(OTHER_ID, "Grip", "hhhhhhhhhhhhhhhhhhhh")]), []);

  // Rows read without a type still collide by name, which is how the manager's rows look.
  const { uid_department_type: _type, individual: _individual, ...untyped } = both;
  assertEquals(siblingCollisions(deptDoc, [untyped]), [{ uid: OTHER_ID, kind: "name" }]);
});

Deno.test("siblingCollisions — a merged-away sibling never collides, by name or type, on either side", () => {
  const path: OrgPathNodeType[] = [rootNode, projectNode, { uid: OTHER_ID, name: "Locations", level: "department" }];
  const live = { uid: OTHER_ID, path, uid_department_type: TYPE_ID };
  // The discriminating half: the same sibling, live, holds both.
  assertEquals(siblingCollisions(deptDoc, [live]).length, 2);
  assertEquals(siblingCollisions(deptDoc, [{ ...live, merged_to: DEPT_ID }]), []);
  assertEquals(siblingCollisions({ ...live, merged_to: DEPT_ID }, [deptDoc]), []);
});

Deno.test("siblingCollisions — a project and a direct department of one customer never collide, either way", () => {
  // Children of one parent, and the same name on purpose: neither can merge into the other.
  const project = { uid: OTHER_ID, path: [rootNode, { uid: OTHER_ID, name: "Locations", level: "project" as const }], uid_department_type: null, individual: false };
  assertEquals(siblingCollisions(directDeptDoc, [project]), []);
  assertEquals(siblingCollisions(project, [directDeptDoc]), []);
  // The discriminating half: two direct departments of one type do.
  const twin = { ...directDeptDoc, uid: OTHER_ID, path: [rootNode, { ...deptNode, uid: OTHER_ID }] };
  assertEquals(siblingCollisions(directDeptDoc, [project, twin]), [
    { uid: OTHER_ID, kind: "name" },
    { uid: OTHER_ID, kind: "department_type" },
  ]);
  assertEquals(validateOrganizationTree(directDeptDoc, rootDoc, [project]), []);
  assertEquals(validateOrganizationTree(directDeptDoc, rootDoc, [twin]).length, 2);
});

Deno.test("siblingCollisions — pairs a project's department with one already directly under the customer", () => {
  // Removing a project moves its departments up: the same type is already there, at another position.
  const direct = { uid: OTHER_ID, path: [rootNode, { ...deptNode, uid: OTHER_ID }], uid_department_type: TYPE_ID };
  assertEquals(siblingCollisions(deptDoc, [direct]).map((c) => c.kind), ["name", "department_type"]);
});

Deno.test("a department directly under a customer bills and is taxed by inheritance", () => {
  const snapshot = buildOrganizationSnapshot(
    { ...DEPT_ORG, path: directDeptDoc.path },
    new Map([[ROOT_ID, { billing_address: BURBANK, jurisdiction_claim: "frankfort" as const, tax_exempt: true }]]),
  );
  assertEquals(DocumentOrganizationSnapshot.safeParse(snapshot).success, true);
  assertEquals(snapshot.path, [rootNode, deptNode]);
  assertEquals(snapshot.billing_address, BURBANK);
  assertEquals([snapshot.jurisdiction_claim, snapshot.tax_exempt], ["frankfort", true]);
});

const ADDRESS = ORG.billing_address;
const inheritanceCases: { label: string; path: OrgPathNodeType[]; type: string | null; inherits: boolean }[] = [
  { label: "an organization", path: [rootNode], type: null, inherits: false },
  { label: "a project", path: [rootNode, projectNode], type: null, inherits: false },
  { label: "a department", path: [rootNode, projectNode, deptNode], type: TYPE_ID, inherits: true },
  { label: "a department directly under a customer", path: [rootNode, deptNode], type: TYPE_ID, inherits: true },
];

Deno.test("inheritsFromParent — true exactly where the schema refuses a stated address, claim or exemption", () => {
  for (const { label, path, type, inherits } of inheritanceCases) {
    const own = path[path.length - 1];
    const silent = getTestDoc(OrganizationSchema, {
      uid: own.uid,
      path,
      query_by_path: path.map((entry) => entry.uid),
      uid_department_type: type,
      billing_address: null,
      jurisdiction_claim: null,
      tax_exempt: false,
    }, { now: mockTimestamp });

    assertEquals(inheritsFromParent(silent), inherits, label);
    for (const stated of [{ billing_address: ADDRESS }, { jurisdiction_claim: "chicago" }, { tax_exempt: true }]) {
      const result = OrganizationSchema.safeParse({ ...silent, ...stated });
      const refused = result.success ? [] : result.error.issues.map((issue) => issue.path.join("."));
      assertEquals(refused, inherits ? Object.keys(stated) : [], `${label} stating ${Object.keys(stated)}`);
    }
  }
});

Deno.test("inheritsFromParent — a draft with no path answers on its department type, and no node answers false", () => {
  assertEquals(inheritsFromParent({ uid_department_type: TYPE_ID }), true);
  assertEquals(inheritsFromParent({ uid_department_type: null }), false);
  assertEquals(inheritsFromParent({ path: [] }), false);
  assertEquals(inheritsFromParent({}), false);
  assertEquals(inheritsFromParent(null), false);
  assertEquals(inheritsFromParent(undefined), false);
});

Deno.test("toOrgAncestorFacts — a node that states nothing still has facts, so it is not read as gone", () => {
  assertEquals(toOrgAncestorFacts({ billing_address: null }), { billing_address: null, jurisdiction_claim: null, tax_exempt: false });
  assertEquals(
    toOrgAncestorFacts({ billing_address: ADDRESS, jurisdiction_claim: "frankfort", tax_exempt: true }),
    { billing_address: ADDRESS, jurisdiction_claim: "frankfort", tax_exempt: true },
  );
});

Deno.test("orgScopeUids — merged-away uids join only when asked, and only from a live node", () => {
  const head = { uid: HEAD_ID, merged_from: [LOSER_ID, OTHER_ID] };
  const tombstone = { uid: LOSER_ID, merged_to: HEAD_ID, merged_from: [DEPT_ID] };
  const nodes = [tombstone, head, head];
  assertEquals(orgScopeUids(nodes, { throughMerges: false }), [HEAD_ID, LOSER_ID].sort());
  assertEquals(orgScopeUids(nodes, { throughMerges: true }), [HEAD_ID, LOSER_ID, OTHER_ID].sort(), "the tombstone's own list is history");
  assertEquals(orgScopeUids([tombstone], { throughMerges: true }), [LOSER_ID]);
});

Deno.test("organizationContactRow — blank parts become null, the name is derived, the schema accepts it", () => {
  const roles = ["approver"];
  const row = organizationContactRow({ uid: DEPT_ID, first_name: "Jane", middle_name: "", last_name: "Smith" }, roles);
  assertEquals(row, {
    uid: DEPT_ID,
    first_name: "Jane",
    middle_name: null,
    last_name: "Smith",
    pronunciation: null,
    name: "Jane Smith",
    roles: ["approver"],
  });
  row.roles.push("changed");
  assertEquals(roles, ["approver"], "the caller's list is not shared");
  assertEquals(OrganizationContact.safeParse(organizationContactRow({ uid: DEPT_ID, first_name: "Jane" }, [])).success, true);
});

// ── the marks an edit takes off ──────────────────────────────────────

Deno.test("clearedOrganizationMarks: where to look before a mark comes off, and nothing when none does", () => {
  const AR = { mark: "customer" as const, collections: ["orders", "invoices", "credit-notes"] as const };
  const AP = { mark: "supplier" as const, collections: ["purchases", "purchase-bills", "purchase-credits"] as const };
  const both = { customer: true, supplier: true };
  assertEquals(clearedOrganizationMarks(both, { customer: false }), [AR]);
  assertEquals(clearedOrganizationMarks(both, { supplier: false }), [AP]);
  assertEquals(clearedOrganizationMarks(both, { customer: false, supplier: false }), [AR, AP]);
  // Setting one, echoing one, leaving one out, and clearing one that is not set all ask nothing.
  for (const edit of [{}, { customer: true }, both]) assertEquals(clearedOrganizationMarks(both, edit), []);
  assertEquals(clearedOrganizationMarks({ customer: false, supplier: true }, { customer: false, supplier: true }), []);
});

Deno.test("a merge preview counts both sides' documents, and a count left out does not compile", () => {
  const none = { orders: 0, invoices: 0, "credit-notes": 0, purchases: 0, "purchase-receipts": 0, "purchase-bills": 0, "purchase-credits": 0, settlements: 0 };
  // One unpaid bill under its own Xero contact: nothing is empty about this organization.
  const stays: OrganizationMergePreview["stays"] = { ...none, purchases: 1, "purchase-receipts": 1, "purchase-bills": 1 };
  const moves: OrganizationMergePreview["moves"] = { ...none, contacts: 2 };
  const { "purchase-bills": _bills, ...withoutBills } = none;
  // @ts-expect-error the bills are not counted
  const uncounted: OrganizationMergePreview["stays"] = withoutBills;
  const documents = Object.keys(SIDE_OF_COLLECTION).filter((c) => c !== "fulfillments");
  for (const counts of [stays, moves]) assertEquals(Object.keys(counts).filter((k) => k !== "contacts").sort(), [...documents, "settlements"].sort());
  assertEquals("purchase-bills" in uncounted, false);
});
