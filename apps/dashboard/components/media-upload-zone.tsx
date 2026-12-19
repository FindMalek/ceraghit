"use client"

import { ORPCError } from "@orpc/client"
import { CropIcon, UploadSimpleIcon, XIcon } from "@phosphor-icons/react"
import { useQueryClient } from "@tanstack/react-query"
import { orpc } from "@workspace/orpc/react"
import type { Media } from "@workspace/sdk"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { Progress } from "@workspace/ui/components/progress"
import { useEffect, useRef, useState } from "react"
import { type CroppedResult, ImageCropper } from "@/components/image-cropper"
import { useStorageUsage } from "@/components/storage-usage"
import { type CropShape, makeThumbnail } from "@/lib/crop-image"
import { errorMessage } from "@/lib/errors"
import { STORAGE_FULL_TEXT, type UploadPhase, uploadMedia } from "@/lib/upload-media"

const PHASE_TEXT: Record<UploadPhase, string> = {
  compress: "Compression…",
  send: "Envoi…",
  check: "Vérification…",
  done: "Ajoutée",
  existing: "Déjà dans la bibliothèque",
  error: "Échec",
}
const PROGRESS: Record<UploadPhase, number> = {
  compress: 20,
  send: 60,
  check: 85,
  done: 100,
  existing: 100,
  error: 100,
}
const PARALLEL = 3

interface Staged {
  id: number
  /** What was picked: a second crop starts again from it, never from the first crop. */
  original: File
  file: File
  /** Small preview, null while it is drawn or when the browser cannot read the format. */
  url: string | null
  cropped: boolean
}

interface Row {
  id: number
  name: string
  phase: UploadPhase
  error?: string
}

/**
 * Picked photos wait here first: the owner can crop or drop each one, then sends them all. `shape` locks the crop to
 * what the page shows (a product photo is square on the shop).
 */
export function MediaUploadZone({ onUploaded, shape }: { onUploaded?: (media: Media[]) => void; shape?: CropShape }) {
  const queryClient = useQueryClient()
  const usage = useStorageUsage()
  const full = usage.data?.level === "full"
  const [rows, setRows] = useState<Row[]>([])
  const [dragging, setDragging] = useState(false)
  const [staged, setStaged] = useState<Staged[]>([])
  const [cropping, setCropping] = useState<Staged | null>(null)
  const urls = useRef(new Set<string>())
  const alive = useRef(true)
  useEffect(() => {
    const made = urls.current
    alive.current = true
    return () => {
      alive.current = false
      for (const url of made) URL.revokeObjectURL(url)
    }
  }, [])
  const preview = (id: number, file: File) => {
    void makeThumbnail(file).then((url) => {
      if (!url) return
      // Drawn after the zone was closed: nothing will ever show or free it.
      if (!alive.current) return URL.revokeObjectURL(url)
      urls.current.add(url)
      setStaged((current) => {
        if (current.some((s) => s.id === id && s.file === file)) {
          return current.map((s) => (s.id === id ? { ...s, url } : s))
        }
        forget(url)
        return current
      })
    })
  }
  const forget = (url: string | null) => {
    if (!url) return
    URL.revokeObjectURL(url)
    urls.current.delete(url)
  }
  const input = useRef<HTMLInputElement>(null)
  const counter = useRef(0)
  const patch = (id: number, change: Partial<Row>) =>
    setRows((current) => current.map((row) => (row.id === id ? { ...row, ...change } : row)))

  /** Sends the files and returns the ones that failed. */
  const run = async (files: File[]): Promise<File[]> => {
    const jobs = files.map((file) => ({ file, id: ++counter.current }))
    setRows((current) => [
      ...jobs.map(({ file, id }) => ({ id, name: file.name, phase: "compress" as const })),
      ...current,
    ])
    const done: Media[] = []
    const failed: File[] = []
    const queue = [...jobs]
    const worker = async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        try {
          done.push(await uploadMedia(job.file, (phase) => patch(job.id, { phase })))
        } catch (error) {
          const message =
            error instanceof ORPCError
              ? errorMessage(error)
              : error instanceof Error
                ? error.message
                : "Envoi impossible."
          patch(job.id, { phase: "error", error: message })
          failed.push(job.file)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(PARALLEL, jobs.length) }, worker))
    await Promise.all(
      [orpc.admin.media.list, orpc.admin.media.tags, orpc.admin.uploads.usage].map((procedure) =>
        queryClient.invalidateQueries({ queryKey: procedure.key() }),
      ),
    )
    if (done.length) onUploaded?.(done)
    return failed
  }

  const pick = (list: FileList | null) => {
    const files = Array.from(list ?? []).filter((file) => file.type.startsWith("image/"))
    if (!files.length) return
    const added = files.map((file) => ({ id: ++counter.current, original: file, file, url: null, cropped: false }))
    setStaged((current) => [...current, ...added])
    for (const item of added) preview(item.id, item.file)
  }
  const drop = (item: Staged) => {
    forget(item.url)
    setStaged((current) => current.filter((s) => s.id !== item.id))
  }
  const send = () => {
    const items = staged
    for (const s of items) forget(s.url)
    setStaged([])
    // A photo that failed comes back to the list, with its crop, so the owner can send it again.
    void run(items.map((s) => s.file)).then((failed) => {
      const back = items.filter((s) => failed.includes(s.file)).map((s) => ({ ...s, id: ++counter.current, url: null }))
      if (!back.length || !alive.current) return
      setStaged((current) => [...back, ...current])
      for (const item of back) preview(item.id, item.file)
    })
  }
  const applyCrop = ({ file }: CroppedResult) => {
    const target = cropping
    if (!target) return
    forget(target.url)
    setStaged((current) => current.map((s) => (s.id === target.id ? { ...s, file, url: null, cropped: true } : s)))
    preview(target.id, file)
    setCropping(null)
  }

  return (
    <div className="flex flex-col gap-3">
      <div
        role="group"
        aria-label="Ajouter des photos"
        onDragOver={(event) => {
          event.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault()
          setDragging(false)
          if (!full) pick(event.dataTransfer.files)
        }}
        className={`frame flex flex-col items-center gap-3 border-dashed p-6 text-center ${dragging ? "bg-accent" : "bg-card/60"}`}
      >
        <p className="text-muted-foreground text-sm">
          {full
            ? STORAGE_FULL_TEXT
            : staged.length
              ? "Recadrez celles qui en ont besoin, puis envoyez."
              : "Glissez vos photos ici, ou choisissez-les sur cet appareil."}
        </p>
        <Button
          type="button"
          variant={staged.length ? "outline" : "default"}
          className="h-11"
          disabled={full}
          onClick={() => input.current?.click()}
        >
          <UploadSimpleIcon />
          {staged.length ? "Ajouter d'autres photos" : "Ajouter des photos"}
        </Button>
        <input
          ref={input}
          type="file"
          multiple
          accept="image/*"
          hidden
          aria-label="Choisir des photos"
          onChange={(event) => {
            pick(event.target.files)
            event.target.value = ""
          }}
        />
      </div>
      {staged.length > 0 && (
        <section aria-label="Photos prêtes à envoyer" className="flex flex-col gap-3">
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {staged.map((item) => (
              <li key={item.id} className="frame flex flex-col bg-card/60" data-testid="staged-photo">
                <button
                  type="button"
                  className="relative aspect-square overflow-hidden bg-muted"
                  aria-label={`Recadrer ${item.file.name}`}
                  onClick={() => setCropping(item)}
                >
                  {item.url ? (
                    // biome-ignore lint/performance/noImgElement: local preview before upload
                    <img src={item.url} alt="" className="size-full object-contain" />
                  ) : (
                    <span className="grid size-full place-items-center p-2 text-muted-foreground text-xs">
                      {item.file.name}
                    </span>
                  )}
                  {item.cropped && <Badge className="absolute start-2 top-2">Recadrée</Badge>}
                </button>
                <div className="flex items-center justify-between gap-1 p-1">
                  <Button
                    type="button"
                    variant="ghost"
                    className="h-11 min-w-0 flex-1 justify-start px-2"
                    onClick={() => setCropping(item)}
                  >
                    <CropIcon />
                    Recadrer
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-11"
                    aria-label={`Retirer ${item.file.name}`}
                    onClick={() => drop(item)}
                  >
                    <XIcon />
                  </Button>
                </div>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              className="h-11"
              onClick={() => {
                for (const s of staged) forget(s.url)
                setStaged([])
              }}
            >
              Tout retirer
            </Button>
            <Button type="button" className="h-11" disabled={full} onClick={send}>
              <UploadSimpleIcon />
              {staged.length > 1 ? `Envoyer ${staged.length} photos` : "Envoyer la photo"}
            </Button>
          </div>
        </section>
      )}
      <ImageCropper
        source={cropping ? { kind: "file", file: cropping.original } : null}
        shape={shape}
        onCancel={() => setCropping(null)}
        onDone={applyCrop}
      />
      <ul className="flex flex-col gap-2" aria-live="polite">
        {rows.map((row) => (
          <li key={row.id} className="frame flex flex-col gap-1 bg-card/60 p-3">
            <div className="flex items-baseline justify-between gap-3 text-sm">
              <span className="truncate">{row.name}</span>
              <span className={row.phase === "error" ? "shrink-0 text-destructive" : "shrink-0 text-muted-foreground"}>
                {row.phase === "error" ? row.error : PHASE_TEXT[row.phase]}
              </span>
            </div>
            <Progress value={PROGRESS[row.phase]} aria-label={`${row.name} : ${PHASE_TEXT[row.phase]}`} />
          </li>
        ))}
      </ul>
    </div>
  )
}
