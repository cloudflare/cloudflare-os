import { useEffect, useRef, type ReactNode } from 'react'
import { CaretDown, CaretRight } from '@phosphor-icons/react'
import { useRailCardCollapsed } from './detailsRailPrefs'

/**
 * One card of the details rail: a small muted label that collapses it, then its rows. The caller
 * leaves out a card with nothing in it. Cards are separated by a hairline.
 */
const RailCard = ({ id, label, count, defaultCollapsed = false, revealSignal = 0, collapsedChildren, children }: {
  /** Stable across workspaces, for the remembered collapsed state. */
  id: string
  label: string
  /** Shown after the label while collapsed, so a closed card still says how much it holds. */
  count?: number
  /** Collapsed until the user first opens it, for a card that is rarely needed. */
  defaultCollapsed?: boolean
  /** Each change expands the card and scrolls it into view (the title bar's branch chip, say). */
  revealSignal?: number
  /** The rows still shown while the card is collapsed: what waits on the user. */
  collapsedChildren?: ReactNode
  children: ReactNode
}) => {
  const { collapsed, onCollapsedChange } = useRailCardCollapsed(id, defaultCollapsed)
  const Caret = collapsed ? CaretRight : CaretDown
  const ref = useRef<HTMLElement>(null)

  // The signal comes from outside the rail, as an event would; the card mounts with the rail, so
  // one already given on mount counts too.
  useEffect(() => {
    if (revealSignal === 0) return
    onCollapsedChange(false)
    ref.current?.scrollIntoView({ block: 'nearest' })
    // oxlint-disable-next-line exhaustive-deps -- only a new signal reveals the card.
  }, [revealSignal])

  return (
    <section ref={ref} className="border-b border-kumo-line px-2 pt-1.5 pb-2 last:border-b-0">
      <button
        type="button"
        onClick={() => onCollapsedChange(!collapsed)}
        aria-expanded={!collapsed}
        className="group/card flex h-7 w-full cursor-pointer items-center gap-1 rounded-md px-1.5 text-left text-[12px] font-medium text-kumo-inactive transition-colors hover:text-kumo-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
      >
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {collapsed && count !== undefined && <span className="tabular-nums">{count}</span>}
        <Caret size={10} className="shrink-0 opacity-0 group-hover/card:opacity-100 group-focus-visible/card:opacity-100" />
      </button>
      {collapsed
        ? collapsedChildren && <div className="flex flex-col">{collapsedChildren}</div>
        : <div className="flex flex-col">{children}</div>}
    </section>
  )
}

export default RailCard
