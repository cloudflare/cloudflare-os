import { useEffect, useRef, type ReactNode } from 'react'
import { DropdownMenu } from '@cloudflare/kumo'
import { ContextMenu } from '@cloudflare/kumo/primitives/context-menu'
import { DotsThree, X } from '@phosphor-icons/react'
import { MENU_CONTENT, MENU_POSITIONER_STYLE } from '../../components/menuStyles'
import { TitleField } from './EditableTitle'

/** One tab of the pane's strip: an opened workpiece (or one of its views), or the action log. */
export type PaneTab = {
  key: string
  title: string
  icon: ReactNode
  /** A short word after the title ("draft"). */
  badge?: string
  /** What renaming the tab in place edits, when it can be renamed: its workpiece's title. */
  renameTitle?: string
  /**
   * The tab's menu, as `DropdownMenu` items: opened by the `⋯` in the tab and by right-clicking
   * the tab, which both show these same items.
   */
  menu?: { label: string; items: ReactNode }
}

const TAB_BUTTON = [
  'relative z-[1] flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-kumo-subtle',
  'hover:bg-kumo-tint hover:text-kumo-default data-[popup-open]:visible data-[popup-open]:bg-kumo-tint',
  'focus-visible:visible focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring',
].join(' ')

/**
 * The pane's tabs, drawn as an editor's, as the pane's top row beside the chat's title bar and as
 * tall, all on the one base surface: the active one with stronger text, joined to what is under it
 * by leaving out the hairline the others stand on; each with its `⋯` menu (if it has one) and a
 * closing `×`, both shown on hover. Opening a tab's menu,
 * either way, brings the tab to the front, so what it offers is about what is shown. The strip
 * scrolls sideways and keeps the active tab in view.
 */
const PaneTabStrip = ({ tabs, activeKey, renaming, onSelect, onClose, onRename, onRenamingChange, leading, trailing }: {
  tabs: readonly PaneTab[]
  activeKey: string | null
  /** The tab whose title is being edited. */
  renaming: string | null
  onSelect: (key: string) => void
  onClose: (key: string) => void
  onRename: (key: string, title: string) => void
  onRenamingChange: (key: string | null) => void
  /** Before the tabs, while the pane is the page's top row (no title bar beside it). */
  leading: ReactNode
  trailing: ReactNode
}) => {
  const activeRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // `inline: 'nearest'` scrolls only as far as the tab needs; `block` keeps the page still.
    activeRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeKey, tabs.length])

  return (
    // Tabs and filler carry the bottom hairline themselves, so the active tab can leave it out and
    // join the content under it.
    <div className="flex h-11 shrink-0 items-stretch bg-kumo-base">
      {leading && (
        <div className="flex shrink-0 items-center gap-0.5 border-r border-b border-kumo-line px-2">{leading}</div>
      )}
      <div role="tablist" aria-label="Open in pane" className="hide-scrollbar flex min-w-0 flex-1 items-stretch overflow-x-auto">
        {tabs.map(tab => {
          const active = tab.key === activeKey
          const openMenu = (open: boolean) => { if (open && !active) onSelect(tab.key) }
          const element = (
            <div
              key={tab.key}
              ref={active ? activeRef : undefined}
              title={tab.title}
              className={[
                'group/tab relative flex max-w-[240px] shrink-0 items-center gap-1.5 border-r border-b border-kumo-line pr-1.5 pl-3 text-[13px]',
                active
                  ? 'border-b-transparent text-kumo-strong'
                  : 'text-kumo-subtle hover:text-kumo-default data-[popup-open]:text-kumo-default',
              ].join(' ')}
            >
              {renaming === tab.key && tab.renameTitle !== undefined ? (
                <TitleField
                  title={tab.renameTitle}
                  label="gadget"
                  onEditingChange={editing => onRenamingChange(editing ? tab.key : null)}
                  onRename={title => onRename(tab.key, title)}
                />
              ) : (
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => onSelect(tab.key)}
                  className="flex h-full min-w-0 cursor-pointer items-center gap-1.5 outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-kumo-ring"
                >
                  <span className="flex shrink-0 items-center text-kumo-subtle">{tab.icon}</span>
                  <span className="min-w-0 truncate">{tab.title}</span>
                  {tab.badge && <span className="shrink-0 text-[11px] text-kumo-inactive">{tab.badge}</span>}
                </button>
              )}
              {tab.menu && (
                <DropdownMenu onOpenChange={openMenu}>
                  <DropdownMenu.Trigger
                    render={(
                      <button
                        type="button"
                        aria-label={tab.menu.label}
                        className={`${TAB_BUTTON} ${active ? '' : 'invisible group-hover/tab:visible'}`}
                      >
                        <DotsThree size={14} weight="bold" />
                      </button>
                    )}
                  />
                  <DropdownMenu.Content className={MENU_CONTENT} style={MENU_POSITIONER_STYLE}>
                    {tab.menu.items}
                  </DropdownMenu.Content>
                </DropdownMenu>
              )}
              <button
                type="button"
                aria-label={`Close ${tab.title}`}
                onClick={() => onClose(tab.key)}
                className={`${TAB_BUTTON} ${active ? '' : 'invisible group-hover/tab:visible'}`}
              >
                <X size={11} />
              </button>
            </div>
          )
          return tab.menu ? (
            <ContextMenu.Root key={tab.key} onOpenChange={openMenu}>
              <ContextMenu.Trigger render={element} />
              <DropdownMenu.Content className={MENU_CONTENT} style={MENU_POSITIONER_STYLE}>
                {tab.menu.items}
              </DropdownMenu.Content>
            </ContextMenu.Root>
          ) : element
        })}
        <div className="min-w-0 flex-1 border-b border-kumo-line" />
      </div>
      {trailing && (
        <div className="flex shrink-0 items-center gap-0.5 border-b border-kumo-line px-1.5">{trailing}</div>
      )}
    </div>
  )
}

export default PaneTabStrip
