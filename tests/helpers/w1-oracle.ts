/**
 * The W1 oracle for W2 step C12 (ruling 222): what the pre-merge code said
 * about every movement kind code, frozen before C12 deleted the code that said
 * it, so the stored facts that replace it can be pinned against it.
 *
 * - `tests/fixtures/movement-contracts-w1.json` — per code, what the W1
 *   contract table implied: its held direction, its cost axis, whether it was a
 *   reversal, whether it was on the subrent list, and its booking ladder.
 *   Captured from core at `21b4a469`.
 * - `tests/fixtures/xero-posting-w1.json` — the W1 Xero classifier over every
 *   code × {rental, sale, service} × cost {null, 0, 100, −100} × held delta
 *   {null, 1, −1, 0}. Captured from core at `9cf5648a`.
 *
 * 🔴 **Neither file is ever regenerated.** Each is the answer of code that no
 * longer exists; regenerating one from the W2 tree would make it agree with
 * whatever it is meant to check.
 *
 * Both are parsed with Zod rather than cast, so a malformed fixture fails here
 * and not as a confusing mismatch downstream.
 */
import { z } from "zod";
import contractsJson from "../fixtures/movement-contracts-w1.json" with { type: "json" };
import postingsJson from "../fixtures/xero-posting-w1.json" with { type: "json" };
import {
  BOOKING_LADDERS,
  MOVEMENT_KIND_CODES,
  MOVEMENT_KIND_UNDOES,
  MOVEMENT_KINDS,
  type MovementKindCode,
  movementMoneyFacts,
  type ProductTypeType,
} from "../../src/schemas/mod.ts";
import { type XeroPostingDecision, xeroPostingFor } from "../../src/utils/movements.ts";

const W1Contract = z.strictObject({
  multiplier: z.union([z.literal(-1), z.literal(0), z.literal(1)]),
  cost: z.enum(["required", "forbidden"]),
  reversing: z.boolean(),
  rented: z.boolean(),
  ladder: z.enum(BOOKING_LADDERS).nullable(),
  undoes: z.string().nullable(),
});

/** What W1's contract table implied about one kind code. */
export type W1ContractType = z.infer<typeof W1Contract>;

/**
 * The codes appended after the fixtures were frozen, each with the frozen code
 * whose W1 answer it must share. W1 never had them, and the files are never
 * regenerated, so this states the claim: the booking's half of a record's
 * return to service (C18) is custody only, like an open loss closed and a
 * hire's mark.
 */
const ANSWERED_AS: Readonly<Partial<Record<MovementKindCode, MovementKindCode>>> = {
  back_in_service: "mark_unrecovered",
  back_in_service_undo: "mark_unrecovered_undo",
  receipt_back_in_service: "subrent_lost",
  receipt_back_in_service_undo: "subrent_lost_undo",
};

/**
 * The codes W1 had no answer LIKE (C19: a Buy returned to its vendor and what it
 * posts): their contract facts, stated. They have no W1 posting, so a posting
 * sweep skips them and `tests/buy-returns.test.ts` pins theirs.
 */
const ANSWERED_HERE: Readonly<Partial<Record<MovementKindCode, W1ContractType>>> = {
  purchase_return: { multiplier: -1, cost: "required", reversing: false, rented: false, ladder: "inbound", undoes: null },
  purchase_return_undo: { multiplier: 1, cost: "required", reversing: true, rented: false, ladder: "inbound", undoes: "purchase_return" },
  return_write_down: { multiplier: 0, cost: "required", reversing: false, rented: false, ladder: "inbound", undoes: null },
  return_write_down_undo: { multiplier: 0, cost: "required", reversing: true, rented: false, ladder: "inbound", undoes: "return_write_down" },
  return_cost_difference: { multiplier: 0, cost: "required", reversing: false, rented: false, ladder: "inbound", undoes: null },
  return_cost_difference_undo: { multiplier: 0, cost: "required", reversing: true, rented: false, ladder: "inbound", undoes: "return_cost_difference" },
  return_leftover: { multiplier: 0, cost: "required", reversing: false, rented: false, ladder: "inbound", undoes: null },
  return_leftover_undo: { multiplier: 0, cost: "required", reversing: true, rented: false, ladder: "inbound", undoes: "return_leftover" },
};

/** Whether W1's classifier says anything about `code`. */
export function w1Posts(code: MovementKindCode): boolean {
  return ANSWERED_HERE[code] === undefined;
}

/** The codes the frozen fixtures never had. */
export const W1_APPENDED_CODES: readonly MovementKindCode[] = MOVEMENT_KIND_CODES.filter((c) =>
  ANSWERED_AS[c] !== undefined || ANSWERED_HERE[c] !== undefined
);

/** Every kind code's W1 contract facts — total over the codes, checked by the parse. */
export const W1_CONTRACTS: Readonly<Record<MovementKindCode, W1ContractType>> = z
  .record(z.enum(MOVEMENT_KIND_CODES), W1Contract)
  .parse(Object.fromEntries(MOVEMENT_KIND_CODES.map((code) => {
    const here = ANSWERED_HERE[code];
    if (here !== undefined) return [code, here];
    const row = z.record(z.string(), z.unknown()).parse(contractsJson)[ANSWERED_AS[code] ?? code];
    return [code, code in ANSWERED_AS ? { ...z.record(z.string(), z.unknown()).parse(row), undoes: MOVEMENT_KIND_UNDOES[code] ?? null } : row];
  })));

const W1_POSTINGS: Readonly<Record<string, string>> = z.record(z.string(), z.string()).parse(postingsJson);

/** The product types the W1 classifier was swept over. */
export const W1_PRODUCT_TYPES = ["rental", "sale", "service"] as const;
/** The cost amounts it was swept over. */
export const W1_COSTS = [null, 0, 100, -100] as const;
/** The held deltas it was swept over. */
export const W1_HELD = [null, 1, -1, 0] as const;

/** One decision in the fixture's compact form: `bill <asset> <offset> <dir> <zero_total>` or `<kind> <reason>`. */
export function encodePosting(d: XeroPostingDecision): string {
  return d.kind === "bill"
    ? `bill ${d.asset_account} ${d.offset_account} ${d.direction} ${d.zero_total}`
    : `${d.kind} ${d.reason}`;
}

/** What the W1 classifier answered for one swept combination; throws for a combination it was never asked. */
export function w1Posting(
  code: MovementKindCode,
  productType: typeof W1_PRODUCT_TYPES[number],
  cost: typeof W1_COSTS[number],
  held: typeof W1_HELD[number],
): string {
  const key = `${ANSWERED_AS[code] ?? code} ${productType} ${cost} ${held}`;
  const answer = W1_POSTINGS[key];
  if (answer === undefined) throw new Error(`the W1 oracle was never asked ${key}`);
  return answer;
}

/** How many decisions the fixture holds — asserted, so a truncated file cannot pass vacuously. */
export const W1_POSTING_COUNT: number = Object.keys(W1_POSTINGS).length;

const CREDIT_NOTE = [{ collection: "credit-notes" as const, uid: "cn1" }];

/**
 * {@link xeroPostingFor} for a movement of kind `code`, its facts stamped as a
 * writer stamps them (`movementMoneyFacts`): a return names a credit note
 * exactly when it carries a refund, which is how W1 read a refund (off the
 * cost's magnitude) and so how the oracle was asked. A non-stock product is
 * given a sale's facts; it is refused before they are read.
 */
/** A catalog product's uid: every oracle row is about a real product, never a custom line. */
export const CATALOG_PRODUCT = "AbCdEfGhIjKlMnOpQrSt";

export function postByCode(
  code: MovementKindCode,
  productType: ProductTypeType,
  cost: number | null,
  held: number | null,
): XeroPostingDecision {
  const isReturn = code === "sale_return" || code === "sale_return_undo";
  const sources = isReturn && Math.abs(cost ?? 0) > 0 ? CREDIT_NOTE : [];
  const facts = movementMoneyFacts(code, productType === "rental" ? "rental" : "sale", sources);
  return xeroPostingFor({ uid_product: CATALOG_PRODUCT, type: MOVEMENT_KINDS[code].type, ...facts }, productType, cost, held);
}
