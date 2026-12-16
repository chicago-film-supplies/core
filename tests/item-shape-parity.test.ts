/**
 * The three grains' line items must share ONE instance per common field.
 *
 * ## What this replaces, and why it is stronger
 *
 * `orders`, `invoices` and `fulfillments` restated `uid`/`name`/`description`/
 * `quantity`/`path`/`zero_priced` independently, and three of the six had
 * already drifted by 2026-09-09: the invoice's `name` was a bare `z.string()`
 * where the other two were `.min(1).max(100)`, and its `quantity` was `z.int()`
 * with no `.min(0)`. So an invoice line could store an empty name and a negative
 * quantity that the order line it was billed from could not.
 *
 * All three grains now SPREAD `LineItemCore`, behind their own `type` — see
 * `_items.ts` for the measurement that licensed it, and for the ruling it
 * replaced. So a grain that OMITS a shared field is a compile error and this
 * test no longer has to catch that case.
 *
 * 🔴 **It is still required, for the case a spread structurally cannot see.** A spread cannot
 * see a grain SHADOWING a shared key — `{ ...LineItemCore, name: z.string() }`
 * compiles, and the later key silently wins. That is precisely how `name` and
 * `quantity` drifted. Instance identity catches both directions: a grain that
 * omits a shared field, and a grain that re-declares one.
 *
 * 🔴 **Instance identity is the assertion, not structural equality.** Two
 * separately-declared `z.string().min(1).max(100)` nodes are structurally
 * identical and are still a defect, because `z.globalRegistry` is a WeakMap
 * keyed on the instance: the copy carries none of the base's `.meta()`, and a
 * dropped `pii` tag is invisible to `tests/pii.test.ts` by construction. Only
 * `===` sees that.
 *
 * ⚠️ Reached through the PUBLIC collection schemas rather than by importing the
 * un-annotated Inner consts, so what is checked is what a consumer can actually
 * parse with. A grain that shared the instance internally and exported something
 * else would pass an import-based check and fail this one.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import type { z } from "zod";
import { fdwPrice } from "./helpers/formulas.ts";
import { invoiceLine } from "./helpers/lines.ts";
import {
  LEDGER_POSTING_FIELDS,
  LedgerPostingCore,
  PayableKitLedgerAccount,
  LINE_TAX_FIELDS,
  LineItemCore,
  ReceivableLedgerAccount,
  LineTaxCore,
} from "../src/schemas/_items.ts";
import { classifySharedFields } from "../src/utils/shared-fields.ts";
import { pickLinePostingFields, pickLineTaxFields } from "../src/utils/invoices.ts";
import { COA_REVENUE_CODES, InvoiceDocItem, schemas, SIDE_CONTRACTS } from "../src/schemas/mod.ts";
import { PayablePriceMoneyCore } from "../src/schemas/purchase.ts";
import { STATED_TOTAL_GROUP, StatedCore } from "../src/schemas/_line-money.ts";

/**
 * A zod node read through its internals, which is all these walkers do. Typed
 * rather than `any`: every `ZodType` is assignable to it, so reaching a schema
 * through `schemas[...]` needs no cast.
 */
interface ZDef {
  type?: string;
  shape?: Record<string, ZNode>;
  innerType?: ZNode;
  in?: ZNode;
  schema?: ZNode;
  element?: ZNode;
  options?: ZNode[];
  values?: string[];
  entries?: Record<string, string>;
}
type ZNode = z.ZodType & { _zod: { def: ZDef } };

const defOf = (node: ZNode | undefined): ZDef => {
  if (node === undefined) throw new Error("the schema walk reached a missing node");
  return node._zod.def;
};
const shapeOfNode = (node: ZNode | undefined): Record<string, ZNode> => {
  const shape = defOf(node).shape;
  if (shape === undefined) throw new Error("the schema walk reached a node with no shape");
  return shape;
};
/** The `items` array's element union of a collection's schema, walking through its wrappers. */
function itemsElement(root: ZNode, collection: string): ZNode {
  const itemsField = shapeOfNode(root).items;
  // `items` is `z.array(...).default([])` at every grain.
  const arr = defOf(itemsField).innerType ?? itemsField;
  assertEquals(defOf(arr).type, "array", `${collection}: items is not an array`);
  return defOf(arr).element!;
}

const GRAINS = ["orders", "invoices", "fulfillments"] as const;

/**
 * The line-item arm of a grain's `items` union.
 *
 * Discriminated by `type` being an `enum` — every divider arm declares a
 * `z.literal()` ("destination", "group", the invoice's "order"), and only the
 * line arm carries a vocabulary. That is a structural fact about the unions, not
 * a name match, so it survives a new divider being added.
 */
function lineArmShape(collection: (typeof GRAINS)[number]): Record<string, ZNode> {
  const union = itemsElement(schemas[collection], collection);
  assertEquals(defOf(union).type, "union", `${collection}: items element is not a union`);

  const arms = (defOf(union).options ?? []).filter((o) => defOf(shapeOfNode(o).type).type === "enum");
  assertEquals(arms.length, 1, `${collection}: expected exactly one line-item arm, got ${arms.length}`);
  return shapeOfNode(arms[0]);
}

Deno.test("every LineItemCore field is present on all three grains", () => {
  const missing: string[] = [];
  for (const grain of GRAINS) {
    const shape = lineArmShape(grain);
    for (const key of Object.keys(LineItemCore)) {
      if (!(key in shape)) missing.push(`${grain}.items[].${key}`);
    }
  }
  assertEquals(
    missing,
    [],
    "A shared line-item field is absent from a grain. Add it, or remove it from " +
      "LineItemCore — a field on two of three grains is the drift this module exists to stop:\n" +
      missing.join("\n"),
  );
});

Deno.test("every shared field is the SAME INSTANCE at all three grains", () => {
  const drifted: string[] = [];
  for (const grain of GRAINS) {
    const shape = lineArmShape(grain);
    for (const [key, canonical] of Object.entries(LineItemCore)) {
      if (!(key in shape)) continue; // reported by the arm above
      if (shape[key] !== canonical) {
        drifted.push(`${grain}.items[].${key} — re-declared instead of referencing LineItemCore.${key}`);
      }
    }
  }
  assertEquals(
    drifted,
    [],
    "A grain re-declared a shared field. It may be byte-identical today and it is " +
      "still a defect: `.meta()` is registered per INSTANCE, so the copy carries " +
      "none of the base's pii/column/label tags and nothing else would notice:\n" +
      drifted.join("\n"),
  );
});

Deno.test("LineItemCore is not vacuous", () => {
  // The failure mode this arm exists for: someone empties LineItemCore, or the
  // walk above stops finding line arms, and both tests above pass by iterating
  // nothing. Same shape as `meta-preservation.test.ts`'s non-vacuity gate.
  assert(Object.keys(LineItemCore).length >= 6, "LineItemCore has lost fields");
  for (const grain of GRAINS) {
    assert(
      Object.keys(lineArmShape(grain)).length > Object.keys(LineItemCore).length,
      `${grain}: line arm has no grain-specific fields — the walk is probably wrong`,
    );
  }
});

Deno.test("the invoice grain carries the bounds it drifted from", () => {
  // Pinned as VALUES rather than left to instance identity alone, because that
  // is the concrete defect this pass repaired and a future edit to
  // LineItemCore would otherwise relax all three grains at once with every
  // parity arm still green.
  const invoice = lineArmShape("invoices");
  assertEquals(invoice.name.safeParse("").success, false, "empty item name must be refused");
  assertEquals(invoice.name.safeParse("x".repeat(101)).success, false, "a 101-char item name must be refused");
  assertEquals(invoice.name.safeParse("Dewalt Work Light").success, true);
  assertEquals(invoice.quantity.safeParse(-1).success, false, "a negative quantity must be refused");
  assertEquals(invoice.quantity.safeParse(2.5).success, false, "a fractional quantity must be refused");
  assertEquals(invoice.quantity.safeParse(3).success, true);
});

/**
 * The remaining increment-1 tightenings, asserted as VALUES.
 *
 * ⚠️ Separate from the parity arms above on purpose. Instance identity says the
 * three grains agree; it cannot say *what* they agree on, so a later edit to
 * `LineItemCore` could relax all three at once with every parity arm still
 * green. These pin the constraints themselves.
 */
Deno.test("checkZeroPricedAmount now runs when an INVOICE DOCUMENT parses", () => {
  // 🔴 The regression this catches is not a loosened bound — it is the refine
  // silently detaching again. It was attached to the exported alias
  // (`InvoiceDocLineItem`) while `InvoiceDocItem`'s union is built from
  // the un-refined Inner, so `validateBeforeWrite` on an invoice never asked
  // whether a zero-priced line carried a charge. Asserted through the ITEM
  // UNION, which is what the document actually parses with — testing the
  // exported alias would have passed for that entire period.
  // The shared seed states every key (ruling 204); this case's own keys over it.
  const line = (over: Record<string, unknown> = {}) => ({
    ...invoiceLine(),
    uid: "abcdefghij0123456789",
    type: "rental",
    name: "Light",
    description: "",
    quantity: 1,
    path: ["abcdefghij0123456789"],
    zero_priced: null,
    uid_tax_class: "TaxC1assDefau1tAAAAA",
    ledger_account: 4000,
    uid_tracking_category: null,
    price: {
      ...invoiceLine().price,
      ...fdwPrice(1000, 1),
      subtotal_cents: 1000,
      subtotal_discounted_cents: 1000,
      total_cents: 1000,
      discount: null,
      taxes: [],
      taxes_base: [],
    },
    ...over,
  });

  // Positive control — the same line with the flag stated `null` must still parse, so a
  // failure below is attributable to `zero_priced` and not to the fixture.
  assertEquals(InvoiceDocItem.safeParse(line()).success, true, "control line must parse");
  assertEquals(
    InvoiceDocItem.safeParse(line({ zero_priced: true })).success,
    false,
    "a zero_priced line carrying a non-zero rate must be REFUSED by the document union",
  );
  // And the flag itself is not what makes it fail — only the contradiction does.
  const zeroed = line({ zero_priced: true });
  zeroed.price.rates = [{ rate_key: "week", amount_cents: 0 }];
  zeroed.price.subtotal_cents = 0;
  zeroed.price.subtotal_discounted_cents = 0;
  zeroed.price.total_cents = 0;
  assertEquals(InvoiceDocItem.safeParse(zeroed).success, true, "a genuinely zero-priced line must parse");

  // api-cloudrun#1598: the receivable refine reads the same three measures as the
  // payable one (`zeroPricedChargeIssue`), so a STATED total on a flagged line is
  // refused too, at its own path; and several charged rates report ONE issue.
  const issuePaths = (it: unknown) => {
    const r = InvoiceDocItem.safeParse(it);
    return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
  };
  const stated = { ...zeroed, price: { ...zeroed.price, stated_cents: 3900, subtotal_cents: 3900, subtotal_discounted_cents: 3900, total_cents: 3900 } };
  assertEquals(issuePaths(stated), ["price.stated_cents"]);
  assertEquals(issuePaths({ ...stated, zero_priced: null }), [], "control: the same stated line unflagged");
  const twoRates = line({ zero_priced: true });
  twoRates.price.rates = [{ rate_key: "week", amount_cents: 500 }, { rate_key: "day", amount_cents: 100 }];
  assertEquals(issuePaths(twoRates).filter((p) => p.includes("rates")), ["price.rates.0.amount_cents"], "one issue, the first charged rate");
});

Deno.test("invoice items[].price.counts are integral rationals", () => {
  // The day count's successor (ruling 8): a tier count is `num / den`, both integers.
  const counts = (v: unknown) =>
    shapeOfNode(lineArmShape("invoices").price).counts.safeParse(v).success;
  assertEquals(counts([{ rate_key: "week", num: 2.5, den: 5 }]), false, "a fractional numerator is refused");
  assertEquals(counts([{ rate_key: "week", num: 3, den: 0 }]), false, "a zero denominator is refused");
  assertEquals(counts([{ rate_key: "week", num: 3, den: 5 }]), true);
  assertEquals(counts([]), true);
});

Deno.test("all three grain guards are reachable from the BARREL, not just their own module", async () => {
  // 🔴 `schemas/mod.ts` lists its exports EXPLICITLY, and nothing else in this
  // repo notices an omission: `deno check` passes (the module compiles),
  // `check:declarations` passes (the symbol has a type), and the suite passes
  // because core's tests import schema files directly rather than through the
  // barrel. It surfaces at the first CONSUMER import, one publish later —
  // beta.342 shipped it once, and beta.388 shipped `isFulfillmentLineItem` that
  // way despite the source export being correct.
  //
  // ⚠️ Imported dynamically, by NAME, from the barrel — a static
  // `import { x } from "../src/schemas/mod.ts"` for an unused binding is elided
  // before the module links, so it passes for a symbol that does not exist.
  const barrel = await import("../src/schemas/mod.ts");
  const missing = (["isLineItem", "isInvoiceLineItem", "isFulfillmentLineItem"] as const)
    .filter((name) => typeof Reflect.get(barrel, name) !== "function");
  assertEquals(
    missing,
    [],
    "A grain's line-item guard is not on the `@cfs/core/schemas` barrel. Consumers " +
      "cannot reach it, which is the entire point of core#90 — the copies it replaces " +
      "all import the barrel. Add it to the export block in `schemas/mod.ts`:\n" +
      missing.join("\n"),
  );
});

/**
 * The key ORDER the spread produces, pinned — the arm
 * `tests/totals-parity.test.ts` has and this file did not.
 *
 * 🔴 **Instance identity is key-order agnostic, so nothing else here can see a
 * reorder.** That is fine while the order is incidental and not fine now: the
 * spread's whole justification is that it puts the six shared fields in ONE
 * canonical arrangement at the head of all three grains, and `getFirestoreColumns`
 * walks the shape to build the operator's column picker. An unpinned order is a
 * claim nothing checks.
 *
 * ⚠️ **`type` sits BEFORE the spread deliberately**, and that is the half worth
 * protecting. All three grains already led with it, and hoisting it kept the
 * entire measured cost of the spread to one column — `zero_priced` moving to
 * index 4 from 21 / 17 / 5. Writing `{ ...LineItemCore, type }` instead would
 * push `type` behind four fields on every surface for no gain.
 */
Deno.test("item shape parity: the spread's key order is identical across all three grains", () => {
  const HEAD = ["type", ...Object.keys(LineItemCore)];
  for (const collection of GRAINS) {
    assertEquals(
      Object.keys(lineArmShape(collection)).slice(0, HEAD.length),
      HEAD,
      `${collection}: the head must be \`type\` then the LineItemCore spread, in that order`,
    );
  }
});

// ── The PRICED grains' shared tax levers (api-cloudrun#993) ──────────────

Deno.test("LineTaxCore is the SAME INSTANCE on the order and invoice line, and absent from the fulfillment line", () => {
  const drifted: string[] = [];
  for (const grain of ["orders", "invoices"] as const) {
    const shape = lineArmShape(grain);
    for (const [key, canonical] of Object.entries(LineTaxCore)) {
      if (shape[key] !== canonical) drifted.push(`${grain}.items[].${key}`);
    }
  }
  assertEquals(drifted, [], "a priced grain re-declared or omitted a LineTaxCore field:\n" + drifted.join("\n"));
  const fulfillment = lineArmShape("fulfillments");
  assertEquals(Object.keys(LineTaxCore).filter((k) => k in fulfillment), [], "a fulfillment line carries no price and no tax levers");
});

Deno.test("LINE_TAX_FIELDS names exactly LineTaxCore's keys, and is not vacuous", () => {
  assertEquals([...LINE_TAX_FIELDS].sort(), Object.keys(LineTaxCore).sort());
  assert(LINE_TAX_FIELDS.length === 2);
});

Deno.test("pickLineTaxFields: the class is required, the override is always stated (ruling 204)", () => {
  assertThrows(() => pickLineTaxFields({ uid: "line1" }), Error, "has no uid_tax_class");
  assertThrows(() => pickLineTaxFields({ uid: "line1", uid_tax_class: null }), Error, "has no uid_tax_class");
  assertEquals(pickLineTaxFields({ uid: "line1", uid_tax_class: "classuid00000000000a" }), {
    uid_tax_class: "classuid00000000000a",
    uid_tax_class_override: null,
  });
  assertEquals(
    pickLineTaxFields({ uid: "line1", uid_tax_class: "classuid00000000000a", uid_tax_class_override: null }),
    { uid_tax_class: "classuid00000000000a", uid_tax_class_override: null },
  );
});

// ── The PRICED grains' shared posting (line-tracking-uid D3) ─────────────

Deno.test("the order and invoice line spread LedgerPostingCore, with the one ReceivableLedgerAccount over its account; a fulfillment line posts nothing", () => {
  const drifted: string[] = [];
  for (const grain of ["orders", "invoices"] as const) {
    const shape = lineArmShape(grain);
    for (const [key, canonical] of Object.entries({ ...LedgerPostingCore, ledger_account: ReceivableLedgerAccount })) {
      if (shape[key] !== canonical) drifted.push(`${grain}.items[].${key}`);
    }
  }
  assertEquals(drifted, [], "a priced grain re-declared or omitted a posting field:\n" + drifted.join("\n"));
  const fulfillment = lineArmShape("fulfillments");
  assertEquals(Object.keys(LedgerPostingCore).filter((k) => k in fulfillment), [], "a fulfillment line carries no price and posts nothing");
});

Deno.test("ReceivableLedgerAccount takes exactly the class the side contract states for an order and an invoice line", () => {
  const classes = new Set(["initiator", "billing"].flatMap((role) => Object.values(SIDE_CONTRACTS.receivable.posting_class[role as "initiator" | "billing"])));
  assertEquals([...classes], ["revenue"]);
  for (const code of COA_REVENUE_CODES) assertEquals(ReceivableLedgerAccount.safeParse(code).success, true, String(code));
  for (const code of [null, 5000, 6900, 1400]) assertEquals(ReceivableLedgerAccount.safeParse(code).success, false, String(code));
});

Deno.test("the posting keys sit directly before LineTaxCore on both receivable priced grains", () => {
  const RUN = [...Object.keys(LedgerPostingCore), ...Object.keys(LineTaxCore)];
  for (const grain of ["orders", "invoices"] as const) {
    const keys = Object.keys(lineArmShape(grain));
    const at = keys.indexOf(RUN[0]);
    assertEquals(keys.slice(at, at + RUN.length), RUN, `${grain}: posting then tax levers, contiguous`);
  }
});

Deno.test("pickLinePostingFields: both keys are always stated, and a line with no revenue account is refused", () => {
  assertEquals(
    pickLinePostingFields({ uid: "a", ledger_account: 4000, uid_tracking_category: "TrackCat000000000001" }),
    { ledger_account: 4000, uid_tracking_category: "TrackCat000000000001" },
  );
  assertEquals(pickLinePostingFields({ uid: "a", ledger_account: 4800 }), { ledger_account: 4800, uid_tracking_category: null });
  for (const ledger_account of [undefined, null, 5000]) {
    assertThrows(() => pickLinePostingFields({ uid: "a", ledger_account }), Error, "a receivable line states a revenue account");
  }
});

// ── The PAYABLE grains (api-cloudrun's one-document-model plan, Phase 1) ─────
//
// Purchase, bill and supplier-credit lines spread the same head, posting and tax
// cores. Since Phase 3 their unions also carry divider arms (`destination`,
// `group`, and `purchase` on a bill or credit), which the walk below skips.

const PAYABLE_GRAINS = ["purchases", "purchase-bills", "purchase-credits"] as const;

/**
 * 🔴 The one shared key a payable line still declares for itself. It used to be
 * a homonym (ordered vs billed), then the payable-only member of the merge group
 * `LineItemCore.quantity` could not carry. Since ruling 198 both quantities are
 * in the one `stated_total` group, so the reason now is its BOUND: a payable
 * line's quantity is `≥ 1` (a line closed to 0 is removed, ruling 47) while a
 * receivable line's is `≥ 0`. Asserted below to be the group member, so the
 * exemption cannot outlive the group either.
 */
const PAYABLE_OWN_QUANTITY = "quantity";

/** Only these arms may mark a kit header, on the one nullable instance. */
const KIT_HEADER_TYPES: ReadonlySet<string> = new Set(["sale", "rental"]);

const armTypes = (shape: Record<string, ZNode>): string[] => {
  const typeDef = defOf(shape.type);
  return typeDef.values ?? Object.values(typeDef.entries ?? {});
};

function payableArmShapes(collection: (typeof PAYABLE_GRAINS)[number]): Record<string, ZNode>[] {
  const union = itemsElement(schemas[collection], collection);
  assertEquals(defOf(union).type, "union", `${collection}: items element is not a union`);
  const DIVIDERS = new Set(["destination", "group", "purchase", "billing"]);
  const shapes = (defOf(union).options ?? []).map(shapeOfNode);
  // The LINE arms: a divider arm's `type` literal is a divider type.
  return shapes.filter((shape) => {
    const values = armTypes(shape);
    return !(values.length > 0 && values.every((v) => DIVIDERS.has(v)));
  });
}

Deno.test("payable grains: every shared head, posting and tax field is the SAME INSTANCE on every arm", () => {
  const drifted: string[] = [];
  let arms = 0;
  for (const grain of PAYABLE_GRAINS) {
    for (const shape of payableArmShapes(grain)) {
      arms++;
      const type = defOf(shape.type).values?.join("|") ?? "?";
      const canon: Record<string, unknown> = { ...LineItemCore, ...LedgerPostingCore, ...LineTaxCore };
      for (const [key, canonical] of Object.entries(canon)) {
        if (!(key in shape)) {
          drifted.push(`${grain}.items[${type}].${key} — absent`);
        } else if (key === PAYABLE_OWN_QUANTITY) {
          if (shape[key] === canonical) drifted.push(`${grain}.items[${type}].quantity — the shared instance cannot carry the payable group`);
        } else if (key === "ledger_account" && armTypes(shape).some((t) => KIT_HEADER_TYPES.has(t))) {
          if (shape[key] !== PayableKitLedgerAccount) drifted.push(`${grain}.items[${type}].ledger_account — not the shared nullable instance`);
        } else if (shape[key] !== canonical) {
          drifted.push(`${grain}.items[${type}].${key} — re-declared instead of referencing the shared core`);
        }
      }
    }
  }
  // Non-vacuity: 4 purchase arms + 3 bill arms + 3 credit arms.
  assertEquals(arms, 10, "the payable arm walk stopped reaching every arm");
  assertEquals(drifted, [], "a payable grain drifted from the shared line cores:\n" + drifted.join("\n"));
});

Deno.test("payable grains: the price money keys are the SAME INSTANCE on every arm's price (one-document-model Phase 2)", () => {
  const drifted: string[] = [];
  let prices = 0;
  for (const grain of PAYABLE_GRAINS) {
    for (const shape of payableArmShapes(grain)) {
      // The price node is annotated `z.ZodType<…>`, so walk to its object shape.
      let node: ZNode | undefined = shape.price;
      while (node && !defOf(node).shape) node = defOf(node).innerType ?? defOf(node).in;
      const priceShape = node ? defOf(node).shape : undefined;
      assert(priceShape, `${grain}: no price shape reached`);
      prices++;
      for (const [key, canonical] of Object.entries(PayablePriceMoneyCore)) {
        if (priceShape[key] !== canonical) drifted.push(`${grain}.items[].price.${key}`);
      }
    }
  }
  assertEquals(prices, 10, "the payable price walk stopped reaching every arm");
  assertEquals(Object.keys(PayablePriceMoneyCore).length, 3, "the money core is not vacuous");
  assertEquals(drifted, [], "a payable price re-declared a money key:\n" + drifted.join("\n"));
});

Deno.test("payable grains: the posting key is `ledger_account`, and neither retired spelling survives", () => {
  for (const grain of PAYABLE_GRAINS) {
    for (const shape of payableArmShapes(grain)) {
      assertEquals(Object.keys(shape).filter((k) => k.startsWith("coa_")), [], `${grain}: carries a retired posting key`);
    }
  }
  assertEquals([...LEDGER_POSTING_FIELDS].sort(), Object.keys(LedgerPostingCore).sort());
});

Deno.test("payable grains: the PURCHASE ↔ BILL `quantity` is the `stated_total` group member, as the receivable one is", () => {
  // If the group goes, PAYABLE_OWN_QUANTITY must go too — spread the shared instance instead.
  const fields = classifySharedFields(schemas.purchases, schemas["purchase-bills"]).fields;
  const kinds = Object.fromEntries(fields.map((f) => [f.path, f.kind]));
  assertEquals(kinds["items[].quantity"], "propagated");
  assertEquals(fields.find((f) => f.path === "items[].quantity")?.group, "stated_total");
  assertEquals(fields.find((f) => f.path === "items[].amount_cents")?.group, "stated_total");
  // And the shared head the payable lines DO spread is followed by the merge.
  for (const key of ["name", "description", "ledger_account", "uid_tracking_category", "uid_tax_class"]) {
    assertEquals(kinds[`items[].${key}`], "propagated", key);
  }
});

Deno.test("payable grains: `type`, then the head, then posting, then tax — one order on every arm", () => {
  const HEAD = ["type", ...Object.keys(LineItemCore), ...Object.keys(LedgerPostingCore), ...Object.keys(LineTaxCore)];
  for (const grain of PAYABLE_GRAINS) {
    for (const shape of payableArmShapes(grain)) {
      assertEquals(Object.keys(shape).slice(0, HEAD.length), HEAD, `${grain}: line head order`);
    }
  }
});

// ── `price.stated_cents`: one instance on every priced line (ruling 189, spec C2) ──

const PRICED_GRAINS = ["orders", "invoices", "credit-notes", "purchases", "purchase-bills", "purchase-credits"] as const;

/** Every line arm's `price` object shape on a grain, unwrapped past annotations and pipes. */
function priceShapes(collection: (typeof PRICED_GRAINS)[number]): Record<string, ZNode>[] {
  const unwrap = (node: ZNode | undefined): ZNode | undefined => {
    let n = node;
    while (n && !defOf(n).shape) n = defOf(n).innerType ?? defOf(n).in ?? defOf(n).schema;
    return n;
  };
  const root = unwrap(schemas[collection]);
  const itemsField = shapeOfNode(root).items;
  const arr = defOf(itemsField).innerType ?? itemsField;
  const element = defOf(arr).element;
  const options: (ZNode | undefined)[] = defOf(element).options ?? [element];
  return options
    .map(unwrap)
    .filter((o) => o !== undefined && defOf(o).shape?.price !== undefined)
    .map((o) => shapeOfNode(unwrap(shapeOfNode(o).price)));
}

Deno.test("price.stated_cents is the SAME INSTANCE on every priced line of every grain (one-document-model ruling 189)", () => {
  const drifted: string[] = [];
  let prices = 0;
  for (const grain of PRICED_GRAINS) {
    const shapes = priceShapes(grain);
    assert(shapes.length > 0, `${grain}: no priced line arm reached`);
    for (const shape of shapes) {
      prices++;
      if (shape.stated_cents !== StatedCore.stated_cents) drifted.push(`${grain}.items[].price.stated_cents`);
    }
  }
  // Non-vacuity: the walk reached a priced arm on all six grains (several arms on some).
  assert(prices >= PRICED_GRAINS.length, `the price walk stopped reaching every grain (${prices})`);
  assertEquals(drifted, [], "a grain re-declared stated_cents instead of spreading StatedCore:\n" + drifted.join("\n"));
});

Deno.test("`quantity` and `price.stated_cents` merge as ONE `stated_total` group on both sides (rulings 189, 198)", () => {
  const groupOf = (src: (typeof PRICED_GRAINS)[number] | "fulfillments", dst: keyof typeof schemas) => {
    const fields = classifySharedFields(schemas[src], schemas[dst]).fields;
    return Object.fromEntries(fields.filter((f) => f.group !== undefined).map((f) => [f.path, f.group]));
  };
  assertEquals(STATED_TOTAL_GROUP, "stated_total");
  assertEquals(groupOf("orders", "invoices"), {
    "items[].quantity": "stated_total",
    "items[].price.stated_cents": "stated_total",
  });
  // The fulfillment carries no price: the group has ONE member there, so the
  // order → fulfillment merge decides exactly as `quantity` alone did.
  assertEquals(groupOf("orders", "fulfillments"), { "items[].quantity": "stated_total" });
  const payable = groupOf("purchases", "purchase-bills");
  for (const path of ["items[].quantity", "items[].amount_cents", "items[].price.stated_cents"]) {
    assertEquals(payable[path], "stated_total", path);
  }
});
