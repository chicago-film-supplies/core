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
import {
  EMAIL_CODE_PURPOSES,
  type EmailCodePurpose,
  IDENTITY_CHECK_ACTIONS,
  type IdentityCheckAction,
  SECOND_FACTOR_KINDS,
  type SecondFactorKind,
} from "./_auth-lists.ts";
import { Email, FirestoreTimestamp, type FirestoreTimestampType } from "./common.ts";
import { Base64Url, Sha256Hex } from "./file-key.ts";
import { CodeHash, type EncryptedSecret, EncryptedSecretSchema } from "./user-factors.ts";

export {
  EMAIL_CODE_PURPOSES,
  type EmailCodePurpose,
  IDENTITY_CHECK_ACTIONS,
  type IdentityCheckAction,
  SECOND_FACTOR_KINDS,
  type SecondFactorKind,
} from "./_auth-lists.ts";

/** Wrong codes allowed before an emailed code is spent. */
export const EMAIL_CODE_MAX_TRIES = 5;

/** Zod enum for {@link EmailCodePurpose}. */
export const EmailCodePurposeEnum: z.ZodType<EmailCodePurpose> = z.enum(EMAIL_CODE_PURPOSES);

/** Every {@link PasskeyChallengePurpose}. */
export const PASSKEY_CHALLENGE_PURPOSES = ["sign_in", "register", "identity_check", "second_step"] as const;

/** What a passkey challenge is for. An answer to one opens nothing else. */
export type PasskeyChallengePurpose = typeof PASSKEY_CHALLENGE_PURPOSES[number];

/** Zod enum for {@link PasskeyChallengePurpose}. */
export const PasskeyChallengePurposeEnum: z.ZodType<PasskeyChallengePurpose> = z.enum(PASSKEY_CHALLENGE_PURPOSES);

/** Zod enum for {@link SecondFactorKind}. */
export const SecondFactorKindEnum: z.ZodType<SecondFactorKind> = z.enum(SECOND_FACTOR_KINDS);

/** Every {@link SignInFirstStep}. */
export const SIGN_IN_FIRST_STEPS = ["password", "invite", "setup_code"] as const;

/**
 * What a half-finished sign-in has proved so far. After a `password`, setting up a
 * first factor needs a code from an admin, and `setup_code` says that one was right.
 * An `invite` just made the account, so its person needs no code.
 */
export type SignInFirstStep = typeof SIGN_IN_FIRST_STEPS[number];

/** Zod enum for {@link SignInFirstStep}. */
export const SignInFirstStepEnum: z.ZodType<SignInFirstStep> = z.enum(SIGN_IN_FIRST_STEPS);

/** Zod enum for {@link IdentityCheckAction}. */
export const IdentityCheckActionEnum: z.ZodType<IdentityCheckAction> = z.enum(IDENTITY_CHECK_ACTIONS);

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
    code_hash: CodeHash,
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
    challenge: Base64Url.meta({ pii: "redact" }),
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
