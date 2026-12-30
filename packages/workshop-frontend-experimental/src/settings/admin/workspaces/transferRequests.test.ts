import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdminContentRequest, AdminWorkspaceQuery, AdminWorkspaceRecord } from '@gadgets/workshop-shared/api'
import {
  completedElsewhere, findWorkspace, retireReturned, handoffLink, heldReturns, heldUntil, replacedBy, ineligibleOf, movedTo, NO_TRANSFER_OUTCOMES, requestsOf, resultOf, retireMoved, sameOwner, transferDecided,
  transferOutcomeText, workspaceQuery,
} from './transferRequests'

const ORIGIN = 'https://os.example.test'
const OWNER = { id: 'owner@example.test', name: 'Owen' }

const workspace = (id: string, patch: Partial<AdminWorkspaceRecord> = {}): AdminWorkspaceRecord => ({ id, title: `Workspace ${id}`, owner: OWNER, ...patch })
const LAUNCH = workspace('ws-launch')

const request = (patch: Partial<AdminContentRequest> = {}): AdminContentRequest => ({
  id: 'request-1',
  workspaceId: LAUNCH.id,
  workspaceTitle: LAUNCH.title,
  workspaceOwner: OWNER.id,
  transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true },
  reason: 'Its owner moved teams',
  requestedBy: 'carol@example.test',
  via: 'api',
  requestedAt: new Date('2026-10-21T11:45:00Z'),
  expiresAt: new Date('2026-10-22T11:45:00Z'),
  state: 'pending',
  ...patch,
})
const held = (newOwner: string, patch: Partial<AdminContentRequest> = {}) =>
  request({ id: `held-${newOwner}`, state: 'approved', transfer: { newOwner, keepPreviousOwner: true, completed: false }, ...patch })

// The day the requests here were made and approved: a held transfer is over a day on.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-21T14:00:00Z') })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('a transfer held for its new owner', () => {
  const waiting = held('alice@example.test', { resolvedAt: new Date('2026-10-21T12:00:00Z') })

  it('is over once the day they had to open the workspace is, whatever the request’s own expiry', () => {
    expect(heldUntil(waiting)).toBe(new Date('2026-10-22T12:00:00Z').getTime())
    expect(requestsOf(LAUNCH, [waiting]).held).toBe(waiting)
    expect(requestsOf(LAUNCH, [waiting], heldUntil(waiting)).held).toBeUndefined()
  })

  it('is who an approval displaces, read from the requests alone', () => {
    expect(replacedBy(request(), [waiting, request()])).toBe('alice@example.test')
    expect(replacedBy(request({ workspaceId: 'ws-other' }), [waiting])).toBeUndefined()
  })
})

describe('workspaceQuery', () => {
  it('names only what the filter narrows by', () => {
    expect(workspaceQuery({ owner: '', query: '' })).toEqual({ limit: 50 })
    expect(workspaceQuery({ owner: 'a@example.test', query: 'plan' }, 'next')).toEqual({ owner: 'a@example.test', query: 'plan', cursor: 'next', limit: 50 })
  })
})

describe('sameOwner', () => {
  it('matches an id a request kept only in part with the directory’s whole one', () => {
    const long = `${'o'.repeat(300)}@example.test`
    expect(sameOwner(`${long.slice(0, 234)}…#0123456789abcdef0123`, long)).toBe(true)
    expect(sameOwner(`${'x'.repeat(234)}…#0123456789abcdef0123`, long)).toBe(false)
    expect(sameOwner(OWNER.id, OWNER.id)).toBe(true)
    expect(sameOwner('other@example.test', OWNER.id)).toBe(false)
  })
})

describe('requestsOf', () => {
  it('says a pending request, of either kind, waits on the workspace', () => {
    expect(requestsOf(LAUNCH, [request()]).waiting?.id).toBe('request-1')
    expect(requestsOf(LAUNCH, [request({ transfer: undefined })]).waiting?.id).toBe('request-1')
    expect(requestsOf(workspace('ws-other'), [request()])).toEqual({})
  })

  it('says an approval the workspace has not answered still waits', () => {
    expect(requestsOf(LAUNCH, [request({ state: 'approved' })]).waiting?.id).toBe('request-1')
  })

  it('names who the workspace is held for by the approval made last, not the request', () => {
    const under = requestsOf(LAUNCH, [
      held('bob@example.test', { requestedAt: new Date('2026-10-21T10:00:00Z'), resolvedAt: new Date('2026-10-21T10:05:00Z') }),
      held('alice@example.test', { requestedAt: new Date('2026-10-21T10:01:00Z'), resolvedAt: new Date('2026-10-21T10:02:00Z') }),
    ])
    expect(under.held?.transfer?.newOwner).toBe('bob@example.test')
  })

  it('still shows a transfer as held after a later request was denied', () => {
    const under = requestsOf(LAUNCH, [held('alice@example.test'), request({ id: 'later', state: 'denied', requestedAt: new Date('2026-10-21T12:00:00Z') })])
    expect(under.held?.transfer?.newOwner).toBe('alice@example.test')
  })

  it('names no recipient once a later approval failed, which may have replaced it', () => {
    const under = requestsOf(LAUNCH, [
      held('alice@example.test', { resolvedAt: new Date('2026-10-21T09:00:00Z') }),
      request({ id: 'later', state: 'failed', resolvedAt: new Date('2026-10-21T10:00:00Z'), transfer: { newOwner: 'bob@example.test', keepPreviousOwner: true } }),
    ])
    expect(under.held).toBeUndefined()
    expect(under.unconfirmed?.id).toBe('later')
  })

  it('shows nothing held once the workspace has left the owner it was held for, or changed hands', () => {
    expect(requestsOf(workspace(LAUNCH.id, { owner: { id: 'erin@example.test', name: 'Erin' } }), [held('alice@example.test')])).toEqual({})
    expect(requestsOf(LAUNCH, [request({ state: 'approved', transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: true } })])).toEqual({})
  })
})

describe('the guard on a workspace that changed hands', () => {
  const approved = request({ state: 'approved', transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: true } })

  it('is set by an approval that completed, and counts every decision as settled', () => {
    const after = transferDecided(NO_TRANSFER_OUTCOMES, approved)
    expect(after).toMatchObject({ settled: 1, moved: { [LAUNCH.id]: { from: OWNER.id, to: 'alice@example.test' } } })
    expect(movedTo(after.moved, LAUNCH)).toBe('alice@example.test')
    expect(transferDecided(NO_TRANSFER_OUTCOMES)).toMatchObject({ settled: 1, moved: {} })
    expect(transferDecided(NO_TRANSFER_OUTCOMES, held('alice@example.test'))).toMatchObject({ settled: 1, moved: {} })
  })

  it('takes the owner it left from the caller where the directory has their whole id', () => {
    expect(transferDecided(NO_TRANSFER_OUTCOMES, approved, 'whole-id').moved[LAUNCH.id]).toMatchObject({ from: 'whole-id', to: 'alice@example.test' })
  })

  it('goes once the directory lists the workspace under another owner, and stays while it does not', () => {
    const guarded = transferDecided(NO_TRANSFER_OUTCOMES, approved)
    expect(retireMoved(guarded, [LAUNCH])).toBe(guarded)
    const caughtUp = retireMoved(guarded, [workspace(LAUNCH.id, { owner: { id: 'alice@example.test', name: 'Alice' } })])
    expect(caughtUp.moved).toEqual({})
    // Given back to its first owner later, it is not held as if the directory lagged.
    expect(movedTo(caughtUp.moved, LAUNCH)).toBeUndefined()
  })
})

describe('a guard the directory has outlived', () => {
  const away = request({ state: 'approved', resolvedAt: new Date('2026-10-21T09:00:00Z'), transfer: { newOwner: 'bob@example.test', keepPreviousOwner: true, completed: true } })
  const guarded = transferDecided(NO_TRANSFER_OUTCOMES, away)
  const back = (resolvedAt: string) =>
    request({ id: 'back', state: 'approved', workspaceOwner: 'bob@example.test', resolvedAt: new Date(resolvedAt), transfer: { newOwner: OWNER.id, keepPreviousOwner: true, completed: true } })

  it('is taken out once a transfer carried out after it gave the workspace back to the owner listed', () => {
    expect(retireReturned(guarded, [LAUNCH], [away])).toBe(guarded)
    const retired = retireReturned(guarded, [LAUNCH], [away, back('2026-10-21T10:00:00Z')])
    expect(retired.moved).toEqual({})
    // For good: it is not back in force once the deployment forgets those requests.
    expect(movedTo(retired.moved, LAUNCH)).toBeUndefined()
  })

  it('stays while what gave it to the owner listed was carried out before it, or is only held', () => {
    expect(retireReturned(guarded, [LAUNCH], [away, back('2026-10-21T08:00:00Z')])).toBe(guarded)
    expect(retireReturned(guarded, [LAUNCH], [away, held(OWNER.id, { workspaceOwner: 'bob@example.test', resolvedAt: new Date('2026-10-21T10:00:00Z') })])).toBe(guarded)
  })

  it('is taken out by a transfer held for the owner listed only once the directory, read again, lists them still', () => {
    const requests = [away, held(OWNER.id, { workspaceOwner: 'bob@example.test', resolvedAt: new Date('2026-10-21T10:00:00Z') })]
    // The request stays held once they have taken it, so the workspace is to be read by id.
    expect(heldReturns(guarded.moved, [LAUNCH], requests)).toEqual([LAUNCH])
    expect(heldReturns(guarded.moved, [LAUNCH], [away])).toEqual([])
    expect(retireReturned(guarded, [LAUNCH], requests, true).moved).toEqual({})
    // One to them whose answer never came may have been carried out all the same.
    const lost = [away, request({ id: 'lost', state: 'failed', workspaceOwner: 'bob@example.test', resolvedAt: new Date('2026-10-21T10:00:00Z'), transfer: { newOwner: OWNER.id, keepPreviousOwner: true } })]
    expect(retireReturned(guarded, [LAUNCH], lost)).toBe(guarded)
    expect(heldReturns(guarded.moved, [LAUNCH], lost)).toEqual([LAUNCH])
    expect(retireReturned(guarded, [LAUNCH], lost, true).moved).toEqual({})
    // Not by one held before the guard's own transfer, however fresh the reading.
    expect(retireReturned(guarded, [LAUNCH], [away, held(OWNER.id, { workspaceOwner: 'bob@example.test', resolvedAt: new Date('2026-10-21T08:00:00Z') })], true)).toBe(guarded)
  })
})

describe('what came of a transfer', () => {
  it('gives the workspace’s address with a transfer held for its new owner', () => {
    expect(handoffLink('ws-launch', ORIGIN)).toBe('https://os.example.test/workspace/ws-launch')
    expect(transferOutcomeText(held('alice@example.test'), ORIGIN)).toContain('send them its link: https://os.example.test/workspace/ws-launch')
    expect(transferOutcomeText(request(), ORIGIN)).toBeUndefined()
  })

  it('says each state a request came back in', () => {
    const text = (patch: Partial<AdminContentRequest>) => resultOf(LAUNCH, request(patch), ORIGIN)
    expect(text({})).toMatchObject({ text: 'Submitted for a super admin to approve.', failed: false, owned: false })
    expect(text({ state: 'denied' })).toMatchObject({ failed: true })
    expect(text({ state: 'expired', error: 'Its requester is no longer a deployment admin.' }).text).toContain('no longer a deployment admin')
    expect(text({ state: 'failed', error: 'The workspace refused it.' })).toMatchObject({ text: 'Not confirmed: The workspace refused it.', failed: true })
    expect(text({ state: 'approved', transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: true } }))
      .toMatchObject({ text: 'alice@example.test now owns it.', failed: false, owned: true })
    expect(text({ state: 'approved' })).toMatchObject({ text: 'Approved. The workspace has not answered yet.', owned: false })
  })
})

describe('findWorkspace', () => {
  it('follows the pages to the exact id, past others the search matches first', async () => {
    const asked: AdminWorkspaceQuery[] = []
    const found = await findWorkspace(async (query) => {
      asked.push(query)
      return query.cursor === undefined ? { workspaces: [workspace('ws-a', { title: 'Copy of ws-launch' })], nextCursor: 'next' } : { workspaces: [LAUNCH] }
    }, LAUNCH.id)
    expect(found).toBe(LAUNCH)
    expect(asked).toEqual([{ query: LAUNCH.id, limit: 50 }, { query: LAUNCH.id, cursor: 'next', limit: 50 }])
  })

  it('looks among the owner it was last listed under first, and everywhere only where they no longer have it', async () => {
    const asked: AdminWorkspaceQuery[] = []
    const theirs = await findWorkspace(async (query) => {
      asked.push(query)
      return { workspaces: [LAUNCH] }
    }, LAUNCH.id, OWNER.id)
    expect(theirs).toBe(LAUNCH)
    expect(asked).toEqual([{ owner: OWNER.id, query: LAUNCH.id, limit: 50 }])

    const moved = workspace(LAUNCH.id, { owner: { id: 'alice@example.test', name: 'Alice' } })
    asked.length = 0
    const elsewhere = await findWorkspace(async (query) => {
      asked.push(query)
      return { workspaces: query.owner === undefined ? [moved] : [] }
    }, LAUNCH.id, OWNER.id)
    expect(elsewhere).toBe(moved)
    expect(asked).toEqual([{ owner: OWNER.id, query: LAUNCH.id, limit: 50 }, { query: LAUNCH.id, limit: 50 }])
  })

  it('stops once the id is passed, or the pages end', async () => {
    expect(await findWorkspace(async () => ({ workspaces: [workspace('ws-z')], nextCursor: 'next' }), LAUNCH.id)).toBeUndefined()
    expect(await findWorkspace(async () => ({ workspaces: [] }), LAUNCH.id)).toBeUndefined()
  })
})

describe('completedElsewhere', () => {
  const done = (newOwner: string, patch: Partial<AdminContentRequest> = {}) =>
    request({ id: `done-${newOwner}`, state: 'approved', transfer: { newOwner, keepPreviousOwner: true, completed: true }, ...patch })

  it('guards a workspace a completed transfer took from the owner shown, and no other', () => {
    expect(completedElsewhere([LAUNCH, workspace('ws-other')], [done('erin@example.test')])).toMatchObject({ [LAUNCH.id]: { from: OWNER.id, to: 'erin@example.test' } })
    expect(completedElsewhere([LAUNCH], [held('erin@example.test'), request()])).toEqual({})
  })

  it('does not guard one a later held transfer may have brought back to the owner shown', () => {
    // Away at approval, then held for the first owner, who has since opened it: the held request
    // never says so, and the directory lists them again.
    expect(completedElsewhere([LAUNCH], [
      done('erin@example.test', { resolvedAt: new Date('2026-10-21T09:00:00Z') }),
      held(OWNER.id, { workspaceOwner: 'erin@example.test', resolvedAt: new Date('2026-10-21T10:00:00Z') }),
    ])).toEqual({})
  })

  it('guards one a later transfer is held for someone else, from someone else', () => {
    // Away at approval, then held from its new owner for a third: the owner shown is neither.
    expect(completedElsewhere([LAUNCH], [
      done('erin@example.test', { resolvedAt: new Date('2026-10-21T09:00:00Z') }),
      held('dave@example.test', { workspaceOwner: 'erin@example.test', resolvedAt: new Date('2026-10-21T10:00:00Z') }),
    ])).toMatchObject({ [LAUNCH.id]: { from: OWNER.id, to: 'erin@example.test' } })
  })

  it('still guards one a later approval, whose answer never came, was to give to someone else', () => {
    // Away at approval, then approved on to a third, unheard: whichever of the two has it, the
    // owner shown does not.
    expect(completedElsewhere([LAUNCH], [
      done('erin@example.test', { resolvedAt: new Date('2026-10-21T09:00:00Z') }),
      request({ id: 'lost', state: 'failed', workspaceOwner: 'erin@example.test', resolvedAt: new Date('2026-10-21T10:00:00Z'), transfer: { newOwner: 'dave@example.test', keepPreviousOwner: true } }),
    ])).toMatchObject({ [LAUNCH.id]: { from: OWNER.id, to: 'erin@example.test' } })
  })

  it('does not guard one a later approval may have moved on unheard', () => {
    // Away at approval, then approved on to the owner shown, whose answer never came: the
    // directory, which lists them, is not to be overruled by the approval before it.
    expect(completedElsewhere([LAUNCH], [
      done('erin@example.test', { resolvedAt: new Date('2026-10-21T09:00:00Z') }),
      request({ id: 'lost', state: 'failed', workspaceOwner: 'erin@example.test', resolvedAt: new Date('2026-10-21T10:00:00Z'), transfer: { newOwner: OWNER.id, keepPreviousOwner: true } }),
    ])).toEqual({})
  })

  it('does not guard one held from the owner shown, who has it until it is opened', () => {
    expect(completedElsewhere([LAUNCH], [held('dave@example.test')])).toEqual({})
  })

  it('goes by the latest completed transfer, so one given back to the owner shown is not guarded', () => {
    expect(completedElsewhere([LAUNCH], [
      done('erin@example.test', { resolvedAt: new Date('2026-10-21T09:00:00Z') }),
      done(OWNER.id, { workspaceOwner: 'erin@example.test', resolvedAt: new Date('2026-10-21T10:00:00Z') }),
    ])).toEqual({})
  })
})

describe('ineligibleOf', () => {
  const STANDUP = workspace('ws-standup')
  const asking = [LAUNCH, STANDUP]
  const listedAsIs = (asked: AdminWorkspaceRecord) => asked

  it('finds none while nothing waits and the directory lists each as it was', () => {
    expect(ineligibleOf(asking, [], {}, listedAsIs).size).toBe(0)
    // One held for a new owner can be transferred: the new transfer replaces it.
    expect(ineligibleOf(asking, [held('alice@example.test')], {}, listedAsIs).size).toBe(0)
  })

  it('finds one a request came to wait on, or that changed hands here', () => {
    expect([...ineligibleOf(asking, [request()], {}, listedAsIs)]).toEqual([LAUNCH.id])
    expect([...ineligibleOf(asking, [], { [STANDUP.id]: { from: OWNER.id, to: 'alice@example.test', at: 0 } }, listedAsIs)]).toEqual([STANDUP.id])
  })

  it('finds one the directory now has under another owner, or not at all, and none it has not answered for', () => {
    const elsewhere = workspace(STANDUP.id, { owner: { id: 'erin@example.test', name: 'Erin' } })
    expect([...ineligibleOf(asking, [], {}, (asked) => (asked.id === STANDUP.id ? elsewhere : asked))]).toEqual([STANDUP.id])
    expect([...ineligibleOf(asking, [], {}, (asked) => (asked.id === STANDUP.id ? null : asked))]).toEqual([STANDUP.id])
    expect(ineligibleOf(asking, [], {}, (asked) => (asked.id === STANDUP.id ? undefined : asked)).size).toBe(0)
  })
})
