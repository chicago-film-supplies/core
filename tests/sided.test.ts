/**
 * The `Sided` helper (`schemas/sided.ts`, custody-unification P1, billing ruling
 * 280): its resolvers, the pins that the tables moved onto it answer exactly what
 * they answered before, ONE shrink-only baseline over every one-sided and gap
 * key, and the ratchet on bare per-side `Record`s.
 */
import { assert, assertEquals } from "@std/assert";
import {
  BILLING_ROW_CELLS,
  DOCUMENT_ACTION_IDS,
  INITIATOR_DERIVATION,
  KEPT_SEPARATE,
  KEPT_SEPARATE_IDS,
  SETTLEMENT_REASON_CELLS,
  SIDE_CONTRACTS,
  type SidedCell,
  sidedBaselineKeys,
  sidedValue,
  sidedView,
  SIDES,
} from "../src/schemas/mod.ts";
import { ACTION_GAPS, ACTION_OFFER_CELLS, SIDE_ONLY_ACTIONS, sideOffers } from "../src/utils/document-actions.ts";
import { RETURN_NETS_REMAINDER } from "../src/utils/quantityAccounting.ts";

/**
 * Today's answers, captured from the pre-`Sided` functions (core `fa4c8e8e`)
 * before they moved: every `side:role:action` `sideOffers` granted, and both
 * sides' `settlement_reasons`. Never regenerate it from the new code.
 *
 * One deliberate edit, by hand: the W2 cutover's billing ruling 279 merged
 * `order_adjustment` / `supplier_adjustment` into `adjustment` (labelled per
 * side) and made `early_return` and `goodwill` legal on a supplier credit, so
 * the two `credit` entries state those answers. C20 (2026-12-06) added
 * `payable:initiator:create_replacement_billing`: its gap is closed
 * (api-cloudrun#1584). C20b added `payable:billing:edit_counterparty` (ruling 50).
 * 2026-12-11 added `edit_items` on both initiators (`INITIATOR_FIELD_FREEZE`).
 */
const BASELINE: {
  offers: string[];
  settlement_reasons: Record<string, Record<string, Record<string, string>>>;
} = JSON.parse(await Deno.readTextFile(new URL("./fixtures/sided-baseline.json", import.meta.url)));

// ── the resolvers ────────────────────────────────────────────────────

Deno.test("sidedValue: same answers both sides, differ answers each, only answers one", () => {
  const same: SidedCell<number> = { same: 1 };
  const differ: SidedCell<number> = { receivable: 1, payable: 2, kind: "business", reason: "r" };
  const only: SidedCell<number> = { only: "payable", value: 3, kind: "gap", reason: "r", removed_by: "x" };
  assertEquals(SIDES.map((s) => sidedValue(same, s)), [1, 1]);
  assertEquals(SIDES.map((s) => sidedValue(differ, s)), [1, 2]);
  assertEquals(SIDES.map((s) => sidedValue(only, s)), [undefined, 3]);
  assertEquals(sidedView({ a: same, b: differ, c: only }), { receivable: { a: 1, b: 1 }, payable: { a: 1, b: 2, c: 3 } });
});

// ── the equality pins ────────────────────────────────────────────────

Deno.test("sideOffers answers exactly what it answered before ACTION_OFFER_CELLS", () => {
  const now: string[] = [];
  for (const side of SIDES) {
    for (const role of ["initiator", "billing", "credit"] as const) {
      for (const id of DOCUMENT_ACTION_IDS) if (sideOffers(side, role, id)) now.push(`${side}:${role}:${id}`);
    }
  }
  assertEquals(now, BASELINE.offers);
});

Deno.test("ACTION_GAPS and SIDE_ONLY_ACTIONS, derived from the cells, keep their pre-Sided rows", () => {
  assertEquals(Object.keys(ACTION_GAPS.receivable), []);
  assertEquals(Object.keys(ACTION_GAPS.payable), []);
  assertEquals(SIDE_ONLY_ACTIONS.receivable.map((e) => `${e.role}:${e.action}`), ["initiator:create_service_charge_billing"]);
  assertEquals(SIDE_ONLY_ACTIONS.payable.map((e) => `${e.role}:${e.action}`), ["initiator:add_credit"]);
});

Deno.test("SIDE_CONTRACTS.settlement_reasons, derived from SETTLEMENT_REASON_CELLS, equals the pre-Sided lists, key order included", () => {
  for (const side of SIDES) {
    // JSON.stringify compares key order too: the manager lists reasons in it.
    assertEquals(JSON.stringify(SIDE_CONTRACTS[side].settlement_reasons), JSON.stringify(BASELINE.settlement_reasons[side]), side);
  }
});

// ── one shrink-only baseline ─────────────────────────────────────────

/**
 * Every one-sided or gap key across the `Sided` tables, and every
 * `KEPT_SEPARATE` id (billing ruling 280: one baseline, so a side-only entry is
 * shrink-checked like a gap). A key may be DELETED when its difference is
 * unified; ADDING one fails here, and adding it to this list is the decision.
 */
const ONE_SIDED_BASELINE: Readonly<Record<string, readonly string[]>> = {
  action_offers: [
    "initiator:create_service_charge_billing",
    "initiator:add_credit",
  ],
  settlement_reasons: [
    "payment:unspecified",
    "payment_reversal:unspecified",
    "credit:bad_debt",
    "credit:unspecified",
    "credit_reversal:unspecified",
    "void:unspecified",
    "void_reversal:unspecified",
  ],
  kept_separate: [
    "availability_sum_vs_min",
    "cause_carrying_movement_types",
    "no_charge",
    "finalize_transaction_shape",
    "ap_aging_and_statements",
    // W2 C10 step 5 (rulings 212, 293): an open out-of-service stage is live on the
    // inbound ladder (still owed, still a claim) and not outbound (the unit is not
    // in the customer's hands). The owner's decision that the ladders differ here.
    "open_out_of_service_liveness",
    // C20 (billing rulings 298, 284): the owner's, each named by the conformance pass.
    "linked_bill_never_voided",
    "collection_leg_derived",
    // api-cloudrun#1597 (twin-module-collapse 1h, owner 2026-12-10): four differences
    // the scoping found in behaviour and nothing recorded. `cancel_unlinks_voided_billing`
    // is gone (owner 2026-12-10: the invoice stays linked, as the bill does), and so is the
    // gap `custody_edit_commit_shape` (api-cloudrun#1605: a fulfillment edit books in its own transaction).
    "billing_reprices_on_head_change",
    "billing_without_initiator_divider",
    // twin-module-collapse 4f (owner 2026-12-10): a purchase kit header books
    // nothing (ruling 4), named when its edit delta moved into core.
    "kit_header_books_nothing",
    // core#139 (owner-approved plan, 2026-12-12): the schema already refuses an issued
    // invoice with an unplaced leg and has no such rule for a bill; issuing now says so first.
    "issue_requires_placed_legs",
    // twin-module-collapse 4c's `void_credit_refold_shape` is gone (api-cloudrun#1606: the
    // bill void refolds its supplier credits inside its own transaction, as the invoice void does).
    // shelf-free-count S5 (owner 2026-12-15): claims stand at any location on both
    // ladders, and only demand-ladder staged units are prepped (received units are supply, R1).
    "prepped_is_demand_only",
  ],
  // C6: today's two side differences in reading an initiator's bookings, declared; W2 makes both `same`.
  initiator_derivation: ["books_nothing", "kept_alone"],
  // C8: how each side reads a projection row off its initiator, declared (`utils/custody-row-sources.ts`).
  // Ruling 296 (C19): a Buy's returned units come off its remainder.
  return_nets_remainder: ["sale"],
  // C20b (billing ruling 275): the billing row's one-sided keys, which were undeclared
  // until the table existed. They are the ones the ruling lists, plus the credit row's.
  billing_row: [
    "billing:crms_id",
    "billing:price.base_percent",
    "billing:amount_cents",
    "billing:xero_line_id",
    "credit:source_ledger_account",
    "credit:price.base_percent",
    "credit:amount_cents",
    "credit:xero_line_id",
    "credit:out_of_service",
    "credit:path_source_item",
    "credit:zero_priced",
    "credit:quantity_per_parent",
    "credit:uid_tax_class",
    "credit:uid_tax_class_override",
    "credit:price.taxes_base",
  ],
};

/** The live one-sided and gap keys, per table. */
function liveOneSidedKeys(): Record<string, string[]> {
  const settlement: string[] = [];
  for (const [type, cells] of Object.entries(SETTLEMENT_REASON_CELLS)) {
    for (const k of sidedBaselineKeys(cells)) settlement.push(`${type}:${k.key}`);
  }
  return {
    action_offers: sidedBaselineKeys(ACTION_OFFER_CELLS).map((k) => k.key),
    settlement_reasons: settlement,
    kept_separate: [...KEPT_SEPARATE_IDS],
    initiator_derivation: sidedBaselineKeys(INITIATOR_DERIVATION).map((k) => k.key),
    return_nets_remainder: sidedBaselineKeys(RETURN_NETS_REMAINDER).map((k) => k.key),
    billing_row: sidedBaselineKeys(BILLING_ROW_CELLS).map((k) => k.key),
  };
}

Deno.test("Sided: the one-sided and gap keys only SHRINK (one baseline over every table)", () => {
  const live = liveOneSidedKeys();
  assertEquals(Object.keys(live).sort(), Object.keys(ONE_SIDED_BASELINE).sort(), "a Sided table joined or left the baseline: list it");
  for (const [table, keys] of Object.entries(live)) {
    const added = keys.filter((k) => !ONE_SIDED_BASELINE[table].includes(k));
    assertEquals(
      added,
      [],
      `${table} gained a one-sided or gap key. Either give both sides an answer (a \`same\` or \`differ\` cell), ` +
        "or add it to ONE_SIDED_BASELINE here, which is the decision that the sides stay apart",
    );
  }
});

Deno.test("Sided: every difference states its reason, and every gap what removes it", () => {
  const all: (readonly [string, { kind: string; reason: string; removed_by?: string }])[] = [
    ...Object.entries(KEPT_SEPARATE),
    ...Object.entries(ACTION_OFFER_CELLS).flatMap(([k, c]) => (c && !("same" in c) ? [[k, c] as const] : [])),
    ...Object.entries(SETTLEMENT_REASON_CELLS).flatMap(([t, cells]) =>
      Object.entries(cells).flatMap(([k, c]) => (c && !("same" in c) ? [[`${t}:${k}`, c] as const] : []))
    ),
    ...Object.entries(RETURN_NETS_REMAINDER).flatMap(([k, c]) => (!("same" in c) ? [[`return_nets_remainder:${k}`, c] as const] : [])),
    ...Object.entries(BILLING_ROW_CELLS).flatMap(([k, c]) => (!("same" in c) ? [[`billing_row:${k}`, c] as const] : [])),
  ];
  assert(all.length > 20, `the walk reached only ${all.length} differences`);
  for (const [key, d] of all) {
    assert(d.reason.trim().length > 0, `${key}: no reason`);
    if (d.kind === "gap") assert((d.removed_by ?? "").trim().length > 0, `${key}: a gap must name what removes it`);
  }
});

Deno.test("Sided: the baseline check bites on a planted gap", () => {
  const planted = { ...ACTION_OFFER_CELLS, "billing:void": { only: "receivable", value: true, kind: "gap", reason: "r", removed_by: "x" } } as const;
  const keys = sidedBaselineKeys(planted).map((k) => k.key);
  assert(keys.includes("billing:void"));
  assertEquals(keys.filter((k) => !ONE_SIDED_BASELINE.action_offers.includes(k)), ["billing:void"]);
});

// ── the ratchet on bare per-side Records ─────────────────────────────

/** A bare per-side table: `Record<Side, …>` or `Record<BookingLadderType, …>`. */
const BARE_SIDED_RE = /\bRecord<\s*(?:Side|BookingLadderType)\s*,/;
/** A hand-annotated per-side view. It must be the output of `sidedView` or a derivation over a `Sided` table. */
const SIDED_VIEW_RE = /\bSidedView</;
/** The one module allowed both: the helper itself. */
const SIDED_MODULE = "src/schemas/sided.ts";

/**
 * The measured counts (2026-11-30, after C2 moved `ACTION_GAPS` and
 * `SIDE_ONLY_ACTIONS` onto `Sided`; 8 → 6 at W2 C12, when the merged types
 * retired the per-ladder type tables). They only FALL: move a table onto
 * `Sided` and lower the number in the same commit.
 */
const BARE_SIDED_COUNT = 6;
const SIDED_VIEW_COUNT = 4;

/** Code lines (not comment lines) of `content` matching `re`. */
function codeHits(file: string, content: string, re: RegExp): string[] {
  return content.split("\n").flatMap((line, i) => {
    const t = line.trimStart();
    if (t.startsWith("*") || t.startsWith("//") || t.startsWith("/*")) return [];
    return re.test(line) ? [`${file}:${i + 1}: ${line.trim()}`] : [];
  });
}

async function srcFiles(dir = new URL("../src/", import.meta.url), rel = "src"): Promise<[string, string][]> {
  const out: [string, string][] = [];
  for await (const e of Deno.readDir(dir)) {
    const path = `${rel}/${e.name}`;
    if (e.isDirectory) out.push(...await srcFiles(new URL(`${e.name}/`, dir), path));
    else if (e.name.endsWith(".ts")) out.push([path, await Deno.readTextFile(new URL(e.name, dir))]);
  }
  return out;
}

Deno.test("Sided ratchet: the counter sees a planted Record and skips comments", () => {
  const planted = "const X: Readonly<Record<Side, number>> = {};\n * Record<Side, x> in prose\nconst Y: Record<BookingLadderType, 1> = {};";
  assertEquals(codeHits("f.ts", planted, BARE_SIDED_RE).length, 2);
});

Deno.test("Sided ratchet: bare Record<Side, …> / Record<BookingLadderType, …> outside the helper only FALL", async () => {
  const files = (await srcFiles()).filter(([f]) => f !== SIDED_MODULE);
  assert(files.length > 100, `the src/ walk reached only ${files.length} files`);
  const bare = files.flatMap(([f, c]) => codeHits(f, c, BARE_SIDED_RE));
  assertEquals(
    bare.length,
    BARE_SIDED_COUNT,
    `A bare per-side table outside \`Sided\` (custody P1). A new one goes in a \`Sided\` table, so a ` +
      `difference between the sides carries its reason; a removed one lowers BARE_SIDED_COUNT. Now:\n${bare.join("\n")}`,
  );
  const views = files.flatMap(([f, c]) => codeHits(f, c, SIDED_VIEW_RE));
  assertEquals(
    views.length,
    SIDED_VIEW_COUNT,
    `A \`SidedView\` is a view DERIVED from a \`Sided\` table, never a hand-written per-side literal. Now:\n${views.join("\n")}`,
  );
});
