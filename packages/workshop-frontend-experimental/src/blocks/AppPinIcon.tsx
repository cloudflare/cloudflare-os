import type { FormatIconName } from '@/components/FormatIcon'
import { GadgetIcon } from '@/components/GadgetIcon'
import { gadgetLookOf } from '@/components/gadgetLook'
import type { GadgetLook } from '@/prefs/preferenceFields'

/**
 * An app's icon as the sidebar's pinned tiles draw it, as big as a workspace's there, and as it
 * is dragged to be pinned: its own picture (`look`), or else what it was made as (`icon`, its
 * format's glyph, as `gadgetLookOf` pictures it). `small` on the rail, as a workspace's is there.
 */
export const AppPinIcon = ({ icon, look, small = false }: { icon?: FormatIconName; look?: GadgetLook; small?: boolean }) => (
  <GadgetIcon {...gadgetLookOf(look, icon)} small={small} large={!small} />
)
