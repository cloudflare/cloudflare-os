import { logRpcFailure } from '../rpcErrors'
import { createFileRoute } from '@tanstack/react-router'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useKumoToastManager } from '@cloudflare/kumo'
import {
  MagnifyingGlass,
  ArrowsClockwise,
  Plus,
  CaretRight,
  Hexagon,
  ShieldCheck,
  Plugs,
} from '@phosphor-icons/react'
import ViewToggle from '../components/ViewToggle'
import { useAuthenticatedApi } from '../AuthContext'
import { refreshGatekeeperApps } from '../useGatekeeperApps'
import { EmptyState } from '../components/EmptyState'
import ConnectConnectorModal from '../components/ConnectConnectorModal'
import {
  AccountDescription,
  SupportedResource,
  VendorDescription,
} from '@gadgets/workshop-shared/gatekeeper'
import { GatekeeperVendorInfo } from '@gadgets/workshop-shared/api'
import { useDocumentTitle } from '../useDocumentTitle'
import { useSiteName } from '../ServerConfigContext'
import { AccountsSubscriberAdapter } from '../accountsSubscriber'
import { openConnectWindow } from '../connectHandoff'
import { AuthPopupCancelledError } from '../features/native-app/authPopup'
import { nativeApp } from '../features/native-app/nativeApp'

export const Route = createFileRoute('/gatekeepers')({
  component: ConnectorsPage,
})

interface AccountEntry {
  id: number
  accountDescription: AccountDescription
  vendorId: string
  vendorDescription: VendorDescription
  supportedResources: SupportedResource[]
  credentialsValid: boolean
}

interface VendorEntry {
  id: string
  description: VendorDescription
  supportedResources: SupportedResource[]
}

function VendorIconTile({
  logoUrl,
  color,
  fallback,
  size = 28,
  className = 'h-12 w-12 rounded-2xl',
}: {
  logoUrl?: string
  color?: string
  fallback: string
  size?: number
  className?: string
}) {
  return (
    <div
      className={`relative grid shrink-0 place-items-center ${className}`}
      style={{ backgroundColor: color ?? 'var(--color-kumo-tint)' }}
    >
      {logoUrl ? (
        <img src={logoUrl} alt="" className="object-contain" style={{ width: size, height: size }} />
      ) : (
        <span className="text-[15px] font-semibold text-kumo-strong">
          {fallback[0]?.toUpperCase() ?? '?'}
        </span>
      )}
    </div>
  )
}

interface ConnectorCardProps {
  logoUrl?: string
  color?: string
  fallback: string
  name: string
  badge?: { label: string; tone: 'new' | 'popular' }
  metaLine?: React.ReactNode
  tagline?: string
  state: 'connected' | 'available' | 'expired'
  onClick: () => void
  onReconnect?: () => void
  reconnectBusy?: boolean
  view?: 'grid' | 'list'
  cardRef?: (node: HTMLDivElement | null) => void
}

function ConnectorCard({
  logoUrl,
  color,
  fallback,
  name,
  badge,
  metaLine,
  tagline,
  state,
  onClick,
  onReconnect,
  reconnectBusy = false,
  view = 'grid',
  cardRef,
}: ConnectorCardProps) {
  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.currentTarget !== event.target) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onClick()
    }
  }

  const statusDot =
    state === 'connected' ? (
      <span
        className="absolute -bottom-0.5 -right-0.5 h-3.5 w-3.5 rounded-full bg-kumo-success ring-2 ring-kumo-base"
        aria-hidden
      />
    ) : state === 'expired' ? (
      <span
        className="absolute -bottom-0.5 -right-0.5 h-3.5 w-3.5 rounded-full bg-kumo-danger ring-2 ring-kumo-base"
        aria-hidden
      />
    ) : null

  const badgeEl = badge ? (
    <span
      className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] leading-3 font-semibold uppercase tracking-[0.4px] ${
        badge.tone === 'new'
          ? 'bg-[rgba(255,72,1,0.10)] text-kumo-brand'
          : 'bg-kumo-tint text-kumo-subtle'
      }`}
    >
      {badge.label}
    </span>
  ) : null

  const trailing =
    state === 'expired' && onReconnect ? (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          if (!reconnectBusy) onReconnect()
        }}
        disabled={reconnectBusy}
        className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-kumo-line bg-kumo-base px-3 text-[12px] leading-4 font-medium tracking-[-0.2px] text-kumo-default transition-[background-color,border-color,opacity,transform] duration-150 ease-out hover:border-kumo-fill hover:bg-kumo-tint active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-60 disabled:active:scale-100"
      >
        <ArrowsClockwise size={12} weight="bold" />
        {reconnectBusy ? 'Opening...' : 'Reconnect'}
      </button>
    ) : (
      <div className="grid h-7 w-7 place-items-center text-kumo-inactive transition-colors group-hover:text-kumo-default">
        {state === 'available' ? (
          <Plus size={16} weight="bold" />
        ) : (
          <CaretRight size={14} weight="bold" />
        )}
      </div>
    )

  if (view === 'list') {
    return (
      <div
        ref={cardRef}
        role="button"
        tabIndex={0}
        onClick={onClick}
        onKeyDown={handleKeyDown}
        className="group flex w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors duration-150 ease-out hover:bg-kumo-tint"
      >
        <div className="relative shrink-0">
          <VendorIconTile
            logoUrl={logoUrl}
            color={color}
            fallback={fallback}
            size={20}
            className="h-9 w-9 rounded-lg"
          />
          {statusDot}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium tracking-[-0.25px] text-kumo-default">
              {name}
            </span>
            {badgeEl}
          </div>
          {(metaLine || tagline) && (
            <div className="mt-0.5 truncate text-[12px] leading-4 font-normal tracking-[-0.2px] text-kumo-subtle">
              {metaLine ?? tagline}
            </div>
          )}
        </div>
        <div className="shrink-0 self-center">{trailing}</div>
      </div>
    )
  }

  return (
    <div
      ref={cardRef}
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={handleKeyDown}
      className="themed-card-hover-shadow group grid w-full cursor-pointer grid-cols-[48px_1fr_auto] items-center gap-4 rounded-2xl border border-kumo-line bg-kumo-base px-5 py-5 text-left transition-[border-color,transform,box-shadow] duration-150 ease-out hover:-translate-y-px hover:border-kumo-fill active:scale-[0.995]"
    >
      <div className="self-start">
        <div className="relative">
          <VendorIconTile logoUrl={logoUrl} color={color} fallback={fallback} />
          {statusDot}
        </div>
      </div>

      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <span className="truncate text-[15px] leading-5 font-medium tracking-[-0.25px] text-kumo-default">
            {name}
          </span>
          {badgeEl}
        </div>
        {metaLine && (
          <div className="mt-0.5 flex items-center gap-1.5 text-[12px] leading-4 font-normal tracking-[-0.2px] text-kumo-subtle">
            {metaLine}
          </div>
        )}
        {tagline && (
          <p className="mt-2 line-clamp-2 text-[13px] leading-[18px] font-normal tracking-[-0.25px] text-kumo-subtle">
            {tagline}
          </p>
        )}
      </div>

      <div className="self-center">{trailing}</div>
    </div>
  )
}

function SectionEyebrow({
  label,
  count,
  tone = 'default',
}: {
  label: string
  count?: number
  tone?: 'default' | 'danger'
}) {
  return (
    <div className="mb-3.5 flex items-center gap-3 px-1">
      <h2
        className={`m-0 text-[11px] leading-4 font-semibold uppercase tracking-[0.9px] ${
          tone === 'danger' ? 'text-kumo-danger' : 'text-kumo-subtle'
        }`}
      >
        {label}
      </h2>
      <div className="h-px flex-1 bg-kumo-line" />
      {typeof count === 'number' && (
        <span
          className={`text-[11px] leading-4 font-semibold tracking-[-0.1px] ${
            tone === 'danger' ? 'text-kumo-danger' : 'text-kumo-inactive'
          }`}
        >
          {count}
        </span>
      )}
    </div>
  )
}

function ConnectorsHeroDiagram({
  accounts,
  vendors,
  siteName,
}: {
  accounts: AccountEntry[]
  vendors: VendorEntry[]
  siteName: string
}) {
  const [hoveredSource, setHoveredSource] = useState<number | null>(null)
  const seen = new Set<string>()
  const nodes = [
    ...accounts.map((account) => ({
      key: `account-${account.id}`,
      vendorId: account.vendorId,
      logoUrl: account.vendorDescription.logo?.url,
      color: account.vendorDescription.color,
      fallback: account.vendorDescription.displayName,
    })),
    ...vendors.map((vendor) => ({
      key: `vendor-${vendor.id}`,
      vendorId: vendor.id,
      logoUrl: vendor.description.logo?.url,
      color: vendor.description.color,
      fallback: vendor.description.displayName,
    })),
  ].filter((node) => {
    if (seen.has(node.vendorId)) return false
    seen.add(node.vendorId)
    return true
  }).slice(0, 3)

  const sourceNodes = [
    { className: 'left-1 top-3', x: 4, y: 12 },
    { className: 'left-10 top-[62px]', x: 40, y: 62 },
    { className: 'left-1 bottom-3', x: 4, y: 120 },
  ]
  const nodeSize = 44
  const gatekeeper = { x: 176, y: 58, width: 52, height: 52 }
  const gadget = { x: 268, y: 58, width: 172, height: 52 }
  const gatekeeperInput = {
    x: gatekeeper.x,
    y: gatekeeper.y + gatekeeper.height / 2,
  }
  const gatekeeperOutput = {
    x: gatekeeper.x + gatekeeper.width,
    y: gatekeeper.y + gatekeeper.height / 2,
  }
  const gadgetInput = {
    x: gadget.x,
    y: gadget.y + gadget.height / 2,
  }

  const sourcePoint = (index: number) => ({
    x: sourceNodes[index].x + nodeSize,
    y: sourceNodes[index].y + nodeSize / 2,
  })
  const inputPath = (index: number) => {
    const start = sourcePoint(index)
    const end = gatekeeperInput
    const dx = end.x - start.x
    return `M${start.x} ${start.y} C${start.x + dx * 0.45} ${start.y} ${end.x - dx * 0.35} ${end.y} ${end.x} ${end.y}`
  }

  return (
    <div className="relative isolate hidden h-[176px] w-[444px] lg:block">
      <svg
        className="absolute inset-0 h-full w-full text-kumo-line"
        viewBox="0 0 444 176"
        fill="none"
      >
        {nodes[0] && (
          <path
            d={inputPath(0)}
            className={hoveredSource === 0 ? 'connectors-hero-flow-line' : ''}
            stroke="currentColor"
            strokeWidth="1.2"
            strokeDasharray="3 7"
          />
        )}
        {nodes[1] && (
          <path
            d={inputPath(1)}
            className={hoveredSource === 1 ? 'connectors-hero-flow-line' : ''}
            stroke="currentColor"
            strokeWidth="1.2"
            strokeDasharray="3 7"
          />
        )}
        {nodes[2] && (
          <path
            d={inputPath(2)}
            className={hoveredSource === 2 ? 'connectors-hero-flow-line' : ''}
            stroke="currentColor"
            strokeWidth="1.2"
            strokeDasharray="3 7"
          />
        )}
        <path
          d={`M${gatekeeperOutput.x} ${gatekeeperOutput.y} L${gadgetInput.x} ${gadgetInput.y}`}
          stroke="currentColor"
          strokeWidth="1.2"
        />
        {hoveredSource !== null && (
          <path
            d={`M${gatekeeperOutput.x} ${gatekeeperOutput.y} L${gadgetInput.x} ${gadgetInput.y}`}
            className="connectors-hero-flow-line"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeDasharray="3 7"
          />
        )}
      </svg>

      {nodes.length > 0 ? (
        nodes.map((node, index) => (
          <div
            key={node.key}
            onMouseEnter={() => setHoveredSource(index)}
            onMouseLeave={() => setHoveredSource(null)}
            onFocus={() => setHoveredSource(index)}
            onBlur={() => setHoveredSource(null)}
            className={`themed-card-hover-shadow absolute grid h-11 w-11 place-items-center rounded-2xl border border-kumo-line bg-kumo-base transition-[border-color,transform,box-shadow] duration-150 ease-out hover:-translate-y-px hover:border-kumo-fill ${sourceNodes[index].className}`}
          >
            <VendorIconTile
              logoUrl={node.logoUrl}
              color={node.color}
              fallback={node.fallback}
              size={18}
              className="h-8 w-8 rounded-xl"
            />
          </div>
        ))
      ) : (
        <>
          {sourceNodes.map((node, index) => (
            <div
              key={index}
              onMouseEnter={() => setHoveredSource(index)}
              onMouseLeave={() => setHoveredSource(null)}
              className={`themed-card-hover-shadow absolute h-11 w-11 rounded-2xl border border-kumo-line bg-kumo-elevated transition-[border-color,transform,box-shadow] duration-150 ease-out hover:-translate-y-px hover:border-kumo-fill ${node.className}`}
            />
          ))}
        </>
      )}

      <div className="group absolute left-[176px] top-[58px] z-20">
        <button
          type="button"
          className="themed-card-hover-shadow grid h-[52px] w-[52px] place-items-center rounded-2xl border border-kumo-line bg-kumo-base text-kumo-brand transition-[border-color,box-shadow] hover:border-kumo-fill focus:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring focus-visible:ring-offset-2 focus-visible:ring-offset-kumo-base"
          aria-label="Gatekeeper keeps Gadget access limited to connected resources"
        >
          <ShieldCheck size={21} weight="duotone" />
        </button>
        <div className="themed-floating-shadow-lg pointer-events-none absolute left-1/2 top-[-108px] z-30 w-[228px] origin-bottom -translate-x-1/2 translate-y-1 scale-[0.98] rounded-2xl border border-kumo-line bg-kumo-base p-3 text-left opacity-0 transition-[opacity,transform] delay-0 duration-150 ease-out group-hover:translate-y-0 group-hover:scale-100 group-hover:opacity-100 group-hover:delay-100 group-focus-within:translate-y-0 group-focus-within:scale-100 group-focus-within:opacity-100 group-focus-within:delay-100">
          <div className="flex items-start gap-2.5">
            <div className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-kumo-tint text-kumo-brand">
              <ShieldCheck size={16} weight="duotone" />
            </div>
            <div className="min-w-0">
              <p className="m-0 text-[12px] leading-4 font-semibold tracking-[-0.2px] text-kumo-default">
                Gatekeeper
              </p>
              <p className="mt-1 text-[11px] leading-4 font-normal tracking-[-0.1px] text-kumo-subtle">
                Keeps each workspace limited to the resources you connect and ensures every user has the required permissions before accessing them.
              </p>
            </div>
          </div>
          <span className="absolute left-1/2 bottom-[-5px] h-2.5 w-2.5 -translate-x-1/2 rotate-45 border-b border-r border-kumo-line bg-kumo-base" />
        </div>
      </div>

      <div className="absolute left-[268px] top-[58px] z-10 flex h-[52px] w-[172px] items-center gap-2 rounded-2xl border border-kumo-line bg-kumo-elevated pl-2 pr-4">
        <div className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-kumo-base text-kumo-brand">
          <Hexagon size={17} weight="bold" />
        </div>
        <span className="relative -top-px min-w-0 truncate text-base leading-5 font-semibold tracking-tight text-kumo-default">
          {siteName}
        </span>
      </div>
    </div>
  )
}

type ModalTarget =
  | { kind: 'connect'; vendorId: string }
  | { kind: 'manage'; accountId: number }
  | null

function ConnectorsPage() {
  useDocumentTitle('Gatekeepers')
  const siteName = useSiteName()

  const { authenticatedApi } = useAuthenticatedApi()
  const toasts = useKumoToastManager()

  const [search, setSearch] = useState('')
  const [view, setView] = useState<'grid' | 'list'>(() => {
    if (typeof window === 'undefined') return 'grid'
    return localStorage.getItem('gatekeepers-view') === 'list' ? 'list' : 'grid'
  })
  const [accounts, setAccounts] = useState<AccountEntry[]>([])
  const [vendors, setVendors] = useState<VendorEntry[]>([])
  const [accountsLoaded, setAccountsLoaded] = useState(false)
  const [vendorsLoaded, setVendorsLoaded] = useState(false)
  // Auto-provisioning ("ambient") gatekeepers set to "optional" that the user can opt into. They're
  // shown in the same "Available" section and opened through the same modal as OAuth vendors; the
  // only difference is that confirming adds the account directly (no OAuth redirect).
  const [addable, setAddable] = useState<GatekeeperVendorInfo[]>([])
  const [loadError, setLoadError] = useState(false)

  const [modalTarget, setModalTarget] = useState<ModalTarget>(null)
  const [connecting, setConnecting] = useState(false)
  const [canCancelConnect, setCanCancelConnect] = useState(false)
  const connectCancellation = useRef<AbortController | null>(null)
  const [canCancelReconnect, setCanCancelReconnect] = useState(false)
  const reconnectCancellation = useRef<AbortController | null>(null)
  const accountCardRefs = useRef(new Map<number, HTMLDivElement>())
  const [disconnecting, setDisconnecting] = useState(false)

  const [reconnectingAccountId, setReconnectingAccountId] = useState<number | null>(null)
  const [ensuring, setEnsuring] = useState<{ accountId: number; resourceTypeIds: string[] } | null>(null)
  const ensuringAccountRef = useRef<number | null>(null)

  useEffect(() => () => {
    connectCancellation.current?.abort()
    reconnectCancellation.current?.abort()
  }, [])

  useEffect(() => {
    localStorage.setItem('gatekeepers-view', view)
  }, [view])

  useEffect(() => {
    let cancelled = false
    const accountMap = new Map<number, AccountEntry>()

    setAccountsLoaded(false)
    setVendorsLoaded(false)

    authenticatedApi.listAddableGatekeepers()
      .then((list) => {
        if (!cancelled) setAddable(list)
      })
      .catch((err) => {
        logRpcFailure('Failed to load addable gatekeepers:', err)
      })

    authenticatedApi.listGatekeeperVendors()
      .then((vendorList) => {
        if (cancelled) return
        const unavailable = vendorList.filter((v) => v.unavailable)
        if (unavailable.length > 0) {
          toasts.add({
            title: `Some services are temporarily unavailable: ${unavailable.map((v) => v.id).join(', ')}`,
            variant: 'warning',
          })
        }
        setVendors(
          vendorList
            .filter((v) => !v.unavailable)
            .map((v) => ({
              id: v.id,
              description: v.description,
              supportedResources: v.supportedResources,
            })),
        )
        setVendorsLoaded(true)
      })
      .catch((err) => {
        logRpcFailure('Failed to load available services:', err)
        if (!cancelled) setLoadError(true)
      })

    const subscriber = new AccountsSubscriberAdapter({
      add({ id, description, vendor, supportedResources, credentialsValid, vendorId }) {
        if (cancelled) return
        accountMap.set(id, {
          id,
          accountDescription: description,
          vendorId,
          vendorDescription: vendor,
          supportedResources,
          credentialsValid,
        })
        setAccounts(Array.from(accountMap.values()))
      },
      remove(id) {
        accountMap.delete(id)
        if (!cancelled) setAccounts(Array.from(accountMap.values()))
      },
      ready() {
        if (!cancelled) setAccountsLoaded(true)
      },
    })

    const subscription = authenticatedApi.subscribeConnectedAccounts(subscriber)
    subscription.catch((err) => {
      if (cancelled) return
      logRpcFailure('Failed to subscribe to connected accounts:', err)
      setLoadError(true)
    })

    return () => {
      cancelled = true
      subscription[Symbol.dispose]()
    }
  }, [authenticatedApi])

  const handleOpenConnect = (vendorId: string) => {
    setModalTarget({ kind: 'connect', vendorId })
  }

  const handleOpenManage = (accountId: number) => {
    setModalTarget({ kind: 'manage', accountId })
  }

  const handleCloseModal = () => {
    const closingAccountId = modalTarget?.kind === 'manage' ? modalTarget.accountId : null
    const focusWasInDialog = Boolean(document.activeElement?.closest('[role="dialog"]'))
    setModalTarget(null)
    if (closingAccountId !== null && focusWasInDialog) {
      // If the account moved between "Needs reconnection" and "Connected" while Manage was open,
      // the card that opened the dialog unmounted (and Kumo may hand focus to an older trigger);
      // restore focus directly to the closing account's current card node.
      requestAnimationFrame(() => {
        accountCardRefs.current.get(closingAccountId)?.focus()
      })
    }
  }

  const handleConfirmConnect = async (resourceTypeIds?: string[]) => {
    if (!modalTarget || modalTarget.kind !== 'connect') return
    const vendorId = modalTarget.vendorId
    const cancellation = new AbortController()
    connectCancellation.current = cancellation
    setConnecting(true)
    try {
      if (isTargetAmbient) {
        // Ambient gatekeeper: mint the account directly, no OAuth redirect. It then appears under
        // "Connected" via the subscription and drops out of "Available".
        await authenticatedApi.provisionAmbientAccount(vendorId)
        setAddable((prev) => prev.filter((g) => g.id !== vendorId))
        // If the gatekeeper provides a management UI, its nav entry should appear without a reload.
        refreshGatekeeperApps(authenticatedApi)
      } else {
        const flow = await authenticatedApi.connectAccount(vendorId, resourceTypeIds)
        setCanCancelConnect(!!nativeApp()?.authentication)
        await openConnectWindow(flow, authenticatedApi, cancellation.signal)
      }
      handleCloseModal()
    } catch (err) {
      if (err instanceof AuthPopupCancelledError) return
      console.error('Failed to connect account:', err)
      toasts.add({ title: err instanceof Error ? err.message : 'Could not complete connection', variant: 'error' })
    } finally {
      connectCancellation.current = null
      setCanCancelConnect(false)
      setConnecting(false)
    }
  }

  const handleEnsureResources = async (resourceTypeIds: string[]) => {
    if (!modalTarget || modalTarget.kind !== 'manage') return
    const accountId = modalTarget.accountId
    if (reconnectingAccountId === accountId || ensuringAccountRef.current === accountId) return
    ensuringAccountRef.current = accountId
    setEnsuring((prev) => ({
      accountId,
      resourceTypeIds: prev?.accountId === accountId
        ? [...new Set([...prev.resourceTypeIds, ...resourceTypeIds])]
        : [...resourceTypeIds],
    }))
    try {
      const flow = await authenticatedApi.ensureAccountResources(
        accountId,
        resourceTypeIds,
      )
      if (flow) await openConnectWindow(flow, authenticatedApi)
      // After ticket redemption the new grant arrives via subscribeConnectedAccounts(),
      // and the toggle reflects it once `grantedResourceUrlPatterns` updates.
    } catch (err) {
      if (err instanceof AuthPopupCancelledError) return
      console.error('Failed to expand account access:', err)
      toasts.add({ title: err instanceof Error ? err.message : 'Failed to request additional access', variant: 'error' })
    } finally {
      if (ensuringAccountRef.current === accountId) ensuringAccountRef.current = null
      setEnsuring((prev) => {
        if (!prev || prev.accountId !== accountId) return prev
        const remaining = prev.resourceTypeIds.filter((p) => !resourceTypeIds.includes(p))
        return remaining.length > 0 ? { accountId, resourceTypeIds: remaining } : null
      })
    }
  }

  const handleDisconnect = async () => {
    if (!modalTarget || modalTarget.kind !== 'manage') return
    setDisconnecting(true)
    try {
      await authenticatedApi.disconnectAccount(modalTarget.accountId)
      // If this was an opt-in ambient account, it's now removable and should return to "Available";
      // re-fetch the addable list so it reappears there immediately (no refresh needed).
      authenticatedApi.listAddableGatekeepers().then(setAddable).catch(() => {})
      // Drop its nav entry too, if it provided a management UI.
      refreshGatekeeperApps(authenticatedApi)
      handleCloseModal()
    } catch (err) {
      console.error('Failed to disconnect account:', err)
      toasts.add({ title: 'Failed to disconnect account', variant: 'error' })
    } finally {
      setDisconnecting(false)
    }
  }

  const handleReconnect = async (accountId: number) => {
    if (ensuringAccountRef.current === accountId) return
    reconnectCancellation.current?.abort()
    const cancellation = new AbortController()
    reconnectCancellation.current = cancellation
    setCanCancelReconnect(false)
    setReconnectingAccountId(accountId)
    try {
      const flow = await authenticatedApi.reconnectAccount(accountId)
      if (reconnectCancellation.current !== cancellation) return
      setCanCancelReconnect(!!nativeApp()?.authentication)
      await openConnectWindow(flow, authenticatedApi, cancellation.signal)
    } catch (err) {
      if (err instanceof AuthPopupCancelledError) return
      console.error('Failed to reconnect account:', err)
      toasts.add({ title: err instanceof Error ? err.message : 'Failed to reconnect account', variant: 'error' })
    } finally {
      if (reconnectCancellation.current === cancellation) {
        reconnectCancellation.current = null
        setCanCancelReconnect(false)
        setReconnectingAccountId(null)
      }
    }
  }

  const searchLower = search.toLowerCase()
  const filteredAccounts = useMemo(() => {
    const matchesSearch = (text: string | undefined) =>
      !searchLower || (text ?? '').toLowerCase().includes(searchLower)
    const resourcesForAccountFilter = (account: AccountEntry) =>
      vendors.find((v) => v.id === account.vendorId)?.supportedResources ??
      account.supportedResources

    return accounts.filter((a) => {
      const resources = resourcesForAccountFilter(a)
      return (
        matchesSearch(a.accountDescription.displayName) ||
        matchesSearch(a.accountDescription.uniqueName) ||
        matchesSearch(a.vendorDescription.displayName) ||
        matchesSearch(a.vendorDescription.tagline) ||
        resources.some((r) => matchesSearch(r.title))
      )
    })
  }, [accounts, vendors, searchLower])

  // Connectable vendors = OAuth/resource gatekeepers plus opt-in ambient ones, rendered identically.
  // An ambient vendor is recognized by `description.autoProvisionsAccount`, which routes the connect
  // action to a direct (no-OAuth) add instead. An ambient vendor with a resource of its own (a Linux
  // Container's creatable instances, say) is also among `vendors`; `addable` alone decides whether
  // it's offered, since it lists one just when adding it would mint an account, but carries no
  // resources, so the card takes them from the `vendors` entry for search and the Add dialog.
  const availableVendors = useMemo<VendorEntry[]>(
    () => [
      ...vendors.filter((v) => !v.description.autoProvisionsAccount),
      ...addable.map((a) => vendors.find((v) => v.id === a.id) ?? a),
    ],
    [vendors, addable],
  )

  const filteredAvailable = useMemo(() => {
    const matchesSearch = (text: string | undefined) =>
      !searchLower || (text ?? '').toLowerCase().includes(searchLower)

    return availableVendors.filter(
      (v) =>
        matchesSearch(v.description.displayName) ||
        matchesSearch(v.description.tagline) ||
        v.supportedResources.some((r) => matchesSearch(r.title)),
    )
  }, [availableVendors, searchLower])

  const activeAccount: AccountEntry | undefined =
    modalTarget?.kind === 'manage'
      ? accounts.find((a) => a.id === modalTarget.accountId)
      : undefined
  const activeVendor: VendorEntry | undefined =
    modalTarget?.kind === 'connect'
      ? availableVendors.find((v) => v.id === modalTarget.vendorId)
      : activeAccount
      // `vendors`, not `availableVendors`: an added ambient vendor is in neither half of the latter.
      ? vendors.find((v) => v.id === activeAccount.vendorId) ?? {
          id: activeAccount.vendorId,
          description: activeAccount.vendorDescription,
          supportedResources: activeAccount.supportedResources,
        }
      : undefined

  // True when the active vendor is an ambient gatekeeper (no OAuth flow, so no reconnect).
  const isTargetAmbient = !!activeVendor?.description.autoProvisionsAccount
  const activeReconnecting = activeAccount !== undefined && reconnectingAccountId === activeAccount.id

  const expiredAccounts = filteredAccounts.filter((account) => !account.credentialsValid)
  const connectedAccounts = filteredAccounts.filter((account) => account.credentialsValid)
  const renderAccountCard = (account: AccountEntry) => {
    const displayName =
      account.accountDescription.displayName ??
      account.accountDescription.uniqueName ??
      'Connected'
    const tagline = account.vendorDescription.tagline
    return (
      <ConnectorCard
        key={account.id}
        logoUrl={account.vendorDescription.logo?.url}
        color={account.vendorDescription.color}
        fallback={account.vendorDescription.displayName}
        name={account.vendorDescription.displayName}
        metaLine={
          account.credentialsValid ? (
            <span className="truncate">{displayName}</span>
          ) : (
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate">{displayName}</span>
              <span className="font-medium text-kumo-danger">
                Credentials expired
              </span>
            </span>
          )
        }
        tagline={tagline}
        state={account.credentialsValid ? 'connected' : 'expired'}
        onClick={() => handleOpenManage(account.id)}
        onReconnect={() => handleReconnect(account.id)}
        reconnectBusy={reconnectingAccountId === account.id}
        view={view}
        cardRef={(node) => {
          if (node) accountCardRefs.current.set(account.id, node)
          else accountCardRefs.current.delete(account.id)
        }}
      />
    )
  }

  const sectionGridClass =
    view === 'list' ? 'flex flex-col gap-0.5' : 'grid gap-3 sm:grid-cols-2'

  const initialLoading =
    !loadError &&
    (!vendorsLoaded || !accountsLoaded) &&
    vendors.length === 0 &&
    accounts.length === 0

  return (
    <div className="h-full overflow-y-auto bg-kumo-base">
      <div className="mx-auto w-full max-w-5xl px-4 py-8 sm:px-8 sm:py-14">
        <header className="mb-8 grid gap-8 lg:grid-cols-[minmax(0,540px)_444px] lg:items-center lg:justify-between">
          <div>
            <h1 className="m-0 text-3xl font-semibold leading-tight tracking-tight text-kumo-default sm:text-[34px]">
              Gatekeepers
            </h1>
            <p className="mt-2 text-[14px] leading-[20px] font-normal tracking-[-0.25px] text-kumo-subtle">
              Add the apps and accounts your workspaces can use. Connect once, then wire
              them into anything you build.
            </p>
          </div>
          <ConnectorsHeroDiagram accounts={accounts} vendors={vendors} siteName={siteName} />
        </header>

        <div className="mb-6 flex items-center gap-3">
          <div className="relative flex-1">
            <MagnifyingGlass
              size={16}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-kumo-inactive"
            />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search gatekeepers…"
              className="h-10 w-full rounded-lg border border-kumo-line bg-kumo-base pl-9 pr-4 text-[14px] leading-5 tracking-[-0.25px] text-kumo-default placeholder:text-kumo-inactive transition-[border-color,box-shadow] focus:border-kumo-ring focus:outline-none focus:ring-[3px] focus:ring-kumo-ring/15"
            />
          </div>
          <ViewToggle view={view} onChange={setView} />
        </div>

        {loadError && (
          <div className="rounded-2xl border border-kumo-line bg-kumo-base px-4 py-6 text-center">
            <p className="m-0 text-[13px] leading-[18px] font-medium tracking-[-0.25px] text-kumo-danger">
              Something went wrong loading your gatekeepers.
            </p>
            <p className="mt-1 text-[12px] leading-4 font-normal tracking-[-0.2px] text-kumo-subtle">
              Check your connection and try refreshing the page.
            </p>
          </div>
        )}

        {initialLoading && (
          <div className="rounded-2xl border border-kumo-line bg-kumo-base px-4 py-8 text-center text-[13px] leading-[18px] font-normal tracking-[-0.25px] text-kumo-subtle">
            Loading gatekeepers...
          </div>
        )}

        {expiredAccounts.length > 0 && (
          <section className="mb-10">
            <SectionEyebrow
              label="Needs reconnection"
              count={expiredAccounts.length}
              tone="danger"
            />
            <div className={sectionGridClass}>
              {expiredAccounts.map(renderAccountCard)}
            </div>
          </section>
        )}

        {connectedAccounts.length > 0 && (
          <section className="mb-10">
            <SectionEyebrow label="Connected" count={connectedAccounts.length} />
            <div className={sectionGridClass}>
              {connectedAccounts.map(renderAccountCard)}
            </div>
          </section>
        )}

        {filteredAvailable.length > 0 && (
          <section className="mb-10">
            <SectionEyebrow label="Available" />
            <div className={sectionGridClass}>

              {filteredAvailable.map((vendor) => (
                <ConnectorCard
                  key={vendor.id}
                  logoUrl={vendor.description.logo?.url}
                  color={vendor.description.color}
                  fallback={vendor.description.displayName}
                  name={vendor.description.displayName}
                  tagline={vendor.description.tagline}
                  state="available"
                  onClick={() => handleOpenConnect(vendor.id)}
                  view={view}
                />
              ))}
            </div>
          </section>
        )}

        {!initialLoading &&
          !loadError &&
          filteredAccounts.length === 0 &&
          filteredAvailable.length === 0 && (
            <EmptyState
              title={
                search
                  ? 'No gatekeepers match'
                  : 'No gatekeepers yet'
              }
              description={
                search
                  ? "We couldn't find anything matching your search."
                  : 'Gatekeepers will appear here as they become available in your workspace.'
              }
              icon={Plugs}
            />
          )}

      </div>

      {activeVendor && (
        <ConnectConnectorModal
          key={modalTarget?.kind === 'manage'
            ? `manage:${modalTarget.accountId}`
            : `connect:${modalTarget?.vendorId ?? ''}`}
          open={modalTarget !== null}
          mode={modalTarget?.kind === 'manage' ? 'manage' : 'connect'}
          vendorDescription={activeVendor.description}
          supportedResources={activeVendor.supportedResources}
          logoUrl={activeVendor.description.logo?.url}
          color={activeVendor.description.color}
          autoProvisions={isTargetAmbient}
          connecting={connecting}
          onCancelConnect={canCancelConnect ? () => connectCancellation.current?.abort() : undefined}
          onConfirm={handleConfirmConnect}
          accountDescription={activeAccount?.accountDescription}
          credentialsValid={activeAccount?.credentialsValid}
          reconnecting={activeReconnecting}
          onReconnect={activeAccount !== undefined ? () => handleReconnect(activeAccount.id) : undefined}
          onCancelReconnect={canCancelReconnect && activeReconnecting ? () => reconnectCancellation.current?.abort() : undefined}
          grantedResourceTypeIds={activeAccount?.accountDescription.grantedResourceTypeIds}
          grantedResourceUrlPatterns={activeAccount?.accountDescription.grantedResourceUrlPatterns}
          onEnsureResources={handleEnsureResources}
          ensuringResourceTypeIds={
            ensuring && activeAccount && ensuring.accountId === activeAccount.id
              ? ensuring.resourceTypeIds
              : []
          }
          disconnecting={disconnecting}
          onDisconnect={handleDisconnect}
          onOpenChange={(open) => {
            if (!open && !connecting && !disconnecting && !activeReconnecting) handleCloseModal()
          }}
        />
      )}
    </div>
  )
}
