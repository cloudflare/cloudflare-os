import { describe, expect, it, vi } from 'vitest'
import { findAgentChat, type AgentChatOverseer } from './agentChat'

const workspace = () => {
  const dispose = vi.fn<() => void>()
  const overseer: AgentChatOverseer = {
    listChats: vi.fn<AgentChatOverseer['listChats']>(async () => [{ id: 4 }, { id: 9, chatToken: 'tok-a' }]),
    [Symbol.dispose]: dispose,
  }
  return { overseer, dispose }
}

describe('findAgentChat', () => {
  it('finds the run a token names among the runs, and lets the workspace go', async () => {
    const { overseer, dispose } = workspace()
    await expect(findAgentChat(overseer, 'tok-a')).resolves.toBe(9)
    expect(overseer.listChats).toHaveBeenCalledWith({ kind: 'runs' })
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('falls back to all chats for a chat-spawned agent token', async () => {
    const dispose = vi.fn<() => void>()
    const overseer: AgentChatOverseer = {
      listChats: vi.fn<AgentChatOverseer['listChats']>(async (opts) =>
        opts?.kind === 'runs' ? [] : [{ id: 14, chatToken: 'tok-child' }],
      ),
      [Symbol.dispose]: dispose,
    }
    await expect(findAgentChat(overseer, 'tok-child')).resolves.toBe(14)
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('rejects a token no run has, and lets the workspace go', async () => {
    const { overseer, dispose } = workspace()
    await expect(findAgentChat(overseer, 'tok-b')).rejects.toThrow('No such chat.')
    expect(dispose).toHaveBeenCalledOnce()
  })
})
