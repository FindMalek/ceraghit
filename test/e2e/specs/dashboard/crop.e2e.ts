import type { Page } from "@playwright/test"
import { E2E } from "../../env"
import { expect, loginAsOwnerAndWait, test } from "../../fixtures"
import { dbQuery } from "../../helpers/catalogue"
import { completeSetup, openDb } from "../../helpers/db"
import { deleteProductsByPrefix } from "../../helpers/products"
import { createProductWithImages, drawnWebp, uploadImage } from "../../support/media-upload"

const PREFIX = "e2e-crop-"

test.beforeAll(async () => {
  const db = openDb()
  await completeSetup(db)
  await db.close()
  await deleteProductsByPrefix(PREFIX)
})

test.afterAll(async () => {
  await deleteProductsByPrefix(PREFIX)
})

interface Row {
  id: string
  width: number
  height: number
  filename: string
  cropped_from_id: string | null
}

const mediaLike = (like: string) =>
  dbQuery<Row>(
    "select id, width, height, filename, cropped_from_id from media where filename like $1 and confirmed_at is not null order by created_at",
    [like],
  )
const mediaOf = async (id: string) =>
  (await dbQuery<Row>("select id, width, height, filename, cropped_from_id from media where id = $1", [id]))[0]
const productPhotos = (productId: string) =>
  dbQuery<{ media_id: string; is_main: boolean }>(
    "select media_id, is_main from product_images where product_id = $1 order by position",
    [productId],
  )

const editor = (page: Page) => page.getByRole("dialog", { name: "Recadrer la photo" })

test("a picked photo is cropped square before it is sent, with zoom, keyboard and turning", async ({ page, step }) => {
  const id = Date.now().toString(36)
  const name = `crop-new-${id}.webp`
  await loginAsOwnerAndWait(page)
  await page.goto(`${E2E.dashboardUrl}/media`)

  await step("picking a photo stages it instead of sending it", async () => {
    const bytes = await drawnWebp(page, 1600, 1000)
    await page.locator('input[type="file"]').first().setInputFiles({ name, mimeType: "image/webp", buffer: bytes })
    await expect(page.getByTestId("staged-photo")).toHaveCount(1)
    expect(await mediaLike(`crop-new-${id}%`)).toHaveLength(0)
  })

  await step("the editor crops it square, zoomed in and turned a quarter", async () => {
    await page
      .getByRole("button", { name: `Recadrer ${name}` })
      .first()
      .click()
    const dialog = editor(page)
    await expect(dialog.getByTestId("crop-size")).toHaveText("Résultat : 1600 × 1000 px")
    await expect(dialog.getByRole("button", { name: "Valider" })).toBeDisabled()
    await dialog.getByRole("radio", { name: "Carré" }).click()
    await expect(dialog.getByTestId("crop-size")).toHaveText("Résultat : 1000 × 1000 px")
    await dialog.getByRole("button", { name: "Zoomer", exact: true }).click()
    await dialog.getByRole("button", { name: "Zoomer", exact: true }).click()
    await expect(dialog.getByTestId("crop-size")).toHaveText("Résultat : 667 × 667 px")
    await dialog.getByLabel(/Zone de recadrage/).press("ArrowRight")
    await dialog.getByLabel(/Zone de recadrage/).press("+")
    await expect(dialog.getByTestId("crop-size")).toHaveText("Résultat : 571 × 571 px")
    await dialog.getByRole("button", { name: "Pivoter d'un quart de tour" }).click()
    await dialog.getByRole("button", { name: "Valider" }).click()
    await expect(dialog).toBeHidden()
    await expect(page.getByTestId("staged-photo").getByText("Recadrée")).toBeVisible()
  })

  await step("sending stores the square crop only", async () => {
    await page.getByRole("button", { name: "Envoyer la photo", exact: true }).click()
    await expect.poll(async () => (await mediaLike(`crop-new-${id}%`)).length).toBe(1)
    const [row] = await mediaLike(`crop-new-${id}%`)
    expect(row?.filename).toBe(`crop-new-${id}-recadree.webp`)
    expect([row?.width, row?.height]).toEqual([571, 571])
    expect(row?.cropped_from_id).toBeNull()
  })
})

test("zooming a small photo past 200 px is refused, and cancelling keeps the photo as it was", async ({
  page,
  step,
}) => {
  const id = Date.now().toString(36)
  const name = `crop-small-${id}.webp`
  await loginAsOwnerAndWait(page)
  await page.goto(`${E2E.dashboardUrl}/media`)
  const bytes = await drawnWebp(page, 420, 300)
  await page.locator('input[type="file"]').first().setInputFiles({ name, mimeType: "image/webp", buffer: bytes })

  await step("at 5x the crop is under 200 px and cannot be validated", async () => {
    await page
      .getByRole("button", { name: `Recadrer ${name}` })
      .first()
      .click()
    const dialog = editor(page)
    await dialog.getByRole("radio", { name: "Carré" }).click()
    for (let i = 0; i < 4; i++) await dialog.getByRole("button", { name: "Zoomer", exact: true }).click()
    await expect(dialog.getByTestId("crop-size")).toContainText("Trop petit")
    await expect(dialog.getByRole("button", { name: "Valider" })).toBeDisabled()
  })

  await step("cancel leaves the staged photo untouched", async () => {
    await editor(page).getByRole("button", { name: "Annuler" }).click()
    await expect(editor(page)).toBeHidden()
    await expect(page.getByTestId("staged-photo").getByText("Recadrée")).toHaveCount(0)
    await page.getByRole("button", { name: `Retirer ${name}` }).click()
    await expect(page.getByTestId("staged-photo")).toHaveCount(0)
  })
})

test("a product photo is cropped square in place, and the shop gets the crop once saved", async ({ page, step }) => {
  const id = Date.now().toString(36)
  const ref = `${PREFIX}${id}`.slice(0, 20)
  await loginAsOwnerAndWait(page)
  const original = await uploadImage(page, `crop-prod-${id}`, 1200, 800)
  const productId = await createProductWithImages(page, ref, [original])
  await dbQuery("update media set alt = $2 where id = $1", [original, JSON.stringify({ fr: "Vase bleu" })])

  await step("the tile menu opens the editor locked to the shop's square", async () => {
    await page.goto(`${E2E.dashboardUrl}/products/${productId}`)
    await page.getByRole("button", { name: "Actions pour la photo 1" }).click()
    await page.getByRole("menuitem", { name: "Recadrer…" }).click()
    const dialog = editor(page)
    await expect(dialog.getByText("Format imposé : Carré, comme sur la boutique")).toBeVisible()
    await expect(dialog.getByRole("radiogroup", { name: "Format" })).toHaveCount(0)
    await expect(dialog.getByTestId("crop-size")).toHaveText("Résultat : 800 × 800 px")
    await dialog.getByRole("button", { name: "Valider" }).click()
    await expect(dialog).toBeHidden()
  })

  await step("nothing changes on the shop before saving, then the crop replaces the photo", async () => {
    expect((await productPhotos(productId))[0]?.media_id).toBe(original)
    await page.getByRole("button", { name: "Enregistrer" }).click()
    await page.waitForURL(`${E2E.dashboardUrl}/products`)
    const [photo] = await productPhotos(productId)
    expect(photo?.media_id).not.toBe(original)
    expect(photo?.is_main).toBe(true)
    const crop = await mediaOf(photo?.media_id as string)
    expect([crop?.width, crop?.height]).toEqual([800, 800])
    expect(crop?.cropped_from_id).toBe(original)
    const [alt] = await dbQuery<{ alt: { fr: string } }>("select alt from media where id = $1", [crop?.id as string])
    expect(alt?.alt.fr).toBe("Vase bleu")
  })
})

test("in the library a crop replaces the photo everywhere, can be undone and the original restored", async ({
  page,
  step,
}) => {
  const id = Date.now().toString(36)
  const ref = `${PREFIX}l${id}`.slice(0, 20)
  await loginAsOwnerAndWait(page)
  const original = await uploadImage(page, `crop-lib-${id}`, 1280, 960)
  const productId = await createProductWithImages(page, ref, [original])
  const detail = page.getByRole("dialog", { name: "Détail de la photo" })

  await step("open the photo from the library and crop it 16:9 for every page", async () => {
    await page.goto(`${E2E.dashboardUrl}/media`)
    await page.getByRole("searchbox", { name: "Rechercher une photo" }).fill(`crop-lib-${id}`)
    await page.getByRole("button", { name: `crop-lib-${id}.webp, ouvrir` }).click()
    await detail.getByRole("button", { name: "Recadrer" }).click()
    const dialog = editor(page)
    await dialog.getByRole("radio", { name: "16:9" }).click()
    await expect(dialog.getByTestId("crop-size")).toHaveText("Résultat : 1280 × 720 px")
    await expect(dialog.getByRole("button", { name: "Enregistrer une copie" })).toBeEnabled()
    await dialog.getByRole("button", { name: "Remplacer partout (1 page)" }).click()
    await expect(dialog).toBeHidden()
    await expect(
      detail.getByRole("status").filter({ hasText: "Photo recadrée et remplacée sur 1 page." }),
    ).toBeVisible()
    await expect(detail.getByText("1280 × 720 px")).toBeVisible()
  })

  let crop = ""
  await step("the product shows the crop, and Annuler puts the photo back", async () => {
    crop = (await productPhotos(productId))[0]?.media_id as string
    expect(crop).not.toBe(original)
    expect((await mediaOf(crop))?.cropped_from_id).toBe(original)
    await detail.getByRole("button", { name: "Annuler" }).click()
    await expect.poll(async () => (await productPhotos(productId))[0]?.media_id).toBe(original)
    await expect(detail.getByText("1280 × 960 px")).toBeVisible()
  })

  await step("on the crop, Rétablir l'original puts the original back everywhere", async () => {
    // Put the crop back on the product behind the app's back, then reload so the panel reads the new usage.
    await dbQuery("update product_images set media_id = $2 where product_id = $1", [productId, crop])
    await page.reload()
    await page.getByRole("searchbox", { name: "Rechercher une photo" }).fill(`crop-lib-${id}`)
    await page.getByRole("button", { name: `crop-lib-${id}-recadree.webp, ouvrir` }).click()
    await detail.getByRole("button", { name: "Rétablir l'original" }).click()
    await expect.poll(async () => (await productPhotos(productId))[0]?.media_id).toBe(original)
    await expect(detail.getByRole("status").filter({ hasText: "Photo d'origine remise sur 1 page." })).toBeVisible()
  })

  await step("a crop of the crop still points at the first original", async () => {
    await page.keyboard.press("Escape")
    await page.getByRole("button", { name: `crop-lib-${id}-recadree.webp, ouvrir` }).click()
    await detail.getByRole("button", { name: "Recadrer" }).click()
    const dialog = editor(page)
    await dialog.getByRole("radio", { name: "Carré" }).click()
    await dialog.getByRole("button", { name: "Enregistrer" }).click()
    await expect(dialog).toBeHidden()
    const crops = await mediaLike(`crop-lib-${id}-recadree%`)
    expect(crops).toHaveLength(2)
    expect(crops.every((c) => c.cropped_from_id === original)).toBe(true)
  })
})
