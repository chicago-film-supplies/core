/**
 * `exchanged_for` on a BILLING document (ruling 82 of the one-document-model plan):
 * `billingExchangedForViolations` and the invoice's `checkInvoiceExchangedFor`, and the
 * projection that carries the field (`projectOrderItemToInvoiceItem`).
 *
 * Every rule here has its complement, because the billing form is the custody rule
 * run per scope with ONE deferral, and a deferral that swallowed too much would read
 * as a pass.
 */
import { assert, assertEquals } from "@std/assert";
import { billingExchangedForViolations, type DestinationExchangeType, exchangedForViolations } from "../src/schemas/mod.ts";
import { projectOrderItemToInvoiceItem } from "../src/utils/invoices.ts";
import { orderLine } from "./helpers/lines.ts";

const O = "orderoooooooooooooo1";
const PARENT = "11111111-1111-4111-8111-111111111111";
const EXCHANGE = "22222222-2222-4222-8222-222222222222";
const SIBLING = "33333333-3333-4333-8333-333333333333";
const X = "prodxxxxxxxxxxxxxxxx";

const entry = (path: string[], reason: "damaged" | "lost" = "damaged") => ({ path, quantity: 1, reason });

/** An invoice billing order O's exchange leg only — its parent leg is billed elsewhere. */
function doc(exchanged_for: ReturnType<typeof entry>[], disposition: "same_trip" = "same_trip") {
  const destinations: { uid: string; uid_source: string; exchange: DestinationExchangeType | null }[] = [
    { uid: EXCHANGE, uid_source: O, exchange: { uid_pair: PARENT, disposition } },
  ];
  return {
    destinations,
    items: [
      { path: [O] },
      { path: [O, EXCHANGE] },
      { path: [O, EXCHANGE, X], exchanged_for },
    ],
  };
}

Deno.test("billing: a pointer at the PARENT leg passes, though this invoice does not carry it", () => {
  assertEquals(billingExchangedForViolations(doc([entry([PARENT, X])])), []);
});

Deno.test("billing: a leg this invoice does not carry is DEFERRED (a sibling may be billed elsewhere)", () => {
  assertEquals(billingExchangedForViolations(doc([entry([SIBLING, X])])), []);
});

Deno.test("…and its complement: the CUSTODY form refuses that same leg", () => {
  const custody = {
    destinations: [{ uid: PARENT, exchange: null }, { uid: EXCHANGE, exchange: { uid_pair: PARENT, disposition: "same_trip" as const } }],
    items: [{ path: [EXCHANGE, X], exchanged_for: [entry([SIBLING, X])] }],
  };
  assertEquals(exchangedForViolations(custody).length, 1);
});

Deno.test("billing: a pointer at the exchange's OWN leg is refused — the deferral is not a hole", () => {
  const v = billingExchangedForViolations(doc([entry([EXCHANGE, X])]));
  assertEquals(v.map((x) => [x.index, x.field]), [[2, "path"]], "the index is the INVOICE row's, not the scope's");
});

Deno.test("billing: the reason is still checked against the disposition", () => {
  const v = billingExchangedForViolations(doc([entry([PARENT, X], "lost")]));
  assertEquals(v.map((x) => x.field), ["reason"]);
});

Deno.test("billing: `exchanged_for` under no exchange pair is refused", () => {
  const d = doc([entry([PARENT, X])]);
  d.destinations[0].exchange = null;
  assertEquals(billingExchangedForViolations(d).map((x) => x.field), ["exchanged_for"]);
});

Deno.test("billing: pairs are scoped by `uid_source` — another order's exchange pair of the same uid does not count", () => {
  const d = doc([entry([PARENT, X])]);
  d.destinations[0].uid_source = "orderother000000000";
  assertEquals(billingExchangedForViolations(d).map((x) => x.field), ["exchanged_for"]);
});

Deno.test("projection: an exchange line's list is carried ORDER-relative; a line stating none states `[]` (ruling 204)", () => {
  const line = orderLine({
    uid: X,
    type: "rental",
    name: "X",
    path: [EXCHANGE, X],
    quantity: 1,
    ledger_account: 4000, uid_tax_class: "TaxC1assDefau1tAAAAA",
    exchanged_for: [entry([PARENT, X])],
  });
  const projected = projectOrderItemToInvoiceItem(line, O);
  assert("exchanged_for" in projected);
  assertEquals(projected.exchanged_for, [entry([PARENT, X])]);
  const plain = orderLine({ ...line, exchanged_for: [] });
  const projectedPlain = projectOrderItemToInvoiceItem(plain, O);
  assert("exchanged_for" in projectedPlain);
  assertEquals(projectedPlain.exchanged_for, []);
});
