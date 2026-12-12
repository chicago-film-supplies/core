/**
 * User credentials document schema — Firestore collection: user-credentials
 *
 * A person's password hash, kept off `users` because a Firestore rules read
 * grant is the whole document: while the hash was on the user, every role that
 * could read the directory could read it. Server-only, never mirrored between
 * environments, never readable through the API.
 *
 * The document id is the user's uid. No document means no password is set, and
 * that person signs in by resetting it.
 */
import { z } from "zod";
import { FirestoreId } from "./_uid.ts";
import { type FirestoreTimestampType, TimestampFields } from "./common.ts";

/** Full Firestore document for one user's password. */
export interface UserCredentials {
  /** The user's uid, and the document id. */
  uid: string;
  /** Argon2id PHC string. */
  password_hash: string;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/** Zod schema for UserCredentials. */
export const UserCredentialsSchema: z.ZodType<UserCredentials> = z.strictObject({
  uid: FirestoreId,
  password_hash: z.string().min(1).meta({ pii: "redact" }),
  ...TimestampFields,
}).meta({ title: "User Credentials", collection: "user-credentials" });
