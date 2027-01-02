import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type Ref } from 'react'
import { useNavigate } from '@tanstack/react-router'
import {
  Alert02Icon, ArrowLeft01Icon, ArrowRight01Icon, Building06Icon, Cancel01Icon, CheckmarkCircle02Icon,
  InformationCircleIcon, SquareLock01Icon, UserGroupIcon, ViewIcon,
} from '@/components/icons'
import type { CollaboratorInfo, LinkAccess, PreflightShareResult } from '@gadgets/workshop-shared/api'
import { resolveSiteName } from '@gadgets/workshop-shared/api'
import { failedPreflightReport, preflightSectionCopy, summarizeSharePreflight, type PreflightEntry } from '@gadgets/workshop-shared/share-preflight-ui'
import { formatNames } from '@gadgets/workshop-shared/connect-preflight'
import { AccessMenu, Avatar, Banner, Button, Dialog, ListGroup, MemberListItem, ShareNote } from '@gadgets/ui'
import { CopyLinkButton } from '@/blocks/CopyLinkButton'
import { RemovalDialog } from '@/blocks/RemovalDialog'
import { InviteField } from '@/blocks/InviteField'
import { ProtectedResourceList } from '@/blocks/ProtectedResourceList'
import { RemoveResourceDialog } from '@/blocks/RemoveResourceDialog'
import { SnapshotPreview } from '@/blocks/SnapshotPreview'
import { formatAsideRef } from '@/aside/asideItems'
import { useReadChatDeletion } from '@/chat/chatDeletion'
import { useDeleteChat } from '@/chat/useDeleteChat'
import { describeModelProblem, useDefaultModel } from '@/chat/useDefaultModel'
import { ShareWarning } from './ShareWarning'
import type { SharingSession } from './SharingSession'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { useServerConfig } from '@/rpc/serverConfig'
import {
  ACCESS_LABELS, alreadyInvited, canNarrow, canRemove, grantOf, holdsOnlyView, howAdmitted, inviteRefusal,
  LINK_LABELS, protectedResources, resourceTree, sharedPage, shareStanding, snapshotFixPrompt,
  type GadgetAccess, type ProtectedResource, type ShareTarget,
} from './sharingRules'
import { useInvite } from './useInvite'
import { useRemoval } from './useRemoval'
import { useSharing } from './useSharing'
import { useSnapshotPreview } from './useSnapshotPreview'
import { useUserSearch } from './useUserSearch'
import { subscribeToWorkspaceUrlIds, workspaceAddressOf } from './workspaceUrlIds'

export type ShareWorkspaceDialogProps = {
  workspaceId: string
  /** What the workspace is called, until its own metadata is read. */
  title: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /**
   * It is shared from one of its gadgets, which is what it shares to start with: people added can
   * use that gadget alone.
   */
  gadget?: { id: number; title: string }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
const nonAmbientIds = (resource?: ProtectedResource) =>
  resource?.needs.filter((need) => !need.ambient).map((need) => need.gatekeeperId) ?? []

type ContentProps = Omit<ShareWorkspaceDialogProps, 'open' | 'onOpenChange' | 'gadget'> & {
  target: ShareTarget
  /** Whether the dialog is as wide as the window has room for, which a snapshot looked at closely asks for. */
  expanded: boolean
  onExpandedChange: (expanded: boolean) => void
  onClose: () => void
}

// What each access to a gadget lets whoever has it do, under its name in a menu.
const ACCESS_CHOICES: { value: GadgetAccess; label: string; hint: string }[] = [
  { value: 'use', label: ACCESS_LABELS.use, hint: 'Opens it live, once they verify access to its connections' },
  { value: 'view', label: ACCESS_LABELS.view, hint: 'Opens a read-only snapshot, with nothing to verify' },
]

// What the dialog holds, which is only there while it is open: the workspace is read as it opens,
// let go of as it closes, and what was typed starts over each time.
const ShareContent = ({ workspaceId, title: knownTitle, target, expanded, onExpandedChange, onClose }: ContentProps) => {
  const { user } = useApi()
  const connection = useConnectionNotice()
  const config = useServerConfig()
  const { snapshot, session } = useSharing(workspaceId, true, target)
  // Why the last change to the link did not go through.
  const [problem, setProblem] = useState<string>()
  const [linkPending, setLinkPending] = useState(false)
  // Looking, in its place, at what it reads that whoever it is shared with must see for
  // themselves, or at the snapshot whoever may only view it opens.
  const [subpage, setSubpage] = useState<'resources' | 'snapshot'>()
  // What a gadget is shared for with whoever is invited next. A view chosen before the deployment
  // forbade them is kept, and sends nothing until use is chosen, so that a change of policy never
  // makes a view a live share.
  const [inviteAccess, setInviteAccess] = useState<GadgetAccess>('use')
  const [confirmation, setConfirmation] = useState<
    | { kind: 'invite'; userId: string }
    | { kind: 'upgrade'; userId: string }
  >()
  const [preflight, setPreflight] = useState<{
    status: 'idle' | 'checking' | 'done'
    userId?: string
    report?: PreflightShareResult
  }>({ status: 'idle' })
  const preflightSeq = useRef(0)
  // How many resources a share that went ahead could not check, said beside what came of it.
  const [unverified, setUnverified] = useState<{ after: 'invite' | 'change'; count: number }>()
  // Cancel any in-flight preflight grant if the dialog closes while checking.
  useEffect(() => () => { preflightSeq.current++ }, [])
  // Whose access to the gadget is being changed, and what came of the last change.
  const [changing, setChanging] = useState<string>()
  const [changed, setChanged] = useState<{ tone: 'success' | 'info' | 'error'; message: string }>()

  const ready = snapshot.status === 'ready' ? snapshot : undefined
  // The link names what is shared by its url id, and is unknown until that is read: a gadget's,
  // from its workspace's listing, is to it as both this app and the old one name it, which is
  // served to whoever has not moved to this one; a workspace's, which its own metadata says to
  // whoever builds in it, or this browser has learned since (`workspaceUrlIds`), as one only just
  // made is a moment in saying it.
  const knownAddress = useSyncExternalStore(subscribeToWorkspaceUrlIds, () => workspaceAddressOf(workspaceId))
  const workspaceUrlId = ready?.metadata.urlId ?? (knownAddress !== workspaceId ? knownAddress : undefined)
  const linkPage = sharedPage(window.location.origin, target, target.kind === 'gadget' ? (ready?.urlId?.status === 'ready' ? ready.urlId.urlId : undefined) : workspaceUrlId)
  const title = ready?.metadata.title || knownTitle
  const gadget = target.kind === 'gadget' ? target : undefined
  const standing = ready && shareStanding(ready.metadata, user)
  const collaborators = (ready?.collaborators ?? []).filter(({ profile }) => profile.id !== standing?.owner.id)
  const editors = collaborators.filter(({ access }) => access.role === 'build')
  // Shared from a gadget, its people are those who use it, whoever edits being one line above them;
  // the workspace's are its members, as whoever only uses one of its apps is not in it.
  const listedPeople = gadget ? collaborators.filter(({ access }) => access.role === 'use' && access.gadgetIds.includes(gadget.gadgetId)) : editors
  const siteName = resolveSiteName(config?.siteName)
  // While the deployment forbids sharing to view only, a gadget is shared only for use, its
  // snapshot cannot be looked at, and views already given are only listed, to be raised or removed.
  const viewsAllowed = config?.snapshotSharingEnabled !== false
  const offered = viewsAllowed ? ACCESS_CHOICES : ACCESS_CHOICES.filter(({ value }) => value === 'use')
  const viewForbidden = gadget !== undefined && inviteAccess === 'view' && !viewsAllowed
  const heldOf = (person: CollaboratorInfo): GadgetAccess => (gadget && holdsOnlyView(person.access, gadget.gadgetId) ? 'view' : 'use')
  const names = new Map([...(standing ? [standing.owner] : []), ...collaborators.map(({ profile }) => profile)].map(({ id, name }) => [id, name]))
  // What still lets people in, which is all each row says of how they came to.
  const sources = ready && standing && { owner: standing.owner, ownerOnly: standing.ownerOnly, collaborators: ready.collaborators, shareLinks: ready.shareLinks }

  const refusal = (userId: string, access = inviteAccess) => standing && inviteRefusal(userId, target, standing.owner, user.id, collaborators, access)
  const invite = useInvite({
    session,
    access: gadget ? inviteAccess : undefined,
    refusal,
    admitted: (person, access) => {
      const granted = access ?? inviteAccess
      return !gadget
        ? `${person.profile.name} is now a member of ${title}.`
        // Given a view while holding its use, which an invitation never narrows.
        : granted === 'view' && !holdsOnlyView(person.access, gadget.gadgetId)
          ? `${person.profile.name} can still use this gadget.`
          : `${person.profile.name} ${ACCESS_LABELS[granted].toLowerCase()} this gadget.`
    },
  })
  const search = useUserSearch(invite.value, config?.userSearchEnabled === true, [
    ...(standing ? [standing.owner.id] : []),
    // Whoever an invitation of the viewer's would record nothing for, as one of their own already
    // gives as much: someone who uses a gadget can still be let edit, someone who can only view it
    // be let use it, and whoever another let in be given the viewer's own beside it.
    ...collaborators.filter((person) => alreadyInvited(person, target, inviteAccess, user.id)).map(({ profile }) => profile.id),
  ])
  // Whoever is removed is no longer what was last said of them: that they were let in, or what they can do.
  const removal = useRemoval({
    session,
    viewerId: user.id,
    people: [user, ...(standing ? [standing.owner] : []), ...collaborators],
    onRemoved: ({ id }) => {
      invite.forget(id)
      setChanged(undefined)
      setUnverified(undefined)
    },
  })
  const [removingResource, setRemovingResource] = useState<ProtectedResource>()
  const resourcesBackRef = useRef<HTMLButtonElement>(null)
  const mainCloseRef = useRef<HTMLButtonElement>(null)
  const loadRemovingChats = useCallback(
    () => session.chatsUsingResource(nonAmbientIds(removingResource)),
    [session, removingResource],
  )
  // A chat in the way of removing a resource is deleted from there, asked about on its own.
  const readChatDeletion = useReadChatDeletion(workspaceId)
  const loadChatLosses = useCallback((chat: { id: number }) => readChatDeletion(chat.id), [readChatDeletion])
  const deleteChat = useDeleteChat(workspaceId)

  const setLink = (access: LinkAccess | 'off') => {
    if (linkPending || connection?.blocked()) return
    setProblem(undefined)
    setLinkPending(true)
    session.setLink(access).catch((error: unknown) => setProblem(messageOf(error))).finally(() => setLinkPending(false))
  }

  const changeAccess = (person: CollaboratorInfo, access: GadgetAccess, confirmed = false) => {
    if (changing !== undefined || connection?.blocked()) return
    const { profile } = person
    if (heldOf(person) === 'view' && access === 'use') {
      if (!checkReady) return
      if (!confirmed && hasCheckableResources) {
        setChanged(undefined)
        setConfirmation({ kind: 'upgrade', userId: profile.id })
        void runPreflight(profile.id, { after: 'change', go: () => changeAccess(person, 'use', true) })
        return
      }
    }
    preflightSeq.current++
    setConfirmation(undefined)
    setPreflight({ status: 'idle' })
    setUnverified(undefined)
    setChanging(profile.id)
    setChanged(undefined)
    session.changeAccess(profile.id, access).then(
      // Narrowing reaches only what the viewer may narrow, so the use someone else gave them stays.
      (held) => setChanged(held === access
        ? { tone: 'success', message: `${profile.name} ${ACCESS_LABELS[access].toLowerCase()} this gadget.` }
        : { tone: 'info', message: `${profile.name} can still use this gadget through someone else’s share.` }),
      (error: unknown) => setChanged({ tone: 'error', message: messageOf(error) || 'Failed to change their access.' }),
    ).finally(() => setChanging(undefined))
  }

  const policy = ready?.link
  const linkAccess = policy?.status === 'on' ? policy.access : undefined
  const feedbackId = `share-${workspaceId}-feedback`
  // The owner may take anyone's access away, anyone else only what they gave.
  const removable = (person: CollaboratorInfo) => standing !== undefined && person.profile.id !== user.id && canRemove(person, target, standing, user.id)
  const resources = ready?.requirements && protectedResources(ready.requirements, ready.vendors)
  const preflightEntries = useMemo(
    () => (resources ?? []).map((resource) => ({
      item: resource,
      isPrivate: resource.ownerOnly === true,
      ambient: resource.needs.length > 0 && resource.needs.every((need) => need.ambient === true),
      gatekeeperIds: resource.needs.map((need) => need.gatekeeperId),
    })),
    [resources],
  )
  const hasCheckableResources = preflightEntries.some((entry) => !entry.ambient)
  const preflightReport = preflight.userId === confirmation?.userId ? preflight.report : undefined
  const preflightSummary = useMemo(
    () => summarizeSharePreflight(preflightEntries, preflightReport),
    [preflightEntries, preflightReport],
  )
  const preflightChecking = preflight.status === 'checking' && preflight.userId === confirmation?.userId
  const checkReady = Boolean(ready?.requirementsSettled && (ready.requirements?.length === 0 || ready.vendors !== undefined || ready.vendorsFailed))
  const { blockingCount } = preflightSummary
  const warning = blockingCount === 1 ? 'Can’t open it without access to this'
    : blockingCount > 1 ? 'Can’t open it without access to these' : undefined
  // A check with nothing in it to stop the share, as after Check again: the share is offered, not made.
  const cleared = !preflightChecking && preflightReport !== undefined && blockingCount === 0
  const unverifiedCount = preflightSummary.warnings.length - blockingCount
  const unverifiedText = `Couldn’t verify access to ${unverifiedCount} protected ${unverifiedCount === 1 ? 'resource' : 'resources'}`
  const confirmingInvite = confirmation?.kind === 'invite' && (preflightChecking || warning !== undefined || cleared)

  // The invite being checked is no longer the one asked for: its check, if still out, sends nothing.
  const dropInviteCheck = () => {
    preflightSeq.current++
    setConfirmation(undefined)
    setPreflight({ status: 'idle' })
  }

  // Checks what `userId` could open, and goes ahead (`proceed`) unless something would lock them out.
  const runPreflight = async (userId: string, proceed?: { after: 'invite' | 'change'; go: () => void }) => {
    const seq = ++preflightSeq.current
    setUnverified(undefined)
    setPreflight({ status: 'checking', userId })
    let report: PreflightShareResult | undefined
    try {
      report = await session.preflightShare([userId], grantOf(target, 'use'))
    } catch {
      report = failedPreflightReport(preflightEntries, [userId])
    }
    if (seq !== preflightSeq.current) return
    setPreflight({ status: 'done', userId, report })
    // Only a decisive lock-out stops a share. Anything unverified goes ahead, and is said after.
    const summary = summarizeSharePreflight(preflightEntries, report)
    if (proceed && summary.blockingCount === 0) {
      proceed.go()
      if (summary.warnings.length > 0) setUnverified({ after: proceed.after, count: summary.warnings.length })
    }
  }

  const handleInviteSubmit = (userId: string) => {
    if (inviteAccess === 'use' && !checkReady) return
    if (inviteAccess === 'use' && !refusal(userId) && hasCheckableResources) {
      invite.setValue(userId)
      setConfirmation({ kind: 'invite', userId })
      void runPreflight(userId, { after: 'invite', go: () => {
        setConfirmation(undefined)
        invite.invite(userId)
      } })
      return
    }
    setUnverified(undefined)
    invite.invite(userId)
  }

  const confirmInvite = (access: GadgetAccess) => {
    if (confirmation?.kind !== 'invite' || connection?.blocked() || (access === 'use' && !checkReady)) return
    preflightSeq.current++
    setConfirmation(undefined)
    setPreflight({ status: 'idle' })
    setUnverified(undefined)
    setInviteAccess(access)
    invite.invite(confirmation.userId, gadget ? access : undefined)
  }

  // As people are given it, so that the link reads as one more of them. A view link made before
  // views were forbidden still says what it is.
  const linkChoices: { value: LinkAccess | 'off'; label: string; hint: string }[] = [
    { value: 'off', label: 'Restricted', hint: gadget ? 'Only people you add can open it' : 'Only people you add can join' },
    ...(gadget
      ? [
          { value: 'use' as const, label: LINK_LABELS.use, hint: `Anyone with the link can use ${gadget.title}` },
          ...(viewsAllowed || linkAccess === 'view' ? [{ value: 'view' as const, label: LINK_LABELS.view, hint: 'Anyone with the link can view a snapshot of it' }] : []),
        ]
      : [{ value: 'join' as const, label: LINK_LABELS.join, hint: 'Anyone with the link can join' }]),
  ]
  // A gadget's snapshot matters once anyone may open it, which only whoever can view it does:
  // whoever can use it opens it live, or not at all. Nobody can while views are forbidden.
  const snapshotOffered = gadget !== undefined && viewsAllowed && standing?.canShare === true &&
    (inviteAccess === 'view' || linkAccess === 'view' || collaborators.some(({ access }) => holdsOnlyView(access, gadget.gadgetId)))

  const linkLabel = linkPending ? 'Changing…' : linkAccess && !standing?.ownerOnly ? LINK_LABELS[linkAccess] : 'Restricted'
  const linkMenu = () => {
    if (!standing || !policy || policy.status === 'loading') return <span className="shrink-0 px-3 text-kumo-subtle">…</span>
    // Once only the owner may let anyone in, every link is off and stays so.
    if (policy.status === 'failed' || !standing.canShare || standing.ownerOnly) return undefined
    return (
      <AccessMenu
        label={linkLabel}
        of="anyone with the link"
        disabled={linkPending}
        choices={{ options: linkChoices, value: linkAccess ?? 'off', onChange: setLink }}
      />
    )
  }

  const what = gadget?.title ?? title
  const resourcesShown = subpage === 'resources' && resources !== undefined && resources.length > 0
  const snapshotShown = subpage === 'snapshot' && snapshotOffered && gadget !== undefined

  // Who the resources page checks: everyone who opens it live, and whoever is being added.
  const checkedPeople = [
    ...collaborators
      .filter(({ access }) => (access.role === 'build' || (gadget !== undefined && access.gadgetIds.includes(gadget.gadgetId))) && !(gadget && holdsOnlyView(access, gadget.gadgetId)))
      .map(({ profile }) => profile),
    ...(confirmation && !collaborators.some(({ profile }) => profile.id.toLowerCase() === confirmation.userId.toLowerCase())
      ? [{ id: confirmation.userId, name: confirmation.userId }]
      : []),
  ]

  return (
    <>
      {resourcesShown && (
        <ProtectedResources
          session={session}
          target={target}
          resources={resources}
          entries={preflightEntries}
          people={checkedPeople}
          backRef={resourcesBackRef}
          onBack={() => setSubpage(undefined)}
          onRemove={!gadget && standing?.canShare ? (resource) => { if (!connection?.blocked()) setRemovingResource(resource) } : undefined}
        />
      )}
      {snapshotShown && standing && (
        <Snapshot
          workspaceId={workspaceId}
          gadget={gadget}
          workspaceTitle={title}
          owner={standing.isOwner ? undefined : standing.owner.name}
          expanded={expanded}
          onExpandedChange={onExpandedChange}
          // Back at the sharing, it is as wide as that is.
          onBack={() => {
            onExpandedChange(false)
            setSubpage(undefined)
          }}
          onClose={onClose}
        />
      )}
      {/* Kept while the resources are looked at, only hidden: drawn again on coming back, it was
          laid out while the dialog glided between their heights, and its menus measured from there. */}
      <div hidden={resourcesShown || snapshotShown} className="contents">
        <header className="flex items-start gap-3 p-6 pb-4">
          <div className="flex min-w-0 flex-1 flex-col gap-1 leading-snug">
            <Dialog.Title className="text-lg font-medium wrap-anywhere text-kumo-default">{gadget ? 'Share' : 'Invite to'} “{what}”</Dialog.Title>
            <Dialog.Description className="text-sm text-kumo-subtle">
              {gadget
                ? `People you add can ${viewsAllowed ? 'use or view' : 'use'} this gadget without seeing anything else in the workspace.`
                : standing?.ownerOnly
                  ? 'People you add can create chats and edit gadgets.'
                  : 'People you add can create chats, edit gadgets, and invite other users.'}
            </Dialog.Description>
          </div>
          <CloseButton buttonRef={mainCloseRef} />
        </header>

        {/* Room at its top for the field's focus ring, which its scrolling would otherwise cut off. */}
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 pt-1 pb-1">
          {snapshot.status === 'loading' && (
            // As tall as a short list, so that the dialog does not jump much once it is read.
            <p role="status" className="appears-late grid min-h-32 place-items-center text-base text-kumo-subtle">Loading who has access…</p>
          )}
          {snapshot.status === 'failed' && (
            <Banner title="Couldn’t load who has access" description={snapshot.message} action={{ label: 'Try again', onSelect: () => session.start() }} />
          )}
          {ready?.urlId?.status === 'failed' && (
            // Copy link waits on it; everything else goes on without it.
            <Banner title="Couldn’t read this gadget’s link" description={ready.urlId.message} action={{ label: 'Try again', onSelect: () => session.retryUrlId() }} />
          )}
          {ready && standing && (
            <>
              {standing.canShare ? (
                <div className="flex flex-col gap-2">
                  <InviteField
                    value={invite.value}
                    onValueChange={(next) => {
                      if (confirmation?.kind === 'invite') dropInviteCheck()
                      invite.setValue(next)
                    }}
                    onInvite={handleInviteSubmit}
                    pending={invite.pending}
                    suggestions={search}
                    invalid={invite.feedback?.tone === 'error'}
                    describedBy={invite.feedback ? feedbackId : undefined}
                    disabled={viewForbidden || confirmingInvite || (inviteAccess === 'use' && !checkReady)}
                    access={gadget && (viewsAllowed || inviteAccess === 'view') && (
                      <AccessMenu
                        label={ACCESS_LABELS[inviteAccess]}
                        of="whoever you invite"
                        disabled={invite.pending}
                        choices={{
                          options: offered,
                          value: inviteAccess,
                          onChange: (next) => {
                            if (confirmation?.kind === 'invite') dropInviteCheck()
                            setInviteAccess(next)
                          },
                        }}
                      />
                    )}
                  />
                  {viewForbidden && <Banner title="View-only sharing is turned off on this deployment. Choose Can use to give live access." />}
                  {confirmingInvite && (
                    <section aria-label="Access check" role="alert" className="appears flex flex-col gap-3 rounded-3xl bg-kumo-tint p-3">
                      <div className="flex items-center gap-3 px-1">
                        <Avatar name={confirmation.userId} className="bg-kumo-base" />
                        <div className="flex min-w-0 flex-1 flex-col leading-snug">
                          <span className="truncate text-sm font-medium text-kumo-default">{confirmation.userId}</span>
                          <span className="flex items-center gap-1.5 text-sm text-kumo-default">
                            {preflightChecking ? (
                              <span className="text-kumo-subtle">
                                Checking access to {preflightSummary.checkedCount} protected {preflightSummary.checkedCount === 1 ? 'resource' : 'resources'}…
                              </span>
                            ) : preflightSummary.allAllowed ? (
                              <>
                                <CheckmarkCircle02Icon aria-hidden="true" className="size-4 shrink-0 text-kumo-success" />
                                <span className="break-words">
                                  Can open all {preflightSummary.checkedCount} protected {preflightSummary.checkedCount === 1 ? 'resource' : 'resources'}
                                </span>
                              </>
                            ) : blockingCount > 0 ? (
                              <>
                                <Alert02Icon aria-hidden="true" className="size-4 shrink-0 text-kumo-warning" />
                                <span className="break-words">{warning}</span>
                              </>
                            ) : (
                              <>
                                <InformationCircleIcon aria-hidden="true" className="size-4 shrink-0 text-kumo-subtle" />
                                <span className="break-words text-kumo-subtle">{unverifiedText}</span>
                              </>
                            )}
                          </span>
                        </div>
                      </div>
                      {blockingCount > 0 ? (
                        <ShareWarning
                          key={confirmation.userId}
                          resources={preflightSummary.warnings}
                          checking={preflightChecking}
                          onRecheck={preflightSummary.canRecheck ? () => void runPreflight(confirmation.userId) : undefined}
                          onReview={() => setSubpage('resources')}
                        >
                          {gadget && viewsAllowed && (
                            <Button variant="primary" onClick={() => confirmInvite('view')}>Share view only</Button>
                          )}
                          <Button variant={gadget && viewsAllowed ? 'secondary' : 'primary'} disabled={!checkReady} onClick={() => confirmInvite('use')}>{gadget ? 'Share anyway' : 'Invite anyway'}</Button>
                        </ShareWarning>
                      ) : cleared ? (
                        <div className="flex items-center gap-2 px-1 [&>button]:h-8 [&>button]:px-3 [&>button]:text-xs">
                          <Button variant="primary" disabled={!checkReady} onClick={() => confirmInvite('use')}>{gadget ? 'Share' : 'Invite'}</Button>
                          {preflightSummary.canRecheck && (
                            <Button variant="secondary" disabled={preflightChecking} onClick={() => void runPreflight(confirmation.userId)}>Check again</Button>
                          )}
                        </div>
                      ) : null}
                    </section>
                  )}
                  {invite.feedback && (invite.feedback.tone === 'error'
                    ? <div id={feedbackId}><Banner title={invite.feedback.message} /></div>
                    : <ShareNote id={feedbackId} tone={invite.feedback.tone}>{invite.feedback.message}</ShareNote>)}
                  {unverified?.after === 'invite' && invite.feedback?.tone === 'success' && (
                    <ShareNote tone="info" detail={<button type="button" onClick={() => setSubpage('resources')} className="cursor-pointer underline-offset-2 hover:underline">Review</button>}>
                    Couldn’t verify their access to {unverified.count} protected {unverified.count === 1 ? 'resource' : 'resources'}
                  </ShareNote>
                  )}
                </div>
              ) : (
                <ShareNote tone="info">
                  {standing.ownerOnly && ready.metadata.role !== 'use'
                    ? `Only ${standing.owner.name} can invite people to this workspace.`
                    : 'You can use what’s shared with you here, but not share it.'}
                </ShareNote>
              )}
              {standing.isOwner && standing.ownerOnly && (
                <ShareNote tone="caution" detail="It has read data that needs each person to be let in by you, so nobody else can invite anyone and links don’t work.">
                  Only you can invite people
                </ShareNote>
              )}
              {ready.metadata.containsRestrictedData && !standing.ownerOnly && (
                <ShareNote tone="caution" detail={gadget ? `Anyone you add can see what ${gadget.title} shows of it.` : 'Anyone you invite can read it, and ask its agent about it.'}>
                  This workspace has read restricted data
                </ShareNote>
              )}
              {problem && <Banner title="Couldn’t change the link" description={problem} />}
              {ready.collaboratorsStale !== undefined && (
                <Banner title="Couldn’t refresh who has access" description={ready.collaboratorsStale} action={{ label: 'Try again', onSelect: () => session.retryCollaborators() }} />
              )}
              {changed && (changed.tone === 'error' ? <Banner title={changed.message} /> : <ShareNote tone={changed.tone}>{changed.message}</ShareNote>)}
              {unverified?.after === 'change' && changed?.tone === 'success' && (
                <ShareNote tone="info" detail={<button type="button" onClick={() => setSubpage('resources')} className="cursor-pointer underline-offset-2 hover:underline">Review</button>}>
                  Couldn’t verify their access to {unverified.count} protected {unverified.count === 1 ? 'resource' : 'resources'}
                </ShareNote>
              )}
              {/* Someone who can only use it is not told who else can. */}
              {ready.metadata.role !== 'use' && (
                <ListGroup label="Who has access">
                  <MemberListItem name={standing.owner.name} role="Owner" you={standing.isOwner} />
                  {gadget && editors.length > 0 && (
                    <MemberListItem
                      icon={UserGroupIcon}
                      name={`Everyone in ${title}`}
                      detail={editors.length === 1 ? editors[0]!.profile.name : `${editors.length} people`}
                      role="Can edit"
                    />
                  )}
                  {listedPeople.map((person) => {
                    const { id, name } = person.profile
                    const held = heldOf(person)
                    const label = changing === id ? 'Changing…' : gadget ? ACCESS_LABELS[held] : 'Member'
                    // Anyone who may share may give its use, once what it reaches is known; a view
                    // only while views are allowed, and only of a use they gave (the owner: any).
                    const options = gadget && standing.canShare
                      ? ACCESS_CHOICES.filter(({ value }) => value === held || (value === 'use' ? checkReady : viewsAllowed && canNarrow(person, gadget.gadgetId, standing, user.id)))
                      : []
                    const mine = removable(person)
                    const upgradeBlocked = held === 'view' && confirmation?.kind === 'upgrade' && confirmation.userId === id && (preflightChecking || warning !== undefined || cleared)
                    return (
                      <div key={id} className="flex flex-col">
                        <MemberListItem
                          name={name}
                          role={label}
                          you={id === user.id}
                          detail={upgradeBlocked ? (preflightChecking ? 'Checking access…' : preflightSummary.allAllowed ? 'Can open all protected resources' : warning ?? unverifiedText) : sources && howAdmitted(person, target, sources, names, user.id)}
                          landed={invite.landed === id}
                          access={mine || options.length > 1
                            ? (
                                <AccessMenu
                                  label={label}
                                  of={name}
                                  disabled={changing !== undefined}
                                  choices={options.length > 1 ? { options, value: held, onChange: (access) => changeAccess(person, access) } : undefined}
                                  remove={mine ? { label: gadget ? `Remove from ${gadget.title}` : 'Remove from workspace', onRemove: () => {
                                    if (upgradeBlocked) setConfirmation(undefined)
                                    removal.ask({ id, name })
                                  } } : undefined}
                                />
                              )
                            : undefined}
                        />
                        {upgradeBlocked && blockingCount > 0 && (
                          <div className="appears px-1.5 pt-1 pb-2">
                            <ShareWarning
                              key={id}
                              resources={preflightSummary.warnings}
                              checking={preflightChecking}
                              onRecheck={preflightSummary.canRecheck ? () => void runPreflight(id) : undefined}
                              onReview={() => setSubpage('resources')}
                            >
                              <Button variant="primary" onClick={() => setConfirmation(undefined)}>Keep view only</Button>
                              <Button variant="secondary" onClick={() => changeAccess(person, 'use', true)}>Upgrade anyway</Button>
                            </ShareWarning>
                          </div>
                        )}
                        {upgradeBlocked && cleared && (
                          <div className="appears flex items-center gap-2 px-1.5 pt-1 pb-2 [&>button]:h-8 [&>button]:px-3 [&>button]:text-xs">
                            <Button variant="primary" onClick={() => changeAccess(person, 'use', true)}>Allow live use</Button>
                            {preflightSummary.canRecheck && (
                              <Button variant="secondary" disabled={preflightChecking} onClick={() => void runPreflight(id)}>Check again</Button>
                            )}
                            <Button variant="ghost" onClick={() => setConfirmation(undefined)}>Cancel</Button>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </ListGroup>
              )}
              {policy && (
                <ListGroup label="General access">
                  <MemberListItem
                    icon={Building06Icon}
                    name="Anyone with the link"
                    // Who that can be: only those who can sign in where it is.
                    detail={policy.status === 'failed'
                      ? 'Couldn’t check the link'
                      : linkAccess && !standing.ownerOnly ? `Signed in to ${siteName}` : 'Only people with access can open it'}
                    role={linkLabel}
                    access={linkMenu()}
                  />
                </ListGroup>
              )}
              {snapshotOffered && (
                <button
                  type="button"
                  onClick={() => setSubpage('snapshot')}
                  className="flex cursor-pointer items-center gap-3 rounded-(--surface-radius) p-3 text-left text-base ring-1 ring-kumo-line hover:bg-kumo-contrast/5 focus-visible:ring-2 focus-visible:ring-kumo-focus focus-visible:outline-none"
                >
                  <span className="grid size-9 shrink-0 place-items-center rounded-full bg-kumo-tint text-kumo-subtle"><ViewIcon aria-hidden="true" className="size-[1.125em]" /></span>
                  <span className="flex min-w-0 flex-1 flex-col leading-snug">
                    <span className="truncate font-medium text-kumo-default">Viewers can see a snapshot</span>
                    <span className="text-sm text-pretty text-kumo-subtle">A read-only copy with no connections that does not require verification</span>
                  </span>
                  <ArrowRight01Icon aria-hidden="true" weight="bold" className="size-3.5 shrink-0 text-kumo-subtle" />
                </button>
              )}
            </>
          )}
        </div>

        <footer className="flex items-center gap-2 p-6">
          {/* Said only once the services are known, and not at all when nothing asks it. */}
          {standing?.canShare && resources && resources.length > 0 && (
            <button
              type="button"
              onClick={() => setSubpage('resources')}
              className="inline-flex h-(--control-size) min-w-0 cursor-pointer items-center gap-1.5 rounded-full bg-kumo-info-tint px-(--control-pad) text-(length:--control-text) font-medium text-kumo-info hover:brightness-95 focus-visible:ring-2 focus-visible:ring-kumo-focus focus-visible:outline-none"
            >
              <SquareLock01Icon aria-hidden="true" weight="bold" className="size-[1.125em] shrink-0" />
              <span className="truncate">Protected resources</span>
              <span className="opacity-70">({resources.length})</span>
              <ArrowRight01Icon aria-hidden="true" weight="bold" className="size-[0.875em] shrink-0" />
            </button>
          )}
          <span className="flex-1" />
          {/* The address is the link: whom it lets in is up to the link's policy, and to who has access. */}
          <CopyLinkButton link={linkPage ?? ''} title={what} labelled primary disabled={linkPage === undefined} />
        </footer>
      </div>
      {removal.dialog && <RemovalDialog {...removal.dialog} gadget={gadget?.title} />}
      <RemoveResourceDialog
        open={removingResource !== undefined}
        onOpenChange={(open) => { if (!open) setRemovingResource(undefined) }}
        title={removingResource?.title ?? ''}
        loadChats={loadRemovingChats}
        loadChatLosses={loadChatLosses}
        onDeleteChat={async (chat) => {
          if (connection?.blocked()) throw new Error('Not connected. Try again once it’s back.')
          await deleteChat(chat.id)
        }}
        onConfirm={async () => {
          if (connection?.blocked()) throw new Error('Not connected. Try again once it’s back.')
          await session.removeResource(nonAmbientIds(removingResource))
          const next = session.getSnapshot()
          const empty = next.status === 'ready' && protectedResources(next.requirements ?? [], next.vendors)?.length === 0
          setRemovingResource(undefined)
          if (empty) setSubpage(undefined)
          // The trigger row was unmounted by the refresh; keep focus inside the sharing dialog.
          requestAnimationFrame(() => (empty ? mainCloseRef.current : resourcesBackRef.current)?.focus({ preventScroll: true }))
        }}
      />
    </>
  )
}

// The dialog's own close, at the end of each page's header.
const CloseButton = ({ buttonRef }: { buttonRef?: Ref<HTMLButtonElement> }) => (
  <Dialog.Close render={(props) => <Button {...props} ref={buttonRef} variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />} />
)

// How long the dialog takes to glide to a page's height (`SurfaceGlide`), and a little.
const ARRIVES_AFTER = 350
const TAKING = { status: 'loading' } as const

/**
 * What whoever may only view a gadget opens, in the share dialog's place: the snapshot itself,
 * taken as this is shown and let go as it is left, under what it is, and the way to have the
 * agent make the gadget work as one, in a chat of its own beside the gadget.
 */
const Snapshot = ({ workspaceId, gadget, workspaceTitle, owner, expanded, onExpandedChange, onBack, onClose }: {
  workspaceId: string
  gadget: Extract<ShareTarget, { kind: 'gadget' }>
  workspaceTitle: string
  /** Whose the workspace is, where it is not the viewer's. */
  owner?: string
  /** Whether the dialog is as wide as the window has room for, the snapshot with it. */
  expanded: boolean
  onExpandedChange: (expanded: boolean) => void
  onBack: () => void
  onClose: () => void
}) => {
  const { api } = useApi()
  const connection = useConnectionNotice()
  const navigate = useNavigate()
  const model = useDefaultModel()
  const [asking, setAsking] = useState(false)
  const [problem, setProblem] = useState<string>()
  const preview = useSnapshotPreview(workspaceId, gadget.gadgetId, gadget.title, () => onExpandedChange(false))
  // The gadget's page is drawn only once the dialog has glided to this page's height: starting it
  // is work enough to make that glide stutter.
  const [arrived, setArrived] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setArrived(true), ARRIVES_AFTER)
    return () => clearTimeout(timer)
  }, [])

  // Starts a chat whose first message asks the agent to make the gadget work for people who have
  // none of its connections, as its snapshot does, and opens it with the gadget beside it.
  const askAgent = async () => {
    if (asking || connection?.blocked()) return
    if (model.status !== 'ready') return setProblem(describeModelProblem(model))
    setAsking(true)
    setProblem(undefined)
    // Disposed by hand: `using` is not lowered for every browser this runs in.
    const overseer = api.openWorkspace(workspaceId)
    try {
      const chatId = await overseer.newChat(snapshotFixPrompt(gadget.title), model.id, 'review')
      onClose()
      await navigate({ to: '/workspace/$workspaceId/chat/$chatId', params: { workspaceId, chatId }, search: { open: formatAsideRef({ kind: 'output', workpieceId: gadget.gadgetId }) } })
    } catch {
      setProblem('Couldn’t start a chat with the agent.')
    } finally {
      overseer[Symbol.dispose]()
      setAsking(false)
    }
  }

  return (
    <>
      <header className="flex items-center gap-2 p-6 pb-2">
        <Button variant="ghost" icon={<ArrowLeft01Icon weight="bold" />} aria-label="Back to sharing" onClick={onBack} className="-ms-2 text-kumo-subtle hover:text-kumo-default" />
        <h2 className="min-w-0 flex-1 truncate text-lg font-medium text-kumo-default">Snapshot</h2>
        <CloseButton />
      </header>
      <div className="appears flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 pb-6">
        <p className="text-base text-pretty text-kumo-subtle">
          Viewers open a read-only snapshot of this gadget with {owner ? `${owner}’s` : 'your'} stored data. Snapshots come
          with no connections and any writes stay in the viewer’s own copy.
        </p>
        <SnapshotPreview gadgetTitle={gadget.title} workspaceTitle={workspaceTitle} ownerName={owner} {...preview} snapshot={arrived ? preview.snapshot : TAKING} expanded={expanded} onExpandedChange={onExpandedChange} />
        {problem && <Banner title={problem} />}
        <div className="flex shrink-0 items-center justify-end gap-3">
          <p className="text-sm text-kumo-subtle">Snapshot broken?</p>
          <Button variant="primary" disabled={asking} onClick={() => void askAgent()}>Ask agent to fix</Button>
        </div>
      </div>
    </>
  )
}

/**
 * What a workspace reads that someone it is shared with must be able to see with their own
 * account, checked against everyone who needs it (`people`): statically private (`ownerOnly`)
 * first, then what some of them can't open and what couldn't be verified for some, each row
 * naming whom, then everything else (each preserving the gadget's `resourceTree` paths).
 */
const ProtectedResources = ({ session, target, resources, entries, people, backRef, onBack, onRemove }: {
  session: SharingSession
  target: ShareTarget
  resources: ProtectedResource[]
  entries: readonly PreflightEntry<ProtectedResource>[]
  people: readonly { id: string; name: string }[]
  backRef?: Ref<HTMLButtonElement>
  onBack: () => void
  onRemove?: (resource: ProtectedResource) => void
}) => {
  const gadget = target.kind === 'gadget'
  const ids = people.map(({ id }) => id)
  // By who and what is checked, not by the arrays and target remade each render.
  const idsKey = ids.join('\n')
  const grant = grantOf(target)
  const grantKey = JSON.stringify(grant)
  const checkKey = `${idsKey}\0${grantKey}`
  const [check, setCheck] = useState<{ key: string; report: PreflightShareResult }>()
  useEffect(() => {
    if (!idsKey) return
    let current = true
    const settle = (report: PreflightShareResult) => { if (current) setCheck({ key: checkKey, report }) }
    // A check that fails verified nothing, which is what its rows then say.
    session.preflightShare(ids, grant).then(settle, () => settle(failedPreflightReport(entries, ids)))
    return () => { current = false }
    // `checkKey` stands for `ids` and `grant`; `entries` only shapes a failure.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, checkKey])
  const checking = idsKey !== '' && check?.key !== checkKey
  const report = check?.key === checkKey ? check.report : undefined

  const names = new Map(people.map(({ id, name }) => [id.trim().toLowerCase(), name]))
  const nameOf = (recipient: string) => names.get(recipient) ?? recipient
  const checked = new Map(summarizeSharePreflight(entries, report).warnings.map((item) => [item.key, item]))
  const statusOf = (resource: ProtectedResource) => resource.ownerOnly ? 'private' : checked.get(resource.key)?.status
  // A row says whom it locks out or couldn't verify, and all of them over it.
  const withWhom = (resource: ProtectedResource): ProtectedResource => {
    const recipients = checked.get(resource.key)?.recipients
    if (!recipients) return resource
    const denied = recipients.denied.map(nameOf)
    const unknown = recipients.unknown.map(nameOf)
    const statusDetail = denied.length > 0 ? `${formatNames(denied)} can’t open it` : `Couldn’t verify ${formatNames(unknown)}`
    return {
      ...resource,
      detail: resource.detail ? `${resource.detail} · ${statusDetail}` : statusDetail,
      detailInFull: [
        denied.length > 0 && `Can’t open: ${denied.join(', ')}`,
        unknown.length > 0 && `Couldn’t verify: ${unknown.join(', ')}`,
      ].filter(Boolean).join('. '),
    }
  }
  const copy = preflightSectionCopy(gadget)
  const sections = (['private', 'denied', 'unknown'] as const)
    .map((status) => ({ ...copy[status], resources: resources.filter((resource) => statusOf(resource) === status).map(withWhom) }))
    .filter((section) => section.resources.length > 0)
  const other = resources.filter((resource) => statusOf(resource) === undefined)
  const handleRemove = onRemove
    ? (key: string) => {
        const resource = resources.find((candidate) => candidate.key === key)
        if (resource) onRemove(resource)
      }
    : undefined
  return (
    <>
      <header className="flex items-center gap-2 p-6 pb-2">
        <Button ref={backRef} variant="ghost" icon={<ArrowLeft01Icon weight="bold" />} aria-label="Back to sharing" onClick={onBack} className="-ms-2 text-kumo-subtle hover:text-kumo-default" />
        {/* A heading rather than the dialog's title, which stays the sharing's, kept under it. */}
        <h2 className="min-w-0 flex-1 truncate text-lg font-medium text-kumo-default">Protected resources</h2>
        <CloseButton />
      </header>
      <div className="appears flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-6 pb-6">
        <p className="text-base text-pretty text-kumo-subtle">
          People you add must verify access to these resources before they can use this {gadget ? 'gadget' : 'workspace'}.
        </p>
        {checking && <p role="status" className="text-sm text-kumo-subtle">Checking who can open these…</p>}
        {sections.map((section) => (
          <ProtectedResourceList
            key={section.title}
            heading={{ title: section.title, count: section.resources.length, description: section.description }}
            entries={resourceTree(section.resources)}
            onRemove={handleRemove}
          />
        ))}
        {other.length > 0 && (
          <ProtectedResourceList
            heading={sections.length > 0
              ? { title: 'Other protected resources', count: other.length }
              : undefined}
            entries={resourceTree(other)}
            onRemove={handleRemove}
          />
        )}
      </div>
    </>
  )
}

/**
 * Who a workspace, or one of its gadgets, is shared with, and the way to share it with more, over
 * the page. A workspace's people can edit everything in it; a gadget's can use that gadget alone,
 * under whoever can edit the workspace. Whoever may share it invites people one at a time, by
 * name or email; whoever can share sets what its link gives anyone who opens it (General access).
 * The owner takes anyone's access away from their row, anyone else only what they gave, having
 * been told what that would do: whoever has it only through them goes too, unless kept. What its data
 * asks of anyone it is shared with, the resources they must see for themselves, is a page of its
 * own, from its footer.
 */
export const ShareWorkspaceDialog = ({ open, onOpenChange, gadget, ...props }: ShareWorkspaceDialogProps) => {
  const target: ShareTarget = gadget ? { kind: 'gadget', gadgetId: gadget.id, title: gadget.title } : { kind: 'workspace' }
  // Only while it is open: opened again, it is as it first was.
  const [expanded, setExpanded] = useState(false)
  if (!open && expanded) setExpanded(false)
  return (
    <Dialog open={open} onOpenChange={onOpenChange} expanded={expanded}>
      {/* Keyed, so that another workspace, or what is shared of it, is read afresh. */}
      <ShareContent key={`${props.workspaceId} ${gadget?.id ?? ''}`} {...props} target={target} expanded={expanded} onExpandedChange={setExpanded} onClose={() => onOpenChange(false)} />
    </Dialog>
  )
}
