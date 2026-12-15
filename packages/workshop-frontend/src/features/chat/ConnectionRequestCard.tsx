import { Warning } from '@phosphor-icons/react'
import { SparkleIcon } from '@phosphor-icons/react'
import { AI_MODEL_CONNECTION_ID, type AiChatMessage } from '@gadgets/workshop-shared/api'
import { GatekeeperIcon } from '../../components/GatekeeperIcon'
import type { ConnectNotice } from '../sharing/connectAccessWarning'

/**
 * The agent asking for something it does not have: a service's resource to connect, an agent
 * spawner, or one of the user's own models, which is added rather than connected. It stays a card
 * once answered, saying how.
 */
export const ConnectionRequestCard = ({ request, processing, warning, onSetUp, onDeny }: {
  request: AiChatMessage & { type: 'connectionRequest' }
  /** Its answer is on its way, so neither button can be pressed again. */
  processing: boolean
  /** Warning shown on pending requests when connecting this resource would block collaborators. */
  warning?: ConnectNotice
  onSetUp: () => void
  onDeny: () => void
}) => {
  const model = request.vendorId === AI_MODEL_CONNECTION_ID
  const stateLabel = request.state === 'accepted' ? (model ? 'Added' : 'Connected')
    : request.state === 'denied' ? 'Denied' : null
  const stateLabelCls = request.state === 'denied' ? 'text-kumo-danger' : 'text-kumo-success'
  const scope = request.resourceTitle ?? request.resourceUrl

  return (
    <div className="group/work max-w-[860px] text-[14px] leading-5 tracking-[-0.25px] text-kumo-subtle">
      <div className="rounded-2xl border border-kumo-line bg-kumo-base px-4 py-3">
        <div className="flex items-start gap-3">
          {model ? (
            <div className="grid h-9 w-9 flex-shrink-0 place-items-center rounded-lg bg-kumo-tint text-kumo-subtle">
              <SparkleIcon size={18} aria-hidden="true" />
            </div>
          ) : (
            <GatekeeperIcon
              vendorId={request.vendorId}
              logoUrl={request.vendorLogoUrl}
              className="h-9 w-9 flex-shrink-0 rounded-lg"
            />
          )}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="font-medium text-kumo-default">
                {model ? 'Add an AI model' : `Connect ${request.vendorName}`}
              </span>
              {scope && (
                <span className="rounded-full bg-kumo-tint px-2 py-0.5 text-[11px] leading-4 text-kumo-subtle">
                  {scope}
                </span>
              )}
              {stateLabel && (
                <span className={`text-[12px] font-medium ${stateLabelCls}`}>
                  {stateLabel}
                </span>
              )}
            </div>
            {request.reason && (
              <p className="mt-1 text-[13px] leading-[18px] text-kumo-subtle">
                {request.reason}
              </p>
            )}
          </div>
          {request.state === 'pending' && (
            <div className="ml-3 flex flex-shrink-0 items-center gap-2 self-center text-[13px] leading-4">
              <button
                type="button"
                onClick={onDeny}
                disabled={processing}
                className="cursor-pointer rounded-md px-2 py-1 font-medium text-kumo-inactive transition-colors duration-150 ease-out hover:text-kumo-danger focus-visible:text-kumo-danger focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40"
              >
                Deny
              </button>
              <button
                type="button"
                onClick={onSetUp}
                disabled={processing}
                className="cursor-pointer rounded-md bg-kumo-brand px-3 py-1 font-medium text-white transition-[opacity,transform] duration-150 ease-out hover:opacity-90 focus-visible:outline-none active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
              >
                Set up
              </button>
            </div>
          )}
        </div>
        {request.state === 'pending' && warning && (
          <div role="alert" className="mt-3 flex items-start gap-2 rounded-lg border border-l-2 border-l-kumo-warning border-y-kumo-line border-r-kumo-line bg-kumo-tint px-3 py-2 text-[12px] leading-[18px] tracking-[-0.15px] text-kumo-default">
            <Warning size={14} weight="fill" className="mt-0.5 shrink-0 text-kumo-warning" />
            <div className="min-w-0">
              <p className="font-medium">{warning.title}</p>
              {warning.description && <p className="text-kumo-subtle">{warning.description}</p>}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
