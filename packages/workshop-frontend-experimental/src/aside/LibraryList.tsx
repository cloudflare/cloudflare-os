import { useRef, type ReactNode } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { formatActivityShort, ListGroup, ListToolbar, NoMatches, useListView, useScrollFadeFallback, webUrl } from '@gadgets/ui'
import { FileListItem, fileListIconSize } from '@/blocks/FileListItem'
import { PlugSocketIcon } from '@/components/icons'
import { ServiceLogo } from '@/components/ServiceLogo'
import { withItemEdits } from '@/library/libraryEdits'
import { useGadgetLooks } from '@/library/useGadgetLooks'
import { libraryItemList } from '@/workspaces/libraryItemList'
import { useLibraryRows, type LibraryRowsOptions } from '@/workspaces/useLibraryRows'
import { connectionItems, type AsideItem } from './asideItems'
import { asideItemIcon } from './asideItemIcon'
import { listedConnections, type ChatLibrary } from './useChatLibrary'

export type LibraryListProps = LibraryRowsOptions & {
  workspaceId: string
  /** What the page's workspace has, as the app reads it for the page (`useChatLibrary`). */
  library: ChatLibrary
  /** The key of the one shown beside the page, which is marked. */
  current?: string
  /** Shows one of them beside the page (an `AsideRef`, written out). */
  onOpen: (key: string) => void
  /** Where it is drawn: on the side pane's tinted surface, or on the window's own. */
  onTint?: boolean
  /**
   * In a card whose own padding ends it, as a popover (`LibraryButton`'s `list`): no room of its own
   * past its last row, which along the window's edge is where the list fades as it scrolls.
   */
  framed?: boolean
}

// More than this, and a search is over the list.
const SEARCHED_PAST = 8

/** A connected service, drawn as big as the rest's icons: its logo, or a plug where it has none, rather than its letter that small. */
const connectionIcon = (item: AsideItem) => {
  const service = item.kind === 'connection' ? item.connection.service : undefined
  return service?.logoUrl
    ? <span className="flex [&>span]:size-full"><ServiceLogo name={service.name} src={service.logoUrl} color={service.color} bare /></span>
    : <PlugSocketIcon aria-hidden="true" />
}

/**
 * The list of what can be shown beside a chat, which is what the agent has made and can reach.
 * What is the chat's alone comes first ("This chat": what its library does not have yet, such as
 * its worktree, or what a change of its waits on), then what its workspace has made, latest first, each a row as the workspace's Library tab has it
 * (`useLibraryRows`: its menu, its link, what it asks, its pin). Then the services the workspace
 * is connected to ("Connected"), which what it reaches is opened from where its service draws
 * that, or else at the service, or is only named. The one shown is marked.
 */
export const LibraryList = ({ workspaceId, library, current, onOpen, onTint = false, framed = false, ...options }: LibraryListProps) => {
  const gadgetLook = useGadgetLooks()
  const { edits, rowOf, waitingOf, problem, dialogs } = useLibraryRows(workspaceId, options)
  const { ofChat, previews } = library
  // With what is renamed or deleted from a row's menu here at once, ahead of the library hearing of it.
  const items = withItemEdits(library.items, edits)
  const list = useListView('library-list', libraryItemList(items, (item) => waitingOf(item) > 0))
  // The services the chat's agent can reach: with the chat, those it brought in itself (a doc
  // pasted into a message, say), and the rest under their own heading.
  const services = connectionItems(workspaceId, listedConnections(library))
  // Searched or filtered, its services with the rest, only while the search is there to see, and
  // to clear: a list that has come down to a few since, as another workspace's, is all there.
  const searchable = items.length + services.length > SEARCHED_PAST
  const narrowed = searchable && list.narrowed
  const shown = narrowed ? list.narrow(items) : items
  const shownServices = narrowed ? list.narrow(services) : services
  const now = new Date()
  const scroller = useRef<HTMLDivElement>(null)
  useScrollFadeFallback(scroller)
  const ofThisChat = shown.filter(({ key }) => ofChat.has(key))
  const others = shown.filter(({ key }) => !ofChat.has(key))
  const broughtIn = shownServices.filter((item) => item.kind === 'connection' && library.reach?.get(item.connection.gatekeeperId)?.inherited === false)
  const connected = shownServices.filter((item) => !broughtIn.includes(item))
  const chatsOwn = broughtIn.length
  // Where a connection is opened at its service, as its service draws nothing of it here: only an
  // address on the web, as what a gatekeeper says its resource is at can be anything.
  const away = (item: AsideItem) => (item.kind === 'connection' && !previews.has(item.connection.gatekeeperId) ? webUrl(item.connection.url) : undefined)
  // What each connection does where it is chosen: shown beside the page where its service draws
  // what it reaches, opened at the service where it says where that is, or nothing.
  const openConnection = (item: AsideItem) => {
    if (item.kind !== 'connection') return undefined
    const { connection } = item
    if (previews.has(connection.gatekeeperId)) return () => onOpen(item.key)
    const url = away(item)
    return url === undefined ? undefined : () => void window.open(url, '_blank', 'noopener')
  }

  const connectionRow = (item: AsideItem) => {
    const open = openConnection(item)
    return open ? (
      <FileListItem
        key={item.key}
        title={item.title}
        icon={connectionIcon(item)}
        href={away(item)}
        onSelect={open}
        current={item.key === current}
        external={away(item) !== undefined}
        dense
      />
    ) : (
      <StaticRow key={item.key} title={item.title} icon={connectionIcon(item)} />
    )
  }
  const row = (item: AsideItem) => (
    <FileListItem
      key={item.key}
      title={item.title}
      icon={item.kind === 'connection' ? connectionIcon(item) : asideItemIcon(item, gadgetLook)}
      time={item.at && formatActivityShort(item.at, now)}
      onSelect={() => onOpen(item.key)}
      current={item.key === current}
      dense
      {...rowOf(item)}
    />
  )
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {searchable && (
        // Over the list rather than in it, so that it is there however far the list is scrolled.
        <div className="shrink-0 pb-3">
          <ListToolbar noun="the library" search={list.controls.search} filter={list.controls.filter} searchExpanded />
        </div>
      )}
      {/* Faded where there is more past an edge, so that rows go under the search rather than being cut off by it. */}
      <div ref={scroller} className={cn('chat-fade sidebar-fade flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto', !framed && 'pb-6')}>
        {problem && <p role="alert" className="px-3 text-base text-kumo-subtle">{problem}</p>}
        {narrowed && shown.length + shownServices.length === 0 && <NoMatches onShowAll={list.showAll} />}
        {ofThisChat.length + chatsOwn > 0 && (
          <Section title="This chat" onTint={onTint}>
            {ofThisChat.map(row)}
            {chatsOwn > 0 && broughtIn.map(connectionRow)}
          </Section>
        )}
        {others.length > 0 && (
          // Named only where there is more than it to tell it from.
          <Section title={ofThisChat.length + chatsOwn > 0 || connected.length > 0 ? 'This workspace' : undefined} onTint={onTint}>{others.map(row)}</Section>
        )}
        {connected.length > 0 && <Section title="Connected" onTint={onTint}>{connected.map(connectionRow)}</Section>}
        {dialogs}
      </div>
    </div>
  )
}

/** Rows that belong together, under a name where there is more than one kind of them. */
const Section = ({ title, onTint, children }: { title?: string; onTint: boolean; children: ReactNode }) => (
  <section aria-label={title} className="flex flex-col">
    {/* Named as the Settings sidebar names its groups. */}
    {title && <h3 className="px-3 pb-1.5 text-xs font-medium text-kumo-subtle">{title}</h3>}
    {onTint ? <ListGroup label={title ?? 'Library'} onTint>{children}</ListGroup> : <div className="flex flex-col">{children}</div>}
  </section>
)

/** A row that opens nothing, as a connection whose service draws nothing and gives no address. */
const StaticRow = ({ title, icon }: { title: string; icon: ReactNode }) => (
  <div className="flex min-w-0 items-center gap-2.5 rounded-2xl px-3 py-2 text-(length:--control-text)">
    <span className={cn('flex shrink-0 text-kumo-default', fileListIconSize(true))}>{icon}</span>
    <span className="min-w-0 flex-1 truncate font-medium text-kumo-default">{title}</span>
  </div>
)
