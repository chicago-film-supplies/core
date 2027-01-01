/**
 * Stored files: every rule `FileSchema` holds is planted broken in an otherwise
 * legal file (`helpers/file.ts`) and refused at the path that names it, and the
 * authors in `utils/files.ts` are checked against answers written by hand.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  type FileDoc,
  type FileRootNode,
  FILE_ROOT_COLLECTIONS,
  FILE_ROOTS,
  FileSchema,
  fileKindOf,
  NUMBERED_FILE_KINDS,
  numberedFileUid,
  parseNumberedFileUid,
  PERMISSIONS,
} from "../src/schemas/mod.ts";
import { quoteFileKey, uploadFileKey } from "../src/schemas/file-key.ts";
import { FileSettingsSchema, INITIAL_FILE_SHARE_DEFAULTS, UpdateFileSettingsInputSchema } from "../src/schemas/file-settings.ts";
import { accessibleToOf, accessibleToValue, canAccess, isRowScoped, type ReaderScope } from "../src/utils/access.ts";
import {
  computeFilePath,
  copyDifferences,
  customerMayReadFile,
  FILE_RETENTION,
  fileCopySharedFields,
  fileCustomerScope,
  fileParent,
  filePermissions,
  fileRoot,
  fileScopeSource,
  fileShareContext,
  fileStatus,
  isPublicFile,
  rootAcceptsFile,
} from "../src/utils/files.ts";
import { mergeSharedFields } from "../src/utils/shared-fields.ts";
import {
  ACTOR,
  cropOf,
  crmsQuote,
  cutoutOf,
  numbered,
  numberedRecipe,
  outputImage,
  packingList,
  photo,
  productPhoto,
  SESSION,
  sha,
  stored,
  upload,
  uploadedPhoto,
} from "./helpers/file.ts";
import { fid, legUid } from "./helpers/ids.ts";
import { mockTimestamp, tsAt } from "./helpers/timestamp.ts";

const ORDER: FileRootNode = { collection: "orders", uid: fid("order") };
const FULFILLMENT: FileRootNode = { collection: "fulfillments", uid: fid("fulfil") };
const RECORD: FileRootNode = { collection: "out-of-service", uid: fid("oos") };

/** The paths a file is refused at, sorted; `[]` when it is legal. */
function refusedAt(file: unknown): string[] {
  const result = FileSchema.safeParse(file);
  return result.success ? [] : [...new Set(result.error.issues.map((i) => i.path.join(".")))].sort();
}
const refused = (file: unknown, path: string, why: string) => assertEquals(refusedAt(file), [path], why);
/** Why a file is refused, for rules that share a path with another. */
const reasons = (file: unknown) => FileSchema.safeParse(file).error?.issues.map((i) => i.message).sort() ?? [];
const legal = (file: unknown, why = "legal") => assertEquals(refusedAt(file), [], why);

// ── Every kind has a legal form ─────────────────────────────────────

Deno.test("FileSchema: one legal file of every kind, and fileKindOf names each", () => {
  const evidence = uploadedPhoto(RECORD);
  const cutout = cutoutOf(evidence);
  const files: [FileDoc, string][] = [
    [upload(RECORD), "upload"],
    [evidence, "upload"],
    [productPhoto(), "image_original"],
    [cutout, "remove_background"],
    [cropOf(evidence, cutout), "crop"],
    [cropOf(evidence, null), "crop"],
    [numbered("quote"), "quote"],
    [numbered("invoice"), "invoice"],
    [numbered("statement"), "statement"],
    [packingList(), "packing_list"],
    [crmsQuote(), "crms_quote"],
  ];
  for (const [file, kind] of files) {
    legal(file, kind);
    assertEquals(fileKindOf(file), kind);
  }
  assertEquals(new Set(files.map(([, kind]) => kind)), new Set(Object.keys(FILE_RETENTION)), "every kind is covered");
});

Deno.test("fileKindOf: a quote's key is a saved quote only with a recipe, and a record of no kind throws", () => {
  const { file } = crmsQuote();
  assertEquals(fileKindOf({ recipe: null, file }), "crms_quote");
  assertEquals(fileKindOf({ recipe: numberedRecipe.quote(1), file }), "quote");
  assertThrows(() => fileKindOf({ recipe: null, file: null }), Error, "no file");
  assertThrows(() => fileKindOf({ recipe: null, file: numbered("statement").file }), Error, "statements/");
  // The schema refuses the same record, so nothing stored reaches that throw.
  refused(numbered("invoice", 3, { recipe: null }), "recipe", "an invoice PDF without its recipe");
});

// ── The tree ────────────────────────────────────────────────────────

Deno.test("computeFilePath: the parent as stored, then the file, mirrored with its collection", () => {
  const original = computeFilePath({ uid: fid("f1") }, RECORD);
  assertEquals(original, {
    path: [RECORD, { collection: "files", uid: fid("f1") }],
    query_by_path: [`out-of-service:${fid("oos")}`, `files:${fid("f1")}`],
    root_collection: "out-of-service",
  });
  const output = computeFilePath({ uid: fid("f2") }, original);
  assertEquals(output.query_by_path, [...original.query_by_path, `files:${fid("f2")}`]);
  assertEquals(output.root_collection, "out-of-service", "an output takes its root, not its parent");
  assertThrows(() => computeFilePath({ uid: fid("f3") }, output), Error, "cannot hang from an output");
  assertThrows(() => computeFilePath({ uid: fid("f1") }, original), Error, "twice in its own path");
  assertThrows(() => computeFilePath({ uid: fid("f1") }, { path: [] }), Error, "no path");
});

Deno.test("fileRoot and fileParent read the chain", () => {
  const evidence = uploadedPhoto(RECORD);
  const cutout = cutoutOf(evidence);
  assertEquals(fileRoot(cutout), RECORD);
  assertEquals(fileParent(cutout), { collection: "files", uid: evidence.uid });
  assertEquals(fileParent(evidence), RECORD);
});

Deno.test("FileSchema: the path invariants, each planted alone", () => {
  const file = upload(RECORD);
  const self = file.path[1];
  const with_ = (path: unknown[], keys: string[]) => ({ ...file, path, query_by_path: keys });
  const oos = `out-of-service:${RECORD.uid}`;
  const me = `files:${file.uid}`;

  refused({ ...file, query_by_path: [me] }, "query_by_path", "a mirror missing the root");
  refused({ ...file, query_by_path: [me, oos] }, "query_by_path", "a mirror out of order");
  refused({ ...file, query_by_path: [RECORD.uid, file.uid] }, "query_by_path", "bare uids, the organization form");
  refused({ ...file, root_collection: "purchases" }, "root_collection", "another root's collection");
  refused({ ...file, root_collection: "files" }, "root_collection", "no root");
  const { root_collection: _gone, ...unmirrored } = file;
  refused(unmirrored, "root_collection", "no mirror");
  refused({ ...cutoutOf(uploadedPhoto(RECORD)), root_collection: "orders" }, "root_collection", "an output's mirror");
  refused({ ...file, uid: fid("other") }, "path", "a last node that is another file");
  const fileFirst = { collection: "files", uid: fid("first") };
  refused(with_([fileFirst, self], [`files:${fileFirst.uid}`, me]), "path.0", "a chain that starts at a file");
  const midRecord = { collection: "orders", uid: fid("order") };
  assertEquals(
    refusedAt({ ...cutoutOf(uploadedPhoto(RECORD)), path: [RECORD, midRecord, self], query_by_path: [oos, `orders:${midRecord.uid}`, me], uid: file.uid }),
    ["path.1"],
    "a record in the middle",
  );
});

Deno.test("FileSchema: a chain is a record, an original and at most one output", () => {
  const evidence = uploadedPhoto(RECORD);
  const cutout = cutoutOf(evidence);
  const node = { collection: "files", uid: fid("deep") };
  const path = [...cutout.path, node];
  refused(
    { ...cutout, uid: fid("deep"), path, query_by_path: [...cutout.query_by_path, `files:${fid("deep")}`] },
    "path",
    "an output of an output",
  );
  const own = { collection: "files", uid: cutout.uid };
  const twice = { ...cutout, path: [RECORD, own, own], query_by_path: [`out-of-service:${RECORD.uid}`, `files:${own.uid}`, `files:${own.uid}`] };
  assertEquals(reasons(twice), ["a file cannot be its own ancestor"]);
  // An upload under another file, and an output straight under a record.
  const nested = computeFilePath({ uid: fid("upload") }, evidence);
  refused({ ...upload(RECORD), ...nested }, "path", "an upload under a file");
  refused({ ...cutout, ...computeFilePath({ uid: cutout.uid }, RECORD) }, "path", "an output with no original");
});

Deno.test("FileSchema: each path node takes its own collection's id", () => {
  const loss = `${SESSION}|mark_damaged|${fid("order")}:${fid("product")}:${legUid("leg")}`;
  legal(upload({ collection: "out-of-service", uid: loss }), "a loss record's movement id");
  legal(upload({ collection: "cards", uid: `${fid("order")}:${legUid("leg")}:start` }), "an event card's id");

  const pressed = upload(FULFILLMENT);
  assert(refusedAt({ ...pressed, path: [{ collection: "movement-sessions", uid: SESSION }, pressed.path[1]] }).includes("path.0.collection"), "a press is no record");
  refused(upload({ collection: "purchases", uid: SESSION }), "path.0.uid", "a uuid purchase");
  refused(upload({ collection: "purchases", uid: loss }), "path.0.uid", "a movement id on a purchase");
});

// ── Numbered uids ───────────────────────────────────────────────────

Deno.test("numbered file uid: the builder and the parser are inverses, and refuse the rest", () => {
  for (const kind of NUMBERED_FILE_KINDS) {
    const parts = { kind, uid_root: fid("root"), sequence: 12 };
    assertEquals(numberedFileUid(parts), `${kind}-${fid("root")}-v12`);
    assertEquals(parseNumberedFileUid(numberedFileUid(parts)), parts);
  }
  for (const uid of [fid("auto"), `quote-${fid("r")}-v0`, `quote-${fid("r")}-v01`, `quote-${fid("r")}-3`, `crop-${fid("r")}-v1`, `quote-${fid("r")}-v1-x`, `quote-${fid("r")}-v99999999999999999999`]) {
    assertEquals(parseNumberedFileUid(uid), null, uid);
  }
  for (const sequence of [0, -1, 1.5, NaN]) assertThrows(() => numberedFileUid({ kind: "quote", uid_root: fid("r"), sequence }));
  assertThrows(() => numberedFileUid({ kind: "quote", uid_root: "short", sequence: 1 }));
});

Deno.test("FileSchema: a numbered uid agrees with its recipe's kind, its root and its sequence", () => {
  const at = (file: FileDoc, uid: string) => ({ ...file, uid, ...computeFilePath({ uid }, fileRoot(file)) });
  for (const kind of NUMBERED_FILE_KINDS) {
    const file = numbered(kind, 3);
    const uid_root = fileRoot(file).uid;
    legal(at(file, numberedFileUid({ kind, uid_root, sequence: 3 })), kind);
    refused(at(file, numberedFileUid({ kind, uid_root, sequence: 4 })), "uid", `${kind}: another number`);
    refused(at(file, numberedFileUid({ kind, uid_root: fid("else"), sequence: 3 })), "uid", `${kind}: another root`);
    const other = kind === "quote" ? "invoice" : "quote";
    refused(at(file, numberedFileUid({ kind: other, uid_root, sequence: 3 })), "uid", `${kind}: another kind`);
    refused(at(file, fid("auto")), "uid", `${kind}: an auto-id reserves no number`);
  }
  // And a file with no number may not take the form.
  refused(at(packingList(), numberedFileUid({ kind: "quote", uid_root: fid("order"), sequence: 1 })), "uid", "a packing list");
  refused(at(crmsQuote(), numberedFileUid({ kind: "quote", uid_root: fid("order"), sequence: 1 })), "uid", "a CRMS quote");
});

// ── The stored object ───────────────────────────────────────────────

Deno.test("FileSchema: the object agrees with its key, and stays under its kind's limit", () => {
  const file = upload(RECORD);
  const object = stored(uploadFileKey(sha("a"), "pdf"));
  refused({ ...file, file: { ...object, content_type: "text/html" } }, "file.content_type", "another type");
  refused({ ...file, file: { ...object, sha256: sha("b") } }, "file.sha256", "another hash");
  refused({ ...file, file: { ...object, sha256: "nope" } }, "file.sha256", "no hash");
  legal({ ...file, file: { ...object, bytes: 20 * 1024 * 1024 } }, "exactly the limit");
  refused({ ...file, file: { ...object, bytes: 20 * 1024 * 1024 + 1 } }, "file.bytes", "one byte over");
  refused({ ...file, file: { ...object, bytes: 0 } }, "file.bytes", "empty");
  const quote = numbered("quote");
  refused({ ...quote, file: { ...quote.file, bytes: 5 * 1024 * 1024 + 1 } }, "file.bytes", "a rendered PDF's own limit");
  // A packing list's key hashes what it was rendered from, so its bytes hash differently.
  assert(packingList().file?.sha256 !== undefined);
  legal({ ...packingList(), file: { ...packingList().file, sha256: sha("9") } }, "a packing list's hash");
});

Deno.test("FileSchema: a file under another record's key is refused", () => {
  const foreign = stored(quoteFileKey(fid("another"), "11111111-2222-4333-8444-555555555555"));
  refused(numbered("quote", 3, { file: foreign }), "file.file_key", "another order's quote");
  refused(crmsQuote({ file: foreign }), "file.file_key", "another order's CRMS quote");
});

Deno.test("FileSchema: a recipe's file is stored under its own kind of key", () => {
  refused(numbered("quote", 3, { file: upload(ORDER).file }), "file.file_key", "a quote stored as an upload");
  const evidence = uploadedPhoto(RECORD);
  refused(cutoutOf(evidence, { file: cropOf(evidence, null).file }), "file.file_key", "a cutout stored as a master");
});

Deno.test("FileSchema: a root takes only the kinds its contract lists", () => {
  for (const collection of FILE_ROOT_COLLECTIONS) {
    const accepts = FILE_ROOTS[collection].kinds.includes("upload");
    assertEquals(refusedAt(upload({ collection, uid: fid("root") })), accepts ? [] : ["path.0"], collection);
    assertEquals(rootAcceptsFile(collection, "upload"), accepts, collection);
  }
  assertEquals(rootAcceptsFile("orders", "remove_background"), false, "an output hangs from a file");
  assertEquals(rootAcceptsFile("contacts", "upload"), false, "no root");
  assertEquals(rootAcceptsFile("toString", "upload"), false, "an inherited name is no root");
});

// ── Recipes ─────────────────────────────────────────────────────────

Deno.test("FileSchema: a rendered document records its params, and null is the only 'not recorded'", () => {
  for (const file of [numbered("quote"), numbered("invoice"), numbered("statement"), packingList()]) {
    const recipe = file.recipe;
    assert(recipe !== null);
    for (const key of ["params", "params_context", "template_version", "source_hash", "sequence"]) {
      const { [key]: _gone, ...rest } = Object.fromEntries(Object.entries(recipe));
      refused({ ...file, recipe: rest }, `recipe.${key}`, `${recipe.kind} without ${key}`);
    }
    refused({ ...file, recipe: { ...recipe, params: { hide: "true" } } }, "recipe.params.hide", "a param is a boolean");
    refused({ ...file, recipe: { ...recipe, render_params: {} } }, "recipe", "an undeclared key");
    refused({ ...file, recipe: { ...recipe, params_context: null } }, "recipe.template_version", "a version nothing recorded");
    legal({ ...file, recipe: { ...recipe, params_context: null, template_version: null } }, "not recorded");
    refused({ ...file, recipe: { ...recipe, template_version: fid("other") } }, "recipe.template_version", "two versions");
  }
});

Deno.test("FileSchema: a source hash is stated where a document can go stale, and only there", () => {
  for (const file of [numbered("quote"), numbered("invoice"), packingList()]) {
    refused({ ...file, recipe: { ...file.recipe, source_hash: null } }, "recipe.source_hash", "it has a source");
  }
  const statement = numbered("statement");
  refused({ ...statement, recipe: { ...statement.recipe, source_hash: "1:abc" } }, "recipe.source_hash", "a statement has none");
});

Deno.test("FileSchema: a statement keeps what it said to the customer", () => {
  const file = numbered("statement");
  for (const key of ["number", "request", "uid_organizations", "organization_path", "closing_balance_cents"]) {
    const { [key]: _gone, ...rest } = Object.fromEntries(Object.entries(file.recipe ?? {}));
    refused({ ...file, recipe: rest }, `recipe.${key}`, key);
  }
  refused({ ...file, recipe: { ...file.recipe, closing_balance_cents: 1.5 } }, "recipe.closing_balance_cents", "cents");
  const quote = numbered("quote");
  refused({ ...quote, recipe: { ...quote.recipe, number: 4 } }, "recipe", "a quote has no global number");
});

Deno.test("FileSchema: an image recipe names its pipeline, and a crop its cutout", () => {
  const evidence = uploadedPhoto(RECORD);
  const cutout = cutoutOf(evidence);
  const crop = cropOf(evidence, cutout);
  const with_ = (file: FileDoc, params: unknown) => ({ ...file, recipe: { ...file.recipe, params } });
  refused(with_(cutout, {}), "recipe.params.pipeline", "no pipeline");
  refused(with_(cutout, { pipeline: "p", uid_cutout: null }), "recipe.params", "a cutout names no cutout");
  refused(with_(crop, { pipeline: "p" }), "recipe.params.uid_cutout", "a crop must say what it was made from");
  refused(with_(crop, { pipeline: "p", uid_cutout: crop.uid }), "recipe.params.uid_cutout", "a crop of itself");
  refused(with_(cutout, { hide_zero_priced_components: true, pipeline: "p" }), "recipe.params", "a template's param");
  refused({ ...cutout, recipe: { ...cutout.recipe, sequence: 1 } }, "recipe.sequence", "an output has no number");
  refused({ ...cutout, recipe: { ...cutout.recipe, source_hash: "1:abc" } }, "recipe.source_hash", "a sha256");
});

Deno.test("FileSchema: only a failed output has no object, and only an output can fail", () => {
  const failure = { at: mockTimestamp, code: "undecodable" as const, error: "could not decode" };
  const evidence = uploadedPhoto(RECORD);
  legal(cutoutOf(evidence, { file: null, image: null, failure }), "a failed cutout");
  legal(cutoutOf(evidence, { failure }), "a failed re-run keeps the old object");
  const { code: _code, ...uncoded } = failure;
  refused({ ...cutoutOf(evidence), failure: uncoded }, "failure.code", "why it failed is stated");
  refused({ ...cutoutOf(evidence), failure: { ...failure, code: "unknown" } }, "failure.code", "a code nobody knows");
  refused(cutoutOf(evidence, { file: null, image: null }), "file", "no object and no failure");
  refused(upload(RECORD, { failure }), "failure", "an upload is not made");
  refused(numbered("quote", 3, { file: null, failure }), "failure", "a quote that failed was never saved");
});

// ── The image part ──────────────────────────────────────────────────

Deno.test("FileSchema: an image file has an image part, and nothing else does", () => {
  refused(uploadedPhoto(RECORD, { image: null }), "image", "a photo without one");
  refused(upload(RECORD, { image: photo() }), "image", "a PDF with one");
  legal(uploadedPhoto(RECORD, { image: photo({ alt: "", view: null, digital_source_type: null }) }), "private evidence");
});

Deno.test("FileSchema: a public image has alt text, a view and a source type", () => {
  assertEquals(isPublicFile(productPhoto()), true);
  assertEquals(isPublicFile(uploadedPhoto(RECORD)), false);
  refused(productPhoto({ image: photo({ alt: "" }) }), "image.alt", "no alt");
  refused(productPhoto({ image: photo({ alt: "   " }) }), "image.alt", "blank alt");
  refused(productPhoto({ image: photo({ view: null }) }), "image.view", "no view");
  refused(productPhoto({ image: photo({ digital_source_type: null }) }), "image.digital_source_type", "no source type");
});

Deno.test("FileSchema: credit is required on an image CFS did not make", () => {
  refused(productPhoto({ image: photo({ source: "manufacturer" }) }), "image.credit", "uncredited");
  legal(productPhoto({ image: photo({ source: "manufacturer", credit: "Motorola" }) }), "credited");
});

Deno.test("FileSchema: an original states how it is shown, an output describes nothing", () => {
  const evidence = uploadedPhoto(RECORD);
  for (const key of ["source", "display_source", "requested"] as const) {
    refused(uploadedPhoto(RECORD, { image: photo({ [key]: null }) }), `image.${key}`, `original without ${key}`);
  }
  refused(cutoutOf(evidence, { image: outputImage({ alt: "A radio" }) }), "image.alt", "alt on an output");
  refused(cutoutOf(evidence, { image: outputImage({ source: "cfs" }) }), "image.source", "source on an output");
  refused(uploadedPhoto(RECORD, { image: photo({ focal_point: { x: 1.1, y: 0 } }) }), "image.focal_point.x", "a fraction");
});

Deno.test("FileSchema: only an original image is a linked copy, and never of itself", () => {
  legal(productPhoto({ uid_copied_from: fid("component") }));
  const own = productPhoto();
  refused({ ...own, uid_copied_from: own.uid }, "uid_copied_from", "itself");
  refused(upload(RECORD, { uid_copied_from: fid("component") }), "uid_copied_from", "a PDF");
  refused(uploadedPhoto(RECORD, { uid_copied_from: fid("component") }), "uid_copied_from", "an evidence photo");
  refused(cutoutOf(productPhoto(), { uid_copied_from: fid("component") }), "uid_copied_from", "an output");
});

/** A statement that counts these organizations. */
function statementOf(uid_organizations: string[], parts: Partial<FileDoc> = {}): FileDoc {
  return { ...numbered("statement"), recipe: { ...numberedRecipe.statement(3), uid_organizations }, ...parts };
}

// ── Sharing and customer access ─────────────────────────────────────

const NODE = fid("node");
const INITIATOR = fid("initiator");
const DELIVERY = fid("delivery");
const COLLECTION = fid("collect");

/** One stored record carrying every access fact, whatever kind it is read as. */
const record = (uid: string, over: Record<string, unknown> = {}) => ({
  uid,
  counterparty: { uid: NODE, path: [{ uid: fid("ancestor") }, { uid: NODE }] },
  initiated_by: { uid: INITIATOR, name: "A Person" },
  destinations: [
    { delivery: { uid: fid("d"), contact: { uid: DELIVERY } }, collection: { uid: fid("d"), contact: { uid: COLLECTION } } },
    { delivery: { uid: fid("d"), contact: { uid: DELIVERY } }, collection: null },
  ],
  ...over,
});

Deno.test("fileCustomerScope: each customer-readable root gives the scope search gives its record", () => {
  const read = (file: FileDoc) => fileCustomerScope(file, record(fileScopeSource(file)?.uid ?? ""));
  assertEquals(read(numbered("quote")), { permission: "orders.read", node: NODE, all_nodes: [], contacts: [INITIATOR] });
  assertEquals(read(packingList()), read(numbered("quote")), "a packing list follows its order too");
  assertEquals(read(crmsQuote()), read(numbered("quote")), "and so does a CRMS quote");
  assertEquals(read(numbered("invoice")), { permission: "invoices.read", node: NODE, all_nodes: [], contacts: [] });
  // The statement's node is its own organization, never the record's customer.
  assertEquals(read(statementOf([])), { permission: "invoices.read", node: fid("organization"), all_nodes: [], contacts: [] });

  const people = [INITIATOR, DELIVERY, COLLECTION].sort();
  const photoOf = { permission: "fulfillment.read" as const, node: NODE, all_nodes: [], contacts: people };
  assertEquals(read(uploadedPhoto(FULFILLMENT, { shared_with_customer: true })), photoOf);

  // Whoever may read the record may see its uploads, once shared and not before.
  for (const collection of FILE_ROOT_COLLECTIONS) {
    if (!FILE_ROOTS[collection].kinds.includes("upload")) continue;
    const root = { collection, uid: fid("root") };
    const readers: Partial<Record<typeof collection, FileDoc["customer_scope"]>> = {
      orders: { permission: "orders.read", node: NODE, all_nodes: [], contacts: [INITIATOR] },
      fulfillments: photoOf,
      invoices: { permission: "invoices.read", node: NODE, all_nodes: [], contacts: [] },
    };
    assertEquals(read(upload(root, { shared_with_customer: true })), readers[collection] ?? null, `${collection}, shared`);
    assertEquals(read(upload(root)), null, `${collection}, not shared`);
  }

  // The same answer the index stores, bar the staff's global value.
  for (const key of ["orders", "fulfillments", "invoices"] as const) {
    const { nodes, contacts } = accessibleToOf(key, record("x"));
    const file = { orders: numbered("quote"), invoices: numbered("invoice"), fulfillments: uploadedPhoto(FULFILLMENT, { shared_with_customer: true }) }[key];
    const scope = read(file);
    assert(scope !== null);
    assertEquals(nodes, { [scope.permission]: [scope.node] }, key);
    assertEquals([...contacts].sort(), scope.contacts, key);
  }
});

Deno.test("fileCustomerScope: what it returns is a scope the schema takes", () => {
  for (const file of [numbered("quote"), numbered("invoice"), statementOf([PROJECT_A, PROJECT_B]), uploadedPhoto(FULFILLMENT, { shared_with_customer: true })]) {
    const customer_scope = fileCustomerScope(file, record(fileScopeSource(file)?.uid ?? ""));
    assert(customer_scope !== null);
    legal({ ...file, customer_scope });
  }
});

const ROOT = fid("organization");
const [PROJECT_A, PROJECT_B] = [fid("aProject"), fid("bProject")];

Deno.test("a statement's scope is its own path and recipe, whatever organization document is read", () => {
  const over = statementOf([PROJECT_A, PROJECT_B]);
  assertEquals(fileScopeSource(over), null, "there is nothing to read");
  const scope = { permission: "invoices.read" as const, node: ROOT, all_nodes: [PROJECT_A, PROJECT_B], contacts: [] };
  // The organization may be deleted by a merge, or be read as another record.
  for (const source of [null, record(ROOT), record(fid("survivor"))]) assertEquals(fileCustomerScope(over, source), scope);
  assertEquals(fileCustomerScope({ ...over, deleted_at: mockTimestamp }, null), null, "deleted");
  // What it was asked for says nothing about what it counted.
  const { recipe } = over;
  assert(recipe?.kind === "statement");
  for (const subtree of [true, false]) {
    assertEquals(fileCustomerScope({ ...over, recipe: { ...recipe, request: { ...recipe.request, subtree } } }, null), scope);
  }
  // Holding them all then includes the root, which is enough by itself.
  assertEquals(fileCustomerScope(statementOf([PROJECT_A, ROOT].sort()), null)?.all_nodes, []);
  assertEquals(fileCustomerScope(statementOf([]), null)?.all_nodes, [], "none, or not known");
  assertEquals(fileCustomerScope(numbered("invoice"), record(fid("invoice")))?.all_nodes, [], "any other file");
});

Deno.test("FileSchema: a statement's scope names its root and exactly what its recipe counts", () => {
  const scope = { permission: "invoices.read" as const, node: ROOT, all_nodes: [PROJECT_A, PROJECT_B], contacts: [] };
  const over = (customer_scope: unknown) => ({ ...statementOf([PROJECT_A, PROJECT_B]), customer_scope });
  legal(over(scope));
  legal(over(null), "not worked out yet");
  refused(over({ ...scope, node: PROJECT_A }), "customer_scope.node", "another organization");
  refused(over({ ...scope, all_nodes: [PROJECT_A] }), "customer_scope.all_nodes", "one short, which opens it to more people");
  refused(over({ ...scope, all_nodes: [] }), "customer_scope.all_nodes", "none stated");
  const withRoot = [PROJECT_A, ROOT].sort();
  refused(statementOf(withRoot, { customer_scope: { ...scope, all_nodes: withRoot } }), "customer_scope.all_nodes", "its own root");
  legal(statementOf(withRoot, { customer_scope: { ...scope, all_nodes: [] } }));
  const { all_nodes: _gone, ...unstated } = scope;
  refused(over(unstated), "customer_scope.all_nodes", "missing");
  const quoteScope = { permission: "orders.read" as const, node: NODE, all_nodes: [PROJECT_A], contacts: [] };
  refused(numbered("quote", 3, { customer_scope: quoteScope }), "customer_scope.all_nodes", "only a statement has them");
});

Deno.test("FileSchema: a statement's organizations are sorted, each once, and always stated", () => {
  legal(statementOf([]), "none, or not known");
  legal(statementOf([PROJECT_A, PROJECT_B]));
  refused(statementOf([PROJECT_B, PROJECT_A]), "recipe.uid_organizations", "unsorted");
  refused(statementOf([PROJECT_A, PROJECT_A]), "recipe.uid_organizations", "twice");
  refused(statementOf(["not an id"]), "recipe.uid_organizations.0", "no id");
});

Deno.test("customerMayReadFile: a statement opens at its root, or to whoever holds everything it counts", () => {
  const scope = fileCustomerScope(statementOf([PROJECT_A, PROJECT_B]), null);
  const reader = (over: Partial<ReaderScope>): ReaderScope => ({ global: [], nodes: {}, contact: null, ...over });
  const at = (...nodes: string[]) => reader({ nodes: { "invoices.read": nodes } });

  assertEquals(customerMayReadFile(scope, at(ROOT)), true, "the root");
  // One role at A and another at B: `nodes` is what they hold altogether.
  assertEquals(customerMayReadFile(scope, at(PROJECT_B, fid("else"), PROJECT_A)), true, "all of them");
  assertEquals(customerMayReadFile(scope, at(PROJECT_A)), false, "all but one");
  assertEquals(customerMayReadFile(scope, at(fid("ancestor"))), false, "an ancestor of the root");
  assertEquals(customerMayReadFile(scope, at()), false, "nothing");
  assertEquals(
    customerMayReadFile(scope, reader({ nodes: { "invoices.read": [PROJECT_A], "orders.read": [PROJECT_B] } })),
    false,
    "another permission at the last one",
  );
  assertEquals(customerMayReadFile(scope, reader({ global: ["invoices.read"] })), false, "a global holder is staff's half");
  assertEquals(customerMayReadFile(null, at(ROOT)), false, "no scope");

  // 🔴 "Every one of none" is true: an empty list must open nothing.
  for (const counted of [[], [PROJECT_A, ROOT].sort()]) {
    const bare = fileCustomerScope(statementOf(counted), null);
    assertEquals(bare?.all_nodes, []);
    for (const who of [at(), at(PROJECT_A), at(fid("else"))]) assertEquals(customerMayReadFile(bare, who), false);
    assertEquals(customerMayReadFile(bare, at(ROOT)), true);
  }
});

Deno.test("customerMayReadFile: on any other file it answers as canAccess does", () => {
  const scope = fileCustomerScope(numbered("quote"), record(fid("order")));
  const { nodes, contacts } = accessibleToOf("orders", record(fid("order")));
  const readers: ReaderScope[] = [
    { global: [], nodes: { "orders.read": [NODE] }, contact: null },
    { global: [], nodes: { "orders.read": [fid("ancestor")] }, contact: null },
    { global: [], nodes: { "invoices.read": [NODE] }, contact: null },
    { global: [], nodes: {}, contact: INITIATOR },
    { global: [], nodes: {}, contact: DELIVERY },
  ];
  const answers = readers.map((reader) => customerMayReadFile(scope, reader));
  assertEquals(answers, [true, false, false, true, false]);
  assertEquals(answers, readers.map((reader) => canAccess({ global: [], nodes, contacts }, reader)));
});

Deno.test("fileCustomerScope: fails closed", () => {
  const quote = numbered("quote");
  const order = record(fid("order"));
  assertEquals(fileCustomerScope(quote, null), null, "a missing root");
  assertEquals(fileCustomerScope(quote, record(fid("another"))), null, "another document");
  assertEquals(fileCustomerScope(quote, record(fid("order"), { counterparty: null, initiated_by: null })), null, "nobody");
  assertEquals(
    fileCustomerScope(quote, record(fid("order"), { counterparty: { uid: null, path: [{ uid: fid("ancestor") }] } })),
    { permission: "orders.read", node: null, all_nodes: [], contacts: [INITIATOR] },
    "an unreadable node is left out, never replaced by an ancestor",
  );
  assertEquals(fileCustomerScope({ ...quote, deleted_at: mockTimestamp }, order), null, "a deleted file");
  assertEquals(fileCustomerScope(upload(ORDER), order), null, "an unshared upload");

  // An image made from an upload is no more public than the upload.
  const shot = uploadedPhoto(FULFILLMENT);
  const fulfillment = record(fid("fulfil"));
  assertEquals(fileCustomerScope(cutoutOf(shot), fulfillment), null, "an unshared photo's cutout");
  assert(fileCustomerScope(cutoutOf(shot, { shared_with_customer: true }), fulfillment) !== null, "a shared one's");
  const failure = { at: mockTimestamp, code: "no_subject" as const, error: "no" };
  assertEquals(fileCustomerScope(cutoutOf(shot, { shared_with_customer: true, failure }), fulfillment), null, "a failed one's");
});

Deno.test("fileCustomerScope: no customer reads a file under any other root, shared or not", () => {
  const customer = new Set(["orders", "fulfillments", "invoices", "organizations"]);
  for (const collection of FILE_ROOT_COLLECTIONS) {
    if (customer.has(collection)) continue;
    const file = upload({ collection, uid: fid("root") }, { shared_with_customer: true });
    assertEquals(fileScopeSource(file), null, collection);
    assertEquals(fileCustomerScope(file, record(fid("root"))), null, collection);
    assert(refusedAt(file).includes("shared_with_customer"), `${collection} refuses the share itself`);
  }
});

Deno.test("FileSchema: a scope is refused wherever the root, the share or the state forbids it", () => {
  const scope = { permission: "orders.read" as const, node: NODE, all_nodes: [], contacts: [] };
  legal(upload(ORDER, { shared_with_customer: true, customer_scope: scope }), "a shared upload");
  legal(upload(ORDER, { shared_with_customer: true }), "shared, but its root could not be read");
  refused(upload(ORDER, { customer_scope: scope }), "customer_scope", "unshared");
  assertEquals(reasons(upload(ORDER, { customer_scope: scope })), ["an unshared upload is staff-only"]);
  assertEquals(reasons(upload(RECORD, { customer_scope: scope })), [
    "an unshared upload is staff-only",
    "no customer reads a file under out-of-service",
  ]);
  refused(numbered("quote", 3, { shared_with_customer: true }), "shared_with_customer", "a document shared by hand");
  legal(numbered("quote", 3, { customer_scope: scope }), "a document needs no share");
  refused(numbered("quote", 3, { customer_scope: scope, deleted_at: mockTimestamp }), "customer_scope", "deleted");
  refused(
    numbered("quote", 3, { customer_scope: { ...scope, permission: "invoices.read" } }),
    "customer_scope.permission",
    "another root's permission",
  );
  refused(
    numbered("invoice", 3, { customer_scope: { permission: "invoices.read", node: NODE, all_nodes: [], contacts: [INITIATOR] } }),
    "customer_scope.contacts",
    "Own reads no invoice",
  );
  refused(numbered("quote", 3, { customer_scope: { ...scope, node: null } }), "customer_scope.node", "a scope for nobody");
  const failure = { at: mockTimestamp, code: "no_subject" as const, error: "no" };
  const shot = uploadedPhoto(FULFILLMENT);
  const seen = { permission: "fulfillment.read" as const, node: NODE, all_nodes: [], contacts: [] };
  refused(cutoutOf(shot, { shared_with_customer: true, customer_scope: seen, failure }), "customer_scope", "failed");
});

Deno.test("accessibleToOf: a statement is read at its own organization, and is not an index", () => {
  assertEquals(accessibleToOf("statements", { uid_organization: NODE, counterparty: { uid: fid("else") } }), {
    global: ["invoices.read"],
    nodes: { "invoices.read": [NODE] },
    contacts: [],
  });
  assertEquals(accessibleToOf("statements", {}).nodes, {});
  assertEquals(["orders", "invoices", "fulfillments", "statements", "purchases"].filter(isRowScoped), ["orders", "invoices", "fulfillments"]);
});

Deno.test("accessibleToValue: what search stores for each row-scoped index, spelled out", () => {
  assertEquals(accessibleToValue("orders", record("x")), [`contact@${INITIATOR}`, `orders.read@${NODE}`, "orders.read@*"].sort());
  assertEquals(accessibleToValue("invoices", record("x")), [`invoices.read@${NODE}`, "invoices.read@*"].sort());
  assertEquals(
    accessibleToValue("fulfillments", record("x")),
    [
      `contact@${INITIATOR}`,
      `contact@${DELIVERY}`,
      `contact@${COLLECTION}`,
      `fulfillment.read@${NODE}`,
      "fulfillment.read@*",
    ].sort(),
  );
});

Deno.test("accessibleToValue: a malformed document keeps only what can be read", () => {
  const global = ["fulfillment.read@*"];
  for (const destinations of [undefined, null, "x", [null], ["x"], [{ delivery: 4 }], [{ delivery: { contact: { uid: 7 } } }], [{ delivery: { contact: { uid: "" } } }]]) {
    assertEquals(accessibleToValue("fulfillments", { counterparty: "x", initiated_by: 3, destinations }), global, JSON.stringify(destinations));
  }
});

// ── Permissions, share defaults, retention ──────────────────────────

Deno.test("filePermissions: the root's", () => {
  assertEquals(filePermissions(fileRoot(upload(RECORD))), { read: "outOfService.read", attach: "outOfService.update" });
  // A saved statement shows a balance, so reading the organization is not enough.
  assertEquals(filePermissions({ collection: "organizations" }).read, "invoices.read");
});

Deno.test("the files permissions: the machine's push is not the collection's update", () => {
  const catalog: readonly string[] = PERMISSIONS;
  for (const p of ["files.read", "files.create", "files.update", "files.delete", "files.purge", "fileStorage.push"]) {
    assert(catalog.includes(p), p);
  }
});

Deno.test("fileShareContext: a default exists exactly where a customer can be shown an upload", () => {
  for (const collection of FILE_ROOT_COLLECTIONS) {
    const { kinds, access } = FILE_ROOTS[collection];
    const shareable = kinds.includes("upload") && access.customer !== null;
    assertEquals(fileShareContext({ collection }) !== null, shareable, collection);
  }
});

Deno.test("settings/files: closed keys, and nothing starts out shared", () => {
  const settings = {
    uid: "files",
    share_with_customer_by_default: { ...INITIAL_FILE_SHARE_DEFAULTS },
    version: 0,
    created_by: ACTOR,
    updated_by: ACTOR,
    created_at: mockTimestamp,
    updated_at: mockTimestamp,
  };
  const accepts = (over: Record<string, unknown>) => FileSettingsSchema.safeParse({ ...settings, ...over }).success;
  assertEquals(accepts({}), true);
  const { orders: _gone, ...missing } = INITIAL_FILE_SHARE_DEFAULTS;
  assertEquals(accepts({ share_with_customer_by_default: missing }), false, "a missing context");
  assertEquals(accepts({ share_with_customer_by_default: { ...INITIAL_FILE_SHARE_DEFAULTS, cards: true } }), false, "an extra one");
  assertEquals(accepts({ uid: "billing" }), false);
  assertEquals(Object.entries(INITIAL_FILE_SHARE_DEFAULTS).filter(([, on]) => on).map(([k]) => k), []);
  assertEquals(accepts({ share_with_customer_by_default: { ...INITIAL_FILE_SHARE_DEFAULTS, fulfillment_sessions: true } }), false, "a press is no place to share from");
  const { version: _version, ...unversioned } = settings;
  assertEquals(UpdateFileSettingsInputSchema.safeParse(unversioned).success, false, "an edit states its version");
});

Deno.test("FILE_RETENTION: a numbered file is never purged, so its uid is never free again", () => {
  for (const kind of NUMBERED_FILE_KINDS) assertEquals(FILE_RETENTION[kind].after_delete, "keep", kind);
  assertEquals(FILE_RETENTION.upload, { after_delete: "purge", days: 30 });
});

Deno.test("FileSchema: deleted_by names who only when there was a delete", () => {
  refused(upload(RECORD, { deleted_by: ACTOR }), "deleted_by", "nobody deleted it");
  const deleted = { deleted_at: mockTimestamp, purge_at: mockTimestamp };
  legal(upload(RECORD, { ...deleted, deleted_by: ACTOR }));
  legal(upload(RECORD, deleted), "deleted, and nobody recorded who");
});

Deno.test("FileSchema: purge_at is on a deleted file that is purged, and on no other", () => {
  const deleted_at = mockTimestamp;
  const purge_at = tsAt({ seconds: 1_800_000_000 });
  const evidence = uploadedPhoto(RECORD);
  // Written out by hand: a kind added to FILE_RETENTION must be decided here too.
  const purged = [upload(RECORD), evidence, productPhoto()];
  const never = [
    numbered("quote"),
    numbered("statement"),
    numbered("invoice"),
    crmsQuote(),
    packingList(),
    // An output goes with its original, whose date is the one to read.
    cutoutOf(evidence),
    cropOf(evidence, null),
  ];
  assertEquals(new Set([...purged, ...never].map(fileKindOf)), new Set(Object.keys(FILE_RETENTION)), "every kind is covered");
  for (const file of purged) {
    const kind = fileKindOf(file);
    legal({ ...file, deleted_at, purge_at }, kind);
    refused({ ...file, deleted_at }, "purge_at", `a deleted ${kind} that nothing would ever remove`);
    refused({ ...file, purge_at }, "purge_at", `a ${kind} nobody deleted`);
  }
  for (const file of never) {
    const kind = fileKindOf(file);
    legal({ ...file, deleted_at }, kind);
    refused({ ...file, deleted_at, purge_at }, "purge_at", `a ${kind} is never purged by itself`);
  }
  const { purge_at: _gone, ...unstated } = upload(RECORD);
  refused(unstated, "purge_at", "missing");
});

// ── Status ──────────────────────────────────────────────────────────

Deno.test("fileStatus: processing until every requested output exists, then ready", () => {
  const asked = productPhoto({ image: photo({ requested: { remove_background: true, trim: true } }) });
  const cutout = cutoutOf(asked);
  const crop = cropOf(asked, cutout);
  assertEquals(fileStatus(asked, { outputs: [] }), "processing");
  assertEquals(fileStatus(asked, { outputs: [cutout] }), "processing", "the crop is still missing");
  assertEquals(fileStatus(asked, { outputs: [cutout, crop] }), "ready");
  assertEquals(fileStatus(asked, { outputs: [cutout, { ...crop, deleted_at: mockTimestamp }] }), "processing", "a deleted output");
  assertEquals(fileStatus(productPhoto(), { outputs: [] }), "ready", "nothing was asked for");
});

Deno.test("fileStatus: a failure outranks what is still missing", () => {
  const asked = productPhoto({ image: photo({ requested: { remove_background: true, trim: true } }) });
  const failed = cutoutOf(asked, { file: null, image: null, failure: { at: mockTimestamp, code: "no_subject", error: "no" } });
  assertEquals(fileStatus(asked, { outputs: [failed] }), "failed");
  assertEquals(fileStatus(failed, { outputs: [] }), "failed", "and the output says so itself");
});

Deno.test("fileStatus: an output made from something since replaced is stale", () => {
  const asked = productPhoto({ image: photo({ requested: { remove_background: true, trim: true } }) });
  const cutout = cutoutOf(asked);
  const crop = cropOf(asked, cutout);
  const again = { ...cutout, file: { ...stored(uploadFileKey(sha("e"), "webp")) } };
  assertEquals(fileStatus(asked, { outputs: [again, crop] }), "stale", "the cutout's bytes changed under the crop");
  const replaced = { ...cutout, uid: fid("newer") };
  assertEquals(fileStatus(asked, { outputs: [replaced, crop] }), "stale", "the crop names the old cutout");
});

Deno.test("fileStatus: a rendered document is stale when its record's hash moved, and a statement never", () => {
  assertEquals(fileStatus(numbered("quote"), { outputs: [], live_source_hash: "1:abc" }), "ready");
  assertEquals(fileStatus(numbered("quote"), { outputs: [], live_source_hash: "1:xyz" }), "stale");
  assertEquals(fileStatus(numbered("quote"), { outputs: [] }), "ready", "unknown is not stale");
  assertEquals(fileStatus(numbered("statement"), { outputs: [], live_source_hash: "1:xyz" }), "ready");
});

// ── A kit's linked copy ─────────────────────────────────────────────

Deno.test("fileCopySharedFields: exactly the fields a kit's copy follows", () => {
  const follows = fileCopySharedFields().filter((f) => f.kind !== "homonym").map((f) => f.path).sort();
  assertEquals(follows, [
    "file",
    "image.alt",
    "image.credit",
    "image.digital_source_type",
    "image.display_source",
    "image.focal_point",
    "image.height",
    "image.requested",
    "image.source",
    "image.thumbhash",
    "image.view",
    "image.width",
  ]);
  const own = fileCopySharedFields().filter((f) => f.kind === "homonym").map((f) => f.path);
  assertEquals(new Set([...own, ...follows.map((p) => p.split(".")[0])]), new Set(Object.keys(productPhoto())), "every field is decided");
});

Deno.test("a linked copy: an untouched field follows, an edited one stays, and the shot moves as one", () => {
  const before = productPhoto();
  const copy: FileDoc = { ...productPhoto({ uid_copied_from: before.uid }), uid: fid("copy") };
  const edited: FileDoc = { ...copy, image: photo({ alt: "The kit's own words" }) };
  const after = productPhoto({
    file: stored(productPhoto().file!.file_key.replaceAll("a".repeat(64), sha("e"))),
    image: photo({ alt: "New words", width: 1200, height: 900, view: "detail" }),
  });
  const { merged, overridden } = mergeSharedFields(fileCopySharedFields(), before, after, edited);
  assertEquals(overridden, ["image.alt"]);
  assertEquals(merged.image, { ...after.image, alt: "The kit's own words" });
  assertEquals(merged.file, after.file);
  assertEquals([merged.uid, merged.uid_copied_from, merged.path], [copy.uid, before.uid, copy.path], "never its own identity");

  // A copy whose dimensions were changed keeps the whole shot, bytes included.
  const resized: FileDoc = { ...copy, image: photo({ width: 10 }) };
  assertEquals(mergeSharedFields(fileCopySharedFields(), before, after, resized).merged.file, before.file);
});

Deno.test("copyDifferences: what the kit's photo says differently from its component's", () => {
  const source = productPhoto();
  const copy: FileDoc = { ...productPhoto({ uid_copied_from: source.uid, version: 7 }), uid: fid("copy") };
  assertEquals(copyDifferences(copy, source), [], "its own identity is no difference");
  const edited: FileDoc = { ...copy, image: photo({ alt: "The kit's own words", view: "detail" }) };
  assertEquals(copyDifferences(edited, source), ["image.alt", "image.view"]);
});
