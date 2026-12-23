import { useEffect, useRef, useState } from 'react'
import { ADMIN_GRANT_ERROR_CODES, ADMIN_GRANT_LIFETIME_SECONDS, getAdminGrantErrorCode, type AdminAccessGrant } from '@gadgets/workshop-shared/api'
import { Button, SettingsCard } from '@gadgets/ui'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { messageOf } from '../../useAttempt'
import type { AdminCapability } from '../AdminContext'
import { useAdminSummary } from '../AdminSummary'
import { requestOutcome } from '../contentRequestText'
import { grantGiver } from './directoryText'
import { ReasonDialog } from './ReasonDialog'

const TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const GRANT_HOURS = ADMIN_GRANT_LIFETIME_SECONDS / 3600

export type ContentAccessProps = {
  admin: AdminCapability
  workspaceId: string
  /** The workspace's title, which the question names it by. */
  title: string
  /** Why the workspace was opened, which the reason for asking starts from. */
  reason: string
  /** The live grant the workspace lists, which lets admins read its content while the level in force is Content. */
  grant: AdminAccessGrant | undefined
  /**
   * Until when the feedback report it was opened from lets admins read its content, where its
   * reporter gave access to all their workspaces, which the workspace does not list.
   */
  reportGrantUntil?: Date
  /** Whether the level in force is Content, below which nothing can be asked for and no grant lets anyone read. Undefined until the settings are read. */
  contentLevel: boolean | undefined
  /**
   * Whether whoever asks is a super admin, whose own request is approved as it is made: asking
   * is then giving every admin access, and is said as that. Undefined where the backend does not say.
   */
  superAdmin: boolean | undefined
  /** What came of asking in this visit, which whoever holds the view keeps. */
  asked: string | undefined
  onAsked: (outcome: string) => void
  /**
   * The request was approved as it was made, as a super admin's own is, so the workspace may
   * list a grant that whoever read its description has not seen.
   */
  onApproved: () => void
}

/**
 * What is withheld of a workspace that is open, and what there is to do about it: nothing while
 * a grant lets admins read its content, or while the deployment lets nobody; otherwise the way
 * to ask a super admin for a grant, for a reason. What came of asking takes the button's place,
 * and is announced. This part never reads the content itself: a chat is read from its line in
 * the list over it (`WorkspaceContent`), while a grant lasts.
 */
export const ContentAccess = ({ admin, workspaceId, title, reason, grant, reportGrantUntil, contentLevel, superAdmin, asked, onAsked, onApproved }: ContentAccessProps) => {
  const notice = useConnectionNotice()
  const { refresh } = useAdminSummary()
  const [asking, setAsking] = useState(false)
  const [pending, setPending] = useState(false)
  const [problem, setProblem] = useState<string>()

  // The button goes once it has been asked, and the dialog with it, which leaves focus on
  // nothing: what came of asking takes it, unless it has gone elsewhere.
  const outcome = useRef<HTMLDivElement>(null)
  const answered = useRef(false)
  useEffect(() => {
    if (!answered.current || asked === undefined) return
    answered.current = false
    if (document.activeElement === null || document.activeElement === document.body) outcome.current?.focus()
  }, [asked])

  const said = (text: string) => {
    answered.current = true
    onAsked(text)
    setAsking(false)
  }
  const ask = async (why: string) => {
    if (notice?.blocked()) return
    setPending(true)
    setProblem(undefined)
    try {
      const request = await admin.requestContentAccess(workspaceId, why)
      // A super admin's own request is approved at once, so it may no longer wait.
      said(request.state === 'pending' ? 'Your request is waiting for a decision.' : requestOutcome(request).text)
      // One whose grant was not confirmed may have given it all the same.
      if (request.state === 'approved' || request.state === 'failed') onApproved()
      // The ways to the parts say how many requests wait.
      refresh()
    } catch (error) {
      if (getAdminGrantErrorCode(error) === ADMIN_GRANT_ERROR_CODES.requestPending) said('A request to read this workspace’s content is already waiting for a decision.')
      else setProblem(messageOf(error))
    } finally {
      setPending(false)
    }
  }

  // A grant on record, the report's included, lets nobody read while the deployment's level is
  // below Content, so what one lets admins do is said only once the level is known to be that.
  const granted = grant !== undefined || reportGrantUntil !== undefined
  const readable = granted && contentLevel === true
  const offered = !granted && asked === undefined && contentLevel === true
  const but = contentLevel === false ? ', but reading a workspace’s content is turned off on this deployment' : ''
  const standing = grant
    ? readable
      ? `A grant lets admins read them until ${TIME.format(grant.expiresAt)}. ${grantGiver(grant)}. Each chat read is recorded.`
      : `${grantGiver(grant)}, until ${TIME.format(grant.expiresAt)}${but}.`
    : reportGrantUntil
      ? `Its owner gave admins access with the feedback report this was opened from, until ${TIME.format(reportGrantUntil)}${readable ? '. Each chat read is recorded' : but}.`
    : asked ?? (contentLevel === true
      // Only what the workspace lists is known here: a grant its owner gave for all their
      // workspaces is not listed, and what is asked for is another, of the admins' own.
      ? `${superAdmin ? 'As a super admin, you' : 'A super admin'} can give admins a grant of their own to read them for ${GRANT_HOURS} hours. Only grants for this workspace show here: one its owner gave for all their workspaces does not.`
      : contentLevel === false ? 'Reading a workspace’s content is turned off on this deployment.' : '')

  return (
    <SettingsCard>
      <div ref={outcome} tabIndex={-1} className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 py-4 outline-none">
        <div className="flex min-w-[min(100%,14rem)] flex-1 flex-col gap-1 leading-snug">
          <p className="font-medium text-kumo-default">{readable ? 'A chat’s messages can be read from its line above. Files and attachments are not shown here.' : 'Messages, files and attachments are withheld.'}</p>
          {/* Mounted before anything is asked, so that what came of asking is announced as it lands. */}
          <p role="status" className="text-sm wrap-anywhere text-kumo-subtle">{standing}</p>
        </div>
        {offered && <Button variant="primary" onClick={() => setAsking(true)}>{superAdmin ? 'Let admins read content' : 'Ask to read content'}</Button>}
      </div>
      {asking && (
        <ReasonDialog
          title={`${superAdmin ? 'Let admins read' : 'Ask to read'} ${title ? `${title}’s` : 'this workspace’s'} content?`}
          description={superAdmin
            // No one else decides: a super admin's own request is approved as it is made.
            ? `You are a super admin, so this is approved as you ask. Every admin then has a grant of the admins’ own for this workspace, apart from any its owner gave: they can read its chats and files for ${GRANT_HOURS} hours, and every read is recorded.`
            : `A super admin decides. If they approve, admins get a grant of their own for this workspace, apart from any its owner gave: they can read its chats and files for ${GRANT_HOURS} hours, and every read is recorded.`}
          initialReason={reason}
          confirmLabel={superAdmin ? 'Let admins read' : 'Ask'}
          pendingLabel={superAdmin ? 'Approving…' : 'Asking…'}
          pending={pending}
          problem={problem}
          onConfirm={(why) => void ask(why)}
          onCancel={() => {
            setAsking(false)
            setProblem(undefined)
          }}
        />
      )}
    </SettingsCard>
  )
}
