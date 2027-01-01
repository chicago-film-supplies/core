/**
 * File propagation: what a stored file (`files/{uid}`) takes from the record it
 * hangs from, and what the files made from it take from it.
 *
 * ## One rule, many transactions
 *
 * A rule several transactions fire is declared ONCE, with no `transaction`,
 * and listed in the `steps` of every transaction that fires them: the
 * `STOCK_STEPS` model (`./stock.ts`), and the shape of `access:rows-to-users`
 * (`./access.ts`).
 *
 * `files:root-to-scope` is listed by the file transactions below and by every
 * transaction that can move a root's access facts:
 *
 * | transaction | what moves |
 * |---|---|
 * | `update-order` | the order's customer or initiator; the fulfillment's and the invoices' with it |
 * | `extend-rental`, `undo-extend-rental` | a leg, and so its contacts, on the order and its fulfillment |
 * | `update-fulfillment-destinations`, `create-fulfillment-exchange`, `reset-fulfillment` | the fulfillment's own contacts |
 * | `update-organization`, `reparent-organization` | a fulfillment brought back to its order's customer |
 * | `merge-organization` | the customer |
 * | `update-invoice` | the invoice's customer |
 * | `merge-contact` | a contact |
 *
 * ⚠️ **Conditional wherever it is listed**: it fires only when some file's scope
 * came out different. ⚠️ **It never runs inside the root's transaction**: the
 * files are found by query, outside; read by id and written after; and a
 * straggler is converged. The corpus check is api-cloudrun's
 * scripts/audit-file-scopes.ts (to be created).
 *
 * No supplier-side transaction lists it: no customer reads a file under a
 * purchase, a bill or a receipt.
 */
import type { CollectionRule, EnforcementRef, PropagationModule, TransactionDefinition } from "./types.ts";

const FILES_TEST = "core/tests/files.test.ts";

const SCOPE_FOLLOWS_ROOT: EnforcementRef = {
  kind: "test",
  ref: `${FILES_TEST}::fileCustomerScope: each customer-readable root gives the scope search gives its record`,
  clause:
    "the scope computed from a root is the node and contacts the search index stores for that record, and null for a missing, foreign or unreadable one. Does NOT cover that a writer recomputes it.",
  gates: true,
};

const SCOPE_REFUSED: EnforcementRef = {
  kind: "zod",
  ref: "core/src/schemas/file.ts::checkFileSharing",
  clause:
    "a scope is refused on a root no customer reads, under another root's permission, and on an unshared, deleted or failed file.",
  gates: true,
};

const OUTPUT_PATH: EnforcementRef = {
  kind: "construction",
  ref: "core/src/utils/files.ts::computeFilePath",
  clause: "an output's path is its stored original's with itself appended. Does NOT cover that a move rewrites it.",
  gates: true,
};

/** Lands on the API's branch before the pin bump that carries this rule. */
const FEED_ROWS_FOLLOW: EnforcementRef = {
  kind: "test",
  ref: "api-cloudrun/tests/integration/files/move.test.ts::the feed's rows about it move under the new record's permission",
  clause:
    "after a move, the rows about the file and its cutout carry the new record's permission, a row about something else does not, and a row written late for the old record is brought over.",
  gates: true,
};

const FEED_PERMISSION: EnforcementRef = {
  kind: "test",
  ref: "core/tests/activity.test.ts::a file's feed row is read under its root",
  clause: "the permission a row about a file is given. Does NOT cover that a stored row follows a move.",
  gates: true,
};

/** Lands on the API's branch before the pin bump that carries this rule. */
const DELETED_WITH_RECORD: EnforcementRef = {
  kind: "test",
  ref: "api-cloudrun/tests/integration/cards/cards.test.ts::Cards DELETE deletes the card's files, and queues their purge",
  clause:
    "deleting a card deletes its files and queues their purge. Covers a card's delete only, NOT a series' delete or a schedule change.",
  gates: true,
};

const WEBSHOP_IMAGES: EnforcementRef = {
  kind: "test",
  ref: "core/tests/images.test.ts::webshopImages: the product's order, each photo as its shown master",
  clause:
    "the list a product's photos give: its order, and nothing for a deleted photo or one with no master. Does NOT cover that a writer rebuilds it.",
  gates: true,
};

const COPY_FIELDS: EnforcementRef = {
  kind: "test",
  ref: "core/tests/files.test.ts::a linked copy: an untouched field follows, an edited one stays, and the shot moves as one",
  clause: "the merge a linked copy is brought up to date with. Does NOT cover that the API runs it.",
  gates: true,
};

const fileRules: CollectionRule[] = [
  {
    id: "files:root-to-scope",
    // One rule over four roots, and an endpoint names one collection. A
    // fulfillment is the root whose access reads every one of these fields; an
    // order reads the first two, an invoice the first. A statement reads none: its
    // node is the organization its own path names, and `all_nodes` its recipe's.
    source: "fulfillments",
    target: "files",
    mode: "fan-out",
    invariant:
      "A file's `customer_scope` is a function of the document it hangs from (the order, fulfillment or invoice), recomputed whole by `fileCustomerScope` and never patched. It is null where no customer reads the root, on an upload nobody shared, on a deleted or failed file, and when the root cannot be read. A statement's comes from its own path alone, never from the organization document, which a merge may delete: it is read at the organization it was sent to, for good. Its recipe also lists every organization it counts (`uid_organizations`, frozen when it was rendered), and whoever may read invoices at ALL of them reads it too, having seen every invoice on it; `all_nodes` is that list, or empty when it grants nothing more. An empty `all_nodes` opens nothing. A merge of two organizations recomputes each file and never repoints one by node.",
    enforced_by: [SCOPE_FOLLOWS_ROOT, SCOPE_REFUSED],
    fields: [
      { source: ["counterparty", "uid"], target: ["customer_scope", "node"], transform: "a statement's is its own `path[0].uid`" },
      { source: ["initiated_by", "uid"], target: ["customer_scope", "contacts"], transform: "orders and fulfillments only" },
      {
        source: ["destinations", "delivery", "contact", "uid"],
        target: ["customer_scope", "contacts"],
        transform: "fulfillments only",
      },
      {
        source: ["destinations", "collection", "contact", "uid"],
        target: ["customer_scope", "contacts"],
        transform: "fulfillments only",
      },
      { source: [], target: ["customer_scope", "all_nodes"], transform: "a statement's recipe, by statementScopeNodes; [] on any other file" },
      { source: [], target: ["customer_scope", "permission"], transform: "ROW_ACCESS, by the root's collection" },
    ],
  },
  {
    id: "files:original-to-outputs",
    source: "files",
    target: "files",
    mode: "fan-out",
    invariant:
      "A file made from another hangs from it, so whatever says where the original belongs and who sees it holds for its outputs too: its root, whether it is shared, its scope and whether it is deleted. `purge_at` does not follow: an output goes with its original, so the original's date is the only one. The outputs are found by one `array-contains` on `query_by_path`, outside the transaction.",
    enforced_by: [OUTPUT_PATH],
    fields: [
      { source: ["path"], target: ["path"], transform: "computeFilePath: the original's path, then the output" },
      { source: ["query_by_path"], target: ["query_by_path"], transform: "path, each node as collection:uid" },
      { source: ["root_collection"], target: ["root_collection"], transform: "`path[0].collection`" },
      { source: ["shared_with_customer"], target: ["shared_with_customer"] },
      { source: ["customer_scope"], target: ["customer_scope"] },
      { source: ["deleted_at"], target: ["deleted_at"] },
      { source: ["deleted_by"], target: ["deleted_by"] },
    ],
  },
  {
    id: "files:root-to-feed-permission",
    source: "files",
    target: "activities",
    mode: "fan-out",
    invariant:
      "A feed row about a file is read under the record the file hangs from NOW (`activityReadPermission`), so when a move changes that record every row about the file, and about each image made from it, takes the new record's permission. Otherwise the rows would stay readable to whoever may read the record it left. Only a move changes it, but the rows are settled again on every event of a file, because an event delivered late writes a row for the old record; each pass reads the file again after writing.",
    enforced_by: [FEED_ROWS_FOLLOW, FEED_PERMISSION],
    fields: [
      { source: ["root_collection"], target: ["read_permission"], transform: "activityReadPermission: FILE_ROOTS[root].access.read" },
    ],
  },
  {
    id: "files:deleted-with-record",
    // Fired by a card's delete and by a series', which deletes its cards and its
    // own files; an endpoint names one collection.
    source: "cards",
    target: "files",
    mode: "fan-out",
    invariant:
      "Deleting a card or a series deletes every live file under it, image outputs included, as deleting a file does: `deleted_at` and `deleted_by`, and `purge_at` at the end of its days to be restored, except on an image output, which goes with its original. A card made from an order or purchase holds no files of its own (`cardFilesRecord`), so its source record's files stay.",
    enforced_by: [DELETED_WITH_RECORD],
    fields: [
      { source: [], target: ["deleted_at"], transform: "the time of the delete" },
      { source: [], target: ["deleted_by"], transform: "ActorRef of whoever deleted the card or series" },
      { source: [], target: ["purge_at"], transform: "purgeAtFor; null on an image output" },
    ],
  },
  {
    id: "purge-file:delete-outputs",
    source: "files",
    target: "files",
    mode: "fan-out",
    invariant:
      "A purge removes the outputs before the record they were made from, so a purge that stops part-way is found and finished by its original. An object in storage goes first, and only when no other record names its key. A kit's linked copy names the same object, so when the photo it follows is purged the copy keeps its `uid_copied_from` and its bytes, and stands alone from then on.",
    transaction: "purge-file",
    fields: [{ source: ["uid"], target: ["uid"], transform: "deleted with the original" }],
  },
  {
    id: "files:image-to-product",
    source: "files",
    target: "products",
    mode: "co-write",
    invariant:
      "A product's `uid_images` holds the uid of every live original photo under it, once each, and nothing else. A new or restored photo goes to the end, a deleted one leaves, and the key goes with the last one. The array's order is the product's own, which only `reorder-images` changes. It is read and written whole in the transaction that adds, deletes or restores the photo, never with an array sentinel.",
    fields: [{ source: ["uid"], target: ["uid_images"], transform: "added at the end, or removed" }],
  },
  {
    id: "files:image-to-webshop",
    // The order and the membership are the PRODUCT's `uid_images`; an endpoint names
    // one collection, and every value shown is a file's.
    source: "files",
    target: "webshop-products",
    mode: "co-write",
    invariant:
      "A listed product's webshop document carries its photos as `webshopImages` gives them, rebuilt whole and never patched: the product's order, each photo described by its original and sized by its shown master. A photo being processed again keeps its old master until the new one is stored. Fires only where the product is listed (`webshop.available`).",
    enforced_by: [WEBSHOP_IMAGES],
    fields: [
      { source: ["uid"], target: ["images", "uid"], transform: "the original's, in the order of the product's `uid_images`" },
      { source: ["file", "sha256"], target: ["images", "sha256"], transform: "the shown master's" },
      { source: ["image", "width"], target: ["images", "width"], transform: "the shown master's" },
      { source: ["image", "height"], target: ["images", "height"], transform: "the shown master's" },
      { source: ["image", "thumbhash"], target: ["images", "thumbhash"], transform: "the shown master's" },
      { source: ["image", "alt"], target: ["images", "alt"] },
      { source: ["image", "view"], target: ["images", "view"] },
      { source: ["image", "display_source"], target: ["images", "display_source"] },
    ],
  },
  // The three below have a `trigger` and are steps of nothing, as
  // `update-product:price-to-components` is (`./products.ts`): they run after the
  // commit, from the database event, and as steps they would be expected on every
  // edit of every photo.
  {
    id: "files:source-to-copies",
    source: "files",
    target: "files",
    mode: "fan-out",
    invariant:
      "A kit's linked copy of a component's photo (`uid_copied_from`) takes each field its source changed, but only where the copy still holds the source's previous value. One an operator changed on the kit stays, and nothing marks it: `copyDifferences` works it out. The bytes, size and placeholder move together or not at all. ⚠️ It converges forward only: a copy that missed an edit reads as changed by hand from then on, until somebody takes the source's.",
    enforced_by: [COPY_FIELDS],
    trigger: "onUpdate:files — an original other files name in `uid_copied_from`, merged against the event's before-snapshot",
    fields: [
      { source: ["file"], target: ["file"], transform: "with the size and placeholder, as one" },
      { source: ["image", "width"], target: ["image", "width"] },
      { source: ["image", "height"], target: ["image", "height"] },
      { source: ["image", "thumbhash"], target: ["image", "thumbhash"] },
      { source: ["image", "alt"], target: ["image", "alt"] },
      { source: ["image", "credit"], target: ["image", "credit"] },
      { source: ["image", "source"], target: ["image", "source"] },
      { source: ["image", "view"], target: ["image", "view"] },
      { source: ["image", "focal_point"], target: ["image", "focal_point"] },
      { source: ["image", "digital_source_type"], target: ["image", "digital_source_type"] },
      { source: ["image", "display_source"], target: ["image", "display_source"] },
      { source: ["image", "requested"], target: ["image", "requested"] },
    ],
  },
  {
    id: "files:outputs-to-copies",
    source: "files",
    target: "files",
    mode: "fan-out",
    invariant:
      "A linked copy that still holds its source's bytes and asks for the same processing has the same images made from it: records of its own, hanging from the copy, naming the same stored objects. So nothing is processed twice. A copy that differs in either is left alone.",
    trigger: "onWrite:files — an image output whose original other files name in `uid_copied_from`",
    fields: [
      { source: ["file"], target: ["file"], transform: "the same object" },
      { source: ["recipe"], target: ["recipe"], transform: "a crop's `uid_cutout` is the COPY's cutout" },
      { source: ["image"], target: ["image"] },
      { source: ["failure"], target: ["failure"] },
    ],
  },
  {
    id: "files:copy-to-webshop",
    source: "files",
    target: "webshop-products",
    mode: "fan-out",
    invariant:
      "When a linked copy follows its source, the webshop document of the copy's OWN product is rebuilt as `files:image-to-webshop` rebuilds it. Declared separately because it is a second write to another document, after the commit.",
    enforced_by: [WEBSHOP_IMAGES],
    trigger: "after files:source-to-copies or files:outputs-to-copies changed a copy whose product is listed",
    fields: [{ source: ["uid"], target: ["images"], transform: "webshopImages, whole" }],
  },
];

const createFile: TransactionDefinition = {
  id: "create-file",
  description:
    "Records an original: an upload once its bytes are in place, or a document CFS has just rendered. An output, made from an original by image processing, is not written here but by the transaction that processes it. A numbered document (a saved quote, statement or invoice PDF) reserves its number by being created at the uid that contains it. An upload takes its `shared_with_customer` from `settings/files` here and never again. A product's photo joins its product, and reaches the webshop when `process-image` has made its master.",
  steps: ["files:root-to-scope", "files:image-to-product"],
};

const shareFile: TransactionDefinition = {
  id: "share-file",
  description: "Shows an upload, and the images made from it, to the customer who can see its record.",
  steps: ["files:root-to-scope", "files:original-to-outputs"],
};

const unshareFile: TransactionDefinition = {
  id: "unshare-file",
  description: "Makes an upload, and the images made from it, staff-only again.",
  steps: ["files:root-to-scope", "files:original-to-outputs"],
};

const moveFile: TransactionDefinition = {
  id: "move-file",
  description:
    "Hangs an upload from another record, with the images made from it. Needs the attach permission of both records. Moved to a record no customer reads, it loses `shared_with_customer`.",
  steps: ["files:root-to-scope", "files:original-to-outputs", "files:root-to-feed-permission"],
};

const deleteFile: TransactionDefinition = {
  id: "delete-file",
  description:
    "Soft-deletes a file and the images made from it, which clears who among customers may read them. What happens next is its kind's retention rule (`FILE_RETENTION`): a file that is purged takes its `purge_at` here, at the end of its days to be restored.",
  steps: [
    "files:root-to-scope",
    "files:original-to-outputs",
    "files:image-to-product",
    "files:image-to-webshop",
  ],
};

const restoreFile: TransactionDefinition = {
  id: "restore-file",
  description: "Undoes a soft delete and clears `purge_at`, working out who may read the file from its record as it is now.",
  steps: [
    "files:root-to-scope",
    "files:original-to-outputs",
    "files:image-to-product",
    "files:image-to-webshop",
  ],
};

const requestFilePurge: TransactionDefinition = {
  id: "request-file-purge",
  description:
    "Moves a deleted file's `purge_at` to now, so it can no longer be restored and `purge-file` removes it next instead of at the end of its days. Only the file itself is written: its outputs were deleted with it, and go when it does.",
  steps: [],
};

const purgeFile: TransactionDefinition = {
  id: "purge-file",
  description:
    "Removes an upload or an image original for good once its `purge_at` has passed: the objects no other record names, then its outputs, then the record. A kit's linked copy of it is left as it is.",
  steps: ["purge-file:delete-outputs"],
};

const updateImage: TransactionDefinition = {
  id: "update-image",
  description:
    "Changes what a photo says or how it is shown, asks for it to be processed again, or makes a linked copy take its source's fields and images again. Only that last one writes outputs.",
  steps: ["files:original-to-outputs", "files:image-to-webshop"],
};

const processImage: TransactionDefinition = {
  id: "process-image",
  description:
    "Records the images made from a photo, or why none could be. The image service runs before it, outside any transaction, and a photo changed since the task was queued is left to the newer task.",
  steps: ["files:original-to-outputs", "files:image-to-webshop"],
};

const reorderImages: TransactionDefinition = {
  id: "reorder-images",
  description: "Puts a product's photos in another order. The first is its primary image. It adds and removes none.",
  steps: ["files:image-to-webshop"],
};

const copyImage: TransactionDefinition = {
  id: "copy-image",
  description:
    "Gives a product a linked copy of another product's photo: a record of its own naming the same stored object, and one for each image made from the source, so it shows at once.",
  steps: ["files:original-to-outputs", "files:image-to-product", "files:image-to-webshop"],
};

/** Everything `propagation/files.ts` contributes to the catalog. */
export const files: PropagationModule = {
  rules: fileRules,
  transactions: [createFile, shareFile, unshareFile, moveFile, deleteFile, restoreFile, requestFilePurge, purgeFile, updateImage, processImage, reorderImages, copyImage],
};
