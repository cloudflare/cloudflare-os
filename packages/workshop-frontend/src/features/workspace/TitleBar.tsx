import type { ReactNode } from 'react'
import { SidebarSimple } from '@phosphor-icons/react'
import { usePageSidebarToggle } from '../../components/AppShell/sidebarCollapse'
import { SHORTCUTS } from '../sidebar/useSidebarKeys'
import TitleBarButton from './TitleBarButton'

/**
 * The workspace page's one-row title bar, as a harness window has: the sidebar toggle, the
 * `Project ▸ Chat` breadcrumb with the chat's menu and branch chip after it, and the page's
 * controls at the right end.
 */
const TitleBar = ({ breadcrumb, chatMenu, branchChip, trailing }: {
  breadcrumb: ReactNode
  chatMenu: ReactNode
  branchChip: ReactNode
  trailing: ReactNode
}) => {
  const { collapsed, onToggle } = usePageSidebarToggle()
  return (
    <header className="flex h-11 shrink-0 items-center gap-1 border-b border-kumo-line bg-kumo-base pr-2 pl-2">
      <TitleBarButton
        label={`${collapsed ? 'Show' : 'Hide'} sidebar (${SHORTCUTS.toggleSidebar})`}
        onClick={onToggle}
      >
        <SidebarSimple size={16} />
      </TitleBarButton>
      <nav aria-label="Breadcrumb" className="ml-1 flex min-w-0 items-center gap-0.5">{breadcrumb}</nav>
      {chatMenu}
      {branchChip && <div className="ml-1 flex min-w-0 shrink-0">{branchChip}</div>}
      <div className="min-w-4 flex-1" />
      <div className="flex shrink-0 items-center gap-1">{trailing}</div>
    </header>
  )
}

export default TitleBar
