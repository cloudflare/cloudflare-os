import type { ReactNode } from 'react'
import { Tooltip } from '@gadgets/ui'

/** How a label with more to say about it looks: dotted under, as a hint is. */
export const HINTED = 'underline decoration-current/40 decoration-dotted underline-offset-4'

/** A label with a little more said about it on pointing or focus, dotted to show there is more. */
export const UsageHint = ({ hint, children }: { hint: string; children: ReactNode }) => (
  <Tooltip content={hint} delay={200}>
    <span tabIndex={0} className={`cursor-help rounded-sm ${HINTED} outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring`}>
      {children}
    </span>
  </Tooltip>
)
