import { cn } from '@cloudflare/kumo/utils'
import { Alert02Icon, SecurityWarningIcon } from '@/components/icons'

/**
 * Something to know before answering a card, set in it over a tint: a warning that what is asked
 * may carry sensitive data, or a caution about the request itself. Named by `id`, for the answer
 * it is about to be described by.
 */
export const CardNote = ({ id, tone, className, children }: { id: string; tone: 'warning' | 'caution'; className?: string; children: string }) => {
  const NoteIcon = tone === 'warning' ? SecurityWarningIcon : Alert02Icon
  return (
    <p id={id} role="note" className={cn('flex items-start gap-2 rounded-xl bg-kumo-warning-tint px-3 py-2 text-sm text-kumo-default', className)}>
      <NoteIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-kumo-warning" />
      {children}
    </p>
  )
}
