/**
 * User-session archetype — invite lifecycle, session preload / replacement,
 * sign-in (bot check, refusals, emailed codes, breached passwords), and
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
 * 🔴 **Never a token, code, cookie, password or email here**, hashed or not. A
 * refusal that names nobody (`reason: "no_account"`) says only that it happened.
 */

import { z } from "zod";
import type { EmailCodePurpose } from "../auth-attempt.ts";
import { baseLogFields, type LogLevelType } from "./base.ts";

/** Msg literals this archetype absorbs. */
export const USER_SESSION_EVENT_MSGS = [
  // A signed-out `/auth` POST judged by its App Check header. One per request,
  // whatever the verdict, so "none missing" can be read as a count of 0.
  "auth_bot_check",
  // A reset or email-change code was made and its email handed over (`purpose`).
  "auth_code_started",
  // A sign-in, code or new password was refused (`reason`). The route is in `path`.
  "auth_refused",
  "invite_accepted",
  "invite_created",
  "invite_preview",
  // The breached-password lookup gave no answer, so the password was ALLOWED.
  "password_breach_check_failed",
  "session_replaced_on_invite_accept",
  "session_user_preload",
  "turnstile_verification_failed",
] as const;

/** Why `auth_refused` refused. Lower case of the error code the person got. */
export type AuthRefusedReason =
  | "no_account"
  | "wrong_password"
  | "code_wrong"
  | "code_expired"
  | "password_breached";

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
  /** `auth_bot_check`: `AUTH_BOT_CHECK`. Only `enforce` refuses the request. */
  mode?: "report" | "enforce";
  /** `auth_bot_check`, `passed`: the Firebase app the token was minted for. */
  app_id?: string;
  /** `auth_refused`: why. `turnstile_verification_failed`: `no_verdict`, when Cloudflare gave none. */
  reason?: AuthRefusedReason | "no_verdict";
  /** `auth_code_started`, and `auth_refused` for a code: what the code is for. */
  purpose?: EmailCodePurpose;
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
  reason: z.enum(["no_account", "wrong_password", "code_wrong", "code_expired", "password_breached", "no_verdict"])
    .optional(),
  // Spelled out: a log schema may not reach `schemas/common.ts` (`tests/log-imports.test.ts`).
  purpose: z.enum(["password_reset", "email_change"]).optional(),
  tries_left: z.int().min(0).optional(),
  known_device: z.boolean().optional(),
  uid_user: z.string().optional().meta({ pii: "none" }),
  session_uid: z.string().optional(),
}).passthrough().meta({ title: "UserSessionEventLogRecord" });
