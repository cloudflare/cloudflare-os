import { Fragment, useRef } from 'react'
import { ArrowLeft02Icon, Logout05Icon, type Icon } from '@/components/icons'
import { cn } from '@cloudflare/kumo/utils'
import { Button, ConfirmMenu, LinkButton, Tooltip, useScrollFadeFallback } from '@gadgets/ui'
import { SettingsItemIcon } from './SettingsItemIcon'
import { RailDivider } from './Sidebar'
import { useWorkspaceUnderlay } from './useWorkspaceUnderlay'

/** One part of the settings, as the ways to it name it. */
export type SettingsNavItem = {
  id: string
  label: string
  icon: Icon
  /** A one-colour icon's address, drawn in its place, as a tool's app has (`icon` where it cannot be drawn). */
  iconUrl?: string
  /** What is in it, in a few words, where there is room to say. */
  summary?: string
  /** Its address, so that it can be opened in another tab, where it is listed as a link. */
  href?: string
  /** How many things in it wait for whoever is looking, said at its end. Nothing is said of none. */
  waiting?: number
  /** Marked as having something new to see, where there is no number to say. */
  marked?: boolean
}

/** Parts that belong together, under what they have in common, where that is said: the user's own have no heading. */
export type SettingsNavGroup = { label?: string; items: SettingsNavItem[] }

export type SettingsSidebarProps = {
  /** What the parts are parts of, said at the top and of the way out: the settings, unless said. */
  title?: string
  groups: SettingsNavGroup[]
  /** The id of the part that is showing. */
  current?: string
  onSelect: (id: string) => void
  /** Leaves the settings, by the way back over the parts. */
  onClose: () => void
  /** Drawn as a rail one button wide: the same buttons in a column, each part its icon. */
  collapsed?: boolean
  /** Signs out of this browser, asked first, from the foot of the sidebar. */
  onSignOut?: () => void
}

const underlay = 'pointer-events-none absolute inset-x-0 top-0 -z-10 h-0 rounded-2xl bg-kumo-fill'

/** What a part's name says after it for whoever cannot see its mark. */
const waitingLabel = ({ label, waiting, marked }: SettingsNavItem) =>
  waiting ? `${label}, ${waiting} waiting` : marked ? `${label}, something new` : label

/** How many things wait in a part, at the end of its line, or a dot where there is only something new. */
const WaitingMark = ({ waiting, marked }: Pick<SettingsNavItem, 'waiting' | 'marked'>) => {
  if (waiting) return <span aria-hidden="true" className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-kumo-brand px-1.5 text-xs font-semibold text-white tabular-nums">{waiting}</span>
  if (marked) return <span aria-hidden="true" className="mr-1.5 size-2 shrink-0 rounded-full bg-kumo-brand" />
  return null
}

/**
 * One group of the parts, under what they have in common: each a line with its icon and its name,
 * with one highlight shared between the one showing and the one pointed at, as the workspaces
 * have (`useWorkspaceUnderlay`). A group has a highlight of its own, which does not cross to the
 * next over what is said between them.
 */
const PartGroup = ({ group, current, onSelect }: { group: SettingsNavGroup; current?: string; onSelect: (id: string) => void }) => {
  const { listRef, underlayRef, hoverUnderlayRef } = useWorkspaceUnderlay('[data-nav-row]')
  return (
    <div role={group.label ? 'group' : undefined} aria-label={group.label} className="flex shrink-0 flex-col">
      {group.label && <p aria-hidden="true" className="px-3 pb-1.5 text-xs font-medium text-kumo-subtle">{group.label}</p>}
      <div ref={listRef} className="relative isolate flex flex-col">
        <div ref={underlayRef} aria-hidden="true" className={underlay} />
        <div ref={hoverUnderlayRef} aria-hidden="true" className={underlay} />
        {group.items.map((item) => {
          const { id, label, icon: Glyph, iconUrl, href } = item
          return (
          <LinkButton
            key={id}
            href={href}
            data-nav-row=""
            aria-label={waitingLabel(item)}
            aria-current={id === current ? 'page' : undefined}
            onClick={() => onSelect(id)}
            className={cn(
              // A rectangular hit area keeps hover stable at the rounded corners as the underlay grows.
              "relative after:absolute after:inset-0 after:content-['']",
              'flex w-full cursor-pointer items-center gap-2.5 rounded-2xl px-3 py-2 text-left text-(length:--control-text) font-medium text-kumo-default',
              'not-data-underlay:hover:bg-kumo-fill not-data-underlay:aria-[current=page]:bg-kumo-fill',
            )}
          >
            <SettingsItemIcon icon={Glyph} iconUrl={iconUrl} className="size-[1.125em] shrink-0 text-kumo-subtle" />
            <span className="min-w-0 flex-1 truncate">{label}</span>
            <WaitingMark waiting={item.waiting} marked={item.marked} />
          </LinkButton>
          )
        })}
      </div>
    </div>
  )
}

/**
 * The sidebar while the settings show, in the app's own sidebar's place: the way back out where
 * the logo is, and the settings' parts under it, each group under its name. Nothing of the app's
 * own sidebar stays, the user's menu included: the way out is the one at the top.
 */
export const SettingsSidebar = ({ title = 'Settings', groups, current, onSelect, onClose, collapsed = false, onSignOut }: SettingsSidebarProps) => {
  const scrollRef = useRef<HTMLElement>(null)
  useScrollFadeFallback(scrollRef)
  const leave = `Close ${title.toLowerCase()}`
  const back = <Button icon={ArrowLeft02Icon} aria-label={leave} title={leave} onClick={onClose} />

  if (collapsed) {
    return (
      // As wide as `AppShell`'s rail: a button, with room around it.
      <div className="flex min-h-0 flex-1 flex-col items-center px-2 py-2.5">
        <header className="flex flex-col items-center">
          {back}
          <RailDivider />
        </header>
        {/* Scrolled with no scrollbar, with room at its sides for the buttons' rings. */}
        <nav ref={scrollRef} aria-label={title} className="chat-fade sidebar-fade -mx-1 flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-1 py-1 -my-1 [scrollbar-width:none]">
          {groups.map((group, index) => (
            <Fragment key={group.label ?? index}>
              {index > 0 && <RailDivider />}
              <div role={group.label ? 'group' : undefined} aria-label={group.label} className="flex shrink-0 flex-col gap-1.5">
                {group.items.map((item) => {
                  const { id, icon, iconUrl } = item
                  return (
                    <Tooltip key={id} content={waitingLabel(item)} side="right">
                      <span className="relative flex">
                        <Button
                          icon={iconUrl ? <SettingsItemIcon icon={icon} iconUrl={iconUrl} /> : icon}
                          aria-label={waitingLabel(item)}
                          aria-current={id === current ? 'page' : undefined}
                          onClick={() => onSelect(id)}
                          className="aria-[current=page]:bg-kumo-tint"
                        />
                        {(item.waiting || item.marked) && <span aria-hidden="true" className="pointer-events-none absolute -top-0.5 -right-0.5 size-2.5 rounded-full bg-kumo-brand ring-2 ring-kumo-canvas" />}
                      </span>
                    </Tooltip>
                  )
                })}
              </div>
            </Fragment>
          ))}
        </nav>
        {onSignOut && (
          <footer className="flex shrink-0 pt-2">
            <ConfirmMenu icon={Logout05Icon} aria-label="Sign out" triggerVariant="ghost" side="top" align="start" title="Sign out?" description="You’ll need to sign in again to use the Workshop in this browser." confirmLabel="Sign out" onConfirm={onSignOut} />
          </footer>
        )}
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-1.5 py-2.5">
      <header className="flex items-center gap-2.5">
        {back}
        <h2 className="min-w-0 truncate text-(length:--control-text) font-medium text-kumo-default">{title}</h2>
      </header>
      <nav ref={scrollRef} aria-label={title} className="chat-fade sidebar-fade -mx-1 -mb-1 flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-1 [scrollbar-width:none]">
        {groups.map((group, index) => <PartGroup key={group.label ?? index} group={group} current={current} onSelect={onSelect} />)}
      </nav>
      {onSignOut && (
        <footer className="flex shrink-0">
          <ConfirmMenu
            label="Sign out"
            icon={Logout05Icon}
            triggerVariant="ghost"
            triggerClassName="w-full justify-start"
            side="top"
            align="start"
            title="Sign out?"
            description="You’ll need to sign in again to use the Workshop in this browser."
            confirmLabel="Sign out"
            onConfirm={onSignOut}
          />
        </footer>
      )}
    </div>
  )
}
