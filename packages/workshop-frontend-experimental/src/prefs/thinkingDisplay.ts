import { watched } from './watched'

/**
 * How a chat shows what the agent is doing (its thinking, the code it runs) and how each reply came
 * about: hidden behind the brain icon, collapsed to a quiet status line and named phases (default),
 * or each step expanded.
 */
export type ThinkingDisplay = 'hidden' | 'collapsed' | 'expanded'

// What was on or off before there were three: on is each step open, off each one line.
const parse = (value: unknown): ThinkingDisplay | undefined =>
  value === 'hidden' || value === 'collapsed' || value === 'expanded'
    ? value
    : typeof value === 'boolean' ? (value ? 'expanded' : 'collapsed') : undefined

const store = watched('workshop-app:live-work-open', parse, 'collapsed')

/**
 * How thinking is shown, for this device. A chat puts its own away or opens it by a click on the
 * status or the brain button without changing this.
 */
export const readThinkingDisplay = store.read
export const writeThinkingDisplay = store.write
export const subscribeThinkingDisplay = store.subscribe
