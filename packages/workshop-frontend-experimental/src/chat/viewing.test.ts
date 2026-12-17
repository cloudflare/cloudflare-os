import { afterEach, describe, expect, it } from 'vitest'
import type { OutputSummary } from '@gadgets/workshop-shared/api'
import { paneFocus } from '@/aside/PaneFocus'
import type { ChatItem } from './chatItems'
import { canShowFocus, draftFocusOf, focusLooksOf, messageFocusOf, offersUpToNow } from './viewing'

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
    expect(draftFocusOf({ id: 6, workspaceId: 'w1', look: { icon: 'wallet', color: 'green' }, focus: { gadgetId: 7, gadgetTitle: 'Budget' } })).toEqual({ offer: 6, gadgetId: 7, title: 'Budget', look: { icon: 'wallet', color: 'green' } })
  })

  it('refreshes a retained narrow-layout focus offer from live workpiece looks without reviving cleared presets', () => {
    const offer = { id: 7, workspaceId: 'w1', look: { icon: 'kanban', color: 'contrast', generating: true as const }, focus: { gadgetId: 9, gadgetTitle: 'Budget' } }
    const custom = { paths: ['M4 4H20V20H4Z'] }
    expect(draftFocusOf(offer, new Map([[9, { icon: 'custom', custom }]]))).toEqual({
      offer: 7, gadgetId: 9, title: 'Budget', look: { icon: 'custom', color: 'contrast', custom },
    })
    // Live look cleared to undefined (e.g. rename clearing a preset) resolves to default app, not stale kanban.
    expect(draftFocusOf(offer, new Map([[9, undefined]]))).toEqual({
      offer: 7, gadgetId: 9, title: 'Budget', look: { icon: 'app', color: 'contrast' },
    })
    // A format-typed gadget keeps its format fallback when the live look only adds colour or stays undefined.
    const docOffer = { id: 8, workspaceId: 'w1', format: 'fileText' as const, look: { icon: 'document', color: 'contrast' }, focus: { gadgetId: 10, gadgetTitle: 'Brief' } }
    expect(draftFocusOf(docOffer, new Map([[10, { color: 'teal' }]]))).toEqual({
      offer: 8, gadgetId: 10, title: 'Brief', look: { icon: 'document', color: 'teal' },
    })
    expect(draftFocusOf(docOffer, new Map([[10, undefined]]))).toEqual({
      offer: 8, gadgetId: 10, title: 'Brief', look: { icon: 'document', color: 'contrast' },
    })
  })


  it('goes with a message as the gadget and the spot, without the title, which the workspace stamps', () => {
    expect(messageFocusOf({ offer: 4, gadgetId: 7, title: 'Budget' })).toEqual({ gadgetId: 7 })
    expect(messageFocusOf({ offer: 5, gadgetId: 7, title: 'Budget', spot: B7 })).toEqual({ gadgetId: 7, spot: B7 })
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

describe('canShowFocus', () => {
  const focus = { gadgetId: 7, title: 'Budget' }

  it('shows a gadget the workspace has kept, or one the chat made', () => {
    expect(canShowFocus(focus, 'w1', [kept('w1', 7)], [])).toBe(true)
    expect(canShowFocus(focus, 'w1', [], [made(7)])).toBe(true)
  })

  it('shows nothing for a connection, a gadget since deleted, or another workspace’s gadget of that number', () => {
    expect(canShowFocus(focus, 'w1', [kept('w1', 8), kept('w2', 7)], [made(8), made(7, 'worktree')])).toBe(false)
  })

  it('takes it to be one until the library is read', () => {
    expect(canShowFocus(focus, 'w1', undefined, [])).toBe(true)
  })
})

describe('focusLooksOf', () => {
  const slides = { workspaceId: 'w1', workpieceId: 7, output: { id: 'slides', noun: 'Slides', plural: 'Slides', icon: 'presentation' } } as OutputSummary
  const doc = { kind: 'output', workpieceId: 7, type: 'gadget', format: { noun: 'Document', icon: 'fileText' } } as ChatItem
  const said = (gadgetId: number) => ({ kind: 'user', focus: { gadgetId, title: 'Budget' } }) as ChatItem

  it('is how each gadget a message names is drawn, as the library lists it or the chat that made it shows it', () => {
    expect(focusLooksOf([said(7)], 'w1', [slides])).toEqual({ 7: { icon: 'slides', color: 'contrast' } })
    expect(focusLooksOf([doc, said(7)], 'w1', undefined)).toEqual({ 7: { icon: 'document', color: 'contrast' } })
  })

  it('is the gadget’s own icon where it has one, the library’s before the one the chat made it with', () => {
    const made = { kind: 'output', workpieceId: 7, type: 'gadget', look: { icon: 'wallet' } } as ChatItem
    expect(focusLooksOf([made, said(7)], 'w1', undefined)).toEqual({ 7: { icon: 'wallet', color: 'contrast' } })
    expect(focusLooksOf([made, said(7)], 'w1', [{ ...kept('w1', 7), look: { icon: 'wallet', color: 'green' } }])).toEqual({ 7: { icon: 'wallet', color: 'green' } })
  })

  it('has nothing for an app with no icon of its own, another workspace’s gadget of that number, one not known, or one no message names', () => {
    expect(focusLooksOf([said(7)], 'w1', [kept('w1', 7)])).toEqual({})
    expect(focusLooksOf([said(7)], 'w2', [slides])).toEqual({})
    expect(focusLooksOf([doc, said(8)], 'w1', [slides])).toEqual({})
    expect(focusLooksOf([doc], 'w1', [slides])).toEqual({})
  })
})
