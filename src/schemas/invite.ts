/**
 * Invite token schema — Firestore collection: invites
 *
 * Tokens are single-use with a 7-day expiry. The document id is the SHA-256 of
 * the token, never the token itself, so validation hashes the token from the
 * link and reads /invites/{hash}, and a read of the collection yields no usable
 * link. Accepting an invite creates a new user with roles taken from the invite
 * and marks it used.
 */
import { z } from "zod";
import { FirestoreId, RoleId } from "./_uid.ts";
import {
  Email,
  EmailAddressInput,
  FirestoreTimestamp,
  type FirestoreTimestampType,
  NameField,
  type NameParts,
  NamePartsFields,
  NamePartsFieldsInput,
  type NamePartsInput,
  NamePartsFieldsPartial,
  type PartialNameParts,
  TimestampFields,
} from "./common.ts";

/** Full Firestore document for a single-use invite. */
export interface Invite extends NameParts {
  uid: string;
  email: string;
  name: string;
  roles: string[];
  /**
   * The contact this invite is FOR, or `null` for a staff invite naming none.
   * Accepting it links the new login to exactly this contact — it never
   * matches by email — and the roles the contact holds at its organizations
   * are already on those organizations' rows.
   */
  uid_contact: string | null;
  invited_by: string;
  used: boolean;
  expires_at: FirestoreTimestampType;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/** Zod schema for an Invite document. */
export const InviteSchema: z.ZodType<Invite> = z.strictObject({
  // The doc id is the SHA-256 (64-char hex) of the single-use invite token,
  // not a Firestore auto-id — so this stays a permissive string, not FirestoreId.
  uid: z.string().min(1),
  email: Email.meta({ column: true, label: "Email" }),
  ...NamePartsFields,
  name: NameField.meta({ column: true, label: "Name" }),
  // Role IDs — see `user.ts`. Retyped in core#59 for the same reason.
  roles: z.array(RoleId).meta({ column: true, label: "Roles" }),
  uid_contact: FirestoreId.nullable(),
  invited_by: z.string().min(1),
  used: z.boolean().meta({ column: true, label: "Used" }),
  expires_at: FirestoreTimestamp,
  ...TimestampFields,
}).meta({
  title: "Invite",
  collection: "invites",
  displayDefaults: {
    columns: ["email", "name", "roles", "used"],
    filters: {},
    sort: { column: "updated_at", direction: "desc" },
  },
});

/** Input to POST /admin/users/invite. */
export interface CreateInviteInputType extends NamePartsInput {
  email: string;
  roles: string[];
  /** See {@link Invite.uid_contact}; the writer states `?? null`. */
  uid_contact?: string | null;
}

/** Input schema for POST /admin/users/invite. */
export const CreateInviteInput: z.ZodType<CreateInviteInputType> = z.object({
  email: EmailAddressInput,
  ...NamePartsFieldsInput,
  roles: z.array(z.string()).min(1),
  uid_contact: FirestoreId.nullable().optional(),
});

/**
 * Input to POST /auth/accept-invite. Name fields override the invite's
 * captured values — each is optional; omitted means "keep the invite's value".
 */
export interface AcceptInviteInputType extends PartialNameParts {
  token: string;
  password: string;
}

/** Input schema for POST /auth/accept-invite. */
export const AcceptInviteInput: z.ZodType<AcceptInviteInputType> = z.object({
  token: z.string().min(1).meta({ pii: "redact" }),
  password: z.string().min(8).max(128).meta({ pii: "redact" }),
  ...NamePartsFieldsPartial,
});
