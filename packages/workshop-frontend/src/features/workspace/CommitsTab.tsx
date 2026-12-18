import { useEffect, useState } from 'react'
import type { RpcStub } from 'capnweb'
import type { CommitInfo, Overseer } from '@gadgets/workshop-shared/api'
import { compactAge } from '../sidebar/compactAge'

const COMMIT_LOG_DEPTH = 100

type Log = { commitId: string } & ({ status: 'loading' } | { status: 'error' } | { status: 'ready'; commits: CommitInfo[] })

/** A gadget's history on mainline, newest first, from its head commit: hash, message, author, age. Read-only. */
const CommitsTab = ({ overseer, commitId }: {
  overseer: RpcStub<Overseer>
  /** The gadget's head; undefined for a draft, which has no commits yet. */
  commitId: string | undefined
}) => {
  const [log, setLog] = useState<Log | null>(null)

  useEffect(() => {
    if (commitId === undefined) return
    let cancelled = false
    setLog({ commitId, status: 'loading' })
    overseer.getCommitLog(commitId, COMMIT_LOG_DEPTH).then(
      commits => { if (!cancelled) setLog({ commitId, status: 'ready', commits }) },
      err => {
        console.error('Failed to load commit log:', err)
        if (!cancelled) setLog({ commitId, status: 'error' })
      },
    )
    return () => { cancelled = true }
  }, [overseer, commitId])

  if (commitId === undefined) return <Notice>A draft has no commits until it is merged.</Notice>
  if (log === null || log.commitId !== commitId || log.status === 'loading') return <Notice>Loading commits…</Notice>
  if (log.status === 'error') return <Notice>The commit log could not be loaded.</Notice>

  const now = Date.now()
  return (
    <ol className="h-full overflow-y-auto py-1">
      {log.commits.map(commit => {
        const subject = commit.message.split('\n', 1)[0].trim()
        return (
          <li
            key={commit.oid}
            className="flex h-7 items-center gap-3 px-3 text-[13px] leading-[18px] hover:bg-kumo-tint"
            title={commit.message.trim() || commit.oid}
          >
            <span className="shrink-0 font-mono text-[12px] text-kumo-inactive select-all">{commit.oid.slice(0, 7)}</span>
            <span className={`min-w-0 flex-1 truncate ${subject ? 'text-kumo-default' : 'text-kumo-inactive'}`}>
              {subject || '(no message)'}
            </span>
            <span className="max-w-[10rem] shrink-0 truncate text-[12px] text-kumo-subtle">{commit.author.name}</span>
            <span className="w-8 shrink-0 text-right text-[12px] tabular-nums text-kumo-inactive">
              {compactAge(new Date(commit.timestamp), now)}
            </span>
          </li>
        )
      })}
    </ol>
  )
}

const Notice = ({ children }: { children: string }) => (
  <p className="m-0 px-3 py-3 text-[13px] text-kumo-subtle">{children}</p>
)

export default CommitsTab
