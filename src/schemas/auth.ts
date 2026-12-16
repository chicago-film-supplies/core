/**
 * Auth endpoint input schemas — used by /auth routes.
 */
import { z } from "zod";
import { EmailAddressInput, NamePartsFieldsInput, type NamePartsInput } from "./common.ts";
import { FirestoreId } from "./_uid.ts";

/**
 * Input schema for POST /auth/login.
 */
export interface LoginInputType {
  email: string;
  password: string;
}

export const LoginInput: z.ZodType<LoginInputType> = z.object({
  email: EmailAddressInput,
  password: z.string().min(1, "Password is required").meta({ pii: "redact" }),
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
 * `complete-registration`). Named apart from {@link ResetPasswordInputType}, as
 * `AcceptInviteInput` is: a different token and a different flow.
 */
export interface CompleteRegistrationInputType {
  token: string;
  password: string;
}

export const CompleteRegistrationInput: z.ZodType<CompleteRegistrationInputType> = z.object({
  token: z.string().min(1, "Token is required").meta({ pii: "redact" }),
  password: z.string().min(8, "Password must be at least 8 characters").max(128).meta({ pii: "redact" }),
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
 * Input schema for POST /auth/reset-password.
 */
export interface ResetPasswordInputType {
  token: string;
  password: string;
}

export const ResetPasswordInput: z.ZodType<ResetPasswordInputType> = z.object({
  token: z.string().min(1, "Token is required").meta({ pii: "redact" }),
  password: z.string().min(8, "Password must be at least 8 characters").meta({ pii: "redact" }),
});

/**
 * Input schema for POST /auth/forgot-password and POST /auth/resend-verification.
 */
export interface EmailInputType {
  email: string;
}

export const EmailInput: z.ZodType<EmailInputType> = z.object({
  email: EmailAddressInput,
});
