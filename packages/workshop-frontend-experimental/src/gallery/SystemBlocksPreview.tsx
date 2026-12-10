import type { ReactNode } from 'react'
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

/** The quiet rows for what nobody said, the ways a turn can fail, and what is said while the connection is made again. */
export const SystemBlocksPreview = () => {
  const { report, after } = useReport()
  const storage = useOpen(['9640000000'])

  return (
    <>
      <Section title="SystemRow, FeedDivider (the context compacted, and what people did to the changes)">
        <Column>
          <SystemRow icon="code" detail={'{ key: "PLAT-230" }'}>onTicket() with env.TICKETS</SystemRow>
          <SystemRow icon="info">A message this version can’t show</SystemRow>
          <FeedDivider>Context compacted</FeedDivider>
          <FeedDivider>You kept changes to “Tip Jar”</FeedDivider>
          <FeedDivider>Grace Hopper applied changes</FeedDivider>
          <FeedDivider>Grace Hopper discarded changes</FeedDivider>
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
