import { describe, expect, it, vi } from 'vitest'
import type { Overseer } from '@gadgets/workshop-shared/api'
import { composerCommandOf } from './slashCommands'
import { startConversation, type NewConversationOverseer } from './startConversation'

const fakeOverseer = (workspaceId = 'ws-1', chatId = 0) => {
  const newChat = vi.fn<Overseer['newChat']>(async () => chatId)
  const getMetadata = vi.fn<Overseer['getMetadata']>(async () => ({ id: workspaceId, title: 'Untitled Workspace' }))
  const uploadBlob = vi.fn<Overseer['uploadBlob']>(async (content) => `oid-${content instanceof Uint8Array ? content.length : content.byteLength}`)
  const listSlashCommands = vi.fn<Overseer['listSlashCommands']>(async () => [
    { selection: { gatekeeperId: 4, commandId: 'c1/brief/SKILL.md' }, name: 'brief', description: 'Brief me', providerLabel: 'Context Library' },
  ])
  const dispose = vi.fn<() => void>()
  // Each connection made in this workspace, numbered as it numbers them: 50 and on.
  const made: string[] = []
  const connection = (what: string) => {
    made.push(what)
    return { getId: async () => 49 + made.length, [Symbol.dispose]: () => {} }
  }
  // Only getId() of what they return is used; the RPC types they would return cannot be built here.
  const newGatekeeper = ((accountId: number, resourceUrl: string) => connection(`${accountId} ${resourceUrl}`)) as unknown as Overseer['newGatekeeper']
  const newAiModelGatekeeper = ((modelId: string) => connection(modelId)) as unknown as Overseer['newAiModelGatekeeper']
  // With what it was given, which is none of this workspace's: only what it is made with is said.
  const newAgentSpawnerGatekeeper = (({ displayName, modelId, env, webAccess }: { displayName: string; modelId: string | null; env: Record<string, number>; webAccess?: boolean }) =>
    connection(`agent ${displayName} ${modelId}${Object.keys(env).length > 0 ? ` with ${Object.keys(env).join(' ')}` : ''}${webAccess === false ? ' without web' : ''}`)) as unknown as Overseer['newAgentSpawnerGatekeeper']
  const newAdminGatekeeper = (() => connection('admin')) as unknown as Overseer['newAdminGatekeeper']
  const overseer: NewConversationOverseer = { newChat, getMetadata, uploadBlob, listSlashCommands, newGatekeeper, newAiModelGatekeeper, newAgentSpawnerGatekeeper, newAdminGatekeeper, [Symbol.dispose]: dispose }
  return { overseer, newChat, getMetadata, uploadBlob, dispose, made }
}

const description = (title: string) => ({ url: `https://example.com/${title}`, title, snippet: '', suggestedBindingName: title.toUpperCase(), tsType: 'Thing' })

describe('startConversation', () => {
  it('starts the chat with the message and model, and returns the workspace and chat ids', async () => {
    const fake = fakeOverseer('abc123', 7)

    const ids = await startConversation(() => fake.overseer, 'Build me a dashboard', [], 'model-1')

    expect(ids).toEqual({ workspaceId: 'abc123', chatId: 7 })
    expect(fake.newChat).toHaveBeenCalledExactlyOnceWith('Build me a dashboard', 'model-1', 'review', undefined)
  })

  it('starts the chat in Auto where asked, unless the workspace has read restricted data', async () => {
    const fake = fakeOverseer()
    await startConversation(() => fake.overseer, 'Hi', [], 'model-1', undefined, undefined, [], undefined, 'auto')
    expect(fake.newChat).toHaveBeenCalledExactlyOnceWith('Hi', 'model-1', 'auto', undefined)

    const restricted = fakeOverseer()
    restricted.getMetadata.mockResolvedValue({ id: 'ws-1', title: 'Untitled Workspace', containsRestrictedData: true })
    await startConversation(() => restricted.overseer, 'Hi', [], 'model-1', undefined, undefined, [], undefined, 'auto')
    expect(restricted.newChat).toHaveBeenCalledExactlyOnceWith('Hi', 'model-1', 'review', undefined)
  })

  it('starts the chat with a command the workspace offers, given the words', async () => {
    const fake = fakeOverseer()
    const command = composerCommandOf({ selection: { gatekeeperId: 4, commandId: 'c1/brief/SKILL.md' }, name: 'brief', description: 'Brief me', providerLabel: 'Context Library' })

    await startConversation(() => fake.overseer, 'for Tuesday', [], 'model-1', command)

    expect(fake.newChat).toHaveBeenCalledExactlyOnceWith({ id: { gatekeeperId: 4, commandId: 'c1/brief/SKILL.md' }, args: 'for Tuesday', commandPosition: 0 }, 'model-1', 'review')
  })

  it('says so, and starts nothing, for a skill the workspace does not offer', async () => {
    const fake = fakeOverseer()
    const command = composerCommandOf({ selection: { gatekeeperId: 4, commandId: 'c1/gone/SKILL.md' }, name: 'gone', description: '', providerLabel: 'Context Library' })

    await expect(startConversation(() => fake.overseer, '', [], 'model-1', command)).rejects.toThrow('Gone isn’t available here')
    expect(fake.newChat).not.toHaveBeenCalled()
    expect(fake.dispose).toHaveBeenCalledOnce()
  })

  it('says where the message names a format', async () => {
    const fake = fakeOverseer()
    const formats = [{ position: 0, length: 8, noun: 'Document', icon: 'fileText' as const }]

    await startConversation(() => fake.overseer, 'Document about Q3', [], 'model-1', undefined, formats)

    expect(fake.newChat).toHaveBeenCalledExactlyOnceWith('Document about Q3', 'model-1', 'review', { formats })
  })

  it('says what its sender was looking at beside it', async () => {
    const fake = fakeOverseer()
    const focus = { gadgetId: 7, spot: { anchor: 'cell/B7', label: 'Q3 › cell B7' } }

    await startConversation(() => fake.overseer, 'Why is this so low?', [], 'model-1', undefined, undefined, [], focus)

    expect(fake.newChat).toHaveBeenCalledExactlyOnceWith('Why is this so low?', 'model-1', 'review', { focus })
  })

  it('uploads the files into the workspace, and starts the chat with them', async () => {
    const fake = fakeOverseer()

    await startConversation(() => fake.overseer, 'Chart this', [new File(['a,b'], 'data.csv', { type: 'text/csv' })], 'model-1')

    expect(fake.newChat).toHaveBeenCalledExactlyOnceWith('Chart this', 'model-1', 'review', {
      attachments: [{ oid: 'oid-3', mimeType: 'text/csv', name: 'data.csv' }],
    })
  })

  it('starts the chat with a file that is in the workspace already as it is', async () => {
    const fake = fakeOverseer()
    const uploaded = { oid: 'oid-before', mimeType: 'text/csv', name: 'data.csv' }

    await startConversation(() => fake.overseer, 'Chart this', [uploaded], 'model-1')

    expect(fake.uploadBlob).not.toHaveBeenCalled()
    expect(fake.newChat).toHaveBeenCalledExactlyOnceWith('Chart this', 'model-1', 'review', { attachments: [uploaded] })
  })

  it('opens no workspace for files that are more than a message can carry', async () => {
    const open = vi.fn<() => NewConversationOverseer>(() => fakeOverseer().overseer)
    const files = Array.from({ length: 6 }, (_, index) => new File(['x'], `${index}.txt`))

    await expect(startConversation(open, 'hi', files, 'model-1')).rejects.toThrow('A message can carry up to 5 files.')
    expect(open).not.toHaveBeenCalled()
  })

  it('releases the workspace connection when it succeeds', async () => {
    const fake = fakeOverseer()
    await startConversation(() => fake.overseer, 'hi', [], 'model-1')
    expect(fake.dispose).toHaveBeenCalledOnce()
  })

  it('releases it, and passes the failure on, when the chat cannot be started', async () => {
    const fake = fakeOverseer()
    fake.newChat.mockRejectedValueOnce(new Error('No such model'))

    await expect(startConversation(() => fake.overseer, 'hi', [], 'bad-model')).rejects.toThrow('No such model')
    expect(fake.dispose).toHaveBeenCalledOnce()
  })

  it('makes again in the workspace it starts in each connection the draft was given in another', async () => {
    const fake = fakeOverseer('chosen')
    const connections = [
      { gatekeeperId: 3, workspaceId: 'chosen', source: { modelId: 'kept' }, description: description('Kept'), vendorId: 'ai-model' },
      { gatekeeperId: 3, workspaceId: 'provisional', source: { accountId: 8, resourceUrl: 'https://example.com/repo' }, description: description('Repo'), vendorId: 'github' },
      { gatekeeperId: 4, workspaceId: 'provisional', source: { modelId: 'sonnet' }, description: description('Sonnet'), vendorId: 'ai-model' },
      { gatekeeperId: 5, workspaceId: 'provisional', source: { agent: { name: 'Helper', modelId: 'haiku' } }, description: description('Helper'), vendorId: 'agent-spawner' },
      { gatekeeperId: 6, workspaceId: 'provisional', source: { agent: { name: 'Reader', modelId: 'haiku', webAccess: false as const } }, description: description('Reader'), vendorId: 'agent-spawner' },
    ]

    await startConversation(() => fake.overseer, 'Compare', [], 'model-1', undefined, undefined, connections)

    // The agents with access to nothing: what they were given was the other workspace's. One whose web access was off is made so again.
    expect(fake.made).toEqual(['8 https://example.com/repo', 'sonnet', 'agent Helper haiku', 'agent Reader haiku without web'])
    const [text, , , options] = fake.newChat.mock.calls[0]
    expect(text).toBe('Compare [0] [1] [2] [3] [4]')
    expect(options?.capsules?.map(({ gatekeeperId, description: { title } }) => [title, gatekeeperId])).toEqual([['Kept', 3], ['Repo', 50], ['Sonnet', 51], ['Helper', 52], ['Reader', 53]])
  })

  it('does not make the admin connection again in another workspace, where adding it has not been agreed to', async () => {
    const fake = fakeOverseer('chosen')
    const connections = [
      { gatekeeperId: 3, workspaceId: 'provisional', source: { accountId: 8, resourceUrl: 'https://example.com/repo' }, description: description('Repo'), vendorId: 'github' },
      { gatekeeperId: 6, workspaceId: 'provisional', source: { admin: true as const }, description: description('Admin'), vendorId: 'deployment-admin' },
    ]

    await expect(startConversation(() => fake.overseer, 'Compare', [], 'model-1', undefined, undefined, connections))
      .rejects.toThrow('The Deployment admin connection was added for another workspace')
    // Nothing was made there, the other connection in the same draft included, and no chat started.
    expect(fake.made).toEqual([])
    expect(fake.newChat).not.toHaveBeenCalled()

    // In the workspace it was added in, it goes as it is.
    const here = fakeOverseer('provisional')
    await startConversation(() => here.overseer, 'Compare', [], 'model-1', undefined, undefined, connections)
    expect(here.made).toEqual([])
    expect(here.newChat).toHaveBeenCalledTimes(1)
  })

  it('does not make an agent again with nothing where it was given connections of the workspace it was added in', async () => {
    const fake = fakeOverseer('chosen')
    const connections = [
      // Before the agent in the draft, so that it would be made first if they were made as they come.
      { gatekeeperId: 3, workspaceId: 'provisional', source: { accountId: 8, resourceUrl: 'https://example.com/repo' }, description: description('Repo'), vendorId: 'github' },
      { gatekeeperId: 5, workspaceId: 'provisional', source: { agent: { name: 'Helper', modelId: 'haiku', grants: 2 } }, description: description('Helper'), vendorId: 'agent-spawner' },
    ]

    await expect(startConversation(() => fake.overseer, 'Compare', [], 'model-1', undefined, undefined, connections))
      .rejects.toThrow('“Helper” was set up to use connections of the workspace it was added in')
    // Nothing was made, and no chat started with an agent that can do less than was asked.
    expect(fake.made).toEqual([])
    expect(fake.newChat).not.toHaveBeenCalled()

    // In the workspace it was added in, it goes as it is.
    const here = fakeOverseer('provisional')
    await startConversation(() => here.overseer, 'Compare', [], 'model-1', undefined, undefined, connections)
    expect(here.made).toEqual([])
    expect(here.newChat).toHaveBeenCalledTimes(1)
  })
})
