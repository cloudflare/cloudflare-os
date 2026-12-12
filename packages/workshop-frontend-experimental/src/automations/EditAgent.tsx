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

export type EditAgentProps = {
  workspaceId: string
  /** The agent: its spawner's id. */
  spawnerId: number
  /** The gadgets that start it, which it can be given. */
  gadgets: readonly AgentGadget[]
  /** It was saved: what shows it reads it again. */
  onSaved: () => void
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
export const EditAgent = ({ workspaceId, spawnerId, gadgets, onSaved }: EditAgentProps) => {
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
        />
      )}
    </>
  )
}
