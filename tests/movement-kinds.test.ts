/**
 * `MOVEMENT_KIND_CODES` and `MOVEMENT_KINDS` (`schemas/movement-kinds.ts`,
 * custody unification W1 step C5; the W2 cutover, C12, ruling 222).
 *
 * Each money fact is pinned against what W1's code decided, FROZEN before C12
 * deleted that code (`tests/helpers/w1-oracle.ts`): ownership against the
 * subrent list and the contract's direction, the basis source against the
 * contract's cost axis and the fold's reversal rule, the ladder against the
 * contract's `booking_ladder`, and the posting document and decrease offset
 * against the W1 Xero classifier, over both stock product types. Each pin is a
 * function over a TABLE, so a planted wrong row is shown to turn it red.
 */
import { assert, assertEquals, assertNotEquals } from "@std/assert";
import {
  checkMovementMoneyFacts,
  CUSTODY_TRANSITIONS,
  type DocSourceType,
  isLadderTransition,
  isMovementKindCode,
  MOVEMENT_CONTRACTS,
  MOVEMENT_KIND_CODES,
  MOVEMENT_KIND_UNDOES,
  MOVEMENT_KINDS,
  MOVEMENT_TWINS,
  MOVEMENT_TYPES,
  type MovementKind,
  type MovementKindCode,
  movementKindCodeOf,
  movementKindLadder,
  movementMoneyFacts,
  type StockProductType,
} from "../src/schemas/mod.ts";
import { isReversing, movementId, parseMovementId, XERO_OFFSET_ACCOUNTS } from "../src/utils/movements.ts";
import { W1_CONTRACTS, w1Posting, w1Posts } from "./helpers/w1-oracle.ts";

type Table = Readonly<Record<MovementKindCode, MovementKind>>;
const PRODUCTS: readonly StockProductType[] = ["sale", "rental"];
const CREDIT_NOTE: DocSourceType[] = [{ collection: "credit-notes", uid: "cn1" }];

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

/**
 * The PERMANENT guard that replaced W1's "every code is a type" (ruling 222):
 * the type set is exactly the set of the codes' types, so no type is
 * unreachable from a code and no code names a type that does not exist. The
 * second half is also a compile error (`MovementKind.type` is typed).
 */
Deno.test("movement kinds - W2: the movement types are exactly the codes' types", () => {
  const ofCodes = new Set(MOVEMENT_KIND_CODES.map((c) => MOVEMENT_KINDS[c].type));
  assertEquals([...ofCodes].sort(), [...MOVEMENT_TYPES].sort());
  // Not the W1 identity: the merge is real.
  assert(MOVEMENT_TYPES.length < MOVEMENT_KIND_CODES.length, `${MOVEMENT_TYPES.length} types, ${MOVEMENT_KIND_CODES.length} codes`);
});

Deno.test("movement kinds - every kind code's id parses back through the code table", () => {
  for (const code of MOVEMENT_KIND_CODES) {
    assertEquals(parseMovementId(movementId("s1", code, "a:b:c")), { uuidSession: "s1", code, subject: "a:b:c" }, code);
    assertEquals(movementKindCodeOf(movementId("s1", code, "b1")), code, code);
  }
  // A merged-away TYPE is never a code, and a W2 type that is not also a code
  // is not one either: an id carries the code, never the type.
  for (const bad of ["s1|not_a_code|b1", "s1|stage|b1", "s1|rented_in|b1", "s1||b1", "s1|prep", "s1|prep|b1|x", "auto1234"]) {
    assertEquals(parseMovementId(bad), null, bad);
    assertEquals(movementKindCodeOf(bad), null, bad);
  }
});

Deno.test("movement kinds - MOVEMENT_KINDS and MOVEMENT_TWINS are total over the codes", () => {
  assertEquals(Object.keys(MOVEMENT_KINDS).sort(), [...MOVEMENT_KIND_CODES].sort());
  assertEquals(Object.keys(MOVEMENT_TWINS).sort(), [...MOVEMENT_KIND_CODES].sort());
});

// ── The pins, each a function over a table ───────────────────────────

/** `ownership` against W1's subrent list (the fold's `quantity_rented_in`) and the contract's direction. */
function ownershipMismatches(table: Table): string[] {
  return MOVEMENT_KIND_CODES.flatMap((code) => {
    const w1 = W1_CONTRACTS[code];
    const want = w1.rented ? "rented" : w1.multiplier !== 0 ? "owned" : "none";
    return table[code].ownership === want ? [] : [`${code}: ownership ${table[code].ownership}, W1 ${want}`];
  });
}

/**
 * `basis_source` against W1's contract and fold: forbidden exactly when the
 * contract forbade a cost; `consume_forwards` exactly on a cost-bearing type
 * the fold relieved exactly (`isReversing`), or a refunded return; an ordinary
 * decrease at the weighted average; an ordinary increase stated, except a
 * purchase (its line's partition) and a no-refund return (zero).
 */
function basisMismatches(table: Table): string[] {
  return MOVEMENT_KIND_CODES.filter(w1Posts).flatMap((code) => {
    const w1 = W1_CONTRACTS[code];
    const kind = table[code];
    const want = w1.cost === "forbidden"
      ? "forbidden"
      : w1.reversing
      ? "consume_forwards"
      : code === "purchase"
      ? "line_partition"
      : code === "sale_return"
      ? "zero"
      : w1.multiplier === -1
      ? "weighted_average"
      : "stated";
    const out = kind.basis_source === want ? [] : [`${code}: basis ${kind.basis_source}, W1 ${want}`];
    if (kind.credit_note !== null && kind.credit_note.basis_source !== "consume_forwards") {
      out.push(`${code}: a refunded return consumes its forwards, not ${kind.credit_note.basis_source}`);
    }
    return out;
  });
}

/** A decision string's kind and remainder (`tests/helpers/w1-oracle.ts`'s compact form). */
const decoded = (s: string) => {
  const [kind, ...rest] = s.split(" ");
  return { kind, reason: rest[0], offset: kind === "bill" ? Number(rest[1]) : null };
};

/**
 * `posting_document` and `decrease_offset` against the W1 Xero classifier,
 * over both stock product types, with and without a credit note. A credit note
 * is the refund; W1 read the refund off the cost's magnitude, so a refunded
 * case reads the oracle at a non-zero cost and an unrefunded return at zero.
 */
function postingMismatches(table: Table): string[] {
  const out: string[] = [];
  for (const code of MOVEMENT_KIND_CODES.filter(w1Posts)) {
    const w1 = W1_CONTRACTS[code];
    for (const productType of PRODUCTS) {
      for (const sources of table[code].credit_note === null ? [[]] : [[], CREDIT_NOTE]) {
        const kind = table[code];
        const resolved = kind.credit_note !== null && sources.length > 0 ? kind.credit_note : kind;
        const facts = { posting_document: resolved.posting_document, decrease_offset: kind.decrease_offset[productType] };
        const isReturn = w1.undoes === "sale_return" || code === "sale_return";
        const posting = decoded(w1Posting(code, productType, isReturn && sources.length === 0 ? 0 : 100, null));
        const where = `${code} on ${productType}${sources.length ? " with a credit note" : ""}`;
        const forward = w1.undoes ?? code;
        const natural = isMovementKindCode(forward) ? W1_CONTRACTS[forward].multiplier : null;
        switch (facts.posting_document) {
          case "none":
            if (posting.kind !== "skip" || !["no_cost_contract", "opening_balance"].includes(posting.reason)) {
              out.push(`${where}: posts nothing, but W1 ${JSON.stringify(posting)}`);
            }
            break;
          case "parent_receivable":
            if (posting.kind !== "skip" || !["sale_posts_on_accrec", "refunded_return_posts_on_accrec"].includes(posting.reason)) {
              out.push(`${where}: posts on the receivable, but W1 ${JSON.stringify(posting)}`);
            }
            break;
          case "parent_payable":
            if (forward !== "purchase") out.push(`${where}: only a purchase and its undo post on the payable`);
            if (posting.kind === "bill" && posting.offset !== XERO_OFFSET_ACCOUNTS.accounts_payable) {
              out.push(`${where}: a payable posting offsets Accounts Payable, W1 ${posting.offset}`);
            }
            break;
          case "movement_adjustment":
            if (posting.kind === "skip" && posting.reason !== "reclass_zero_basis_fleet") {
              out.push(`${where}: posts its own adjustment, but W1 skips (${posting.reason})`);
            }
            if (posting.kind === "terminal") out.push(`${where}: posts its own adjustment, but W1 ${posting.reason}`);
            break;
        }
        const offset = facts.decrease_offset;
        if (facts.posting_document === "movement_adjustment" && natural === -1) {
          const w1Offset = posting.kind === "manual"
            ? "manual_if_capitalised"
            : posting.offset === XERO_OFFSET_ACCOUNTS.inventory_shrink
            ? "inventory_shrink"
            : posting.offset === XERO_OFFSET_ACCOUNTS.adjustment_clearing
            ? "adjustment_clearing"
            : `unclassified ${JSON.stringify(posting)}`;
          if (offset !== w1Offset) out.push(`${where}: decrease_offset ${offset}, W1 ${w1Offset}`);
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

Deno.test("movement kinds - ownership equals W1's subrent list and contract direction", () => {
  assertEquals(ownershipMismatches(MOVEMENT_KINDS), []);
  assertNotEquals(ownershipMismatches(planted("prep", { ownership: "owned" })), []);
  assertNotEquals(ownershipMismatches(planted("return_to_supplier", { ownership: "owned" })), []);
});

Deno.test("movement kinds - basis_source equals W1's contract and fold", () => {
  assertEquals(basisMismatches(MOVEMENT_KINDS), []);
  assertNotEquals(basisMismatches(planted("find", { basis_source: "forbidden" })), []);
  assertNotEquals(basisMismatches(planted("sale_undo", { basis_source: "weighted_average" })), []);
  assertNotEquals(basisMismatches(planted("purchase", { basis_source: "stated" })), []);
});

Deno.test("movement kinds - posting_document and decrease_offset equal the W1 classifier on both product types", () => {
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
 * ⚠️ A decision W2 inherits, pinned so it cannot pass unseen: W1's adapter
 * read a return's refund off its cost's MAGNITUDE, while the stored fact reads
 * the credit note it names. They disagree on exactly one case, a refunded
 * return whose restored basis is $0 (its sales carried no basis): W1 posted a
 * $0 adjustment, and `posting_document` says the credit note carries it.
 * `tests/xero-posting.test.ts` declares the same case against the new classifier.
 */
Deno.test("movement kinds - a refunded return of $0 basis is where the credit note and W1's adapter disagree", () => {
  assertEquals(movementMoneyFacts("sale_return", "sale", CREDIT_NOTE).posting_document, "parent_receivable");
  assertEquals(w1Posting("sale_return", "sale", 0, null), "bill 1400 2510 1 true");
});

// ── The ladder and the undo, read off the code ───────────────────────

Deno.test("movement kinds - movementKindLadder equals W1's booking_ladder on every code that names a booking", () => {
  for (const code of MOVEMENT_KIND_CODES) {
    const w1 = W1_CONTRACTS[code].ladder;
    const bookingless = MOVEMENT_CONTRACTS[MOVEMENT_KINDS[code].type].booking === "forbidden";
    assertEquals(w1 === null, bookingless, `${code}: W1 named a ladder exactly when the type allows a booking`);
    if (w1 !== null) assertEquals(movementKindLadder(code), w1, code);
  }
});

Deno.test("movement kinds - isReversing reads the code and equals W1 on every code", () => {
  for (const code of MOVEMENT_KIND_CODES) {
    const m = { uid: movementId("s1", code, "b1"), type: MOVEMENT_KINDS[code].type, reverses: null };
    assertEquals(isReversing(m), W1_CONTRACTS[code].reversing, code);
    assertEquals(MOVEMENT_KIND_UNDOES[code] !== undefined, W1_CONTRACTS[code].reversing, code);
  }
  // The type alone cannot say it: `unprep` and `put_away` are both an `unstage`.
  assertEquals(MOVEMENT_KINDS.unprep.type, MOVEMENT_KINDS.put_away.type);
  assertNotEquals(W1_CONTRACTS.unprep.reversing, W1_CONTRACTS.put_away.reversing);
  // A `reverses` reversal is one whatever its code.
  assertEquals(isReversing({ uid: movementId("s1", "find", "p"), type: "find", reverses: "x" }), true);
});

Deno.test("movement kinds - only a COST-bearing undo type keeps undoes on its contract", () => {
  const withUndoes = MOVEMENT_TYPES.filter((t) => MOVEMENT_CONTRACTS[t].undoes !== null).sort();
  assertEquals(withUndoes, ["purchase_return_undo", "purchase_undo", "return_cost_difference_undo", "return_leftover_undo", "return_write_down_undo", "sale_return_undo", "sale_undo"]);
  for (const t of withUndoes) assertEquals(MOVEMENT_CONTRACTS[t].cost, "required", t);
});

// ── W2 merge targets ─────────────────────────────────────────────────

Deno.test("movement kinds - each twin pair shares one type", () => {
  for (const code of MOVEMENT_KIND_CODES) {
    const twin = MOVEMENT_TWINS[code];
    if ("twin" in twin) assertEquals(MOVEMENT_KINDS[code].type, MOVEMENT_KINDS[twin.twin].type, code);
  }
});

Deno.test("movement kinds - the W2 map merges exactly ruling 222's groups, and each group agrees on every fact", () => {
  const groups = new Map<string, MovementKindCode[]>();
  for (const code of MOVEMENT_KIND_CODES) {
    const w2 = MOVEMENT_KINDS[code].type;
    groups.set(w2, [...(groups.get(w2) ?? []), code]);
    // No chain: a code another code merges into keeps its own name.
    if (isMovementKindCode(w2)) assertEquals(MOVEMENT_KINDS[w2].type, w2);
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
    // C18: one record action, one type on both ladders.
    back_in_service: ["back_in_service", "receipt_back_in_service"],
    back_in_service_undo: ["back_in_service_undo", "receipt_back_in_service_undo"],
    rented_in: ["return_to_supplier_undo", "subrent_in", "subrent_out_undo"],
    rented_out: ["return_to_supplier", "subrent_in_undo", "subrent_out"],
  });
  for (const t of MOVEMENT_TYPES) assert(groups.has(t), `${t} has no code`);
  for (const codes of Object.values(merged)) {
    const facts = codes.map((c) => {
      const { ownership, basis_source, posting_document, decrease_offset, credit_note } = MOVEMENT_KINDS[c];
      return { ownership, basis_source, posting_document, decrease_offset, credit_note, dir: W1_CONTRACTS[c].multiplier };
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
        assertEquals(checkMovementMoneyFacts(code, movementMoneyFacts(code, productType, sources), sources), [], code);
      }
    }
  }
});

Deno.test("movement kinds - the refine refuses a planted mismatch on each fact", () => {
  const facts = (code: MovementKindCode, p: StockProductType = "sale") => movementMoneyFacts(code, p, []);
  const fails = (type: MovementKindCode, f: ReturnType<typeof facts>, sources: DocSourceType[] = []) =>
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
