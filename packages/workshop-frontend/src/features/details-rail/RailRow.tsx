import { forwardRef, type ComponentProps, type ReactNode } from 'react'

type RailRowProps = Omit<ComponentProps<'button'>, 'title' | 'children'> & {
  leading?: ReactNode
  title: string
  /** The long form, shown as the row's tooltip; the title by default. */
  tooltip?: string
  /** Small marks right after the title: a draft, a running agent. */
  marks?: ReactNode
  /** The right-aligned value: a 7-character commit, a count. */
  trailing?: ReactNode
  /** A second, muted line, where one line can't say what the row is (a gatekeeper's binding names). */
  detail?: ReactNode
  /** A second action, shown over the trailing value on hover so nothing moves. */
  hoverAction?: ReactNode
  /** An always-visible control after the row, such as a switch. */
  control?: ReactNode
  /** The row is what the pane shows. */
  current?: boolean
}

/**
 * One 28px line of a rail card, opening something in the pane. Spreads the rest onto its button
 * and forwards the button's ref, so a context menu can use it as its trigger.
 */
const RailRow = forwardRef<HTMLButtonElement, RailRowProps>(
  ({ leading, title, tooltip, marks, trailing, detail, hoverAction, control, current = false, className, ...rest }, ref) => (
    <div className="group/row relative flex min-w-0 shrink-0 items-center gap-1">
      <button
        ref={ref}
        type="button"
        title={tooltip ?? title}
        aria-current={current ? 'true' : undefined}
        className={[
          'flex w-full min-w-0 flex-1 cursor-pointer flex-col justify-center rounded-md px-1.5 text-left text-[13px] leading-[18px] transition-colors',
          detail === undefined ? 'h-7' : 'py-1',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-ring',
          current
            ? 'bg-kumo-fill text-kumo-strong'
            : 'text-kumo-default hover:bg-kumo-tint data-[popup-open]:bg-kumo-tint',
          className ?? '',
        ].join(' ')}
        {...rest}
      >
        <span className="flex w-full min-w-0 items-center gap-1.5">
          {leading !== undefined && (
            <span className="flex w-4 shrink-0 items-center justify-center text-kumo-subtle">{leading}</span>
          )}
          <span className="min-w-0 truncate">{title}</span>
          {marks}
          <span className="min-w-2 flex-1" />
          {trailing !== undefined && trailing !== null && trailing !== false && (
            <span className="max-w-[45%] shrink-0 truncate font-mono text-[11px] tabular-nums text-kumo-inactive">{trailing}</span>
          )}
        </span>
        {detail !== undefined && (
          <span className={`block truncate text-[11px] leading-4 text-kumo-inactive ${leading !== undefined ? 'pl-[22px]' : ''}`}>
            {detail}
          </span>
        )}
      </button>
      {hoverAction !== undefined && (
        <span className="pointer-events-none absolute top-0.5 right-0.5 flex opacity-0 transition-opacity group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100">
          {hoverAction}
        </span>
      )}
      {control}
    </div>
  ),
)
RailRow.displayName = 'RailRow'

/** A small icon button for a row's `hoverAction`. */
export const RailRowAction = ({ label, onClick, children }: {
  label: string
  onClick: () => void
  children: ReactNode
}) => (
  <button
    type="button"
    aria-label={label}
    title={label}
    onClick={onClick}
    className="flex size-6 cursor-pointer items-center justify-center rounded-md bg-kumo-tint text-kumo-subtle transition-colors hover:bg-kumo-fill hover:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
  >
    {children}
  </button>
)

/** A rail line that states a fact and opens nothing: a chat's mode, a total. */
export const RailFact = ({ leading, title, tooltip, trailing, marks }: {
  leading?: ReactNode
  title: ReactNode
  tooltip?: string
  marks?: ReactNode
  trailing?: ReactNode
}) => (
  <div title={tooltip} className="flex h-7 min-w-0 shrink-0 items-center gap-1.5 px-1.5 text-[13px] leading-[18px] text-kumo-default">
    {leading !== undefined && (
      <span className="flex w-4 shrink-0 items-center justify-center text-kumo-subtle">{leading}</span>
    )}
    <span className="min-w-0 truncate">{title}</span>
    {marks}
    <span className="min-w-2 flex-1" />
    {trailing !== undefined && (
      <span className="shrink-0 font-mono text-[11px] tabular-nums text-kumo-inactive">{trailing}</span>
    )}
  </div>
)

/** A status dot, coloured only when something needs attention. */
export const RailDot = ({ tone, label }: { tone: 'warning' | 'danger' | 'quiet'; label?: string }) => (
  <span
    role={label ? 'img' : undefined}
    aria-label={label}
    aria-hidden={label ? undefined : true}
    className={`size-1.5 shrink-0 rounded-full ${
      tone === 'warning' ? 'bg-kumo-warning' : tone === 'danger' ? 'bg-kumo-danger' : 'bg-kumo-inactive'
    }`}
  />
)

export default RailRow
