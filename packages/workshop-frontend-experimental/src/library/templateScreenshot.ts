import type { BlueprintScreenshotUpload } from '@gadgets/workshop-shared/api'

/** A template's picture, in pixels: 16 by 9, as the old app made it. */
export const SCREENSHOT_SIZE = { width: 1280, height: 720 }

// The server takes one under 1 MB. Kept well under, as the old app kept it.
const MAX_BYTES = 700 * 1024

/**
 * The part of an image `width` by `height` that a template's picture is made of: as much of its
 * middle as has the picture's shape, so that nothing is stretched. The sides of a wider image are
 * left out, and the top and bottom of a taller one.
 */
export const screenshotCrop = (width: number, height: number) => {
  if (width <= 0 || height <= 0) throw new Error('That image has no size.')
  const shape = SCREENSHOT_SIZE.width / SCREENSHOT_SIZE.height
  if (width / height > shape) {
    const kept = height * shape
    return { x: (width - kept) / 2, y: 0, width: kept, height }
  }
  const kept = width / shape
  return { x: 0, y: (height - kept) / 2, width, height: kept }
}

const encode = (canvas: HTMLCanvasElement, quality: number) =>
  new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('The image could not be encoded.'))), 'image/jpeg', quality)
  })

/**
 * An image file as a template's picture: its middle (`screenshotCrop`), scaled to the picture's
 * size, as a JPEG compressed until it is small enough to keep. Rejects, with why, for a file that
 * is not an image or that the browser cannot read as one. Ported from `workshop-frontend`'s
 * `compressBlueprintScreenshot`.
 */
export const templateScreenshot = async (file: File): Promise<Blob> => {
  if (file.type !== '' && !file.type.startsWith('image/')) throw new Error('Choose an image file.')
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    throw new Error('That file can’t be read as an image.')
  }
  try {
    const canvas = document.createElement('canvas')
    canvas.width = SCREENSHOT_SIZE.width
    canvas.height = SCREENSHOT_SIZE.height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('The image could not be drawn.')
    const { x, y, width, height } = screenshotCrop(bitmap.width, bitmap.height)
    context.drawImage(bitmap, x, y, width, height, 0, 0, SCREENSHOT_SIZE.width, SCREENSHOT_SIZE.height)
    for (let quality = 0.86; quality >= 0.5; quality -= 0.12) {
      const blob = await encode(canvas, quality)
      if (blob.size <= MAX_BYTES) return blob
    }
    // As small as it gets, whatever it comes to: the server refuses one that is still too large.
    return await encode(canvas, 0.42)
  } finally {
    bitmap.close()
  }
}

/** A picture made by `templateScreenshot`, as `createBlueprint()` and `updateBlueprint()` take one. */
export const screenshotUpload = async (picture: Blob): Promise<BlueprintScreenshotUpload> =>
  ({ mimeType: 'image/jpeg', content: new Uint8Array(await picture.arrayBuffer()) })
