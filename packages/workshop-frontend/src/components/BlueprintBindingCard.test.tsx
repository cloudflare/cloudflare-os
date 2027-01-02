// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { afterEach, expect, it } from 'vitest'
import type { GatekeeperCreationSpec } from '@gadgets/workshop-shared/api'
import { makeTestRoot } from '../action-test-harness'
import { BlueprintBindingCard, defaultAnnotation } from './BlueprintBindingCard'

const view = makeTestRoot()

afterEach(() => view.cleanup())

const renderCard = (creationSpec: GatekeeperCreationSpec) => view.render(
  <BlueprintBindingCard
    data={{ bindingName: 'BINDING', resourceTitle: 'Source', creationSpec, annotation: defaultAnnotation() }}
    onChange={() => {}}
  />,
)

const suggestion = () => document.body.querySelector('[role="checkbox"]')

it('offers to suggest the publisher\'s resource', async () => {
  await renderCard({
    type: 'gatekeeper', vendorId: 'google', resourceUrl: 'https://calendar.google.com/calendar/me',
    typeUrlPattern: 'https://calendar.google.com/calendar/:calendarId',
  })
  expect(suggestion()?.closest('label')?.textContent).toBe('Suggest "Source" by default')
})

// A model binding's title (a spawner's display name, say) doesn't say which model the box suggests.
it.each<[string, GatekeeperCreationSpec, string]>([
  ['a model binding',
    { type: 'aiModel', modelId: 'sonnet', provider: 'anthropic', modelName: 'claude-sonnet-5' },
    'Suggest "claude-sonnet-5" by default'],
  ['an agent spawner',
    { type: 'agentSpawner', config: { displayName: 'Responder', modelId: 'sonnet' },
      modelProvider: 'anthropic', modelName: 'claude-sonnet-5' },
    'Suggest "claude-sonnet-5" for this agent by default'],
  ['an agent spawner that runs no agent',
    { type: 'agentSpawner', config: { displayName: 'Inbox', modelId: null } },
    'Suggest running no agent by default'],
])('names the model it would suggest for %s', async (_, creationSpec, label) => {
  await renderCard(creationSpec)
  expect(suggestion()?.closest('label')?.textContent).toBe(label)
})
