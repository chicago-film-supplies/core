/**
 * Identifier validators for Firestore document ids and the few id-shaped
 * fields that are *not* plain auto-ids. Applied by **field-role**, not by
 * name — uids in CFS are not monomorphic (see the shape table below).
 *
 * Composed from native Zod 4 pieces (`z.uuid()`, `z.iso.date()`,
 * `z.templateLiteral()`, `z.union()`); only the atomic Firestore-id shape,
 * which has no native validator, uses `.regex()`.
 *
 * | Validator        | Shape                                   | Used for |
 * |------------------|-----------------------------------------|----------|
 * | `FirestoreId`    | `[A-Za-z0-9]{20}`                       | own `uid` on normal collections + every `uid_*` doc reference |
 * | `BookingId`      | `{id}:{itemUid}:{pairUid}` or `{id}:{itemUid}:{pairUid}:{hash}` | `bookings.uid` = `{uid_order}:{item uid}:{destination pair uid}`, +4th segment for a kit-component occurrence — see below |
 * | `ItemUid`        | `FirestoreId | uuid | custom-{uuid}`    | order/invoice/fulfillment `items[].uid` + `path[]` segments |
 * | `FileId`         | `FirestoreId \| {kind}-{id}-v{N}`       | `files.uid` — the numbered form for a saved quote, statement or invoice PDF |
 * | `XeroAttachmentId` | `{id}-{id}`                           | `xero-attachments.uid` = `{file uid}-{purchase bill uid}` |
 * | `MovementId`     | `{uuid}|{type}|{BookedProductUid\|BookingId}` | `transactions.uid` for journal events (see below) |
 * | `OutOfServiceId` | `FirestoreId \| MovementId`              | `out-of-service.uid` — TWO populations, see below |
 * | `UnitId`         | `unit-{number}`                         | `units.uid`, and `MovementUnit.uid_unit` — derived from the unit number, see below |
 *
 * Carve-outs that intentionally stay looser: `ActorRefInput.uid` (a
 * queued task — see `schemas/common.ts`), `DocSource.uid` / `UidNameRef.uid`
 * (polymorphic), divider-item `uid` (native `z.uuid()`), and third-party
 * UUIDs (`xero_id`).
 *
 * ## 🔴 One id is DERIVED and still shaped like an auto-id — nothing records it
 *
 * `BookingId`, `NumberedFileId` and `MovementId` are deterministic, and they announce
 * themselves *here*, because a composite has its own shape. **`templates` and
 * `template-components` do not**: since 2026-09-08 a family REGISTERED by a
 * template-PR merge takes 20 hex chars of SHA-256 over its `git_path`
 * (`registerDocId`, in `api-cloudrun/src/services/templates/publishFromMerge.ts`),
 * which satisfies `FirestoreId` exactly — so it is byte-indistinguishable from an
 * auto-id, the validator cannot tell, and neither can a reader looking at the
 * data. **That is precisely why it is written down, and this is the only place
 * that could carry it.**
 *
 * It exists to make a duplicate unrepresentable: two concurrent merges
 * registering one `git_path` both resolve "no family" from a pre-write query, so
 * under auto-minted ids they had nothing to collide on and both creates
 * succeeded (api-cloudrun#639).
 *
 * ⚠️ **Two things not to infer from it.** It is **not a lookup key** — every
 * family registered before that date has a real auto-id, so addressing one by
 * derivation 404s on a family that plainly exists, and the `git_path` query stays
 * the only way to FIND one. And it is **not uniform**: `createTemplateFamily`
 * (the manager-driven path) still auto-mints, so *"one `git_path`, one document"*
 * is not an invariant of the corpus.
 *
 * ⭐ The transferable rule: **when a deterministic id has to meet an id-shape
 * schema, bend the DERIVATION, not the schema.** The readable `gp-<git_path>`
 * form was written first and failed `validateBeforeWrite` at every register;
 * widening `FirestoreId` would have weakened a guard covering 41 document types
 * for the sake of two.
 *
 * ## `BookingId`'s 3rd segment is the LEG, not the address
 *
 * 🔴 **Segment 3 is the destination PAIR's own uid** (`DocDestinationType.uid`,
 * a UUID minted once by `buildDestinationPairWithDivider`), **not the
 * `destinations/{uid}` document id.** The two are easy to confuse and the
 * difference is the whole point: a booking is one row per *leg* of an order,
 * and an order may legitimately carry two legs that deliver to the **same
 * address**. Keyed on the address, both legs resolve to ONE booking and every
 * per-leg total then states that booking's whole quantity once per leg — a
 * fixture booking of 5 units folded to a pick-sheet quantity of 10
 * (api-cloudrun#933). The pair uid is what distinguishes them.
 *
 * ⭐ **Two in-store legs are kept apart today only by accident**: the manager
 * mints a phantom destination uid per endpoint — a client-side auto-id for a
 * document never written — so the shared-address shape stays rare. Making
 * those endpoints real destinations removes the accident, which is why the
 * identity had to be corrected first rather than guarded.
 *
 * It is also the **more stable** of the two ids. `destinations/{uid}` is
 * churned by every address-book merge and by the property/unit tree migration,
 * each of which had to delete-and-recreate every affected booking precisely
 * because the id embedded the destination uid. The pair uid is churned by
 * none of that.
 *
 * 🔴 **There is no legacy arm, deliberately.** Segment 3 accepted the
 * address-keyed `firestoreId` form for the migration window only; the whole
 * corpus was re-keyed on 2026-09-20 (`bookings` 7,306 prod / 7,310 dev,
 * `transactions` 1,213 / 1,682 custody subjects, 0 old-form in either project)
 * and the arm was deleted rather than kept. An armed dead branch is what would
 * silently re-admit the shape that cannot tell two legs to one address apart —
 * so a stored id in the old form is now a WRITE REFUSAL, which is the point.
 *
 * ## `BookingId`'s 4th segment, and why `isProductShapedUid` lives here
 *
 * `bookings` aggregates one row per `(order, product, destination)` — but a
 * product's `item.uid` repeats within one order's `items[]` in 18% of prod
 * orders, standalone and as a component of one or more kits, and the bare
 * 3-segment id could not tell those occurrences apart. `BookingId` is now the
 * union of that unchanged 3-segment form and a 4-segment one that appends a
 * signature hash of the item's *component ancestry* — its chain of product
 * (never divider) ancestors — for exactly the occurrences that need it. The
 * derivation lives in `core/src/utils/booking-id.ts`
 * (`componentAncestry`/`componentSignatureHash`/`buildBookingId`), the one
 * place a `BookingId` is assembled from parts.
 *
 * **`isProductShapedUid` is exported from HERE, not from `booking-id.ts`**,
 * because it is a fact about `ItemUid`'s own grammar, not about bookings: a
 * bare `z.uuid()` path segment is always a structural divider
 * (`getStructuralUids`' domain — `ORDER_ITEM_LEVELS` fixes dividers to the top
 * of a subtree, never nested inside a product's own components), while a bare
 * `FirestoreId` or a `custom-`-prefixed segment is always a product. So the
 * predicate is derivable from `ItemUid`'s union alone — no `structuralUids` set
 * has to travel alongside a `path` for `componentAncestry` to read it correctly.
 *
 * ⚠️ **`MovementId`'s subject arm inherits segment 3, and narrowed with it.**
 * This module previously ruled the legacy-address union *permanent*, on
 * the grounds that `transactions` is append-only, so a historical movement's
 * stored id records what its subject's id *was at the time* and is never
 * rewritten. 🔴 **That reasoning is overturned** (owner, 2026-09-20): a
 * movement **names** the booking it is about, and a re-key corrects that
 * booking's identity rather than restating the event. So the movement ids moved
 * with their subjects, no legacy arm survives anywhere, and both unions
 * narrowed to the uuid form together. The 3-vs-4-segment union stays permanent
 * — that one really is a difference between occurrences, not between eras.
 *
 * ## Naming: `uid` is a document id, `uuid` is someone else's id
 *
 * This module is about the **form** an id takes; the companion rule is about
 * what it may be **called**, and until 2026-08-23 it was written down nowhere.
 *
 * > `uid` / `uid_{domain}` is a Firestore **document id** — a native auto-id or
 * > a CFS deterministic composite.
 * > `uuid` is an **actual UUID from elsewhere** (some line-item types). A stored
 * > file is neither: it is named by a `file_key` (`schemas/file-key.ts`).
 *
 * It governs document identity and cross-document references. Array-element ids
 * are the separate concern `ItemUid` above already types.
 *
 * Measured 2026-08-23: of the registry's 56 distinct document types, **41
 * declare `uid` and 15 do not** — a credential class (the doc id is the SHA-256
 * of a bearer token, and no reader needs it in the body), a natural-key class
 * (hot-path plumbing with no reader of a body id), one genuine gap
 * (since closed), and a class whose id sits in the body under
 * another name. Of that last class exactly two are sanctioned:
 * **`roles.name`** (security rules can only `get()` by path, never query) and
 * **`mcp-oauth-clients.client_id`** (an RFC 7591 wire name).
 * `core/CLAUDE.md` § *UID property naming* carries the full table and the
 * reasoning.
 *
 * 🔴 **The naming is load-bearing, not cosmetic.** api-cloudrun's write-time
 * drift guard reads `doc.uid` and compares it to `ref.id`; a document that
 * names its id field anything else passes **silently**. So the guard covers
 * exactly the 41 — and nothing declares which 15 it does not.
 *
 * @module
 */

import { z } from "zod";

/**
 * Source fragment for a Firestore auto-id — 20 alphanumeric chars. Kept
 * un-anchored so it can be embedded as a `z.templateLiteral` part; the
 * standalone validators anchor it.
 */
const FIRESTORE_ID = "[A-Za-z0-9]{20}";

/** Internal, un-annotated so `z.templateLiteral` can read its pattern. */
const firestoreId = z.string().regex(new RegExp(`^${FIRESTORE_ID}$`), "Must be a Firestore document id");

/**
 * Atomic Firestore auto-generated document id (`[A-Za-z0-9]{20}`). Typed
 * `ZodString` so another module can embed it in a `z.templateLiteral`.
 */
export const FirestoreId: z.ZodString = firestoreId;

/**
 * A custom-product line-item id: `"custom-"` + a native UUID (newer items) or a
 * Firestore-style 20-char id (older items). Both forms exist in stored data.
 */
const customItemUid = z.union([
  z.templateLiteral(["custom-", z.uuid()]),
  z.templateLiteral(["custom-", firestoreId]),
]);

/**
 * Polymorphic `items[].uid` + `path[]` segment in order/invoice/fulfillment
 * documents: a product's Firestore id, a divider UUID, or a custom-product id.
 */
export const ItemUid: z.ZodType<string> = z.union([firestoreId, z.uuid(), customItemUid]);

/**
 * The product a booking or a movement is about: a catalog product's Firestore
 * id, or a CUSTOM line's own uid (custody unification ruling 228, W2 C14). A
 * custom `rental` / `sale` line books, with `uid_product` its `custom-` uid, and
 * names no product, no ledger and no `stock/{P}`; {@link isCustomItemUid} tells
 * the two apart.
 */
export const BookedProductUid: z.ZodType<string> = z.union([firestoreId, customItemUid]);

/**
 * Whether `uid` is a CUSTOM line's uid (`custom-` + a UUID or a Firestore-style
 * id) — a line that names no product. The predicate behind
 * `isCustomLineBooking` and the movement schema's lineless rule.
 */
export function isCustomItemUid(uid: string): boolean {
  return customItemUid.safeParse(uid).success;
}

const BARE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether an `ItemUid`-shaped `path` segment names a PRODUCT (including a
 * custom product) rather than a structural (destination/group) divider — see
 * the "`BookingId`'s 4th segment" section above. A bare `z.uuid()` is always a
 * divider; a `FirestoreId` or a `custom-`-prefixed uid is always a product,
 * and the two are distinguishable by this one check because a `FirestoreId`
 * never contains a `-`. This is `core/src/utils/booking-id.ts`'s
 * `componentAncestry` filter, exported from the grammar it reads rather than
 * from the booking-specific module that consumes it.
 */
export function isProductShapedUid(uid: string): boolean {
  return !BARE_UUID.test(uid);
}

/**
 * Segment 3 of a `BookingId` — the destination PAIR's uid, a UUID, and ONLY
 * that. See the "`BookingId`'s 3rd segment is the LEG" section above for why
 * the legacy address-keyed arm was deleted rather than kept.
 */
const destinationPairSegment = z.uuid();

/** Internal, un-annotated so `MovementId` can embed its pattern. */
const bookingIdTopLevel = z.templateLiteral([
  firestoreId,
  ":",
  z.union([firestoreId, customItemUid]),
  ":",
  destinationPairSegment,
]);

/**
 * Internal, un-annotated so `MovementId` can embed its pattern. The 4th
 * segment is the first 12 hex chars of a SHA-256 digest — see
 * `booking-id.ts`'s `componentSignatureHash`.
 */
const bookingIdComponent = z.templateLiteral([
  firestoreId,
  ":",
  z.union([firestoreId, customItemUid]),
  ":",
  destinationPairSegment,
  ":",
  z.string().regex(/^[0-9a-f]{12}$/, "Must be a 12-hex component signature hash"),
]);

/**
 * `bookings.uid` — deterministic composite, sparse by construction:
 * `{uid_order}:{item uid}:{destination pair uid}` for a top-level occurrence
 * (the middle segment is the order item's uid, which for a custom product is
 * `custom-{uuid}`; the third is the LEG, **not** the address — see the
 * "`BookingId`'s 3rd segment" section above), or
 * `{uid_order}:{item uid}:{destination pair uid}:{hash}` for
 * an occurrence that is a component of a kit — see the "`BookingId`'s 4th
 * segment" section above. Built only through `booking-id.ts`'s
 * `buildBookingId`; never assembled by hand at a second call site.
 */
export const BookingId: z.ZodType<string> = z.union([bookingIdTopLevel, bookingIdComponent]);

/**
 * `transactions.uid` for a movement-journal event — the deterministic composite
 * `{uuid_session}|{type}|{subject}`, where the subject is a product id (ownership
 * events) or a `BookingId` (custody events).
 *
 * **The separator is `|`, not `:`, and that is load-bearing.** A `BookingId` is
 * itself `a:b:c`, so a colon-joined id would carry 2 colons for a product
 * subject and 4 for a booking one — variable arity that no `split(":")` can
 * disambiguate.
 *
 * **The `type` segment is load-bearing too:** one operator action legitimately
 * produces several event types against one subject ("return 2, mark 1 damaged"
 * is two picker actions on one booking), so session+subject alone would collide.
 * It is matched loosely here (`[a-z][a-z_]*`) rather than against
 * `MOVEMENT_TYPES` — `schemas/transaction.ts` imports this module, so the reverse
 * dependency would be a cycle, and the `type` **field** is the authority
 * anyway. The id only has to be well-formed and stable.
 *
 * This is the sanctioned use of a derived id: it is what makes an append-only
 * event idempotent under the manager's retry-on-409, exactly as the derived
 * `bookings` id makes a booking upsert idempotent.
 *
 * ⚠️ The subject arm is a product (`firestoreId`, or a custom line's own
 * `customItemUid`: its record's write-off names no booking, ruling 328) or a
 * booking (`bookingIdTopLevel | bookingIdComponent`).
 * The product/booking split is permanent. Segment 3 of the booking arms carries
 * no legacy-address form: a movement's id was re-keyed along with the booking it
 * names, because a movement NAMES its subject rather than recording what that
 * subject's id once was. See the "`BookingId`'s 3rd segment" section above.
 */
export const MovementId: z.ZodType<string> = z.templateLiteral([
  z.uuid(),
  "|",
  z.string().regex(/^[a-z][a-z_]*$/, "Must be a movement type segment"),
  "|",
  z.union([firestoreId, customItemUid, bookingIdTopLevel, bookingIdComponent]),
]);

/**
 * `out-of-service.uid` — **two populations, and the union is the point.**
 *
 * | population | shape | minted by |
 * |---|---|---|
 * | a LOSS event | {@link MovementId} | `api-cloudrun/src/services/bookings.ts` — the record IS its `mark_lost` / `mark_damaged` movement, seen from the inventory side, so it takes that movement's id AND its number |
 * | anything else | {@link FirestoreId} | `POST /out-of-service` (an operator taking units out of service for cleaning or maintenance — no movement, so nothing to derive from), plus every record written before api-cloudrun#1094 |
 *
 * ⭐ **Why this is a new id ROLE and not a bent derivation.** The module note
 * above says to bend the derivation rather than the schema, and its reasoning is
 * that widening {@link FirestoreId} would weaken a guard covering 41 document
 * types for the sake of two. Nothing is widened here: `FirestoreId` is
 * untouched, and ONE field gains a second named shape, exactly as `bookings`,
 * `files` and `transactions` each carry their own. The alternative — 20 hex
 * chars of SHA-256 over the movement id, the `templates` family trick — would
 * satisfy the existing validator and make the pairing **unreadable**, which is
 * the property this module already regrets for template families. Owner ruling,
 * 2026-09-22.
 *
 * ⚠️ **A shared id across two collections is NOT a shared document.** The record
 * and the movement are separate documents with separate schemas and separate
 * writers; the id says they describe one event. Do not infer that reading one
 * gives you the other, and do not "resolve" a record by fetching
 * `transactions/{uid}` — the record's own fields are authoritative for the
 * record.
 *
 * 🔴 **A loss record is therefore addressable by derivation and a manual one is
 * not**, so `out-of-service` has no single "find the record for X" rule. Query
 * `query_by_sources` for that, exactly as before.
 */
export const OutOfServiceId: z.ZodType<string> = z.union([FirestoreId, MovementId]);

/**
 * `units.uid` — `unit-{number}`, derived from the unit number.
 *
 * Unit numbers are globally unique by owner ruling (2026-09-21): walkies own
 * 1001–2999, everything else draws from 3000 up. So the number IS the identity,
 * a duplicate is refused structurally by `create()` on the derived id, and
 * finding a unit by number is a point read. The serial is a changeable
 * attribute, never part of the id.
 *
 * The number segment has no leading zero and no zero, so `unit-0` and
 * `unit-007` are refused: one number, one spelling.
 *
 * ⚠️ `uid_unit` beside a `number` is derivable, and `checkMovementUnits`
 * asserts the two agree rather than trusting either.
 */
export const UnitId: z.ZodType<string> = z.templateLiteral([
  "unit-",
  z.string().regex(/^[1-9][0-9]*$/, "Must be a unit number without leading zeros"),
]);

/**
 * The kinds of generated file that are numbered per root: a saved quote of an
 * order, a saved statement of an organization, a saved PDF of an invoice.
 */
export const NUMBERED_FILE_KINDS: readonly ["quote", "statement", "invoice"] = ["quote", "statement", "invoice"];
/** One of {@link NUMBERED_FILE_KINDS}. */
export type NumberedFileKind = typeof NUMBERED_FILE_KINDS[number];

/**
 * `files.uid` of a numbered generated file — `{kind}-{root uid}-v{N}`.
 *
 * Creating the document at this id is what reserves the number, so two saves
 * cannot take one. A number is never reissued and its file is never purged, so
 * the id is never reused. Built and read back only through `numberedFileUid`
 * and `parseNumberedFileUid` (`schemas/file.ts`).
 */
export const NumberedFileId: z.ZodType<string> = z.templateLiteral([
  z.enum(NUMBERED_FILE_KINDS),
  "-",
  firestoreId,
  "-v",
  z.string().regex(/^[1-9][0-9]*$/, "Must be a sequence number without leading zeros"),
]);

/**
 * `files.uid` — an auto-id, or {@link NumberedFileId} for the numbered kinds.
 * `FileSchema` ties the numbered form to the file's own recipe and root.
 */
export const FileId: z.ZodType<string> = z.union([firestoreId, NumberedFileId]);

/**
 * `xero-attachments.uid` — `{file uid}-{purchase bill uid}`, so one file on one
 * bill has one record. Built only through `xeroAttachmentUid`
 * (`schemas/xero-attachment.ts`), and `XeroAttachmentSchema` ties it to both.
 */
export const XeroAttachmentId: z.ZodType<string> = z.templateLiteral([firestoreId, "-", firestoreId]);

/**
 * `cards` event-card composite id — `{uid_order}:{uid_pair}:start|end`, one per
 * order LEG. See `api-cloudrun src/lib/eventCards.ts` (`EventPosition =
 * "start" | "end"`, and `eventCardSlots`, the one author).
 *
 * 🔴 **Segment 2 is the destination PAIR's uid — a `z.uuid()`, the destination
 * DIVIDER's `items[].uid` — and it is emphatically NOT a `destinations/{uid}`
 * document id.** It was that document id until 2026-09-19, and both halves of
 * that were wrong:
 *
 * - **It named the wrong document on every `:end` card.** Both sides were built
 *   from the pair's DELIVERY endpoint, so an `:end` card whose collection
 *   address differs from its delivery address carried an id naming an address
 *   it does not visit. 7 prod orders measured.
 * - **It was not unique per leg.** `findOrCreateDestination` is a global
 *   address-book dedupe, so two pairs on one document delivering to one address
 *   legitimately SHARE a `delivery.uid` — and therefore shared a card id. This
 *   is the same construction `DocDestinationType.uid` records: *"`delivery.uid`
 *   cannot be this identity, by construction."*
 *
 * The pair uid is the LEG's identity and has neither defect.
 *
 * ⚠️ **This accepted BOTH forms between 2026-09-19 and the migration**, because
 * a tightened id rejected 1,175 of 1,175 cards in each corpus — the transitional
 * arm and the one-shot migrator that emptied it are both DELETED now, the
 * migrator having been applied to prod and dev (1,175 and 1,173 cards). The
 * standing detector is `api-cloudrun/scripts/audit-cards.ts`, which reports the
 * old-form count and is what licensed the tightening.
 */
export const EventCardId: z.ZodType<string> = z.templateLiteral([
  firestoreId,
  ":",
  z.uuid(),
  ":",
  z.enum(["start", "end"]),
]);

/**
 * `cards.uid` — either a Firestore auto-id (kanban/to-do cards) or an
 * `EventCardId` composite (auto-generated order event cards).
 */
export const CardId: z.ZodType<string> = z.union([firestoreId, EventCardId]);

/**
 * `threads.uid` and every `uid_thread` reference — `cards`, `comments`, and the
 * eight default-thread carriers (`orders`, `invoices`, `products`, `roles`,
 * `contacts`, `organizations`, `out-of-service`, `credit-notes`, where it is
 * `.optional()`) — either a Firestore auto-id (the default-thread cowrite) or
 * an `EventCardId` composite. Event-card threads are minted at a **deterministic
 * id equal to their card uid** (`${uid_order}:${uid_pair}:start|end`) so
 * the delete→recreate churn of a CRMS opportunity-webhook burst reuses the one
 * stable `threads/{cardUid}` doc instead of piling up random-id orphans (and
 * comments survive across the cycle). Structurally identical to `CardId`; see
 * `services/eventCardReconcile.ts` `eventCardThreadId`.
 */
export const ThreadId: z.ZodType<string> = z.union([firestoreId, EventCardId]);

/**
 * A lowercase-kebab slug: `^[a-z][a-z0-9-]*$`.
 *
 * ⚠️ **One fragment, because three validators used to spell it separately and
 * one of them disagreed.** `RoleId`, `ListId` and `AnyUid`'s slug arm all mean
 * the same shape, and `roles.name` / `sessions.preview_role` additionally
 * allowed an underscore (`[a-z0-9_-]`) while `AnyUid` did not — so a role named
 * `on_call` passed its own schema and then **failed its own creation
 * transaction**, because the thread `sources[]` entry minted alongside it is
 * gated on `AnyUid`. Underscores are gone; see {@link RoleId}.
 */
const SLUG = "[a-z][a-z0-9-]*";
const slug = (message: string) => z.string().regex(new RegExp(`^${SLUG}$`), message);

/**
 * The `.meta()` key every {@link RoleId} carries, so a schema walk can find each
 * place a role NAME is stored — the role rename's site list and the delete
 * guard depend on that census (api-cloudrun's role-site census test).
 *
 * ⚠️ **A key, not instance identity.** `RoleId.meta({ column: true })` is a
 * clone, so `node === RoleId` misses every annotated site; `.meta()` MERGES, so
 * the marker survives every clone (the `FIRESTORE_TIMESTAMP_META` precedent,
 * `schemas/common.ts`).
 */
export const ROLE_REF_META = "role_ref";

/**
 * A role id — which for `roles` IS the document id, and also the claim string
 * written into `users.roles[]`, `invites.roles[]`, `sessions.preview_role` and
 * Firebase custom claims.
 *
 * ⚠️ **`roles.name` is a deliberate carve-out from the `uid` convention** — the
 * doc id must BE the claim string because `manager/firestore.rules` can only
 * `get()` by path and never query. The reasoning is in
 * `core/.claude/plans/roles-campaign.md`; do not "fix" it to `uid`.
 *
 * ⚠️ **Kept an open string, NOT a closed enum.** `POST /admin/roles` exists, so
 * an operator-created role must stay representable. The git-declared roles
 * are {@link SEEDED_ROLE_NAMES}, which is the narrower literal type — use that
 * where a specific role is meant, and this where any role is.
 *
 * The 64-char cap is a **token-size constraint, not cosmetic**: `customClaims.roles[]`
 * must stay inside Firebase's 1000-byte limit.
 *
 * Verified against both environments before shipping (2026-08-23): 6 live roles
 * in each — `admin`, `authenticated`, `customer`, `template-editor`,
 * `template-maintainer`, `warehouse` — plus every `users.roles[]`,
 * `invites.roles[]` and `threads.sources[]` entry with `collection: "roles"`.
 * **0 would have failed the no-underscore form.**
 */
export const RoleId: z.ZodType<string> = slug(
  "Must be lowercase alphanumerics or hyphens, starting with a letter",
).min(1).max(64).meta({ [ROLE_REF_META]: true });

/**
 * The roles declared in git (`api-cloudrun/scripts/rbacRoles.ts`) and seeded
 * by `seed-rbac.ts`.
 *
 * ⚠️ This is NOT the storage type — see {@link RoleId}. It exists so the role
 * literals scattered through production source and fixtures become compile-
 * checked rather than free strings.
 */
export const SEEDED_ROLE_NAMES = [
  "admin",
  "agent",
  "authenticated",
  "customer",
  "customer-admin",
  "template-editor",
  "template-maintainer",
  "warehouse",
] as const;

/** One of the git-declared roles. @see {@link SEEDED_ROLE_NAMES} */
export type SeededRoleName = typeof SEEDED_ROLE_NAMES[number];

/**
 * `lists.uid` (and `uid_list` references) — a Firestore auto-id (user-created
 * lists) or a lowercase-kebab slug (seeded/system lists, e.g. `in-store`,
 * `field-service`).
 */
export const ListId: z.ZodType<string> = z.union([
  firestoreId,
  slug("Must be a list slug"),
]);

/**
 * **An id Xero assigned** — a ContactID, InvoiceID, CreditNoteID, PaymentID,
 * BankTransactionID, AccountID or tracking OptionID. Every one is an RFC 9562
 * UUID, so this is `z.uuid()` and nothing more (one-document-model ruling 129).
 *
 * Named so a field states WHOSE id it holds: `xero_id` is a third party's id,
 * never a CFS document id, and a `FirestoreId` beside it means something else
 * entirely. Census 2026-11-18: every stored settlement Xero id and every bill
 * `xero_id` passes it, in prod and `test` alike, 0 refused.
 *
 * ⚠️ **Log schemas keep `z.string()`**, deliberately: a log records what Xero
 * SENT, so a malformed id there is evidence to keep, not input to refuse.
 */
export const XeroId: z.ZodType<string> = z.uuid();

/**
 * Any known CFS document-id shape — atomic Firestore id, divider/custom item
 * id, a composite (booking / event-card), or a lowercase-kebab slug (slug-keyed
 * collections such as `roles` and seeded `lists`). Use for polymorphic
 * references (`DocSource`, `UidNameRef`) that may point at any collection.
 * `ItemUid` already covers `FirestoreId | uuid | custom-`.
 */
export const AnyUid: z.ZodType<string> = z.union([
  ItemUid,
  BookingId,
  EventCardId,
  // A movement's id is a composite too, and movements reference each other: a
  // reversal names the event it negates in `sources[]`. Without this arm that
  // reference falls through to the slug pattern and the reversal — the journal's
  // only correction path — fails validation on write.
  MovementId,
  // A saved quote, statement or invoice PDF is an activity-feed subject.
  NumberedFileId,
  // Same fragment as `RoleId` / `ListId`. They were three separate regexes, and
  // the role one disagreed — which is what made `on_call` fail its own creation
  // transaction. See SLUG above.
  slug("Must be a slug"),
]);
