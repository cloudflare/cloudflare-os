import { memo, useMemo, useState, type ReactNode } from 'react'
import type { RpcPromise } from 'capnweb'
import type { GatekeeperClient } from '@gadgets/workshop-shared/api'
import type { ResourceDescription } from '@gadgets/workshop-shared/gatekeeper'
import { AddConnectionDialog, type ExistingConnection } from '@/blocks/AddConnectionDialog'
import { AdminConnectionDialog } from '@/blocks/AdminConnectionDialog'
import { ChatModelDialog } from '@/blocks/ChatModelDialog'
import { useBindableModels } from '@/gadgets/useBindableModels'
import { Dialog } from '@gadgets/ui'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { useServerConfig } from '@/rpc/serverConfig'
import type { ConnectionGadget } from './agentAccess'
import { ADMIN_CHOICE, ADMIN_KEY, ADMIN_SERVICE, AGENT_CHOICE, AGENT_KEY, AGENT_SERVICE, MODEL_CHOICE, MODEL_KEY, MODEL_SERVICE, serviceChoices, type AddableConnection, type AddableService } from './connectionChoices'
import { resourceOfUrl } from './connectionList'
import { ConnectResource, MakeAgent } from './SetUpConnection'
import { useConnections } from './useConnections'
import { useOffersAdminConnection } from './useOffersAdminConnection'
import { useWorkspaceConnections } from './useWorkspaceConnections'
import type { WorkspaceConnection } from './workspaceConnections'

/**
 * How a connection was made: to a resource through one of the user's accounts (`newGatekeeper`),
 * to one of their models (`newAiModelGatekeeper`), as an agent of that name with that model
 * (`newAgentSpawnerGatekeeper`), or as the deployment's admin connection (`newAdminGatekeeper`),
 * so that it can be made again in another workspace.
 */
export type ConnectionSource = { accountId: number; resourceUrl: string } | { modelId: string } | { agent: { name: string; modelId: string; /** How many of its workspace's connections it was given, which no other workspace has. */ grants?: number; /** Set when its web access was turned off (`AgentSpawnerConfig.webAccess`), so it is made again so. */ webAccess?: false } } | { admin: true }

/** A connection just made in a workspace (`newGatekeeper`), as much of it as is shown. */
export type AddedConnection = {
  gatekeeperId: number
  /** The workspace it was made in, whose connection `gatekeeperId` is. */
  workspaceId: string
  source: ConnectionSource
  description: ResourceDescription
  vendorId: string
  service: { name: string; logoUrl?: string; color?: string; glyph?: ReactNode }
  /** What kind of resource it is, as its service names it: "Repository". */
  kind: string
}

export type AddConnectionProps = {
  workspaceId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /** What it is added to, as the dialogs say it: "this chat". */
  to: string
  /**
   * The service chosen before it was opened, as from the + menu: it opens at which of that
   * service's kinds, or at setting up the one it has, where Back goes to everything there is.
   */
  start?: AddableService
  /** Hands the connection to what it was added for; the dialogs close once it resolves. */
  onAdded: (connection: AddedConnection) => Promise<void>
  /**
   * The gadget it is added to, from its settings. The connections its workspace has that it is not
   * bound to are then listed first, each given as it is (`onBind`, by the connection's id), and
   * an agent made here starts with access to the gadget and to what it is bound to.
   */
  gadget?: ConnectionGadget & { onBind: (connectionId: number) => Promise<void> }
}

// What it opens at setting up: the one kind of a service chosen for it that has no other.
const onlyKind = (service: AddableService | undefined) => (service?.kinds.length === 1 ? service.kinds[0] : undefined)

// One of the workspace's connections as the list draws it: what it reaches, over what it goes through.
const existingOf = ({ id, title, kind, service, vendorId, model }: WorkspaceConnection): ExistingConnection => ({
  key: String(id),
  title,
  ...(kind === 'agent' ? { service: AGENT_SERVICE, description: model ? `Agent · thinks with ${model}` : 'Agent' }
    : kind === 'admin' ? { service: ADMIN_SERVICE, description: ADMIN_CHOICE.description }
      : { service: service ?? { name: vendorId ?? title }, description: service?.name }),
})

/**
 * Adds a connection to a chat, as the user chose rather than an agent asked: what to connect
 * (`AddConnectionDialog`), from one of their models, an agent, the deployment's admin connection
 * where it is offered (`useOffersAdminConnection`), and every kind of resource of the
 * services that can be connected, those the user has an account on first; then which one, in that service's own form
 * (`ConnectResource`), making it in the workspace (`newGatekeeper`) and handing it over. Added to
 * a `gadget`, what its workspace already has comes first, given as it is. Drawn
 * again only for props of its own, not with the chat it is in as each word of a reply comes: a
 * stable `onAdded` keeps it so.
 */
export const AddConnection = memo(function AddConnection({ workspaceId, open, onOpenChange, to, start, onAdded, gadget }: AddConnectionProps) {
  const { api } = useApi()
  const connection = useConnectionNotice()
  const feedbackReports = useServerConfig()?.feedbackReports === true
  const { state } = useConnections()
  // What is being set up, whose form is the page shown, until Back. It stays after closing, so
  // that the page shown is the one that closes; each opening starts at choosing, or at the one
  // kind of the service chosen for it.
  const [chosen, setChosen] = useState<AddableConnection | undefined>(open ? onlyKind(start) : undefined)
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) setChosen(onlyKind(start))
  }
  // The service chosen for it, where it has several kinds to choose among: only those are listed.
  const within = start && start.kinds.length > 1 ? start : undefined
  const models = useBindableModels()
  // Only a gadget is given what its workspace has as it is; a chat's is made for it.
  const held = useWorkspaceConnections(workspaceId, open && gadget !== undefined)
  // One is enough: where the workspace has it already, that one is what is given.
  const offersAdmin = useOffersAdminConnection({ workspaceId, wanted: open }) && !held?.some(({ kind }) => kind === 'admin')

  const choices = useMemo(() => (state.status === 'ready' ? serviceChoices(state.connections) : undefined), [state])
  const everything = useMemo(() => choices && [MODEL_CHOICE, AGENT_CHOICE, ...(offersAdmin ? [ADMIN_CHOICE] : []), ...choices], [choices, offersAdmin])
  const offered = within ? within.kinds : everything
  const bound = gadget?.bound
  const existing = useMemo(
    () => (held && bound ? held.filter(({ id }) => !bound.some((each) => each.id === id)).map(existingOf) : []),
    [held, bound],
  )

  return (
    // One dialog that goes from the choice to its service's form and back as pages, rather than
    // one put away for another. Each kind is a page of its own, so its form starts afresh.
    <Dialog open={open} onOpenChange={onOpenChange} wide={chosen !== undefined && 'vendorId' in chosen} page={chosen ? { key: chosen.key, depth: 1 } : { key: within?.key ?? '', depth: 0 }}>
      {!chosen ? (
        <AddConnectionDialog
          open={open}
          onOpenChange={onOpenChange}
          to={to}
          service={within?.service.name}
          choices={offered}
          problem={!within && state.status === 'failed' ? `Couldn’t read your services: ${state.message}` : undefined}
          onChoose={(choice) => setChosen(offered?.find(({ key }) => key === choice.key))}
          existing={gadget && !within ? {
            connections: existing,
            onUse: async ({ key }) => {
              if (connection?.blocked()) return
              await gadget.onBind(Number(key))
              onOpenChange(false)
            },
          } : undefined}
        />
      ) : chosen.key === AGENT_KEY ? (
        <MakeAgent
          workspaceId={workspaceId}
          open={open}
          onOpenChange={onOpenChange}
          onBack={() => setChosen(undefined)}
          gadget={gadget}
          onMade={async ({ agent, setup }) => {
            const [gatekeeperId, description] = await Promise.all([agent.getId(), agent.describe()])
            // What it was given here is this workspace's, so it cannot be made again in another as it is: that is said there, rather than making it with nothing.
            await onAdded({ gatekeeperId, workspaceId, source: { agent: { name: setup.name, modelId: setup.modelId, grants: setup.access.length, ...(setup.webAccess ? {} : { webAccess: false as const }) } }, description: { ...description, title: setup.name }, vendorId: AGENT_KEY, service: AGENT_SERVICE, kind: 'Agent' })
          }}
        />
      ) : chosen.key === ADMIN_KEY ? (
        <AdminConnectionDialog
          open={open}
          onOpenChange={onOpenChange}
          onBack={() => setChosen(undefined)}
          feedbackReports={feedbackReports}
          onAdd={async () => {
            if (connection?.blocked()) return false
            // Disposed by hand: `using` is not lowered for every browser this runs in.
            const overseer = api.openWorkspace(workspaceId)
            // Refused by the server unless the user owns the workspace and is a deployment admin now.
            const gatekeeper = overseer.newAdminGatekeeper()
            try {
              const [gatekeeperId, description] = await Promise.all([gatekeeper.getId(), gatekeeper.describe()])
              await onAdded({ gatekeeperId, workspaceId, source: { admin: true }, description, vendorId: ADMIN_KEY, service: ADMIN_SERVICE, kind: ADMIN_CHOICE.title })
            } finally {
              gatekeeper[Symbol.dispose]()
              overseer[Symbol.dispose]()
            }
          }}
        />
      ) : !('vendorId' in chosen) ? (
        <ChatModelDialog
          open={open}
          onOpenChange={onOpenChange}
          models={models?.models}
          stale={models !== undefined && models.api !== api}
          initialModel={models?.initial}
          onBack={() => setChosen(undefined)}
          onAdd={async (modelId) => {
            if (connection?.blocked()) return false
            // Disposed by hand: `using` is not lowered for every browser this runs in.
            const overseer = api.openWorkspace(workspaceId)
            const gatekeeper = overseer.newAiModelGatekeeper(modelId)
            try {
              const [gatekeeperId, description] = await Promise.all([gatekeeper.getId(), gatekeeper.describe()])
              const name = models?.models.find(({ id }) => id === modelId)?.name ?? description.title
              await onAdded({ gatekeeperId, workspaceId, source: { modelId }, description: { ...description, title: name }, vendorId: MODEL_KEY, service: MODEL_SERVICE, kind: 'AI model' })
            } finally {
              gatekeeper[Symbol.dispose]()
              overseer[Symbol.dispose]()
            }
          }}
        />
      ) : (
        <ConnectResource
          open={open}
          onOpenChange={onOpenChange}
          workspaceId={workspaceId}
          gadgetId={gadget?.id}
          vendorId={chosen.vendorId}
          name={chosen.service.name}
          logoUrl={chosen.service.logoUrl}
          resourceUrlPattern={chosen.urlPattern}
          resource={chosen.title}
          onBack={() => setChosen(undefined)}
          onConnect={async (accountId, resourceUrl) => {
            // Disposed by hand: `using` is not lowered for every browser this runs in.
            const overseer = api.openWorkspace(workspaceId)
            // Typed as nullable, but never null: it throws instead. Pipelined, so what it is comes with it.
            const gatekeeper = overseer.newGatekeeper(accountId, resourceUrl) as RpcPromise<GatekeeperClient<never>>
            try {
              const [gatekeeperId, description] = await Promise.all([gatekeeper.getId(), gatekeeper.describe()])
              // What was chosen, which in a group may be any of its kinds.
              const kind = resourceOfUrl(chosen.kinds, resourceUrl)?.title ?? chosen.title
              await onAdded({ gatekeeperId, workspaceId, source: { accountId, resourceUrl }, description, vendorId: chosen.vendorId, service: chosen.service, kind })
            } finally {
              gatekeeper[Symbol.dispose]()
              overseer[Symbol.dispose]()
            }
          }}
        />
      )}
    </Dialog>
  )
})
