import { Tooltip } from '@cloudflare/kumo'
import { ShareNetwork, UsersThree } from '@phosphor-icons/react'

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/**
 * The title bar's Share, which shares the whole workspace (Build): the project, or for a chat
 * outside a project the workspace it is the one chat of. A gadget has its own Share, in the pane.
 * Says "Shared" while anyone else has access or a share link is live.
 */
const ShareButton = ({ people, links, kind, onClick }: {
  /** Collaborators, the owner aside. */
  people: number
  /** Share links that grant something now. */
  links: number
  /** What the sidebar shows the workspace as. */
  kind: 'project' | 'chat'
  onClick: () => void
}) => {
  const shared = people > 0 || links > 0
  const what = kind === 'project' ? 'this project' : "this chat's workspace"
  const tooltip = shared
    ? `Shared with ${[people > 0 && count(people, 'collaborator', 'collaborators'), links > 0 && count(links, 'share link', 'share links')]
      .filter(Boolean).join(' and ')}; manage who has ${what}`
    : `Share ${what}`
  const Icon = shared ? UsersThree : ShareNetwork
  return (
    <Tooltip
      content={tooltip}
      side="bottom"
      render={(
        <button
          type="button"
          onClick={onClick}
          aria-label={tooltip}
          className="flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-[13px] text-kumo-subtle transition-colors hover:bg-kumo-tint hover:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
        >
          <Icon size={15} />
          {shared ? 'Shared' : 'Share'}
        </button>
      )}
    />
  )
}

export default ShareButton
