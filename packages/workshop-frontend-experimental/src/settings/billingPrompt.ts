import type { CloudflareAccountOption } from '@gadgets/workshop-shared/api'
import type { UsageState } from './useUsage'

// The one list with nothing in it, so that it is the same each time it is asked for.
const NONE: CloudflareAccountOption[] = []

/**
 * The accounts the user has to choose the one to bill from, as their usage says: only once they
 * have connected Cloudflare and it has more than one account, none of them chosen. Nothing until
 * the usage is read, where it could not be, and once one is chosen. A connection that has to
 * choose and lists no account gives an empty list, which is still asked about.
 */
export const accountsToChoose = (state: UsageState): CloudflareAccountOption[] | undefined => {
  if (state.status !== 'ready') return undefined
  const { connected, needsAccountSelection } = state.usage
  return connected && needsAccountSelection ? (state.accounts ?? NONE) : undefined
}

const holds = new Set<symbol>()
const listeners = new Set<() => void>()

/**
 * Holds the billing account prompt back while the same choice is asked for over the page already,
 * as the out-of-credits dialog does on its way on, until the returned function is called.
 */
export const holdBillingPrompt = () => {
  const hold = Symbol('hold')
  holds.add(hold)
  for (const listener of listeners) listener()
  return () => {
    if (holds.delete(hold)) for (const listener of listeners) listener()
  }
}

/** Whether the prompt is held back now. */
export const billingPromptHeld = () => holds.size > 0

/** Calls `onChange` each time the prompt is held back or let go. Returns the way to stop. */
export const subscribeBillingPromptHolds = (onChange: () => void) => {
  listeners.add(onChange)
  return () => {
    listeners.delete(onChange)
  }
}
