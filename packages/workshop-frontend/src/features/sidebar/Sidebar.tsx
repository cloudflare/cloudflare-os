import type { ReactElement, ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import {
  ArrowLeft,
  Blueprint,
  MagnifyingGlass,
  NotePencil,
  SidebarSimple,
  SquaresFour,
} from '@phosphor-icons/react'
import { Tabs, Tooltip } from '@cloudflare/kumo'
import { useSiteName } from '../../ServerConfigContext'
import { useMinuteTick } from '../../useMinuteTick'
import { inNativeApp, returnToInstalls } from '../native-app/nativeApp'
import { openCommandPalette } from '../../components/AppShell/commandPaletteBus'
import SidebarStatus from '../../components/AppShell/SidebarStatus'
import { useSidebarData } from './SidebarDataProvider'
import { useOpenLocation } from './useOpenLocation'
import { useSidebarView, useSidebarWidth, type SidebarView } from './sidebarPrefs'
import SidebarResizeHandle from './SidebarResizeHandle'
import { SHORTCUTS, useSidebarKeys } from './useSidebarKeys'
import SidebarRow, { type SidebarRowMainProps } from './SidebarRow'
import SidebarProjectList from './SidebarProjectList'
import SidebarChatList from './SidebarChatList'
import SidebarUserMenu from './SidebarUserMenu'

const VIEW_TABS: { value: SidebarView; label: string }[] = [
  { value: 'chats', label: 'Chats' },
  { value: 'projects', label: 'Projects' },
]

const ICON_BUTTON = [
  'flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-kumo-subtle transition-colors',
  'hover:bg-kumo-tint hover:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring',
].join(' ')

/** A nav entry: a row with an icon, and its shortcut (if any) shown on hover. */
const NavRow = ({ icon, label, shortcut, selected = false, renderMain }: {
  icon: ReactNode
  label: string
  shortcut?: string
  selected?: boolean
  renderMain: (props: SidebarRowMainProps) => ReactElement
}) => (
  <SidebarRow
    depth={0}
    selected={selected}
    leading={icon}
    title={label}
    trailing={shortcut && <span className="invisible group-hover/row:visible group-focus-within/row:visible">{shortcut}</span>}
    renderMain={renderMain}
  />
)

/**
 * The power UI's sidebar, as in the Claude Code and Codex desktop apps: New chat, Search and the
 * two inventories (Gadgets, Blueprints) on top; then the Chats | Projects lists; the user menu at
 * the foot. Expanded, its right edge drags to resize it. Collapsed (⌘B), it hides fully beside a page whose title bar has the toggle (the
 * workspace page), and is otherwise a slim rail holding only the way back, New chat and Search.
 * Render it inside WorkspaceActionsProvider, which holds the dialogs its rows open, so collapsing
 * it does not close them.
 */
const Sidebar = ({ collapsed, onToggleCollapsed, pageOwnsToggle }: {
  collapsed: boolean
  onToggleCollapsed: () => void
  /** The page's title bar shows the toggle (see usePageSidebarToggle()). */
  pageOwnsToggle: boolean
}) => {
  const siteName = useSiteName()
  const { model, loading } = useSidebarData()
  const open = useOpenLocation()
  const { view, onViewChange } = useSidebarView()
  const { width, onWidthChange } = useSidebarWidth()
  useSidebarKeys(model, open)
  useMinuteTick()
  const now = Date.now()

  if (collapsed && pageOwnsToggle) return null
  if (collapsed) {
    return (
      <aside aria-label="Sidebar" className="flex h-full w-[52px] shrink-0 flex-col items-center gap-1 border-r border-kumo-line bg-kumo-canvas py-2">
        <Tooltip content={`Expand sidebar (${SHORTCUTS.toggleSidebar})`} side="right" render={(
          <button type="button" aria-label="Expand sidebar" onClick={onToggleCollapsed} className={ICON_BUTTON}>
            <SidebarSimple size={16} />
          </button>
        )} />
        <Tooltip content={`New chat (${SHORTCUTS.newChat})`} side="right" render={(
          <Link to="/" aria-label="New chat" className={ICON_BUTTON}>
            <NotePencil size={16} />
          </Link>
        )} />
        <Tooltip content={`Search (${SHORTCUTS.search})`} side="right" render={(
          <button type="button" aria-label="Search" onClick={openCommandPalette} className={ICON_BUTTON}>
            <MagnifyingGlass size={16} />
          </button>
        )} />
        <div className="flex-1" />
        <SidebarStatus collapsed />
        <SidebarUserMenu collapsed />
      </aside>
    )
  }

  return (
    <aside aria-label="Sidebar" className="relative flex h-full shrink-0 flex-col border-r border-kumo-line bg-kumo-canvas" style={{ width }}>
      <SidebarResizeHandle width={width} onWidthChange={onWidthChange} />
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 pr-2 pl-4">
        <span className="truncate text-[13px] font-semibold text-kumo-strong">{siteName}</span>
        {!pageOwnsToggle && <Tooltip content={`Collapse sidebar (${SHORTCUTS.toggleSidebar})`} render={(
          <button type="button" aria-label="Collapse sidebar" onClick={onToggleCollapsed} className={ICON_BUTTON}>
            <SidebarSimple size={16} />
          </button>
        )} />}
      </div>

      <nav aria-label="Main" className="flex shrink-0 flex-col px-2">
        <NavRow
          icon={<NotePencil size={15} />}
          label="New chat"
          shortcut={SHORTCUTS.newChat}
          selected={open.pathname === '/'}
          renderMain={(props) => <Link {...props} to="/" />}
        />
        <NavRow
          icon={<MagnifyingGlass size={15} />}
          label="Search"
          shortcut={SHORTCUTS.search}
          renderMain={(props) => <button {...props} type="button" onClick={openCommandPalette} />}
        />
        <NavRow
          icon={<SquaresFour size={15} />}
          label="Gadgets"
          selected={open.pathname === '/outputs'}
          renderMain={(props) => <Link {...props} to="/outputs" />}
        />
        <NavRow
          icon={<Blueprint size={15} />}
          label="Blueprints"
          selected={open.pathname === '/blueprints' || open.pathname.startsWith('/blueprint/')}
          renderMain={(props) => <Link {...props} to="/blueprints" />}
        />
      </nav>

      <div className="shrink-0 px-2 pt-3 pb-1">
        <Tabs
          variant="segmented"
          size="sm"
          tabs={VIEW_TABS}
          value={view}
          onValueChange={(value) => onViewChange(value === 'chats' ? 'chats' : 'projects')}
          className="w-full"
          listClassName="w-full [&>[role=tab]]:flex-1 [&>[role=tab]]:justify-center"
        />
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pb-3">
        {view === 'projects'
          ? <SidebarProjectList model={model} loading={loading} open={open} now={now} />
          : <SidebarChatList chats={model.chats} loading={loading} open={open} now={now} />}
      </div>

      <SidebarStatus collapsed={false} />
      {inNativeApp() && (
        <div className="shrink-0 px-2 pt-1">
          <NavRow
            icon={<ArrowLeft size={15} />}
            label="Back to installs"
            renderMain={(props) => <button {...props} type="button" onClick={returnToInstalls} />}
          />
        </div>
      )}
      <div className="shrink-0 border-t border-kumo-line p-2">
        <SidebarUserMenu collapsed={false} />
      </div>
    </aside>
  )
}

export default Sidebar
