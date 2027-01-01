/**
 * Which stored image stands for a photo, what the webshop is given, and the sizes a
 * public photo is served at.
 */
import { assertEquals } from "@std/assert";
import { type FileDoc, WebshopProductSchema } from "../src/schemas/mod.ts";
import { IMAGE_SIZES, IMAGE_WIDTHS, imageNeedsReview, imageUrl, shownMaster, webshopImages } from "../src/utils/images.ts";
import { computeFilePath } from "../src/utils/files.ts";
import { cropOf, cutoutOf, outputImage, photo, productPhoto, sha } from "./helpers/file.ts";
import { fid } from "./helpers/ids.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const cutoutPhoto = (parts: Partial<FileDoc> = {}): FileDoc =>
  productPhoto({ image: photo({ display_source: "cutout", requested: { remove_background: true, trim: true } }), ...parts });

/** The same photo and outputs under another uid. */
function renamed(name: string, original: FileDoc, ...outputs: FileDoc[]): FileDoc[] {
  const uid = fid(name);
  const moved = { ...original, uid, ...computeFilePath({ uid }, { collection: "products", uid: fid("product") }) };
  return [
    moved,
    ...outputs.map((output, i) => ({ ...output, uid: fid(`${name}o${i}`), ...computeFilePath({ uid: fid(`${name}o${i}`) }, moved) })),
  ];
}

Deno.test("IMAGE_SIZES: the ladder at its own widths, with zoom and feed", () => {
  const { zoom, feed, ...ladder } = IMAGE_SIZES;
  assertEquals(Object.entries(ladder).map(([name, width]) => [name, width]), IMAGE_WIDTHS.map((width) => [String(width), width]));
  assertEquals([zoom, feed], [2400, 2048]);
  assertEquals(imageUrl("https://media.example.com", sha("a"), "640"), `https://media.example.com/p/${sha("a")}/640`);
});

Deno.test("shownMaster: the crop made from what the photo is shown as", () => {
  const original = cutoutPhoto();
  const cutout = cutoutOf(original);
  const fromCutout = cropOf(original, cutout);
  const fromOriginal = { ...cropOf(original, null), uid: fid("plain") };
  const both = [cutout, fromOriginal, fromCutout];
  assertEquals(shownMaster(original, both), fromCutout);
  assertEquals(shownMaster(productPhoto(), both), fromOriginal);
  assertEquals(shownMaster(original, [cutout, fromOriginal]), null, "never the other one instead");
  assertEquals(shownMaster(original, []), null);
  assertEquals(shownMaster(cutout, both), null, "an output is not a photo");
});

Deno.test("shownMaster: a deleted or empty master never, a failed re-run's old object still, and the first of two", () => {
  const original = cutoutPhoto();
  const crop = cropOf(original, cutoutOf(original));
  const failure = { at: mockTimestamp, code: "no_subject" as const, error: "no" };
  assertEquals(shownMaster(original, [{ ...crop, deleted_at: mockTimestamp }]), null);
  assertEquals(shownMaster(original, [{ ...crop, file: null, image: null, failure }]), null);
  const kept = { ...crop, failure };
  assertEquals(shownMaster(original, [kept]), kept);
  const newer = { ...crop, uid: fid("newer") };
  assertEquals(shownMaster(original, [newer, crop]), newer);
});

Deno.test("imageNeedsReview: the long edge, whichever it is", () => {
  const crop = cropOf(productPhoto(), null);
  const sized = (width: number, height: number) => imageNeedsReview({ ...crop, image: outputImage({ width, height }) });
  assertEquals([sized(1499, 1499), sized(1500, 200), sized(200, 1500)], [true, false, false]);
  assertEquals(imageNeedsReview({ image: null }), false);
});

Deno.test("webshopImages: the product's order, each photo as its shown master", () => {
  const original = cutoutPhoto();
  const cutout = cutoutOf(original);
  const master = cropOf(original, cutout, { image: outputImage({ width: 2400, height: 1600, thumbhash: "abc" }) });
  const plain = productPhoto({ image: photo({ alt: "The back", view: "detail" }) });
  const files = [
    ...renamed("one", original, cutout, master),
    ...renamed("two", plain, cropOf(plain, null)),
    ...renamed("gone", { ...plain, deleted_at: mockTimestamp }, cropOf(plain, null)),
    ...renamed("new", plain),
  ];
  const images = webshopImages(["two", "gone", "new", "missing", "one"].map(fid), files);
  assertEquals(images, [
    { uid: fid("two"), sha256: sha("c"), width: 700, height: 500, thumbhash: null, alt: "The back", view: "detail", display_source: "original" },
    {
      uid: fid("one"),
      sha256: sha("c"),
      width: 2400,
      height: 1600,
      thumbhash: "abc",
      alt: "A radio in its charger",
      view: "main",
      display_source: "cutout",
    },
  ]);
  const refused = WebshopProductSchema.safeParse({ images }).error?.issues.filter((i) => i.path[0] === "images");
  assertEquals(refused, [], "what it makes, the schema takes");
  assertEquals(webshopImages(undefined, files), []);
});

Deno.test("webshopImages: only a photo can be listed, never an image made from one", () => {
  const original = productPhoto();
  const crop = cropOf(original, null);
  assertEquals(webshopImages([crop.uid], [original, crop]), []);
});
