/**
 * Auth attempt document schema — Firestore collection: auth-attempts
 *
 * What a browser holds between two steps of signing in or proving who someone
 * is. It is never a session: nothing here opens a route.
 *
 * The document id is `sha256(token)`, 64 hex characters. The token itself is
 * only ever in the browser's cookie, and each kind has a cookie name of its own.
 *
 * Every kind carries the base fields, so ending a person's access finds theirs
 * by `user_id`, and the one TTL policy on `expiresAt` clears them all. TTL
 * deletion lags, so a reader checks `expiresAt` itself.
 */
import { z } from "zod";
import { Email, FirestoreTimestamp, type FirestoreTimestampType } from "./common.ts";
import { Sha256Hex } from "./file-key.ts";
import { type EncryptedSecret, EncryptedSecretSchema } from "./user-factors.ts";

/** Wrong codes allowed before an emailed code is spent. */
export const EMAIL_CODE_MAX_TRIES = 5;

/** What an emailed code is for. A code opens only the thing it was sent for. */
export type EmailCodePurpose = "password_reset" | "email_change";

/** Zod enum for {@link EmailCodePurpose}. */
export const EmailCodePurposeEnum: z.ZodType<EmailCodePurpose> = z.enum(["password_reset", "email_change"]);

/** What a passkey challenge is for. An answer to one opens nothing else. */
export type PasskeyChallengePurpose = "sign_in" | "register" | "identity_check" | "second_step";

/** Zod enum for {@link PasskeyChallengePurpose}. */
export const PasskeyChallengePurposeEnum: z.ZodType<PasskeyChallengePurpose> = z.enum([
  "sign_in",
  "register",
  "identity_check",
  "second_step",
]);

/**
 * What can finish a sign-in or a password reset that a password, or an emailed
 * code, only began. The `methods` of a `SECOND_FACTOR_REQUIRED` answer.
 */
export type SecondFactorKind = "totp" | "recovery_code" | "passkey";

/** Zod enum for {@link SecondFactorKind}. */
export const SecondFactorKindEnum: z.ZodType<SecondFactorKind> = z.enum(["totp", "recovery_code", "passkey"]);

/**
 * How a half-finished sign-in was begun. An `invite` just made the account, so
 * its person may set up a first factor without a code from an admin.
 */
export type SignInFirstStep = "password" | "invite";

/** Zod enum for {@link SignInFirstStep}. */
export const SignInFirstStepEnum: z.ZodType<SignInFirstStep> = z.enum(["password", "invite"]);

/**
 * What a signed-in person must prove who they are to do. A session alone is not
 * enough, because it may be stolen.
 *
 * - `change_email`: their OWN email. From a new address the password can be reset.
 * - `clear_factors`: another person's passkeys and authenticator app, by an admin.
 * - `add_totp`, `delete_totp`: turning their own authenticator app on and off.
 * - `new_recovery_codes`: replacing all of theirs, which ends the old ones.
 */
export type IdentityCheckAction =
  | "add_passkey"
  | "delete_passkey"
  | "change_email"
  | "clear_factors"
  | "add_totp"
  | "delete_totp"
  | "new_recovery_codes";

/** Zod enum for {@link IdentityCheckAction}. */
export const IdentityCheckActionEnum: z.ZodType<IdentityCheckAction> = z.enum([
  "add_passkey",
  "delete_passkey",
  "change_email",
  "clear_factors",
  "add_totp",
  "delete_totp",
  "new_recovery_codes",
]);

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

/** The challenge a passkey must sign, spent by the first answer to it, right or wrong. */
export interface PasskeyChallengeAttempt extends Omit<AuthAttemptBase, "user_id"> {
  kind: "passkey_challenge";
  purpose: PasskeyChallengePurpose;
  /**
   * Who is signed in, or for `second_step` whose sign-in or reset it is. Null for
   * `sign_in` alone: the passkey says who it is.
   */
  user_id: string | null;
  /** Base64url, as the options sent it. */
  challenge: string;
  /** The relying-party id the options named. Only this one is accepted back. */
  rp_id: string;
  /** The origin that asked. Only this one is accepted back. */
  origin: string;
}

/** Proof, a moment ago, of who the signed-in person is. Spent by the one action it names. */
export interface IdentityCheckAttempt extends AuthAttemptBase {
  kind: "identity_check";
  action: IdentityCheckAction;
}

/**
 * A sign-in that is not finished. 🔴 It is never a session: it opens the second
 * step or setting up a first factor, and nothing else. Spent when the session is made.
 */
export interface SignInAttempt extends AuthAttemptBase {
  kind: "sign_in";
  first_step: SignInFirstStep;
  /** What may finish it. Empty when the person must first set up a factor. */
  methods: SecondFactorKind[];
}

/**
 * An authenticator app being set up, spent by the first right code. A wrong code
 * leaves it: only the person who was shown the secret can give a right one.
 */
export interface TotpSetupAttempt extends AuthAttemptBase {
  kind: "totp_setup";
  secret: EncryptedSecret;
}

/** Full Firestore document for one attempt. */
export type AuthAttempt =
  | EmailCodeAttempt
  | KnownDeviceAttempt
  | PasskeyChallengeAttempt
  | IdentityCheckAttempt
  | SignInAttempt
  | TotpSetupAttempt;

const baseFields = {
  uid: Sha256Hex,
  // Internal Firestore uid, not customer data — same call as `log/base.ts`.
  // `.min(1)`: anonymous sessions carry `""`, and an attempt never does. One that
  // is nobody's yet (a passkey sign-in) says null.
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
  z.strictObject({
    ...baseFields,
    kind: z.literal("passkey_challenge"),
    purpose: PasskeyChallengePurposeEnum,
    user_id: baseFields.user_id.nullable(),
    challenge: z.string().regex(/^[A-Za-z0-9_-]+$/, "Must be base64url").meta({ pii: "redact" }),
    rp_id: z.string().min(1),
    origin: z.string().regex(/^https?:\/\/[^\s/?#]+$/, "Must be an origin, with no path"),
  }).superRefine((attempt, ctx) => {
    if ((attempt.purpose === "sign_in") !== (attempt.user_id === null)) {
      ctx.addIssue({ code: "custom", path: ["user_id"], message: "null for `sign_in`, and only for it" });
    }
  }),
  z.strictObject({
    ...baseFields,
    kind: z.literal("identity_check"),
    action: IdentityCheckActionEnum,
  }),
  z.strictObject({
    ...baseFields,
    kind: z.literal("sign_in"),
    first_step: SignInFirstStepEnum,
    methods: z.array(SecondFactorKindEnum).refine((m) => new Set(m).size === m.length, "Each method once"),
  }),
  z.strictObject({
    ...baseFields,
    kind: z.literal("totp_setup"),
    secret: EncryptedSecretSchema,
  }),
]).meta({ title: "Auth Attempt", collection: "auth-attempts" });
