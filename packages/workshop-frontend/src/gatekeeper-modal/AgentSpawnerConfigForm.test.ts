import { RESERVED_BINDING_NAMES } from '@gadgets/workshop-shared/api'
import { describe, expect, it } from 'vitest'
import { validateSpawnerEnv } from './AgentSpawnerConfigForm'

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
