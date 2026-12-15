/**
 * Operational alerts, as the API serves them to the manager's bell and
 * `/alerts` page (`api-cloudrun/.claude/plans/alerts-in-manager.md`, Phase 3).
 *
 * A **derived document**, like {@link ./reporting.ts}'s reports: nothing is
 * stored at this shape. Alertmanager holds what is firing and its silences;
 * `GET /alerts` reads it, drops what the caller may not see, and answers in
 * this shape. A dismissal IS an Alertmanager silence, so there is no CFS
 * collection to keep in step with it.
 *
 * ## Who sees an alert — the audience label
 *
 * A vmalert rule may carry the label `audience` ({@link ALERT_AUDIENCE_LABEL}).
 * Each audience maps to ONE permission ({@link ALERT_AUDIENCE_PERMISSION}).
 *
 * 🔴 **A rule with no audience, or one this package does not know, is
 * `system` — admin-only.** {@link alertAudienceOf} is total for exactly this
 * reason: forgetting the label hides an alert from staff and never leaks one.
 * A partial function would force every caller to pick a default, and the
 * wrong default is the leak.
 *
 * @module
 */
import { z } from "zod";
import { FirestoreId } from "./_uid.ts";
import { chicagoInstant } from "./_datetime.ts";
import { ActorRef, type ActorRefType } from "./common.ts";
import type { Permission } from "./permissions.ts";

// ── Audience ────────────────────────────────────────────────────────

/** The vmalert label that names a rule's audience. */
export const ALERT_AUDIENCE_LABEL = "audience";

/**
 * Who an alert is for.
 *
 * - `stock` — warehouse can act on it from the manager (a physically oversold
 *   product). Shown to anyone holding `alerts.read`.
 * - `system` — needs a script, a deploy or the obs stack to fix. Admin-only.
 */
export const ALERT_AUDIENCES = ["stock", "system"] as const;

/** One member of {@link ALERT_AUDIENCES}. */
export type AlertAudienceType = typeof ALERT_AUDIENCES[number];

/** Zod enum over {@link ALERT_AUDIENCES}. */
export const AlertAudienceEnum: z.ZodType<AlertAudienceType> = z.enum(ALERT_AUDIENCES);

/**
 * The permission that shows an audience's alerts.
 *
 * A `Record` over the enum, so a new audience without a permission is a
 * compile error rather than an alert nobody can see — or everybody can.
 */
export const ALERT_AUDIENCE_PERMISSION: Readonly<Record<AlertAudienceType, Permission>> = {
  stock: "alerts.read",
  system: "alerts.readSystem",
};

/**
 * The audience of a rule's `audience` label value. **Total**: a missing,
 * empty or unknown value is `system`, so an unlabelled rule is admin-only.
 */
export function alertAudienceOf(label: string | null | undefined): AlertAudienceType {
  return (ALERT_AUDIENCES as readonly string[]).includes(label ?? "")
    ? label as AlertAudienceType
    : "system";
}

// ── Severity ────────────────────────────────────────────────────────

/**
 * The severities the bell shows. `info` is a TREND: it reaches Alertmanager
 * (routed to no receiver) and is never shown, so it is not a member.
 */
export const ALERT_SEVERITIES = ["critical", "warning"] as const;

/** One member of {@link ALERT_SEVERITIES}. */
export type AlertSeverityType = typeof ALERT_SEVERITIES[number];

/** Zod enum over {@link ALERT_SEVERITIES}. */
export const AlertSeverityEnum: z.ZodType<AlertSeverityType> = z.enum(ALERT_SEVERITIES);

/**
 * The shown severity of a rule's `severity` label, or `null` for one the bell
 * never shows (`info`, and the `none` a heartbeat rule carries).
 *
 * ⚠️ **An unknown severity shows as `warning`, never as hidden.** A typo in a
 * rule file should put an alert in front of someone, not swallow it.
 */
export function alertSeverityOf(label: string | null | undefined): AlertSeverityType | null {
  if (label === "critical") return "critical";
  if (label === "info" || label === "none") return null;
  return "warning";
}

// ── State ───────────────────────────────────────────────────────────

/**
 * `dismissed` only when an Alertmanager silence covers the alert. An alert
 * INHIBITED by another reads as suppressed in Alertmanager too, and shows here
 * as `firing`: nobody chose to hide it.
 */
export const ALERT_STATES = ["firing", "dismissed"] as const;

/** One member of {@link ALERT_STATES}. */
export type AlertStateType = typeof ALERT_STATES[number];

/** Zod enum over {@link ALERT_STATES}. */
export const AlertStateEnum: z.ZodType<AlertStateType> = z.enum(ALERT_STATES);

// ── Subject ─────────────────────────────────────────────────────────

/** The collections an alert's subject can name. */
export const ALERT_SUBJECT_COLLECTIONS = ["products", "orders"] as const;

/** One member of {@link ALERT_SUBJECT_COLLECTIONS}. */
export type AlertSubjectCollectionType = typeof ALERT_SUBJECT_COLLECTIONS[number];

/**
 * The CFS document an alert is about, resolved by the API from the alert's
 * labels, so a row names and links its product or order instead of showing a
 * uid.
 */
export interface AlertSubject {
  collection: AlertSubjectCollectionType;
  uid: string;
  /** The document's display name or number, read when the alert was served. */
  label: string;
}

/** Zod schema for {@link AlertSubject}. */
export const AlertSubjectSchema: z.ZodType<AlertSubject> = z.strictObject({
  collection: z.enum(ALERT_SUBJECT_COLLECTIONS),
  uid: FirestoreId,
  // An order's label can carry a customer's name.
  label: z.string().meta({ pii: "mask" }),
});

// ── The alert ───────────────────────────────────────────────────────

/** One alert as `GET /alerts` serves it. */
export interface Alert {
  /** Alertmanager's fingerprint — stable for one label set. */
  fingerprint: string;
  alertname: string;
  severity: AlertSeverityType;
  audience: AlertAudienceType;
  state: AlertStateType;
  /** Every label the alert carries, as Alertmanager reports them. */
  labels: Record<string, string>;
  /** The rule's `summary` annotation, or `""`. */
  summary: string;
  /** The rule's `description` annotation, or `""`. */
  description: string;
  started_at: string;
  /** When the covering silence ends; `null` while firing. */
  dismissed_until: string | null;
  /**
   * Who dismissed it. `null` while firing, and for a silence made by hand in
   * Alertmanager, whose `createdBy` the API did not write.
   */
  dismissed_by: ActorRefType | null;
  /**
   * The covering silence's id — Alertmanager's UUID, not a CFS document, so
   * `uuid_` and not `uid_`. `null` while firing.
   */
  uuid_silence: string | null;
  subject: AlertSubject | null;
}

/** Zod schema for {@link Alert}. */
export const AlertSchema: z.ZodType<Alert> = z.strictObject({
  fingerprint: z.string().min(1),
  alertname: z.string().min(1),
  severity: AlertSeverityEnum,
  audience: AlertAudienceEnum,
  state: AlertStateEnum,
  // Rule labels and annotations are written by us, but a rule can interpolate
  // anything a query groups by — so classify them, since the PII sweep does not
  // reach responses.
  labels: z.record(z.string(), z.string()).meta({ pii: "mask" }),
  summary: z.string().meta({ pii: "mask" }),
  description: z.string().meta({ pii: "mask" }),
  started_at: chicagoInstant(),
  dismissed_until: chicagoInstant().nullable(),
  dismissed_by: ActorRef.nullable(),
  uuid_silence: z.uuid().nullable(),
  subject: AlertSubjectSchema.nullable(),
}).meta({ title: "Alert" });

/** The body of `GET /alerts`. */
export interface AlertsResponse {
  /** Firing and dismissed alerts the caller may see. */
  alerts: Alert[];
  /** When the API read Alertmanager. */
  fetched_at: string;
}

/** Zod schema for {@link AlertsResponse}. */
export const AlertsResponseSchema: z.ZodType<AlertsResponse> = z.strictObject({
  alerts: z.array(AlertSchema),
  fetched_at: chicagoInstant(),
}).meta({ title: "AlertsResponse" });

// ── Dismissing ──────────────────────────────────────────────────────

/** The body of `POST /alerts/{fingerprint}/dismiss`. */
export interface DismissAlertInputType {
  /** When the dismissal ends. The API caps a critical at 24 hours. */
  dismissed_until: string;
  comment?: string;
}

/** Zod schema for {@link DismissAlertInputType}. */
export const DismissAlertInput: z.ZodType<DismissAlertInputType, DismissAlertInputType> = z.object({
  dismissed_until: chicagoInstant(),
  comment: z.string().max(500).optional().meta({ pii: "redact" }),
});
