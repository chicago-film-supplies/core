import { assertEquals } from "@std/assert";
import { FulfillmentLineItem, type FulfillmentItemType, type Order, OrderDocLineItem, OrderSchema } from "../src/schemas/mod.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { buildBookingIdFromSignature, componentSignatureHash } from "../src/utils/booking-id.ts";
import { bookingIdsByPath, computeOrderEditDelta } from "../src/utils/order-edit-delta.ts";
import type { SourceItemMovement } from "../src/utils/journal.ts";
import { fid, legUid } from "./helpers/ids.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

/**
 * `computeOrderEditDelta` is the ONE decision both the api's fulfillment sync
 * and the manager's removal prompt make (api-cloudrun#1147): which previous
 * rows an order edit must keep, at what quantity, on which booking. The rule is
 * `computeCustodyEdit`'s and is worked by hand in `tests/custody-edit.test.ts`;
 * these arms pin what the order adds: its rows, grains and legs.
 */

const ORDER = fid("editdeltaorder");
const A = fid("productA");
const KIT = fid("productKit");
const LEG_1 = legUid("leg-1");
const LEG_2 = legUid("leg-2");
const G1 = "11111111-1111-4111-8111-111111111111";
const G2 = "22222222-2222-4222-8222-222222222222";

const BASE = getTestDoc(OrderSchema, { uid: ORDER, created_at: mockTimestamp, updated_at: mockTimestamp }, {
  now: mockTimestamp,
});

interface Row {
  uid: string;
  quantity: number;
  leg?: string;
  group?: string;
  /** A product to nest under: a component, whose grain carries a signature. */
  parent?: string;
}

const pathOf = (r: Row): string[] => [
  r.leg ?? LEG_1,
  ...(r.group === undefined ? [] : [r.group]),
  ...(r.parent === undefined ? [] : [r.parent]),
  r.uid,
];

/**
 * An order over `legs`, emitting each leg's divider, then each group divider
 * and kit parent before the first row under it (`groupByDestination` reads the
 * ARRAY, so a row out of place lands on the wrong leg).
 */
function order(rows: Row[], legs: string[] = [LEG_1, LEG_2]): Order {
  const items: Order["items"] = [];
  for (const leg of legs) {
    items.push({ uid: leg, type: "destination", name: "Leg", description: "", path: [leg] });
    const seen = new Set<string>();
    for (const r of rows.filter((x) => (x.leg ?? LEG_1) === leg)) {
      if (r.group !== undefined && !seen.has(r.group)) {
        seen.add(r.group);
        items.push({ uid: r.group, type: "group", name: "Group", description: "", path: [leg, r.group] });
      }
      if (r.parent !== undefined && !seen.has(r.parent)) {
        seen.add(r.parent);
        items.push(line(r.parent, 1, [leg, ...(r.group === undefined ? [] : [r.group]), r.parent]));
      }
      items.push(line(r.uid, r.quantity, pathOf(r)));
    }
  }
  return { ...BASE, destinations: legs.map((uid) => ({ ...BASE.destinations[0], uid })), items };
}

/** A `sale` line: a rental obliges `price.replacement_cents`, which is noise here. */
function line(uid: string, quantity: number, path: string[]): Order["items"][number] {
  return getTestDoc(OrderDocLineItem, { uid, type: "sale", quantity, path, zero_priced: path.length > 2 ? false : null });
}

/** `n` units of the row at `path` out with the customer. */
const out = (path: string[], quantity: number): SourceItemMovement => ({
  ladder: "outbound",
  path_source_item: path,
  custody: { from: "committed", to: "held" },
  quantity,
});

/** The fulfillment as the order projects it, every row at the order's quantity. */
const projected = (o: Order): FulfillmentItemType[] =>
  o.items.flatMap((i) =>
    "quantity" in i ? [getTestDoc(FulfillmentLineItem, { uid: i.uid, type: "sale", quantity: i.quantity, path: i.path })] : []
  );

function delta(prev: Order, next: Order, movements: SourceItemMovement[]) {
  return computeOrderEditDelta({ prevOrder: prev, nextOrder: next, fulfillmentRows: projected(prev), movements, pending: [] });
}

Deno.test("two rows share a booking: only the row that was handled is kept", () => {
  const a = { uid: A, quantity: 2, group: G1 };
  const b = { uid: A, quantity: 2, group: G2 };
  const bookingId = buildBookingIdFromSignature(ORDER, A, LEG_1, null);
  const d = delta(order([a, b]), order([]), [out(pathOf(a), 2)]);
  assertEquals(d.keepFor(pathOf(a)), { quantity: 2, quantity_ordered: 0, sameGrain: false, handled: 2, bookingId });
  assertEquals(d.keepFor(pathOf(b)), undefined);
  assertEquals([d.isHandled(pathOf(a)), d.isHandled(pathOf(b))], [true, false]);
});

Deno.test("the grain is the booking: a leg move and a drag out of a kit both leave the handled row behind", async (t) => {
  await t.step("a leg move", () => {
    const from = { uid: A, quantity: 2, leg: LEG_1 };
    const to = { uid: A, quantity: 2, leg: LEG_2 };
    const d = delta(order([from]), order([to]), [out(pathOf(from), 2)]);
    assertEquals([d.keepFor(pathOf(from))?.sameGrain, d.isWithheld(pathOf(to))], [false, true]);
    // Both legs survive, so no pair is kept on the leg's account.
    assertEquals(d.keptLegUids.size, 0);
  });

  await t.step("a component dragged out of its kit", () => {
    const inKit = { uid: A, quantity: 2, parent: KIT };
    const loose = { uid: A, quantity: 2 };
    const d = delta(order([inKit]), order([loose]), [out(pathOf(inKit), 2)]);
    assertEquals(d.keepFor(pathOf(inKit))?.bookingId, buildBookingIdFromSignature(ORDER, A, LEG_1, componentSignatureHash(pathOf(inKit))));
    assertEquals(d.isWithheld(pathOf(loose)), true);
  });

  await t.step("control: a regroup keeps its grain", () => {
    const from = { uid: A, quantity: 2, group: G1 };
    const to = { uid: A, quantity: 2, group: G2 };
    assertEquals(delta(order([from]), order([to]), [out(pathOf(from), 2)]).isWithheld(pathOf(to)), false);
  });
});

Deno.test("a removed leg holding a handled row is kept; one holding none is not", () => {
  const one = { uid: A, quantity: 1, leg: LEG_1 };
  const d = delta(order([one, { uid: A, quantity: 1, leg: LEG_2 }]), order([], []), [out(pathOf(one), 1)]);
  assertEquals([...d.keptLegUids], [LEG_1]);
});

Deno.test("bookingIdsByPath: every bookable row and the booking it books into — dividers excluded, components signed", () => {
  const ord = order([
    { uid: A, quantity: 2, group: G1 },
    { uid: A, quantity: 1, group: G2 },
    { uid: A, quantity: 1, parent: KIT, leg: LEG_2 },
  ]);
  const top = buildBookingIdFromSignature(ORDER, A, LEG_1, null);
  const component = buildBookingIdFromSignature(ORDER, A, LEG_2, componentSignatureHash([LEG_2, KIT, A]));
  assertEquals(bookingIdsByPath(ord).map((r) => [r.path.join("/"), r.bookingId]), [
    // Two groups, one leg, one product: ONE grain, so one id on both rows.
    [`${LEG_1}/${G1}/${A}`, top],
    [`${LEG_1}/${G2}/${A}`, top],
    [`${LEG_2}/${KIT}`, buildBookingIdFromSignature(ORDER, KIT, LEG_2, null)],
    [`${LEG_2}/${KIT}/${A}`, component],
  ]);
  // The component's id is the 4-segment form, distinct from the top-level one.
  assertEquals(component === top, false);
});
