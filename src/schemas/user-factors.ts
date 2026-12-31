/**
 * User factors document schema — Firestore collection: user-factors
 *
 * What a person proves themselves with besides a password and passkeys: an
 * authenticator app with its recovery codes, and the code an admin gives someone
 * who has nothing yet. Server-only, never mirrored between environments, never
 * readable through the API.
 *
 * The document id is the user's uid. No document, or a null `totp`, means no
 * authenticator app. One still being set up is a `totp_setup` attempt
 * (`src/schemas/auth-attempt.ts`), so an unfinished setup changes nothing here.
 */
import { z } from "zod";
import { chicagoInstant } from "./_datetime.ts";
import { FirestoreId } from "./_uid.ts";
import { FirestoreTimestamp, type FirestoreTimestampType, TimestampFields } from "./common.ts";
import { Base64Url } from "./file-key.ts";

/** The Argon2id PHC string of a code. Longer than any code, so one stored unhashed is refused. */
export const CodeHash: z.ZodType<string> = z.string().min(32).meta({ pii: "redact" });

/** Recovery codes a person holds at a time. */
export const RECOVERY_CODE_COUNT = 10;

/** Wrong app and recovery codes in a row before only an admin can help. */
export const SECOND_FACTOR_MAX_FAILURES = 100;

/**
 * An authenticator app's secret as it is stored: AES-GCM, with the user's uid bound
 * in, so one person's cannot be moved to another. The plain secret is 160 bits, so
 * every length here is exact and a plain one is refused.
 */
export interface EncryptedSecret {
  /** Base64url: the 20 bytes and their 16-byte tag. */
  ciphertext: string;
  /** Base64url: 12 bytes, new for every encryption. */
  iv: string;
  /** Which key of `AUTH_FACTOR_KEYS`, so the keys can be rotated. */
  key_id: string;
}

/** Zod schema for {@link EncryptedSecret}. */
export const EncryptedSecretSchema: z.ZodType<EncryptedSecret> = z.strictObject({
  ciphertext: Base64Url.length(48).meta({ pii: "redact" }),
  iv: Base64Url.length(16).meta({ pii: "redact" }),
  key_id: z.string().regex(/^[A-Za-z0-9_-]+$/, "Must be a key id"),
});

/** One recovery code. The person knows it by its place in the list, from 1. */
export interface StoredRecoveryCode {
  /**
   * Argon2id PHC string of the normalized code, never the code. The codes of one
   * set share a salt, so checking a try against all of them costs one hash.
   */
  code_hash: string;
  /** Null until it is used, which is once. */
  used_at: FirestoreTimestampType | null;
}

/** A working authenticator app. */
export interface TotpFactor {
  secret: EncryptedSecret;
  /** When a first right code turned it on. */
  added_at: FirestoreTimestampType;
  /**
   * The 30-second step of the last code accepted, the one that turned it on
   * included. Only a later step is accepted, so no code works twice.
   */
  last_step: number;
  recovery_codes: StoredRecoveryCode[];
  /**
   * The open window of tries, app and recovery codes together, or null when there
   * is none. Counted as `rate-limits` counts, and cleared by a right code.
   */
  code_tries: { attempt_count: number; first_attempt_at: number } | null;
  /** Wrong codes since the last right one, up to {@link SECOND_FACTOR_MAX_FAILURES}. No window clears it. */
  failure_count: number;
}

/** Full Firestore document for one person's factors. */
export interface UserFactors {
  /** The user's uid, and the document id. */
  uid: string;
  totp: TotpFactor | null;
  /**
   * The one-time code an admin gave this person to set up their first factor, or
   * null. It has the form of a recovery code, so it needs no count of tries.
   */
  setup_code: {
    /** Argon2id PHC string of the normalized code, never the code. */
    code_hash: string;
    expires_at: FirestoreTimestampType;
  } | null;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/** Zod schema for UserFactors. */
export const UserFactorsSchema: z.ZodType<UserFactors> = z.strictObject({
  uid: FirestoreId,
  totp: z.strictObject({
    secret: EncryptedSecretSchema,
    added_at: FirestoreTimestamp,
    last_step: z.int().min(0),
    recovery_codes: z.array(z.strictObject({
      code_hash: CodeHash,
      used_at: FirestoreTimestamp.nullable(),
    })).length(RECOVERY_CODE_COUNT),
    code_tries: z.strictObject({
      attempt_count: z.int().min(1),
      first_attempt_at: z.int().min(0),
    }).nullable(),
    failure_count: z.int().min(0).max(SECOND_FACTOR_MAX_FAILURES),
  }).nullable(),
  setup_code: z.strictObject({
    code_hash: CodeHash,
    expires_at: FirestoreTimestamp,
  }).nullable(),
  ...TimestampFields,
}).meta({ title: "User Factors", collection: "user-factors" });

// ── What a person sees ──────────────────────────────────────────────

/** Whether the signed-in person has an authenticator app. */
export interface TotpStatusResponse {
  totp: {
    added_at: string;
    /** Recovery codes not used yet. */
    recovery_codes_left: number;
  } | null;
}

/** Zod schema for {@link TotpStatusResponse}. */
export const TotpStatusResponseSchema: z.ZodType<TotpStatusResponse> = z.strictObject({
  totp: z.strictObject({
    added_at: chicagoInstant(),
    recovery_codes_left: z.int().min(0).max(RECOVERY_CODE_COUNT),
  }).nullable(),
}).meta({ title: "TotpStatusResponse" });

/**
 * The answer of POST /auth/totp/setup, and 🔴 the ONLY place the plain secret is
 * ever sent. `otpauth_uri` holds it too.
 */
export interface TotpSetupResponse {
  /** 160 bits in base32, for typing in where a QR code cannot be scanned. */
  secret: string;
  /** What the QR code says. */
  otpauth_uri: string;
}

/** Zod schema for {@link TotpSetupResponse}. */
export const TotpSetupResponseSchema: z.ZodType<TotpSetupResponse> = z.strictObject({
  secret: z.string().regex(/^[A-Z2-7]{32}$/, "Must be 160 bits in base32").meta({ pii: "redact" }),
  otpauth_uri: z.string().regex(/^otpauth:\/\/totp\//, "Must be an otpauth address").meta({ pii: "redact" }),
}).meta({ title: "TotpSetupResponse" });

/**
 * The person's recovery codes, sent once: when the app is turned on, and when they
 * ask for new ones. As they are written down (`formatRecoveryCode`), in order.
 */
export interface RecoveryCodesResponse {
  recovery_codes: string[];
}

/** Zod schema for {@link RecoveryCodesResponse}. */
export const RecoveryCodesResponseSchema: z.ZodType<RecoveryCodesResponse> = z.strictObject({
  recovery_codes: z.array(z.string().min(1).meta({ pii: "redact" })).length(RECOVERY_CODE_COUNT),
}).meta({ title: "RecoveryCodesResponse" });

/**
 * The answer of POST /admin/users/{uid}/clear-factors. Staff get a setup code, for
 * their first new factor: sent once, and null for a customer, who needs none.
 */
export interface ClearFactorsResponse {
  success: boolean;
  /** As it is written down (`formatRecoveryCode`). */
  setup_code: string | null;
}

/** Zod schema for {@link ClearFactorsResponse}. */
export const ClearFactorsResponseSchema: z.ZodType<ClearFactorsResponse> = z.strictObject({
  success: z.boolean(),
  setup_code: z.string().min(1).nullable().meta({ pii: "redact" }),
}).meta({ title: "ClearFactorsResponse" });
