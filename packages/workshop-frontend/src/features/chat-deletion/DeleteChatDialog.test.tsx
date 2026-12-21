// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatDeletionLosses } from './chatDeletion'
import { DeleteChatDialog } from './DeleteChatDialog'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NOTHING: ChatDeletionLosses = { newGadgets: [], unaccepted: [], workingCopies: [], pendingActions: 0, agentWorking: false }

const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]')
const dialogButton = (label: string) => [...dialog()?.querySelectorAll('button') ?? []].find(button => button.textContent === label)

describe('DeleteChatDialog', () => {
  let root: Root | undefined
  let host: HTMLDivElement | undefined

  afterEach(() => {
    act(() => root?.unmount())
    host?.remove()
  })

  async function render(loadLosses: () => Promise<ChatDeletionLosses>) {
    const onConfirm = vi.fn<() => void>()
    const onOpenChat = vi.fn<() => void>()
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    await act(async () => root!.render(
      <DeleteChatDialog title="Quarterly review" loadLosses={loadLosses} isDeleting={false}
        onOpenChange={() => {}} onConfirm={onConfirm} onOpenChat={onOpenChat} />,
    ))
    return { onConfirm, onOpenChat }
  }

  it('waits for what else goes, then deletes once confirmed', async () => {
    let found!: (losses: ChatDeletionLosses) => void
    const { onConfirm } = await render(() => new Promise(resolve => { found = resolve }))

    expect(dialog()?.textContent).toContain('Delete “Quarterly review”?')
    expect(dialog()?.textContent).toContain('Checking what else is in this chat…')
    expect(dialogButton('Delete chat')?.disabled).toBe(true)
    await act(async () => found(NOTHING))

    expect(dialog()?.textContent).not.toContain('This also deletes:')
    await act(async () => dialogButton('Delete chat')!.click())
    expect(onConfirm).toHaveBeenCalledOnce()
  })

  it('lists what has not been accepted and offers to open the chat to accept it', async () => {
    const { onConfirm, onOpenChat } = await render(async () => ({ ...NOTHING, unaccepted: ['Budget'], pendingActions: 2 }))

    expect(dialog()?.textContent).toContain('This also deletes:')
    expect(dialog()?.textContent).toContain('Changes not yet accepted to Budget')
    expect(dialog()?.textContent).toContain('2 actions waiting for approval (they won’t run)')
    await act(async () => dialogButton('Open chat')!.click())

    expect(onOpenChat).toHaveBeenCalledOnce()
    expect(onConfirm).not.toHaveBeenCalled()
  })


  it('offers no way to the chat where nothing in it could be accepted', async () => {
    await render(async () => ({ ...NOTHING, workingCopies: ['cloudflare-os'] }))

    expect(dialog()?.textContent).toContain('Its working copy of cloudflare-os, including accepted changes')
    expect(dialogButton('Open chat')).toBeUndefined()
  })

  it('still lets it be deleted when what else goes couldn’t be read, and checks again', async () => {
    const loadLosses = vi.fn<() => Promise<ChatDeletionLosses>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ ...NOTHING, agentWorking: true })
    await render(loadLosses)

    expect(dialog()?.textContent).toContain('Couldn’t check what else is in this chat: offline')
    expect(dialogButton('Delete chat')?.disabled).toBe(false)
    await act(async () => dialogButton('Check again')!.click())

    expect(dialog()?.textContent).toContain('The agent’s work in progress (it stops)')
  })
})
