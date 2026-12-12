import { cn } from '@cloudflare/kumo/utils'
import { TONE_BG, type ChartTone } from './chartTones'

export type SegmentBarProps = {
  /** The parts of a whole, in order, each as wide as its share of their sum. */
  segments: { id: string; value: number; tone: ChartTone }[]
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
          <span key={id} className={cn('h-full min-w-0.5', TONE_BG[tone])} style={{ flexGrow: value, flexBasis: 0 }} />
        ))}
      </span>
    </span>
  )
}
