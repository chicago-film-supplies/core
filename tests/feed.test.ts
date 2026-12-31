/**
 * The feed entry, its action catalog, and who may read an entry.
 *
 * Plan: `api-cloudrun/.claude/plans/one-activity-feed.md`, *Design*.
 */
import { assert, assertEquals } from "@std/assert";
import {
  FEED_ACTION_IDS,
  FEED_ACTIONS,
  FEED_MAX_DOCUMENTS,
  FEED_READ_PERMISSION_BY_COLLECTION,
  FEED_REPAIR_ACTION,
  FEED_SUBJECT_COLLECTIONS,
  type FeedAction,
  type FeedAboutType,
  feedAboutKeys,
  type FeedEntry,
  FeedEntrySchema,
  type FeedRecordingType,
  feedSubjectOf,
  isMachinePermission,
  schemas,
} from "../src/schemas/mod.ts";
import { ActivitySubjectCollectionEnum } from "../src/schemas/activity.ts";
import { enumValues } from "../src/schemas/mod.ts";
import { rules, transactions } from "../src/schemas/propagation/mod.ts";
import { canAccess, encodeAccessibleTo, type ReaderScope } from "../src/utils/access.ts";
import { entryAccessibleTo } from "../src/utils/feed.ts";
import { fid } from "./helpers/ids.ts";
import { tsAt } from "./helpers/timestamp.ts";

const ORG = fid("org1");
const PROJECT = fid("proj1");
const CONTACT = fid("contact1");
const USER = fid("user1");

function entry(overrides: Partial<FeedEntry> = {}): FeedEntry {
  const about = overrides.about ?? [
    { collection: "organizations" as const, uid: ORG },
    { collection: "contacts" as const, uid: CONTACT },
    { collection: "users" as const, uid: USER },
  ];
  return {
    uid: fid("entry1"),
    action: "update-organization",
    at: "2026-12-15T10:00:00.000-06:00",
    at_fs: tsAt("2026-12-15T16:00:00.000Z"),
    actor: { kind: "user", uid: fid("admin1"), uid_contact: null },
    uid_parent_entry: null,
    about,
    query_by_about: feedAboutKeys(about),
    parts: [{
      collection: "organizations",
      uid: ORG,
      operation: "updated",
      changes: [{ path: "contacts.0.roles", label: "Roles", before: "", after: "customer" }],
    }],
    parts_omitted: 0,
    request_id: null,
    recording: { status: "recorded", recorded_at: tsAt("2026-12-15T16:00:05.000Z") },
    created_at: tsAt("2026-12-15T16:00:00.000Z"),
    ...overrides,
  };
}

// ─── The catalog ─────────────────────────────────────────────────────────────

Deno.test("FEED_ACTION_IDS and FEED_ACTIONS' keys agree in both directions", () => {
  assertEquals([...FEED_ACTION_IDS].sort(), Object.keys(FEED_ACTIONS).sort());
  assertEquals(new Set(FEED_ACTION_IDS).size, FEED_ACTION_IDS.length, "an id is listed twice");
});

Deno.test("every feed action id is a declared transaction, so the feed and the propagation record join", () => {
  const declared = new Set<string>(transactions.map((t) => t.id));
  const undeclared = FEED_ACTION_IDS.filter((id) => !declared.has(id));
  // The one exemption: it names every write a repair script makes, not one transaction.
  assertEquals(undeclared, [FEED_REPAIR_ACTION], `feed actions with no transaction: ${undeclared.join(", ")}`);
});

Deno.test("every subject collection but files has a read permission a person can hold", () => {
  const mapped = new Map(Object.entries(FEED_READ_PERMISSION_BY_COLLECTION));
  assertEquals([...mapped.keys()].sort(), FEED_SUBJECT_COLLECTIONS.filter((c) => c !== "files").sort());
  // A machine-only permission here would hide those entries from everybody.
  assertEquals([...mapped].filter(([, permission]) => isMachinePermission(permission)), []);
});

Deno.test("the feed covers every collection today's feed does", () => {
  const covered = new Set<string>(FEED_SUBJECT_COLLECTIONS);
  assertEquals(enumValues(ActivitySubjectCollectionEnum).filter((c) => !covered.has(String(c))), []);
});

Deno.test("an action that runs on both sides names both sides' collections", () => {
  // Read off the catalog, so a writer that starts serving bills cannot leave its
  // action readable by whoever reads invoices.
  const byId = new Map(rules.map((r) => [r.id, r]));
  const twoSided = transactions
    .filter((t) => new Set(t.steps.map((id) => byId.get(id)?.side).filter((s) => s !== undefined)).size === 2)
    .map((t) => t.id);
  assert(twoSided.length >= 13, `only ${twoSided.length} two-sided transactions`);
  const oneSided = FEED_ACTION_IDS.filter((id) =>
    twoSided.some((t) => t === id) && !Array.isArray(FEED_ACTIONS[id].subject)
  );
  assertEquals(oneSided, []);
});

Deno.test("an action's main record is the first record it can be about, whatever else the entry names", () => {
  const about = (...collections: FeedAboutType["collection"][]) => collections.map((collection) => ({ collection, uid: fid(collection) }));
  const subject = (action: FeedAction, ...collections: FeedAboutType["collection"][]) =>
    feedSubjectOf({ action, about: about(...collections) });
  assertEquals(subject("update-order", "contacts", "orders"), "orders");
  assertEquals(subject("void-invoice", "invoices"), "invoices");
  assertEquals(subject("void-invoice", "purchase-bills"), "purchase-bills");
  assertEquals(subject("create-file", "orders", "files"), "orders");
  assertEquals(subject("repair-records", "tags", "orders"), "tags");
  // No main record: a file has no permission of its own, and an order is not an invoice.
  assertEquals(subject("create-file", "files"), null);
  assertEquals(subject("void-invoice", "orders"), null);
});

// ─── The entry ───────────────────────────────────────────────────────────────

Deno.test("FeedEntrySchema accepts a complete entry and is registered as feed-entries", () => {
  assertEquals(FeedEntrySchema.safeParse(entry()).success, true);
  assertEquals(schemas["feed-entries"], FeedEntrySchema);
  assertEquals(schemas["feed-entry"], FeedEntrySchema);
});

Deno.test("FeedEntrySchema refuses a stale or reordered query_by_about", () => {
  const e = entry();
  const stale = { ...e, query_by_about: [`organizations:${ORG}`] };
  assertEquals(FeedEntrySchema.safeParse(stale).success, false);
  const reordered = { ...e, query_by_about: [...e.query_by_about].reverse() };
  assertEquals(FeedEntrySchema.safeParse(reordered).success, false);
});

Deno.test("FeedEntrySchema refuses a name on the actor, an unknown action, and a stored accessible_to", () => {
  const e = entry();
  assertEquals(FeedEntrySchema.safeParse({ ...e, actor: { ...e.actor, name: "Jane" } }).success, false);
  assertEquals(FeedEntrySchema.safeParse({ ...e, action: "set-organization-roles" }).success, false);
  assertEquals(FeedEntrySchema.safeParse({ ...e, accessible_to: ["contact@x"] }).success, false);
});

Deno.test("FeedEntrySchema refuses an entry whose about names no main record", () => {
  const about = [{ collection: "contacts" as const, uid: CONTACT }];
  const e = entry({ about, query_by_about: feedAboutKeys(about) });
  assertEquals(FeedEntrySchema.safeParse(e).success, false);
  assertEquals(FeedEntrySchema.safeParse({ ...e, action: "update-contact" }).success, true);
});

Deno.test("FeedEntrySchema has no expiry: an entry is kept for good", () => {
  assertEquals(FeedEntrySchema.safeParse({ ...entry(), expires_at: tsAt("2028-01-19T16:00:00.000Z") }).success, false);
});

const PENDING: FeedRecordingType = {
  status: "pending",
  documents: [{ collection: "organizations", uid: ORG }],
  documents_omitted: 0,
};
const FAILED: FeedRecordingType = {
  ...PENDING,
  status: "failed",
  reason: "too_late",
  trace_id: null,
  committed_at: tsAt("2026-12-15T16:00:00.000Z"),
  failed_at: tsAt("2026-12-15T17:15:00.000Z"),
};

Deno.test("FeedEntrySchema: each recording status holds exactly its own fields", () => {
  const ok = (recording: unknown) => FeedEntrySchema.safeParse({ ...entry(), recording }).success;
  assertEquals([PENDING, FAILED, entry().recording].map(ok), [true, true, true]);
  // An entry can never look complete while it lists what is still to be recorded.
  assertEquals(ok({ ...entry().recording, documents: [] }), false);
  assertEquals(ok({ ...PENDING, recorded_at: tsAt("2026-12-15T16:00:05.000Z") }), false);
  assertEquals(ok({ ...FAILED, reason: "Error: no document to update" }), false);
  assertEquals(ok({ ...PENDING, documents: Array(FEED_MAX_DOCUMENTS + 1).fill(PENDING.documents[0]) }), false);
  assertEquals(FeedEntrySchema.safeParse({ ...entry(), recording: undefined }).success, false);
});

Deno.test("FeedEntrySchema refuses an entry about nothing, and more parts than the cap", () => {
  assertEquals(FeedEntrySchema.safeParse(entry({ about: [], query_by_about: [] })).success, false);
  const part = entry().parts[0];
  const tooMany = entry({ parts: Array.from({ length: 51 }, () => part) });
  assertEquals(FeedEntrySchema.safeParse(tooMany).success, false);
});

Deno.test("FeedEntrySchema accepts a part in any registered collection, a written part, and a role-name uid", () => {
  const e = entry({
    action: "update-role",
    about: [{ collection: "roles", uid: "customer-admin" }],
    query_by_about: ["roles:customer-admin"],
    parts: [
      { collection: "roles", uid: "customer-admin", operation: "updated", changes: [] },
      { collection: "stock", uid: fid("product1"), operation: "written", changes: [] },
    ],
  });
  assertEquals(FeedEntrySchema.safeParse(e).success, true);
});

// ─── entryAccessibleTo ──────────────────────────────────────────────────────

const scope = (s: Partial<ReaderScope>): ReaderScope => ({ global: [], nodes: {}, contact: null, ...s });

/** The same organization entry, but its part changes no grant: the feed's Phase 2 shape. */
const nonAccess = (overrides: Partial<FeedEntry> = {}) =>
  entry({
    parts: [{
      collection: "organizations",
      uid: ORG,
      operation: "updated",
      changes: [{ path: "name", label: "Name", before: "Acme", after: "Acme Inc" }],
    }],
    ...overrides,
  });

Deno.test("entryAccessibleTo: the main record's read permission globally, and each contact the entry is about", () => {
  assertEquals(entryAccessibleTo(nonAccess()), {
    global: ["organizations.read"],
    nodes: {},
    contacts: [CONTACT],
  });
  assertEquals(encodeAccessibleTo(entryAccessibleTo(nonAccess())), [`contact@${CONTACT}`, "organizations.read@*"]);
});

Deno.test("entryAccessibleTo: a holder of another collection's read does not match", () => {
  const access = entryAccessibleTo(nonAccess());
  assertEquals(canAccess(access, scope({ global: ["orders.read", "invoices.read"] })), false);
  assertEquals(canAccess(access, scope({ global: ["organizations.read"] })), true);
});

Deno.test("entryAccessibleTo: the contact an entry is about reads it as themselves, another contact does not", () => {
  const access = entryAccessibleTo(nonAccess());
  assertEquals(canAccess(access, scope({ contact: CONTACT })), true);
  assertEquals(canAccess(access, scope({ contact: fid("contact2") })), false);
});

Deno.test("entryAccessibleTo: a node permission held at the entry's node does not reach an organizations entry", () => {
  // `organizations.read` cannot be held at a node, so a customer holding
  // `orders.read@organization` at the node reaches it only as the contact it
  // is about (or, for an access change, through `roleGrants.read`).
  const access = entryAccessibleTo(nonAccess({
    about: [{ collection: "organizations", uid: PROJECT }],
    query_by_about: [`organizations:${PROJECT}`],
  }));
  assertEquals(access.nodes, {});
  assertEquals(canAccess(access, scope({ nodes: { "orders.read": [PROJECT] } })), false);
});

Deno.test("entryAccessibleTo: an entry not recorded, or failed, is for global holders alone", () => {
  // An access change about a contact, at a node: everything that widens a recorded entry.
  for (const recording of [PENDING, FAILED]) {
    assertEquals(encodeAccessibleTo(entryAccessibleTo(entry({ recording }))), ["organizations.read@*"], recording.status);
  }
});

Deno.test("entryAccessibleTo: a voided bill is for bill readers, a voided invoice for invoice readers", () => {
  const voided = (collection: "invoices" | "purchase-bills") =>
    entryAccessibleTo(entry({ action: "void-invoice", about: [{ collection, uid: fid("doc") }], parts: [] }));
  assertEquals(encodeAccessibleTo(voided("invoices")), ["invoices.read@*"]);
  assertEquals(encodeAccessibleTo(voided("purchase-bills")), ["bills.read@*"]);
});

Deno.test("entryAccessibleTo: a file's entry is read under the record it hangs from", () => {
  const file = { collection: "files" as const, uid: fid("file") };
  const about = [{ collection: "purchase-bills" as const, uid: fid("bill") }, file];
  assertEquals(encodeAccessibleTo(entryAccessibleTo(entry({ action: "request-file-purge", about, parts: [] }))), ["bills.read@*"]);
  assertEquals(encodeAccessibleTo(entryAccessibleTo(entry({ action: "request-file-purge", about: [file], parts: [] }))), []);
});

// ── access changes: roleGrants.read ─────────────────────────────────────────

Deno.test("entryAccessibleTo: an access change adds roleGrants.read globally and at the node whose grants moved", () => {
  assertEquals(encodeAccessibleTo(entryAccessibleTo(entry())), [
    `contact@${CONTACT}`,
    "organizations.read@*",
    "roleGrants.read@*",
    `roleGrants.read@${ORG}`,
  ]);
});

Deno.test("entryAccessibleTo: a customer admin at the moved node reads it; at another node, or with another node permission, does not", () => {
  const access = entryAccessibleTo(entry());
  assertEquals(canAccess(access, scope({ nodes: { "roleGrants.read": [ORG] } })), true);
  assertEquals(canAccess(access, scope({ nodes: { "roleGrants.read": [PROJECT] } })), false);
  assertEquals(canAccess(access, scope({ nodes: { "roleGrants.create": [ORG], "orders.read": [ORG] } })), false);
  assertEquals(canAccess(access, scope({ global: ["roleGrants.read"] })), true);
});

Deno.test("entryAccessibleTo: moved nodes come from parts, not about — a merge's untouched side gets no node value", () => {
  // A merge names both sides in `about`; only the survivor's rows moved.
  const access = entryAccessibleTo(entry({
    action: "merge-organization",
    about: [
      { collection: "organizations", uid: ORG },
      { collection: "organizations", uid: PROJECT },
    ],
    query_by_about: [`organizations:${ORG}`, `organizations:${PROJECT}`],
  }));
  assertEquals(access.nodes, { "roleGrants.read": [ORG] });
});

Deno.test("entryAccessibleTo: a login-copy change alone grants roleGrants.read globally, at no node", () => {
  // A contact-side writer that records the copy but no organization part:
  // nothing names a node, so no node holder is granted — fail closed.
  const access = entryAccessibleTo(entry({
    action: "update-contact",
    about: [{ collection: "contacts", uid: CONTACT }, { collection: "users", uid: USER }],
    query_by_about: [`contacts:${CONTACT}`, `users:${USER}`],
    parts: [{
      collection: "users",
      uid: USER,
      operation: "updated",
      changes: [{ path: "organization_roles", label: "Roles at organizations", before: `customer@${ORG}`, after: null }],
    }],
  }));
  assertEquals(encodeAccessibleTo(access), [`contact@${CONTACT}`, "contacts.read@*", "roleGrants.read@*"]);
});

Deno.test("entryAccessibleTo: a claimed contact's login copy plus its node parts reaches that node's customer admins, not contacts.read", () => {
  // `claim-contact` is about a LOGIN (subject `users`), though its noun is a
  // contact: `contacts.read` holders must not read who gained access.
  const access = entryAccessibleTo(entry({
    action: "claim-contact",
    about: [{ collection: "users", uid: USER }, { collection: "contacts", uid: CONTACT }],
    query_by_about: [`users:${USER}`, `contacts:${CONTACT}`],
    parts: [
      {
        collection: "users",
        uid: USER,
        operation: "updated",
        changes: [{ path: "organization_roles", label: "Roles at organizations", before: null, after: `customer@${ORG}` }],
      },
      {
        collection: "organizations",
        uid: ORG,
        operation: "updated",
        changes: [{ path: "contacts.0.roles", label: "Roles", before: "customer", after: "customer" }],
      },
    ],
  }));
  assertEquals(encodeAccessibleTo(access).sort(), [
    `contact@${CONTACT}`,
    `roleGrants.read@${ORG}`,
    "roleGrants.read@*",
    "users.read@*",
  ].sort());
  assertEquals(canAccess(access, scope({ nodes: { "roleGrants.read": [ORG] } })), true);
  assertEquals(canAccess(access, scope({ nodes: { "roleGrants.read": [PROJECT] } })), false);
  assertEquals(canAccess(access, scope({ global: ["contacts.read"] })), false);
});

Deno.test("entryAccessibleTo: a global role assignment grants roleGrants.read globally only", () => {
  const access = entryAccessibleTo(entry({
    action: "assign-user-roles",
    about: [{ collection: "users", uid: USER }],
    query_by_about: [`users:${USER}`],
    parts: [{
      collection: "users",
      uid: USER,
      operation: "updated",
      changes: [{ path: "roles", label: "Roles", before: null, after: "warehouse" }],
    }],
  }));
  assertEquals(encodeAccessibleTo(access), ["roleGrants.read@*", "users.read@*"]);
});

Deno.test("entryAccessibleTo: a path that only resembles a grant path is not one", () => {
  for (const path of ["contacts.roles", "contacts.0.roles.0", "roles.0", "contacts.x.roles", "organization_roles.0"]) {
    const access = entryAccessibleTo(nonAccess({
      parts: [{ collection: "organizations", uid: ORG, operation: "updated", changes: [{ path, label: "x", before: null, after: "y" }] }],
    }));
    assertEquals(access.global, ["organizations.read"], path);
  }
  // A grant path on the wrong collection is not one either.
  const wrong = entryAccessibleTo(nonAccess({
    parts: [{ collection: "contacts", uid: CONTACT, operation: "updated", changes: [{ path: "roles", label: "x", before: null, after: "y" }] }],
  }));
  assertEquals(wrong.global, ["organizations.read"]);
});

Deno.test("entryAccessibleTo: an entry about a role is for roles.read holders alone", () => {
  const access = entryAccessibleTo(entry({
    action: "update-role",
    about: [{ collection: "roles", uid: "customer" }],
    query_by_about: ["roles:customer"],
    parts: [{
      collection: "roles",
      uid: "customer",
      operation: "updated",
      changes: [{ path: "permissions", label: "Permissions", before: "orders.read", after: "orders.read@organization" }],
    }],
  }));
  // A role DEFINITION edit is not a grant: no roleGrants.read.
  assertEquals(encodeAccessibleTo(access), ["roles.read@*"]);
});
