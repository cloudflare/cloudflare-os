// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import type { AiChatMessage } from '@gadgets/workshop-shared/api'
import { ConnectionRequestCard } from './ConnectionRequestCard'

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
const previousActEnvironment = testGlobal.IS_REACT_ACT_ENVIRONMENT
testGlobal.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  if (previousActEnvironment === undefined) {
    delete testGlobal.IS_REACT_ACT_ENVIRONMENT
  } else {
    testGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
  }
})

type Request = AiChatMessage & { type: 'connectionRequest' }

let root: Root | undefined
let container: HTMLDivElement | undefined

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
})

const render = (request: Partial<Request>) => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(
    <ConnectionRequestCard
      request={{
        type: 'connectionRequest', requestId: '1:r', reason: 'Summarize each note.', state: 'pending',
        sequence: 0, timestamp: new Date(0), chatId: 1,
        author: { type: 'agent', id: 'agent', name: 'Agent' },
        vendorId: 'github', vendorName: 'GitHub', ...request,
      } as Request}
      processing={false}
      onSetUp={() => {}}
      onDeny={() => {}}
    />,
  ))
  return container.textContent
}

describe('ConnectionRequestCard', () => {
  // One of the user's own models is added from their models, not connected from a service.
  it.each([
    { state: 'pending' as const, says: 'Set up' },
    { state: 'accepted' as const, says: 'Added' },
  ])('asks to add an AI model of the kind asked for, $state', ({ state, says }) => {
    const text = render({ vendorId: 'ai-model', vendorName: 'AI model', resourceTitle: 'Language model', state })
    expect(text).toContain('Add an AI model')
    expect(text).toContain('Language model')
    expect(text).toContain(says)
    expect(text).not.toContain('Connect')
  })

  it('asks to connect a service, and says once it is connected', () => {
    const accepted = render({ resourceTitle: 'Repository', state: 'accepted' })
    expect(accepted).toContain('Connect GitHub')
    expect(accepted).toContain('Connected')
  })
})
