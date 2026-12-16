import { cn } from '@cloudflare/kumo/utils'
import type { GadgetLook } from '@/prefs/preferenceFields'
import { GADGET_GLYPHS } from './gadgetGlyphs'
import { WORKSPACE_COLORS } from './workspaceLook'

export type GadgetIconProps = GadgetLook & {
  /** The size for a button or collapsed sidebar rail (`22x21`). */
  small?: boolean
  /** The size for a pinned tile, card, or settings header (`36x33.75`). */
  large?: boolean
  /** Bare `16px` stroke glyph for inline text and chat focus lines, inheriting text colour. */
  inline?: boolean
  /** Bare stroke `<svg>` with no tile wrapper, for containers that already frame or size `[&>svg]`. */
  bare?: boolean
  /** Extra classes applied to the outer element (tile or bare `<svg>`). */
  className?: string
}

const STROKE_WIDTH = 1.5

/**
 * A gadget's mark: a `1.5`-stroke `24x24` outline glyph (custom LLM-generated paths when
 * `icon === 'custom'` and `custom` is present, else a Hugeicons preset) framed inside a rounded
 * `bg-kumo-base ring-1 ring-kumo-line` tile so gadgets stay visually distinct from solid
 * `WorkspaceIcon` silhouettes. `bare` and `inline` render the raw `<svg>` with no tile frame.
 */
export const GadgetIcon = ({ icon = 'app', color = 'contrast', custom, small, large, inline, bare, className }: GadgetIconProps) => {
  const palette = WORKSPACE_COLORS[color] ?? WORKSPACE_COLORS.contrast
  const coloredText = color === 'contrast' ? undefined : palette.text
  const isCustom = icon === 'custom' && custom !== undefined && custom.paths.length > 0
  const Preset = !isCustom && icon !== 'custom' && Object.hasOwn(GADGET_GLYPHS, icon) ? GADGET_GLYPHS[icon] : GADGET_GLYPHS.app

  const renderGlyph = (glyphClass: string, size?: number) =>
    isCustom ? (
      <svg
        width={size ?? '1em'}
        height={size ?? '1em'}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={STROKE_WIDTH}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={cn('shrink-0', glyphClass)}
      >
        {custom.paths.map((d, index) => <path key={index} d={d} />)}
      </svg>
    ) : (
      <Preset aria-hidden="true" size={size} className={cn('shrink-0', glyphClass)} />
    )

  if (inline) return renderGlyph(cn('size-4', className, coloredText), 16)
  if (bare) return renderGlyph(cn(className, coloredText))

  return (
    <span
      className={cn(
        'inline-grid shrink-0 place-items-center bg-kumo-base ring-1 ring-kumo-line',
        palette.text,
        small ? 'h-[21px] w-[22px] rounded-[7px]' : large ? 'h-[33.75px] w-9 rounded-[11px]' : 'h-[30px] w-8 rounded-[10px]',
        className,
      )}
    >
      {renderGlyph(small ? 'size-3.5' : large ? 'size-5' : 'size-[18px]')}
    </span>
  )
}
