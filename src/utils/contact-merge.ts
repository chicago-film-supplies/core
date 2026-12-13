/**
 * Combining two contact records into one — the pure half of a contact merge.
 *
 * ```ts
 * import { combineContacts, contactMergeRefusal } from "@cfs/core/utils/contact-merge";
 *
 * const refusal = contactMergeRefusal(survivor, removed); // null when the two may merge
 * const combined = combineContacts(survivor, removed);
 * ```
 *
 * The API's merge and the preview an operator confirms both call these, so what
 * is shown is what is written. They decide the two records' own content; which
 * documents point at the removed contact, and moving them, is the API's.
 *
 * **Every function is idempotent**: combining the result with the same removed
 * record again changes nothing. A merge that stops part-way is resumed by
 * sending it again, when the survivor already holds the combined record.
 *
 * @module
 */
import type { Contact, OrganizationContactType } from "../schemas/mod.ts";

/** Why two contacts may not merge. */
export type ContactMergeRefusal = "same_contact" | "different_users";

/**
 * Whether two contacts may merge, or why not.
 *
 * `different_users`: each is linked to its own user account, and a contact holds
 * one. Which account is the person's is the operator's to settle first.
 */
export function contactMergeRefusal(
  survivor: Pick<Contact, "uid" | "uid_user">,
  removed: Pick<Contact, "uid" | "uid_user">,
): ContactMergeRefusal | null {
  if (survivor.uid === removed.uid) return "same_contact";
  if (survivor.uid_user && removed.uid_user && survivor.uid_user !== removed.uid_user) {
    return "different_users";
  }
  return null;
}

/** Two spellings of one address: case and surrounding space do not tell people apart. */
const emailKey = (email: string): string => email.trim().toLowerCase();

/**
 * Two spellings of one phone number: its digits, without a US country code.
 * Private until `parsePhone` ships (`.claude/plans/contact-name-search.md`),
 * which replaces it. A value with no digits is compared as written.
 */
function phoneKey(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits === "") return phone.trim();
  return digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
}

/** `first`, then whatever `second` adds, judged by `key`. Each value is kept as first written. */
function union<T>(first: readonly T[], second: readonly T[], key: (value: T) => string): T[] {
  const seen = new Set<string>();
  return [...first, ...second].filter((value) => {
    const k = key(value);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * The survivor as it stands after `removed` is merged into it.
 *
 * - Its name, pronunciation, `crms_id` and thread are its own.
 * - Emails and phones are its own first, in order, then what `removed` adds. The
 *   first entry is the primary, so the survivor's primary is kept.
 * - Organizations are both records', without repeats.
 * - The linked user is whichever record has one.
 * - `merged_from` gains the removed uid and everything merged into that before.
 *
 * ⚠️ **Roles are not here.** They are stored on the organization
 * (`organizations.contacts[].roles`), so {@link combineOrganizationContacts}
 * combines them, per organization.
 *
 * `version` and the write stamps are left as the survivor's: the writer sets them.
 *
 * @throws when {@link contactMergeRefusal} refuses the pair. Ask it first.
 */
export function combineContacts(survivor: Contact, removed: Contact): Contact {
  const refusal = contactMergeRefusal(survivor, removed);
  if (refusal !== null) throw new Error(`contacts cannot merge: ${refusal}`);

  const organizations = union(survivor.organizations, removed.organizations, (o) => o.uid);
  const uidUser = survivor.uid_user || removed.uid_user;
  const identity = (uid: string): string => uid;
  return {
    ...survivor,
    emails: union(survivor.emails, removed.emails, emailKey),
    phones: union(survivor.phones, removed.phones, phoneKey),
    organizations,
    query_by_organizations: organizations.map((o) => o.uid),
    ...(uidUser ? { uid_user: uidUser } : {}),
    merged_from: union(
      survivor.merged_from ?? [],
      [removed.uid, ...(removed.merged_from ?? [])],
      identity,
    ),
  };
}

/**
 * One organization's `contacts[]` after the merge: a single entry for the
 * survivor, under its current name, holding the roles of both.
 *
 * It stands where the survivor's entry stood, or where the removed contact's did
 * when the survivor had none. Every other entry is untouched, and an organization
 * naming neither contact is returned as it is. Rebuild `query_by_contacts` from
 * the result.
 */
export function combineOrganizationContacts(
  contacts: readonly OrganizationContactType[],
  survivor: Pick<
    Contact,
    "uid" | "first_name" | "middle_name" | "last_name" | "pronunciation" | "name"
  >,
  removedUid: string,
): OrganizationContactType[] {
  const kept = contacts.find((c) => c.uid === survivor.uid);
  const removed = contacts.find((c) => c.uid === removedUid);
  const anchor = kept ?? removed;
  if (anchor === undefined) return [...contacts];

  const entry: OrganizationContactType = {
    uid: survivor.uid,
    first_name: survivor.first_name,
    middle_name: survivor.middle_name,
    last_name: survivor.last_name,
    pronunciation: survivor.pronunciation,
    name: survivor.name,
    roles: union(kept?.roles ?? [], removed?.roles ?? [], (role) => role),
  };
  return contacts.flatMap((c) => {
    if (c === anchor) return [entry];
    return c.uid === survivor.uid || c.uid === removedUid ? [] : [c];
  });
}
