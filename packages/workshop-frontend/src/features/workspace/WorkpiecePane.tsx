import type { ReactNode } from 'react'
import PaneTabStrip, { type PaneTab } from './PaneTabStrip'

/** One of the active tab's own views (a gadget's UI, Code, Bindings, Console, Commits). */
export type PaneView<V extends string> = { value: V; label: string; count?: number }

/**
 * The workpiece pane: a strip of tabs, one per opened workpiece (and the action log while open),
 * then the active tab's own views as quiet text tabs with its controls at the right, then what
 * that view shows, given as `children`.
 */
const WorkpiecePane = <V extends string>({ strip, views, activeView, onViewSelect, controls, children }: {
  strip: {
    tabs: readonly PaneTab[]
    activeKey: string | null
    renaming: string | null
    onSelect: (key: string) => void
    onClose: (key: string) => void
    onRename: (key: string, title: string) => void
    onRenamingChange: (key: string | null) => void
    trailing: ReactNode
  }
  views: readonly PaneView<V>[]
  activeView: V | null
  onViewSelect: (view: V) => void
  controls: ReactNode
  children: ReactNode
}) => (
  <section aria-label="Workpiece pane" className="flex h-full min-w-0 flex-col bg-kumo-base">
    <PaneTabStrip {...strip} />
    {(views.length > 0 || controls) && (
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-kumo-line px-2">
        <div role="tablist" aria-label="Views" className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
          {views.map(view => {
            const active = view.value === activeView
            return (
              <button
                key={view.value}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onViewSelect(view.value)}
                className={`flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring ${
                  active ? 'bg-kumo-tint text-kumo-strong' : 'text-kumo-subtle hover:text-kumo-default'
                }`}
              >
                {view.label}
                {view.count !== undefined && view.count > 0 && (
                  <span className="text-[11px] tabular-nums text-kumo-inactive">{view.count}</span>
                )}
              </button>
            )
          })}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">{controls}</div>
      </div>
    )}
    <div className="relative min-h-0 flex-1">{children}</div>
  </section>
)

export default WorkpiecePane
