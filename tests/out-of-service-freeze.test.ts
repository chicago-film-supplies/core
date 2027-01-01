/**
 * `OOS_FIELD_FREEZE` and its readers (`utils/out-of-service.ts`): nothing on a
 * closed record changes unless the same save reopens it (owner, 2026-12-11).
 */
import { assertEquals } from "@std/assert";
import { buildSupplierSnapshot } from "../src/schemas/mod.ts";
import { OOS_FIELD_CLASSES, OOS_FIELD_FREEZE, OOS_STATUSES, type OOSFieldClass, type OOSStatusType } from "../src/schemas/mod.ts";
import { type FreezableOOS, oosEditRefusal, oosEditReopens, oosFieldIsFrozen, type OOSRecordEdit } from "../src/utils/out-of-service.ts";

const NONE = { flagged: 0, away: 0, written_off: 0, returned_to_service: 0, returned_to_supplier: 0 };
const record = (status: OOSStatusType, over: Partial<FreezableOOS> = {}): FreezableOOS => ({
  number: 12,
  status,
  reason: "damaged",
  breakdown: { ...NONE, written_off: 2, returned_to_service: 1 },
  dates: { start: "2026-03-01T00:00:00.000-06:00", start_fs: null, end: "2026-03-09T00:00:00.000-05:00", end_fs: null },
  supplier: buildSupplierSnapshot({ uid: "sup1", name: "Repairs" }),
  destination: null,
  ...over,
});
/** One edit per class that moves it, and the same class echoed. */
const MOVES: Record<OOSFieldClass, { moved: OOSRecordEdit; echoed: OOSRecordEdit }> = {
  breakdown: {
    moved: { breakdown: { ...NONE, written_off: 2, returned_to_service: 1, flagged: 1 } },
    echoed: { breakdown: { ...NONE, written_off: 2, returned_to_service: 1 } },
  },
  reason: { moved: { reason: "cleaning" }, echoed: { reason: "damaged" } },
  status: { moved: { status: "active" }, echoed: {} },
  supplier: { moved: { supplier: null }, echoed: { supplier: { uid: "sup1" } } },
  // The same instant in UTC is no change.
  dates: { moved: { dates: { end: null } }, echoed: { dates: { end: "2026-03-09T05:00:00.000Z" } } },
  destination: { moved: { destination: { uid: "vendor" } }, echoed: { destination: null } },
};

Deno.test("every class has a row, and a move for this test", () => {
  assertEquals(Object.keys(OOS_FIELD_FREEZE), [...OOS_FIELD_CLASSES]);
  assertEquals(Object.keys(MOVES), [...OOS_FIELD_CLASSES]);
});

Deno.test("every class freezes on a closed record alone; an echo is never refused", () => {
  const closed: Record<OOSStatusType, boolean> = { active: false, complete: true, canceled: true };
  assertEquals(Object.keys(closed).sort(), [...OOS_STATUSES].sort());
  for (const status of OOS_STATUSES) {
    for (const cls of OOS_FIELD_CLASSES) {
      const r = record(status);
      // `active` is no change to an active record.
      const { moved, echoed } = MOVES[cls];
      assertEquals(oosFieldIsFrozen(r, cls), closed[status], `${status} ${cls}`);
      assertEquals(oosEditRefusal(r, moved)?.includes(`so its ${cls} cannot change`) ?? false, closed[status], `${status} ${cls}`);
      assertEquals(oosEditRefusal(r, echoed), null, `${status} ${cls} echoed`);
    }
  }
});

Deno.test("a save that takes units out of a resolved bucket reopens the record, and may edit it too", () => {
  for (const key of ["written_off", "returned_to_service", "returned_to_supplier"] as const) {
    const r = record("complete", { breakdown: { ...NONE, [key]: 3 } });
    const breakdown = { ...NONE, [key]: 2, flagged: 1 };
    assertEquals(oosEditReopens(r, { breakdown }), true, key);
    assertEquals(oosEditRefusal(r, { breakdown, reason: "cleaning", supplier: null, dates: { end: null } }), null, key);
    // Cancelling in the same save reopens nothing.
    assertEquals(oosEditReopens(r, { breakdown, status: "canceled" }), false, key);
    assertEquals(oosEditRefusal(r, { breakdown, status: "canceled" })?.includes("so its breakdown, status cannot change"), true, key);
  }
  // Leaving an open bucket is an ordinary move.
  assertEquals(oosEditReopens(record("active", { breakdown: { ...NONE, flagged: 2 } }), { breakdown: { ...NONE, away: 2 } }), false);
});

Deno.test("a record stored before `returned_to_supplier` reads the missing bucket as 0", () => {
  const { returned_to_supplier: _, ...four } = { ...NONE, written_off: 3 };
  // @ts-expect-error a legacy record lacks the bucket
  const r = record("complete", { breakdown: four });
  assertEquals(oosEditRefusal(r, { breakdown: { ...NONE, written_off: 3 } }), null);
});
