/** Screenshots wider than this are scaled down before upload. */
export const SCREENSHOT_MAX_WIDTH = 2000;
/** Smaller images are uploaded as they are. */
const KEEP_BELOW_BYTES = 1024 * 1024;

function stamp(date: Date) {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/**
 * A unique, readable name. Reports with the same name become versions of
 * one another, and pasted images are all called "image.png".
 */
export function screenshotName(extension: string, now = new Date()) {
  const suffix = crypto.randomUUID().slice(0, 4);
  return `截图-${stamp(now)}-${suffix}.${extension}`;
}

function extensionOf(type: string) {
  return type === 'image/jpeg' ? 'jpg' : (type.split('/')[1] ?? 'png');
}

/**
 * Returns the image to upload: renamed, and scaled to at most 2000 px wide
 * (WebP, or JPEG where the browser cannot encode WebP) when it is large.
 * GIFs keep their animation. Non-images are rejected with null.
 */
export async function prepareScreenshot(file: File): Promise<File | null> {
  if (!file.type.startsWith('image/')) return null;
  const keep = () =>
    new File([file], screenshotName(extensionOf(file.type)), {
      type: file.type,
    });
  if (file.type === 'image/gif' || typeof createImageBitmap !== 'function')
    return keep();
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return keep();
  }
  try {
    if (bitmap.width <= SCREENSHOT_MAX_WIDTH && file.size < KEEP_BELOW_BYTES)
      return keep();
    const scale = Math.min(1, SCREENSHOT_MAX_WIDTH / bitmap.width);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const context = canvas.getContext('2d');
    if (!context) return keep();
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    for (const type of ['image/webp', 'image/jpeg']) {
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, type, 0.85),
      );
      // toBlob falls back to PNG for an unsupported type.
      if (blob && blob.type === type && blob.size < file.size)
        return new File([blob], screenshotName(extensionOf(type)), { type });
    }
    return keep();
  } finally {
    bitmap.close();
  }
}

/** Images from a paste or drop, in order. */
export function imageFiles(list: FileList | null | undefined): File[] {
  return [...(list ?? [])].filter((file) => file.type.startsWith('image/'));
}
