import { useEffect, useEffectEvent, useRef, useState } from 'react'
import type { FeedbackReportImage } from '@gadgets/workshop-shared/api'

// What became of one image: the object URL its bytes are shown through, or that they could not be read.
type Shown = { url: string } | { failed: true }

/**
 * The images of one feedback report, read one at a time once it mounts. An image's bytes are shown
 * through an object URL in an `<img>`, typed as the format the server recognised, and nowhere
 * else, so a browser can only render them as an image. Unmounting revokes every URL it made and
 * cancels the read still under way; whoever renders it keys it by the report, so that happens when
 * the report shown changes too.
 */
export const FeedbackImages = ({ images, read }: {
  images: FeedbackReportImage[]
  /** Reads the bytes of one of the report's images, by its id. */
  read: (imageId: string) => Promise<ReadableStream<Uint8Array>>
}) => {
  const [shown, setShown] = useState<Record<string, Shown>>({})
  const urls = useRef<string[]>([])
  const next = images.find((image) => !(image.id in shown))
  const nextId = next?.id
  const nextType = next?.type
  const readImage = useEffectEvent(read)

  useEffect(() => {
    if (nextId === undefined) return
    let cancelled = false
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    void (async () => {
      let result: Shown
      try {
        const stream = await readImage(nextId)
        if (cancelled) {
          void stream.cancel().catch(() => {})
          return
        }
        reader = stream.getReader()
        const chunks: BlobPart[] = []
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          // The DOM types take a chunk only when its buffer is known not to be shared.
          chunks.push(value as BlobPart)
        }
        // A cancelled read ends as a finished one does, with what had arrived: no URL is made of it.
        if (cancelled) return
        const url = URL.createObjectURL(new Blob(chunks, { type: nextType }))
        urls.current.push(url)
        result = { url }
      } catch {
        if (cancelled) return
        result = { failed: true }
      }
      setShown((previous) => ({ ...previous, [nextId]: result }))
    })()
    return () => {
      cancelled = true
      void reader?.cancel().catch(() => {})
    }
  }, [nextId, nextType])

  useEffect(() => {
    const made = urls.current
    return () => {
      for (const url of made) URL.revokeObjectURL(url)
      made.length = 0
    }
  }, [])

  if (images.length === 0) return null
  return (
    <ul aria-label="Images" className="flex flex-col gap-3">
      {images.map((image, index) => {
        const name = `image ${index + 1} of ${images.length}`
        const state = shown[image.id]
        return (
          <li key={image.id}>
            {state === undefined
              ? <p role="status" className="appears-late text-sm text-kumo-subtle">Loading {name}…</p>
              : 'url' in state
                // Bytes that arrived but that the browser cannot draw are an image that could not be loaded too.
                ? <img src={state.url} alt={`Image ${index + 1} of ${images.length} sent with this report`} className="max-h-[32rem] max-w-full rounded-2xl ring-1 ring-kumo-line"
                    onError={() => setShown((previous) => ({ ...previous, [image.id]: { failed: true } }))} />
                : <p role="alert" className="text-sm text-kumo-danger">Couldn’t load {name}.</p>}
          </li>
        )
      })}
    </ul>
  )
}
