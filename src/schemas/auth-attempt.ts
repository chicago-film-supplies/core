/**
 * Auth attempt document schema — Firestore collection: auth-attempts
 *
 * What a browser holds between two steps of signing in or proving who someone
 * is. It is never a session: nothing here opens a route.
 *
 * The document id is `sha256(token)`, 64 hex characters. The token itself is
 * only ever in the browser's cookie, and each kind has a cookie name of its own.
 *
 * Every kind carries the base fields, so ending a person's access finds them all
 * by `user_id`, and the one TTL policy on `expiresAt` clears them all. TTL
 * deletion lags, so a reader checks `expiresAt` itself.
 */
import { z } from "zod";
import { Email, FirestoreTimestamp, type FirestoreTimestampType } from "./common.ts";

/** Wrong codes allowed before an emailed code is spent. */
export const EMAIL_CODE_MAX_TRIES = 5;

/** What an emailed code is for. A code opens only the thing it was sent for. */
export type EmailCodePurpose = "password_reset" | "email_change";

/** Zod enum for {@link EmailCodePurpose}. */
export const EmailCodePurposeEnum: z.ZodType<EmailCodePurpose> = z.enum(["password_reset", "email_change"]);

/** What every kind of attempt holds. */
interface AuthAttemptBase {
  /** Firestore document id: `sha256(token)` as hex, never the token. */
  uid: string;
  /** Whose attempt it is. */
  user_id: string;
  /** camelCase for the Firestore TTL policy. */
  expiresAt: FirestoreTimestampType;
  /** Epoch milliseconds, as on a session. */
  created_at: number;
}

/** A code emailed to a person, waiting to be typed into the browser that asked for it. */
export interface EmailCodeAttempt extends AuthAttemptBase {
  kind: "email_code";
  purpose: EmailCodePurpose;
  /** Where the code was sent. It proves nothing once the person's email is another one. */
  email: string;
  /** Argon2id PHC string of the normalized code, never the code. */
  code_hash: string;
  /** Wrong codes so far, up to {@link EMAIL_CODE_MAX_TRIES}. */
  wrong_tries: number;
}

/**
 * A browser this person has signed in from before. It counts its own password
 * tries, so a stranger who uses up the account's tries does not block the owner.
 * It never replaces the password.
 */
export interface KnownDeviceAttempt extends AuthAttemptBase {
  kind: "known_device";
  /** The open window of password tries, or null when there is none. Counted as `rate-limits` counts. */
  password_tries: { attempt_count: number; first_attempt_at: number } | null;
}

/** Full Firestore document for one attempt. */
export type AuthAttempt = EmailCodeAttempt | KnownDeviceAttempt;

const baseFields = {
  uid: z.string().length(64).regex(/^[0-9a-f]+$/, "Must be a SHA-256 in lower-case hex"),
  // Internal Firestore uid, not customer data — same call as `log/base.ts`.
  // `.min(1)`: anonymous sessions carry `""`, and no attempt belongs to nobody.
  user_id: z.string().min(1).meta({ pii: "none" }),
  expiresAt: FirestoreTimestamp,
  created_at: z.int().min(0),
};

/** Zod schema for AuthAttempt. */
export const AuthAttemptSchema: z.ZodType<AuthAttempt> = z.discriminatedUnion("kind", [
  z.strictObject({
    ...baseFields,
    kind: z.literal("email_code"),
    purpose: EmailCodePurposeEnum,
    email: Email,
    // Longer than any code, so a code stored unhashed is refused.
    code_hash: z.string().min(32).meta({ pii: "redact" }),
    wrong_tries: z.int().min(0).max(EMAIL_CODE_MAX_TRIES),
  }),
  z.strictObject({
    ...baseFields,
    kind: z.literal("known_device"),
    password_tries: z.strictObject({
      attempt_count: z.int().min(1),
      first_attempt_at: z.int().min(0),
    }).nullable(),
  }),
]).meta({ title: "Auth Attempt", collection: "auth-attempts" });
