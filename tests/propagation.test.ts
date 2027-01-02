import { assertEquals, assertNotEquals } from "@std/assert";
import {
  aggregates,
  rules,
  transactions,
} from "../src/schemas/propagation/mod.ts";
import { schemas } from "../src/schemas/mod.ts";

// ── Rule integrity ───────────────────────────────────────────────

Deno.test("all rule IDs are unique", () => {
  const ids = rules.map((r) => r.id);
  const unique = new Set(ids);
  assertEquals(ids.length, unique.size, `Duplicate rule IDs: ${ids.filter((id, i) => ids.indexOf(id) !== i)}`);
});

Deno.test("every propagation source file is registered in mod.ts", async () => {
  // The ONE check the one-module-per-file convention still needs. mod.ts's
  // import block and its MODULES array already prove each other at compile /
  // lint time; what neither can see is a file on disk that nothing imports.
  //
  // A filename comparison against the directory listing — deliberately NO
  // dynamic import and no execution, because this module is consumed by a
  // browser and over https: from JSR, where neither is available.
  const src = await Deno.readTextFile(
    new URL("../src/schemas/propagation/mod.ts", import.meta.url),
  );
  // Not modules: the type declarations, the id unions, the aggregate literal,
  // and the barrel itself.
  //
  // ⚠️ `propagation/stock.ts` used to be exempted here on the grounds that it
  // "declares no rules of its own", and that stopped being true when Tier 1 item 3 collapsed
  // the seven `stockRules()` copies into one module. The exemption survived the
  // collapse and left a real hole — dropping `propagation/stock.ts` from mod.ts's imports
  // would have gone unnoticed by the one check that exists to see exactly that.
  const NOT_MODULES = new Set(["mod.ts", "types.ts", "ids.ts", "aggregates.ts"]);
  const dir = new URL("../src/schemas/propagation/", import.meta.url);
  const missing: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    if (!entry.isFile || !entry.name.endsWith(".ts")) continue;
    if (NOT_MODULES.has(entry.name)) continue;
    if (!src.includes(`"./${entry.name}"`)) missing.push(entry.name);
  }
  assertEquals(
    missing,
    [],
    `Propagation files on disk that mod.ts never imports: ${missing.join(", ")}`,
  );
});

// ── The id unions ────────────────────────────────────────────────
//
// `propagation/ids.ts` declares `RuleId` and `TransactionId` as hand-written string-literal
// unions, because JSR's `no-slow-types` forces `rules`/`transactions` to be
// annotated `CollectionRule[]`/`TransactionDefinition[]` and that erases every
// literal id at the publish boundary (see that file for the full account).
//
// ⚠️ **A declaration needs a population assertion beside it.** The compiler
// covers one direction only — a rule declared under an id the union does not
// carry is a compile error. NOTHING compile-time can see the other direction: a
// member of the union that no rule declares. These two tests are that half, and
// they read `propagation/ids.ts`'s own source rather than its type, because a
// type cannot be enumerated at runtime.

/** Pull the quoted members of one `export type X = | "a" | "b";` union. */
async function unionMembers(name: string): Promise<string[]> {
  const src = await Deno.readTextFile(
    new URL("../src/schemas/propagation/ids.ts", import.meta.url),
  );
  const start = src.indexOf(`export type ${name} =`);
  assertNotEquals(start, -1, `propagation/ids.ts declares no union named ${name}`);
  const end = src.indexOf(";", start);
  assertNotEquals(end, -1, `the ${name} union is not terminated`);
  const body = src.slice(start, end);
  const members = [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  // Non-vacuity: a regex that stops matching reads exactly like a clean corpus.
  assertNotEquals(members.length, 0, `extracted zero members from ${name}`);
  return members;
}

Deno.test("RuleId names exactly the rules the catalog declares", async () => {
  // ⚠️ Widened to `string` deliberately. Comparing `Set<RuleId>` against the
  // parsed source would type the oracle by the very union under test, and the
  // compiler would then reject the only values that could ever fail it.
  const declared = new Set<string>(rules.map((r) => r.id));
  const union = new Set(await unionMembers("RuleId"));
  assertEquals(
    [...union].filter((id) => !declared.has(id)),
    [],
    "ids.ts carries a RuleId that no rule declares",
  );
  assertEquals(
    [...declared].filter((id) => !union.has(id)),
    [],
    "a rule is declared under an id ids.ts does not carry",
  );
});

Deno.test("TransactionId names exactly the transactions the catalog declares", async () => {
  const declared = new Set<string>(transactions.map((t) => t.id));
  const union = new Set(await unionMembers("TransactionId"));
  assertEquals(
    [...union].filter((id) => !declared.has(id)),
    [],
    "ids.ts carries a TransactionId that no transaction declares",
  );
  assertEquals(
    [...declared].filter((id) => !union.has(id)),
    [],
    "a transaction is declared under an id ids.ts does not carry",
  );
});

Deno.test("the rule and transaction id namespaces are disjoint", () => {
  // `propagation/ids.ts` states this, and callers rely on it: `logPropagation` and
  // `logTransactionPropagation` take different id namespaces, and an id that is
  // both would resolve in either function by accident rather than by intent.
  const txIds = new Set<string>(transactions.map((t) => t.id));
  const both = rules.map((r) => r.id).filter((id) => txIds.has(id));
  assertEquals(both, [], `ids used as BOTH a rule and a transaction: ${both.join(", ")}`);
});

Deno.test("every rule has at least one field mapping", () => {
  for (const rule of rules) {
    assertNotEquals(rule.fields.length, 0, `Rule ${rule.id} has no field mappings`);
  }
});

// ── Transaction integrity ────────────────────────────────────────

Deno.test("all transaction IDs are unique", () => {
  const ids = transactions.map((t) => t.id);
  const unique = new Set(ids);
  assertEquals(ids.length, unique.size);
});


Deno.test("every transaction step references an existing rule", () => {
  const ruleIds = new Set(rules.map((r) => r.id));
  for (const txn of transactions) {
    for (const step of txn.steps) {
      assertEquals(ruleIds.has(step), true, `Transaction ${txn.id} references unknown rule: ${step}`);
    }
  }
});

// ── Aggregate integrity ──────────────────────────────────────────

Deno.test("all aggregate IDs are unique", () => {
  const ids = aggregates.map((a) => a.id);
  const unique = new Set(ids);
  assertEquals(ids.length, unique.size);
});

Deno.test("aggregate root collections exist in schemas (when set)", () => {
  for (const agg of aggregates) {
    if (agg.root) {
      assertEquals(agg.root in schemas, true, `Aggregate ${agg.id} root "${agg.root}" not found in schemas`);
    }
  }
});

Deno.test("aggregate member collections exist in schemas", () => {
  for (const agg of aggregates) {
    for (const member of agg.members) {
      assertEquals(member in schemas, true, `Aggregate ${agg.id} member "${member}" not found in schemas`);
    }
  }
});

// ── field-path integrity ─────────────────────────────────────────
//
// ⭐ **This is the campaign's step 3, built as a TEST rather than as the type
// the plan sketched, and the reversal is a measured one.** The sketch was to
// type `FieldMapping.source`/`.target` as paths into `DocFor<C>` so a rule
// naming a field its target schema lacks would stop compiling. Three findings
// against that:
//
// 1. **The type buys nothing at the publish boundary.** `propagation/mod.ts` must declare
//    `export const rules: CollectionRule[]` for JSR's `no-slow-types`, which
//    erases every generic parameter — the same erasure `propagation/ids.ts` documents for
//    rule ids. So a generic `CollectionRule<S, T>` protects only inside this
//    package, which is exactly where this test runs. Same coverage, none of the
//    publish-boundary risk that cost core#43 and core#44.
// 2. **A path type breaks on `items[]`, the corpus's most-referenced array.**
//    Order and invoice items are a discriminated union, so `keyof` yields only
//    the members' COMMON keys and every line-only field reads as absent.
//    Handling that needs distributive `keyof` plus a depth bound — clever type
//    machinery on the one surface this package cannot verify locally.
// 3. **A type fails the build at the first violation; a test enumerates all of
//    them.** There were 24 occurrences over 20 distinct paths, in two classes,
//    and seeing both classes at once is what made them classifiable at all.
//
// ⭐ **All 20 are repaired and the allowlist is DELETED, not emptied**
// (api-cloudrun#568). An empty allowlist would still be a place to put the next
// one, and its companion arm — 'every entry is still unresolved' — would be
// vacuous over nothing. This test now has no escape hatch, which is the
// strongest form available and the same argument as deleting `formatCurrency`
// rather than inverting it to the identity.
//
// ⚠️ **The two classes had DIFFERENT repairs, and neither was 'fix the path'.**
// Class B (16) was a path against the wrong collection, and most of it resolved
// by DELETING mappings rather than correcting them: `void-*:append-void-settlement`
// declared four INVOICE fields against a `settlements` target because one rule
// was describing both halves of `applyInvoiceVoid`, and the invoice half is that
// transaction's own ROOT — undeclared by the 2026-08-17 ruling. Class A (4 sites)
// was a LIST of sibling fields written into a slot that means a PATH; three split
// per field and one became `source: []`, the declared spelling of 'computed'.
//
// The resolver below is deliberately NOT `resolveZodField` from
// `schemas/zod-walk.ts`. That walker's docstring says an array segment is "not
// modelled" and it does not fan out unions, because its callers (display
// columns, the Typesense field guard) ask a different question: they resolve a
// path to ONE leaf whose `.meta()` they read. A propagation path means "this
// field of each element", so `["items", "price", "base_cents"]` must traverse
// the array and try every union arm. Pointing the display walker at this
// question reported 209 of 1020 paths broken, every one of them an array
// traversal — a walker answering the wrong question, not a corpus of defects.

import { z } from "zod";

const ZOD_WRAPPERS: ReadonlySet<string> = new Set([
  "optional",
  "default",
  "nullable",
  "prefault",
  "catch",
  "readonly",
  "nonoptional",
]);

// deno-lint-ignore no-explicit-any
function zodDef(node: any): any {
  return node?._zod?.def ?? {};
}

/** Every schema a segment could legitimately be read against. */
// deno-lint-ignore no-explicit-any
function candidates(node: any, seen = new Set<unknown>()): any[] {
  if (!node || seen.has(node)) return [];
  seen.add(node);
  const d = zodDef(node);
  if (ZOD_WRAPPERS.has(d.type)) return candidates(d.innerType, seen);
  if (d.type === "array") return candidates(d.element, seen);
  if (d.type === "pipe") return [...candidates(d.in, seen), ...candidates(d.held, seen)];
  // A union arm that HAS the field is enough: `items[]` is divider | line, and a
  // line-only field is legitimately absent from the divider arm.
  if (d.type === "union") {
    // deno-lint-ignore no-explicit-any
    return (d.options ?? []).flatMap((o: any) => candidates(o, seen));
  }
  if (d.type === "lazy") {
    try {
      return candidates(d.getter?.(), seen);
    } catch {
      return [];
    }
  }
  return [node];
}

function pathResolves(schema: z.ZodType, path: readonly string[]): boolean {
  let nodes = candidates(schema);
  for (const seg of path) {
    const next = [];
    for (const n of nodes) {
      const d = zodDef(n);
      // A record's keys are dynamic, so any segment resolves against its value.
      if (d.type === "record") next.push(...candidates(d.valueType));
      else if (d.shape?.[seg]) next.push(...candidates(d.shape[seg]));
    }
    if (next.length === 0) return false;
    nodes = next;
  }
  return true;
}

Deno.test("every declared field path resolves against its endpoint's schema", () => {
  const offenders: string[] = [];
  let checked = 0;
  for (const rule of rules) {
    for (const side of ["source", "target"] as const) {
      const collection = rule[side];
      const schema: unknown = Reflect.get(schemas, collection);
      if (!(schema instanceof z.ZodType)) {
        offenders.push(`${rule.id} ${side}: no schema registered for "${collection}"`);
        continue;
      }
      for (const mapping of rule.fields) {
        const path = mapping[side];
        // An empty path is the declared spelling of "computed / metadata".
        if (!Array.isArray(path) || path.length === 0) continue;
        checked++;
        const key = `${rule.id} ${side} ${JSON.stringify(path)}`;
        if (!pathResolves(schema, path)) offenders.push(key);
      }
    }
  }
  assertEquals(checked > 900, true, `expected ~1020 field paths, walked ${checked} — the walker stopped reaching the corpus`);
  assertEquals(offenders, [], `Field paths that resolve against no field of their endpoint:\n  ${offenders.join("\n  ")}`);
});

// ── endpoint integrity ───────────────────────────────────────────
//
// `CollectionRule.source`/`.target` are typed `PropagationEndpoint`
// (`CollectionName`), so an endpoint naming no
// collection at all is already a compile error. What the TYPE cannot say is
// that the endpoint is the PLURAL name: `CollectionDocs` carries a singular
// alias beside every plural (`booking` as well as `bookings`), so
// `source: "booking"` type-checks and would silently name a collection nothing
// writes under that spelling.
//
// ⚠️ **This is the population assertion the type owes**, and it derives
// "is a singular alias" rather than listing the plurals — a second copy of the
// plural list is exactly the hand-maintained surface the catalog is being
// collapsed to remove.

Deno.test("no rule endpoint is a singular collection alias", () => {
  const offenders: string[] = [];
  for (const rule of rules) {
    for (const [side, name] of [["source", rule.source], ["target", rule.target]] as const) {
      // The registry answers for both `booking` and `bookings`. A name whose
      // plural is ALSO a registry key is therefore the singular of a pair.
      if (`${name}s` in schemas) {
        offenders.push(`${rule.id}.${side} = "${name}" (singular of "${name}s")`);
      }
    }
  }
  assertEquals(offenders, [], `Propagation endpoints must be plural collection names:\n  ${offenders.join("\n  ")}`);
});

Deno.test("the singular-alias detector can actually fire", () => {
  // Guards the test above against becoming vacuous: if the singular half of
  // CollectionDocs is ever purged (mod.ts records that as wanted but breaking),
  // the assertion above passes for a NEW reason and would stop checking
  // anything. This fails at that moment and says so.
  assertEquals(
    "bookings" in schemas && "booking" in schemas,
    true,
    "CollectionDocs no longer carries singular aliases — the singular-alias test above is now vacuous. " +
      "Either delete it (the type alone is then sufficient) or re-derive what it should check.",
  );
});

// ── enforced_by integrity ────────────────────────────────────────
//
// `enforced_by` is a CLAIM about what checks a rule's `invariant`, and it is
// rendered into `/openapi.json` for API consumers. A wrong entry converts an
// honest "unverified" into a false "verified" and publishes it, which is worse
// than the absent field it replaced. These are the properties that can be
// checked without leaving this package.

Deno.test("enforced_by only appears on rules that state an invariant", () => {
  for (const rule of rules) {
    if (!rule.enforced_by) continue;
    assertNotEquals(
      rule.invariant,
      undefined,
      `Rule ${rule.id} names its enforcement but states no invariant — ` +
        `there is nothing for the pointer to be enforcing.`,
    );
  }
});

Deno.test("every enforced_by ref is a repo-relative path, and never a line number", () => {
  // A bare filename cannot be resolved from another repo, and this field is
  // read by humans in four of them.
  //
  // TWO suffix forms are legal, and the `:<N>` third is now BANNED rather than
  // merely discouraged:
  //   - `::<anchor>`  — the target form. A test or symbol name, which survives
  //                     insertions above it.
  //   - none          — path-only. Weaker, but honest: it claims existence and
  //                     nothing more, which is right for a ref that covers a
  //                     whole file.
  //
  // ⚠️ **`:<N>` is unrepresentable now, and that is the whole point.** A line
  // number rots on any edit above it, and a resolve-only check notices only when
  // the shift happens to land on whitespace — so a rotted ref reads as a pass.
  // Measured while converting the last 105 of them (2026-08-18): 11 of 33 read
  // in the first batch were pointing at the wrong assertion WHILE RESOLVING
  // CLEANLY, including four clauses about contacts and invoices whose line sat
  // in the orders step one above. Converting them was hand work precisely
  // because a script would have re-derived whatever the rotted line now names.
  // Banning the form is what stops the population growing back.
  const shape = /^[a-z0-9-]+\/[A-Za-z0-9_./-]+\.(ts|tsx|json|ya?ml)(::.+)?$/;
  for (const rule of rules) {
    for (const ref of rule.enforced_by ?? []) {
      assertEquals(
        shape.test(ref.ref),
        true,
        `Rule ${rule.id}: enforced_by ref "${ref.ref}" is not a repo-relative path with an ` +
          `optional "::anchor" (e.g. "api-cloudrun/scripts/audit-x.ts::product_without_ledger"). ` +
          `A ":<line>" suffix is no longer accepted — anchor on a test name or symbol instead.`,
      );
    }
  }
});

Deno.test("a non-gating enforced_by entry must say why it does not gate", () => {
  // `gates: false` means the pointer CANNOT fail today — a vacuous corpus, an
  // audit that always exits 0, a writer-path test with no corpus detector.
  // Recording that without saying which is how a known-inert pointer reads as a
  // deliberate one six months later.
  for (const rule of rules) {
    for (const ref of rule.enforced_by ?? []) {
      if (ref.gates) continue;
      assertNotEquals(
        ref.clause,
        undefined,
        `Rule ${rule.id}: enforced_by "${ref.ref}" is marked gates:false with no clause. ` +
          `A pointer that cannot fail must record why, or it reads as verification.`,
      );
    }
  }
});

Deno.test("no rule lists the same (ref, clause) pair twice", () => {
  // Two entries sharing a `ref` are legitimate — one audit can cover two
  // distinct clauses — so the identity is the pair, not the path.
  for (const rule of rules) {
    const seen = new Set<string>();
    for (const ref of rule.enforced_by ?? []) {
      const key = `${ref.ref}|${ref.clause ?? ""}`;
      assertEquals(
        seen.has(key),
        false,
        `Rule ${rule.id} lists ${ref.ref} twice for the same clause.`,
      );
      seen.add(key);
    }
  }
});

Deno.test("the enforced_by field is actually populated (non-vacuity)", () => {
  // Every assertion above is vacuously true over an empty field. This one fails
  // if the triage is reverted or the field is dropped, so the four guards above
  // cannot silently stop testing anything.
  const withEnforcement = rules.filter((r) => (r.enforced_by?.length ?? 0) > 0);
  assertEquals(
    withEnforcement.length > 0,
    true,
    "No rule carries enforced_by — the guards above are testing nothing.",
  );
});

Deno.test("every enforced_by ref into core/ resolves", async () => {
  // The mirror of `api-cloudrun/tests/unit/enforcedByResolves.test.ts`, and the
  // split is forced rather than chosen: 169 of the catalog's 196 `enforced_by`
  // occurrences name an `api-cloudrun/` path, which this repo's CI has no
  // checkout of and physically cannot resolve. So each repo checks the refs
  // whose target it can actually see, and neither can check the other's.
  //
  // ⚠️ **Resolving is not supporting.** This proves the target exists, never
  // that it still backs the clause citing it — a 13-ref sample found 2 pointing
  // at the wrong assertion while resolving perfectly. A green here is a floor.
  const ours = [
    ...new Set(rules.flatMap((r) => (r.enforced_by ?? []).map((e) => e.ref))),
  ].filter((ref) => ref.split("::")[0].split(":")[0].startsWith("core/"));

  const broken: string[] = [];
  for (const ref of ours) {
    const [pathPart, anchor] = ref.split("::");
    const m = pathPart.match(/^(.*):(\d+)(?:-\d+)?$/);
    const path = m ? m[1] : pathPart;
    let text: string;
    try {
      text = await Deno.readTextFile(
        new URL("../" + path.slice("core/".length), import.meta.url),
      );
    } catch {
      broken.push(`MISSING FILE   ${ref}`);
      continue;
    }
    if (anchor !== undefined) {
      // A named anchor survives insertions — which is why it is the target form.
      if (!text.includes(anchor)) broken.push(`ANCHOR ABSENT  ${ref}`);
    } else if (m) {
      // Legacy `:N`, deliberately weak: it only catches a shift that happens to
      // land on whitespace. A migration aid, not the guard.
      const lines = text.split("\n");
      const n = Number(m[2]);
      if (n > lines.length) broken.push(`PAST EOF       ${ref}`);
      else if (lines[n - 1].trim() === "") broken.push(`BLANK LINE     ${ref}`);
    }
  }

  assertEquals(broken, [], "core-targeting enforced_by refs that do not resolve:\n" + broken.join("\n"));
  assertEquals(ours.length > 10, true, `only ${ours.length} core-targeting refs found — expected >10 (20 at the time of writing); this guard has stopped asking its question`);
});

// ── Both sides (one-document-model rulings 44, 49) ───────────────────

import { CREDIT_NOTE_STATUS_CONTRACTS, type Side, SIDE_COLLECTIONS, SIDE_CONTRACTS, SIDE_OF_COLLECTION, SIDES } from "../src/schemas/mod.ts";

Deno.test("a rule's stated side agrees with the sided collections it names", () => {
  const wrong = rules
    .filter((r) => r.side !== undefined)
    .filter((r) => {
      const of: Readonly<Record<string, Side | undefined>> = SIDE_OF_COLLECTION;
      return [r.source, r.target].some((c) => of[c] !== undefined && of[c] !== r.side);
    })
    .map((r) => r.id);
  assertEquals(wrong, []);
});

Deno.test("every step of a transaction run on both sides states its side", () => {
  const byId = new Map(rules.map((r) => [r.id, r]));
  const missing: string[] = [];
  let twoSided = 0;
  for (const tx of transactions) {
    const steps = tx.steps.map((id) => byId.get(id)!);
    // Two-sided by what its steps STATE: endpoints alone over-report, since a
    // one-sided run may READ the other side (`create-order` folds purchases
    // into stock) without ever being run for it.
    const sides = new Set(steps.map((r) => r.side).filter((s) => s !== undefined));
    if (sides.size < 2) continue;
    twoSided++;
    for (const r of steps) if (r.side === undefined) missing.push(`${tx.id} → ${r.id}`);
  }
  assertEquals(missing, []);
  // Non-vacuity: the settlement transactions collapsed in 6e-0b3 span both.
  assertEquals(twoSided >= 7, true, `only ${twoSided} two-sided transactions`);
});

/**
 * Ruling 49: rule ids collapse as the services do, so a transaction that still
 * names the PAYABLE side in its id says why it has no receivable twin yet. A new
 * one is a red test until it states a reason here; a collapsed one is a red test
 * until its entry is deleted.
 */
const PAYABLE_TRANSACTION_REASONS: Readonly<Record<string, string>> = {
  "create-purchase": "the purchase create is its own writer until the initiator writers merge (6e-0c)",
  "update-purchase": "the purchase update is its own writer until the initiator writers merge (6e-0c)",
  "reconcile-purchase-from-bills": "the twin of `reconcile-order-from-invoices`: each projects one side's billing-only lines onto its own custody document",
  "finalize-purchase": "the inbound-ladder finalize; the outbound `finalize-order` reads a different ladder (C11)",
  "create-purchase-bill": "the bill create (push or link) is its own writer until the billing writers merge (6e-0d)",
  "update-purchase-bill": "the bill edit is its own writer until the billing writers merge (6e-0d)",
  "resync-purchase-bill":
    "the bill resync posts Buy-return movements, so it writes two collections and declares them; the invoice resync writes the invoice alone and declares no transaction (api-cloudrun `transactionIdentityCoverage`)",
  "create-purchase-credit": "the supplier-credit create is its own writer until the credit writers merge (6e-0d)",
  "void-purchase-credit": "the operator void of a supplier credit; collapses into `void-credit-note` with the credit writers (6e-0d)",
};

Deno.test("every payable-named transaction states why it has no receivable twin (ruling 49)", () => {
  const named = transactions.map((t) => t.id).filter((id) => /purchase/.test(id)).sort();
  assertEquals(named, Object.keys(PAYABLE_TRANSACTION_REASONS).sort());
});

Deno.test("every projection of a whole custody document carries initiated_by, which decides access", () => {
  // Each of these writes the custody copy from its initiator's document.
  const projections = [
    "create-order:order-to-fulfillment",
    "update-order:order-to-fulfillment",
    "reset-fulfillment:rebuild-from-order",
    "purchase-custody:purchase-to-receipt",
  ];
  const carrying = rules
    .filter((r) => r.fields.some((f) => f.source.join() === "initiated_by" && f.target.join() === "initiated_by"))
    .map((r) => r.id);
  assertEquals(new Set<string>(carrying), new Set(projections));
});

Deno.test("a file's feed rows follow its root, and only a move changes the root", () => {
  const listing = transactions.filter((t) => t.steps.includes("files:root-to-feed-permission")).map((t) => t.id);
  assertEquals(listing, ["move-file"]);
});

// ── Suppliers are organizations: renames and merges reach the payable side ──

/** Every stored copy of a supplier, by the key that holds it (`tests/org-path-holders.test.ts` finds them). */
const SUPPLIER_COPIES = [
  "cards:purchases.supplier",
  "out-of-service:supplier",
  "products:cogs.provider",
  "purchase-bills:counterparty",
  "purchase-credits:counterparty",
  "purchase-receipts:counterparty",
  "purchases:counterparty",
  "transactions:supplier",
  "units:serial_history.supplier",
];

/** The supplier copies the steps of a transaction write, and which keys of each. */
function supplierWrites(id: string): Map<string, string[]> {
  const steps = transactions.find((t) => t.id === id)?.steps ?? [];
  const out = new Map<string, string[]>();
  for (const rule of rules.filter((r) => steps.includes(r.id) && r.source === "organizations")) {
    for (const { target } of rule.fields) {
      const key = `${rule.target}:${target.slice(0, -1).join(".")}`;
      if (SUPPLIER_COPIES.includes(key)) out.set(key, [...(out.get(key) ?? []), target[target.length - 1]]);
    }
  }
  return out;
}

Deno.test("a rename or a move reaches the open payable documents, and no other supplier copy", () => {
  const open = ["cards:purchases.supplier", "purchase-bills:counterparty", "purchase-credits:counterparty", "purchase-receipts:counterparty", "purchases:counterparty"];
  for (const id of ["update-organization", "reparent-organization"]) {
    const written = supplierWrites(id);
    assertEquals([...written.keys()].sort(), open, id);
    for (const [where, keys] of written) assertEquals(keys, ["path"], `${id} ${where}: a rename moves no uid`);
  }
});

Deno.test("a rename or a move reaches the same four roles on both sides, and states the same open credits", () => {
  const byId = new Map(rules.map((r) => [r.id, r]));
  const sided: Readonly<Record<string, Side>> = SIDE_OF_COLLECTION;
  for (const id of ["update-organization", "reparent-organization"]) {
    const named = (transactions.find((t) => t.id === id)?.steps ?? [])
      .map((step) => byId.get(step))
      .filter((r) => r?.id.startsWith("update-org:name-to-") && r.target in sided);
    assertEquals(named.map((r) => String(r?.target)).sort(), Object.keys(SIDE_OF_COLLECTION).sort(), id);
    for (const rule of named) assertEquals(rule?.fields, [{ source: ["path"], target: ["counterparty", "path"] }], rule?.id);
  }
  // What both credit rules call open, read off the one status contract.
  const open = Object.entries(CREDIT_NOTE_STATUS_CONTRACTS).filter(([, c]) => c.accepts_allocation).map(([status]) => status);
  assertEquals(open, ["issued"]);
  for (const id of ["update-org:name-to-credit-notes", "update-org:name-to-purchase-credits"] as const) {
    assertEquals(byId.get(id)?.trigger?.includes("(`issued`)"), true, id);
  }
});

Deno.test("a merge repoints every supplier copy but a stock movement's, uid and path together", () => {
  const written = supplierWrites("merge-organization");
  assertEquals([...written.keys()].sort(), SUPPLIER_COPIES.filter((c) => c !== "transactions:supplier"));
  for (const [where, keys] of written) assertEquals(keys, ["uid", "path"], where);
});

Deno.test("each side's initiator and billing document stamps the activity and the mark of its side", () => {
  const stamp = transactions.find((t) => t.id === "organization-activity-stamp")?.steps ?? [];
  const stamped = rules.filter((r) => stamp.includes(r.id)).map((r) => [r.source, r.fields.map((f) => f.target[0])] as const);
  const expected = SIDES.flatMap((side) =>
    (["initiator", "billing"] as const).map((role) => [SIDE_COLLECTIONS[side][role], SIDE_CONTRACTS[side].organization_mark] as const)
  );
  assertEquals(stamped.map(([source]) => source).sort(), expected.map(([source]) => source).sort());
  for (const [source, mark] of expected) {
    const fields = stamped.find(([s]) => s === source)?.[1] ?? [];
    assertEquals([fields.includes("activity_at"), fields.filter((f) => f === "customer" || f === "supplier")], [true, [mark]], source);
  }
});
