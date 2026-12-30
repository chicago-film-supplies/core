/**
 * The activity feed's collection → permission map, and the `in` array derived
 * from it.
 *
 * ⭐ **This file exists because the failure it guards is SILENT.** A feed row is
 * stamped with `read_permission` by the writer and fetched by a client sending
 * `where("read_permission", "in", …)`. If those two ever name different
 * permissions for one collection, the row is written, stored, gated correctly,
 * and **never asked for** — no error, no empty state, nothing red, and the row
 * visible in the Firestore console the whole time. The one owner in
 * `schemas/activity.ts` is what makes that unrepresentable; these are the
 * assertions that keep the owner itself honest.
 */
import { assertEquals, assertNotEquals, assertThrows } from "@std/assert";
import {
  ACTIVITY_FEED_PERMISSIONS,
  ACTIVITY_READ_PERMISSION_BY_COLLECTION,
  activityFeedPermissionsFor,
  activityReadPermission,
  ActivitySubjectCollectionEnum,
  FILE_ROOTS,
  FILE_VIAS,
  type FileDoc,
  PERMISSIONS,
  type Permission,
  schemas,
} from "../src/schemas/mod.ts";
import { SESSION, upload } from "./helpers/file.ts";
import { fid } from "./helpers/ids.ts";

/** The feed's own vocabulary, read off the enum rather than restated here. */
const ALL_COLLECTIONS = // cast: the export is annotated ZodType<T>, which hides the z.enum `.options` it really is
(ActivitySubjectCollectionEnum as typeof ActivitySubjectCollectionEnum & { options: readonly string[] }).options;
/** Those with one permission of their own. A file has none: it is read under its root. */
const FEED_COLLECTIONS = ALL_COLLECTIONS.filter((c) => c !== "files");

Deno.test("the permission map is TOTAL over the feed's collections", () => {
  // Totality is the whole safety property: a collection with no entry would
  // mean a row written with no `read_permission`, which `manager/firestore.rules`
  // denies to everyone. `Record<ActivitySubjectCollection, Permission>` gets this
  // at compile time — this arm is what catches it at RUNTIME for a consumer that
  // reached the map through an erased type (the npm `.d.ts`, a JSON round-trip).
  const missing = FEED_COLLECTIONS.filter(
    (c) => !(c in ACTIVITY_READ_PERMISSION_BY_COLLECTION),
  );
  assertEquals(missing, [], `feed collections with no permission: ${missing.join(", ")}`);

  // …and the other direction, so a collection deleted from the enum cannot
  // leave a dead entry behind that a later reader takes for live vocabulary.
  const extra = Object.keys(ACTIVITY_READ_PERMISSION_BY_COLLECTION).filter(
    (c) => !FEED_COLLECTIONS.includes(c),
  );
  assertEquals(extra, [], `mapped collections not in the feed: ${extra.join(", ")}`);

  // Fail-closed companion. Both arms above pass over an EMPTY corpus exactly as
  // they pass over a correct one, so a walk that stopped reaching the map reads
  // identically to a total map. Plant the hole and assert each arm sees it.
  const holed: Record<string, Permission> = { ...ACTIVITY_READ_PERMISSION_BY_COLLECTION };
  delete holed["orders"];
  holed["not-a-feed-collection"] = "orders.read";
  assertEquals(FEED_COLLECTIONS.filter((c) => !(c in holed)), ["orders"]);
  assertEquals(Object.keys(holed).filter((c) => !FEED_COLLECTIONS.includes(c)), [
    "not-a-feed-collection",
  ]);
});

Deno.test("every mapped permission is a real catalog member", () => {
  // The two the naive kebab→camel rule invents — `holidayDefinitions.read` and
  // `templateComponents.read` — are caught precisely here: they are not in
  // `PERMISSIONS`, so a client deriving the list that way asks for values that
  // do not exist and silently loses two collections.
  const catalog = new Set<string>(PERMISSIONS);
  const bogus = Object.entries(ACTIVITY_READ_PERMISSION_BY_COLLECTION)
    .filter(([, p]) => !catalog.has(p))
    .map(([c, p]) => `${c} → ${p}`);
  assertEquals(bogus, [], `not in PERMISSIONS: ${bogus.join(", ")}`);

  // Fail-closed companion, planted with the exact two values the naive rule
  // invents — this arm has never gone red in anger, so nothing else separates
  // "the map is clean" from "the catalog lookup stopped working".
  const invented = ["holidayDefinitions.read", "templateComponents.read"];
  assertEquals(invented.filter((p) => !catalog.has(p)), invented);
});

Deno.test("every mapped collection is a known collection", () => {
  // A typo guard, not a coupling — `schemas` double-keys singular and plural, so
  // it is the canonical collection namespace.
  const unknown = Object.keys(ACTIVITY_READ_PERMISSION_BY_COLLECTION).filter(
    (c) => !(c in schemas),
  );
  assertEquals(unknown, [], `not keys of the \`schemas\` record: ${unknown.join(", ")}`);
});

Deno.test("the derivation is NOT the kebab→camel rule — two collections prove it", () => {
  // Planted both ways. Without this, "the map is just the collection name
  // camel-cased" is a reading nothing contradicts, and the next person to need
  // this list in a third place derives it instead of importing it.
  assertEquals(ACTIVITY_READ_PERMISSION_BY_COLLECTION["holiday-definitions"], "holidays.read");
  assertEquals(ACTIVITY_READ_PERMISSION_BY_COLLECTION["template-components"], "templates.read");

  const kebabToCamel = (c: string) =>
    `${c.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())}.read`;
  assertNotEquals(
    kebabToCamel("holiday-definitions"),
    ACTIVITY_READ_PERMISSION_BY_COLLECTION["holiday-definitions"],
  );
  assertNotEquals(
    kebabToCamel("template-components"),
    ACTIVITY_READ_PERMISSION_BY_COLLECTION["template-components"],
  );
});

Deno.test("no booking collection is a feed subject: a booking names no actor (ruling 167)", () => {
  // One collection for both ladders since W2 C13 (ruling 233).
  assertEquals(FEED_COLLECTIONS.some((c: string) => c === "bookings"), false);
});

Deno.test("the feed stamps 30 DISTINCT permissions, exactly Firestore's `in` cap", () => {
  // 🔴 The number is asserted, not commented, because it is what has to stay
  // within the cap — and the cap binds on the ADMIN first, so the feed breaks for
  // the most privileged user. There is none to spare: the next collection or file
  // root on a NEW permission must share one, or the feed must page.
  //
  // 30 collections of their own give 29 (`templates` and `template-components`
  // share `templates.read`). A file adds `bookings.read`, for a session photo
  // whose press was made on a booking; its other roots share a permission here.
  assertEquals(ALL_COLLECTIONS.length, 31, "feed collections");
  assertEquals(new Set(Object.values(ACTIVITY_READ_PERMISSION_BY_COLLECTION)).size, 29);
  assertEquals(ACTIVITY_FEED_PERMISSIONS.length, 30, "distinct feed permissions");
  assertEquals(
    ACTIVITY_FEED_PERMISSIONS.length <= 30,
    true,
    "over Firestore's `in` cap of 30 — the feed is now broken for admins, who ask for every one",
  );
});

Deno.test("a file's feed row is read under its root, and a session file's under its via", () => {
  const stamp = (file: FileDoc) => activityReadPermission({ collection: "files", file });
  assertEquals(stamp(upload({ collection: "purchase-bills", uid: fid("bill") })), "bills.read");
  const session = { collection: "movement-sessions", uid: SESSION } as const;
  assertEquals(stamp(upload(session, { via: { collection: "purchase-receipts", uid: fid("r") } })), "receipts.read");
  assertThrows(() => stamp(upload(session)), Error, "no readable root");
  assertEquals(activityReadPermission({ collection: "orders" }), "orders.read");
});

Deno.test("no file can stamp a permission the client never asks for", () => {
  const askable = new Set<Permission>(ACTIVITY_FEED_PERMISSIONS);
  for (const [root, { access }] of Object.entries(FILE_ROOTS)) {
    for (const read of access === null ? Object.values(FILE_VIAS).map((via) => via.read) : [access.read]) {
      assertEquals(askable.has(read), true, `${root}: ${read}`);
    }
  }
});

Deno.test("activityFeedPermissionsFor returns the exact INTERSECTION", () => {
  // 🔴 Over-asking by one unheld value denies the WHOLE page — rules are not
  // filters — so the returned array must never contain something the holder
  // lacks. That is the arm that matters; the rest is shape.
  const held: Permission[] = ["orders.read", "invoices.read", "products.read"];
  assertEquals(new Set(activityFeedPermissionsFor(held)), new Set(held));

  // A permission held but OUTSIDE the feed is dropped — asking for it would be
  // the over-ask that denies the page.
  const withOutsider = activityFeedPermissionsFor([...held, "roleGrants.create"]);
  assertEquals(new Set(withOutsider), new Set(held));

  // A holder of NONE gets an empty array, which the caller must read as "render
  // the empty state" — the SDK refuses an empty `in`, so issuing the query is
  // the bug this return value exists to make visible.
  assertEquals(activityFeedPermissionsFor([]), []);
  assertEquals(activityFeedPermissionsFor(["roleGrants.create"]), []);

  // An admin holding everything gets exactly the feed's universe back, in the
  // map's own order — the case the `in` cap binds on.
  assertEquals(activityFeedPermissionsFor(PERMISSIONS), [...ACTIVITY_FEED_PERMISSIONS]);

  // A Set is accepted as-is (the manager holds `user().permissions` as one) and
  // agrees with the array form.
  assertEquals(activityFeedPermissionsFor(new Set(held)), activityFeedPermissionsFor(held));
});
