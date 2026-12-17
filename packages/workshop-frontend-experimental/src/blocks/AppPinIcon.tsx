import { cn } from '@cloudflare/kumo/utils'
import { FormatIcon, type FormatIconName } from '@/components/FormatIcon'

/**
 * An app's icon as the sidebar's pinned tiles draw it, as big as a workspace's there (`large`),
 * and as it is dragged to be pinned: what it was made as (`FormatIcon`), on a tile of its own.
 * `medium` on a compact tile and `small` on the rail, as a workspace's is on each.
 */
export const AppPinIcon = ({ icon, medium = false, small = false }: { icon?: FormatIconName; medium?: boolean; small?: boolean }) => (
  // As big as a workspace's icon (`WorkspaceIcon`), so that their titles line up.
  <span className={cn('grid place-items-center bg-kumo-base text-kumo-default ring-1 ring-kumo-line', small ? 'h-[21px] w-[22px] rounded-[7px]' : medium ? 'h-[30px] w-8 rounded-[10px]' : 'h-[33.75px] w-9 rounded-[11px]')}>
    <FormatIcon name={icon} className={small ? 'size-3.5' : medium ? 'size-[18px]' : 'size-5'} />
  </span>
)
