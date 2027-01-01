/**
 * Photos ready to show: the sizes a public photo is served at, its URL, and which
 * stored image stands for it. The records are `schemas/file.ts`; where one hangs
 * and what state it is in is `utils/files.ts`.
 *
 * @module
 */
import {
  type FileDoc,
  fileKindOf,
  type FileRecipe,
  type WebshopProductImage,
} from "../schemas/mod.ts";
import { fileParent } from "./files.ts";

// ── Sizes and URLs ──────────────────────────────────────────────────

/**
 * The widths a page may ask for, smallest first: the `srcset` ladder. 1600 is always
 * WebP; the rest are AVIF where the browser reads it.
 *
 * ⚠️ The `media.` Worker holds its own copy (`WIDTHS` and `LARGE`, api-cloudrun's
 * `infra/cloudflare-files/media-worker.js`) and answers 404 to any other size, which
 * is what bounds the bill. An API test compares the two; the Worker deploys first.
 */
export const IMAGE_WIDTHS: readonly [160, 320, 480, 640, 960, 1200, 1600] = [160, 320, 480, 640, 960, 1200, 1600];
/** One of {@link IMAGE_WIDTHS}. */
export type ImageWidth = typeof IMAGE_WIDTHS[number];

/**
 * A size a URL can name: a width, `zoom` for full screen, or `feed` for a shopping
 * feed (a square JPEG, padded onto white).
 */
export type ImageSize = `${ImageWidth}` | "zoom" | "feed";

/** Every size, with its width in pixels. An image is never enlarged past its master, except to pad `feed`. */
export const IMAGE_SIZES: Readonly<Record<ImageSize, number>> = {
  "160": 160,
  "320": 320,
  "480": 480,
  "640": 640,
  "960": 960,
  "1200": 1200,
  "1600": 1600,
  zoom: 2400,
  feed: 2048,
};

/**
 * The URL of a public photo at one size. It names its bytes, so it never goes stale:
 * a changed photo has a new URL.
 *
 * @param origin The `media.` host with its scheme and no trailing slash. The caller's: core does not know which environment it runs in.
 * @param sha256 The master's, as `WebshopProductImage.sha256` carries it.
 */
export function imageUrl(origin: string, sha256: string, size: ImageSize): string {
  return `${origin}/p/${sha256}/${size}`;
}

// ── Which image is shown ────────────────────────────────────────────

/** What {@link shownMaster} reads off a file made from the photo. */
export interface ImageOutput {
  recipe: FileRecipe | null;
  file: FileDoc["file"];
  deleted_at: FileDoc["deleted_at"];
}

/**
 * The normalised image that stands for a photo: the live `crop` made from its cutout
 * when `display_source` is `cutout`, and from the original otherwise. `null` until
 * there is one.
 *
 * - It keeps answering a master whose photo is being processed again, or whose last
 *   try failed and kept the old object, so nothing disappears from a page.
 * - Two can match. The first wins, so pass the newest first, as for `fileStatus`.
 */
export function shownMaster<T extends ImageOutput>(original: Pick<FileDoc, "image">, outputs: readonly T[]): T | null {
  const wanted = original.image?.display_source ?? null;
  if (wanted === null) return null;
  return outputs.find(({ recipe, file, deleted_at }) =>
    recipe?.kind === "crop" && file !== null && deleted_at === null &&
    (recipe.params.uid_cutout !== null) === (wanted === "cutout")
  ) ?? null;
}

/** Under this on its long edge, a master is too small for a sharp product page or a shopping feed. */
const MIN_LONG_EDGE = 1500;

/** Should somebody look at this photo again, because its master is small? */
export function imageNeedsReview(master: Pick<FileDoc, "image">): boolean {
  return master.image !== null && Math.max(master.image.width, master.image.height) < MIN_LONG_EDGE;
}

/**
 * **The one author of `webshop-products.images`**: the product's photos in order,
 * each as its shown master. Rebuilt whole, never patched.
 *
 * A photo that is deleted, is missing from `files`, or has no master yet is left out.
 *
 * @param uid_images The product's own list, which is the order.
 * @param files The photos and everything made from them, in any order but newest first among one photo's outputs.
 */
export function webshopImages(uid_images: readonly string[] | undefined, files: readonly FileDoc[]): WebshopProductImage[] {
  const rows: WebshopProductImage[] = [];
  for (const uid of uid_images ?? []) {
    const original = files.find((file) => file.uid === uid);
    if (original === undefined || original.deleted_at !== null || original.image === null) continue;
    if (fileKindOf(original) !== "image_original") continue;
    const master = shownMaster(original, files.filter((file) => fileParent(file).uid === uid));
    const { alt, view, display_source } = original.image;
    if (master === null || master.file === null || master.image === null || view === null || display_source === null) continue;
    const { width, height, thumbhash } = master.image;
    rows.push({ uid, sha256: master.file.sha256, width, height, thumbhash, alt, view, display_source });
  }
  return rows;
}
