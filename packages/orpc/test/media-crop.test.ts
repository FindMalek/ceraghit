import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createRouterClient } from "@orpc/server"
import { categories, createDb, locations, media, productImages, products, siteImages, uploads } from "@workspace/db"
import { runMigrations } from "@workspace/db/migrate"
import { seed } from "@workspace/db/seed"
import { asc, eq, inArray, like } from "drizzle-orm"
import { type Context, createContext, type Services } from "../src/context"
import { AdminAuth } from "../src/lib/auth"
import { ConsoleMailer } from "../src/lib/mailer"
import { DemoProvider } from "../src/lib/payments"
import type { Storage } from "../src/lib/storage"
import { adminRouter } from "../src/routers/admin"

const url = process.env.DATABASE_URL
const makeOwner = (context: () => Context) => createRouterClient(adminRouter, { context })

describe.skipIf(!url)("media crop", () => {
  const db = createDb(url!)
  const run = crypto.randomUUID().slice(0, 8)
  const prefix = `pr-${run}/`
  const objects = new Map<string, Uint8Array>()
  const storage: Storage = {
    bucket: "b",
    prefix,
    presignPut: async (key) => `https://s3.test/${key}`,
    put: async () => {},
    signedGet: async (key) => key,
    head: async () => true,
    read: async (key) => objects.get(key) ?? null,
    readUrl: async (key) => key,
    publicUrl: () => null,
    remove: async () => {},
    list: async () => [],
  }
  const fetched: string[] = []
  const http = (async (input: URL | RequestInfo) => {
    fetched.push(String(input))
    return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/webp" } })
  }) as typeof fetch
  let owner: ReturnType<typeof makeOwner>
  const productIds: string[] = []
  const categoryIds: string[] = []
  const locationIds: string[] = []
  const siteIds: string[] = []
  const mediaIds: string[] = []

  async function addMedia(name: string, over: Partial<typeof media.$inferInsert> = {}) {
    const [row] = await db
      .insert(media)
      .values({
        key: `${prefix}media/${name}.webp`,
        filename: `${name}.webp`,
        bytes: 100,
        width: 800,
        height: 600,
        hash: crypto.randomUUID().replaceAll("-", "").padEnd(64, "0"),
        confirmedAt: new Date(),
        ...over,
      })
      .returning({ id: media.id })
    mediaIds.push(row!.id)
    return row!.id
  }
  async function addProduct(n: string, images: { mediaId: string; isMain?: boolean }[]) {
    const [category] = await db.select({ id: categories.id }).from(categories).limit(1)
    const [p] = await db
      .insert(products)
      .values({
        ref: `C${run}${n}`,
        slug: `c-${run}-${n}`,
        categoryId: category!.id,
        title: { fr: `Produit ${n}` },
        priceTnd: 1000,
        priceEur: 300,
      })
      .returning({ id: products.id })
    productIds.push(p!.id)
    await db.insert(productImages).values(
      images.map((img, position) => ({
        productId: p!.id,
        image: "s3:old",
        mediaId: img.mediaId,
        isMain: img.isMain ?? false,
        position,
      })),
    )
    return p!.id
  }
  const productRows = (productId: string) =>
    db
      .select({
        mediaId: productImages.mediaId,
        image: productImages.image,
        isMain: productImages.isMain,
        position: productImages.position,
      })
      .from(productImages)
      .where(eq(productImages.productId, productId))
      .orderBy(asc(productImages.position))

  beforeAll(async () => {
    await runMigrations(db)
    await seed(db, { catalog: true, admin: { email: "owner@test.local", password: "clay-test-pass" } })
    const services: Services = {
      db,
      payments: new DemoProvider("https://web.test"),
      mailer: new ConsoleMailer(),
      storage,
      auth: new AdminAuth(db),
      http,
      now: () => new Date(),
      config: {
        webUrl: "https://web.test",
        apiPublicUrl: "https://api.test",
        appEnv: "local",
        deployEnv: "test",
        secureCookies: false,
        onlinePayments: true,
      },
    }
    const session = await services.auth.login("127.0.0.1", "owner@test.local", "clay-test-pass")
    const headers = () =>
      new Headers({
        cookie: `ceraghit_admin=${session!.token}`,
        "x-csrf-token": "orpc",
        "x-forwarded-for": `crop-${run}`,
      })
    owner = makeOwner(() => createContext(services, headers()))
  })

  afterAll(async () => {
    if (siteIds.length) await db.delete(siteImages).where(inArray(siteImages.id, siteIds))
    if (productIds.length) {
      await db.delete(productImages).where(inArray(productImages.productId, productIds))
      await db.delete(products).where(inArray(products.id, productIds))
    }
    if (categoryIds.length) await db.delete(categories).where(inArray(categories.id, categoryIds))
    if (locationIds.length) await db.delete(locations).where(inArray(locations.id, locationIds))
    await db
      .update(media)
      .set({ croppedFromId: null })
      .where(like(media.key, `${prefix}%`))
    await db.delete(media).where(like(media.key, `${prefix}%`))
    // The bundled fixture's key does not carry the run prefix.
    if (mediaIds.length) await db.delete(media).where(inArray(media.id, mediaIds))
    await db.delete(uploads).where(like(uploads.key, `${prefix}%`))
    await db.close()
  })

  const signInput = (over = {}) => ({
    originalName: "vase-recadre.webp",
    contentType: "image/webp" as const,
    size: 1000,
    width: 400,
    height: 400,
    hash: crypto.randomUUID().replaceAll("-", "").padEnd(64, "1"),
    ...over,
  })

  test("a crop of a crop remembers the root original and takes its alt and tags", async () => {
    const root = await addMedia(`root-${run}`, { alt: { fr: "Vase bleu" }, tags: ["vase"] })
    const first = await addMedia(`first-${run}`, {
      croppedFromId: root,
      alt: { fr: "Vase bleu, détail" },
      tags: ["vase"],
    })
    const signed = await owner.media.sign(signInput({ croppedFromId: first, tags: ["atelier"] }))
    if (signed.status !== "upload") throw new Error("expected an upload")
    const [row] = await db.select().from(media).where(eq(media.id, signed.mediaId))
    expect(row).toMatchObject({ croppedFromId: root, alt: { fr: "Vase bleu, détail" }, tags: ["atelier", "vase"] })

    const detail = await owner.media.get({ id: first })
    expect(detail.croppedFromId).toBe(root)
    expect(detail.croppedFrom).toEqual({ id: root, src: `s3:${prefix}media/root-${run}.webp`, width: 800, height: 600 })
  })

  test("a crop keeps the original's tags first and stays within 12", async () => {
    const tags = Array.from({ length: 12 }, (_, i) => `t${String(i).padStart(2, "0")}`)
    const root = await addMedia(`full-${run}`, { tags })
    const signed = await owner.media.sign(signInput({ croppedFromId: root, tags: ["nouveau"] }))
    if (signed.status !== "upload") throw new Error("expected an upload")
    const [row] = await db.select().from(media).where(eq(media.id, signed.mediaId))
    expect(row?.tags).toEqual(tags)
  })

  test("an original whose crop is shown cannot be deleted and has no deletion date", async () => {
    const root = await addMedia(`kept-${run}`, { unusedSince: new Date(Date.now() - 40 * 86_400_000) })
    const crop = await addMedia(`kept-crop-${run}`, { croppedFromId: root })
    await addProduct("k", [{ mediaId: crop, isMain: true }])

    expect((await owner.media.get({ id: root })).deletesAt).toBeNull()
    await expect(owner.media.remove({ id: root })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "A crop of this image is in use. Delete or replace the crop first.",
    })
  })

  test("sign refuses an original that is not in the library", async () => {
    const pending = await addMedia(`pending-${run}`, { confirmedAt: null })
    for (const croppedFromId of [crypto.randomUUID(), pending])
      await expect(owner.media.sign(signInput({ croppedFromId }))).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  test("replace shows the new photo on every product, category, location and site slot", async () => {
    const old = await addMedia(`old-${run}`)
    const by = await addMedia(`by-${run}`, { unusedSince: new Date() })
    const other = await addMedia(`other-${run}`)
    const product = await addProduct("r", [{ mediaId: other, isMain: true }, { mediaId: old }])
    const [category] = await db
      .insert(categories)
      .values({ slug: `cat-${run}`, name: { fr: "C" }, image: "s3:old", imageMediaId: old })
      .returning({ id: categories.id })
    categoryIds.push(category!.id)
    const [location] = await db
      .insert(locations)
      .values({ name: `loc-${run}`, address: "a", city: "Tunis", image: "s3:old", imageMediaId: old })
      .returning({ id: locations.id })
    locationIds.push(location!.id)
    const [slide] = await db
      .insert(siteImages)
      .values({ slot: "hero", mediaId: old, position: 99 })
      .returning({ id: siteImages.id })
    siteIds.push(slide!.id)

    expect(await owner.media.replace({ id: old, by })).toEqual({ replaced: 4, byWasUsed: false })
    const src = `s3:${prefix}media/by-${run}.webp`
    expect(await productRows(product)).toEqual([
      { mediaId: other, image: "s3:old", isMain: true, position: 0 },
      { mediaId: by, image: src, isMain: false, position: 1 },
    ])
    expect((await db.select().from(categories).where(eq(categories.id, category!.id)))[0]).toMatchObject({
      imageMediaId: by,
      image: src,
    })
    expect((await db.select().from(locations).where(eq(locations.id, location!.id)))[0]).toMatchObject({
      imageMediaId: by,
      image: src,
    })
    expect((await db.select().from(siteImages).where(eq(siteImages.id, slide!.id)))[0]?.mediaId).toBe(by)
    expect((await owner.media.get({ id: old })).usageCount).toBe(0)
    expect((await owner.media.get({ id: by })).unusedSince).toBeNull()
  })

  test("replace merges into a product or slot that already shows the new photo, keeping the main one", async () => {
    const old = await addMedia(`dup-old-${run}`)
    const by = await addMedia(`dup-by-${run}`)
    const other = await addMedia(`dup-other-${run}`)
    const product = await addProduct("d", [{ mediaId: old, isMain: true }, { mediaId: other }, { mediaId: by }])
    const slides = await db
      .insert(siteImages)
      .values([
        { slot: "hero", mediaId: old, position: 97 },
        { slot: "hero", mediaId: by, position: 98, visible: false },
      ])
      .returning({ id: siteImages.id })
    siteIds.push(...slides.map((s) => s.id))

    expect(await owner.media.replace({ id: old, by })).toEqual({ replaced: 2, byWasUsed: true })
    expect(await productRows(product)).toEqual([
      { mediaId: other, image: "s3:old", isMain: false, position: 0 },
      { mediaId: by, image: "s3:old", isMain: true, position: 1 },
    ])
    const hero = await db.select().from(siteImages).where(inArray(siteImages.id, siteIds))
    expect(hero.filter((r) => r.mediaId === old)).toEqual([])
    expect(hero.find((r) => r.mediaId === by)?.visible).toBe(true)
  })

  test("replace refuses the same photo and one that is not confirmed", async () => {
    const id = await addMedia(`same-${run}`)
    const pending = await addMedia(`unconfirmed-${run}`, { confirmedAt: null })
    await expect(owner.media.replace({ id, by: id })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(owner.media.replace({ id, by: pending })).rejects.toMatchObject({ code: "NOT_FOUND" })
  })

  test("file returns the bucket bytes, and reads a bundled picture from the storefront", async () => {
    const id = await addMedia(`file-${run}`)
    objects.set(`${prefix}media/file-${run}.webp`, new Uint8Array([9, 8, 7]))
    const file = await owner.media.file({ id })
    expect(file.type).toBe("image/webp")
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([9, 8, 7])

    const bundled = await addMedia(`bundled-${run}`, { key: `/catalogue/${run}.webp`, source: "bundled" })
    const fromWeb = await owner.media.file({ id: bundled })
    expect(fetched).toEqual([`https://web.test/catalogue/${run}.webp`])
    expect([...new Uint8Array(await fromWeb.arrayBuffer())]).toEqual([1, 2, 3])
  })
})
