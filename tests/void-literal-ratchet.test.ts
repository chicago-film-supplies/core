/**
 * The void-literal ratchet (core#139): the core twin of
 * `api-cloudrun/tests/unit/handWrittenEditGate.test.ts`, on the `stage-literal-ratchet` form.
 *
 * "Is this billing document or credit live?" has one author per role,
 * `billingIsLive` and `creditIsLive`, each reading its status table. A comparison
 * with the literal `"void"` is a second copy, and eleven had accrued. So each one
 * left is named here with what it asks INSTEAD of liveness, at an exact count: a
 * new one fails, and so does an entry whose site is gone.
 */
import { assert, assertEquals } from "@std/assert";

const SRC_DIR = new URL("../src/", import.meta.url);
const COMMENT_LINE_RE = /^\s*(?:\/\/|\*|\/\*)/;
/** A `status` compared with `"void"`, either way round. */
const VOID_COMPARISON_RE = /\bstatus\)?\s*[!=]==?\s*"void"|"void"\s*[!=]==?\s*[\w.]*\bstatus\b/g;

const ALLOWED: Readonly<Record<string, { count: number; why: string }>> = {
  "src/schemas/_invoice-freeze.ts": { count: 2, why: "the freeze's `void` arm, and `deriveInvoiceStatus` passing a void through" },
  "src/schemas/common.ts": { count: 1, why: "`deriveCreditStatus` passes a void through: a transition, not liveness" },
  "src/schemas/credit-note.ts": { count: 1, why: "a schema refine over the stored status" },
  "src/schemas/invoice.ts": { count: 1, why: "the refine holding `status` to `isVoided`" },
  "src/schemas/purchase-bill.ts": { count: 1, why: "the bill's twin of that refine" },
  "src/utils/billing-freeze.ts": { count: 1, why: "words a refusal: the document is void, not settled" },
  "src/utils/invoices.ts": { count: 2, why: "a freeze class whose rule is `void` (`BillingFrozenWhen`), and Xero editing nothing VOIDED" },
  "src/utils/price-document.ts": { count: 1, why: "a void's money is retracted, so it is not re-priced" },
};

async function srcFiles(dir = SRC_DIR, rel = "src"): Promise<[string, string][]> {
  const out: [string, string][] = [];
  for await (const e of Deno.readDir(dir)) {
    const path = `${rel}/${e.name}`;
    if (e.isDirectory) out.push(...await srcFiles(new URL(`${e.name}/`, dir), path));
    else if (e.name.endsWith(".ts")) out.push([path, await Deno.readTextFile(new URL(e.name, dir))]);
  }
  return out;
}

/** `file → comparisons` over the code lines of `files`. */
function countVoidComparisons(files: readonly [string, string][]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [file, content] of files) {
    const n = content.split("\n").filter((l) => !COMMENT_LINE_RE.test(l)).reduce((sum, l) => sum + (l.match(VOID_COMPARISON_RE)?.length ?? 0), 0);
    if (n > 0) out[file] = n;
  }
  return out;
}

Deno.test("void-literal ratchet: a status is compared with \"void\" only at the named sites", async () => {
  const files = await srcFiles();
  assert(files.length > 100, `the src/ walk reached only ${files.length} files`);
  assertEquals(
    countVoidComparisons(files),
    Object.fromEntries(Object.entries(ALLOWED).map(([file, { count }]) => [file, count])),
    "Ask `billingIsLive` (an invoice or bill) or `creditIsLive` (a credit note or supplier credit). A site that asks " +
      "something else is named in ALLOWED with what it asks; one that is gone is removed from it",
  );
});

Deno.test("void-literal ratchet: the counter bites and skips comments (non-vacuity)", () => {
  const planted = [
    'if (invoice.status === "void") a();',
    'const live = bills.filter((b) => b.status !== "void");',
    'if ("void" === credit.status) b();',
    'if ((b.status === "void") !== isVoided(b)) c();',
    '// doc.status === "void"',
    ' * a status !== "void" in prose',
    'return refusal === null ? { outcome: "void" } : keep;',
    'if (row.type === "void") d();',
  ].join("\n");
  assertEquals(countVoidComparisons([["f.ts", planted]]), { "f.ts": 4 });
});
