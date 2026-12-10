import { describe, expect, it } from 'vitest'
import type { GadgetBindingInfo, GatekeeperVendorInfo } from '@gadgets/workshop-shared/api'
import { annotationsOf, inTemplates, templateConnectionsOf } from './templateConnections'

const binding = (name: string, kind: GadgetBindingInfo['kind'], extra: Partial<GadgetBindingInfo> = {}): GadgetBindingInfo =>
  ({ name, target: 1, resourceTitle: `${name} resource`, kind, ...extra })

const VENDORS = [{ id: 'google', description: { displayName: 'Google Drive', logo: { url: '/google.svg' }, color: '#fff' } }] as unknown as GatekeeperVendorInfo[]

describe('inTemplates', () => {
  it('carries a service’s resource, a model and an agent, and nothing else', () => {
    const carried = [
      binding('SHEET', 'gatekeeper'),
      binding('LLM', 'aiModel'),
      binding('HELPER', 'agentSpawner'),
      // Given to every gadget by itself, the deployment's own, and one whose connection is gone.
      binding('SKILLS', 'ambient'),
      binding('ADMIN', 'admin'),
      binding('GONE', undefined),
      // Still waiting in a chat.
      binding('DRAFT', 'gatekeeper', { chatId: 4 }),
    ].filter(inTemplates)
    expect(carried.map(({ name }) => name)).toEqual(['SHEET', 'LLM', 'HELPER'])
  })
})

describe('templateConnectionsOf', () => {
  it('lists each with what it reaches, its service as the deployment names it, and what the template says of it now', () => {
    const bindings = [binding('SHEET', 'gatekeeper', { vendorId: 'Google', resourceTitle: 'Q3 budget' }), binding('LLM', 'aiModel', { resourceTitle: 'Claude Sonnet' })].filter(inTemplates)
    expect(templateConnectionsOf(bindings, [{ title: 'Budget sheet', description: 'The sheet it reads', suggestValue: true }, null], VENDORS)).toEqual([
      { name: 'SHEET', kind: 'service', resource: 'Q3 budget', service: { name: 'Google Drive', logoUrl: '/google.svg', color: '#fff' }, note: { title: 'Budget sheet', description: 'The sheet it reads', suggest: true } },
      // Nothing said of it yet: named after what it reaches, as the backend would name it.
      { name: 'LLM', kind: 'model', resource: 'Claude Sonnet', note: { title: 'Claude Sonnet', description: '', suggest: false } },
    ])
  })

  it('names one after what its code calls it where what it reaches has no title, and has no service for one the deployment does not have', () => {
    const [connection] = templateConnectionsOf([binding('TICKETS', 'gatekeeper', { vendorId: 'jira', resourceTitle: '' })].filter(inTemplates), [null], VENDORS)
    expect(connection).toEqual({ name: 'TICKETS', kind: 'service', resource: '', note: { title: 'TICKETS', description: '', suggest: false } })
  })
})

describe('annotationsOf', () => {
  it('gives notes as the backend takes them, by the name of their connection', () => {
    expect(annotationsOf({ SHEET: { title: 'Budget sheet', description: 'The sheet it reads', suggest: true }, LLM: { title: '', description: '', suggest: false } })).toEqual([
      ['SHEET', { title: 'Budget sheet', description: 'The sheet it reads', suggestValue: true }],
      ['LLM', { title: '', description: '', suggestValue: false }],
    ])
    expect(annotationsOf()).toEqual([])
  })
})
