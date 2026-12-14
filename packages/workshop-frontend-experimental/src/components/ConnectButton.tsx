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
  /** Names of expired services needing reconnection. */
  expired?: string[]
}

export const expiredConnectionsSummary = (names: string[]): string => {
  const shown = names.slice(0, 3)
  const extra = names.length - shown.length
  const list = extra > 0 ? `${shown.join(', ')} +${extra} more` : shown.join(', ')
  return `${names.length === 1 ? '1 connection needs' : `${names.length} connections need`} reconnection: ${list}`
}

/** A pill with a round add control, followed by the logos of the apps already connected. */
export const ConnectButton = ({ children, onConnect, current, expired = [] }: ConnectButtonProps) => {
  const button = (
    <Button
      aria-label={expired.length > 0 ? `Connect an app (${expired.length} ${expired.length === 1 ? 'connection needs' : 'connections need'} reconnection)` : 'Connect an app'}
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
      <Tooltip content={expired.length > 0 ? expiredConnectionsSummary(expired) : 'Connect an app'}>{button}</Tooltip>
      {expired.length > 0 && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -top-0.5 -right-0.5 size-2.5 rounded-full bg-kumo-danger ring-2 ring-kumo-canvas"
        />
      )}
    </span>
  )
}
