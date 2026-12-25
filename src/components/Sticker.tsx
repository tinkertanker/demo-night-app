import { cn } from "~/lib/utils";

import stickers from "./stickers.json";

const { widths, versions } = stickers as {
  widths: number[];
  versions: Record<string, string>;
};

/**
 * URL of a sticker image at least `pixels` wide. Serves the pre-resized WebP
 * from `scripts/generate-stickers.mjs` (Cloudflare doesn't resize images for
 * us), or the original PNG for a sticker that hasn't been generated yet.
 */
export function stickerSrc(name: string, pixels: number) {
  const version = versions[name];
  if (!version) return `/images/stickers/${name}.png`;
  const width = widths.find((w) => w >= pixels) ?? widths[widths.length - 1];
  return `/images/stickers/sized/${name}-${width}.${version}.webp`;
}

/**
 * A Krobot sticker from tinkertanker/tkrobot-stickers. The `logo` class
 * makes LogoConfetti pick the sticker up as a floating confetti shape.
 */
export default function Sticker({
  name,
  size = 160,
  className,
  priority = true,
}: {
  name: string;
  size?: number;
  className?: string;
  priority?: boolean;
}) {
  const srcSet = [1, 2, 3]
    .map((density) => ({ density, src: stickerSrc(name, size * density) }))
    .filter(({ src }, i, all) => all.findIndex((c) => c.src === src) === i)
    .map(({ density, src }) => `${src} ${density}x`)
    .join(", ");

  return (
    // next/image can't resize on Cloudflare, so serve the sized files directly
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={stickerSrc(name, size)}
      srcSet={srcSet}
      alt={name}
      width={size}
      height={size}
      decoding="async"
      loading={priority ? "eager" : "lazy"}
      className={cn("logo select-none", className)}
    />
  );
}
