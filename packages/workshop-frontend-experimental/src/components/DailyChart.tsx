import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { dayAfterKey, dayAt, labelledDays, niceTicks } from './chartScale'
import { TONE_BG as SWATCH, TONE_FILL as FILL, TONE_STROKE as STROKE, type ChartTone } from './chartTones'

export type { ChartTone } from './chartTones'

export type DailySeries = {
  label: string
  /** One value a day, in the order of the chart's days. */
  values: number[]
  tone: ChartTone
  /** Drawn dashed and thinner, as a line of context for the others rather than one to follow. */
  dashed?: boolean
}

export type DailyChartProps = {
  /** What the chart shows, for whatever reads it out: "Active people by day". */
  'aria-label': string
  /** Each day as its axis names it ("Dec 3"), oldest first. */
  days: string[]
  /** Each day as its readout names it ("Thu, Dec 3"). */
  dayNames: string[]
  /** Lines, of which the first is the main one, or bars, stacked where there are several, the first at the bottom. */
  series: DailySeries[]
  kind: 'line' | 'bar'
  /** A value as the readout says it. */
  formatValue: (value: number) => string
  /** A value as the axis says it, where that is shorter, given how far apart the ticks are so that every tick can be said alike. */
  formatTick?: (value: number, step: number) => string
  /** The values are counts, so the axis steps by whole numbers. */
  integer?: boolean
  /**
   * The first day anything was recorded on, where the window starts before it: the days before
   * are shaded and say so, rather than drawn as nothing.
   */
  firstKnown?: number
  /**
   * The last day is today, still under way: hatched or hollow, and said to be so far, under it
   * too; in these words where they are given, such as "so far, UTC" for a day that is not the
   * viewer's own.
   */
  partialLast?: boolean | string
  height?: number
}

// The plot's room: on the left for the axis's values, below for its days, and a line more under
// today's where it is so far.
const AXIS_WIDTH = 44
const AXIS_HEIGHT = 24
const SO_FAR_HEIGHT = 13
const TOP = 8
// How much room an axis name of a day needs.
const DAY_LABEL_ROOM = 64

/**
 * Values a day over a window, as lines or bars on light gridlines, with a legend over two or more
 * series. Pointing at a day, or moving to one with the arrow keys once it has the focus, shows its
 * values beside it. Whatever reads it out has a table of every day instead.
 */
export const DailyChart = ({ 'aria-label': label, days, dayNames, series, kind, formatValue, formatTick = formatValue, integer = false, firstKnown = 0, partialLast = false, height = 176 }: DailyChartProps) => {
  const frame = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [active, setActive] = useState<number>()
  const hatch = useId()

  useLayoutEffect(() => {
    const element = frame.current
    if (!element) return
    setWidth(element.clientWidth)
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const count = days.length
  // Stacked bars reach as high as each day's sum.
  const stacked = kind === 'bar' && series.length > 1
  const totals = days.map((_, index) => series.reduce((sum, { values }) => sum + (values[index] ?? 0), 0))
  const ticks = niceTicks(Math.max(0, ...(stacked ? totals : series.flatMap(({ values }) => values))), { integer })
  // Nothing in any recorded day: said over the plot, rather than drawn as a line along the bottom.
  const empty = count > firstKnown && totals.slice(firstKnown).every((total) => total === 0)
  const top = ticks.at(-1)!
  const plotWidth = Math.max(0, width - AXIS_WIDTH)
  const axisHeight = AXIS_HEIGHT + (partialLast ? SO_FAR_HEIGHT : 0)
  const plotHeight = height - axisHeight - TOP
  const band = count > 0 ? plotWidth / count : 0
  const xOf = (index: number) => AXIS_WIDTH + band * (index + 0.5)
  const yOf = (value: number) => TOP + plotHeight - (value / top) * plotHeight
  const named = labelledDays(count, Math.floor(plotWidth / DAY_LABEL_ROOM))

  const dayOfPointer = (event: PointerEvent<SVGRectElement>) => {
    const box = event.currentTarget.getBoundingClientRect()
    return dayAt(event.clientX - box.left, box.width, count)
  }
  // The day a finger came down on, until it is drawn off it: a tap that put the readout away does
  // not bring it back by trembling.
  const pressed = useRef<number>(undefined)
  const point = (event: PointerEvent<SVGRectElement>) => {
    const day = dayOfPointer(event)
    if (event.pointerType !== 'mouse') {
      if (day === pressed.current) return
      pressed.current = undefined
    }
    setActive(day)
  }
  // A tap shows a day until the next tap, which on the same day puts it away; a mouse shows the day
  // it is over.
  const press = (event: PointerEvent<SVGRectElement>) => {
    const day = dayOfPointer(event)
    pressed.current = day
    setActive(event.pointerType !== 'mouse' && day === active ? undefined : day)
  }
  const key = (event: KeyboardEvent) => {
    if (event.key === 'Escape') return setActive(undefined)
    const next = dayAfterKey(event.key, active, count)
    if (next === undefined) return
    event.preventDefault()
    setActive(next)
  }

  // Bars are as wide as a band less a gap, and no wider than reads as a bar.
  const barWidth = Math.max(1, Math.min(band - 2, 20))
  const readoutLeft = active === undefined ? 0 : xOf(active)
  const last = count - 1
  const soFar = typeof partialLast === 'string' ? partialLast : 'so far'
  const nameOf = (index: number) => (partialLast && index === last ? `${dayNames[index]}, ${soFar}` : dayNames[index])
  // The last day's names end at the plot's end rather than running past it, as they may be longer.
  const plotEnd = AXIS_WIDTH + plotWidth
  const unknown = active !== undefined && active < firstKnown
  const said = (values: number[], index: number) => (index < firstKnown ? 'Not recorded' : formatValue(values[index] ?? 0))
  const readout = active !== undefined && (
    <>
      <span className="block font-medium text-kumo-default">{nameOf(active)}</span>
      {unknown && <span className="text-kumo-subtle">Not recorded yet</span>}
      {!unknown && stacked && (
        <span className="flex items-center gap-1.5">
          <span className="text-kumo-subtle">Total</span>
          <span className="ms-auto ps-3 font-medium text-kumo-default tabular-nums">{formatValue(totals[active] ?? 0)}</span>
        </span>
      )}
      {!unknown && series.map(({ label: name, values, tone }) => (
        <span key={name} className="flex items-center gap-1.5">
          {series.length > 1 && <span aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', SWATCH[tone])} />}
          <span className="text-kumo-subtle">{name}</span>
          <span className="ms-auto ps-3 text-kumo-default tabular-nums">{said(values, active)}</span>
        </span>
      ))}
    </>
  )

  return (
    <div className="flex flex-col gap-3">
      {series.length > 1 && (
        <ul aria-hidden="true" className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-kumo-subtle">
          {series.map(({ label: name, tone, dashed }) => (
            <li key={name} className="flex items-center gap-1.5">
              {dashed
                ? (
                    <svg width="12" height="8" className={STROKE[tone]}>
                      <path d="M1,4H11" strokeWidth={2} strokeDasharray="3 2" />
                    </svg>
                  )
                : <span className={cn('size-2 rounded-full', SWATCH[tone])} />}
              {name}
            </li>
          ))}
        </ul>
      )}
      <div
        ref={frame}
        tabIndex={0}
        role="group"
        aria-roledescription="chart"
        aria-label={`${label}. Arrow keys read each day.`}
        onKeyDown={key}
        onBlur={() => setActive(undefined)}
        className="relative rounded-lg outline-none focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-solid focus-visible:[outline-color:-webkit-focus-ring-color]"
        style={{ height }}
      >
        {width > 0 && (
          <svg aria-hidden="true" width={width} height={height} className="block overflow-visible text-[11px] text-kumo-subtle">
            {/* Today's bar, still under way: in its colours, but hatched, which reads on either theme as fading would not. */}
            <defs>
              <pattern id={`${hatch}-lines`} width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                <rect width="4" height="4" fill="white" fillOpacity="0.3" />
                <rect width="2" height="4" fill="white" />
              </pattern>
              <mask id={`${hatch}-mask`} maskContentUnits="userSpaceOnUse">
                <rect x={0} y={0} width={width} height={height} fill={`url(#${hatch}-lines)`} />
              </mask>
            </defs>
            {ticks.map((tick) => (
              <g key={tick}>
                <line x1={AXIS_WIDTH} x2={width} y1={yOf(tick)} y2={yOf(tick)} className={tick === 0 ? 'stroke-kumo-contrast/20' : 'stroke-kumo-contrast/8'} shapeRendering="crispEdges" />
                <text x={AXIS_WIDTH - 8} y={yOf(tick)} dy="0.32em" textAnchor="end" fill="currentColor" className="tabular-nums">{formatTick(tick, ticks[1] ?? 1)}</text>
              </g>
            ))}
            {firstKnown > 0 && (
              <g>
                <rect x={AXIS_WIDTH} y={TOP} width={band * Math.min(firstKnown, count)} height={plotHeight} className="fill-kumo-contrast/4" />
                {band * firstKnown >= 96 && (
                  <text x={AXIS_WIDTH + (band * Math.min(firstKnown, count)) / 2} y={TOP + plotHeight / 2} dy="0.32em" textAnchor="middle" fill="currentColor">Not recorded yet</text>
                )}
              </g>
            )}
            {named.map((index) => (
              // Under its own bar or point, the last day's too, which has the same slot as every other.
              <text key={index} x={index === last ? plotEnd : xOf(index)} y={height - 6 - (partialLast ? SO_FAR_HEIGHT : 0)} textAnchor={index === last ? 'end' : 'middle'} fill="currentColor">
                {days[index]}
              </text>
            ))}
            {partialLast && count > 0 && <text x={plotEnd} y={height - 6} textAnchor="end" fill="currentColor">{soFar}</text>}
            {active !== undefined && kind === 'line' && (
              <line x1={xOf(active)} x2={xOf(active)} y1={TOP} y2={TOP + plotHeight} className="stroke-kumo-contrast/20" shapeRendering="crispEdges" />
            )}
            {empty && (
              <text x={AXIS_WIDTH + (band * (count + firstKnown)) / 2} y={TOP + plotHeight / 2} dy="0.32em" textAnchor="middle" fill="currentColor">Nothing in this time</text>
            )}
            {kind === 'bar' && days.map((_, index) => {
              if (index < firstKnown || (totals[index] ?? 0) <= 0) return null
              const x = xOf(index) - barWidth / 2
              // The one pointed at stands out; today's is hatched, as it is not over.
              const faded = active !== undefined && active !== index && 'opacity-40'
              const hatched = partialLast && index === last
              // Each series on the ones before it; the top one rounded at the top, standing on the rest.
              let base = 0
              const parts = series.map(({ values, tone }) => ({ from: base, to: (base += values[index] ?? 0), tone })).filter(({ from, to }) => to > from)
              return (
                <g key={index} mask={hatched ? `url(#${hatch}-mask)` : undefined} className={cn('transition-opacity duration-150 motion-reduce:transition-none', faded)}>
                  {parts.map(({ from, to, tone }, at) => {
                    const y = yOf(to)
                    const barHeight = yOf(from) - y
                    const r = at === parts.length - 1 ? Math.min(3, barWidth / 2, barHeight) : 0
                    return (
                      <path
                        key={tone + at}
                        d={`M${x},${y + barHeight}V${y + r}Q${x},${y} ${x + r},${y}H${x + barWidth - r}Q${x + barWidth},${y} ${x + barWidth},${y + r}V${y + barHeight}Z`}
                        className={FILL[tone]}
                      />
                    )
                  })}
                </g>
              )
            })}
            {kind === 'line' && !empty && series.map(({ label: name, values, tone, dashed }) => {
              // Today's step is dotted, and its point hollow, as it is not over.
              const whole = partialLast ? values.slice(0, last) : values
              const stroke = dashed ? 1.5 : 2
              return (
                <g key={name} className={STROKE[tone]}>
                  <path
                    d={whole.slice(firstKnown).map((value, index) => `${index === 0 ? 'M' : 'L'}${xOf(index + firstKnown)},${yOf(value)}`).join('')}
                    fill="none"
                    strokeWidth={stroke}
                    strokeLinejoin="round"
                    strokeLinecap={dashed ? 'butt' : 'round'}
                    strokeDasharray={dashed ? '4 3' : undefined}
                  />
                  {partialLast && last - 1 >= firstKnown && (
                    <>
                      <path d={`M${xOf(last - 1)},${yOf(values[last - 1] ?? 0)}L${xOf(last)},${yOf(values[last] ?? 0)}`} fill="none" strokeWidth={stroke} strokeLinecap="round" strokeDasharray="2 4" />
                      {active !== last && !dashed && <circle cx={xOf(last)} cy={yOf(values[last] ?? 0)} r={3} strokeWidth={1.5} className="fill-kumo-tint" />}
                    </>
                  )}
                </g>
              )
            })}
            {kind === 'line' && active !== undefined && !unknown && series.map(({ label: name, values, tone }) => (
              <circle key={name} cx={xOf(active)} cy={yOf(values[active] ?? 0)} r={4} strokeWidth={2} className={cn(FILL[tone], 'stroke-kumo-tint')} />
            ))}
            {/* What is pointed at: the whole plot, each day a band of it. */}
            <rect
              x={AXIS_WIDTH}
              y={TOP}
              width={plotWidth}
              height={plotHeight}
              fill="transparent"
              onPointerMove={point}
              onPointerDown={press}
              // A finger lifted leaves the day shown, and the readout stays until the next tap.
              onPointerLeave={(event) => event.pointerType === 'mouse' && setActive(undefined)}
              // A finger drawn sideways reads day after day; drawn up or down, it scrolls the page.
              className="touch-pan-y"
            />
          </svg>
        )}
        {readout && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-0 z-10 flex min-w-36 flex-col gap-0.5 rounded-lg bg-kumo-base px-2.5 py-1.5 text-xs/4 ring-1 ring-kumo-line"
            // Beside the day, on whichever side has the room.
            style={readoutLeft > width / 2 ? { right: width - readoutLeft + 12 } : { left: readoutLeft + 12 }}
          >
            {readout}
          </div>
        )}
        {/* The day moved to by key, read out. */}
        <p aria-live="polite" className="sr-only">
          {active !== undefined ? unknown ? `${dayNames[active]}: not recorded yet` : `${nameOf(active)}: ${series.map(({ label: name, values }) => `${name} ${said(values, active)}`).join(', ')}` : ''}
        </p>
      </div>
      {/* In a box of its own: a table's layout would keep it its full width, and the page would scroll sideways. */}
      <div className="sr-only">
      <table>
        <caption>{label}</caption>
        <thead>
          <tr>
            <th scope="col">Day</th>
            {series.map(({ label: name }) => <th key={name} scope="col">{name}</th>)}
          </tr>
        </thead>
        <tbody>
          {dayNames.map((day, index) => (
            <tr key={day}>
              <th scope="row">{nameOf(index)}</th>
              {series.map(({ label: name, values }) => <td key={name}>{said(values, index)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </div>
  )
}
