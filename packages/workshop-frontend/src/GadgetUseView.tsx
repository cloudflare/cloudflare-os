import type { RpcStub } from 'capnweb'
import type {
  AuthenticatedApi,
  Overseer,
  GadgetClient,
  GadgetSnapshotClient,
  WorkspaceMetadata,
  WorkpieceId,
  GadgetSummary,
} from '@gadgets/workshop-shared/api'
import { FormatGlyph } from './components/format/FormatVisuals'
import GadgetUI, { type GadgetUIFocus } from './GadgetUI'
import { WorkshopButton } from './components/WorkshopControls'
import { usePresence } from './components/usePresence'
import { ExpiredGatekeepersButton } from './components/ExpiredAccountsProvider'
import GadgetExportMenu from './GadgetExportMenu'
import { GadgetSnapshotStatus } from './GadgetSnapshotStatus'
import { GadgetSnapshotCard } from './GadgetSnapshotCard'
import TitleBar from './features/workspace/TitleBar'
import Breadcrumb, { type Crumb } from './features/workspace/Breadcrumb'
import TitlePresence, { othersHere } from './features/workspace/TitlePresence'
import ProjectMenu from './features/workspace/ProjectMenu'

// What a "use" collaborator has: a gadget shared with them filling the page under a title bar like
// the builder's gadget page, and nothing else. Collaborators with the "use" role may only render
// and interact with the gadget's mainline UI (see UseOverseerInterface in the backend), so there
// is no chat, rail, pane or editor-only control. The overseer and gadget passed in here are the
// restricted capabilities returned by openWorkspace() for "use" sessions; calling anything outside
// getMetadata()/subscribeToMetadata()/subscribeToPresence()/subscribeToWorkpieces()/getGadget()
// (and, on the gadget, UI connection and export methods) would throw.
//
// When the workspace has more than one gadget shared with them, the breadcrumb's gadget switches
// between them (selection is owned by the parent, in the URL's `?w=` search param), as the
// sidebar's gadget rows do. Pending gadgets are never listed: the restricted overseer's workpiece
// subscription withholds them.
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
  metadata: WorkspaceMetadata
  // The project's title as the sidebar shows it, once known.
  projectTitle: string | undefined
  // Whether the user pinned the project, once known.
  pinned: boolean | undefined
  onTogglePin: () => void
  authenticatedApi: RpcStub<AuthenticatedApi>
  currentUserId: string | null
}

export default function GadgetUseView({
  overseer,
  gadget,
  snapshot,
  selectedGadgetId,
  gadgetFocus,
  gadgets,
  gadgetOpenFailure,
  onRetryGadget,
  onSelectGadget,
  metadata,
  projectTitle,
  pinned,
  onTogglePin,
  authenticatedApi,
  currentUserId,
}: Props) {
  const participants = usePresence(overseer)
  const others = othersHere(participants, currentUserId)
  const selected = gadgets.find(g => g.id === selectedGadgetId)
  const crumbs: Crumb[] = [{ key: 'project', title: projectTitle ?? metadata.title, label: 'project', action: { kind: 'none' } }]
  if (selected) {
    crumbs.push({
      key: String(selected.id),
      title: selected.title,
      label: 'gadget',
      action: gadgets.length > 1
        ? {
          kind: 'pick',
          options: gadgets.map(g => ({
            key: String(g.id),
            title: g.title,
            icon: <FormatGlyph output={g.output} size="sm" className="shrink-0" weight="regular" />,
          })),
          onPick: key => onSelectGadget(Number(key)),
        }
        : { kind: 'none' },
    })
  }

  return (
    <div className="relative flex h-full flex-col overflow-hidden bg-kumo-base">
      <TitleBar
        breadcrumb={<Breadcrumb crumbs={crumbs} editing={null} onEditingChange={() => {}} />}
        afterBreadcrumb={metadata.owner && (
          <span className="ml-1 shrink-0 text-[12px] text-kumo-inactive">by {metadata.owner.name}</span>
        )}
        trailing={(
          <>
            {snapshot && gadgetOpenFailure === null && <GadgetSnapshotStatus {...snapshot} />}
            <GadgetExportMenu
              gadget={gadgetOpenFailure === null ? gadget : null}
              gadgetTitle={selected?.title ?? 'Gadget'}
              label={snapshot ? 'Export snapshot' : undefined}
            />
            <TitlePresence others={others} authenticatedApi={authenticatedApi} />
            <ExpiredGatekeepersButton />
            <ProjectMenu
              kind="project"
              ownerName={metadata.owner?.name}
              totalCost={undefined}
              pinned={pinned}
              onTogglePin={onTogglePin}
              mute={undefined}
              // A "use" collaborator can let admins read nothing of the workspace, and has no chat
              // open: the gadget in front of them is what a report from here is about.
              report={{
                workspace: { id: metadata.id, access: 'view', title: metadata.title },
                ...(selectedGadgetId !== null && { gadgetId: selectedGadgetId }),
              }}
              onRename={undefined}
              onDelete={undefined}
            />
          </>
        )}
      />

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
          <div className="flex h-full items-center justify-center px-6 text-center">
            <p className="text-sm text-kumo-subtle">
              {selectedGadgetId === null ? 'No gadget of this project is shared with you.' : 'Loading gadget…'}
            </p>
          </div>
        )}
      </div>
    </div>
  )
}
