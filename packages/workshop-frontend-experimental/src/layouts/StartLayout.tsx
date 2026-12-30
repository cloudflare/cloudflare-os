import type { ReactNode } from 'react'

export type StartLayoutProps = {
  header?: ReactNode
  /** At the far end of the header, as a conversation's has it (`ChatLayout`). */
  headerEnd?: ReactNode
  /** What is started from, in the middle of the page, such as a greeting over the composer. */
  children: ReactNode
}

/**
 * A page to start from nothing: what is started from in the middle, with the header floating over
 * the page as a conversation's does (`ChatLayout`), so that it stays put as the start becomes one.
 */
export const StartLayout = ({ header, headerEnd, children }: StartLayoutProps) => (
  <div className="relative flex min-h-0 flex-1 flex-col">
    {children}
    {/* Only the header's own content takes the pointer. It starts clear of what the frame puts
        there (`--header-lead`), such as a back button. */}
    {(header || headerEnd) && (
      <header className="pointer-events-none absolute inset-x-0 top-0 z-10 flex gap-1.5 p-3 ps-[calc(0.75rem+var(--header-lead,0px))]">
        {header && <div className="pointer-events-auto min-w-0">{header}</div>}
        {headerEnd && <div className="pointer-events-auto ms-auto flex shrink-0">{headerEnd}</div>}
      </header>
    )}
  </div>
)
