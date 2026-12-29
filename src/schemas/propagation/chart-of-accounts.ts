/**
 * Chart-of-accounts propagation (core#177).
 *
 * ⚠️ **The transaction propagates nothing, by design.** Whether an account may
 * be used is checked when a line takes it, so a line that already holds a
 * switched-off account keeps it and no document needs rewriting.
 */
import type { PropagationModule, TransactionDefinition } from "./types.ts";

const accountTransactions: TransactionDefinition[] = [
  {
    id: "update-chart-of-accounts",
    description:
      "Sets whether receivable and payable lines may post to an account. Propagates nothing: a line that already holds the account keeps it.",
    steps: [],
  },
];

/** Everything `propagation/chart-of-accounts.ts` contributes to the propagation catalog. */
export const chartOfAccounts: PropagationModule = {
  rules: [],
  transactions: accountTransactions,
};
