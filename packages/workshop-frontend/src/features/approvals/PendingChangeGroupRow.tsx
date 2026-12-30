import { Badge, Button, Tooltip } from '@cloudflare/kumo'
import { ArrowSquareOut, CaretRight, Lightning } from '@phosphor-icons/react'
import { GatekeeperIcon } from '../../components/GatekeeperIcon'
import type { VendorBranding } from '../../useVendorBranding'
import { ReviewRequest } from './ReviewRequest'
import {
  canOfferAlwaysApprove, isAutoApproved, type AutoApprovalRules,
} from './autoApprovalRules'
import {
  branchChatId, describeGroupSize, isFromElsewhere, needsReview, OUTCOME_UNKNOWN_COPY,
  type PendingChange, type PendingChangeGroup,
} from './pendingChangeGroups'

/** What the tray can do with one request, once the user drills into it. */
export interface PendingChangeActions {
  processing: ReadonlySet<number>
  onApprove: (entry: PendingChange) => void
  onReject: (entry: PendingChange) => void
  /** Enables a standing rule for the request's kind on its connection. */
  onAlwaysApprove: (entry: PendingChange) => void
  /** Opens the pane where a standing rule is turned off again. */
  onManageRules: () => void
  /**
   * Whether a request is approved on its own. Most apply when their chat's changes are accepted.
   */
  canApprove: (entry: PendingChange) => boolean
  /** Tries again to apply a request that failed to. */
  onRetry: (entry: PendingChange) => void
}

/**
 * One connection's row in the tray, and its requests once opened.
 *
 * The body scrolls rather than growing without limit: a single request can carry a whole JSON
 * document, and while restricted the field caps are deliberately dropped. `ReviewRequest` keeps
 * each request's controls in its header, so a decision stays reachable however far the body is
 * scrolled.
 */
export const PendingChangeGroupRow = ({
  group,
  vendorId,
  branding,
  rules,
  expandedActionId,
  onToggleAction,
  open,
  onToggle,
  actions,
  preview,
  loadActionCard,
}: {
  group: PendingChangeGroup
  vendorId?: string
  branding?: VendorBranding
  rules: AutoApprovalRules
  expandedActionId: number | null
  onToggleAction: (actionId: number) => void
  open: boolean
  onToggle: () => void
  actions: PendingChangeActions
  /**
   * What `onOpen` draws beside the chat, by its name: the connection's content, or one file of a
   * connection that reaches several. Absent when there is nothing to draw.
   */
  preview?: { title: string, onOpen: () => void }
  loadActionCard?: (actionId: number) => Promise<string | null>
}) => {
  const autoApprovedCount = group.entries.filter(entry => isAutoApproved(entry, rules)).length
  // Nothing in this group is something the open chat asked for, so the row says so once rather
  // than every request inside it repeating the same sentence. This is also why the group sorts
  // below the ones this conversation did ask for.
  const allElsewhere = isFromElsewhere(group)
  // Said on the row too, since its requests are hidden until it is opened.
  const flagged = group.entries.some(needsReview)
  // The preview button does not shrink, so in a narrow pane the badges leave the row to it: there
  // they had no room for more than their icons, and those ran under the button.
  const badgeClass = `flex min-w-0 shrink items-center gap-1 text-[11.5px] leading-4 text-kumo-inactive ${preview ? '@max-xs:hidden' : ''}`

  return (
    <div className="@container border-t border-kumo-line/70 first:border-t-0">
      <div className="relative flex items-center gap-2.5 px-3.5 py-2">
        {/* The whole row opens the group, the caret after the preview button included: the
            button's own box ends before them, so its click target is stretched over the row. */}
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left after:absolute after:inset-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
        >
          <GatekeeperIcon
            vendorId={vendorId}
            fallbackText={group.title}
            logoUrl={branding?.logoUrl}
            color={branding?.color}
            size={14}
            className="h-6 w-6 rounded-md"
          />
          <span className={`min-w-[4rem] flex-1 truncate text-[12.5px] leading-[17px] tracking-[-0.15px] text-kumo-default ${flagged ? 'font-semibold' : 'font-medium'}`}>
            {group.title}
          </span>
          {flagged && <Badge variant="warning" className="flex-shrink-0">Needs review</Badge>}
          <span className="flex-shrink-0 text-[11.5px] leading-4 text-kumo-inactive">
            {describeGroupSize(group)}
          </span>
          {allElsewhere && (
            // Gives way to the connection's name rather than taking its width: at the narrowest
            // pane these badges together left the title nothing, and the name is what tells the
            // user which service is waiting. Both badges are repeated inside the group.
            <span className={badgeClass}>
              <ArrowSquareOut size={11} className="flex-shrink-0" aria-hidden="true" />
              <span className="truncate">Asked elsewhere</span>
            </span>
          )}
          {autoApprovedCount > 0 && (
            <span className={badgeClass}>
              <Lightning size={11} weight="fill" className="flex-shrink-0" aria-hidden="true" />
              <span className="truncate">
                {autoApprovedCount === group.entries.length
                  ? 'Standing rule'
                  : `${autoApprovedCount} on a standing rule`}
              </span>
            </span>
          )}
        </button>
        {preview && (
          <Button
            variant="secondary"
            size="sm"
            onClick={preview.onOpen}
            aria-label={`Preview ${preview.title}`}
            className="relative flex-shrink-0"
          >
            Preview
          </Button>
        )}
        <CaretRight
          size={12}
          weight="bold"
          aria-hidden="true"
          // Turned, it would lie over the row's click target and take the click that closes the group.
          className={`pointer-events-none flex-shrink-0 text-kumo-inactive transition-transform duration-150 ${open ? 'rotate-90' : ''}`}
        />
      </div>

      {open && (
        <div className="border-t border-kumo-line/70 bg-kumo-base">
          {/* Only the requests scroll, and they are capped below the tray's own cap so an open
              group still leaves room for its header, its footer and a glimpse of the next
              connection. Both caps track the window, so the relationship holds on a short one
              too — otherwise the footer with the group's own actions is sliced off. A single
              request can carry a whole JSON document. */}
          <div className="max-h-[min(18rem,20vh)] overflow-y-auto">
            {group.entries.map(entry => {
              // A rule covers this one, so the kernel may apply it unasked, with the rest of its
              // chat's (see Overseer.setAutoApprovedActionKind()). The controls stay, though: an
              // automatic apply stops for good at one that fails, and a request nobody can decide
              // here would be stranded with nothing saying why. One being applied right now
              // refuses a second decision, whoever sends it.
              const ruled = isAutoApproved(entry, rules)
              // An apply stops at the first request that fails, and what its own chat, or no
              // chat, queued behind it on the connection waits for it to be retried or denied.
              // Whether another's requests wait too depends on the order the connection applies
              // them in, which is not known here.
              const failedBefore = group.entries.find(other => other.id < entry.id &&
                other.applyError && branchChatId(other) === branchChatId(entry))
              return (
                <div key={entry.id}>
                  {!allElsewhere && entry.origin === 'elsewhere' && (
                    // A mixed group: this one sits beside requests the conversation does account
                    // for, so saying where it came from keeps it from reading as something this
                    // conversation did. A wholly-elsewhere group says it once, on its row.
                    <p className="m-0 flex items-center gap-1.5 px-5 pt-2 text-[11.5px] leading-4 text-kumo-inactive">
                      <ArrowSquareOut size={11} aria-hidden="true" />
                      Asked elsewhere in this workspace
                    </p>
                  )}
                  {ruled && (
                    <p className="m-0 flex flex-wrap items-center gap-x-1.5 bg-kumo-tint/60 px-5 pt-2 text-[11.5px] leading-4 text-kumo-inactive">
                      Standing rule enabled.
                      <button
                        type="button"
                        onClick={actions.onManageRules}
                        className="cursor-pointer text-kumo-default underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
                      >
                        Manage rule
                      </button>
                    </p>
                  )}
                  {entry.applyError && (
                    <p
                      role="alert"
                      className="m-0 flex flex-wrap items-center gap-x-1.5 px-5 pt-2 text-[11.5px] leading-4 text-kumo-danger"
                    >
                      <span className="min-w-0">
                        Could not apply: {entry.applyError.message}
                        {entry.applyError.outcomeUnknown && ` ${OUTCOME_UNKNOWN_COPY}`}
                      </span>
                      {entry.applyError.retryable && (
                        <button
                          type="button"
                          onClick={() => actions.onRetry(entry)}
                          disabled={actions.processing.has(entry.id)}
                          className="cursor-pointer text-kumo-default underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          Retry
                        </button>
                      )}
                    </p>
                  )}
                  {failedBefore && (
                    <div className="flex px-5 pt-2">
                      <Tooltip content={`Waiting on "${failedBefore.description.title}" above it.`} asChild>
                        <span className="inline-flex">
                          <Badge variant="neutral">Blocked</Badge>
                        </span>
                      </Tooltip>
                    </div>
                  )}
                  <ReviewRequest
                    record={entry}
                    restricted={rules.restricted}
                    showResource={false}
                    expanded={expandedActionId === entry.id}
                    processing={actions.processing.has(entry.id)}
                    onToggle={() => onToggleAction(entry.id)}
                    loadActionCard={loadActionCard}
                    decide={{
                      onApprove: actions.canApprove(entry) ? () => actions.onApprove(entry) : undefined,
                      onReject: () => actions.onReject(entry),
                      // A rule applies only a chat's own requests, not what staging holds.
                      onAlwaysApprove: branchChatId(entry) !== undefined &&
                        canOfferAlwaysApprove(entry, rules)
                        ? () => actions.onAlwaysApprove(entry)
                        : undefined,
                    }}
                  />
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
