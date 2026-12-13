/**
 * A credit's row pointer follows the billing row it names (core#139, owner
 * ruling 4 of 2026-12-12): one rule, fired by each writer that can move a
 * billing row, under that writer's own transaction id.
 *
 * Not in `propagation/credit-notes.ts`: the rule belongs to the BILLING writers,
 * and it is the same on both sides.
 */
import type { CollectionRule, EnforcementRef, PropagationModule } from "./types.ts";
import type { RuleId, TransactionId } from "./ids.ts";

const CREDIT_FOLLOWS_ROW: EnforcementRef = {
  kind: "test",
  ref: "core/tests/credit-follows-row.test.ts::a moved row takes its credit's pointer with it, and nothing else on the credit moves",
  clause:
    "`repointCredits`, on both sides: a moved row's live credits name its new path, so the row reads already credited; the credit's own rows and paths are untouched; a row deleted, merged or moved to another initiator's block strands its credit. Says nothing about whether a given writer calls it.",
  gates: true,
};

type PointerSide = Pick<CollectionRule, "source" | "target" | "side">;
const RECEIVABLE: PointerSide = { source: "invoices", target: "credit-notes", side: "receivable" };
const PAYABLE: PointerSide = { source: "purchase-bills", target: "purchase-credits", side: "payable" };

function pointerRule(
  id: RuleId,
  transaction: TransactionId,
  sides: PointerSide,
  /** What the writer does when a credited row has nowhere to go. */
  stranded: string,
): CollectionRule {
  return {
    id,
    ...sides,
    mode: "co-write",
    invariant:
      "Every live credit line raised from a billing row names the path that row has NOW, so the units it took still count against the row. Only `path_billing_item` moves: the credit's own rows and paths record where the line stood. " +
      stranded,
    enforced_by: [CREDIT_FOLLOWS_ROW],
    trigger: "a write that moves a billing row a live credit names — the credits are read only when a row moved or went, and written in the same transaction",
    transaction,
    fields: [
      { source: ["items", "path"], target: ["items", "path_billing_item"], transform: "repointCredits — paired by path, then product and kit ancestry, then product" },
      { source: [], target: ["version"], transform: "+1 on each credit rewritten" },
    ],
  };
}

const EDIT_REFUSES = "A credited row an edit would delete, merge away or move to another initiator's block is refused (400 `ACTION_REFUSED`): the credit is voided first.";
const SYNC_SKIPS = "A sync never refuses for it: the whole billing document is left as it is, as a frozen one is, and the diff shows the difference.";

/** Everything `propagation/credit-pointer.ts` contributes to the propagation catalog. */
export const creditPointer: PropagationModule = {
  rules: [
    pointerRule("update-invoice:rows-to-credit-notes", "update-invoice", RECEIVABLE, EDIT_REFUSES + " A resync goes through the same call under this id."),
    pointerRule("update-order:invoice-rows-to-credit-notes", "update-order", RECEIVABLE, SYNC_SKIPS),
    pointerRule("update-purchase-bill:rows-to-purchase-credits", "update-purchase-bill", PAYABLE, EDIT_REFUSES),
    pointerRule("update-purchase:bill-rows-to-purchase-credits", "update-purchase", PAYABLE, SYNC_SKIPS),
    pointerRule("resync-purchase-bill:rows-to-purchase-credits", "resync-purchase-bill", PAYABLE, EDIT_REFUSES),
  ],
  transactions: [],
};
