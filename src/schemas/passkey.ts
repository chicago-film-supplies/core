/**
 * Passkeys — Firestore collection: passkeys, and what the `/auth/passkeys` routes
 * take and answer.
 *
 * A passkey is a key pair whose private half never leaves the person's device or
 * password manager. We store the public half, so reading this collection signs
 * nobody in. Server-only, and never mirrored between environments.
 *
 * The document id is `sha256(credential_id)`, 64 hex characters: a credential id
 * may be longer than a document id. Signing in looks the passkey up by it.
 *
 * The response shapes are what `@simplewebauthn/browser` 14.x posts and
 * `@simplewebauthn/server` 14.x reads, with the keys neither needs left out.
 */
import { z } from "zod";
import { chicagoInstant } from "./_datetime.ts";
import { FirestoreId } from "./_uid.ts";
import { FirestoreTimestamp, type FirestoreTimestampType, TimestampFields } from "./common.ts";
import { Sha256Hex } from "./file-key.ts";

/** Passkeys one person may have. */
export const MAX_PASSKEYS = 10;

/** Characters in a passkey's name. */
const NAME_MAX = 50;

/** Base64url without padding, as every binary WebAuthn value is sent. */
const Base64Url = z.string().regex(/^[A-Za-z0-9_-]+$/, "Must be base64url");

/** WebAuthn allows a credential id of 1,023 bytes. */
const CredentialId = Base64Url.max(1364).meta({ pii: "redact" });

// ── The stored passkey ──────────────────────────────────────────────

/** Full Firestore document for one passkey. */
export interface Passkey {
  /** Firestore document id: `sha256(credential_id)` as hex. */
  uid: string;
  user_id: string;
  /** Base64url, as the browser sends it. */
  credential_id: string;
  /** The COSE public key, base64url. */
  public_key: string;
  /** The authenticator's own count of uses. A synced passkey always says 0. */
  counter: number;
  /** How the browser may reach it. As the browser named them: new ones keep appearing. */
  transports: string[];
  /** Synced to the person's other devices, as of its last use. */
  backed_up: boolean;
  /** The relying-party id it was made for. It works nowhere else. */
  rp_id: string;
  /** What the person calls it. */
  name: string;
  /** Null until it has signed the person in or proved who they are. */
  last_used_at: FirestoreTimestampType | null;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/** Zod schema for Passkey. */
export const PasskeySchema: z.ZodType<Passkey> = z.strictObject({
  uid: Sha256Hex,
  // Internal Firestore uid, not customer data — same call as `log/base.ts`.
  user_id: FirestoreId.meta({ pii: "none" }),
  credential_id: CredentialId,
  public_key: Base64Url,
  counter: z.int().min(0),
  transports: z.array(z.string().min(1)),
  backed_up: z.boolean(),
  rp_id: z.string().min(1),
  name: z.string().min(1).max(NAME_MAX),
  last_used_at: FirestoreTimestamp.nullable(),
  ...TimestampFields,
}).meta({ title: "Passkey", collection: "passkeys" });

// ── What a person sees ──────────────────────────────────────────────

/** One of a person's own passkeys, as the API lists it. The key itself is not sent. */
export interface PasskeyRow {
  uid: string;
  name: string;
  backed_up: boolean;
  created_at: string;
  last_used_at: string | null;
}

/** Zod schema for {@link PasskeyRow}, which registering a passkey answers with. */
export const PasskeyRowSchema: z.ZodType<PasskeyRow> = z.strictObject({
  uid: Sha256Hex,
  name: z.string(),
  backed_up: z.boolean(),
  created_at: chicagoInstant(),
  last_used_at: chicagoInstant().nullable(),
}).meta({ title: "PasskeyRow" });

/** The answer of GET /auth/passkeys. */
export interface PasskeysResponse {
  passkeys: PasskeyRow[];
}

/** Zod schema for {@link PasskeysResponse}. */
export const PasskeysResponseSchema: z.ZodType<PasskeysResponse> = z.strictObject({
  passkeys: z.array(PasskeyRowSchema),
}).meta({ title: "PasskeysResponse" });

// ── What the browser posts ──────────────────────────────────────────

/** `RegistrationResponseJSON`, as `startRegistration()` returns it. */
export interface PasskeyRegistrationResponse {
  id: string;
  rawId: string;
  type: "public-key";
  response: {
    clientDataJSON: string;
    attestationObject: string;
    transports?: string[];
  };
  clientExtensionResults: { credProps?: { rk?: boolean } };
}

/** `AuthenticationResponseJSON`, as `startAuthentication()` returns it. */
export interface PasskeyAuthenticationResponse {
  id: string;
  rawId: string;
  type: "public-key";
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    /** `users.webauthn_user_id` of whoever the passkey was made for. */
    userHandle?: string;
  };
  clientExtensionResults: { credProps?: { rk?: boolean } };
}

const Signed = Base64Url.meta({ pii: "redact" });

const credentialFields = {
  id: CredentialId,
  rawId: CredentialId,
  type: z.literal("public-key"),
  clientExtensionResults: z.object({
    credProps: z.object({ rk: z.boolean().optional() }).optional(),
  }),
};

/** Zod schema for {@link PasskeyRegistrationResponse}. */
export const PasskeyRegistrationResponseSchema: z.ZodType<PasskeyRegistrationResponse> = z.object({
  ...credentialFields,
  response: z.object({
    clientDataJSON: Signed,
    attestationObject: Signed,
    transports: z.array(z.string().min(1)).optional(),
  }),
});

/** Zod schema for {@link PasskeyAuthenticationResponse}. */
export const PasskeyAuthenticationResponseSchema: z.ZodType<PasskeyAuthenticationResponse> = z.object({
  ...credentialFields,
  response: z.object({
    clientDataJSON: Signed,
    authenticatorData: Signed,
    signature: Signed,
    userHandle: Signed.optional(),
  }),
});

const PasskeyName = z.string().trim()
  .min(1, "Give the passkey a name")
  .max(NAME_MAX, `A passkey's name must be ${NAME_MAX} characters or fewer`);

/** Input to POST /auth/passkeys/registration/verify. The challenge is found by a cookie. */
export interface FinishPasskeyRegistrationInputType {
  name: string;
  response: PasskeyRegistrationResponse;
}

/** Input schema for POST /auth/passkeys/registration/verify. */
export const FinishPasskeyRegistrationInput: z.ZodType<FinishPasskeyRegistrationInputType> = z.object({
  name: PasskeyName,
  response: PasskeyRegistrationResponseSchema,
});

/** Input to POST /auth/passkeys/sign-in/verify. The challenge is found by a cookie. */
export interface FinishPasskeySignInInputType {
  response: PasskeyAuthenticationResponse;
}

/** Input schema for POST /auth/passkeys/sign-in/verify. */
export const FinishPasskeySignInInput: z.ZodType<FinishPasskeySignInInputType> = z.object({
  response: PasskeyAuthenticationResponseSchema,
});

/** Input to PATCH /auth/passkeys/{uid}. */
export interface UpdatePasskeyInputType {
  name: string;
}

/** Input schema for PATCH /auth/passkeys/{uid}. */
export const UpdatePasskeyInput: z.ZodType<UpdatePasskeyInputType> = z.object({
  name: PasskeyName,
});
