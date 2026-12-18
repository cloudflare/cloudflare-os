import { WifiSlash } from '@phosphor-icons/react'
import { Tooltip } from '@cloudflare/kumo'
import ReconnectingChip from '../ReconnectingChip'
import { useConnectionLost } from '../../RpcContext'
import { AnnouncementMarkdown, useAnnouncement } from '../../TopBarNotice'

/**
 * The shell's status lines, pinned above the sidebar's footer: the reconnecting chip while the
 * connection is down, and the deployment's admin notice. Collapsed to the icon rail, the notice is
 * dropped and the chip shrinks to an icon.
 */
const SidebarStatus = ({ collapsed }: { collapsed: boolean }) => {
  const connectionLost = useConnectionLost()
  const notice = useAnnouncement()

  if (collapsed) {
    if (!connectionLost) return null
    return (
      <div className="flex shrink-0 justify-center py-2">
        <Tooltip
          content="Reconnecting…"
          render={(
            <span role="status" aria-label="Reconnecting…" className="flex h-7 w-7 items-center justify-center text-kumo-warning">
              <WifiSlash size={15} aria-hidden="true" />
            </span>
          )}
        />
      </div>
    )
  }

  if (!connectionLost && !notice) return null
  return (
    <div className="flex shrink-0 flex-col items-start gap-2 border-t border-kumo-line px-3 py-2">
      {connectionLost && <ReconnectingChip />}
      {notice && (
        <div className="max-h-24 w-full overflow-y-auto break-words text-[12px] leading-4 text-kumo-subtle">
          <AnnouncementMarkdown notice={notice} />
        </div>
      )}
    </div>
  )
}

export default SidebarStatus
