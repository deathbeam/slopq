import type { ChatImage } from '@slopq/cli/transcript';

export interface ImageView {
  key: string;
  src: string;
  alt: string;
}

export function imageViews(
  images: readonly ChatImage[] | undefined,
  label: string,
  token: string,
): ImageView[] {
  const views: ImageView[] = [];
  let imageNumber = 0;
  for (const [index, image] of (images ?? []).entries()) {
    if (!image?.file) continue;
    imageNumber += 1;
    const src = `/api/images/${encodeURIComponent(image.file)}?token=${encodeURIComponent(token)}`;
    views.push({ key: `${image.file}:${index}`, src, alt: `${label} image ${imageNumber}` });
  }
  return views;
}
