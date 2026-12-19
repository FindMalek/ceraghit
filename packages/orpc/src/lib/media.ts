import { createHash } from "node:crypto"
import { ORPCError } from "@orpc/server"
import { categories, type Db, locations, media, productImages, products, siteImages, uploads } from "@workspace/db"
import {
  MEDIA_CONTENT_TYPE,
  MEDIA_MAX_BYTES,
  MEDIA_MAX_SIDE,
  MEDIA_MIN_SIDE,
  type Media,
  type mediaListQuerySchema,
  type mediaSignResultSchema,
  type mediaSignSchema,
  mediaSrc,
  type mediaUpdateSchema,
  type mediaUsageSchema,
  readWebpSize,
  SITE_SLOTS,
  slugify,
} from "@workspace/sdk"
import { type AnyColumn, and, asc, desc, eq, getTableColumns, inArray, type SQL, sql } from "drizzle-orm"
import type { PgTable } from "drizzle-orm/pg-core"
import type { z } from "zod"
import { type Storage, TOO_LARGE } from "./storage"
import { reserveUpload } from "./uploads"

type MediaSignInput = z.output<typeof mediaSignSchema>
type MediaSignResult = z.output<typeof mediaSignResultSchema>

export interface MediaReference {
  table: PgTable
  column: AnyColumn
  kind: "product" | "category" | "location" | "site"
}

/** Every foreign key to `media.id`. Usage counts, the delete guard and cleanup all read this list. */
export const MEDIA_REFERENCES: readonly MediaReference[] = [
  { table: productImages, column: productImages.mediaId, kind: "product" },
  { table: categories, column: categories.imageMediaId, kind: "category" },
  { table: locations, column: locations.imageMediaId, kind: "location" },
  { table: siteImages, column: siteImages.mediaId, kind: "site" },
]

/** `(select count(*) ...) + ...` of the pictures' references, for a query on `media`. */
export function usageCountSql() {
  const counts = MEDIA_REFERENCES.map((r) => sql`(select count(*) from ${r.table} where ${r.column} = ${media.id})`)
  return sql<number>`(${sql.join(counts, sql` + `)})::int`
}

/** True when a crop of the picture is shown somewhere, for a query on `media`: cleanup keeps such an original. */
export function cropInUseSql() {
  // The outer row is written out as "media"."id": in a one-table select drizzle prints ${media.id} as a bare "id",
  // which inside this subquery would name the crop itself. Callers query `media` without an alias.
  const uses = MEDIA_REFERENCES.map((r) => sql`exists (select 1 from ${r.table} where ${r.column} = crop.id)`)
  return sql<boolean>`exists (select 1 from "media" crop where crop.cropped_from_id = "media"."id" and (${sql.join(uses, sql` or `)}))`
}

const DAY = 86_400_000
const MAX_TAGS = 12
const UNUSED_GRACE_DAYS = 30

type MediaRow = typeof media.$inferSelect

/** `cropInUse`: a crop of this photo is shown somewhere, so cleanup keeps it and no deletion date applies. */
function toMedia(m: MediaRow, usageCount: number, cropInUse: boolean): Media {
  return {
    id: m.id,
    key: m.key,
    src: mediaSrc(m),
    filename: m.filename,
    originalName: m.originalName,
    mime: m.mime,
    bytes: m.bytes,
    width: m.width,
    height: m.height,
    alt: m.alt,
    tags: m.tags,
    source: m.source,
    keep: m.keep,
    usageCount,
    unusedSince: m.unusedSince?.toISOString() ?? null,
    deletesAt:
      m.unusedSince && !m.keep && !cropInUse
        ? new Date(m.unusedSince.getTime() + UNUSED_GRACE_DAYS * DAY).toISOString()
        : null,
    croppedFromId: m.croppedFromId,
    createdAt: m.createdAt.toISOString(),
  }
}

export async function getMedia(db: Db, id: string): Promise<Media | null> {
  const [row] = await db
    .select({ row: getTableColumns(media), usage: usageCountSql(), cropInUse: cropInUseSql() })
    .from(media)
    .where(eq(media.id, id))
  return row ? toMedia(row.row, row.usage, row.cropInUse) : null
}

type MediaListQuery = z.output<typeof mediaListQuerySchema>
type MediaUpdate = z.output<typeof mediaUpdateSchema>
type MediaUsage = z.output<typeof mediaUsageSchema>

const likeEscape = (s: string) => s.replace(/[\\%_]/g, "\\$&")

/** Confirmed media only, filtered, sorted and paged; `id` breaks ties so pages never overlap. */
export async function listMedia(db: Db, query: MediaListQuery) {
  const usage = usageCountSql()
  const conds: (SQL | undefined)[] = [sql`${media.confirmedAt} is not null`]
  const q = query.q?.trim()
  if (q) {
    const slug = slugify(q)
    const raw = `%${likeEscape(q)}%`
    const matches: SQL[] = [
      sql`${media.alt}->>'fr' ilike ${raw}`,
      sql`${media.alt}->>'en' ilike ${raw}`,
      sql`${media.alt}->>'ar' ilike ${raw}`,
      sql`${media.originalName} ilike ${raw}`,
      sql`exists (select 1 from unnest(${media.tags}) t where t ilike ${raw})`,
    ]
    // Slugifying drops other scripts (Arabic), which would leave a stray fragment matching unrelated names.
    if (slug && /^[\p{Script=Latin}\p{N}\s._-]+$/u.test(q)) matches.push(sql`${media.filename} ilike ${`%${slug}%`}`)
    conds.push(sql`(${sql.join(matches, sql` or `)})`)
  }
  if (query.unused) conds.push(sql`${usage} = 0`)
  if (query.tag) conds.push(sql`${media.tags} @> array[${query.tag.toLowerCase()}]::text[]`)
  const where = and(...conds)

  const order = {
    newest: [desc(media.createdAt)],
    oldest: [asc(media.createdAt)],
    name: [asc(media.filename)],
    size: [desc(media.bytes)],
    usage: [desc(usage), desc(media.createdAt)],
  }[query.sort]

  const [rows, [count]] = await Promise.all([
    db
      .select({ row: getTableColumns(media), usage, cropInUse: cropInUseSql() })
      .from(media)
      .where(where)
      .orderBy(...order, asc(media.id))
      .limit(query.limit)
      .offset(query.offset),
    db.select({ n: sql<number>`count(*)::int` }).from(media).where(where),
  ])
  const total = count?.n ?? 0
  const next = query.offset + rows.length
  return {
    items: rows.map((r) => toMedia(r.row, r.usage, r.cropInUse)),
    total,
    nextOffset: next < total ? next : null,
  }
}

/** Every place the picture is shown, one entry per owner. */
export async function mediaUsage(db: Db, id: string): Promise<MediaUsage[]> {
  const out: MediaUsage[] = []
  for (const ref of MEDIA_REFERENCES) {
    if (ref.kind === "product") {
      const rows = await db
        .selectDistinct({ id: products.id, ref: products.ref, title: products.title })
        .from(productImages)
        .innerJoin(products, eq(products.id, productImages.productId))
        .where(eq(productImages.mediaId, id))
      for (const r of rows)
        out.push({ kind: "product", id: r.id, label: `${r.title.fr} (${r.ref})`, href: `/products/${r.id}` })
    } else if (ref.kind === "category") {
      const rows = await db
        .select({ id: categories.id, name: categories.name })
        .from(categories)
        .where(eq(categories.imageMediaId, id))
      for (const r of rows) out.push({ kind: "category", id: r.id, label: r.name.fr, href: "/categories" })
    } else if (ref.kind === "site") {
      const rows = await db.selectDistinct({ slot: siteImages.slot }).from(siteImages).where(eq(siteImages.mediaId, id))
      for (const r of rows)
        out.push({ kind: "site", id: r.slot, label: SITE_SLOTS[r.slot].label, href: `/site-images#${r.slot}` })
    } else {
      const rows = await db
        .select({ id: locations.id, name: locations.name })
        .from(locations)
        .where(eq(locations.imageMediaId, id))
      for (const r of rows) out.push({ kind: "location", id: r.id, label: r.name, href: "/locations" })
    }
  }
  return out
}

async function getMediaOrThrow(db: Db, id: string): Promise<Media> {
  const found = await getMedia(db, id)
  if (!found) throw new ORPCError("NOT_FOUND", { message: "Media not found." })
  return found
}

export async function getMediaDetail(db: Db, id: string) {
  const found = await getMedia(db, id)
  if (!found) throw new ORPCError("NOT_FOUND", { message: "Media not found." })
  const [original] = found.croppedFromId
    ? await db
        .select({ id: media.id, key: media.key, source: media.source, width: media.width, height: media.height })
        .from(media)
        .where(and(eq(media.id, found.croppedFromId), sql`${media.confirmedAt} is not null`))
    : []
  return {
    ...found,
    usage: await mediaUsage(db, id),
    croppedFrom: original
      ? { id: original.id, src: mediaSrc(original), width: original.width, height: original.height }
      : null,
  }
}

/** A rename only changes the display and download name: the bucket key stays, so every URL keeps working. */
export async function updateMedia(db: Db, input: MediaUpdate): Promise<Media> {
  const set: Partial<typeof media.$inferInsert> = {}
  if (input.filename !== undefined) {
    const base = slugify(input.filename.replace(/\.webp$/i, ""))
    if (!base) throw new ORPCError("BAD_REQUEST", { message: "Invalid file name." })
    set.filename = `${base}.webp`
  }
  if (input.alt !== undefined) set.alt = input.alt
  if (input.tags !== undefined) set.tags = [...new Set(input.tags)].sort()
  if (input.keep !== undefined) set.keep = input.keep
  if (Object.keys(set).length === 0) return getMediaOrThrow(db, input.id)
  const [row] = await db
    .update(media)
    .set(set)
    .where(and(eq(media.id, input.id), sql`${media.confirmedAt} is not null`))
    .returning({ id: media.id })
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Media not found." })
  return (await getMedia(db, input.id)) as Media
}

const IN_USE = "This image is still in use."
const CROP_IN_USE = "A crop of this image is in use. Delete or replace the crop first."

/** Deletes an unused bucket image: the object goes after the rows are committed. */
export async function removeMedia(db: Db, storage: Storage | null, id: string): Promise<void> {
  const key = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(media).where(eq(media.id, id)).for("update")
    if (!row) throw new ORPCError("NOT_FOUND", { message: "Media not found." })
    if (row.source !== "bucket")
      throw new ORPCError("BAD_REQUEST", { message: "This image ships with the site and cannot be deleted." })
    const [used] = await tx
      .select({ n: usageCountSql(), cropInUse: cropInUseSql() })
      .from(media)
      .where(eq(media.id, id))
    if ((used?.n ?? 0) > 0) throw new ORPCError("CONFLICT", { message: IN_USE })
    // Deleting it would cut the shown crop from its original: no more "Rétablir l'original".
    if (used?.cropInUse) throw new ORPCError("CONFLICT", { message: CROP_IN_USE })
    try {
      await tx.delete(media).where(eq(media.id, id))
    } catch {
      // A reference attached since the count: the foreign key refused the delete.
      throw new ORPCError("CONFLICT", { message: IN_USE })
    }
    await tx.delete(uploads).where(eq(uploads.key, row.key))
    return row.key
  })
  try {
    await storage?.remove(key)
  } catch (error) {
    console.error(`[media ${id}] object not removed, cleanup will take it`, error)
  }
}

export async function mediaTags(db: Db): Promise<{ tag: string; count: number }[]> {
  const rows = await db.execute<{ tag: string; count: number }>(
    sql`select t as tag, count(*)::int as count from ${media}, unnest(${media.tags}) t where ${media.confirmedAt} is not null group by t order by count desc, t asc`,
  )
  return [...rows].map((r) => ({ tag: r.tag, count: r.count }))
}

const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz"

function shortId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => BASE36[b % 36]).join("")
}

/** `<prefix>media/<slug>-<6 chars>.webp`: readable, and never the visitor's own path or extension. */
export function mediaKey(prefix: string, originalName: string): { key: string; filename: string } {
  const base = originalName.split(/[\\/]/).pop() ?? ""
  const slug =
    slugify(base.replace(/\.[^.]*$/, ""))
      .slice(0, 60)
      .replace(/-+$/, "") || "image"
  return { key: `${prefix}media/${slug}-${shortId()}.webp`, filename: `${slug}.webp` }
}

const REJECTED = "Only compressed WebP images are accepted."

async function dropMedia(db: Db, storage: Storage, row: { id: string; key: string }): Promise<void> {
  await storage.remove(row.key)
  await db.delete(media).where(eq(media.id, row.id))
  await db.delete(uploads).where(eq(uploads.key, row.key))
}

/** An existing confirmed image for this hash, or a presigned upload for a new one. */
export async function signMedia(
  db: Db,
  storage: Storage,
  input: MediaSignInput,
  attempt = 1,
): Promise<MediaSignResult> {
  const [found] = await db.select().from(media).where(eq(media.hash, input.hash))
  if (found?.confirmedAt) {
    const existing = await getMedia(db, found.id)
    if (existing) return { status: "existing", media: existing }
  }
  let lineage: { croppedFromId: string; alt: MediaRow["alt"]; tags: string[] } | null = null
  if (input.croppedFromId) {
    const [source] = await db
      .select({ id: media.id, croppedFromId: media.croppedFromId, alt: media.alt, tags: media.tags })
      .from(media)
      .where(and(eq(media.id, input.croppedFromId), sql`${media.confirmedAt} is not null`))
    if (!source) throw new ORPCError("BAD_REQUEST", { message: "The original photo is no longer available." })
    lineage = { croppedFromId: source.croppedFromId ?? source.id, alt: source.alt, tags: source.tags }
  }
  if (found) await dropMedia(db, storage, found)

  const { key, filename } = mediaKey(storage.prefix, input.originalName)
  await reserveUpload(db, { key, folder: "media", contentType: MEDIA_CONTENT_TYPE, bytes: input.size })
  const [row] = await db
    .insert(media)
    .values({
      key,
      source: "bucket",
      filename,
      originalName: input.originalName,
      mime: MEDIA_CONTENT_TYPE,
      bytes: input.size,
      width: input.width,
      height: input.height,
      hash: input.hash,
      // The original's tags first, then new ones, within the 12 the edit form accepts.
      tags: lineage ? [...new Set([...lineage.tags, ...input.tags])].slice(0, MAX_TAGS).sort() : input.tags,
      alt: lineage?.alt ?? null,
      croppedFromId: lineage?.croppedFromId ?? null,
    })
    .onConflictDoNothing({ target: media.hash })
    .returning({ id: media.id })
  if (!row) {
    // Lost a race with a parallel sign of the same bytes.
    await db.delete(uploads).where(eq(uploads.key, key))
    if (attempt >= 2) throw new ORPCError("CONFLICT", { message: "Upload already in progress, try again." })
    return signMedia(db, storage, input, attempt + 1)
  }
  return { status: "upload", mediaId: row.id, uploadUrl: await storage.presignPut(key, MEDIA_CONTENT_TYPE, input.size) }
}

/** Reads the stored object and only then makes the media usable; any mismatch removes the object and the rows. */
export async function confirmMedia(db: Db, storage: Storage, id: string): Promise<Media> {
  const [row] = await db.select().from(media).where(eq(media.id, id))
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Media not found." })
  if (row.confirmedAt) return (await getMedia(db, id)) as Media

  const reject = async (): Promise<never> => {
    await dropMedia(db, storage, row)
    throw new ORPCError("BAD_REQUEST", { message: REJECTED })
  }
  let bytes: Uint8Array | null = null
  try {
    bytes = await storage.read(row.key, MEDIA_MAX_BYTES)
  } catch (error) {
    // Past the byte cap is a real mismatch; anything else (network, bucket error) may pass on a retry.
    if (error instanceof Error && error.message === TOO_LARGE) return reject()
    throw new ORPCError("SERVICE_UNAVAILABLE", { message: "Could not check the upload, try again." })
  }
  if (!bytes) throw new ORPCError("CONFLICT", { message: "The upload has not arrived yet, try again." })
  const size = readWebpSize(bytes)
  const valid =
    size !== null &&
    size.width >= MEDIA_MIN_SIDE &&
    size.height >= MEDIA_MIN_SIDE &&
    size.width <= MEDIA_MAX_SIDE &&
    size.height <= MEDIA_MAX_SIDE &&
    size.width === row.width &&
    size.height === row.height &&
    bytes.length === row.bytes &&
    createHash("sha256").update(bytes).digest("hex") === row.hash
  if (!valid) return reject()

  await db.update(media).set({ confirmedAt: new Date() }).where(eq(media.id, id))
  return (await getMedia(db, id)) as Media
}

/**
 * What to write on an owner row (category, location) for a picked library photo: `undefined` leaves the columns alone,
 * `null` clears them, an id must be a confirmed photo. The legacy `image` string follows so older readers keep working.
 */
export async function resolveImageMedia(
  db: Db,
  mediaId: string | null | undefined,
): Promise<{ imageMediaId: string | null; image: string | null } | Record<string, never>> {
  if (mediaId === undefined) return {}
  if (mediaId === null) return { imageMediaId: null, image: null }
  const [row] = await db
    .select({ key: media.key, source: media.source })
    .from(media)
    .where(and(eq(media.id, mediaId), sql`${media.confirmedAt} is not null`))
  if (!row) throw new ORPCError("BAD_REQUEST", { message: "A photo is no longer available." })
  return { imageMediaId: mediaId, image: mediaSrc(row) }
}

export const fkViolation = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  ((error as { code?: string }).code === "23503" || fkViolation((error as { cause?: unknown }).cause))

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0]

/** Owners of each kind repointed from `id` to `by`, in the caller's transaction. Rows of the same owner merge. */
async function repointProducts(tx: Tx, id: string, by: MediaRow): Promise<number> {
  const rows = await tx
    .select({
      id: productImages.id,
      productId: productImages.productId,
      mediaId: productImages.mediaId,
      isMain: productImages.isMain,
    })
    .from(productImages)
    .where(inArray(productImages.mediaId, [id, by.id]))
    .orderBy(asc(productImages.position), asc(productImages.id))
    .for("update")
  const owners = new Set(rows.filter((r) => r.mediaId === id).map((r) => r.productId))
  for (const productId of owners) {
    const mine = rows.filter((r) => r.productId === productId)
    const old = mine.filter((r) => r.mediaId === id)
    const kept = mine.find((r) => r.mediaId === by.id)
    if (!kept) {
      await tx
        .update(productImages)
        .set({ mediaId: by.id, image: mediaSrc(by) })
        .where(
          inArray(
            productImages.id,
            old.map((r) => r.id),
          ),
        )
      continue
    }
    // The product already shows `by`: drop the old rows (first, for the one-main index), the kept row takes over main.
    await tx.delete(productImages).where(
      inArray(
        productImages.id,
        old.map((r) => r.id),
      ),
    )
    if (old.some((r) => r.isMain) && !kept.isMain)
      await tx.update(productImages).set({ isMain: true }).where(eq(productImages.id, kept.id))
    const left = await tx
      .select({ id: productImages.id })
      .from(productImages)
      .where(eq(productImages.productId, productId))
      .orderBy(asc(productImages.position), asc(productImages.id))
    for (const [position, r] of left.entries())
      await tx.update(productImages).set({ position }).where(eq(productImages.id, r.id))
  }
  return owners.size
}

async function repointSite(tx: Tx, id: string, by: string, now: Date): Promise<number> {
  const rows = await tx
    .select({ id: siteImages.id, slot: siteImages.slot, mediaId: siteImages.mediaId, visible: siteImages.visible })
    .from(siteImages)
    .where(inArray(siteImages.mediaId, [id, by]))
    .orderBy(asc(siteImages.position), asc(siteImages.id))
    .for("update")
  const slots = new Set(rows.filter((r) => r.mediaId === id).map((r) => r.slot))
  for (const slot of slots) {
    const old = rows.filter((r) => r.slot === slot && r.mediaId === id)
    const kept = rows.find((r) => r.slot === slot && r.mediaId === by)
    const ids = old.map((r) => r.id)
    if (!kept) {
      await tx.update(siteImages).set({ mediaId: by, updatedAt: now }).where(inArray(siteImages.id, ids))
      continue
    }
    await tx.delete(siteImages).where(inArray(siteImages.id, ids))
    if (old.some((r) => r.visible) && !kept.visible)
      await tx.update(siteImages).set({ visible: true, updatedAt: now }).where(eq(siteImages.id, kept.id))
  }
  return slots.size
}

/**
 * Shows `by` everywhere `id` was shown (products, categories, locations, site slots), in one transaction. Both photos
 * stay in the library, so replacing back undoes it. Returns how many owners changed.
 */
/**
 * Moves every page from `id` to `by`. `byWasUsed` tells the dashboard whether an undo would be exact: when `by`
 * already showed on pages, moving back would take those pages too, so no undo is offered.
 */
export async function replaceMedia(
  db: Db,
  id: string,
  by: string,
  now: Date,
): Promise<{ replaced: number; byWasUsed: boolean }> {
  if (id === by) throw new ORPCError("BAD_REQUEST", { message: "Pick a different photo." })
  return db.transaction(async (tx) => {
    // Both rows locked (in id order) so neither can be deleted while the references move.
    const rows = await tx
      .select()
      .from(media)
      .where(inArray(media.id, [id, by]))
      .orderBy(asc(media.id))
      .for("update")
    const from = rows.find((r) => r.id === id)
    const to = rows.find((r) => r.id === by)
    if (!from?.confirmedAt || !to?.confirmedAt) throw new ORPCError("NOT_FOUND", { message: "Media not found." })
    const [before] = await tx.select({ n: usageCountSql() }).from(media).where(eq(media.id, by))
    const byWasUsed = Number(before?.n ?? 0) > 0
    const owner = { imageMediaId: by, image: mediaSrc(to) }
    const cats = await tx
      .update(categories)
      .set(owner)
      .where(eq(categories.imageMediaId, id))
      .returning({ id: categories.id })
    const locs = await tx
      .update(locations)
      .set(owner)
      .where(eq(locations.imageMediaId, id))
      .returning({ id: locations.id })
    const replaced =
      (await repointProducts(tx, id, to)) + cats.length + locs.length + (await repointSite(tx, id, by, now))
    if (replaced > 0 && to.unusedSince) {
      await tx.update(media).set({ unusedSince: null }).where(eq(media.id, by))
      await tx.update(uploads).set({ unusedSince: null }).where(eq(uploads.key, to.key))
    }
    return { replaced, byWasUsed }
  })
}

const FETCH_TIMEOUT_MS = 10_000
const UNREADABLE = "Could not read this image, try again."

async function fetchImage(
  http: typeof fetch,
  url: URL,
  redirect: RequestRedirect,
): Promise<{ bytes: Uint8Array; type: string }> {
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new ORPCError("BAD_REQUEST", { message: "This image cannot be edited." })
  let res: Response
  try {
    res = await http(url, { redirect, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  } catch {
    throw new ORPCError("SERVICE_UNAVAILABLE", { message: UNREADABLE })
  }
  const type = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? ""
  const declared = Number(res.headers.get("content-length") ?? 0)
  if (!res.ok || !res.body || !type.startsWith("image/") || declared > MEDIA_MAX_BYTES) {
    await res.body?.cancel().catch(() => {})
    if (res.status === 404) throw new ORPCError("NOT_FOUND", { message: "The image file is missing." })
    if (res.ok) throw new ORPCError("BAD_REQUEST", { message: "This image cannot be edited." })
    throw new ORPCError("SERVICE_UNAVAILABLE", { message: UNREADABLE })
  }
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      total += chunk.length
      if (total > MEDIA_MAX_BYTES) {
        await res.body.cancel().catch(() => {})
        throw new ORPCError("BAD_REQUEST", { message: "This image cannot be edited." })
      }
      chunks.push(chunk)
    }
  } catch (error) {
    if (error instanceof ORPCError) throw error
    throw new ORPCError("SERVICE_UNAVAILABLE", { message: UNREADABLE })
  }
  return { bytes: Buffer.concat(chunks), type }
}

/**
 * The stored bytes of a library photo, so the dashboard can draw it on a canvas without depending on the bucket's or
 * the storefront's CORS. Bundled pictures are read from the storefront, external ones from their URL (capped, images only).
 */
export async function readMediaFile(
  db: Db,
  services: { storage: Storage | null; http?: typeof fetch; webUrl: string },
  id: string,
): Promise<File> {
  const [row] = await db
    .select()
    .from(media)
    .where(and(eq(media.id, id), sql`${media.confirmedAt} is not null`))
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Media not found." })
  const http = services.http ?? fetch
  let bytes: Uint8Array
  let type = row.mime
  if (row.source === "bucket") {
    if (!services.storage)
      throw new ORPCError("PRECONDITION_FAILED", { message: "Image storage is not configured here." })
    let read: Uint8Array | null
    try {
      read = await services.storage.read(row.key, MEDIA_MAX_BYTES)
    } catch (error) {
      if (error instanceof Error && error.message === TOO_LARGE)
        throw new ORPCError("BAD_REQUEST", { message: "This image cannot be edited." })
      throw new ORPCError("SERVICE_UNAVAILABLE", { message: UNREADABLE })
    }
    if (!read) throw new ORPCError("NOT_FOUND", { message: "The image file is missing." })
    bytes = read
  } else {
    const web = new URL(services.webUrl)
    const url = row.source === "bundled" ? new URL(row.key, web) : URL.parse(row.key)
    if (!url || (row.source === "bundled" && url.origin !== web.origin))
      throw new ORPCError("BAD_REQUEST", { message: "This image cannot be edited." })
      // An external url is the owner's, but where it redirects is not: never follow it to another host.
    ;({ bytes, type } = await fetchImage(http, url, row.source === "bundled" ? "follow" : "error"))
  }
  return new File([bytes as Uint8Array<ArrayBuffer>], row.filename, { type })
}
