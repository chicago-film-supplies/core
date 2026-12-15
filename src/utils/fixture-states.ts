/**
 * **Is this order in the state an e2e spec needs, and will it stay there?** —
 * one predicate per state, shared by the code that SEEDS a fixture and the code
 * that FINDS one (manager#342).
 *
 * 🔴 **Tooling only.** No runtime code in any consumer imports this. It exists
 * for `api-cloudrun/scripts/seed-dev-fixtures.ts` (which asserts each seed is
 * in its state) and manager's e2e needs resolver (which looks for a real order in
 * that state first, and falls back to a seed). Namespaced subpaths mean it ships
 * only where it is imported.
 *
 * ## Why this is in core
 *
 * The producer's check and the consumer's check are the same question, asked
 * from two repos: the seed script asks "is this seed still in its state?", the
 * resolver asks "is this real order in the state?". With the predicate in one
 * module their agreement is structural (the same argument as `fixture-pii.ts`).
 * A schema change that breaks a predicate fails HERE, in core's own typecheck
 * and tests, before a beta publishes, rather than as a stale seed that still
 * parses and quietly stops testing anything.
 *
 * ## Each state names the advisory finding it should produce, restated
 *
 * `custody_unbilled`, `line_unbilled` and `billed_beyond_initiator` are the
 * {@link InitiatorAdvisoryCode}s the manager's billing menu renders. The names
 * match ON PURPOSE: a spec picks an order in one of these states and asserts the
 * menu shows that finding. The predicates are NOT `initiatorBillingAdvisory`:
 * a spec whose expectation came from the code under test could only agree with
 * it. Each restates its finding from stored fields, and **conservatively**: it
 * may reject an order the advisory would flag (credits, CRMS-authored invoices,
 * substitutions, extension sections and exchange lines are refused outright), but an order it
 * accepts should produce the finding. When the two disagree on an accepted
 * order, that is a finding about one of them.
 *
 * ⚠️ **The limit:** a predicate reads through core's primitives
 * (`billingIsLive`, `orderLineClaims`, `hasCustodyHistory`), and so does the
 * advisory. A defect IN a primitive makes both agree, and no e2e can see it.
 * Core's own unit tests own the primitives.
 *
 * ## Stability: why a real order may be in a state today and not tomorrow
 *
 * A real order on dev is a prod mirror, replaced whole by the next prod write.
 * {@link fixtureSettled} answers "has the business finished moving this?":
 * every booking closed (`isBookingClosed`, which reads `stageCloses` off the
 * custody table, so a new stage lands in it by construction), at least one
 * live invoice and every one frozen, and no credit note still a draft. A state whose
 * {@link FixtureState.settleable} is `false` can never co-hold with it (it
 * requires no live invoice, and settled requires one), which is what makes a
 * seeded fallback necessary for it.
 *
 * ## What is NOT here
 *
 * Fetching the documents, and writing seeds. Core is platform-free and owns
 * construction, never a write boundary (core CLAUDE.md § *Seeding*): the seed
 * script writes through api-cloudrun's real writers, and the resolver reads
 * through the API.
 *
 * ```ts
 * import { FIXTURE_STATES, fixtureSettled } from "@cfs/core/utils/fixture-states";
 *
 * const ok = FIXTURE_STATES.line_unbilled.holds(docs) && fixtureSettled(docs);
 * ```
 *
 * @module
 */
import type { Booking, CreditNote, Invoice, Order } from "../schemas/mod.ts";
import { billingIsLive, billsOutOfService, isDividerItemType, isLineItemType } from "../schemas/mod.ts";
import { hasCustodyHistory, isBookingClosed } from "./bookings.ts";
import { extensionSectionTargets, invoiceIsFrozen, invoiceScopeDividersMatch, orderLineClaims } from "./invoices.ts";

/** Every document a fixture state is judged over, for ONE order. */
export interface FixtureDocs {
  /** The order. */
  order: Order;
  /** EVERY invoice linked to the order, live or not. */
  billing: readonly Invoice[];
  /**
   * EVERY credit note against the order. Only a credit's existence and status are
   * read, so the order's own `credit_notes` mirror serves as well as the documents
   * (the e2e resolver passes the mirror: credit notes are not readable through the
   * API's `/db` routes).
   */
  credits: readonly Pick<CreditNote, "uid" | "status">[];
  /** The order's outbound bookings. Rows whose `source` names another document are ignored. */
  bookings: readonly Booking[];
}

/** One state a spec can ask for. */
export interface FixtureState {
  /**
   * Whether the state can co-hold with {@link fixtureSettled}. `false` means a
   * real order in this state is always still moving, so a resolver must be
   * ready to fall back to a seed.
   */
  settleable: boolean;
  /** Whether the documents are in this state. Conservative: a `true` should be right; a `false` may miss. */
  holds(docs: FixtureDocs): boolean;
}

/** The states, in the order a reader meets them. */
export const FIXTURE_STATE_NAMES: readonly ["custody_unbilled", "line_unbilled", "billed_beyond_initiator"] = [
  "custody_unbilled",
  "line_unbilled",
  "billed_beyond_initiator",
];

/** A state's name. */
export type FixtureStateName = typeof FIXTURE_STATE_NAMES[number];

const pathKey = (path: readonly string[]): string => path.join("/");

const ownBookings = (d: FixtureDocs): Booking[] => d.bookings.filter((b) => b.source.uid === d.order.uid);

/** A canceled order shows only `billing_on_canceled`, so no state below holds on one. */
const isCanceled = (d: FixtureDocs): boolean => d.order.status === "canceled";

/** Items of one invoice under the order's scope divider. */
const scopedItems = (inv: Invoice, orderUid: string): Invoice["items"] =>
  inv.items.filter((it) => (it.path ?? [])[0] === orderUid);

/**
 * The line types the account reports as billed beyond the order: never a
 * `replacement` (it bills an out-of-service record) or a document-level fee.
 * Mirrors `quantityAccounting.ts`'s own set, which is not exported.
 */
const INVOICE_ONLY_TYPES: ReadonlySet<string> = new Set(["rental", "sale", "service", "surcharge"]);

/** Whether a row carries a substitution entry. */
const substitutes = (row: object): boolean =>
  "substituted_for" in row && Array.isArray(row.substituted_for) && row.substituted_for.length > 0;

/** Whether a row is an exchange line. */
const exchanges = (row: object): boolean =>
  "exchanged_for" in row && Array.isArray(row.exchanged_for) && row.exchanged_for.length > 0;

/**
 * The order-relative paths the live invoices bill, or `null` when the billing is
 * one this restatement refuses to read: a credit, a CRMS-authored invoice, a
 * substitution, an extension section, or a scope whose dividers do not match
 * the order's.
 */
function billedOrderPaths(d: FixtureDocs, live: readonly Invoice[]): Set<string> | null {
  if (d.credits.length > 0) return null;
  // A live CRMS-authored invoice makes the account refuse (`crms_blocked`): the
  // advisory says "not computed", never a finding. Found on dev order #10.
  if (live.some((inv) => (inv.crms_id ?? null) !== null)) return null;
  const billed = new Set<string>();
  for (const inv of live) {
    const scoped = scopedItems(inv, d.order.uid);
    if (extensionSectionTargets(scoped, d.order.uid).size > 0) return null;
    if (scoped.some(substitutes)) return null;
    // A structure the advisory cannot compare answers "not computed", never a finding.
    if (!invoiceScopeDividersMatch([...scoped], [...d.order.items], d.order.uid)) return null;
    const claims = orderLineClaims(scoped, d.order.uid);
    for (const it of scoped) {
      if (!isLineItemType(it.type)) continue;
      const rel = (it.path ?? []).slice(1);
      billed.add(pathKey(claims.get(pathKey(rel)) ?? rel));
    }
  }
  return billed;
}

/** The order's leaf lines: a line no other item sits beneath. Kit headers and exchange lines are excluded. */
function leafLines(order: Order): { path: string[]; quantity: number }[] {
  const items = order.items.filter((it) => it.path !== undefined) as Array<Order["items"][number] & { path: string[] }>;
  const parents = new Set(items.map((it) => pathKey(it.path.slice(0, -1))));
  return items
    .filter((it) => isLineItemType(it.type) && !parents.has(pathKey(it.path)) && !exchanges(it))
    .map((it) => ({ path: it.path, quantity: "quantity" in it && typeof it.quantity === "number" ? it.quantity : 0 }));
}

/** The states. See each entry for what it restates. */
export const FIXTURE_STATES: Readonly<Record<FixtureStateName, FixtureState>> = {
  /**
   * "Not invoiced": custody has moved units for a line the order still asks for,
   * and no live invoice exists. Read off the bookings (a booking with custody
   * history and a positive `quantity_ordered`), not the journal the advisory
   * reads, so the two are independent readings of one fact.
   */
  custody_unbilled: {
    settleable: false,
    holds: (d) =>
      !isCanceled(d) &&
      !d.billing.some(billingIsLive) &&
      ownBookings(d).some((b) => hasCustodyHistory(b) && (b.quantity_ordered ?? 0) > 0),
  },
  /** "N items not invoiced": a live invoice exists, and some leaf line with units is billed by no live invoice row. */
  line_unbilled: {
    settleable: true,
    holds: (d) => {
      if (isCanceled(d)) return false;
      const live = d.billing.filter(billingIsLive);
      if (live.length === 0) return false;
      const billed = billedOrderPaths(d, live);
      if (billed === null) return false;
      return leafLines(d.order).some((l) => l.quantity > 0 && !billed.has(pathKey(l.path)));
    },
  },
  /**
   * "N lines not on this order": a live invoice line, under one of the order's
   * destination dividers, that bills no path the order carries and claims no
   * order line.
   */
  billed_beyond_initiator: {
    settleable: true,
    holds: (d) => {
      if (isCanceled(d)) return false;
      const live = d.billing.filter(billingIsLive);
      if (live.length === 0 || billedOrderPaths(d, live) === null) return false;
      const orderPaths = new Set(d.order.items.map((it) => pathKey(it.path ?? [])));
      const dividers = new Set(d.order.items.filter((it) => isDividerItemType(it.type)).map((it) => it.uid));
      return live.some((inv) => {
        const scoped = scopedItems(inv, d.order.uid);
        const claims = orderLineClaims(scoped, d.order.uid);
        return scoped.some((it) => {
          const path = it.path ?? [];
          const rel = path.slice(1);
          // `billedOrderPaths` already refused any extension section in scope.
          return INVOICE_ONLY_TYPES.has(it.type) && !("out_of_service" in it && billsOutOfService(it)) &&
            rel.length >= 2 && dividers.has(rel[0]) &&
            !claims.has(pathKey(rel)) && !orderPaths.has(pathKey(rel));
        });
      });
    },
  },
};

/**
 * **Has the business finished moving this order?** Billed (at least one live
 * invoice, every one frozen: `invoiceIsFrozen`, so paid, credited or any
 * settlement), every booking closed, and no credit note still a draft. A
 * settled real order will not be moved by the next prod write, so a spec can
 * rely on it. An order not yet invoiced is never settled: invoicing it is the
 * business's next move.
 *
 * An order with no bookings counts as closed on custody (nothing to move).
 */
export function fixtureSettled(d: FixtureDocs): boolean {
  const live = d.billing.filter(billingIsLive);
  return live.length > 0 && live.every(invoiceIsFrozen) &&
    ownBookings(d).every(isBookingClosed) &&
    d.credits.every((c) => c.status !== "draft");
}
