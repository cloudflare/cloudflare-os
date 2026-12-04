import type { ReactNode } from 'react'
import { PlusSignIcon } from './icons'
import { cn } from '@cloudflare/kumo/utils'
import { Button, Tooltip } from '@gadgets/ui'

export type ConnectButtonProps = {
  /** The logos of the apps already connected, shown after the add control. */
  children?: ReactNode
  onConnect?: () => void
  /** The page it goes to is the one showing. */
  current?: boolean
  /** Number of expired connections needing reconnection. */
  expired?: number
  /** Tooltip summary of expired connections. */
  expiredTitle?: string
}

/** A pill with a round add control, followed by the logos of the apps already connected. */
export const ConnectButton = ({ children, onConnect, current, expired = 0, expiredTitle }: ConnectButtonProps) => {
  const button = (
    <Button
      aria-label={expired > 0 ? `Connect an app (${expired} ${expired === 1 ? 'connection needs' : 'connections need'} reconnection)` : 'Connect an app'}
      aria-current={current ? 'page' : undefined}
      onClick={onConnect}
      // With logos the add control sits flush in the left end; alone, Button's circle applies.
      className={cn(
        'aria-[current=page]:bg-kumo-tint',
        children && 'pr-(--control-pad) pl-[calc((var(--control-size)-1.75rem)/2)]',
      )}
      icon={
        <span className="grid size-7 place-items-center rounded-full bg-kumo-tint">
          <PlusSignIcon />
        </span>
      }
    >
      {children ? <span className="flex items-center gap-2">{children}</span> : undefined}
    </Button>
  )
  return (
    <span className="relative inline-flex">
      {expired > 0 && expiredTitle
        ? <Tooltip content={expiredTitle}>{button}</Tooltip>
        : button}
      {expired > 0 && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -top-0.5 -right-0.5 size-2.5 rounded-full bg-kumo-danger ring-2 ring-kumo-canvas"
        />
      )}
    </span>
  )
}
