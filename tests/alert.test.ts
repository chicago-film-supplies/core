import { assert, assertEquals } from "@std/assert";
import {
  ALERT_AUDIENCE_PERMISSION,
  ALERT_AUDIENCES,
  alertAudienceOf,
  AlertSchema,
  alertSeverityOf,
  AlertsResponseSchema,
  DismissAlertInput,
} from "../src/schemas/alert.ts";
import { PERMISSIONS } from "../src/schemas/permissions.ts";

// ── Audience: total, and failing toward admin-only ──────────────────

Deno.test("alertAudienceOf: a known label is itself", () => {
  for (const a of ALERT_AUDIENCES) assertEquals(alertAudienceOf(a), a);
});

Deno.test("alertAudienceOf: missing, empty or unknown is `system`, so it never leaks to staff", () => {
  for (const label of [undefined, null, "", "Stock", "warehouse", "stock "]) {
    assertEquals(alertAudienceOf(label), "system", `label ${JSON.stringify(label)}`);
  }
});

Deno.test("every audience maps to a permission in the catalog, and no two share one", () => {
  const perms = ALERT_AUDIENCES.map((a) => ALERT_AUDIENCE_PERMISSION[a]);
  for (const p of perms) assert((PERMISSIONS as readonly string[]).includes(p), p);
  assertEquals(new Set(perms).size, perms.length);
  // The default audience must be the narrow grant, or forgetting a label leaks.
  assertEquals(ALERT_AUDIENCE_PERMISSION[alertAudienceOf(undefined)], "alerts.readSystem");
});

// ── Severity ────────────────────────────────────────────────────────

Deno.test("alertSeverityOf: info and none are hidden; an unknown severity shows as warning", () => {
  assertEquals(alertSeverityOf("critical"), "critical");
  assertEquals(alertSeverityOf("warning"), "warning");
  assertEquals(alertSeverityOf("info"), null);
  assertEquals(alertSeverityOf("none"), null);
  for (const label of [undefined, null, "", "page", "Critical"]) {
    assertEquals(alertSeverityOf(label), "warning", `label ${JSON.stringify(label)}`);
  }
});

// ── The response ────────────────────────────────────────────────────

const firing = {
  fingerprint: "a1b2c3d4e5f60718",
  alertname: "StockPhysicallyOversold",
  severity: "warning",
  audience: "stock",
  state: "firing",
  labels: { alertname: "StockPhysicallyOversold", product_uid: "p1", env: "prod" },
  summary: "Oversold",
  description: "",
  started_at: "2026-12-14T15:04:05.000Z",
  dismissed_until: null,
  dismissed_by: null,
  uuid_silence: null,
  subject: { collection: "products", uid: "abcdefghijklmnopqrst", label: "C-Stand" },
};

Deno.test("AlertsResponseSchema: parses a firing alert and normalizes instants to Chicago", () => {
  const out = AlertsResponseSchema.parse({ alerts: [firing], fetched_at: "2026-12-14T16:00:00Z" });
  assertEquals(out.alerts[0].started_at, "2026-12-14T09:04:05.000-06:00");
  assertEquals(out.fetched_at, "2026-12-14T10:00:00.000-06:00");
});

Deno.test("AlertSchema: refuses an info severity, an unknown key and a non-uuid silence", () => {
  assert(!AlertSchema.safeParse({ ...firing, severity: "info" }).success);
  assert(!AlertSchema.safeParse({ ...firing, extra: 1 }).success);
  assert(!AlertSchema.safeParse({ ...firing, state: "dismissed", uuid_silence: "abc" }).success);
});

Deno.test("AlertSchema: a hand-made silence has no actor", () => {
  const r = AlertSchema.safeParse({
    ...firing,
    state: "dismissed",
    dismissed_until: "2026-12-15T15:00:00Z",
    uuid_silence: "0b5c2c1e-8a8e-4a4e-9d6b-1f2e3d4c5b6a",
  });
  assert(r.success, JSON.stringify(r.error?.issues));
});

// ── Dismissing ──────────────────────────────────────────────────────

Deno.test("DismissAlertInput: needs an offset instant, caps the comment, strips unknown keys", () => {
  assert(!DismissAlertInput.safeParse({ dismissed_until: "2026-12-15" }).success);
  assert(!DismissAlertInput.safeParse({ dismissed_until: "2026-12-15T00:00:00Z", comment: "x".repeat(501) }).success);
  const ok = DismissAlertInput.parse({ dismissed_until: "2026-12-15T06:00:00Z", junk: true } as never);
  assertEquals(ok, { dismissed_until: "2026-12-15T00:00:00.000-06:00" });
});
