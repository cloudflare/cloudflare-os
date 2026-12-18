import type { ReactNode } from 'react'
import SidebarToggle from './SidebarToggle'

/**
 * The one-row title bar over a chat (and its details rail), as a harness window has: the sidebar
 * toggle, the `Project ▸ Chat` breadcrumb with what qualifies it after it (the chat's menu, or a
 * shared gadget's owner), and the page's controls at the right end. A pane opened beside the chat
 * has its own top row, its tabs, at the same height.
 */
const TitleBar = ({ breadcrumb, afterBreadcrumb, trailing }: {
  breadcrumb: ReactNode
  afterBreadcrumb: ReactNode
  trailing: ReactNode
}) => (
  <header className="flex h-11 shrink-0 items-center gap-1 border-b border-kumo-line bg-kumo-base pr-2 pl-2">
    <SidebarToggle />
    <nav aria-label="Breadcrumb" className="ml-1 flex min-w-0 items-center gap-0.5">{breadcrumb}</nav>
    {afterBreadcrumb}
    <div className="min-w-4 flex-1" />
    <div className="flex shrink-0 items-center gap-1">{trailing}</div>
  </header>
)

export default TitleBar
