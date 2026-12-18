// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const KEY = 'workshop-app:workspace-url-ids'
const workspace = (n: number) => n.toString(16).padStart(64, '0')
const urlId = (n: number) => n.toString(36).padStart(22, 'u')

beforeEach(() => vi.resetModules())
afterEach(() => localStorage.clear())

// The module as a page that has just loaded has it: all it knows is what the browser kept.
const loaded = () => import('./workspaceUrlIds')

describe('workspace url ids', () => {
  it('reads what the new design kept, as the two UIs keep one record', async () => {
    localStorage.setItem(KEY, JSON.stringify({ [urlId(1)]: workspace(1) }))
    const { workspaceIdOf, workspaceAddressOf } = await loaded()
    expect(workspaceIdOf(urlId(1))).toBe(workspace(1))
    expect(workspaceAddressOf(workspace(1))).toBe(urlId(1))
  })

  it('keeps the 500 learned last, and forgets the oldest both ways', async () => {
    const { rememberWorkspaceUrlId, workspaceIdOf, workspaceAddressOf } = await loaded()
    for (let n = 1; n <= 501; n++) rememberWorkspaceUrlId(workspace(n), urlId(n))
    expect(workspaceIdOf(urlId(1))).toBeUndefined()
    expect(workspaceAddressOf(workspace(1))).toBe(workspace(1))
    expect(workspaceIdOf(urlId(501))).toBe(workspace(501))
    expect(Object.keys(JSON.parse(localStorage.getItem(KEY)!))).toHaveLength(500)
  })

  it('forgets everything on signing out, from the page that stays up as well as from storage', async () => {
    const { rememberWorkspaceUrlId, forgetWorkspaceUrlIds, workspaceIdOf, workspaceAddressOf } = await loaded()
    rememberWorkspaceUrlId(workspace(1), urlId(1))
    forgetWorkspaceUrlIds()
    expect(workspaceIdOf(urlId(1))).toBeUndefined()
    expect(workspaceAddressOf(workspace(1))).toBe(workspace(1))
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('learns nothing from the outgoing account after signing out, here or in another tab, until a session is confirmed', async () => {
    const { rememberWorkspaceUrlId, forgetWorkspaceUrlIds, resumeWorkspaceUrlIds, workspaceIdOf } = await loaded()
    forgetWorkspaceUrlIds()
    rememberWorkspaceUrlId(workspace(1), urlId(1))
    expect(localStorage.getItem(KEY)).toBeNull()
    resumeWorkspaceUrlIds()
    rememberWorkspaceUrlId(workspace(1), urlId(1))
    // Another tab signs out: it takes the url ids, and the token, away.
    localStorage.clear()
    window.dispatchEvent(new StorageEvent('storage', { key: KEY, newValue: null }))
    window.dispatchEvent(new StorageEvent('storage', { key: 'authToken', newValue: null }))
    expect(workspaceIdOf(urlId(1))).toBeUndefined()
    rememberWorkspaceUrlId(workspace(2), urlId(2))
    expect(localStorage.getItem(KEY)).toBeNull()
    // Written out whole once learning resumes, without what the other tab took out.
    resumeWorkspaceUrlIds()
    rememberWorkspaceUrlId(workspace(2), urlId(2))
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ [urlId(2)]: workspace(2) })
  })
})
