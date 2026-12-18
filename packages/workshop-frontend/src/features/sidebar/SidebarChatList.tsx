import type { SidebarLooseChat } from './sidebarModel'
import type { OpenLocation } from './useOpenLocation'
import SidebarLooseChatRow from './SidebarLooseChatRow'
import SidebarQuietLine from './SidebarQuietLine'

/** The Chats view: the chats that are not in a project, newest first. */
const SidebarChatList = ({ chats, loading, open, now }: {
  chats: SidebarLooseChat[]
  loading: boolean
  open: OpenLocation
  now: number
}) => (
  <section aria-label="Chats" className="flex flex-col pt-1">
    {/* Until every snapshot is in, a project may still look like a loose chat, whose Delete would
        take the whole workspace. */}
    {!loading && chats.length > 0
      ? chats.map((item) => (
        <SidebarLooseChatRow
          key={item.workspace.id}
          item={item}
          selected={open.workspaceId === item.workspace.id}
          now={now}
        />
      ))
      : <SidebarQuietLine>{loading ? 'Loading…' : 'No chats outside projects'}</SidebarQuietLine>}
  </section>
)

export default SidebarChatList
