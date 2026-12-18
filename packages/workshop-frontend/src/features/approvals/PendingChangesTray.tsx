import { useState, type ReactNode } from 'react'
import { ArrowUpRight, Code, GitBranch, Warning } from '@phosphor-icons/react'
import type { WorkpieceId } from '@gadgets/workshop-shared/api'
import type { VendorBranding } from '../../useVendorBranding'
import { formatRelativeTime } from '../../utils/formatRelativeTime'
import type { AutoApprovalRules } from './autoApprovalRules'
import { PendingChangeGroupRow, type PendingChangeActions } from './PendingChangeGroupRow'
import { countFromElsewhere, pendingChangeEntries, type PendingChangeGroup } from './pendingChangeGroups'
import { composerBarClass, composerBarRowClass } from './composerBar'

/**
 * How many unresolved requests on one connection start a warning.
 *
 * The gatekeeper kit refuses to queue past `DEFAULT_MAX_PENDING` (50) per resource journal, and
 * an individual gatekeeper may set its own cap. Today that limit reaches the user only as a tool
 * error inside the agent's turn, which is exactly the wrong place: a tray that makes ignoring the
 * queue comfortable makes reaching it likelier. Treated as a heuristic, not the real cap, so the
 * copy warns rather than predicts.
 */
const JOURNAL_PRESSURE_THRESHOLD = 35

/** A gadget or worktree the open chat proposes code changes to (AiChatMetadata.proposedChangeWorkpieces). */
export interface PendingCodeChange {
  workpieceId: WorkpieceId
  title: string
  type: 'gadget' | 'worktree'
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

/**
 * Everything the workspace is waiting on, docked above the composer and grouped by the resource
 * each request touches.
 *
 * Nothing here has been applied. Most of it never stopped the agent either: a gatekeeper that
 * simulates its effects leaves `awaitDecision` unset, so the agent kept working while these
 * queued up. A request that did suspend its turn is here too, beside its callout in the
 * transcript. The tray exists to make that queue visible in one place, rather than as a row per
 * request scattered through the transcript. A chat's requests apply when its changes are
 * accepted, from the code-draft bar that shares this slot; outside any chat, the held-changes bar
 * under it accepts the rest.
 *
 * In a chat it lists the chat's code changes, one row per gadget or worktree, which open its code,
 * then the chat's requests and the ones no chat made that accepting it applies first; outside any
 * chat, the ones no chat made. The group rows mark the ones this conversation did not ask for.
 */
export const PendingChangesTray = ({
  groups,
  code,
  rules,
  vendorIdByGatekeeper,
  vendorBranding,
  actions,
  previewFor,
  loadActionCard,
  headerActions,
}: {
  groups: readonly PendingChangeGroup[]
  code?: { changes: readonly PendingCodeChange[], onOpen: (workpieceId: WorkpieceId) => void }
  rules: AutoApprovalRules
  vendorIdByGatekeeper: ReadonlyMap<number, string>
  vendorBranding: ReadonlyMap<string, VendorBranding>
  actions: PendingChangeActions
  /** What a group's row offers to draw beside the chat, for a group that has something to draw. */
  previewFor?: (group: PendingChangeGroup) => { title: string, onOpen: () => void } | undefined
  /** On-demand gatekeeper HTML card renderer (`Overseer.renderActionCard`), skipped when restricted. */
  loadActionCard?: (actionId: number) => Promise<string | null>
  /** What its header row offers at its end: the chat's own Merge and Revert, in a chat. */
  headerActions?: ReactNode
}) => {
  const [openGroupId, setOpenGroupId] = useState<number | null>(null)
  const [expandedActionId, setExpandedActionId] = useState<number | null>(null)

  const codeChanges = code?.changes ?? []
  if (groups.length === 0 && codeChanges.length === 0) return null

  const all = pendingChangeEntries(groups)
  const oldest = all[0]
  const elsewhere = countFromElsewhere(groups)
  const pressured = groups.filter(group => group.entries.length >= JOURNAL_PRESSURE_THRESHOLD)

  return (
    <div className={`${composerBarClass} flex-col max-h-[min(30rem,45vh)]`}>
      <div className={`${composerBarRowClass} flex-shrink-0`}>
        <span className="min-w-0 flex-1 truncate text-kumo-default">
          {[
            codeChanges.length > 0 && count(codeChanges.length, 'proposed change'),
            all.length > 0 && count(all.length, 'pending action'),
          ].filter(Boolean).join(' and ')}
          <span className="font-normal text-kumo-inactive">
            {elsewhere > 0 && (elsewhere === all.length
              ? ' · asked elsewhere in this workspace'
              : ` · ${elsewhere} from elsewhere`)}
            {oldest && ` · oldest ${formatRelativeTime(oldest.createdAt)}`}
          </span>
        </span>
        {headerActions}
      </div>

      {/* Two notices can stand at once, and at the narrowest pane each wraps to several lines
          -- enough to leave the requests below them no height at all, which is worse than any
          notice is useful. So this block gives way before the list does, and scrolls when it
          has given up all it can. */}
      <div className="min-h-0 shrink overflow-y-auto">
      {rules.restricted && (
        <p className="m-0 px-3 pb-1.5 text-[11.5px] leading-4 text-kumo-inactive">
          This workspace has read restricted data, so every action is reviewed on its own.
        </p>
      )}

      {pressured.length > 0 && (
        <p className="m-0 flex items-center gap-1.5 px-3 pb-1.5 text-[11.5px] leading-4 text-kumo-warning">
          <Warning size={12} weight="duotone" aria-hidden="true" />
          {pressured.length === 1
            ? `${pressured[0].title} is holding ${pressured[0].entries.length} pending actions. Resolve some before its queue fills up.`
            : `${pressured.length} gatekeepers are holding large queues of pending actions. Resolve some before they fill up.`}
        </p>
      )}

      </div>

      {/* The tray sits in the composer's unshrinkable section inside a pane that hides its
          overflow, so one tall enough to fill a short window pushes the composer past the bottom
          edge, where scrolling cannot bring it back. The cap is on the tray rather than on this
          list, because the notices are part of its height too and there can be several; capping
          only the list let each notice add to the total without limit. Within that cap, while a
          notice stands, the list keeps a floor, so however many there are there is always a
          request to act on. */}
      <div className={`flex-1 overflow-y-auto pb-1 ${rules.restricted || pressured.length > 0 ? 'min-h-[5.5rem]' : ''}`}>
        {codeChanges.map(change => {
          const Icon = change.type === 'worktree' ? GitBranch : Code
          return (
            <div key={change.workpieceId}>
              <button
                type="button"
                onClick={() => code?.onOpen(change.workpieceId)}
                className="group flex w-full cursor-pointer items-center gap-2 px-3 py-1 text-left hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
              >
                <Icon size={13} className="flex-shrink-0 text-kumo-subtle" aria-hidden="true" />
                <span className="min-w-[4rem] flex-1 truncate text-[12px] leading-4 tracking-[-0.15px] text-kumo-default">
                  {change.title}
                </span>
                <ArrowUpRight
                  size={12}
                  weight="bold"
                  aria-hidden="true"
                  className="ml-auto flex-shrink-0 text-kumo-inactive group-hover:text-kumo-default"
                />
              </button>
            </div>
          )
        })}
        {groups.map(group => {
          const vendorId = vendorIdByGatekeeper.get(group.gatekeeperId)
          return (
            <PendingChangeGroupRow
              key={group.gatekeeperId}
              group={group}
              vendorId={vendorId}
              branding={vendorId ? vendorBranding.get(vendorId) : undefined}
              rules={rules}
              expandedActionId={expandedActionId}
              onToggleAction={id => setExpandedActionId(current => current === id ? null : id)}
              // One group at a time: two expanded bodies would push the tray past any height the
              // composer stack can give it.
              open={openGroupId === group.gatekeeperId}
              onToggle={() => setOpenGroupId(current =>
                current === group.gatekeeperId ? null : group.gatekeeperId)}
              actions={actions}
              preview={previewFor?.(group)}
              loadActionCard={loadActionCard}
            />
          )
        })}
      </div>
    </div>
  )
}
