import { useState } from 'react'
import { Collapsible } from '@cloudflare/kumo'
import { CaretRight, Notepad } from '@phosphor-icons/react'
import type { AiChatMessage } from '@gadgets/workshop-shared/api'

type MemoryRowProps = {
  /** The memory as the agent was given it. */
  memory: Extract<AiChatMessage, { type: 'memory' }>
  /** Whether the transcript above already shows this memory, so that this is a change to it. */
  changed: boolean
}

// As wide as its label, so that only the label answers a click.
const LINE = 'flex w-fit max-w-full items-center gap-3 px-1.5 py-1 text-[14px] leading-5 tracking-[-0.25px] text-kumo-subtle'

const countEntries = (count: number) =>
  count === 0 ? 'no entries' : count === 1 ? '1 entry' : `${count} entries`

/**
 * The transcript's line for a "memory" message: what the agent was given of the workspace
 * owner's Memory. The Workshop wrote it, not the person or the agent, so it reads as an event in
 * the chat rather than as a message, and opens to the list the agent has.
 */
export const MemoryRow = ({ memory, changed }: MemoryRowProps) => {
  const [open, setOpen] = useState(false)
  const icon = (
    <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center text-kumo-inactive" aria-hidden="true">
      <Notepad size={16} />
    </span>
  )

  if (memory.revision === undefined) {
    return (
      <div className={LINE}>
        {icon}
        <span className="min-w-0">Memory is no longer available to the agent</span>
      </div>
    )
  }

  const label = `${changed ? 'Memory changed' : 'Memory loaded'}: ${countEntries(memory.entries.length)}`
  if (memory.entries.length === 0) {
    return (
      <div className={LINE}>
        {icon}
        <span className="min-w-0">{label}</span>
      </div>
    )
  }

  return (
    <Collapsible.Root open={open} onOpenChange={setOpen}>
      <Collapsible.Trigger
        className={`${LINE} cursor-pointer rounded-md text-left outline-none transition-colors duration-150 ease-out hover:text-kumo-default focus-visible:text-kumo-default focus-visible:ring-2 focus-visible:ring-kumo-ring`}
      >
        {icon}
        <span className="min-w-0">{label}</span>
        <CaretRight
          size={11}
          weight="bold"
          aria-hidden="true"
          className={`flex-shrink-0 transition-transform duration-150 ease-out ${open ? 'rotate-90' : ''}`}
        />
      </Collapsible.Trigger>
      <Collapsible.Panel>
        <div className="themed-surface-inset mt-2 rounded-2xl border border-kumo-line/70 bg-kumo-elevated/45 p-3.5">
          <p className="m-0 mb-3 text-[12px] leading-[17px] text-kumo-subtle">
            The agent was given these notes from the workspace owner's Memory.
          </p>
          <ul className="m-0 list-none space-y-2.5 p-0">
            {memory.entries.map(entry => (
              <li key={entry.key} className="min-w-0">
                <p className="m-0 break-words text-[13px] leading-[19px] text-kumo-default">{entry.text}</p>
                {/* The UTC day, which is the day the agent is told. */}
                <p className="m-0 break-all font-mono text-[11px] leading-4 text-kumo-inactive">
                  {entry.key} · {entry.updated.toLocaleDateString(undefined, { timeZone: 'UTC' })}
                </p>
              </li>
            ))}
          </ul>
        </div>
      </Collapsible.Panel>
    </Collapsible.Root>
  )
}
