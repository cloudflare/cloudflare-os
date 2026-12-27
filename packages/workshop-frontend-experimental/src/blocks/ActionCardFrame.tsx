import { ArrowUpRight01Icon } from '@/components/icons'
import { ActionCardFrame as SharedActionCardFrame, type ActionCardFrameProps } from '@gadgets/ui/action-card-frame'

export { actionCardDocument, type ActionCardFrameProps } from '@gadgets/ui/action-card-frame'

export type ResourceSidebarTileProps = {
  /** One-line summary of the change (e.g. "Replace text in tab Tab 1"). */
  headline: string
  /** Secondary label naming the document/item being previewed. */
  detail?: string
  /** Opens the resource preview beside the chat; absent renders a static non-interactive tile. */
  onOpen?: () => void
}

/**
 * Renders a gatekeeper-authored static HTML approval preview inside the shared Kumo-themed
 * sandboxed frame from `@gadgets/ui/action-card-frame`, clipped to the experimental card radius.
 */
export const ActionCardFrame = (props: ActionCardFrameProps) => (
  <div className="min-w-0 overflow-hidden rounded-[14px]">
    <SharedActionCardFrame {...props} />
  </div>
)

/**
 * Compact clickable summary tile inside an `ActionCard` for resources whose full live preview opens
 * beside the chat (`AsidePane` / `ConnectionPreview`), such as Google Docs, Sheets, and Slides.
 */
export const ResourceSidebarTile = ({ headline, detail, onOpen }: ResourceSidebarTileProps) => {
  const body = (
    <>
      <span
        aria-hidden="true"
        className="flex h-11 w-[34px] shrink-0 flex-col gap-[3px] rounded-[4px] bg-kumo-base px-[5px] py-1.5 ring-1 ring-inset ring-kumo-line"
      >
        <span className="block h-[2px] w-full rounded-full bg-kumo-subtle/40" />
        <span className="block h-[2px] w-4/5 rounded-full bg-kumo-success/75" />
        <span className="block h-[2px] w-full rounded-full bg-kumo-subtle/40" />
        <span className="block h-[2px] w-3/5 rounded-full bg-kumo-danger/70" />
        <span className="block h-[2px] w-full rounded-full bg-kumo-subtle/40" />
        <span className="block h-[2px] w-4/5 rounded-full bg-kumo-success/75" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-[13px]/4.5 text-kumo-subtle">
        <span className="truncate text-sm/5 font-medium text-kumo-default">{headline}</span>
        {detail && <span className="truncate">{detail}</span>}
      </span>
      {onOpen && (
        <ArrowUpRight01Icon
          aria-hidden="true"
          weight="bold"
          className="size-4 shrink-0 text-kumo-subtle group-hover:text-kumo-default"
        />
      )}
    </>
  )

  if (!onOpen) {
    return (
      <div className="flex items-center gap-2.5 rounded-[14px] bg-kumo-tint px-3 py-2.5">
        {body}
      </div>
    )
  }

  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex w-full cursor-pointer items-center gap-2.5 rounded-[14px] bg-kumo-tint px-3 py-2.5 text-left hover:bg-kumo-fill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
    >
      {body}
    </button>
  )
}
