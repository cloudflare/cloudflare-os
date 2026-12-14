import { afterEach, describe, expect, it } from 'vitest'
import type { OutputSummary } from '@gadgets/workshop-shared/api'
import { paneFocus } from '@/aside/PaneFocus'
import { toChatFeed, type ChatItem } from './chatItems'
import { action, history, VIEWER } from './mock/scenario'
import { draftFocusOf, focusIconsOf, messageFocusOf, offersUpToNow, resolveFocusTarget, undiscarded, type FocusConnection } from './viewing'

const B7 = { anchor: 'cell/B7', label: 'Q3 › cell B7', context: 'Net revenue: 1,204,331' }
// A gadget a workspace has kept, as the library lists it, and one a chat made, as its conversation shows it.
const kept = (workspaceId: string, workpieceId: number) => ({ workspaceId, workpieceId }) as OutputSummary
const made = (workpieceId: number, type: 'gadget' | 'worktree' = 'gadget') => ({ kind: 'output', workpieceId, type }) as ChatItem

afterEach(() => {
  // The app's one pane, as it is with nothing shown and nothing waiting to be said.
  paneFocus.show(undefined)
  paneFocus.spend(paneFocus.latest())
})

describe('what the pane offers a draft', () => {
  it('is the gadget by its title, and the spot in it, as the offer has them', () => {
    expect(draftFocusOf({ id: 4, workspaceId: 'w1', focus: { gadgetId: 7, gadgetTitle: 'Budget' } })).toEqual({ offer: 4, gadgetId: 7, title: 'Budget' })
    expect(draftFocusOf({ id: 5, workspaceId: 'w1', focus: { gadgetId: 7, gadgetTitle: 'Budget', spot: B7 } })).toEqual({ offer: 5, gadgetId: 7, title: 'Budget', spot: B7 })
    // Drawn as the pane draws it.
    expect(draftFocusOf({ id: 6, workspaceId: 'w1', icon: 'gridNine', focus: { gadgetId: 7, gadgetTitle: 'Budget' } })).toEqual({ offer: 6, gadgetId: 7, title: 'Budget', icon: 'gridNine' })
  })

  it('goes with a message as the gadget and the spot, without the title, which the workspace stamps', () => {
    expect(messageFocusOf({ offer: 4, gadgetId: 7, title: 'Budget' })).toEqual({ gadgetId: 7 })
    expect(messageFocusOf({ offer: 5, gadgetId: 7, title: 'Budget', spot: B7 })).toEqual({ gadgetId: 7, spot: B7 })
  })
})

// A chat whose agent asked to create connection 7, as the chat's rows show it.
const creating = (state: 'pending' | 'denied') => toChatFeed(history([action({ title: 'Create Document', creation: true, gatekeeperId: 7, state })]), { viewerId: VIEWER.id })

describe('undiscarded', () => {
  it('withdraws a draft connection the pane still offers, put away on a narrow screen, once the chat denies its creation', () => {
    paneFocus.show({ workspaceId: 'w1', gadgetId: 7, title: 'Draft' })
    paneFocus.leave(true)
    const offer = draftFocusOf(paneFocus.getSnapshot()!)
    expect(undiscarded(offer, creating('pending'))).toBe(offer)
    expect(undiscarded(offer, creating('denied'))).toBeUndefined()
    expect(undiscarded({ ...offer, gadgetId: 8 }, creating('denied'))).toEqual({ ...offer, gadgetId: 8 })
  })
})

describe('offersUpToNow', () => {
  it('turns down what the pane had offered as the message set off, and leaves what it has offered since', () => {
    paneFocus.show({ workspaceId: 'w1', gadgetId: 7, title: 'Budget' })
    const spend = offersUpToNow()
    paneFocus.report(B7)
    spend()
    expect(paneFocus.getSnapshot()?.focus.spot).toEqual(B7)
    offersUpToNow()()
    expect(paneFocus.getSnapshot()).toBeUndefined()
  })
})

describe('resolveFocusTarget for a gadget', () => {
  const focus = { gadgetId: 7, title: 'Budget' }

  it('shows a gadget the workspace has kept, or one the chat made', () => {
    expect(resolveFocusTarget(focus, { workspaceId: 'w1', outputs: [kept('w1', 7)], rows: [] })).toEqual({ kind: 'output', workpieceId: 7 })
    expect(resolveFocusTarget(focus, { workspaceId: 'w1', outputs: [], rows: [made(7)] })).toEqual({ kind: 'output', workpieceId: 7 })
  })

  it('shows nothing for a gadget since deleted, or another workspace’s gadget of that number', () => {
    expect(resolveFocusTarget(focus, { workspaceId: 'w1', outputs: [kept('w1', 8), kept('w2', 7)], rows: [made(8), made(7, 'worktree')], gatekeepers: [] })).toBeUndefined()
  })

  it('takes one the chat’s connections do not explain to be one until the library is read, once they are read', () => {
    expect(resolveFocusTarget(focus, { workspaceId: 'w1', outputs: undefined, rows: [] })).toBe('pending')
    expect(resolveFocusTarget(focus, { workspaceId: 'w1', outputs: undefined, rows: [], gatekeepers: [] })).toEqual({ kind: 'output', workpieceId: 7 })
  })
})

// A focus on `gadgetId`, at `anchor`, and where it is opened from: a workspace that kept gadget 3.
const at = (gadgetId: number, anchor?: string) => ({ gadgetId, title: 'Decisions', ...(anchor !== undefined && { spot: { anchor, label: anchor } }) })
const where = (gatekeepers: FocusConnection[] | undefined, rows: ChatItem[] = []) => ({ workspaceId: 'w1', outputs: [kept('w1', 3)], rows, gatekeepers })

describe('resolveFocusTarget', () => {
  const DOC: FocusConnection = { id: 61, hasGadgetUi: true, items: [] }
  const FOLDER: FocusConnection = { id: 62, hasGadgetUi: false, items: [{ anchor: 'doc-1' }] }

  it('opens a gadget as one, and a connection that draws its whole at the spot within it', () => {
    expect(resolveFocusTarget(at(3), where([DOC]))).toEqual({ kind: 'output', workpieceId: 3 })
    expect(resolveFocusTarget(at(61, 'para/4'), where([DOC]))).toEqual({ kind: 'connection', gatekeeperId: 61 })
    expect(resolveFocusTarget(at(61), where([DOC]))).toEqual({ kind: 'connection', gatekeeperId: 61 })
  })

  it('opens the item of a folder the spot is in, by the item’s own anchor or that and a spot within it', () => {
    expect(resolveFocusTarget(at(62, 'doc-1'), where([FOLDER]))).toEqual({ kind: 'connection', gatekeeperId: 62, item: 'doc-1' })
    expect(resolveFocusTarget(at(62, 'doc-1 para/9'), where([FOLDER]))).toEqual({ kind: 'connection', gatekeeperId: 62, item: 'doc-1' })
    // An item the chat did not change, of a connection that draws no whole, is drawn as its items are.
    expect(resolveFocusTarget(at(62, 'doc-2 para/1'), where([FOLDER]))).toEqual({ kind: 'connection', gatekeeperId: 62, item: 'doc-2' })
    expect(resolveFocusTarget(at(62), where([FOLDER]))).toBeUndefined()
  })

  it('prefers the item the chat changed over the whole, and knows a connection from the loaded rows before its listing is read', () => {
    const both: FocusConnection = { ...DOC, items: [{ anchor: 'tab/2' }] }
    expect(resolveFocusTarget(at(61, 'tab/2 cell/B7'), where([both]))).toEqual({ kind: 'connection', gatekeeperId: 61, item: 'tab/2' })
    const changed = { kind: 'action', id: 1, key: 'action:1', gatekeeperId: 62, location: { anchor: 'doc-1', label: 'Plan' } } as ChatItem
    expect(resolveFocusTarget(at(62, 'doc-1 para/9'), where(undefined, [changed]))).toEqual({ kind: 'connection', gatekeeperId: 62, item: 'doc-1' })
    const read = { kind: 'preview', id: 2, key: 'preview:1:61', gatekeeperId: 61, title: 'Decisions', hasPending: false } as ChatItem
    expect(resolveFocusTarget(at(61, 'para/4'), where(undefined, [read]))).toEqual({ kind: 'connection', gatekeeperId: 61 })
  })

  it('waits for the chat’s connections rather than take a whole document’s spot for an item of it', () => {
    // A tab of a Google Doc the chat changed, its action naming no item: the whole, once listed.
    const edited = { kind: 'action', id: 1, key: 'action:1', gatekeeperId: 61 } as ChatItem
    expect(resolveFocusTarget(at(61, 'tab/2'), where(undefined, [edited]))).toBe('pending')
    expect(resolveFocusTarget(at(61, 'tab/2'), where([DOC], [edited]))).toEqual({ kind: 'connection', gatekeeperId: 61 })
    // Nor is a gadget the library no longer has taken to be gone while it may be a connection.
    expect(resolveFocusTarget(at(9), where(undefined))).toBe('pending')
    expect(resolveFocusTarget(at(9), where([]))).toBeUndefined()
    // Nor an old connection's spot for an item of it before it says whether it draws its whole.
    const old: FocusConnection = { id: 61, items: [] }
    expect(resolveFocusTarget(at(61, 'para/4'), where([old]))).toBe('pending')
    expect(resolveFocusTarget(at(61), where([old]))).toBe('pending')
  })
})

describe('focusIconsOf', () => {
  const slides = { workspaceId: 'w1', workpieceId: 7, output: { id: 'slides', noun: 'Slides', plural: 'Slides', icon: 'presentation' } } as OutputSummary
  const doc = { kind: 'output', workpieceId: 7, type: 'gadget', format: { noun: 'Document', icon: 'fileText' } } as ChatItem
  const said = (gadgetId: number) => ({ kind: 'user', focus: { gadgetId, title: 'Budget' } }) as ChatItem

  it('is what each gadget a message names was made as, as the library lists it or the chat that made it shows it', () => {
    expect(focusIconsOf([said(7)], 'w1', [slides])).toEqual({ 7: 'presentation' })
    expect(focusIconsOf([doc, said(7)], 'w1', undefined)).toEqual({ 7: 'fileText' })
  })

  it('has nothing for an app, another workspace’s gadget of that number, one not known, or one no message names', () => {
    expect(focusIconsOf([said(7)], 'w1', [kept('w1', 7)])).toEqual({})
    expect(focusIconsOf([said(7)], 'w2', [slides])).toEqual({})
    expect(focusIconsOf([doc, said(8)], 'w1', [slides])).toEqual({})
    expect(focusIconsOf([doc], 'w1', [slides])).toEqual({})
  })
})
