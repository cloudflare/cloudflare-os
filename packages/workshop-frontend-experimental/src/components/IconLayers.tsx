import type { CSSProperties, ReactNode } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import type { IconColor } from '@/prefs/preferenceFields'
import { WORKSPACE_COLORS } from './workspaceLook'

/** What a workspace's or a gadget's icon is drawn from, in a box of 32 by 30. */
export type IconShape = {
  /** Its outlines, each drawn over the ones before it. */
  layers: string[]
  /**
   * How light each layer is, from 0, the darkest, to 1, the lightest, which what is on it is on.
   * Left out, they go evenly from 0 for the first layer to 1 for the last: lighter towards the
   * front.
   */
  shades?: number[]
  /** What is drawn on it as letters are. */
  marks?: string
}

export type IconLayersProps = IconShape & {
  color: IconColor
  /** The size for a button. */
  small?: boolean
  /** The size for a tile, such as one pinned to the sidebar: the same, an eighth larger. */
  large?: boolean
  /** The size for a line of text. */
  inline?: boolean
  /**
   * On a surface of the first colour itself, as a sent message's bubble is: there the first
   * colour is the surface's opposite, so that the icon is not lost on it.
   */
  onContrast?: boolean
  /** What else is on it, in the colour of its marks: a workspace's letters. */
  children?: ReactNode
}

// How much of the marks' colour is between the lightest layer and the darkest.
const FRONT_SHADE = 0.16

/**
 * An icon of the workspaces' kind: flat layers of one colour, told apart by a little of the
 * marks' colour over them, with its marks on the lightest. White marks lighten, so they are over
 * the layers a shape has as its lighter ones. The dark marks of a white icon (`contrast`, in
 * dark) would darken those, so there they are over the others.
 */
export const IconLayers = ({ layers, shades, marks, color, small, large, inline, onContrast, children }: IconLayersProps) => {
  // A colour this build does not have, as a newer server may guess one, is drawn as the first.
  const { fill } = WORKSPACE_COLORS[color] ?? WORKSPACE_COLORS.contrast
  // Light with dark marks in both themes, as the first colour is in dark anyway.
  const flipped = onContrast && color === 'contrast'
  return (
    <svg
      width={inline ? 16 : small ? 22 : large ? 36 : 32}
      height={inline ? 15 : small ? 20.625 : large ? 33.75 : 30}
      viewBox="0 0 32 30"
      fill="none"
      aria-hidden="true"
      className={cn('shrink-0', flipped ? 'text-kumo-contrast dark:text-kumo-inverse' : color === 'contrast' ? 'text-kumo-inverse' : 'text-(--color-workspace-ink)')}
    >
      {layers.map((layer, index) => {
        // One layer alone is the darkest.
        const shade = shades?.[index] ?? (layers.length > 1 ? index / (layers.length - 1) : 0)
        return (
          <g key={layer}>
            <path d={layer} className={flipped ? 'fill-kumo-base dark:fill-kumo-contrast' : fill} />
            <path
              d={layer}
              fill="currentColor"
              style={{ '--shade': FRONT_SHADE * shade, '--shade-behind': FRONT_SHADE * (1 - shade) } as CSSProperties}
              className={flipped ? '[fill-opacity:var(--shade-behind)]' : cn('[fill-opacity:var(--shade)]', color === 'contrast' && 'dark:[fill-opacity:var(--shade-behind)]')}
            />
          </g>
        )
      })}
      {marks && <path d={marks} fill="currentColor" />}
      {children}
    </svg>
  )
}
