/**
 * How a count went over a window, at a glance: a line in the text's quieter colour, its last day
 * marked, from no count at the bottom to the highest at the top. Drawn for the eye alone, so
 * whoever shows it says what it shows in words too.
 */
export const Sparkline = ({ values, width = 64, height = 20 }: { values: number[]; width?: number; height?: number }) => {
  const max = Math.max(0, ...values)
  // Room for the line's width and the dot, so neither is cut at the edges.
  const pad = 2.5
  const xOf = (index: number) => (values.length > 1 ? pad + (index / (values.length - 1)) * (width - pad * 2) : width / 2)
  const yOf = (value: number) => (max > 0 ? height - pad - (value / max) * (height - pad * 2) : height - pad)
  const last = values.length - 1
  return (
    <svg aria-hidden="true" width={width} height={height} className="shrink-0 overflow-visible">
      <line x1={pad} x2={width - pad} y1={height - pad} y2={height - pad} strokeWidth={1} className="stroke-kumo-contrast/10" />
      {values.length > 0 && (
        <>
          <path
            d={values.map((value, index) => `${index === 0 ? 'M' : 'L'}${xOf(index)},${yOf(value)}`).join('')}
            fill="none"
            strokeWidth={1.5}
            strokeLinejoin="round"
            strokeLinecap="round"
            className="stroke-kumo-contrast/60"
          />
          <circle cx={xOf(last)} cy={yOf(values[last]!)} r={2} className="fill-kumo-contrast" />
        </>
      )}
    </svg>
  )
}
