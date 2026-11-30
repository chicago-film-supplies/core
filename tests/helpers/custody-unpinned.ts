/**
 * The fixture cells the custody unification W1 pins do NOT compare, keyed
 * `<ladder>:<line type>`: where `CUSTODY_LADDERS` states the W2 meaning rather
 * than today's. Every one is UNREACHABLE today (`tests/custody-ladders.test.ts`
 * measures that from C1's recorded steps). A Buy past `held` (ruling 227's
 * return to vendor) and a settled-lost Buy have no answer today worth
 * freezing: today's predicates refuse to place a Buy there at all.
 *
 * Shared by every pin that reads closure (C3's predicates, C6's statuses), so
 * the exclusion is stated once.
 */
export const NOT_PINNED: Readonly<Record<string, readonly string[]>> = {
  "inbound:sale": ["transit_outbound", "sent_back", "lost"],
};

/** Is the fixture shape `shape` (one key, or `a+b`) on a cell the pins skip for `<ladder>:<type>`? */
export function isUnpinnedShape(cell: string, shape: string): boolean {
  const skip = NOT_PINNED[cell] ?? [];
  return shape.split("+").some((k) => skip.includes(k));
}
