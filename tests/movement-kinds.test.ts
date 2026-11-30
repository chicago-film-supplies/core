/**
 * `MOVEMENT_KIND_CODES` and `MOVEMENT_KINDS` (`schemas/movement-kinds.ts`,
 * custody unification W1 step C5, ruling 222).
 *
 * Each money fact is pinned against the code that decides it today: ownership
 * against the subrent list and the contract's direction, the basis source
 * against the contract's cost axis and the fold's reversal rule, and the
 * posting document and decrease offset against `xeroPostingFor`, run over both
 * stock product types. Each pin is a function over a TABLE, so a planted wrong
 * row is shown to turn it red.
 */
import { assert, assertEquals, assertNotEquals } from "@std/assert";
import {
  checkMovementMoneyFacts,
  CUSTODY_TRANSITIONS,
  type DocSourceType,
  getTransactionMultiplier,
  isLadderTransition,
  isMovementKindCode,
  isSubrentMovementType,
  MOVEMENT_CONTRACTS,
  MOVEMENT_KIND_CODES,
  MOVEMENT_KINDS,
  MOVEMENT_TWINS,
  MOVEMENT_TYPES,
  type MovementKind,
  type MovementKindCode,
  movementMoneyFacts,
  type MovementTypeType,
  type StockProductType,
  W2_NEW_MOVEMENT_TYPES,
} from "../src/schemas/mod.ts";
import { isReversing, movementId, parseMovementId, XERO_OFFSET_ACCOUNTS, xeroPostingFor } from "../src/utils/movements.ts";

type Table = Readonly<Record<MovementKindCode, MovementKind>>;
const PRODUCTS: readonly StockProductType[] = ["sale", "rental"];
const CREDIT_NOTE: DocSourceType[] = [{ collection: "credit-notes", uid: "cn1" }];
/** In W1 every code is a type (the compile-time guard in the module says so). */
const asType = (c: MovementKindCode): MovementTypeType => c;

/**
 * The codes as frozen on 2026-11-30 (C5). APPEND-ONLY: a code is a segment of
 * stored movement ids, so this literal may only grow at its end.
 */
const FROZEN_2026_11_30 = [
  "prep", "check_out", "check_in", "mark_damaged", "mark_lost", "unprep", "check_out_undo", "check_in_undo",
  "mark_lost_undo", "mark_damaged_undo", "mark_cleaning", "mark_cleaning_undo", "mark_maintenance",
  "mark_maintenance_undo", "rebook_out", "rebook_in", "row_move_out", "row_move_in", "sale", "sale_return",
  "sale_undo", "sale_return_undo", "sale_lost", "sale_lost_undo", "sale_damaged", "sale_damaged_undo",
  "opening_balance", "purchase", "find", "make", "adjustment_increase", "adjustment_decrease", "trade_in",
  "write_off", "reclass_out", "reclass_in", "subrent_in", "subrent_out", "return_to_supplier", "purchase_undo",
  "subrent_in_undo", "subrent_out_undo", "return_to_supplier_undo", "put_away", "put_away_undo",
  "subrent_rebook_out", "subrent_rebook_in", "receive_flag", "receipt_row_move_out", "receipt_row_move_in",
  "receipt_transfer", "transfer", "return_to_service", "flag", "send_away", "count_open", "count_close", "enroll",
  "unenroll",
];

// ── Kind codes ───────────────────────────────────────────────────────

Deno.test("movement kinds - the code table is append-only over its frozen prefix, with no duplicate", () => {
  assertEquals(MOVEMENT_KIND_CODES.slice(0, FROZEN_2026_11_30.length), FROZEN_2026_11_30);
  assertEquals(new Set(MOVEMENT_KIND_CODES).size, MOVEMENT_KIND_CODES.length);
});

Deno.test("movement kinds - W1: the codes are exactly today's movement types", () => {
  assertEquals([...MOVEMENT_KIND_CODES].sort(), [...MOVEMENT_TYPES].sort());
});

Deno.test("movement kinds - every movement type's id parses back through the code table", () => {
  for (const type of MOVEMENT_TYPES) {
    assertEquals(parseMovementId(movementId("s1", type, "b1")), { uuidSession: "s1", type, subject: "b1" });
  }
  assertEquals(parseMovementId("s1|not_a_code|b1"), null);
});

Deno.test("movement kinds - MOVEMENT_KINDS and MOVEMENT_TWINS are total over the codes", () => {
  assertEquals(Object.keys(MOVEMENT_KINDS).sort(), [...MOVEMENT_KIND_CODES].sort());
  assertEquals(Object.keys(MOVEMENT_TWINS).sort(), [...MOVEMENT_KIND_CODES].sort());
});

// ── The pins, each a function over a table ───────────────────────────

/** `ownership` against the subrent list (the fold's `quantity_rented_in`) and the contract's direction. */
function ownershipMismatches(table: Table): string[] {
  return MOVEMENT_KIND_CODES.flatMap((code) => {
    const type = asType(code);
    const want = isSubrentMovementType(type) ? "rented" : getTransactionMultiplier(type) !== 0 ? "owned" : "none";
    return table[code].ownership === want ? [] : [`${code}: ownership ${table[code].ownership}, today ${want}`];
  });
}

/**
 * `basis_source` against the contract and the fold: forbidden exactly when the
 * contract forbids a cost; `consume_forwards` exactly on a cost-bearing type
 * the fold relieves exactly (`isReversing`), or a refunded return; an ordinary
 * decrease at the weighted average; an ordinary increase stated, except a
 * purchase (its line's partition) and a no-refund return (zero).
 */
function basisMismatches(table: Table): string[] {
  return MOVEMENT_KIND_CODES.flatMap((code) => {
    const type = asType(code);
    const kind = table[code];
    const costBearing = MOVEMENT_CONTRACTS[type].cost === "required";
    const reversing = isReversing({ type, reverses: null });
    const want = !costBearing
      ? "forbidden"
      : reversing
      ? "consume_forwards"
      : type === "purchase"
      ? "line_partition"
      : type === "sale_return"
      ? "zero"
      : getTransactionMultiplier(type) === -1
      ? "weighted_average"
      : "stated";
    const out = kind.basis_source === want ? [] : [`${code}: basis ${kind.basis_source}, today ${want}`];
    if (kind.credit_note !== null && kind.credit_note.basis_source !== "consume_forwards") {
      out.push(`${code}: a refunded return consumes its forwards, not ${kind.credit_note.basis_source}`);
    }
    return out;
  });
}

/**
 * `posting_document` and `decrease_offset` against `xeroPostingFor`, over both
 * stock product types, with and without a credit note. A credit note is the
 * refund; today's adapter reads the refund off the cost's magnitude, so a
 * refunded case runs with a non-zero cost and an unrefunded return with zero.
 */
function postingMismatches(table: Table): string[] {
  const out: string[] = [];
  for (const code of MOVEMENT_KIND_CODES) {
    const type = asType(code);
    for (const productType of PRODUCTS) {
      for (const sources of table[code].credit_note === null ? [[]] : [[], CREDIT_NOTE]) {
        const kind = table[code];
        const resolved = kind.credit_note !== null && sources.length > 0 ? kind.credit_note : kind;
        const facts = { posting_document: resolved.posting_document, decrease_offset: kind.decrease_offset[productType] };
        const isReturn = MOVEMENT_CONTRACTS[type].undoes === "sale_return" || type === "sale_return";
        const cost = isReturn && sources.length === 0 ? 0 : 100;
        const posting = xeroPostingFor(type, productType, cost, null);
        const where = `${code} on ${productType}${sources.length ? " with a credit note" : ""}`;
        const forward = MOVEMENT_CONTRACTS[type].undoes ?? type;
        const natural = getTransactionMultiplier(forward);
        switch (facts.posting_document) {
          case "none":
            if (posting.kind !== "skip" || !["no_cost_contract", "opening_balance"].includes(posting.reason)) {
              out.push(`${where}: posts nothing, but today ${JSON.stringify(posting)}`);
            }
            break;
          case "parent_receivable":
            if (
              posting.kind !== "skip" ||
              !["sale_posts_on_accrec", "refunded_return_posts_on_accrec"].includes(posting.reason)
            ) out.push(`${where}: posts on the receivable, but today ${JSON.stringify(posting)}`);
            break;
          case "parent_payable":
            // Core's table books a purchase against Accounts Payable; the api then
            // posts it on the purchase's own bill, never as a movement bill
            // (`classifyMovementPush`'s `purchase_receipt` skip).
            if (forward !== "purchase") out.push(`${where}: only a purchase and its undo post on the payable`);
            if (posting.kind === "bill" && posting.offset_account !== XERO_OFFSET_ACCOUNTS.accounts_payable) {
              out.push(`${where}: a payable posting offsets Accounts Payable, today ${posting.offset_account}`);
            }
            break;
          case "movement_adjustment":
            if (posting.kind === "skip" && posting.reason !== "reclass_zero_basis_fleet") {
              out.push(`${where}: posts its own adjustment, but today skips (${posting.reason})`);
            }
            if (posting.kind === "terminal") out.push(`${where}: posts its own adjustment, but today ${posting.reason}`);
            break;
        }
        // The decrease offset, for the natural decreases that post their own document.
        const offset = facts.decrease_offset;
        if (facts.posting_document === "movement_adjustment" && natural === -1) {
          const today = posting.kind === "manual"
            ? "manual_if_capitalised"
            : posting.kind === "bill" && posting.offset_account === XERO_OFFSET_ACCOUNTS.inventory_shrink
            ? "inventory_shrink"
            : posting.kind === "bill" && posting.offset_account === XERO_OFFSET_ACCOUNTS.adjustment_clearing
            ? "adjustment_clearing"
            : `unclassified ${JSON.stringify(posting)}`;
          if (offset !== today) out.push(`${where}: decrease_offset ${offset}, today ${today}`);
        } else if (offset !== null) {
          out.push(`${where}: not a self-posting decrease, so no decrease_offset (has ${offset})`);
        }
      }
    }
  }
  return out;
}

/** Every planted-mutation helper: a copy of the table with one row's facts replaced. */
const planted = (code: MovementKindCode, patch: Partial<MovementKind>): Table => ({
  ...MOVEMENT_KINDS,
  [code]: { ...MOVEMENT_KINDS[code], ...patch },
});

Deno.test("movement kinds - ownership equals today's subrent list and contract direction", () => {
  assertEquals(ownershipMismatches(MOVEMENT_KINDS), []);
  assertNotEquals(ownershipMismatches(planted("prep", { ownership: "owned" })), []);
  assertNotEquals(ownershipMismatches(planted("return_to_supplier", { ownership: "owned" })), []);
});

Deno.test("movement kinds - basis_source equals today's contract and fold", () => {
  assertEquals(basisMismatches(MOVEMENT_KINDS), []);
  assertNotEquals(basisMismatches(planted("find", { basis_source: "forbidden" })), []);
  assertNotEquals(basisMismatches(planted("sale_undo", { basis_source: "weighted_average" })), []);
  assertNotEquals(basisMismatches(planted("purchase", { basis_source: "stated" })), []);
});

Deno.test("movement kinds - posting_document and decrease_offset equal xeroPostingFor on both product types", () => {
  assertEquals(postingMismatches(MOVEMENT_KINDS), []);
  assertNotEquals(postingMismatches(planted("write_off", { decrease_offset: { sale: "adjustment_clearing", rental: "manual_if_capitalised" } })), []);
  assertNotEquals(postingMismatches(planted("reclass_out", { decrease_offset: { sale: "adjustment_clearing", rental: "manual_if_capitalised" } })), []);
  assertNotEquals(postingMismatches(planted("sale", { posting_document: "movement_adjustment" })), []);
  assertNotEquals(postingMismatches(planted("find", { decrease_offset: { sale: "inventory_shrink", rental: null } })), []);
});

Deno.test("movement kinds - every decrease offset and posting document is reached", () => {
  const offsets = new Set(MOVEMENT_KIND_CODES.flatMap((c) => PRODUCTS.map((p) => MOVEMENT_KINDS[c].decrease_offset[p])));
  assertEquals([...offsets].filter((o) => o !== null).sort(), ["adjustment_clearing", "inventory_shrink", "manual_if_capitalised"]);
  const postings = new Set(
    MOVEMENT_KIND_CODES.flatMap((c) => [MOVEMENT_KINDS[c].posting_document, MOVEMENT_KINDS[c].credit_note?.posting_document]),
  );
  assertEquals([...postings].filter((p) => p !== undefined).sort(), ["movement_adjustment", "none", "parent_payable", "parent_receivable"]);
});

/**
 * ⚠️ A decision W2 inherits, pinned so it cannot pass unseen: today's adapter
 * reads a return's refund off its cost's MAGNITUDE, while the stored fact reads
 * the credit note it names. They disagree on exactly one case, a refunded
 * return whose restored basis is $0 (its sales carried no basis): the adapter
 * posts a $0 adjustment, and `posting_document` says the credit note carries it.
 */
Deno.test("movement kinds - a refunded return of $0 basis is where the credit note and today's adapter disagree", () => {
  assertEquals(movementMoneyFacts("sale_return", "sale", CREDIT_NOTE).posting_document, "parent_receivable");
  assertEquals(xeroPostingFor("sale_return", "sale", 0, null).kind, "bill");
});

// ── W2 merge targets ─────────────────────────────────────────────────

Deno.test("movement kinds - each twin pair shares one W2 type", () => {
  for (const code of MOVEMENT_KIND_CODES) {
    const twin = MOVEMENT_TWINS[code];
    if ("twin" in twin) assertEquals(MOVEMENT_KINDS[code].w2_type, MOVEMENT_KINDS[twin.twin].w2_type, code);
  }
});

Deno.test("movement kinds - the W2 map merges exactly ruling 222's groups, and each group agrees on every fact", () => {
  const groups = new Map<string, MovementKindCode[]>();
  for (const code of MOVEMENT_KIND_CODES) {
    const w2 = MOVEMENT_KINDS[code].w2_type;
    groups.set(w2, [...(groups.get(w2) ?? []), code]);
    // No chain: a code another code merges into keeps its own name.
    if (isMovementKindCode(w2)) assertEquals(MOVEMENT_KINDS[w2].w2_type, w2);
  }
  const merged = Object.fromEntries([...groups].filter(([, codes]) => codes.length > 1).map(([w2, c]) => [w2, c.sort()]));
  assertEquals(merged, {
    stage: ["prep", "put_away_undo"],
    unstage: ["put_away", "unprep"],
    rebook_out: ["rebook_out", "subrent_rebook_out"],
    rebook_in: ["rebook_in", "subrent_rebook_in"],
    row_move_out: ["receipt_row_move_out", "row_move_out"],
    row_move_in: ["receipt_row_move_in", "row_move_in"],
    transfer: ["receipt_transfer", "transfer"],
    flag: ["flag", "receive_flag"],
    rented_in: ["return_to_supplier_undo", "subrent_in", "subrent_out_undo"],
    rented_out: ["return_to_supplier", "subrent_in_undo", "subrent_out"],
  });
  for (const w2 of W2_NEW_MOVEMENT_TYPES) assert(groups.has(w2), `${w2} has no code`);
  for (const codes of Object.values(merged)) {
    const facts = codes.map((c) => {
      const { ownership, basis_source, posting_document, decrease_offset, credit_note } = MOVEMENT_KINDS[c];
      return { ownership, basis_source, posting_document, decrease_offset, credit_note, dir: getTransactionMultiplier(asType(c)) };
    });
    for (const f of facts) assertEquals(f, facts[0], codes.join(" / "));
  }
});

Deno.test("movement kinds - every transition arm's movement has its facts", () => {
  for (const t of Object.values(CUSTODY_TRANSITIONS)) {
    for (const slot of [t.outbound, t.inbound]) {
      if (!isLadderTransition(slot)) continue;
      for (const a of [slot.arms.rental, slot.arms.sale]) if (a !== null) assert(MOVEMENT_KINDS[a.movement] !== undefined);
    }
  }
});

// ── The refine ───────────────────────────────────────────────────────

Deno.test("movement kinds - the refine accepts every derived fact set", () => {
  for (const code of MOVEMENT_KIND_CODES) {
    for (const productType of PRODUCTS) {
      for (const sources of [[], CREDIT_NOTE]) {
        assertEquals(checkMovementMoneyFacts(asType(code), movementMoneyFacts(code, productType, sources), sources), [], code);
      }
    }
  }
});

Deno.test("movement kinds - the refine refuses a planted mismatch on each fact", () => {
  const facts = (code: MovementKindCode, p: StockProductType = "sale") => movementMoneyFacts(code, p, []);
  const fails = (type: MovementTypeType, f: ReturnType<typeof facts>, sources: DocSourceType[] = []) =>
    assert(checkMovementMoneyFacts(type, f, sources).length > 0, `${type} ${JSON.stringify(f)}`);
  fails("find", { ...facts("find"), basis_source: "forbidden" });
  fails("prep", { ...facts("prep"), basis_source: "stated" });
  fails("prep", { ...facts("prep"), posting_document: "movement_adjustment" });
  fails("prep", { ...facts("prep"), ownership: "rented" });
  fails("find", { ...facts("find"), decrease_offset: "inventory_shrink" });
  fails("write_off", { ...facts("write_off"), decrease_offset: "adjustment_clearing" });
  // A refunded return must say so; an unrefunded one must not.
  fails("sale_return", facts("sale_return"), CREDIT_NOTE);
  fails("sale_return", movementMoneyFacts("sale_return", "sale", CREDIT_NOTE));
});
