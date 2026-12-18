import { describe, expect, it } from 'vitest'
import type { GadgetBindingInfo } from '@gadgets/workshop-shared/api'
import { gatekeeperUnion } from './gatekeeperUnion'

const binding = (name: string, target: number, extra: Partial<GadgetBindingInfo> = {}): GadgetBindingInfo => ({
  name, target, resourceTitle: `Resource ${target}`, kind: 'gatekeeper', vendorId: 'google', ...extra,
})

describe('gatekeeperUnion', () => {
  it('lists each gatekeeper once with the names every gadget binds it under', () => {
    const union = gatekeeperUnion([
      { gadgetId: 1, gadgetTitle: 'Budget', bindings: [binding('SHEETS', 10)] },
      { gadgetId: 2, gadgetTitle: 'Importer', bindings: [binding('SRC', 10, { chatId: 4 })] },
    ], () => false)
    expect(union).toHaveLength(1)
    expect(union[0].bindings).toEqual([
      { name: 'SHEETS', gadgetId: 1, gadgetTitle: 'Budget', pending: false },
      { name: 'SRC', gadgetId: 2, gadgetTitle: 'Importer', pending: true },
    ])
  })

  it('leaves out bindings to workpieces and to agent spawners', () => {
    const union = gatekeeperUnion([{
      gadgetId: 1,
      gadgetTitle: 'Budget',
      bindings: [binding('OTHER', 2), binding('AGENT', 30, { kind: 'agentSpawner' }), binding('MODEL', 40, { kind: 'aiModel' })],
    }], id => id === 2)
    expect(union.map(g => g.id)).toEqual([40])
  })
})
