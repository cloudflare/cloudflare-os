/**
 * The colours a chart draws its series in: one accent each, from Kumo's tokens where it has one,
 * each a step lighter in the dark theme so that it reads on a dark surface. `strong` is the text's
 * own colour, and `accent` the app's, for the series a chart is mostly about, which should not look
 * switched off. `accentMid`, `accentLow` and `track` fade the accent to the empty track, as a ramp
 * from most to least.
 */
export type ChartTone = 'strong' | 'accent' | 'accentMid' | 'accentLow' | 'track' | 'green' | 'blue' | 'teal' | 'purple' | 'orange' | 'pink' | 'neutral' | 'soft' | 'faint'

/** Each tone as a line. */
export const TONE_STROKE: Record<ChartTone, string> = {
  strong: 'stroke-kumo-contrast/85',
  accent: 'stroke-kumo-brand',
  accentMid: 'stroke-kumo-brand/60',
  accentLow: 'stroke-kumo-brand/30',
  track: 'stroke-kumo-contrast/8',
  green: 'stroke-kumo-badge-green dark:stroke-[oklch(72%_0.17_150)]',
  blue: 'stroke-kumo-info dark:stroke-[oklch(70%_0.17_258)]',
  teal: 'stroke-kumo-badge-teal dark:stroke-[oklch(70%_0.11_185)]',
  purple: 'stroke-kumo-badge-purple dark:stroke-[oklch(72%_0.19_303)]',
  orange: 'stroke-kumo-badge-orange',
  pink: 'stroke-[oklch(62%_0.2_355)] dark:stroke-[oklch(72%_0.17_355)]',
  neutral: 'stroke-kumo-contrast/40',
  soft: 'stroke-kumo-contrast/22',
  faint: 'stroke-kumo-contrast/10',
}

/** Each tone as a filled shape, such as a bar. */
export const TONE_FILL: Record<ChartTone, string> = {
  strong: 'fill-kumo-contrast/75',
  accent: 'fill-kumo-brand',
  accentMid: 'fill-kumo-brand/60',
  accentLow: 'fill-kumo-brand/30',
  track: 'fill-kumo-contrast/8',
  green: 'fill-kumo-badge-green dark:fill-[oklch(72%_0.17_150)]',
  blue: 'fill-kumo-info dark:fill-[oklch(70%_0.17_258)]',
  teal: 'fill-kumo-badge-teal dark:fill-[oklch(70%_0.11_185)]',
  purple: 'fill-kumo-badge-purple dark:fill-[oklch(72%_0.19_303)]',
  orange: 'fill-kumo-badge-orange',
  pink: 'fill-[oklch(62%_0.2_355)] dark:fill-[oklch(72%_0.17_355)]',
  neutral: 'fill-kumo-contrast/40',
  soft: 'fill-kumo-contrast/22',
  faint: 'fill-kumo-contrast/10',
}

/** Each tone as a background, for a legend's swatch or a segment of a bar. */
export const TONE_BG: Record<ChartTone, string> = {
  strong: 'bg-kumo-contrast/75',
  accent: 'bg-kumo-brand',
  accentMid: 'bg-kumo-brand/60',
  accentLow: 'bg-kumo-brand/30',
  track: 'bg-kumo-contrast/8',
  green: 'bg-kumo-badge-green dark:bg-[oklch(72%_0.17_150)]',
  blue: 'bg-kumo-info dark:bg-[oklch(70%_0.17_258)]',
  teal: 'bg-kumo-badge-teal dark:bg-[oklch(70%_0.11_185)]',
  purple: 'bg-kumo-badge-purple dark:bg-[oklch(72%_0.19_303)]',
  orange: 'bg-kumo-badge-orange',
  pink: 'bg-[oklch(62%_0.2_355)] dark:bg-[oklch(72%_0.17_355)]',
  neutral: 'bg-kumo-contrast/40',
  soft: 'bg-kumo-contrast/22',
  faint: 'bg-kumo-contrast/10',
}
