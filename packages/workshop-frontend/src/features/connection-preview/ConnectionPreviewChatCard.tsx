import { ArrowUpRight, FileText } from '@phosphor-icons/react'
import type { ConnectionPreview } from './connectionPreview'

type ConnectionPreviewChatCardProps = {
  preview: ConnectionPreview
  /** Whether the chat has changes to it waiting, which the preview shows. */
  hasPending: boolean
  onOpen: () => void
}

/**
 * A preview the chat's work on a connection offers, drawn in the transcript as a created gadget's
 * card is: opened only when it is clicked.
 */
export const ConnectionPreviewChatCard = ({ preview, hasPending, onOpen }: ConnectionPreviewChatCardProps) => (
  <div className="relative w-full max-w-[440px]">
    <button
      type="button"
      onClick={onOpen}
      className="group flex w-full cursor-pointer items-stretch overflow-hidden rounded-2xl border border-kumo-line bg-kumo-base text-left shadow-xs transition-all duration-150 ease-out hover:-translate-y-px hover:shadow-md"
    >
      <span
        className="relative grid w-[88px] flex-shrink-0 place-items-center overflow-hidden border-r border-kumo-line bg-kumo-tint/40"
        aria-hidden="true"
      >
        <span className="absolute inset-0 bg-gradient-to-br from-kumo-brand/[0.08] via-transparent to-transparent" />
        {preview.iconUrl
          ? <img src={preview.iconUrl} alt="" className="relative size-7" />
          : <FileText size={28} weight="regular" className="relative text-kumo-subtle" />}
      </span>
      <span className="flex min-w-0 flex-1 items-center gap-2 px-3.5 py-3 pr-10">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[14px] font-medium tracking-[-0.2px] text-kumo-default">
            {preview.title}
          </span>
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[12px] text-kumo-subtle">
            {hasPending && (
              <span className="flex-shrink-0 rounded-full bg-kumo-fill px-1.5 py-0.5 text-[10px] font-medium leading-none">
                Pending
              </span>
            )}
            <span className="truncate">
              {`${preview.connectionTitle ?? 'Preview'} · ${hasPending ? 'Click to preview changes' : 'Click to open preview'}`}
            </span>
          </span>
        </span>
        <span className="grid h-7 w-7 flex-shrink-0 place-items-center rounded-full text-kumo-inactive transition-all duration-150 group-hover:bg-kumo-tint group-hover:text-kumo-default">
          <ArrowUpRight size={15} weight="bold" />
        </span>
      </span>
    </button>
  </div>
)
