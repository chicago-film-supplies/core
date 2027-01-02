/**
 * Shared schema fragments used across multiple collections.
 */
import { z } from "zod";
import { AnyUid, FirestoreId, ItemUid, OutOfServiceId, XeroId } from "./_uid.ts";
import type { COACodeType } from "./chart-of-accounts.ts";
import { toChicagoYmd } from "./_datetime.ts";
import { usState } from "./_usState.ts";
import { extendChecked } from "./_extend.ts";
import { parsePhone, PHONE_ERROR_MESSAGES } from "../utils/phone.ts";

// Re-export the id validators so consumers can import them from the package root.
export { AnyUid, BookedProductUid, BookingId, CardId, EventCardId, FileId, FirestoreId, isCustomItemUid, isProductShapedUid, ItemUid, ListId, MovementId, NUMBERED_FILE_KINDS, NumberedFileId, type NumberedFileKind, OutOfServiceId, RoleId, ROLE_REF_META, SEEDED_ROLE_NAMES, type SeededRoleName, ThreadId, UnitId, XeroAttachmentId, XeroId } from "./_uid.ts";

// Re-export the region canonicalizer so consumers reach one implementation.
export { isIllinoisPostcode, toRegionCode, toUsStateCode, usState } from "./_usState.ts";

/**
 * Structural interfaces for Firestore Timestamp and FieldValue.
 * Expressed structurally so the schemas package has no firebase-admin dependency.
 */
export interface FirestoreTimestampValue {
  toMillis(): number;
  toDate(): Date;
  seconds: number;
  nanoseconds: number;
}

/** Structural interface for Firestore FieldValue (write-time sentinel). */
export interface FirestoreFieldValue {
  isEqual(other: FirestoreFieldValue): boolean;
}

/** Union of Firestore Timestamp (read) and FieldValue (write). */
export type FirestoreTimestampType = FirestoreTimestampValue | FirestoreFieldValue;

/**
 * Meta key marking a node as the {@link FirestoreTimestamp} custom type.
 *
 * `isDateLikeNode` used to recognise it by **instance identity** — the only
 * handle a `z.custom()` offers, since its `def.type` is the uninformative
 * `"custom"`. That was safe exactly as long as nobody annotated a timestamp
 * field, because **`.meta()` clones**: `FirestoreTimestamp.meta({ label })` is a
 * different instance, the identity test fails, and a `created_at` column
 * silently stops rendering as a date and starts printing a raw epoch. Declaring
 * display columns means annotating `created_at` / `updated_at` / `activity_at`,
 * so the identity test had to go.
 *
 * A meta marker survives the clone because `.meta()` **merges**: the clone
 * carries both this key and whatever the annotation added.
 */
export const FIRESTORE_TIMESTAMP_META = "firestoreTimestamp";

/**
 * **The instant a Firestore Timestamp value states, in whichever of its forms it
 * arrives**, or `null` when `value` is not one. The one structural test, shared
 * by the {@link FirestoreTimestamp} schema and every comparison that must read
 * two forms of one instant as equal (`canonicalizePayload`,
 * `@cfs/core/utils/shared-fields`):
 *
 * - the public accessor shape, `seconds`/`nanoseconds` — a client-SDK
 *   `Timestamp`'s own keys, a firebase-admin `Timestamp`'s prototype getters;
 * - the private underscored shape, `_seconds`/`_nanoseconds` — a firebase-admin
 *   `Timestamp`'s own keys, and what survives `structuredClone` /
 *   `lodash.cloneDeep`. Firestore writes accept both.
 *
 * `Object.keys` therefore sees `_seconds` on one side and `seconds` on the
 * other for the SAME instant; reading the instant through this is what makes
 * them compare equal.
 */
export function timestampInstant(value: unknown): { seconds: number; nanoseconds: number } | null {
  if (value === null || typeof value !== "object") return null;
  if ("seconds" in value && "nanoseconds" in value) {
    const { seconds, nanoseconds } = value;
    if (typeof seconds === "number" && typeof nanoseconds === "number") return { seconds, nanoseconds };
  }
  if ("_seconds" in value && "_nanoseconds" in value) {
    const { _seconds, _nanoseconds } = value;
    if (typeof _seconds === "number" && typeof _nanoseconds === "number") return { seconds: _seconds, nanoseconds: _nanoseconds };
  }
  return null;
}

/**
 * Firestore Timestamp — structural check for `{ seconds, nanoseconds }`.
 *
 * Tight on purpose: rejects `undefined`, `null`, plain objects, and
 * `FieldValue` write-time sentinels (which only carry `isEqual`). Writers
 * must stamp a real `Timestamp` (e.g. `Timestamp.now()` from
 * `firebase-admin/firestore`) — `validateBeforeWrite` strips `FieldValue`
 * sentinels before validation, so a sentinel-stamped timestamp would
 * surface here as `undefined` and fail loudly.
 *
 * The accepted union still includes `FirestoreFieldValue` for back-compat
 * with consumers that type fields against the union (e.g. user-facing
 * `cloneDeep` mutate-then-stamp patterns), but the runtime gate enforces
 * the real-Timestamp contract.
 *
 * Carries {@link FIRESTORE_TIMESTAMP_META} so it stays recognisable **through a
 * `.meta()` clone** — see that constant.
 */
export const FirestoreTimestamp: z.ZodType<FirestoreTimestampType> = z.custom<FirestoreTimestampType>(
  (val) => timestampInstant(val) !== null,
).meta({
  [FIRESTORE_TIMESTAMP_META]: true,
  // zod-to-openapi cannot infer a JSON schema for a `z.custom`, so it reads this
  // for every usage and throws `UnknownZodTypeError` without it. It lives HERE
  // rather than being injected by the API at boot — which is where it used to
  // live, behind `if (!z.globalRegistry.has(FirestoreTimestamp))`. That guard
  // meant "has no meta", so the moment this type carried ANY annotation the
  // representation stopped being registered; and it could only ever cover the
  // base instance, never the `.meta()` clones on `TimestampFields`. Meta MERGES
  // through a clone, so declaring it at the source covers both.
  type: "string",
  format: "date-time",
  description: "Firestore Timestamp (serialized as an ISO datetime in the spec).",
});

/** Every out-of-service reason, in declaration order. */
export const OOS_REASONS = ["cleaning", "damaged", "maintenance", "lost"] as const;
/** Allowed values for out-of-service reason. */
export type OOSReasonType = typeof OOS_REASONS[number];
/** Zod schema for OOSReasonType. */
export const OOSReasonEnum: z.ZodType<OOSReasonType> = z.enum(OOS_REASONS);

/**
 * The reasons a unit can be FLAGGED for while it stays on a shelf — every
 * reason but `lost`. Owner, 2026-09-25: a lost unit is on no shelf anywhere,
 * while a damaged, cleaning or maintenance unit has a location. So `lost` is a
 * PLACE (the unit stands at its out-of-service record) and these three are a
 * STATE. The `flag` movement and an in-place reason edit take these only.
 */
export const OOS_FLAG_REASONS = ["cleaning", "damaged", "maintenance"] as const;
/** A reason a unit can be flagged for on a shelf. */
export type OOSFlagReasonType = typeof OOS_FLAG_REASONS[number];

// Every flag reason is a reason. A literal list is the right spelling (it has
// to be `as const` for JSR's declaration emit), and this is what stops it
// drifting from `OOS_REASONS`.
type _FlagReasonsAreReasons = OOSFlagReasonType extends OOSReasonType ? true : never;
const _flagReasonParity: _FlagReasonsAreReasons = true;
void _flagReasonParity;

/**
 * One substitution a downstream row stands in for (manager#414, owner decision D1).
 *
 * `path` is the REPLACED KIT's ORDER path, never a component's: X's and Y's
 * components do not correspond one to one. `quantity` is how many units of this
 * row stand in for X, recorded when the substitution is made and never re-derived from
 * the catalog (optional and variable components make that wrong).
 */
export interface SubstitutedForEntryType {
  path: string[];
  quantity: number;
}

/** @see {@link SubstitutedForEntryType} */
export const SubstitutedForEntry: z.ZodType<SubstitutedForEntryType> = z.strictObject({
  path: z.array(ItemUid).min(1),
  quantity: z.int().positive(),
});

/**
 * `substituted_for` on a fulfillment or invoice line: every row in a
 * substitute's subtree carries it, stamped in one write by one writer (D1).
 *
 * The per-row invariant it makes checkable (D2):
 *
 * > row quantity = order quantity at its path (0 if none) + Σ `substituted_for[].quantity`
 *
 * Entries are unique by `path` and ACCUMULATE: a second merge of the same X into
 * the same row adds to the existing entry rather than appending a second one.
 *
 * Replaced `path_substituted_for` (removed in S4), which named X but not how much of it — so a
 * merge into an existing sibling could not be told from an in-place substitution, and
 * could not be reversed.
 */
export const SubstitutedForList: z.ZodType<SubstitutedForEntryType[]> = z.array(SubstitutedForEntry).superRefine(uniqueSubstitutedForPaths);

function uniqueSubstitutedForPaths(entries: readonly SubstitutedForEntryType[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  for (const [i, entry] of entries.entries()) {
    const k = entry.path.join("/");
    if (seen.has(k)) {
      ctx.addIssue({ code: "custom", path: [i, "path"], message: "substituted_for entries must be unique by path; add to the existing entry's quantity" });
    }
    seen.add(k);
  }
}

/** {@link SubstitutedForList} as an input takes it: an extra key is stripped, as every input node's is. */
export const SubstitutedForListInput: z.ZodType<SubstitutedForEntryType[]> = z.array(
  z.object({ path: z.array(ItemUid).min(1), quantity: z.int().positive() }),
).superRefine(uniqueSubstitutedForPaths);

/**
 * One out-of-service record a billing line bills, and how many of the line's
 * units bill it (one-document-model W4R, owner ruling 16, 2026-11-10).
 *
 * ⚠️ **`quantity` may be 0, unlike {@link SubstitutedForEntryType}'s.** An entry
 * is provenance as well as a billed share: a partial bill's row still
 * names the record(s) it was raised for while billing none of them. A reader summing the
 * shares counts 0 for it, which is the truth.
 *
 * An entry may exceed its record's quantity: billing past a record stays an
 * advisory (`overbilledOutOfService`), never a refusal.
 */
export interface OutOfServiceEntryType {
  /** The `out-of-service` record. A `mark_lost` record's id is a `MovementId`. */
  uid: string;
  quantity: number;
}

/** @see {@link OutOfServiceEntryType} */
export const OutOfServiceEntry: z.ZodType<OutOfServiceEntryType> = z.strictObject({
  uid: OutOfServiceId,
  quantity: z.int().min(0),
});

function uniqueOutOfServiceUids(entries: readonly OutOfServiceEntryType[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  for (const [i, entry] of entries.entries()) {
    if (seen.has(entry.uid)) {
      ctx.addIssue({ code: "custom", path: [i, "uid"], message: "out_of_service entries must be unique by uid; add to the existing entry's quantity" });
    }
    seen.add(entry.uid);
  }
}

/**
 * `out_of_service` on a billing line (an invoice's `replacement` or `service`
 * line, every payable `replacement` line): the out-of-service records it bills.
 * It replaced the single `uid_out_of_service` (retired 2026-11-10) so that two records of one
 * replacement twin under one parent MERGE into one line instead of colliding
 * (ruling 16). The `{ uid, quantity }[]` shape is `substituted_for`'s, keyed by
 * record instead of by path.
 *
 * Entries are unique by `uid` and ACCUMULATE (`mergeOutOfServiceEntries`). Their
 * shares sum to the line's `quantity` — a LINE rule ({@link outOfServiceLinkIssues}),
 * since the list cannot see its line.
 *
 * `.min(1)`: an absent key is "bills no record", and `[]` would be a second
 * spelling of it. Declare it with `seed: false`, as `path_source_item` is, since a
 * form seed of `[]` would fail.
 */
export const OutOfServiceList: z.ZodType<OutOfServiceEntryType[]> = z.array(OutOfServiceEntry).min(1)
  .superRefine(uniqueOutOfServiceUids);

/** {@link OutOfServiceList} as an input takes it: an extra key is stripped, as every input node's is. */
export const OutOfServiceListInput: z.ZodType<OutOfServiceEntryType[]> = z.array(
  z.object({ uid: OutOfServiceId, quantity: z.int().min(0) }),
).min(1).superRefine(uniqueOutOfServiceUids);

/**
 * `out_of_service` on an INVOICE line, which is REQUIRED on every line (ruling
 * 204): `[]` is "bills no record", so this node has no `.min(1)`. The payable
 * lines keep {@link OutOfServiceList}, where the key is absent off a
 * `replacement` line and `[]` would be a second spelling of that.
 */
export const BilledOutOfServiceList: z.ZodType<OutOfServiceEntryType[]> = z.array(OutOfServiceEntry)
  .superRefine(uniqueOutOfServiceUids);

/** {@link BilledOutOfServiceList} as an input takes it: an extra key is stripped. */
export const BilledOutOfServiceListInput: z.ZodType<OutOfServiceEntryType[]> = z.array(
  z.object({ uid: OutOfServiceId, quantity: z.int().min(0) }),
).superRefine(uniqueOutOfServiceUids);

/**
 * One billing line a custody row was projected from: the credit pointer's own
 * spelling, `uid_billing` + `path_billing_item` (one-document-model ruling 169),
 * so a reader that resolves a credit line's billing row resolves this too.
 * `path_billing_item` is the row's path ON THE BILLING DOCUMENT, as on a credit
 * line.
 */
export interface BillingLineRefType {
  uid_billing: string;
  path_billing_item: string[];
}

/** @see {@link BillingLineRefType} */
export const BillingLineRef: z.ZodType<BillingLineRefType> = z.strictObject({
  uid_billing: FirestoreId,
  path_billing_item: z.array(ItemUid).min(1),
});

function uniqueBillingLineRefs(entries: readonly BillingLineRefType[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  for (const [i, entry] of entries.entries()) {
    const k = [entry.uid_billing, ...entry.path_billing_item].join("/");
    if (seen.has(k)) {
      ctx.addIssue({ code: "custom", path: [i], message: "billing_lines entries must be unique by (uid_billing, path_billing_item)" });
    }
    seen.add(k);
  }
}

/**
 * `billing_lines` on a custody row (a fulfillment or receipt line): every billing
 * line the row stands for when it exists BECAUSE of billing — a billing-only
 * line projected so it reaches custody (`billing_projected`, custody ruling 215,
 * billing rulings 267 and 285). Plural, because one projected row may stand for
 * the same path on several billing documents.
 *
 * Required on every line, `[]` off a projected row (ruling 204: a claim is a
 * non-empty list). It is what the row classifier reads on BOTH ladders
 * (`custodyRowSources`, `utils/custody-row-sources.ts`): a positive
 * `quantity_ordered` with no initiator line and no pointer is a finding, not a
 * projection. Server-derived, so no input schema carries it.
 */
export const BillingLineRefList: z.ZodType<BillingLineRefType[]> = z.array(BillingLineRef)
  .superRefine(uniqueBillingLineRefs);

/**
 * Whether a billing document is due before its own date (manager#928). Compared
 * as **Chicago calendar days**, never as text or instants, so the offset and time
 * of day either value carries do not matter. The same day is allowed, and so is
 * no due date.
 *
 * The one author of the rule: {@link checkDueDate} and {@link checkDueDateInput}
 * refuse with it, and the manager's billing page asks it before saving.
 */
export function isDueBeforeDate(date: string, dueDate: string | null): boolean {
  return dueDate !== null && toChicagoYmd(dueDate) < toChicagoYmd(date);
}

const DUE_BEFORE_DATE_MESSAGE = "due date is before the document date";

/** The billing fields {@link checkDueDate} reads. */
export interface DueDateCarrier {
  date: string;
  due_date: string | null;
  due_date_fs: FirestoreTimestampType | null;
}

/**
 * **One empty `due_date` on every billing document** (billing ruling 274;
 * ruling 204's explicit empty): `null` for none, never an absent key, and the
 * `_fs` mirror is `null` exactly when `due_date` is. And **a due date is never
 * before the document's date** ({@link isDueBeforeDate}, manager#928). The invoice
 * and the bill both refine with it, so neither can drift to its own spelling again.
 */
export function checkDueDate(doc: DueDateCarrier, ctx: z.RefinementCtx): void {
  if ((doc.due_date === null) !== (doc.due_date_fs === null)) {
    ctx.addIssue({
      code: "custom",
      path: ["due_date_fs"],
      message: "due_date_fs is null exactly when due_date is: one mirror per due date, none for no due date",
    });
  }
  if (isDueBeforeDate(doc.date, doc.due_date)) {
    ctx.addIssue({ code: "custom", path: ["due_date"], message: DUE_BEFORE_DATE_MESSAGE });
  }
}

/**
 * {@link checkDueDate}'s date rule for a create or update INPUT, which may state
 * either date alone. It compares only what the input states: one date sent by
 * itself is compared with the stored other by the document schema, at the write.
 */
export function checkDueDateInput(input: { date?: string; due_date?: string | null }, ctx: z.RefinementCtx): void {
  if (input.date === undefined || input.due_date === undefined) return;
  if (isDueBeforeDate(input.date, input.due_date)) {
    ctx.addIssue({ code: "custom", path: ["due_date"], message: DUE_BEFORE_DATE_MESSAGE });
  }
}

/** A line that may carry an out-of-service link (see {@link outOfServiceEntries}). */
export interface OutOfServiceLinkCarrier {
  quantity?: number | null;
  out_of_service?: readonly OutOfServiceEntryType[];
}

/**
 * **The one reader of a line's out-of-service link**: the list as stated, or
 * `[]` for a line that bills no record. Every line reader goes through it — the
 * billed sum, the over-bill advisory, the invoice mirror, the diff, the syncs.
 *
 * The pre-W4R single `uid_out_of_service` it also read was retired at W4K's
 * contract publish (2026-11-10), after every stored line in prod, dev and
 * `test` was migrated (`api-cloudrun/scripts/migrate-out-of-service-lists.ts`).
 *
 * Lives in schemas because the invoice mirror's refine reads it (schemas never
 * import utils); re-exported from `@cfs/core/utils/replacements`.
 */
export function outOfServiceEntries(line: OutOfServiceLinkCarrier): OutOfServiceEntryType[] {
  return (line.out_of_service ?? []).map((e) => ({ uid: e.uid, quantity: e.quantity }));
}

/**
 * Whether a line bills an out-of-service record at all. Reads a CLAIM as a
 * non-empty list: an invoice line states `[]` (ruling 204), a payable line
 * omits the key, and both bill no record.
 */
export function billsOutOfService(line: OutOfServiceLinkCarrier): boolean {
  return (line.out_of_service?.length ?? 0) > 0;
}

/**
 * The LINE rules of an out-of-service link, as `[path, message]` pairs:
 *
 * - the list's shares sum to the line's `quantity`. A line with no `quantity`
 *   key (the bill's charge input, whose writer stamps 1) passes `quantity`.
 */
export function outOfServiceLinkIssues(
  line: OutOfServiceLinkCarrier,
  opts: { quantity?: number } = {},
): Array<[PropertyKey[], string]> {
  const issues: Array<[PropertyKey[], string]> = [];
  const hasList = line.out_of_service !== undefined;
  const quantity = opts.quantity ?? line.quantity;
  // An empty list is the list's own `.min(1)` refusal; summing it would name it twice.
  if (hasList && line.out_of_service!.length > 0 && quantity != null) {
    const sum = line.out_of_service!.reduce((s, e) => s + e.quantity, 0);
    if (sum !== quantity) {
      issues.push([["out_of_service"], `out_of_service shares sum to ${sum}, not the line's quantity ${quantity}`]);
    }
  }
  return issues;
}

/**
 * One `exchanged_for` entry: a row the exchange takes units back from, how many, and
 * WHY they come back (api-cloudrun#1116, owner 2026-09-26).
 *
 * ⭐ **`reason` is the out-of-service vocabulary itself, imported rather than
 * restated**, so a new out-of-service reason reaches exchanges with no change here.
 * The exchange's checkout rider turns it into the unit's state: `damaged` marks the
 * booking damaged, `cleaning`/`maintenance` return the units and flag them on
 * the shelf (never billed), and `lost` is recorded at the normal return. A
 * `lost` unit cannot be collected on the exchange's own trip, so it is valid only on
 * a `send_now` leg ({@link ExchangedForEntryType} is checked against its
 * pair by `checkExchangedFor`).
 *
 * It is {@link SubstitutedForEntryType} plus `reason`, so every rule that reads a
 * `{path, quantity}[]` still reads it.
 */
export interface ExchangedForEntryType extends SubstitutedForEntryType {
  reason: OOSReasonType;
}

/** @see {@link ExchangedForEntryType} */
export const ExchangedForEntry: z.ZodType<ExchangedForEntryType> = z.strictObject({
  path: z.array(ItemUid).min(1),
  quantity: z.int().positive(),
  reason: OOSReasonEnum,
});

/**
 * The identity of an `exchanged_for` entry: its row AND its reason. One damaged line
 * of 3 may send back 2 dirty units and 1 broken one on the same trip, which is
 * two entries on one path.
 */
export function exchangedForKey(entry: { path: readonly string[]; reason: string }): string {
  return `${entry.path.join("/")}\u0000${entry.reason}`;
}

/**
 * `exchanged_for` on an exchange line: the rows this row is going out
 * against, with how many units each and why they come back.
 *
 * ⭐ **The shape of {@link SubstitutedForList} plus a `reason`, deliberately,
 * and a different meaning.** Both say "this row stands in relation to those
 * rows, by this many units", so every rule that reads a `{path, quantity}[]`
 * reads both — the carry-forward across a rebuild, the row-identity rules, the
 * document diff. What differs is the physical story, and it is the whole
 * distinction:
 *
 * | | `substituted_for` | `exchanged_for` |
 * |---|---|---|
 * | X went out | no — Y went instead | yes, and it is out NOW |
 * | X's booking | cancelled by the netting | kept, and marked by `reason` |
 * | why | the picker had no X on the shelf | X broke, got dirty or was lost mid-rental |
 *
 * 🔴 **So they must never be conflated.** `itemsWithSubstitutions` NETS a
 * substitution away — X's booking is cancelled and Y's inherits its custody —
 * which is exactly the wrong answer for an exchange, where X is on set and its units
 * are what the exchange takes back.
 *
 * ⚠️ **It lives on the ROW rather than on the exchange PAIR**, because an exchange
 * TRIP legitimately carries replacements for several damaged lines at once: one
 * leg, one card, one drive. A pair-level field would force one leg per damaged
 * line and put three trip cards on the dispatch board for one physical trip —
 * and it would state "what" a level above the `quantity` that says "how many".
 * Trip facts (which leg it returns on, whether X comes back on it) stay on the
 * pair; line facts live here.
 */
export const ExchangedForList: z.ZodType<ExchangedForEntryType[]> = z.array(ExchangedForEntry).superRefine(uniqueExchangedForKeys);

function uniqueExchangedForKeys(entries: readonly ExchangedForEntryType[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  for (const [i, entry] of entries.entries()) {
    const k = exchangedForKey(entry);
    if (seen.has(k)) {
      ctx.addIssue({
        code: "custom",
        path: [i, "path"],
        message: "exchanged_for entries must be unique by path and reason; add to the existing entry's quantity",
      });
    }
    seen.add(k);
  }
}

/**
 * {@link ExchangedForList} as an input takes it: an extra key is stripped, as every input
 * node's is (the {@link SubstitutedForListInput} pattern). The order and fulfillment inputs
 * still take the strict list, which `tests/input-strictness.test.ts` freezes as debt; new
 * inputs take this one.
 */
export const ExchangedForListInput: z.ZodType<ExchangedForEntryType[]> = z.array(
  z.object({ path: z.array(ItemUid).min(1), quantity: z.int().positive(), reason: OOSReasonEnum }),
).superRefine(uniqueExchangedForKeys);

/**
 * A row's `exchanged_for` entries, with absent read as none.
 */
export function exchangedForOf<E extends { readonly path: readonly string[] }>(
  row: { readonly exchanged_for?: readonly E[] },
): readonly E[] {
  return row.exchanged_for ?? [];
}

/**
 * Standard timestamp fields present on most documents.
 *
 * Both are declared display columns here rather than at each of the ~30 sites
 * that spread this object — the heading is the same everywhere because the
 * meaning is. `.meta()` clones, so these two are distinct instances of
 * `FirestoreTimestamp` and the base stays unannotated.
 */
export const TimestampFields: {
  created_at: z.ZodType<FirestoreTimestampType>;
  updated_at: z.ZodType<FirestoreTimestampType>;
} = {
  created_at: FirestoreTimestamp.meta({ column: true, label: "Created" }),
  updated_at: FirestoreTimestamp.meta({ column: true, label: "Updated" }),
};

/**
 * A STORED email address, with format and length constraints.
 *
 * It checks and never converts, for the reason {@link Phone} gives: a capital is
 * refused, because every lookup matches the address exactly. Inputs take
 * {@link EmailAddressInput}, which stores the {@link normalizeEmail} form; a writer
 * with no input schema (a script, an import) calls `normalizeEmail` itself.
 *
 * ⚠️ `.lowercase()` only checks; `.toLowerCase()` would convert. It also changes the
 * published format to `lowercase`, so `.meta()` states `email` again. `z.email()`
 * stays first: its `def.format` is how a column or a fixture recognises an email.
 */
export const Email: z.ZodType<string, string> = z
  .email("Must be a valid email address")
  .min(5)
  .max(254)
  .lowercase("An email address is stored in lower case")
  .meta({ pii: "mask", format: "email" });

/**
 * The ONE form of an email address: trimmed and lower-cased, so `Jane@X.com ` and
 * `jane@x.com` are one address on every write and every lookup.
 *
 * ⚠️ `toLowerCase`, not `toLocaleLowerCase`: the answer must not depend on the
 * runtime's locale. Lower-casing the local part is lossy under RFC 5321 in
 * principle; no provider CFS deals with treats it as case-sensitive, and linking
 * an account to a contact matches the address exactly.
 */
export function normalizeEmail(text: string): string {
  return text.trim().toLowerCase();
}

/**
 * An email address as an INPUT takes it: any case, surrounding space allowed,
 * stored in the {@link normalizeEmail} form.
 *
 * The format is described on the inner string because the OpenAPI generator keeps
 * only the input side of a pipe.
 */
export const EmailAddressInput: z.ZodType<string> = z
  .string()
  .meta({
    pii: "mask",
    format: "email",
    description: "An email address. Stored trimmed and lower-cased.",
  })
  .transform(normalizeEmail)
  .pipe(Email)
  .meta({ pii: "mask" });

/**
 * A NEW password, in every input that sets one: 8 to 100 printable ASCII
 * characters with no spaces, so it can be typed the same way on any keyboard.
 *
 * 🔴 Never on an input that CHECKS a password ({@link CurrentPassword}):
 * someone whose password is older than this rule could not sign in.
 */
export const NewPassword: z.ZodType<string> = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .max(100, "Password must be 100 characters or fewer")
  .regex(/^[^ ]*$/, "Password cannot contain spaces")
  .regex(/^[\x20-\x7e]*$/, "Password can only use unaccented letters, numbers and common symbols")
  .meta({ pii: "redact" });

/** A password being checked against the stored one. It takes anything but nothing. */
export const CurrentPassword: z.ZodType<string> = z
  .string()
  .min(1, "Password is required")
  .meta({ pii: "redact" });

/** A list of {@link EmailAddressInput}, refusing two entries that are one address. */
export const EmailListInput: z.ZodType<string[]> = z.array(EmailAddressInput).superRefine((emails, ctx) => {
  emails.forEach((email, i) => {
    if (emails.indexOf(email) !== i) {
      ctx.addIssue({ code: "custom", path: [i], message: "This email address is already in the list" });
    }
  });
});

/**
 * A STORED phone number: E.164, `+13125550142`.
 *
 * It checks and never converts. `validateBeforeWrite` saves the object it was
 * given rather than the parsed one, so a converting rule here would pass and
 * still store the unconverted text. Inputs take {@link PhoneInput}; a writer that
 * has no input schema (a script, an import) calls `parsePhone` itself.
 *
 * Carries `cell: "phone"` because a phone number is the one display type Zod
 * cannot discriminate — it is a `z.string()` with a regex, structurally
 * identical to a subject line. Declared once, here, rather than recovered per
 * column by testing whether the path `includes("phone")`. (An email needs no
 * such marker: `z.email()` has its own `format`.)
 */
export const Phone: z.ZodType<string, string> = z
  .e164("Phone number must be in E.164 form, e.g. +13125550142")
  .meta({ pii: "mask", cell: "phone" });

/**
 * A phone number as an INPUT takes it: any spelling `parsePhone` reads, converted
 * to the stored form.
 *
 * The format is described on the inner string because the OpenAPI generator keeps
 * only the input side of a pipe.
 */
export const PhoneInput: z.ZodType<string> = z
  .string()
  .meta({
    pii: "mask",
    description: "A phone number in any common format. Read as US/Canada without a leading +, and stored as E.164.",
  })
  .transform((text, ctx) => {
    const parsed = parsePhone(text);
    if (parsed.ok) return parsed.value;
    ctx.addIssue({ code: "custom", message: PHONE_ERROR_MESSAGES[parsed.kind], params: { kind: parsed.kind } });
    return z.NEVER;
  })
  .pipe(Phone)
  .meta({ pii: "mask", cell: "phone" });

/** A list of {@link PhoneInput}, refusing two entries that are one number. */
export const PhoneListInput: z.ZodType<string[]> = z.array(PhoneInput).superRefine((phones, ctx) => {
  phones.forEach((phone, i) => {
    if (phones.indexOf(phone) !== i) {
      ctx.addIssue({ code: "custom", path: [i], message: "This phone number is already in the list" });
    }
  });
});

/**
 * Whether two person names are STORED as the same name: trimmed and lower-cased.
 * It decides what an alternate name or a synonym group may hold.
 *
 * `foldName` (`core/src/schemas/_name-key.ts`) is looser, and for a person it only
 * suggests a likely duplicate (`core/src/utils/duplicate-match.ts`).
 *
 * ⚠️ `toLowerCase`, not `toLocaleLowerCase`: the answer must not depend on the
 * runtime's locale.
 */
export function foldPersonName(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * One stored alternate name. Refuses surrounding space rather than trimming it,
 * for the reason {@link Phone} does not convert.
 */
export const AlternateName: z.ZodType<string> = z
  .string()
  .min(1)
  .max(150)
  .regex(/^\S(?:.*\S)?$/su, "An alternate name must not start or end with a space")
  .meta({ pii: "mask" });

/**
 * `alternates` without the contact's own `name`. Every writer that sets either one
 * calls it, so a rename onto an existing alternate drops that alternate instead of
 * being refused by {@link alternateNameIssues}.
 */
export function withoutOwnName(alternates: readonly string[], name: string): string[] {
  const own = foldPersonName(name);
  return alternates.filter((entry) => foldPersonName(entry) !== own);
}

/** The most alternate names one contact holds. */
export const MAX_ALTERNATE_NAMES = 20;

/**
 * Why a contact's `alternate_names` are refused, as `[index, message]` pairs: an
 * entry that repeats another, or that equals the contact's own `name`.
 */
export function alternateNameIssues(
  alternates: readonly string[],
  name?: string,
): Array<[number, string]> {
  const seen = new Set<string>();
  const own = name === undefined ? null : foldPersonName(name);
  return alternates.flatMap((entry, i): Array<[number, string]> => {
    const key = foldPersonName(entry);
    if (key === own) return [[i, "an alternate name must differ from the contact's name"]];
    if (seen.has(key)) return [[i, "this alternate name is already in the list"]];
    seen.add(key);
    return [];
  });
}

/** `alternate_names` as an input takes it: trimmed, and refusing a repeat. */
export const AlternateNamesInput: z.ZodType<string[]> = z
  .array(z.string().trim().min(1).max(150).meta({ pii: "mask" }))
  .max(MAX_ALTERNATE_NAMES)
  .superRefine((alternates, ctx) => {
    for (const [i, message] of alternateNameIssues(alternates)) ctx.addIssue({ code: "custom", path: [i], message });
  });

/**
 * Split name fields for a STORED document — spread into a `z.strictObject()`.
 * `first_name` is required and non-empty; the other three are **required and
 * nullable**: present-and-null, never absent.
 *
 * Stored documents also carry a denormalized `name: string` (use `NameField`
 * + `deriveName()` below). Inputs do not — clients send parts; the server
 * derives `name` at write time. See `deriveName` for the canonical join rule.
 *
 * ⚠️ **A create input takes {@link NamePartsInput}, not this.** Requiring the
 * key on an input would 400 every client that omits a middle name, so the block
 * is split: normalize at the writer, require at storage. `min(1)` stays on all
 * four, so `""` is unrepresentable and `null` is the single spelling of "no
 * middle name".
 *
 * ⚠️ `pronunciation` reads as dead to a value census — 0 of 166 prod contacts
 * carried one (2026-08-23) — and is not. It is an optional field a human types,
 * with live machinery behind it (`api-cloudrun/src/lib/contactDenorms.ts`
 * handles it as its own concern, `api-cloudrun/src/lib/cascadeGating.ts` gates on
 * it, `api-cloudrun/src/lib/actorRef.ts` carries it). Nobody
 * has filled one in. See `core/CLAUDE.md` § "Is a field dead?".
 */
export interface NameParts {
  first_name: string;
  /**
   * **Required and nullable, 2026-09-05 (core#84)** — the destination of an
   * expand/migrate/contract, per the owner's ruling that absence is the state
   * which yields `undefined` and breaks writers: an invoice legally missing
   * `reference` made a patch carry `undefined` and 400'd an unrelated ORDER
   * update.
   *
   * `null` is a real answer — *this person has no middle name* — rather than
   * "unknown", and every stored writer produces one. The 354 prod documents
   * that predated the rule were backfilled 2026-09-05 across ten stored
   * surfaces, post-audit 0.
   */
  middle_name: string | null;
  /** See {@link NameParts.middle_name} — same rule, same backfill. */
  last_name: string | null;
  /** See {@link NameParts.middle_name} — same rule, same backfill. */
  pronunciation: string | null;
}

/**
 * Split name fields for a CREATE INPUT — spread into a `z.object()`.
 *
 * Identical to {@link NameParts} except that the three parts may be **omitted**
 * as well as null: a client with no middle name has no reason to send the key.
 * The server normalizes `?? null` before the write, which is what lets storage
 * require it.
 *
 * Deliberately NOT {@link PartialNameParts} — `first_name` is still required
 * here. That one is for PUT bodies, where every part may be omitted.
 */
export interface NamePartsInput {
  first_name: string;
  middle_name?: string | null;
  last_name?: string | null;
  pronunciation?: string | null;
}

/**
 * All-optional variant of `NameParts` — use for partial update input types
 * (PUT endpoints) where callers may omit `first_name`, **and where there is no
 * way to CLEAR a part.**
 *
 * ⚠️ That last half is the whole difference from {@link PatchNameParts}, and it
 * is deliberate rather than an oversight — see that block's table.
 */
export interface PartialNameParts {
  first_name?: string;
  middle_name?: string;
  last_name?: string;
  pronunciation?: string;
}

/**
 * All-optional variant of `NameParts` **with a clear verb** — use for a PUT
 * body whose client can unset a name part.
 *
 * ## Four contracts, four names
 *
 * A fourth near-identical block is only defensible if each one's reason is
 * written down beside it, so:
 *
 * | block | shape | who spreads it, and why |
 * |---|---|---|
 * | {@link NameParts} / `NamePartsFields` | **STORED** — key required, `string \| null` | every stored surface. Absence is the state that yields `undefined` and breaks unrelated writers (core#83) |
 * | {@link NamePartsInput} / `NamePartsFieldsInput` | **CREATE INPUT** — `?: string \| null` | `CreateContactInput`, `CreateUserInput`, `CreateInviteInput`, `NewContactInput`, `DestinationContact`, `RegisterInput`. A client with no middle name has no reason to send the key; the writer normalizes `?? null` |
 * | {@link PartialNameParts} / `NamePartsFieldsPartial` | **PATCH, no clear verb** — `?: string` | `UpdateUserInput`, `AcceptInviteInput` |
 * | **this** / `NamePartsFieldsPatch` | **PATCH with a clear verb** — `?: string \| null` | `UpdateContactInput` |
 *
 * 🔴 **`first_name` gets no null arm in any of the four.** It is `min(1)` and
 * required on every document spreading `NamePartsFields`, so a `null` there
 * would type-check its way to a write that cannot validate.
 *
 * 🔴 **Why this is a new block rather than a widening of
 * {@link PartialNameParts}** — the widening was measured (core#70) and does
 * clear three `TS2322`s, but `AcceptInviteInput` also spreads that block, and
 * `api-cloudrun/src/routes/invites.ts` merges the accept body with
 * `body.middle_name ?? invite.middle_name`. `null ?? x` yields `x`, so an
 * invitee who cleared their middle name would silently inherit **the
 * inviter's** — and it type-checks. Accept-invite is create-shaped, not
 * patch-shaped. A separate block means that hazard never opens, and
 * `UpdateUserInput` — which has no client that clears a part — is not moved for
 * nothing.
 */
export interface PatchNameParts {
  first_name?: string;
  /**
   * `null` is the wire verb for **clear this part**, and it is also the stored
   * spelling (see {@link NameParts.middle_name}) — one value, one meaning, on
   * both sides of the write.
   */
  middle_name?: string | null;
  /** See {@link PatchNameParts.middle_name} — same verb. */
  last_name?: string | null;
  /** See {@link PatchNameParts.middle_name} — same verb. */
  pronunciation?: string | null;
}

/**
 * The widest name-part shape {@link deriveName} accepts.
 *
 * Deliberately NOT {@link PartialNameParts}, and deliberately not a widening of
 * it. `deriveName` is called with both STORED objects (whose parts are
 * `string | null`) and INPUT objects (whose parts are `string | undefined`), so
 * its parameter has to admit both — but widening `PartialNameParts` itself
 * would change the published INPUT contract, and whether that contract gains a
 * `null` "unset" verb is core#70's open decision, not this one's to pre-empt.
 */
export interface NamePartsLike {
  first_name?: string | null;
  middle_name?: string | null;
  last_name?: string | null;
  pronunciation?: string | null;
}

/**
 * Fields object for a STORED document — spread into a parent `z.strictObject()`.
 *
 * The three parts are `.nullable()` and **not** `.optional()`: under
 * `z.strictObject` those are different accepted sets, and only the absent one
 * yields `undefined`.
 *
 * ⚠️ **A create input takes {@link NamePartsFieldsInput}**, a PUT body
 * {@link NamePartsFieldsPartial}. Spreading this one into a `z.object()` input
 * would reject every client that omits a middle name.
 */
export const NamePartsFields: {
  first_name: z.ZodType<string>;
  middle_name: z.ZodType<string | null>;
  last_name: z.ZodType<string | null>;
  pronunciation: z.ZodType<string | null>;
} = {
  first_name: z.string().min(1, "First name is required").max(50).meta({ pii: "mask" }),
  middle_name: z.string().min(1).max(50).meta({ pii: "mask" }).nullable(),
  last_name: z.string().min(1).max(50).meta({ pii: "mask" }).nullable(),
  pronunciation: z.string().min(1).max(100).meta({ pii: "mask" }).nullable(),
};

/**
 * Fields object for a CREATE INPUT — spread into a parent `z.object()`.
 *
 * The three parts keep `.nullable().optional()` so a caller may omit the key
 * entirely; the writer normalizes `?? null` before storage, which requires it.
 * `first_name` stays required — for a PUT body where it is not, use
 * {@link NamePartsFieldsPartial}.
 */
export const NamePartsFieldsInput: {
  first_name: z.ZodType<string>;
  middle_name: z.ZodType<string | null | undefined>;
  last_name: z.ZodType<string | null | undefined>;
  pronunciation: z.ZodType<string | null | undefined>;
} = {
  first_name: z.string().min(1, "First name is required").max(50).meta({ pii: "mask" }),
  middle_name: z.string().min(1).max(50).meta({ pii: "mask" }).nullable().optional(),
  last_name: z.string().min(1).max(50).meta({ pii: "mask" }).nullable().optional(),
  pronunciation: z.string().min(1).max(100).meta({ pii: "mask" }).nullable().optional(),
};

/**
 * Variant of `NamePartsFields` where every field is optional — use for partial
 * update input schemas (PUT endpoints) where callers may omit `first_name`
 * **and cannot clear one.**
 *
 * ⚠️ For a PUT body whose client can unset a part, spread
 * {@link NamePartsFieldsPatch} instead; {@link PatchNameParts} carries the
 * four-contract table and the reason the two are separate.
 */
export const NamePartsFieldsPartial: {
  first_name: z.ZodType<string | undefined>;
  middle_name: z.ZodType<string | undefined>;
  last_name: z.ZodType<string | undefined>;
  pronunciation: z.ZodType<string | undefined>;
} = {
  first_name: z.string().min(1, "First name is required").max(50).meta({ pii: "mask" }).optional(),
  middle_name: z.string().min(1).max(50).meta({ pii: "mask" }).optional(),
  last_name: z.string().min(1).max(50).meta({ pii: "mask" }).optional(),
  pronunciation: z.string().min(1).max(100).meta({ pii: "mask" }).optional(),
};

/**
 * Variant of `NamePartsFields` for a PATCH body **with a clear verb** — every
 * field optional, and the three optional parts additionally `.nullable()`.
 *
 * See {@link PatchNameParts} for the four-contract table and for why this is a
 * new block rather than a widening of {@link NamePartsFieldsPartial}.
 *
 * ⚠️ **Spelled `.nullable().optional()`, not `.optional().nullable()`** — the
 * order is load-bearing for fixtures, not style. `getTestDoc`
 * (`src/schemas/testing.ts`) omits the key for the first and emits `null` for
 * the second, so the reversed order would put a `null` into every
 * `getTestDoc(UpdateContactInput)` fixture. And deliberately not
 * `z.union([z.string(), z.null()])`: `tests/pii.test.ts` skips `type === "null"`
 * leaves and calls that "a landmine, not a bug" — `.nullable()` produces no
 * such leaf.
 */
export const NamePartsFieldsPatch: {
  first_name: z.ZodType<string | undefined>;
  middle_name: z.ZodType<string | null | undefined>;
  last_name: z.ZodType<string | null | undefined>;
  pronunciation: z.ZodType<string | null | undefined>;
} = {
  first_name: z.string().min(1, "First name is required").max(50).meta({ pii: "mask" }).optional(),
  middle_name: z.string().min(1).max(50).meta({ pii: "mask" }).nullable().optional(),
  last_name: z.string().min(1).max(50).meta({ pii: "mask" }).nullable().optional(),
  pronunciation: z.string().min(1).max(100).meta({ pii: "mask" }).nullable().optional(),
};

/**
 * Canonical join rule for deriving a single display string from name parts.
 * Joins `[first_name, middle_name, last_name]` with single spaces (missing
 * parts are dropped, never produce empty padding) and appends ` (pronunciation)`
 * when set. This is the single source of truth — every `name` field on a
 * stored document and `ActorRef.name` is computed by passing through here.
 */
export function deriveName(parts: NamePartsLike): string {
  const base = [parts.first_name, parts.middle_name, parts.last_name].filter(Boolean).join(" ");
  return parts.pronunciation ? `${base} (${parts.pronunciation})` : base;
}

/**
 * Zod field for the denormalized `name` on stored documents (Contact, User,
 * Invite, embedded contact refs in destinations, ActorRef-shaped objects).
 *
 * The 255 max is the exact upper bound of `deriveName(parts)` given the
 * existing per-part maxes:
 *   50 (first) + 1 (sp) + 50 (middle) + 1 (sp) + 50 (last) + 1 (sp)
 *   + 1 ("(") + 100 (pronunciation) + 1 (")") = 255
 * If any part's `.max(...)` changes, this ceiling must move with it or
 * worst-case writes will fail validation.
 */
export const NameField: z.ZodType<string> = z.string().min(1).max(255).meta({ pii: "mask" });

/**
 * Coordinates object (latitude/longitude).
 */
export interface CoordinatesType {
  latitude: number;
  longitude: number;
}

const CoordinatesObject = z.strictObject({
  latitude: z.number(),
  longitude: z.number(),
});

/** Zod schema for coordinates (latitude/longitude), nullable. */
export const Coordinates: z.ZodType<CoordinatesType | null> = CoordinatesObject.nullable();

/**
 * Address object — shared between organizations and order destinations.
 */
export interface AddressType {
  city: string;
  country_name: string;
  full: string;
  name: string;
  postcode: string;
  region: string;
  street: string;
  street2?: string;
  mapbox_id?: string;
  address_coordinates?: CoordinatesType | null;
  user_coordinates?: CoordinatesType | null;
}

/**
 * Collections that may legitimately appear as a {@link DocSourceType} `collection`.
 *
 * This was `z.string().min(1)` — free text that reached a Firestore collection
 * name. `CreateCardInput.sources` comes straight off the POST body and
 * `createCard` copies it into the THREAD's `sources`, so
 * `POST /cards {sources:[{collection:"cards", uid:X}]}` wrote a thread claiming
 * a card as its own source, which `deleteCard` then unpicks by
 * `s.collection === "cards"`. Every consumer was re-deriving the same implicit
 * "it's one of the known CFS collections" contract; it is encoded once here.
 *
 * Membership is the union of a read-only survey of every stored `DocSource` in
 * BOTH envs (threads, comments, cards, recurrences.prototype, out-of-service
 * `sources[]` + `transactions[].source` — dev and prod agreed on the same 12
 * values, no malformed entries) plus `template-components`, which has no stored
 * instance yet but is declared legitimate by `TEMPLATE_SOURCES` in `comment.ts`.
 *
 * `transactions` is now a live-written source: the movement journal links a
 * reversal to the event it negates, and a component event to its parent, both
 * through `sources[]`. (It was historical-only when this list was surveyed —
 * 898 instances, identical count in both envs.) Never narrow this past stored
 * data; survey first.
 *
 * `locations` carries no `sources[]` of its own — it is here because a movement
 * line's `location.from` / `location.to` is a `DocSource` pointing at wherever
 * the units physically are: a `locations` doc (on a shelf), a `bookings` doc
 * (out on a job), or an `out-of-service` record. Widening is safe; the
 * `DocSource` shape is unchanged.
 */
export const CFS_SOURCE_COLLECTIONS = [
  "bookings",
  "cards",
  "contacts",
  "credit-notes",
  "fulfillments",
  "invoices",
  "locations",
  "orders",
  "organizations",
  "out-of-service",
  "products",
  "purchase-bills",
  "purchase-credits",
  "purchases",
  "roles",
  "settlements",
  "template-components",
  "templates",
  "templates-versions",
  "transactions",
] as const;
/** A collection name valid in a {@link DocSourceType}. */
export type CfsSourceCollectionType = typeof CFS_SOURCE_COLLECTIONS[number];
/** Zod schema for CfsSourceCollectionType. */
export const CfsSourceCollectionEnum: z.ZodType<CfsSourceCollectionType> = z.enum(
  CFS_SOURCE_COLLECTIONS,
);

/**
 * A `{collection, uid}` pointer to any Firestore document, with an optional
 * stored name. Used by movements, out-of-service records and credits, which are
 * found by their `query_by_sources` strings.
 *
 * Threads, comments and cards use {@link DocRefType}, which has no name.
 */
export interface DocSourceType {
  collection: CfsSourceCollectionType;
  uid: string;
  label?: string | null;
}

/** Zod schema for a polymorphic doc reference. */
export const DocSource: z.ZodType<DocSourceType> = z.strictObject({
  collection: CfsSourceCollectionEnum.meta({ column: true, label: "Collection" }),
  // Polymorphic — points at any collection, including composite-keyed docs
  // (bookings, stock). AnyUid is the union of every known id shape.
  uid: AnyUid,
  // `label` the FIELD, and `label` the display annotation, are unrelated names
  // that happen to collide: this is the human description of the source doc.
  label: z.string().max(200).nullable().optional().meta({ column: true, label: "Label" }),
});

/**
 * A `{collection, uid}` pointer with **no name**: what a thread, comment or card
 * belongs to (api-cloudrun#853, owner 2026-12-31).
 *
 * A name is looked up when it is read, never stored here. Most of these records
 * can be renamed, and a stored name would reach every reader of the document,
 * customers included, whether or not they may see the record it names.
 *
 * 🔴 **Do not add a field.** An `array-contains` lookup on `sources` compares the
 * whole map, so one extra key hides the document from it. Measured on prod
 * movements: the exact map matched 86, the same map without its `label` 0.
 */
export interface DocRefType {
  collection: CfsSourceCollectionType;
  uid: string;
}

const DocRefObject = z.strictObject({
  collection: CfsSourceCollectionEnum.meta({ column: true, label: "Collection" }),
  // Polymorphic, as `DocSource.uid`.
  uid: AnyUid,
});

/** Zod schema for a stored {@link DocRefType}. */
export const DocRef: z.ZodType<DocRefType> = DocRefObject;

/** {@link DocRef} for an INPUT schema: a key it does not know, `label` included, is dropped. */
export const DocRefInput: z.ZodType<DocRefType> = DocRefObject.strip();

/** One pointer as a `query_by_sources` string: `<collection>:<uid>`. */
export function docRefKey(ref: { collection: string; uid: string }): string {
  return `${ref.collection}:${ref.uid}`;
}

/** The `query_by_sources` mirror of `sources`: each one's {@link docRefKey}, in order. */
export function docRefKeys(sources: readonly { collection: string; uid: string }[]): string[] {
  return sources.map(docRefKey);
}

/** Refuse a `query_by_sources` that is not {@link docRefKeys} of the document's own `sources`. */
export function checkSourceKeys(
  doc: { sources: readonly { collection: string; uid: string }[]; query_by_sources: readonly string[] },
  ctx: z.RefinementCtx,
): void {
  if (docRefKeys(doc.sources).join(" ") !== doc.query_by_sources.join(" ")) {
    ctx.addIssue({ code: "custom", path: ["query_by_sources"], message: "query_by_sources must be <collection>:<uid> of each source, in order" });
  }
}

/**
 * Generic uid + name reference used across many collections.
 */
export interface UidNameRefType {
  uid: string;
  name: string;
}

const UidNameRefObject = z.strictObject({
  // Generic/polymorphic reference — AnyUid covers every known id shape.
  uid: AnyUid,
  // A reference's name IS the column, and the heading is the key that holds it
  // — "Tags" under `tags`, "Alternates" under `alternates`. Hence `column`
  // without a `label` of its own: every key holding a `UidNameRef` must name it.
  name: z.string().min(1).max(100).meta({ pii: "none", column: true }),
});

/** Zod schema for a uid + name reference. */
export const UidNameRef: z.ZodType<UidNameRefType> = UidNameRefObject;

/**
 * {@link UidNameRef} for an INPUT schema — unknown keys are stripped, not
 * refused (§ *Document vs input schemas*). Same leaf instances, so every
 * `.meta()` survives; `.strip()` keeps the object's checks, where
 * `z.object(X.shape)` would drop them.
 */
export const UidNameRefInput: z.ZodType<UidNameRefType> = UidNameRefObject.strip();

/**
 * Actor reference — embedded `{uid, client?}` for `created_by` / `updated_by` /
 * `deleted_by` fields across document schemas. A reader looks the name up from
 * the uid, through the `users` search index, and labels it with `actorLabel`
 * (`utils/actors.ts`).
 *
 * 🔴 **It holds no name, and refuses one.** A customer may read some of these
 * documents, and none may hold a staff name.
 *
 * `uid` is always the person answerable for the change. `client` is present only
 * when a connected app made it with that person's token, and names the app. Its
 * absence is a fact (the person used the manager, or the actor is a bot), which
 * is why it is optional and not nullable.
 */
export interface ActorRefType {
  uid: string;
  client?: ActorClientType;
}

/**
 * The connected app that acted for a person. `client_id` keeps its OAuth name.
 * `name` is whatever the app called itself when it registered, so it is a label
 * and never proof of who the app is.
 */
export interface ActorClientType {
  client_id: string;
  name: string;
}

const ActorClientObject = z.strictObject({
  client_id: z.string().min(1),
  name: NameField,
});

/** Zod schema for an actor reference. */
export const ActorRef: z.ZodType<ActorRefType> = z.strictObject({
  // Always a `users/{uid}`: a person's, or a bot's, which is a user too.
  uid: FirestoreId,
  client: ActorClientObject.optional(),
  // Declared once, as `Phone` declares its own, because the renderer cannot tell
  // an actor from its shape: `{ uid, client }` names no person.
}).meta({ cell: "actor" });

/**
 * An {@link ActorRef} arriving in an INPUT: a queued task's payload. It strips
 * `name` and any other unknown key rather than refusing them, because a payload
 * that does not parse is dropped, and a task can wait days in its queue. A void
 * queued with a name must still run, though {@link ActorRef} refuses names.
 */
export interface ActorRefInputType {
  uid: string;
  client?: ActorClientType;
}

/** Zod schema for {@link ActorRefInputType}. */
export const ActorRefInput: z.ZodType<ActorRefInputType> = z.object({
  uid: z.string().min(1),
  client: ActorClientObject.strip().optional(),
});

/**
 * Who INITIATED a document: a CONTACT (`{ uid, name }`), on orders,
 * fulfillments, purchases and purchase receipts — beside `created_by`, the USER
 * who entered it. An emailed order is initiated by the customer and created by
 * staff. Not an {@link ActorRef}, which means a user or a bot and can carry an
 * app.
 *
 * Stored as `initiated_by: InitiatorRef.nullable()`: `null` when nobody
 * recorded it, and null matches nobody (there is no synthetic initiator). It
 * decides access (Own), so custody copies it from its initiator document and
 * cannot override it, and a contact merge moves it.
 */
export interface InitiatorRefType {
  uid: string;
  name: string;
}

const InitiatorRefObject = z.strictObject({
  uid: FirestoreId,
  name: NameField,
});

/** Zod schema for {@link InitiatorRefType}. */
export const InitiatorRef: z.ZodType<InitiatorRefType> = InitiatorRefObject;

/**
 * {@link InitiatorRef} for an INPUT schema — unknown keys stripped. The writer
 * reads only `uid` and re-derives `name` from the contact, so a client cannot
 * store a name that is not the contact's.
 */
export const InitiatorRefInput: z.ZodType<InitiatorRefType> = InitiatorRefObject.strip();

// ── Shared enums ────────────────────────────────────────────────────

const RATE_TYPES = ["percent", "flat"] as const;
/** Allowed values for rate type: percent or flat. */
export type RateType = typeof RATE_TYPES[number];
/** Zod schema for RateType. */
export const RateTypeEnum: z.ZodType<RateType> = z.enum(RATE_TYPES);

/**
 * The display annotation a **discriminated** rate column carries.
 *
 * A rate normally names its unit outright — `unit: "usd"` on
 * `transactions:cost.unit_cost` says "4dp dollars" and the cell formats it. A
 * `rate` beside a {@link RateTypeEnum} cannot: `10.25` is `10.25%` when the
 * row's own `type` says `percent` and `$10.25` per unit when it says `flat`. The
 * unit is a property of the ROW, not of the field, so no static per-field value
 * can express it — one would render the other arm wrongly.
 *
 * So the annotation names *where to look* (`unitVia`, a sibling key resolved
 * against the leaf's own parent object) and *what each value means* (`unitMap`).
 * The map is the load-bearing half: a bare `rate: true` would repeat exactly
 * what `TypesenseField.money` did — carry a definition with no unit, which
 * rendered every money mirror 100× on 2026-08-08.
 *
 * One constant rather than four copies, so a new `RateType` member is one edit;
 * `tests/display-columns.test.ts` T14 fails if the map stops covering the enum.
 */
export const RATE_UNIT_META = {
  unitVia: "type",
  unitMap: { percent: "percent", flat: "usd" },
} as const;

const PRODUCT_TYPES = ["rental", "sale", "service", "surcharge", "replacement", "transaction_fee"] as const;
/** Allowed values for product type. */
export type ProductTypeType = typeof PRODUCT_TYPES[number];
/** Zod schema for ProductTypeType. */
export const ProductTypeEnum: z.ZodType<ProductTypeType> = z.enum(PRODUCT_TYPES);

const STOCK_METHODS = ["bulk", "serialized", "none"] as const;
/** Allowed values for inventory stock tracking method. */
export type StockMethodType = typeof STOCK_METHODS[number];
/** Zod schema for StockMethodType. */
export const StockMethodEnum: z.ZodType<StockMethodType> = z.enum(STOCK_METHODS);

// `TAX_PROFILES` / `TaxProfileType` / `TaxProfileEnum` were DELETED here
// (api-cloudrun#596 item 3, the contract third). The enum welded a property of
// the CUSTOMER (`tax_exempt`) to a property of WHERE THE GOODS WENT
// (`tax_rantoul` / `tax_frankfort` / `tax_paxton`) in one slot, so a document
// could assert only one of them — which is why a mixed Chicago/Frankfort order
// was unpriceable and an exempt customer's jurisdiction was unrecordable.
// {@link JurisdictionEnum} and `tax_exempt` are the two axes that replaced it.
//
// ⚠️ **The vocabulary survives OUTSIDE core, in api-cloudrun, and that is not
// an oversight.** CRMS names a tax CLASS whose members are exactly these, and
// `getOrgInvoiceTaxProfileFromCrmsId` renders one on every member webhook. That
// is a CRMS concept with a CRMS lifetime, so it belongs at that boundary rather
// than in the shared document vocabulary — it goes at the CRMS cutover.

/**
 * **Where the goods went** — the tax jurisdiction CFS collects for.
 *
 * This is the axis the retired `tax_profile` enum welded to exemption and could
 * not separate: it mixed a property of the *customer* (`tax_exempt`) with a
 * property of *where the goods went* (`tax_rantoul`, `tax_frankfort`,
 * `tax_paxton`) in one slot, so a document got exactly one of them — which is
 * why jurisdiction WAS document-scoped, why a mixed Chicago/Frankfort order
 * could not be priced, and why an exempt customer's jurisdiction was
 * unrecordable. Splitting the two axes is what made a per-destination answer
 * expressible, and the enum was deleted at api-cloudrun#596 item 3.
 *
 * A jurisdiction is a **registration**, not a place: CFS is registered to
 * collect in exactly these, and an address outside them does not get its own
 * rate — it sources to the store (origin sourcing) or resolves `no_nexus`. See
 * `deriveJurisdiction` in `@cfs/core/utils/taxes` for the three cases and their
 * distinct legal reasons.
 *
 * ⚠️ **`paxton` stays a member although CFS no longer delivers there.** Prod
 * holds one `complete` order and one invoice under it, and Paxton's codes and
 * rates stay in the catalog. The member is what keeps that history re-derivable; it is removed from
 * the manager picker and from the derivation rule, not from the vocabulary.
 *
 * ## `no_nexus` is a sourcing ANSWER, not a place — and it is why `null` is free
 *
 * Every level of the precedence chain below is `JurisdictionType | null`, and
 * **`null` means one thing at every level: "I assert nothing, ask the next
 * level."** The answer *"this sources somewhere CFS collects no tax"* is
 * `no_nexus`, a value like any other — so it is an override an operator can
 * author, it stops the chain by being an answer rather than by a special rule,
 * and a plain `??` expresses the whole precedence.
 *
 * ```
 * order/invoice.destinations[i].jurisdiction   the document's own value   ← WINS
 *   ?? organizations/{uid}.jurisdiction_claim    the customer's standing claim
 *   ?? deriveJurisdiction(address, origin)       total — always answers
 * ```
 *
 * 🔴 **An earlier design spelled that answer `null` and it does not work.**
 * With `null` meaning both *"no jurisdiction"* and *"no opinion"*, `a ?? b`
 * collapses them and a stored no-jurisdiction falls through to the next level:
 * an out-of-state delivery for a Frankfort-claim customer resolves `frankfort`,
 * i.e. over-collection on a customer CFS has no nexus with. Splitting the two
 * into a value and an absence is what removes the ambiguity — not a
 * `firstAsserted` walker that policed it, which this replaced.
 *
 * ⚠️ **`no_nexus` is NOT "outside Illinois", and the two must not be merged.**
 * It names the *legal reason* — CFS has no collection obligation there — which
 * is precisely the distinction `deriveJurisdiction` case 1 (nexus) draws
 * against case 3 (origin sourcing). A non-Chicago Illinois delivery is
 * emphatically **not** `no_nexus`: it sources to the store and is taxed.
 * Naming it after the reason rather than the geography is also what keeps it
 * true if CFS ever registers in another state — that state then gets its own
 * member, and `no_nexus` still means what it says.
 *
 * ⚠️ **Not offered everywhere the type is.** `taxes/{uid}.jurisdiction` records
 * who levies a tax, and nobody levies one under `no_nexus`; the manager's tax
 * picker excludes it exactly as it already excludes `paxton`.
 */
/**
 * The jurisdictions CFS is REGISTERED to collect in, as a runtime list.
 *
 * Exported so an audit can print a TOTAL `(jurisdiction x item type)` matrix —
 * the cells nothing covers are the point of that report, and they are only
 * visible against the full vocabulary. A hand-copied list in the audit would be
 * a second encoding of the registration set, free to drift from this one.
 */
export const JURISDICTIONS = ["chicago", "rantoul", "frankfort", "paxton", "no_nexus"] as const;
/** Allowed values for tax jurisdiction. */
export type JurisdictionType = typeof JURISDICTIONS[number];
/** Zod schema for JurisdictionType. */
export const JurisdictionEnum: z.ZodType<JurisdictionType> = z.enum(JURISDICTIONS);

/**
 * **Who can LEVY a tax** — every {@link JurisdictionType} except `no_nexus`.
 * The vocabulary of `taxes-codes/{uid}.jurisdiction` (api-cloudrun#993).
 *
 * ⚠️ **Not the live registration set, and must not be derived from it.**
 * `COLLECTING_JURISDICTIONS` (`utils/taxes.ts`) omits `paxton` deliberately —
 * CFS no longer delivers there — but the Paxton Sales Tax code still exists and
 * frozen documents still price on its rates. A closed registration keeps its
 * codes; it only stops being derived. So this is the storage half of the pair
 * `JURISDICTIONS` / `COLLECTING_JURISDICTIONS` already draws, one level down,
 * and `utils/taxes.ts` types its city table against it so a new registration
 * must be a member here first.
 *
 * `no_nexus` is excluded because it is an answer, not an authority: nobody
 * levies a tax under it.
 *
 * Written out rather than filtered for the JSR-emit reason
 * {@link PRE_TAX_ITEM_TYPES} records; `_taxJurisdictionParity` pins it.
 */
export const TAX_JURISDICTIONS = ["chicago", "rantoul", "frankfort", "paxton"] as const;
/** A jurisdiction that can levy a tax. @see {@link TAX_JURISDICTIONS} */
export type TaxJurisdictionType = typeof TAX_JURISDICTIONS[number];
/** Zod schema for TaxJurisdictionType. */
export const TaxJurisdictionEnum: z.ZodType<TaxJurisdictionType> = z.enum(TAX_JURISDICTIONS);

type _TaxJurisdictionExpected = Exclude<JurisdictionType, "no_nexus">;
type _TaxJurisdictionParity = [TaxJurisdictionType] extends [_TaxJurisdictionExpected]
  ? [_TaxJurisdictionExpected] extends [TaxJurisdictionType] ? true : never
  : never;
const _taxJurisdictionParity: _TaxJurisdictionParity = true;
void _taxJurisdictionParity;

// `PRICE_FORMULAS` / `PriceFormulaEnum` / `ComponentPriceFormulaEnum` were
// removed by purchases-as-documents Phase 2 ruling 8: a line's price formula is
// a `price-formulas/{uid}` document, snapshotted on the line as
// `price.price_formula` (`PriceFormulaRef`, `schemas/price-formula.ts`), and
// `percent_of_total` is the `transaction_fee` type contract — a fee line states
// `base_percent` and no formula (see {@link checkLinePrice}).

// `ITEM_TAX_PROFILES` / `ItemTaxProfileType` / `ItemTaxProfileEnum` were removed
// here (api-cloudrun#435). They were a THIRD tax vocabulary beside
// `TAX_PROFILES` and the live COA→tax map, exported from `schemas/mod.ts` and used by
// nothing — no schema field was typed with them, and the one place their string
// values appeared was `chart-of-accounts.default_tax_profile`, which was
// `z.string()` and is deleted in the same change.

const INCLUSION_TYPES = ["default", "mandatory", "optional"] as const;
/** Allowed values for component inclusion type. */
export type InclusionTypeType = typeof INCLUSION_TYPES[number];
/** Zod schema for InclusionTypeType. */
export const InclusionTypeEnum: z.ZodType<InclusionTypeType> = z.enum(INCLUSION_TYPES);

/** Every component (line) type a booking can carry. */
export const COMPONENT_TYPES = ["rental", "sale", "service", "surcharge"] as const;
/** Allowed values for component type. */
export type ComponentTypeType = typeof COMPONENT_TYPES[number];
/** Zod schema for ComponentTypeType. */
export const ComponentTypeEnum: z.ZodType<ComponentTypeType> = z.enum(COMPONENT_TYPES);

/**
 * The inventory asset accounts a purchased unit's value can land on — a posting
 * RULE, not a setting: a buy item's `ledger_account` is refined against it
 * (`payablePostingIssues`, `schemas/purchase.ts`), and a schema cannot import
 * `utils/`. Every other account a line may use is switched on per account
 * (`ChartOfAccounts.receivable` / `.payable`, core#177). `1400` Retail Inventory (a `sale` product) and `1999`
 * Fixed Asset Clearing (a `rental`). `XERO_ASSET_ACCOUNTS`
 * (`@cfs/core/utils/movements`) names the same two codes for the posting
 * builder, and a type assertion there fails to compile if the two lists ever
 * disagree in either direction.
 */
export const COA_ASSET_CODES = [1400, 1999] as const;
/** One allowed inventory asset code. See {@link COA_ASSET_CODES}. */
export type COAAssetType = typeof COA_ASSET_CODES[number];
/** Zod schema for COAAssetType. */
export const COAAssetEnum: z.ZodType<COAAssetType> = z.union([z.literal(1400), z.literal(1999)]);

/**
 * Expense accounts a payable `sale` line may post to beside
 * {@link COA_ASSET_CODES}: an asset acquisition under $1,000 expensed directly
 * (de minimis) rather than capitalised. **TEMPORARY** (owner, 2026-11-07): in use
 * until about the end of 2026, when the de minimis practice is expected to stop
 * and this list is deleted. The census that found them: 193 linked bill lines
 * buying a product and posting to 6500 / 6300 (api-cloudrun's
 * `one-document-model` plan, Phase 1). `6000` is deliberately absent: the one
 * line coded there was a mistake the owner recodes.
 */
export const COA_EXPENSED_ASSET_CODES = [6204, 6300, 6500] as const;
/** One {@link COA_EXPENSED_ASSET_CODES} member. */
export type COAExpensedAssetType = typeof COA_EXPENSED_ASSET_CODES[number];

const DOC_ITEM_TYPES = ["rental", "destination", "group", "replacement", "sale", "service", "surcharge", "transaction_fee"] as const;
/** All item types accepted in order/invoice input schemas (includes structural dividers). */
export type DocItemTypeType = typeof DOC_ITEM_TYPES[number];
/** Zod schema for DocItemTypeType. */
export const DocItemTypeEnum: z.ZodType<DocItemTypeType> = z.enum(DOC_ITEM_TYPES);

/** Billable line item types stored in order/invoice documents (excludes destination/group dividers). */
export const DOC_LINE_ITEM_TYPES = ["rental", "replacement", "sale", "service", "surcharge", "transaction_fee"] as const;
/** Billable line item types stored in order/invoice documents (excludes destination/group dividers). */
export type DocLineItemTypeType = typeof DOC_LINE_ITEM_TYPES[number];
/** Zod schema for DocLineItemTypeType. */
export const DocLineItemTypeEnum: z.ZodType<DocLineItemTypeType> = z.enum(DOC_LINE_ITEM_TYPES);

/**
 * **The revenue account a type starts at when nothing else names one** (core#178):
 * a custom line (no product to read an account off), a new product, and a
 * rental's replacement twin. A starting point, never a constraint: an operator
 * may pick any account switched on for receivable lines, and a product line takes
 * its product's account. Each account here must stay switched on (core#177).
 *
 * `surcharge` is 4110 Delivery Surcharges (owner, 2026-12-28), where most
 * surcharge products already post.
 */
export const DEFAULT_REVENUE_ACCOUNTS: Readonly<Record<DocLineItemTypeType, COACodeType>> = {
  rental: 4000,
  replacement: 4210,
  sale: 4200,
  service: 4100,
  surcharge: 4110,
  transaction_fee: 4700,
};

/**
 * Every item type that can appear in a `items[]` array, across all three
 * path-bearing collections: the order vocabulary ({@link DOC_ITEM_TYPES}) plus
 * the `order` divider an invoice needs to bill several orders at once.
 *
 * **Written out rather than spread, and that is load-bearing — see core#43.**
 * This was `[...DOC_ITEM_TYPES, "order"] as const`, which is the honest way to
 * say it and which TypeScript infers correctly. JSR's npm declaration emit does
 * not: it is syntactic, cannot expand the spread without inference, and silently
 * published `declare const ITEM_TYPES: readonly ["order"]`. So every npm
 * consumer saw `ItemTypeType` as the single literal `"order"`, and everything
 * typed on it — `LineItem.type`, `ITEM_CONTRACTS`, `ItemTypeEnum` — degraded
 * with it. Deno consumers read this source and were unaffected, which is exactly
 * why nothing caught it: the api-cloudrun suite, `deno task check` and
 * `deno publish --dry-run` all agree with the source. Measured cost: 57 of the
 * 75 type errors on manager's `beta.88` → `beta.109` bump.
 *
 * The derivation survives as the parity assertion below, so the two cannot
 * drift — a hand-written list without one is what core#41 is. Do not "tidy" this
 * back into a spread: `deno task check:declarations` fails if you do, and it
 * catches every position the spread can take rather than the one this used to
 * be written in. (It replaced `jsr-emit-safety.test.ts`, whose source-text regex
 * matched only this exact spelling — that file is deleted.)
 */
const ITEM_TYPES = [
  "rental",
  "destination",
  "group",
  "replacement",
  "sale",
  "service",
  "surcharge",
  "transaction_fee",
  "order",
  "purchase",
  "billing",
] as const;
/**
 * Union of every item type on either side. `purchase` is the payable twin of
 * the `order` divider: it scopes a bill's or supplier credit's lines to their
 * purchase (one-document-model Phase 3), and no receivable union carries it.
 * `billing` is the CREDIT role's top divider on both sides (one-document-model
 * ruling 107): it scopes a credit's rows to the billing document they credit,
 * so two billing documents billing one initiator line cannot collide in one
 * credit. Only the two credit row unions carry it.
 */
export type ItemTypeType = typeof ITEM_TYPES[number];
/** Zod schema for {@link ItemTypeType}. */
export const ItemTypeEnum: z.ZodType<ItemTypeType> = z.enum(ITEM_TYPES);

// The derivation the list above replaces, asserted BOTH ways so the hand-written
// members and `DOC_ITEM_TYPES + "order"` are provably the same set. Adding a
// `DOC_ITEM_TYPES` member fails the first; inventing a member here fails the
// second. Same shape as `_lineParity` below — both compare two lists neither of
// which is typed on the other, which is what makes them capable of failing.
type _DerivedItemTypeType = DocItemTypeType | "order" | "purchase" | "billing";
type _ItemTypesCoverDerived = Exclude<_DerivedItemTypeType, ItemTypeType> extends never ? true : never;
type _DerivedCoversItemTypes = Exclude<ItemTypeType, _DerivedItemTypeType> extends never ? true : never;
const _itemTypeParity: [_ItemTypesCoverDerived, _DerivedCoversItemTypes] = [true, true];
void _itemTypeParity;

// ── Item contracts ───────────────────────────────────────────────

/**
 * The per-type rules an `items[]` entry must satisfy, one entry per
 * {@link ITEM_TYPES} member. Modelled on `MOVEMENT_CONTRACTS` in
 * `schemas/transaction.ts`: a table the schema reads, so a contradiction is reported by
 * the schema instead of restated in every consumer.
 *
 * **The table carries only the axes that vary by TYPE.** The axes that vary by
 * COLLECTION are already the three documents' shapes and are not repeated here —
 * an invoice line has no `stock_method` key and its price has no `replacement`
 * key, a fulfillment line has no `price` at all, and every one of those objects
 * is a `z.strictObject`. Restating "forbidden" for them would be a second source
 * of truth for something the shape already makes inexpressible.
 *
 * Measured against prod `cfs-3100` (951 orders / 958 invoices / 952
 * fulfillments, 2026-07-29) before each axis was written — three axes an earlier
 * draft proposed are absent because the corpus refutes them:
 *
 * - **no `taxable` axis.** Every line type carries taxes on some rows and not
 *   others (surcharges: 149 of 151 order rows ARE taxed). Whether a line is
 *   taxed is the line's tax class resolved in its jurisdiction — a
 *   property of WHERE the goods went as much as of the line, so it is not a
 *   type invariant. (This bullet named `tax_class` and `tax_profile` until
 *   2026-08-22; neither is a field any more.)
 * - **no per-type formula whitelist.** A line's formula is the catalog's (or the
 *   operator's) and the formulas are a collection, not a closed vocabulary; the
 *   pre-ruling-8 corpus already disagreed by type (617 sale, 643 service, 137
 *   surcharge rows `fixed` on the order and `five_day_week` on the invoice).
 * - **`replacement` is `optional`, not `forbidden`, off the rental arm.** All
 *   1,480 non-rental order line items carry a `price.replacement`; the builder
 *   writes it for every type.
 */
export interface ItemContract {
  /** Structural divider (organizes the array) or billable line (is charged for). */
  kind: "divider" | "line";
  /**
   * How the line meets the document total: `pre_tax` counts INTO the subtotal,
   * `from_total` is priced FROM it (a transaction fee), `none` is not priced at
   * all. This is the single fact behind `isPreTaxItem` / `isTransactionFeeItem`
   * / `isPriceableItem`, and it is what makes a percent-of-total price legal.
   */
  pricing: "pre_tax" | "from_total" | "none";
  /** Whether `price.replacement` must appear. Rentals need one once stocked. */
  replacement: "required_when_stocked" | "optional" | "forbidden";
  /**
   * Whether a line of this type appears on the fulfillment (the warehouse's
   * paperwork) — the source of `FULFILLMENT_LINE_ITEM_TYPES`. NOT "picked off a
   * shelf": a `service` line (delivery, labour) is fulfillable and books
   * nothing. Whether a line is picked is the product's question
   * (`productHasLedger`, rental and sale). `replacement` and `surcharge` are
   * not fulfillable (owner, 2026-10-25, api-cloudrun#1369).
   */
  fulfillable: boolean;
  /**
   * Whether a line of this type may be swapped for another product, and whether
   * a product of this type may stand in for one — the source of
   * `SUBSTITUTABLE_ITEM_TYPES`. Only `rental` and `sale`: a substitution swaps
   * one shelf item for another, and a rental ↔ sale swap is the legitimate fix
   * when an operator picked the wrong twin. A replacement is the CHARGE for a
   * lost item, and a service or surcharge is not a shelf item at all, so none
   * of them is ever a valid substitute or alternate.
   */
  substitutable: boolean;
  /**
   * Types that may be this item's immediate structural parent (`path.at(-2)`).
   * The document root is always legal and is not listed.
   *
   * This is the one asymmetry the corpus supports and the array-level check in
   * `validateItemParentage` enforces: **a divider is never parented by a line.**
   * Across all three collections a `group` sits only under a `destination`, a
   * `destination` only under an `order` divider or the root, and an `order`
   * divider only at the root — while line items are parented by dividers AND by
   * other line items (kit components; 4,453 such rows in orders alone).
   */
  parentable_by: readonly ItemTypeType[];
}

// Everything a component line may hang from: the three dividers plus every line
// type that can be a kit parent. `transaction_fee` is excluded on both sides — a
// fee is a document-level charge, so it neither nests under a product nor
// carries components of its own.
// `billing` is in every list below because a credit's billing divider stands in for
// its billing document's ROOT (ruling 107): a row the invoice or bill holds at its
// root — a flat CRMS-era line, a destination with no order divider above it — sits
// directly under `billing` on the credit, where the document itself had no parent.
// No other grain carries a `billing` divider, so the widening reaches credits only.
const LINE_PARENTS: readonly ItemTypeType[] = [
  "billing", "order", "purchase", "destination", "group", "rental", "replacement", "sale", "service", "surcharge",
];
const DIVIDER_PARENTS: readonly ItemTypeType[] = ["billing", "order", "purchase", "destination", "group"];

/**
 * The literal half of the contract table.
 *
 * ⚠️ **`parentable_by` is deliberately NOT here, and the split is load-bearing
 * for the PUBLISHED type.** It used to be, carrying `LINE_PARENTS` /
 * `DIVIDER_PARENTS` — identifier references inside an `as const` object. JSR's
 * declaration emitter is syntactic: it does not run inference, and given a
 * reference it cannot write down it emitted `readonly parentable_by;` — a bare
 * property signature with no type at all — for all six line arms of
 * `@cfs/core@10.0.0-beta.185`, while emitting the sibling *literal* case
 * (`parentable_by: ["order"]`) correctly two lines above. Same signature as
 * core#43: `deno publish --dry-run` green, the registry wrong, npm consumers
 * only, and invisible to everything in this repo that reads source.
 *
 * Annotating the two consts does **not** fix it — measured, not assumed. The
 * diagnostic sits on the *use* site, because it is this object's own type that
 * has to be written down, so the reference has to leave the `as const`
 * altogether. Everything left here is a bare literal, which a syntactic emitter
 * can always copy.
 *
 * Keep it that way: this object's literal types are load-bearing for the
 * mapped types below (`LINE_ITEM_TYPES`, `PRE_TAX_ITEM_TYPES`,
 * `FROM_TOTAL_ITEM_TYPES`, `DIVIDER_ITEM_TYPES`, `FULFILLMENT_LINE_ITEM_TYPES`,
 * `SUBSTITUTABLE_ITEM_TYPES`),
 * which is why it cannot simply take an explicit annotation the way
 * {@link ITEM_CONTRACTS} does. **Never put a non-literal in here.**
 */
const ITEM_CONTRACTS_INNER = {
  // ── dividers ──
  order: { kind: "divider", pricing: "none", replacement: "forbidden", fulfillable: false, substitutable: false },
  // The payable twin of `order`: a bill's or supplier credit's scope divider.
  purchase: { kind: "divider", pricing: "none", replacement: "forbidden", fulfillable: false, substitutable: false },
  // A credit's billing-document divider (ruling 107), above `order` / `purchase`.
  billing: { kind: "divider", pricing: "none", replacement: "forbidden", fulfillable: false, substitutable: false },
  destination: { kind: "divider", pricing: "none", replacement: "forbidden", fulfillable: false, substitutable: false },
  group: { kind: "divider", pricing: "none", replacement: "forbidden", fulfillable: false, substitutable: false },
  // ── lines ──
  rental: { kind: "line", pricing: "pre_tax", replacement: "required_when_stocked", fulfillable: true, substitutable: true },
  replacement: { kind: "line", pricing: "pre_tax", replacement: "optional", fulfillable: false, substitutable: false },
  sale: { kind: "line", pricing: "pre_tax", replacement: "optional", fulfillable: true, substitutable: true },
  service: { kind: "line", pricing: "pre_tax", replacement: "optional", fulfillable: true, substitutable: false },
  surcharge: { kind: "line", pricing: "pre_tax", replacement: "optional", fulfillable: false, substitutable: false },
  // A fee is priced FROM the document total and has no replacement value. It,
  // a replacement (the charge for a lost item) and a surcharge are billing
  // facts with nothing for the warehouse to do, which is why
  // `FULFILLMENT_LINE_ITEM_TYPES` excludes all three rather than collapsing to
  // `DOC_LINE_ITEM_TYPES`.
  transaction_fee: { kind: "line", pricing: "from_total", replacement: "forbidden", fulfillable: false, substitutable: false },
} as const;

/**
 * The per-type item contract table. @see {@link ItemContract}
 *
 * Rejoins {@link ITEM_CONTRACTS_INNER}'s literals with each type's
 * `parentable_by`. Safe to hold references: this const carries an explicit
 * annotation, so the emitter copies that rather than inferring anything — the
 * reason the split above works at all. `Record<ItemTypeType, …>` also keeps the
 * table total over `ITEM_TYPES`, so a new item type fails to compile here.
 */
export const ITEM_CONTRACTS: Readonly<Record<ItemTypeType, ItemContract>> = {
  // An initiator divider sits at the root, or — on a credit — under the billing
  // divider of the document whose rows it credits (ruling 107).
  order: { ...ITEM_CONTRACTS_INNER.order, parentable_by: ["billing"] },
  purchase: { ...ITEM_CONTRACTS_INNER.purchase, parentable_by: ["billing"] },
  billing: { ...ITEM_CONTRACTS_INNER.billing, parentable_by: [] },
  destination: { ...ITEM_CONTRACTS_INNER.destination, parentable_by: ["billing", "order", "purchase"] },
  group: { ...ITEM_CONTRACTS_INNER.group, parentable_by: ["billing", "destination"] },
  rental: { ...ITEM_CONTRACTS_INNER.rental, parentable_by: LINE_PARENTS },
  replacement: { ...ITEM_CONTRACTS_INNER.replacement, parentable_by: LINE_PARENTS },
  sale: { ...ITEM_CONTRACTS_INNER.sale, parentable_by: LINE_PARENTS },
  service: { ...ITEM_CONTRACTS_INNER.service, parentable_by: LINE_PARENTS },
  surcharge: { ...ITEM_CONTRACTS_INNER.surcharge, parentable_by: LINE_PARENTS },
  transaction_fee: { ...ITEM_CONTRACTS_INNER.transaction_fee, parentable_by: DIVIDER_PARENTS },
};

/**
 * The contract for an item `type`, or `undefined` for a value outside
 * {@link ITEM_TYPES}. Takes a `string` because the loose `LineItem` shadow in
 * `@cfs/core/utils/orders` types `type` as `string`; an unrecognized type has no
 * contract and every derived predicate answers `false` for it.
 */
export function itemContract(type: string): ItemContract | undefined {
  return (ITEM_CONTRACTS as Record<string, ItemContract | undefined>)[type];
}

/**
 * The `pricing` half of {@link ITEM_CONTRACTS}: a percent-of-total price — a
 * `base_percent` — is legal only where the contract says the line is priced
 * FROM the document total.
 *
 * Applies to every price shape in the package, so it is the check the invoice
 * arm attaches on its own — an invoice line has no `stock_method` and its price
 * has no `replacement` key, which leaves this as the only axis it can express.
 *
 * Since purchases-as-documents ruling 8 a percent-of-total line is no formula at
 * all: it states `base_percent` and `price_formula: null` ({@link checkLinePrice}).
 * The converse is deliberately NOT asserted: a flat-amount fee is legitimate and
 * prices on a formula like any other line.
 */
export function checkItemPriceFormula(
  item: { type: string; price?: { base_percent?: number | null } | null },
  ctx: z.RefinementCtx,
): void {
  const contract = itemContract(item.type);
  if (!contract || item.price == null) return;
  if (contract.pricing !== "from_total" && item.price.base_percent != null) {
    ctx.addIssue({
      code: "custom",
      path: ["price", "base_percent"],
      message: `A percent-of-total price (base_percent) prices from the document total and is only valid on a transaction_fee`,
    });
  }
}

/**
 * The full per-item contract check — {@link checkItemPriceFormula} plus the
 * `replacement` axis. Attached with `.superRefine` to the ORDER line-item arm,
 * the one item shape whose price carries a `replacement` channel. The direct
 * analogue of `checkMovementContract` in `schemas/transaction.ts`.
 *
 * `required_when_stocked` treats a MISSING `stock_method` as stocked — the
 * conservative reading, and the one the hand-written refine this replaced always
 * enforced. **Both callers now make the field required** (`OrderDocLineItemInner`
 * as of W5, `ComponentObject` from the start), so that branch is unreachable
 * through either one; it is kept because a refinement is not a parse and this
 * function takes a structural bound, not a schema.
 *
 * The `stock_method` requirement is also why the axis does not run on the
 * invoice arm: an invoice line drops `stock_method` and `price.replacement`
 * together, so an absent `stock_method` there means "this shape has no answer",
 * not "unknown" — and running it would reject all 7,076 invoice rentals in prod.
 *
 * ⚠️ **This function takes a STRUCTURAL BOUND, not a schema, so the compiler
 * cannot tell you when a field it reads has been renamed away.** During the
 * dollars→cents migration `price.replacement` became `price.replacement_cents`
 * everywhere; had the bound below not moved with it, `deno check` would have
 * stayed green while `item.price?.replacement` read `undefined` forever — the
 * `forbidden` arm permanently vacuous (a transaction_fee could carry a
 * replacement price) and the `required_when_stocked` arm firing on every
 * stocked rental. Any future rename of a field named here must edit this
 * signature; `tests/common.test.ts` pins both arms against a live shape so a
 * vacuous bound fails rather than passes.
 */
export function checkItemContract(
  item: {
    type: string;
    stock_method?: string | null;
    price?: { base_percent?: number | null; replacement_cents?: number | null } | null;
  },
  ctx: z.RefinementCtx,
): void {
  checkItemPriceFormula(item, ctx);
  const contract = itemContract(item.type);
  if (!contract) return;

  // Deliberately NOT gated on `price` being present: a rental with no price at
  // all cannot state a replacement value either, and the hand-written refine
  // this replaced rejected that case too (`item.price?.replacement_cents != null`).
  // Both callers require `price` outright now, so — as with `stock_method`
  // above — this is defence on a structural bound, not a reachable branch.
  if (
    contract.replacement === "required_when_stocked" &&
    item.stock_method !== "none" && item.price?.replacement_cents == null
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["price", "replacement_cents"],
      message: `price.replacement_cents is required for ${item.type} items`,
    });
  }
  if (contract.replacement === "forbidden" && item.price?.replacement_cents != null) {
    ctx.addIssue({
      code: "custom",
      path: ["price", "replacement_cents"],
      message: `"${item.type}" has no replacement value; price.replacement_cents must be absent`,
    });
  }
}

/**
 * **Invariant (1) of the `zero_priced` campaign: a line flagged `zero_priced`
 * carries no charge.** Owner ruling, 2026-09-07: *"zero priced should prevent a
 * charge"*, restated 2026-09-08 to cover the catalog grain too — the rule holds
 * at EVERY grain, with no exceptions.
 *
 * 🔴 **Nothing used to tie the flag to the amount, and that is precisely how the
 * corpus drifted.** `zero_priced` is applied to a price in exactly one place —
 * `core/src/utils/order-lines.ts`, which zeroed the line's base for a flagged component —
 * which runs client-side, ONCE, at line construction, and the resulting `0` is
 * then stored. Every pricer downstream reads the stored rates and never
 * consults the flag, so once a non-zero amount arrives by any route nothing
 * re-zeroes it. Measured before this refinement existed: **53 order lines across
 * 35 documents** and **65 catalog component entries across 37 products**, both
 * environments, including nine lines carrying $15,318 of charge on an ACTIVE
 * order while its Xero quote correctly excluded them.
 *
 * ⚠️ **PER-ITEM on purpose, unlike invariants (2) and (3).** This rule needs only
 * the item it is given — a flag and an amount on one object — so it is safe on
 * the 29 test sites that parse a line item in isolation. The other two (*a
 * flagged line is a COMPONENT*, *a component STATES the flag*) cannot be
 * expressed here at all, because deciding componenthood requires the sibling
 * array; both live in {@link checkZeroPricedComponents}, the array-level
 * refinement on each grain's `items`.
 *
 * ⚠️ **A flagged line with NO price is fine** and is not reported: absence cannot
 * charge anything, and dividers reach this check with `price: null`.
 *
 * The rule itself is {@link zeroPricedChargeIssue}, which reads all three money
 * measures (a stated total, a rate, `amount_cents`) and reports ONE issue, so
 * this refine and the payable one cannot disagree (api-cloudrun#1598).
 */
export function checkZeroPricedAmount(item: ZeroPricedChargeLike, ctx: z.RefinementCtx): void {
  const issue = zeroPricedChargeIssue(item);
  if (issue !== null) ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
}

/** A line as {@link zeroPricedChargeIssue} reads it: every measure is optional, and absence charges nothing. */
export interface ZeroPricedChargeLike {
  zero_priced?: boolean | null;
  /** A payable line's net (an output of the pricer, stated or rate). */
  amount_cents?: number | null;
  price?: {
    rates?: readonly { rate_key?: string; amount_cents: number }[];
    /** A stated line's gross (ruling 39). */
    stated_cents?: number | null;
  } | null;
}

/** What {@link zeroPricedChargeIssue} reports: the first measure carrying money. */
export interface ZeroPricedChargeIssue {
  path: (string | number)[];
  /** The line key it is about, as a dotted path (a `PriceRefusalField`). */
  field: "price.stated_cents" | "price.rates" | "amount_cents";
  message: string;
}

/**
 * **A `zero_priced` line carries no charge, by ANY of its three money
 * measures** — the one rule, both sides (api-cloudrun#1598; D7 of api-cloudrun's
 * owner-rulings plan). The receivable refine ({@link checkZeroPricedAmount}),
 * the payable one (`zeroPricedMoneyIssues`, `schemas/purchase.ts`) and
 * `priceDocument`'s refusal all ask it, so a line refused by one is refused by
 * all, named the same way.
 *
 * The measures, in the order a line's money is decided: a stated gross
 * (`price.stated_cents`, which governs a line that also keeps rates, core#154),
 * then a non-zero rate, then a non-zero `amount_cents`. A `zero_priced` line
 * keeping a non-zero rate beside a stated `0` is still refused: its rate would
 * price it the moment the total is cleared. `null` when the line is not flagged,
 * or carries nothing.
 */
export function zeroPricedChargeIssue(line: ZeroPricedChargeLike): ZeroPricedChargeIssue | null {
  if (line.zero_priced !== true) return null;
  const fix = "A flagged line carries no charge (api-cloudrun#917); if this line should be charged, clear zero_priced instead.";
  const stated = line.price?.stated_cents ?? null;
  if (stated !== null && stated !== 0) {
    return {
      path: ["price", "stated_cents"],
      field: "price.stated_cents",
      message: `zero_priced is true, so the line states no charge — its price.stated_cents is ${stated}. ${fix}`,
    };
  }
  const rates = line.price?.rates ?? [];
  const i = rates.findIndex((rate) => rate.amount_cents !== 0);
  if (i >= 0) {
    const rate = rates[i];
    return {
      path: ["price", "rates", i, "amount_cents"],
      field: "price.rates",
      message: `zero_priced is true, so every rate must be 0 — "${rate.rate_key ?? i}" is ${rate.amount_cents}. ${fix}`,
    };
  }
  const amount = line.amount_cents ?? null;
  if (amount !== null && amount !== 0) {
    return { path: ["amount_cents"], field: "amount_cents", message: `zero_priced is true, so the line carries no charge — its amount_cents is ${amount}. ${fix}` };
  }
  return null;
}

/**
 * The minimum an item has to expose for the two ARRAY-level `zero_priced`
 * invariants. Structural rather than one of the three stored item unions,
 * because the whole point is that an order item, an invoice item and a
 * fulfillment item answer these questions identically — and `T[]` is invariant,
 * so naming the unions would need a cast per grain to say so.
 */
export interface ZeroPricedItemLike {
  readonly uid: string;
  readonly type: string;
  readonly name?: string;
  readonly path?: readonly string[];
  readonly zero_priced?: boolean | null;
  readonly quantity?: number;
}

/** One violation of either array-level invariant. */
export interface ZeroPricedComponentFinding {
  readonly index: number;
  readonly uid: string;
  readonly name: string;
  readonly parentType: string;
}

/**
 * Resolve an item's structural parent BY PATH — `path.slice(0, -1)` — and answer
 * its type, or `"<root>"` / `"<unresolved>"`.
 *
 * 🔴 **By path, not by uid.** `path.at(-2)` IS the parent's uid, so a uid lookup
 * gets the same answer *unless* one uid appears twice in a document — which it
 * does, in 18% of prod orders (`cfs-items`). Divider uids are per-order UUIDs
 * and line uids are Firestore ids, so the two sets cannot collide and the uid
 * form was never wrong in practice; resolving by path is right by construction
 * instead of right by coincidence.
 */
function parentTypeOf(
  item: ZeroPricedItemLike,
  byPath: ReadonlyMap<string, ZeroPricedItemLike>,
): string {
  const path = item.path ?? [];
  if (path.length < 2) return "<root>";
  return byPath.get(JSON.stringify(path.slice(0, -1)))?.type ?? "<unresolved>";
}

function indexItemsByPath(
  items: readonly ZeroPricedItemLike[],
): ReadonlyMap<string, ZeroPricedItemLike> {
  const byPath = new Map<string, ZeroPricedItemLike>();
  for (const item of items) {
    if (Array.isArray(item.path)) byPath.set(JSON.stringify(item.path), item);
  }
  return byPath;
}

/**
 * **Invariant (2): a line flagged `zero_priced` is a COMPONENT.** Owner ruling
 * 2026-09-07 — the resolved parent must be a LINE, not a divider and not the
 * document root.
 *
 * Exported so `utils/orders.ts` can expose it to templates as
 * `validateZeroPricedComponents` without a second implementation. Returns `[]`
 * when every flagged line is a component.
 */
export function zeroPricedFlaggedNonComponents(
  items: readonly ZeroPricedItemLike[],
): ZeroPricedComponentFinding[] {
  const byPath = indexItemsByPath(items);
  const findings: ZeroPricedComponentFinding[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.zero_priced !== true) continue;
    const parentType = parentTypeOf(item, byPath);
    // A parent resolving to nothing is `validateItemParentage`'s finding, not
    // this one — reporting one defect through two instruments makes a single
    // broken document look like two.
    if (parentType === "<unresolved>") continue;
    if (parentType !== "<root>" && !isDividerItemType(parentType)) continue;
    findings.push({ index: i, uid: item.uid, name: item.name ?? "", parentType });
  }
  return findings;
}

/**
 * **Invariant (3): a COMPONENT states the flag.** The converse of invariant (2),
 * and the reason this pair is one refinement rather than two — `core#100`.
 *
 * 🔴 **An absent value is not "no answer", it is *charged*.**
 * {@link checkZeroPricedAmount} fires only on `=== true` and the zero-priced-first
 * sort groups only on `=== true`, so a component that states nothing has its
 * billing decided by a default. On a kit component, *"included at no charge with
 * its parent"* versus *"billed separately"* is a real distinction and it was
 * being made by omission on 9,213 rows.
 *
 * ⚠️ **`null` fails this, and that is the whole point** — it is what today's
 * writer emits when the catalog says nothing (`comp.zero_priced ?? null` in
 * `utils/order-lines.ts`), so accepting it would leave the defect representable
 * under a different spelling. A non-component line correctly carries `null`; only
 * components are asked.
 *
 * ⭐ **The corpus was emptied before this could land**, exactly as invariant (2)
 * was: api-cloudrun/scripts/backfill-zero-priced-projections.ts (a done one-shot, deleted 2026-11-01; in api-cloudrun's git history) took all three
 * grains to 0 unstated component rows in both projects on 2026-09-10, from 9,213.
 * Ordering a contract behind its corpus is the whole of that pattern.
 */
export function zeroPricedUnstatedComponents(
  items: readonly ZeroPricedItemLike[],
): ZeroPricedComponentFinding[] {
  const byPath = indexItemsByPath(items);
  const findings: ZeroPricedComponentFinding[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (typeof item.zero_priced === "boolean") continue;
    if (!isLineItemType(item.type)) continue;
    const parentType = parentTypeOf(item, byPath);
    if (!isLineItemType(parentType)) continue; // not a component
    findings.push({ index: i, uid: item.uid, name: item.name ?? "", parentType });
  }
  return findings;
}

/**
 * The ARRAY-level `zero_priced` refinement, holding **both directions in one
 * place** — a flagged line is a component, and a component states the flag.
 *
 * 🔴 **It cannot be per-item and it cannot be split.** Deciding componenthood
 * needs the sibling array, so a per-item refinement would red the test sites that
 * parse a line item in isolation for having no siblings — failures with nothing
 * to do with `zero_priced`. And splitting the two directions across a schema
 * refinement and a write-boundary check gives one fact two homes: `core#100`
 * asked for both here because `validateCollection` re-parses every stored
 * document through its Zod schema, so a schema-level rule audits the whole corpus
 * for free where a boundary-only rule is invisible to it.
 *
 * ⚠️ **This runs STRICTLY BEFORE `api-cloudrun/src/lib/validate.ts`'s arm**, which
 * `validateBeforeWrite` reaches only after `safeParse` has succeeded — so that
 * arm's invariant-(2) check is unreachable once this lands, and is dead code
 * rather than a second opinion.
 *
 * Invariant (1) — *a flagged line carries no charge* — stays per-item in
 * {@link checkZeroPricedAmount}, because it needs only the item it is given.
 */
export function checkZeroPricedComponents(
  items: readonly ZeroPricedItemLike[],
  ctx: z.RefinementCtx,
): void {
  for (const f of zeroPricedFlaggedNonComponents(items)) {
    ctx.addIssue({
      code: "custom",
      path: [f.index, "zero_priced"],
      message:
        `zero_priced line "${f.name}" sits under ${f.parentType} — a flagged line must be a COMPONENT ` +
        `of another line, not top-level (api-cloudrun#917).`,
    });
  }
  for (const f of zeroPricedUnstatedComponents(items)) {
    ctx.addIssue({
      code: "custom",
      path: [f.index, "zero_priced"],
      message:
        `component "${f.name}" states no zero_priced — it is a component of a ${f.parentType} line, ` +
        `so it must say whether it is included at no charge. An absent or null value is not "undecided", ` +
        `it resolves to CHARGED (core#100).`,
    });
  }
}

/**
 * **A component line never carries `quantity: 0`** (owner, 2026-09-27; manager#557).
 * The picker lists a `default` component at its catalog quantity, which may be 0,
 * to OFFER it — not to add a line. Persisting that 0 stores a line that is
 * neither ordered nor nothing: a booking grain with no demand, and a
 * `quantity_ordered` of `0` that would then read the same as a KEPT row (a line
 * the order removed while units were still out), which is why the fulfillment's
 * `quantity_ordered: 0` is unambiguous only because of this rule.
 *
 * A component is a line whose parent (by path) is also a line, the same
 * definition {@link zeroPricedUnstatedComponents} uses. A top-level line may
 * legitimately be 0 and is not reported, and a parent that resolves to nothing
 * is `validateItemParentage`'s finding rather than this one.
 *
 * ⚠️ **ORDER only.** A fulfillment carries kept kit ancestors at quantity 0 (the
 * ancestor of a kept component can itself be a component), and an invoice is
 * scoped to what it bills, so neither grain attaches {@link checkZeroQuantityComponents}.
 */
export function zeroQuantityComponents(
  items: readonly ZeroPricedItemLike[],
): ZeroPricedComponentFinding[] {
  const byPath = indexItemsByPath(items);
  const findings: ZeroPricedComponentFinding[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.quantity !== 0) continue;
    if (!isLineItemType(item.type)) continue;
    const parentType = parentTypeOf(item, byPath);
    if (!isLineItemType(parentType)) continue; // not a component
    findings.push({ index: i, uid: item.uid, name: item.name ?? "", parentType });
  }
  return findings;
}

/** {@link zeroQuantityComponents} as an array-level refinement, attached to the order's `items`. */
export function checkZeroQuantityComponents(
  items: readonly ZeroPricedItemLike[],
  ctx: z.RefinementCtx,
): void {
  for (const f of zeroQuantityComponents(items)) {
    ctx.addIssue({
      code: "custom",
      path: [f.index, "quantity"],
      message: `component "${f.name}" of a ${f.parentType} line has quantity 0 — a zero-quantity component ` +
        `is offered in the picker, never stored on an order (manager#557).`,
    });
  }
}

/**
 * **The shape of a line's price: a formula, or a percentage of the document —
 * exactly one** (purchases-as-documents Phase 2 ruling 8).
 *
 * A formula-priced line snapshots `price_formula` (`{ uid, name, basis }`), the
 * `rates` it priced with and the frozen tier `counts`; its money is
 * `priceFromFormula(rates, counts, quantity, discount)`. A percent-of-total line
 * — only a `transaction_fee` ({@link checkItemPriceFormula}) — states
 * `base_percent` instead, a percentage of the document's discounted subtotal at
 * 4dp, and carries no formula, rates or counts: it is priced from the document,
 * not from itself.
 *
 * **Why `base_percent` stays a separate field.** `price.base` once carried two
 * units — dollars per unit, or a percentage of the document — discriminated only
 * by a sibling `formula`, so a reader that skipped the sibling billed a 2.9% card
 * fee as $2.90. The unit lives in the NAME, and a percentage is never a rate row.
 *
 * `requireFormula` is the stored half: a stored line states `price_formula`
 * (non-null exactly when `base_percent` is null). An input price may omit it —
 * the writer resolves it from the product.
 */
export function checkLinePrice(
  price: {
    price_formula?: { uid: string } | null;
    rates?: readonly unknown[];
    counts?: readonly unknown[];
    base_percent?: number | null;
    stated_cents?: number | null;
  } | null | undefined,
  ctx: z.RefinementCtx,
  requireFormula = true,
): void {
  if (price == null) return;
  if (price.base_percent != null) {
    if (price.price_formula != null) {
      ctx.addIssue({
        code: "custom",
        path: ["price_formula"],
        message: "A percent-of-total price (base_percent) carries no price_formula; it prices from the document total",
      });
    }
    for (const key of ["rates", "counts"] as const) {
      if ((price[key]?.length ?? 0) > 0) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `A percent-of-total price (base_percent) carries no ${key}`,
        });
      }
    }
    if (price.stated_cents != null) {
      ctx.addIssue({
        code: "custom",
        path: ["stated_cents"],
        message: "A percent-of-total price (base_percent) states no total; its money is the document's",
      });
    }
    return;
  }
  if (requireFormula && price.price_formula == null) {
    ctx.addIssue({
      code: "custom",
      path: ["price_formula"],
      message: "A line priced from itself names its price_formula; only a percent-of-total fee states none",
    });
  }
}

/**
 * {@link checkLinePrice} on an INPUT price, where the writer resolves the
 * formula's snapshot. An input names its formula ONE way, by the stored
 * `price_formula` snapshot (only its `uid` is read): the `uid_price_formula`
 * alias is retired (ruling 204 R3), so there is no second spelling to agree.
 */
export function checkLinePriceInput(
  price: NonNullable<Parameters<typeof checkLinePrice>[0]> | null | undefined,
  ctx: z.RefinementCtx,
): void {
  if (price == null) return;
  checkLinePrice(price, ctx, false);
}

// `ITEM_CONTRACTS`' totality over `ITEM_TYPES` is enforced by the
// `Readonly<Record<ItemTypeType, ItemContract>>` annotation at its declaration:
// an `ITEM_CONTRACTS_INNER` missing a member fails there. An
// `ItemTypeType extends keyof typeof ITEM_CONTRACTS` guard used to sit here
// claiming to be that check; the annotation fixes `keyof` to the union, so it
// read `T extends T` and could not fail. Verified by planting an unbacked
// `ITEM_TYPES` member: the annotation reddened, `_itemTypeParity` below
// reddened, that guard did not.

// `DOC_LINE_ITEM_TYPES` must be exactly the `kind: "line"` members — checked in
// BOTH directions, so neither adding a line type nor dropping one can drift.
type _LineTypes = {
  [K in ItemTypeType]: typeof ITEM_CONTRACTS_INNER[K]["kind"] extends "line" ? K : never;
}[ItemTypeType];
type _LineParity = [DocLineItemTypeType] extends [_LineTypes]
  ? [_LineTypes] extends [DocLineItemTypeType] ? true : never
  : never;
const _lineParity: _LineParity = true;
void _lineParity;

/**
 * The `pricing: "pre_tax"` members — every type that counts INTO the document
 * subtotal.
 *
 * Derived from {@link ITEM_CONTRACTS} rather than listed. A hand-written copy of
 * this union is exactly the drift the parity assertions above exist to prevent,
 * and `@cfs/core/utils/orders` carried one — `PreTaxLineItem["type"]` was the
 * literal list `"rental" | "sale" | "service" | "surcharge" | "replacement"`,
 * a sixth place to remember when a type is added.
 */
export type PreTaxItemType = {
  [K in ItemTypeType]: typeof ITEM_CONTRACTS_INNER[K]["pricing"] extends "pre_tax" ? K : never;
}[ItemTypeType];

/**
 * The {@link PreTaxItemType} members as a runtime enum — the vocabulary of
 * `Tax.item_types`, i.e. *which line types a tax covers*.
 *
 * 🔑 **`PreTaxItemType`, not {@link DocLineItemTypeType}, and the difference is
 * the whole point.** `transaction_fee` is `pricing: "from_total"`, and
 * `calculateItemTax` **throws** `Item is not priceable` on it. Typing the field
 * at the pre-tax subset makes *"a tax that covers transaction fees"*
 * unrepresentable rather than merely absent from a list, and keeps
 * {@link ITEM_CONTRACTS} the single author of what is priceable. The
 * `destination` / `group` dividers fall out for free.
 *
 * ⚠️ **Written out rather than derived, deliberately** — JSR's npm declaration
 * emit truncates a spread inside an `as const` array (core#43), so a
 * `[...X] as const` here would publish a different, wrong type to the manager
 * only. `_preTaxParity` below is the mechanism that keeps the hand-written list
 * honest, checked in BOTH directions.
 */
export const PRE_TAX_ITEM_TYPES = ["rental", "replacement", "sale", "service", "surcharge"] as const;
/** Zod schema for PreTaxItemType. @see {@link PRE_TAX_ITEM_TYPES} */
export const PreTaxItemTypeEnum: z.ZodType<PreTaxItemType> = z.enum(PRE_TAX_ITEM_TYPES);

type _PreTaxListed = typeof PRE_TAX_ITEM_TYPES[number];
type _PreTaxParity = [_PreTaxListed] extends [PreTaxItemType]
  ? [PreTaxItemType] extends [_PreTaxListed] ? true : never
  : never;
const _preTaxParity: _PreTaxParity = true;
void _preTaxParity;

/**
 * The `pricing: "from_total"` members — priced FROM the document total rather
 * than into it, which is what makes a percent-of-total price (`base_percent`) legal on them.
 */
export type FromTotalItemType = {
  [K in ItemTypeType]: typeof ITEM_CONTRACTS_INNER[K]["pricing"] extends "from_total" ? K : never;
}[ItemTypeType];

/** The `kind: "divider"` members — the structural types that organize an array. */
export type DividerItemType = {
  [K in ItemTypeType]: typeof ITEM_CONTRACTS_INNER[K]["kind"] extends "divider" ? K : never;
}[ItemTypeType];

/**
 * Whether an item type is a billable line rather than a structural divider.
 *
 * The ONE answer to a question that was previously answered by hand in five
 * modules as `type !== "destination" && type !== "group"` — sometimes with
 * `&& type !== "order"` (correct for invoices, where an `order` divider exists)
 * and sometimes with `&& type !== "transaction_fee"`, which is a **different
 * question**: see {@link isFulfillableItemType}.
 *
 * Takes a `string` because callers hold item types from loosely-typed sources.
 * A value outside {@link ITEM_TYPES} has no contract and answers `false`.
 */
export function isLineItemType(type: string): type is DocLineItemTypeType {
  return itemContract(type)?.kind === "line";
}

/** Whether an item type is a structural divider — the complement of {@link isLineItemType}. */
export function isDividerItemType(type: string): type is DividerItemType {
  return itemContract(type)?.kind === "divider";
}

/**
 * Whether a line of this type appears on the fulfillment — the `fulfillable`
 * axis. It is not "picked off a shelf": a `service` line is fulfillable and
 * books nothing (see `productHasLedger` for that question).
 *
 * NOT a synonym for {@link isLineItemType}: `transaction_fee`, `replacement`
 * and `surcharge` are lines and are not fulfillable. Two predicates seven lines
 * apart in `services/fulfillment.ts` drew the fee half of that distinction by
 * hand and read as if they disagreed.
 */
export function isFulfillableItemType(type: string): type is FulfillableItemType {
  return itemContract(type)?.fulfillable === true;
}

/**
 * Line item types a fulfillment carries — the `fulfillable: true` members.
 * `transaction_fee`, `replacement` and `surcharge` are excluded because each is
 * a billing fact with nothing for the warehouse to do: a fee is priced from the
 * total, a replacement is the charge billed when a customer loses something,
 * and a surcharge is a charge on the job. `service` stays, because delivery and
 * labour belong on warehouse paperwork. So this is NOT a narrower spelling of
 * {@link DOC_LINE_ITEM_TYPES} waiting to be collapsed into it; the exclusion IS
 * the contract (api-cloudrun#1369).
 *
 * Lives here rather than in `fulfillment.ts` so the list, the table it must
 * agree with, and the assertion below are one thing to read.
 */
export const FULFILLMENT_LINE_ITEM_TYPES = ["rental", "sale", "service"] as const;
/** @see {@link FULFILLMENT_LINE_ITEM_TYPES} */
export type FulfillableItemType = typeof FULFILLMENT_LINE_ITEM_TYPES[number];

// Same bidirectional parity for the fulfillable axis: adding a fulfillable type
// without listing it, or listing one the table calls unfulfillable, is a compile
// error rather than a divergence discovered in the picker.
type _FulfillableTypes = {
  [K in ItemTypeType]: typeof ITEM_CONTRACTS_INNER[K]["fulfillable"] extends true ? K : never;
}[ItemTypeType];
type _FulfillableParity = [FulfillableItemType] extends [_FulfillableTypes]
  ? [_FulfillableTypes] extends [FulfillableItemType] ? true : never
  : never;
const _fulfillableParity: _FulfillableParity = true;
void _fulfillableParity;

/**
 * Whether an item type may be substituted — the `substitutable` axis.
 *
 * Asked of BOTH sides of a substitution: the line being swapped out (a service
 * or surcharge line has no valid substitute, so offer none) and the product
 * standing in for it (a replacement-type product is never a valid alternate).
 * Takes a `string` so a product's `type` can be passed as-is; a value outside
 * {@link ITEM_TYPES} has no contract and answers `false`.
 */
export function isSubstitutableItemType(type: string): type is SubstitutableItemType {
  return itemContract(type)?.substitutable === true;
}

/**
 * Item / product types that may be substituted, and may substitute — the
 * `substitutable: true` members. The one list behind the API's substitution
 * guard and the manager's substitute and alternate searches.
 */
export const SUBSTITUTABLE_ITEM_TYPES = ["rental", "sale"] as const;
/** @see {@link SUBSTITUTABLE_ITEM_TYPES} */
export type SubstitutableItemType = typeof SUBSTITUTABLE_ITEM_TYPES[number];

// Same bidirectional parity for the substitutable axis.
type _SubstitutableTypes = {
  [K in ItemTypeType]: typeof ITEM_CONTRACTS_INNER[K]["substitutable"] extends true ? K : never;
}[ItemTypeType];
type _SubstitutableParity = [SubstitutableItemType] extends [_SubstitutableTypes]
  ? [_SubstitutableTypes] extends [SubstitutableItemType] ? true : never
  : never;
const _substitutableParity: _SubstitutableParity = true;
void _substitutableParity;

// `ComponentSchema` reuses `checkItemContract`, which is only sound while every
// catalog component type is also an item type — a component that expanded into
// a line with no contract would silently skip the check rather than fail it.
type _ComponentsAreLines = ComponentTypeType extends DocLineItemTypeType ? true : never;
const _componentParity: _ComponentsAreLines = true;
void _componentParity;

const INVOICE_STATUSES = ["draft", "issued", "part_paid", "paid", "credited", "void"] as const;
/**
 * The one billing-document status vocabulary, invoices and supplier bills alike
 * (one-document-model Phase 4). `credited` is `paid` settled wholly by credit.
 */
export type InvoiceStatusType = typeof INVOICE_STATUSES[number];
/** Zod schema for InvoiceStatusType. */
export const InvoiceStatusEnum: z.ZodType<InvoiceStatusType> = z.enum(INVOICE_STATUSES);

/**
 * Credit-note lifecycle.
 *
 * **Deliberately three live states, with no `part_applied`.** The distinction a
 * partial member would draw is already carried by `remaining_credit_cents`, more
 * informatively — and adding it would invert the operator's primary query:
 * *"does this note still have credit I can allocate?"* is exactly
 * `status === "issued"` here, but would become `issued OR part_applied`.
 *
 * Grounded rather than guessed: across all 12 notes in the live tenant
 * (2026-08-01) `RemainingCredit` is either `0.00` or the full total — never in
 * between. Xero has no partial state either; it stays AUTHORISED until the
 * balance reaches zero. Even CN-1015, split across #1751 and #1767, landed both
 * allocations at once.
 *
 * `applied` means **`remaining_credit_cents === 0`, however it got there** — by
 * allocation *or* by cash refund. CN-1013 and CN-1016 are PAID in Xero with a
 * Payment attached and zero allocations, and a cash refund IS a credit note
 * settled by cash rather than by allocation — recorded, since api-cloudrun#1207,
 * as a `refund` settlement naming the note.
 */
export const CREDIT_NOTE_STATUSES = ["draft", "issued", "applied", "void"] as const;
/** Allowed credit-note statuses. */
export type CreditNoteStatusType = typeof CREDIT_NOTE_STATUSES[number];
/** Zod schema for CreditNoteStatusType. */
export const CreditNoteStatusEnum: z.ZodType<CreditNoteStatusType> = z.enum(
  CREDIT_NOTE_STATUSES,
);

/**
 * The supplier credit's statuses — the AR credit note's vocabulary, one list for
 * the credit role on both sides (one-document-model ruling 34, Q1). A refine on
 * `PurchaseCreditSchema` refuses `draft`: a supplier credit is raised by a close
 * or recorded from the supplier, never drafted, today. (The bill is drafted since
 * one-document-model 6e-0d2, rulings 41 and 160.)
 */
export const PURCHASE_CREDIT_STATUSES = ["draft", "issued", "applied", "void"] as const;
/**
 * **The one credit status derivation, both sides** (one-document-model ruling
 * 34, Q1; ruling 103). `void` and `draft` are stated, never derived. Otherwise a
 * credit is `applied` exactly when it holds no remaining credit AND it had some
 * to give: a $0 credit stays `issued`, because `applied` would claim a
 * consumption that never happened — the invoice's rule since api-cloudrun#1169,
 * where a $0 invoice is not `paid` until an operator closes it.
 *
 * Read by both schema refines (the stored status must equal it) and by every
 * writer that moves a credit's balance.
 *
 * @param credit - The credit's stored status (only `void` / `draft` are read)
 * @param remainingCents - Its balance AFTER the write
 * @param totalCents - Its total
 */
export function deriveCreditStatus(
  credit: { status: CreditNoteStatusType },
  remainingCents: number,
  totalCents: number,
): CreditNoteStatusType {
  if (credit.status === "void" || credit.status === "draft") return credit.status;
  return remainingCents === 0 && totalCents > 0 ? "applied" : "issued";
}

/** The fields {@link checkCreditRole} reads: one shape for both credit documents. */
export interface CreditRoleCarrier {
  status: CreditNoteStatusType;
  remaining_credit_cents: number;
  totals: { total_cents: number };
  sources: ReadonlyArray<{ collection: string; uid: string }>;
  query_by_sources: readonly string[];
}

/**
 * **The credit role's one check, for AR credit notes and supplier credits
 * alike** (billing ruling 273). A credit has no `draft` (neither side writes
 * one); its balance lies in `[0, total]`, which also keeps the total
 * non-negative; its status is {@link deriveCreditStatus}'s answer; and
 * `query_by_sources` is `<collection>:<uid>` of each source, in order. Which
 * sources a credit names is each side's own derivation, checked by its schema.
 */
export function checkCreditRole(doc: CreditRoleCarrier, ctx: z.RefinementCtx): void {
  const total = doc.totals.total_cents;
  if (doc.status === "draft") {
    ctx.addIssue({ code: "custom", path: ["status"], message: "a credit has no draft status" });
  }
  if (doc.remaining_credit_cents < 0 || doc.remaining_credit_cents > total) {
    ctx.addIssue({ code: "custom", path: ["remaining_credit_cents"], message: "remaining_credit_cents must lie between 0 and total_cents" });
  }
  const derived = deriveCreditStatus(doc, doc.remaining_credit_cents, total);
  if (doc.status !== derived) {
    ctx.addIssue({ code: "custom", path: ["status"], message: `a credit with this balance is ${derived}, not ${doc.status}` });
  }
  checkSourceKeys(doc, ctx);
}

/** One {@link PURCHASE_CREDIT_STATUSES} member. */
export type PurchaseCreditStatusType = typeof PURCHASE_CREDIT_STATUSES[number];
/** Zod schema for PurchaseCreditStatusType. */
export const PurchaseCreditStatusEnum: z.ZodType<PurchaseCreditStatusType> = z.enum(PURCHASE_CREDIT_STATUSES);

// ── Settlements ──────────────────────────────────────────────────
//
// The vocabulary of the `settlements` journal — the money-side twin of the
// `transactions` movement journal, for receivables AND payables. It lives in
// `schemas/common.ts` rather than in `settlement.ts` because the credit
// documents share the reason enum: one credit allocated across three billing
// documents has ONE reason, denormalized onto each settlement, and authoring it
// three times invites three answers.

/**
 * Five do/undo pairs, ONE vocabulary for both sides (one-document-model ruling 44).
 *
 * The reversal arms are their own **types**, exactly as `MOVEMENT_TYPES` carries
 * `sale` and `sale_return` rather than a second `kind` field. That is what lets
 * the totals be a plain signed fold over *every* row: a do/undo pair nets to
 * zero arithmetically rather than by being filtered out, so a document can do
 * and undo perpetually with correct totals after each append, and there is no
 * liveness derivation to get wrong.
 *
 * - **`payment`** — cash against a billing document: received on an invoice,
 *   sent on a supplier bill (a card purchase is a bill BORN PAID).
 * - **`credit`** — a credit document ALLOCATED to a billing document. It names
 *   both, and draws the credit's balance.
 * - **`void`** — the billing document was annulled, so nothing is owed on it
 *   (api-cloudrun#436). A void used to be a field override, which needed three
 *   carve-outs that between them hid 7 prod invoices whose balance was never
 *   zeroed; as a row the fold produces the 0 on its own.
 * - **`closure`** — an operator closed a $0 billing document (api-cloudrun#1169).
 *   Xero marks every $0 document PAID on issue, so CFS takes the fact from the
 *   operator alone. It moves no money and feeds a COUNT (`counts_into`).
 * - **`refund`** — a credit document's credit paid back in cash, to the
 *   customer or by the supplier (api-cloudrun#1207). It settles the CREDIT and
 *   no billing document.
 *
 * 🔴 **The side is NOT in the type** (ruling 44 overruled the `bill_*` prefixes).
 * It is read off the row's target ref (`billing` / `credit`, `schemas/settlement.ts`)
 * through `SIDE_OF_COLLECTION`. The prefixes existed so a receivable reader
 * testing `type === "payment"` over a collection scan could not read a supplier
 * payment as cash received; what replaces that protection is that every fold
 * and reader takes the SIDE and refuses a row of the other one, and that a
 * target query (`billing.uid ==`) is one-sided by construction, since an
 * invoice and a bill never share an auto-id.
 */
const SETTLEMENT_TYPES = [
  "payment",
  "payment_reversal",
  "credit",
  "credit_reversal",
  "void",
  "void_reversal",
  "closure",
  "closure_reversal",
  "refund",
  "refund_reversal",
] as const;
/** One settlement event's kind. @see {@link SETTLEMENT_CONTRACTS} */
export type SettlementTypeType = typeof SETTLEMENT_TYPES[number];
/** Zod schema for SettlementTypeType. */
export const SettlementTypeEnum: z.ZodType<SettlementTypeType> = z.enum(SETTLEMENT_TYPES);

/**
 * Why a settlement happened — ONE stored vocabulary for both sides, with
 * legality and labels per side in `SIDE_CONTRACTS[side].settlement_reasons`
 * (`schemas/side.ts`, ruling 130). **Closed by design**: it becomes a 16-bit
 * `code` when CFS owns its ledger, and a taxonomy that started as prose cannot
 * be mechanically ported. Widening is additive and free; *re-meaning* a member
 * after history carries it is not — which is why the three direction-only pairs
 * (`payment_received`/`payment_sent`, `invoice_voided`/`bill_voided`,
 * `credit_refunded`/`supplier_refunded`) were merged in the one window that
 * rewrote every row, the direction moving into the per-side labels.
 *
 * **Xero's `Reference` is a description, not a reason — never auto-map from
 * it.** CN-1013 reads *"L&D Refund"* but is economically an adjustment down, and
 * CN-1017 reads *"Tables & Racks"* — which names the items credited while the
 * reason was an early return. The string says *what* was credited; the enum
 * records *why*.
 *
 * `damage_settlement` was drafted and dropped before shipping: if L&D refunds
 * are adjustments, it described nothing. A member that describes nothing is easy
 * to drop *before* history uses it and impossible after.
 */
const SETTLEMENT_REASONS = [
  /** payment — cash received (receivable) or sent (payable). */
  "paid",
  /** credit, receivable — uncollectible, written off (#1301, #1981). */
  "bad_debt",
  /** credit, both sides — a rental or subrent came back early (CN-1015). */
  "early_return",
  /**
   * credit, both sides — the billed amount was corrected after the fact (CN-1013,
   * CN-1016; a supplier correcting a price or quantity). One reason since the W2
   * cutover (billing ruling 279), labelled per side: it replaced
   * `order_adjustment` (receivable) and `supplier_adjustment` (payable).
   */
  "adjustment",
  /** credit, both sides — discretionary. */
  "goodwill",
  /**
   * void — the billing document was annulled, so nothing is owed on it.
   *
   * **Deliberately NOT `source_retracted`.** That member means "the originating
   * system no longer reports it" — the reap. A void is the opposite kind of
   * fact: the document is reported, and reported as annulled.
   */
  "voided",
  /** reversal — the originating system no longer reports it (the reap). */
  "source_retracted",
  /**
   * closure — the document totals $0 and the operator closed it (api-cloudrun#1169).
   * Says WHY a zero-cent row exists at all; a closure on a non-zero document is
   * refused by its refine, so this member cannot describe one.
   */
  "zero_total",
  /**
   * refund — a credit's balance was paid back in cash (api-cloudrun#1207;
   * CN-1013, CN-1016). Not `adjustment`: that says why the CREDIT exists,
   * and the refund row says what happened to its balance.
   */
  "refunded",
  /** any — an operator fixing their own record. */
  "correction",
  /** backfilled receivable history only — never written by new code. */
  "unspecified",
] as const;
/** Why a settlement happened. @see {@link SETTLEMENT_REASONS} */
export type SettlementReasonType = typeof SETTLEMENT_REASONS[number];
/** Zod schema for SettlementReasonType. */
export const SettlementReasonEnum: z.ZodType<SettlementReasonType> = z.enum(SETTLEMENT_REASONS);

/** How one settlement type may be filled. @see {@link SETTLEMENT_CONTRACTS} */
export interface SettlementContract {
  /**
   * Which ROLE of document this type settles (ruling 44): `"billing"` (an
   * invoice or a supplier bill) or `"credit"` (a customer credit note or a
   * supplier credit). The side is NOT here — it is the target ref's collection.
   *
   * A `"billing"` type names `billing` and feeds exactly one of `sums_into` /
   * `counts_into`; a `"credit"` type (`refund`) names `credit`, a `null`
   * `billing`, and feeds no billing total.
   *
   * ⚠️ **Every fold must refuse a row for another role or side, never skip it**:
   * one reaching a fold means a caller read settlements by something other than
   * the document's ref, and silently skipping would hide that.
   */
  settles: "billing" | "credit";
  /**
   * Whether this type spends (or, as a reversal, restores) a credit document's
   * balance: the rows `creditRemainingFromJournal` folds, and the only rows that
   * may name a `credit` ref. `credit`, `refund` and their reversals.
   */
  draws_credit: boolean;
  /**
   * Which Xero object a row of this type may carry the id of, in the row's ONE
   * `xero_id` (ruling 129), or `null` for a CFS event with no Xero counterpart.
   *
   * - `"payment"` — a Xero Payment. ⚠️ On a `bank_transaction` (card) bill the
   *   SPEND is both the bill and its payment, so a born-paid row's id is the
   *   BankTransactionID, the bill's own `xero_id`.
   * - `"credit_note"` — the CREDIT document's CreditNoteID: CFS stores no
   *   AllocationID, deliberately (it is recoverable from the note's
   *   `Allocations[]`), and AR's Xero invoice sync matches allocations by it.
   *
   * A reversal carries **no** id: the reap appends a reverser because Xero
   * stopped reporting a payment, a CFS event whose retracted id is still on the
   * row `reverses` names. A void carries none either: Xero annuls the DOCUMENT,
   * whose own `xero_id` is the linkage.
   */
  xero_object: "payment" | "credit_note" | null;
  /**
   * Which billing total this type feeds — **the storage key, deliberately, not
   * the semantic name**: these literals must keep matching a real field on the
   * billing document's `totals` (an invoice's and a bill's share the keys).
   *
   * ⚠️ **THREE buckets, and a two-way test on this field is wrong.** Both
   * consumers were once written as `=== "amount_paid_cents"` with an implicit
   * `else` meaning "credited", which silently routed every `void` row into
   * `amount_credited_cents`. Any reader must handle all three explicitly.
   */
  sums_into: "amount_paid_cents" | "amount_credited_cents" | "amount_void_cents" | null;
  /**
   * Which document COUNT this type feeds, or `null` for a money type. **On a
   * billing type exactly one of `sums_into` / `counts_into` is non-null; on a
   * credit type both are `null`** — asserted by `tests/settlements.test.ts`.
   *
   * ⭐ **A second axis rather than a fourth `sums_into` member**, because a
   * closure carries `amount_cents: 0`: folded through a cents bucket it would
   * contribute 0 whatever its sign. A count folds the multiplier itself (±1),
   * so close → reopen → close reads 1, 0, 1.
   */
  counts_into: "closure_count" | null;
  /** Whether `reverses` must or must not be set. */
  reverses: "required" | "forbidden";
  /**
   * Whether a row of this type may state `ledger_account`: the chart account
   * the money moved through (paid from on a payable `payment`, into on a
   * receivable one; out of or into on a `refund`). True only where money
   * crosses a bank or a payment account, which is exactly the types whose
   * Xero object is a Payment.
   *
   * A reversal states none: it moves money back through the account of the row
   * it `reverses`, so a second copy could only disagree. An allocation, a void
   * and a closure move no money through any account.
   */
  carries_ledger_account: boolean;
}

/**
 * The per-type settlement contract, one entry per {@link SETTLEMENT_TYPES}
 * member, the same for both sides — a table the schema reads, so a
 * contradiction is reported by the schema instead of restated in every
 * consumer. What the sides word differently (the reasons and the labels) is
 * `SIDE_CONTRACTS[side]`'s.
 */
export const SETTLEMENT_CONTRACTS: Readonly<Record<SettlementTypeType, SettlementContract>> = {
  payment: {
    settles: "billing",
    draws_credit: false,
    xero_object: "payment",
    sums_into: "amount_paid_cents",
    counts_into: null,
    reverses: "forbidden",
    carries_ledger_account: true,
  },
  payment_reversal: {
    settles: "billing",
    draws_credit: false,
    xero_object: null,
    sums_into: "amount_paid_cents",
    counts_into: null,
    reverses: "required",
    carries_ledger_account: false,
  },
  credit: {
    settles: "billing",
    draws_credit: true,
    xero_object: "credit_note",
    sums_into: "amount_credited_cents",
    counts_into: null,
    reverses: "forbidden",
    carries_ledger_account: false,
  },
  credit_reversal: {
    settles: "billing",
    draws_credit: true,
    xero_object: null,
    sums_into: "amount_credited_cents",
    counts_into: null,
    reverses: "required",
    carries_ledger_account: false,
  },
  void: {
    settles: "billing",
    draws_credit: false,
    xero_object: null,
    sums_into: "amount_void_cents",
    counts_into: null,
    reverses: "forbidden",
    carries_ledger_account: false,
  },
  // Un-voiding is a real operation — a Xero void can be reversed by re-issuing,
  // and an operator can void by mistake. Pairing the arm is what keeps
  // `amount_void_cents` a fold rather than a latch.
  void_reversal: {
    settles: "billing",
    draws_credit: false,
    xero_object: null,
    sums_into: "amount_void_cents",
    counts_into: null,
    reverses: "required",
    carries_ledger_account: false,
  },
  // A CFS event with no Xero counterpart: Xero already reads a $0 document PAID.
  closure: {
    settles: "billing",
    draws_credit: false,
    xero_object: null,
    sums_into: null,
    counts_into: "closure_count",
    reverses: "forbidden",
    carries_ledger_account: false,
  },
  // Reopening a closed $0 document so it can be edited again (R2).
  closure_reversal: {
    settles: "billing",
    draws_credit: false,
    xero_object: null,
    sums_into: null,
    counts_into: "closure_count",
    reverses: "required",
    carries_ledger_account: false,
  },
  // A cash refund of a credit's balance. It carries the Xero PaymentID
  // (`ARCREDITPAYMENT` / `APCREDITPAYMENT`): stamped by CFS's push when an
  // operator recorded it, or by the webhook when Xero did; `null` until either
  // lands (ruling 134 is superseded: an operator's refund pushes to Xero).
  refund: {
    settles: "credit",
    draws_credit: true,
    xero_object: "payment",
    sums_into: null,
    counts_into: null,
    reverses: "forbidden",
    carries_ledger_account: true,
  },
  refund_reversal: {
    settles: "credit",
    draws_credit: true,
    xero_object: null,
    sums_into: null,
    counts_into: null,
    reverses: "required",
    carries_ledger_account: false,
  },
};

/**
 * The contract for a settlement `type`, or `undefined` for a value outside
 * {@link SETTLEMENT_TYPES}. Tolerant of a `string` for the same reason
 * {@link itemContract} is — callers hold types from loosely-typed sources.
 */
export function settlementContract(type: string): SettlementContract | undefined {
  return SETTLEMENT_CONTRACTS[type as SettlementTypeType];
}

/**
 * `+1` for a settlement that increases the total it feeds, `-1` for one that
 * reduces it.
 *
 * **Derived from the contract, never declared**, exactly as
 * `getTransactionMultiplier` derives from `places`: a type that must name what
 * it reverses IS a retraction, and one that must not IS an application.
 *
 * **The sign keys on `type`, not on `reason`.** `correction` is genuinely
 * bidirectional, so a reason-keyed sign would have to split it, and every other
 * bidirectional reason after it. Type carries direction, reason carries why.
 */
export function getSettlementMultiplier(type: SettlementTypeType): 1 | -1 {
  return SETTLEMENT_CONTRACTS[type].reverses === "required" ? -1 : 1;
}

// A type list and a contract table are two hand-written lists of the same names;
// this makes a gap between them a compile error rather than a runtime hole —
// the drift core#41 is.
type _SettlementContractsCoverTypes = SettlementTypeType extends keyof typeof SETTLEMENT_CONTRACTS
  ? true
  : never;
const _settlementContractParity: _SettlementContractsCoverTypes = true;
void _settlementContractParity;

// ── Store breakdown (shared by InventoryLedger & StockSummary) ──────

/**
 * What a location is FOR (api-cloudrun#1302, ruling 2).
 *
 * - `storage` — a shelf a product is put away on. A product's default storage
 *   locations (`products[].default`) must be `storage`.
 * - `staging` — a temporary place for an item: the store's arrivals inbox,
 *   a prep area, a loaded vehicle. `store.default_location` (the store's default
 *   staging location) must be `staging`.
 *
 * Declared here, never inferred from the name, and never from `location_type`
 * (prod has no location types). ⚠️ **ABSENT means `storage`**, on this document
 * and on the ledger's copy ({@link StoreBreakdownLocation}`.role`) alike — read it
 * through {@link locationRole}, never as `role === "storage"`, which is false for
 * every location written before the field existed.
 */
export const LOCATION_ROLES = ["storage", "staging"] as const;
/** Zod enum for {@link LOCATION_ROLES}. */
export const LocationRoleEnum: z.ZodType<LocationRoleType> = z.enum(LOCATION_ROLES);
/** A location's role. */
export type LocationRoleType = (typeof LOCATION_ROLES)[number];

/**
 * A location's role, with an absent `role` read as `storage` — the one place
 * that rule is spelled. Takes the document (where `role` is required since
 * api-cloudrun#1302 phase 3) or the ledger's copy (where it may still be absent).
 */
export function locationRole(loc: { role?: LocationRoleType }): LocationRoleType {
  return loc.role ?? "storage";
}


// ── One store/location base (api-cloudrun#1553, staging-per-row D1) ────────
//
// Three documents say "units at locations of stores": the ledger's
// `store_breakdown` (physical supply), a booking's `stores` (plan entries and
// staged claims) and an out-of-service record's `stores` (its flagged units).
// They share a head — the store's id, name and default flag, then its
// quantity and locations; each location's id, name and quantity — and differ
// only in what follows. The head is declared ONCE here and each schema spreads
// it, so the shared nodes are the same instances (and carry the same
// `column`/`label` meta) on all three, while each keeps its own key order: the
// ledger puts `crms_stock_level_id` before `quantity`, which `.extend` (it
// appends) could not express.

/** What every store-location entry starts with: the ledger's, a booking's, an out-of-service record's. */
export interface StoreLocationBase {
  uid_location: string;
  name: string;
  quantity: number;
}

/** What every store entry carries, over its own location type `L`. */
export interface StoreEntryBase<L extends StoreLocationBase> {
  uid_store: string;
  name: string;
  default: boolean;
  quantity: number;
  locations: L[];
}

/** The display name of a store or location entry — one instance, one column. */
const STORE_ENTRY_NAME: z.ZodType<string> = z.string().meta({ column: true });

/** The head every store-location schema spreads first: `uid_location`, `name`. */
export const STORE_LOCATION_HEAD: { uid_location: z.ZodType<string>; name: z.ZodType<string> } = {
  uid_location: FirestoreId,
  name: STORE_ENTRY_NAME,
};

/** The head every store entry schema spreads first: `uid_store`, `name`, `default`. */
export const STORE_ENTRY_HEAD: {
  uid_store: z.ZodType<string>;
  name: z.ZodType<string>;
  default: z.ZodType<boolean>;
} = {
  uid_store: FirestoreId,
  name: STORE_ENTRY_NAME,
  default: z.boolean(),
};

/**
 * A store or location entry's `quantity`, from each document's own leaf (the
 * ledger's `z.number().min(0)`, a booking's or record's `z.int()`), labelled
 * the one way every surface shows it.
 */
export function storeQuantityField<Q extends z.ZodType<number>>(leaf: Q): Q {
  return leaf.meta({ column: true, label: "Quantity" });
}

/** A store entry's `locations`, over its own location schema. */
export function storeLocationsField<L extends StoreLocationBase>(location: z.ZodType<L>): z.ZodType<L[]> {
  return z.array(location).meta({ label: "Location" });
}

/** A single location within a store breakdown entry. */
export interface StoreBreakdownLocation extends StoreLocationBase {
  /**
   * Whether this location is one of THIS product's default storage locations —
   * the per-product copy of `locations/{uid}.products[uid_product].default`.
   * The ledger is per product, so the name already means that (ruling 16).
   * ⚠️ Until api-cloudrun#1302 phase 2 the applier stamped it from the
   * location's copy of the STORE pointer instead, which made every allocator
   * draw from the arrivals inbox first.
   */
  default: boolean;
  max: number | null;
  quantity_out_of_service?: number;
  /**
   * Units at this location at the `staged` custody stage, on EITHER ladder
   * (shelf-free-count D4b, R1b): Σ the staged claims standing here
   * (`stagedClaims`, `utils/journal.ts`) — units prepped for an order, and
   * units received for a purchase and not yet put away — moved only by a line
   * endpoint the fold marks `staged` (`shelfEndpoints`, `utils/movements.ts`).
   * A second exclusion on the shelf base beside {@link quantity_out_of_service}:
   * **free here = `quantity` − `quantity_out_of_service` − `quantity_staged`**
   * (`shelfFree`).
   *
   * - **Named for the custody STAGE, at any location.** A staged unit may stand
   *   on ANY location (an in-place `L → L` prep, a receipt onto a shelf), so the
   *   name says the stage, never the place. Not `quantity_prepped` (wrong for
   *   received units) and not `quantity_claimed` (a flagged unit is a claim too,
   *   with its own field).
   * - **Both ladders count the same way** (S5b): a received unit not yet put
   *   away may not be ready to go out, so it is not free.
   * - **`z.int()`, unlike its sibling.** It is a count of units and was born a
   *   count; `quantity_out_of_service` predates the integral-quantity rule and
   *   keeps its `z.number()` until it is tightened on its own evidence.
   * - **Required** (shelf-free-count E3): the seed stamped every stored
   *   location in the 2026-12-21 cutover, and the fold creates one at `0`. The
   *   2026-12-21 census found it on every location: 415 in prod, 438 in dev, 425 in
   *   the api's `test` database.
   */
  quantity_staged: number;
  /**
   * The location's role, copied like `name`. **Optional permanently**: absent
   * means `storage` (`locationRole`), so no ledger needs a backfill and no
   * reader may test `role === "storage"`.
   */
  role?: LocationRoleType;
}

/** A single store entry in a stock breakdown, containing its locations. */
export interface StoreBreakdownEntry extends StoreEntryBase<StoreBreakdownLocation> {
  crms_stock_level_id: number | null;
}

/**
 * Zod schema for StoreBreakdownLocation.
 *
 * 🔴 **`quantity` is what is ON the shelf, not what is AVAILABLE from it**, and
 * the two stopped being the same number the moment `damaged` became a state
 * rather than a place (`placeKindsForCustodyKey`). A damaged unit is physically
 * present and counted here, and is not available to book. Anything computing
 * availability from a shelf reads `quantity - (quantity_out_of_service ?? 0)`;
 * anything asking "what would I find if I walked to this shelf" reads
 * `quantity`. Fusing them is correct only while nothing is flagged.
 *
 * ⚠️ **`quantity_out_of_service` is OPTIONAL, and that is a release-ordering
 * fact rather than a modelling one.** This is a `z.strictObject` with live
 * readers in another repo on an independent release train, so the field ships
 * optional, the readers pin and deploy, and only then does the writer populate
 * it. `undefined` means "this ledger has not been rebuilt since the field
 * landed", which is why every reader coalesces rather than assuming zero is
 * stored. Tighten to required — if at all — in a later release.
 */
export const StoreBreakdownLocationSchema: z.ZodType<StoreBreakdownLocation> = z.strictObject({
  ...STORE_LOCATION_HEAD,
  quantity: storeQuantityField(z.number().min(0)), // physical shelf count — can't go negative
  default: z.boolean(),
  max: z.number().nullable(),
  // Bounded above by `quantity` — a shelf cannot hold more broken units than
  // units. Not expressed as a refinement here: this node is validated in
  // isolation by `validateBeforeWrite`, and a cross-field rule that only
  // sometimes has both fields in scope reads as enforced while being advisory.
  quantity_out_of_service: z.number().min(0).optional().meta({
    column: true,
    label: "Out Of Service",
  }),
  // Bounded above by `quantity − quantity_out_of_service`, for the same reason
  // as its sibling not expressed here: the api's `assertLedgerNonNegative`
  // owns it.
  quantity_staged: z.int().min(0).meta({
    column: true,
    label: "Staged",
  }),
  // Optional permanently — absent means storage. See the interface note.
  role: LocationRoleEnum.optional(),
});

/** Zod schema for StoreBreakdownEntry. */
export const StoreBreakdownEntrySchema: z.ZodType<StoreBreakdownEntry> = z.strictObject({
  ...STORE_ENTRY_HEAD,
  crms_stock_level_id: z.int().nullable(),
  quantity: storeQuantityField(z.number().min(0)), // Σ of this store's location quantities — can't go negative
  locations: storeLocationsField(StoreBreakdownLocationSchema),
});

// ── Address ─────────────────────────────────────────────────────────

/**
 * Zod schema for Address, nullable.
 *
 * The object carries the `pii: "mask"` tag and every leaf inherits it, so a
 * new field added here is masked by default — the safe direction. The three
 * coarse-geography leaves opt OUT explicitly: a city / state / country cannot
 * identify anyone on their own, they are what makes a sanitized fixture still
 * look like a plausible address, and faking them produces nonsense (the mask
 * transform reads `"United States"` as a person's name and `"IL"` as a city).
 * The identifying parts — `street`, `street2`, `full`, `name`, `postcode`, and
 * the two `Coordinates` — stay masked.
 */
const AddressObject = z.strictObject({
  city: z.string().meta({ pii: "none", column: true, label: "City" }),
  country_name: z.string().meta({ pii: "none" }),
  // The whole-address column. Labelled once here and prefixed by whatever key
  // holds the address, so `destinations[].delivery.address.full` reads "Delivery
  // Address" and `destinations[].collection.address.full` reads "Collection
  // Address" without forking the schema — `.meta()` on the two *legs* clones,
  // this shared node does not.
  full: z.string().meta({ column: true, label: "Address" }),
  name: z.string().max(100),
  postcode: z.string(),
  // Canonicalized to the two-letter USPS code on parse — see `_usState.ts` for
  // why this normalizes rather than validates, and for the caveat that a
  // document-schema transform does NOT rewrite what `validateBeforeWrite`
  // stores.
  region: usState().meta({ pii: "none", column: true, label: "State" }),
  street: z.string(),
  street2: z.string().optional(),
  mapbox_id: z.string().optional(),
  address_coordinates: Coordinates.optional(),
  user_coordinates: Coordinates.optional(),
});

/** See {@link AddressObject}'s docblock above for the masking rule. */
export const Address: z.ZodType<AddressType | null> = AddressObject.nullable().meta({
  pii: "mask",
});

const CoordinatesInput = CoordinatesObject.strip().nullable();

/**
 * {@link Address} for an INPUT schema — unknown keys are stripped, not refused
 * (§ *Document vs input schemas*), at every level, so the two coordinate blocks
 * take their own stripping node. The leaves are the same instances and the
 * object-level `pii: "mask"` is re-applied, because `.meta()` does not survive
 * into a new wrapper.
 */
export const AddressInput: z.ZodType<AddressType | null> = extendChecked(AddressObject, {
  address_coordinates: CoordinatesInput.optional(),
  user_coordinates: CoordinatesInput.optional(),
})
  .strip()
  .nullable()
  .meta({ pii: "mask" });

// ── Organization tree ───────────────────────────────────────────────

/**
 * The three levels of the organization tree, highest first. The order is the rule:
 * a node may hang only under a node of an earlier level ({@link OrgPath}).
 *
 * ⚠️ **`as const` on a tuple is the core#43 construct**: its declaration is not
 * syntactically derivable, so JSR publishes a wrong `.d.ts` unless the type is written
 * out, as it is here.
 */
export const ORG_LEVELS: readonly ["organization", "project", "department"] = [
  "organization",
  "project",
  "department",
] as const;

/** One level of the organization tree. */
export type OrgLevel = typeof ORG_LEVELS[number];

/** One node of an organization's ancestor chain. */
export interface OrgPathNodeType {
  uid: string;
  name: string;
  /**
   * Which level this node is at. Stored because position does not give it: a
   * department may hang directly under an organization, where a project also hangs.
   */
  level: OrgLevel;
}

const orgPathNodeShape = {
  uid: FirestoreId,
  name: z.string().min(1).max(100).meta({ pii: "mask" }),
  level: z.enum(ORG_LEVELS),
};

/**
 * One node of the chain.
 *
 * `name` is REQUIRED and non-empty on every node, matching {@link UidNameRefType}
 * exactly — so `composeOrgName` can never return `""`, and the nine embedded
 * organization snapshots' own `.min(1).max(100)` is satisfied by construction.
 *
 * 🔴 **ONE array of nodes, never two parallel arrays.** A draft of this model
 * had `uid_tree: string[]` + `name_tree: string[]` held in element-for-element
 * alignment. `_dividers.ts` records that api-cloudrun#662, #663 and #664 were
 * each one copy moving without the other in exactly that shape, and the ruling
 * is explicit: *a join by VALUE across two arrays… re-adding either re-opens*
 * all three. A single array of nodes makes index-misalignment
 * **unrepresentable** rather than `superRefine`-checked.
 *
 * It also closes a silent PII hole: `core/tests/pii.test.ts` matches on exact
 * segment equality (`=== "name"`), so a field called `name_tree` would be
 * invisible to it and the customer name would have lost its `pii: "mask"`
 * classification with the gate still green. Inside a node the segment is
 * literally `name`, and the existing gate keeps working.
 *
 * An array of these is {@link OrgPath}, never `z.array(OrgPathNode)`: the rule on the
 * levels lives on the array.
 */
export const OrgPathNode: z.ZodType<OrgPathNodeType> = z.strictObject(orgPathNodeShape);

/** Where a path breaks the rule on its levels, and why. */
export interface OrgPathLevelIssue {
  /** The entry at fault. */
  index: number;
  message: string;
}

/**
 * The first entry of `path` whose level the tree cannot hold, or `null`: the first
 * entry is an organization, and each level comes after the one above it. So a project
 * under a project, anything under a department and a department at the top are all
 * refused, and a path holds at most one entry per level. An empty path has no issue here.
 */
export function orgPathLevelIssue(path: readonly Pick<OrgPathNodeType, "level">[]): OrgPathLevelIssue | null {
  for (const [index, { level }] of path.entries()) {
    if (index === 0) {
      if (level !== "organization") {
        return { index, message: `the first entry of a path is an organization, and this one is a ${level}` };
      }
      continue;
    }
    const above = path[index - 1].level;
    if (ORG_LEVELS.indexOf(level) <= ORG_LEVELS.indexOf(above)) {
      const named = (l: OrgLevel): string => l === "organization" ? "an organization" : `a ${l}`;
      return { index, message: `${named(level)} cannot hang under ${named(above)}` };
    }
  }
  return null;
}

function checkOrgPath(path: OrgPathNodeType[], ctx: z.RefinementCtx): void {
  const issue = orgPathLevelIssue(path);
  if (issue !== null) ctx.addIssue({ code: "custom", path: [issue.index, "level"], message: issue.message });
}

/**
 * **A stored organization path, and the one node every schema holding one uses**: a
 * customer's or a supplier's, root first, the named node last, 1 to 3 entries whose
 * levels {@link orgPathLevelIssue} accepts.
 *
 * ⚠️ It is not a column and carries no label: each key that holds it adds its own
 * `.meta({ column, label })`, or a purchase would head its column "Supplier Organization".
 */
export const OrgPath: z.ZodType<OrgPathNodeType[]> = z.array(OrgPathNode)
  .min(1)
  .max(ORG_LEVELS.length)
  .superRefine(checkOrgPath);

/** {@link OrgPath} for an INPUT: a key an entry does not know is stripped, not refused. */
const OrgPathInput: z.ZodType<OrgPathNodeType[]> = z.array(z.object(orgPathNodeShape))
  .min(1)
  .max(ORG_LEVELS.length)
  .superRefine(checkOrgPath);

// ── Document organization snapshot ──────────────────────────────────

/**
 * **Who a document is with, under the one key `counterparty` on all eight sided
 * documents** (one-document-model ruling 50): a node of the one organization tree,
 * the customer on the receivable side and the supplier on the payable one. Both state
 * `uid` and `path`, so one reader labels either (`composeOrgName(doc.counterparty.path)`).
 *
 * - order, invoice, credit note — {@link DocumentOrganizationSnapshot}, which adds
 *   the customer's Xero contact, tax axes and billing address;
 * - fulfillment — {@link OrgSnapshotCore} alone;
 * - purchase, receipt, bill, supplier credit — {@link SupplierSnapshot}. The Xero
 *   contact is read from the organization when a bill is pushed.
 */
export interface CounterpartySnapshotType {
  uid: string | null;
  path: OrgPathNodeType[];
}

/** The customer snapshot an order, invoice or credit note carries as its `counterparty`. */
export interface DocumentOrganizationSnapshotType extends CounterpartySnapshotType {
  uid: string | null;
  /**
   * The customer's position in the organization tree AT THE MOMENT THIS
   * DOCUMENT WAS WRITTEN — the same `{uid, name, level}[]` the organization
   * document carries.
   *
   * 🔴 **Stored rather than looked up live, and the COST ASYMMETRY is why —
   * not the consumer count.** Dropping an unused field later is the four-step
   * removal: annoying, tractable, mechanical. **A snapshot you did not take
   * cannot be recovered.** Backfilling this a year from now would have to
   * reconstruct the tree *as it was at each document's write time*, and nothing
   * records that.
   *
   * ⭐ **And there is a window that closes.** At migration time the tree is
   * brand new, so *"the tree as it was when this document was written"* equals
   * *"the tree now"* for EVERY historical document — the backfill is exact and
   * free. The moment the first re-parent lands, it stops being either.
   *
   * ⚠️ **The composed `name` beside it is not a substitute.** It freezes the
   * chain TEXTUALLY, which cannot be grouped on, joined on, or parsed back if
   * the delimiter ever changes — the same argument the tree already makes for
   * `path` over a delimited string, one level out. An Org Statement handed to a
   * customer and re-rendered later must resolve the chain it was BUILT from, or
   * a re-parent silently rewrites history on an issued document.
   *
   * Scoped to the three document types that get re-rendered or reported on —
   * orders, invoices and credit notes, which is exactly what this snapshot
   * covers. The light shapes (`bookings`, `out-of-service`, `cards`,
   * `fulfillments`) are operational and short-lived, so a live lookup is fine;
   * the EDGES (`contacts.organizations[]`, `destinations.organizations[]`) store
   * the addressed uid only, which is a separate rule and still holds.
   *
   * ⭐ **REQUIRED as of 2026-09-01 — the contract third of
   * expand/migrate/contract** (core#77), and the direction is the SAFE one.
   * Adding a requirement to a field every stored document already carries
   * strands no reader; it is the mirror image of the removal hazard in the
   * `cfs-release-order` skill (readers stop first, then the writer, then the corpus
   * purge, then the schema contract), and it needs no cross-product deploy
   * order at all.
   *
   * ⚠️ **The precondition is a claim about the CORPUS, so re-measure it rather
   * than reading this line.** The instrument at the time was
   * `api-cloudrun/scripts/audit-organization-snapshot-path.ts`, which reported
   * `missing: 0` / `dangling: 0` over 2,049 chains on BOTH environments
   * immediately before this landed. ⚠️ **That script is DELETED** — its whole job
   * was comparing the stored scalar against `composeOrgName(path)`, and the
   * scalar is gone (api-cloudrun#780). The live instrument for the chain is
   * `api-cloudrun/scripts/audit-denorm-freshness.ts`.
   *
   * 🔴 **And that audit's population is NARROWER than this field's**, which is
   * the thing to know if this ever has to be re-argued. Its first line is
   * `if (!org?.uid) continue;`, so a snapshot naming no organization is skipped
   * — while the schema still parses one. Measured directly across both envs
   * on 2026-09-01: prod 0, dev **155** credit-notes carrying
   * `{uid: null, …}` and no `path`. All 155 are leaked `test-credit-org`
   * fixtures under derived (hex) document ids, so they slip the `test-` prefix
   * safety net; prod holds none and the tightening is unaffected. The lesson is
   * the tree audit's arm-0 lesson again: *an instrument whose population
   * excludes the failure it exists to detect reports clean.*
   */
  path: OrgPathNodeType[];
  crms_id?: number | null;
  /**
   * Level 2 of the jurisdiction precedence — the customer's standing claim,
   * mirrored from {@link Organization.jurisdiction_claim}.
   *
   * ⚠️ **This is the SNAPSHOT half of the pair that replaces `tax_profile`,
   * and it is optional for the same reason `tax_profile` was** — the expand
   * third of expand/migrate/contract. Every snapshot is a `z.strictObject` and
   * every write path validates the whole document, so the old and new schemas
   * have disjoint accepted sets: a required field here rejects every stored
   * document that predates it, and no deploy order closes that window.
   *
   * ⚠️ **Absent and `null` are NOT the same fact during the migration, and
   * that is only true because the BUILDER never emits absent.**
   * {@link buildOrganizationSnapshot} writes `?? null`, so from this publish
   * onward absent can only mean *"this snapshot predates the axes — read
   * `tax_profile`"*, while `null` means *"the customer asserts no
   * jurisdiction"* and asks the next level. `documentTaxContext`
   * (api-cloudrun) is the one place that distinguishes them, and the fallback
   * arm is deleted when the corpus is migrated.
   *
   * The `?? null` is lossless rather than a flattening, and that is measured
   * rather than assumed: on prod 2026-08-21 the 291 organizations split 277
   * `tax_applied` / 11 `tax_exempt` / 3 location profiles, and the axes line up
   * exactly — the same 11 carry `tax_exempt: true`, the same 3 carry a
   * matching `jurisdiction_claim` (Kenwood frankfort, Simeon and Waterloo West
   * rantoul), and the 277 carry NEITHER. So on the organization there is no
   * "unknown" state for `?? null` to destroy: absent already means *asserts
   * nothing*.
   */
  jurisdiction_claim?: JurisdictionType | null;
  /**
   * The customer's exemption, mirrored from {@link Organization.tax_exempt} —
   * the half `tax_profile` welds to jurisdiction and cannot separate.
   *
   * ⚠️ **Sticky from either side**: `org.tax_exempt || doc.tax_exempt === true`,
   * never `doc ?? org`. A `false` on the document must not un-exempt an exempt
   * customer.
   */
  tax_exempt?: boolean;
  xero_id: string | null;
  billing_address?: AddressType | null;
}

/**
 * The one invariant a snapshot can check reading **ITSELF and nothing else**:
 * the chain's last node IS the organization the snapshot names.
 *
 * 🔴 **{@link Organization} has enforced this since the tree shipped
 * (invariant 1); the SNAPSHOT never has, and the gap was live for four days.**
 * Prod order #1010 carried `organization.uid` naming CRMS member 547 beside a
 * frozen `path` describing member 552's tree, and it parsed, wrote and audited
 * clean the whole time — because `uid` and `path` were two independent fields
 * and nothing compared them (api-cloudrun#775, closed 2026-09-01 once CRMS was
 * corrected and the member webhook converged the document).
 *
 * ⭐ **Direct, not a fixed point.** It is the same argument the four
 * one-document organization invariants make: the rest of this campaign's
 * guarding compares a stored value against `composeOrgName(path)`, which is
 * defined in terms of `path` and can only ever agree with it. This arm consults
 * `uid`, which the chain does not produce.
 *
 * ⚠️ **Tightened AFTER the repair, never before.** While #1010 was live this
 * refinement would have made a `committed` order unwritable — including by the
 * webhook that fixed it. It is free today because `path.at(-1).uid === uid`
 * holds on all 2,050 prod snapshots (measured 2026-09-01), and it stops being
 * free the moment another backfill reintroduces the class, which is the whole
 * reason to spend it now.
 *
 * ⚠️ **`uid: null` is exempt, and that is not a loophole.** The field is
 * `.nullable()` — a snapshot naming no organization has no id for the leaf to
 * equal, and dev holds 155 such credit-notes (leaked `test-credit-org`
 * fixtures under hex ids, api-cloudrun#774). Prod holds none.
 */
function checkDocumentOrganizationSnapshot(
  doc: CounterpartySnapshotType,
  ctx: z.RefinementCtx,
): void {
  const path = doc.path;
  if (doc.uid === null || !Array.isArray(path) || path.length === 0) return;
  const leaf = path[path.length - 1];
  if (leaf?.uid !== doc.uid) {
    ctx.addIssue({
      code: "custom",
      path: ["path", path.length - 1, "uid"],
      message:
        `the frozen chain must END at the counterparty it names: path.at(-1).uid must equal uid (${doc.uid}), got ${leaf?.uid}`,
    });
  }
}

/**
 * The organization chain the document's ORDER was written against, copied
 * verbatim. Shared by `bookings`, `fulfillments`, `out-of-service` and `cards` —
 * population A1 of api-cloudrun#782.
 *
 * ⭐ **REQUIRED as of the contract step, and `name` is gone from these blocks.**
 * `composeOrgName(path)` is now the only way to get a customer label off one of
 * these documents. The corpus was backfilled first (9,214 prod documents), so
 * adding the requirement strands nothing.
 *
 * ⚠️ **`z.strictObject` makes *required* and *deleted* DISJOINT accepted sets**,
 * so a stored document still carrying `name` is unwritable against this schema
 * until it is purged. That window is deliberate and was authorised; the purge
 * runs immediately after the deploy.
 *
 * ⭐ **It is the ORDER's chain, not the ORGANIZATION's, and that is the whole
 * point.** `api-cloudrun/scripts/audit-denorm-freshness.ts` carries these as
 * `rule: null, fails: true` on the ruling
 * `api-cloudrun/scripts/repair-order-organization-snapshots.ts` settled: *an
 * order-derived organization snapshot follows its order, ALWAYS.* Copying the
 * chain preserves that by construction. Composing live from the organization
 * would break it — a terminal order's booking would show a name its own order
 * does not carry, which is this campaign's own defect class one document over.
 *
 * ⚠️ **This is why A1 takes `path` and NOT `uid` alone.** `uid` alone is right
 * for the org-sourced edges (`contacts.organizations[]`,
 * `destinations.organizations[]`), where it genuinely deletes the cascade. Here
 * the cascade exists because the ORDER changes, so `uid` alone would keep the
 * cascade AND force every reader to join — strictly worse than either
 * alternative.
 *
 * ⭐ **The `column` meta moved here from `name`, which no longer exists.**
 *
 * ⭐ **`OrgPathNode.name` carries `pii: "mask"`, so the fixture sanitizer keeps
 * masking through the move.** Worth stating because the walker masks by SCHEMA
 * META — deleting a `pii: "mask"` field silently stops masking that path, which
 * is how a real organization name leaked raw during population B.
 */
export const OrderDerivedOrgPath: z.ZodType<OrgPathNodeType[]> = OrgPath.meta({ column: true, label: "Organization" });

/**
 * The two keys EVERY organization snapshot carries, each declared exactly once —
 * the organization's id and the order's chain.
 *
 * {@link DocumentOrganizationSnapshot} (orders, invoices, credit notes)
 * spreads it and adds the account and tax axes; the fulfillment and card
 * snapshots are it exactly; the booking and out-of-service ones add `crms_id`.
 * Until this existed each re-declared the pair, and the document snapshot
 * declared its own `path` — a second node structurally identical to
 * {@link OrderDerivedOrgPath}, which `z.globalRegistry` (keyed on the INSTANCE)
 * treats as unrelated. So "the fulfillment's organization is a subset of the
 * order's" held by coincidence of two literals rather than by declaration.
 *
 * ⚠️ It is the subset the diff relies on, not the merge: `classifySharedFields`
 * records an atom's shared keys and `computeDocumentDiffs` compares over them,
 * so a key only the order can carry is never a difference. Instance identity
 * of every member's `uid`/`path` with these nodes is asserted in
 * `tests/org-snapshot-parity.test.ts` — a spread cannot see a member that
 * shadows one of them.
 */
export const OrgSnapshotCore: {
  uid: z.ZodType<string | null>;
  path: z.ZodType<OrgPathNodeType[]>;
} = {
  uid: FirestoreId.nullable(),
  path: OrderDerivedOrgPath,
};

/**
 * The customer-organization snapshot embedded on an order, an invoice and a
 * credit note.
 *
 * **One schema, because four hand-maintained near-identical literals is what
 * caused api-cloudrun#486.** The order's copy was one field short of the
 * invoice's — it carried no `tax_profile` — so nothing on the order write path
 * could see that a customer was tax-exempt, and `repriceOrderItemsForProfile`
 * passed a hardcoded `"tax_applied"` into `materializeDocumentTax` because
 * there was nothing else to pass. A tax-exempt customer's *invoices* were
 * untaxed and their *orders* were taxed, and only CRMS stamping
 * `order.tax_profile` from the opportunity header hid it.
 *
 * ⚠️ **Sharing the schema pins WHERE the snapshot is built, not WHAT it holds**
 * — the Ratchet-G lesson in the `cfs-money` skill (`cfs-skills` plugin),
 * where a single allowed renderer of the money `_str` mirror was singular and
 * wrong for five months.
 * The value assertion that sits beside this is api-cloudrun's writer-parity
 * test: one order created natively and one created through the CRMS opportunity
 * path, same commercial facts, must produce byte-identical `organization`
 * blocks.
 *
 * The two fields where the three schemas disagreed take the **union**, not
 * either side: merging to one alone retroactively makes existing documents of
 * the other unwritable.
 *
 * - `billing_address` — the order had it `.optional()`, the invoice and credit
 *   note required (and prod invoices store an explicit `null`). {@link Address}
 *   is already `.nullable()`, so `.optional()` is the union of the three.
 * - `name` — the order bounded it `[1, 100]`, the other two did not. Bounded
 *   wins here and is *not* a tightening in practice: every snapshot is copied
 *   from `Organization.name`, which carries the same bounds, and prod holds no
 *   invoice or credit note with an empty one (measured 2026-08-11).
 */
export const DocumentOrganizationSnapshot: z.ZodType<DocumentOrganizationSnapshotType> = z
  .strictObject({
    // `uid` and `path` — see `OrgSnapshotCore`. Spread FIRST so the key order,
    // and so the Firestore column order, is the one this literal always had.
    ...OrgSnapshotCore,
    // `name` was DELETED here — the contract third of its removal
    // (api-cloudrun#782, api-cloudrun#780).
    // It was the composed label stored beside the `path` it composes from, so
    // the two could disagree and a rename cascade existed to stop them; every
    // reader in all four repos now calls `composeOrgName(path)`.
    //
    // ⭐ **Three steps, not two, and the middle one is what made this safe.**
    // Every order/invoice write validates the FULL document and this is a
    // `z.strictObject`, so *required* and *deleted* have DISJOINT accepted sets:
    // delete-then-purge makes every stored document unwritable, purge-then-delete
    // makes every purged one unwritable by the build still deployed. Optional
    // (`beta.306`) → stop the writer → empty storage → delete. Same dance
    // `tax_profile` and `path` each ran on this schema.
    //
    // ⚠️ **The corpus was emptied FIRST, in both environments** — prod 2,052 and
    // dev 2,223 documents re-scanned to 0 on 2026-09-02 — and nothing has minted
    // the field since `beta.306`. A stored document carrying it now fails this
    // parse, which is the point.
    // ⚠️ `path` carries `column: true` (on `OrderDerivedOrgPath`, the node it now
    // shares) so the FIRESTORE-side table has something to lead with
    // now that the composed scalar is gone — the same swap `OrganizationSchema`
    // made at api-cloudrun#709. A Firestore reader holds the chain and composes
    // for itself; the composed label survives only on the Typesense side, where
    // `TYPESENSE_ROLLUP_COLUMNS` declares it.
    crms_id: z.int().nullable().optional(),
    // REQUIRED as of api-cloudrun#489 — the contract third of
    // expand/migrate/contract, and the reason it took three steps is worth
    // keeping: it could not land required in the publish that started writing
    // it. Every write path validates the FULL document (`validatedSet` inside
    // `runInstrumentedTransaction`) and every one of these snapshots is a
    // `z.strictObject`, so the two schema versions have disjoint accepted sets —
    // the old one REJECTS a document carrying `tax_profile`, a required new one
    // REJECTS the 981 prod orders that lacked it. No deploy order avoids a
    // window of failing order writes, including the CRMS opportunity webhook,
    // whose failures are silent drops.
    //
    // Gate, re-measured immediately before this landed (2026-08-11):
    // `audit-order-tax-snapshot.ts` category A = 0 in BOTH environments — prod
    // 0 of 984, dev 0 of 984 after a re-run of the backfill, which had been
    // clobbered back to 2 by the prod→dev mirror.
    // `tax_profile` was DELETED here — api-cloudrun#596 item 3's contract third,
    // applied to prod (2,317 documents) and dev on 2026-08-22. The three steps
    // were forced, not ceremonial: every write validates the FULL document and
    // this is a `z.strictObject`, so a schema that has dropped the key REJECTS
    // every stored document still carrying it. Optional → empty storage →
    // delete. (#489 made the same field REQUIRED by the mirror-image dance, and
    // its comment is the reason this one was safe.)
    // The pair that RETIRES `tax_profile` (api-cloudrun#596 item 1). Optional
    // through the expand step, for the disjoint-accepted-sets reason above —
    // the same three-step dance `tax_profile` itself needed, and the reason
    // this schema's own history is worth keeping in view.
    jurisdiction_claim: JurisdictionEnum.nullable().optional().meta({
      column: true,
      label: "Jurisdiction Claim",
    }),
    tax_exempt: z.boolean().optional().meta({ column: true, label: "Tax Exempt" }),
    // `xero: true`: the quote and invoice bodies' `Contact` (F16).
    xero_id: XeroId.nullable().meta({ xero: true }),
    billing_address: Address.optional(),
  })
  .superRefine(checkDocumentOrganizationSnapshot)
  .meta({ label: "Organization" });

/**
 * The organization a payable document, movement, unit, card, out-of-service record or
 * product cost rule names as its supplier: `uid` and the path that ends at it, at any
 * level. The payable half of {@link CounterpartySnapshotType}, without the customer's
 * Xero contact, tax axes and billing address: a purchase has no use for them, and a bill
 * reads the contact from the organization when it is pushed.
 *
 * A rename reaches it on an open payable document and never on a finished one or a
 * movement (`update-org:name-to-purchases`, `schemas/propagation/organizations.ts`).
 */
export interface SupplierSnapshotType extends CounterpartySnapshotType {
  uid: string;
}

const supplierSnapshotUid = {
  // `xero: true`: a bill's push sends its supplier's contact, so a bill moved to
  // another supplier is out of step with Xero. Only the bill's projection reads it.
  // ⚠️ Tagged here and never on `OrgSnapshotCore.uid`, which every order and invoice
  // shares: a tag there would change all of their Xero hashes.
  uid: FirestoreId.meta({ xero: true }),
};

/** Zod schema for {@link SupplierSnapshotType}. The key that holds it names the column. */
export const SupplierSnapshot: z.ZodType<SupplierSnapshotType> = z
  .strictObject({ ...supplierSnapshotUid, path: OrgPath.meta({ column: true }) })
  .superRefine(checkDocumentOrganizationSnapshot)
  .meta({ label: "Supplier" });

/** {@link SupplierSnapshot} for an INPUT: unknown keys are stripped, not refused. */
export const SupplierSnapshotInput: z.ZodType<SupplierSnapshotType> = z
  .object({ ...supplierSnapshotUid, path: OrgPathInput })
  .superRefine(checkDocumentOrganizationSnapshot);

/**
 * An organization, project or department as a {@link SupplierSnapshot}. It takes the
 * node's own `path`, as `buildOrganizationSnapshot` does for a customer, so each entry
 * keeps the level it states.
 */
export function buildSupplierSnapshot(
  node: { uid: string; path: readonly OrgPathNodeType[] },
): SupplierSnapshotType {
  return { uid: node.uid, path: node.path.map(({ uid, name, level }) => ({ uid, name, level })) };
}

// `DEFAULT_TAX_PROFILE` was DELETED here (api-cloudrun#596 item 3). It was the
// profile to assume when no organization profile was in hand — a default that
// existed because the enum had no way to say "this customer asserts nothing"
// other than by naming the ordinary case. The axes say it directly: an absent
// `jurisdiction_claim` IS "asks the next level", and an absent `tax_exempt` IS
// "not exempt", so there is no default left to centralise.
