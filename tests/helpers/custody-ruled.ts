/**
 * The C1 fixture answers (`tests/fixtures/custody-baseline.json`) that W2 C10
 * step 5's rulings changed ON PURPOSE, keyed `<ladder>:<line type>:<shape>`.
 *
 * The fixture stays frozen. A pin reads a cell through {@link ruledCell}, so
 * each changed answer is a hand-written literal here with its ruling, never a
 * silent consequence of a table edit. `tests/custody-ladders.test.ts` asserts
 * every entry still DIFFERS from the fixture, so an entry cannot outlive its
 * reason. The set was measured, not guessed: these four cells are the only
 * fixture answers rulings 212 and 226 moved.
 *
 * ⚠️ The inbound `damaged` cells are a VOCABULARY split, not only a new answer.
 * C1's stored inbound `damaged` held both a settled damage (a Subrent's
 * `settle_damaged`) and one received broken (`receive_damaged`); the retired-key
 * map is per ladder, so it reads the key as the OPEN `damaged` stage, and the
 * settled meaning became `damaged_settled` (ruling 307), which no retired key
 * names. Splitting stored `damaged` by its journal is the W2 rewrite's job.
 */
import type { BookingLadderType } from "../../src/schemas/mod.ts";

/** The fields a ruling may change on a cell, with their new values. */
export interface RuledAnswers {
  closed?: boolean;
  live?: number;
  status?: string;
  terminal?: boolean;
  live_key?: boolean;
  /** Forward offers a ruling OPENED, in the new transition vocabulary, appended after the cell's own. */
  offers_added?: readonly { transition: string; max: number; natural: boolean }[];
}

/** One changed cell: why, and what it reads now. */
export interface Ruled {
  ruling: string;
  answers: RuledAnswers;
}

const OUTBOUND_LOST: Ruled = {
  ruling: "212: an outbound loss is OPEN until the unit is found or marked not recovered (`lost_to_lost_unrecovered`)",
  answers: {
    closed: false,
    status: "active",
    offers_added: [{ transition: "lost_to_lost_unrecovered", max: 2, natural: false }],
  },
};

const INBOUND_DAMAGED: Ruled = {
  ruling: "226: inbound `damaged` is OPEN and live (a claim against the supplier) until settled into `damaged_settled` (307)",
  answers: { closed: false, live: 2, status: "active", terminal: false, live_key: true },
};

/** The changed cells. Hand-written: it is the claim under test. */
export const RULED: Readonly<Record<string, Ruled>> = {
  "outbound:rental:lost": OUTBOUND_LOST,
  "outbound:sale:lost": OUTBOUND_LOST,
  "inbound:rental:damaged": INBOUND_DAMAGED,
  "inbound:sale:damaged": INBOUND_DAMAGED,
};

/** `cell` with any ruled answers applied; `offers_added` is left for the offer pins to read. */
export function ruledCell<C extends object>(ladder: BookingLadderType, type: string, shape: string, cell: C): C {
  const ruled = RULED[`${ladder}:${type}:${shape}`];
  if (ruled === undefined) return cell;
  const { offers_added: _offers, ...answers } = ruled.answers;
  return { ...cell, ...answers };
}

/** The forward offers a ruling opened on `<ladder>:<type>:<shape>`. */
export function ruledOffersAdded(ladder: BookingLadderType, type: string, shape: string): readonly { transition: string; max: number; natural: boolean }[] {
  return RULED[`${ladder}:${type}:${shape}`]?.answers.offers_added ?? [];
}
