// Generates the resized WebP copies of the Krobot stickers that the Sticker
// component serves. Production can't resize images on request (OpenNext on
// Cloudflare has no image optimizer without the Images binding), so the 1254px
// PNGs would otherwise be sent as-is.
//
// Run after adding or changing a PNG in public/images/stickers/:
//   node scripts/generate-stickers.mjs
//
// Writes public/images/stickers/sized/<name>-<width>.<hash>.webp and
// src/components/stickers.json. The hash changes whenever the source or the
// settings change, so the files can be cached as immutable (public/_headers).
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

// Device-pixel widths. Sticker picks the smallest one covering its CSS size at
// 1x, 2x and 3x (the largest sticker is 160px, so 480px at 3x).
const WIDTHS = [48, 64, 96, 128, 192, 256, 384, 512];
const WEBP = {
  quality: 82,
  alphaQuality: 100,
  effort: 6,
  smartSubsample: true,
};

const root = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "..",
);
const srcDir = path.join(root, "public/images/stickers");
const outDir = path.join(srcDir, "sized");
const manifestPath = path.join(root, "src/components/stickers.json");

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const versions = {};
let total = 0;
const names = (await readdir(srcDir))
  .filter((f) => f.endsWith(".png"))
  .map((f) => f.slice(0, -4))
  .sort();
for (const name of names) {
  const input = await readFile(path.join(srcDir, `${name}.png`));
  const hash = createHash("sha256")
    .update(input)
    .update(JSON.stringify({ WIDTHS, WEBP }))
    .digest("hex")
    .slice(0, 8);
  versions[name] = hash;
  for (const width of WIDTHS) {
    const out = await sharp(input)
      .resize(width, width, {
        fit: "contain",
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      })
      .webp(WEBP)
      .toBuffer();
    total += out.length;
    await writeFile(path.join(outDir, `${name}-${width}.${hash}.webp`), out);
  }
}

await writeFile(
  manifestPath,
  JSON.stringify({ widths: WIDTHS, versions }, null, 2) + "\n",
);
console.log(
  `${names.length} stickers x ${WIDTHS.length} widths, ${(total / 1024).toFixed(0)} KB`,
);
