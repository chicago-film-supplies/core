/**
 * Feed entry — Firestore collection: `feed-entries`.
 *
 * ONE entry per ACTION, written in the same write as the change it records:
 * what was done, by whom, about which records, and per document written, what
 * changed. It replaces the per-document `activities` rows (`./activity.ts`),
 * which stay untouched until the manager's feed moves over (plan
 * `api-cloudrun/.claude/plans/one-activity-feed.md`, Phase 4).
 *
 * ## It is a record, never a trigger
 *
 * Nothing reads an entry to decide what to do. An entry is a `create` of a
 * freshly minted id, so writing one reads nothing and adds nothing to the
 * transaction's lock set; a writer that read a sequence number or a "last entry"
 * document to write one would turn every action into a hot-doc race.
 *
 * ## No stored names, and no stored access decision
 *
 * - `actor` carries no name, as an `ActorRef` carries none: a stored staff name
 *   is what customers must never see. It is not an `ActorRef` because it also
 *   states the actor's kind and contact. Whether the actor was staff is DERIVED as of
 *   `at` from the actor's `role_history` and the role's immutable `staff` flag,
 *   so someone who leaves CFS stays staff on what they did as staff.
 * - Who may read an entry is worked out when it is INDEXED, by
 *   `entryAccessibleTo` (`@cfs/core/utils/feed`). Storing it would freeze an
 *   access decision into a record that outlives it.
 *
 * ## Retention
 *
 * `expires_at` is the TTL field (`local.firestore_ttls` in
 * `api-cloudrun/infra/firestore.tf`), 400 days from the write. A TTL registered
 * against a field no document carries is silently inert, which is why the
 * field is required.
 *
 * @module
 */
import { z } from "zod";
import { FirestoreTimestamp, type FirestoreTimestampType } from "./common.ts";
import { AnyUid, FirestoreId } from "./_uid.ts";
import { chicagoInstant } from "./_datetime.ts";
import type { Permission } from "./permissions.ts";
import { ActivityChange, type ActivityChangeType, type ActorKind, ActorKindEnum } from "./activity.ts";
import type { CollectionName } from "./mod.ts";

/**
 * Collections an entry's `about` can name.
 *
 * ⚠️ **A closed list, and deliberately not `CollectionName`**, for the reasons
 * `ACTIVITY_SUBJECT_COLLECTIONS` (`./activity.ts`) gives: the registry carries
 * collections that can never be a subject, and a closed list is the only form
 * that validates at runtime. It holds what Phase 1's actions are about; Phase 2
 * widens it as each action joins.
 */
export const FEED_SUBJECT_COLLECTIONS: readonly [
  "contacts",
  "organizations",
  "roles",
  "users",
] = [
  "contacts",
  "organizations",
  "roles",
  "users",
];
/** A collection a feed entry can be about. */
export type FeedSubjectCollection = typeof FEED_SUBJECT_COLLECTIONS[number];
/** Zod schema for {@link FeedSubjectCollection}. */
export const FeedSubjectCollectionEnum: z.ZodType<FeedSubjectCollection> = z.enum(FEED_SUBJECT_COLLECTIONS);

/**
 * The permission that reads each subject collection's documents.
 *
 * `entryAccessibleTo` puts it into every value of an entry's `accessible_to`,
 * so staff holding `orders.read` but not `invoices.read` do not match an entry
 * about an invoice. Not derivable from the collection name (`./activity.ts`
 * records the two it gets wrong), so it is a map, total by type.
 */
export const FEED_READ_PERMISSION_BY_COLLECTION: Readonly<Record<FeedSubjectCollection, Permission>> = {
  contacts: "contacts.read",
  organizations: "organizations.read",
  roles: "roles.read",
  users: "users.read",
};

/**
 * Every feed action id.
 *
 * 🔴 **An action id IS the transaction id of the write that records it**, where
 * one exists, so the feed and the propagation record join on one string and a
 * change has one name. A change made inside another transaction takes THAT
 * transaction's id: role rows changed in an organization save are
 * `update-organization` entries, never a separate action.
 *
 * `tests/feed.test.ts` asserts this tuple equals {@link FEED_ACTIONS}' keys in
 * both directions, and that every id is a declared transaction. Written out
 * rather than `as const`, which JSR's declaration emit gets wrong (core#43).
 */
export const FEED_ACTION_IDS: readonly [
  "create-organization",
  "update-organization",
  "reparent-organization",
  "merge-organization",
  "create-contact",
  "update-contact",
  "merge-contact",
  "create-user",
  "update-user",
  "delete-user",
  "complete-registration",
  "claim-contact",
  "create-role",
  "update-role",
  "delete-role",
  "assign-user-roles",
] = [
  "create-organization",
  "update-organization",
  "reparent-organization",
  "merge-organization",
  "create-contact",
  "update-contact",
  "merge-contact",
  "create-user",
  "update-user",
  "delete-user",
  "complete-registration",
  "claim-contact",
  "create-role",
  "update-role",
  "delete-role",
  "assign-user-roles",
];

/** One feed action id. */
export type FeedAction = typeof FEED_ACTION_IDS[number];
/** Zod schema for {@link FeedAction}. */
export const FeedActionEnum: z.ZodType<FeedAction> = z.enum(FEED_ACTION_IDS);

/** One row of {@link FEED_ACTIONS}. */
export interface FeedActionDefinition {
  /** Plain past-tense wording, for the headline: "changed an organization". */
  wording: string;
  /** The collection of the entry's MAIN record, whose read permission the headline needs. */
  subject: FeedSubjectCollection;
}

/**
 * Every action, keyed by id. `Readonly<Record<FeedAction, …>>` makes an id with
 * no row a type error; the both-ways test makes a row with no id one. There is
 * no per-action read permission: it is read from the subject collection
 * ({@link FEED_READ_PERMISSION_BY_COLLECTION}).
 */
export const FEED_ACTIONS: Readonly<Record<FeedAction, FeedActionDefinition>> = {
  "create-organization": { wording: "created an organization", subject: "organizations" },
  "update-organization": { wording: "changed an organization", subject: "organizations" },
  "reparent-organization": { wording: "moved an organization", subject: "organizations" },
  "merge-organization": { wording: "merged two organizations", subject: "organizations" },
  "create-contact": { wording: "created a contact", subject: "contacts" },
  "update-contact": { wording: "changed a contact", subject: "contacts" },
  "merge-contact": { wording: "merged two contacts", subject: "contacts" },
  "create-user": { wording: "created a login", subject: "users" },
  "update-user": { wording: "changed a login", subject: "users" },
  "delete-user": { wording: "deleted a login", subject: "users" },
  "complete-registration": { wording: "registered and linked a login", subject: "users" },
  // ⚠️ The first action whose noun is not its subject, deliberately: the entry
  // records a LOGIN's grants opening, and the subject sets the read permission.
  // `contacts.read` would show a login's access to everyone who reads contacts.
  "claim-contact": { wording: "linked a login to a contact", subject: "users" },
  "create-role": { wording: "created a role", subject: "roles" },
  "update-role": { wording: "changed a role", subject: "roles" },
  "delete-role": { wording: "deleted a role", subject: "roles" },
  "assign-user-roles": { wording: "changed someone's roles", subject: "users" },
};

/** Who did it. No name: see this module's header. */
export interface FeedActorType {
  kind: ActorKind;
  /** The user (or bot slug, for an integration or script) answerable for it. */
  uid: string;
  /** The contact the user's login is linked to, when there is one. */
  uid_contact: string | null;
  /** The connected app that acted for the user, as on `ActorRef.client`. */
  client?: { client_id: string; name: string };
}

/** Zod schema for {@link FeedActorType}. */
export const FeedActor: z.ZodType<FeedActorType> = z.strictObject({
  kind: ActorKindEnum.meta({ column: true, label: "Actor Kind" }),
  // Free-form as `ActorRef.uid` is: a bot slug or script name is not a document id.
  uid: z.string().min(1).max(200),
  uid_contact: FirestoreId.nullable(),
  client: z.strictObject({
    client_id: z.string().min(1),
    // The app's own label for itself: not a person's name.
    name: z.string().min(1).max(255).meta({ pii: "none" }),
  }).optional(),
});

/** One record an entry is about. */
export interface FeedAboutType {
  collection: FeedSubjectCollection;
  uid: string;
}

/** Zod schema for {@link FeedAboutType}. */
export const FeedAbout: z.ZodType<FeedAboutType> = z.strictObject({
  collection: FeedSubjectCollectionEnum,
  uid: AnyUid,
});

const FEED_PART_OPERATIONS = ["created", "updated", "deleted", "written"] as const;
/**
 * What the write did to one document. Past tense, as `ActivityOperation`.
 * `written` is a `set` on a document the write did not read first, so there is
 * no before value and no way to tell an insert from an overwrite.
 */
export type FeedPartOperation = typeof FEED_PART_OPERATIONS[number];
/** Zod schema for {@link FeedPartOperation}. */
export const FeedPartOperationEnum: z.ZodType<FeedPartOperation> = z.enum(FEED_PART_OPERATIONS);

/** One document the action wrote, and what changed in it. */
export interface FeedPartType {
  /** Any registered collection: a part can be a booking or a stock projection, which are never subjects. */
  collection: CollectionName;
  uid: string;
  operation: FeedPartOperation;
  changes: ActivityChangeType[];
}

/**
 * A collection name, checked by shape only. `CollectionName` is derived from
 * the registry this module is part of, so a runtime check against it would be
 * circular; `api-cloudrun`'s writer passes the name it wrote to.
 */
const FeedPartCollection: z.ZodType<CollectionName> = z.custom<CollectionName>(
  (v) => typeof v === "string" && /^[a-z][a-z-]*$/.test(v),
  { message: "Must be a collection name" },
);

/** Zod schema for {@link FeedPartType}. */
export const FeedPart: z.ZodType<FeedPartType> = z.strictObject({
  collection: FeedPartCollection,
  uid: AnyUid,
  operation: FeedPartOperationEnum,
  changes: z.array(ActivityChange).max(50),
});

/** The most parts one entry stores; the rest are counted in `parts_omitted`. */
export const FEED_MAX_PARTS = 50;

/** Retention: an entry expires this many days after it is written. */
export const FEED_RETENTION_DAYS = 400;

/** One action, as recorded. */
export interface FeedEntry {
  uid: string;
  action: FeedAction;
  at: string;
  at_fs: FirestoreTimestampType;
  actor: FeedActorType;
  uid_parent_entry: string | null;
  about: FeedAboutType[];
  query_by_about: string[];
  parts: FeedPartType[];
  parts_omitted: number;
  request_id: string | null;
  created_at: FirestoreTimestampType;
  expires_at: FirestoreTimestampType;
}

/** The `query_by_about` mirror: `<collection>:<uid>` of each `about` entry, in order. */
export function feedAboutKeys(about: readonly FeedAboutType[]): string[] {
  return about.map((a) => `${a.collection}:${a.uid}`);
}

/** Zod schema for the full feed entry Firestore document. */
export const FeedEntrySchema: z.ZodType<FeedEntry> = z.strictObject({
  uid: FirestoreId,
  action: FeedActionEnum.meta({ column: true, label: "Action" }),
  // The `at` / `at_fs` pairing, for the reason `Activity.at` gives: a
  // Chicago-offset string sorts wrong across the autumn fall-back hour.
  at: chicagoInstant().meta({ serverSortVia: "at_fs", column: true, label: "When" }),
  at_fs: FirestoreTimestamp,
  actor: FeedActor,
  // Work continuing in a later write (a merge's next step, a finalize) points
  // at the first entry, and shows under it.
  uid_parent_entry: FirestoreId.nullable(),
  about: z.array(FeedAbout).min(1).max(100),
  query_by_about: z.array(z.string()).max(100),
  parts: z.array(FeedPart).max(FEED_MAX_PARTS),
  // Parts past the cap, so a truncated entry says so: the 1 MiB document limit
  // is a hard write failure, not a truncation.
  parts_omitted: z.int().min(0),
  request_id: z.string().max(200).nullable(),
  created_at: FirestoreTimestamp.meta({ column: true, label: "Recorded" }),
  expires_at: FirestoreTimestamp,
}).superRefine((entry, ctx) => {
  if (feedAboutKeys(entry.about).join(" ") !== entry.query_by_about.join(" ")) {
    ctx.addIssue({
      code: "custom",
      path: ["query_by_about"],
      message: "query_by_about must be <collection>:<uid> of each about entry, in order",
    });
  }
}).meta({
  title: "FeedEntry",
  collection: "feed-entries",
  displayDefaults: {
    columns: ["at", "actor.kind", "action", "created_at"],
    filters: { "actor.kind": [], action: [] },
    sort: { column: "at", direction: "desc" },
  },
});
