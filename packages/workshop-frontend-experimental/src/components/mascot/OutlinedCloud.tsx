import { useId } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { cloudLobes } from './shapes'

// The cloud's bounds, with room round it for its outline.
const BOX = { x: -3, y: -3, width: 70.3, height: 61.8 }
// How wide the outline is, of which the half outside the cloud shows, and how it is dashed.
const LINE = 9
const DASH = '8 6'

const lobes = cloudLobes.map(({ x, y, radius }) => <circle key={`${x}:${y}`} cx={x} cy={y} r={radius} />)

/**
 * The mascot's cloud as a dashed outline with a plus in it: a place where one could be, which is
 * the way to add one. In the colour of its text, so quiet by default. Sized by its `className`.
 */
export const OutlinedCloud = ({ className }: { className?: string }) => {
  const outline = useId()
  return (
    <svg viewBox={`${BOX.x} ${BOX.y} ${BOX.width} ${BOX.height}`} fill="none" aria-hidden="true" className={cn('shrink-0 text-kumo-subtle', className)}>
      <defs>
        {/* Each circle's edge, dashed, with what falls inside the cloud covered by the cloud. */}
        <mask id={outline}>
          <rect {...BOX} fill="black" />
          <g stroke="white" strokeWidth={LINE} strokeDasharray={DASH}>{lobes}</g>
          <g fill="black">{lobes}</g>
        </mask>
      </defs>
      <rect {...BOX} mask={`url(#${outline})`} fill="currentColor" />
      <path d="M32 18v22M21 29h22" stroke="currentColor" strokeWidth={5} strokeLinecap="round" />
    </svg>
  )
}
