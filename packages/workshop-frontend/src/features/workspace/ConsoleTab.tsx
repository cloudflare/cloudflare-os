import { useLayoutEffect, useRef } from 'react'
import type { ConsoleLogEvent } from '@gadgets/workshop-shared/api'

/** One console line: what the gadget logged, on the server (its worker) or in the client (its UI). */
export type ConsoleEntry = ConsoleLogEvent & { source: 'server' | 'client' }

const LEVEL_CLASS: Record<ConsoleLogEvent['level'], string> = {
  debug: 'text-kumo-inactive',
  info: 'text-kumo-default',
  log: 'text-kumo-default',
  warn: 'text-kumo-warning',
  error: 'text-kumo-danger',
}

const formatPart = (part: unknown) => {
  if (typeof part === 'string') return part
  try {
    return JSON.stringify(part)
  } catch {
    return String(part)
  }
}

const formatTime = (timestamp: Date) =>
  new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })

// Within this distance of the bottom, the list follows new lines; scrolled further up, it stays.
const FOLLOW_THRESHOLD_PX = 24

/**
 * The project's gadget console, as a harness's terminal pane: every line logged since the page
 * opened, newest at the bottom, in monospace. Logs are not stored server-side, so nothing from
 * before is shown.
 */
const ConsoleTab = ({ entries }: { entries: readonly ConsoleEntry[] }) => {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const followRef = useRef(true)

  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (scroller && followRef.current) scroller.scrollTop = scroller.scrollHeight
  }, [entries])

  if (entries.length === 0) {
    return <p className="m-0 px-3 py-3 text-[13px] text-kumo-subtle">Nothing logged since this page opened.</p>
  }
  return (
    <div
      ref={scrollerRef}
      onScroll={e => {
        const el = e.currentTarget
        followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_THRESHOLD_PX
      }}
      role="log"
      aria-label="Console"
      className="h-full overflow-y-auto py-1.5 font-mono text-[12px] leading-[18px]"
    >
      {entries.map((entry, index) => (
        <div key={index} className={`flex gap-3 px-3 whitespace-pre-wrap break-words ${LEVEL_CLASS[entry.level]}`}>
          <span className="shrink-0 text-kumo-inactive">{formatTime(entry.timestamp)}</span>
          <span className="w-12 shrink-0 text-kumo-inactive">{entry.source}</span>
          <span className="min-w-0 flex-1">{entry.message.map(formatPart).join(' ')}</span>
        </div>
      ))}
    </div>
  )
}

export default ConsoleTab
