import { logRpcFailure } from './rpcErrors'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Dialog, useKumoToastManager } from '@cloudflare/kumo'
import {
  CaretDown,
  CaretLeft,
  CaretRight,
  Database,
  MagnifyingGlass,
  Robot,
  ShareNetwork,
  ShieldCheck,
  Sparkle,
  ShieldWarning,
  Warning,
  X,
} from '@phosphor-icons/react'
import { RpcPromise, RpcStub } from 'capnweb'
import {
  ADMIN_CONNECTION_ID,
  AGENT_SPAWNER_CONNECTION_ID,
  AI_MODEL_CONNECTION_ID,
  AgentSpawnerConfig,
  AiChatAuthorInfo,
  GatekeeperClient,
  ModelKind,
  Overseer,
  WorkpieceId,
  validateBindingName,
} from '@gadgets/workshop-shared/api'
import { SupportedResource, VendorDescription, matchesResourceUrlPattern, resolveRequestedResource, getResourceTypeId, findResourceType, getGrantedResourceTypeIds } from '@gadgets/workshop-shared/gatekeeper'
import { ResourceConfiguratorFrame } from '@gadgets/workshop-shared/gatekeeper'
import { useAuthenticatedApi } from './AuthContext'
import { useRefreshServerConfig, useServerConfig } from './ServerConfigContext'
import { WorkshopButton, WorkshopIconButton } from './components/WorkshopControls'
import ResourceConfiguratorHost from './ResourceConfiguratorHost'
import { disposeConfiguratorFrame } from './disposeConfiguratorFrame'
import { requestAccountResources } from './requestAccountResources'
import {
  AgentSpawnerConfigForm,
  SpawnerEnvRow,
  spawnerEnvFromRows,
  validateSpawnerEnv,
} from './gatekeeper-modal/AgentSpawnerConfigForm'
import { AiModelConnectionConfig } from './gatekeeper-modal/AiModelConnectionConfig'
import { AccountChooser, AccountOption } from './gatekeeper-modal/AccountChooser'
import { ConnectionConfigField } from './gatekeeper-modal/ConnectionConfigField'
import { isImeComposing } from './keyboardEvent'
import { classifyMatch } from './resourceMatching'
import { reportIssue } from './errorReporting'
import { useSiteName } from './ServerConfigContext'
import { AccountsSubscriberAdapter } from './accountsSubscriber'
import { useDialogSelectPortalContainer } from './useDialogSelectPortalContainer'
import { openConnectWindow } from './connectHandoff'
import { getStoredSelectedModel } from './modelSelection'
import { AuthPopupCancelledError } from './features/native-app/authPopup'
import { useOverseerConnectWarning } from './features/sharing/connectAccessWarning'

/** Edit-mode payload for GatekeeperModal when editing an existing binding in place. */
export type GatekeeperModalEditMode = {
  /** Current binding name in gadget code (`env.<name>`), editable inside the dialog. */
  bindingName: string
  /** Other binding names already used on this gadget, for duplicate validation. */
  existingBindingNames?: string[]
  /** Optional warning shown above the form (e.g. existing hooks that editing won't update). */
  notice?: string
} & (
  | {
      kind: 'bindingName'
      title: string
      description?: string
      onSave: (bindingName: string) => Promise<void>
    }
  | {
      kind: 'gatekeeper'
      vendorId: string
      resourceUrl: string
      resourceTypeId?: string
      resourceUrlPattern: string
      accountId?: number
      onSave: (accountId: number, resourceUrl: string, bindingName: string) => Promise<void>
      /** Fallback rename handler if the saved resource type is no longer available in the catalog. */
      onRename?: (bindingName: string) => Promise<void>
    }
  | {
      kind: 'aiModel'
      modelId: string
      modelName?: string
      modelKind: ModelKind
      onSave: (modelId: string, bindingName: string) => Promise<void>
    }
  | {
      kind: 'agentSpawner'
      displayName: string
      modelId: string | null
      modelName?: string
      envRows: SpawnerEnvRow[]
      webAccess: boolean
      onSave: (config: AgentSpawnerConfig, bindingName: string) => Promise<void>
    }
)

function validateEditBindingName(
  value: string,
  original: string,
  existing: readonly string[] | undefined,
): string | null {
  const trimmed = value.trim()
  if (!trimmed) return 'Binding name cannot be empty.'
  if (trimmed === original) return null
  if (trimmed === 'GADGET' || trimmed === 'GIT') {
    return `The binding name ${trimmed} is reserved.`
  }
  try {
    validateBindingName(trimmed)
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
  if (existing?.includes(trimmed)) {
    return `There is already a binding named "${trimmed}".`
  }
  return null
}

export interface GatekeeperModalProps {
  open: boolean
  onClose: () => void
  /**
   * Returns an overseer stub. Called only when actually creating a gatekeeper. This allows
   * the Home page to lazily provision a gadget on first use.
   */
  getOverseer: () => Promise<RpcStub<Overseer>> | RpcStub<Overseer>
  /**
   * Called after the gatekeeper is successfully created, with its id. The caller decides what to
   * do with the stub (e.g. assign a binding name, or insert a capsule). The modal awaits this
   * callback and shows a loading state while it runs. Unused when `editMode` is set.
   */
  onCreated?: (gk: RpcStub<GatekeeperClient<any>>, id: WorkpieceId) => Promise<void>
  /**
   * When present, opens locked to the existing binding's type, prefilled with its current
   * configuration, and invokes `editMode.onSave` instead of creating and binding a new entry.
   */
  editMode?: GatekeeperModalEditMode
  /**
   * Workpieces offered as env entries when creating an agent spawner (see AgentSpawnerConfig.env),
   * normally the gadget the spawner is being created for plus that gadget's own bindings. All are
   * enabled by default, reproducing the pre-multi-gadget "spawned agents inherit everything"
   * behavior; the user may deselect or rename them. Empty (the default) means the spawner starts
   * with an empty env, which is all a context with no gadget can offer.
   */
  spawnerEnvCandidates?: Omit<SpawnerEnvRow, 'enabled'>[]
  /**
   * Optional pre-seed: when the modal opens, auto-select the resource connection for this vendor,
   * the Agent form for AGENT_SPAWNER_CONNECTION_ID, or the AI Model form for AI_MODEL_CONNECTION_ID,
   * offering only the kind of model `initialResourceTypeId` names. Used by the agent's
   * requestConnection accept flow so the user lands on the right connection with minimal clicks.
   * `initialResourceTypeId` selects the type; old messages use an exact `initialResourceUrlPattern`.
   * Only messages without either reference infer a type from `initialResourceUrl` or the vendor's
   * available types. The concrete URL also prefills the chosen configurator.
   */
  initialVendorId?: string
  initialResourceUrl?: string
  /** Stable type ID for the requested resource; authoritative over legacy prefill hints. */
  initialResourceTypeId?: string
  initialResourceUrlPattern?: string
  /**
   * Optional pre-seed: the connected account to select for the pre-seeded connection. Ignored when
   * it is not a valid account of `initialVendorId` that supports that connection.
   */
  initialAccountId?: number
  /**
   * Whether the user owns the workspace the connection is for. Only an owner who is a deployment
   * admin is offered the admin connection, which reads the Admin API as them.
   */
  ownsWorkspace?: boolean
  /** Live overseer when connecting inside an existing workspace, used for `ownerOnly` collaborator warnings. */
  overseer?: RpcStub<Overseer>
  /** Gadget ID when binding directly to a gadget, so live gadget users are included in `ownerOnly` warnings. */
  gadgetId?: number
}

type ConnectionTypeId =
  | typeof AI_MODEL_CONNECTION_ID
  | typeof AGENT_SPAWNER_CONNECTION_ID
  | typeof ADMIN_CONNECTION_ID
  | `resource:${string}:${string}`

type ConnectionType = {
  id: ConnectionTypeId
  vendorId?: string
  // Stable grouping key used by the picker to bucket connection types. For
  // resource connections this is the vendor's stable ID (so all of Google's
  // resources land in one group). Platform types use their own `id` so that
  // each is its own single-item group instead of merging by displayName.
  groupKey: string
  // Display name shown for the group; safe to localize/change without
  // affecting grouping behavior.
  groupLabel: string
  title: string
  vendor: string
  description: string
  icon?: typeof Database
  iconUrl?: string
  logoUrl?: string
  accent?: string
  // Fixed glyph color for icon-on-accent tiles. The `accent` background is a
  // hard-coded light color that doesn't flip with the theme, so a theme-aware
  // token like `text-kumo-strong` (near-white in dark mode) would vanish on it.
  // Pin the glyph to a dark color that reads on the light tile in both themes.
  iconColor?: string
  // The card's preferred type; an account may offer only another member of the group.
  resourceTypeId?: string
  resourceUrlPattern?: string
  // The resource types the card's configurator may return (see SupportedResource.groupedWith), in
  // the order the vendor declared them.
  resources?: SupportedResource[]
}

type VendorOption = {
  id: string
  description: VendorDescription
  supportedResources: SupportedResource[]
}

type ConfiguratorFrameState = {
  key: number
  frame: ResourceConfiguratorFrame
  accountId: number
  resourceUrlPattern: string
}

// What the admin connection is, as the picker offers it: with what it does to feedback reports while
// the deployment takes them.
const adminConnection = (feedbackReports: boolean): ConnectionType => ({
  id: ADMIN_CONNECTION_ID,
  groupKey: 'platform:deployment-admin',
  groupLabel: 'Deployment admin',
  title: 'Deployment admin',
  vendor: 'Admin API',
  description: "Let agents, and the code of any gadget it is bound to, read this deployment's " +
    'settings, users, workspaces and admin audit log' +
    (feedbackReports ? ', and its feedback reports with their admins-only notes and images,' : '') +
    ' as you. They can also ask, as you, for a write to a workspace, which waits for a person to ' +
    'approve it.' +
    (feedbackReports
      ? ' They can ask to reply to a report, which waits for a person too, and to add a note, set ' +
        'a status or claim one, which a rule or a chat in Auto mode can approve.'
      : '') +
    ' While the workspace holds it, only deployment admins can open the workspace.',
  icon: ShieldCheck,
})

function platformConnectionTypes(siteName: string, offersAdmin: boolean, feedbackReports: boolean): ConnectionType[] {
  return [
  {
    id: AI_MODEL_CONNECTION_ID,
    groupKey: 'platform:ai-model',
    groupLabel: 'AI Model',
    title: 'AI Model',
    vendor: siteName,
    description: 'Expose a selected model through this connection.',
    icon: Sparkle,
    accent: '#f6edff',
    iconColor: '#7c3aed',
  },
  {
    id: AGENT_SPAWNER_CONNECTION_ID,
    groupKey: 'platform:agent-spawner',
    groupLabel: 'Agent',
    title: 'Agent',
    vendor: siteName,
    description: 'Allow this connection to start new AI agent conversations with selected tools.',
    icon: Robot,
    accent: '#f2f0ff',
    iconColor: '#7c3aed',
  },
  ...(offersAdmin ? [adminConnection(feedbackReports)] : []),
  ]
}

/**
 * One card per group of a vendor's resource types (see SupportedResource.groupedWith), led by the
 * type the group is named after, or by its first other type if an administrator disabled that one.
 */
function connectionsForVendor(vendor: VendorOption): ConnectionType[] {
  const groups = new Map<string, SupportedResource[]>()
  for (const resource of vendor.supportedResources) {
    if (resource.connectable === false) continue
    const key = resource.groupedWith ?? getResourceTypeId(resource)
    const group = groups.get(key)
    if (group) group.push(resource)
    else groups.set(key, [resource])
  }
  return Array.from(groups, ([key, members]) => connectionForResources(
    vendor, members.find(resource => getResourceTypeId(resource) === key) ?? members[0], members))
}

function connectionForResources(
  vendor: VendorOption, lead: SupportedResource, resources: SupportedResource[],
): ConnectionType {
  return {
    id: `resource:${vendor.id}:${getResourceTypeId(lead)}`,
    vendorId: vendor.id,
    // Group by stable vendor ID, not displayName, so two distinct vendors that
    // happen to share a display name don't get merged into the same group.
    groupKey: `vendor:${vendor.id}`,
    groupLabel: vendor.description.displayName,
    title: lead.title,
    vendor: vendor.description.displayName,
    description: lead.description,
    icon: Database,
    iconUrl: lead.icon?.url,
    logoUrl: vendor.description.logo?.url,
    accent: vendor.description.color,
    resourceUrlPattern: lead.urlPattern,
    resourceTypeId: getResourceTypeId(lead),
    resources,
  }
}

function resourcesForAccount(connection: ConnectionType, account?: AccountOption): SupportedResource[] {
  return (connection.resources ?? []).filter(resource => !account ||
    account.supportedResources.some(candidate =>
      getResourceTypeId(candidate) === getResourceTypeId(resource) && candidate.connectable !== false))
}

// A URL's own type on the connection, if it names one: the first match in the vendor's declared
// order, which lists its most specific pattern first, skipping the whole-instance catch-all
// (mirroring the backend's resolveRequestedResource).
function resourceForUrl(connection: ConnectionType, url: string): SupportedResource | undefined {
  return connection.resources?.find(resource =>
    resource.urlPattern !== 'https://*' && matchesResourceUrlPattern(resource.urlPattern, url))
}

function accountSupportsConnection(account: AccountOption, connection: ConnectionType): boolean {
  return account.vendorId === connection.vendorId &&
    resourcesForAccount(connection, account).length > 0
}

export default function GatekeeperModal({
  open, onClose, getOverseer, onCreated, editMode, spawnerEnvCandidates,
  initialVendorId, initialResourceUrl, initialResourceTypeId, initialResourceUrlPattern, initialAccountId,
  ownsWorkspace = false, overseer, gadgetId,
}: GatekeeperModalProps) {
  const effectiveInitialVendorId = editMode
    ? (editMode.kind === 'gatekeeper'
      ? editMode.vendorId
      : editMode.kind === 'aiModel'
        ? 'ai-model'
        : editMode.kind === 'agentSpawner' ? AGENT_SPAWNER_CONNECTION_ID : undefined)
    : initialVendorId
  const effectiveInitialResourceUrl = editMode?.kind === 'gatekeeper' ? editMode.resourceUrl : initialResourceUrl
  const effectiveInitialResourceTypeId = editMode?.kind === 'gatekeeper' ? editMode.resourceTypeId : initialResourceTypeId
  const effectiveInitialResourceUrlPattern = editMode?.kind === 'gatekeeper' ? editMode.resourceUrlPattern : initialResourceUrlPattern
  const effectiveInitialAccountId = editMode?.kind === 'gatekeeper' ? editMode.accountId : initialAccountId
  const { authenticatedApi, currentUser, isCurrentUserConfirmed, isAdmin } = useAuthenticatedApi()
  const userId = isCurrentUserConfirmed ? currentUser?.id : undefined
  const toasts = useKumoToastManager()

  const [selectedConnectionId, setSelectedConnectionId] = useState<ConnectionTypeId | null>(null)
  const [searchText, setSearchText] = useState('')
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set())
  const [creating, setCreating] = useState(false)
  const [connectingVendor, setConnectingVendor] = useState<string | null>(null)
  const [grantingAccountId, setGrantingAccountId] = useState<number | null>(null)
  const [reconnectingAccountId, setReconnectingAccountId] = useState<number | null>(null)
  const [accounts, setAccounts] = useState<AccountOption[]>([])
  const [vendors, setVendors] = useState<VendorOption[]>([])
  const [vendorsLoaded, setVendorsLoaded] = useState(false)

  const [availableModels, setAvailableModels] = useState<AiChatAuthorInfo[]>([])
  const [bindingName, setBindingName] = useState('')
  const bindingNameError = editMode
    ? validateEditBindingName(bindingName, editMode.bindingName, editMode.existingBindingNames)
    : null
  const [decisionModels, setDecisionModels] = useState<AiChatAuthorInfo[]>([])
  const [selectedModelId, setSelectedModelId] = useState<string | undefined>()
  const [modelsLoaded, setModelsLoaded] = useState(false)
  // An agent's request for an AI model names the kind its gadget's code calls, whose binding the
  // other kind does not offer, so only that kind is offered; as the kernel reads it, a request
  // naming no kind asks for a language model. Until the user picks, the first is, but none until
  // this open has read the models: the lists kept from the last open may offer one gone since.
  const requestedModelKind = editMode?.kind === 'aiModel'
    ? editMode.modelKind
    : initialVendorId !== AI_MODEL_CONNECTION_ID ? undefined
    : initialResourceTypeId === 'decision' ? 'decision' : 'language'
  const offeredChatModels = requestedModelKind === 'decision' ? [] : availableModels
  const offeredDecisionModels = requestedModelKind === 'language' ? [] : decisionModels
  const aiModelId = editMode?.kind === 'aiModel'
    ? (selectedModelId ?? editMode.modelId)
    : !modelsLoaded ? undefined
    : [...offeredChatModels, ...offeredDecisionModels].some(model => model.id === selectedModelId)
      ? selectedModelId
      : (offeredChatModels[0] ?? offeredDecisionModels[0])?.id

  const [selectedAccountId, setSelectedAccountId] = useState<number | null>(null)
  const [accountEdited, setAccountEdited] = useState(false)
  const pendingConnectAccountIdsRef = useRef<Set<number> | null>(null)
  const [configuratorFrameState, setConfiguratorFrameState] = useState<ConfiguratorFrameState | null>(null)
  const [configuratorLoading, setConfiguratorLoading] = useState(false)
  const [configuratorError, setConfiguratorError] = useState<string | null>(null)
  const [configuratorSelectionReady, setConfiguratorSelectionReady] = useState<boolean | null>(null)
  const [configuratorReadyTick, setConfiguratorReadyTick] = useState(0)
  const handleConfiguratorSelectionReadyChange = useCallback((next: boolean | null) => {
    setConfiguratorSelectionReady(next)
    if (next) setConfiguratorReadyTick(tick => tick + 1)
  }, [])
  const [dialogMinHeight, setDialogMinHeight] = useState(0)
  const headerRef = useRef<HTMLDivElement>(null)
  const footerRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const scrollContentRef = useRef<HTMLDivElement>(null)
  const selectPortalContainer = useDialogSelectPortalContainer()

  const [spawnerDisplayName, setSpawnerDisplayName] = useState('')
  // Wrapped, so that a pick of "None" (null) is told from no pick at all. Until there is a pick the
  // form shows the model a new chat would start on, read at render since the user may be confirmed
  // only after the models load, as when the connection drops while this is open.
  const [spawnerModelPick, setSpawnerModelPick] = useState<{ modelId: string | null } | null>(null)
  const spawnerModelId = spawnerModelPick
    ? spawnerModelPick.modelId
    : getStoredSelectedModel(userId, availableModels) ?? availableModels[0]?.id ?? null
  const [spawnerEnv, setSpawnerEnv] = useState<SpawnerEnvRow[]>([])
  const [spawnerWebAccess, setSpawnerWebAccess] = useState(true)
  const spawnerEnvError = validateSpawnerEnv(spawnerEnv)

  // Read only when the modal opens, so a caller that rebuilds the candidate array on every render
  // doesn't clobber the user's edits.
  const spawnerEnvCandidatesRef = useRef(spawnerEnvCandidates)
  spawnerEnvCandidatesRef.current = spawnerEnvCandidates

  // The initialAccountId still to apply this open: cleared once applied or once the user picks an
  // account or a connection, so it never overrides a choice. Accounts arrive one at a time, so it
  // may outlive the first account selection.
  const pendingInitialAccountIdRef = useRef<number | null>(null)

  const configuratorFrameRef = useRef<ConfiguratorFrameState | null>(null)
  const configuratorCollectResourceUrlRef = useRef<(() => Promise<string>) | null>(null)
  const nextConfiguratorFrameKeyRef = useRef(0)

  const updateConfiguratorFrameState = (next: ConfiguratorFrameState | null) => {
    const previous = configuratorFrameRef.current
    if (previous?.frame !== next?.frame) disposeConfiguratorFrame(previous?.frame ?? null)
    configuratorFrameRef.current = next
    if (!next) {
      configuratorCollectResourceUrlRef.current = null
      setConfiguratorSelectionReady(null)
    }
    setConfiguratorFrameState(next)
  }

  const handleConfiguratorCollectResourceUrlChange = useCallback((collect: (() => Promise<string>) | null) => {
    configuratorCollectResourceUrlRef.current = collect
  }, [])

  const siteName = useSiteName()
  // Offered only while the deployment has it turned on (ServerConfig.adminConnectionEnabled),
  // which is read again as the picker opens for a user it could be offered to, since an admin may
  // have changed it since the page loaded. A config not yet read, or from a backend without it,
  // offers none.
  const serverConfig = useServerConfig()
  const adminConnectionEnabled = serverConfig?.adminConnectionEnabled === true
  // What the connection's description says it does to feedback reports, which the backend's own
  // switch decides.
  const feedbackReports = serverConfig?.feedbackReports === true
  const refreshServerConfig = useRefreshServerConfig()
  useEffect(() => {
    if (open && isAdmin && ownsWorkspace) refreshServerConfig()
  }, [open, isAdmin, ownsWorkspace, refreshServerConfig])
  const offersAdmin = isAdmin && ownsWorkspace && adminConnectionEnabled
  const allConnections = useMemo(() => [
    ...platformConnectionTypes(siteName, offersAdmin, feedbackReports),
    ...vendors.flatMap(connectionsForVendor),
  ], [siteName, offersAdmin, feedbackReports, vendors])

  const selectedConnection = useMemo(
    () => allConnections.find(connection => connection.id === selectedConnectionId) ?? null,
    [allConnections, selectedConnectionId],
  )
  const [previewResourceUrl, setPreviewResourceUrl] = useState<string | undefined>(undefined)
  useEffect(() => {
    const collect = configuratorCollectResourceUrlRef.current
    if (!open || editMode || configuratorSelectionReady !== true || !collect) {
      setPreviewResourceUrl(undefined)
      return
    }
    let current = true
    collect().then(
      (url) => { if (current) setPreviewResourceUrl(url) },
      () => { if (current) setPreviewResourceUrl(undefined) },
    )
    return () => { current = false }
  }, [open, editMode, configuratorSelectionReady, configuratorReadyTick, configuratorFrameState])
  const candidateResourceUrl = previewResourceUrl ?? effectiveInitialResourceUrl
  const matchedResource = candidateResourceUrl && selectedConnection?.resources
    ? (() => {
        const resolved = resolveRequestedResource(selectedConnection.resources, candidateResourceUrl)
        return resolved.ok ? resolved.resource : undefined
      })()
    : undefined
  const ownerOnlyNotice = useOverseerConnectWarning({
    overseer,
    viewerId: userId,
    enabled: open && !editMode && Boolean(selectedConnection?.vendorId),
    ownerOnly: matchedResource ? matchedResource.ownerOnly === true : selectedConnection?.resources?.some(resource => resource.ownerOnly) === true,
    resource: selectedAccountId !== null && candidateResourceUrl
      ? { accountId: selectedAccountId, resourceUrl: candidateResourceUrl }
      : undefined,
    gadgetId,
    serviceName: selectedConnection?.vendor,
    resourceKind: matchedResource?.title ?? selectedConnection?.resources?.[0]?.title,
  })

  // Pre-seed the selection for the agent requestConnection accept flow. Runs once per open after
  // vendors load and nothing is selected yet.
  //
  // A saved ID, or an exact legacy pattern, identifies the type. A stale reference stays
  // unresolved; only messages without either reference may infer a type from the URL or catalog.
  useEffect(() => {
    if (!open || !effectiveInitialVendorId || selectedConnectionId !== null) return
    // A platform connection type (the Agent or AI Model form) has no vendor; its id stands in for
    // one, and it is a single form whatever the request's type.
    const vendorConnections = allConnections.filter(c => (c.vendorId ?? c.id) === effectiveInitialVendorId)
    if (vendorConnections.length === 0) return  // vendors may not be loaded yet
    if (vendorConnections[0].vendorId === undefined) {
      setSelectedConnectionId(vendorConnections[0].id)
      return
    }

    let match: ConnectionType | undefined
    if (effectiveInitialResourceTypeId !== undefined || effectiveInitialResourceUrlPattern !== undefined) {
      match = vendorConnections.find(c =>
        findResourceType(c.resources ?? [], effectiveInitialResourceTypeId, effectiveInitialResourceUrlPattern))
      // Stored references must not silently fall through to another type after a pattern change.
      if (match) setSelectedConnectionId(match.id)
      return
    }
    if (!match && effectiveInitialResourceUrl) {
      // Fallback: match the raw URL; matchesResourceUrlPattern tolerates trailing-slash differences.
      match = vendorConnections.find(c => resourceForUrl(c, effectiveInitialResourceUrl))
    }
    // Still nothing: prefer the whole-instance catch-all ("https://*") if offered (e.g. Home
    // Assistant), else the sole resource type if there's just one.
    match = match
      ?? vendorConnections.find(c => c.resources?.some(resource => resource.urlPattern === 'https://*'))
      ?? (vendorConnections.length === 1 ? vendorConnections[0] : undefined)
    if (match) setSelectedConnectionId(match.id)
  }, [open, effectiveInitialVendorId, effectiveInitialResourceUrl, effectiveInitialResourceTypeId, effectiveInitialResourceUrlPattern, allConnections, selectedConnectionId])

  useEffect(() => {
    return () => {
      disposeConfiguratorFrame(configuratorFrameRef.current?.frame ?? null)
      configuratorFrameRef.current = null
    }
  }, [])

  // Keep the resource configurator visible while still allowing the modal to scroll in short viewports.
  useEffect(() => {
    if (!open || !selectedConnection?.resourceUrlPattern) {
      setDialogMinHeight(0)
      return
    }
    let frame = 0
    const recompute = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const header = headerRef.current?.getBoundingClientRect().height ?? 0
        const footer = footerRef.current?.getBoundingClientRect().height ?? 0
        const scroll = scrollRef.current
        const scrollContent = scrollContentRef.current
        if (!scroll || !scrollContent) return setDialogMinHeight(0)
        const scrollStyle = getComputedStyle(scroll)
        const scrollPadding = parseFloat(scrollStyle.paddingTop) + parseFloat(scrollStyle.paddingBottom)
        const requested = header + footer + scrollContent.getBoundingClientRect().height + scrollPadding
        // Cap at the visible viewport so the keyboard cannot push the configurator off-screen.
        const viewportHeight = window.visualViewport?.height ?? window.innerHeight
        const top = Math.max(28, Math.min(96, viewportHeight * 0.1))
        const maxAvailable = (viewportHeight - top - 28) * 0.9
        setDialogMinHeight(Math.ceil(Math.min(requested, maxAvailable)))
      })
    }
    recompute()
    const ro = new ResizeObserver(recompute)
    if (scrollContentRef.current) ro.observe(scrollContentRef.current)
    const onWindowResize = () => recompute()
    window.addEventListener('resize', onWindowResize)
    window.visualViewport?.addEventListener('resize', onWindowResize)
    return () => {
      cancelAnimationFrame(frame)
      ro.disconnect()
      window.removeEventListener('resize', onWindowResize)
      window.visualViewport?.removeEventListener('resize', onWindowResize)
    }
  }, [open, selectedConnectionId])

  useEffect(() => {
    if (!open) {
      // Reset the selection on close so reopening (e.g. for a different connection request) starts
      // clean and the pre-seed effect below can run again.
      setSelectedConnectionId(null)
      updateConfiguratorFrameState(null)
      setConfiguratorLoading(false)
      setConfiguratorError(null)
      setConfiguratorSelectionReady(null)
      return
    }

    let cancelled = false

    pendingInitialAccountIdRef.current = effectiveInitialAccountId ?? null
    pendingConnectAccountIdsRef.current = null
    setSelectedConnectionId(null)
    setSearchText('')
    setExpandedGroups(new Set())
    setCreating(false)
    setConnectingVendor(null)
    setReconnectingAccountId(null)
    setVendors([])
    setVendorsLoaded(false)
    setSelectedAccountId(null)
    setAccountEdited(false)
    updateConfiguratorFrameState(null)
    setConfiguratorLoading(false)
    setConfiguratorError(null)
    setConfiguratorSelectionReady(null)
    setSelectedModelId(editMode?.kind === 'aiModel' ? editMode.modelId : undefined)
    setModelsLoaded(false)
    setBindingName(editMode?.bindingName ?? '')
    setSpawnerDisplayName(editMode?.kind === 'agentSpawner' ? editMode.displayName : '')
    setSpawnerModelPick(editMode?.kind === 'agentSpawner' ? { modelId: editMode.modelId } : null)
    setSpawnerEnv(
      editMode?.kind === 'agentSpawner'
        ? editMode.envRows.map(entry => ({ ...entry }))
        : (spawnerEnvCandidatesRef.current ?? []).map(entry => ({ ...entry, enabled: true })))
    setSpawnerWebAccess(editMode?.kind === 'agentSpawner' ? editMode.webAccess : true)

    if (editMode?.kind === 'bindingName') {
      setVendorsLoaded(true)
      return () => { cancelled = true }
    }

    Promise.all([authenticatedApi.listModels(), authenticatedApi.listModels('decision')])
        .then(([models, decisions]) => {
      if (cancelled) return
      setAvailableModels(models)
      setDecisionModels(decisions)
      setModelsLoaded(true)
    }).catch(err => {
      if (cancelled) return
      console.error('Failed to load models:', err)
      reportIssue('gatekeeper.models-load', err)
      toasts.add({ title: "Couldn't load AI models", variant: 'error' })
    })

    authenticatedApi.listGatekeeperVendors().then(vendors => {
      if (cancelled) return
      setVendors(vendors)
      setVendorsLoaded(true)
    }).catch(err => {
      if (cancelled) return
      setVendorsLoaded(true)
      console.error('Failed to load connection vendors:', err)
      reportIssue('gatekeeper.vendors-load', err)
      toasts.add({ title: "Couldn't load connection options", variant: 'error' })
    })

    return () => {
      cancelled = true
    }
  }, [open, authenticatedApi])

  useEffect(() => {
    if (!open || editMode?.kind === 'bindingName') return
    let cancelled = false
    const accountMap = new Map<number, AccountOption>()

    const subscriber = new AccountsSubscriberAdapter({
      add({ id, description, vendor, supportedResources, credentialsValid, vendorId }) {
        if (cancelled) return
        accountMap.set(id, { id, description, vendorId, vendorDescription: vendor, supportedResources, credentialsValid })
        setAccounts(Array.from(accountMap.values()))
      },
      remove(id) {
        if (cancelled) return
        accountMap.delete(id)
        setAccounts(Array.from(accountMap.values()))
      },
    })
    const subscription = authenticatedApi.subscribeConnectedAccounts(subscriber)
    subscription.catch(error => {
      if (cancelled) return
      logRpcFailure('Failed to subscribe to connected accounts:', error)
    })

    return () => {
      cancelled = true
      subscription[Symbol.dispose]()
    }
  }, [open, authenticatedApi])

  useEffect(() => {
    setSelectedAccountId(null)
    setAccountEdited(false)
    pendingConnectAccountIdsRef.current = null
    updateConfiguratorFrameState(null)
    setConfiguratorLoading(false)
    setConfiguratorError(null)
    setConfiguratorSelectionReady(null)
  }, [selectedConnectionId])

  const filteredConnections = useMemo(() => {
    const query = searchText.trim().toLowerCase()
    if (!query) return allConnections
    return allConnections.filter(connection => {
      // A card offers every type grouped on it, so any of their names finds it.
      const haystack = [
        connection.title,
        connection.vendor,
        connection.description,
        ...(connection.resources ?? []).flatMap(({ title, description }) => [title, description]),
      ].join(' ').toLowerCase()
      const matchesText = query.split(/\s+/).every(token => haystack.includes(token))
      const matchesUrl = query.length >= 3 && Boolean(connection.resources?.some(({ urlPattern }) =>
        urlPattern !== 'https://*' && classifyMatch(query, urlPattern).type !== 'none'))
      return matchesText || matchesUrl
    })
  }, [allConnections, searchText])

  // Group connections by stable vendor key (e.g. all Google resources together).
  // Preserves the order in which a vendor's first item appears in the flat list.
  // Used to render a collapsible, grouped picker when the search box is empty.
  // Platform types (AI Model, Agent) each have their own unique groupKey so
  // they remain single-item leaves rather than collapsing into one bucket
  // named after the site.
  const groupedConnections = useMemo(() => {
    const groups = new Map<string, { label: string; items: ConnectionType[] }>()
    for (const connection of allConnections) {
      const key = connection.groupKey
      const existing = groups.get(key)
      if (existing) existing.items.push(connection)
      else groups.set(key, { label: connection.groupLabel, items: [connection] })
    }
    return Array.from(groups.entries()).map(([key, { label, items }]) => ({ key, label, items }))
  }, [allConnections])

  const isSearching = searchText.trim().length > 0

  const toggleGroup = useCallback((key: string) => {
    setExpandedGroups(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  const matchingAccounts = useMemo(() => {
    if (!selectedConnection?.vendorId) return []
    return accounts.filter(account => accountSupportsConnection(account, selectedConnection))
  }, [accounts, selectedConnection])

  const selectedAccount = matchingAccounts.find(
    account => account.id === selectedAccountId && account.credentialsValid,
  ) ?? null
  const needsAccount = Boolean(selectedConnection?.vendorId)
  const scopedResourcesFor = (connection: ConnectionType, account?: AccountOption): SupportedResource[] => {
    const candidates = resourcesForAccount(connection, account)
    if (editMode?.kind !== 'gatekeeper') return candidates
    const match = findResourceType(candidates, effectiveInitialResourceTypeId, effectiveInitialResourceUrlPattern)
    return match ? [match] : []
  }
  const requiredTypesFor = (connection: ConnectionType, account?: AccountOption): string[] =>
    scopedResourcesFor(connection, account).filter(resource => resource.grantable).map(getResourceTypeId)
  // When editing an existing resource binding, restrict the configurator and grant checks to the
  // binding's own resource type so grouped pickers (e.g. Google Drive's Docs/Sheets/Slides) don't
  // let the user swap in an incompatible interface under the same binding name.
  const accountResources = selectedConnection
    ? scopedResourcesFor(selectedConnection, selectedAccount ?? undefined)
    : []
  // Each grouped member serves the shared configurator. Keep the card's lead when supported,
  // otherwise start one the account actually offers.
  const configuratorResource = accountResources.find(resource =>
    getResourceTypeId(resource) === selectedConnection?.resourceTypeId) ?? accountResources[0]
  const configuratorResourceTypeId = configuratorResource && getResourceTypeId(configuratorResource)
  const configuratorResourceUrlPattern = configuratorResource?.urlPattern

  // When the agent's request supplied a concrete resource URL of one of the selected card's types,
  // pass it to the configurator so its form opens pre-filled (and editable). This is general across
  // gatekeepers: the iframe runtime seeds the form from the URL (via the configurator's
  // initialValuesFromResourceUrl hook, or a URLPattern-group fallback). Excludes the whole-instance
  // catch-all, which has no per-resource inputs.
  const requestedResource = selectedConnection && effectiveInitialResourceUrl
    ? (resourceForUrl(selectedConnection, effectiveInitialResourceUrl)
      ?? (editMode?.kind === 'gatekeeper'
        ? findResourceType(selectedConnection.resources ?? [], effectiveInitialResourceTypeId, effectiveInitialResourceUrlPattern)
        : undefined))
    : undefined
  const prefilledResource = accountResources.find(resource =>
    requestedResource && getResourceTypeId(resource) === getResourceTypeId(requestedResource))

  // The card's grantable types the selected account hasn't granted. Its configurator offers every
  // other type, and opens once there is one to offer; the account's Grant access button asks for the
  // rest. (An undefined granted set means a legacy account predating grant tracking; treat it as
  // fully granted.)
  const requiredGrants = accountResources.filter(resource => resource.grantable).map(getResourceTypeId)
  const grantedTypeIds = selectedAccount
    ? getGrantedResourceTypeIds(selectedAccount.description, selectedAccount.supportedResources)
    : undefined
  const missingGrants = grantedTypeIds === undefined
    ? []
    : requiredGrants.filter(typeId => !grantedTypeIds.includes(typeId))
  const acceptedResourceUrlPatterns = accountResources
    .filter(resource => !missingGrants.includes(getResourceTypeId(resource)))
    .map(resource => resource.urlPattern)
  const awaitingGrant = missingGrants.length > 0 && acceptedResourceUrlPatterns.length === 0
  // A configurator reads the types it may offer only when it starts, so a new grant restarts it.
  const acceptedKey = acceptedResourceUrlPatterns.join('\n')

  useEffect(() => {
    if (!selectedConnection?.vendorId) return
    if (pendingConnectAccountIdsRef.current) {
      const added = matchingAccounts.find(account =>
        account.credentialsValid && !pendingConnectAccountIdsRef.current!.has(account.id))
      if (added) {
        pendingConnectAccountIdsRef.current = null
        pendingInitialAccountIdRef.current = null
        setSelectedAccountId(added.id)
        setAccountEdited(true)
        return
      }
    }
    const initialAccount = selectedConnection.vendorId === effectiveInitialVendorId
      ? matchingAccounts.find(account =>
        account.id === pendingInitialAccountIdRef.current && account.credentialsValid)
      : undefined
    if (initialAccount) {
      pendingInitialAccountIdRef.current = null
      setSelectedAccountId(initialAccount.id)
      if (editMode?.kind === 'gatekeeper' && initialAccount.id !== editMode.accountId) {
        setAccountEdited(true)
      }
      return
    }
    const currentIsValid = selectedAccountId !== null
      && matchingAccounts.some(account => account.id === selectedAccountId && account.credentialsValid)
    if (currentIsValid) return
    // In gatekeeper edit mode, don't fall back to an arbitrary account of the viewer's: if the
    // binding is legacy, owned by another member, or its account expired, leave no account
    // selected so name-only edits don't silently rebind under the viewer's account.
    if (editMode?.kind === 'gatekeeper') {
      setSelectedAccountId(null)
      return
    }
    const firstValidAccount = matchingAccounts.find(account => account.credentialsValid)
    setSelectedAccountId(firstValidAccount?.id ?? null)
  }, [selectedConnection, matchingAccounts, selectedAccountId, effectiveInitialVendorId, editMode])

  useEffect(() => {
    const resourceUrlPattern = configuratorResourceUrlPattern
    if (!open || !resourceUrlPattern || !selectedAccount || awaitingGrant) {
      updateConfiguratorFrameState(null)
      setConfiguratorError(null)
      setConfiguratorLoading(false)
      setConfiguratorSelectionReady(null)
      return
    }

    let cancelled = false
    setConfiguratorLoading(true)
    updateConfiguratorFrameState(null)
    setConfiguratorError(null)
    setConfiguratorSelectionReady(null)

    authenticatedApi.startResourceConfigurator(selectedAccount.id, configuratorResourceTypeId!)
      .then(frame => {
        if (cancelled) {
          disposeConfiguratorFrame(frame)
          return
        }
        updateConfiguratorFrameState({
          key: ++nextConfiguratorFrameKeyRef.current,
          frame,
          accountId: selectedAccount.id,
          resourceUrlPattern,
        })
      })
      .catch(error => {
        console.error('Failed to start resource configurator:', error)
        if (!cancelled) {
          reportIssue('gatekeeper.configurator-start', error, {
            gatekeeperVendorId: selectedConnection?.vendorId,
          })
          setConfiguratorError(error?.message || 'Could not start configurator.')
        }
      })
      .finally(() => {
        if (!cancelled) setConfiguratorLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [open, authenticatedApi, selectedConnection?.id, configuratorResourceTypeId, configuratorResourceUrlPattern, selectedAccount?.id, awaitingGrant, acceptedKey])

  const handleSelectAccount = (accountId: number) => {
    pendingInitialAccountIdRef.current = null
    pendingConnectAccountIdsRef.current = null
    setSelectedAccountId(accountId)
    setAccountEdited(true)
  }

  const handleSelectConnection = (connection: ConnectionType) => {
    pendingInitialAccountIdRef.current = null
    pendingConnectAccountIdsRef.current = null
    setSelectedConnectionId(connection.id)
    if (!connection.vendorId) return
    const firstValidAccount = accounts.find(account => account.credentialsValid && accountSupportsConnection(account, connection))
    if (firstValidAccount) setSelectedAccountId(firstValidAccount.id)
    else setSelectedAccountId(null)
  }

  const handleConnectAccount = async (vendorId: string, resourceTypeIds?: string[]) => {
    setConnectingVendor(vendorId)
    pendingConnectAccountIdsRef.current = new Set(matchingAccounts.map(account => account.id))
    try {
      const outcome = await openConnectWindow(await authenticatedApi.connectAccount(vendorId, resourceTypeIds), authenticatedApi)
      toasts.add({ title: outcome === 'connected' ? 'Account connected.' : 'Complete the account connection in the pop-up window.', variant: 'success' })
    } catch (error) {
      pendingConnectAccountIdsRef.current = null
      if (error instanceof AuthPopupCancelledError) return
      console.error('Failed to initiate connection:', error)
      reportIssue('gatekeeper.connect-start', error, { gatekeeperVendorId: vendorId })
      toasts.add({ title: error instanceof Error ? error.message : 'Could not complete connection flow', variant: 'error' })
    } finally {
      setConnectingVendor(null)
    }
  }

  const handleGrantResourceAccess = async (accountId: number) => {
    const account = matchingAccounts.find(a => a.id === accountId)
    const required = selectedConnection && account ? requiredTypesFor(selectedConnection, account) : []
    if (!required.length) return
    const granted = account ? getGrantedResourceTypeIds(account.description, account.supportedResources) : undefined
    const missing = granted === undefined ? [] : required.filter(p => !granted.includes(p))
    if (missing.length === 0) return
    setGrantingAccountId(accountId)
    try {
      await requestAccountResources(authenticatedApi, toasts, accountId, missing)
      // After ticket redemption the new grant arrives via subscribeConnectedAccounts(),
      // the account's flag then clears and the configurator loads automatically.
    } catch (error) {
      if (error instanceof AuthPopupCancelledError) return
      console.error('Failed to request additional access:', error)
      reportIssue('gatekeeper.resource-grant', error, {
        gatekeeperVendorId: selectedConnection?.vendorId,
      })
      toasts.add({ title: error instanceof Error ? error.message : 'Failed to request additional access', variant: 'error' })
    } finally {
      setGrantingAccountId(null)
    }
  }

  const handleReconnectAccount = async (accountId: number) => {
    setReconnectingAccountId(accountId)
    pendingInitialAccountIdRef.current = accountId
    try {
      const outcome = await openConnectWindow(await authenticatedApi.reconnectAccount(accountId), authenticatedApi)
      toasts.add({ title: outcome === 'connected' ? 'Account reconnected.' : 'Complete the account reconnect in the pop-up window.', variant: 'success' })
    } catch (error) {
      if (pendingInitialAccountIdRef.current === accountId) {
        pendingInitialAccountIdRef.current = null
      }
      if (error instanceof AuthPopupCancelledError) return
      console.error('Failed to initiate reconnect:', error)
      reportIssue('gatekeeper.reconnect-start', error, {
        gatekeeperVendorId: selectedConnection?.vendorId,
      })
      toasts.add({ title: error instanceof Error ? error.message : 'Could not complete reconnect flow', variant: 'error' })
    } finally {
      setReconnectingAccountId(null)
    }
  }

  // The id is pipelined onto the creation and pulled with it: creating a vendor connection
  // restarts the workspace about 100 ms after it commits whenever a "build" collaborator is live,
  // and a separate getId() round trip from a distant client arrives after that.
  const handOff = async (created: RpcPromise<GatekeeperClient<any>>) => {
    const [gatekeeper, id] = await Promise.all([created, created.getId()])
    try {
      await onCreated?.(gatekeeper, id)
    } catch (err) {
      gatekeeper[Symbol.dispose]()
      throw err
    }
    onClose()
  }

  const handleSaveBindingName = async () => {
    if (!editMode || bindingNameError) return
    const saveRename = editMode.kind === 'bindingName'
      ? editMode.onSave
      : editMode.kind === 'gatekeeper' ? editMode.onRename : undefined
    if (!saveRename) return
    setCreating(true)
    try {
      await saveRename(bindingName.trim())
      onClose()
    } catch (err) {
      console.error('Failed to rename binding:', err)
      toasts.add({
        title: 'Failed to update binding name',
        description: err instanceof Error && err.message ? err.message : undefined,
        variant: 'error',
      })
    } finally {
      setCreating(false)
    }
  }

  const handleCreateAiModel = async () => {
    if (!aiModelId) {
      toasts.add({ title: 'Please select an AI model', variant: 'warning' })
      return
    }
    if (editMode && bindingNameError) {
      toasts.add({ title: bindingNameError, variant: 'warning' })
      return
    }
    setCreating(true)
    try {
      if (editMode?.kind === 'aiModel') {
        await editMode.onSave(aiModelId, bindingName.trim())
        onClose()
      } else {
        const overseer = await getOverseer()
        await handOff(overseer.newAiModelGatekeeper(aiModelId))
      }
    } catch (err) {
      console.error('Failed to save AI model connection:', err)
      toasts.add({
        title: editMode ? 'Failed to update AI model connection' : 'Failed to create AI model connection',
        description: err instanceof Error && err.message ? err.message : undefined,
        variant: 'error',
      })
    } finally {
      setCreating(false)
    }
  }

  const handleCreateAgentSpawner = async () => {
    if (!spawnerDisplayName.trim()) {
      toasts.add({ title: 'Please enter a display name', variant: 'warning' })
      return
    }
    if (spawnerEnvError) {
      toasts.add({ title: spawnerEnvError, variant: 'warning' })
      return
    }
    if (editMode && bindingNameError) {
      toasts.add({ title: bindingNameError, variant: 'warning' })
      return
    }
    const config: AgentSpawnerConfig = {
      displayName: spawnerDisplayName.trim(),
      modelId: spawnerModelId,
      env: spawnerEnvFromRows(spawnerEnv),
      // Sent on an edit only once changed, so a stale form can't undo another session's change.
      ...(editMode?.kind === 'agentSpawner' && spawnerWebAccess === editMode.webAccess
        ? {} : { webAccess: spawnerWebAccess }),
    }

    setCreating(true)
    try {
      if (editMode?.kind === 'agentSpawner') {
        await editMode.onSave(config, bindingName.trim())
        onClose()
      } else {
        const overseer = await getOverseer()
        await handOff(overseer.newAgentSpawnerGatekeeper(config))
      }
    } catch (err) {
      console.error('Failed to save agent spawner connection:', err)
      toasts.add({
        title: editMode ? 'Failed to update agent spawner' : 'Failed to create agent spawner connection',
        description: err instanceof Error && err.message ? err.message : undefined,
        variant: 'error',
      })
    } finally {
      setCreating(false)
    }
  }

  const handleCreateAdmin = async () => {
    setCreating(true)
    try {
      const overseer = await getOverseer()
      await handOff(overseer.newAdminGatekeeper())
    } catch (err) {
      console.error('Failed to create the admin connection:', err)
      toasts.add({ title: err instanceof Error && err.message ? err.message : 'Failed to add the admin connection', variant: 'error' })
    } finally {
      setCreating(false)
    }
  }

  const unavailableRenameOnly = Boolean(
    editMode?.kind === 'gatekeeper' && vendorsLoaded && !selectedConnection && editMode.onRename,
  )
  const isRenameOnlyView = editMode?.kind === 'bindingName' || unavailableRenameOnly
  const bindingNameTrimmed = bindingName.trim()
  const bindingNameChanged = editMode !== undefined && bindingNameTrimmed !== editMode.bindingName
  const canReplaceGatekeeper = Boolean(
    selectedAccountId !== null &&
    configuratorResourceUrlPattern &&
    configuratorFrameState?.frame &&
    configuratorFrameState.accountId === selectedAccountId &&
    configuratorFrameState.resourceUrlPattern === configuratorResourceUrlPattern &&
    configuratorSelectionReady === true &&
    !awaitingGrant,
  )
  const canRenameGatekeeperOnly = Boolean(
    editMode?.kind === 'gatekeeper' &&
    editMode.onRename &&
    bindingNameChanged &&
    !accountEdited &&
    !(selectedAccountId !== null && configuratorFrameState?.frame && !awaitingGrant),
  )

  const handleCreateResourceConnection = async () => {
    if (creating) return
    if (editMode?.kind === 'gatekeeper' && !canReplaceGatekeeper) {
      if (canRenameGatekeeperOnly) {
        await handleSaveBindingName()
      }
      return
    }
    if (!selectedConnection || selectedAccountId === null) return
    const resourceUrlPattern = configuratorResourceUrlPattern
    if (!resourceUrlPattern) return

    setCreating(true)
    try {
      if (!configuratorFrameState?.frame || configuratorFrameState.accountId !== selectedAccountId || configuratorFrameState.resourceUrlPattern !== resourceUrlPattern) {
        throw new Error('Configurator is not ready.')
      }
      const resourceUrl = await configuratorCollectResourceUrlRef.current?.()
      if (!resourceUrl) throw new Error('Configurator did not provide a resource URL.')
      // A URL no narrower type names binds the card's whole-instance catch-all, if it has one.
      const resource = resourceForUrl(selectedConnection, resourceUrl) ??
        selectedConnection.resources?.find(({ urlPattern }) => urlPattern === 'https://*')
      if (resource && !accountResources.some(candidate => getResourceTypeId(candidate) === getResourceTypeId(resource))) {
        throw new Error(`This account does not support connecting ${resource.title}.`)
      }
      if (resource && !acceptedResourceUrlPatterns.includes(resource.urlPattern)) {
        throw new Error(`Grant access to ${resource.title} to connect it.`)
      }
      if (editMode?.kind === 'gatekeeper') {
        if (bindingNameError) throw new Error(bindingNameError)
        await editMode.onSave(selectedAccountId, resourceUrl, bindingNameTrimmed)
        onClose()
      } else {
        const overseer = await getOverseer()
        // Typed nullable, but never null: the overseer throws instead.
        await handOff(overseer.newGatekeeper(selectedAccountId, resourceUrl) as RpcPromise<GatekeeperClient<any>>)
      }
    } catch (err) {
      console.error('Failed to save resource gatekeeper:', err)
      toasts.add({
        title: err instanceof Error && err.message ? err.message : (editMode ? 'Failed to update connection' : 'Failed to create connection'),
        variant: 'error',
      })
    } finally {
      setCreating(false)
    }
  }

  const canCreate = (() => {
    if (editMode && bindingNameError) return false
    if (editMode?.kind === 'bindingName') return true
    if (unavailableRenameOnly) return bindingNameChanged
    if (!selectedConnection) return false
    if (selectedConnection.id === AI_MODEL_CONNECTION_ID) return Boolean(aiModelId)
    if (selectedConnection.id === AGENT_SPAWNER_CONNECTION_ID) {
      return Boolean(spawnerDisplayName.trim()) && !spawnerEnvError
    }
    if (selectedConnection.id === ADMIN_CONNECTION_ID) return true
    if (selectedConnection.resourceUrlPattern) {
      return canReplaceGatekeeper || canRenameGatekeeperOnly
    }
    return false
  })()

  const handleCreate = () => {
    if (isRenameOnlyView) {
      handleSaveBindingName()
      return
    }
    if (!selectedConnection) return
    if (selectedConnection.id === AI_MODEL_CONNECTION_ID) {
      handleCreateAiModel()
    } else if (selectedConnection.id === AGENT_SPAWNER_CONNECTION_ID) {
      handleCreateAgentSpawner()
    } else if (selectedConnection.id === ADMIN_CONNECTION_ID) {
      handleCreateAdmin()
    } else if (selectedConnection.resourceUrlPattern) {
      handleCreateResourceConnection()
    }
  }

  const createLabel = editMode
    ? 'Save changes'
    : selectedConnection?.resourceUrlPattern
      ? 'Add connection'
      : 'Create connection'

  const bindingNameField = editMode && (
    <ConnectionConfigField
      label="Name used in code"
      description="Referenced in gadget code as env.<name>."
    >
      <div className="flex items-center rounded-xl border border-kumo-line bg-kumo-base px-3 focus-within:border-kumo-ring focus-within:ring-2 focus-within:ring-kumo-ring/10">
        <span className="select-none font-mono text-[13px] text-kumo-subtle">env.</span>
        <input
          value={bindingName}
          onChange={(e) => setBindingName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !isImeComposing(e) && canCreate && !creating) {
              e.preventDefault()
              handleCreate()
            }
          }}
          placeholder="BINDING_NAME"
          aria-label="Name used in code"
          aria-invalid={bindingNameError ? true : undefined}
          autoFocus={editMode.kind === 'bindingName'}
          autoCapitalize="characters"
          autoComplete="off"
          spellCheck={false}
          disabled={creating}
          className="h-9 min-w-0 flex-1 bg-transparent font-mono text-[13px] leading-[18px] text-kumo-default placeholder:text-kumo-inactive outline-none"
        />
      </div>
      {bindingNameError && (
        <p role="alert" className="mt-1.5 text-[12px] leading-4 text-kumo-danger">
          {bindingNameError}
        </p>
      )}
    </ConnectionConfigField>
  )

  return (
    <Dialog.Root open={open} onOpenChange={(o) => { if (!o && !creating) onClose() }}>
      <Dialog
        className="responsive-dialog !z-[1000] !top-[clamp(28px,10vh,96px)] !flex !max-h-[calc((100vh_-_clamp(28px,10vh,96px)_-_28px)_*_0.9)] !w-[min(760px,calc(100vw-32px))] !-translate-y-0 flex-col overflow-hidden bg-kumo-base p-0"
        style={dialogMinHeight > 0 ? { minHeight: `${dialogMinHeight}px` } : undefined}
        size="lg"
      >
        <div ref={headerRef} className="shrink-0 flex items-start justify-between gap-4 border-b border-kumo-line px-5 py-4">
          <div className="min-w-0">
            <Dialog.Title className="text-[17px] leading-6 font-medium tracking-[-0.35px] text-kumo-default">
              {editMode?.kind === 'bindingName'
                ? `Edit ${editMode.title}`
                : selectedConnection
                  ? (editMode ? `Edit ${selectedConnection.title}` : selectedConnection.title)
                  : (editMode ? 'Edit Connection' : 'Create New Connection')}
            </Dialog.Title>
            <Dialog.Description className="mt-1 text-[13px] leading-[18px] font-normal tracking-[-0.25px] text-kumo-subtle">
              {editMode?.kind === 'bindingName'
                ? (editMode.description ?? 'Change the name used to reference this connection in code.')
                : selectedConnection
                  ? selectedConnection.description
                  : editMode
                    ? (vendorsLoaded ? 'This connection type is no longer available.' : 'Loading connection configuration...')
                    : 'Choose what this gadget should be able to use.'}
            </Dialog.Description>
          </div>
          <Dialog.Close
            disabled={creating}
            render={(props) => (
              <WorkshopIconButton {...props} disabled={creating} aria-label="Close">
                <X size={16} />
              </WorkshopIconButton>
            )}
          />
        </div>

        {selectedConnection ? (
          <div ref={scrollRef} className="new-gatekeeper-scroll min-h-0 flex-1 overflow-y-auto px-5 py-4">
            <div ref={scrollContentRef}>
              {!editMode && (
                <button
                  type="button"
                  onClick={() => setSelectedConnectionId(null)}
                  className="mb-4 inline-flex cursor-pointer items-center gap-1.5 text-[12px] leading-4 font-medium tracking-[-0.2px] text-kumo-subtle transition-colors hover:text-kumo-default"
                >
                  <CaretLeft size={13} />
                  All connection types
                </button>
              )}

              {editMode?.notice && (
                <div className="mb-4 flex items-start gap-2 rounded-lg border border-l-2 border-l-kumo-brand border-y-kumo-line border-r-kumo-line bg-kumo-base px-3 py-2 text-[12px] leading-[18px] font-normal tracking-[-0.2px] text-kumo-default">
                  <Warning size={14} weight="fill" className="mt-0.5 shrink-0 text-kumo-brand" />
                  <span>{editMode.notice}</span>
                </div>
              )}

              {ownerOnlyNotice && (
                <div role="alert" className="mb-4 flex items-start gap-2.5 rounded-2xl bg-kumo-warning-tint px-3 py-2.5 text-[12px] leading-[18px] text-kumo-default">
                  <ShieldWarning size={18} weight="duotone" className="mt-0.5 shrink-0 text-kumo-warning" />
                  <div className="min-w-0 flex-1">
                    <p className="font-medium wrap-anywhere">{ownerOnlyNotice.title}</p>
                    {ownerOnlyNotice.description && <p className="wrap-anywhere">{ownerOnlyNotice.description}</p>}
                  </div>
                  {ownerOnlyNotice.action && (
                    <a
                      href={ownerOnlyNotice.action.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-kumo-warning/20 px-3 text-[12px] font-medium text-kumo-default hover:bg-kumo-warning/30"
                    >
                      <ShareNetwork size={12} aria-hidden="true" className="shrink-0" />
                      {ownerOnlyNotice.action.label}
                    </a>
                  )}
                </div>
              )}

              <div className="space-y-4">
                {bindingNameField}

                {needsAccount && (
                  <AccountChooser
                    accounts={matchingAccounts}
                    selectedAccountId={selectedAccountId}
                    vendorId={selectedConnection.vendorId}
                    vendorName={selectedConnection.vendor}
                    resourceTitle={selectedConnection.resourceUrlPattern ? selectedConnection.title : undefined}
                    connecting={connectingVendor === selectedConnection.vendorId}
                    reconnectingAccountId={reconnectingAccountId}
                    requiredResourceTypeIds={account => requiredTypesFor(selectedConnection, account)}
                    grantingAccountId={grantingAccountId}
                    onSelect={handleSelectAccount}
                    onConnect={() => {
                      if (!selectedConnection.vendorId) return
                      const required = requiredTypesFor(selectedConnection)
                      // No grantable requirement -> request authorization for everything
                      handleConnectAccount(selectedConnection.vendorId, required.length ? required : undefined)
                    }}
                    onReconnect={handleReconnectAccount}
                    onGrantAccess={handleGrantResourceAccess}
                  />
                )}

                {selectedConnection.resourceUrlPattern && !awaitingGrant && (
                  <ResourceConfiguratorHost
                    frame={configuratorFrameState?.frame ?? null}
                    frameKey={configuratorFrameState?.key ?? null}
                    loading={configuratorLoading}
                    error={configuratorError}
                    disabled={needsAccount && !selectedAccount}
                    onCollectResourceUrlChange={handleConfiguratorCollectResourceUrlChange}
                    onSelectionReadyChange={handleConfiguratorSelectionReadyChange}
                    onEnsureResources={configuratorFrameState
                      ? patterns => requestAccountResources(
                        authenticatedApi, toasts, configuratorFrameState.accountId, patterns)
                      : undefined}
                    initialResourceUrl={prefilledResource ? effectiveInitialResourceUrl : undefined}
                    resourceUrlPattern={prefilledResource?.urlPattern}
                    acceptedResourceUrlPatterns={acceptedResourceUrlPatterns}
                  />
                )}

                {selectedConnection.id === AI_MODEL_CONNECTION_ID && (
                  <AiModelConnectionConfig
                    chatModels={offeredChatModels}
                    decisionModels={offeredDecisionModels}
                    currentModelFallback={editMode?.kind === 'aiModel'
                      ? { id: editMode.modelId, label: editMode.modelName ? `${editMode.modelName} (current)` : 'Current model' }
                      : undefined}
                    selectedModelId={aiModelId}
                    // Only a model of the kind asked for will do, and an empty picker would not say why.
                    emptyNote={editMode?.kind !== 'aiModel' && modelsLoaded && requestedModelKind !== undefined &&
                      (requestedModelKind === 'decision' ? decisionModels : availableModels).length === 0
                      ? `You have no ${requestedModelKind} models.` : undefined}
                    onSelectedModelIdChange={setSelectedModelId}
                    selectContainer={selectPortalContainer}
                  />
                )}

                {selectedConnection.id === AGENT_SPAWNER_CONNECTION_ID && (
                  <AgentSpawnerConfigForm
                    availableModels={availableModels}
                    currentModelFallback={editMode?.kind === 'agentSpawner' && editMode.modelId !== null
                      ? { id: editMode.modelId, label: editMode.modelName ? `${editMode.modelName} (current)` : 'Current model' }
                      : undefined}
                    displayName={spawnerDisplayName}
                    modelId={spawnerModelId}
                    env={spawnerEnv}
                    envError={spawnerEnvError}
                    webAccess={spawnerWebAccess}
                    onDisplayNameChange={setSpawnerDisplayName}
                    onModelIdChange={modelId => setSpawnerModelPick({ modelId })}
                    onEnvChange={setSpawnerEnv}
                    onWebAccessChange={setSpawnerWebAccess}
                    selectContainer={selectPortalContainer}
                  />
                )}
              </div>
            </div>
          </div>
        ) : isRenameOnlyView ? (
          <div className="new-gatekeeper-scroll min-h-0 flex-1 overflow-y-auto px-5 py-4">
            {unavailableRenameOnly && (
              <p className="mb-4 text-[13px] leading-[18px] text-kumo-subtle">
                This connection type is no longer available. You can still rename how it is referenced in code.
              </p>
            )}
            <div className="space-y-4">{bindingNameField}</div>
          </div>
        ) : editMode ? (
          <div className="px-5 py-10 text-center text-[13px] leading-[18px] text-kumo-subtle">
            {vendorsLoaded
              ? 'This connection type is no longer available.'
              : 'Loading connection configuration...'}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="shrink-0 border-b border-kumo-line bg-kumo-base px-5 py-4">
              <div className="relative">
                <MagnifyingGlass size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-kumo-inactive" />
                <input
                  value={searchText}
                  onChange={(event) => setSearchText(event.target.value)}
                  placeholder="Search services, apps, data sources..."
                  autoFocus
                  className="h-10 w-full rounded-xl border border-kumo-line bg-kumo-base pl-9 pr-3 text-[13px] leading-[18px] font-normal tracking-[-0.25px] text-kumo-default placeholder:text-kumo-inactive shadow-none outline-none transition-[border-color,box-shadow] focus:border-kumo-ring focus:ring-2 focus:ring-kumo-ring/10"
                />
              </div>
            </div>

            <div className="new-gatekeeper-scroll min-h-0 flex-1 overflow-y-auto px-5 py-4">
              <div className="overflow-hidden rounded-xl border border-kumo-line bg-kumo-base">
                {isSearching ? (
                  filteredConnections.length === 0 ? (
                    <div className="px-4 py-8 text-center text-[13px] leading-[18px] font-normal tracking-[-0.25px] text-kumo-subtle">
                      No matching connection types.
                    </div>
                  ) : filteredConnections.map((connection, index) => (
                    <ConnectionTypeRow
                      key={connection.id}
                      connection={connection}
                      first={index === 0}
                      onClick={() => handleSelectConnection(connection)}
                    />
                  ))
                ) : (
                  groupedConnections.length === 0 ? (
                    <div className="px-4 py-8 text-center text-[13px] leading-[18px] font-normal tracking-[-0.25px] text-kumo-subtle">
                      No connection types available.
                    </div>
                  ) : groupedConnections.map((group, index) => (
                    <ConnectionGroupRow
                      key={group.key}
                      groupKey={group.key}
                      label={group.label}
                      items={group.items}
                      first={index === 0}
                      expanded={expandedGroups.has(group.key)}
                      onToggle={toggleGroup}
                      onSelectItem={handleSelectConnection}
                    />
                  ))
                )}
              </div>
            </div>
          </div>
        )}

        {(selectedConnection || isRenameOnlyView) && (
          <div ref={footerRef} className="shrink-0 flex items-center justify-between gap-3 border-t border-kumo-line px-5 py-3">
            <div />
            <div className="flex shrink-0 items-center gap-2">
              <WorkshopButton onClick={editMode ? onClose : () => setSelectedConnectionId(null)} disabled={creating} className="!h-9">
                {editMode ? 'Cancel' : 'Back'}
              </WorkshopButton>
              <WorkshopButton
                tone="primary"
                onClick={handleCreate}
                disabled={!canCreate || creating}
              >
                {creating ? (editMode ? 'Saving...' : 'Creating...') : createLabel}
              </WorkshopButton>
            </div>
          </div>
        )}
      </Dialog>
    </Dialog.Root>
  )
}

function ConnectionTypeRow({
  connection,
  first,
  onClick,
}: {
  connection: ConnectionType
  first: boolean
  onClick: () => void
}) {
  const Icon = connection.icon
  const iconUrl = connection.iconUrl ?? connection.logoUrl

  return (
    <button
      type="button"
      onClick={onClick}
      className={`group flex w-full cursor-pointer items-center gap-3 px-3 py-3 text-left transition-colors hover:bg-kumo-elevated ${first ? '' : 'border-t border-kumo-line'}`}
    >
      <div
        className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-kumo-elevated"
        style={connection.accent ? { backgroundColor: connection.accent } : undefined}
      >
        {iconUrl ? (
          <img src={iconUrl} alt="" className="h-6 w-6 object-contain" />
        ) : Icon ? (
          <Icon
            size={19}
            weight="duotone"
            className={connection.iconColor ? undefined : 'text-kumo-strong'}
            style={connection.iconColor ? { color: connection.iconColor } : undefined}
          />
        ) : (
          <Database size={19} weight="duotone" className="text-kumo-strong" />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] leading-[18px] font-medium tracking-[-0.25px] text-kumo-default">
          {connection.title}
        </p>
        <p className="mt-0.5 line-clamp-1 text-[12px] leading-4 font-normal tracking-[-0.2px] text-kumo-subtle">
          {connection.vendor} · {connection.description}
        </p>
      </div>
      <CaretRight size={14} className="shrink-0 text-kumo-inactive transition-transform group-hover:translate-x-0.5 group-hover:text-kumo-default" />
    </button>
  )
}

function ConnectionGroupRow({
  groupKey,
  label,
  items,
  first,
  expanded,
  onToggle,
  onSelectItem,
}: {
  groupKey: string
  label: string
  items: ConnectionType[]
  first: boolean
  expanded: boolean
  onToggle: (key: string) => void
  onSelectItem: (connection: ConnectionType) => void
}) {
  // Defensive: the grouping memo guarantees every group has >= 1 item, but the
  // prop type can't express that. Bail out if the invariant is ever violated.
  if (items.length === 0) return null

  // Every group renders as a collapsible accordion, even when it has a single
  // child — this gives the picker a consistent visual rhythm and makes the
  // structure (vendor → services) explicit at every level.
  const handleClick = () => onToggle(groupKey)
  const panelId = `connection-group-panel-${groupKey}`

  // Use the first item as a representative for the group's icon/logo. Within a
  // group every item shares the same vendorId so the logo is consistent.
  const representative = items[0]
  const Icon = representative.icon
  const iconUrl = representative.logoUrl

  // For single-item groups the joined-titles string would just repeat the
  // group label (e.g. "AI Model"), so fall back to the richer vendor +
  // description subtitle used in the flat search results.
  const subtitle = items.length === 1
    ? `${representative.vendor} · ${representative.description}`
    : items.map(item => item.title).join(', ')

  return (
    <div className={first ? '' : 'border-t border-kumo-line'}>
      <button
        type="button"
        onClick={handleClick}
        aria-expanded={expanded}
        aria-controls={panelId}
        className="group flex w-full cursor-pointer items-center gap-3 px-3 py-3 text-left transition-colors hover:bg-kumo-elevated"
      >
        <div
          className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-kumo-elevated"
          style={representative.accent ? { backgroundColor: representative.accent } : undefined}
        >
          {iconUrl ? (
            <img src={iconUrl} alt="" className="h-6 w-6 object-contain" />
          ) : Icon ? (
            <Icon
              size={19}
              weight="duotone"
              className={representative.iconColor ? undefined : 'text-kumo-strong'}
              style={representative.iconColor ? { color: representative.iconColor } : undefined}
            />
          ) : (
            <Database size={19} weight="duotone" className="text-kumo-strong" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] leading-[18px] font-medium tracking-[-0.25px] text-kumo-default">
            {label}
          </p>
          <p className="mt-0.5 line-clamp-1 text-[12px] leading-4 font-normal tracking-[-0.2px] text-kumo-subtle">
            {subtitle}
          </p>
        </div>
        <CaretDown
          size={14}
          className={`shrink-0 text-kumo-inactive transition-transform group-hover:text-kumo-default ${expanded ? 'rotate-180' : ''}`}
        />
      </button>

      {expanded && (
        <div id={panelId} className="border-t border-kumo-line bg-kumo-elevated/30">
          {items.map(item => (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectItem(item)}
              className="group flex w-full cursor-pointer items-center gap-3 border-t border-kumo-line/60 pl-10 pr-3 py-2.5 text-left transition-colors first:border-t-0 hover:bg-kumo-elevated"
            >
              <div className="flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-md bg-kumo-base">
                {item.iconUrl ? (
                  <img src={item.iconUrl} alt="" className="h-full w-full object-cover" />
                ) : item.icon ? (
                  <item.icon size={14} weight="duotone" className="text-kumo-strong" />
                ) : (
                  <Database size={14} weight="duotone" className="text-kumo-strong" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-[12.5px] leading-[18px] font-medium tracking-[-0.25px] text-kumo-default">
                  {item.title}
                </p>
                <p className="mt-0.5 line-clamp-1 text-[11.5px] leading-4 font-normal tracking-[-0.2px] text-kumo-subtle">
                  {item.description}
                </p>
              </div>
              <CaretRight size={13} className="shrink-0 text-kumo-inactive transition-transform group-hover:translate-x-0.5 group-hover:text-kumo-default" />
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
