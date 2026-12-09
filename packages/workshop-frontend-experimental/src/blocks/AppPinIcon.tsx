import { FormatIcon, type FormatIconName } from '@/components/FormatIcon'

/**
 * An app's icon as the sidebar's pinned tiles draw it, as big as a workspace's there, and as it is
 * dragged to be pinned: what it was made as (`FormatIcon`), on a tile of its own.
 */
export const AppPinIcon = ({ icon }: { icon?: FormatIconName }) => (
  // As big as a workspace's icon (`WorkspaceIcon`), so that their titles line up.
  <span className="grid h-7.5 w-8 place-items-center rounded-[10px] bg-kumo-base text-kumo-default ring-1 ring-kumo-line">
    <FormatIcon name={icon} className="size-4.5" />
  </span>
)
