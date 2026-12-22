import { useState } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { LinkButton, Tabs } from '@gadgets/ui'
import { FOCUS_RING } from '@/components/focusRing'
import { GadgetIcon } from '@/components/GadgetIcon'
import { gadgetLookOf } from '@/components/gadgetLook'
import { AppWindowIcon, ArrowRight01Icon } from '@/components/icons'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import { ChatsPausedMark } from './ChatsPausedMark'
import { StartShortcuts, type StartShortcutApp, type StartShortcutsProps, type StartShortcutWorkspace } from './StartShortcuts'
import { workspaceName } from './workspaceName'

/** An app/gadget item shown in the start launcher. */
export type LauncherApp = StartShortcutApp & {
  /** The workspace this app lives in, shown as quiet context when helpful. */
  workspaceTitle?: string
}

/** A workspace item shown in the start launcher. */
export type LauncherWorkspace = StartShortcutWorkspace

export type StartLauncherProps = {
  /** Which prototype layout to render under the composer. */
  variant: 'tabs' | 'launcher'
  /** Apps/gadgets sorted by recency (starred first), for the Apps tab and Your Apps shelf. */
  apps: LauncherApp[]
  /** Workspaces sorted by recency (starred first), for the Workspaces tab and Recent Workspaces shelf. */
  workspaces: LauncherWorkspace[]
  /** Stock shortcuts props, rendered inside the `All` tab of the `tabs` variant. */
  shortcuts: StartShortcutsProps
  onSelectApp: (app: LauncherApp) => void
  onSelectWorkspace: (workspace: LauncherWorkspace) => void
  onSeeAllApps: () => void
  onSeeAllWorkspaces: () => void
}

type TabKey = 'apps' | 'workspaces' | 'all'

const TILE_WIDTH = 'w-1/5 max-sm:w-1/4'
const TILE_LINK = 'flex w-full flex-col items-center gap-2 rounded-2xl px-1.5 pt-3 pb-2.5 transition-colors hover:bg-kumo-fill'
const MEDALLION = 'relative grid size-12 shrink-0 place-items-center rounded-2xl bg-kumo-fill'
const TILE_TITLE = 'line-clamp-2 w-full text-center text-xs/tight font-medium wrap-break-word hyphens-auto text-kumo-default'

const AppTile = ({
  app,
  onSelect,
}: {
  app: LauncherApp
  onSelect: () => void
}) => (
  <div className={cn('min-w-0', TILE_WIDTH)}>
    <LinkButton
      href={app.href}
      onClick={onSelect}
      aria-label={app.waiting ? `${app.title}, needs your attention` : app.title}
      className={cn(TILE_LINK, FOCUS_RING)}
    >
      <span className={MEDALLION}>
        <GadgetIcon {...gadgetLookOf(app.look, app.icon)} className="size-5" />
        {(app.waiting ?? 0) > 0 && (
          <span
            aria-hidden="true"
            className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full bg-kumo-warning ring-2 ring-kumo-base"
          />
        )}
      </span>
      <span className={TILE_TITLE}>{app.title}</span>
    </LinkButton>
  </div>
)

const WorkspaceTile = ({
  workspace,
  onSelect,
}: {
  workspace: LauncherWorkspace
  onSelect: () => void
}) => (
  <div className={cn('min-w-0', TILE_WIDTH)}>
    <LinkButton
      href={workspace.href}
      onClick={onSelect}
      aria-label={workspaceName(workspace)}
      className={cn(TILE_LINK, FOCUS_RING)}
    >
      <span className={MEDALLION}>
        <WorkspaceIcon label={workspace.workspaceLabel} {...workspace.workspaceLook} />
        {workspace.chatsPaused && <ChatsPausedMark unnamed className="absolute -top-1 -right-1 rounded-full bg-kumo-base" />}
        {(workspace.attention || workspace.unread) && (
          <span
            aria-hidden="true"
            className={cn(
              'absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-kumo-base',
              workspace.attention ? 'bg-kumo-warning' : 'bg-kumo-brand',
            )}
          />
        )}
      </span>
      <span className={TILE_TITLE}>{workspace.title}</span>
    </LinkButton>
  </div>
)

const ShelfHeader = ({
  title,
  onSeeAll,
}: {
  title: string
  onSeeAll: () => void
}) => (
  <div className="flex items-center justify-between px-2 pb-1">
    <h2 className="text-xs font-medium text-kumo-subtle">{title}</h2>
    <button
      type="button"
      onClick={onSeeAll}
      className={cn(
        'inline-flex cursor-pointer items-center gap-0.5 rounded-full px-2 py-0.5 text-xs font-medium text-kumo-subtle transition-colors hover:bg-kumo-fill hover:text-kumo-default',
        FOCUS_RING,
      )}
    >
      See all
      <ArrowRight01Icon aria-hidden="true" className="size-3.5" />
    </button>
  </div>
)

const EmptyAppsNote = ({ onSeeAll }: { onSeeAll: () => void }) => (
  <div className="flex items-center justify-between gap-3 rounded-2xl bg-kumo-fill/50 px-4 py-3 text-sm text-kumo-subtle">
    <div className="flex items-center gap-2.5">
      <AppWindowIcon aria-hidden="true" className="size-4 shrink-0" />
      <span>Apps you build will show up here for one-click launch.</span>
    </div>
    <button
      type="button"
      onClick={onSeeAll}
      className={cn(
        'shrink-0 cursor-pointer rounded-full px-2.5 py-1 text-xs font-medium text-kumo-default transition-colors hover:bg-kumo-fill',
        FOCUS_RING,
      )}
    >
      Browse
    </button>
  </div>
)

/**
 * Prototype start-page launcher below the composer:
 * - `tabs`: segmented `Apps` / `Workspaces` / `All` tabs over the borderless tile grid.
 * - `launcher`: airy two-shelf launcher (`Your apps` + `Workspaces`) directly on the canvas.
 */
export const StartLauncher = ({
  variant,
  apps,
  workspaces,
  shortcuts,
  onSelectApp,
  onSelectWorkspace,
  onSeeAllApps,
  onSeeAllWorkspaces,
}: StartLauncherProps) => {
  const [tab, setTab] = useState<TabKey>('apps')

  if (variant === 'tabs') {
    const visibleApps = apps.slice(0, 10)
    const visibleWorkspaces = workspaces.slice(0, 10)
    return (
      <section aria-label="Apps and workspaces" className="flex w-full max-w-lg flex-col items-center gap-3">
        <Tabs
          value={tab}
          onValueChange={(value) => setTab(value as TabKey)}
          aria-label="Start page view"
          tabs={[
            { value: 'apps', label: 'Apps' },
            { value: 'workspaces', label: 'Workspaces' },
            { value: 'all', label: 'All' },
          ]}
          className="w-full items-center gap-3"
        >
          {tab === 'all'
            ? <StartShortcuts {...shortcuts} />
            : tab === 'apps'
              ? (
                  <div className="flex w-full flex-col gap-1">
                    {visibleApps.length > 0
                      ? (
                          <div className="flex flex-wrap justify-center">
                            {visibleApps.map((app) => (
                              <AppTile key={app.id} app={app} onSelect={() => onSelectApp(app)} />
                            ))}
                          </div>
                        )
                      : <EmptyAppsNote onSeeAll={onSeeAllApps} />}
                    {apps.length > visibleApps.length && (
                      <div className="flex justify-center pt-1">
                        <button
                          type="button"
                          onClick={onSeeAllApps}
                          className={cn(
                            'inline-flex cursor-pointer items-center gap-1 rounded-full px-3 py-1 text-xs font-medium text-kumo-subtle transition-colors hover:bg-kumo-fill hover:text-kumo-default',
                            FOCUS_RING,
                          )}
                        >
                          See all {apps.length} apps
                          <ArrowRight01Icon aria-hidden="true" className="size-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                )
              : (
                  <div className="flex w-full flex-col gap-1">
                    {visibleWorkspaces.length > 0
                      ? (
                          <div className="flex flex-wrap justify-center">
                            {visibleWorkspaces.map((workspace) => (
                              <WorkspaceTile key={workspace.id} workspace={workspace} onSelect={() => onSelectWorkspace(workspace)} />
                            ))}
                          </div>
                        )
                      : (
                          <p className="py-3 text-center text-sm text-kumo-subtle">
                            Start a conversation above to create your first workspace.
                          </p>
                        )}
                    {workspaces.length > visibleWorkspaces.length && (
                      <div className="flex justify-center pt-1">
                        <button
                          type="button"
                          onClick={onSeeAllWorkspaces}
                          className={cn(
                            'inline-flex cursor-pointer items-center gap-1 rounded-full px-3 py-1 text-xs font-medium text-kumo-subtle transition-colors hover:bg-kumo-fill hover:text-kumo-default',
                            FOCUS_RING,
                          )}
                        >
                          See all {workspaces.length} workspaces
                          <ArrowRight01Icon aria-hidden="true" className="size-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                )}
        </Tabs>
      </section>
    )
  }

  // `launcher`: airy two-shelf launcher directly on the white canvas, no heavy boxes.
  const shelfApps = apps.slice(0, 5)
  const shelfWorkspaces = workspaces.slice(0, 5)
  return (
    <section aria-label="App launcher" className="flex w-full max-w-lg flex-col gap-5">
      <div>
        <ShelfHeader title="Your apps" onSeeAll={onSeeAllApps} />
        {shelfApps.length > 0
          ? (
              <div className="flex flex-wrap">
                {shelfApps.map((app) => (
                  <AppTile key={app.id} app={app} onSelect={() => onSelectApp(app)} />
                ))}
              </div>
            )
          : <EmptyAppsNote onSeeAll={onSeeAllApps} />}
      </div>
      {shelfWorkspaces.length > 0 && (
        <div className="border-t border-kumo-line/50 pt-4">
          <ShelfHeader title="Workspaces" onSeeAll={onSeeAllWorkspaces} />
          <div className="flex flex-wrap">
            {shelfWorkspaces.map((workspace) => (
              <WorkspaceTile key={workspace.id} workspace={workspace} onSelect={() => onSelectWorkspace(workspace)} />
            ))}
          </div>
        </div>
      )}
    </section>
  )
}
