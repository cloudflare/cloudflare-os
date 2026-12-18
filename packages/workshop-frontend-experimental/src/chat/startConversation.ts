import type { RpcPromise } from 'capnweb'
import type { ChatMode, GatekeeperClient, MessageFocus, MessageFormatRef, Overseer } from '@gadgets/workshop-shared/api'
import type { ComposerCommand } from '@/blocks/composerCommand'
import type { AddedConnection, ConnectionSource } from '@/connections/AddConnection'
import { withCapsules } from './capsules'
import { messageOptions } from './messageOptions'
import { missingCommand, slashRequestFor } from './slashCommands'
import { assertAttachable, uploadAttachments, type Attachable } from './uploadAttachments'

/** The part of a workspace's Overseer that starting a conversation uses. */
export type NewConversationOverseer = Pick<Overseer, 'newChat' | 'getMetadata' | 'uploadBlob' | 'listSlashCommands' | 'newGatekeeper' | 'newAiModelGatekeeper' | 'newAgentSpawnerGatekeeper' | 'newAdminGatekeeper'> & Disposable

/** A connection the draft was given, in whichever workspace was chosen when it was added. */
export type DraftConnection = Pick<AddedConnection, 'gatekeeperId' | 'workspaceId' | 'source' | 'description' | 'vendorId'>

/**
 * Why a connection the draft was given in another workspace cannot be made again in the one the
 * chat starts in, or nothing where it can. An agent given some of that workspace's connections
 * cannot use them here, and made with none it would do less than was asked. The deployment's
 * admin connection keeps everyone but deployment admins out of a workspace that has it, which
 * adding it says first: made again here, it would do that to another workspace without a word.
 */
export const cannotFollow = (source: ConnectionSource): string | undefined => {
  if ('agent' in source && source.agent.grants) {
    return `“${source.agent.name}” was set up to use ${source.agent.grants === 1 ? 'a connection' : 'connections'} of the workspace it was added in, which this one doesn’t have. Remove it from the message and add it again here.`
  }
  if ('admin' in source) {
    return 'The Deployment admin connection was added for another workspace. Remove it from the message and add it again here, where adding it says who can still open this workspace while it has it.'
  }
  return undefined
}

// The id of the same connection made again in `overseer`'s workspace, for one that can be (`cannotFollow`).
const madeAgain = async (overseer: NewConversationOverseer, source: ConnectionSource) => {
  // Typed as nullable, but never null: it throws instead.
  const gatekeeper = ('agent' in source
    // One given nothing where it was first made is the same here.
    ? overseer.newAgentSpawnerGatekeeper({ displayName: source.agent.name, modelId: source.agent.modelId, env: {}, ...(source.agent.webAccess === false ? { webAccess: false } : {}) })
    : 'modelId' in source
      ? overseer.newAiModelGatekeeper(source.modelId)
      : 'admin' in source
        // Never reached: one added elsewhere is turned away before anything is made (`cannotFollow`).
        ? overseer.newAdminGatekeeper()
        : overseer.newGatekeeper(source.accountId, source.resourceUrl)) as RpcPromise<GatekeeperClient<never>>
  try {
    return await gatekeeper.getId()
  } finally {
    gatekeeper[Symbol.dispose]()
  }
}

/**
 * Starts a conversation: a chat that begins with `text` and carries `files`, each uploaded here
 * unless it was into that workspace already, answered by `modelId`, in the workspace `open`
 * creates or opens; or, with `command`, one that begins with the skill or
 * command given `text`, as that workspace offers it, which it may not. `formats` says where the
 * text names a format, for it to be drawn as one, and `connections` the connections it carries,
 * after its words: each made in another workspace than the one it starts in (one chosen after it
 * was added, or a new one) is made again there, so the chat is given its own. `focus` is what its
 * sender was looking at beside it, which names a gadget of the workspace it starts in, and which a
 * skill or command goes without. Resolves with the
 * workspace's and the chat's ids once the chat exists; the workspace's connection is released
 * before returning.
 */
export const startConversation = async (
  open: () => NewConversationOverseer,
  text: string,
  files: readonly Attachable[],
  modelId: string,
  command?: ComposerCommand,
  formats?: MessageFormatRef[],
  connections: readonly DraftConnection[] = [],
  focus?: MessageFocus,
  mode: ChatMode = 'review',
): Promise<{ workspaceId: string; chatId: number }> => {
  // Before `open`, which may create a workspace, so that none is made for a message that cannot be sent.
  assertAttachable(files)
  const overseer = open()
  try {
    // Every call rides on the workspace, which may still be being created. Read once, as both the
    // result and the connections wait on it.
    const metadata = overseer.getMetadata().then((read) => read)
    // A workspace that has read sensitive data permits no Auto, which it would refuse the chat for.
    // Asked as the chat is made, so that nothing waits on the workspace that is not then waited on.
    const allowed = async (): Promise<ChatMode> => (mode === 'auto' && (await metadata).containsRestrictedData ? 'review' : mode)
    const [chatId, { id: workspaceId }] = await Promise.all([
      command
        ? overseer.listSlashCommands().then((choices) => {
            const request = slashRequestFor(choices, command, text)
            if (!request) throw new Error(missingCommand(command))
            return allowed().then((chosen) => overseer.newChat(request, modelId, chosen))
          })
        : Promise.all([
            uploadAttachments(overseer, files),
            connections.length === 0 ? [] : metadata.then(({ id }) => {
              // All of them first: one that cannot follow stops the message before any other is
              // made here, where it would stay, and may change who can open the workspace.
              const refusal = connections.flatMap((each) => (each.workspaceId === id ? [] : cannotFollow(each.source) ?? []))[0]
              if (refusal) throw new Error(refusal)
              return Promise.all(connections.map(async (each) => (each.workspaceId === id ? each : { ...each, gatekeeperId: await madeAgain(overseer, each.source) })))
            }),
          ]).then(([attachments, made]) => {
            const { text: written, capsules } = withCapsules(text, made)
            return allowed().then((chosen) => overseer.newChat(written, modelId, chosen, messageOptions({ capsules, attachments, formats, focus })))
          }),
      metadata,
    ])
    return { workspaceId, chatId }
  } finally {
    overseer[Symbol.dispose]()
  }
}
