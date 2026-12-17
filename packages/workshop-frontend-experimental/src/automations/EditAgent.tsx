import { useEffect, useState } from 'react'
import type { AgentSpawnerInfo } from '@gadgets/workshop-shared/api'
import { Button } from '@gadgets/ui'
import { EditAgentDialog, type AgentEnvRow } from '@/blocks/EditAgentDialog'
import { PencilEdit02Icon } from '@/components/icons'
import { useWorkspaceConnections } from '@/connections/useWorkspaceConnections'
import { agentEnvProblem } from '@/gadgets/GadgetSettings'
import { useBindableModels } from '@/gadgets/useBindableModels'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { agentEditRows } from './agentEdit'
import type { AgentGadget } from './agents'

const LIST = new Intl.ListFormat('en', { type: 'conjunction' })

export type EditAgentProps = {
  workspaceId: string
  /** The agent: its spawner's id. */
  spawnerId: number
  /** The gadgets that start it, which it can be given. */
  gadgets: readonly AgentGadget[]
  /** It was saved: what shows it reads it again. */
  onSaved: () => void
  /** It was deleted (its connection removed, `remove()`): what showed it goes elsewhere. */
  onDeleted?: () => void
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * The way to edit an agent from its own page: a button, and the dialog a gadget's settings edit
 * it with (`EditAgentDialog`), for its name, the model it thinks with and what its runs can use.
 * An agent is its workspace's, so what it can be given here is the workspace's (`agentEditRows`).
 * It is read as it is now each time the button is pressed (`listAgentSpawners()`, with the
 * workspace's connections), and the dialog opens once it is; why it could not be read, or that
 * it is gone, is said under the button. Saved in place (`updateAgentSpawner`), so its runs stay
 * its own.
 */
export const EditAgent = ({ workspaceId, spawnerId, gadgets, onSaved, onDeleted }: EditAgentProps) => {
  const { api } = useApi()
  const notice = useConnectionNotice()
  const [open, setOpen] = useState(false)
  // The agent as it was when the button was last pressed, or why it could not be read.
  const [read, setRead] = useState<{ spawner?: AgentSpawnerInfo; problem?: string }>()
  const connections = useWorkspaceConnections(workspaceId, open)
  const models = useBindableModels(open)

  useEffect(() => {
    if (!open) return
    let current = true
    // Disposed by hand: `using` is not lowered for every browser this runs in.
    const overseer = api.openWorkspace(workspaceId)
    overseer.listAgentSpawners().then(
      (spawners) => {
        if (!current) return
        const spawner = spawners.find(({ id }) => id === spawnerId)
        setRead(spawner ? { spawner } : { problem: 'This agent was deleted.' })
        if (!spawner) setOpen(false)
      },
      (error: unknown) => {
        if (!current) return
        setRead({ problem: `Couldn’t read the agent: ${messageOf(error)}` })
        setOpen(false)
      },
    ).finally(() => overseer[Symbol.dispose]())
    return () => {
      current = false
    }
  }, [open, api, workspaceId, spawnerId])

  // What the dialog edits, kept as it was read for as long as the dialog is there, closing included.
  const [editing, setEditing] = useState<{ spawner: AgentSpawnerInfo; rows: AgentEnvRow[] }>()
  if (open && read?.spawner && connections && editing?.spawner !== read.spawner) setEditing({ spawner: read.spawner, rows: agentEditRows(read.spawner, gadgets, connections) })
  const ready = open && editing !== undefined && editing.spawner === read?.spawner
  return (
    <>
      <Button
        variant="secondary"
        icon={PencilEdit02Icon}
        disabled={open && !ready}
        onClick={() => {
          if (notice?.blocked()) return
          setRead(undefined)
          setOpen(true)
        }}
      >
        Edit
      </Button>
      {read?.problem && <p role="alert" className="text-sm text-kumo-danger">{read.problem}</p>}
      {editing && (
        <EditAgentDialog
          open={ready}
          onOpenChange={setOpen}
          initialName={editing.spawner.config.displayName}
          initialModelId={editing.spawner.config.modelId}
          initialModelName={editing.spawner.modelName}
          models={models?.models?.filter(({ kind }) => kind === 'language')}
          initialEnv={editing.rows}
          validateEnv={agentEnvProblem}
          onSave={async (setup) => {
            if (notice?.blocked()) return false
            const overseer = api.openWorkspace(workspaceId)
            try {
              await overseer.updateAgentSpawner(spawnerId, setup)
            } finally {
              overseer[Symbol.dispose]()
            }
            onSaved()
          }}
          onDelete={onDeleted && (async () => {
            if (notice?.blocked()) return false
            const overseer = api.openWorkspace(workspaceId)
            const agent = overseer.getGatekeeperById(spawnerId)
            try {
              // Chats that read through it keep it, as the kernel asks them to be looked for first: said by name.
              const using = await agent.listChatsUsing()
              if (using.length > 0) {
                const titles = LIST.format(using.slice(0, 3).map(({ title }) => `“${title || 'Untitled chat'}”`))
                throw new Error(`${using.length === 1 ? 'A chat reads' : `${using.length} chats read`} through it (${titles}${using.length > 3 ? ' and more' : ''}). Delete ${using.length === 1 ? 'it' : 'them'} first.`)
              }
              // Its links to gadgets go with it; its runs stay, as conversations of their own.
              await agent.remove()
            } finally {
              agent[Symbol.dispose]()
              overseer[Symbol.dispose]()
            }
            onDeleted()
          })}
        />
      )}
    </>
  )
}
