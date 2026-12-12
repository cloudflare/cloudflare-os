/** Round steps for an axis: 1, 2, 2.5 and 5 of each power of ten. */
const STEPS = [1, 2, 2.5, 5, 10]

/**
 * Where an axis from zero puts its gridlines: at most about `count` round steps up to `max` or
 * just past it, so that the highest value is under the top line. Counts (`integer`) step by whole
 * numbers. With nothing to show the axis still has a step, so that the chart keeps its shape.
 */
export const niceTicks = (max: number, { count = 4, integer = false }: { count?: number; integer?: boolean } = {}): number[] => {
  const top = Number.isFinite(max) && max > 0 ? max : integer ? count : 1
  const rough = top / count
  const power = 10 ** Math.floor(Math.log10(rough))
  let step = (STEPS.find((each) => each * power >= rough) ?? 10) * power
  if (integer) step = Math.max(1, Math.ceil(step))
  const steps = Math.max(1, Math.ceil(top / step - 1e-9))
  // Rounded, so that 0.1 steps do not come out as 0.30000000000000004.
  return Array.from({ length: steps + 1 }, (_, index) => Number((index * step).toPrecision(12)))
}

/**
 * Which of `length` days an axis names, for room for `room` names: evenly spaced, counted back
 * from the last, which is always named, as it is today.
 */
export const labelledDays = (length: number, room: number): number[] => {
  if (length <= 0) return []
  const every = Math.max(1, Math.ceil(length / Math.max(1, room)))
  const named: number[] = []
  for (let index = length - 1; index >= 0; index -= every) named.unshift(index)
  return named
}

/** The day under a point `x` along a plot `width` wide that holds `length` days, each in a band of its own. */
export const dayAt = (x: number, width: number, length: number) =>
  length <= 0 || width <= 0 ? 0 : Math.min(length - 1, Math.max(0, Math.floor((x / width) * length)))

/** The day `key` moves to from `from`, of `length`, or none for a key that moves nothing. */
export const dayAfterKey = (key: string, from: number | undefined, length: number): number | undefined => {
  const last = length - 1
  if (key === 'Home') return 0
  if (key === 'End') return last
  if (key === 'ArrowLeft') return from === undefined ? last : Math.max(0, from - 1)
  if (key === 'ArrowRight') return from === undefined ? last : Math.min(last, from + 1)
  return undefined
}
