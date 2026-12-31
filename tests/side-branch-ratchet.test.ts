/**
 * The side-branch ratchet, widened (custody-unification C9, P1; billing ruling 280).
 *
 * `tests/billing-fold-coverage.test.ts` holds all of `src/` to ZERO comparisons
 * against the side itself (`side === "payable"`). A branch between the sides can
 * hide behind every other discriminator that names one side, so this file counts
 * them, per file, and the counts only FALL:
 *
 * - **kind** — a document kind literal (`doc.kind === "purchase"`);
 * - **collection** — a side's collection literal (`s.collection === "purchases"`);
 * - **xero** — a Xero document type literal (`Type === "ACCPAY"`);
 * - **ladder** — a custody ladder literal (`ladder === "inbound"`);
 * - **side_default** — a side supplied by default (`ctx.side ?? "receivable"`):
 *   a caller that states nothing gets one side's answer;
 * - **side_predicate** — a call of an exported predicate whose name answers for
 *   one side's document or ladder (`isInboundLive(…)`, `isPurchaseCard(…)`). The
 *   set is DERIVED from the exports by name, so a new one is counted on arrival.
 *
 * Many hits are legitimate — a movement finding its purchase among its
 * `sources` is a lookup, not a branch between the sides. The ratchet does not
 * judge them; it makes a NEW one a decision. Add a difference between the sides
 * as a table entry (`SIDE_CONTRACTS`, a `Sided` cell, `CUSTODY_LADDERS`); if a
 * new hit is a lookup, raise that file's count in the same commit and say why
 * in the message. Remove one, lower the count.
 *
 * Comment lines are skipped: prose about a branch is not a branch.
 */
import { assert, assertEquals } from "@std/assert";

const SRC_DIR = new URL("../src/", import.meta.url);
const COMMENT_LINE_RE = /^\s*(?:\/\/|\*|\/\*)/;

const DOC_KINDS = "order|fulfillment|invoice|credit_note|purchase|receipt|bill|purchase_bill|purchase_credit";
const SIDE_COLLECTIONS =
  // `bookings` is not here: since W2 C13 it holds BOTH ladders' bookings (ruling
  // 233), so naming it is a lookup, never a side branch. `bookings-inbound` retired.
  "orders|fulfillments|invoices|credit-notes|purchases|purchase-receipts|purchase-bills|purchase-credits";
const XERO_TYPES = "ACCREC|ACCPAY|ACCRECCREDIT|ACCPAYCREDIT";
const LADDERS = "outbound|inbound";

/** A comparison with one of `literals`, either way round. */
function comparison(literals: string, subject = ""): RegExp {
  return new RegExp(
    `${subject}\\s*[!=]==?\\s*"(?:${literals})"(?![\\w-])|(?<![\\w-])"(?:${literals})"\\s*[!=]==?${subject ? `\\s*[\\w.?]*${subject}` : ""}`,
  );
}

/** The discriminators, by name. `side_predicate` is built from the live exports. */
export const DISCRIMINATORS: Readonly<Record<Exclude<Discriminator, "side_predicate">, RegExp>> = {
  kind: comparison(DOC_KINDS, "\\bkind\\b"),
  collection: comparison(SIDE_COLLECTIONS),
  xero: comparison(XERO_TYPES),
  ladder: comparison(LADDERS, "\\b\\w*ladder\\b"),
  side_default: /\?\?\s*"(?:receivable|payable)"/,
};

export type Discriminator = "kind" | "collection" | "xero" | "ladder" | "side_default" | "side_predicate";

/** An exported predicate whose name answers for one side's document or for one ladder. */
const SIDE_PREDICATE_NAME_RE =
  /^export function (is(?:(?:Inbound|Outbound|Purchase|Order|Invoice|Receipt|Bill|Payable|Receivable)(?=[A-Z])|Fulfill)\w*)\s*[<(]/;

async function srcFiles(dir = SRC_DIR, rel = "src"): Promise<[string, string][]> {
  const out: [string, string][] = [];
  for await (const e of Deno.readDir(dir)) {
    const path = `${rel}/${e.name}`;
    if (e.isDirectory) out.push(...await srcFiles(new URL(`${e.name}/`, dir), path));
    else if (e.name.endsWith(".ts")) out.push([path, await Deno.readTextFile(new URL(e.name, dir))]);
  }
  return out;
}

/** The exported side predicates, read off `files`. */
export function sidePredicates(files: readonly [string, string][]): string[] {
  const names = new Set<string>();
  for (const [, content] of files) {
    for (const line of content.split("\n")) {
      const m = SIDE_PREDICATE_NAME_RE.exec(line);
      if (m) names.add(m[1]);
    }
  }
  return [...names].sort();
}

/** `file:discriminator → count` over the code lines of `files`. */
export function countHits(files: readonly [string, string][], predicates: readonly string[]): Record<string, number> {
  const res: [string, RegExp][] = Object.entries(DISCRIMINATORS);
  const call = predicates.length === 0 ? null : new RegExp(`(?<![\\w.])(?:${predicates.join("|")})\\s*\\(`, "g");
  const out: Record<string, number> = {};
  const bump = (k: string, n = 1) => (out[k] = (out[k] ?? 0) + n);
  for (const [file, content] of files) {
    for (const line of content.split("\n")) {
      if (COMMENT_LINE_RE.test(line)) continue;
      for (const [name, re] of res) if (re.test(line)) bump(`${file}:${name}`);
      if (call && !/^\s*export function /.test(line)) {
        const n = line.match(call)?.length ?? 0;
        if (n > 0) bump(`${file}:side_predicate`, n);
      }
    }
  }
  return out;
}

/**
 * The measured counts (2026-11-30, core C9; lowered at W2 C13, when `bookings`
 * stopped being one side's collection). They only FALL. Keyed
 * `file:discriminator`; a file absent here holds none.
 */
const BASELINE: Readonly<Record<string, number>> = {
  "src/schemas/card.ts:side_predicate": 1,
  "src/schemas/movement-kinds.ts:collection": 1,
  "src/schemas/order.ts:side_predicate": 1,
  "src/schemas/propagation/organizations.ts:collection": 1,
  "src/schemas/purchase-bill.ts:collection": 1,
  "src/schemas/purchase-bill.ts:side_predicate": 4,
  "src/schemas/purchase.ts:side_predicate": 1,
  "src/schemas/reporting.ts:kind": 1,
  "src/schemas/transaction.ts:collection": 1,
  "src/schemas/transaction.ts:ladder": 1,
  "src/utils/billing-remainder.ts:side_predicate": 1,
  // `isPurchaseCard(` in `cardFilesRecord`: which record a card was made from, a lookup.
  "src/utils/cards.ts:side_predicate": 1,
  "src/utils/custody.ts:ladder": 1,
  "src/utils/fulfillment-items.ts:side_predicate": 2,
  "src/utils/item-rules.ts:collection": 1,
  "src/utils/movements.ts:ladder": 1,
  "src/utils/order-edit-delta.ts:side_predicate": 2,
  "src/utils/pick-sheet-fold.ts:kind": 1,
  "src/utils/purchase-documents.ts:side_predicate": 8,
  // twin-module-collapse 4f: `isPurchaseLine(` in the kit-header guard, moved from
  // api `src/lib/purchaseReceiptSync.ts` (its count falls there at the pin bump),
  // and declared as `KEPT_SEPARATE.kit_header_books_nothing`.
  "src/utils/purchase-edit-delta.ts:side_predicate": 1,
  "src/utils/purchases.ts:side_predicate": 1,
"src/schemas/card.ts:collection": 2,
};

Deno.test("side-branch ratchet: the side predicates are derived from the exports, and there are some", async () => {
  const preds = sidePredicates(await srcFiles());
  for (const p of ["isInboundBookingClosed", "isFulfillableItemType", "isPurchaseCard"]) {
    assert(preds.includes(p), `${p} is not read as a side predicate; the name rule moved: ${preds.join(", ")}`);
  }
  // A ROLE is not a side: billable / billing name what a document does, on both sides.
  for (const p of ["isBillableOutOfService", "isBillingSettlement"]) {
    assert(!preds.includes(p), `${p} names a role, not a side, and is read as a side predicate`);
  }
});

Deno.test("side-branch ratchet: discriminator counts per file only FALL", async () => {
  const files = await srcFiles();
  assert(files.length > 100, `the src/ walk reached only ${files.length} files`);
  const live = countHits(files, sidePredicates(files));
  const keys = [...new Set([...Object.keys(live), ...Object.keys(BASELINE)])].sort();
  const grew = keys.filter((k) => (live[k] ?? 0) > (BASELINE[k] ?? 0)).map((k) => `  + ${k}: ${BASELINE[k] ?? 0} → ${live[k]}`);
  const fell = keys.filter((k) => (live[k] ?? 0) < (BASELINE[k] ?? 0)).map((k) => `  - ${k}: ${BASELINE[k]} → ${live[k] ?? 0}`);
  assertEquals(
    grew.join("\n"),
    "",
    "A new branch on a discriminator that names one side (custody C9, billing ruling 280). Make a " +
      "difference between the sides a table entry (`SIDE_CONTRACTS`, a `Sided` cell, `CUSTODY_LADDERS`). " +
      "If the hit is a lookup rather than a branch, raise the count here and say why in the commit:\n",
  );
  assertEquals(fell.join("\n"), "", "A count fell: lower BASELINE to match, so it cannot creep back up:\n");
});

Deno.test("side-branch ratchet: each discriminator bites, and comments are skipped (non-vacuity)", () => {
  const planted: [string, string][] = [[
    "f.ts",
    [
      'if (doc.kind === "purchase") x();',
      'const p = sources.filter((s) => s.collection === "purchases");',
      'if (inv.Type !== "ACCPAY") y();',
      'if (ladder === "inbound") z();',
      'const s = ctx.side ?? "receivable";',
      "if (isInboundLive(t, k)) w();",
      ' * if (doc.kind === "purchase") — prose',
      "// isInboundLive(t, k)",
      "export function isInboundLive(t, k) {",
    ].join("\n"),
  ]];
  assertEquals(countHits(planted, ["isInboundLive"]), {
    "f.ts:kind": 1,
    "f.ts:collection": 1,
    "f.ts:xero": 1,
    "f.ts:ladder": 1,
    "f.ts:side_default": 1,
    "f.ts:side_predicate": 1,
  });
  // Not branches: a table read, an item TYPE, a reason literal, a longer collection name.
  const clean: [string, string][] = [[
    "g.ts",
    [
      "SIDE_CONTRACTS[side].custody_ladder",
      '.filter((it) => it.type === "order")',
      'if (x.collection === "purchase-receipts-archive") q();',
      'const k = { kind: "purchase" };',
    ].join("\n"),
  ]];
  assertEquals(countHits(clean, ["isInboundLive"]), {});
});
