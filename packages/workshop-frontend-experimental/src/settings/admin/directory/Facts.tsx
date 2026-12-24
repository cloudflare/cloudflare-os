import type { ReactNode } from 'react'

/**
 * What a row says under its title: each fact apart from the next, on as many lines as they
 * take, with whatever else is said there, such as a mark or a time.
 */
export const Facts = ({ facts = [], children }: { facts?: string[]; children?: ReactNode }) => (
  <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm wrap-anywhere text-kumo-subtle">
    {facts.map((fact) => <span key={fact}>{fact}</span>)}
    {children}
  </span>
)
