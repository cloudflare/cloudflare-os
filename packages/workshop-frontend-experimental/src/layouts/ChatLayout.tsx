import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { publishHeight } from '@gadgets/ui'

export type ChatLayoutProps = {
  header?: ReactNode
  /** At the far end of the header, such as the library's button (`LibraryPicker`). */
  headerEnd?: ReactNode
  /** Floating interactive cards stacked directly above the composer. */
  dock?: ReactNode
  composer: ReactNode
  /** The message list, which owns its scrolling. */
  children?: ReactNode
}

/**
 * A conversation screen: the messages scroll the full height, with the header, optional floating
 * interaction dock, and composer floating over them. Messages and composer share one centered
 * column, so wide screens keep a readable line length.
 */
export const ChatLayout = ({ header, headerEnd, dock, composer, children }: ChatLayoutProps) => {
  const rootRef = useRef<HTMLDivElement>(null)
  const feedRef = useRef<HTMLDivElement>(null)
  const headerRef = useRef<HTMLElement>(null)
  const dockRef = useRef<HTMLDivElement>(null)
  const composerRef = useRef<HTMLDivElement>(null)
  const hasHeader = Boolean(header) || Boolean(headerEnd)

  // The bars are out of flow, so their heights are measured to keep the messages clear of them.
  // Variables on the root/feed, not React state, so an animating composer or dock does not re-render
  // the chat. When a dock card sits above the composer, the feed ends inside the first card so
  // `.chat-fade` aligns to the first card the exact same way it normally aligns to the composer.
  useLayoutEffect(() => {
    const root = rootRef.current!
    const feed = feedRef.current!
    const dockEl = dockRef.current!
    const composerEl = composerRef.current!

    const syncBottom = () => {
      const composerH = composerEl.getBoundingClientRect().height
      const anchor = dockEl.querySelector<HTMLElement>('[data-dock-card]')
      const cardH = anchor ? Number.parseFloat(anchor.dataset.dockCard || '') : 0
      if (anchor && cardH > 0) {
        const below = Number.parseFloat(anchor.dataset.dockBelow || '0') || 0
        const above = Number.parseFloat(anchor.dataset.dockAbove || '0') || 0
        // The top of what the dock shows: its front card, and whatever is piled over that.
        const dockTop = composerH + below + cardH + above
        // The messages end just under the dock's top edge, not halfway down it as under the
        // composer: the dock is narrower than they are, and a pile narrower still towards its
        // top, so anything lower would show beside it.
        const inset = Math.min(cardH / 2, 12)
        feed.style.setProperty('--chat-bottom', `${dockTop - inset}px`)
        // Include the composer's 12px outer padding equivalent so `.chat-fade` starts 32px above
        // the dock's top, matching how it fades above the composer.
        feed.style.setProperty('--composer-half', `${inset + 12}px`)
      } else {
        const half = composerH / 2
        feed.style.setProperty('--chat-bottom', `${half}px`)
        feed.style.setProperty('--composer-half', `${half}px`)
      }
    }

    const stopChat = publishHeight(root, root, '--chat-height')
    const stopHeader = publishHeight(headerRef.current, root, '--header-height')
    const stopComposer = publishHeight(composerEl, root, '--composer-height')
    const ro = new ResizeObserver(syncBottom)
    ro.observe(composerEl)
    ro.observe(dockEl)
    const mo = new MutationObserver(syncBottom)
    mo.observe(dockEl, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-dock-card', 'data-dock-below', 'data-dock-above'],
    })
    syncBottom()
    return () => {
      stopChat()
      stopHeader()
      stopComposer()
      ro.disconnect()
      mo.disconnect()
    }
  }, [hasHeader])

  return (
    <div ref={rootRef} className="relative min-h-0 flex-1 overflow-hidden">
      {/* End halfway down the composer (or inside the first dock card while a dock is shown)
          so faded messages cannot reappear below it. */}
      <div ref={feedRef} className="absolute inset-x-0 top-0 bottom-[var(--chat-bottom,var(--composer-half,0px))]">
        {children}
      </div>
      {/* Full-pane overlay layer so an expanded dock can fade the conversation out behind the
          cards within this pane's bounds without touching the sidebar or side pane. */}
      <div className="pointer-events-none absolute inset-0 z-10 flex flex-col justify-end">
        <div ref={dockRef} className="mx-auto flex w-full max-w-4xl flex-col px-3 empty:hidden">{dock}</div>
        <div ref={composerRef} className="pointer-events-auto relative z-20 mx-auto w-full max-w-4xl px-3 py-3">{composer}</div>
      </div>
      {/* Only the bars' own content takes the pointer; the gaps around it let it through. The
          header starts clear of what the frame puts there (`--header-lead`), such as a back button. */}
      {hasHeader && (
        <header ref={headerRef} className="pointer-events-none absolute inset-x-0 top-0 z-20 flex gap-1.5 p-3 ps-[calc(0.75rem+var(--header-lead,0px))]">
          {header && <div className="pointer-events-auto min-w-0">{header}</div>}
          {headerEnd && <div className="pointer-events-auto ms-auto flex shrink-0">{headerEnd}</div>}
        </header>
      )}
    </div>
  )
}
