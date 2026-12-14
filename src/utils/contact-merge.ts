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
import { type Contact, foldPersonName, MAX_ALTERNATE_NAMES, type OrganizationContactType, withoutOwnName } from "../schemas/mod.ts";
import { parsePhone } from "./phone.ts";

/** What an operator adds to a merge, beyond the two records. */
export interface CombineContactsOptions {
  /** One more alternate name for the survivor. The preview offers the removed record's name, unticked. */
  alternate_name?: string;
}

/** Why two contacts may not merge. */
export type ContactMergeRefusal = "same_contact" | "different_users" | "too_many_alternate_names";

/**
 * Whether two contacts may merge, or why not.
 *
 * `different_users`: each is linked to its own user account, and a contact holds
 * one. Which account is the person's is the operator's to settle first.
 *
 * `too_many_alternate_names`: together they hold more than a contact may. Which to
 * give up is the operator's choice, so none is dropped for them.
 */
export function contactMergeRefusal(
  survivor: Pick<Contact, "uid" | "uid_user" | "name" | "alternate_names">,
  removed: Pick<Contact, "uid" | "uid_user" | "alternate_names">,
  options: CombineContactsOptions = {},
): ContactMergeRefusal | null {
  if (survivor.uid === removed.uid) return "same_contact";
  if (survivor.uid_user && removed.uid_user && survivor.uid_user !== removed.uid_user) {
    return "different_users";
  }
  if (combineAlternateNames(survivor, removed, options).length > MAX_ALTERNATE_NAMES) {
    return "too_many_alternate_names";
  }
  return null;
}

/** Two spellings of one address: case and surrounding space do not tell people apart. */
const emailKey = (email: string): string => email.trim().toLowerCase();

/** Two spellings of one phone number. A value that is not a phone number is compared as written. */
function phoneIdentity(phone: string): string {
  const parsed = parsePhone(phone);
  return parsed.ok ? parsed.value : phone.trim();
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
 * The survivor's alternates, then the removed record's, then the one the operator
 * added. A repeat is dropped, and so is one equal to the survivor's name.
 */
function combineAlternateNames(
  survivor: Pick<Contact, "name" | "alternate_names">,
  removed: Pick<Contact, "alternate_names">,
  options: CombineContactsOptions,
): string[] {
  const added = [...removed.alternate_names, ...(options.alternate_name === undefined ? [] : [options.alternate_name])];
  return withoutOwnName(union(survivor.alternate_names, added, foldPersonName), survivor.name);
}

/**
 * The survivor as it stands after `removed` is merged into it.
 *
 * - Its name, pronunciation, `crms_id` and thread are its own.
 * - Emails and phones are its own first, in order, then what `removed` adds. The
 *   first entry is the primary, so the survivor's primary is kept.
 * - Alternate names are its own first, then what `removed` adds, then
 *   `options.alternate_name`. The removed record's NAME is not added by itself.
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
export function combineContacts(
  survivor: Contact,
  removed: Contact,
  options: CombineContactsOptions = {},
): Contact {
  const refusal = contactMergeRefusal(survivor, removed, options);
  if (refusal !== null) throw new Error(`contacts cannot merge: ${refusal}`);

  const organizations = union(survivor.organizations, removed.organizations, (o) => o.uid);
  const uidUser = survivor.uid_user || removed.uid_user;
  const identity = (uid: string): string => uid;
  return {
    ...survivor,
    alternate_names: combineAlternateNames(survivor, removed, options),
    emails: union(survivor.emails, removed.emails, emailKey),
    phones: union(survivor.phones, removed.phones, phoneIdentity),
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
