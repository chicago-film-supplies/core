/**
 * Organization document schema — Firestore collection: organizations
 */
import { z } from "zod";
import { FirestoreId, RoleId, ThreadId, XeroId } from "./_uid.ts";
import { checkNameKey, EMPTY_NAME_KEY_MESSAGE, hasNameKey, NameKey } from "./_name-key.ts";
import {
  ActorRef,
  type ActorRefType,
  Address,
  type AddressType,
  Email,
  EmailListInput,
  FirestoreTimestamp,
  type FirestoreTimestampType,
  JurisdictionEnum,
  type JurisdictionType,
  NameField,
  type NameParts,
  NamePartsFields,
  NamePartsFieldsInput,
  type NamePartsInput,
  OrgPathNode,
  type OrgPathNodeType,
  Phone,
  PhoneListInput,
  TimestampFields,
} from "./common.ts";

/**
 * Contact reference embedded in an organization document.
 * `name` is the server-derived display string (see `deriveName` in common.ts).
 */
export interface OrganizationContactType extends NameParts {
  uid: string;
  name: string;
  roles: string[];
}

/** Zod schema for a contact reference embedded in an organization. */
export const OrganizationContact: z.ZodType<OrganizationContactType> = z.strictObject({
  uid: FirestoreId,
  ...NamePartsFields,
  name: NameField,
  // Role IDs: what this person may read at THIS node (customer-access-scoping).
  // Each counts only for its `@organization` permissions, and is copied to the
  // linked user's `organization_roles` in the same transaction.
  roles: z.array(RoleId).meta({ column: true, label: "Roles" }),
});

/**
 * The three levels of the organization tree, root first.
 *
 * ⚠️ **`as const` on a tuple is the core#43 construct** — its declaration is not
 * syntactically derivable, so `deno task check:declarations` needs the type
 * written out or JSR publishes a wrong `.d.ts`. Hence the explicit annotation
 * rather than a bare `as const`.
 *
 * ⚠️ **There is no stored `level` field, and there must not be.** The level is
 * `ORG_LEVELS[path.length - 1]` — read off `path`, so the entire class of
 * "`level` says department but the node sits at depth 2" is unrepresentable
 * rather than policed. Same for root, parent and the composed display name.
 */
export const ORG_LEVELS: readonly ["organization", "project", "department"] = [
  "organization",
  "project",
  "department",
] as const;

/** One level of the organization tree. */
export type OrgLevel = typeof ORG_LEVELS[number];

/**
 * Full organization document schema (Firestore document shape).
 */
export interface Organization {
  uid: string;
  /**
   * Self-inclusive ancestor chain, root first: `[org, project, department]`.
   * `path.at(-1).uid === uid`.
   *
   * **THE structural fact.** Level, root, parent and the composed display name
   * are all READ OFF IT (`orgLevel` / `orgRootUid` / `orgParentUid` /
   * `composeOrgName` in `@cfs/core/utils/organizations`), so none of them can
   * drift from it — there is no `level`, `uid_parent` or `uid_root` to disagree.
   *
   * Same name, same shape and same recurrence as `order.items[].path`
   * (`core/src/utils/order-lines.ts` documents self-inclusive):
   *
   *     path = [...parent.path, { uid, name, derived }]
   *
   * ⚠️ **`path`, not `uid_path` or `uid_tree`.** `core/CLAUDE.md` § *UID
   * property naming* reserves `uid_{descriptor}` for a SCALAR reference to one
   * other document, and `_uid.ts` puts array-element ids in a deliberately
   * separate concern — its shape table already reads *"`ItemUid` …
   * `path[]` segments"*, so `path` is this codebase's established name for a
   * self-inclusive ancestor chain of ids.
   *
   * ⚠️ **No `.default([])`.** `item.path` carries one and it never
   * materializes: `validateBeforeWrite` writes the RAW document and discards
   * `result.data`. Construct this completely.
   *
   * `.optional()` for one release cycle — the expand third of the additive
   * rollout. It becomes required once the corpus is backfilled.
   */
  path: OrgPathNodeType[];
  /**
   * Flat mirror of `path.map(n => n.uid)` — **FIRESTORE-ONLY, for exactly one
   * reader.**
   *
   * Firestore's `array-contains` compares whole elements, so it cannot match a
   * uid inside an array of objects; this is what makes
   * `where("query_by_path", "array-contains", uid)` answer "every
   * descendant of X". ⚠️ **Typesense needs no mirror at all** —
   * `enable_nested_fields` is on, so it indexes `path.uid` natively and
   * `filter_by: path.uid:=X` answers the same question. Every *read* surface
   * uses Typesense; the mirror exists for the rename cascade's `scanCascadeIds`,
   * which is a write path and therefore cannot depend on a rebuildable,
   * eventually-consistent projection.
   *
   * 🔴 **`query_by_path`, NOT `query_by_organizations` — and the departure from
   * the `query_by_<collection>` convention is deliberate.** On every other
   * collection that name means *"the organizations this document is attached
   * to"*; here it would mean *"my ancestors, including me"*. Two meanings under
   * one name in one codebase is a reader trap, and it is also literally
   * unguardable: an arm of api-cloudrun's org-tree ratchet asserting that
   * nothing hand-builds this array could not tell an org node's chain from the
   * five legitimate `contacts.query_by_organizations` writers — which sit in the
   * same two files it has to walk.
   *
   * So this one names the QUESTION — *"whose path am I in?"* — rather than a
   * target collection it does not really point at. The convention still holds
   * wherever the field really is a list of foreign uids
   * (`contacts.query_by_organizations`, `organizations.query_by_contacts`).
   */
  query_by_path: string[];
  /**
   * `foldName` of this node's OWN name, `path.at(-1).name`. Written only by
   * `computeOrganizationNode`, beside the `path` it is derived from. The guard on
   * top-level names looks it up by equality, then keeps the live roots that are
   * not an {@link Organization.individual}.
   */
  name_key: string;
  /**
   * Provenance for an AUTO-MINTED node, so a later realignment can find the
   * population when someone names the real production. `null` on an
   * operator-named node.
   *
   * ⚠️ Distinct from `path[i].derived`, which is the ANCESTORS' state
   * denormalized so a leaf renders its own label with no fan-out. Two facts, not
   * two spellings — and they overlap in exactly one place, which the tree
   * validator pins: `derived_from === null ⟺ path.at(-1).derived === false`.
   */
  derived_from: { source_uid: string; reason: "minted-root" | "minted-project" | "minted-department" } | null;
  /**
   * The `department-types` catalog entry this DEPARTMENT node is named from —
   * `null` on an organization or project node, and on a *derived* department.
   *
   * 🔴 **Stored as a REF, not just a matching name.** Storing only the name
   * means a catalog rename cannot find its population — the same *"pair on what
   * the field is a fact about"* rule that governs every carry-forward in this
   * codebase. `path.at(-1).name` stays a denorm of the catalog entry's name and
   * a rename cascades to it (bounded: a department is a LEAF, so its name
   * appears in no other node's `path`).
   */
  uid_department_type: string | null;
  /**
   * When this node last saw meaningful activity — the key search sorts dormant
   * rows LAST on (api-cloudrun#979). Nothing is ever hidden: a dormant project
   * back for reshoots stays findable and pickable, and returns to the top the
   * moment its first new order stamps it.
   *
   * `max(created_at, latest meaningful order/invoice activity in the subtree)`,
   * where one document's candidate is `max(event time, the order's latest
   * destinations[].dates.collection_end)` — so a
   * rental still out keeps its whole chain on top until it returns.
   *
   * 🔴 **The only valid stored value is a Firestore `Timestamp`.** Never `null`,
   * never an ISO string: it is a machine instant like `created_at`, not a
   * business datetime, so the Chicago offset form does not apply. The
   * `created_at` floor is what makes it non-nullable — a never-used node carries
   * its creation time, derived rather than guessed.
   *
   * 🔴 **Written ONLY by api-cloudrun's Eventarc stamper, the backfill, and every
   * organization CREATE writer (`= created_at`).** In neither input schema. The
   * stamper writes a narrow field update — no `version` or `updated_at` bump,
   * never through `updateOrganization` — so a stamp fires no rename, Xero or tax
   * cascade.
   *
   * "Dormant" is DERIVED at read time — `ORGANIZATION_DORMANT_AFTER_DAYS` /
   * `isOrganizationDormant` in `@cfs/core/utils/organizations` — never stored.
   *
   * Required at every depth, roots included, never `.nullable()` and never
   * `.default()` (core#95). Tightened once both corpora were backfilled (334/334
   * prod and dev, 2026-09-13), so a create writer that forgets it is a loud 400.
   *
   * It replaced the project-level `dates: { start, wrap }` shoot window, whose
   * only reader was the editor; that key and the never-written `last_order` were
   * deleted in the same beta.
   */
  activity_at: FirestoreTimestampType;
  /**
   * The uids of every organization MERGED into this one, carried transitively
   * (api-cloudrun#1153) — `survivor ∪ loser ∪ loser.merged_from` at each merge.
   *
   * ⭐ **A record of an event, not a denorm of a structure**: written once, when
   * a merge deletes the loser, and never recomputed. What it buys is
   * findability: a merge deliberately leaves HISTORY pointing at the loser —
   * saved statements keep their `uid_organization` and frozen heading, activity
   * keeps its `subject`, comment sources keep theirs — and a reader that wants
   * "everything that was this customer's" asks `[uid, ...merged_from]`.
   *
   * Optional, and absent means `[]`: only a merge writes it, and there is no
   * backfill because no merge preceded the field.
   *
   * 🔴 **The AUTHORITATIVE side of the merge link** (api-cloudrun#978). It also
   * names losers that were deleted, which {@link Organization.merged_to} cannot,
   * because a deleted node has no document to carry it. ⚠️ A reader widens
   * through it from a LIVE node only: a tombstone that is re-pointed keeps
   * the `merged_from` it carried forward, and that list is history, not a scope.
   */
  merged_from?: string[];
  /**
   * Set on a **TOMBSTONE**: a merged-away node that could not be deleted
   * because it still carries money under its own Xero contact
   * (api-cloudrun#978). Names the LIVE HEAD, which is the node whose
   * `merged_from` lists this one. Absent means the node is live.
   *
   * ⭐ **Why a tombstone instead of moving the money.** Invoices, credit notes,
   * settlements and their orders stay on the loser untouched, along with
   * their `counterparty.xero_id` snapshot, so the merge writes nothing to Xero. The
   * survivor's money readers widen through `[uid, ...merged_from]`.
   *
   * ⚠️ **A DENORM of `merged_from`, with ONE writer that maintains both sides**
   * (api-cloudrun's merge primitive): `n.merged_to = s ⇒ s.merged_from ∋ n`, and
   * `s` is itself live. The cross-document half is `validateMergeLinks` in
   * `@cfs/core/utils/organizations`, never this schema, because a write-path
   * refinement reads one document.
   *
   * ⚠️ **Liveness is DERIVED by `isOrgTombstone`, never filtered in Firestore.**
   * Optional with no backfill (owner, 2026-09-28): no reader asks
   * `where("merged_to", "==", null)`, which would miss every document without
   * the key. A tombstone is DORMANT (`isOrganizationDormant`), stays in the
   * tree under its old parent with its `path` kept, and is refused as a write
   * target.
   *
   * ⚠️ **`merged_to`, not `uid_merged_to`**, which the § *UID property naming*
   * convention would suggest. The name pairs with `merged_from`, and the owner asked for it.
   */
  merged_to?: string;
  /**
   * The organization's **human-readable account number** — despite the name.
   *
   * 🔴 **It is NOT expendable CRMS surface area, and the name says otherwise, so
   * read this before acting on a CRMS cleanup.** CRMS is retired and the
   * workspace rule is that "CRMS correctness is expendable and never holds a
   * release" — true of the integration, false of this field. It is the account
   * number an operator reads and types, and the manager depends on it: it is a
   * member of `PRETTY_ID_FIELDS` (`manager/src/stores/schemas.ts`), so
   * `prettyHref` builds organization detail-page URLs from it
   * (`manager/src/primitives/createEntityRouteHandle.ts`), and it is the row
   * label fallback in `manager/src/types/store.ts`. Deleting it breaks every
   * organization deep link.
   *
   * ⚠️ **A rename is intended** (owner, 2026-09-08) — it is misnamed, not
   * misplaced. Until it lands, the name is the whole hazard. See core#94, which
   * also carries the denormalized copies on `DocumentOrganizationSnapshot`,
   * `Booking.organization` and `OutOfService.organization`.
   *
   * 🔴 **Nullable because a non-leaf node has no CRMS counterpart, which is a
   * real answer rather than "unknown".** `createOrganization` POSTs a live CRMS
   * member to obtain this, and a minted root or project must not create one.
   * ⭐ That is also consistent with reading it as an account number: only a real
   * account has one, and a minted ancestor is not an account.
   *
   * ⚠️ **`null` here is only meaningful because the minting writer stamps an
   * explicit `null`.** `orders.crms_id` reads identically and is REQUIRED,
   * because `createOrder` writes an explicit `null` — *same census, opposite
   * verdicts, and only the writer distinguishes them* (`core/CLAUDE.md`).
   */
  crms_id: number | null;
  xero_id: string | null;
  /**
   * This customer's standing jurisdiction claim — **level 2** of the
   * three-level precedence in `resolveJurisdiction` (`@cfs/core/utils/taxes`),
   * below the document's own `destinations[i].jurisdiction` and above the
   * derivation.
   *
   * ⚠️ **A standing CLAIM, not a hint.** There used to be a destination-master
   * level between this and the derivation; ranked above this it cancelled it on
   * all 8 repriceable jurisdiction-bearing orders, and ranked below it did
   * nothing, because nothing ever wrote it. It is gone. The escape hatch is
   * level 1 — a
   * Rantoul-claim organization taking a one-off Chicago delivery edits **that
   * destination's** entry on the document, so the document is never re-welded
   * to one jurisdiction the way `tax_profile` welds it. The order form must
   * still show WHICH level supplied each destination's answer.
   *
   * ⚠️ **The name is not `default_`.** "Default" reads as a fallback and this
   * is the top of the stored chain; the rename is what stops the next reader
   * re-deriving the precedence from the field name.
   *
   * `null`/absent asserts nothing and asks the next level. It does **not** mean
   * "no jurisdiction" — that answer is the `no_nexus` value, authorable here
   * like any other ({@link JurisdictionType}).
   *
   * ⚠️ **Load-bearing for the entire current corpus, not a tail case.** All 993
   * prod orders are CRMS-originated and the CRMS path does not seed level 1, so
   * level 1 is empty on every document that exists today and this level is what
   * answers for Kenwood, Waterloo West and Simeon. Phase 2 cannot delete
   * `tax_profile` before the CRMS cutover unless this stays.
   *
   * Optional through api-cloudrun#409 Phase 1.
   */
  jurisdiction_claim?: JurisdictionType | null;
  /**
   * Whether this customer is tax-exempt — a property of the CUSTOMER, which is
   * the half `tax_profile` welded to jurisdiction and could not separate.
   *
   * ⚠️ **Exemption is STICKY from either side**: the rule is
   * `org.tax_exempt || doc.tax_exempt === true`, never `doc ?? org`. A `false`
   * on a document must not un-exempt an exempt customer — that is a legal fact
   * about the buyer, not a per-order preference.
   *
   * ⚠️ **No `.default(false)`.** `organization.ts` deleted exactly that, on
   * exactly this shape, because the Typesense config declares the field
   * required and a `.default()` never materializes under `validateBeforeWrite`.
   *
   * Optional through api-cloudrun#409 Phase 1.
   */
  tax_exempt?: boolean;
  description?: string;
  emails: string[];
  phones: string[];
  billing_address: AddressType | null;
  contacts: OrganizationContactType[];
  query_by_contacts: string[];
  /**
   * Every role named in `contacts[].roles`, sorted and unique — the flat mirror
   * the role rename and the delete guard query with `array-contains`, which
   * cannot reach a field inside an array of objects. Checked by invariant 14.
   */
  query_by_roles: string[];
  /**
   * A person ordering for themselves, not a business: a ROOT in their own name
   * (invariant 15). Staff filter on it, and set or clear it; a move under a
   * parent clears it.
   *
   * An individual neither holds a unique name nor is refused one: two people may
   * share it. Their Xero contact is named with their number, because Xero refuses
   * two active contacts with one name.
   */
  individual: boolean;
  /**
   * Required. `createOrganization` stamps `threadDoc.uid` in the same
   * transaction that writes the organization. **291 of 291 prod and 313 of 313
   * dev organizations carry the key** (2026-08-23, `orderBy` key-presence) —
   * and dev's 22 native extras carrying it is what makes this a fact about the
   * writer rather than about the CRMS ingest.
   */
  uid_thread: string;
  version: number;
  created_by: ActorRefType;
  updated_by: ActorRefType;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/**
 * The ELEVEN invariants that read **ONE document and nothing else** — 1, 2, 3,
 * 4, the one-document half of 8, and 10–15 (13 is the merge link's
 * self-reference check, api-cloudrun#978; 14 the `query_by_roles` mirror; 15
 * an individual is a root).
 *
 * 🔴 **Their independence is the whole point.** The rest of the tree guard is a
 * fixed-point check — *"`path` equals what the recompute produces"* — which is
 * defined in terms of the normalizer and can therefore only ever agree with it.
 * When `computeInvoiceItemPaths` returned its input unchanged on a divider-less
 * invoice, exactly that shape of guard certified **79 provably-wrong items as
 * clean, corpus-wide**. So these are asserted DIRECTLY, and the parent-chain
 * recurrence is safe *because* they stand beside it.
 *
 * 🔴 **Invariant 1 is invisible to the existing drift guard, and that is why it
 * is here rather than in api-cloudrun.** `assertValidForWrite` /
 * `assertValidPatch` read `doc.uid` and compare it to `ref.id`; nothing checks
 * `path.at(-1).uid`. So `path` carries a SECOND copy of the document's own id
 * that only this refinement defends.
 *
 * ⚠️ Every arm is guarded on `path` being present, because `path` is
 * `.optional()` through the expand third of the rollout. That guard comes out
 * with the optionality.
 */
function checkOrganizationNode(doc: Organization, ctx: z.RefinementCtx): void {
  // 14. `query_by_roles` is exactly the roles named on the contact rows. Read
  //     before the `path` guard, since it does not read `path`.
  const named = [...new Set(doc.contacts.flatMap((c) => c.roles))].sort();
  const mirrored = [...doc.query_by_roles].sort();
  if (named.length !== mirrored.length || named.some((role, i) => role !== mirrored[i])) {
    ctx.addIssue({
      code: "custom",
      path: ["query_by_roles"],
      message: `query_by_roles must be exactly the roles on contacts[].roles (${named.join(", ") || "none"})`,
    });
  }
  // 15. an individual is a ROOT: a person ordering for themselves has no parent.
  if (doc.individual && doc.path.length !== 1) {
    ctx.addIssue({
      code: "custom",
      path: ["individual"],
      message: `only a root may be an individual — this node is depth ${doc.path.length}`,
    });
  }
  // 13. the merge link never points at itself (api-cloudrun#978). A node cannot
  //     be its own head, and it cannot have been merged into itself. These run
  //     before the `path` guard below because neither reads `path`.
  if (doc.merged_to !== undefined && doc.merged_to === doc.uid) {
    ctx.addIssue({
      code: "custom",
      path: ["merged_to"],
      message: `a node cannot be merged into itself — merged_to must not equal uid (${doc.uid})`,
    });
  }
  if (doc.merged_from !== undefined && doc.merged_from.includes(doc.uid)) {
    ctx.addIssue({
      code: "custom",
      path: ["merged_from"],
      message: `a node cannot have been merged into itself — merged_from must not contain uid (${doc.uid})`,
    });
  }

  const path = doc.path;
  if (path === undefined) return;

  // 1. self-inclusive: the last node IS this document.
  if (path.length > 0 && path[path.length - 1].uid !== doc.uid) {
    ctx.addIssue({
      code: "custom",
      path: ["path", path.length - 1, "uid"],
      message: `path is self-inclusive: path.at(-1).uid must equal uid (${doc.uid}), got ${path[path.length - 1].uid}`,
    });
  }

  // 2. a root is always operator-named, so `composeOrgName` can never return "".
  if (path.length > 0 && path[0].derived) {
    ctx.addIssue({
      code: "custom",
      path: ["path", 0, "derived"],
      message: "the root node is always operator-named — path[0].derived must be false, or a composed name could be empty",
    });
  }

  // 3. `derived_from` and the leaf's own `derived` are two facts, and this is
  //    the one place they overlap.
  if (doc.derived_from !== undefined && path.length > 0) {
    const leafDerived = path[path.length - 1].derived;
    if ((doc.derived_from === null) !== (leafDerived === false)) {
      ctx.addIssue({
        code: "custom",
        path: ["derived_from"],
        message: `derived_from === null must agree with path.at(-1).derived === false (derived_from is ${doc.derived_from === null ? "null" : "set"}, leaf derived is ${leafDerived})`,
      });
    }
  }

  // 4. the Firestore-only flat mirror is exactly the uids of `path`.
  if (doc.query_by_path !== undefined) {
    const expected = path.map((n) => n.uid);
    const actual = doc.query_by_path;
    if (actual.length !== expected.length || expected.some((uid, i) => actual[i] !== uid)) {
      ctx.addIssue({
        code: "custom",
        path: ["query_by_path"],
        message: `query_by_path must equal path.map(n => n.uid) — expected [${expected.join(", ")}], got [${actual.join(", ")}]`,
      });
    }
  }

  // 16. `name_key` is the fold of this node's own name.
  if (path.length > 0) checkNameKey({ name: path[path.length - 1].name, name_key: doc.name_key }, ctx);

  // 8 (the half that is a one-document check). A typed department names a
  //   catalog entry; nothing else may.
  if (doc.uid_department_type !== undefined && path.length > 0) {
    const isTypedDepartment = path.length === ORG_LEVELS.length && !path[path.length - 1].derived;
    if ((doc.uid_department_type !== null) !== isTypedDepartment) {
      ctx.addIssue({
        code: "custom",
        path: ["uid_department_type"],
        message: `uid_department_type is set on exactly the TYPED departments (path.length === ${ORG_LEVELS.length} and not derived) — this node is depth ${path.length}${path.length > 0 && path[path.length - 1].derived ? " and derived" : ""}`,
      });
    }
  }

  // 10. a derived placeholder states no billing address.
  //
  //     🔴 **The one-document half of api-cloudrun#777's rule** — organization
  //     states, project overrides, department inherits. A `(default)` node is
  //     CFS-native structure that no operator created, so an address on it is an
  //     answer nobody chose, and the resolver that rule calls for is meant to
  //     walk straight past it to the root.
  //
  //     ⚠️ **`createOrganization` already writes `billing_address: null` on every
  //     node it mints, and that is NOT the same statement.** The mint is not the
  //     only writer: `updateOrganization` accepts a `billing_address` for any
  //     uid, and manager's `OrganizationDetail` renders its Billing section with
  //     no level and no `derived` gate — only `OrgTree`'s list filter keeps an
  //     operator off a placeholder, which makes it authorable by URL. A writer
  //     that happens not to do the wrong thing is not an invariant.
  //
  //     ⚠️ Numbered 10 because 9 is the corpus-only shared-`xero_id` arm in
  //     `api-cloudrun/scripts/audit-organization-tree.ts` — a different
  //     namespace, but the same table in the `organization-tree` skill.
  if (doc.billing_address != null && path.length > 0 && path[path.length - 1].derived) {
    ctx.addIssue({
      code: "custom",
      path: ["billing_address"],
      message: "a derived placeholder states no business fact — billing_address must be null when path.at(-1).derived is true",
    });
  }

  // 11. a DEPARTMENT inherits its billing address — it never states one.
  //
  //     🔴 **The other one-document half of api-cloudrun#777's rule, and the
  //     half with a measured corpus behind it.** Organization states, project
  //     overrides, department inherits: `null` means *"not set — ask my
  //     parent"*, and `resolveBillingAddress` walks the chain rather than
  //     copying anything down. A stored address on a depth-3 node is not an
  //     override, it is a COPY that outranks the thing it copied — and a copy
  //     and an override are byte-identical once written, which is the whole
  //     reason the rule is stated as an absence.
  //
  //     ⭐ **Four families' departments disagreed** (api-cloudrun#799, 29
  //     departments cleared 2026-09-04) — Netflix's `Locations` on a different
  //     LA street, `Pursuit / Production` carrying an Evanston postcode on a
  //     Denver street. Measured alone that reads as *"departments own distinct
  //     billing facts"*, which takes the OPPOSITE decision; the operator's
  //     account is what settled it: *"in the past i've made the change for one
  //     dept and failed to make it for the others."*
  //
  //     ⚠️ **This is the CONTRACT half, and it lands AFTER the corpus half and
  //     after manager stops offering the editor.** The workspace's mandated
  //     sequence is optional → stop the writer → empty storage → refine; this
  //     campaign emptied storage first, deliberately, because the clears were
  //     what made the resolver observable. That left the window open until here.
  //
  //     ⚠️ Subsumes invariant 10 for a MINTED department (derived and depth 3)
  //     and is independent of it at depth 2, where a `(default)` project lives.
  //     Numbered in the schema's namespace, not the detector's — the corpus-only
  //     arms in `api-cloudrun/scripts/audit-organization-tree.ts` count 0, 9 and
  //     their own 10 separately. Same table in the `organization-tree` skill.
  if (doc.billing_address != null && path.length === ORG_LEVELS.length) {
    ctx.addIssue({
      code: "custom",
      path: ["billing_address"],
      message:
        "a department inherits its billing address and never states one — billing_address must be null at depth " +
        `${ORG_LEVELS.length} (${ORG_LEVELS[ORG_LEVELS.length - 1]}); state it on the project or organization above`,
    });
  }

  // 12. a DEPARTMENT or a derived placeholder states neither tax axis.
  //
  //     🔴 **The one-document half of the tax-axes inheritance rule** —
  //     `resolveTaxAxes` walks the chain: the nearest `jurisdiction_claim`
  //     answers, and `tax_exempt` is true if ANY node is. So a claim on a
  //     department would be a COPY outranking its project's, and an exemption on
  //     one would exempt a single department of a customer the tree says is not
  //     exempt — neither is a fact about a department. A placeholder is
  //     structure nobody authored, exactly as invariant 10 says of an address.
  //
  //     ⚠️ **Only `tax_exempt === true` is refused, not `false`.** `false` asserts
  //     nothing under a sticky rule — it cannot un-exempt anything — and every
  //     stored department carries it today, so refusing it would turn a no-op
  //     into a rollback of the whole corpus. Measured prod 2026-09-12: all 38
  //     typed departments hold `null`/`false`, and every `tax_exempt: true` (11)
  //     and every claim (5) sits on a root.
  const leafDerived = path.length > 0 && path[path.length - 1].derived;
  if (path.length === ORG_LEVELS.length || leafDerived) {
    const where = leafDerived ? "a derived placeholder" : `a ${ORG_LEVELS[ORG_LEVELS.length - 1]}`;
    if (doc.jurisdiction_claim != null) {
      ctx.addIssue({
        code: "custom",
        path: ["jurisdiction_claim"],
        message: `${where} inherits its jurisdiction claim and never states one — jurisdiction_claim must be null; state it on the project or organization above`,
      });
    }
    if (doc.tax_exempt === true) {
      ctx.addIssue({
        code: "custom",
        path: ["tax_exempt"],
        message: `${where} inherits its tax exemption and never states one — tax_exempt must not be true; state it on the project or organization above`,
      });
    }
  }
}

/** Zod schema for a full organization Firestore document. */
export const OrganizationSchema: z.ZodType<Organization> = z.strictObject({
  uid: FirestoreId,
  // ⚠️ `column: true` WITHOUT a `label`, so each node's heading composes from
  // the key that holds it — see `core/CLAUDE.md` § *Display columns*. It is not
  // in `displayDefaults.columns` yet: the scalar `name` is still the sort field
  // and the first column, and T10 forbids a rollup shadowing a declared column,
  // so the swap lands in the same commit as the `name` removal.
  path: z.array(OrgPathNode).min(1).max(3).meta({ column: true, label: "Tree" }),
  query_by_path: z.array(z.string()),
  // Masked because the name it folds is. The PII ratchet matches the segment
  // `name` exactly, so it would not notice this one untagged.
  name_key: NameKey.meta({ pii: "mask" }),
  derived_from: z.strictObject({
    source_uid: FirestoreId,
    reason: z.enum(["minted-root", "minted-project", "minted-department"]),
  }).nullable(),
  uid_department_type: FirestoreId.nullable(),
  activity_at: FirestoreTimestamp.meta({ column: true, label: "Last Active" }),
  merged_from: z.array(FirestoreId).optional(),
  merged_to: FirestoreId.optional(),
  crms_id: z.int().nullable(),
  xero_id: XeroId.nullable(),
  // ⚠️ The "Required (no `.default(\"tax_applied\")`) … TAX_PROFILES[0]" note
  // that stood here described `tax_profile` and outlived it, sitting above a
  // field it does not describe. `TAX_PROFILES` is gone too.
  // `tax_profile` was DELETED here — api-cloudrun#596 item 3's contract third,
  // applied to prod (2,317 documents) and dev on 2026-08-22. The three steps
  // were forced, not ceremonial: every write validates the FULL document and
  // this is a `z.strictObject`, so a schema that has dropped the key REJECTS
  // every stored document still carrying it. Optional → empty storage → delete.
  jurisdiction_claim: JurisdictionEnum.nullable().optional().meta({
    column: true,
    label: "Jurisdiction Claim",
  }),
  tax_exempt: z.boolean().optional().meta({ column: true, label: "Tax Exempt" }),
  description: z.string().optional().meta({ column: true, label: "Description" }),
  emails: z.array(Email).meta({ column: true, label: "Emails" }),
  phones: z.array(Phone).meta({ column: true, label: "Phones" }),
  billing_address: Address.meta({ label: "Billing" }),
  // The whole contact is the column — the Typesense config indexes the nested
  // object, and `TableCell` joins the name parts.
  contacts: z.array(OrganizationContact).meta({ column: true, label: "Contacts" }),
  query_by_contacts: z.array(z.string()),
  query_by_roles: z.array(RoleId).meta({ pii: "none" }),
  individual: z.boolean().meta({ pii: "none", column: true, label: "Individual" }),
  uid_thread: ThreadId,
  version: z.int().min(0).default(0),
  created_by: ActorRef.meta({ column: true, label: "Created By" }),
  updated_by: ActorRef.meta({ column: true, label: "Updated By" }),
  ...TimestampFields,
}).superRefine(checkOrganizationNode).meta({
  title: "Organization",
  collection: "organizations",
  displayDefaults: {
    // ⚠️ **`name` is gone from the Firestore document**, so the FIRESTORE-side
    // table leads with the tree and sorts on nothing. The composed label lives
    // only on the Typesense side, where `TYPESENSE_ROLLUP_COLUMNS.organizations`
    // declares it — a Firestore reader holds `path` and composes for itself.
    columns: ["path", "contacts", "emails", "phones"],
    filters: {},
    sort: { column: null, direction: "asc" },
  },
});

/**
 * New contact data submitted inline when creating/updating an organization.
 */
export interface NewContactInputType extends NamePartsInput {
  uid: string;
  emails?: string[];
  phones?: string[];
}

/** Zod schema for new contact data submitted inline with an organization. */
export const NewContactInput: z.ZodType<NewContactInputType> = z.object({
  uid: FirestoreId,
  ...NamePartsFieldsInput,
  emails: EmailListInput.optional(),
  phones: PhoneListInput.optional(),
});

/**
 * Input schema for POST /organizations.
 * crms_id and xero_id are obtained from external APIs — not in input.
 */
export interface CreateOrganizationInputType {
  uid: string;
  /**
   * The node's OWN name — one segment, not the composed display string.
   * `composeOrgName(path)` is what renders the full label, and nothing anywhere
   * splits a string to recover the hierarchy.
   */
  name: string;
  /**
   * The parent to hang this node under, or `null`/absent for a root.
   *
   * ⚠️ **The server derives `path` from the RESOLVED parent, never from a chain
   * the client sends** — the same one-author rule `computeItemPaths` enforces on
   * `items[].path`, so a client that skips, misnames or over-claims an
   * intermediate cannot survive a write.
   */
  uid_parent?: string | null;
  /**
   * The `department-types` entry a DEPARTMENT node names itself from. Required
   * by the tree validator on a typed department and refused elsewhere; the
   * server denormalizes its name into `path.at(-1).name`.
   */
  uid_department_type?: string | null;
  /**
   * The two tax AXES a client states — the customer's standing jurisdiction
   * claim (level 2) and whether they are exempt.
   *
   * ⚠️ **`tax_profile` was REQUIRED here and is gone** (api-cloudrun#596 item
   * 2). The document still carries one because it is deleted a step later; the
   * server derives it from these two, which is the only way an axis-speaking
   * client can leave a coherent value in a field it no longer knows about.
   */
  jurisdiction_claim?: JurisdictionType | null;
  tax_exempt?: boolean;
  /** See {@link Organization.individual}; the writer states `?? false`. */
  individual?: boolean;
  billing_address: AddressType | null;
  contacts?: OrganizationContactType[];
  newContacts?: NewContactInputType[] | null;
  emails?: string[];
  phones?: string[];
}

/** Input schema for creating an organization. */
export const CreateOrganizationInput: z.ZodType<CreateOrganizationInputType> = z.object({
  uid: FirestoreId,
  name: z.string().min(1, "Organization name is required").max(100)
    .refine(hasNameKey, EMPTY_NAME_KEY_MESSAGE).meta({ pii: "mask" }),
  uid_parent: FirestoreId.nullable().optional(),
  uid_department_type: FirestoreId.nullable().optional(),
  jurisdiction_claim: JurisdictionEnum.nullable().optional(),
  tax_exempt: z.boolean().optional(),
  individual: z.boolean().optional(),
  billing_address: Address,
  contacts: z.array(OrganizationContact).optional(),
  newContacts: z.array(NewContactInput).nullable().optional(),
  emails: EmailListInput.optional(),
  phones: PhoneListInput.optional(),
});

/**
 * Input schema for PUT /organizations/:uid — partial update.
 */
export interface UpdateOrganizationInputType {
  uid?: string;
  /** The node's OWN name — one segment. See {@link CreateOrganizationInputType}. */
  name?: string;
  /**
   * Re-parent this node, rewriting its whole subtree's `path`.
   *
   * ⚠️ **Absent and explicit `null` are DIFFERENT here**, which is why this is
   * not simply `?: string`. Absent means *leave the parent alone*; `null` means
   * *promote this node to a root*. That is the same split
   * `updateInvoice`'s destination-jurisdiction edit uses (api-cloudrun#630), and
   * it is what keeps this off core#70's *"an optional value can be set but never
   * unset"* surface.
   *
   * 🔴 **A re-parent gets its OWN propagation transaction id**, never a borrowed
   * `update-organization`: it fires a different rule set (the subtree rewrite
   * plus every name/snapshot rule, once per descendant), so `rules_expected`
   * genuinely differs — and a borrowed transaction id turns the drift warning
   * off silently.
   */
  uid_parent?: string | null;
  uid_department_type?: string | null;
  /** The AXES — see {@link CreateOrganizationInputType}. */
  jurisdiction_claim?: JurisdictionType | null;
  tax_exempt?: boolean;
  /** See {@link Organization.individual}; absent keeps the stored value. */
  individual?: boolean;
  description?: string;
  billing_address?: AddressType | null;
  contacts?: OrganizationContactType[];
  newContacts?: NewContactInputType[] | null;
  emails?: string[];
  phones?: string[];
  version: number;
}

/** Input schema for updating an organization. */
export const UpdateOrganizationInput: z.ZodType<UpdateOrganizationInputType> = z.object({
  uid: FirestoreId.optional(),
  name: z.string().min(1, "Organization name is required").max(100)
    .refine(hasNameKey, EMPTY_NAME_KEY_MESSAGE).meta({ pii: "mask" }).optional(),
  uid_parent: FirestoreId.nullable().optional(),
  uid_department_type: FirestoreId.nullable().optional(),
  jurisdiction_claim: JurisdictionEnum.nullable().optional(),
  tax_exempt: z.boolean().optional(),
  individual: z.boolean().optional(),
  description: z.string().optional(),
  billing_address: Address.optional(),
  contacts: z.array(OrganizationContact).optional(),
  newContacts: z.array(NewContactInput).nullable().optional(),
  emails: EmailListInput.optional(),
  phones: PhoneListInput.optional(),
  version: z.int().min(0),
});

/** What merging one organization into another moved — `POST /organizations/{uid}/merge`. */
export interface OrganizationMergeResult {
  /** The organization that stays. */
  survivor: string;
  /** The one that was merged away. */
  loser: string;
  /** Documents that now name the survivor, by collection. */
  repointed: Record<string, number>;
  /** Orders whose Xero quote is pushed again under the survivor. */
  quote_repushes: number;
  /** Children that moved across because the survivor had no match for them. */
  moved_children: string[];
  /** The loser was kept, naming the survivor in {@link Organization.merged_to}, rather than deleted. */
  tombstoned: boolean;
}

/** An organization as a merge preview names it: `name` is the composed label. */
export interface OrganizationMergePreviewNode {
  uid: string;
  name: string;
}

/**
 * What a merge WOULD do, read-only — `GET /organizations/{uid}/merge-preview`.
 * Recursive: each child pair that would merge has its own preview.
 */
export interface OrganizationMergePreview {
  loser: OrganizationMergePreviewNode;
  /** `null` when the merge would first make the `(default)` project it lands in. */
  survivor: OrganizationMergePreviewNode | null;
  level: OrgLevel;
  /** `tombstone`: the loser's money stays with it, under its own Xero contact. */
  mode: "move" | "tombstone";
  /** The loser would be kept: its money stays, or a merged-away child still hangs from it. */
  tombstoned: boolean;
  /** Documents that would move to the survivor. */
  moves: { orders: number; invoices: number; "credit-notes": number; settlements: number; contacts: number };
  /** Documents that would stay on the loser. All 0 unless `mode` is `tombstone`. */
  stays: { orders: number; invoices: number; "credit-notes": number; settlements: number };
  /** Orders whose Xero quote would be pushed again. */
  quote_repushes: number;
  merged_children: OrganizationMergePreview[];
  moved_children: OrganizationMergePreviewNode[];
  /** What would become of the loser's Xero contact. */
  loser_xero_contact: "rename_and_archive" | "skipped_no_contact" | "skipped_shared";
}
