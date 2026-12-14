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
const offer = (chatId?: number) => shown({ ...BUDGET, chatId }).getSnapshot()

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

  it('offers the one item of a connection drawn at the item until its page reports a spot, and again once the page is replaced', () => {
    const item = { anchor: 'doc-1', label: 'Q3 plan' }
    const pane = shown({ ...BUDGET, spot: item })
    expect(pane.getSnapshot()?.focus.spot).toEqual(item)
    pane.report(B7)
    expect(pane.getSnapshot()?.focus.spot).toEqual(B7)
    pane.reset()
    expect(pane.getSnapshot()?.focus.spot).toEqual(item)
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

    it('for another item of the same connection, even once a message has gone, at that item', () => {
      const pane = shown({ ...BUDGET, spot: { anchor: 'doc-1', label: 'Q3 plan' } })
      pane.report(B7)
      pane.spend(pane.latest())
      pane.show({ ...BUDGET, spot: { anchor: 'doc-2', label: 'Q4 plan' } })
      const { id, focus } = pane.getSnapshot()!
      expect(focus.spot).toEqual({ anchor: 'doc-2', label: 'Q4 plan' })
      // The same item relabelled is the same offer.
      pane.show({ ...BUDGET, spot: { anchor: 'doc-2', label: 'Q4 plan (draft)' } })
      expect(pane.getSnapshot()).toMatchObject({ id, focus: { spot: { label: 'Q4 plan (draft)' } } })
      // Its page reporting the item it was offered at is no new sign: one turned down stays so.
      pane.spend(id)
      pane.report({ anchor: 'doc-2', label: 'Q4 plan' })
      expect(pane.getSnapshot()).toBeUndefined()
      pane.report({ anchor: 'doc-2 para/4', label: 'Q4 plan › Risks' })
      expect(pane.getSnapshot()!.id).toBeGreaterThan(id)
    })

    it('for a connection shown beside another chat, even once a message has gone, without the last one’s spot', () => {
      const pane = shown({ ...BUDGET, chatId: 3 })
      pane.report(B7)
      const { id } = pane.getSnapshot()!
      pane.spend(id)
      pane.show({ ...BUDGET, chatId: 4 })
      expect(pane.getSnapshot()).toEqual({ id: id + 1, workspaceId: 'w1', chatId: 4, focus: { gadgetId: 7, gadgetTitle: 'Budget' } })
    })

    it('not for a gadget still to be kept once it is kept, keeping its spot', () => {
      const pane = shown({ ...BUDGET, chatId: 3 })
      pane.report(B7)
      const { id } = pane.getSnapshot()!
      pane.show(BUDGET)
      expect(pane.getSnapshot()).toEqual({ id, workspaceId: 'w1', focus: { gadgetId: 7, gadgetTitle: 'Budget', spot: B7 } })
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

  describe('for a preview, whose reader picks things', () => {
    const ITEM = { anchor: 'doc-1', label: 'Q3 plan' }
    const PICK = { anchor: 'doc-1 #h=risks', label: 'Selected text', context: 'Churn is up' }
    const preview = () => shown({ ...BUDGET, spot: ITEM, picks: true })

    it('keeps an offer that went gone when the pick is let go, as a refresh lets it go, or the page returns to the item', () => {
      const pane = preview()
      pane.report(PICK)
      pane.spend(pane.latest())
      pane.report(null)
      expect(pane.getSnapshot()).toBeUndefined()
      pane.report(PICK)
      pane.spend(pane.latest())
      pane.report(ITEM)
      expect(pane.getSnapshot()).toBeUndefined()
      pane.report(PICK)
      pane.spend(pane.latest())
      // Its context gone, at the heading the reader is scrolled to.
      pane.report({ anchor: 'doc-1 #h=intro', label: 'Intro' })
      expect(pane.getSnapshot()).toBeUndefined()
    })

    it('keeps an offer that stands when the pick is let go, at the item', () => {
      const pane = preview()
      pane.report(PICK)
      const { id } = pane.getSnapshot()!
      pane.report(null)
      expect(pane.getSnapshot()).toMatchObject({ id, focus: { spot: ITEM } })
    })

    it('makes a new offer for another pick under the same anchor, or the same one picked again once let go', () => {
      const pane = preview()
      pane.report(PICK)
      pane.spend(pane.latest())
      pane.report({ ...PICK, context: 'Costs are down' })
      const { id } = pane.getSnapshot()!
      pane.spend(id)
      pane.report(null)
      pane.report({ ...PICK, context: 'Costs are down' })
      expect(pane.getSnapshot()!.id).toBeGreaterThan(id)
    })

    it('keeps an offer that went gone when its page restores the pick a sent message’s focus opened', () => {
      const pane = preview()
      pane.open('w1', { gadgetId: 7, spot: PICK })
      pane.addressed(PICK.anchor)
      pane.spend(pane.latest())
      pane.report(PICK)
      expect(pane.getSnapshot()).toBeUndefined()
      // Opened before the pane shows it, across the new page's start.
      const fresh = new PaneFocus()
      fresh.open('w1', { gadgetId: 7, spot: PICK })
      fresh.show({ ...BUDGET, spot: ITEM, picks: true })
      fresh.addressed(PICK.anchor)
      fresh.spend(fresh.latest())
      fresh.report(PICK)
      expect(fresh.getSnapshot()).toBeUndefined()
    })

    it('offers a preview beside one chat, by way of none, anew beside another, with nothing the first reported', () => {
      const pane = shown({ ...BUDGET, spot: ITEM, picks: true, chatId: 3 })
      pane.report(PICK)
      pane.spend(pane.latest())
      pane.show({ ...BUDGET, spot: ITEM, picks: true })
      pane.show({ ...BUDGET, spot: ITEM, picks: true, chatId: 4 })
      expect(pane.getSnapshot()).toMatchObject({ chatId: 4, focus: { spot: ITEM } })
    })

    it('offers the pick a sent message’s focus opens under the anchor the address has already, not the one picked since', () => {
      const pane = preview()
      pane.addressed(PICK.anchor)
      pane.report({ ...PICK, context: 'Costs are down' })
      pane.spend(pane.latest())
      pane.open('w1', { gadgetId: 7, spot: PICK })
      expect(pane.getSnapshot()?.focus.spot).toEqual(PICK)
    })

    it('offers what its page reported once the user goes into it, over the pick a sent message’s focus opened there', () => {
      const pane = preview()
      pane.addressed(PICK.anchor)
      pane.report({ ...PICK, context: 'Costs are down' })
      pane.open('w1', { gadgetId: 7, spot: PICK })
      // Choosing the focus of what is shown already comes back to it, as the pick opened.
      pane.returned()
      const { id, focus } = pane.getSnapshot()!
      expect(focus.spot).toEqual(PICK)
      pane.returned(true)
      expect(pane.getSnapshot()).toMatchObject({ id: id + 1, focus: { spot: { context: 'Costs are down' } } })
      // Picking the opened one again is another pick.
      pane.spend(pane.latest())
      pane.report(PICK)
      expect(pane.getSnapshot()?.focus.spot).toEqual(PICK)
    })

    it('offers what its page reported when a sent message’s focus with no spot follows one with a pick', () => {
      const pane = preview()
      pane.addressed(PICK.anchor)
      pane.report({ ...PICK, context: 'Costs are down' })
      pane.open('w1', { gadgetId: 7, spot: PICK })
      pane.open('w1', { gadgetId: 7 })
      expect(pane.getSnapshot()?.focus.spot?.context).toBe('Costs are down')
      pane.spend(pane.latest())
      pane.report(PICK)
      expect(pane.getSnapshot()?.focus.spot).toEqual(PICK)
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
    expect(focusFor(offer(3), 'w1', 3)).toMatchObject({ chatId: 3 })
    expect(focusFor(offer(3), 'w1', 4)).toBeUndefined()
    expect(focusFor(offer(3), 'w1')).toBeUndefined()
  })
})
