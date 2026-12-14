import type { Icon } from '@/components/icons'
import { MaskIcon } from '@/components/MaskIcon'

export type SettingsItemIconProps = {
  icon: Icon
  /** The item's own icon, as a tool's app has, drawn where it can be. */
  iconUrl?: string
  className?: string
}

/** What a way to the settings draws an item by: its own icon from its address where it has one, else its glyph. */
export const SettingsItemIcon = ({ icon: Glyph, iconUrl, className }: SettingsItemIconProps) => {
  const glyph = <Glyph aria-hidden="true" className={className} />
  return iconUrl ? <MaskIcon src={iconUrl} className={className} fallback={glyph} /> : glyph
}
