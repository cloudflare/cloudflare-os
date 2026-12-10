import { afterEach, describe, expect, it } from 'vitest'
import type { OutputSummary } from '@gadgets/workshop-shared/api'
import { paneFocus } from '@/aside/PaneFocus'
import type { ChatItem } from './chatItems'
import { canShowFocus, draftFocusOf, messageFocusOf, offersUpToNow } from './viewing'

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
