import { Dialog, Switch } from '@cloudflare/kumo'
import { ArrowsClockwise, WarningCircle, X, ShieldCheck } from '@phosphor-icons/react'
import { useEffect, useMemo, useState } from 'react'
import {
  AccountDescription,
  SupportedResource,
  VendorDescription,
  getResourceTypeId, getGrantedResourceTypeIds,
} from '@gadgets/workshop-shared/gatekeeper'
import { WorkshopButton, WorkshopIconButton } from './WorkshopControls'

interface ConnectConnectorModalProps {
  open: boolean
  mode: 'connect' | 'manage'
  vendorDescription: VendorDescription
  supportedResources: SupportedResource[]
  logoUrl?: string
  color?: string
  // True for an auto-provisioning ("ambient") gatekeeper: confirming adds it directly (no OAuth
  // redirect), so the call-to-action reads "Add …" rather than "Continue to …".
  autoProvisions?: boolean
  onOpenChange: (open: boolean) => void
  connecting?: boolean
  onCancelConnect?: () => void
  // Connect mode: invoked with the type IDs of the grantable resources the user chose to
  // enable. `undefined` means "enable everything" (no toggle was deselected), matching the
  // gatekeeper's default behavior.
  onConfirm?: (resourceTypeIds?: string[]) => void
  accountDescription?: AccountDescription
  credentialsValid?: boolean
  reconnecting?: boolean
  onReconnect?: () => void
  onCancelReconnect?: () => void
  disconnecting?: boolean
  onDisconnect?: () => void
  grantedResourceTypeIds?: string[]
  grantedResourceUrlPatterns?: string[]
  // Manage mode: invoked to expand the grant to include the given resource type IDs.
  onEnsureResources?: (resourceTypeIds: string[]) => void
  // Resource type IDs currently being granted (shows a busy state on the relevant toggle).
  ensuringResourceTypeIds?: string[]
}

export default function ConnectConnectorModal({
  open,
  mode,
  vendorDescription,
  supportedResources,
  logoUrl,
  color,
  autoProvisions = false,
  onOpenChange,
  connecting = false,
  onCancelConnect,
  onConfirm,
  accountDescription,
  credentialsValid = true,
  reconnecting = false,
  onReconnect,
  onCancelReconnect,
  disconnecting = false,
  onDisconnect,
  grantedResourceTypeIds,
  grantedResourceUrlPatterns,
  onEnsureResources,
  ensuringResourceTypeIds = [],
}: ConnectConnectorModalProps) {
  const granted = getGrantedResourceTypeIds(
    { grantedResourceTypeIds, grantedResourceUrlPatterns }, supportedResources)
  const isManage = mode === 'manage'

  // Resource types the user can individually enable/disable at connect time. Resources without
  // `grantable` are shown for information but aren't toggleable -- the account grant covers them
  // whenever it's connected.
  const grantableResources = useMemo(
    () => supportedResources.filter((r) => r.grantable),
    [supportedResources],
  )
  const granular = grantableResources.length > 0
  const grantableKey = grantableResources.map(getResourceTypeId).join(',')

  const isGranted = (resourceTypeId: string) =>
    granted === undefined ||
    granted.includes(resourceTypeId)

  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())

  useEffect(() => {
    if (!open) return
    setConfirmingDisconnect(false)
  }, [open])

  const grantedKey = (granted ?? []).join(',')
  useEffect(() => {
    if (!open) return
    if (isManage) {
      setSelected(
        new Set(
          grantableResources
            .map(getResourceTypeId)
            .filter((p) => isGranted(p)),
        ),
      )
    } else {
      setSelected(new Set(grantableResources.map(getResourceTypeId)))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, isManage, grantableKey, grantedKey])

  const noneSelected = granular && selected.size === 0

  const pendingTypeIds = isManage
    ? [...selected].filter((p) => !isGranted(p))
    : []
  const hasPending = pendingTypeIds.length > 0

  function toggleResource(resourceTypeId: string, checked: boolean) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (checked) next.add(resourceTypeId)
      else next.delete(resourceTypeId)
      return next
    })
  }

  function handleAddResources() {
    if (hasPending && !busy) onEnsureResources?.(pendingTypeIds)
  }

  function discardPending() {
    setSelected(
      new Set(
        grantableResources.map(getResourceTypeId).filter((p) => isGranted(p)),
      ),
    )
  }

  const ensuringBusy = ensuringResourceTypeIds.length > 0

  function handleConfirm() {
    if (!onConfirm) return
    if (granular) {
      const allSelected = selected.size === grantableResources.length
      onConfirm(allSelected ? undefined : [...selected])
    } else {
      onConfirm(undefined)
    }
  }

  function handleDisconnect() {
    if (!confirmingDisconnect) {
      setConfirmingDisconnect(true)
      return
    }
    onDisconnect?.()
  }

  const accountDisplayName =
    accountDescription?.displayName ??
    accountDescription?.uniqueName ??
    'Connected'

  const canReconnect =
    isManage && (vendorDescription.supportsReconnect ?? !autoProvisions) && Boolean(onReconnect)

  const headerTitle = isManage
    ? vendorDescription.displayName
    : `Connect ${vendorDescription.displayName}`

  const headerSubline = isManage ? (
    <div className="mt-0.5 flex items-center gap-1.5 text-[13px] leading-[18px] font-normal tracking-[-0.25px] text-kumo-subtle">
      <span
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
          credentialsValid ? 'bg-kumo-success' : 'bg-kumo-danger'
        }`}
        aria-hidden
      />
      <span className="truncate">
        {accountDescription?.uniqueName
          ? `${accountDisplayName} / ${accountDescription.uniqueName}`
          : accountDisplayName}
      </span>
      {!credentialsValid && (
        <span className="shrink-0 font-medium text-kumo-danger">
          · Credentials expired
        </span>
      )}
    </div>
  ) : (
    vendorDescription.tagline && (
      <Dialog.Description className="mt-0.5 text-[13px] leading-[18px] font-normal tracking-[-0.25px] text-kumo-subtle">
        {vendorDescription.tagline}
      </Dialog.Description>
    )
  )

  const busy = connecting || disconnecting || reconnecting

  // Resource icon helper shared by every resource row.
  function resourceIcon(resource?: SupportedResource) {
    const icon = resource?.icon?.url ?? logoUrl
    return (
      <div
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-kumo-strong"
        style={{ backgroundColor: color ?? 'var(--color-kumo-tint)' }}
      >
        {icon ? (
          <img src={icon} alt="" className="h-4 w-4 object-contain" />
        ) : (
          <ResourceIconGlyph />
        )}
      </div>
    )
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (busy) return
        onOpenChange(nextOpen)
      }}
    >
      <Dialog
        className="responsive-dialog connect-connector-dialog !z-[1000] !top-[clamp(28px,8vh,80px)] !flex !max-h-[calc(100vh-clamp(28px,8vh,80px)-28px)] !w-[min(640px,calc(100vw-32px))] !-translate-y-0 flex-col overflow-hidden bg-kumo-base p-0"
        size="lg"
      >
        <div className="shrink-0 flex items-start justify-between gap-4 border-b border-kumo-line px-5 py-4">
          <div className="flex min-w-0 items-start gap-3">
            <div
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
              style={{ backgroundColor: color ?? 'var(--color-kumo-tint)' }}
            >
              {logoUrl ? (
                <img src={logoUrl} alt="" className="h-5 w-5 object-contain" />
              ) : (
                <span className="text-sm font-semibold text-kumo-strong">
                  {vendorDescription.displayName[0]}
                </span>
              )}
            </div>
            <div className="min-w-0">
              <Dialog.Title className="text-[17px] leading-6 font-medium tracking-[-0.35px] text-kumo-default">
                {headerTitle}
              </Dialog.Title>
              {headerSubline}
            </div>
          </div>
          <Dialog.Close
            render={(props) => (
              <WorkshopIconButton {...props} disabled={busy} aria-label="Close">
                <X size={16} />
              </WorkshopIconButton>
            )}
          />
        </div>

        <div className="new-gatekeeper-scroll-balanced min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {isManage && !credentialsValid && (
            <div className="mb-4 flex items-start gap-2.5 rounded-lg border border-kumo-danger/30 bg-kumo-danger-tint/40 px-3.5 py-3 text-[12px] leading-[17px] tracking-[-0.2px]">
              <WarningCircle size={16} weight="fill" className="mt-0.5 shrink-0 text-kumo-danger" />
              <div className="min-w-0">
                <p className="m-0 font-medium text-kumo-danger">
                  This connection has expired.
                </p>
                <p className="mt-0.5 mb-0 text-kumo-subtle">
                  Reconnect to restore access for all Gadgets using this account without having to
                  disconnect and re-add them.
                </p>
              </div>
            </div>
          )}

          {vendorDescription.description && (
            <p className="text-[13px] leading-[19px] font-normal tracking-[-0.25px] text-kumo-default">
              {vendorDescription.description}
            </p>
          )}

          {supportedResources.length > 0 && (
            <div className="mt-5">
              <h3 className="mb-2 text-[12px] leading-4 font-semibold uppercase tracking-[0.6px] text-kumo-inactive">
                {granular
                  ? isManage
                    ? 'Resources'
                    : 'Resources to enable'
                  : 'What this gatekeeper can do'}
              </h3>
              <ul className="space-y-2">
                {supportedResources.map((resource) => {
                  const grantable = Boolean(resource.grantable)
                  const granted = isManage && grantable && isGranted(getResourceTypeId(resource))
                  const ensuring = ensuringResourceTypeIds.includes(
                    getResourceTypeId(resource),
                  )
                  const checked =
                    grantable &&
                    (selected.has(getResourceTypeId(resource)) || ensuring)
                  const disabled = isManage && (granted || ensuring || busy)
                  return (
                    <li
                      key={getResourceTypeId(resource)}
                      className="flex items-center gap-3 rounded-lg border border-kumo-line bg-kumo-base px-3 py-2.5"
                    >
                      {resourceIcon(resource)}
                      <div className="min-w-0 flex-1">
                        <p className="text-[13px] leading-[18px] font-medium tracking-[-0.25px] text-kumo-default">
                          {resource.title}
                        </p>
                        <p className="mt-0.5 text-[12px] leading-4 font-normal tracking-[-0.2px] text-kumo-subtle">
                          {resource.description}
                        </p>
                      </div>
                      {grantable && (
                        <Switch
                          size="sm"
                          className="shrink-0"
                          aria-label={
                            isManage
                              ? `Grant ${resource.title}`
                              : `Enable ${resource.title}`
                          }
                          checked={checked}
                          disabled={disabled}
                          onCheckedChange={(next) =>
                            toggleResource(getResourceTypeId(resource), next)
                          }
                        />
                      )}
                    </li>
                  )
                })}
              </ul>
            </div>
          )}

          {!isManage && !autoProvisions && (
            <div
              className="relative mt-5 overflow-hidden rounded-lg border border-kumo-line px-4 py-3"
              style={{
                background:
                  'linear-gradient(180deg, rgba(255, 72, 1, 0.04) 0%, rgba(255, 72, 1, 0.02) 100%)',
              }}
            >
              <div className="flex items-start gap-3">
                <ShieldCheck
                  size={18}
                  className="mt-0.5 shrink-0 text-kumo-brand"
                  weight="duotone"
                />
                <div className="text-[12px] leading-[17px] font-normal tracking-[-0.2px] text-kumo-default">
                  <span className="font-medium">
                    Gatekeeper sits between {vendorDescription.displayName} and your Gadgets.
                  </span>{' '}
                  <span className="text-kumo-subtle">
                    Each Gadget only sees the resources you connect. If the workspace is shared,
                    Gatekeeper verifies other users have the required permissions before they can
                    access those resources.
                  </span>
                </div>
              </div>
            </div>
          )}

          {isManage && (
            <div className="mt-5 rounded-lg border border-kumo-line bg-kumo-elevated px-4 py-3 text-[12px] leading-[17px] font-normal tracking-[-0.2px] text-kumo-subtle">
              This account can be used by Gadgets you connect it to. Shared users must have the
              required permissions before they can access those connected resources.
              {canReconnect && credentialsValid && (
                <>
                  {' '}
                  {granular
                    ? <>To add permissions, enable resources above. Use <span className="font-medium text-kumo-default">Reconnect</span> to re-authorize while keeping existing Gadget bindings; authorize with the same account and permissions to keep them working.</>
                    : <>Use <span className="font-medium text-kumo-default">Reconnect</span> to re-authorize while keeping existing Gadget bindings; authorize with the same account and permissions to keep them working.</>}
                </>
              )}
            </div>
          )}
        </div>

        <div className="shrink-0 flex flex-wrap items-center justify-between gap-3 border-t border-kumo-line bg-kumo-base px-5 py-3">
          {isManage && confirmingDisconnect ? (
            <p className="m-0 min-w-0 flex-1 text-[12px] leading-4 font-normal tracking-[-0.2px] text-kumo-default">
              Disconnect {vendorDescription.displayName}? Gadgets using this will lose access.
            </p>
          ) : isManage && hasPending ? (
            <p className="m-0 min-w-0 flex-1 text-[12px] leading-4 font-normal tracking-[-0.2px] text-kumo-subtle">
              {pendingTypeIds.length} resource{pendingTypeIds.length === 1 ? '' : 's'} to add
            </p>
          ) : isManage ? (
            <WorkshopButton
              tone="danger"
              onClick={handleDisconnect}
              disabled={busy}
              className="!h-9"
            >
              Disconnect
            </WorkshopButton>
          ) : !isManage && granular && noneSelected ? (
            <p className="m-0 min-w-0 flex-1 text-[12px] leading-4 font-normal tracking-[-0.2px] text-kumo-subtle">
              Select at least one resource to continue.
            </p>
          ) : (
            <span aria-hidden />
          )}
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            {isManage ? (
              <>
                {confirmingDisconnect ? (
                  <>
                    <WorkshopButton
                      onClick={() => setConfirmingDisconnect(false)}
                      disabled={disconnecting}
                      className="!h-9"
                    >
                      Cancel
                    </WorkshopButton>
                    <WorkshopButton
                      tone="danger"
                      onClick={handleDisconnect}
                      disabled={disconnecting}
                      className="!h-9 min-w-[140px]"
                    >
                      {disconnecting ? 'Disconnecting...' : 'Yes, disconnect'}
                    </WorkshopButton>
                  </>
                ) : hasPending ? (
                  <>
                    <WorkshopButton onClick={discardPending} disabled={ensuringBusy || busy} className="!h-9">
                      Cancel
                    </WorkshopButton>
                    <WorkshopButton
                      tone="primary"
                      onClick={handleAddResources}
                      disabled={ensuringBusy || busy}
                      className="min-w-[140px]"
                    >
                      {ensuringBusy
                        ? 'Opening...'
                        : `Continue to ${vendorDescription.displayName}`}
                    </WorkshopButton>
                  </>
                ) : (
                  <>
                    {reconnecting && onCancelReconnect ? (
                      <WorkshopButton onClick={onCancelReconnect} className="!h-9">
                        Cancel reconnect
                      </WorkshopButton>
                    ) : (
                      <Dialog.Close
                        render={(props) => (
                          <WorkshopButton {...props} disabled={busy} className="!h-9">
                            Close
                          </WorkshopButton>
                        )}
                      />
                    )}
                    {canReconnect && (
                      <WorkshopButton
                        tone={credentialsValid ? 'secondary' : 'primary'}
                        onClick={onReconnect}
                        disabled={busy}
                        className="!h-9"
                      >
                        <ArrowsClockwise size={14} weight="bold" />
                        {reconnecting ? 'Opening...' : 'Reconnect'}
                      </WorkshopButton>
                    )}
                  </>
                )}
              </>
            ) : (
              <>
                {connecting && onCancelConnect ? (
                  <WorkshopButton onClick={onCancelConnect} className="!h-9">
                    Cancel connection
                  </WorkshopButton>
                ) : <Dialog.Close
                  render={(props) => (
                    <WorkshopButton {...props} disabled={connecting} className="!h-9">
                      Cancel
                    </WorkshopButton>
                  )}
                />}
                <WorkshopButton
                  tone="primary"
                  onClick={handleConfirm}
                  disabled={connecting || (granular && noneSelected)}
                  className="min-w-[140px]"
                >
                  {autoProvisions
                    ? connecting
                      ? 'Adding...'
                      : `Add ${vendorDescription.displayName}`
                    : connecting
                    ? 'Opening...'
                    : `Continue to ${vendorDescription.displayName}`}
                </WorkshopButton>
              </>
            )}
          </div>
        </div>
      </Dialog>
    </Dialog.Root>
  )
}

function ResourceIconGlyph() {
  const size = 14
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="3" />
      <circle cx="12" cy="12" r="8" />
    </svg>
  )
}
