import { RESERVED_BINDING_NAMES } from '@gadgets/workshop-shared/api'
import { describe, expect, it } from 'vitest'
import { newSpawnerEnvRows, validateSpawnerEnv } from './AgentSpawnerConfigForm'

describe('validateSpawnerEnv', () => {
  // The server refuses a reserved name to a new binding, and lets a spawner keep one it was
  // saved with: the form must not block an edit the server takes, or pass one it refuses.
  it.each([...RESERVED_BINDING_NAMES])('refuses %s unless the spawner was saved with it for the same target', (name) => {
    const row = { target: 3, targetTitle: 'Notes', name, enabled: true }
    expect(validateSpawnerEnv([row], {})).toMatch(/reserved/)
    expect(validateSpawnerEnv([row], { [name]: 5 })).toMatch(/reserved/)
    expect(validateSpawnerEnv([row], { [name]: 3 })).toBeNull()
  })
})

describe('newSpawnerEnvRows', () => {
  // A gadget can hold a binding from before its name was reserved. The form opens on rows the
  // server takes, with that connection still given.
  it('starts a candidate that has a reserved name under a free one', () => {
    const rows = newSpawnerEnvRows([
      { target: 1, targetTitle: 'App (this gadget)', name: 'GADGET' },
      { target: 3, targetTitle: 'Notes', name: 'EARLIER_MESSAGES' },
      { target: 4, targetTitle: 'Repo', name: 'GIT' },
      { target: 5, targetTitle: 'Mirror', name: 'GIT_2' },
    ])
    expect(rows.map(({ name, enabled }) => [name, enabled])).toEqual([
      ['GADGET', true], ['EARLIER_MESSAGES_2', true], ['GIT_3', true], ['GIT_2', true],
    ])
    expect(validateSpawnerEnv(rows, {})).toBeNull()
  })
})
