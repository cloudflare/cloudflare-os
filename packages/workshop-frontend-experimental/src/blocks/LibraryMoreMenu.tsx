import { Fragment, type ReactNode } from 'react'
import {
  DashboardSquareAddIcon, DashboardSquareRemoveIcon, Delete02Icon, LayersPlusIcon, Link04Icon, LinkSquare02Icon, MoreHorizontalIcon, PenIcon,
  Settings02Icon, UserAdd01Icon,
} from '@/components/icons'
import { cn } from '@cloudflare/kumo/utils'
import { type ButtonProps, DropdownMenu, LIST_ACTION } from '@gadgets/ui'
import { GadgetLookSubmenu, type GadgetLookChange } from './GadgetIconPicker'
import { SidebarPinItem, type SidebarPinning } from './SidebarPinning'

/** What can be done to an output from its more menu, besides opening it: each left out for whoever may not. */
export type LibraryMoreActions = {
  /** Gives it another title, typed where its title is. */
  onRename?: (title: string) => void
  /** Invites people to use it. */
  onInvite?: () => void
  /** Its icon, which can be changed from the menu (`GadgetLookSubmenu`). */
  changeIcon?: GadgetLookChange
  /** Goes to its settings. */
  onOpenSettings?: () => void
  /** Creates a template from it, or releases its changes as a template's next version. */
  onCreateTemplate?: () => void
  /** Asks whether to delete it. */
  onDelete?: () => void
}

export type LibraryMoreMenuProps = Omit<LibraryMoreActions, 'onRename'> & {
  /** The output's title, for the menu's name. */
  title: string
  /** Its page, which it is opened in another tab at and its link is copied from. */
  href?: string
  /** Has its title typed where it is, which `LibraryMoreActions.onRename` then keeps. */
  onRename?: () => void
  /** Whether it is pinned to the sidebar, and the way to pin or unpin it there. */
  sidebar?: SidebarPinning
  /** Whether it is starred (shown on the start page), and the way to toggle that. */
  star?: { starred: boolean; onStarredChange: (starred: boolean) => void }
  /** The trigger Button's variant: ghost over a list, as its star is. */
  triggerVariant?: ButtonProps['variant']
  /** Styles the button the menu opens from. */
  triggerClassName?: string
}

const copyLink = (href: string) => {
  // Refused without permission, and missing on a page not served securely: nothing is copied.
  navigator.clipboard.writeText(new URL(href, window.location.href).href).catch(() => {})
}

const grouped = (groups: ReactNode[][]) => {
  const shown = groups.map((items) => items.filter(Boolean)).filter((items) => items.length > 0)
  return shown.map((items, index) => (
    <Fragment key={index}>
      {index > 0 && <DropdownMenu.Separator />}
      {items}
    </Fragment>
  ))
}

/** What `LibraryMoreItems` lists, for an output. */
export type LibraryMoreItemsProps = Omit<LibraryMoreMenuProps, 'title' | 'triggerVariant' | 'triggerClassName'>

/**
 * What else can be done with an output on the Library page: open it in another tab or copy its
 * link; pin it to the sidebar or add it to the start page; then, for whoever builds in its
 * workspace, rename it, change its icon, invite people to it, go to its settings and create a template from it; and
 * after a line, delete it, which asks first. In a `DropdownMenu` or a `ContextMenu`.
 */
export const LibraryMoreItems = ({ href, onRename, sidebar, star, onInvite, changeIcon, onOpenSettings, onCreateTemplate, onDelete }: LibraryMoreItemsProps) => grouped([
  [
    href && <DropdownMenu.Item key="tab" icon={LinkSquare02Icon} onSelect={() => window.open(href, '_blank', 'noopener')}>Open in new tab</DropdownMenu.Item>,
    href && <DropdownMenu.Item key="link" icon={Link04Icon} onSelect={() => copyLink(href)}>Copy link</DropdownMenu.Item>,
  ],
  [
    sidebar && <SidebarPinItem key="pin" {...sidebar} />,
    star && (
      <DropdownMenu.Item key="star" icon={star.starred ? DashboardSquareRemoveIcon : DashboardSquareAddIcon} onSelect={() => star.onStarredChange(!star.starred)}>
        {star.starred ? 'Remove from start page' : 'Add to start page'}
      </DropdownMenu.Item>
    ),
  ],
  [
    onRename && <DropdownMenu.Item key="rename" icon={PenIcon} onSelect={onRename}>Rename</DropdownMenu.Item>,
    changeIcon && <GadgetLookSubmenu key="icon" {...changeIcon} />,
    onInvite && <DropdownMenu.Item key="invite" icon={UserAdd01Icon} onSelect={onInvite}>Invite user…</DropdownMenu.Item>,
    onOpenSettings && <DropdownMenu.Item key="settings" icon={Settings02Icon} onSelect={onOpenSettings}>Gadget settings</DropdownMenu.Item>,
    onCreateTemplate && <DropdownMenu.Item key="template" icon={LayersPlusIcon} onSelect={onCreateTemplate}>Create blueprint…</DropdownMenu.Item>,
  ],
  [
    onDelete && <DropdownMenu.Item key="delete" icon={Delete02Icon} danger onSelect={onDelete}>Delete…</DropdownMenu.Item>,
  ],
])

/** `LibraryMoreItems`, from a button. */
export const LibraryMoreMenu = ({ title, triggerVariant = 'ghost', triggerClassName, ...items }: LibraryMoreMenuProps) => (
  <DropdownMenu
    icon={MoreHorizontalIcon}
    aria-label={`More for ${title}`}
    triggerVariant={triggerVariant}
    triggerClassName={cn(triggerVariant === 'ghost' && LIST_ACTION, triggerClassName)}
    align="end"
  >
    <LibraryMoreItems {...items} />
  </DropdownMenu>
)
