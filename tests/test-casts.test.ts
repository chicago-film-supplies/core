/**
 * Ratchet: type casts and `getInitialValues` seeds in `tests/` (core#169).
 *
 * A cast in a fixture is a promise to the compiler that the literal has a type
 * it was never checked against, and a `getInitialValues` seed states every key
 * whether the schema requires it or not — so neither can notice a schema
 * tightening that breaks the fixture. Both are frozen here PER FILE and may only
 * go down: a rise fails, and so does a drop nobody wrote into the table (a stale
 * entry hides the next regression behind its own slack).
 *
 * Counts come from `countCasts` (`tests/helpers/source-scan.ts`), a regex over
 * comment- and string-blanked source. A cast the compiler really forces carries
 * a `// cast: <reason>` marker on its line or the line above; marked casts are
 * counted apart (`marked`), not under the unmarked kinds.
 *
 * `getInitialValues(` belongs in `initial.test.ts` and `testing.test.ts` only;
 * every other file's count is debt that must reach 0.
 */
import { assert, assertEquals } from "@std/assert";
import {
  CAST_KINDS,
  type CastCounts,
  countCasts,
} from "./helpers/source-scan.ts";

type Frozen = Partial<CastCounts>;

/** Debt, not license. Lower a number in the same commit that removes a cast. */
const FROZEN: Record<string, Frozen> = {
  "_uid.test.ts": { record: 1 },
  "access.test.ts": { unknownAs: 1, other: 1 },
  "activity.test.ts": { unknownAs: 1 },
  "adopted-substitutes.test.ts": { unknownAs: 3, other: 6 },
  "alert.test.ts": { never: 1, other: 1 },
  "ar-time-credit.test.ts": { other: 1 },
  "bill-time.test.ts": { unknownAs: 10, never: 2, other: 6 },
  "billing-account.test.ts": { unknownAs: 4 },
  "billing-exchanged-for.test.ts": { unknownAs: 1, other: 4 },
  "billing-fold.test.ts": { unknownAs: 5, other: 2 },
  "billing-freeze.test.ts": { other: 1 },
  "billing-line-keys.test.ts": { record: 2, never: 4, other: 4 },
  "billing-row-part.test.ts": { never: 3 },
  "billing-sync-loop.test.ts": { unknownAs: 9, other: 1 },
  "booking.test.ts": { record: 3, other: 3, getInitialValues: 1 },
  "bookings-inbound-retired.test.ts": { other: 1 },
  "bookings-inbound.test.ts": { other: 1 },
  "bookings.test.ts": { other: 1 },
  "buy-returns.test.ts": { unknownAs: 1 },
  "card.test.ts": { record: 2, never: 1 },
  "cards.test.ts": { other: 1 },
  "charge-windows.test.ts": {
    unknownAs: 5,
    record: 2,
    never: 2,
    other: 14,
    getInitialValues: 2,
  },
  "citations.test.ts": { other: 1 },
  "common.test.ts": { other: 1 },
  "contact.test.ts": { other: 5 },
  "credit-follows-row.test.ts": { never: 2 },
  "credit-note.test.ts": { other: 1, getInitialValues: 1 },
  "custody-baseline.test.ts": { other: 1 },
  "custody-ladders.test.ts": { unknownAs: 1, other: 4 },
  "custody-offers.test.ts": { other: 3 },
  "custody-stage-table.test.ts": { other: 1 },
  "custody-status.test.ts": { other: 1 },
  "custody-transitions.test.ts": { other: 4 },
  "custody.test.ts": { any: 3, other: 19 },
  "dates.test.ts": { unknownAs: 6, any: 1 },
  "destination-pair-parity.test.ts": { unknownAs: 1, any: 1, other: 1 },
  "destinations.test.ts": { unknownAs: 2 },
  "display-columns.test.ts": { record: 2, other: 8 },
  "display-defaults.test.ts": { unknownAs: 1 },
  "doc-identity.test.ts": { record: 1, other: 10 },
  "document-actions-payable.test.ts": { unknownAs: 15, never: 1, other: 15 },
  "document-actions-receivable.test.ts": { unknownAs: 9, never: 11, other: 8 },
  "document-actions.test.ts": { unknownAs: 10, never: 6, other: 1 },
  "documentDiff.test.ts": { unknownAs: 83, record: 8, other: 23 },
  "feed.test.ts": { other: 1 },
  "field-freeze.test.ts": { other: 1 },
  "fixture-pii.test.ts": { unknownAs: 1, other: 1 },
  "fixture-states.test.ts": { unknownAs: 7, never: 4, other: 2 },
  "fulfillment-booking-rows.test.ts": { never: 1 },
  "fulfillment-items.test.ts": { never: 1, other: 8 },
  "fulfillment.test.ts": { unknownAs: 4, record: 3 },
  "helpers/custody-oracle.ts": { other: 2 },
  "helpers/formulas.ts": { other: 1 },
  "helpers/legacyTaxCatalog.ts": { never: 1, other: 2 },
  "helpers/payable.ts": { unknownAs: 2, never: 2, other: 10 },
  "helpers/sample-value.ts": { unknownAs: 1 },
  "icons.test.ts": { other: 3 },
  "inert-defaults.test.ts": { any: 1 },
  "initial.test.ts": { unknownAs: 1, any: 1, other: 1, getInitialValues: 33 },
  "interface-optionality.test.ts": { other: 2 },
  "invoice-field-sync.test.ts": { unknownAs: 14, other: 8 },
  "invoice-moved-lines.test.ts": {
    unknownAs: 9,
    never: 1,
    other: 21,
    getInitialValues: 3,
  },
  "invoice-owned-rows.test.ts": { unknownAs: 14, never: 4, other: 13 },
  "invoice-rules-one-author.test.ts": { unknownAs: 1, never: 15, other: 2 },
  "invoice.test.ts": {
    unknownAs: 2,
    record: 8,
    any: 10,
    other: 6,
    getInitialValues: 4,
  },
  "invoices.test.ts": {
    unknownAs: 48,
    record: 3,
    never: 1,
    other: 109,
    getInitialValues: 4,
  },
  "item-rules.test.ts": { other: 1 },
  "item-shape-parity.test.ts": { record: 6, any: 8 },
  "items-parent-ancestry.test.ts": { other: 9 },
  "leg-merge.test.ts": { other: 4 },
  "leg-move.test.ts": { other: 3 },
  "line-edit.test.ts": { unknownAs: 5, record: 2, never: 6, other: 5 },
  "location.test.ts": { record: 2, getInitialValues: 1 },
  "log-records.test.ts": { unknownAs: 1, other: 2 },
  "meta-preservation.test.ts": { unknownAs: 1, other: 5 },
  "moved-line-pointers.test.ts": { unknownAs: 3, never: 2, other: 6 },
  "movement-contract-pins.test.ts": { record: 2, other: 2 },
  "movements.test.ts": { other: 6 },
  "one-credit-fold.test.ts": { unknownAs: 7 },
  "order-refines.test.ts": { other: 5 },
  "order.test.ts": { unknownAs: 1, record: 9, other: 4, getInitialValues: 5 },
  "orders.test.ts": {
    unknownAs: 17,
    record: 9,
    other: 21,
    getInitialValues: 1,
  },
  "org-snapshot-parity.test.ts": { other: 2 },
  "organization.test.ts": { record: 1, other: 6 },
  "organizations.test.ts": { unknownAs: 8, never: 1 },
  "out-of-service-freeze.test.ts": { other: 1 },
  "out-of-service-utils.test.ts": { never: 1 },
  "permissions.test.ts": { other: 1 },
  "pick-sheet.test.ts": { unknownAs: 2, record: 7, other: 4 },
  "pii-walker.test.ts": { unknownAs: 1, record: 1, any: 17, other: 6 },
  "pii.test.ts": { record: 1, other: 1 },
  "price-document.test.ts": {
    unknownAs: 10,
    record: 2,
    never: 4,
    other: 2,
    getInitialValues: 1,
  },
  "price-formulas.test.ts": { other: 4 },
  "pricing-settings.test.ts": { record: 1 },
  "product.test.ts": { record: 10, other: 1, getInitialValues: 3 },
  "products.test.ts": { record: 1, other: 1, getInitialValues: 1 },
  "propagation.test.ts": { other: 5 },
  "purchase-documents.test.ts": { unknownAs: 20, never: 7, other: 113 },
  "purchase-receipt.test.ts": { unknownAs: 1, other: 2 },
  "purchases.test.ts": {
    unknownAs: 3,
    record: 8,
    never: 10,
    other: 21,
    getInitialValues: 1,
  },
  "quantityAccounting.test.ts": { unknownAs: 18, never: 3, other: 13 },
  "quote.test.ts": { record: 1, never: 1 },
  "recurrence.test.ts": { other: 1 },
  "replacements.test.ts": { other: 1 },
  "reporting-fold.test.ts": { other: 2 },
  "reporting.test.ts": { any: 2, other: 1 },
  "resync-what-is-left.test.ts": { unknownAs: 2, never: 8, other: 5 },
  "role-history.test.ts": { record: 1, other: 4 },
  "schema-fields.test.ts": { other: 2 },
  "settlements.test.ts": { unknownAs: 1, other: 21 },
  "shared-fields.test.ts": {
    unknownAs: 2,
    record: 4,
    never: 2,
    other: 12,
    getInitialValues: 2,
  },
  "shelf-history.test.ts": { other: 1 },
  "side-branch-ratchet.test.ts": { other: 1 },
  "side.test.ts": { other: 2 },
  "single-authors.test.ts": { unknownAs: 4, never: 23, other: 9 },
  "source-keys.test.ts": { other: 3 },
  "staged-claims.test.ts": { never: 2 },
  "stated-lines.test.ts": { unknownAs: 10, other: 3 },
  "stock-doc.test.ts": { record: 1 },
  "stock.test.ts": { never: 3, other: 1 },
  "store.test.ts": { record: 3 },
  "stored-defaults.test.ts": { any: 1, other: 2 },
  "stored-optionality.test.ts": { any: 1, other: 1 },
  "stored-timestamp-suffix.test.ts": { other: 1 },
  "subject-parity.test.ts": { record: 1, any: 1, other: 2 },
  "tax-classes.test.ts": {
    unknownAs: 2,
    record: 2,
    never: 3,
    other: 1,
    getInitialValues: 1,
  },
  "taxes-catalog.test.ts": { never: 1 },
  "taxes.test.ts": { unknownAs: 3, record: 2, other: 11, getInitialValues: 1 },
  "template-helpers.test.ts": { record: 4, other: 1 },
  "templateLint.test.ts": { unknownAs: 1 },
  "templates.test.ts": { unknownAs: 1, other: 1 },
  "testing.test.ts": {
    unknownAs: 1,
    record: 7,
    never: 1,
    other: 5,
    getInitialValues: 1,
  },
  "totals-parity.test.ts": { record: 1, any: 3, other: 1 },
  "transaction.test.ts": { record: 5, other: 9, getInitialValues: 1 },
  "typesense-bookings-unified.test.ts": { other: 1, getInitialValues: 1 },
  "typesense-parity.test.ts": { other: 2 },
  "typesense.test.ts": { other: 1 },
  "typesenseFieldCoverage.test.ts": {
    unknownAs: 1,
    record: 1,
    never: 1,
    other: 11,
  },
  "unit.test.ts": { unknownAs: 3, other: 4 },
  "usState.test.ts": { other: 2 },
  "webshop-product.test.ts": { record: 3, getInitialValues: 1 },
  "xero-posting.test.ts": { never: 1, other: 2 },
  "xero-sync.test.ts": { unknownAs: 4, other: 1 },
};

/** Files where `getInitialValues(` is the thing under test, not a fixture seed. */
const SEED_ALLOWED = new Set(["initial.test.ts", "testing.test.ts"]);

const TESTS_DIR = new URL("./", import.meta.url);
const SELF = "test-casts.test.ts";

async function* walk(dir: URL, rel = ""): AsyncGenerator<string> {
  for await (const e of Deno.readDir(dir)) {
    if (e.isDirectory) {
      yield* walk(new URL(`${e.name}/`, dir), `${rel}${e.name}/`);
    } else if (e.name.endsWith(".ts")) yield `${rel}${e.name}`;
  }
}

const scanned = new Map<string, { counts: CastCounts; raw: string }>();
for await (const rel of walk(TESTS_DIR)) {
  if (rel === SELF) continue;
  const raw = await Deno.readTextFile(new URL(rel, TESTS_DIR));
  scanned.set(rel, { counts: countCasts(raw), raw });
}

Deno.test("the scan reaches the whole tests/ tree", () => {
  assert(
    scanned.size >= 200,
    `only ${scanned.size} files scanned — the walk stopped reaching them`,
  );
});

Deno.test("no file's cast or seed count rises, and none sits above its frozen entry", () => {
  const rose: string[] = [];
  const stale: string[] = [];
  for (const [rel, { counts }] of scanned) {
    const frozen = FROZEN[rel] ?? {};
    for (const k of CAST_KINDS) {
      const want = frozen[k] ?? 0;
      if (counts[k] > want) {
        rose.push(`${rel} ${k}: ${counts[k]} > frozen ${want}`);
      } else if (counts[k] < want) {
        stale.push(
          `${rel} ${k}: ${counts[k]} < frozen ${want} — lower the table`,
        );
      }
    }
  }
  for (const rel of Object.keys(FROZEN)) {
    if (!scanned.has(rel)) {
      stale.push(
        `${rel}: in the table but no longer scanned — delete the entry`,
      );
    }
  }
  assertEquals(
    rose,
    [],
    "casts or seeds rose — use a typed builder, or mark a forced cast with `// cast: <reason>`",
  );
  assertEquals(stale, [], "the table is stale");
});

Deno.test("getInitialValues( is a fixture seed everywhere but the two files that test it", () => {
  const offenders = [...scanned]
    .filter(([rel, { counts }]) =>
      counts.getInitialValues > 0 && !SEED_ALLOWED.has(rel)
    )
    .filter(([rel, { counts }]) =>
      counts.getInitialValues > (FROZEN[rel]?.getInitialValues ?? 0)
    );
  assertEquals(offenders.map(([rel]) => rel), []);
});

Deno.test("every @ts-expect-error states a reason of at least three words", () => {
  const bare: string[] = [];
  for (const [rel, { raw }] of scanned) {
    raw.split("\n").forEach((line, i) => {
      const m = line.match(/\/\/\s*@ts-expect-error\b(.*)$/);
      if (!m) return;
      const words = m[1].replace(/^[\s—–:-]+/, "").split(/\s+/).filter(Boolean);
      if (words.length < 3) bare.push(`${rel}:${i + 1}`);
    });
  }
  assertEquals(bare, []);
});

// ── the counter proves it can fail ───────────────────────────────────

Deno.test("countCasts counts casts in code and ignores prose, strings and renames", () => {
  const src = [
    "const a = x as unknown as Foo;",
    "const b = y as never;",
    "const c = z as any;",
    "const d = w as Record<string, unknown>;",
    "const e = v as Bar;",
    "const f = ['a'] as const;",
    "// a comment saying x as Foo and as the",
    "/* block: y as never */",
    'const s = "text as never";',
    "const t = `tpl as any`;",
    'import * as ns from "x";',
    'import { a as b } from "x";',
    "export { c as d };",
    "const g = getInitialValues(S);",
    "// getInitialValues(Commented)",
    "const re = /x'as never'/;",
  ].join("\n");
  assertEquals(countCasts(src), {
    unknownAs: 1,
    record: 1,
    never: 1,
    any: 1,
    other: 1,
    marked: 0,
    getInitialValues: 1,
  });
});

Deno.test("a // cast: marker is counted apart and excuses its own line and the next", () => {
  const src = [
    "const a = x as Foo; // cast: variance the compiler cannot express",
    "// cast: ZodType<T> variance",
    "const b = y as unknown as Bar;",
    "const c = z as Baz;",
  ].join("\n");
  assertEquals(countCasts(src), {
    unknownAs: 0,
    record: 0,
    never: 0,
    any: 0,
    other: 1,
    marked: 2,
    getInitialValues: 0,
  });
});
