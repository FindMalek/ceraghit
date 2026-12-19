import { fitWithin, MEDIA_MAX_SIDE, MEDIA_MIN_SIDE } from "@workspace/sdk"
import { encodeWebp, UNSUPPORTED_FORMAT } from "@/lib/compress-image"

export interface CropShape {
  /** Width / height, `null` keeps the photo's own shape. */
  ratio: number | null
  label: string
}

/** Shapes offered when nothing imposes one (library, plain upload). */
export const CROP_PRESETS: { id: string; shape: CropShape }[] = [
  { id: "original", shape: { ratio: null, label: "Original" } },
  { id: "1:1", shape: { ratio: 1, label: "Carré" } },
  { id: "4:5", shape: { ratio: 4 / 5, label: "4:5" } },
  { id: "3:4", shape: { ratio: 3 / 4, label: "3:4" } },
  { id: "4:3", shape: { ratio: 4 / 3, label: "4:3" } },
  { id: "3:2", shape: { ratio: 3 / 2, label: "3:2" } },
  { id: "16:9", shape: { ratio: 16 / 9, label: "16:9" } },
]

/** `"4/5"`, `"1200/630"` or `"1"` (css `aspect-ratio`) to a number, null when it is not one. */
export function parseAspect(aspect: string | null | undefined): number | null {
  if (!aspect) return null
  const [w, h = "1"] = aspect.split("/").map((s) => s.trim())
  const ratio = Number(w) / Number(h)
  return Number.isFinite(ratio) && ratio > 0 ? ratio : null
}

export interface Size {
  width: number
  height: number
}

export interface Rect extends Size {
  x: number
  y: number
}

/** Size of the photo once turned by `rotation` degrees (a multiple of 90). */
export function rotatedSize(size: Size, rotation: number): Size {
  return Math.abs(rotation / 90) % 2 === 1 ? { width: size.height, height: size.width } : size
}

/**
 * The cropper's area (percent of the turned photo) in pixels of the turned photo, inside it, and exactly at `ratio`
 * when one is locked (rounding would otherwise leave 1 px of the wrong shape).
 */
export function areaToRect(area: Rect, box: Size, ratio: number | null): Rect {
  let width = Math.max(1, Math.min(box.width, Math.round((area.width * box.width) / 100)))
  let height = Math.max(1, Math.min(box.height, Math.round((area.height * box.height) / 100)))
  if (ratio) {
    if (width / height > ratio) width = Math.max(1, Math.round(height * ratio))
    else height = Math.max(1, Math.round(width / ratio))
  }
  const x = Math.min(box.width - width, Math.max(0, Math.round((area.x * box.width) / 100)))
  const y = Math.min(box.height - height, Math.max(0, Math.round((area.y * box.height) / 100)))
  return { x, y, width, height }
}

/** What the library will store: never past `MEDIA_MAX_SIDE` on the long side. */
export function croppedSize(rect: Size): Size {
  return fitWithin(rect.width, rect.height, MEDIA_MAX_SIDE)
}

/** The library refuses a photo under `MEDIA_MIN_SIDE` on its short side, so the editor does too. */
export function cropTooSmall(rect: Size): boolean {
  const out = croppedSize(rect)
  return Math.min(out.width, out.height) < MEDIA_MIN_SIDE
}

/** Under this short side a photo looks soft once shown large (a product page is about 600 css px, twice on retina). */
const SOFT_SIDE = 600

export function cropIsSoft(rect: Size): boolean {
  const out = croppedSize(rect)
  return Math.min(out.width, out.height) < SOFT_SIDE
}

/** True when the result would be the same picture: no turn and the whole photo kept. */
export function isWholePhoto(rect: Rect, box: Size, rotation: number): boolean {
  const near = (a: number, b: number) => Math.abs(a - b) <= 1
  return (
    rotation % 360 === 0 &&
    near(rect.x, 0) &&
    near(rect.y, 0) &&
    near(rect.width, box.width) &&
    near(rect.height, box.height)
  )
}

/** iOS Safari refuses a canvas past about 16.7 million pixels; 48 MP phone photos are three times that. */
const MAX_SOURCE_PIXELS = 16_000_000
const MAX_SOURCE_SIDE = 8192

export function boundedSize(size: Size): Size {
  const scale = Math.min(
    1,
    MAX_SOURCE_SIDE / Math.max(size.width, size.height),
    Math.sqrt(MAX_SOURCE_PIXELS / (size.width * size.height)),
  )
  return scale === 1
    ? size
    : { width: Math.max(1, Math.floor(size.width * scale)), height: Math.max(1, Math.floor(size.height * scale)) }
}

/** Safari caps the memory of every canvas alive together: give it back as soon as the pixels are out. */
function release(canvas: HTMLCanvasElement): void {
  canvas.width = 0
  canvas.height = 0
}

function toBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality))
}

/** The photo upright and at most `size`, drawn on a canvas the caller must release. */
function drawScaled(bitmap: ImageBitmap, size: Size): HTMLCanvasElement {
  const canvas = document.createElement("canvas")
  canvas.width = size.width
  canvas.height = size.height
  const context = canvas.getContext("2d")
  if (!context) throw new Error(CROP_FAILED)
  context.imageSmoothingQuality = "high"
  context.drawImage(bitmap, 0, 0, size.width, size.height)
  return canvas
}

export interface DecodedPhoto {
  bitmap: ImageBitmap
  /** What the cropper shows: the file itself, or a smaller copy when the file is past what a phone can display. */
  url: string
}

/**
 * Decodes the photo upright (EXIF orientation applied, like `<img>` shows it) and small enough for every browser's
 * canvas. The cropper shows the same pixels, so its percentages map onto this bitmap exactly. The caller revokes `url`
 * and closes `bitmap`.
 */
export async function decodeForCrop(blob: Blob): Promise<DecodedPhoto> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" })
  } catch {
    throw new Error(UNSUPPORTED_FORMAT)
  }
  const size = boundedSize(bitmap)
  if (size.width === bitmap.width && size.height === bitmap.height) return { bitmap, url: URL.createObjectURL(blob) }
  const canvas = drawScaled(bitmap, size)
  bitmap.close()
  try {
    const shown = await toBlob(canvas, "image/jpeg", 0.92)
    if (!shown) throw new Error(CROP_FAILED)
    return { bitmap: await createImageBitmap(canvas), url: URL.createObjectURL(shown) }
  } finally {
    release(canvas)
  }
}

const THUMB_SIDE = 480

/** A small preview of a picked photo, so a dozen 12 MP photos never sit decoded in the page. Null when unreadable. */
export async function makeThumbnail(file: Blob): Promise<string | null> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" })
  } catch {
    return null
  }
  const canvas = drawScaled(bitmap, fitWithin(bitmap.width, bitmap.height, THUMB_SIDE))
  bitmap.close()
  try {
    const blob = await toBlob(canvas, "image/jpeg", 0.85)
    return blob ? URL.createObjectURL(blob) : null
  } finally {
    release(canvas)
  }
}

export const CROP_FAILED = "Le recadrage a échoué. Réessayez, ou essayez avec une autre photo."

/** `vase-bleu.jpg` -> `vase-bleu-recadree.webp`, without stacking the suffix on a crop of a crop. */
export function croppedName(name: string): string {
  const base = name.replace(/\.[^.]+$/, "").replace(/-recadree$/, "") || "photo"
  return `${base}-recadree.webp`
}

/**
 * Draws the chosen area of the turned photo straight into the output canvas (no full size intermediate, which a phone
 * could not hold) and encodes it as WebP.
 */
export async function cropToFile(bitmap: ImageBitmap, rotation: number, rect: Rect, name: string): Promise<File> {
  const out = croppedSize(rect)
  const canvas = document.createElement("canvas")
  canvas.width = out.width
  canvas.height = out.height
  const context = canvas.getContext("2d")
  if (!context) throw new Error(CROP_FAILED)
  const box = rotatedSize(bitmap, rotation)
  context.imageSmoothingQuality = "high"
  context.scale(out.width / rect.width, out.height / rect.height)
  context.translate(-rect.x + box.width / 2, -rect.y + box.height / 2)
  context.rotate((rotation * Math.PI) / 180)
  context.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2)
  try {
    const blob = await encodeWebp(canvas, context)
    if (blob?.type !== "image/webp") throw new Error(CROP_FAILED)
    return new File([blob], croppedName(name), { type: "image/webp" })
  } finally {
    release(canvas)
  }
}
