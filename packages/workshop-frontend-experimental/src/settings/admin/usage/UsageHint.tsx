import type { ReactNode } from 'react'
import { Tooltip } from '@gadgets/ui'

/** A label with a little more said about it on pointing or focus, dotted to show there is more. */
export const UsageHint = ({ hint, children }: { hint: string; children: ReactNode }) => (
  <Tooltip content={hint} delay={200}>
    <span tabIndex={0} className="cursor-help rounded-sm underline decoration-kumo-line decoration-dotted underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring">
      {children}
    </span>
  </Tooltip>
)
