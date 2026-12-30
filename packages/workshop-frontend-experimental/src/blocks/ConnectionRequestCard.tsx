import { useState } from 'react'
import { Badge } from '@cloudflare/kumo'
import { AiMagicIcon, ConnectIcon, RoboticIcon, SecurityWarningIcon, Share08Icon } from '@/components/icons'
import { Banner, Button } from '@gadgets/ui'
import type { ConnectNotice } from '@gadgets/workshop-shared/connect-preflight'
import { Card } from '@/components/Card'
import { usePending, type ActionResult } from './usePending'

export type ConnectionRequestCardProps = {
  vendorName: string
  /**
   * It asks for what the Workshop has of its own rather than a service's: an agent of a gadget's
   * own, which is set up, or one of the user's models, which is added. It says so, with a robot or
   * the models' sparkle, whatever the service it is asked through is called.
   */
  own?: 'agent' | 'model'
  logoUrl?: string
  /** What is being asked for: the kind of resource, or its address. */
  scope?: string
  /** Why the agent wants it, in its own words. */
  reason: string
  /**
   * Warning shown on pending requests when connecting this resource would block collaborators,
   * with the way to share it at its service where there is one.
   */
  warning?: ConnectNotice
} & (
  | { state: 'pending'; onSetUp: () => ActionResult; onDeny: () => ActionResult }
  | { state: 'connected' | 'denied' }
)

// What the card asks for, and says once it is done, where it is the Workshop's own.
const ASKS = { agent: 'Set up an agent', model: 'Add an AI model' }
const DONE = { agent: 'Set up', model: 'Added' }

/**
 * The agent asking for access to something the user has not connected. It stays a card once
 * answered, saying how, so the answer stands out in the conversation.
 */
export const ConnectionRequestCard = ({ vendorName, own, logoUrl, scope, reason, warning, ...props }: ConnectionRequestCardProps) => {
  const [pending, run] = usePending()
  const [logoFailed, setLogoFailed] = useState(false)

  return (
    <Card>
      <div className="flex items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center overflow-hidden rounded-full bg-kumo-fill text-kumo-default">
          {own === 'agent' ? <RoboticIcon aria-hidden="true" className="size-5" />
            : own === 'model' ? <AiMagicIcon aria-hidden="true" className="size-5" />
            : logoUrl && !logoFailed ? <img src={logoUrl} alt="" className="size-6 object-contain" onError={() => setLogoFailed(true)} />
            : <ConnectIcon aria-hidden="true" className="size-5" />}
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-kumo-default">{own ? ASKS[own] : `Connect ${vendorName}`}</span>
            {scope && <Badge variant="outline">{scope}</Badge>}
            {props.state === 'connected' && <Badge variant="success">{own ? DONE[own] : 'Connected'}</Badge>}
            {props.state === 'denied' && <Badge variant="error">Denied</Badge>}
          </div>
          {reason && <p className="text-sm text-kumo-subtle">{reason}</p>}
        </div>
      </div>
      {props.state === 'pending' && warning && (
        <Banner
          tone="warning"
          icon={<SecurityWarningIcon aria-hidden="true" className="size-5" />}
          title={warning.title}
          description={warning.description}
        />
      )}
      {props.state === 'pending' && (
        <div className="flex flex-wrap justify-end gap-2">
          {/* What clears the warning: sharing it at its service. */}
          {warning?.action && (
            <Button variant="ghost" icon={Share08Icon} onClick={() => { window.open(warning.action!.url, '_blank', 'noopener,noreferrer') }} className="me-auto">
              {warning.action.label}
            </Button>
          )}
          <Button disabled={pending} onClick={() => run(props.onDeny)}>Deny</Button>
          <Button variant="primary" disabled={pending} onClick={() => run(props.onSetUp)}>Set up</Button>
        </div>
      )}
    </Card>
  )
}
