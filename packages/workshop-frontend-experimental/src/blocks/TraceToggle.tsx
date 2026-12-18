import { cn } from '@cloudflare/kumo/utils'
import { ArrowDown01Icon } from '@/components/icons'
import './TraceToggle.css'

export type TraceToggleProps = {
  /** Concise summary sentence describing the trace, e.g. "Read layout.tsx and wrote content.md". */
  label: string
  /** Whether the trace content beneath this header is currently expanded. */
  open: boolean
  onToggle: () => void
  /** ID of the collapsible trace region controlled by this button. */
  controls: string
  /** True when a single-step trace has no extra detail to open; draws as a quiet static line. */
  disabled?: boolean
  /** Play a standalone fade-and-glide entrance (used in `LiveTurn` when replacing the exiting mascot). */
  animate?: boolean
  /** Suppresses `[data-arriving]` fade when handing over smoothly from live work. */
  quiet?: boolean
}

/**
 * Compact expand/collapse summary header for an assistant reply's trace. Replaces the live mascot
 * status row once work finishes and stays identical above committed replies in history.
 */
export const TraceToggle = ({ label, open, onToggle, controls, disabled, animate, quiet }: TraceToggleProps) => {
  const entrance = animate ? 'trace-toggle-enter' : !quiet && 'arrives-inline'

  if (disabled) {
    return (
      <div
        className={cn(
          entrance,
          'flex min-h-8 max-w-full items-center ps-3 pe-2.5 text-sm/5 font-medium text-kumo-subtle',
        )}
      >
        {/* Wrapped, not cut short: with nothing to open, this is all that names what the step did. */}
        <span className="min-w-0 wrap-anywhere">{label}</span>
      </div>
    )
  }

  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={controls}
      onClick={onToggle}
      className={cn(
        entrance,
        'group flex min-h-8 max-w-full cursor-pointer items-center gap-1.5 rounded-xl ps-3 pe-2.5 text-left text-sm/5 font-medium text-kumo-subtle transition-colors hover:text-kumo-default focus-visible:ring-2 focus-visible:ring-kumo-focus focus-visible:outline-none',
      )}
    >
      <span className="truncate">{label}</span>
      <ArrowDown01Icon
        aria-hidden="true"
        weight="bold"
        className={cn(
          'size-3 shrink-0 transition-transform duration-200 motion-reduce:transition-none',
          open && 'rotate-180',
        )}
      />
    </button>
  )
}
