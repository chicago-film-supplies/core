/**
 * The feed entry, its action catalog, and who may read an entry.
 *
 * Plan: `api-cloudrun/.claude/plans/one-activity-feed.md`, *Core spec for Phase 1*.
 */
import { assert, assertEquals } from "@std/assert";
import {
  FEED_ACTION_IDS,
  FEED_ACTIONS,
  FEED_READ_PERMISSION_BY_COLLECTION,
  FEED_SUBJECT_COLLECTIONS,
  feedAboutKeys,
  type FeedEntry,
  FeedEntrySchema,
  schemas,
} from "../src/schemas/mod.ts";
import { transactions } from "../src/schemas/propagation/mod.ts";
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
    created_at: tsAt("2026-12-15T16:00:00.000Z"),
    expires_at: tsAt("2028-01-19T16:00:00.000Z"),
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
  assertEquals(undeclared, [], `feed actions with no transaction: ${undeclared.join(", ")}`);
});

Deno.test("every subject collection has a read permission, and every action's subject is one", () => {
  for (const c of FEED_SUBJECT_COLLECTIONS) assert(FEED_READ_PERMISSION_BY_COLLECTION[c], c);
  for (const id of FEED_ACTION_IDS) {
    assert((FEED_SUBJECT_COLLECTIONS as readonly string[]).includes(FEED_ACTIONS[id].subject), id);
  }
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

Deno.test("entryAccessibleTo: the main record's read permission globally, and each contact the entry is about", () => {
  assertEquals(entryAccessibleTo(entry()), {
    global: ["organizations.read"],
    nodes: {},
    contacts: [CONTACT],
  });
  assertEquals(encodeAccessibleTo(entryAccessibleTo(entry())), [`contact@${CONTACT}`, "organizations.read@*"]);
});

Deno.test("entryAccessibleTo: a holder of another collection's read does not match", () => {
  const access = entryAccessibleTo(entry());
  assertEquals(canAccess(access, scope({ global: ["orders.read", "invoices.read"] })), false);
  assertEquals(canAccess(access, scope({ global: ["organizations.read"] })), true);
});

Deno.test("entryAccessibleTo: the contact an entry is about reads it as themselves, another contact does not", () => {
  const access = entryAccessibleTo(entry());
  assertEquals(canAccess(access, scope({ contact: CONTACT })), true);
  assertEquals(canAccess(access, scope({ contact: fid("contact2") })), false);
});

Deno.test("entryAccessibleTo: a node permission held at the entry's node does not reach an organizations entry", () => {
  // `organizations.read` cannot be held at a node, so a customer holding
  // `orders.read@organization` at the node reaches an access entry only as the
  // contact it is about. The node arm applies once an action's subject is a
  // collection whose read can be held at a node (orders, fulfillments, invoices).
  const access = entryAccessibleTo(entry({
    about: [{ collection: "organizations", uid: PROJECT }],
    query_by_about: [`organizations:${PROJECT}`],
  }));
  assertEquals(access.nodes, {});
  assertEquals(canAccess(access, scope({ nodes: { "orders.read": [PROJECT] } })), false);
});

Deno.test("entryAccessibleTo: an entry about a role is for roles.read holders alone", () => {
  const access = entryAccessibleTo(entry({
    action: "update-role",
    about: [{ collection: "roles", uid: "customer" }],
    query_by_about: ["roles:customer"],
  }));
  assertEquals(encodeAccessibleTo(access), ["roles.read@*"]);
});
