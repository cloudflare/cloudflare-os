import { useCallback, useState } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { attachmentKind } from '@/files/attachmentKind'
import { previewFormat } from '@/files/previewFormat'
import { isRasterImage } from '@/files/rasterImage'
import { isSvgImage } from '@/files/svgImage'
import { useImageUrl } from '@/hooks/useImageUrl'
import { AttachmentTileFace } from './AttachmentTileFace'
import { useBytesInView } from './file-preview/useBytesInView'
import { useFileThumbnail } from './file-preview/useFileThumbnail'

export type MessageAttachmentProps = {
  name: string
  mimeType: string
  /**
   * The file's bytes, where an image's came with the message: those up to 4 MiB do, but not in a
   * page of history, which is read without them.
   */
  content?: Uint8Array
  /** Fetches the file's bytes: an image's that did not come with it, or for a glimpse of a document, deck, sheet, PDF or text. */
  load?: () => Promise<Uint8Array>
  onOpen: () => void
}

/**
 * A file sent with a message: its picture when there is one, read as it nears the screen where it
 * did not come with the message, a glimpse of its first page, slide or sheet once that is drawn,
 * otherwise a tile naming its kind.
 */
export const MessageAttachment = ({ name, mimeType, content, load, onOpen }: MessageAttachmentProps) => {
  const file = { name, type: mimeType }
  const image = isRasterImage(mimeType) || isSvgImage(file)
  const read = useBytesInView<HTMLButtonElement>(image && content === undefined, load)
  const url = useImageUrl(content ?? read.bytes, file)
  // What says it is an image may not draw as one, and is then a tile.
  const [failed, setFailed] = useState<string>()
  const preview = url !== failed ? url : undefined
  const glimpse = useFileThumbnail<HTMLButtonElement>(preview ? undefined : previewFormat(file), load)
  // One button, which both watch for nearing the screen.
  const thumbnailRef = glimpse.ref
  const bytesRef = read.ref
  const ref = useCallback((element: HTMLButtonElement | null) => {
    thumbnailRef.current = element
    bytesRef.current = element
  }, [thumbnailRef, bytesRef])
  const { thumbnail } = glimpse

  return (
    <button
      ref={ref}
      type="button"
      onClick={onOpen}
      title={name}
      aria-label={`Open ${name}`}
      className={cn(
        'relative size-22 shrink-0 cursor-pointer overflow-hidden rounded-2xl bg-kumo-base text-left',
        // Laid over what is shown, so a picture darkens on hover as a tile does.
        "after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:content-[''] after:transition-colors motion-reduce:after:transition-none hover:after:bg-kumo-contrast/8",
        // The ring is laid over what is shown, which would otherwise cover it.
        "before:pointer-events-none before:absolute before:inset-0 before:z-10 before:rounded-[inherit] before:ring-1 before:ring-kumo-line before:ring-inset before:content-['']",
      )}
    >
      {preview ? (
        <img src={preview} alt="" className="size-full object-cover" onError={() => setFailed(preview)} />
      ) : (
        <AttachmentTileFace name={name} kind={attachmentKind(file)} thumbnail={thumbnail} />
      )}
    </button>
  )
}
