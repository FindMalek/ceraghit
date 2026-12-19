import { expect, test } from "bun:test"
import {
  areaToRect,
  boundedSize,
  croppedName,
  cropTooSmall,
  isWholePhoto,
  parseAspect,
  rotatedSize,
} from "../lib/crop-image"

test("the cropper's percent area becomes a pixel rectangle inside the photo, exactly at a locked shape", () => {
  const box = { width: 3000, height: 2000 }
  const rect = areaToRect({ x: 33.3337, y: 0.0004, width: 66.6667, height: 100.0001 }, box, 1)
  expect(rect).toEqual({ x: 1000, y: 0, width: 2000, height: 2000 })
  const tall = areaToRect({ x: 99.9, y: 10, width: 40.03, height: 75 }, box, 4 / 5)
  expect(tall.width / tall.height).toBeCloseTo(0.8, 2)
  expect(tall.x + tall.width).toBeLessThanOrEqual(box.width)
})

test("a quarter turn swaps width and height, a half turn does not", () => {
  expect(rotatedSize({ width: 4000, height: 3000 }, 90)).toEqual({ width: 3000, height: 4000 })
  expect(rotatedSize({ width: 4000, height: 3000 }, 270)).toEqual({ width: 3000, height: 4000 })
  expect(rotatedSize({ width: 4000, height: 3000 }, 180)).toEqual({ width: 4000, height: 3000 })
})

test("a crop is too small when what the library stores is under 200 px on the short side", () => {
  expect(cropTooSmall({ width: 300, height: 300 })).toBe(false)
  expect(cropTooSmall({ width: 300, height: 199 })).toBe(true)
  // 5000 x 260 is stored at 2400 x 125 once the long side is capped.
  expect(cropTooSmall({ width: 5000, height: 260 })).toBe(true)
})

test("keeping the whole photo unturned is not a crop", () => {
  const box = { width: 1200, height: 800 }
  expect(isWholePhoto({ x: 0, y: 1, width: 1200, height: 799 }, box, 0)).toBe(true)
  expect(isWholePhoto({ x: 0, y: 0, width: 800, height: 1200 }, { width: 800, height: 1200 }, 90)).toBe(false)
  expect(isWholePhoto({ x: 0, y: 0, width: 800, height: 800 }, box, 0)).toBe(false)
})

test("a 48 MP phone photo is decoded under the 16.7 MP canvas limit of iOS, same shape", () => {
  const size = boundedSize({ width: 8064, height: 6048 })
  expect(size.width * size.height).toBeLessThanOrEqual(16_000_000)
  expect(size.width / size.height).toBeCloseTo(8064 / 6048, 2)
  expect(boundedSize({ width: 4032, height: 3024 })).toEqual({ width: 4032, height: 3024 })
})

test("a crop of a crop keeps one suffix, and css ratios parse", () => {
  expect(croppedName("vase bleu.JPG")).toBe("vase bleu-recadree.webp")
  expect(croppedName("vase-recadree.webp")).toBe("vase-recadree.webp")
  expect(parseAspect("1200/630")).toBeCloseTo(1200 / 630)
  expect(parseAspect("1")).toBe(1)
  expect(parseAspect(null)).toBeNull()
  expect(parseAspect("auto")).toBeNull()
})
