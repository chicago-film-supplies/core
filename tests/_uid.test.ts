import { assertEquals } from "@std/assert";
import {
  AnyUid,
  BookingId,
  EventCardId,
  FirestoreId,
  isProductShapedUid,
  ItemUid,
  ListId,
  MovementId,
  FileId,
  NumberedFileId,
  RoleId,
  SEEDED_ROLE_NAMES,
  ThreadId,
  UnitId,
} from "../src/schemas/_uid.ts";
import { bookingId, fid, legUid } from "./helpers/ids.ts";

/** A destination PAIR uid — segment 3 of a `BookingId`, the LEG. */
const LEG = "fe847108-d824-4f3a-aac8-ce60a9743ffc";

const accepts = (s: { safeParse(v: unknown): { success: boolean } }, v: string) =>
  assertEquals(s.safeParse(v).success, true, `expected accept: ${v}`);
const rejects = (s: { safeParse(v: unknown): { success: boolean } }, v: string) =>
  assertEquals(s.safeParse(v).success, false, `expected reject: ${v}`);

Deno.test("FirestoreId accepts 20-char alphanumeric ids", () => {
  accepts(FirestoreId, "0BIQ73UMiHTtd8mo0yNk");
  accepts(FirestoreId, "k7Hq2mNpQ4rStUvWxYz0");
});

Deno.test("FirestoreId rejects non-auto-ids", () => {
  rejects(FirestoreId, "test-prod-1"); // hyphens
  rejects(FirestoreId, "manager-bot"); // synthetic actor
  rejects(FirestoreId, "0BIQ73UMiHTtd8mo0yN"); // 19 chars
  rejects(FirestoreId, "0BIQ73UMiHTtd8mo0yNkX"); // 21 chars
  rejects(FirestoreId, ""); // empty
  rejects(FirestoreId, "fe847108-d824-4f3a-aac8-ce60a9743ffc"); // uuid
});

Deno.test("ItemUid accepts product ids, divider UUIDs, and custom-product ids", () => {
  accepts(ItemUid, "U8WC4Js2oPaTdYpkvbcx"); // product id
  accepts(ItemUid, "fe847108-d824-4f3a-aac8-ce60a9743ffc"); // divider uuid
  accepts(ItemUid, "custom-fe847108-d824-4f3a-aac8-ce60a9743ffc"); // custom product
});

Deno.test("ItemUid rejects malformed ids", () => {
  rejects(ItemUid, "custom-nope");
  rejects(ItemUid, "test-item-1");
});

Deno.test("BookingId accepts {order}:{item}:{leg}, incl. custom middle", () => {
  accepts(BookingId, `00iNtfho7YCp6FllPi9f:0BIQ73UMiHTtd8mo0yNk:${LEG}`);
  accepts(
    BookingId,
    `00iNtfho7YCp6FllPi9f:custom-fe847108-d824-4f3a-aac8-ce60a9743ffc:${LEG}`,
  );
});

Deno.test("BookingId rejects wrong arity / bad segments", () => {
  rejects(BookingId, "00iNtfho7YCp6FllPi9f:0BIQ73UMiHTtd8mo0yNk"); // 2 parts
  rejects(BookingId, `00iNtfho7YCp6FllPi9f:bad:${LEG}`);
});

Deno.test("BookingId accepts the 4-segment kit-component form", () => {
  accepts(
    BookingId,
    `00iNtfho7YCp6FllPi9f:0BIQ73UMiHTtd8mo0yNk:${LEG}:0123456789ab`,
  );
  accepts(
    BookingId,
    bookingId(fid("o"), fid("p"), legUid("d"), "0123456789ab"),
  );
});

Deno.test("BookingId rejects a malformed 4th segment", () => {
  // Wrong length, and uppercase — the hash is lowercase-hex, first 12 chars.
  rejects(BookingId, `00iNtfho7YCp6FllPi9f:0BIQ73UMiHTtd8mo0yNk:${LEG}:0123456789a`);
  rejects(BookingId, `00iNtfho7YCp6FllPi9f:0BIQ73UMiHTtd8mo0yNk:${LEG}:0123456789ABCD`);
  rejects(BookingId, `00iNtfho7YCp6FllPi9f:0BIQ73UMiHTtd8mo0yNk:${LEG}:0123456789AB`);
});

Deno.test("MovementId accepts a 4-segment (kit-component) booking subject", () => {
  const subject = bookingId(fid("o"), fid("p"), legUid("d"), "0123456789ab");
  accepts(MovementId, `fe847108-d824-4f3a-aac8-ce60a9743ffc|check_out|${subject}`);
});

/**
 * 🔴 **Segment 3 is the destination PAIR's uid — the LEG — and ONLY that**
 * (api-cloudrun#933). The transitional `firestoreId` arm was deleted once both
 * corpora measured 0 old-form ids; this pair of tests is the net, and the
 * REJECTION half is the load-bearing one — an accepted legacy id is the shape
 * that cannot tell two legs to one address apart.
 */
Deno.test("BookingId accepts a pair-uid (LEG) 3rd segment, 3- and 4-segment", () => {
  accepts(BookingId, `00iNtfho7YCp6FllPi9f:0BIQ73UMiHTtd8mo0yNk:${LEG}`);
  accepts(BookingId, `00iNtfho7YCp6FllPi9f:0BIQ73UMiHTtd8mo0yNk:${LEG}:0123456789ab`);
  accepts(
    BookingId,
    `00iNtfho7YCp6FllPi9f:custom-fe847108-d824-4f3a-aac8-ce60a9743ffc:${LEG}`,
  );
});

/**
 * 🔴 The pre-2026-09-20 form: segment 3 is a `destinations/{uid}` FirestoreId,
 * not the destination PAIR's uuid. It parsed while the transitional arm stood;
 * both corpora read 0 old-form ids, so it must not now. Mirrors the same
 * assertion on {@link EventCardId}, which narrowed one day earlier.
 */
Deno.test("BookingId REJECTS the legacy address-keyed 3rd segment", () => {
  rejects(BookingId, "00iNtfho7YCp6FllPi9f:0BIQ73UMiHTtd8mo0yNk:gka5vla5wQO1xlSsR7UG");
  rejects(BookingId, "00iNtfho7YCp6FllPi9f:0BIQ73UMiHTtd8mo0yNk:gka5vla5wQO1xlSsR7UG:0123456789ab");
  rejects(
    MovementId,
    "0f2a1c3e-4b5d-4e6f-8a9b-0c1d2e3f4a5b|check_out|00iNtfho7YCp6FllPi9f:0BIQ73UMiHTtd8mo0yNk:gka5vla5wQO1xlSsR7UG",
  );
});

Deno.test("BookingId rejects a 3rd segment that is neither form", () => {
  const order = "00iNtfho7YCp6FllPi9f";
  const item = "0BIQ73UMiHTtd8mo0yNk";
  rejects(BookingId, `${order}:${item}:not-a-uid`);
  rejects(BookingId, `${order}:${item}:fe847108-d824-4f3a-aac8-ce60a9743ff`); // uuid, 1 short
  rejects(BookingId, `${order}:${item}:gka5vla5wQO1xlSsR7U`); // firestore-shaped, 19
  rejects(BookingId, `${order}:${item}:`);
});

/** The subject arm inherits segment 3, which is a pair uid and nothing else. */
Deno.test("MovementId accepts a pair-uid booking subject, 3- and 4-segment", () => {
  const leg = LEG;
  const session = "0f2a1c3e-4b5d-4e6f-8a9b-0c1d2e3f4a5b";
  accepts(MovementId, `${session}|check_out|00iNtfho7YCp6FllPi9f:0BIQ73UMiHTtd8mo0yNk:${leg}`);
  accepts(
    MovementId,
    `${session}|check_out|00iNtfho7YCp6FllPi9f:0BIQ73UMiHTtd8mo0yNk:${leg}:0123456789ab`,
  );
  // A product subject is a bare Firestore id and is unaffected by any of this.
  accepts(MovementId, `${session}|purchase|0BIQ73UMiHTtd8mo0yNk`);
});

Deno.test("UnitId is unit-{number}, one spelling per number", () => {
  accepts(UnitId, "unit-1");
  accepts(UnitId, "unit-1001");
  accepts(UnitId, "unit-3000");
  rejects(UnitId, "unit-0");
  rejects(UnitId, "unit-007");
  rejects(UnitId, "unit-");
  rejects(UnitId, "unit-12a");
  rejects(UnitId, "unit--1");
  rejects(UnitId, "1001");
  rejects(UnitId, fid("u"));
});

Deno.test("isProductShapedUid: false for a bare divider uuid, true for a product/custom id", () => {
  assertEquals(isProductShapedUid("fe847108-d824-4f3a-aac8-ce60a9743ffc"), false);
  assertEquals(isProductShapedUid(fid("p")), true);
  assertEquals(isProductShapedUid("custom-fe847108-d824-4f3a-aac8-ce60a9743ffc"), true);
});

Deno.test("NumberedFileId accepts {kind}-{root}-v{N} for the three numbered kinds", () => {
  accepts(NumberedFileId, "quote-00iNtfho7YCp6FllPi9f-v1");
  accepts(NumberedFileId, "statement-00iNtfho7YCp6FllPi9f-v42");
  accepts(NumberedFileId, "invoice-00iNtfho7YCp6FllPi9f-v10");
});

Deno.test("NumberedFileId rejects another kind, a bad root, and any second spelling of a number", () => {
  rejects(NumberedFileId, "packing_list-00iNtfho7YCp6FllPi9f-v1");
  rejects(NumberedFileId, "quote-short-v1");
  rejects(NumberedFileId, "quote-00iNtfho7YCp6FllPi9f-v0");
  rejects(NumberedFileId, "quote-00iNtfho7YCp6FllPi9f-v01");
  rejects(NumberedFileId, "quote-00iNtfho7YCp6FllPi9f-v");
  rejects(NumberedFileId, "quote-00iNtfho7YCp6FllPi9f-v1-extra");
  rejects(NumberedFileId, "00iNtfho7YCp6FllPi9f:v1");
});

Deno.test("FileId is an auto-id or a numbered id, and AnyUid carries the numbered one", () => {
  accepts(FileId, "00iNtfho7YCp6FllPi9f");
  accepts(FileId, "invoice-00iNtfho7YCp6FllPi9f-v2");
  rejects(FileId, "upload-00iNtfho7YCp6FllPi9f-v2");
  accepts(AnyUid, "quote-00iNtfho7YCp6FllPi9f-v1");
});

Deno.test("EventCardId accepts {order}:{PAIR uuid}:start|end", () => {
  accepts(EventCardId, "00iNtfho7YCp6FllPi9f:3f1c9b2e-5d4a-4c7b-9e18-2a6f0d3b7c51:start");
  accepts(EventCardId, "00iNtfho7YCp6FllPi9f:3f1c9b2e-5d4a-4c7b-9e18-2a6f0d3b7c51:end");
});

Deno.test("EventCardId rejects bad position / non-id segments / the LEGACY form", () => {
  rejects(EventCardId, "00iNtfho7YCp6FllPi9f:3f1c9b2e-5d4a-4c7b-9e18-2a6f0d3b7c51:middle"); // bad position
  rejects(EventCardId, "00iNtfho7YCp6FllPi9f:3f1c9b2e-5d4a-4c7b-9e18-2a6f0d3b7c51"); // missing position
  rejects(EventCardId, "00iNtfho7YCp6FllPi9f:unknown:start"); // sentinel, not a uuid
  // 🔴 The pre-2026-09-19 form: segment 2 is a `destinations/{uid}` FirestoreId,
  // not the destination PAIR's uuid. It parsed while the transitional arm stood;
  // both corpora read 0 old-form ids, so it must not now.
  rejects(EventCardId, "00iNtfho7YCp6FllPi9f:0BIQ73UMiHTtd8mo0yNk:start");
});

Deno.test("ThreadId accepts a plain FirestoreId (default-thread cowrite)", () => {
  accepts(ThreadId, "0BIQ73UMiHTtd8mo0yNk");
});

Deno.test("ThreadId accepts an EventCardId composite (deterministic event-card thread)", () => {
  // Event-card threads are minted at id === card uid so a delete→recreate burst
  // reuses the same thread doc; see api-cloudrun eventCardReconcile.eventCardThreadId.
  accepts(ThreadId, "00iNtfho7YCp6FllPi9f:3f1c9b2e-5d4a-4c7b-9e18-2a6f0d3b7c51:start");
  accepts(ThreadId, "00iNtfho7YCp6FllPi9f:3f1c9b2e-5d4a-4c7b-9e18-2a6f0d3b7c51:end");
});

Deno.test("ThreadId rejects garbage / wrong-shaped composites", () => {
  rejects(ThreadId, "thread-1"); // hyphens
  rejects(ThreadId, "00iNtfho7YCp6FllPi9f:0BIQ73UMiHTtd8mo0yNk"); // booking-arity, no position
  rejects(ThreadId, "00iNtfho7YCp6FllPi9f:3f1c9b2e-5d4a-4c7b-9e18-2a6f0d3b7c51:start:extra"); // extra segment
  rejects(ThreadId, ""); // empty
});

Deno.test("fixture id helpers produce validator-compliant ids", () => {
  const prod = fid("test-prod-1");
  assertEquals(prod.length, 20);
  accepts(FirestoreId, prod);
  accepts(ItemUid, prod);
  accepts(BookingId, bookingId(fid("o"), fid("p"), legUid("d")));
});

// ── RoleId ──────────────────────────────────────────────────────────

Deno.test("RoleId accepts every live role name in both environments", () => {
  // Measured 2026-08-23 against prod AND dev: 6 roles each, identical sets,
  // plus every `users.roles[]` / `invites.roles[]` entry and every
  // `threads.sources[]` entry with `collection: "roles"`. 0 would have failed.
  // Pinned here so the corpus check does not have to be re-run to trust it.
  for (const name of SEEDED_ROLE_NAMES) accepts(RoleId, name);
});

Deno.test("RoleId REJECTS underscores — the `on_call` defect this fixes", () => {
  // ⚠️ The specific bug core#59 closes. `roles.name` and `sessions.preview_role`
  // allowed `[a-z0-9_-]` while `AnyUid`'s slug arm allowed only `[a-z0-9-]`. So
  // a role named `on_call` PASSED its own schema and then failed its own
  // creation transaction, because the `threads.sources[]` entry minted beside it
  // is gated on `AnyUid`. Two spellings of one shape, disagreeing.
  rejects(RoleId, "on_call");
  rejects(RoleId, "some_role");
});

Deno.test("RoleId and AnyUid agree on every slug — they share one fragment", () => {
  // The property that makes the above unrepresentable rather than merely fixed:
  // a value RoleId accepts must be one AnyUid accepts, or a role can be created
  // that cannot be referenced. Both now derive from the same SLUG constant, so
  // this asserts the wiring rather than re-checking a regex.
  for (const name of [...SEEDED_ROLE_NAMES, "a", "on-call", "x9-y8"]) {
    accepts(RoleId, name);
    accepts(AnyUid, name);
    accepts(ListId, name);
  }
  // …and a value one rejects, all reject.
  for (const bad of ["on_call", "9lives", "-lead", "Upper"]) {
    rejects(RoleId, bad);
    rejects(AnyUid, bad);
  }
});

Deno.test("RoleId enforces the 64-char cap — a Firebase token-size constraint", () => {
  // Not cosmetic: `customClaims.roles[]` must stay inside Firebase's 1000-byte
  // limit, so the per-role cap is what bounds the claim.
  accepts(RoleId, "a".repeat(64));
  rejects(RoleId, "a".repeat(65));
  rejects(RoleId, "");
});

// ── Barrel reachability ─────────────────────────────────────────────

Deno.test("every _uid.ts value export is reachable from the @cfs/core/schemas barrel", async () => {
  // ⚠️ **A hand-maintained re-export list, and it has already drifted once.**
  // `_uid.ts` is internal; its validators reach consumers only because
  // `schemas/common.ts` re-exports them AND `schemas/mod.ts` names each one
  // again in an explicit list. Adding `RoleId` to `schemas/common.ts` was not
  // enough — it stayed invisible to every consumer until it was written into
  // `schemas/mod.ts` as well, and nothing in this package said so:
  // core type-checked, the tests passed, and the failure surfaced in another
  // repo as "has no exported member named 'RoleId'".
  //
  // That is precisely the class `CLAUDE.md` § Propagation records — 141
  // hand-listed re-exports of which 60 had silently drifted out of the barrel.
  // The fix there was to delete the thing that required a list; this list is
  // small and deliberate, so it gets a guard instead.
  const uid = await import("../src/schemas/_uid.ts");
  const barrel = await import("../src/schemas/mod.ts");

  const missing = Object.entries(uid)
    .filter(([, v]) => typeof v !== "undefined")
    .map(([k]) => k)
    .filter((k) => !(k in barrel));

  assertEquals(
    missing,
    [],
    "exported from `schemas/_uid.ts` but NOT reachable from `schemas/mod.ts` — add it to the " +
      "explicit re-export list in mod.ts (the one under `// Identifier validators`). A consumer " +
      "importing it from `@cfs/core/schemas` gets 'has no exported member'.",
  );
});
