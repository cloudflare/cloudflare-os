import { cn } from '@cloudflare/kumo/utils'
import { DropdownMenu } from '@gadgets/ui'
import { PinIcon, PinOffIcon } from '@/components/icons'

/** Whether something listed is pinned to the sidebar, and the way to pin it there or unpin it. */
export type SidebarPinning = { pinned: boolean; onPinnedChange: (pinned: boolean) => void }

const PINNED = 'Pinned to sidebar'

/** The item of a more menu that pins what it is of to the sidebar, or unpins it. */
export const SidebarPinItem = ({ pinned, onPinnedChange }: SidebarPinning) => (
  <DropdownMenu.Item icon={pinned ? PinOffIcon : PinIcon} onSelect={() => onPinnedChange(!pinned)}>
    {pinned ? 'Unpin from sidebar' : 'Pin to sidebar'}
  </DropdownMenu.Item>
)

/**
 * The mark of something listed that is pinned to the sidebar, apart from whether it is starred in
 * the list: a small pin, which says so.
 */
export const SidebarPinMark = ({ className }: { className?: string }) => (
  <span role="img" aria-label={PINNED} title={PINNED} className={cn('flex shrink-0 text-kumo-subtle', className)}>
    <PinIcon aria-hidden="true" className="size-3.5" />
  </span>
)
