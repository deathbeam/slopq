export function imageViews(images, label, token) {
  const views = [];
  let imageNumber = 0;
  for (const [index, image] of (images ?? []).entries()) {
    if (!image?.file) continue;
    imageNumber += 1;
    const src = `/api/images/${encodeURIComponent(image.file)}?token=${encodeURIComponent(token)}`;
    views.push({ key: `${image.file}:${index}`, src, alt: `${label} image ${imageNumber}` });
  }
  return views;
}
