import { Tabs } from '@cloudflare/kumo'
import type { SidebarView } from './sidebarPrefs'

const VIEW_TABS: { value: SidebarView; label: string }[] = [
  { value: 'chats', label: 'Chats' },
  { value: 'projects', label: 'Projects' },
]

// The selected tab is drawn on the tab itself, in place of Kumo's sliding indicator. The indicator
// sits inside the tab list, which Kumo watches for overflow, and eases to its new size after the
// list resizes: as the sidebar narrows it sticks out past the list for a moment, Kumo sees the
// overflow then, and nothing makes it look again once the indicator settles, so its scroll arrow
// stays until the list next resizes.
const LIST = [
  'w-full [&>[role=tab]]:flex-1 [&>[role=tab]]:justify-center',
  '[&>[aria-selected=true]]:rounded [&>[aria-selected=true]]:bg-kumo-base',
  '[&>[aria-selected=true]]:shadow-sm [&>[aria-selected=true]]:inset-ring [&>[aria-selected=true]]:inset-ring-kumo-line',
].join(' ')

/** The sidebar's Chats | Projects toggle, its two halves sharing the sidebar's width. */
const SidebarViewTabs = ({ view, onViewChange }: {
  view: SidebarView
  onViewChange: (view: SidebarView) => void
}) => (
  <Tabs
    variant="segmented"
    size="sm"
    tabs={VIEW_TABS}
    value={view}
    onValueChange={(value) => onViewChange(value === 'chats' ? 'chats' : 'projects')}
    className="w-full"
    listClassName={LIST}
    indicatorClassName="hidden"
  />
)

export default SidebarViewTabs
