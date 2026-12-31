/**
 * Auth endpoint input schemas — used by /auth routes.
 */
import { z } from "zod";
import {
  CurrentPassword,
  EmailAddressInput,
  NamePartsFieldsInput,
  type NamePartsInput,
  NewPassword,
} from "./common.ts";
import { FirestoreId } from "./_uid.ts";
import { type IdentityCheckAction, IdentityCheckActionEnum } from "./auth-attempt.ts";
import { type PasskeyAuthenticationResponse, PasskeyAuthenticationResponseSchema } from "./passkey.ts";

/**
 * Input schema for POST /auth/login.
 */
export interface LoginInputType {
  email: string;
  password: string;
}

export const LoginInput: z.ZodType<LoginInputType> = z.object({
  email: EmailAddressInput,
  password: CurrentPassword,
});

/**
 * Input schema for POST /auth/register.
 *
 * Carries the split-name parts (`first_name` required, the rest optional) the
 * register route derives the denormalized `name` from via `deriveName()`. No
 * `name` field — inputs send parts; the server derives `name` at write time.
 *
 * 🔴 **No `password`.** The password is set from the emailed link
 * ({@link CompleteRegistrationInput}), never at registration: otherwise someone
 * could register another person's email with a password of their own and gain
 * that person's access the moment they clicked verify. `z.object`, so a stray
 * client's `password` is stripped, not refused.
 */
export interface RegisterInputType extends NamePartsInput {
  email: string;
}

export const RegisterInput: z.ZodType<RegisterInputType> = z.object({
  email: EmailAddressInput,
  ...NamePartsFieldsInput,
});

/**
 * Input schema for POST /auth/complete-registration — the emailed link's page.
 *
 * Sets the FIRST password and verifies the email in one step, then links the
 * login to the one unlinked contact holding that email (transaction
 * `complete-registration`).
 */
export interface CompleteRegistrationInputType {
  token: string;
  password: string;
}

export const CompleteRegistrationInput: z.ZodType<CompleteRegistrationInputType> = z.object({
  token: z.string().min(1, "Token is required").meta({ pii: "redact" }),
  password: NewPassword,
});

/**
 * Input schema for POST /auth/claim-contact — the pick, when several contacts
 * hold the caller's verified email.
 *
 * The server re-checks that the contact holds the caller's verified email and
 * has no login; naming a uid proves nothing by itself (transaction
 * `claim-contact`).
 */
export interface ClaimContactInputType {
  uid_contact: string;
}

export const ClaimContactInput: z.ZodType<ClaimContactInputType> = z.object({
  uid_contact: FirestoreId,
});

/**
 * Input schema for POST /auth/codes/reset and POST /auth/resend-verification.
 */
export interface EmailInputType {
  email: string;
}

export const EmailInput: z.ZodType<EmailInputType> = z.object({
  email: EmailAddressInput,
});

// ── Emailed codes ───────────────────────────────────────────────────

/**
 * The characters of an emailed code, a recovery code and a setup code: no I, O, 0
 * or 1, which are misread. There are 32, so five random bits pick one evenly.
 */
export const EMAIL_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Characters in an emailed code. */
export const EMAIL_CODE_LENGTH = 8;

/**
 * The ONE form of an emailed code: upper case, with spaces and dashes removed,
 * so `abcd-efgh` and `ABCD EFGH` are one code. It is the form that is hashed.
 */
export function normalizeEmailCode(text: string): string {
  return text.toUpperCase().replace(/[\s\p{Dash_Punctuation}]/gu, "");
}

const CODE_MESSAGE = `The code is ${EMAIL_CODE_LENGTH} letters and numbers. It never has the letters I or O, or the numbers 0 or 1`;

/**
 * An emailed code as a person types it, read as {@link normalizeEmailCode} gives
 * it. The inner string is described because the OpenAPI generator keeps only the
 * input side of a pipe.
 */
export const EmailCode: z.ZodType<string> = z
  .string()
  .min(EMAIL_CODE_LENGTH, CODE_MESSAGE)
  .meta({ pii: "redact", description: "The emailed code. Case, spaces and dashes do not matter." })
  .transform(normalizeEmailCode)
  .pipe(z.string().regex(new RegExp(`^[${EMAIL_CODE_ALPHABET}]{${EMAIL_CODE_LENGTH}}$`), CODE_MESSAGE))
  .meta({ pii: "redact" });

// ── The second step ─────────────────────────────────────────────────

/** Characters in a recovery code or a setup code: 80 bits. */
export const RECOVERY_CODE_LENGTH = 16;

/** A recovery or setup code as it is shown and written down: `ABCD-EFGH-JKLM-NPQR`. */
export function formatRecoveryCode(code: string): string {
  return code.match(/.{1,4}/g)?.join("-") ?? "";
}

const LONG_CODE_MESSAGE = `The code is ${RECOVERY_CODE_LENGTH} letters and numbers. It never has the letters I or O, or the numbers 0 or 1`;

/** A recovery or setup code as a person types it, read as {@link normalizeEmailCode} gives it: the form that is hashed. */
const LongCode: z.ZodType<string> = z
  .string()
  .min(RECOVERY_CODE_LENGTH, LONG_CODE_MESSAGE)
  .meta({ pii: "redact", description: "Sixteen letters and numbers. Case, spaces and dashes do not matter." })
  .transform(normalizeEmailCode)
  .pipe(z.string().regex(new RegExp(`^[${EMAIL_CODE_ALPHABET}]{${RECOVERY_CODE_LENGTH}}$`), LONG_CODE_MESSAGE))
  .meta({ pii: "redact" });

const TOTP_MESSAGE = "The code is the 6 numbers your authenticator app shows now";

/** A code from an authenticator app. Some apps show `123 456`, so spaces and dashes are taken out. */
const TotpCode: z.ZodType<string> = z
  .string()
  .min(6, TOTP_MESSAGE)
  .meta({ pii: "redact", description: "Six numbers from the authenticator app. Spaces and dashes do not matter." })
  .transform(normalizeEmailCode)
  .pipe(z.string().regex(/^[0-9]{6}$/, TOTP_MESSAGE))
  .meta({ pii: "redact" });

/**
 * Input to POST /auth/second-step, and the `factor` of a password reset: one
 * second factor. A passkey answers a challenge made for a second step.
 */
export type SecondStepInputType =
  | { kind: "totp"; code: string }
  | { kind: "recovery_code"; code: string }
  | { kind: "passkey"; response: PasskeyAuthenticationResponse };

/** Input schema for POST /auth/second-step. */
export const SecondStepInput: z.ZodType<SecondStepInputType> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("totp"), code: TotpCode }),
  z.object({ kind: z.literal("recovery_code"), code: LongCode }),
  z.object({ kind: z.literal("passkey"), response: PasskeyAuthenticationResponseSchema }),
]);

/** Input to POST /auth/totp/confirm: the first code from the new app. */
export interface ConfirmTotpInputType {
  code: string;
}

/** Input schema for POST /auth/totp/confirm. */
export const ConfirmTotpInput: z.ZodType<ConfirmTotpInputType> = z.object({
  code: TotpCode,
});

/**
 * Input to starting a factor: POST /auth/totp/setup and
 * POST /auth/passkeys/registration/options.
 */
export interface StartFactorInputType {
  /** From an admin, for someone whose half-finished sign-in needs a first factor. */
  setup_code?: string;
}

/** Input schema for starting a factor. */
export const StartFactorInput: z.ZodType<StartFactorInputType> = z.object({
  setup_code: LongCode.optional(),
});

// ── Resetting and changing a password, and an email ─────────────────

/** Input to POST /auth/codes/reset/finish. The attempt itself is in a cookie. */
export interface FinishPasswordResetInputType {
  code: string;
  password: string;
  /** Also delete every passkey the person has. Missing means false. */
  delete_passkeys?: boolean;
  /** Asked for by `SECOND_FACTOR_REQUIRED`, once the code was right. */
  factor?: SecondStepInputType;
}

/** Input schema for POST /auth/codes/reset/finish. */
export const FinishPasswordResetInput: z.ZodType<FinishPasswordResetInputType> = z.object({
  code: EmailCode,
  password: NewPassword,
  delete_passkeys: z.boolean().optional(),
  factor: SecondStepInput.optional(),
});

/** Input to POST /auth/codes/email/finish. The attempt itself is in a cookie. */
export interface FinishEmailChangeInputType {
  code: string;
}

/** Input schema for POST /auth/codes/email/finish. */
export const FinishEmailChangeInput: z.ZodType<FinishEmailChangeInputType> = z.object({
  code: EmailCode,
});

/** Input to POST /auth/change-password, by a signed-in person. */
export interface ChangePasswordInputType {
  current_password: string;
  new_password: string;
  /** Also end the person's other sessions and connected apps. */
  sign_out_everywhere: boolean;
  /**
   * Also delete every passkey the person has, which signs them out everywhere
   * whatever `sign_out_everywhere` says. Missing means false.
   */
  delete_passkeys?: boolean;
}

/** Input schema for POST /auth/change-password. */
export const ChangePasswordInput: z.ZodType<ChangePasswordInputType> = z.object({
  current_password: CurrentPassword,
  new_password: NewPassword,
  sign_out_everywhere: z.boolean(),
  delete_passkeys: z.boolean().optional(),
});

// ── Proving who you are, while signed in ────────────────────────────

/**
 * Input to POST /auth/identity-check: the action it is for, and exactly one proof.
 * The answer sets a cookie that is good for that one action.
 *
 * Flat, where {@link SecondStepInputType} is a union on `kind`: the manager already
 * sends `password` and `response` with no `kind`, so each proof has its own key.
 */
export interface IdentityCheckInputType {
  action: IdentityCheckAction;
  password?: string;
  /** A passkey's answer to a challenge made for an identity check. */
  response?: PasskeyAuthenticationResponse;
  /** From the person's authenticator app. */
  code?: string;
  /** Instead of the app, when it is lost. It is used up. */
  recovery_code?: string;
}

/** Input schema for POST /auth/identity-check. */
export const IdentityCheckInput: z.ZodType<IdentityCheckInputType> = z.object({
  action: IdentityCheckActionEnum,
  password: CurrentPassword.optional(),
  response: PasskeyAuthenticationResponseSchema.optional(),
  code: TotpCode.optional(),
  recovery_code: LongCode.optional(),
}).superRefine((input, ctx) => {
  const proofs = [input.password, input.response, input.code, input.recovery_code].filter((p) => p !== undefined);
  if (proofs.length !== 1) {
    ctx.addIssue({ code: "custom", path: ["password"], message: "Give one proof: a password, a passkey or a code" });
  }
});
