/**
 * How long a workspace's notifications can be muted for, in the order a menu offers them: for a
 * while, after which they come back by themselves, or until they are turned back on.
 */
export const MUTE_DURATIONS = [
  { id: 'hour', label: 'For 1 hour' },
  { id: '3-hours', label: 'For 3 hours' },
  { id: 'today', label: 'Until end of day' },
  { id: 'day', label: 'For 1 day' },
  { id: '3-days', label: 'For 3 days' },
  { id: 'indefinite', label: 'Until I turn it back on' },
] as const

/** One of the lengths of time a workspace can be muted for. */
export type MuteDuration = (typeof MUTE_DURATIONS)[number]['id']
