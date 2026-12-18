import type { ReactNode } from 'react'
import { DropdownMenu } from '@cloudflare/kumo'
import {
  AppWindow, ArrowsOutSimple, Blueprint, Code, DownloadSimple, GitCommit, PencilSimple, Plugs, ShareNetwork,
  TerminalWindow, Trash,
} from '@phosphor-icons/react'
import { MENU_CONTENT, MENU_ITEM, MENU_ITEM_DANGER, MENU_POSITIONER_STYLE } from '../../components/menuStyles'
import { WORKPIECE_VIEWS, type WorkpieceView } from './paneTabs'

const VIEW_ICONS: Record<WorkpieceView, ReactNode> = {
  app: <AppWindow size={14} />,
  code: <Code size={14} />,
  connections: <Plugs size={14} />,
  console: <TerminalWindow size={14} />,
  commits: <GitCommit size={14} />,
}

/**
 * The menu of a gadget's pane tab, whichever of its views the tab shows, as `DropdownMenu` items:
 * its other views, each opening in a tab of its own; share, export and full screen; rename,
 * publish as a blueprint and update from it; delete. Update from blueprint says so while its
 * blueprint has a newer release.
 */
const GadgetMenuItems = ({
  view, onOpenView, share, exportMenu, onFullscreen, onClearConsole, draft, blueprintUpdate, onRename, onPublish,
  onDelete,
}: {
  /** The view the tab shows, left out of the views offered. */
  view: WorkpieceView
  onOpenView: (view: WorkpieceView) => void
  /** Only a merged gadget can be shared: a draft belongs to its chat until then. */
  share: { allowed: boolean; onShare: () => void }
  /** The export submenu's items, once the gadget is open. */
  exportMenu: { items: ReactNode; onOpenChange: (open: boolean) => void } | undefined
  /** Full screen shows the UI. */
  onFullscreen: () => void
  /** Offered on the Console tab. */
  onClearConsole: (() => void) | undefined
  /** Still pending in a chat: nothing to publish yet. */
  draft: boolean
  /** Absent for a gadget built from scratch, which follows no blueprint. */
  blueprintUpdate: { available: boolean; allowed: boolean; onOpen: () => void } | undefined
  onRename: () => void
  onPublish: () => void
  onDelete: () => void
}) => (
  <>
    {WORKPIECE_VIEWS.filter(other => other.value !== view).map(other => (
      <DropdownMenu.Item key={other.value} className={MENU_ITEM} onClick={() => onOpenView(other.value)}>
        {VIEW_ICONS[other.value]} {other.label}
      </DropdownMenu.Item>
    ))}
    {onClearConsole && (
      <DropdownMenu.Item className={MENU_ITEM} onClick={onClearConsole}>
        <Trash size={14} /> Clear console
      </DropdownMenu.Item>
    )}
    <DropdownMenu.Separator />
    <DropdownMenu.Item className={MENU_ITEM} disabled={!share.allowed} onClick={share.onShare}>
      <ShareNetwork size={14} /> {share.allowed ? 'Share this gadget…' : 'Share (merge the draft first)'}
    </DropdownMenu.Item>
    <DropdownMenu.Sub onOpenChange={exportMenu?.onOpenChange}>
      <DropdownMenu.SubTrigger className={MENU_ITEM} disabled={!exportMenu}>
        <DownloadSimple size={14} /> Export
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent className={MENU_CONTENT} style={MENU_POSITIONER_STYLE}>
        {exportMenu?.items}
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>
    <DropdownMenu.Item className={MENU_ITEM} onClick={onFullscreen}>
      <ArrowsOutSimple size={14} /> Full screen
    </DropdownMenu.Item>
    <DropdownMenu.Separator />
    <DropdownMenu.Item className={MENU_ITEM} onClick={onRename}>
      <PencilSimple size={14} /> Rename
    </DropdownMenu.Item>
    <DropdownMenu.Item className={MENU_ITEM} disabled={draft} onClick={onPublish}>
      <Blueprint size={14} /> Publish as blueprint…
    </DropdownMenu.Item>
    {blueprintUpdate && (
      <DropdownMenu.Item className={MENU_ITEM} disabled={!blueprintUpdate.allowed} onClick={blueprintUpdate.onOpen}>
        <span className="min-w-0 flex-1">Update from blueprint…</span>
        {blueprintUpdate.available && (
          <span className="ml-3 shrink-0 text-[11px] leading-4 font-medium text-kumo-brand">Update available</span>
        )}
      </DropdownMenu.Item>
    )}
    <DropdownMenu.Separator />
    <DropdownMenu.Item variant="danger" className={MENU_ITEM_DANGER} onClick={onDelete}>
      <Trash size={14} /> Delete…
    </DropdownMenu.Item>
  </>
)

export default GadgetMenuItems
