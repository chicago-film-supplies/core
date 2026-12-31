/**
 * User-session archetype — invite lifecycle, session preload / replacement,
 * sign-in (bot check, refusals, emailed codes, breached passwords, passkeys), and
 * Turnstile (Cloudflare CAPTCHA) verification. Closest archetype to
 * user identity events; reserved for adding PII tags in a follow-up if
 * obs surfaces issues.
 *
 * **PII posture**: `user_id` is `pii: "none"` (inherited). The msgs in
 * this set don't currently emit email/phone/name in their data payloads
 * (verified in source). Reserving the archetype boundary so future
 * additions can be tagged here without spreading PII concerns across the
 * generic catch-all.
 *
 * 🔴 **Never a token, code, cookie, password, challenge or email here**, hashed or
 * not. `@simplewebauthn/server` puts the challenge in an error message, so log a
 * reason and never that message. A refusal that names nobody (`reason: "no_account"`) says only that it happened.
 */

import { z } from "zod";
import type { EmailCodePurpose, IdentityCheckAction, SecondFactorKind } from "../auth-attempt.ts";
import { baseLogFields, type LogLevelType } from "./base.ts";

/** Msg literals this archetype absorbs. */
export const USER_SESSION_EVENT_MSGS = [
  // A signed-out `/auth` POST judged by its App Check header. One per request,
  // whatever the verdict, so "none missing" can be read as a count of 0.
  "auth_bot_check",
  // A reset or email-change code was made and its email handed over (`purpose`).
  "auth_code_started",
  // What proves who a person is changed (`change`): `uid_user` is whose, `user_id`
  // is who did it.
  "auth_factor_changed",
  // A sign-in, code, passkey, identity check or new password was refused
  // (`reason`). The route is in `path`.
  "auth_refused",
  "invite_accepted",
  "invite_created",
  "invite_preview",
  // A passkey said it has been used fewer times than we last stored, so a copy of
  // it may exist.
  "passkey_counter_fell",
  // The breached-password lookup gave no answer, so the password was ALLOWED.
  "password_breach_check_failed",
  "session_replaced_on_invite_accept",
  "session_user_preload",
  "turnstile_verification_failed",
] as const;

/**
 * Why `auth_refused` refused. Lower case of the error code the person got.
 *
 * - `passkey_unknown`: we hold no such passkey, or its person may not sign in.
 * - `passkey_invalid`: its answer did not verify (origin, id, signature, person).
 * - `challenge_expired`: the challenge is spent, too old, or for something else.
 * - `shared_login`: a login several people use asked for a passkey.
 * - `second_factor_required`: the first step was right, and there must be a second.
 * - `factor_setup_required`: staff with no second factor. With `mode: "report"` it
 *   was let through, and is only counted.
 * - `factor_locked`: too many wrong codes in a row. An admin has to clear it.
 */
export type AuthRefusedReason =
  | "no_account"
  | "wrong_password"
  | "code_wrong"
  | "code_expired"
  | "password_breached"
  | "passkey_unknown"
  | "passkey_invalid"
  | "challenge_expired"
  | "identity_check_required"
  | "shared_login"
  | "second_factor_required"
  | "factor_setup_required"
  | "factor_locked";

/**
 * What `auth_factor_changed` changed. `passkeys_deleted` is all of them at once,
 * by the person's own password change or reset. `setup_code_issued`: an admin gave
 * them a code to set up their first factor.
 */
export type AuthFactorChange =
  | "passkey_added"
  | "passkey_deleted"
  | "passkeys_deleted"
  | "factors_cleared"
  | "totp_added"
  | "totp_deleted"
  | "recovery_codes_replaced"
  | "recovery_code_used"
  | "setup_code_issued";

/** Discriminated msg union for User-Session-archetype log records. */
export type UserSessionEventMsg = (typeof USER_SESSION_EVENT_MSGS)[number];

/** Structured log entry for any user-session / invite / turnstile event. */
export interface UserSessionEventLogRecord {
  level: LogLevelType;
  msg: UserSessionEventMsg;
  ts: string;
  invite_uid?: string;
  /** `auth_bot_check`: `failed` is a header that did not verify. */
  verdict?: "passed" | "failed" | "missing";
  /**
   * `auth_bot_check`: `AUTH_BOT_CHECK`. `auth_refused`, `factor_setup_required`:
   * `STAFF_FACTOR`. Only `enforce` refuses the request.
   */
  mode?: "report" | "enforce";
  /** `auth_bot_check`, `passed`: the Firebase app the token was minted for. */
  app_id?: string;
  /** `auth_refused`: why. `turnstile_verification_failed`: `no_verdict`, when Cloudflare gave none. */
  reason?: AuthRefusedReason | "no_verdict";
  /** `auth_code_started`, and `auth_refused` for a code: what the code is for. */
  purpose?: EmailCodePurpose;
  /** `auth_refused`, `identity_check_required`: what it was wanted for. */
  action?: IdentityCheckAction;
  /** `auth_refused`: the second factor that was tried. */
  factor?: SecondFactorKind;
  /** `auth_factor_changed`: what changed. */
  change?: AuthFactorChange;
  /** `auth_refused`, `code_wrong`: tries the code has left. */
  tries_left?: number;
  /** `auth_refused`, `wrong_password`: the browser was one this person had signed in from. */
  known_device?: boolean;
  /**
   * The person it was about, when the account exists. `user_id` is the ACTOR, and
   * a signed-out request has none, so a DSAR erasure must match both.
   */
  uid_user?: string;
  session_uid?: string;
  request_id?: string;
  method?: string;
  path?: string;
  route?: string;
  user_id?: string;
  trace_id?: string;
  span_id?: string;
  [key: string]: unknown;
}

/** Zod schema for {@link UserSessionEventLogRecord}. */
export const UserSessionEventLogRecordSchema: z.ZodType<UserSessionEventLogRecord> = z.object({
  ...baseLogFields,
  msg: z.enum(USER_SESSION_EVENT_MSGS),
  invite_uid: z.string().optional(),
  verdict: z.enum(["passed", "failed", "missing"]).optional(),
  mode: z.enum(["report", "enforce"]).optional(),
  app_id: z.string().optional(),
  reason: z.enum([
    "no_account",
    "wrong_password",
    "code_wrong",
    "code_expired",
    "password_breached",
    "passkey_unknown",
    "passkey_invalid",
    "challenge_expired",
    "identity_check_required",
    "shared_login",
    "second_factor_required",
    "factor_setup_required",
    "factor_locked",
    "no_verdict",
  ]).optional(),
  change: z.enum([
    "passkey_added",
    "passkey_deleted",
    "passkeys_deleted",
    "factors_cleared",
    "totp_added",
    "totp_deleted",
    "recovery_codes_replaced",
    "recovery_code_used",
    "setup_code_issued",
  ]).optional(),
  // `purpose`, `action` and `factor` are spelled out: a log schema may not reach `schemas/common.ts` (`tests/log-imports.test.ts`).
  purpose: z.enum(["password_reset", "email_change"]).optional(),
  action: z.enum([
    "add_passkey",
    "delete_passkey",
    "change_email",
    "clear_factors",
    "add_totp",
    "delete_totp",
    "new_recovery_codes",
  ]).optional(),
  factor: z.enum(["totp", "recovery_code", "passkey"]).optional(),
  tries_left: z.int().min(0).optional(),
  known_device: z.boolean().optional(),
  uid_user: z.string().optional().meta({ pii: "none" }),
  session_uid: z.string().optional(),
}).passthrough().meta({ title: "UserSessionEventLogRecord" });
