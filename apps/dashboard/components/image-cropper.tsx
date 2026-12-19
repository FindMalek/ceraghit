"use client"

import {
  ArrowClockwiseIcon,
  ArrowCounterClockwiseIcon,
  MagnifyingGlassMinusIcon,
  MagnifyingGlassPlusIcon,
  XIcon,
} from "@phosphor-icons/react"
import { useQuery } from "@tanstack/react-query"
import { browserClient, orpc } from "@workspace/orpc/react"
import { MEDIA_MIN_SIDE } from "@workspace/sdk"
import { Button } from "@workspace/ui/components/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@workspace/ui/components/dialog"
import { Field, FieldLabel } from "@workspace/ui/components/field"
import { Slider } from "@workspace/ui/components/slider"
import { Spinner } from "@workspace/ui/components/spinner"
import { Switch } from "@workspace/ui/components/switch"
import { useEffect, useState } from "react"
import Cropper, { type Area } from "react-easy-crop"
import { useStorageUsage } from "@/components/storage-usage"
import {
  areaToRect,
  CROP_FAILED,
  CROP_PRESETS,
  type CropShape,
  cropIsSoft,
  croppedSize,
  cropToFile,
  cropTooSmall,
  type DecodedPhoto,
  decodeForCrop,
  isWholePhoto,
  rotatedSize,
} from "@/lib/crop-image"
import { localErrorMessage } from "@/lib/errors"
import { STORAGE_FULL_TEXT } from "@/lib/upload-media"

export type CropSource = { kind: "file"; file: File } | { kind: "media"; id: string }

export interface CropAction {
  id: string
  label: string
  variant?: "default" | "outline"
}

export interface CroppedResult {
  file: File
  /** The library photo the pixels came from (the original when the owner chose it), for `croppedFromId`. */
  fromMediaId: string | null
}

const MAX_ZOOM = 5
const ZOOM_STEP = 0.25
const DEFAULT_ACTIONS: CropAction[] = [{ id: "apply", label: "Valider" }]

/** Fetches a library photo's own bytes through the api, so the canvas is never tainted by another origin. */
function useMediaFile(id: string | null) {
  return useQuery({
    queryKey: ["media-file", id],
    queryFn: () => browserClient.admin.media.file({ id: id as string }),
    enabled: Boolean(id),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 60_000,
    retry: 1,
  })
}

function useDecoded(blob: Blob | undefined) {
  const [state, setState] = useState<DecodedPhoto | { error: string } | null>(null)
  useEffect(() => {
    if (!blob) {
      setState(null)
      return
    }
    let live = true
    let made: DecodedPhoto | null = null
    setState(null)
    decodeForCrop(blob).then(
      (decoded) => {
        made = decoded
        if (live) setState(decoded)
        else {
          decoded.bitmap.close()
          URL.revokeObjectURL(decoded.url)
        }
      },
      (error) => live && setState({ error: error instanceof Error ? error.message : CROP_FAILED }),
    )
    return () => {
      live = false
      if (made) {
        made.bitmap.close()
        URL.revokeObjectURL(made.url)
      }
    }
  }, [blob])
  return state
}

function Editor({
  source,
  shape: lockedShape,
  actions,
  onCancel,
  onDone,
  onBusy,
}: {
  source: CropSource
  shape?: CropShape
  actions: CropAction[]
  onCancel: () => void
  onDone: (result: CroppedResult, action: string) => Promise<void> | void
  onBusy: (busy: boolean) => void
}) {
  const mediaId = source.kind === "media" ? source.id : null
  const detail = useQuery({
    ...orpc.admin.media.get.queryOptions({ input: { id: mediaId ?? "" } }),
    enabled: !!mediaId,
  })
  const original = detail.data?.croppedFrom ?? null
  const [fromOriginal, setFromOriginal] = useState(false)
  const loadId = mediaId && fromOriginal && original ? original.id : mediaId
  const remote = useMediaFile(loadId)
  const blob = source.kind === "file" ? source.file : remote.data
  const decoded = useDecoded(blob)

  const [presetId, setPresetId] = useState("original")
  const [crop, setCrop] = useState({ x: 0, y: 0 })
  const [zoom, setZoom] = useState(1)
  const [rotation, setRotation] = useState(0)
  const [area, setArea] = useState<Area | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)

  const ready = decoded && "bitmap" in decoded ? decoded : null
  const bitmap = ready?.bitmap ?? null
  const box = bitmap ? rotatedSize(bitmap, rotation) : null
  const shape = lockedShape ?? CROP_PRESETS.find((p) => p.id === presetId)?.shape ?? CROP_PRESETS[0]!.shape
  const ratio = shape.ratio ?? (box ? box.width / box.height : 1)
  const rect = area && box ? areaToRect(area, box, shape.ratio ?? null) : null
  const out = rect ? croppedSize(rect) : null
  const tooSmall = rect ? cropTooSmall(rect) : false
  const soft = rect && !tooSmall ? cropIsSoft(rect) : false
  const full = useStorageUsage().data?.level === "full"
  const unchanged = rect && box ? isWholePhoto(rect, box, rotation) && !(fromOriginal && original) : true

  const recenter = () => {
    setCrop({ x: 0, y: 0 })
    setZoom(1)
  }
  const reset = () => {
    recenter()
    setRotation(0)
    setPresetId("original")
  }
  const turn = (by: number) => {
    setRotation((r) => (r + by + 360) % 360)
    setCrop({ x: 0, y: 0 })
  }
  const zoomBy = (delta: number) => setZoom((z) => Math.min(MAX_ZOOM, Math.max(1, z + delta)))

  const run = async (action: string) => {
    if (!bitmap || !rect || busy) return
    setBusy(action)
    onBusy(true)
    setFailure(null)
    try {
      const name = source.kind === "file" ? source.file.name : (detail.data?.filename ?? "photo.webp")
      const file = await cropToFile(bitmap, rotation, rect, name)
      await onDone({ file, fromMediaId: loadId }, action)
    } catch (error) {
      setFailure(localErrorMessage(error))
    } finally {
      setBusy(null)
      onBusy(false)
    }
  }

  const loadError =
    (decoded && "error" in decoded ? decoded.error : null) ?? (remote.isError ? localErrorMessage(remote.error) : null)

  return (
    <>
      <div className="flex items-center justify-between gap-3 border-b px-4 py-2">
        <div className="min-w-0">
          <DialogTitle className="truncate font-heading text-lg">Recadrer la photo</DialogTitle>
          <DialogDescription className="text-muted-foreground text-xs">
            Glissez la photo pour la placer, pincez ou utilisez le zoom.
          </DialogDescription>
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="size-11"
          aria-label="Fermer sans recadrer"
          disabled={Boolean(busy)}
          onClick={onCancel}
        >
          <XIcon />
        </Button>
      </div>

      <div className="relative min-h-0 flex-1 bg-muted" data-testid="crop-stage">
        {loadError ? (
          <div className="grid size-full place-items-center p-6 text-center">
            <p role="alert" className="max-w-sm text-destructive text-sm">
              {loadError}
            </p>
          </div>
        ) : !ready ? (
          <div className="grid size-full place-items-center">
            <Spinner className="size-8" aria-label="Chargement de la photo" />
          </div>
        ) : (
          <Cropper
            image={ready.url}
            crop={crop}
            zoom={zoom}
            rotation={rotation}
            aspect={ratio}
            minZoom={1}
            maxZoom={MAX_ZOOM}
            keyboardStep={10}
            showGrid
            onCropChange={setCrop}
            onZoomChange={setZoom}
            onCropComplete={(percent) => setArea(percent)}
            cropperProps={{
              // The area's own onKeyDown moves the photo with the arrows: a capture handler leaves it in place.
              "aria-label": "Zone de recadrage. Flèches pour déplacer, + et - pour zoomer.",
              onKeyDownCapture: (event) => {
                if (event.key === "+" || event.key === "=") zoomBy(ZOOM_STEP)
                else if (event.key === "-" || event.key === "_") zoomBy(-ZOOM_STEP)
              },
            }}
            mediaProps={{ alt: "" }}
          />
        )}
      </div>

      <div className="flex flex-col gap-3 border-t px-4 pt-3">
        {lockedShape ? (
          <p className="text-muted-foreground text-sm">
            Format imposé : <span className="text-foreground">{lockedShape.label}</span>
          </p>
        ) : (
          <div role="radiogroup" aria-label="Format" className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1">
            {CROP_PRESETS.map((preset) => (
              <Button
                key={preset.id}
                type="button"
                role="radio"
                aria-checked={presetId === preset.id}
                variant={presetId === preset.id ? "default" : "outline"}
                className="h-11 shrink-0"
                disabled={!bitmap}
                onClick={() => {
                  setPresetId(preset.id)
                  recenter()
                }}
              >
                {preset.shape.label}
              </Button>
            ))}
          </div>
        )}
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-11"
            aria-label="Dézoomer"
            disabled={!bitmap || zoom <= 1}
            onClick={() => zoomBy(-ZOOM_STEP)}
          >
            <MagnifyingGlassMinusIcon />
          </Button>
          <Slider
            aria-label="Zoom"
            className="flex-1 py-3"
            min={1}
            max={MAX_ZOOM}
            step={0.01}
            value={[zoom]}
            disabled={!bitmap}
            onValueChange={(value) => setZoom(Array.isArray(value) ? (value[0] ?? 1) : value)}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-11"
            aria-label="Zoomer"
            disabled={!bitmap || zoom >= MAX_ZOOM}
            onClick={() => zoomBy(ZOOM_STEP)}
          >
            <MagnifyingGlassPlusIcon />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-11"
            aria-label="Pivoter d'un quart de tour"
            disabled={!bitmap}
            onClick={() => turn(90)}
          >
            <ArrowClockwiseIcon />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-11"
            aria-label="Réinitialiser"
            disabled={!bitmap}
            onClick={reset}
          >
            <ArrowCounterClockwiseIcon />
          </Button>
        </div>
        {original && (
          <Field orientation="horizontal" className="min-h-11">
            <Switch
              id="crop-from-original"
              checked={fromOriginal}
              onCheckedChange={(on) => {
                // The other photo has other dimensions: the old crop area would land somewhere else on it.
                setArea(null)
                reset()
                setFromOriginal(on)
              }}
            />
            <FieldLabel htmlFor="crop-from-original">Partir de la photo d'origine (avant recadrage)</FieldLabel>
          </Field>
        )}
        <p
          className={`text-sm tabular-nums ${tooSmall ? "text-destructive" : "text-muted-foreground"}`}
          aria-live="polite"
          data-testid="crop-size"
        >
          {out
            ? tooSmall
              ? `Trop petit : ${out.width} × ${out.height} px. Il faut au moins ${MEDIA_MIN_SIDE} px, dézoomez.`
              : `Résultat : ${out.width} × ${out.height} px`
            : " "}
        </p>
        {soft && (
          <p className="text-muted-foreground text-sm">Petite image : elle peut paraître floue en grand sur le site.</p>
        )}
        {ready && unchanged && !tooSmall && (
          <p className="text-muted-foreground text-sm">Déplacez, zoomez, pivotez ou changez le format pour recadrer.</p>
        )}
        {full && (
          <p role="alert" className="text-destructive text-sm">
            {STORAGE_FULL_TEXT}
          </p>
        )}
        {failure && (
          <p role="alert" className="text-destructive text-sm">
            {failure}
          </p>
        )}
      </div>

      <div className="flex flex-wrap justify-end gap-2 px-4 pt-2 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
        <Button type="button" variant="ghost" className="me-auto h-11" disabled={Boolean(busy)} onClick={onCancel}>
          Annuler
        </Button>
        {actions.map((action) => (
          <Button
            key={action.id}
            type="button"
            variant={action.variant ?? "default"}
            className="h-11"
            disabled={!rect || tooSmall || unchanged || full || Boolean(busy)}
            onClick={() => run(action.id)}
          >
            {busy === action.id && <Spinner />}
            {action.label}
          </Button>
        ))}
      </div>
    </>
  )
}

/**
 * The one crop editor: full screen on a phone, a large dialog on a computer. The frame stays put and the photo moves
 * and zooms under it, the same gesture everywhere. `shape` locks the frame to what the page shows.
 */
export function ImageCropper({
  source,
  shape,
  actions = DEFAULT_ACTIONS,
  onCancel,
  onDone,
}: {
  source: CropSource | null
  shape?: CropShape
  actions?: CropAction[]
  onCancel: () => void
  /** Rejecting keeps the editor open with the message, so the owner never loses the crop. */
  onDone: (result: CroppedResult, action: string) => Promise<void> | void
}) {
  // Esc or a click outside while a crop is being saved would close the editor under a running upload.
  const [busy, setBusy] = useState(false)
  return (
    <Dialog open={source !== null} onOpenChange={(open) => !open && !busy && onCancel()}>
      <DialogContent
        showCloseButton={false}
        // React events cross portals: without this a pan inside the editor also drags the drawer it was opened from.
        onPointerDown={(event) => event.stopPropagation()}
        onTouchStart={(event) => event.stopPropagation()}
        onTouchMove={(event) => event.stopPropagation()}
        className="top-0 left-0 flex h-dvh w-screen max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none p-0 sm:top-1/2 sm:left-1/2 sm:h-[min(90dvh,860px)] sm:w-[min(94vw,980px)] sm:max-w-none sm:-translate-x-1/2 sm:-translate-y-1/2 sm:overflow-hidden sm:rounded-4xl"
      >
        {source && (
          <Editor
            key={source.kind === "file" ? `${source.file.name}-${source.file.size}` : source.id}
            source={source}
            shape={shape}
            actions={actions}
            onCancel={onCancel}
            onDone={onDone}
            onBusy={setBusy}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}
