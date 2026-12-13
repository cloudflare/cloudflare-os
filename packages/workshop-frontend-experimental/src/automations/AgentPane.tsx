import { useEffect, useRef, useState, type ReactNode } from 'react'
import { AgentCrumb } from '@/blocks/AgentCrumb'
import { AgentMark } from '@/blocks/AgentMark'
import { AgentRunRow } from '@/blocks/AgentRunRow'
import { Button, LinkButton, ListGroup, ListToolbar, NoMatches, PageLayout, formatActivity, groupByTime } from '@gadgets/ui'
import { WorkspaceCrumb } from '@/blocks/WorkspaceCrumb'
import { useDocumentTitle } from '@/hooks/useDocumentTitle'
import { useHandler } from '@/hooks/useHandler'
import { useNow } from '@/hooks/useNow'
import { useWorkspaceLooks } from '@/workspaces/useWorkspaceLooks'
import { useWorkspaces } from '@/workspaces/WorkspacesContext'
import { workspaceLabel } from '@/workspaces/workspaceLabel'
import { WorkspaceStorageNotice } from '@/workspaces/WorkspaceStorageNotice'
import { agentsOf, gadgetsOf, gadgetTitles, STATUS_WORDS, type Agent, type AgentRun } from './agents'
import { runsWanting, runsWorking } from './agentPage'
import { useLiveRuns } from './useLiveRuns'
import { EditAgent } from './EditAgent'
import { useAgentRunList } from './useAgentRunList'
import { useWorkspaceAgents } from './useWorkspaceAgents'

export type AgentPaneProps = {
  workspaceId: string
  /** Which of the workspace's agents (`Agent.key`: its spawner's id). */
  agentKey: string
  onOpenWorkspace: () => void
  /** Opens one of its runs' conversation. */
  onOpenRun: (run: AgentRun) => void
  /** A run's address, for its row to link to so that it can be opened in another tab. */
  runHref?: (chatId: number) => string
  /** Shows a gadget bound to it. */
  onOpenGadget: (gadgetId: number) => void
  /** Where that gadget opens, for its link to be opened in another tab. */
  gadgetHref?: (gadgetId: number) => string
  /** It was deleted: goes somewhere it is not. */
  onDeleted: () => void
}

/**
 * One of a workspace's agents, as a page of its own (`/workspace/<id>/agent/<key>`): headed by
 * its workspace and the agent, as a chat is by its workspace, then what it is (`AgentView`). What
 * it is comes from the workspace's agents (`useWorkspaceAgents`); its runs are its own, read a
 * page at a time (`useAgentRunList`), so an agent the workspace's latest runs leave out is still
 * found by its spawner's id.
 */
export const AgentPane = (props: AgentPaneProps) => {
  const { workspaceId, agentKey } = props
  const { state, retry, readSetUp } = useWorkspaceAgents(workspaceId)
  const now = useNow()
  const spawnerId = /^\d+$/.test(agentKey) ? Number(agentKey) : undefined
  if (state.status === 'ready' && spawnerId !== undefined) {
    const listed = state.agents.find(({ key, setUp }) => setUp && key === agentKey)
    return <AgentPage key={spawnerId} {...props} spawnerId={spawnerId} listed={listed} pending={state.actionsWaiting} now={now} onEdited={readSetUp} />
  }
  const view: AgentViewProps['state'] =
    state.status === 'failed' ? { status: 'failed', message: state.message, onRetry: retry }
      : state.status === 'ready' ? { status: 'gone' }
        : { status: 'loading' }
  return (
    <AgentFrame {...props}>
      <AgentView state={view} now={now} {...props} />
    </AgentFrame>
  )
}

type AgentPageProps = AgentPaneProps & {
  spawnerId: number
  /** The agent as the workspace has it set up, with what it is; absent for one known only by its runs. */
  listed?: Agent
  /** The runs with an action waiting to be approved. */
  pending: ReadonlySet<number>
  now: number
  /** It was edited: the workspace's agents are read again. */
  onEdited: () => void
}

// How many runs at work are watched for what they are doing, each over a connection of its own.
const WATCHED = 3
// How long typing rests before what is typed is searched for, so each key is not a search.
const SEARCH_AFTER = 250

/** An agent found, with its own runs. */
const AgentPage = ({ spawnerId, listed, pending, now, onEdited, ...props }: AgentPageProps) => {
  const { state, more, retry } = useAgentRunList(props.workspaceId, spawnerId)
  // What is typed, and what is searched for once typing rests: a list of its own, read afresh as it changes.
  const [query, setQuery] = useState('')
  const [sought, setSought] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setSought(query.trim()), query.trim() === '' ? 0 : SEARCH_AFTER)
    return () => clearTimeout(timer)
  }, [query])
  const searched = useAgentRunList(props.workspaceId, spawnerId, { search: sought || undefined, off: sought === '' })
  // Whoever builds in its workspace may edit it, where it is still set up: one known only by its runs is gone.
  const workspaces = useWorkspaces()
  const workspace = workspaces.status === 'ready' ? workspaces.workspaces.find(({ id }) => id === props.workspaceId) : undefined
  const edit = listed && workspace && workspace.role !== 'use' && (
    <EditAgent
      workspaceId={props.workspaceId}
      spawnerId={spawnerId}
      gadgets={gadgetsOf(listed)}
      onSaved={onEdited}
      onDeleted={() => {
        onEdited()
        props.onDeleted()
      }}
    />
  )
  const agent = state.status === 'ready' ? agentsOf(state.runs, { pending }, listed ? [listed] : [])[0] : undefined
  const runs = useLiveRuns(props.workspaceId, (agent ? runsWorking(agent.runs) : []).slice(0, WATCHED).map(({ chatId }) => chatId))
  const live = new Map([...runs].map(([chatId, run]) => [chatId, run.words]))
  const found = searched.state
  const search: RunSearch = {
    value: query,
    onChange: setQuery,
    // Until what is typed is searched for, it is being searched.
    found: found.status === 'failed' ? { status: 'failed', message: found.message, onRetry: searched.retry }
      : found.status === 'ready' && sought === query.trim()
        ? {
          status: 'ready',
          runs: agentsOf(found.runs, { pending }, listed ? [listed] : [])[0]?.runs ?? [],
          more: found.all ? undefined : { reading: found.reading, problem: found.problem, onMore: searched.more },
        }
        : { status: 'loading' },
  }
  const view: AgentViewProps['state'] =
    state.status === 'loading' ? { status: 'loading' }
      : state.status === 'failed' ? { status: 'failed', message: state.message, onRetry: retry }
        : agent ? { status: 'ready', agent, all: state.all, more: { reading: state.reading, problem: state.problem, onMore: more } }
          : { status: 'gone' }
  return (
    <AgentFrame {...props} agent={agent}>
      <AgentView state={view} search={search} now={now} actions={edit} notice={<AgentStorage workspaceId={props.workspaceId} />} live={live} {...props} />
    </AgentFrame>
  )
}

/** The page around an agent: its workspace's crumb and, once it is known, its own. */
// How full the agent's workspace is, once it says.
const AgentStorage = ({ workspaceId }: { workspaceId: string }) => {
  const workspaces = useWorkspaces()
  const workspace = workspaces.status === 'ready' ? workspaces.workspaces.find(({ id }) => id === workspaceId) : undefined
  return <WorkspaceStorageNotice storageBytes={workspace?.storageBytes} className="mt-1 max-w-full" />
}

const AgentFrame = ({ workspaceId, onOpenWorkspace, agent, children }: Pick<AgentPaneProps, 'workspaceId' | 'onOpenWorkspace'> & { agent?: Agent; children: ReactNode }) => {
  const workspaces = useWorkspaces()
  const workspace = workspaces.status === 'ready' ? workspaces.workspaces.find(({ id }) => id === workspaceId) : undefined
  const look = useWorkspaceLooks()[workspaceId]
  useDocumentTitle(agent?.name || 'Agent')
  return (
    <PageLayout
      header={(
        <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5">
          {workspace && <WorkspaceCrumb id={workspaceId} title={workspace.title} label={workspaceLabel(workspace.title)} look={look} onOpen={onOpenWorkspace} />}
          {agent && <AgentCrumb agentKey={agent.key} name={agent.name} />}
        </nav>
      )}
    >
      {children}
    </PageLayout>
  )
}

/** Reading more of an agent's runs than those it has. */
export type MoreRuns = { reading: boolean; problem?: string; onMore: () => void }

/** A search of an agent's runs, as the server searches them: what is typed, and the runs that match once read. */
export type RunSearch = {
  value: string
  onChange: (query: string) => void
  found:
    | { status: 'loading' }
    | { status: 'failed'; message: string; onRetry: () => void }
    /** `more` reads more of them, until all are. */
    | { status: 'ready'; runs: AgentRun[]; more?: MoreRuns }
}

export type AgentViewProps = {
  /** Its runs searched, where they can be. */
  search?: RunSearch
  state:
    | { status: 'loading' }
    | { status: 'failed'; message: string; onRetry: () => void }
    /** There is no such agent in the workspace. */
    | { status: 'gone' }
    /** `all`: its runs are all of them; else `more` reads more. */
    | { status: 'ready'; agent: Agent; all: boolean; more?: MoreRuns }
  /** The clock it is shown by, which moves on while it is shown. */
  now: number
  /** What can be done with it, at the end of its heading: the way to edit it, for whoever may. */
  actions?: ReactNode
  /** Something to say under its heading, such as how full its workspace is, which keeps its runs from starting once it is full. */
  notice?: ReactNode
  /** What each run at work is doing now, in its conversation's words, by chat, for those watched. */
  live?: ReadonlyMap<number, string>
  onOpenRun: (run: AgentRun) => void
  runHref?: (chatId: number) => string
  onOpenGadget: (gadgetId: number) => void
  gadgetHref?: (gadgetId: number) => string
}

const Heading = ({ children }: { children: ReactNode }) => <h2 className="px-4 text-sm font-medium text-kumo-subtle">{children}</h2>

/**
 * What an agent is, drawn from plain props, for whoever looks at it beside the gadget it works
 * for: its mark, which acts out how it is, its name, and in a line what starts it and what it
 * thinks with, with the way to edit it at the end. Then what matters now, each apart: the runs that
 * want the user (waiting on them, or a latest run that failed), and those at work, each saying
 * what it is doing as its conversation does. Then the rest of its runs, as the workspace's chats
 * are listed (`AgentRuns`), read a page at a time. A run opens its conversation, which is where
 * what it did is seen; nothing is answered here.
 */
export const AgentView = ({ state, search, now, actions, notice, live, onOpenRun, runHref, onOpenGadget, gadgetHref }: AgentViewProps) => {
  if (state.status === 'loading') return <p role="status" className="appears-late px-4 pt-16 text-center text-base text-kumo-subtle">Loading the agent…</p>
  if (state.status === 'failed') {
    return (
      <p className="flex items-center justify-center gap-3 px-4 pt-16 text-base text-kumo-subtle">
        Couldn’t load the agent: {state.message}
        <Button variant="ghost" onClick={state.onRetry}>Try again</Button>
      </p>
    )
  }
  if (state.status === 'gone') return <p className="px-4 pt-16 text-center text-base text-kumo-subtle">There’s no such agent in this workspace, or it was deleted.</p>

  const { agent, all, more } = state
  const date = new Date(now)
  const gadgets = gadgetsOf(agent)
  const wanting = runsWanting(agent)
  const working = runsWorking(agent.runs)
  const apart = new Set([...wanting, ...working].map(({ chatId }) => chatId))
  const row = (run: AgentRun, words: string, time?: string) => (
    <AgentRunRow key={run.chatId} title={run.title || 'Untitled run'} status={run.status} statusWords={words} live={live?.get(run.chatId)} time={time} href={runHref?.(run.chatId)} onSelect={() => onOpenRun(run)} />
  )

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-8 pt-4 pb-8">
      <div className="flex flex-col gap-5">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3 px-1">
          <AgentMark size="large" interactive state={agent.running > 0 ? 'working' : agent.failed ? 'failed' : 'idle'} />
          <div className="flex min-w-0 flex-1 basis-48 flex-col gap-0.5">
            <h1 className="text-xl font-medium wrap-anywhere text-kumo-default">{agent.name}</h1>
            <p className="text-base text-pretty text-kumo-subtle">
              {gadgets.length > 0 ? (
                <>
                  Started by{' '}
                  {gadgets.map((gadget, index) => (
                    <span key={gadget.id}>
                      {index > 0 && (index === gadgets.length - 1 ? ' and ' : ', ')}
                      <LinkButton href={gadgetHref?.(gadget.id)} onClick={() => onOpenGadget(gadget.id)} className="text-kumo-default underline decoration-kumo-line underline-offset-2 hover:decoration-current">
                        {gadget.title}
                      </LinkButton>
                    </span>
                  ))}
                </>
              ) : 'No gadget starts it now'}
              {' · '}
              {agent.model ?? 'No model'}
            </p>
          </div>
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
        </div>
        {notice}
      </div>
      {wanting.length > 0 && (
        <section aria-label="Needs you" className="flex flex-col gap-2">
          <Heading>Needs you</Heading>
          <ListGroup label="Needs you">{wanting.map((run) => row(run, STATUS_WORDS[run.status], formatActivity(run.lastActive, date)))}</ListGroup>
        </section>
      )}
      {working.length > 0 && (
        <section aria-label="Working now" className="flex flex-col gap-2">
          <Heading>Working now</Heading>
          <ListGroup label="Working now">{working.map((run) => row(run, STATUS_WORDS[run.status], formatActivity(run.started, date)))}</ListGroup>
        </section>
      )}
      <AgentRuns key={agent.key} runs={agent.runs} apart={apart} more={all ? undefined : more} search={search} now={date} gadgets={gadgets} onOpenRun={onOpenRun} runHref={runHref} />
    </div>
  )
}

type AgentRunsProps = Pick<AgentViewProps, 'onOpenRun' | 'runHref'> & {
  runs: AgentRun[]
  /** Those listed above, apart: left out here. */
  apart: ReadonlySet<number>
  more?: MoreRuns
  search?: RunSearch
  now: Date
  gadgets: readonly { title: string }[]
}

// When a run started, under a heading that already says the day or the month: the clock time within
// the past week, where each day is a group of its own, and the date before that.
const CLOCK = new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit' })
const DATE = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' })
// Calendar days back, as the groups count them, so that late last night is yesterday at breakfast.
const daysBack = (at: Date, now: Date) => Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime()) / (24 * 60 * 60 * 1000))
const startedAt = (at: Date, now: Date) => (daysBack(at, now) < 7 ? CLOCK : DATE).format(at)

// What its runs can be narrowed to, as a list's filters are (`ListToolbar`).
const FILTERS = [{ id: 'failed', label: 'Failed' }]
// How many runs a group shows at first, and how many more each time more are asked for: an agent
// runs far more often than people chat, and a busy day is hundreds of runs.
const GROUP_ROWS = 10
const MORE_ROWS = 50

/**
 * An agent's runs as the workspace's chats are listed: under the stretch of time they started in,
 * every group open, with the filter to narrow them to those that failed. As an agent runs far
 * more often than people chat, a group shows ten at first and fifty more at a time. Earlier runs are read as
 * the end comes into sight, once each time it does, so that an end still in sight once they are
 * read (as it is when few are left by the filter) reads no more on its own, and Earlier runs is
 * the way on. What the filter leaves is of the runs read.
 */
const AgentRuns = ({ runs, apart, more: moreRuns, search, now, gadgets, onOpenRun, runHref }: AgentRunsProps) => {
  const [filter, setFilter] = useState<string[]>([])
  // How many runs each group shows, where more were asked for.
  const [rowsShown, setRowsShown] = useState<ReadonlyMap<string, number>>(new Map())
  // While a search is typed, the runs that match it, every one, read as the server finds them.
  const searching = search !== undefined && search.value.trim() !== ''
  const found = searching ? search.found : undefined
  const more = found ? (found.status === 'ready' ? found.more : undefined) : moreRuns
  const endRef = useRef<HTMLDivElement>(null)
  const readMore = useHandler(() => {
    if (more && !more.reading && !more.problem) more.onMore()
  })
  // Watched afresh for each search, whose first page may leave the end in sight.
  const reads = more !== undefined
  const watch = searching ? search.value : ''
  useEffect(() => {
    const end = endRef.current
    if (!end || !reads) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.at(-1)!.isIntersecting) readMore()
    }, { rootMargin: '0px 0px 400px 0px' })
    observer.observe(end)
    return () => observer.disconnect()
  }, [reads, readMore, watch])

  if (runs.length === 0) {
    return (
      <section aria-label="Runs" className="flex flex-col gap-2">
        <Heading>Runs</Heading>
        <p className="px-4 text-base text-pretty text-kumo-subtle">
          It hasn’t run yet. {gadgets.length > 0 ? `${gadgetTitles(gadgets)} ${gadgets.length === 1 ? 'starts' : 'start'} it with a task, and each run shows here.` : 'Each run shows here once something starts it.'}
        </p>
      </section>
    )
  }
  // What is listed apart above is left out of the history, but not of a search, which lists all it
  // finds, nor of Failed, which lists every failed run, the one above included.
  const failedOnly = filter.includes('failed')
  const from = found ? (found.status === 'ready' ? found.runs : []) : runs
  const shown = failedOnly ? from.filter(({ status }) => status === 'failed') : searching ? from : from.filter((run) => !apart.has(run.chatId))
  const narrowed = searching || failedOnly
  // Nothing left to list once what is above is all there is.
  if (!narrowed && shown.length === 0 && !more) return null
  // Each list (a search, a filter, or neither) shows as many of a group as was asked for in it.
  const listKey = `${searching ? search.value.trim() : ''}|${filter.join()}`
  const showAll = () => {
    setFilter([])
    search?.onChange('')
  }
  const groups = groupByTime(shown.map((run) => ({ value: run, at: run.started })), now)

  return (
    <section aria-label="Runs" className="flex flex-col gap-4">
      {/* Its heading, and its controls at the end of the line, the search a button among them until it opens out across the room between, as over a workspace's activity log. */}
      <div className="flex min-h-(--control-size) items-center gap-2">
        <h2 className="shrink-0 ps-4 text-base font-medium text-kumo-default">Runs</h2>
        <ListToolbar noun="runs" inline search={search && { value: search.value, onChange: search.onChange }} filter={{ value: filter, options: FILTERS, onChange: setFilter }} />
      </div>
      {found?.status === 'loading' && <p role="status" className="appears-late px-4 text-center text-base text-kumo-subtle">Searching runs…</p>}
      {found?.status === 'failed' && (
        <p role="alert" className="flex items-center justify-center gap-3 px-4 text-base text-kumo-subtle">
          Couldn’t search runs: {found.message}
          <Button variant="ghost" onClick={found.onRetry}>Try again</Button>
        </p>
      )}
      {narrowed && found?.status !== 'loading' && found?.status !== 'failed' && shown.length === 0 && (
        more
          ? <p className="px-4 text-center text-base text-kumo-subtle">{searching ? 'None of the runs searched so far match.' : 'None of the runs read so far failed.'}</p>
          : <NoMatches noun="runs" onShowAll={showAll} />
      )}
      <div className="flex flex-col gap-6">
        {groups.map(({ key, label, entries }) => {
          const shownRows = entries.slice(0, rowsShown.get(`${listKey}|${key}`) ?? GROUP_ROWS)
          const next = Math.min(entries.length - shownRows.length, MORE_ROWS)
          return (
          <section key={key} className="flex flex-col gap-2">
            <Heading>{label}</Heading>
            <ListGroup label={label}>
              {shownRows.map(({ value: run }) => (
                <AgentRunRow
                  key={run.chatId}
                  title={run.title || 'Untitled run'}
                  status={run.status}
                  statusWords={STATUS_WORDS[run.status]}
                  time={startedAt(run.started, now)}
                  href={runHref?.(run.chatId)}
                  onSelect={() => onOpenRun(run)}
                />
              ))}
              {next > 0 && (
                <Button variant="ghost" className="self-start text-kumo-subtle" onClick={() => setRowsShown((current) => new Map(current).set(`${listKey}|${key}`, shownRows.length + MORE_ROWS))}>
                  Show {next} more
                </Button>
              )}
            </ListGroup>
          </section>
          )
        })}
      </div>
      <div ref={endRef} aria-hidden="true" />
      {more && (more.reading || more.problem ? (
        <p role={more.problem ? 'alert' : 'status'} className="flex items-center justify-center gap-3 px-4 text-sm text-kumo-subtle">
          {more.problem ? <>Couldn’t load more runs: {more.problem}<Button variant="ghost" onClick={more.onMore}>Try again</Button></> : 'Loading earlier runs…'}
        </p>
      ) : (
        <div className="flex justify-center">
          <Button variant="ghost" onClick={more.onMore}>Earlier runs</Button>
        </div>
      ))}
    </section>
  )
}
