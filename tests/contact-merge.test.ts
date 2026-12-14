import { assertEquals, assertThrows } from "@std/assert";
import { type Contact, ContactSchema, type OrganizationContactType } from "../src/schemas/mod.ts";
import {
  combineContacts,
  combineOrganizationContacts,
  contactMergeRefusal,
} from "../src/utils/contact-merge.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const A = "testsurvivor00000000";
const B = "testremoved000000000";
const C = "testearlier000000000";
const ORG1 = "testorg1000000000000";
const ORG2 = "testorg2000000000000";
const USER1 = "testuser100000000000";
const USER2 = "testuser200000000000";
const actor = { uid: USER1, name: "Test User" };

const contact = (uid: string, over: Partial<Contact> = {}): Contact => ({
  uid,
  first_name: "Nate",
  middle_name: null,
  last_name: "Example",
  pronunciation: null,
  name: "Nate Example",
  emails: [],
  phones: [],
  organizations: [],
  query_by_organizations: [],
  uid_thread: "testthread0000000000",
  version: 1,
  created_by: actor,
  updated_by: actor,
  created_at: mockTimestamp,
  updated_at: mockTimestamp,
  ...over,
});
const inOrgs = (...uids: string[]) => ({
  organizations: uids.map((uid) => ({ uid })),
  query_by_organizations: uids,
});
const entry = (uid: string, roles: string[], name = "Nate Example"): OrganizationContactType => ({
  uid,
  first_name: name.split(" ")[0],
  middle_name: null,
  last_name: name.split(" ")[1],
  pronunciation: null,
  name,
  roles,
});

Deno.test("combineContacts keeps the survivor's identity: name, pronunciation, crms_id, thread, version", () => {
  const survivor = contact(A, { crms_id: 10, pronunciation: "nayt", version: 4 });
  const out = combineContacts(
    survivor,
    contact(B, { first_name: "Nathan", name: "Nathan Example", crms_id: 11, pronunciation: "x", uid_thread: "testthread2000000000", version: 9 }),
  );
  assertEquals(out, { ...survivor, merged_from: [B] });
});

Deno.test("combineContacts puts the survivor's emails and phones first, then what the other adds", () => {
  const out = combineContacts(
    contact(A, { emails: ["Nate@Example.com"], phones: ["(312) 555-0100"] }),
    contact(B, { emails: ["new@example.com", " nate@example.com"], phones: ["+13125550100", "+13125550101"] }),
  );
  assertEquals(out.emails, ["Nate@Example.com", "new@example.com"]);
  assertEquals(out.phones, ["(312) 555-0100", "+13125550101"]);
});

Deno.test("combineContacts keeps the other's order when the survivor has none, and never merges two different numbers", () => {
  const out = combineContacts(
    contact(A),
    contact(B, { emails: ["b@example.com", "a@example.com"], phones: ["+443125550100", "+13125550100"] }),
  );
  assertEquals(out.emails, ["b@example.com", "a@example.com"]);
  assertEquals(out.phones, ["+443125550100", "+13125550100"]);
});

Deno.test("combineContacts compares a phone that will not parse as it is written", () => {
  const out = combineContacts(
    contact(A, { phones: ["312-555-0100 x5"] }),
    contact(B, { phones: ["312-555-0100 x5 ", "312-555-0100 x6", "312-555-0100"] }),
  );
  assertEquals(out.phones, ["312-555-0100 x5", "312-555-0100 x6", "312-555-0100"]);
});

Deno.test("combineContacts joins organizations without repeats and keeps the mirror in step", () => {
  const out = combineContacts(contact(A, inOrgs(ORG1)), contact(B, inOrgs(ORG2, ORG1)));
  assertEquals(out.organizations, [{ uid: ORG1 }, { uid: ORG2 }]);
  assertEquals(out.query_by_organizations, [ORG1, ORG2]);
});

Deno.test("combineContacts takes whichever linked user exists, and adds no key when neither has one", () => {
  assertEquals(combineContacts(contact(A), contact(B, { uid_user: USER1 })).uid_user, USER1);
  assertEquals(combineContacts(contact(A, { uid_user: USER1 }), contact(B)).uid_user, USER1);
  assertEquals("uid_user" in combineContacts(contact(A), contact(B)), false);
});

Deno.test("a pair linked to two users, or to itself, is refused", () => {
  assertEquals(contactMergeRefusal({ uid: A, uid_user: USER1 }, { uid: B, uid_user: USER2 }), "different_users");
  assertEquals(contactMergeRefusal({ uid: A, uid_user: USER1 }, { uid: B, uid_user: USER1 }), null);
  assertEquals(contactMergeRefusal({ uid: A }, { uid: A }), "same_contact");
  assertThrows(() => combineContacts(contact(A, { uid_user: USER1 }), contact(B, { uid_user: USER2 })), Error, "different_users");
});

Deno.test("merged_from is carried transitively", () => {
  assertEquals(combineContacts(contact(A), contact(B, { merged_from: [C] })).merged_from, [B, C]);
});

Deno.test("combining again changes nothing, mutates neither input, and the result is a valid contact", () => {
  const survivor = contact(A, { emails: ["a@example.com"], phones: ["+13125550100"], ...inOrgs(ORG1) });
  const removed = contact(B, { emails: ["b@example.com"], phones: ["+13125550101"], uid_user: USER1, merged_from: [C], ...inOrgs(ORG2) });
  const before = JSON.stringify([survivor, removed]);
  const once = combineContacts(survivor, removed);
  assertEquals(combineContacts(once, removed), once);
  assertEquals(JSON.stringify([survivor, removed]), before);
  assertEquals(ContactSchema.safeParse(once).success, true);
});

Deno.test("combineOrganizationContacts folds both entries into the survivor's, with both records' roles", () => {
  const other = entry(C, ["Owner"], "Someone Else");
  const out = combineOrganizationContacts(
    [entry(B, ["Producer", "Billing"]), other, entry(A, ["Billing"], "Stale Name")],
    contact(A),
    B,
  );
  assertEquals(out, [other, entry(A, ["Billing", "Producer"])]);
  assertEquals(combineOrganizationContacts(out, contact(A), B), out);
});

Deno.test("combineOrganizationContacts replaces the removed entry in place, and leaves an unrelated organization alone", () => {
  const other = entry(C, [], "Someone Else");
  assertEquals(
    combineOrganizationContacts([entry(B, ["Producer"], "Nathan Example"), other], contact(A), B),
    [entry(A, ["Producer"]), other],
  );
  assertEquals(combineOrganizationContacts([other], contact(A), B), [other]);
});
