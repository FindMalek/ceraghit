import { useQueryClient } from "@tanstack/react-query"
import { browserClient, orpc } from "@workspace/orpc/react"
import { assertMediaSize, compressImage } from "@/lib/compress-image"

export type UploadPhase = "compress" | "send" | "check" | "done" | "existing" | "error"

export const NO_WEBP_MESSAGE =
  "Ce navigateur ne sait pas préparer les photos pour la médiathèque. Utilisez Chrome, ou ajoutez la photo depuis la fiche d'un produit."

async function sha256(file: File): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer())
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
}

export const STORAGE_FULL_TEXT = "Le stockage est plein. Supprimez des photos inutilisées pour pouvoir en ajouter."

/**
 * Compress to WebP, reserve with a hash (duplicates come back as "existing" and cost no bytes), PUT, confirm. The
 * storage limit is only checked by the server when it signs a new file: a client estimate would refuse a duplicate.
 */
export async function uploadMedia(
  original: File,
  onPhase: (phase: UploadPhase) => void,
  options: { croppedFromId?: string | null } = {},
) {
  onPhase("compress")
  const file = await compressImage(original)
  if (file.type !== "image/webp") throw new Error(NO_WEBP_MESSAGE)
  const bitmap = await createImageBitmap(file)
  const { width, height } = bitmap
  bitmap.close()
  assertMediaSize(width, height)
  const signed = await browserClient.admin.media.sign({
    originalName: original.name,
    contentType: "image/webp",
    size: file.size,
    width,
    height,
    hash: await sha256(file),
    tags: [],
    ...(options.croppedFromId ? { croppedFromId: options.croppedFromId } : {}),
  })
  if (signed.status === "existing") {
    onPhase("existing")
    return signed.media
  }
  onPhase("send")
  const res = await fetch(signed.uploadUrl, { method: "PUT", headers: { "content-type": "image/webp" }, body: file })
  if (!res.ok) throw new Error("L'envoi a échoué. Réessayez.")
  onPhase("check")
  const media = await browserClient.admin.media.confirm({ id: signed.mediaId })
  onPhase("done")
  return media
}

/** A crop goes to the library like any upload, remembering the photo it was cut from (the api keeps the root original). */
/** Uploads a crop made in place (product, site slot, category, location), then refreshes the library and the meter. */
export function useUploadCrop() {
  const queryClient = useQueryClient()
  return async (file: File, fromMediaId: string | null) => {
    const made = await uploadMedia(file, () => {}, { croppedFromId: fromMediaId })
    await Promise.all(
      [orpc.admin.media.list, orpc.admin.media.tags, orpc.admin.uploads.usage].map((p) =>
        queryClient.invalidateQueries({ queryKey: p.key() }),
      ),
    )
    return made
  }
}
