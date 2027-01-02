import { useId, useState } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { ListGroup } from '@gadgets/ui'
import { ArrowRight01Icon } from '@/components/icons'
import { AutomationRow, type AutomationRowProps } from './AutomationRow'

export type AutomationGroupProps = {
  /** What its automations have in common: a workspace's name, On, Paused, a letter. */
  label: string
  rows: Array<{ key: string; row: AutomationRowProps }>
}

/**
 * One group of the Automations list under its heading, which is a button that folds the group away
 * and opens it again, so that a workspace with many does not bury the rest. The heading says how
 * many it has, folded or not. A group starts open, and is open again on another visit.
 */
export const AutomationGroup = ({ label, rows }: AutomationGroupProps) => {
  const [open, setOpen] = useState(true)
  const id = useId()
  return (
    <section className="flex flex-col gap-2">
      <h2 className="px-2 text-sm font-normal text-kumo-subtle">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={() => setOpen(!open)}
          className="flex max-w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 py-0.5 text-left hover:text-kumo-default"
        >
          <ArrowRight01Icon aria-hidden="true" className={cn('size-3 shrink-0 transition-transform duration-100 motion-reduce:transition-none', open && 'rotate-90')} />
          <span className="min-w-0 truncate">{label}</span>
          <span aria-hidden="true" className="shrink-0 tabular-nums">{rows.length}</span>
          <span className="sr-only">, {rows.length === 1 ? '1 automation' : `${rows.length} automations`}</span>
        </button>
      </h2>
      {open && (
        <div id={id}>
          <ListGroup label={label}>
            {rows.map(({ key, row }) => <AutomationRow key={key} {...row} />)}
          </ListGroup>
        </div>
      )}
    </section>
  )
}
