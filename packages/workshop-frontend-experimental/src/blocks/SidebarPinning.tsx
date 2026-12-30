import { DropdownMenu } from '@gadgets/ui'
import { PinIcon, PinOffIcon } from '@/components/icons'

/** Whether something listed is pinned to the sidebar, and the way to pin it there or unpin it. */
export type SidebarPinning = { pinned: boolean; onPinnedChange: (pinned: boolean) => void }

/** The item of a more menu that pins what it is of to the sidebar, or unpins it. */
export const SidebarPinItem = ({ pinned, onPinnedChange }: SidebarPinning) => (
  <DropdownMenu.Item icon={pinned ? PinOffIcon : PinIcon} onSelect={() => onPinnedChange(!pinned)}>
    {pinned ? 'Unpin from sidebar' : 'Pin to sidebar'}
  </DropdownMenu.Item>
)
