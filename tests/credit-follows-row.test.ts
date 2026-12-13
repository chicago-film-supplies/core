/**
 * A credit follows the billing row it names (core#139, owner ruling 4,
 * 2026-12-12): `repointCredits` moves the pointer when the row moves, and names
 * the credits that have no row left to follow. One function, both sides.
 */
import { assert, assertEquals } from "@std/assert";
import { SIDES, type Side } from "../src/schemas/mod.ts";
import { creditableLines, creditedRowRefusal } from "../src/utils/document-actions.ts";
import { repointCredits } from "../src/utils/quantityAccounting.ts";
import type { SourceHashKind } from "../src/utils/contentHash.ts";
import type { PathedItem } from "../src/utils/item-pairing.ts";
import { fixedPrice } from "./helpers/formulas.ts";
import { fid, legUid } from "./helpers/ids.ts";
import { billProductLine, creditNoteLine, invoiceLine } from "./helpers/lines.ts";
import { payableDocPrice } from "./helpers/payable.ts";

const O = fid("order");
const O2 = fid("otherorder");
const D = legUid("leg");
const G1 = legUid("group one");
const G2 = legUid("group two");
const X = fid("light");
const Y = fid("stand");
const BILL = fid("bill");

/** One billed row of 5 units, on each side's own line. */
const ROW: Record<Side, (path: string[], quantity?: number) => PathedItem & { type: string; name: string }> = {
  receivable: (path, quantity = 5) => invoiceLine({ uid: path.at(-1)!, type: "sale", path, quantity, price: fixedPrice(100) }),
  // The seed posts to no account, which is a kit header: nothing to credit on its own.
  payable: (path, quantity = 5) => billProductLine({ uid: path.at(-1)!, type: "sale", path, quantity, ledger_account: 5000, price: payableDocPrice(500) }),
};
/** A credit of `quantity` units of the row at `path`, under its bill's divider. */
const credit = (side: Side, path: string[], quantity = 2, o: { status?: string; uid_billing?: string } = {}) => {
  const line = { uid: path.at(-1)!, type: "sale" as const, path: [BILL, ...path], uid_billing: o.uid_billing ?? BILL, path_billing_item: path, quantity, price: { counts: [] } };
  return {
    uid: fid("credit"), status: o.status ?? "issued", version: 3,
    items: [{ uid: BILL, type: "billing", path: [BILL] }, side === "receivable" ? creditNoteLine(line) : billProductLine(line)] as const,
  };
};
const left = (side: Side, items: object[], credits: object[]) =>
  creditableLines(side, { uid: BILL, status: "issued", items: items as never }, { credits: credits as never, initiators: [] })
    .map((l) => [l.path.join("/"), l.units]);

for (const side of SIDES) {
  const row = ROW[side];
  Deno.test(`${side}: a moved row takes its credit's pointer with it, and nothing else on the credit moves`, () => {
    const was = [O, D, G1, X], now = [O, D, G2, X];
    const c = credit(side, was, 5);
    // The defect this exists for: unmoved, the credit is lost and the row reads fully creditable again.
    assertEquals(left(side, [row(now)], [c]), [[now.join("/"), 5]]);

    const { credits, stranded } = repointCredits({ uid: BILL, items: [row(was)] }, [row(now)], [c]);
    assertEquals(stranded, []);
    assertEquals(credits.length, 1);
    assertEquals(left(side, [row(now)], credits), [[now.join("/"), 0]]);
    // `path` is the credit's own row identity: it records where the line stood.
    assertEquals(credits[0], { ...c, items: [c.items[0], { ...c.items[1], path_billing_item: now }] });
    assertEquals(c.items[1].path_billing_item, was, "the input is not mutated");
  });

  Deno.test(`${side}: a credited row deleted, merged away or dragged to another initiator's block has nowhere to go`, () => {
    const was = [O, D, G1, X];
    const other = [O, D, G2, X];
    const refused = (stored: string[][], next: string[][], credits = [credit(side, was)]) => {
      const out = repointCredits({ uid: BILL, items: stored.map((p) => row(p)) }, next.map((p) => row(p)), credits);
      assertEquals(out.credits, []);
      return creditedRowRefusal(side, out.stranded);
    };
    for (const why of [
      refused([was], []),
      refused([was, other], [other]), // merged into the row that stayed
      refused([was, other], [[O, D, X]]), // both merged into a new place: which one went is a guess
      refused([was], [[O2, D, X]]),
    ]) assert(why?.includes("first"), String(why));
    assertEquals(refused([was, [O, D, G1, Y]], [was]), null, "an uncredited row may go");
    assertEquals(refused([was], [], [credit(side, was, 2, { status: "void" })]), null, "a void credit takes nothing");
    assertEquals(refused([was], [], [credit(side, was, 2, { uid_billing: fid("elsewhere") })]), null, "another document's credit");
  });
}

Deno.test("a row that stays rewrites nothing, and a pointer already stale is left as it was", () => {
  const row = ROW.receivable;
  const at = [O, D, G1, X];
  assertEquals(repointCredits({ uid: BILL, items: [row(at)] }, [row(at, 9)], [credit("receivable", at)]), { credits: [], stranded: [] });
  assertEquals(repointCredits({ uid: BILL, items: [row(at)] }, [row([O, D, X])], [credit("receivable", [O, D, G2, Y])]), { credits: [], stranded: [] });
});

Deno.test("edge: no saved PDF can go stale on a pointer move, because no source hash covers a credit", () => {
  // `SourceHashKind` is a closed union of order, packing-list and invoice: an
  // invoice's hash reads the invoice alone, and a credit has no saved PDF.
  // @ts-expect-error a credit-note kind would need its own excluded-field answer for `path_billing_item`
  const kind: SourceHashKind = "credit-note";
  assertEquals(kind, "credit-note");
});

for (const side of SIDES) {
  const row = ROW[side];
  const at = [O, D, G1, X];
  const cut = (from: number, to: number, ...credits: ReturnType<typeof credit>[]) =>
    repointCredits({ uid: BILL, items: [row(at, from)] }, [row(at, to)], credits).stranded;

  Deno.test(`${side}: a row is not cut below the units its credits took back`, () => {
    const four = credit(side, at, 4);
    const refused = cut(5, 1, four);
    assertEquals(refused.map((s) => s.units_left), [1]);
    const reason = creditedRowRefusal(side, refused)!;
    assert(reason.includes("than the 1 this would leave billed") && reason.includes("void the"), reason);
    assertEquals(cut(5, 4, four), [], "down to exactly what was credited is allowed");
    assertEquals(cut(5, 3, credit(side, at, 2), credit(side, at, 2)).length, 2, "credits are summed");
    assertEquals(cut(5, 1, credit(side, at, 4, { status: "void" })), [], "control: a void credit took nothing");
    assertEquals(cut(3, 3, four), [], "a row already short stays editable");
    assertEquals(cut(3, 4, four), [], "and may be raised");
  });
}
