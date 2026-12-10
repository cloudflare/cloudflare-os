import { AlertCircleIcon, FlashIcon, RedoIcon } from '@/components/icons'
import { cn } from '@cloudflare/kumo/utils'
import { Button } from '@gadgets/ui'
import { usePending, type ActionResult } from './usePending'

export type ErrorMessageProps = {
  children: string
  /**
   * `usageLimit` is not a failure to retry: the account ran out of credits. Nor is `storageFull`,
   * a turn refused because the workspace's storage is full, which running it again cannot change:
   * what there is to do instead is said under it.
   */
  variant?: 'error' | 'usageLimit' | 'storageFull'
  /** Run the turn again. Offered on an error. */
  onRetry?: () => ActionResult
  /** Get more credits and carry on. Offered when the limit was reached. */
  onContinue?: () => ActionResult
}

/** A turn that ended badly, and the way forward when there is one. */
export const ErrorMessage = ({ children, variant = 'error', onRetry, onContinue }: ErrorMessageProps) => {
  const [pending, run] = usePending()
  const limit = variant === 'usageLimit'
  const StateIcon = limit ? FlashIcon : AlertCircleIcon

  return (
    <div className="flex flex-col items-start gap-2">
      <div
        className={cn(
          'flex max-w-[min(70%,65ch)] items-start gap-2 rounded-[21px] px-5 py-[11px] text-base/5 break-words',
          limit ? 'bg-kumo-warning-tint text-kumo-default' : 'bg-kumo-danger-tint text-kumo-danger',
        )}
      >
        <StateIcon aria-hidden="true" className={cn('size-5 shrink-0', limit && 'text-kumo-warning')} />
        <span className="min-w-0">{children}</span>
      </div>
      {variant === 'storageFull'
        // Nothing frees a workspace's storage yet, so the way on is another workspace.
        ? <p className="max-w-[min(70%,65ch)] px-2 text-sm text-kumo-subtle">Trying again won’t help: nothing frees a workspace’s storage yet. To keep working, start a chat in another workspace.</p>
        : limit
          ? onContinue && <Button variant="primary" icon={FlashIcon} disabled={pending} onClick={() => run(onContinue)}>Continue</Button>
          : onRetry && <Button icon={RedoIcon} disabled={pending} onClick={() => run(onRetry)}>Retry</Button>}
    </div>
  )
}
