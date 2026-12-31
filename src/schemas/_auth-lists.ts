/**
 * The closed lists the sign-in documents and the sign-in log records share.
 *
 * INTERNAL, and imports nothing: a log schema may not reach `schemas/common.ts`
 * (`tests/log-imports.test.ts`), so a list both use cannot live in
 * `src/schemas/auth-attempt.ts`, which re-exports each of these.
 *
 * @module
 */

/** Every {@link EmailCodePurpose}. */
export const EMAIL_CODE_PURPOSES = ["password_reset", "email_change"] as const;

/** What an emailed code is for. A code opens only the thing it was sent for. */
export type EmailCodePurpose = typeof EMAIL_CODE_PURPOSES[number];

/** Every {@link SecondFactorKind}. */
export const SECOND_FACTOR_KINDS = ["totp", "recovery_code", "passkey"] as const;

/**
 * What can finish a sign-in or a password reset that a password, or an emailed
 * code, only began. The `methods` of a `SECOND_FACTOR_REQUIRED` answer.
 */
export type SecondFactorKind = typeof SECOND_FACTOR_KINDS[number];

/** Every {@link IdentityCheckAction}. */
export const IDENTITY_CHECK_ACTIONS = [
  "add_passkey",
  "delete_passkey",
  "change_email",
  "clear_factors",
  "add_totp",
  "delete_totp",
  "new_recovery_codes",
] as const;

/**
 * What a signed-in person must prove who they are to do. A session alone is not
 * enough, because it may be stolen.
 *
 * - `change_email`: their OWN email. From a new address the password can be reset.
 * - `clear_factors`: another person's passkeys and authenticator app, by an admin.
 * - `add_totp`, `delete_totp`: turning their own authenticator app on and off.
 * - `new_recovery_codes`: replacing all of theirs, which ends the old ones.
 */
export type IdentityCheckAction = typeof IDENTITY_CHECK_ACTIONS[number];
