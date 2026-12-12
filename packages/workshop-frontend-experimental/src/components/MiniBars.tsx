import { useState, type KeyboardEvent, type PointerEvent } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { dayAfterKey, dayAt } from './chartScale'
import { TONE_FILL } from './chartTones'

export type MiniBarsProps = {
  /** What the bars show, for whatever reads them out: "Copies made of Notes, last 30 days". */
  'aria-label': string
  /** One value a bucket, oldest first. */
  values: number[]
  /** The value a full bar stands for, the same for every row it is compared with. */
  max: number
  /** Each bucket as the readout names it ("Dec 6 – 12"). */
  labels: string[]
  /** A value as the readout says it ("3 made"). */
  formatValue: (value: number) => string
  /** The last bucket is still under way: drawn fainter, and said to be so far. */
  partialLast?: boolean
  width?: number
  height?: number
}

/**
 * Values over a window as a row of tiny bars, on a scale shared with the rows beside it, so that
 * their heights compare. Pointing at a bar, or moving to one with the arrow keys once it has the
 * focus, says its value above it.
 */
export const MiniBars = ({ 'aria-label': label, values, max, labels, formatValue, partialLast = false, width = 96, height = 24 }: MiniBarsProps) => {
  const [active, setActive] = useState<number>()
  const count = values.length
  const band = count > 0 ? width / count : 0
  const barWidth = Math.max(1, band - 1.5)
  const last = count - 1
  const say = (index: number) => `${labels[index]}${partialLast && index === last ? ', so far' : ''}: ${formatValue(values[index] ?? 0)}`

  const point = (event: PointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect()
    setActive(dayAt(event.clientX - box.left, box.width, count))
  }
  const key = (event: KeyboardEvent) => {
    if (event.key === 'Escape') return setActive(undefined)
    const next = dayAfterKey(event.key, active, count)
    if (next === undefined) return
    event.preventDefault()
    setActive(next)
  }

  return (
    <span className="relative inline-block align-middle">
      <svg
        role="img"
        aria-label={label}
        tabIndex={0}
        width={width}
        height={height}
        onPointerMove={point}
        onPointerLeave={() => setActive(undefined)}
        onKeyDown={key}
        onBlur={() => setActive(undefined)}
        className="block rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring focus-visible:ring-offset-2"
      >
        <line x1={0} x2={width} y1={height - 0.5} y2={height - 0.5} strokeWidth={1} className="stroke-kumo-contrast/15" />
        {values.map((value, index) => {
          // Anything at all is at least a sliver, so that it does not read as none.
          const barHeight = max > 0 && value > 0 ? Math.max(1.5, (value / max) * (height - 1)) : 0
          return (
            <rect
              key={index}
              x={band * index + (band - barWidth) / 2}
              y={height - 1 - barHeight}
              width={barWidth}
              height={barHeight}
              rx={0.5}
              className={cn(
                TONE_FILL.strong, 'transition-opacity duration-150 motion-reduce:transition-none',
                active === undefined ? partialLast && index === last && 'opacity-45' : active !== index && 'opacity-35',
              )}
            />
          )
        })}
      </svg>
      {active !== undefined && (
        <span aria-hidden="true" className="pointer-events-none absolute end-0 bottom-full z-10 mb-1.5 rounded-md bg-kumo-base px-2 py-1 text-xs whitespace-nowrap text-kumo-default tabular-nums shadow-sm ring-1 ring-kumo-line">
          {say(active)}
        </span>
      )}
      <span aria-live="polite" className="sr-only">{active === undefined ? '' : say(active)}</span>
    </span>
  )
}
