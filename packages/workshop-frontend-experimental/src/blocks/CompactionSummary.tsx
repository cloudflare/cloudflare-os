import { useEffect, useState } from 'react'
import { Button, Markdown } from '@gadgets/ui'
import { RedoIcon } from '@/components/icons'
import { ShimmerText } from '@/components/ShimmerText'
import { SmoothHeight } from '@/components/SmoothHeight'
import { useHandler } from '@/hooks/useHandler'
import { compactionNote } from './compactionNote'

export type CompactionSummaryProps = {
  /** Reads the summary, as Markdown. Rejects with why it could not be read. */
  load: () => Promise<string>
  /**
   * How many of the messages shown before it the compaction left in full (see `compactionNote`);
   * left out where that is not known.
   */
  kept?: number
}

type Read = { status: 'reading' } | { status: 'read'; summary: string } | { status: 'failed'; message: string }

/**
 * What a compaction left the agent to work from, for whoever opens its divider: read as it is
 * shown, then what it stands in for over the summary itself, on a quiet surface that scrolls
 * where the summary is long. One that could not be read says why, and is read again when asked.
 * Its room eases from the line that says it is being read to the summary.
 */
export const CompactionSummary = ({ load, kept }: CompactionSummaryProps) => {
  const [read, setRead] = useState<Read>({ status: 'reading' })
  // Bumped to read it again after a failure.
  const [attempt, setAttempt] = useState(0)
  const reader = useHandler(load)

  useEffect(() => {
    let current = true
    reader().then(
      (summary) => current && setRead({ status: 'read', summary }),
      (error: unknown) => current && setRead({ status: 'failed', message: error instanceof Error ? error.message : String(error) }),
    )
    return () => {
      current = false
    }
  }, [reader, attempt])

  const retry = () => {
    setRead({ status: 'reading' })
    setAttempt(attempt + 1)
  }

  return (
    <SmoothHeight>
      {read.status === 'read' ? (
        <section aria-label="Summary of the earlier conversation" className="flex flex-col gap-3 rounded-[21px] bg-kumo-tint px-5 py-4">
          <p className="text-sm text-kumo-subtle">{compactionNote(kept)}</p>
          {/* A keyboard user has to be able to scroll a long one to read it all. */}
          <div tabIndex={0} className="max-h-96 overflow-y-auto rounded-lg text-sm text-kumo-default outline-offset-4">
            <Markdown onTint>{read.summary}</Markdown>
          </div>
        </section>
      ) : read.status === 'failed' ? (
        <div className="flex flex-col items-center gap-2 text-center">
          <p role="alert" className="text-sm text-kumo-subtle">The summary couldn’t be read: {read.message}</p>
          <Button icon={RedoIcon} onClick={retry}>Try again</Button>
        </div>
      ) : (
        <p role="status" className="appears-late text-center text-sm text-kumo-subtle"><ShimmerText>Reading the summary…</ShimmerText></p>
      )}
    </SmoothHeight>
  )
}
