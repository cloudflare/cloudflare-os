import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef, useId, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { useNavigate } from '@tanstack/react-router'
import { Checkbox, Dialog, DropdownMenu, useKumoToastManager } from '@cloudflare/kumo'
import { CaretDown, CaretLeft, CaretRight, Check, Copy, Eye, Info, Link, LockSimple, ShieldWarning, Trash, UserPlus, UsersThree, X } from '@phosphor-icons/react'
import { RpcStub } from 'capnweb'
import {
  Overseer,
  AuthenticatedApi,
  CollaboratorAccess,
  CollaboratorInfo,
  AffectedCollaborator,
  WorkspaceMetadata,
  AiChatAuthorInfo,
  CollaboratorGrant,
  PermissionEdge,
  LinkAccess,
  LinkPolicyInfo,
  ObserverBindingNeed,
  PreflightShareResult,
  ShareLinkInfo,
  WorkpieceId,
  type ShareTarget as LinkTarget,
} from '@gadgets/workshop-shared/api'
import { resolveBindingResource } from '@gadgets/workshop-shared/gatekeeper'
import { failedPreflightReport, summarizeSharePreflight, type PreflightResourceStatus } from '@gadgets/workshop-shared/share-preflight-ui'
import { WorkshopButton, WorkshopIconButton } from './components/WorkshopControls'
import { PersonAvatar } from './components/PersonAvatar'
import { ComposerChip } from './components/ComposerChip'
import { copyToClipboard } from './clipboard'
import { isImeComposing } from './keyboardEvent'
import { useServerConfig } from './ServerConfigContext'
import { useUserDirectorySearch } from './features/user-directory/useUserDirectorySearch'
import { ShareWarning, type WarningResource } from './features/sharing/ShareWarning'
import { useGatekeeperVendorsStatus } from './useGatekeeperVendors'
import { useVendorBranding } from './useVendorBranding'
import { ProtectedResourceList, protectedResourceIdentity } from './ProtectedResourceList'
import { ShareSnapshotPreview } from './ShareSnapshotPreview'
import { getStoredSelectedModel, newChatMode } from './modelSelection'
import { logRpcFailure } from './rpcErrors'
import { formatRelativeTime } from './utils/formatRelativeTime'
import { useWorkspaceAddress, workspaceAddressOf } from './workspaceUrlIds'

/**
 * What a share dialog hands out: the workspace, whose members edit every gadget and use chat
 * ("build"), or one gadget's deployed UI.
 */
export type ShareTarget =
  | { kind: 'workspace' }
  | { kind: 'gadget'; gadgetId: WorkpieceId; urlId: string; title: string }

// What a gadget's dialog hands out: the gadget itself ("use"), which recipients open live once they
// verify their own access to its connections, or only a view of its static snapshot ("view"; see
// CollaboratorGrant), which verifies nothing. The workspace's dialog hands out only the workspace.
type GadgetAccess = 'use' | 'view'
const ACCESS_LABELS: Record<GadgetAccess, string> = { use: 'Can use', view: 'Can view' }

function grantFor(gadgetId: WorkpieceId | undefined, access: GadgetAccess): CollaboratorGrant {
  if (gadgetId === undefined) return 'workspace'
  return access === 'view' ? { gadgetId, mode: 'view' } : { gadgetId }
}

// Whether someone may only view `gadgetId`. False for a build collaborator, who holds every gadget
// in full.
function holdsOnlyView(access: CollaboratorAccess, gadgetId: WorkpieceId): boolean {
  return access.role === 'use' && access.viewOnly?.includes(gadgetId) === true
}

// The page that opens what a dialog shares: the workspace, as its address names it (its url id,
// once the session this dialog was opened from has said it; see workspaceUrlIds.ts), or the shared
// gadget alone, named by its url id (GadgetSummary.urlId; see routes/gadget.$id.tsx) and nothing
// of its workspace, which a link to it keeps opening whatever wider access they are given later.
// It is also the link: whether it admits anyone besides the people with access is up to its
// target's link policy.
function destinationUrl(workspaceId: string, gadgetUrlId: string | undefined, shareKey?: string): string {
  const path = gadgetUrlId === undefined
    ? `/workspace/${workspaceAddressOf(workspaceId)}`
    : `/gadget/${gadgetUrlId}`
  const url = new URL(path, window.location.origin)
  // A share link made before link policies carries its key in the fragment, which browsers never
  // send to a server.
  if (shareKey !== undefined) url.hash = `share=${shareKey}`
  return url.href
}

// Whether share link `link` gives what a dialog shares: the workspace, or gadget `gadgetId` (among
// others, for a link made before gadgets were shared one at a time).
function shareLinkGives(link: ShareLinkInfo, gadgetId: WorkpieceId | undefined): boolean {
  return gadgetId === undefined
    ? link.grant === 'workspace'
    : link.grant !== 'workspace' && link.grant.gadgets.some(gadget => gadget.id === gadgetId)
}

// What redeeming share link `link` gives, beyond the target its dialog shares.
function shareLinkAccessLabel(link: ShareLinkInfo): string | undefined {
  if (link.grant === 'workspace') return undefined
  const { gadgets, mode } = link.grant
  const access = ACCESS_LABELS[mode ?? 'use']
  return gadgets.length > 1 ? `${access} · ${gadgets.length} gadgets` : access
}

// The titles of every gadget share link `link` gives, when it gives more than the one its dialog
// shares: copying it hands them all out, and deleting it takes them all back.
function shareLinkGadgetTitles(link: ShareLinkInfo): string[] | undefined {
  if (link.grant === 'workspace' || link.grant.gadgets.length < 2) return undefined
  return link.grant.gadgets.map(gadget => gadget.title)
}

// The label of each choice of a target's general access: off (null), or its link policy's access.
function generalAccessLabel(gadgetId: WorkpieceId | undefined, access: LinkAccess | null): string {
  if (access === null) return 'Requires invite'
  if (gadgetId === undefined) return 'Can join'
  return ACCESS_LABELS[access === 'view' ? 'view' : 'use']
}

// A person queued in the composer but not yet invited. `error` is set when their invite failed so
// the chip stays for correction while everyone else's goes through.
type StagedRecipient = { id: string; name: string; error?: string }
const NO_IDS: ReadonlySet<string> = new Set()
const NAME_LIST = new Intl.ListFormat('en', { type: 'conjunction' })

// The first message of the chat the snapshot page's "Ask agent to fix" starts, for Gadget `title`.
// Its terms follow the agent's system prompt (packages/workshop-backend/src/agent.ts), which
// explains Gadgets, server.js, client.js, storage and bindings; it says nothing of snapshots.
const snapshotFixPrompt = (title: string) => `The Gadget ${JSON.stringify(title)} doesn't work well as a snapshot. Adapt it so that it does.

A snapshot is how people the user shares a Gadget with can view it without access to its bindings. It runs the Gadget's current server.js and client.js, but as a separate copy of the Gadget's Durable Object:

* The copy starts with a copy of everything the Gadget has saved in its private storage (the Durable Objects KV and SQLite storage APIs), read through those same APIs.
* The copy has no bindings: its \`this.env\` is empty and it cannot make network requests. RPC stubs the Gadget stored, including persistent stubs, fail to load.
* So the snapshot shows only what the Gadget saved. Anything the Gadget fetches through a binding when the UI asks for it is missing from the snapshot. Save data read through bindings to storage when it is read, so the snapshot can show it.
* The copy may write to its storage, but those writes are discarded when the snapshot is refreshed with a new copy of the Gadget's storage. A snapshot is refreshed every time the viewer opens it, and whenever they choose to refresh it. Never rely on a snapshot keeping anything it writes.
* Viewers can also download the snapshot through the Gadget's export formats. These exports run against the snapshot's copy too: a browser-mode export renders client.js against it, and \`ExportHandler\` in server.js runs in the copy, with an empty \`this.env\`.

client.js can tell it is running as a snapshot, including in a browser-mode export, from \`globalThis.gadgetRenderMode === "snapshot"\`; when it is not a snapshot, \`gadgetRenderMode\` is not defined. In a snapshot, present a read-only version of the UI, so viewers do not make changes that are silently lost on refresh. Make sure that every method client.js calls, and every export format \`getExportFormats()\` lists, still works, or fails with a clear message, when the bindings are missing.`

function withRecipient(list: StagedRecipient[], recipient: StagedRecipient): StagedRecipient[] {
  return list.some(entry => entry.id === recipient.id) ? list : [...list, recipient]
}

// "Name (id)" when they differ, so two accounts with one display name stay tellable apart.
function recipientLabel({ id, name }: StagedRecipient): string {
  return name === id ? name : `${name} (${id})`
}

// Changing a target's general access, previewed to list the people it would narrow, who may be
// kept as invitations.
type PolicyChange = {
  access: LinkAccess | null
  dependents: AffectedCollaborator[]
  previewing: boolean
  keepSet: Set<string>
}

// A removal, previewed to list the people it would cascade to, who may be kept.
type CollaboratorRemoval = {
  profileId: string
  dependents: AffectedCollaborator[]
  previewing: boolean
  keepSet: Set<string>
}

// Deleting a share link, previewed to list the people it would narrow, who may be kept.
type ShareLinkDeletion = {
  linkId: string
  dependents: AffectedCollaborator[]
  previewing: boolean
  keepSet: Set<string>
}

type Props = {
  open: boolean
  onClose: () => void
  overseer: RpcStub<Overseer>
  metadata: WorkspaceMetadata
  target: ShareTarget
  currentUser: AiChatAuthorInfo | null
  authenticatedApi: RpcStub<AuthenticatedApi>
  /** Hears of each connection deleted from the workspace here, once its row is gone. */
  onConnectionDeleted?: (gatekeeperId: WorkpieceId) => void
}

function InlineConfirm({
  label,
  busy,
  busyLabel,
  onConfirm,
  onCancel,
}: {
  label: string
  busy: boolean
  busyLabel?: string
  onConfirm: () => void
  onCancel: () => void
}) {
  return (
    <div className="flex items-center gap-1 share-confirm-in">
      <button
        type="button"
        onClick={onConfirm}
        disabled={busy}
        className="inline-flex h-7 cursor-pointer items-center rounded-lg px-2.5 text-[12px] leading-4 font-medium tracking-[-0.1px] text-kumo-danger transition-[background-color,transform] duration-150 ease-out hover:bg-kumo-danger-tint active:scale-[0.97] disabled:opacity-60"
      >
        {busy ? (busyLabel ?? `${label}…`) : label}
      </button>
      <button
        type="button"
        onClick={onCancel}
        disabled={busy}
        aria-label="Cancel"
        className="grid h-7 w-7 cursor-pointer place-items-center rounded-lg text-kumo-inactive transition-[background-color,color,transform] duration-150 ease-out hover:bg-kumo-tint hover:text-kumo-default active:scale-[0.96] disabled:opacity-60"
      >
        <X size={14} />
      </button>
    </div>
  )
}

// Whether `edges`, besides what `after` still gives, restore everything `before` gave.
function restoresAccess(before: CollaboratorAccess, after: CollaboratorAccess | null, edges: PermissionEdge[]): boolean {
  if (after?.role === 'build' || edges.some(edge => (edge.role ?? 'build') === 'build')) return true
  if (before.role === 'build') return false
  return before.gadgetIds.every(gadgetId => {
    const onlyView = before.viewOnly?.includes(gadgetId) === true
    return (after?.role === 'use' && after.gadgetIds.includes(gadgetId) &&
        (onlyView || !after.viewOnly?.includes(gadgetId))) ||
      edges.some(edge => edge.gadgetId === gadgetId && (onlyView || edge.mode !== 'view'))
  })
}

// Everyone a previewed change would narrow, each of whom may be kept as they are. The preview
// lists whoever ends up with less, whether or not they lose everything. Keeping someone gives back
// their "build", which makes their invitations confer again, so a person they invited keeps their
// access unchecked: their row says through whom, as does the row of anyone that person invited.
function AccessChangeKeepList({
  dependents,
  keepSet,
  onKeepSetChange,
  invitationsConfer,
}: {
  dependents: AffectedCollaborator[]
  keepSet: Set<string>
  onKeepSetChange: (next: Set<string>) => void
  // False once the workspace is owner-invites-only, when only the owner's invitations confer.
  invitationsConfer: boolean
}) {
  if (dependents.length === 0) return null

  // Whoever holds "build" once the change is made, by name; and the name of the person each
  // unchecked row keeps everything through.
  const builders = new Map(dependents
    .filter(dep => keepSet.has(dep.profile.id) && dep.oldAccess.role === 'build')
    .map(dep => [dep.profile.id, dep.profile.name] as const))
  const keptThrough = new Map<string, string>()
  let grew = invitationsConfer
  while (grew) {
    grew = false
    for (const dep of dependents) {
      if (keepSet.has(dep.profile.id) || keptThrough.has(dep.profile.id)) continue
      const through = dep.addedBy.flatMap(edge =>
        edge.type === 'user' && builders.has(edge.sharer) ? [edge] : [])
      if (through.length === 0 || !restoresAccess(dep.oldAccess, dep.newAccess, through)) continue
      keptThrough.set(dep.profile.id, builders.get(through[0].sharer)!)
      if (dep.oldAccess.role === 'build') builders.set(dep.profile.id, dep.profile.name)
      grew = true
    }
  }

  return (
    <div className="mt-2.5 space-y-1.5 share-expand-in">
      <p className="text-[12px] leading-4 text-kumo-subtle">
        {dependents.length} {dependents.length === 1 ? 'person’s' : 'people’s'} access will change. Keep anyone’s current access?
      </p>
      {dependents.map(dep => {
        const through = keptThrough.get(dep.profile.id)
        return (
          <div
            key={dep.profile.id}
            className={`rounded-xl px-3 py-2 transition-colors ${
              keepSet.has(dep.profile.id) ? 'bg-kumo-tint' : 'bg-kumo-elevated/50 hover:bg-kumo-elevated'
            }`}
          >
            <Checkbox
              label={(
                <span className="block min-w-0">
                  <span className="flex min-w-0 items-baseline gap-1.5">
                    <span className="truncate text-[12px] font-medium text-kumo-default">{dep.profile.name}</span>
                    <span className="truncate text-[11px] text-kumo-subtle">{dep.profile.id}</span>
                  </span>
                  {through !== undefined && (
                    <span className="block text-[11px] leading-4 text-kumo-subtle">Keeps access through {through}</span>
                  )}
                </span>
              )}
              checked={keepSet.has(dep.profile.id)}
              onCheckedChange={(checked) => {
                const next = new Set(keepSet)
                if (checked) next.add(dep.profile.id)
                else next.delete(dep.profile.id)
                onKeepSetChange(next)
              }}
            />
          </div>
        )
      })}
    </div>
  )
}

// The trigger of a row's access menu, in the text style of the plain role labels beside it.
const ACCESS_MENU_TRIGGER = 'inline-flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-lg px-2 text-[13px] text-kumo-default transition-colors hover:bg-kumo-tint disabled:cursor-not-allowed disabled:opacity-50 data-[popup-open]:bg-kumo-tint'
const ACCESS_LABEL = 'shrink-0 px-2 text-[13px] text-kumo-default'
const ROW_ICON = 'grid h-8 w-8 shrink-0 place-items-center rounded-full bg-kumo-tint text-kumo-subtle'

// One row of the people list: someone, or something, with access, and what they hold.
function AccessRow({
  avatar,
  title,
  detail,
  trailing,
  highlighted = false,
  children,
}: {
  avatar: ReactNode
  title: ReactNode
  detail?: string
  trailing: ReactNode
  highlighted?: boolean
  children?: ReactNode
}) {
  return (
    <div className={`group rounded-xl px-2 py-2 ${highlighted ? 'share-row-land' : ''}`}>
      <div className="flex items-center gap-3">
        {avatar}
        <div className="min-w-0 flex-1">
          <p className="truncate text-[14px] leading-5 tracking-[-0.25px] text-kumo-default">{title}</p>
          {detail && (
            <p className="truncate text-[12px] leading-4 tracking-[-0.15px] text-kumo-subtle">{detail}</p>
          )}
        </div>
        {trailing}
      </div>
      {children}
    </div>
  )
}

function DottedDivider() {
  return <hr className="mx-2 my-2 border-0 border-t border-dotted border-kumo-line" />
}

export default function ShareModal({
  open, onClose, overseer, metadata, target, currentUser, authenticatedApi, onConnectionDeleted,
}: Props) {
  const toasts = useKumoToastManager()
  const [collaborators, setCollaborators] = useState<CollaboratorInfo[]>([])
  const [membershipStatus, setMembershipStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  // The link policies that are on, or why they aren't known: being read, or the read failed. Until
  // they are read, nobody can say whether a link lets anyone in, so no policy is assumed off.
  const [linkPolicies, setLinkPolicies] = useState<LinkPolicyInfo[] | 'loading' | 'failed'>('loading')
  // Share links made before link policies: none can be made, but those still listed admit whoever
  // redeems them until deleted.
  const [shareLinks, setShareLinks] = useState<ShareLinkInfo[]>([])
  const [addUsername, setAddUsername] = useState('')
  const [staged, setStaged] = useState<StagedRecipient[]>([])
  // Resources an invite that went ahead could not verify for those it added (keyed for Review).
  const [unverifiedAfterInvite, setUnverifiedAfterInvite] = useState<ReadonlyMap<string, PreflightResourceStatus>>(() => new Map())
  // Focus stays in the field when a chip is added or removed, so the change is announced here.
  const [composerNotice, setComposerNotice] = useState('')
  const [activeDirectoryIndex, setActiveDirectoryIndex] = useState(0)
  // The result popover is dismissed when focus leaves the combobox or on Escape; typing or
  // refocusing brings it back. The query and its search survive a dismissal.
  const [directoryDismissed, setDirectoryDismissed] = useState(true)
  const directoryListboxId = useId()
  const activeDirectoryOptionRef = useRef<HTMLButtonElement>(null)
  const directoryListboxRef = useRef<HTMLDivElement>(null)
  const directoryAnchorRef = useRef<HTMLDivElement>(null)
  const peopleInputRef = useRef<HTMLInputElement>(null)
  const wasOpenRef = useRef(false)
  const serverConfig = useServerConfig()
  const userSearchEnabled = serverConfig?.userSearchEnabled ?? false
  // While the deployment forbids view-only sharing, a gadget is shared only for use, its snapshot
  // can't be previewed, and views already shared are only listed, to be upgraded or removed.
  const snapshotSharingEnabled = serverConfig?.snapshotSharingEnabled !== false
  const offeredAccess: readonly GadgetAccess[] = snapshotSharingEnabled ? ['use', 'view'] : ['use']
  const isOwner = !metadata.owner
  const gadgetId = target.kind === 'gadget' ? target.gadgetId : undefined
  const gadgetUrlId = target.kind === 'gadget' ? target.urlId : undefined
  const containsRestrictedData = metadata.containsRestrictedData === true
  // The server turns every link policy off and refuses non-owner invites once this is set; hide
  // those controls.
  const ownerInvitesOnly = metadata.ownerInvitesOnly === true
  const canInvite = !ownerInvitesOnly || isOwner
  const canUseShareLinks = !ownerInvitesOnly
  const directoryQuery = addUsername.trim()
  // What the composer gives, in a gadget's dialog. A "Can view" picked before the deployment
  // forbade views is kept, and sends nothing until "Can use" is picked, so a change of policy never
  // turns a view share into a live one.
  const [inviteAccess, setInviteAccess] = useState<GadgetAccess>('use')
  const inviteAccessForbidden = inviteAccess === 'view' && !snapshotSharingEnabled
  // Everyone who already holds what this dialog grants -- the caller, the owner (absent from
  // listCollaborators() when the caller is a collaborator), and collaborators with the workspace or
  // with this gadget -- plus everyone already staged. Anyone else can still be given it, such as a
  // gadget's recipient being invited to the whole workspace, or someone who can only view a gadget
  // being given its full use.
  const directoryExcludeIds = useMemo(() => [
    ...(currentUser ? [currentUser.id] : []),
    ...(metadata.owner ? [metadata.owner.id] : []),
    ...collaborators
      .filter(({ access }) => access.role === 'build' ||
        (gadgetId !== undefined && access.gadgetIds.includes(gadgetId) &&
          !(inviteAccess === 'use' && holdsOnlyView(access, gadgetId))))
      .map(({ profile }) => profile.id),
    ...staged.map(recipient => recipient.id),
  ], [collaborators, currentUser, gadgetId, inviteAccess, metadata.owner, staged])
  const membershipSettled = open && wasOpenRef.current && membershipStatus !== 'loading'
  const membershipReady = membershipSettled && membershipStatus === 'ready'
  const directorySearching = userSearchEnabled && membershipReady && directoryQuery !== ''
  const searchDirectory = useCallback((query: string) =>
    authenticatedApi.searchUsers(query, directoryExcludeIds), [authenticatedApi, directoryExcludeIds])
  const directory = useUserDirectorySearch({
    query: directoryQuery,
    enabled: open && directorySearching,
    search: searchDirectory,
  })
  // Gated on canInvite too: a live metadata update can set ownerInvitesOnly while results are
  // open, unmounting the search field without blurring it, and the popover's scroll lock on the
  // dialog body must not outlive the field.
  const directoryOpen = canInvite && directorySearching && directory.current && !directoryDismissed
  const directorySettled = directory.settled
  const showDirectDirectoryOption = directory.status === 'ready' && directory.results.length > 0
  const directoryOptionCount = directory.results.length + (showDirectDirectoryOption ? 1 : 0)
  const activeDirectoryOptionId = directoryOpen && activeDirectoryIndex < directoryOptionCount
    ? `${directoryListboxId}-option-${activeDirectoryIndex}`
    : undefined
  // Once the search has settled, the typed text can always be staged as a canonical id: the
  // directory is a lazily backfilled convenience, so a valid id may be missing from it (or
  // shadowed by unrelated substring matches), and a directory outage must not block invites.
  // A membership-load failure also falls back to the authoritative direct-invite path.
  const canStage = directoryQuery !== '' && (!userSearchEnabled ||
    (membershipSettled && (!membershipReady || directorySettled)))
  // What the composer holds besides the chips: the highlighted result, else the typed text once
  // it can be staged.
  const highlightedUser = directoryOpen ? directory.results[activeDirectoryIndex] : undefined
  const typedRecipient: StagedRecipient | null = highlightedUser
    ? { id: highlightedUser.id, name: highlightedUser.name }
    : canStage ? { id: directoryQuery, name: directoryQuery } : null
  // Exactly what Invite would send, so the label never counts a typed id that is already a chip.
  const pendingRecipients = typedRecipient ? withRecipient(staged, typedRecipient) : staged
  const inviteCount = pendingRecipients.length
  // Nothing is sent while the field holds text that cannot be staged yet (its search is still
  // pending), so the button waits too: Enter already does, and a click would silently drop the name.
  const canSubmitInvite = inviteCount > 0 && (directoryQuery === '' || typedRecipient !== null) &&
    !inviteAccessForbidden
  const [adding, setAdding] = useState(false)
  const [requirements, setRequirements] = useState<ObserverBindingNeed[] | null>(null)
  const [requirementsStatus, setRequirementsStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  const requirementsFailed = requirementsStatus === 'failed'
  // A page of the dialog that stands in for the sharing view until its back button.
  const [subpage, setSubpage] = useState<'resources' | 'snapshot' | 'advanced' | null>(null)
  const [previewFullscreenRequested, setPreviewFullscreen] = useState(false)
  const [askingAgent, setAskingAgent] = useState(false)
  const navigate = useNavigate()
  const vendorBranding = useVendorBranding(authenticatedApi)
  const [removal, setRemoval] = useState<CollaboratorRemoval | null>(null)
  // Whose view of the gadget is about to become live use, while what it reaches is confirmed.
  const [upgradingId, setUpgradingId] = useState<string | null>(null)
  const [policyChange, setPolicyChange] = useState<PolicyChange | null>(null)
  const [linkDeletion, setLinkDeletion] = useState<ShareLinkDeletion | null>(null)
  const [copyingLinkId, setCopyingLinkId] = useState<string | null>(null)
  // The key minted for each share link copied while this dialog is mounted, copied again rather
  // than minting another: the server keeps only hashes, so it cannot show a key twice.
  const mintedKeysRef = useRef(new Map<string, string>())
  const [confirmationBusy, setConfirmationBusy] = useState(false)
  const addingRef = useRef(false)
  const landedTimerRef = useRef<number | null>(null)
  const [directoryPortalContainer, setDirectoryPortalContainer] =
    useState<HTMLDivElement | null>(null)
  // Menus portal here, inside the dialog: Kumo's own body portal paints beneath the dialog, and a
  // host elsewhere on the body is hidden from assistive technology while the dialog is modal.
  const [menuPortalContainer, setMenuPortalContainer] = useState<HTMLDivElement | null>(null)
  const [scrolled, setScrolled] = useState(false)
  // A page replaces the view holding the button that opened it, and leaving it unmounts Back, so
  // focus is handed across explicitly rather than left to fall back to the dialog.
  const backButtonRef = useRef<HTMLButtonElement>(null)
  const resourcesButtonRef = useRef<HTMLButtonElement>(null)
  const snapshotButtonRef = useRef<HTMLButtonElement>(null)
  const advancedButtonRef = useRef<HTMLButtonElement>(null)
  const openSubpage = (page: NonNullable<typeof subpage>) => {
    flushSync(() => setSubpage(page))
    backButtonRef.current?.focus()
  }
  const closeSubpage = () => {
    const opener = subpage === 'resources' ? resourcesButtonRef
      : subpage === 'advanced' ? advancedButtonRef
      : snapshotButtonRef
    flushSync(() => setSubpage(null))
    opener.current?.focus()
  }
  const [landedPersonIds, setLandedPersonIds] = useState<ReadonlySet<string>>(NO_IDS)

  useEffect(() => {
    return () => {
      if (landedTimerRef.current !== null) window.clearTimeout(landedTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (open && directorySearching) setActiveDirectoryIndex(0)
  }, [directorySearching, directoryQuery, open, searchDirectory])

  // Keep the listbox inside the dialog's accessibility tree, but outside its scrolling body so
  // opening results cannot make the dialog itself scroll. The anchor grows and shrinks as chips
  // wrap (or a batch settles mid-search), so it is observed as well as the viewport.
  useLayoutEffect(() => {
    if (!directoryOpen) return
    const anchor = directoryAnchorRef.current
    if (!anchor) return
    const position = () => {
      const listbox = directoryListboxRef.current
      const dialog = listbox?.parentElement
      if (!listbox || !dialog) return
      const anchorRect = anchor.getBoundingClientRect()
      const dialogRect = dialog.getBoundingClientRect()
      listbox.style.left = `${anchorRect.left - dialogRect.left}px`
      listbox.style.top = `${anchorRect.bottom - dialogRect.top + 8}px`
      listbox.style.width = `${anchorRect.width}px`
      listbox.style.maxHeight = `${Math.max(0, Math.min(
        205,
        dialogRect.bottom - anchorRect.bottom - 20,
      ))}px`
    }
    position()
    const observer = new ResizeObserver(position)
    observer.observe(anchor)
    const viewport = window.visualViewport
    window.addEventListener('resize', position)
    viewport?.addEventListener('resize', position)
    viewport?.addEventListener('scroll', position)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', position)
      viewport?.removeEventListener('resize', position)
      viewport?.removeEventListener('scroll', position)
    }
  }, [directoryOpen])

  useLayoutEffect(() => {
    if (!directoryOpen) return

    const listbox = directoryListboxRef.current
    const option = activeDirectoryOptionRef.current
    if (!listbox || !option) return

    // scrollIntoView() also scrolls the modal's ancestor scroller. Adjust only the result list so
    // keyboard navigation cannot move the modal underneath its sticky search field.
    const listboxRect = listbox.getBoundingClientRect()
    const optionRect = option.getBoundingClientRect()
    if (optionRect.top < listboxRect.top) {
      listbox.scrollTop -= listboxRect.top - optionRect.top
    } else if (optionRect.bottom > listboxRect.bottom) {
      listbox.scrollTop += optionRect.bottom - listboxRect.bottom
    }
  }, [activeDirectoryIndex, directoryOpen, directory.results])

  // Returns the share links it read, or undefined if the read failed.
  const loadData = useCallback(async (): Promise<ShareLinkInfo[] | undefined> => {
    try {
      const [collabs, policies, links] = await Promise.all([
        overseer.listCollaborators(),
        overseer.listLinkPolicies(),
        overseer.listShareLinks(),
      ])
      setCollaborators(collabs)
      setLinkPolicies(policies)
      setShareLinks(links)
      setMembershipStatus('ready')
      return links
    } catch (err) {
      console.error('Failed to load share data:', err)
      toasts.add({ title: 'Failed to load sharing info', variant: 'error' })
      setMembershipStatus(current => current === 'ready' ? current : 'failed')
      // Unlike the people list, a policy read earlier is not shown in its place: it may have changed
      // since, as the change this refresh follows may have done.
      setLinkPolicies('failed')
      return undefined
    }
  }, [overseer])

  // Refresh on focus as well as open: bindings cannot change in this modal, but they can change in
  // another tab while it remains open. A failed refresh is informational and never blocks sharing.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    let requestId = 0
    setRequirements(null)
    const refresh = () => {
      const thisRequest = ++requestId
      setRequirementsStatus('loading')
      overseer.listObserverRequirements(grantFor(gadgetId, 'use'))
        .then(next => {
          if (cancelled || thisRequest !== requestId) return
          setRequirements(next)
          setRequirementsStatus('ready')
        })
        .catch(err => {
          console.error('Failed to load observer requirements:', err)
          if (!cancelled && thisRequest === requestId) setRequirementsStatus('failed')
        })
    }
    refresh()
    window.addEventListener('focus', refresh)
    return () => {
      cancelled = true
      window.removeEventListener('focus', refresh)
    }
  }, [open, overseer, gadgetId])

  useEffect(() => {
    if (open) {
      setMembershipStatus('loading')
      setLinkPolicies('loading')
      loadData()
      if (!wasOpenRef.current) {
        setAddUsername('')
        setComposerNotice('')
        // A fresh open starts the composer over, except for people whose invite is still in flight
        // or has failed: their chip is the only record of the outcome.
        const inFlight = addingRef.current
        setStaged(current => inFlight ? current : current.filter(recipient => recipient.error))
        setUnverifiedAfterInvite(new Map())
        setInviteAccess('use')
        setSubpage(null)
        setPreviewFullscreen(false)
        setRemoval(null)
        setPolicyChange(null)
        setLinkDeletion(null)
      }
    } else {
      setMembershipStatus('loading')
      setLinkPolicies('loading')
    }
    wasOpenRef.current = open
  }, [open, loadData])

  const ownerProfile: AiChatAuthorInfo | null = isOwner ? currentUser : (metadata.owner ?? null)
  // The workspace dialog lists the workspace's members. A gadget's lists the people given that
  // gadget, since every member holds it anyway: the gadget dialog sums them up in one row. The
  // workspace dialog gives the viewer their own row.
  const members = collaborators.filter(({ profile, access }) => profile.id !== currentUser?.id &&
    (gadgetId === undefined
      ? access.role === 'build'
      : access.role === 'use' && access.gadgetIds.includes(gadgetId)))
  // The workspace's members besides the viewer, the owner among them, for the gadget dialog's
  // summary row.
  const otherMemberCount = collaborators.filter(({ profile, access }) =>
    profile.id !== currentUser?.id && access.role === 'build').length + (isOwner ? 0 : 1)
  const otherMembersLabel = otherMemberCount === 0
    ? 'you'
    : `you and ${otherMemberCount} ${otherMemberCount === 1 ? 'other' : 'others'}`
  // The target's link policy: what opening this dialog's link gives anyone signed in, null when
  // only the people with access can open it, or undefined while that is unknown (see
  // `linkPolicies`). All are off once the workspace is owner-invites-only.
  const linkTarget: LinkTarget = gadgetId === undefined ? 'workspace' : { gadgetId }
  const linkAccess: LinkAccess | null | undefined = !canUseShareLinks ? null
    : typeof linkPolicies === 'string' ? undefined
    : linkPolicies.find(policy => gadgetId === undefined
      ? policy.target === 'workspace'
      : policy.target !== 'workspace' && policy.target.gadgetId === gadgetId)?.access ?? null
  const linkChoices: (LinkAccess | null)[] = gadgetId === undefined
    ? [null, 'join']
    : [null, ...offeredAccess]
  // Someone who can't invite has no recipient to verify. While loading, show nothing rather than
  // reserve space for an answer we don't have yet.
  const showResourcesPill = canInvite && (requirementsFailed || (requirements?.length ?? 0) > 0)
  // The share links that give what this dialog shares, newest first. The Advanced settings page
  // lists them, and is offered only while there are any.
  const visibleShareLinks = shareLinks
    .filter(link => shareLinkGives(link, gadgetId))
    .toSorted((a, b) => b.created.getTime() - a.created.getTime())
  // Whether `sourceId` (a sharer, or a share link's creator) still confers what they granted.
  // Revocation is lazy (see the backend's sharing.ts): the graph keeps an edge from someone who has
  // since lost access, so it comes back if they do, but until then it grants nothing. A grant
  // counts only while its source is the owner or holds "build".
  const sourceConfers = (sourceId: string): boolean => sourceId === ownerProfile?.id ||
    collaborators.some(({ profile, access }) => profile.id === sourceId && access.role === 'build')
  // A gadget's snapshot matters once anyone may open it: only people who can view the gadget do,
  // since people who can use it open it live or not at all. Nobody can while views are forbidden,
  // and a share link whose creator can no longer share stays listed but admits nobody.
  const showSnapshotCard = snapshotSharingEnabled && gadgetId !== undefined && open &&
    (inviteAccess === 'view' ||
      members.some(({ access }) => holdsOnlyView(access, gadgetId)) ||
      linkAccess === 'view' ||
      (canUseShareLinks && visibleShareLinks.some(link =>
        link.grant !== 'workspace' && link.grant.mode === 'view' && sourceConfers(link.createdBy.id))))
  const shownSubpage = subpage === 'resources' && showResourcesPill ? 'resources'
    : subpage === 'snapshot' && showSnapshotCard ? 'snapshot'
    : subpage === 'advanced' && visibleShareLinks.length > 0 ? 'advanced'
    : null
  // Derived, so leaving the snapshot page can't leave the dialog set up for full screen.
  const previewFullscreen = previewFullscreenRequested && shownSubpage === 'snapshot'
  // What the full-screen preview covers, kept out of the dialog's focus order and accessibility tree.
  const coveredByPreview = previewFullscreen ? true : undefined
  const ownerData = isOwner ? 'your' : `${metadata.owner?.name ?? 'the owner'}’s`

  // The edges granting what this dialog grants, ignoring someone's grants of anything else.
  const scopedEdges = (info: CollaboratorInfo): PermissionEdge[] => info.addedBy.filter(edge =>
    ((edge.role ?? 'build') === 'build' ? 'workspace' : edge.gadgetId) === (gadgetId ?? 'workspace'))

  // The server lets a non-owner remove, or narrow, only the access they granted directly; see
  // removeCollaborator and changeCollaboratorAccess.
  const canManage = (info: CollaboratorInfo): boolean => isOwner || scopedEdges(info).some(edge =>
    edge.type === 'user' && edge.sharer === currentUser?.id)

  const sharerName = (profileId: string): string => {
    if (profileId === currentUser?.id) return 'you'
    if (ownerProfile && profileId === ownerProfile.id) return ownerProfile.name
    return collaborators.find(({ profile }) => profile.id === profileId)?.profile.name ?? profileId
  }

  // Why someone is here, from the edges that still grant what this dialog grants; undefined if
  // none do. A revoked share link is absent from `shareLinks`, and once the workspace is
  // owner-invites-only only the owner's direct grants count.
  const describeAccess = (info: CollaboratorInfo): string | undefined => {
    const reasons = scopedEdges(info).flatMap(edge => {
      if (edge.type === 'user') {
        if (ownerInvitesOnly ? edge.sharer !== ownerProfile?.id : !sourceConfers(edge.sharer)) return []
        return [`Invited by ${sharerName(edge.sharer)}`]
      }
      if (ownerInvitesOnly) return []
      if (edge.type === 'link') return ['Joined through link']
      const creator = shareLinks.find(item => item.linkId === edge.keyId)?.createdBy
      if (!creator || !sourceConfers(creator.id)) return []
      return [creator.id === currentUser?.id ? 'Joined with your link' : `Joined with ${creator.name}’s link`]
    })
    return reasons.length > 0 ? [...new Set(reasons)].join(' · ') : undefined
  }
  // The viewer's own row says how they got in, as everyone else's does.
  const viewerRecord = collaborators.find(({ profile }) => profile.id === currentUser?.id)
  const viewerAccessDetail = viewerRecord && describeAccess(viewerRecord)

  // The page that opens what this dialog grants, which is also its link. A workspace's link
  // policy admits only whoever opens it by its url id (see AuthenticatedApi.openWorkspace()), so
  // its link is unknown until the session has said that.
  const workspaceAddress = useWorkspaceAddress(metadata.id)
  const accessUrl = gadgetUrlId === undefined && workspaceAddress === metadata.id
    ? undefined
    : destinationUrl(metadata.id, gadgetUrlId)
  const copyDialogLink = async () => {
    if (accessUrl !== undefined && await copyToClipboard(accessUrl)) {
      toasts.add({ title: 'Link copied to clipboard.', variant: 'success' })
    } else {
      toasts.add({ title: 'Could not copy the link.', variant: 'error' })
    }
  }

  const showLandedPeople = (ids: string[]) => {
    if (landedTimerRef.current !== null) window.clearTimeout(landedTimerRef.current)
    setLandedPersonIds(new Set(ids))
    landedTimerRef.current = window.setTimeout(() => {
      setLandedPersonIds(NO_IDS)
      landedTimerRef.current = null
    }, 2200)
  }

  // Queue a person in the composer and clear the field for the next name. Focus stays in the
  // input so a run of names can be entered without reaching for the mouse.
  const stageRecipient = (recipient: StagedRecipient) => {
    setUnverifiedAfterInvite(new Map())
    setUpgradingId(null)
    const label = recipientLabel(recipient)
    setComposerNotice(staged.some(entry => entry.id === recipient.id)
      ? `${label} is already listed.`
      : `Added ${label}.`)
    setStaged(current => withRecipient(current, recipient))
    setAddUsername('')
    peopleInputRef.current?.focus({ preventScroll: true })
    setDirectoryDismissed(true)
  }

  const removeStaged = (recipient: StagedRecipient) => {
    setComposerNotice(`Removed ${recipientLabel(recipient)}.`)
    setStaged(current => current.filter(entry => entry.id !== recipient.id))
    peopleInputRef.current?.focus({ preventScroll: true })
  }

  const handleDirectoryKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return
    if (event.key === 'Enter') {
      event.preventDefault()
      if (typedRecipient) stageRecipient(typedRecipient)
      else if (directoryQuery === '' && staged.length > 0 && !inviteDisabled) submitInvite()
      return
    }
    if (event.key === 'Backspace' && addUsername === '' && staged.length > 0 && !adding) {
      event.preventDefault()
      removeStaged(staged[staged.length - 1])
      return
    }
    if (!directorySearching) return
    if (event.key === 'Escape' && directoryOpen) {
      // Closes only the popover; the dialog would otherwise take the same keypress.
      event.preventDefault()
      event.stopPropagation()
      setDirectoryDismissed(true)
      return
    }
    if (directoryOptionCount > 0 && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      if (!directoryOpen) {
        setDirectoryDismissed(false)
        return
      }
      const direction = event.key === 'ArrowDown' ? 1 : -1
      setActiveDirectoryIndex(current =>
        (current + direction + directoryOptionCount) % directoryOptionCount)
    }
  }

  const { vendors, settled: vendorsSettled } = useGatekeeperVendorsStatus(open ? authenticatedApi : null)
  const checkReady = requirementsStatus !== 'loading' && (requirements?.length === 0 || vendorsSettled)
  const [preflight, setPreflight] = useState<{
    status: 'idle' | 'checking' | 'done'
    key: string
    report?: PreflightShareResult
    /** The check itself failed: nothing was verified. */
    failed?: boolean
  }>({ status: 'idle', key: '' })
  const [preflightNonce, setPreflightNonce] = useState(0)

  const hasCheckableResources = useMemo(
    () => (requirements ?? []).some(need => !need.ambient),
    [requirements],
  )
  const preflightRecipients = useMemo(() => {
    if (!open || !canInvite || !hasCheckableResources) return []
    if (upgradingId !== null) return [upgradingId]
    // Everyone Invite would send, the one still being typed included.
    if (inviteAccess === 'use' && pendingRecipients.length > 0) return pendingRecipients.map(r => r.id)
    return []
  }, [open, canInvite, hasCheckableResources, upgradingId, inviteAccess, pendingRecipients])
  const preflightKey = preflightRecipients.join('\0')

  useEffect(() => {
    if (!overseer || preflightRecipients.length === 0) {
      setPreflight({ status: 'idle', key: '' })
      return
    }
    let cancelled = false
    const grant = gadgetId !== undefined ? { gadgetId } : 'workspace' as const
    setPreflight({ status: 'checking', key: preflightKey })
    // Once typing pauses, not on every key; Invite waits for it meanwhile.
    const timer = window.setTimeout(() => {
      Promise.resolve().then(() => overseer.preflightShare(preflightRecipients, grant)).then(
        (report) => { if (!cancelled) setPreflight({ status: 'done', key: preflightKey, report }) },
        () => { if (!cancelled) setPreflight({ status: 'done', key: preflightKey, failed: true }) },
      )
    }, typedRecipient ? 300 : 0)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
    // `preflightKey` captures `preflightRecipients`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overseer, gadgetId, preflightKey, preflightNonce])

  const { statusByKey, total, preflightSummary } = useMemo(() => {
    const byId = new Map(vendors.map(vendor => [vendor.id.toLowerCase(), vendor]))
    const grouped = new Map<string, { item: WarningResource; isPrivate: boolean; ambient: boolean; gatekeeperIds: number[] }>()
    for (const need of requirements ?? []) {
      const key = protectedResourceIdentity(need)
      const vendor = byId.get(need.vendorId.toLowerCase())
      const resource = vendor && resolveBindingResource(vendor.supportedResources, need)
      const isPrivate = Boolean(vendor && resource?.ownerOnly)
      const existing = grouped.get(key)
      if (existing) {
        if (isPrivate) existing.isPrivate = true
        if (!need.ambient) existing.ambient = false
        if (!existing.gatekeeperIds.includes(need.gatekeeperId)) existing.gatekeeperIds.push(need.gatekeeperId)
      } else {
        grouped.set(key, {
          item: {
            key,
            title: need.resourceTitle || vendor?.description.displayName || need.vendorId,
            serviceName: vendor?.description.displayName || need.vendorId,
            logoUrl: resource?.icon?.url ?? vendor?.description.logo?.url,
            color: resource?.icon ? undefined : vendor?.description.color,
          },
          isPrivate,
          ambient: Boolean(need.ambient),
          gatekeeperIds: [need.gatekeeperId],
        })
      }
    }
    const entries = [...grouped.values()]
    const activeReport = preflight.key !== preflightKey ? undefined
      : preflight.failed ? failedPreflightReport(entries, preflightRecipients) : preflight.report
    const summary = summarizeSharePreflight(entries, activeReport)
    return {
      statusByKey: new Map(summary.warnings.map(item => [item.key, item.status])),
      total: grouped.size,
      preflightSummary: summary,
    }
  }, [requirements, vendors, preflight, preflightKey, preflightRecipients])

  const preflightChecking = preflight.status === 'checking' && preflight.key === preflightKey
  // Only what is known to lock someone out stops an invite. Unverified rows let it go ahead, and
  // are said once it has landed.
  const hasWarnings = preflightSummary.blockingCount > 0

  // Staged chips already identify the invite; only an upgrade needs a separate target.
  const confirmation = canInvite && hasWarnings
    ? upgradingId !== null ? { kind: 'upgrade' as const, profileId: upgradingId }
      : staged.length > 0 && inviteAccess === 'use' ? { kind: 'invite' as const } : null
    : null
  const inviteDisabled = !canSubmitInvite || adding || confirmation?.kind === 'invite' || (inviteAccess === 'use' && (!checkReady || (preflightChecking && !hasWarnings)))
  const submitInvite = () => {
    if (inviteAccess === 'use' && hasWarnings) {
      if (typedRecipient) stageRecipient(typedRecipient)
      else setUpgradingId(null)
      return
    }
    void handleInvite(typedRecipient)
  }
  // Keep the visible directory result highlighted until the click chooses it.
  const keepHighlight = (event: React.MouseEvent) => {
    if (directoryOpen) event.preventDefault()
  }

  // Invite everyone staged, plus whatever the composer still holds. Each addCollaborator() call is
  // independently atomic and idempotent on the server, so they are all issued up front (pipelined
  // over the one connection) and the membership list is refetched once. Failures are not toasted:
  // the person's chip stays in the composer carrying the reason, so it can be fixed and resent.
  // The composer stays live meanwhile: more people can be staged (they wait for the next batch)
  // but none removed, since a call already issued cannot be cancelled.
  const handleInvite = async (extra: StagedRecipient | null = null, accessOverride?: GadgetAccess) => {
    const effectiveAccess = accessOverride ?? inviteAccess
    const recipients = extra ? withRecipient(staged, extra) : staged
    if (recipients.length === 0 || addingRef.current || (effectiveAccess === 'view' ? !snapshotSharingEnabled : !checkReady)) return
    if (extra) stageRecipient(extra)
    const unverified = effectiveAccess === 'use' ? preflightSummary.warnings.filter(item => item.status === 'unknown') : []
    setUnverifiedAfterInvite(new Map())

    addingRef.current = true
    setAdding(true)
    try {
      const settled = await Promise.allSettled(
        recipients.map(recipient => overseer.addCollaborator(recipient.id, grantFor(gadgetId, effectiveAccess))))
      const added: AiChatAuthorInfo[] = []
      // Given the snapshot but already holding the full gadget, which a share never narrows.
      const keptFull: string[] = []
      const failed: StagedRecipient[] = []
      settled.forEach((outcome, index) => {
        const recipient = recipients[index]
        if (outcome.status === 'rejected') {
          const { reason } = outcome
          failed.push({
            ...recipient,
            error: reason instanceof Error ? reason.message : 'Failed to add collaborator.',
          })
        } else if (outcome.value === null) {
          failed.push({ ...recipient, error: 'No account found for that username or email.' })
        } else {
          added.push(outcome.value.profile)
          if (gadgetId !== undefined && effectiveAccess === 'view' &&
              !holdsOnlyView(outcome.value.access, gadgetId)) {
            keptFull.push(outcome.value.profile.name)
          }
        }
      })
      // Touch only the chips this batch sent: drop the added, keep the failed with their reason,
      // and leave anything staged since the batch started where it is.
      const batch = new Set(recipients.map(recipient => recipient.id))
      const failure = new Map(failed.map(recipient => [recipient.id, recipient]))
      setStaged(current => current.flatMap(recipient => {
        if (!batch.has(recipient.id)) return [recipient]
        const outcome = failure.get(recipient.id)
        return outcome ? [outcome] : []
      }))
      if (added.length > 0) {
        // Only what couldn't be checked for someone who was added, by the name the check knew them by.
        const addedIds = new Set(recipients.filter(({ id }) => !failure.has(id)).map(({ id }) => id.trim().toLowerCase()))
        const kept = unverified.filter(item => item.recipients?.unknown.some(id => addedIds.has(id)))
        setUnverifiedAfterInvite(new Map(kept.map(item => [item.key, item.status])))
        const names = added.map(profile => profile.name)
        await loadData()
        showLandedPeople(added.map(profile => profile.id))
        toasts.add({
          title: `Added ${NAME_LIST.format(names)} as ${names.length === 1 ? 'a collaborator' : 'collaborators'}.`,
          variant: 'success',
        })
        if (keptFull.length > 0) {
          toasts.add({
            title: `${NAME_LIST.format(keptFull)} can still use this gadget: a share never reduces anyone’s access.`,
            variant: 'info',
          })
        }
      }
    } finally {
      addingRef.current = false
      setAdding(false)
    }
  }

  const handleStartRemoveCollaborator = async (profileId: string) => {
    if (confirmationBusy) return
    setUpgradingId(null)
    setRemoval({ profileId, dependents: [], previewing: true, keepSet: new Set() })
    try {
      const dependents = await overseer.previewRemoveCollaborator(profileId, gadgetId)
      setRemoval(current => current?.previewing && current.profileId === profileId
        ? { ...current, dependents, previewing: false }
        : current)
    } catch (err: unknown) {
      setRemoval(current => current?.profileId === profileId ? null : current)
      toasts.add({
        title: err instanceof Error && err.message ? err.message : 'Failed to preview collaborator removal.',
        variant: 'error',
      })
    }
  }

  const handleConfirmRemoveCollaborator = async () => {
    if (!removal || removal.previewing || confirmationBusy) return
    setConfirmationBusy(true)
    try {
      const removed = await overseer.removeCollaborator(removal.profileId, [...removal.keepSet], gadgetId)
      setRemoval(null)
      toasts.add({
        title: removed.length > 0
          ? (gadgetId === undefined ? 'Collaborator removed.' : 'Removed their access to this gadget.')
          : 'Your direct grant was removed. This collaborator still has access through another source.',
        variant: 'success',
      })
    } catch (err: unknown) {
      toasts.add({
        title: err instanceof Error && err.message ? err.message : 'Failed to remove collaborator.',
        variant: 'error',
      })
    } finally {
      await loadData()
      setConfirmationBusy(false)
    }
  }

  // Changes what someone holds of this gadget. Narrowing turns only the grants the viewer may
  // narrow into views (the owner's: all of them), so someone else's share can keep them on "use".
  // While the gadget's link gives live use, so does opening it, which restores their live grant.
  const handleChangeAccess = async (profile: AiChatAuthorInfo, access: GadgetAccess) => {
    if (gadgetId === undefined || confirmationBusy) return
    setConfirmationBusy(true)
    try {
      const narrowed = await overseer.changeCollaboratorAccess(profile.id, gadgetId, access)
      toasts.add(access === 'view' && linkAccess === 'use'
        ? {
          title: `${profile.name} can still use this gadget by opening its link, since anyone with the link can use it. To limit them to viewing, change “Anyone with link” first.`,
          variant: 'info',
        }
        : access === 'view' && !narrowed.some(entry => entry.profile.id === profile.id)
          ? { title: `${profile.name} can still use this gadget through someone else’s share.`, variant: 'info' }
          : { title: `${profile.name} ${ACCESS_LABELS[access].toLowerCase()} this gadget.`, variant: 'success' })
      showLandedPeople([profile.id])
    } catch (err: unknown) {
      toasts.add({
        title: err instanceof Error && err.message ? err.message : 'Failed to change their access.',
        variant: 'error',
      })
    } finally {
      await loadData()
      setConfirmationBusy(false)
    }
  }

  // `previewed` lists everyone the user was asked about: the server keeps anyone else the change
  // would narrow, such as someone the link let in after the preview, rather than drop them unasked.
  const applyLinkPolicy = async (access: LinkAccess | null, keepUsers: string[], previewed: string[]) => {
    setConfirmationBusy(true)
    try {
      await overseer.setLinkPolicy(linkTarget, access, keepUsers, previewed)
      setPolicyChange(null)
      toasts.add({ title: access === null ? 'Link sharing turned off.' : 'General access changed.', variant: 'success' })
    } catch (err: unknown) {
      toasts.add({
        title: err instanceof Error && err.message ? err.message : 'Failed to change general access.',
        variant: 'error',
      })
    } finally {
      await loadData()
      setConfirmationBusy(false)
    }
  }

  // Changing general access asks first only if it narrows anyone, who may then be kept as
  // invitations.
  const handleStartPolicyChange = async (access: LinkAccess | null) => {
    if (confirmationBusy || linkAccess === undefined) return
    setPolicyChange({ access, dependents: [], previewing: true, keepSet: new Set() })
    let dependents: AffectedCollaborator[]
    try {
      dependents = await overseer.previewSetLinkPolicy(linkTarget, access)
    } catch (err: unknown) {
      setPolicyChange(null)
      toasts.add({
        title: err instanceof Error && err.message ? err.message : 'Failed to check who the change affects.',
        variant: 'error',
      })
      return
    }
    if (dependents.length > 0) {
      setPolicyChange(current => current?.previewing && current.access === access
        ? { ...current, dependents, previewing: false }
        : current)
      return
    }
    setPolicyChange(null)
    await applyLinkPolicy(access, [], [])
  }

  const handleConfirmPolicyChange = async () => {
    if (!policyChange || policyChange.previewing || confirmationBusy) return
    await applyLinkPolicy(policyChange.access, [...policyChange.keepSet],
      policyChange.dependents.map(dep => dep.profile.id))
  }

  // Copies a share link's URL: with the key minted for it earlier while this dialog is mounted,
  // else with a new key, as the server cannot show one twice. Every key of a link gives the same.
  const handleCopyShareLink = async (link: ShareLinkInfo) => {
    if (copyingLinkId !== null) return
    setCopyingLinkId(link.linkId)
    try {
      let key = mintedKeysRef.current.get(link.linkId)
      if (key === undefined) {
        key = (await overseer.newShareLinkKey(link.linkId)).key
        mintedKeysRef.current.set(link.linkId, key)
      }
      // Opening what this dialog shares, which the link gives (see shareLinkGives).
      if (await copyToClipboard(destinationUrl(metadata.id, gadgetUrlId, key))) {
        toasts.add({ title: 'Link copied to clipboard.', variant: 'success' })
      } else {
        toasts.add({ title: 'Could not copy the link.', variant: 'error' })
      }
    } catch (err: unknown) {
      toasts.add({
        title: err instanceof Error && err.message ? err.message : 'Failed to copy the share link.',
        variant: 'error',
      })
    } finally {
      setCopyingLinkId(null)
    }
  }

  // Deleting a share link always asks first, listing whoever it would narrow so they may be kept.
  const handleStartLinkDeletion = async (linkId: string) => {
    if (confirmationBusy) return
    setLinkDeletion({ linkId, dependents: [], previewing: true, keepSet: new Set() })
    try {
      const dependents = await overseer.previewRevokeShareLink(linkId)
      setLinkDeletion(current => current?.previewing && current.linkId === linkId
        ? { ...current, dependents, previewing: false }
        : current)
    } catch (err: unknown) {
      setLinkDeletion(current => current?.linkId === linkId ? null : current)
      toasts.add({
        title: err instanceof Error && err.message ? err.message : 'Failed to check who deleting the link affects.',
        variant: 'error',
      })
    }
  }

  const handleConfirmLinkDeletion = async () => {
    if (!linkDeletion || linkDeletion.previewing || confirmationBusy) return
    const { linkId, keepSet } = linkDeletion
    setConfirmationBusy(true)
    let deleted = false
    try {
      await overseer.revokeShareLink(linkId, [...keepSet])
      deleted = true
      mintedKeysRef.current.delete(linkId)
      setLinkDeletion(null)
      toasts.add({ title: 'Share link deleted.', variant: 'success' })
    } catch (err: unknown) {
      toasts.add({
        title: err instanceof Error && err.message ? err.message : 'Failed to delete the share link.',
        variant: 'error',
      })
    } finally {
      const links = await loadData()
      setConfirmationBusy(false)
      // Focus was in the deleted row. The page closes with its last link, as its opener does.
      if (deleted && links && !links.some(link => shareLinkGives(link, gadgetId))) {
        flushSync(() => setSubpage(null))
        peopleInputRef.current?.focus({ preventScroll: true })
      } else if (deleted) {
        backButtonRef.current?.focus({ preventScroll: true })
      }
    }
  }

  // Starts a chat whose first message asks the agent to make the gadget work for people who have
  // none of its connections, as its snapshot does, then opens that chat.
  const askAgentToFix = async () => {
    if (target.kind !== 'gadget') return
    setAskingAgent(true)
    try {
      const models = await overseer.listModels()
      // The fix needs an agent, so a saved "No agent" choice falls back to the first model.
      const modelId = getStoredSelectedModel(currentUser?.id, models) ?? models[0]?.id
      if (modelId === undefined) {
        toasts.add({ title: 'No AI models are available to fix the gadget.', variant: 'error' })
        return
      }
      const chatId = await overseer.newChat(snapshotFixPrompt(target.title), modelId,
        newChatMode(currentUser?.id, containsRestrictedData))
      onClose()
      navigate({
        to: '/workspace/$id',
        params: { id: metadata.id },
        search: { chat: chatId, showChat: true, w: target.gadgetId },
      })
    } catch (err) {
      logRpcFailure('Failed to start a chat to fix the gadget:', err)
      toasts.add({ title: 'Couldn’t start a chat with the agent.', variant: 'error' })
    } finally {
      setAskingAgent(false)
    }
  }

  // One collaborator's row: who they are, why they're here, and, where the viewer may change or
  // remove what they hold of this dialog's target, the menu that does it.
  const renderCollaborator = (info: CollaboratorInfo) => {
    const { profile } = info
    const removing = removal?.profileId === profile.id ? removal : null
    const downstreamDependents = removing
      ? removing.dependents.filter(dep => dep.profile.id !== profile.id)
      : []
    // A gadget dialog lists only the people given that gadget, who use or view it rather than belong.
    const held: GadgetAccess | undefined = gadgetId === undefined ? undefined
      : holdsOnlyView(info.access, gadgetId) ? 'view' : 'use'
    const accessLabel = held === undefined ? 'Member' : ACCESS_LABELS[held]
    const manageable = canManage(info)
    // Narrowing someone's use to a view is up to the owner, or to whoever gave them that use: an
    // edge that already gives only a view has nothing to narrow.
    const narrowable = isOwner || scopedEdges(info).some(edge =>
      edge.type === 'user' && edge.sharer === currentUser?.id && edge.mode !== 'view')
    // Any sharer can give the full gadget; narrowing it is up to whoever gave it. Changes follow
    // the invite rule: only the owner makes them once the workspace is owner-invites-only.
    const changeable = held !== undefined && canInvite &&
      (held === 'view' || (narrowable && snapshotSharingEnabled))
    const trailing: ReactNode = removing ? (
      <InlineConfirm
        label="Remove"
        busy={removing.previewing || confirmationBusy}
        busyLabel={removing.previewing ? 'Checking…' : undefined}
        onConfirm={handleConfirmRemoveCollaborator}
        onCancel={() => setRemoval(null)}
      />
    ) : !manageable && !changeable ? (
      <span className={ACCESS_LABEL}>{accessLabel}</span>
    ) : (
      <DropdownMenu>
        <DropdownMenu.Trigger
          render={(
            <button type="button" aria-label={`${profile.name}: ${accessLabel}`} className={ACCESS_MENU_TRIGGER} disabled={confirmationBusy}>
              {accessLabel} <CaretDown size={13} />
            </button>
          )}
        />
        <DropdownMenu.Content container={menuPortalContainer} align="end">
          {changeable && (
            <DropdownMenu.RadioGroup
              value={held}
              onValueChange={(value: GadgetAccess) => {
                if (value === held) return
                if (value === 'use' && !checkReady) return
                if (value === 'use' && hasCheckableResources) {
                  setUpgradingId(profile.id)
                  return
                }
                void handleChangeAccess(profile, value)
              }}
            >
              {offeredAccess.map(access => (
                <DropdownMenu.RadioItem key={access} value={access} disabled={access === 'view' ? !narrowable : !checkReady} closeOnClick>
                  {ACCESS_LABELS[access]}
                  <DropdownMenu.RadioItemIndicator />
                </DropdownMenu.RadioItem>
              ))}
            </DropdownMenu.RadioGroup>
          )}
          {changeable && manageable && <DropdownMenu.Separator />}
          {manageable && (
            <DropdownMenu.Item
              variant="danger"
              icon={<Trash size={14} />}
              aria-label={`Remove ${profile.name}`}
              onClick={() => void handleStartRemoveCollaborator(profile.id)}
            >
              Remove
            </DropdownMenu.Item>
          )}
        </DropdownMenu.Content>
      </DropdownMenu>
    )
    return (
      <AccessRow
        key={profile.id}
        avatar={<PersonAvatar api={authenticatedApi} userId={profile.id} name={profile.name} size={32} />}
        title={profile.name}
        detail={describeAccess(info) ?? 'Member'}
        trailing={trailing}
        highlighted={landedPersonIds.has(profile.id)}
      >
        {removing && (
          <AccessChangeKeepList
            dependents={downstreamDependents}
            keepSet={removing.keepSet}
            invitationsConfer={!ownerInvitesOnly}
            onKeepSetChange={(keepSet) => setRemoval(current =>
              current?.profileId === profile.id ? { ...current, keepSet } : current)}
          />
        )}
        {changeable && held === 'view' && upgradingId === profile.id && (
          preflightChecking && !hasWarnings ? (
            <p role="status" className="mt-2 px-1 text-[12px] text-kumo-subtle">
              Checking access to {preflightSummary.checkedCount} protected {preflightSummary.checkedCount === 1 ? 'resource' : 'resources'}…
            </p>
          ) : hasWarnings ? (
            <ShareWarning
              key={preflightKey}
              resources={preflightSummary.warnings}
              checking={preflightChecking}
              onRecheck={preflightSummary.canRecheck ? () => setPreflightNonce(n => n + 1) : undefined}
              onReview={() => openSubpage('resources')}
            >
              <WorkshopButton tone="primary" size="sm" onClick={() => setUpgradingId(null)}>Keep view only</WorkshopButton>
              <WorkshopButton tone="secondary" size="sm" disabled={confirmationBusy || !checkReady} onClick={() => {
                setUpgradingId(null)
                void handleChangeAccess(profile, 'use')
              }}>Upgrade anyway</WorkshopButton>
            </ShareWarning>
          ) : (
            <div className="mt-2 flex flex-wrap items-center gap-2 px-1 text-[12px]">
              {preflightSummary.allAllowed ? (
                <>
                  <Check size={14} weight="bold" className="shrink-0 text-kumo-success" />
                  <span className="text-kumo-success">
                    Can open all {preflightSummary.checkedCount} protected {preflightSummary.checkedCount === 1 ? 'resource' : 'resources'}
                  </span>
                </>
              ) : preflightSummary.warnings.length > 0 && (
                <>
                  <Info size={14} className="shrink-0 text-kumo-subtle" />
                  <span className="text-kumo-subtle">
                    Couldn’t verify access to {preflightSummary.warnings.length} protected {preflightSummary.warnings.length === 1 ? 'resource' : 'resources'}
                  </span>
                </>
              )}
              <WorkshopButton tone="primary" size="sm" disabled={confirmationBusy || !checkReady} onClick={() => {
                setUpgradingId(null)
                void handleChangeAccess(profile, 'use')
              }}>Allow live use</WorkshopButton>
              <WorkshopButton tone="secondary" size="sm" onClick={() => setUpgradingId(null)}>Cancel</WorkshopButton>
            </div>
          )
        )}
      </AccessRow>
    )
  }

  return (
    <Dialog.Root open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <Dialog
        className="responsive-dialog !z-[1000] !top-[clamp(24px,10vh,80px)] !flex !max-h-[calc(100vh-clamp(24px,10vh,80px)-24px)] !w-[min(640px,calc(100vw-32px))] !-translate-y-0 flex-col overflow-hidden bg-kumo-base p-0 !outline-none"
        size="lg"
      >
        <div inert={coveredByPreview} className="flex shrink-0 items-start justify-between gap-4 overflow-hidden px-4 pb-4 pt-5 sm:px-6 sm:pt-6">
          {shownSubpage ? (
            <div className="flex min-w-0 items-center gap-1.5">
              <WorkshopIconButton ref={backButtonRef} aria-label="Back to sharing" onClick={closeSubpage}>
                <CaretLeft size={16} />
              </WorkshopIconButton>
              <Dialog.Title className="truncate text-[18px] leading-6 font-medium tracking-[-0.4px] text-kumo-default">
                {shownSubpage === 'resources' ? 'Protected resources'
                  : shownSubpage === 'advanced' ? 'Advanced settings'
                  : 'Snapshot'}
              </Dialog.Title>
              <Dialog.Description className="sr-only">
                {shownSubpage === 'resources'
                  ? 'What recipients must verify before they can open what you share.'
                  : shownSubpage === 'advanced'
                    ? 'Share links made before anyone with the link could join.'
                    : 'What people who can only view this gadget see.'}
              </Dialog.Description>
            </div>
          ) : (
          <div className="min-w-0 pt-1">
            <Dialog.Title className="truncate text-[17px] leading-6 font-medium tracking-[-0.3px] text-kumo-default">
              {target.kind === 'gadget' ? 'Share' : 'Invite to'}{' '}
              <span className="text-kumo-subtle">“{target.kind === 'gadget' ? target.title : metadata.title}”</span>
            </Dialog.Title>
            <Dialog.Description className="mt-1 text-[13px] leading-[18px] tracking-[-0.15px] text-kumo-subtle">
              {target.kind === 'gadget'
                ? `People you add can ${snapshotSharingEnabled ? 'use or view' : 'use'} this gadget without seeing anything else in the workspace.`
                : ownerInvitesOnly
                  ? 'People you add can create chats and edit gadgets.'
                  : 'People you add can create chats, edit gadgets, and invite other users.'}
            </Dialog.Description>
          </div>
          )}
          <Dialog.Close
            render={(props) => (
              <WorkshopIconButton {...props} aria-label="Close">
                <X size={18} />
              </WorkshopIconButton>
            )}
          />
        </div>

        {shownSubpage === 'resources' && (
          <div className="chat-panel min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-6 sm:px-6">
            <p className="mb-4 text-[14px] leading-5 tracking-[-0.2px] text-kumo-subtle">
              People you add must verify access to these resources before they can use
              this {gadgetId === undefined ? 'workspace' : 'gadget'}.
            </p>
            {!vendorsSettled && !requirementsFailed ? (
              <p role="status" className="py-6 text-center text-[13px] text-kumo-subtle">
                Loading resources…
              </p>
            ) : (
              <ProtectedResourceList
                requirements={requirements ?? []}
                failed={requirementsFailed}
                vendorBranding={vendorBranding}
                statusByKey={unverifiedAfterInvite.size > 0 ? new Map([...unverifiedAfterInvite, ...statusByKey]) : statusByKey}
                gadget={gadgetId !== undefined}
                deletion={gadgetId === undefined ? {
                  overseer,
                  onDeleted: gatekeeperId => {
                    const focused = document.activeElement
                    flushSync(() => setRequirements(current =>
                      current && current.filter(requirement => requirement.gatekeeperId !== gatekeeperId)))
                    // The page closes with its last connection. Forget it was open, or a refresh
                    // that lists a new connection would reopen it unasked.
                    if (!resourcesButtonRef.current) setSubpage(current => current === 'resources' ? null : current)
                    // Focus was on the deleted row, with no row left to take it, or on the page's
                    // opener, which closed with it.
                    if (focused instanceof HTMLElement && !focused.isConnected) {
                      (backButtonRef.current ?? peopleInputRef.current)?.focus({ preventScroll: true })
                    }
                    onConnectionDeleted?.(gatekeeperId)
                  },
                  onFocusLost: () => backButtonRef.current?.focus({ preventScroll: true }),
                } : undefined}
              />
            )}
          </div>
        )}
        {shownSubpage === 'snapshot' && gadgetId !== undefined && (
          <div className="chat-panel min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-6 sm:px-6">
            <p inert={coveredByPreview} className="mb-4 text-[14px] leading-5 tracking-[-0.2px] text-kumo-subtle">
              Viewers open a read-only snapshot of this gadget with {ownerData} stored data. Snapshots come
              with no connections and any writes stay in the viewer’s own copy.
            </p>
            <div className="overflow-hidden rounded-2xl border border-kumo-line/80 bg-kumo-base">
              <ShareSnapshotPreview
                overseer={overseer}
                gadgetId={gadgetId}
                gadgetTitle={target.kind === 'gadget' ? target.title : metadata.title}
                workspaceTitle={metadata.title}
                ownerName={ownerProfile?.name}
                fullscreen={previewFullscreen}
                onFullscreenChange={setPreviewFullscreen}
              />
            </div>
            <div inert={coveredByPreview} className="mt-3 flex items-center justify-end gap-3 px-1">
              <p className="text-[13px] leading-[18px] tracking-[-0.15px] text-kumo-subtle">Snapshot broken?</p>
              <WorkshopButton
                tone="primary"
                className="!h-8 !rounded-xl"
                disabled={askingAgent}
                onClick={() => void askAgentToFix()}
              >
                Ask agent to fix
              </WorkshopButton>
            </div>
          </div>
        )}
        {shownSubpage === 'advanced' && (
          <div className="chat-panel min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-6 sm:px-6">
            <p className="mb-4 text-[14px] leading-5 tracking-[-0.2px] text-kumo-subtle">
              {canUseShareLinks
                ? 'Share links made before anyone with the link could join. Each still lets in whoever opens it until it is deleted. New share links can’t be made.'
                : 'Share links made before anyone with the link could join. None lets anyone in while share links are off.'}
            </p>
            <section aria-labelledby="share-links-heading">
              <h3 id="share-links-heading" className="sr-only">Share links</h3>
              {visibleShareLinks.map(link => {
                const name = link.note ?? `${link.createdBy.name}’s link`
                const access = shareLinkAccessLabel(link)
                const gadgetTitles = shareLinkGadgetTitles(link)
                const deletion = linkDeletion?.linkId === link.linkId ? linkDeletion : null
                const viewForbidden = !snapshotSharingEnabled && link.grant !== 'workspace' && link.grant.mode === 'view'
                // Only the owner and a link's creator may copy or delete it.
                const manageable = isOwner || link.createdBy.id === currentUser?.id
                return (
                  <AccessRow
                    key={link.linkId}
                    avatar={<div className={ROW_ICON}><Link size={15} /></div>}
                    title={name}
                    detail={[`Created by ${link.createdBy.name}`, formatRelativeTime(link.created), access]
                      .filter(Boolean).join(' · ')}
                    trailing={deletion ? (
                      <InlineConfirm
                        label="Delete"
                        busy={deletion.previewing || confirmationBusy}
                        busyLabel={deletion.previewing ? 'Checking…' : undefined}
                        onConfirm={handleConfirmLinkDeletion}
                        onCancel={() => setLinkDeletion(null)}
                      />
                    ) : manageable ? (
                      <div className="flex shrink-0 items-center gap-1">
                        {canUseShareLinks && (
                          <WorkshopIconButton
                            aria-label={`Copy ${name}`}
                            onClick={() => void handleCopyShareLink(link)}
                            disabled={confirmationBusy || copyingLinkId !== null || viewForbidden}
                          >
                            <Copy size={14} />
                          </WorkshopIconButton>
                        )}
                        <WorkshopIconButton
                          danger
                          aria-label={`Delete ${name}`}
                          onClick={() => void handleStartLinkDeletion(link.linkId)}
                          disabled={confirmationBusy || linkDeletion !== null}
                        >
                          <Trash size={14} />
                        </WorkshopIconButton>
                      </div>
                    ) : null}
                  >
                    {gadgetTitles && (
                      <p className="mt-1 break-words pl-11 text-[12px] leading-4 tracking-[-0.15px] text-kumo-subtle">
                        Gives {NAME_LIST.format(gadgetTitles)}
                      </p>
                    )}
                    {deletion && (
                      <AccessChangeKeepList
                        dependents={deletion.dependents}
                        keepSet={deletion.keepSet}
                        invitationsConfer={!ownerInvitesOnly}
                        onKeepSetChange={(keepSet) => setLinkDeletion(current => current && { ...current, keepSet })}
                      />
                    )}
                  </AccessRow>
                )
              })}
            </section>
          </div>
        )}
        <div
          className={`chat-panel min-h-0 flex-1 overscroll-contain px-4 pb-6 sm:px-6 ${shownSubpage ? 'hidden' : ''} ${directoryOpen ? 'overflow-hidden' : 'overflow-y-auto'}`}
          onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)}
        >
          {(containsRestrictedData || ownerInvitesOnly) && (
            <div className="mb-3 flex items-start gap-2.5 rounded-2xl bg-kumo-warning-tint px-3 py-2.5">
              <div className="grid h-6 w-6 shrink-0 place-items-center text-kumo-warning">
                <ShieldWarning size={18} weight="duotone" />
              </div>
              {ownerInvitesOnly ? (
                <p className="text-[12px] leading-[18px] tracking-[-0.1px] text-kumo-default">
                  This workspace has read data from a connection that doesn’t allow share links, so
                  only the owner can add people. People the owner invites are asked to verify their
                  own access to the connections it uses — some may be unable to
                  open it. Anything the workspace has already saved is visible to everyone who can.
                </p>
              ) : (
                <p className="text-[12px] leading-[18px] tracking-[-0.1px] text-kumo-default">
                  This workspace has read sensitive data. People you invite are asked to verify their
                  own access to the connections it uses — some may be unable to
                  open it. Anything the workspace has already saved is visible to everyone who can.
                </p>
              )}
            </div>
          )}
          {canInvite && (
          <div className={`sticky top-0 z-10 bg-kumo-base pb-3 transition-shadow duration-200 ${scrolled ? 'themed-bottom-shadow border-b border-kumo-line/60' : ''}`}>
          <div
            ref={directoryAnchorRef}
            data-testid="people-composer"
            className="grid min-h-12 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 rounded-2xl border border-kumo-line/80 bg-kumo-elevated p-1.5 pl-4 transition-[border-color,box-shadow] focus-within:border-kumo-fill sm:flex"
            data-keeper-ignore="true"
            data-1p-ignore="true"
            data-lpignore="true"
            data-bwignore="true"
          >
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              {staged.map(recipient => (
                <ComposerChip
                  key={recipient.id}
                  label={recipient.name}
                  detail={recipient.name !== recipient.id ? recipient.id : undefined}
                  title={recipient.error ?? (recipient.name !== recipient.id ? recipient.id : undefined)}
                  error={Boolean(recipient.error)}
                  removeLabel={`Remove ${recipientLabel(recipient)}`}
                  disabled={adding}
                  onRemove={() => removeStaged(recipient)}
                />
              ))}
              <input
                ref={peopleInputRef}
                type="search"
                role={userSearchEnabled ? 'combobox' : undefined}
                placeholder={userSearchEnabled ? 'Add emails or names…' : 'Username or email'}
                aria-label={userSearchEnabled ? 'Search people' : 'Username or email'}
                aria-autocomplete={userSearchEnabled ? 'list' : undefined}
                aria-expanded={userSearchEnabled ? directoryOpen : undefined}
                aria-controls={directoryOpen ? directoryListboxId : undefined}
                aria-activedescendant={activeDirectoryOptionId}
                value={addUsername}
                onChange={(event) => {
                  setAddUsername(event.target.value)
                  setDirectoryDismissed(false)
                }}
                onFocus={() => setDirectoryDismissed(false)}
                onBlur={() => setDirectoryDismissed(true)}
                onKeyDown={handleDirectoryKeyDown}
                name="gadget-share-people-search"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                data-keeper-ignore="true"
                data-1p-ignore="true"
                data-lpignore="true"
                data-bwignore="true"
                data-form-type="other"
                className="h-9 min-w-0 grow basis-32 appearance-none border-0 bg-transparent p-0 text-[14px] leading-5 tracking-[-0.25px] text-kumo-default outline-none placeholder:text-kumo-inactive disabled:cursor-not-allowed [&::-webkit-search-cancel-button]:hidden"
              />
            </div>
            {gadgetId !== undefined && (snapshotSharingEnabled || inviteAccess === 'view') && (
              <DropdownMenu>
                <DropdownMenu.Trigger
                  render={(
                    <button type="button" aria-label={`Invite access: ${ACCESS_LABELS[inviteAccess]}`} className={ACCESS_MENU_TRIGGER} disabled={adding}>
                      {ACCESS_LABELS[inviteAccess]} <CaretDown size={13} />
                    </button>
                  )}
                />
                <DropdownMenu.Content container={menuPortalContainer} align="end">
                  <DropdownMenu.RadioGroup value={inviteAccess} onValueChange={(value: GadgetAccess) => setInviteAccess(value)}>
                    {offeredAccess.map(access => (
                      <DropdownMenu.RadioItem key={access} value={access} closeOnClick>
                        {ACCESS_LABELS[access]}
                        <DropdownMenu.RadioItemIndicator />
                      </DropdownMenu.RadioItem>
                    ))}
                  </DropdownMenu.RadioGroup>
                </DropdownMenu.Content>
              </DropdownMenu>
            )}
            <WorkshopButton
              className="col-span-2 w-full !h-9 !rounded-xl !bg-kumo-base shadow-xs sm:col-span-1 sm:w-auto sm:min-w-[68px]"
              onMouseDown={keepHighlight}
              onClick={submitInvite}
              disabled={inviteDisabled}
            >
              {adding ? 'Inviting…' : inviteCount > 1 ? `Invite ${inviteCount} people` : 'Invite'}
            </WorkshopButton>
            {directoryOpen && directoryPortalContainer && createPortal(
              <div
                ref={directoryListboxRef}
                id={directoryListboxId}
                role="listbox"
                aria-label="Matching people"
                aria-busy={directory.status === 'loading'}
                // Pressing anywhere in the popover (an option, its padding, the scrollbar) must not
                // blur the combobox, which would dismiss the popover before the click lands.
                onMouseDown={(event) => event.preventDefault()}
                className="chat-panel themed-floating-shadow-lg pointer-events-auto absolute overscroll-contain overflow-y-auto rounded-xl border border-kumo-line/70 bg-kumo-base p-2"
              >
                {directory.status === 'loading' ? (
                  <p role="status" className="px-3 py-2 text-[12px] text-kumo-subtle">Searching…</p>
                ) : directory.status === 'failed' ? (
                  <p role="status" className="px-3 py-2 text-[12px] text-kumo-danger">
                    User search is temporarily unavailable.
                  </p>
                ) : directory.results.length === 0 ? (
                  <p role="status" className="px-3 py-2 text-[12px] text-kumo-subtle">No users found.</p>
                ) : (
                  <>
                    {directory.results.map((user, index) => (
                      <button
                        key={user.id}
                        ref={index === activeDirectoryIndex ? activeDirectoryOptionRef : undefined}
                        id={`${directoryListboxId}-option-${index}`}
                        type="button"
                        role="option"
                        aria-selected={index === activeDirectoryIndex}
                        onMouseEnter={() => setActiveDirectoryIndex(index)}
                        onClick={() => stageRecipient({ id: user.id, name: user.name })}
                        className={`flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left ${
                          index === activeDirectoryIndex ? 'bg-kumo-tint' : 'hover:bg-kumo-tint/70'
                        }`}
                      >
                        <PersonAvatar api={authenticatedApi} userId={user.id} name={user.name} size={32} />
                        <span className="min-w-0">
                          <span className="block truncate text-[13px] font-medium text-kumo-default">
                            {user.name}
                          </span>
                          <span className="block truncate font-mono text-[11px] text-kumo-subtle">
                            {user.id}
                          </span>
                        </span>
                      </button>
                    ))}
                    <button
                      ref={activeDirectoryIndex === directory.results.length
                        ? activeDirectoryOptionRef
                        : undefined}
                      id={`${directoryListboxId}-option-${directory.results.length}`}
                      type="button"
                      role="option"
                      aria-selected={activeDirectoryIndex === directory.results.length}
                      onMouseEnter={() => setActiveDirectoryIndex(directory.results.length)}
                      onClick={() => stageRecipient({ id: directoryQuery, name: directoryQuery })}
                      className={`mt-1 flex w-full items-center gap-3 rounded-xl border-t border-kumo-line/60 px-3 py-2 text-left ${
                        activeDirectoryIndex === directory.results.length
                          ? 'bg-kumo-tint'
                          : 'hover:bg-kumo-tint/70'
                      }`}
                    >
                      <UserPlus size={15} className="shrink-0 text-kumo-subtle" />
                      <span className="min-w-0">
                        <span className="block truncate text-[13px] font-medium text-kumo-default">
                          Add &ldquo;{directoryQuery}&rdquo; exactly
                        </span>
                        <span className="block text-[11px] text-kumo-subtle">
                          Use the text as a username or email
                        </span>
                      </span>
                    </button>
                  </>
                )}
              </div>,
              directoryPortalContainer,
            )}
          </div>
          <p role="status" aria-live="polite" className="sr-only">{composerNotice}</p>
          {staged.some(recipient => recipient.error) && (
            <p role="alert" className="mt-1.5 px-1 text-[12px] leading-4 text-kumo-danger">
              {staged.filter(recipient => recipient.error).map(recipient => (
                <span key={recipient.id} className="block break-words">
                  {recipientLabel(recipient)}: {recipient.error}
                </span>
              ))}
            </p>
          )}
          {inviteAccessForbidden && (
            <p role="alert" className="mt-1.5 px-1 text-[12px] leading-4 text-kumo-danger">
              View-only sharing is turned off on this deployment. Choose Can use to give live access.
            </p>
          )}

          </div>
          )}

          {canInvite && pendingRecipients.length > 0 && inviteAccess === 'use' && preflightChecking && !hasWarnings && (
            <p role="status" className="mt-2 px-1 text-[12px] text-kumo-subtle">
              Checking access to {preflightSummary.checkedCount} protected {preflightSummary.checkedCount === 1 ? 'resource' : 'resources'}…
            </p>
          )}
          {canInvite && pendingRecipients.length > 0 && inviteAccess === 'use' && !preflightChecking && preflightSummary.allAllowed && (
            <p role="status" className="mt-2 flex items-center gap-1.5 px-1 text-[12px] text-kumo-success">
              <Check size={14} weight="bold" className="shrink-0" />
              <span>Can open all {preflightSummary.checkedCount} protected {preflightSummary.checkedCount === 1 ? 'resource' : 'resources'}</span>
            </p>
          )}

          {unverifiedAfterInvite.size > 0 && (
            <p role="status" className="mt-2 flex items-center gap-1.5 px-1 text-[12px] text-kumo-subtle">
              <Info size={14} className="shrink-0" />
              <span>
                Couldn’t verify their access to {unverifiedAfterInvite.size} protected {unverifiedAfterInvite.size === 1 ? 'resource' : 'resources'}.
              </span>
              <button type="button" onClick={() => openSubpage('resources')} className="cursor-pointer font-medium text-kumo-default hover:underline">Review</button>
            </p>
          )}
          {confirmation?.kind === 'invite' && (
            <ShareWarning
              key={preflightKey}
              resources={preflightSummary.warnings}
              checking={preflightChecking}
              onRecheck={preflightSummary.canRecheck ? () => setPreflightNonce(n => n + 1) : undefined}
              onReview={() => openSubpage('resources')}
            >
              {gadgetId !== undefined && snapshotSharingEnabled && (
                <WorkshopButton tone="primary" size="sm" disabled={!canSubmitInvite || adding} onMouseDown={keepHighlight} onClick={() => {
                  setInviteAccess('view')
                  void handleInvite(typedRecipient, 'view')
                }}>Share view only</WorkshopButton>
              )}
              <WorkshopButton
                tone={gadgetId !== undefined && snapshotSharingEnabled ? 'secondary' : 'primary'}
                size="sm"
                disabled={!canSubmitInvite || adding || !checkReady}
                onMouseDown={keepHighlight}
                onClick={() => void handleInvite(typedRecipient)}
              >
                {gadgetId !== undefined ? 'Share anyway' : 'Invite anyway'}
              </WorkshopButton>
            </ShareWarning>
          )}

          <section aria-labelledby="people-heading" className="mt-3">
            <h3 id="people-heading" className="sr-only">People with access</h3>
            {gadgetId !== undefined ? (
              <AccessRow
                avatar={<div className={ROW_ICON}><UsersThree size={15} /></div>}
                title={<>Members of this workspace <span className="text-kumo-subtle">({otherMembersLabel})</span></>}
                trailing={<span className={ACCESS_LABEL}>Can edit</span>}
              />
            ) : currentUser && (
              <AccessRow
                avatar={<PersonAvatar api={authenticatedApi} userId={currentUser.id} name={currentUser.name} size={32} />}
                title={<>{currentUser.name} <span className="text-kumo-subtle">(you)</span></>}
                detail={isOwner ? 'Created this workspace' : viewerAccessDetail}
                trailing={<span className={ACCESS_LABEL}>{isOwner ? 'Owner' : 'Member'}</span>}
              />
            )}
            {currentUser && canUseShareLinks && (
              <AccessRow
                avatar={<div className={ROW_ICON}><Link size={15} /></div>}
                title="Anyone with link"
                detail={linkPolicies === 'loading' ? 'Checking who the link lets in…'
                  : linkPolicies === 'failed' ? 'Couldn’t check who the link lets in'
                  : 'Signed in to Cloudflare OS'}
                trailing={policyChange ? (
                  <InlineConfirm
                    label={policyChange.access === null ? 'Turn off' : 'Change'}
                    busy={policyChange.previewing || confirmationBusy}
                    busyLabel={policyChange.previewing ? 'Checking…' : undefined}
                    onConfirm={handleConfirmPolicyChange}
                    onCancel={() => setPolicyChange(null)}
                  />
                ) : linkAccess === undefined ? (
                  // Nothing can be chosen until the policy is known: "Requires invite" may be what
                  // it already is, or a change.
                  <div className="flex shrink-0 items-center gap-1">
                    {linkPolicies === 'failed' && (
                      <WorkshopButton disabled={confirmationBusy} onClick={() => {
                        setLinkPolicies('loading')
                        void loadData()
                      }}>Try again</WorkshopButton>
                    )}
                    <button
                      type="button"
                      aria-label={`Anyone with link: ${linkPolicies === 'loading' ? 'Checking…' : 'Unknown'}`}
                      className={ACCESS_MENU_TRIGGER}
                      disabled
                    >
                      {linkPolicies === 'loading' ? 'Checking…' : 'Unknown'} <CaretDown size={13} />
                    </button>
                  </div>
                ) : (
                  <DropdownMenu>
                    <DropdownMenu.Trigger
                      render={(
                        <button
                          type="button"
                          aria-label={`Anyone with link: ${generalAccessLabel(gadgetId, linkAccess)}`}
                          className={ACCESS_MENU_TRIGGER}
                          disabled={confirmationBusy}
                        >
                          {generalAccessLabel(gadgetId, linkAccess)} <CaretDown size={13} />
                        </button>
                      )}
                    />
                    <DropdownMenu.Content container={menuPortalContainer} align="end" className="whitespace-nowrap">
                      <DropdownMenu.RadioGroup
                        value={linkAccess ?? 'restricted'}
                        onValueChange={(value: LinkAccess | 'restricted') => {
                          const access = value === 'restricted' ? null : value
                          if (access !== linkAccess) void handleStartPolicyChange(access)
                        }}
                      >
                        {linkChoices.map(access => (
                          <DropdownMenu.RadioItem key={access ?? 'restricted'} value={access ?? 'restricted'} closeOnClick>
                            {generalAccessLabel(gadgetId, access)}
                            <DropdownMenu.RadioItemIndicator />
                          </DropdownMenu.RadioItem>
                        ))}
                      </DropdownMenu.RadioGroup>
                    </DropdownMenu.Content>
                  </DropdownMenu>
                )}
              >
                {policyChange && (
                  <AccessChangeKeepList
                    dependents={policyChange.dependents}
                    keepSet={policyChange.keepSet}
                    invitationsConfer={!ownerInvitesOnly}
                    onKeepSetChange={(keepSet) => setPolicyChange(current => current && { ...current, keepSet })}
                  />
                )}
              </AccessRow>
            )}
            {/* In the link row's place, sized as it is (an AccessRow: 8px padding around its title
                and detail lines), so the list below doesn't shift when the restriction arrives
                mid-session. */}
            {currentUser && !canUseShareLinks && (
              <div role="note" aria-label="Share links are off" className="flex items-center gap-3 rounded-xl bg-kumo-warning-tint px-2 py-2">
                <div className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-kumo-warning">
                  <LockSimple size={15} weight="bold" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[14px] leading-5 tracking-[-0.25px] text-kumo-default">
                    Share links are off
                  </p>
                  <p className="truncate text-[12px] leading-4 tracking-[-0.15px] text-kumo-subtle">
                    {isOwner ? 'Add each person directly' : 'Only the owner can add people'}
                  </p>
                </div>
              </div>
            )}
            {/* The gadget dialog lists only the people given the gadget, so it shows no owner. */}
            {(members.length > 0 || (!isOwner && gadgetId === undefined)) && <DottedDivider />}
            {!isOwner && gadgetId === undefined && ownerProfile && (
              <AccessRow
                avatar={<PersonAvatar api={authenticatedApi} userId={ownerProfile.id} name={ownerProfile.name} size={32} />}
                title={ownerProfile.name}
                detail="Created this workspace"
                trailing={<span className={ACCESS_LABEL}>Owner</span>}
              />
            )}
            {members.map(renderCollaborator)}
          </section>

          {showSnapshotCard && (
            <button
              ref={snapshotButtonRef}
              type="button"
              onClick={() => openSubpage('snapshot')}
              className="mt-3 flex w-full cursor-pointer items-center gap-3 rounded-2xl border border-kumo-line/80 bg-kumo-base px-2 py-2 text-left transition-colors duration-150 hover:bg-kumo-elevated/50"
            >
              <div className={ROW_ICON}><Eye size={15} /></div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-[14px] leading-5 tracking-[-0.25px] text-kumo-default">Viewers can see a snapshot</p>
                <p className="text-[12px] leading-4 tracking-[-0.15px] text-kumo-subtle">
                  A read-only copy with no connections that does not require verification
                </p>
              </div>
              <CaretRight size={12} weight="bold" className="mr-1 shrink-0 text-kumo-subtle" />
            </button>
          )}
        </div>
        <div className={`${shownSubpage ? 'hidden' : 'flex'} shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-kumo-line/70 px-4 py-3 sm:px-6`}>
          {showResourcesPill ? (
            <button
              ref={resourcesButtonRef}
              type="button"
              className="inline-flex h-8 max-w-full cursor-pointer items-center gap-1.5 rounded-full bg-kumo-info-tint px-3 text-[13px] leading-4 font-medium tracking-[-0.15px] text-kumo-info transition-opacity hover:opacity-85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-kumo-info"
              onClick={() => openSubpage('resources')}
            >
              <LockSimple size={14} weight="bold" className="shrink-0" />
              <span className="truncate">Protected resources</span>
              {!requirementsFailed && <span className="shrink-0 opacity-70">({total})</span>}
              <CaretRight size={12} weight="bold" className="shrink-0 opacity-70" />
            </button>
          ) : <span />}
          {/* Wraps below the pill, and then onto two lines, rather than squeezing it. */}
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            {visibleShareLinks.length > 0 && (
              <WorkshopButton
                ref={advancedButtonRef}
                className="!rounded-xl"
                onClick={() => openSubpage('advanced')}
              >
                Advanced settings
              </WorkshopButton>
            )}
            <WorkshopButton
              tone="primary"
              className="gap-1.5 !rounded-xl"
              disabled={accessUrl === undefined}
              onClick={() => void copyDialogLink()}
            >
              <Link size={14} />
              Copy link
            </WorkshopButton>
          </div>
        </div>
        <div ref={setDirectoryPortalContainer} className="pointer-events-none absolute inset-0 z-30" />
        {/* Zero-size so it takes no pointer events itself; the menus it holds overflow it. */}
        <div ref={setMenuPortalContainer} className="absolute left-0 top-0 z-40" />
      </Dialog>
    </Dialog.Root>
  )
}
