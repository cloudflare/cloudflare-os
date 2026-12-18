import type { CSSProperties, ReactElement, ReactNode } from 'react'

/** What a row hands its caller to render as the row's main control (a link or a button). */
export type SidebarRowMainProps = {
  className: string
  style: CSSProperties
  children: ReactNode
}

/**
 * One line of the sidebar: indent, an optional 14px glyph, the title, then a trailing slot that
 * shows `trailing` (an age, a count) until the row is hovered or focused and `actions` then, and
 * last the status column, which every row reserves so marks line up.
 *
 * The main control is the caller's (a `Link` or a `button`, via `renderMain`); its `::after`
 * covers the whole row, so the row is one click target and its focus ring wraps the row. The
 * trailing slot sits above it, and only its actions take pointer events.
 */
const SidebarRow = ({ depth, leading, title, badge, trailing, actions, status, selected = false, renderMain }: {
  depth: number
  leading?: ReactNode
  /** The title text, or an editor in place of it while renaming. */
  title: ReactNode
  /** Drawn right after the title: another person's avatar. */
  badge?: ReactNode
  trailing?: ReactNode
  actions?: ReactNode
  status?: ReactNode
  selected?: boolean
  renderMain: (props: SidebarRowMainProps) => ReactElement
}) => (
  <div
    className={[
      'group/row relative flex h-7 shrink-0 items-center rounded-md text-[13px] leading-[18px]',
      selected
        ? 'bg-kumo-fill text-kumo-strong'
        : 'text-kumo-default hover:bg-kumo-tint has-[[data-popup-open]]:bg-kumo-tint',
    ].join(' ')}
  >
    {renderMain({
      className: [
        'flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-left outline-none',
        'after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-kumo-ring',
      ].join(' '),
      style: { paddingLeft: 8 + depth * 22 },
      children: (
        <>
          {leading !== undefined && (
            <span className="flex w-4 shrink-0 items-center justify-center text-kumo-subtle">{leading}</span>
          )}
          {typeof title === 'string' ? <span className="min-w-0 truncate">{title}</span> : title}
          {badge}
        </>
      ),
    })}
    <div className="pointer-events-none relative z-[1] flex h-full shrink-0 items-center gap-1.5 pr-2 pl-1.5">
      {/* Age and actions share one grid cell, so the slot is as wide as the wider of the two and
          showing the actions on hover never moves the title. */}
      <div className="grid items-center justify-items-end">
        {trailing !== undefined && (
          <span
            className={[
              'col-start-1 row-start-1 whitespace-nowrap text-[12px] tabular-nums text-kumo-inactive',
              actions ? 'group-hover/row:invisible group-focus-within/row:invisible group-has-[[data-popup-open]]/row:invisible' : '',
            ].join(' ')}
          >
            {trailing}
          </span>
        )}
        {actions && (
          <div
            className="pointer-events-auto invisible col-start-1 row-start-1 flex items-center gap-0.5 group-hover/row:visible group-focus-within/row:visible group-has-[[data-popup-open]]/row:visible"
          >
            {actions}
          </div>
        )}
      </div>
      <span className="flex w-2.5 shrink-0 items-center justify-center">{status}</span>
    </div>
  </div>
)

export default SidebarRow
