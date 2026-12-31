/**
 * Transactions with nothing to propagate through their own record, declared
 * because the activity feed records each as an ACTION, and an action id is a
 * declared transaction's (`FEED_ACTION_IDS`, `../feed.ts`).
 *
 * `steps: []` on every one. Either the write touches one document, or its cascade
 * is a single rule logged on its own after the commit (`logPropagation`), which
 * the description names. Give one a step and it belongs in the file that owns
 * the rule.
 */
import type { PropagationModule, TransactionDefinition } from "./types.ts";

const recordedActions: TransactionDefinition[] = [
  {
    id: "create-list",
    description:
      "Creates a list for cards. Propagates nothing.",
    steps: [],
  },
  {
    id: "update-list",
    description:
      "Edits a list. Propagates nothing: a card names its list by uid.",
    steps: [],
  },
  {
    id: "delete-list",
    description:
      "Deletes a list no card is on. Propagates nothing: the guard refuses a list still in use.",
    steps: [],
  },
  {
    id: "update-card",
    description:
      "Edits one card. Propagates nothing: a card's calendar event follows from the database event.",
    steps: [],
  },
  {
    id: "update-thread",
    description:
      "Edits a thread's title, status or people. Propagates nothing.",
    steps: [],
  },
  {
    id: "update-comment",
    description:
      "Edits a comment's text. Propagates nothing: the thread's count does not move.",
    steps: [],
  },
  {
    id: "react-to-comment",
    description:
      "Adds or removes one person's reaction to a comment. Propagates nothing.",
    steps: [],
  },
  {
    id: "create-tag",
    description:
      "Creates a tag. Propagates nothing: no product names it yet.",
    steps: [],
  },
  {
    id: "update-tag",
    description:
      "Edits a tag. Its name reaches products after the commit, as the single rule `update-tag:name-to-products`.",
    steps: [],
  },
  {
    id: "delete-tag",
    description:
      "Deletes a tag. It leaves the products that held it after the commit, as the single rule `delete-tag:remove-from-products`.",
    steps: [],
  },
  {
    id: "create-tracking-category",
    description:
      "Creates a tracking category. Propagates nothing in CFS; its Xero option is made after the commit.",
    steps: [],
  },
  {
    id: "update-tracking-category",
    description:
      "Edits a tracking category. Its name reaches products after the commit, as the single rule `update-tracking-category:name-to-products`.",
    steps: [],
  },
  {
    id: "create-location-type",
    description:
      "Creates a location type. Propagates nothing: no location uses it yet.",
    steps: [],
  },
  {
    id: "update-location-type",
    description:
      "Edits a location type. Its capacities reach locations after the commit, as the single rule `update-location-type:capacities-to-locations`.",
    steps: [],
  },
  {
    id: "create-store",
    description:
      "Creates a store. Clearing the old default is the single rule `create-store:unset-sibling-defaults`, logged on its own.",
    steps: [],
  },
  {
    id: "update-store",
    description:
      "Edits a store. Its two rules (`update-store:unset-sibling-defaults`, `update-store:deactivate-locations`) are logged on their own.",
    steps: [],
  },
  {
    id: "create-destination",
    description:
      "Creates a destination for an address no stored one matches, during another save. Propagates nothing.",
    steps: [],
  },
  {
    id: "update-billing-settings",
    description:
      "Edits the billing settings. Propagates nothing: they are read when a document is billed.",
    steps: [],
  },
  {
    id: "update-file-settings",
    description:
      "Edits the file settings. Propagates nothing: they are read when a file is added.",
    steps: [],
  },
  {
    id: "update-pricing-settings",
    description:
      "Edits the pricing settings. Propagates nothing: they are read when a line is priced.",
    steps: [],
  },
  {
    id: "update-transaction",
    description:
      "Edits the notes and references of a stock movement. Propagates nothing: its units and cost are not editable.",
    steps: [],
  },
  {
    id: "resync-invoice",
    description:
      "Takes an invoice's lines from its orders again, replacing what was changed on it. Writes the invoice alone.",
    steps: [],
  },
  {
    id: "resync-order-tax",
    description:
      "Works out an order's taxes again on the catalog as it is now. The order and the invoices that follow it are the rules of `update-order`.",
    steps: [],
  },
  {
    id: "recompute-order-bookings",
    description:
      "Works out an order's bookings again from its lines, for a repair. Logged as the single rule `update-order:order-to-bookings`.",
    steps: [],
  },
  {
    id: "regenerate-holiday-dates",
    description:
      "Works out a holiday's future dates again. Logged as the single rule `holiday-definition:materialize-dates`.",
    steps: [],
  },
  {
    id: "register-user",
    description:
      "Creates the login of a person who registered. It links no contact and stores no password: those are `complete-registration`'s.",
    steps: [],
  },
  {
    id: "import-credit-note-from-xero",
    description:
      "Adds a credit note that was made in Xero, with its thread. Propagates nothing.",
    steps: [],
  },
  {
    id: "sync-chart-of-accounts",
    description:
      "Takes the accounts Xero holds. Propagates nothing: a line that already holds an account keeps it.",
    steps: [],
  },
];

// ── Module ──────────────────────────────────────────────────────────
/** Everything `propagation/recorded-actions.ts` contributes to the propagation catalog. */
export const recordedActionsModule: PropagationModule = {
  rules: [],
  transactions: recordedActions,
};
