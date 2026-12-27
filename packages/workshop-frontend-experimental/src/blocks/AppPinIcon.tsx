import { cn } from '@cloudflare/kumo/utils'
import type { FormatIconName } from '@/components/FormatIcon'
import { GadgetIcon } from '@/components/GadgetIcon'
import { gadgetLookOf } from '@/components/gadgetLook'
import type { GadgetLook } from '@/prefs/preferenceFields'

/**
 * An app's icon as the sidebar's pinned tiles draw it, as big as a workspace's there (`large`),
 * and as it is dragged to be pinned: its own picture (`look`), or else what it was made as
 * (`icon`, its format's glyph, as `gadgetLookOf` pictures it), on a tile of its own. `small` on
 * the rail, as a workspace's is there.
 */
export const AppPinIcon = ({ icon, look, small = false }: { icon?: FormatIconName; look?: GadgetLook; small?: boolean }) => (
  // As big as a workspace's icon (`WorkspaceIcon`), so that their titles line up.
  <span className={cn('grid place-items-center bg-kumo-base text-kumo-default ring-1 ring-kumo-line', small ? 'h-[21px] w-[22px] rounded-[7px]' : 'h-[33.75px] w-9 rounded-[11px]')}>
    <GadgetIcon {...gadgetLookOf(look, icon)} className={small ? 'size-3.5' : 'size-5'} />
  </span>
)
