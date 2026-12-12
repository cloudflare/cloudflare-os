import { cn } from '@cloudflare/kumo/utils'

/** A segment's colour: one accent each, from Kumo's tokens, so it holds in light and dark. */
export type SegmentTone = 'info' | 'teal' | 'orange' | 'purple'

/** The background of each tone, for a legend's swatch to match. */
export const SEGMENT_SWATCH: Record<SegmentTone, string> = {
  info: 'bg-kumo-info',
  teal: 'bg-kumo-badge-teal',
  orange: 'bg-kumo-badge-orange',
  purple: 'bg-kumo-badge-purple',
}

export type SegmentBarProps = {
  /** The parts of a whole, in order, each as wide as its share of their sum. */
  segments: { id: string; value: number; tone: SegmentTone }[]
  /** As wide as this share of the row, for bars compared down a list; the whole row by default. */
  scale?: number
  className?: string
}

/**
 * A whole split into its parts, as one rounded bar of segments, a hairline between each. Drawn for
 * the eye alone, so whoever shows it says the shares in words too.
 */
export const SegmentBar = ({ segments, scale = 1, className }: SegmentBarProps) => {
  const total = segments.reduce((sum, { value }) => sum + value, 0)
  return (
    <span aria-hidden="true" className={cn('block h-2 overflow-hidden rounded-full bg-kumo-contrast/6', className)}>
      <span className="flex h-full gap-px" style={{ width: `${Math.max(0, Math.min(1, scale)) * 100}%` }}>
        {total > 0 && segments.filter(({ value }) => value > 0).map(({ id, value, tone }) => (
          <span key={id} className={cn('h-full min-w-0.5', SEGMENT_SWATCH[tone])} style={{ flexGrow: value, flexBasis: 0 }} />
        ))}
      </span>
    </span>
  )
}
