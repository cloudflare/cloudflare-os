import type { GadgetLook } from '@/prefs/preferenceFields'
import { IconLayers } from './IconLayers'
import { GADGET_SHAPES } from './gadgetShapes'

export type GadgetIconProps = GadgetLook & {
  /** The size for a button. */
  small?: boolean
  /** The size for a tile, such as one pinned to the sidebar: the same, an eighth larger. */
  large?: boolean
}

/**
 * A gadget's mark: a picture of what it is, an app's window until another `icon` is chosen, drawn
 * as a workspace's is (`WorkspaceIcon`) and in the same colours, with no letters.
 */
export const GadgetIcon = ({ icon = 'app', color = 'contrast', small, large }: GadgetIconProps) => (
  // A picture this build does not have, as a newer server may guess one, is drawn as an app.
  <IconLayers {...(GADGET_SHAPES[icon] ?? GADGET_SHAPES.app)} color={color} small={small} large={large} />
)
