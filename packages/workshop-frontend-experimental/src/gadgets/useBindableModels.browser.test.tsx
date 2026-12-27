/* eslint-disable react/react-in-jsx-scope */
// The models a dialog that stays mounted offers each time it opens: only those read for that
// opening, so that it never offers one gone since the last.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { AiChatAuthorInfo } from '@gadgets/workshop-shared/api'
import { ApiContext, useApi, type ApiSession } from '@/rpc/ApiContext'
import { useBindableModels } from './useBindableModels'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const model = (id: string): AiChatAuthorInfo => ({ type: 'agent', id, name: id })

// What the hook offers, written out: the models' ids, the kinds it could not read and whether they
// were read over an earlier connection, or that they are still being read.
const Probe = ({ open }: { open: boolean }) => {
  const { api } = useApi()
  const read = useBindableModels(open)
  if (!read) return <>(reading)</>
  return <>{read.models.map(({ id }) => id).join(' ')}{read.unread.length > 0 && ` (unread: ${read.unread.join(' ')})`}{read.api !== api && ' (stale)'}</>
}
const sessionOf = (api: object) =>
  ({ api, user: { type: 'user', id: 'u1', name: 'U' }, userChanged: () => {}, reconnecting: false }) as unknown as ApiSession
const renderOver = (api: object) => act(async () => root.render(<ApiContext value={sessionOf(api)}><Probe open /></ApiContext>))
const offered = () => container.textContent

it('offers nothing on reopening until the models are read again', async () => {
  let language = [model('sonnet'), model('haiku')]
  let reads: PromiseWithResolvers<void> | undefined
  const api = {
    listModels: async (kind?: string) => {
      await reads?.promise
      return kind === 'decision' ? [] : language
    },
    getPreferredModel: async () => null,
  }
  const session = { api, user: { type: 'user', id: 'u1', name: 'U' }, userChanged: () => {}, reconnecting: false } as unknown as ApiSession
  const render = (open: boolean) => act(async () => root.render(<ApiContext value={session}><Probe open={open} /></ApiContext>))

  await render(true)
  expect(offered()).toBe('sonnet haiku')

  await render(false)
  language = [model('sonnet')]
  reads = Promise.withResolvers()
  await render(true)
  expect(offered()).toBe('(reading)')

  await act(async () => reads!.resolve())
  expect(offered()).toBe('sonnet')
})

// A kind that could not be read is not one the user has none of, and leaves the other offered.
it('says which kind it could not read, offering the other', async () => {
  const api = {
    listModels: async (kind?: string) => {
      if (kind === 'decision') throw new Error('Unavailable')
      return [model('sonnet')]
    },
    getPreferredModel: async () => null,
  }
  const session = { api, user: { type: 'user', id: 'u1', name: 'U' }, userChanged: () => {}, reconnecting: false } as unknown as ApiSession
  await act(async () => root.render(<ApiContext value={session}><Probe open /></ApiContext>))

  expect(offered()).toBe('sonnet (unread: decision)')
})

// A restored connection keeps the last list up while it reads them again, as lists do, but says it
// is the lost one's until then: a model in it may be gone since.
it('says the list is from the lost connection until the restored one has read it', async () => {
  const lost = { listModels: async (kind?: string) => (kind === 'decision' ? [] : [model('sonnet'), model('haiku')]), getPreferredModel: async () => null }
  const read = Promise.withResolvers<void>()
  const restored = {
    listModels: async (kind?: string) => {
      await read.promise
      return kind === 'decision' ? [] : [model('sonnet')]
    },
    getPreferredModel: async () => null,
  }
  await renderOver(lost)
  expect(offered()).toBe('sonnet haiku')
  await renderOver(restored)
  expect(offered()).toBe('sonnet haiku (stale)')

  await act(async () => read.resolve())
  expect(offered()).toBe('sonnet')
})
