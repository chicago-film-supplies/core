/**
 * One product's holdings for custody-chain tests (`utils/custody-chain.ts`):
 * one store with Shelf 1 (the product's default), Shelf 2 and a staging
 * location (the store's default staging and arrival location), a counted and
 * seeded ledger whose `quantity_staged` is read off the claims given.
 */
import { assert } from "@std/assert";
import { buildHoldings, type Holdings, type HoldingsInput } from "../../src/utils/custody-chain.ts";
import type { StagedClaim } from "../../src/utils/journal.ts";
import { type InventoryLedger, InventoryLedgerSchema } from "../../src/schemas/mod.ts";
import { getTestDoc } from "../../src/schemas/testing.ts";
import { bookingId, fid, legUid } from "./ids.ts";
import { mockTimestamp } from "./timestamp.ts";

export const PRODUCT = fid("cord");
export const LEG = legUid("leg1");
export const ORDER_B = bookingId(fid("order1"), PRODUCT, LEG);
export const OTHER_B = bookingId(fid("order2"), PRODUCT, LEG);
export const PURCHASE_B = bookingId(fid("purchase1"), PRODUCT, LEG);
export const ROW = [LEG, PRODUCT];
export const ROW2 = [LEG, fid("group2"), PRODUCT];

export const STORE = fid("store1");
export const SHELF = fid("shelf1"); // the product's default storage location
export const SHELF2 = fid("shelf2");
export const STAGE = fid("stagingback"); // the store's default staging location

export interface LocSpec {
  quantity: number;
  oos?: number;
}

/** A counted, seeded ledger: Shelf 1 (default), Shelf 2, Staging; `quantity_staged` from the claims. */
export function ledgerOf(spec: { shelf?: LocSpec; shelf2?: LocSpec; stage?: LocSpec }, claims: readonly StagedClaim[]): InventoryLedger {
  const staged = (uid: string) => claims.filter((c) => c.uid_location === uid).reduce((n, c) => n + c.quantity, 0);
  const row = (uid: string, name: string, s: LocSpec | undefined, role: "storage" | "staging", isDefault: boolean) => ({
    uid_location: uid,
    name,
    default: isDefault,
    max: null,
    quantity: s?.quantity ?? 0,
    quantity_out_of_service: s?.oos ?? 0,
    quantity_staged: staged(uid),
    role,
  });
  const locations = [
    row(SHELF, "Shelf 1", spec.shelf, "storage", true),
    row(SHELF2, "Shelf 2", spec.shelf2, "storage", false),
    row(STAGE, "Staging - Back", spec.stage, "staging", false),
  ];
  const total = locations.reduce((n, l) => n + l.quantity, 0);
  const oos = locations.reduce((n, l) => n + l.quantity_out_of_service, 0);
  return getTestDoc(InventoryLedgerSchema, {
    uid: PRODUCT,
    uid_product: PRODUCT,
    quantity_held: total,
    quantity_in_service: total - oos,
    quantity_out_of_service: oos,
    store_breakdown: [{ uid_store: STORE, name: "Main", default: true, crms_stock_level_id: null, quantity: total, locations }],
  }, { now: mockTimestamp });
}

export const claim = (uid_booking: string, path: string[], uid_location: string, quantity: number): StagedClaim => ({
  uid_booking,
  path_source_item: path,
  uid_location,
  quantity,
});

export function holdings(
  spec: Parameters<typeof ledgerOf>[0],
  claims: { outbound?: StagedClaim[]; inbound?: StagedClaim[] } = {},
  over: Partial<HoldingsInput> = {},
): Holdings {
  const outbound = claims.outbound ?? [];
  const inbound = claims.inbound ?? [];
  const h = buildHoldings({
    ledger: ledgerOf(spec, [...outbound, ...inbound]),
    claims: [...outbound.map((c) => ({ ...c, ladder: "outbound" as const })), ...inbound.map((c) => ({ ...c, ladder: "inbound" as const }))],
    arrival: { [STORE]: STAGE },
    ...over,
  });
  assert(h !== null);
  return h;
}


/** An UNCOUNTED ledger (`quantity_held: null`, `stock_method: "none"`): no count, no shelves. */
export function uncountedLedgerOf(): InventoryLedger {
  return getTestDoc(InventoryLedgerSchema, {
    uid: PRODUCT,
    uid_product: PRODUCT,
    stock_method: "none",
    quantity_held: null,
    quantity_in_service: null,
    quantity_out_of_service: 0,
    out_of_service_breakdown: { cleaning: 0, damaged: 0, maintenance: 0, lost: 0 },
    average_unit_cost: 0,
    total_cost_basis_cents: 0,
    store_breakdown: [],
    query_by_uid_store: [],
    query_by_uid_location: [],
  }, { now: mockTimestamp });
}

/** Holdings over {@link uncountedLedgerOf} (uncounted mode). */
export function uncountedHoldings(): Holdings {
  const h = buildHoldings({ ledger: uncountedLedgerOf(), claims: [], arrival: { [STORE]: STAGE } });
  assert(h !== null);
  return h;
}
