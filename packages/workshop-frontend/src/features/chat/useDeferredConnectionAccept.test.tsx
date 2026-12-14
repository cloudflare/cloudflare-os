// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { RpcStub } from 'capnweb'
import type { AiChatMessage, Overseer } from '@gadgets/workshop-shared/api'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useDeferredConnectionAccept, type DeferredConnectionAccept } from './useDeferredConnectionAccept'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// A session: `accept` answers acceptConnectionRequest() and `card` getChatMessage(), a function
// standing for a read that fails.
const session = (
  accept: () => Promise<void> = async () => {},
  card?: Partial<AiChatMessage & { type: 'connectionRequest' }> | (() => Promise<never>),
) => {
  const acceptConnectionRequest = vi.fn<(requestId: string, result: { gatekeeperId: number }) => Promise<void>>(accept)
  const getChatMessage = vi.fn<(chatId: number, sequence: number) => Promise<unknown>>(async () =>
    typeof card === 'function' ? card() : card && { type: 'connectionRequest', requestId: 'r1', ...card })
  return {
    acceptConnectionRequest,
    getChatMessage,
    stub: { acceptConnectionRequest, getChatMessage } as unknown as RpcStub<Overseer>,
  }
}

// A call on a session whose open failed with a Durable Object reset.
const doReset = async (): Promise<never> => {
  throw new Error('Durable Object reset because its code was updated.')
}

describe('useDeferredConnectionAccept', () => {
  let container: HTMLDivElement | undefined
  let root: Root | undefined

  afterEach(async () => {
    await act(async () => root?.unmount())
    container?.remove()
  })

  const render = async (initial: RpcStub<Overseer>) => {
    const callbacks = {
      onStart: vi.fn<(requestId: string) => void>(),
      onSettled: vi.fn<(requestId: string) => void>(),
      onError: vi.fn<(error: unknown) => void>(),
    }
    let controls!: {
      defer: (request: DeferredConnectionAccept) => void
      replaceSession: (next: RpcStub<Overseer>) => void
    }
    const Harness = () => {
      // Wrapped: a stub is callable, so useState would call it (see AGENTS.md).
      const [current, setCurrent] = useState({ stub: initial })
      const defer = useDeferredConnectionAccept(current.stub, callbacks)
      controls = { defer, replaceSession: (stub) => setCurrent({ stub }) }
      return null
    }
    container = document.createElement('div')
    root = createRoot(container)
    await act(async () => root!.render(<Harness />))
    return { callbacks, get controls() { return controls } }
  }

  it('accepts the request on the replacement session, not the dying one', async () => {
    const dying = session()
    const harness = await render(dying.stub)

    await act(async () => harness.controls.defer({ requestId: 'r1', gatekeeperId: 7, session: dying.stub }))
    expect(dying.acceptConnectionRequest).not.toHaveBeenCalled()

    const replacement = session()
    await act(async () => harness.controls.replaceSession(replacement.stub))

    expect(replacement.acceptConnectionRequest).toHaveBeenCalledOnce()
    expect(replacement.acceptConnectionRequest).toHaveBeenCalledWith('r1', { gatekeeperId: 7 })
    expect(harness.callbacks.onStart).toHaveBeenCalledWith('r1')
    expect(harness.callbacks.onSettled).toHaveBeenCalledWith('r1')
    expect(harness.callbacks.onError).not.toHaveBeenCalled()
  })

  it('accepts at once when the session was replaced before the failure arrived', async () => {
    const dying = session()
    const replacement = session()
    const harness = await render(dying.stub)
    await act(async () => harness.controls.replaceSession(replacement.stub))

    await act(async () => harness.controls.defer({ requestId: 'r1', gatekeeperId: 7, session: dying.stub }))

    expect(replacement.acceptConnectionRequest).toHaveBeenCalledWith('r1', { gatekeeperId: 7 })
  })

  it('reports a failed retry and accepts only once', async () => {
    const dying = session()
    const harness = await render(dying.stub)
    await act(async () => harness.controls.defer({ requestId: 'r1', gatekeeperId: 7, session: dying.stub }))
    const refusal = new Error('Connection request is not pending: r1')
    const replacement = session(async () => { throw refusal })

    await act(async () => harness.controls.replaceSession(replacement.stub))
    await act(async () => harness.controls.replaceSession(session().stub))

    expect(replacement.acceptConnectionRequest).toHaveBeenCalledOnce()
    expect(harness.callbacks.onError).toHaveBeenCalledWith(refusal)
    expect(harness.callbacks.onSettled).toHaveBeenCalledWith('r1')
  })

  it('hands the request to the next session when a reopen fails before it recovers', async () => {
    const dying = session()
    const harness = await render(dying.stub)
    await act(async () => harness.controls.defer({ requestId: 'r1', gatekeeperId: 7, card: { chatId: 4, sequence: 12 }, session: dying.stub }))
    const failedReopen = session(doReset, doReset)

    await act(async () => harness.controls.replaceSession(failedReopen.stub))
    expect(failedReopen.acceptConnectionRequest).toHaveBeenCalledOnce()
    expect(harness.callbacks.onError).not.toHaveBeenCalled()
    // Still busy, so its card offers no second Set up while it waits.
    expect(harness.callbacks.onSettled).not.toHaveBeenCalled()

    const recovered = session()
    await act(async () => harness.controls.replaceSession(recovered.stub))

    expect(recovered.acceptConnectionRequest).toHaveBeenCalledWith('r1', { gatekeeperId: 7 })
    expect(harness.callbacks.onError).not.toHaveBeenCalled()
    expect(harness.callbacks.onStart).toHaveBeenCalledOnce()
    expect(harness.callbacks.onSettled).toHaveBeenCalledOnce()
  })

  it('keeps a request whose retry is in flight when a second one is handed over', async () => {
    const card = { chatId: 4, sequence: 12 }
    const dying = session()
    const harness = await render(dying.stub)
    await act(async () => harness.controls.defer({ requestId: 'r1', gatekeeperId: 7, card, session: dying.stub }))
    let failRetry!: () => void
    const replacement = session(() => new Promise((_resolve, reject) => {
      failRetry = () => reject(new Error('Peer closed WebSocket'))
    }))
    await act(async () => harness.controls.replaceSession(replacement.stub))

    // A second request's setup restarts the workspace too, before the first retry fails.
    await act(async () => harness.controls.defer({ requestId: 'r2', gatekeeperId: 8, card, session: replacement.stub }))
    await act(async () => failRetry())
    expect(harness.callbacks.onSettled).not.toHaveBeenCalled()

    const next = session()
    await act(async () => harness.controls.replaceSession(next.stub))

    expect(next.acceptConnectionRequest).toHaveBeenCalledWith('r1', { gatekeeperId: 7 })
    expect(next.acceptConnectionRequest).toHaveBeenCalledWith('r2', { gatekeeperId: 8 })
    expect(harness.callbacks.onSettled).toHaveBeenCalledWith('r1')
    expect(harness.callbacks.onSettled).toHaveBeenCalledWith('r2')
    expect(harness.callbacks.onError).not.toHaveBeenCalled()
  })

  it('reports a reset the session survives, such as one downstream', async () => {
    const dying = session()
    const harness = await render(dying.stub)
    await act(async () => harness.controls.defer({ requestId: 'r1', gatekeeperId: 7, card: { chatId: 4, sequence: 12 }, session: dying.stub }))
    const reset = new Error('Durable Object reset because its code was updated.')
    const replacement = session(async () => { throw reset }, { state: 'pending' })

    await act(async () => harness.controls.replaceSession(replacement.stub))
    const later = session()
    await act(async () => harness.controls.replaceSession(later.stub))

    expect(harness.callbacks.onError).toHaveBeenCalledWith(reset)
    expect(later.acceptConnectionRequest).not.toHaveBeenCalled()
  })

  describe('when the retry is refused as no longer pending', () => {
    const refusal = new Error('Connection request is not pending: r1')
    const card = { chatId: 4, sequence: 12 }

    const retryAgainst = async (decided: Parameters<typeof session>[1]) => {
      const dying = session()
      const harness = await render(dying.stub)
      await act(async () => harness.controls.defer({ requestId: 'r1', gatekeeperId: 7, card, session: dying.stub }))
      const replacement = session(async () => { throw refusal }, decided)
      await act(async () => harness.controls.replaceSession(replacement.stub))
      return { harness, replacement }
    }

    it('is not an error when the card shows the dying session accepted it with this connection', async () => {
      const { harness, replacement } = await retryAgainst({ state: 'accepted', gatekeeperId: 7 })

      expect(replacement.getChatMessage).toHaveBeenCalledWith(4, 12)
      expect(harness.callbacks.onError).not.toHaveBeenCalled()
      expect(harness.callbacks.onSettled).toHaveBeenCalledWith('r1')
    })

    it('confirms on the next session when this one drops during the card read', async () => {
      const { harness } = await retryAgainst(() => Promise.reject(new Error('Peer closed WebSocket')))
      expect(harness.callbacks.onError).not.toHaveBeenCalled()

      const next = session(async () => { throw refusal }, { state: 'accepted', gatekeeperId: 7 })
      await act(async () => harness.controls.replaceSession(next.stub))

      expect(next.getChatMessage).toHaveBeenCalledWith(4, 12)
      expect(harness.callbacks.onError).not.toHaveBeenCalled()
    })

    it('reports a request accepted with another connection', async () => {
      const { harness } = await retryAgainst({ state: 'accepted', gatekeeperId: 8 })

      expect(harness.callbacks.onError).toHaveBeenCalledWith(refusal)
    })

    it('reports a denied request', async () => {
      const { harness } = await retryAgainst({ state: 'denied' })

      expect(harness.callbacks.onError).toHaveBeenCalledWith(refusal)
    })

    it('reports nothing once the workspace is left during the card read', async () => {
      let answerRead!: () => void
      const { harness } = await retryAgainst(() => new Promise((_resolve, reject) => {
        answerRead = () => reject(new Error('Connection request is not pending: r1'))
      }))

      await act(async () => root!.unmount())
      root = undefined
      await act(async () => answerRead())

      expect(harness.callbacks.onError).not.toHaveBeenCalled()
      expect(harness.callbacks.onSettled).not.toHaveBeenCalled()
    })
  })
})
