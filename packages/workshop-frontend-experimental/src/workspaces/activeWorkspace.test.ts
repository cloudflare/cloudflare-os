import { describe, expect, it } from 'vitest'
import type { CollaboratorRole } from '@gadgets/workshop-shared/api'
import { resolveActiveWorkspace, resolveDefaultWorkspace } from './activeWorkspace'

const ws = (id: string, role?: CollaboratorRole, title = id) => ({ id, role, title })

describe('resolveActiveWorkspace', () => {
  it('prefers the route workspace when the user is in it', () => {
    const workspaces = [ws('a'), ws('b'), ws('c')]
    expect(resolveActiveWorkspace(workspaces, 'a', 'c')?.id).toBe('c')
  })

  it('ignores a route workspace the user can only use', () => {
    const workspaces = [ws('a'), ws('shared-app', 'use')]
    expect(resolveActiveWorkspace(workspaces, 'a', 'shared-app')?.id).toBe('a')
  })

  it('falls back to the preferred workspace when no route workspace matches', () => {
    const workspaces = [ws('a'), ws('b')]
    expect(resolveActiveWorkspace(workspaces, 'b', undefined)?.id).toBe('b')
  })

  it('falls back to the first joined workspace when the preferred one is gone', () => {
    const workspaces = [ws('shared-app', 'use'), ws('first-joined'), ws('second')]
    expect(resolveActiveWorkspace(workspaces, 'deleted', undefined)?.id).toBe('first-joined')
  })

  it('returns undefined when the user has no joined workspaces', () => {
    expect(resolveActiveWorkspace([], 'any', undefined)).toBeUndefined()
    expect(resolveActiveWorkspace([ws('shared-app', 'use')], 'shared-app', undefined)).toBeUndefined()
  })
})

describe('resolveDefaultWorkspace', () => {
  it('prefers the joined workspace named Personal', () => {
    const workspaces = [ws('proj', undefined, 'Product Launch'), ws('home', undefined, 'Personal')]
    expect(resolveDefaultWorkspace(workspaces)?.id).toBe('home')
  })

  it('falls back to the first joined workspace when none is named Personal', () => {
    const workspaces = [ws('shared', 'use', 'Personal'), ws('first', undefined, 'Notes')]
    expect(resolveDefaultWorkspace(workspaces)?.id).toBe('first')
  })
})
