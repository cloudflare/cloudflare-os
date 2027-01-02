import { FormatGlyph } from './components/format/FormatVisuals'
import { RpcStub } from 'capnweb'
import {
  AuthenticatedApi,
  Overseer,
  GadgetClient,
  GadgetSnapshotClient,
  WorkspaceMetadata,
  WorkpieceId,
  GadgetSummary,
} from '@gadgets/workshop-shared/api'
import GadgetUI, { type GadgetUIFocus } from './GadgetUI'
import { WorkshopButton } from './components/WorkshopControls'
import UserMenu from './components/UserMenu'
import { GadgetPresence } from './components/GadgetPresence'
import ReconnectingChip from './components/ReconnectingChip'
import { useIsAccessSignedOut } from './features/stale-session/AccessSignedOutContext'
import TopBarNotice from './TopBarNotice'
import { ExpiredGatekeepersButton } from './components/ExpiredAccountsProvider'
import GadgetExportMenu from './GadgetExportMenu'
import { GadgetSnapshotStatus } from './GadgetSnapshotStatus'
import { GadgetSnapshotCard } from './GadgetSnapshotCard'
import { GadgetUseTitle } from './GadgetUseTitle'

// The minimal, "use"-only experience: a shared top bar plus the gadget's deployed UI, and nothing
// else. Collaborators with the "use" role may only render and interact with the gadget's mainline
// UI (see UseOverseerInterface in the backend), so we deliberately omit the chat sidebar, the
// Gadget/Code/Connections controls, workspace activity, and every editor-only control. The
// overseer and gadget passed in here are the restricted capabilities returned by openWorkspace() for
// "use" sessions; calling anything outside getMetadata()/subscribeToMetadata()/subscribeToPresence()/
// subscribeToWorkpieces()/getGadget() (and, on the gadget, UI connection and export methods)
// would throw.
//
// When the workspace has more than one gadget, a simple picker in the top bar switches between
// them (selection is owned by the parent, in the URL's `?w=` search param). Pending gadgets are
// never listed: the restricted overseer's workpiece subscription withholds them.
type Props = {
  overseer: RpcStub<Overseer>
  // Null while the selected gadget is being admitted, or while the workspace has no gadgets.
  gadget: RpcStub<GadgetClient> | RpcStub<GadgetSnapshotClient> | null
  // Set while `gadget` is a static snapshot (see Overseer.getGadgetSnapshot) rather than the live
  // gadget, which is all a collaborator given only the snapshot may open: when it was taken, and how
  // to take a new one.
  snapshot: {
    refreshedAt: Date
    onRefresh: () => Promise<void>
  } | null
  selectedGadgetId: WorkpieceId | null
  // The selected gadget's focus, kept in the URL by the parent.
  gadgetFocus: GadgetUIFocus | undefined
  // Why the selected gadget couldn't be opened, such as declining to choose connected accounts;
  // the collaborator can retry it or pick another gadget.
  gadgetOpenFailure: string | null
  onRetryGadget: () => void
  // Use-role subscriptions receive gadgets only (worktrees, like pending gadgets, are withheld).
  gadgets: GadgetSummary[]
  onSelectGadget: (id: WorkpieceId) => void
  // What to show when no gadget is selected because none is listed, and how to look again, where
  // access given since could list one, while that is under way (`retrying`).
  empty: { message: string; onRetry?: () => void; retrying?: boolean }
  metadata: WorkspaceMetadata
  authenticatedApi: RpcStub<AuthenticatedApi>
  currentUserId: string | null
}

// Matches the top bar height used by the full editor (and the home page header).
const TOPBAR_H = 56

export default function GadgetUseView({
  overseer,
  gadget,
  snapshot,
  selectedGadgetId,
  gadgetFocus,
  gadgets,
  gadgetOpenFailure,
  empty,
  onRetryGadget,
  onSelectGadget,
  metadata,
  authenticatedApi,
  currentUserId,
}: Props) {
  const signedOut = useIsAccessSignedOut()
  return (
    <div className="relative flex h-full flex-col overflow-hidden bg-kumo-base">
      {/* ═══ TOP BAR ════════════════════════════════════════════════════════════ */}
      <div
        className="relative flex items-center justify-between px-4 sm:px-6 backdrop-blur-md border-b border-kumo-line flex-shrink-0 gap-3"
        style={{ height: TOPBAR_H, backgroundColor: 'color-mix(in srgb, var(--color-kumo-base) 80%, transparent)' }}
      >
        <TopBarNotice />
        {/* Left: logo / title */}
        <GadgetUseTitle workspaceTitle={metadata.title} ownerName={metadata.owner?.name} withLogo />

        {/* Center: gadget picker (only when there's a real choice) */}
        {gadgets.length > 1 && (
          <div className="hidden min-w-0 items-center gap-1 overflow-x-auto md:flex">
            {gadgets.map(g => (
              <button
                key={g.id}
                type="button"
                onClick={() => onSelectGadget(g.id)}
                aria-current={g.id === selectedGadgetId ? 'true' : undefined}
                className={`flex-shrink-0 cursor-pointer rounded-full px-3 py-1 text-[12px] leading-4 tracking-[-0.2px] transition-colors duration-150 ease-out ${
                  g.id === selectedGadgetId
                    ? 'bg-kumo-contrast font-medium text-kumo-inverse'
                    : 'bg-kumo-tint text-kumo-subtle hover:text-kumo-default'
                }`}
              >
                <span className="flex items-center gap-1.5">
                  <FormatGlyph output={g.output} size="sm" className="flex-shrink-0" weight="regular" />
                  <span className="block max-w-[160px] truncate">{g.title}</span>
                </span>
              </button>
            ))}
          </div>
        )}

        {/* Right: snapshot status, presence and user menu */}
        <div className="flex items-center gap-2 flex-shrink-0">
          {/* A drop mends itself and reopens the gadget, so only one the viewer has to end is said. */}
          {signedOut && <ReconnectingChip />}
          {snapshot && gadgetOpenFailure === null && (
            <GadgetSnapshotStatus {...snapshot} />
          )}
          <GadgetExportMenu
            gadget={gadgetOpenFailure === null ? gadget : null}
            gadgetTitle={gadgets.find(g => g.id === selectedGadgetId)?.title ?? 'Gadget'}
            label={snapshot ? 'Export snapshot' : undefined}
          />
          <span className="hidden md:inline-flex">
            <GadgetPresence
              overseer={overseer}
              authenticatedApi={authenticatedApi}
              currentUserId={currentUserId}
            />
          </span>
          <ExpiredGatekeepersButton />
          {/* A "use" collaborator can let admins read nothing of the workspace, and has no chat
              open: the gadget in front of them is what a report from here is about. */}
          <UserMenu
            report={{
              workspace: { id: metadata.id, access: 'view', title: metadata.title },
              ...(selectedGadgetId !== null && { gadgetId: selectedGadgetId }),
            }}
          />
        </div>
      </div>

      {gadgets.length > 1 && (
        <div className="flex h-12 shrink-0 items-center gap-1 overflow-x-auto border-b border-kumo-line px-2 md:hidden">
          {gadgets.map(g => (
            <button
              key={g.id}
              type="button"
              onClick={() => onSelectGadget(g.id)}
              aria-current={g.id === selectedGadgetId ? 'true' : undefined}
              className={`h-9 max-w-[180px] shrink-0 truncate rounded-lg px-3 text-[14px] font-medium ${
                g.id === selectedGadgetId
                  ? 'bg-kumo-tint text-kumo-default'
                  : 'text-kumo-subtle'
              }`}
            >
              {g.title}
            </button>
          ))}
        </div>
      )}

      {/* ═══ GADGET UI ══════════════════════════════════════════════════════════ */}
      <div className="relative flex-1 min-h-0 overflow-hidden">
        {gadgetOpenFailure !== null ? (
          <div className="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
            {/* Verification denials list one line per failed connection, so preserve newlines. */}
            <p className="max-w-lg whitespace-pre-line text-sm text-kumo-danger">{gadgetOpenFailure}</p>
            <WorkshopButton tone="primary" onClick={onRetryGadget}>
              Try again
            </WorkshopButton>
          </div>
        ) : gadget ? (
          <>
            <GadgetUI
              // A refreshed snapshot is a new copy, running the gadget's code as of the refresh.
              key={snapshot ? `${selectedGadgetId}@${snapshot.refreshedAt.getTime()}` : selectedGadgetId}
              gadget={gadget}
              renderMode={snapshot ? 'snapshot' : undefined}
              height="100%"
              isVisible={true}
              focus={gadgetFocus}
            />
            {snapshot && (
              <GadgetSnapshotCard
                // Dismissing it hides it for this snapshot only.
                key={`${selectedGadgetId}@${snapshot.refreshedAt.getTime()}`}
                ownerName={metadata.owner?.name}
                refreshedAt={snapshot.refreshedAt}
              />
            )}
          </>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
            <p className="text-sm text-kumo-subtle">
              {selectedGadgetId === null ? empty.message : 'Loading gadget…'}
            </p>
            {selectedGadgetId === null && empty.onRetry && (
              <WorkshopButton tone="primary" loading={empty.retrying} onClick={empty.onRetry}>
                Try again
              </WorkshopButton>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
