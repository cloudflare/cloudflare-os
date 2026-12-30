import { useCallback, useState } from 'react'
import { Alert02Icon, Cancel01Icon, RefreshCwIcon } from '@/components/icons'
import { Button, Tooltip } from '@gadgets/ui'
import { attachmentKind } from '@/files/attachmentKind'
import { previewFormat } from '@/files/previewFormat'
import { useImageUrl } from '@/hooks/useImageUrl'
import { AttachmentTileFace } from './AttachmentTileFace'
import { useFileThumbnail } from './file-preview/useFileThumbnail'
import type { ComposerAttachment } from './useComposerAttachments'

// A button on the tile: shown as the tile is pointed at or reached by keyboard, and always where
// there is nothing to point with.
const TILE_BUTTON = 'absolute top-1 size-6 bg-kumo-canvas transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 motion-reduce:transition-none [&>svg]:size-3'
const SHOWN_WHEN_POINTED_AT = '[@media(hover:hover)]:opacity-0'

/**
 * How far a file has got on its way up, along the foot of its tile: nothing while it waits to
 * start, then the part of it the workspace has taken. It says no part while there is none to
 * say: before it starts, and once all of it is handed over and the workspace has yet to say it
 * has it. Not Kumo's `Meter`, which is a labelled row of its own rather than a mark on a tile.
 */
const UploadProgress = ({ name, sent, size }: { name: string; sent: number | undefined; size: number }) => {
  const part = sent === undefined ? 0 : size > 0 ? Math.min(sent / size, 1) : 1
  const known = sent !== undefined && part < 1
  return (
    <span
      role="progressbar"
      aria-label={`Uploading ${name}`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={known ? Math.floor(part * 100) : undefined}
      data-waiting={!known || undefined}
      className="absolute inset-x-2 bottom-1.5 h-1 overflow-hidden rounded-full bg-kumo-fill data-waiting:animate-pulse motion-reduce:animate-none"
    >
      <span className="block h-full rounded-full bg-kumo-brand transition-[width] duration-200 motion-reduce:transition-none" style={{ width: `${part * 100}%` }} />
    </span>
  )
}

/**
 * A file about to be sent: its picture, or a glimpse of its first page, slide or sheet, drawn from
 * the file on this device. Where the draft's files are uploaded as they are added, it says how
 * far this one has got, taking it off calls that off, and one that did not get there says so
 * (and why, when pointed at) with the way to try it again, where that could help.
 */
export const ComposerAttachmentCard = ({ attachment, onRemove, onRetry }: {
  attachment: ComposerAttachment
  onRemove: () => void
  onRetry?: () => void
}) => {
  const { file, upload } = attachment
  const [previewFailed, setPreviewFailed] = useState(false)
  const previewUrl = useImageUrl(file, file)
  const name = file.name || 'Attached file'
  const failed = upload?.status === 'failed' ? upload : undefined
  const going = upload?.status === 'waiting' || upload?.status === 'uploading'
  const picture = previewUrl && !previewFailed
  const load = useCallback(async () => new Uint8Array(await file.arrayBuffer()), [file])
  const { ref, thumbnail } = useFileThumbnail<HTMLDivElement>(picture || failed ? undefined : previewFormat(file), load)

  return (
    <Tooltip content={failed ? failed.message : name}>
      <div ref={ref} className="group relative size-22 overflow-hidden rounded-2xl bg-kumo-base sm:size-26">
        {failed ? (
          <span className="flex h-full flex-col justify-between gap-2 p-3">
            <Alert02Icon aria-hidden="true" className="size-5 shrink-0 text-kumo-danger" />
            <span className="flex min-w-0 flex-col text-xs/4 font-medium">
              <span className="text-kumo-danger">{failed.final ? 'Can’t be sent' : 'Upload failed'}</span>
              <span className="truncate text-kumo-subtle">{name}</span>
              <span className="sr-only">{failed.message}</span>
            </span>
          </span>
        ) : picture ? (
          <img
            src={previewUrl}
            alt={name}
            className="size-full object-contain"
            onError={() => setPreviewFailed(true)}
          />
        ) : (
          <AttachmentTileFace name={name} kind={attachmentKind(file)} thumbnail={thumbnail} />
        )}
        {going && (
          <>
            {/* Quiet until it is there, under how far it has got. */}
            <span aria-hidden="true" className="absolute inset-0 bg-kumo-base/60" />
            <UploadProgress name={name} sent={upload?.status === 'uploading' ? upload.sent : undefined} size={file.size} />
          </>
        )}
        <span aria-hidden="true" className="pointer-events-none absolute inset-0 rounded-[inherit] ring-1 ring-kumo-line ring-inset" />
        {failed && !failed.final && onRetry && (
          <Button icon={<RefreshCwIcon weight="bold" />} aria-label={`Try uploading ${name} again`} onClick={onRetry} className={`${TILE_BUTTON} right-8`} />
        )}
        <Button
          icon={<Cancel01Icon weight="bold" />}
          aria-label={going ? `Cancel uploading ${name}` : `Remove ${name}`}
          onClick={onRemove}
          // What is to be done about one that did not get there is not left to be found.
          className={`${TILE_BUTTON} right-1 ${failed ? '' : SHOWN_WHEN_POINTED_AT}`}
        />
      </div>
    </Tooltip>
  )
}
