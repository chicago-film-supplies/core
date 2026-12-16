/**
 * core#125 — an invoice line moved inside its own order block still bills its
 * order line, through `path_source_item`.
 *
 * The order is `D / Grip / C-stand ×4` plus `D / Misc / Tripod`; the invoice
 * dragged the C-stand into Misc. Without the pointer the C-stand bills nothing
 * (its order line reads uninvoiced), order edits never reach it, and the diff
 * reports two unrelated rows. With it the row IS order line X, where it stands.
 *
 * Every expectation is written out by hand.
 */
import { assert, assertEquals } from "@std/assert";
import { FORMULAS } from "./helpers/formulas.ts";
import {
  docDestination,
  fdwOrderLine,
  invoiceDestinationPair,
  invoiceLineInput,
  type LineOverrides,
  orderDestination,
  orderGroup,
} from "./helpers/lines.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import {
  type DocDestinationType,
  type Invoice,
  type InvoiceDocItemType,
  type InvoiceDocLineItemType,
  type InvoiceDocOrderItemType,
  InvoiceSchema,
  isInvoiceLineItem,
  type Order,
  type OrderDocDestinationItemType,
  type OrderDocGroupItemType,
  type OrderDocItemType,
  type OrderDocLineItemType,
  OrderSchema,
} from "../src/schemas/mod.ts";
import { InvoiceDocLineItem, InvoiceItemInputLine } from "../src/schemas/mod.ts";
import {
  buildOrderScopedItems,
  resyncInvoiceLines,
  type InvoiceItem,
  invoiceScopeDividersMatch,
  orderLineClaimIssues,
  orderLineClaims,
  syncOrderToInvoiceSelective,
} from "../src/utils/invoices.ts";
import type { AccountedInvoice } from "../src/utils/quantityAccounting.ts";
import { computeDocumentDiffs, type DocumentDiffMap } from "../src/utils/documentDiff.ts";

import { billedAR, coverageOf, remainderView } from "./helpers/account.ts";
const O = "Order1AAAAAAAAAAAAAA";
const D = "0b6c3a51-6c1a-4f0e-9a51-6f1f2b9d0b01";
const GRIP = "0b6c3a51-6c1a-4f0e-9a51-6f1f2b9d0b02";
const MISC = "0b6c3a51-6c1a-4f0e-9a51-6f1f2b9d0b03";
const NEWG = "0b6c3a51-6c1a-4f0e-9a51-6f1f2b9d0b04";
const CSTAND = "ProdCstandAAAAAAAAAA";
const TRIPOD = "ProdTripodAAAAAAAAAA";
const ARM = "ProdArmAAAAAAAAAAAAA";

const line = (uid: string, path: string[], quantity = 1, baseCents = 1000): OrderDocLineItemType => fdwOrderLine(uid, path, quantity, baseCents);
const dest = (uid: string): OrderDocDestinationItemType => orderDestination(uid);
const group = (uid: string, name: string): OrderDocGroupItemType => orderGroup(uid, D, { name });

const X = [D, GRIP, CSTAND];
const AT = [D, MISC, CSTAND];

/** The order: Grip holds the C-stand ×4, Misc holds a tripod. */
const orderItems = (cstand: LineOverrides<OrderDocLineItemType> = {}): OrderDocItemType[] => [
  dest(D),
  group(GRIP, "Grip"),
  fdwOrderLine(CSTAND, X, 4, 1000, cstand),
  group(MISC, "Misc"),
  line(TRIPOD, [D, MISC, TRIPOD]),
];

const keys = (items: readonly { path: readonly string[] }[]) => items.map((it) => it.path.join("/"));
const byKey = (items: readonly InvoiceDocItemType[], k: string[]): InvoiceDocLineItemType | undefined => {
  const it = items.find((it) => it.path.join("/") === [O, ...k].join("/"));
  return it && isInvoiceLineItem(it) ? it : undefined;
};
const pointer = (row: InvoiceDocItemType | undefined) => (row && isInvoiceLineItem(row) ? row.path_source_item : undefined);
/** The projected LINE `uid`; throws on a divider or a miss, so a fixture cannot read the wrong row. */
function lineIn(items: readonly InvoiceDocItemType[], uid: string): InvoiceDocLineItemType {
  const it = items.find((r) => r.uid === uid);
  if (!it || !isInvoiceLineItem(it)) throw new Error(`no invoice line ${uid}`);
  return it;
}

/**
 * The invoice after an operator dragged the C-stand from Grip into Misc:
 * projected, the C-stand row lifted out and re-stated under Misc with its pointer.
 * `keepGrip: false` drops the now-empty Grip divider too.
 */
function movedInvoice(order: OrderDocItemType[] = orderItems(), opts: { quantity?: number; keepGrip?: boolean } = {}): InvoiceDocItemType[] {
  const projected = buildOrderScopedItems(order, O);
  const cstand = lineIn(projected, CSTAND);
  const rest = projected.filter((it) => it.uid !== CSTAND && (opts.keepGrip !== false || it.uid !== GRIP));
  return [
    ...rest,
    { ...cstand, path: [O, ...AT], quantity: opts.quantity ?? cstand.quantity, path_source_item: [...X] },
  ];
}

// ── The reader ──────────────────────────────────────────────────────

Deno.test("claims: a root claims its order line, a component follows by suffix, a self-pointer claims nothing", () => {
  const kit = [
    ...movedInvoice(),
    buildOrderScopedItems([line(ARM, [...AT, ARM])], O)[0],
    { ...buildOrderScopedItems([line(TRIPOD, [D, MISC, TRIPOD])], O)[0], path_source_item: [D, MISC, TRIPOD] },
  ];
  assertEquals([...orderLineClaims(kit, O)], [
    [AT.join("/"), X],
    [[...AT, ARM].join("/"), [...X, ARM]],
  ]);
});

// ── The sync ────────────────────────────────────────────────────────

Deno.test("🔴 sync: a component the order adds to a moved kit lands under the kit where it stands", () => {
  const K = [D, GRIP, TRIPOD];
  const COMP = [...K, ARM];
  const NEW = [...K, CSTAND];
  const prev = [dest(D), group(GRIP, "Grip"), line(TRIPOD, K), line(ARM, COMP), group(MISC, "Misc")];
  const next = [...prev.slice(0, 4), line(CSTAND, NEW), prev[4]];
  const projected = buildOrderScopedItems(prev, O);
  const at = (uid: string) => projected.find((r) => r.uid === uid)!;
  const lineAt = (uid: string) => lineIn(projected, uid);
  // The operator dragged the kit from Grip into Misc.
  const invoice = [
    at(D), at(GRIP), at(MISC),
    { ...lineAt(TRIPOD), path: [O, D, MISC, TRIPOD], path_source_item: K },
    { ...lineAt(ARM), path: [O, D, MISC, TRIPOD, ARM] },
  ];

  const out = syncOrderToInvoiceSelective(prev, next, invoice, O);

  assertEquals(keys(out).filter((k) => k.endsWith(TRIPOD) || k.endsWith(CSTAND)), [`${O}/${D}/${MISC}/${TRIPOD}`, `${O}/${D}/${MISC}/${TRIPOD}/${CSTAND}`], "one kit, and the new component under it");
  assertEquals(pointer(byKey(out, [D, MISC, TRIPOD, CSTAND])), NEW, "it still bills its order line");
  assertEquals(out.at(-1)!.uid, CSTAND, "after the kit's other components, inside Misc");
});

Deno.test("sync: a new row under a kit still at its own path is not adopted by a split-off claimant", () => {
  const K = [D, GRIP, TRIPOD];
  const NEW = [...K, CSTAND];
  const prev = [dest(D), group(GRIP, "Grip"), line(TRIPOD, K, 2), group(MISC, "Misc")];
  const next = [...prev.slice(0, 3), line(CSTAND, NEW), prev[3]];
  const projected = buildOrderScopedItems(prev, O);
  const at = (uid: string) => projected.find((r) => r.uid === uid)!;
  const lineAt = (uid: string) => lineIn(projected, uid);
  const invoice = [at(D), at(GRIP), { ...lineAt(TRIPOD), quantity: 1 }, at(MISC), { ...lineAt(TRIPOD), quantity: 1, path: [O, D, MISC, TRIPOD], path_source_item: K }];

  const out = syncOrderToInvoiceSelective(prev, next, invoice, O);

  assertEquals(byKey(out, NEW)?.uid, CSTAND, "under the kit that kept its place");
  assertEquals(pointer(byKey(out, NEW)), null);
});

Deno.test("🔴 sync: a moved line follows X's quantity and name, stays where the operator put it, keeps its pointer", () => {
  const prev = orderItems();
  const next = orderItems({ quantity: 6, name: "C-stand 40in" });
  const out = syncOrderToInvoiceSelective(prev, next, movedInvoice(), O);
  assertEquals(keys(out), [`${O}/${D}`, `${O}/${D}/${GRIP}`, `${O}/${D}/${MISC}`, `${O}/${D}/${MISC}/${TRIPOD}`, `${O}/${[...AT].join("/")}`]);
  const row = byKey(out, AT)!;
  assertEquals([row.quantity, row.name, pointer(row)], [6, "C-stand 40in", X]);
  assertEquals(byKey(out, X), undefined, "X is not re-projected at its own path");
});

Deno.test("sync: an UNCHANGED order leaves the moved line exactly as stored", () => {
  const stored = movedInvoice();
  assertEquals(syncOrderToInvoiceSelective(orderItems(), orderItems(), stored, O), stored);
});

Deno.test("🔴 sync: X moves on the order ⇒ the pointer re-points; the row stays put", () => {
  const prev = orderItems();
  const next = [dest(D), group(NEWG, "Lighting"), line(CSTAND, [D, NEWG, CSTAND], 4), group(MISC, "Misc"), line(TRIPOD, [D, MISC, TRIPOD])];
  const out = syncOrderToInvoiceSelective(prev, next, movedInvoice(), O);
  assertEquals(pointer(byKey(out, AT)), [D, NEWG, CSTAND]);
  assertEquals(byKey(out, [D, NEWG, CSTAND]), undefined, "X's new position is still held out");
});

Deno.test("sync: the order moves X onto the row's own position ⇒ the pointer clears", () => {
  const prev = orderItems();
  const next = [dest(D), group(GRIP, "Grip"), group(MISC, "Misc"), line(TRIPOD, [D, MISC, TRIPOD]), line(CSTAND, AT, 5)];
  const out = syncOrderToInvoiceSelective(prev, next, movedInvoice(), O);
  const row = byKey(out, AT)!;
  assertEquals([row.quantity, pointer(row)], [5, null], "cleared to `null` (ruling 204), never dropped");
  assertEquals(out.filter((it) => it.uid === CSTAND).length, 1);
});

Deno.test("🔴 sync: X removed — an unedited moved line goes; an overridden one stays, its pointer dropped (Q2)", () => {
  const prev = orderItems();
  const next = prev.filter((it) => it.uid !== CSTAND);
  assertEquals(byKey(syncOrderToInvoiceSelective(prev, next, movedInvoice(), O), AT), undefined, "unedited: gone with X");

  const kept = byKey(syncOrderToInvoiceSelective(prev, next, movedInvoice(prev, { quantity: 3 }), O), AT);
  assertEquals([kept?.quantity, pointer(kept)], [3, null], "overridden: kept, plainly invoice-authored");
});

Deno.test("sync: X removed takes the moved kit's components with it", () => {
  const prev = [...orderItems(), line(ARM, [...X, ARM], 4)];
  // Components follow their parent in the order array: put ARM right after the C-stand.
  prev.splice(3, 0, prev.pop()!);
  const stored = [...movedInvoice(prev), buildOrderScopedItems([line(ARM, [...AT, ARM], 4)], O)[0]];
  const next = prev.filter((it) => it.uid !== CSTAND && it.uid !== ARM);
  const out = syncOrderToInvoiceSelective(prev, next, stored, O);
  assertEquals(out.filter((it) => it.uid === CSTAND || it.uid === ARM), []);
});

Deno.test("🔴 sync: two rows claiming X (Q1) — a split pair does not follow a quantity edit; equal copies both do", () => {
  const prev = orderItems();
  const next = orderItems({ quantity: 6 });
  const own = lineIn(buildOrderScopedItems(prev, O), CSTAND);

  // Split 2 + 2: both differ from the order's 4, so both read overridden.
  const split = [...movedInvoice(prev, { quantity: 2 })];
  split.splice(2, 0, { ...own, quantity: 2 });
  const s = syncOrderToInvoiceSelective(prev, next, split, O);
  assertEquals([byKey(s, X)?.quantity, byKey(s, AT)?.quantity], [2, 2]);

  // Two full copies: both still equal the order, so both follow — a visible over-bill.
  const copies = [...movedInvoice(prev)];
  copies.splice(2, 0, own);
  const c = syncOrderToInvoiceSelective(prev, next, copies, O);
  assertEquals([byKey(c, X)?.quantity, byKey(c, AT)?.quantity], [6, 6]);
});

// ── Coverage and accounting ─────────────────────────────────────────

const divider: InvoiceDocOrderItemType = { uid: O, type: "order", name: "Order", description: "", path: [O] };
const START = "2026-09-06T00:00:00.000-05:00";
const END = "2026-09-11T00:00:00.000-05:00";
const PAIR_OVER = {
  dates: { charge_windows: [{ start: START, end: END }] },
  delivery: { uid: `dlv-${D}`, address: null, instructions: null, contact: null },
  collection: { uid: `col-${D}`, address: null, instructions: null, contact: null },
  customer_collecting: false,
  customer_returning: false,
  jurisdiction: null,
  exchange: null,
};
const pair = (): DocDestinationType => docDestination(D, PAIR_OVER);
const invoicePair = () => invoiceDestinationPair(D, O, PAIR_OVER);
const accounted = (scope: InvoiceDocItemType[]): AccountedInvoice => ({
  uid: "a", status: "issued", items: [divider, ...scope], destinations: [invoicePair()],
});

Deno.test("🔴 coverage: the moved line covers X — not uninvoiced, not an extra, and the remainder does not re-offer it", () => {
  const order = orderItems();
  const inv = accounted(movedInvoice());
  const coverage = coverageOf(O, order, [inv]);
  assertEquals([coverage.unaligned, coverage.uninvoiced, coverage.unmatched], [[], [], []]);

  const billed = billedAR(O, order, [inv]);
  assertEquals(billed.byPath.get(X.join("/"))?.quantity, 4);
  assertEquals(billed.byPath.has(AT.join("/")), false);

  assertEquals(remainderView(O, order, [inv], [pair()], { formulas: FORMULAS, holidays: [] }).lines, []);
});

Deno.test("coverage: claims are SUMMED — a split bills X in full, two copies over-bill it", () => {
  const order = orderItems();
  const own = lineIn(buildOrderScopedItems(order, O), CSTAND);
  const split = [...movedInvoice(order, { quantity: 1 })];
  split.splice(2, 0, { ...own, quantity: 3 });
  assertEquals(billedAR(O, order, [accounted(split)]).byPath.get(X.join("/"))?.quantity, 4);

  const copies = [...movedInvoice(order)];
  copies.splice(2, 0, own);
  assertEquals(billedAR(O, order, [accounted(copies)]).byPath.get(X.join("/"))?.quantity, 8);
});

Deno.test("🔴 alignment: X's emptied group gone from the invoice — aligned WITH the pointer, unaligned without", () => {
  const order = orderItems();
  const noGrip: InvoiceItem[] = movedInvoice(order, { keepGrip: false });
  assertEquals(invoiceScopeDividersMatch(noGrip, order, O), true, "the pointer says which line it bills");
  const unpointed = noGrip.map((it) => {
    const { path_source_item: _, ...rest } = it;
    return rest;
  });
  assertEquals(invoiceScopeDividersMatch(unpointed, order, O), false, "no pointer: billed elsewhere, fail closed");
});

Deno.test("🔴 accounting: a moved line in an invoice-AUTHORED group (a split's new group) still bills X", () => {
  const order = orderItems();
  const own = lineIn(buildOrderScopedItems(order, O), CSTAND);
  const scope = [
    ...buildOrderScopedItems(order, O).map((it) => it.uid === CSTAND ? { ...it, quantity: 3 } : it),
    { ...group(NEWG, "New Group"), path: [O, D, NEWG] },
    { ...own, quantity: 1, path: [O, D, NEWG, CSTAND], path_source_item: [...X] },
  ];
  const billed = billedAR(O, order, [accounted(scope)]);
  assertEquals([billed.unaligned, billed.byPath.get(X.join("/"))?.quantity], [[], 4]);
});

// ── The diff ────────────────────────────────────────────────────────

function summary(map: DocumentDiffMap["lines"]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, entries] of [...map].sort(([a], [b]) => a.localeCompare(b))) {
    out[k] = entries.map((e) =>
      e.kind === "quantity"
        ? `quantity(o${e.ordered} i${e.invoiced})`
        : e.kind === "moved"
        ? `${e.source.kind}:moved(${e.row} → ${e.order_line}${e.fields.length ? ` ${e.fields.map((f) => f.field).join(",")}` : ""})`
        : `${e.source.kind}:${e.kind}`
    );
  }
  return out;
}

function documents(scope: InvoiceDocItemType[]) {
  const items = orderItems();
  const ord: Order = { ...getTestDoc(OrderSchema, {}, { now: mockTimestamp }), uid: O, number: 1001, version: 1, status: "committed", items, destinations: [pair()] };
  const inv: Invoice = {
    ...getTestDoc(InvoiceSchema, {}, { now: mockTimestamp }),
    uid: "inv-1", number: 2241, version: 1, status: "draft", items: [divider, ...scope], destinations: [invoicePair()],
  };
  return { orders: [ord], invoices: [inv] };
}
const ctx = { formulas: FORMULAS, holidays: [] };

Deno.test("🔴 diff: ONE moved entry per side for a move — no not_on_source, no unbilled X", () => {
  const sources = documents(movedInvoice());
  const onInvoice = computeDocumentDiffs(sources, { kind: "invoice", uid: "inv-1" }, ctx);
  assertEquals(summary(onInvoice.lines), {
    [`${O}/${AT.join("/")}`]: [`order:moved(${O}/${AT.join("/")} → ${O}/${X.join("/")})`],
  });
  const onOrder = computeDocumentDiffs(sources, { kind: "order", uid: O }, ctx);
  assertEquals(summary(onOrder.lines), { [X.join("/")]: [`invoice:moved(${AT.join("/")} → ${X.join("/")})`] });
});

Deno.test("diff: a moved line's TERMS are compared against X; an over-bill across two claims is one quantity entry", () => {
  const order = orderItems();
  const own = lineIn(buildOrderScopedItems(order, O), CSTAND);
  const scope = movedInvoice(order).map((it) => it.uid === CSTAND ? { ...it, name: "Operator's C-stand" } : it);
  scope.splice(2, 0, own);
  const onOrder = computeDocumentDiffs(documents(scope), { kind: "order", uid: O }, ctx);
  assertEquals(summary(onOrder.lines), {
    [X.join("/")]: [`invoice:moved(${AT.join("/")} → ${X.join("/")} name)`, "quantity(o4 i8)"],
  });
});

// ── The write-time check (D3) ───────────────────────────────────────

Deno.test("🔴 D3: a pointer must sit in an order block and name a LINE of that order; unchanged ones are grandfathered", () => {
  const order = orderItems();
  const lines = (uid: string) => uid === O ? order : undefined;
  const items: InvoiceItem[] = [divider, ...movedInvoice(order)];
  assertEquals(orderLineClaimIssues(items, lines), [], "a valid move");

  const at = items.length - 1;
  const toGroup = items.map((it, i) => i === at ? { ...it, path_source_item: [D, GRIP] } : it);
  assertEquals(orderLineClaimIssues(toGroup, lines).map((i) => i.reason), ["not_a_line"], "a divider is not a line");
  const gone = items.map((it, i) => i === at ? { ...it, path_source_item: [D, GRIP, ARM] } : it);
  assertEquals(orderLineClaimIssues(gone, lines).map((i) => i.reason), ["not_a_line"]);
  assertEquals(orderLineClaimIssues(gone, lines, gone), [], "stored unchanged: the sync answers it, not a refusal");
  assertEquals(orderLineClaimIssues(items, () => undefined).map((i) => i.reason), ["order_unknown"]);

  // A standalone invoice: no order divider at all.
  const standalone: InvoiceItem[] = [{ ...byKey(movedInvoice(order), AT)!, path: [D, CSTAND] }];
  assertEquals(orderLineClaimIssues(standalone, lines).map((i) => i.reason), ["outside_order_block"]);
});

// ── The field ───────────────────────────────────────────────────────

Deno.test("field: a whole resync does not carry it: the row is back at its order line's own path", () => {
  const carried = resyncInvoiceLines(movedInvoice(), orderItems(), O).find((it) => it.uid === CSTAND)!;
  assertEquals(pointer(carried), null);
});

Deno.test("field: the stored line requires a non-empty path when present; the input line keeps it", () => {
  const stored = byKey(movedInvoice(), AT)!;
  assert(InvoiceDocLineItem.safeParse(stored).success);
  assertEquals(InvoiceDocLineItem.safeParse({ ...stored, path_source_item: [] }).success, false);
  const input = InvoiceItemInputLine.parse(invoiceLineInput({ uid: CSTAND, type: "rental", path: [O, ...AT], path_source_item: X }));
  assertEquals(input.path_source_item, X);
});
