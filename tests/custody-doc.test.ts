/**
 * `src/schemas/custody.generated.md` is current (custody-unification C9, P1).
 *
 * The renderer is pure, so this compares its RETURN VALUE to the committed
 * file — no subprocess and no write, the `schema-fields.test.ts` shape. A
 * table edit without a regenerate fails here and in `deno task check:generated`.
 */
import { assert, assertEquals } from "@std/assert";
import { CUSTODY_DOC_PATH, renderCustodyDoc } from "../scripts/generate-custody-doc.ts";
import { CUSTODY_STAGES, CUSTODY_TRANSITION_IDS, KEPT_SEPARATE_IDS, MOVEMENT_KIND_CODES } from "../src/schemas/mod.ts";

Deno.test("custody doc: the committed page equals a fresh render (run `deno task generate-custody-doc`)", async () => {
  const committed = await Deno.readTextFile(new URL(`../${CUSTODY_DOC_PATH}`, import.meta.url));
  assertEquals(committed, renderCustodyDoc(), "src/schemas/custody.generated.md is stale: run `deno task generate-custody-doc`");
});

Deno.test("custody doc: it names every stage, transition, movement code and kept-separate decision", () => {
  const doc = renderCustodyDoc();
  for (const name of [...CUSTODY_STAGES, ...CUSTODY_TRANSITION_IDS, ...MOVEMENT_KIND_CODES, ...KEPT_SEPARATE_IDS]) {
    assert(doc.includes(`\`${name}\``), `${name} is missing from the custody doc`);
  }
});
