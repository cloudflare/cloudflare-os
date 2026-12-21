// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { AuthenticatedApi, VisitTarget } from '@gadgets/workshop-shared/api'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import { useRecordVisit } from './useFrequentVisits'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  host = undefined
  root = undefined
})

const makeSession = ({
  userId = 'u1',
  reconnecting = false,
  recordVisit,
}: {
  userId?: string
  reconnecting?: boolean
  recordVisit: (target: VisitTarget) => Promise<void>
}): ApiSession => ({
  api: { recordVisit } as unknown as RpcStub<AuthenticatedApi>,
  user: { type: 'user', id: userId, name: 'Ada' },
  userChanged: () => {},
  reconnecting,
})

function Harness({ target }: { target: VisitTarget | undefined }) {
  useRecordVisit(target)
  return null
}

describe('useRecordVisit', () => {
  it('does not recount an already recorded visit when the socket reconnects with a fresh api', async () => {
    const firstVisit = vi.fn<(target: VisitTarget) => Promise<void>>(async () => {})
    const secondVisit = vi.fn<(target: VisitTarget) => Promise<void>>(async () => {})
    const target: VisitTarget = { kind: 'workspace', workspaceId: 'ws-1' }

    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)

    await act(async () => {
      root!.render(
        <ApiContext.Provider value={makeSession({ recordVisit: firstVisit })}>
          <Harness target={target} />
        </ApiContext.Provider>,
      )
    })
    expect(firstVisit).toHaveBeenCalledTimes(1)
    expect(firstVisit).toHaveBeenCalledWith(target)

    // Socket drops and reconnects with a fresh `api` while the same page stays mounted.
    await act(async () => {
      root!.render(
        <ApiContext.Provider value={makeSession({ reconnecting: true, recordVisit: firstVisit })}>
          <Harness target={target} />
        </ApiContext.Provider>,
      )
    })
    await act(async () => {
      root!.render(
        <ApiContext.Provider value={makeSession({ reconnecting: false, recordVisit: secondVisit })}>
          <Harness target={target} />
        </ApiContext.Provider>,
      )
    })
    expect(secondVisit).not.toHaveBeenCalled()

    // Leaving the target and navigating back counts as a fresh visit.
    await act(async () => {
      root!.render(
        <ApiContext.Provider value={makeSession({ recordVisit: secondVisit })}>
          <Harness target={undefined} />
        </ApiContext.Provider>,
      )
    })
    await act(async () => {
      root!.render(
        <ApiContext.Provider value={makeSession({ recordVisit: secondVisit })}>
          <Harness target={target} />
        </ApiContext.Provider>,
      )
    })
    expect(secondVisit).toHaveBeenCalledTimes(1)
  })

  it('retries on reconnect when the visit was not sent or failed before completing', async () => {
    const failing = vi.fn<(target: VisitTarget) => Promise<void>>(async () => {
      throw new Error('disconnected')
    })
    const recovered = vi.fn<(target: VisitTarget) => Promise<void>>(async () => {})
    const target: VisitTarget = { kind: 'output', workspaceId: 'ws-1', workpieceId: 7 }

    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)

    await act(async () => {
      root!.render(
        <ApiContext.Provider value={makeSession({ recordVisit: failing })}>
          <Harness target={target} />
        </ApiContext.Provider>,
      )
    })
    expect(failing).toHaveBeenCalledTimes(1)

    await act(async () => {
      root!.render(
        <ApiContext.Provider value={makeSession({ recordVisit: recovered })}>
          <Harness target={target} />
        </ApiContext.Provider>,
      )
    })
    expect(recovered).toHaveBeenCalledTimes(1)
    expect(recovered).toHaveBeenCalledWith(target)

    // Another account on the same route records its own visit.
    const otherUser = vi.fn<(target: VisitTarget) => Promise<void>>(async () => {})
    await act(async () => {
      root!.render(
        <ApiContext.Provider value={makeSession({ userId: 'u2', recordVisit: otherUser })}>
          <Harness target={target} />
        </ApiContext.Provider>,
      )
    })
    expect(otherUser).toHaveBeenCalledTimes(1)
  })
})
