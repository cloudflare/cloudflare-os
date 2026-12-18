import { forwardRef, type ComponentProps, type ReactNode } from 'react'

type RailRowProps = Omit<ComponentProps<'button'>, 'title' | 'children'> & {
  leading?: ReactNode
  title: string
  /** Small marks right after the title: a draft, a running agent. */
  marks?: ReactNode
  /** The right-aligned value: a 7-character commit, a count. */
  trailing?: ReactNode
  /** The row is what the pane shows. */
  current?: boolean
}

/**
 * One 28px line of a rail card, opening something in the pane. Spreads the rest and forwards its
 * ref, so a context menu can use it as its trigger.
 */
const RailRow = forwardRef<HTMLButtonElement, RailRowProps>(
  ({ leading, title, marks, trailing, current = false, className, ...rest }, ref) => (
    <button
      ref={ref}
      type="button"
      title={title}
      aria-current={current ? 'true' : undefined}
      className={[
        'flex h-7 w-full min-w-0 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left text-[13px] leading-[18px] transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-ring',
        current
          ? 'bg-kumo-fill text-kumo-strong'
          : 'text-kumo-default hover:bg-kumo-tint data-[popup-open]:bg-kumo-tint',
        className ?? '',
      ].join(' ')}
      {...rest}
    >
      {leading !== undefined && (
        <span className="flex w-4 shrink-0 items-center justify-center text-kumo-subtle">{leading}</span>
      )}
      <span className="min-w-0 truncate">{title}</span>
      {marks}
      <span className="min-w-2 flex-1" />
      {trailing !== undefined && (
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-kumo-inactive">{trailing}</span>
      )}
    </button>
  ),
)
RailRow.displayName = 'RailRow'

export default RailRow
