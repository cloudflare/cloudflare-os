import { describe, expect, it, vi } from 'vitest'
import { focusFor, PaneFocus, type ShownGadget } from './PaneFocus'

const BUDGET: ShownGadget = { workspaceId: 'w1', gadgetId: 7, title: 'Budget' }
const NOTES: ShownGadget = { workspaceId: 'w1', gadgetId: 9, title: 'Notes' }
const B7 = { anchor: 'cell/B7', label: 'Q3 › cell B7', context: 'Net revenue: 1,204,331' }
const C1 = { anchor: 'cell/C1', label: 'Q3 › cell C1' }

const shown = (gadget: ShownGadget = BUDGET) => {
  const pane = new PaneFocus()
  pane.show(gadget)
  return pane
}
// What a pane showing the budget offers, where it is still to be kept in a chat.
const offer = (pendingChatId?: number) => shown({ ...BUDGET, pendingChatId }).getSnapshot()

describe('PaneFocus', () => {
  it('offers the gadget whenever the pane shows one, even before or without a report', () => {
    const pane = new PaneFocus()
    expect(pane.getSnapshot()).toBeUndefined()
    pane.show(BUDGET)
    expect(pane.getSnapshot()).toEqual({ id: 1, workspaceId: 'w1', focus: { gadgetId: 7, gadgetTitle: 'Budget' } })
  })

  it('offers nothing once the pane shows something that is no gadget, or has gone', () => {
    const other = shown()
    other.show(undefined)
    expect(other.getSnapshot()).toBeUndefined()

    const gone = shown()
    gone.leave(false)
    expect(gone.getSnapshot()).toBeUndefined()
  })

  it('offers a gadget only once its workspace has said it has it, with what its page reported meanwhile', () => {
    const pane = new PaneFocus()
    pane.show({ workspaceId: 'w1', gadgetId: 7 })
    pane.report(B7)
    expect(pane.getSnapshot()).toBeUndefined()
    pane.show(BUDGET)
    expect(pane.getSnapshot()?.focus).toEqual({ gadgetId: 7, gadgetTitle: 'Budget', spot: B7 })
  })

  it('withdraws the offer once the workspace no longer has the gadget, as when someone else deletes it', () => {
    const pane = shown()
    pane.report(B7)
    expect(pane.getSnapshot()?.focus).toEqual({ gadgetId: 7, gadgetTitle: 'Budget', spot: B7 })
    // Still what the pane shows, by its address, but no longer one of the workspace's: it has no title to go by.
    pane.show({ ...BUDGET, title: undefined })
    expect(pane.getSnapshot()).toBeUndefined()
  })

  it('still offers what the pane showed, with the spot last reported, once it is put away on a narrow screen', () => {
    const pane = shown()
    pane.report(B7)
    pane.leave(true)
    expect(pane.getSnapshot()?.focus).toEqual({ gadgetId: 7, gadgetTitle: 'Budget', spot: B7 })
    // Until it shows something else.
    pane.show(undefined)
    expect(pane.getSnapshot()).toBeUndefined()
  })

  it('adds the spot the page reports, and drops it when the page is replaced or sent elsewhere', () => {
    const pane = shown()
    pane.report(B7)
    expect(pane.getSnapshot()?.focus.spot).toEqual(B7)
    pane.reset()
    expect(pane.getSnapshot()?.focus).toEqual({ gadgetId: 7, gadgetTitle: 'Budget' })
  })

  it('never shows one gadget’s spot on another', () => {
    const pane = shown()
    pane.report(B7)
    pane.show(NOTES)
    expect(pane.getSnapshot()?.focus).toEqual({ gadgetId: 9, gadgetTitle: 'Notes' })
  })

  it('takes a new title without making a new offer', () => {
    const pane = shown()
    pane.report(B7)
    const { id } = pane.getSnapshot()!
    pane.show({ ...BUDGET, title: 'Budget 2027' })
    expect(pane.getSnapshot()).toMatchObject({ id, focus: { gadgetTitle: 'Budget 2027', spot: B7 } })
  })

  it('says only what changed: the same thing again tells no one', () => {
    const pane = shown()
    const listener = vi.fn<() => void>()
    pane.subscribe(listener)
    pane.report(B7)
    const before = pane.getSnapshot()
    pane.report({ ...B7 })
    pane.show({ ...BUDGET })
    pane.addressed(undefined)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(pane.getSnapshot()).toBe(before)
  })

  describe('makes a new offer', () => {
    it('for another spot, or for going between none and one, but not for the same one again', () => {
      const pane = shown()
      const first = pane.getSnapshot()!.id
      pane.report(B7)
      const second = pane.getSnapshot()!.id
      expect(second).toBeGreaterThan(first)
      // The same spot, relabelled, is the same offer with the new label.
      pane.report({ ...B7, label: 'Q3 › Net revenue' })
      expect(pane.getSnapshot()).toMatchObject({ id: second, focus: { spot: { label: 'Q3 › Net revenue' } } })
      pane.report(C1)
      const third = pane.getSnapshot()!.id
      expect(third).toBeGreaterThan(second)
      pane.report(null)
      expect(pane.getSnapshot()!.id).toBeGreaterThan(third)
    })

    it('not for a new page sent back to the spot', () => {
      const pane = shown()
      pane.report(B7)
      const { id } = pane.getSnapshot()!
      pane.reset()
      expect(pane.getSnapshot()!.id).toBe(id)
      pane.report(B7)
      expect(pane.getSnapshot()).toMatchObject({ id, focus: { spot: B7 } })
    })

    it('when the user comes back to the gadget, keeping the spot it reported', () => {
      const pane = shown()
      pane.report(B7)
      const { id } = pane.getSnapshot()!
      pane.returned()
      expect(pane.getSnapshot()!.id).toBeGreaterThan(id)
      expect(pane.getSnapshot()!.focus.spot).toEqual(B7)
    })

    it('when the gadget is shown again after another', () => {
      const pane = shown()
      const { id } = pane.getSnapshot()!
      pane.show(NOTES)
      pane.show(BUDGET)
      expect(pane.getSnapshot()!.id).toBeGreaterThan(id + 1)
    })

    it('when a sent message’s focus is opened, even for the spot already shown', () => {
      const pane = shown()
      pane.addressed(B7.anchor)
      pane.report(B7)
      const { id } = pane.getSnapshot()!
      pane.open('w1', { gadgetId: 7, spot: B7 })
      expect(pane.getSnapshot()!.id).toBeGreaterThan(id)
    })
  })

  describe('once a message has gone', () => {
    it('offers nothing, with the focus sent or without it, until a new sign of where the user is', () => {
      const pane = shown()
      pane.report(B7)
      pane.spend(pane.latest())
      expect(pane.getSnapshot()).toBeUndefined()
      // The same spot again is no such sign, nor is a new page sent back to it.
      pane.report(B7)
      pane.reset()
      pane.report(B7)
      expect(pane.getSnapshot()).toBeUndefined()
      pane.report(C1)
      expect(pane.getSnapshot()?.focus.spot).toEqual(C1)
    })

    it('offers it again when the user comes back to the gadget, or opens a sent message’s focus', () => {
      const back = shown()
      back.spend(back.latest())
      back.returned()
      expect(back.getSnapshot()?.focus.gadgetId).toBe(7)

      const opened = shown()
      opened.spend(opened.latest())
      opened.open('w1', { gadgetId: 7 })
      expect(opened.getSnapshot()?.focus.gadgetId).toBe(7)
    })

    it('leaves an offer made while it was on its way standing', () => {
      const pane = shown()
      const sentWith = pane.latest()
      pane.report(B7)
      pane.spend(sentWith)
      expect(pane.getSnapshot()?.focus.spot).toEqual(B7)
      // And a message that went before a later one does not bring an offer back.
      pane.spend(pane.latest())
      pane.spend(sentWith)
      expect(pane.getSnapshot()).toBeUndefined()
    })

    it('turns down what a pane put away on a narrow screen still offered, until the pane shows the gadget again', () => {
      const pane = shown()
      pane.report(B7)
      pane.leave(true)
      pane.spend(pane.latest())
      expect(pane.getSnapshot()).toBeUndefined()
      // The pane is back: its gadget is offered anew, where it was, once its workspace has said it again.
      pane.show({ workspaceId: 'w1', gadgetId: 7 })
      pane.show(BUDGET)
      expect(pane.getSnapshot()?.focus).toEqual({ gadgetId: 7, gadgetTitle: 'Budget', spot: B7 })
      // Which is one offer, however often the pane says what it shows.
      const { id } = pane.getSnapshot()!
      pane.show({ ...BUDGET })
      expect(pane.getSnapshot()!.id).toBe(id)
    })
  })

  describe('after a sent message’s focus opens a spot', () => {
    it('offers that spot, context and all, though the gadget never reports it', () => {
      const pane = shown()
      pane.open('w1', { gadgetId: 7, spot: B7 })
      pane.addressed(B7.anchor)
      expect(pane.getSnapshot()?.focus).toEqual({ gadgetId: 7, gadgetTitle: 'Budget', spot: B7 })
    })

    it('offers another gadget’s spot across the new page’s start', () => {
      const pane = shown(NOTES)
      pane.open('w1', { gadgetId: 7, spot: B7 })
      // Not the gadget shown yet.
      expect(pane.getSnapshot()?.focus).toEqual({ gadgetId: 9, gadgetTitle: 'Notes' })
      pane.show(BUDGET)
      pane.addressed(B7.anchor)
      pane.reset()
      expect(pane.getSnapshot()?.focus).toEqual({ gadgetId: 7, gadgetTitle: 'Budget', spot: B7 })
    })

    it('is the same offer when the gadget first reports the spot it was opened at', () => {
      const pane = shown(NOTES)
      pane.open('w1', { gadgetId: 7, spot: B7 })
      pane.show(BUDGET)
      pane.addressed(B7.anchor)
      const { id } = pane.getSnapshot()!
      pane.report({ ...B7, label: 'Q3 › Net revenue' })
      expect(pane.getSnapshot()).toMatchObject({ id, focus: { spot: { label: 'Q3 › Net revenue' } } })
    })

    it('lets the gadget’s own report replace it', () => {
      const pane = shown()
      pane.open('w1', { gadgetId: 7, spot: B7 })
      pane.addressed(B7.anchor)
      pane.report(C1)
      expect(pane.getSnapshot()?.focus.spot).toEqual(C1)
    })

    it('drops it when the spot no longer resolves', () => {
      const pane = shown()
      pane.open('w1', { gadgetId: 7, spot: B7 })
      pane.addressed(B7.anchor)
      pane.report(null)
      pane.addressed(undefined)
      expect(pane.getSnapshot()?.focus).toEqual({ gadgetId: 7, gadgetTitle: 'Budget' })
    })

    it('drops it once the address moves on, even if it comes back', () => {
      const pane = shown()
      pane.open('w1', { gadgetId: 7, spot: B7 })
      pane.addressed(B7.anchor)
      pane.addressed(C1.anchor)
      pane.addressed(B7.anchor)
      expect(pane.getSnapshot()?.focus).toEqual({ gadgetId: 7, gadgetTitle: 'Budget' })
    })

    it('keeps it through a report from the gadget being left', () => {
      const pane = shown(NOTES)
      pane.open('w1', { gadgetId: 7, spot: B7 })
      pane.report({ anchor: 'p/2', label: 'Paragraph 2' })
      pane.show(BUDGET)
      pane.addressed(B7.anchor)
      expect(pane.getSnapshot()?.focus.spot).toEqual(B7)
    })

    it('leaves the page’s report standing when the focus names the spot the address has already', () => {
      const pane = shown()
      pane.addressed(B7.anchor)
      pane.report({ ...B7, context: 'Net revenue: 1,300,000' })
      pane.open('w1', { gadgetId: 7, spot: B7 })
      expect(pane.getSnapshot()?.focus.spot?.context).toBe('Net revenue: 1,300,000')
    })

    it('shows the title the gadget has now, not the one the message recorded', () => {
      const pane = shown({ ...BUDGET, title: 'Budget 2027' })
      pane.open('w1', { gadgetId: 7, spot: B7 })
      pane.addressed(B7.anchor)
      expect(pane.getSnapshot()?.focus.gadgetTitle).toBe('Budget 2027')
    })
  })
})

describe('focusFor', () => {
  it('offers a gadget only to the chats of its own workspace', () => {
    expect(focusFor(offer(), 'w1', 3)).toBeDefined()
    expect(focusFor(offer(), 'w1')).toBeDefined()
    expect(focusFor(offer(), 'w2', 3)).toBeUndefined()
    // A chat that starts in a workspace still to be made.
    expect(focusFor(offer(), undefined)).toBeUndefined()
  })

  it('offers a gadget still to be kept only to the chat that made it', () => {
    expect(focusFor(offer(3), 'w1', 3)).toMatchObject({ pendingChatId: 3 })
    expect(focusFor(offer(3), 'w1', 4)).toBeUndefined()
    expect(focusFor(offer(3), 'w1')).toBeUndefined()
  })
})
