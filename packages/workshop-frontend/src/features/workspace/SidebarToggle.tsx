import { SidebarSimple } from '@phosphor-icons/react'
import { usePageSidebarToggle } from '../../components/AppShell/sidebarCollapse'
import { SHORTCUTS } from '../sidebar/useSidebarKeys'
import TitleBarButton from './TitleBarButton'

/**
 * The shell sidebar's toggle, at the left end of the workspace page's top row: the chat's title
 * bar, or the pane's tabs when no chat is shown. While mounted, the sidebar leaves the toggle to it.
 */
const SidebarToggle = () => {
  const { collapsed, onToggle } = usePageSidebarToggle()
  return (
    <TitleBarButton label={`${collapsed ? 'Show' : 'Hide'} sidebar (${SHORTCUTS.toggleSidebar})`} onClick={onToggle}>
      <SidebarSimple size={16} />
    </TitleBarButton>
  )
}

export default SidebarToggle
