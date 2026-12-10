import { describe, expect, it } from 'vitest'
import { appOfPinKey, appPinKey, isAppPinKey, workspaceOfPinKey, workspacePinKey } from '@/prefs/pinKeys'
import { withPinAt } from './pinOrder'

describe('pin keys', () => {
  it('names a workspace and an app apart, and back', () => {
    const app = appPinKey({ workspaceId: 'abc', workpieceId: 7 })
    expect(appOfPinKey(app)).toEqual({ workspaceId: 'abc', workpieceId: 7 })
    expect(isAppPinKey(app)).toBe(true)
    expect(workspaceOfPinKey(app)).toBeUndefined()
    expect(workspaceOfPinKey(workspacePinKey('abc'))).toBe('abc')
    expect(appOfPinKey(workspacePinKey('abc'))).toBeUndefined()
  })
})

describe('withPinAt', () => {
  const order = ['workspace:a', 'app:w/1', 'workspace:b']

  it('puts what is pinned at its place among the rest, whatever each is', () => {
    expect(withPinAt(order, 'app:w/2', true, 1)).toEqual(['workspace:a', 'app:w/2', 'app:w/1', 'workspace:b'])
    expect(withPinAt(order, 'workspace:c', true, 9)).toEqual([...order, 'workspace:c'])
  })

  it('puts it first with no place, and moves one there already', () => {
    expect(withPinAt(order, 'app:w/2', true)).toEqual(['app:w/2', ...order])
    expect(withPinAt(order, 'workspace:b', true, 0)).toEqual(['workspace:b', 'workspace:a', 'app:w/1'])
  })

  it('takes out what is unpinned', () => {
    expect(withPinAt(order, 'app:w/1', false)).toEqual(['workspace:a', 'workspace:b'])
  })
})
