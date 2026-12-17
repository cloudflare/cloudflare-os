import { useMemo, useRef, useState } from 'react'
import { useRouter } from '@tanstack/react-router'
import { agentKeyOf, attentionWords } from '@/automations/agents'
import { useWorkspaceAgents } from '@/automations/useWorkspaceAgents'
import { AddConnection, type AddedConnection } from '@/connections/AddConnection'
import { AGENT_ADDABLE, type AddableService } from '@/connections/connectionChoices'
import { ConnectResource } from '@/connections/SetUpConnection'
import { useDevMode } from '@/hooks/useDevMode'
import { useDocumentTitle } from '@/hooks/useDocumentTitle'
import { useHandler } from '@/hooks/useHandler'
import { CreateTemplate } from '@/library/CreateTemplate'
import { templateScreenshot } from '@/library/templateScreenshot'
import { useMadeTemplates } from '@/library/useMadeTemplates'
import { useTemplateOwner } from '@/library/useTemplateOwner'
import { templateStore } from '@/library/useTemplates'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { useWorkspaces } from '@/workspaces/WorkspacesContext'
import type { GadgetLook, GadgetLookChange } from '@/prefs/preferenceFields'
import { useWorkspaceLooks } from '@/workspaces/useWorkspaceLooks'
import { workspaceLabel } from '@/workspaces/workspaceLabel'
import { GadgetSettingsView, type GadgetSettingsState, type GadgetSettingsTab } from './GadgetSettingsView'
import { boundConnections, InvalidBindingName, type ServiceBindingEditInfo } from './GadgetSettings'
import { templateUpdateStatus } from './templateUpdate'
import { UpdateFromTemplate } from './UpdateFromTemplate'
import { useBindableModels } from './useBindableModels'
import { useGadgetExports } from './useGadgetExports'
import { useBlueprintInfo, useGadgetSettings, useServices } from './useGadgetSettings'

export type GadgetSettingsPaneProps = {
  workspaceId: string
  workpieceId: number
  /** The title to show until the gadget's own arrives, e.g. from the gadget it was opened from. */
  initialTitle?: string
  /** It was opened to change its icon (`HistoryState.pickingIcon`): what the icon can be drawn as starts open, and opens again for each time it is asked. */
  pickingIcon?: number
  tab: GadgetSettingsTab
  onTabChange: (tab: GadgetSettingsTab) => void
  /** Back to the gadget itself. */
  onBack: () => void
  /** It was deleted: go somewhere that still is. */
  onDeleted: () => void
  /** Goes to the page of the workspace it is in. */
  onOpenWorkspace?: () => void
  /** Names the browser's tab, as the page does. Left to whatever is beside, as the side pane's page is. */
  namesTab?: boolean
  /** The chat it is shown from, whose proposed changes an export of it includes. */
  chatId?: number
  /** An update from its template was proposed in this chat, which is where it is tried: go there. */
  onUpdateProposed: (chatId: number) => void
  /** Starts a chat beside it to connect it to something, by its title where it is known. Left out beside a chat, which is where to ask. */
  onConnect?: (title?: string) => void
  /** Goes to the page of an agent it starts, by its spawner's id. */
  onOpenAgent?: (spawnerId: number) => void
  agentHref?: (spawnerId: number) => string
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * A gadget's settings page (`GadgetSettingsView`) over what it shows: the gadget, live, what it is
 * bound to, with the way to add to it (`AddConnection`), the user's models its code can be given, its code as it was last kept, read once the Code tab is shown, and what its template
 * says of it, with whether it has a newer version to update it from, or another template to update it from (`UpdateFromTemplate`).
 */
export const GadgetSettingsPane = ({ workspaceId, workpieceId, initialTitle, pickingIcon, tab, onTabChange, onBack, onDeleted, onOpenWorkspace, namesTab = true, chatId, onUpdateProposed, onConnect, onOpenAgent, agentHref }: GadgetSettingsPaneProps) => {
  const { settings, snapshot } = useGadgetSettings(workspaceId, workpieceId)
  const workspaces = useWorkspaces()
  const workspace = workspaces.status === 'ready' ? workspaces.workspaces.find(({ id }) => id === workspaceId) : undefined
  const look = useWorkspaceLooks()[workspaceId]
  const services = useServices()
  const models = useBindableModels()
  const connection = useConnectionNotice()
  const devMode = useDevMode()
  const gadget = snapshot.status === 'ready' ? snapshot.gadget : undefined
  const title = gadget?.title ?? initialTitle
  const blueprintId = gadget?.upstream?.blueprintId
  const upstream = gadget?.upstream
  const { info: blueprint, refresh: refreshBlueprint } = useBlueprintInfo(workspace?.role === 'use' ? undefined : blueprintId, upstream?.commitId)
  // Only a gadget with code of its own takes an update: one still waiting in a chat has none.
  const updatable = gadget?.commitId !== undefined
  // From the template it follows, where it follows one: one built from scratch follows none.
  const follows = updatable && upstream?.blueprintId !== undefined ? { ...upstream, blueprintId: upstream.blueprintId } : undefined
  // The update dialog, from the template it follows or from another (`other`). Each opening is one
  // of its own (`opening`), so that what was typed and how the last ask went start over.
  const [updating, setUpdating] = useState({ open: false, other: false, opening: 0 })
  const update = (other: boolean) => {
    refreshBlueprint()
    setUpdating((current) => ({ open: true, other, opening: current.opening + 1 }))
  }
  // Adding a connection: not there until it is first asked for, as it reads the user's services.
  const [adding, setAdding] = useState<{ open: boolean; start?: AddableService }>()
  // What was made for it is bound to it, as what its workspace already had is.
  const onAdded = useHandler((made: AddedConnection) => settings.bind(made.gatekeeperId))
  // What a connection is added to, the same from one drawing to the next, so that the dialog is
  // drawn again only as what the gadget is bound to changes.
  const onBind = useHandler((connectionId: number) => settings.bind(connectionId))
  const boundItems = snapshot.status === 'ready' && snapshot.bindings.status === 'ready' ? snapshot.bindings.items : undefined
  const pending = gadget?.chatId !== undefined
  const addingTo = useMemo(
    () => ({ id: workpieceId, title, bound: boundItems && boundConnections(boundItems, services), pending, onBind }),
    [workpieceId, title, boundItems, services, pending, onBind],
  )
  // Not there until it is first asked for, as it reads the templates.
  const [creating, setCreating] = useState<boolean>()
  const made = useMadeTemplates(workspaceId, workpieceId, creating === true || tab !== 'settings')
  const templateChanged = (id: string) => {
    made.refresh()
    if (id === blueprintId) refreshBlueprint()
  }
  const owner = useTemplateOwner(workspaceId, { onChange: templateChanged, onFailed: made.refresh })
  const router = useRouter()
  // Only whoever builds in its workspace gets here, who may save it to their accounts too.
  const exports = useGadgetExports(gadget && { workspaceId, workpieceId, type: 'gadget', chatId }, title ?? '', { saves: true })
  useDocumentTitle(namesTab ? (title ? `Settings · ${title}` : 'Gadget settings') : undefined)
  // Why the last thing asked for was not done.
  const [problem, setProblem] = useState<string>()
  // Per-field look overrides just chosen here, until the gadget echoes each field or the save
  // fails, so choosing a colour never clobbers a custom icon arriving in the background.
  const [chosenLook, setChosenLook] = useState<GadgetLookChange>()
  const saidLook = gadget?.look
  if (chosenLook) {
    const nextIcon = chosenLook.icon !== undefined && (saidLook?.icon !== chosenLook.icon || saidLook?.generating) ? chosenLook.icon : undefined
    const nextColor = chosenLook.color !== undefined && saidLook?.color !== chosenLook.color ? chosenLook.color : undefined
    if (nextIcon !== chosenLook.icon || nextColor !== chosenLook.color) {
      setChosenLook(nextIcon !== undefined || nextColor !== undefined ? { ...(nextIcon !== undefined ? { icon: nextIcon } : {}), ...(nextColor !== undefined ? { color: nextColor } : {}) } : undefined)
    }
  }
  const displayedLook: GadgetLook | undefined = chosenLook
    ? { ...saidLook, ...chosenLook, ...(chosenLook.icon !== undefined ? { generating: undefined } : {}) }
    : saidLook
  // The service connection currently being edited, kept while closing so the dialog doesn't blank.
  const [serviceEdit, setServiceEdit] = useState<{ open: boolean; info?: ServiceBindingEditInfo }>({ open: false })
  // Sequence counter to ignore superseded readServiceEditInfo() responses if the user clicks Edit again or closes.
  const serviceEditSeq = useRef(0)
  // What its agents want of the user, as the workspace's Agents tab says it, by spawner: an agent
  // is found by any of its spawners' ids.
  const { state: agentsState } = useWorkspaceAgents(workspaceId)
  const agentAttention = (spawnerId: number) => {
    const agent = agentsState.status === 'ready' ? agentsState.agents.find(({ key }) => key === agentKeyOf(spawnerId)) : undefined
    const words = agent && attentionWords(agent)
    return agent && words ? { words, tone: agent.waiting > 0 ? 'warning' as const : 'danger' as const } : undefined
  }

  // Asked for by the user: not tried over a lost connection, which says so itself.
  const attempt = (what: string, run: () => Promise<unknown>) => {
    setProblem(undefined)
    if (connection?.blocked()) return
    run().catch((error: unknown) => setProblem(`Couldn’t ${what}: ${messageOf(error)}`))
  }

  // Its settings, connections and code are its workspace's, which whoever it was shared with to
  // use does not build in. The server checks again.
  const state: GadgetSettingsState = workspace?.role === 'use' ? { status: 'shared' }
    : snapshot.status === 'failed' ? { status: 'failed', message: snapshot.message, onRetry: () => settings.restart() }
      : snapshot

  return (
    <>
      <GadgetSettingsView
        state={state.status === 'ready' ? { status: 'ready' } : state}
        gadgetId={workpieceId}
        title={title}
        icon={gadget?.output?.icon}
        look={displayedLook}
        pickingIcon={pickingIcon}
        // Shown at once, as it is chosen, and put back per-field if the server refuses.
        onLookChange={gadget && ((patch) => {
          if (connection?.blocked()) return
          setChosenLook((prev) => ({ ...prev, ...patch }))
          attempt('change the gadget’s icon', () => settings.setLook(patch).catch((error: unknown) => {
            // Only fields still matching this failed patch are reverted; later choices stand.
            setChosenLook((chosen) => {
              if (!chosen) return undefined
              const nextIcon = patch.icon !== undefined && chosen.icon === patch.icon ? undefined : chosen.icon
              const nextColor = patch.color !== undefined && chosen.color === patch.color ? undefined : chosen.color
              return nextIcon !== undefined || nextColor !== undefined
                ? { ...(nextIcon !== undefined ? { icon: nextIcon } : {}), ...(nextColor !== undefined ? { color: nextColor } : {}) }
                : undefined
            })
            throw error
          }))
        })}
        description={blueprint?.description}
        // The template gone, there is nothing to update it from.
        templateUpdate={follows && blueprint !== null ? { status: templateUpdateStatus(follows, blueprint), onUpdate: () => update(false) } : undefined}
        // From another, named by its link or ID: the only way for one that follows none, or whose template is gone.
        templateSwitch={updatable ? { follows: follows !== undefined && blueprint !== null, onSwitch: () => update(true) } : undefined}
        template={gadget && { made: made.templates?.map((each) => (owner.deleteStopped(each.id) ? { ...each, unfinished: 'delete' as const } : each)), onCreate: () => setCreating(true), onEdit: (id, edits) => owner.edit(id, edits, workpieceId), prepareScreenshot: templateScreenshot, readConnections: () => templateStore.connections({ workspaceId, workpieceId }), onRelease: owner.release, onRetry: owner.retry, onDelete: owner.remove, busy: owner.busy, problem: owner.problem, onOpen: (id) => void router.navigate({ to: '/library/templates/$templateId', params: { templateId: id } }) }}
        exports={exports.menu}
        status={exports.status}
        workspace={workspace && { id: workspaceId, title: workspace.title, label: workspaceLabel(workspace.title), look }}
        tab={tab}
        onTabChange={(next) => {
          if (next === 'settings' && tab !== 'settings') refreshBlueprint()
          onTabChange(next)
        }}
        onRename={gadget && ((next) => attempt('rename the gadget', () => settings.rename(next)))}
        problem={problem}
        bindings={snapshot.status === 'ready' ? snapshot.bindings : { status: 'loading' }}
        services={services}
        onConnect={onConnect && (() => onConnect(title))}
        // Not tried over a lost connection, which says so itself.
        onAdd={gadget && ((what) => {
          setProblem(undefined)
          if (!connection?.blocked()) setAdding({ open: true, start: what === 'agent' ? AGENT_ADDABLE : undefined })
        })}
        onUnbind={(name) => attempt(`remove env.${name}`, () => settings.unbind(name))}
        // Said under the name, which keeps what was typed until it is put right.
        onRenameBinding={async (name, next) => {
          if (connection?.blocked()) return { saved: false }
          try {
            await settings.renameBinding(name, next)
            return { saved: true }
          } catch (error) {
            return { saved: false, problem: error instanceof InvalidBindingName ? error.message : `Couldn’t rename env.${name}: ${messageOf(error)}` }
          }
        }}
        models={models ?? {}}
        // Said in the dialog, which stays open under why. Over a lost connection nothing is tried.
        onChangeModel={async (name, modelId, expectedTarget) => {
          if (connection?.blocked()) return false
          await settings.changeModel(name, modelId, expectedTarget)
        }}
        onEditService={(binding) => {
          const seq = ++serviceEditSeq.current
          setProblem(undefined)
          if (connection?.blocked()) return
          settings.readServiceEditInfo(binding.name).then(
            (info) => {
              if (seq === serviceEditSeq.current) setServiceEdit({ open: true, info })
            },
            (error: unknown) => {
              if (seq === serviceEditSeq.current) {
                setProblem(`Couldn’t edit ${binding.resourceTitle || binding.name}: ${messageOf(error)}`)
              }
            },
          )
        }}
        onUpdateAgent={async (spawnerId, setup) => {
          if (connection?.blocked()) return false
          await settings.updateAgent(spawnerId, setup)
        }}
        onDelete={() => attempt('delete the gadget', async () => {
          await settings.remove()
          onDeleted()
        })}
        onBack={onBack}
        onOpenWorkspace={onOpenWorkspace}
        onOpenAgent={onOpenAgent}
        agentAttention={agentAttention}
        agentHref={agentHref}
        showsCodeNames={devMode}
        ids={devMode ? [
          { title: 'Gadget ID', value: String(workpieceId) },
          { title: 'Workspace ID', value: workspaceId },
          ...(chatId === undefined ? [] : [{ title: 'Chat ID', value: String(chatId) }]),
          ...(gadget?.commitId === undefined ? [] : [{ title: 'Commit', value: gadget.commitId }]),
          ...(blueprintId === undefined ? [] : [{ title: 'Blueprint ID', value: blueprintId }]),
        ] : undefined}
      />
      {exports.dialogs}
      {serviceEdit.info && (
        <ConnectResource
          key={`${serviceEdit.info.binding.name}:${serviceEdit.info.binding.target}`}
          open={serviceEdit.open}
          onOpenChange={(open) => {
            if (!open) serviceEditSeq.current++
            setServiceEdit((current) => ({ ...current, open }))
          }}
          vendorId={serviceEdit.info.vendorId}
          name={services.get(serviceEdit.info.vendorId)?.name ?? serviceEdit.info.vendorId}
          logoUrl={services.get(serviceEdit.info.vendorId)?.logoUrl}
          resourceTypeId={serviceEdit.info.resourceTypeId}
          resourceUrlPattern={serviceEdit.info.typeUrlPattern}
          resourceUrl={serviceEdit.info.resourceUrl}
          initialAccountId={serviceEdit.info.accountId}
          lockResourceType
          title={`Edit ${services.get(serviceEdit.info.vendorId)?.name ?? serviceEdit.info.vendorId}`}
          accept={{ label: 'Save changes', pending: 'Saving…' }}
          notice={serviceEdit.info.hookCount > 0
            ? `This connection has ${serviceEdit.info.hookCount === 1 ? '1 hook' : `${serviceEdit.info.hookCount} hooks`} on this gadget. Editing this binding won’t update or remove existing hooks.`
            : undefined}
          onConnect={async (accountId, resourceUrl) => {
            const info = serviceEdit.info!
            await settings.rebindService(info.binding.name, info.binding.target, accountId, resourceUrl)
          }}
        />
      )}
      {gadget && creating !== undefined && (
        <CreateTemplate gadget={{ workspaceId, workpieceId, title: title ?? '' }} open={creating} onOpenChange={setCreating} onReleased={templateChanged} />
      )}
      {gadget && adding !== undefined && (
        <AddConnection
          workspaceId={workspaceId}
          open={adding.open}
          // Put away, it keeps the page it was at, which is the one that closes.
          onOpenChange={(open) => setAdding((current) => current && { ...current, open })}
          to={title ? `“${title}”` : 'this gadget'}
          start={adding.start}
          onAdded={onAdded}
          gadget={addingTo}
        />
      )}
      {updatable && (
        <UpdateFromTemplate
          // Each opening afresh, with nothing typed and nothing said of the last ask.
          key={updating.opening}
          open={updating.open}
          onOpenChange={(open) => setUpdating((current) => ({ ...current, open }))}
          workspaceId={workspaceId}
          gadgetId={workpieceId}
          title={title ?? ''}
          upstream={follows}
          template={follows ? blueprint : null}
          other={updating.other}
          onChecked={refreshBlueprint}
          onProposed={onUpdateProposed}
        />
      )}
    </>
  )
}
