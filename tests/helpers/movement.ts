/**
 * The minimal hand-written overrides that make `getTestDoc(MovementSchema, …)`
 * build at all (core#169). A movement is the one schema no single structural choice
 * satisfies: the id carries a kind code whose type is the movement's, the stored
 * money facts and ladder are the code's, and a booking-scoped custody movement
 * needs a `custody` / `ladder` / `uid_booking` / `path_source_item` set that agree.
 * All cross-field rules, so none is derivable from the structure.
 *
 * `tests/testing.test.ts` holds the asserted-length list of schemas needing such
 * knowledge, and its `transaction` entry is this constant; lifted here so the
 * movement tests build their base from it rather than from a form seed.
 *
 * @module
 */
import { movementMoneyFacts } from "../../src/schemas/mod.ts";

/** An outbound `prep` movement's booking: `{order}:{product}:{leg}`. */
export const MOVEMENT_BOOKING_ID = "AAAAAAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAA:9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48";

/** Overrides for `getTestDoc(MovementSchema, MOVEMENT_OVERRIDES, { now })`. */
export const MOVEMENT_OVERRIDES = {
  // `prep` is a `stage`, the walker's first enum member.
  uid: `00000000-0000-4000-8000-000000000000|prep|${MOVEMENT_BOOKING_ID}`,
  ladder: "outbound" as const,
  ...movementMoneyFacts("prep", "rental", []),
  uid_booking: MOVEMENT_BOOKING_ID,
  custody: { from: "quoted" as const, to: "staged" as const },
  // The row the booking spans (ruling 65a: present exactly when uid_booking is) —
  // the booking's leg, then its product.
  path_source_item: ["9c2f4a10-6b3d-4e57-8a91-0d5e7c3b2f48", "AAAAAAAAAAAAAAAAAAAA"],
};
