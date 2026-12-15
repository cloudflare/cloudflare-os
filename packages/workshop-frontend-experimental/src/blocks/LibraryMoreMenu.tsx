import {
  AppWindowIcon, Delete02Icon, LayersPlusIcon, Link04Icon, LinkSquare02Icon, MoreHorizontalIcon, PaintBoardIcon, PenIcon,
  Settings02Icon, UserAdd01Icon,
} from '@/components/icons'
import { type ButtonProps, DropdownMenu } from '@gadgets/ui'
import { SidebarPinItem, type SidebarPinning } from './SidebarPinning'

/** What can be done to an output from its more menu, besides opening it: each left out for whoever may not. */
export type LibraryMoreActions = {
  /** Gives it another title, typed where its title is. */
  onRename?: (title: string) => void
  /** Invites people to use it. */
  onInvite?: () => void
  /** Goes to where its icon is changed, in its settings. */
  onChangeIcon?: () => void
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
  onOpen: () => void
  /** Has its title typed where it is, which `LibraryMoreActions.onRename` then keeps. */
  onRename?: () => void
  /** Whether it is pinned to the sidebar, and the way to pin or unpin it there. */
  sidebar?: SidebarPinning
  /** The trigger Button's variant: ghost over a list, as its star is. */
  triggerVariant?: ButtonProps['variant']
  /** Styles the button the menu opens from. */
  triggerClassName?: string
}

const copyLink = (href: string) => {
  // Refused without permission, and missing on a page not served securely: nothing is copied.
  navigator.clipboard.writeText(new URL(href, window.location.href).href).catch(() => {})
}

/** What `LibraryMoreItems` lists, for an output. */
export type LibraryMoreItemsProps = Omit<LibraryMoreMenuProps, 'title' | 'triggerVariant' | 'triggerClassName'>

/**
 * What else can be done with an output on the Library page: open it, here or from its address in
 * another tab, and copy its link, and pin it to the sidebar or unpin it; then, for whoever builds in its workspace, rename it, change its icon, invite people to it, go to its settings and create a template from it; and after a line, delete it, which asks first.
 * In a `DropdownMenu` or a `ContextMenu`.
 */
export const LibraryMoreItems = ({ href, onOpen, onRename, sidebar, onInvite, onChangeIcon, onOpenSettings, onCreateTemplate, onDelete }: LibraryMoreItemsProps) => (
  <>
    <DropdownMenu.Item icon={AppWindowIcon} onSelect={onOpen}>Open</DropdownMenu.Item>
    {href && (
      <>
        <DropdownMenu.Item icon={LinkSquare02Icon} onSelect={() => window.open(href, '_blank', 'noopener')}>Open in new tab</DropdownMenu.Item>
        <DropdownMenu.Item icon={Link04Icon} onSelect={() => copyLink(href)}>Copy link</DropdownMenu.Item>
      </>
    )}
    {sidebar && <SidebarPinItem {...sidebar} />}
    {(onRename || onInvite || onOpenSettings || onCreateTemplate) && <DropdownMenu.Separator />}
    {onRename && <DropdownMenu.Item icon={PenIcon} onSelect={onRename}>Rename</DropdownMenu.Item>}
    {onChangeIcon && <DropdownMenu.Item icon={PaintBoardIcon} onSelect={onChangeIcon}>Change icon</DropdownMenu.Item>}
    {onInvite && <DropdownMenu.Item icon={UserAdd01Icon} onSelect={onInvite}>Invite user…</DropdownMenu.Item>}
    {onOpenSettings && <DropdownMenu.Item icon={Settings02Icon} onSelect={onOpenSettings}>Gadget settings</DropdownMenu.Item>}
    {onCreateTemplate && <DropdownMenu.Item icon={LayersPlusIcon} onSelect={onCreateTemplate}>Create blueprint…</DropdownMenu.Item>}
    {onDelete && <DropdownMenu.Separator />}
    {onDelete && <DropdownMenu.Item icon={Delete02Icon} danger onSelect={onDelete}>Delete…</DropdownMenu.Item>}
  </>
)

/** `LibraryMoreItems`, from a button. */
export const LibraryMoreMenu = ({ title, triggerVariant = 'ghost', triggerClassName, ...items }: LibraryMoreMenuProps) => (
  <DropdownMenu icon={MoreHorizontalIcon} aria-label={`More for ${title}`} triggerVariant={triggerVariant} triggerClassName={triggerClassName} align="end">
    <LibraryMoreItems {...items} />
  </DropdownMenu>
)
