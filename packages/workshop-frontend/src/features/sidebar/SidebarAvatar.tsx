import type { AiChatAuthorInfo } from '@gadgets/workshop-shared/api'
import { useAuthenticatedApi } from '../../AuthContext'
import { PersonAvatar } from '../../components/PersonAvatar'

/**
 * The small avatar a row carries for another person: a shared project's owner, or the author of
 * a chat's latest message. The seam where sharing's presence work (plan step 8) lands.
 */
const SidebarAvatar = ({ person, role }: {
  person: Pick<AiChatAuthorInfo, 'id' | 'name'>
  /** What the person is to the row, for the tooltip and screen readers. */
  role: 'owner' | 'author'
}) => {
  const { authenticatedApi } = useAuthenticatedApi()
  const label = role === 'owner' ? `Owned by ${person.name}` : `Latest message by ${person.name}`
  return (
    <span role="img" aria-label={label} title={label} className="flex shrink-0">
      <PersonAvatar api={authenticatedApi} userId={person.id} name={person.name} size={16} />
    </span>
  )
}

export default SidebarAvatar
