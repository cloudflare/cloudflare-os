import type { RefObject } from 'react'
import type { AdminUserRecord, AdminWorkspaceRecord } from '@gadgets/workshop-shared/api'
import { ArrowRight01Icon, Folder01Icon } from '@/components/icons'
import { Avatar, LinkButton, SearchField, SettingsGroup, Tabs, Tag, type TabsTab } from '@gadgets/ui'
import { useNow } from '@/hooks/useNow'
import { DirectoryRows } from './DirectoryRows'
import { personFacts, workspaceFacts } from './directoryText'
import { Facts } from './Facts'
import { targetKey, type InspectTarget } from './inspectTarget'
import type { DirectoryPages } from './useDirectoryPages'

/** Which of the directory's two listings shows. */
export type DirectoryList = 'people' | 'workspaces'

const TABS: TabsTab<DirectoryList>[] = [
  { value: 'people', label: 'People' },
  { value: 'workspaces', label: 'Workspaces' },
]

// All of a row goes to what it lists. It is marked with its target, which is how it is found
// again to take focus.
const ROW = 'flex w-full items-center gap-3 rounded-2xl px-3 py-2 text-left text-base hover:bg-kumo-contrast/5 focus-visible:bg-kumo-contrast/5'

const Chevron = () => <ArrowRight01Icon aria-hidden="true" weight="bold" className="size-3 shrink-0 text-kumo-subtle" />

const PersonRow = ({ user, now, href, onOpen }: { user: AdminUserRecord; now: number; href?: string; onOpen: () => void }) => (
  <LinkButton data-target={targetKey({ user: user.id })} href={href} onClick={onOpen} className={ROW}>
    {/* Filled, to show on the listing's tinted surface. */}
    <Avatar name={user.name || user.id} className="bg-kumo-base" />
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="flex min-w-0 items-center gap-2">
        <span className="truncate font-medium text-kumo-default">{user.name || user.id}</span>
        {user.isAdmin && <Tag>Admin</Tag>}
      </span>
      <Facts facts={personFacts(user, now)} />
    </span>
    <Chevron />
  </LinkButton>
)

const WorkspaceRow = ({ workspace, now, href, onOpen }: { workspace: AdminWorkspaceRecord; now: number; href?: string; onOpen: () => void }) => (
  <LinkButton data-target={targetKey({ workspace: workspace.id })} href={href} onClick={onOpen} className={ROW}>
    <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center rounded-full bg-kumo-base text-kumo-subtle">
      <Folder01Icon className="size-4" />
    </span>
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="truncate font-medium text-kumo-default">{workspace.title || 'Untitled'}</span>
      <Facts facts={workspaceFacts(workspace, now)} />
    </span>
    <Chevron />
  </LinkButton>
)

export type DirectoryListingProps = {
  list: DirectoryList
  onListChange: (list: DirectoryList) => void
  /** What is typed in the search, which narrows both listings. */
  search: string
  onSearchChange: (search: string) => void
  /** The listings are narrowed by what was typed, which they are once it has stood a moment. */
  searching: boolean
  people: DirectoryPages<AdminUserRecord>
  workspaces: DirectoryPages<AdminWorkspaceRecord>
  /** What holds the rows of the listing that shows, for whoever puts focus back on one. */
  listing: RefObject<HTMLDivElement | null>
  /** Opens an account or a workspace, by the name its row has. */
  onOpen: (target: InspectTarget, name: string) => void
  targetHref?: (target: InspectTarget) => string
}

/**
 * The deployment's accounts and its workspaces, one listing at a time, under a search over them
 * that narrows both: a row to each, which opens it. Reading a listing is not in the audit log;
 * opening a row is.
 */
export const DirectoryListing = ({ list, onListChange, search, onSearchChange, searching, people, workspaces, listing, onOpen, targetHref }: DirectoryListingProps) => {
  const now = useNow()
  return (
    <SettingsGroup
      title="People and workspaces"
      description="Find an account or a workspace and look into how it is set up. Opening one asks why, and what you open of it is recorded in the audit log."
      plain
    >
      {/* Both in from the edge by what brings the tabs' words to where the title over them starts. */}
      <div className="flex px-1">
        <SearchField value={search} onValueChange={onSearchChange} label={list === 'people' ? 'Search people' : 'Search workspaces'} expanded className="flex-1" />
      </div>
      <Tabs value={list} onValueChange={onListChange} tabs={TABS} aria-label="People or workspaces" align="start" className="gap-3 px-1">
        <Tabs.Panel value="people" className="-mx-1">
          <DirectoryRows pages={people} listing={listing} label="People" what="the people" none={{ matching: 'Nobody matches.', listed: 'No account is listed yet.' }} searching={searching}>
            {(user) => <PersonRow key={user.id} user={user} now={now} href={targetHref?.({ user: user.id })} onOpen={() => onOpen({ user: user.id }, user.name)} />}
          </DirectoryRows>
        </Tabs.Panel>
        <Tabs.Panel value="workspaces" className="-mx-1 flex flex-col gap-3">
          <DirectoryRows pages={workspaces} listing={listing} label="Workspaces" what="the workspaces" none={{ matching: 'No workspace matches.', listed: 'No workspace is listed yet.' }} searching={searching}>
            {(workspace) => (
              <WorkspaceRow key={workspace.id} workspace={workspace} now={now} href={targetHref?.({ workspace: workspace.id })} onOpen={() => onOpen({ workspace: workspace.id }, workspace.title)} />
            )}
          </DirectoryRows>
          <p className="px-5 text-sm text-kumo-subtle">A workspace that nobody has opened since the deployment began listing them is not listed.</p>
        </Tabs.Panel>
      </Tabs>
    </SettingsGroup>
  )
}
