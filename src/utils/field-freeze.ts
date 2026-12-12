/**
 * **May an operator still change this field of an initiator or a custody
 * document?** — the readers over `INITIATOR_FIELD_FREEZE` and
 * `CUSTODY_FIELD_FREEZE`, and the only way to read either. `true` means frozen.
 * The billing twin is `invoiceFieldIsFrozen` (`@cfs/core/utils/invoices`).
 *
 * @module
 */
import {
  type BookingBreakdown,
  type BookingLadderType,
  CUSTODY_FIELD_FREEZE,
  type CustodyFieldClass,
  INITIATOR_FIELD_FREEZE,
  type InitiatorFieldClass,
  type InitiatorStatus,
  type Side,
  TERMINAL_ORDER_STATUSES,
} from "../schemas/mod.ts";
import { lineCustodyOfNet } from "./journal.ts";

/**
 * One initiator line's facts. `received` and `touched` are optional because a
 * caller may not hold both, but a class that reads a missing one THROWS: an
 * unknown is never answered as "not frozen".
 */
export interface InitiatorLineFacts {
  /** The line's `type`. */
  type: string;
  /**
   * Units custody has moved for the line. The caller's own figure: `unit_cost`
   * counts every receipt row the line prices, stand-ins included
   * (`receiptPathsPricedBy`); `hire_start` counts the line's own.
   */
  received?: number;
  /** `initiatorLineTouched` (`@cfs/core/utils/document-actions`): billed, or custody has moved units for it. */
  touched?: boolean;
}

/**
 * **Is this class of field frozen on this order or purchase?**
 *
 * A class the side has no field for (`not_applicable`), or the line's type does
 * not carry (`line_types`), is never frozen.
 *
 * @param initiator the status the write will LEAVE the initiator at, so one write
 *   may reopen and edit. `null` where the caller holds none, which only a
 *   line-scope class allows.
 * @throws Error when the class reads a fact the caller did not state.
 */
export function initiatorFieldIsFrozen(
  side: Side,
  initiator: { status: InitiatorStatus } | null,
  cls: InitiatorFieldClass,
  line?: InitiatorLineFacts,
): boolean {
  const row = INITIATOR_FIELD_FREEZE[cls];
  const stated = <T>(fact: T | null | undefined, name: string): T => {
    if (fact === null || fact === undefined) throw new Error(`initiatorFieldIsFrozen: "${cls}" reads ${name}, which the caller did not state`);
    return fact;
  };
  if (row.scope === "line") stated(line, "the line");
  if ("not_applicable" in row.members[side]) return false;
  if (row.line_types !== null && !(row.line_types as readonly string[]).includes(stated(line, "the line").type)) return false;
  switch (row.frozen_when) {
    case "canceled":
      return stated(initiator, "the status").status === "canceled";
    case "finished":
      return TERMINAL_ORDER_STATUSES.includes(stated(initiator, "the status").status);
    case "units_in":
      return stated(line?.received, "the line's received units") > 0;
    case "touched":
      return stated(line?.touched, "whether the line is touched");
  }
}

/** A custody row's quantity edit, as {@link custodyFieldIsFrozen} judges it. */
export interface CustodyRowEdit {
  /** Units that came in or went out at the row: {@link rowUnitsIn}. */
  units_in: number;
  /** The row's quantity before the edit. */
  quantity: number;
  /** The quantity the edit states; 0 when it removes the row. */
  next_quantity: number;
}

/**
 * **How many units of this custody row are in: the floor under its quantity.**
 * One count for a fulfillment row and a receipt row, the writers' and the
 * editors' alike: the ladder's received units (`lineCustodyOfNet`), returned and
 * lost ones included. On the inbound ladder a unit still in transit to CFS is not in.
 *
 * @param stages the row's own net custody by stage, never its booking's: two rows may share one
 * @param swap units this same edit moves by a substitution: `out` to the row
 *   standing in for this one, `in` from the row this one stands in for. Only
 *   staged units follow a swap, so no more than the row's own come off.
 */
export function rowUnitsIn(
  ladder: BookingLadderType,
  stages: Readonly<Partial<BookingBreakdown>>,
  swap: { out?: number; in?: number } = {},
): number {
  return lineCustodyOfNet(ladder, stages).received - Math.min(swap.out ?? 0, stages.staged ?? 0) + (swap.in ?? 0);
}

/**
 * **Would this edit change a frozen field of a fulfillment or receipt row?** One
 * rule for both sides. A picker's input may therefore go as low as
 * `min(quantity, units_in)` and as high as it likes.
 */
export function custodyFieldIsFrozen(cls: CustodyFieldClass, edit: CustodyRowEdit): boolean {
  switch (CUSTODY_FIELD_FREEZE[cls].frozen_when) {
    case "below_units_in":
      return edit.next_quantity < edit.units_in && edit.next_quantity < edit.quantity;
  }
}
