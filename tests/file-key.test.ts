/**
 * File keys: each kind's shape, the builders, the parser, and that every stored
 * reference to a file is checked by one of these validators.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import type { z } from "zod";
import * as keys from "../src/schemas/file-key.ts";
import { schemas } from "../src/schemas/mod.ts";
import { collectLeafPaths } from "../src/schemas/zod-walk.ts";
import { CardAttachment } from "../src/schemas/card.ts";
import { OrderDocumentSchema } from "../src/schemas/order-document.ts";
import { QuoteSchema } from "../src/schemas/quote.ts";
import { InvoiceSchema } from "../src/schemas/invoice.ts";
import { getTestDoc } from "../src/schemas/testing.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const UID = "AbCdEfGhIjKlMnOpQrSt";
const OTHER_UID = "ZyXwVuTsRqPoNmLkJiHg";
const UUID = "8f14e45f-ceea-467f-a8c1-0123456789ab";
const HASH = "0123456789abcdef".repeat(4);

/** One key per kind, spelled out, beside the builder that must produce it. */
const EXAMPLES: Record<keys.FileKind, { key: string; built: string; owner: string | null }> = {
  quote: { key: `quotes/${UID}/${UUID}.pdf`, built: keys.quoteFileKey(UID, UUID), owner: UID },
  invoice: { key: `invoices/${UID}/${UUID}.pdf`, built: keys.invoiceFileKey(UID, UUID), owner: UID },
  statement: { key: `statements/${UUID}.pdf`, built: keys.statementFileKey(UUID), owner: null },
  packing_list: { key: `packing-lists/${UID}/${HASH}.pdf`, built: keys.packingListFileKey(UID, HASH), owner: UID },
  card: { key: `cards/${UUID}.jpg`, built: keys.cardFileKey(UUID, "jpg"), owner: null },
  golden_diff: { key: `golden-diffs/${UUID}.png`, built: keys.goldenDiffFileKey(UUID), owner: null },
};

Deno.test("file key: every kind builds its key and parses back to it", () => {
  for (const kind of keys.FILE_KINDS) {
    const { key, built, owner } = EXAMPLES[kind];
    assertEquals(built, key);
    const parsed = keys.parseFileKey(key);
    assertEquals(parsed?.kind, kind);
    assertEquals(parsed?.owner, owner);
    assertEquals(`${parsed?.name}.${parsed?.ext}`, key.split("/").at(-1));
    const type = keys.FILE_KIND_CONTRACTS[kind].types.find((t) => t.ext === parsed?.ext);
    assertEquals(parsed?.content_type, type?.content_type);
  }
  assertEquals(keys.packingListFileKey(UID, UUID), `packing-lists/${UID}/${UUID}.pdf`);
});

Deno.test("file key: anything else is refused", () => {
  const bad = [
    "",
    UUID,
    `quotes/${UUID}.pdf`,
    `quotes/${UID}/${UUID}.png`,
    `quotes/${UID}/${UUID}.pdf.html`,
    `quotes/${UID}/${UUID}.pdf\n`,
    `quotes/${UID}/${UUID.toUpperCase()}.pdf`,
    `quotes/${UID}/../${UUID}.pdf`,
    `quotes/${UID}:v3/${UUID}.pdf`,
    `quotes/${UID}/${HASH}.pdf`,
    `/quotes/${UID}/${UUID}.pdf`,
    `x/quotes/${UID}/${UUID}.pdf`,
    `statements/${UID}/${UUID}.pdf`,
    `cards/${UUID}.svg`,
    `cards/${UUID}xpdf`,
    `golden-diffs/${UUID}.pdf`,
    `products/${UID}/${UUID}.webp`,
  ];
  for (const key of bad) {
    assertEquals(keys.parseFileKey(key), null, key);
    assertEquals(keys.FileKey.safeParse(key).success, false, key);
  }
});

Deno.test("file key: a builder refuses parts that make no key", () => {
  assertThrows(() => keys.quoteFileKey(`${UID}:v3`, UUID));
  assertThrows(() => keys.quoteFileKey(UID, "nope"));
  assertThrows(() => keys.invoiceFileKey(UID, UUID.toUpperCase()));
  assertThrows(() => keys.packingListFileKey(UID, "nope"));
  assertThrows(() => keys.cardFileKey(UUID, "exe"));
});

Deno.test("file key: a card attaches any document's file and no golden PNG", () => {
  for (const kind of keys.FILE_KINDS) {
    assertEquals(keys.AttachmentFileKey.safeParse(EXAMPLES[kind].key).success, kind !== "golden_diff", kind);
  }
});

Deno.test("card attachment: mime_type must be the file's content type", () => {
  const attachment = (file_key: string, mime_type: string) => ({
    file_key,
    mime_type,
    type: "packing",
    filename: "Packing List 12.pdf",
    size_bytes: 0,
    locked: true,
  });
  const key = EXAMPLES.packing_list.key;
  assertEquals(CardAttachment.safeParse(attachment(key, "application/pdf")).success, true);
  const wrong = CardAttachment.safeParse(attachment(key, "image/png"));
  assertEquals(wrong.error?.issues.map((i) => i.path.join(".")), ["mime_type"]);
});

Deno.test("order document: holds a packing list or a CRMS-era quote, and only a PDF", () => {
  const doc = getTestDoc(OrderDocumentSchema, { orderUpdatedAt: mockTimestamp });
  const accepts = (over: Record<string, unknown>) => OrderDocumentSchema.safeParse({ ...doc, ...over }).success;
  for (const kind of keys.FILE_KINDS) {
    assertEquals(accepts({ file_key: EXAMPLES[kind].key }), kind === "packing_list" || kind === "quote", kind);
  }
  assertEquals(accepts({ mime: "image/png" }), false);
});

Deno.test("quote and invoice: a file under another document is refused", () => {
  const quote = getTestDoc(QuoteSchema, { uid_order: UID, file_key: EXAMPLES.quote.key }, { now: mockTimestamp });
  const wrongQuote = QuoteSchema.safeParse({ ...quote, file_key: keys.quoteFileKey(OTHER_UID, UUID) });
  assertEquals(wrongQuote.error?.issues.map((i) => i.path.join(".")), ["file_key"]);

  const invoice = getTestDoc(InvoiceSchema, { uid: UID }, { now: mockTimestamp });
  const version = (file_key: string) => ({
    version: 1,
    file_key,
    created_at: mockTimestamp,
    created_by: { uid: "system", name: "System" },
    deleted_at: null,
    params: {},
    params_context: null,
    source_hash: "1:abc",
  });
  assertEquals(InvoiceSchema.safeParse({ ...invoice, pdf_versions: [version(EXAMPLES.invoice.key)] }).success, true);
  const wrongInvoice = InvoiceSchema.safeParse({
    ...invoice,
    pdf_versions: [version(EXAMPLES.invoice.key), version(keys.invoiceFileKey(OTHER_UID, UUID))],
  });
  assertEquals(wrongInvoice.error?.issues.map((i) => i.path.join(".")), ["pdf_versions.1.file_key"]);
});

/**
 * Every stored file reference, by collection. A new one is added here, which is
 * what makes someone choose its validator.
 */
const FILE_KEY_PATHS: Record<string, string[]> = {
  quotes: ["file_key"],
  invoices: ["pdf_versions[].file_key"],
  "statement-documents": ["file_key"],
  documents: ["file_key"],
  cards: ["attachments[].file_key"],
  recurrences: ["prototype.attachments[].file_key"],
  "templates-versions": ["golden_results[].image_keys.candidate", "golden_results[].image_keys.diff"],
};

Deno.test("stored file references are exactly the known ones, each with a key validator", () => {
  // Last key wins, so a schema under two names is reported by its collection's.
  const names = new Map<z.ZodType, string>();
  for (const [name, schema] of Object.entries(schemas)) names.set(schema, name);

  const found: Record<string, string[]> = {};
  for (const [schema, name] of names) {
    for (const { path, node } of collectLeafPaths(schema).leaves) {
      assert(!/uploadcare/i.test(path), `${name}.${path} still names Uploadcare`);
      if (!/(^|[.[\]])(file_key|image_keys\.\w+)$/.test(path)) continue;
      assertEquals(node.safeParse(UUID).success, false, `${name}.${path} accepts a bare uuid`);
      assertEquals(node.safeParse("quotes/x.pdf").success, false, `${name}.${path} accepts any path`);
      const paths = found[name] ??= [];
      if (!paths.includes(path)) paths.push(path);
    }
  }
  assertEquals(found, FILE_KEY_PATHS);
});
