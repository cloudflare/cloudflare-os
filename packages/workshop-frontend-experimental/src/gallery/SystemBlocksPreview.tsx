import type { ReactNode } from 'react'
import { CompactionSummary } from '@/blocks/CompactionSummary'
import { ErrorMessage } from '@/blocks/ErrorMessage'
import { FeedDivider } from '@/blocks/FeedDivider'
import { StorageNotice } from '@/blocks/StorageNotice'
import { SystemRow } from '@/blocks/SystemRow'
import { storageNotice } from '@/workspaces/workspaceStorage'
import { ConnectionIslandPreview } from './ConnectionIslandPreview'
import { useOpen, useReport } from './previewState'
import { Section } from './Section'

const Column = ({ children }: { children: ReactNode }) => <div className="flex w-full flex-col gap-2">{children}</div>

// A workspace as it fills: past where it starts to say, past where large files are refused, and
// past where agents no longer run.
const STORED = [7_440_000_000, 8_210_000_000, 9_640_000_000]

const SUMMARY =
  '## What was asked\n\n' +
  'A dashboard of the platform board’s tickets, by week, with the trend against the quarter before.\n\n' +
  '## Where it stands\n\n' +
  '- The chart covers **twelve weeks** and reads 148 tickets through the Jira connection.\n' +
  '- `src/trend.ts` works out the week-on-week change.\n\n' +
  '## Still to do\n\n' +
  'Add the comparison with last quarter, which needs the board’s archive.'

// The ways a compaction's summary is read: at once, after a moment, never, and not at all.
const later = <T,>(value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), 900))
const SUMMARY_READS = {
  read: () => Promise.resolve(SUMMARY),
  slow: () => later(SUMMARY),
  reading: () => new Promise<string>(() => {}),
  failed: () => later(undefined).then(() => Promise.reject(new Error('The workspace can’t be reached right now.'))),
}

/** The quiet rows for what nobody said, the ways a turn can fail, and what is said while the connection is made again. */
export const SystemBlocksPreview = () => {
  const { report, after } = useReport()
  const storage = useOpen(['9640000000'])
  const summaries = useOpen(['read', 'reading', 'failed'])

  return (
    <>
      <Section title="SystemRow, FeedDivider (the context compacted, and what people did to the changes)">
        <Column>
          <SystemRow icon="code" detail={'{ key: "PLAT-230" }'}>onTicket() with env.TICKETS</SystemRow>
          <SystemRow icon="info">A message this version can’t show</SystemRow>
          <FeedDivider kind="compaction">Context compacted</FeedDivider>
          <FeedDivider kind="changes">You kept changes to “Tip Jar”</FeedDivider>
          <FeedDivider kind="merge">Grace Hopper applied changes</FeedDivider>
          <FeedDivider kind="revert">Grace Hopper discarded changes</FeedDivider>
        </Column>
      </Section>
      <Section title="FeedDivider, CompactionSummary (a compaction that opens to the summary the agent is left with: shut, open at the cut, open under /compact while it is read, and one that could not be read)">
        <Column>
          <FeedDivider kind="compaction" details={{ ...summaries.of('slow'), content: <CompactionSummary load={SUMMARY_READS.slow} kept={0} /> }}>Context compacted</FeedDivider>
          <FeedDivider kind="compaction" details={{ ...summaries.of('read'), content: <CompactionSummary load={SUMMARY_READS.read} kept={0} /> }}>Context compacted</FeedDivider>
          <FeedDivider kind="compaction" details={{ ...summaries.of('reading'), content: <CompactionSummary load={SUMMARY_READS.reading} kept={3} /> }}>Context compacted</FeedDivider>
          <FeedDivider kind="compaction" details={{ ...summaries.of('failed'), content: <CompactionSummary load={SUMMARY_READS.failed} /> }}>Context compacted</FeedDivider>
        </Column>
      </Section>
      <Section title="ErrorMessage (earlier error, last error with Retry, out of credits, the workspace full)">
        <Column>
          <ErrorMessage>The model provider returned 529 (overloaded).</ErrorMessage>
          <ErrorMessage onRetry={after('retry')}>The connection to the model was lost while it was answering.</ErrorMessage>
          <ErrorMessage variant="usageLimit" onContinue={after('continue')}>You’ve used all of this month’s credits.</ErrorMessage>
          <ErrorMessage variant="storageFull">This workspace’s storage is full (9.6 of 10 GB used), so the agent can’t run.</ErrorMessage>
        </Column>
      </Section>
      <Section title="StorageNotice (a workspace filling up, too full for large files, and full, the last open: over the composer and under a workspace’s title)">
        <Column>
          {STORED.map((storageBytes) => (
            <StorageNotice key={storageBytes} {...storageNotice(storageBytes)} {...storage.of(String(storageBytes))} />
          ))}
        </Column>
      </Section>
      <ConnectionIslandPreview />
      <p role="status" className="text-sm text-kumo-subtle">{report}</p>
    </>
  )
}
