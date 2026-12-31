/**
 * Aggregate definitions — DDD boundaries grouping collections under consistency roots.
 */
import type { AggregateDefinition } from "./types.ts";

export const aggregates: AggregateDefinition[] = [
  {
    id: "order",
    root: "orders",
    members: ["bookings", "stock", "fulfillments", "out-of-service"],
    description:
      "Rental/sale order lifecycle — from quote through active rental to completion. Event cards (deliver/pick-up/in-store) live in the cards aggregate but are cowritten by create-order / update-order to project the schedule onto the Dashboard. OOS records born from update-booking carry both bookings: and orders: entries in their sources[] so they surface on both detail pages.",
  },
  {
    id: "product",
    root: "products",
    members: ["webshop-products", "inventory-ledgers", "units", "unit-rosters"],
    description:
      "Product catalog and inventory state — the source of truth for what can be rented/sold",
  },
  {
    id: "organization",
    root: "organizations",
    members: [],
    description:
      "Customer/vendor organizations with billing, tax, and external system references",
  },
  {
    id: "contact",
    root: "contacts",
    members: [],
    description:
      "Individual people linked to organizations — delivery contacts, billing contacts",
  },
  {
    id: "invoice",
    root: "invoices",
    members: [],
    description:
      "Financial invoices generated from orders — syncs to Xero for accounting and payment tracking",
  },
  {
    id: "store",
    root: "stores",
    members: ["locations", "location-types"],
    description:
      "Physical storage locations and their capacity/layout configuration",
  },
  {
    id: "purchase",
    root: "purchases",
    members: ["purchase-bills", "purchase-credits"],
    description:
      "What CFS ordered from a supplier (the purchase), what the supplier billed and credited (bills and supplier credits), each its own document. Receipts are `purchase` movements in the transaction aggregate naming the purchase in sources[]; payments are payable settlements (api-cloudrun#1210).",
  },
  {
    id: "transaction",
    root: "transactions",
    members: ["out-of-service"],
    description:
      "Inventory movements (purchase, sale, adjustment, transfer) that modify ledger quantities",
  },
  {
    id: "reference-data",
    root: "",
    members: [
      "tags",
      "tracking-categories",
      "chart-of-accounts",
      "destinations",
      "holiday-dates",
    ],
    description:
      "Shared lookup data referenced by other aggregates — low velocity, high fan-out on change",
  },
  {
    id: "templates",
    root: "templates",
    members: ["templates-versions", "template-components"],
    description:
      "Git-canonical document templates. `templates` is a thin family (identity + rollups); `templates-versions` holds status-discriminated content projections (draft|published|archived) shared with template-component families; `template-components` is per-component families. Git is the source of truth for content — Firestore is a rebuildable projection. Each family carries a default thread (cards-style cowrite) for per-family chat, excluded from git rebuilds.",
  },
  {
    id: "threads",
    root: "threads",
    members: ["comments"],
    description:
      "Conversation primitive — every order, invoice, contact, organization, card, product, credit-note, out-of-service record and role — NINE entities — carries a default thread cowritten on creation. ⚠️ NOT movements: `propagation/threads.ts` records that they deliberately have none (900 of 917 stored transactions had an auto-cowritten thread and ZERO held a comment), and `TransactionSchema` carries no `uid_thread`, so a movement thread is unrepresentable rather than merely unwritten. This sentence named `transaction` and omitted `credit-notes` and `out-of-service` until 2026-08-17. Comments (Tiptap JSON + plain-text mirror) belong to a thread; threads carry 1..N polymorphic source refs so one conversation can surface on multiple detail pages (e.g. an event card's thread surfaces on both the card and its parent order).",
  },
  {
    id: "cards",
    root: "cards",
    members: ["lists"],
    description:
      "Generalized work-item surface — event cards (deliver/pick-up/in-store) cowritten from orders, plus to-dos, shopping items, and calendar entries. Lists are routable buckets (Field service, In-store, To do, Purchases). Cards drive the Dashboard's list/agenda/kanban/calendar/map views.",
  },
  {
    id: "files",
    root: "files",
    members: [],
    description:
      "Every stored file, uploaded or generated, one record each. A file hangs from the business record it belongs to and borrows that record's access; an image made from another hangs from the original.",
  },
  {
    id: "infrastructure",
    root: "",
    members: [
      "sessions",
      "auth-attempts",
      "passkeys",
      "email-verifications",
      "password-resets",
      "user-credentials",
      "rate-limits",
      "typesense-config",
      "cache-geocodes",
      "webhook-events",
    ],
    description: "System plumbing — auth, caching, search config",
  },
];
