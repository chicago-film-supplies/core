/**
 * File keys: each kind's shape, the builders, the parser, and that every stored
 * reference to a file is checked by one of these validators.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import type { z } from "zod";
import * as keys from "../src/schemas/file-key.ts";
import { schemas } from "../src/schemas/mod.ts";
import { collectLeafPaths } from "../src/schemas/zod-walk.ts";

const UID = "AbCdEfGhIjKlMnOpQrSt";
const UUID = "8f14e45f-ceea-467f-a8c1-0123456789ab";
const HASH = "0123456789abcdef".repeat(4);

/** One key per kind, spelled out, beside the builder that must produce it. */
const EXAMPLES: Record<keys.FileKind, { key: string; built: string; owner: string | null }> = {
  quote: { key: `quotes/${UID}/${UUID}.pdf`, built: keys.quoteFileKey(UID, UUID), owner: UID },
  invoice: { key: `invoices/${UID}/${UUID}.pdf`, built: keys.invoiceFileKey(UID, UUID), owner: UID },
  statement: { key: `statements/${UUID}.pdf`, built: keys.statementFileKey(UUID), owner: null },
  packing_list: { key: `packing-lists/${UID}/${HASH}.pdf`, built: keys.packingListFileKey(UID, HASH), owner: UID },
  golden_diff: { key: `golden-diffs/${UUID}.png`, built: keys.goldenDiffFileKey(UUID), owner: null },
  upload: { key: `uploads/${HASH}.heic`, built: keys.uploadFileKey(HASH, "heic"), owner: null },
  image_original: {
    key: `image-originals/${HASH}.jpg`,
    built: keys.imageOriginalFileKey(HASH, "jpg"),
    owner: null,
  },
  image_cutout: { key: `image-cutouts/${HASH}.png`, built: keys.imageCutoutFileKey(HASH, "png"), owner: null },
  image_master: { key: `image-masters/${HASH}.webp`, built: keys.imageMasterFileKey(HASH), owner: null },
  image_public: { key: `images/${HASH}.webp`, built: keys.publicImageFileKey(HASH), owner: null },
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
    `cards/${UUID}.pdf`,
    `uploads/${HASH}.svg`,
    `uploads/${HASH}xpdf`,
    `uploads/${UUID}.pdf`,
    `uploads/${HASH.toUpperCase()}.pdf`,
    `uploads/${HASH}0.pdf`,
    `uploads/${UID}/${HASH}.pdf`,
    `image-originals/${HASH}.pdf`,
    `image-masters/${HASH}.png`,
    `images/${HASH}.jpg`,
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
  assertThrows(() => keys.uploadFileKey(HASH, "exe"));
  assertThrows(() => keys.uploadFileKey(UUID, "pdf"));
  assertThrows(() => keys.imageOriginalFileKey(HASH, "pdf"));
});

Deno.test("file key: only a product image's public copy is public", () => {
  const open = keys.FILE_KINDS.filter((kind) => keys.FILE_KIND_CONTRACTS[kind].audience === "public");
  assertEquals(open, ["image_public"]);
});

Deno.test("file key: a record names any file but a golden PNG or a public copy", () => {
  const elsewhere = new Set<keys.FileKind>(["golden_diff", "image_public"]);
  for (const kind of keys.FILE_KINDS) {
    assertEquals(keys.FileRecordKey.safeParse(EXAMPLES[kind].key).success, !elsewhere.has(kind), kind);
    assertEquals(keys.FileKey.safeParse(EXAMPLES[kind].key).success, true, kind);
  }
});

Deno.test("file key: an upload is a PDF or a photo, up to 20 MiB", () => {
  const { types, max_bytes } = keys.FILE_KIND_CONTRACTS.upload;
  assertEquals(types.map((t) => t.ext), ["pdf", "jpg", "png", "webp", "heic"]);
  assertEquals(max_bytes, 20 * 1024 * 1024);
});

/**
 * Every stored file reference, by collection. A new one is added here, which is
 * what makes someone choose its validator.
 */
const FILE_KEY_PATHS: Record<string, string[]> = {
  files: ["file.file_key"],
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
