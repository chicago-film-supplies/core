/**
 * Session document schema — Firestore collection: sessions
 *
 * The document id is `sha256(token)`, 64 hex characters. The token itself is
 * only ever in the person's cookie, so reading this collection signs nobody in.
 *
 * A session ends 30 days after `created_at`, in use or not. `expiresAt` also
 * drives the Firestore TTL policy.
 */
import { z } from "zod";
import { FirestoreTimestamp, type FirestoreTimestampType } from "./common.ts";
import { FirestoreId, RoleId } from "./_uid.ts";

/** Every {@link SessionMethod}. */
export const SESSION_METHODS = ["password", "passkey", "totp", "recovery_code"] as const;

/**
 * What finished the sign-in. `password` means a password ALONE: with a second step
 * it is that step's (`totp`, `recovery_code`, or `passkey`). Closed: a way to sign
 * in is added here with the code that writes it.
 */
export type SessionMethod = typeof SESSION_METHODS[number];

/** Zod enum for {@link SessionMethod}. */
export const SessionMethodEnum: z.ZodType<SessionMethod> = z.enum(SESSION_METHODS);

/**
 * The most organizations one preview may name. They are carried in the Firebase
 * token, whose claims may total 1,000 bytes: 20 take 460, and the longest role
 * name, the person and the contact another 250.
 */
export const MAX_PREVIEW_ORGANIZATIONS = 20;

/**
 * Full session document schema (Firestore document shape).
 * Note: expiresAt kept in camelCase for Firestore TTL policy.
 */
export interface Session {
  /** Firestore document id: `sha256(token)` as hex, never the token. */
  uid: string;
  user_id: string;
  anonymous: boolean;
  expiresAt: FirestoreTimestampType;
  created_at: number;
  user_agent: string;
  /**
   * How the person signed in. Missing on an anonymous session, which nobody
   * signed in to, and on one made before this field, which was by password.
   */
  method?: SessionMethod;
  /**
   * Name of the role the caller is currently previewing the app as.
   * When set, /auth/me resolves permissions, custom-token claims, and
   * scoped Typesense keys against this role instead of the user's
   * real role assignments. Subset enforcement (target ⊆ caller real)
   * happens in POST /auth/preview-role and is re-validated by /auth/me.
   */
  preview_role?: string;
  /**
   * The organizations the previewed role is held at, for its `@organization`
   * permissions. Missing is none. Means nothing without `preview_role`.
   */
  uid_preview_organizations?: string[];
  /**
   * The contact the caller is previewing as: they read what it placed and what
   * names it, whatever the role. Missing is nobody, never the caller's own.
   * Means nothing without `preview_role`.
   */
  uid_preview_contact?: string;
}

/** Zod schema for Session. */
export const SessionSchema: z.ZodType<Session> = z.strictObject({
  uid: z.string().length(64),
  // Internal Firestore uid, not customer data — same call as `log/base.ts`.
  user_id: z.string().meta({ pii: "none" }),
  anonymous: z.boolean(),
  expiresAt: FirestoreTimestamp,
  created_at: z.number(),
  user_agent: z.string(),
  method: SessionMethodEnum.optional(),
  // Same shape as `roles.name`, and it must STAY the same: this is matched
  // against a role id to resolve preview permissions. It carried its own
  // regex until core#59.
  preview_role: RoleId.optional(),
  uid_preview_organizations: z.array(FirestoreId).min(1).max(MAX_PREVIEW_ORGANIZATIONS).optional().meta({ pii: "none" }),
  uid_preview_contact: FirestoreId.optional().meta({ pii: "none" }),
}).meta({ title: "Session", collection: "sessions" });
