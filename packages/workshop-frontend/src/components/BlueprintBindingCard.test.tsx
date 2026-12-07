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

// A blueprint suggests a public model unasked, so the publisher is told which, not asked.
it.each<[string, GatekeeperCreationSpec, string]>([
  ['a model binding',
    { type: 'aiModel', modelId: 'sonnet', provider: 'anthropic', modelName: 'claude-sonnet-5' },
    'claude-sonnet-5'],
  ['an agent spawner',
    { type: 'agentSpawner', config: { displayName: 'Responder', modelId: 'sonnet' },
      modelProvider: 'anthropic', modelName: 'claude-sonnet-5' },
    'claude-sonnet-5'],
  ['an agent spawner that runs no agent',
    { type: 'agentSpawner', config: { displayName: 'Inbox', modelId: null } },
    'No agent'],
])('names the public model it suggests for %s, with nothing to opt out of', async (_, creationSpec, model) => {
  await renderCard(creationSpec)
  expect(suggestion()).toBeNull()
  expect(document.body.textContent).toContain(`Suggested to people using this blueprint: ${model}`)
})

// Any other model ID may be private, so the publisher opts in, shown the very ID it would publish.
const TUNED = 'ft:gpt-6-luna:acme::abc123'
it.each<[string, GatekeeperCreationSpec, string]>([
  ['a model binding', { type: 'aiModel', modelId: 'tuned', provider: 'openai', modelName: TUNED }, TUNED],
  ['an agent spawner',
    { type: 'agentSpawner', config: { displayName: 'Responder', modelId: 'tuned' },
      modelProvider: 'openai', modelName: TUNED },
    TUNED],
  ['a model named like an object property',
    { type: 'aiModel', modelId: 'constructor', provider: 'openai', modelName: 'constructor' },
    'constructor'],
])('offers to suggest the custom model of %s', async (_, creationSpec, model) => {
  await renderCard(creationSpec)
  expect(suggestion()?.closest('label')?.textContent).toBe(`Suggest "${model}" by default`)
  expect(document.body.textContent).not.toContain('Suggested to people using this blueprint')
})
